use serde_json::Value;
use std::{env, io, path::PathBuf, process::ExitCode};
use teamharness_sqlite_new_task::{sqlite::Database, submit};

fn run() -> Result<Value, String> {
    let mut args = env::args_os().skip(1);
    let file = PathBuf::from(args.next().ok_or("expected fixture")?)
        .canonicalize().map_err(|error| error.to_string())?;
    if args.next().is_some() || !file.is_file() || !file.file_name().and_then(|name| name.to_str())
        .is_some_and(|name| name.ends_with(".new-task-fixture.sqlite")) {
        return Err("expected an existing marked new-task fixture".into());
    }
    let input = serde_json::from_reader(io::stdin().lock()).map_err(|error| error.to_string())?;
    submit(&Database::open_existing(&file)?, &input, None)
}

fn main() -> ExitCode {
    match run() {
        Ok(value) => { println!("{value}"); ExitCode::SUCCESS }
        Err(error) => { eprintln!("{error}"); ExitCode::FAILURE }
    }
}
