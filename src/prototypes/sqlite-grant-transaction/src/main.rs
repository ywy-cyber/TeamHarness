mod sqlite;

use serde_json::{Value as Json, json};
use sqlite::{Database, Value::{Integer, Text}};
use std::{env, io, path::PathBuf, process::ExitCode};

const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;

fn run() -> Result<Json, String> {
    let mut args = env::args_os().skip(1);
    let file = PathBuf::from(args.next().ok_or("expected a synthetic grant fixture path")?);
    let fault = match args.next() {
        None => false,
        Some(flag) if flag == "--fail-before-commit" && args.next().is_none() => true,
        _ => return Err("unknown fixture option".into()),
    };
    let file = file.canonicalize().map_err(|error| error.to_string())?;
    if !file.is_file() || !file.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(".grant-fixture.sqlite")) {
        return Err("expected an existing .grant-fixture.sqlite copy".into());
    }

    let input: Json = serde_json::from_reader(io::stdin().lock()).map_err(|error| error.to_string())?;
    let message = input["normalizedMessage"].as_str().filter(|value| !value.is_empty()).ok_or("missing normalized user evidence")?;
    let team = input["teamId"].as_str().filter(|value| !value.is_empty()).ok_or("missing team id")?;
    let at = input["at"].as_i64().filter(|value| *value >= 0).ok_or("invalid clock")?;
    let ttl = input["ttlMs"].as_i64().filter(|value| *value > 0).ok_or("invalid TTL")?;
    let expires = at.checked_add(ttl).filter(|value| *value <= MAX_SAFE_INTEGER).ok_or("unsafe expiry")?;
    let db = Database::open_existing(&file)?;
    let marker = c"SELECT 1 FROM records WHERE key='fixture:rust-grant' AND value='true'";
    if db.integer(marker, &[])? != Some(1) {
        return Err("missing synthetic fixture marker".into());
    }
    let id = db.immediate(|| {
        if db.integer(marker, &[])? != Some(1) {
            return Err("missing synthetic fixture marker".into());
        }
        let previous = db.integer(c"SELECT value FROM ledger_counter WHERE name=?", &[Text("G")])?.unwrap_or(0);
        let next = previous.checked_add(1).filter(|value| (1..=MAX_SAFE_INTEGER).contains(value)).ok_or("invalid grant counter")?;
        let id = format!("G-{next:04}");
        db.run(c"INSERT INTO ledger_counter(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
            &[Text("G"), Integer(next)])?;
        db.run(c"INSERT INTO ledger_grant (id,team_id,kind,task_id,message,created_by,created_at,expires_at) VALUES (?,?,'new_task',NULL,?,'user',?,?)",
            &[Text(&id), Text(team), Text(message), Integer(at), Integer(expires)])?;
        if fault {
            return Err("injected failure before COMMIT".into());
        }
        Ok(id)
    })?;
    Ok(json!({"id": id}))
}

fn main() -> ExitCode {
    match run() {
        Ok(value) => {
            println!("{value}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("grant fixture: {error}");
            ExitCode::FAILURE
        }
    }
}
