#[path = "../../sqlite-grant-transaction/src/sqlite.rs"]
mod sqlite;

use sqlite::{Database, Value::{Integer, Text}};
use std::path::Path;

const MARKER: &std::ffi::CStr = c"SELECT 1 FROM records WHERE key='fixture:rust-r4-recovery-team' AND json_extract(value,'$')=?";
const GENERATION: &std::ffi::CStr = c"SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'";

#[derive(Debug, PartialEq, Eq)]
pub struct Recovery {
    pub claimed: Vec<i64>,
    pub next_deadline: Option<i64>,
}

pub struct RecoveryStore {
    db: Database,
    team: String,
    require_fixture: bool,
}

impl RecoveryStore {
    pub fn open(file: &Path, team: &str) -> Result<Self, String> {
        let file = file.canonicalize().map_err(|error| error.to_string())?;
        if team.is_empty() || !file.is_file() || !file.file_name().and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(".recovery-fixture.sqlite")) {
            return Err("expected synthetic recovery fixture".into());
        }
        let store = Self { db: Database::open_existing(&file)?, team: team.into(), require_fixture: true };
        if store.db.integer(MARKER, &[Text(team)])? != Some(1) {
            return Err("fixture team marker mismatch".into());
        }
        Ok(store)
    }

    fn require_generation(&self, generation: i64) -> Result<(), String> {
        if self.require_fixture && self.db.integer(MARKER, &[Text(&self.team)])? != Some(1) {
            return Err("fixture team marker mismatch".into());
        }
        if self.db.integer(GENERATION, &[])?.unwrap_or(0) != generation {
            return Err("control_stop".into());
        }
        Ok(())
    }

    pub fn recover(&self, generation: i64, now: i64, owner: i64, is_alive: impl Fn(i64) -> bool,
        is_ready: impl Fn(i64) -> bool) -> Result<Recovery, String> {
        self.recover_with_limit(generation, now, owner, is_alive, is_ready, usize::MAX)
    }

    pub fn recover_with_limit(&self, generation: i64, now: i64, owner: i64,
        is_alive: impl Fn(i64) -> bool, is_ready: impl Fn(i64) -> bool, concurrency: usize)
        -> Result<Recovery, String> {
        if owner <= 0 || !is_alive(owner) {
            return Err("claim owner must be alive".into());
        }
        self.db.immediate(|| {
            self.require_generation(generation)?;
            self.db.run(c"UPDATE team_dispatch SET status='discarded'
                WHERE generation < ? AND status IN ('pending','claimed')", &[Integer(generation)])?;
            let mut after = 0;
            while let Some(id) = self.db.integer(c"SELECT id FROM team_dispatch
                WHERE status='claimed' AND id>? ORDER BY id LIMIT 1", &[Integer(after)])? {
                let pid = self.db.integer(c"SELECT coalesce(claimant_pid,0) FROM team_dispatch WHERE id=?", &[Integer(id)])?
                    .ok_or("missing claim owner")?;
                if pid <= 0 || !is_alive(pid) {
                    self.db.run(c"UPDATE team_dispatch SET status='needs_check' WHERE id=?", &[Integer(id)])?;
                }
                after = id;
            }
            self.db.run(c"UPDATE ledger_agent_state AS state SET state='idle', updated_at=?
                WHERE team_id=? AND state='waiting' AND NOT EXISTS (
                    SELECT 1 FROM ledger_agent_wait AS wait WHERE wait.team_id=state.team_id
                    AND wait.agent=state.agent AND wait.kind='review' AND wait.deadline>?
                )", &[Integer(now), Text(&self.team), Integer(now)])?;
            self.db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND (kind!='review' OR deadline<=?)",
                &[Text(&self.team), Integer(now)])?;
            let next_deadline = self.db.integer(c"SELECT deadline FROM ledger_agent_wait
                WHERE team_id=? AND kind='review' ORDER BY deadline LIMIT 1", &[Text(&self.team)])?;
            self.db.run(c"UPDATE team_dispatch AS pending SET status='finished'
                WHERE status='pending' AND generation=? AND EXISTS (
                    SELECT 1 FROM ledger_agent_state AS state WHERE state.team_id=? AND state.agent=pending.agent
                    AND ((json_extract(pending.context,'$.chatSeq') > 0 AND
                          json_extract(pending.context,'$.chatSeq') <= state.chat_cursor) OR
                         (json_extract(pending.context,'$.inboxSeq') > 0 AND
                          json_extract(pending.context,'$.inboxSeq') <= state.inbox_cursor))
                )", &[Integer(generation), Text(&self.team)])?;
            let active = self.db.integer(c"SELECT count(*) FROM team_dispatch
                WHERE generation=? AND status='claimed'", &[Integer(generation)])?.unwrap_or(0) as usize;
            let capacity = concurrency.saturating_sub(active);
            let mut claimed = Vec::new();
            let mut after = 0;
            while claimed.len() < capacity {
                let Some(id) = self.db.integer(c"SELECT candidate.id FROM team_dispatch AS candidate
                WHERE candidate.generation=? AND candidate.status='pending' AND candidate.id>?
                AND EXISTS (SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=candidate.agent AND active=1)
                AND NOT EXISTS (SELECT 1 FROM ledger_agent_wait WHERE team_id=? AND agent=candidate.agent AND kind='review')
                AND NOT EXISTS (SELECT 1 FROM records AS reception WHERE reception.key='agent-reception:'||candidate.agent
                    AND json_extract(reception.value,'$.blocked')=1)
                AND NOT EXISTS (
                    SELECT 1 FROM team_dispatch AS prior WHERE prior.generation=candidate.generation
                    AND prior.agent=candidate.agent AND (prior.status IN ('claimed','needs_check')
                    OR (prior.status='pending' AND prior.id<candidate.id))
                ) ORDER BY candidate.id LIMIT 1",
                &[Integer(generation), Integer(after), Text(&self.team), Text(&self.team)])? else { break; };
                if is_ready(id) {
                    self.db.run(c"UPDATE team_dispatch SET status='claimed', claimant_pid=? WHERE id=?",
                        &[Integer(owner), Integer(id)])?;
                    if self.db.integer(c"SELECT changes()", &[])? != Some(1) {
                        return Err("session_busy".into());
                    }
                    claimed.push(id);
                }
                after = id;
            }
            Ok(Recovery { claimed, next_deadline })
        })
    }

    pub fn finish(&self, generation: i64, id: i64, owner: i64) -> Result<(), String> {
        self.db.immediate(|| {
            self.require_generation(generation)?;
            self.db.run(c"UPDATE team_dispatch SET status='finished'
                WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                &[Integer(id), Integer(generation), Integer(owner)])?;
            if self.db.integer(c"SELECT changes()", &[])? != Some(1) {
                return Err("control_stop".into());
            }
            Ok(())
        })
    }
}
