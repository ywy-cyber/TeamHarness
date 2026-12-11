use serde_json::{Value, json};
use std::{env, path::Path, process::ExitCode};
use teamharness_team_runtime_recovery::RecoveryStore;

fn run() -> Result<Value, String> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [file, team, generation, operation, rest @ ..] = args.as_slice() else {
        return Err("expected fixture, team, generation and operation".into());
    };
    let number = |value: &str| {
        value.parse::<i64>().ok().filter(|number| (0..=9_007_199_254_740_991).contains(number))
            .ok_or_else(|| "invalid safe integer".to_string())
    };
    let store = RecoveryStore::open(Path::new(file), team)?;
    let generation = number(generation)?;
    match (operation.as_str(), rest) {
        ("recover", [now, owner, alive, ready]) => {
            let alive: Vec<i64> = serde_json::from_str(alive).map_err(|error| error.to_string())?;
            let ready: Vec<i64> = serde_json::from_str(ready).map_err(|error| error.to_string())?;
            let result = store.recover(generation, number(now)?, number(owner)?,
                |pid| alive.contains(&pid), |id| ready.contains(&id))?;
            Ok(json!({"claimed":result.claimed,"nextDeadline":result.next_deadline}))
        }
        ("finish", [id, owner]) => {
            store.finish(generation, number(id)?, number(owner)?)?;
            Ok(json!({"finished":number(id)?}))
        }
        _ => Err("invalid recovery operation".into()),
    }
}

fn main() -> ExitCode {
    match run() {
        Ok(result) => { println!("{result}"); ExitCode::SUCCESS }
        Err(error) => { eprintln!("{error}"); ExitCode::FAILURE }
    }
}
