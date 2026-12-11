use crate::sqlite::{Database, Value::{Integer, Text}};

pub fn admit(
    db: &Database,
    team: &str,
    agent: &str,
    generation: i64,
    clock: i64,
    owner: i64,
    context: &str,
    validate: impl FnOnce() -> Result<(), String>,
) -> Result<Option<i64>, String> {
    db.immediate(|| {
        validate()?;
        let current = db.integer(c"SELECT coalesce(json_extract(value,'$'), 0) FROM records WHERE key='control:run-generation'", &[])?.unwrap_or(0);
        if current != generation {
            return Err("control_stop".into());
        }
        db.run(c"UPDATE ledger_agent_state AS state SET state='idle', updated_at=?
            WHERE team_id=? AND state='waiting' AND NOT EXISTS (
              SELECT 1 FROM ledger_agent_wait AS wait WHERE wait.team_id=state.team_id AND wait.agent=state.agent
                AND NOT (wait.kind!='review' OR wait.deadline<=?)
            )", &[Integer(clock), Text(team), Integer(clock)])?;
        db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND (kind!='review' OR deadline<=?)",
            &[Text(team), Integer(clock)])?;
        let waiting = db.integer(c"SELECT 1 FROM ledger_agent_wait WHERE team_id=? AND agent=? AND kind='review'", &[Text(team), Text(agent)])?;
        let outstanding = db.integer(c"SELECT 1 FROM team_dispatch WHERE generation=? AND agent=? AND status IN ('pending','claimed','needs_check') LIMIT 1",
            &[Integer(generation), Text(agent)])?;
        if waiting.is_some() || outstanding.is_some() {
            return Ok(None);
        }
        db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES (?,?,?,'pending')",
            &[Integer(generation), Text(agent), Text(context)])?;
        if db.integer(c"SELECT changes()", &[])? != Some(1) {
            return Err("session_busy".into());
        }
        let id = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("missing dispatch rowid")?;
        db.run(c"UPDATE team_dispatch AS candidate SET status='claimed',claimant_pid=?
            WHERE id=? AND generation=? AND status='pending' AND NOT EXISTS (
              SELECT 1 FROM team_dispatch AS prior WHERE prior.generation=candidate.generation
              AND prior.agent=candidate.agent AND (prior.status IN ('claimed','needs_check')
              OR (prior.status='pending' AND prior.id<candidate.id))
            )", &[Integer(owner), Integer(id), Integer(generation)])?;
        if db.integer(c"SELECT changes()", &[])? != Some(1) {
            return Err("session_busy".into());
        }
        Ok(Some(id))
    })
}
