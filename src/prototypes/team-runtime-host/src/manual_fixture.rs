use crate::sqlite::Database;
use serde_json::{Value, json};
use std::{path::Path, process::Command};
use teamharness_team_runtime::{Conversation, Effect, Input, reduce};

const MARKER: &std::ffi::CStr = c"SELECT 1 FROM records WHERE key='fixture:rust-r4-candidate' AND value='true'";
const GENERATION: &std::ffi::CStr = c"SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'";
const MAX_SAFE: i64 = 9_007_199_254_740_991;
const UNRECONCILED: &str = "recovery requires operator reconciliation; no replay";

pub(super) fn dispatch(file: &Path, worker: &Path, now: u64, prompt: &str) -> Result<(i64, i64), String> {
    Candidate::reopen(file, worker, now)?.run(prompt)
}

struct Candidate<'a> {
    file: &'a Path,
    worker: &'a Path,
    state: Conversation,
    base: i64,
    now: u64,
}

impl<'a> Candidate<'a> {
    fn reopen(file: &'a Path, worker: &'a Path, now: u64) -> Result<Self, String> {
        let db = Database::open_existing(file)?;
        let base = db.immediate(|| {
            if db.integer(MARKER, &[])? != Some(1) { return Err("not a synthetic candidate".into()); }
            if db.integer(c"SELECT 1 FROM team_dispatch WHERE status IN ('pending','claimed','needs_check') LIMIT 1", &[])?.is_some() {
                return Err(UNRECONCILED.into());
            }
            Ok(db.integer(GENERATION, &[])?.unwrap_or(0))
        })?;
        Ok(Self { file, worker, base, now, state: Conversation::new(vec!["A".into()]) })
    }

    fn run(self, prompt: &str) -> Result<(i64, i64), String> {
        let mut next = self.state;
        let (_, effects) = reduce(&mut next, "fixture", Input::Run {agent: "A".into(), prompt: prompt.into()}, self.now)
            .map_err(|error| format!("{error:?}"))?;
        let [Effect::Request { ticket, prompt, .. }] = effects.as_slice() else { return Err("missing request".into()); };
        let generation = self.base.checked_add(i64::try_from(next.generation()).map_err(|error| error.to_string())?)
            .filter(|value| (0..=MAX_SAFE).contains(value)).ok_or("generation overflow")?;
        let output = Command::new(self.worker).arg(self.file).args(["fixture", ticket.agent(),
            &generation.to_string(), &self.now.to_string(),
            &json!({"prompt": prompt, "taskId": null, "eventId": null}).to_string()]).output().map_err(|e| e.to_string())?;
        if !output.status.success() { return Err(String::from_utf8_lossy(&output.stderr).trim().into()); }
        let reply: Value = serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
        let id = reply["id"].as_i64().filter(|id| *id > 0).ok_or("dispatch not claimed")?;
        Ok((id, generation))
    }
}
