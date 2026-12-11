#[path = "../../sqlite-grant-transaction/src/sqlite.rs"]
mod sqlite;

use serde_json::{Value, json};
use sqlite::{Database, Value::{Integer, Text}};
use std::{env, path::Path, process::{Command, ExitCode}};
use teamharness_team_runtime::{Conversation, Effect, Input, Ticket, Tool, reduce};

const MARKER: &std::ffi::CStr = c"SELECT 1 FROM records WHERE key='fixture:rust-r4-candidate' AND value='true'";
const GENERATION: &std::ffi::CStr = c"SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'";
const MAX_SAFE: i64 = 9_007_199_254_740_991;
const UNRECONCILED: &str = "recovery requires operator reconciliation; no replay";

#[derive(Clone)]
struct Claim {
    id: i64,
    generation: i64,
    ticket: Ticket,
}

struct Candidate<'a> {
    db: Database,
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
        Ok(Self { db, file, worker, base, now, state: Conversation::new(vec!["A".into()]) })
    }

    fn generation(&self, state: &Conversation) -> Result<i64, String> {
        self.base.checked_add(i64::try_from(state.generation()).map_err(|e| e.to_string())?)
            .filter(|value| (0..=MAX_SAFE).contains(value)).ok_or_else(|| "generation overflow".into())
    }

    fn run(&mut self, prompt: &str) -> Result<Claim, String> {
        let mut next = self.state.clone();
        let (_, effects) = reduce(&mut next, "fixture", Input::Run {agent: "A".into(), prompt: prompt.into()}, self.now)
            .map_err(|error| format!("{error:?}"))?;
        let [Effect::Request { ticket, prompt, .. }] = effects.as_slice() else { return Err("missing request".into()); };
        let generation = self.generation(&next)?;
        let output = Command::new(self.worker).arg(self.file).args(["fixture", ticket.agent(),
            &generation.to_string(), &self.now.to_string(),
            &json!({"prompt": prompt, "taskId": null, "eventId": null}).to_string()]).output().map_err(|e| e.to_string())?;
        if !output.status.success() { return Err(String::from_utf8_lossy(&output.stderr).trim().into()); }
        let reply: Value = serde_json::from_slice(&output.stdout).map_err(|e| e.to_string())?;
        let id = reply["id"].as_i64().filter(|id| *id > 0).ok_or("dispatch not claimed")?;
        self.state = next;
        Ok(Claim { id, generation, ticket: ticket.clone() })
    }

    fn stop(&mut self, claim: &Claim) -> Result<(), String> {
        let mut next = self.state.clone();
        let (_, effects) = reduce(&mut next, "fixture", Input::HardStop, self.now).map_err(|e| format!("{e:?}"))?;
        if effects != [Effect::Cancel(claim.ticket.clone())] { return Err("missing cancellation decision".into()); }
        let generation = self.generation(&next)?;
        self.db.immediate(|| {
            self.require_claim(claim)?;
            self.db.run(c"INSERT INTO records(key,value) VALUES('control:run-generation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", &[Text(&generation.to_string())])?;
            self.db.run(c"UPDATE team_dispatch SET status='discarded' WHERE generation < ? AND status IN ('pending','claimed')", &[Integer(generation)])
        })?;
        self.state = next;
        Ok(())
    }

    fn require_claim(&self, claim: &Claim) -> Result<(), String> {
        if self.db.integer(GENERATION, &[])?.unwrap_or(0) != claim.generation ||
            self.db.integer(c"SELECT 1 FROM team_dispatch WHERE id=? AND generation=? AND agent=? AND status='claimed'",
                &[Integer(claim.id), Integer(claim.generation), Text(claim.ticket.agent())])? != Some(1) {
            return Err("control_stop".into());
        }
        Ok(())
    }

    fn finish(&mut self, claim: &Claim, tool: Tool) -> Result<(), String> {
        if tool != Tool::Stop { return Err("candidate supports only terminal completion".into()); }
        let mut next = self.state.clone();
        self.db.immediate(|| {
            self.require_claim(claim)?;
            reduce(&mut next, "fixture", Input::Model {ticket: claim.ticket.clone(), tool}, self.now)
                .map_err(|_| "control_stop".to_string())?;
            self.db.run(c"UPDATE team_dispatch SET status='finished' WHERE id=?", &[Integer(claim.id)])
        })?;
        self.state = next;
        Ok(())
    }
}

fn demo(execute: impl Fn(&Claim) -> Tool) -> Result<Value, String> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [file, worker] = args.as_slice() else { return Err("expected synthetic fixture and G49 binary".into()); };
    let file = Path::new(file).canonicalize().map_err(|e| e.to_string())?;
    let worker = Path::new(worker).canonicalize().map_err(|e| e.to_string())?;
    if !file.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(".manual-dispatch-fixture.sqlite")) {
        return Err("not a synthetic candidate filename".into());
    }
    let mut first = Candidate::reopen(&file, &worker, 100)?;
    let old = first.run("original")?;
    match Candidate::reopen(&file, &worker, 101) {
        Err(error) if error == UNRECONCILED => (),
        Err(error) => return Err(error),
        Ok(_) => return Err("reopen admitted outstanding work".into()),
    }
    first.stop(&old)?;
    if first.finish(&old, execute(&old)) != Err("control_stop".into()) { return Err("old ticket survived stop".into()); }
    drop(first);
    let mut reopened = Candidate::reopen(&file, &worker, 102)?;
    let current = reopened.run("replacement")?;
    if reopened.finish(&old, execute(&old)) != Err("control_stop".into()) { return Err("old ticket survived reopen".into()); }
    reopened.finish(&current, execute(&current))?;
    drop(reopened);
    let final_state = Candidate::reopen(&file, &worker, 103)?;
    Ok(json!({"oldId": old.id, "newId": current.id, "oldGeneration": old.generation,
        "generation": final_state.base, "late": "control_stop"}))
}

fn main() -> ExitCode {
    match demo(|_| Tool::Stop) {
        Ok(value) => { println!("{value}"); ExitCode::SUCCESS }
        Err(error) => { eprintln!("{error}"); ExitCode::FAILURE }
    }
}
