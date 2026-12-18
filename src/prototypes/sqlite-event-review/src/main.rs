mod sqlite;
mod transaction;

use serde_json::Value;
use sqlite::Database;
use std::{env, io, path::PathBuf, process::ExitCode};

fn run() -> Result<Value, String> {
    let mut args = env::args_os().skip(1);
    let file = PathBuf::from(args.next().ok_or("fixture path required")?);
    if args.next().is_some() || !file.is_file() {
        return Err("expected one existing fixture path".into());
    }
    let input: Value = serde_json::from_reader(io::stdin().lock()).map_err(|error| error.to_string())?;
    let db = Database::open_existing(&file)?;
    db.configure_busy(input["signal"] == true)?;
    transaction::transact(&db, "default", &input,
        || input["actor"].as_str().map(str::to_owned).ok_or_else(|| "invalid actor".into()),
        |_, _| Ok(()))
}

fn main() -> ExitCode {
    match run() {
        Ok(output) => { println!("{output}"); ExitCode::SUCCESS }
        Err(error) => { eprintln!("{error}"); ExitCode::FAILURE }
    }
}
