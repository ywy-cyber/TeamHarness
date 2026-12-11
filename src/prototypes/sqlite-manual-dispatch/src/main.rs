#[path = "../../sqlite-grant-transaction/src/sqlite.rs"]
mod sqlite;
mod claim;

use sqlite::Database;
use std::{env, path::Path, process::{self, ExitCode}};

const MARKER: &std::ffi::CStr = c"SELECT 1 FROM records WHERE key='fixture:rust-manual-dispatch' AND value='true'";
const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn run() -> Result<Option<i64>, String> {
    let args: Vec<_> = env::args().skip(1).collect();
    let [file, team, agent, generation, clock, context] = args.as_slice() else {
        return Err("expected fixture, team, agent, generation, clock, serialized context".into());
    };
    let file = Path::new(file).canonicalize().map_err(|error| error.to_string())?;
    if !file.is_file() || !file.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(".manual-dispatch-fixture.sqlite")) {
        return Err("expected existing manual dispatch fixture".into());
    }
    let safe_int = |value: &str| value.parse::<i64>().ok().filter(|number| (0..=MAX_SAFE).contains(number)).ok_or("invalid safe integer");
    let generation = safe_int(generation)?;
    let clock = safe_int(clock)?;
    let db = Database::open_existing(&file)?;
    if db.integer(MARKER, &[])? != Some(1) {
        return Err("missing synthetic fixture marker".into());
    }
    claim::admit(&db, team, agent, generation, clock, i64::from(process::id()), context, || {
        if db.integer(MARKER, &[])? != Some(1) {
            return Err("missing synthetic fixture marker".into());
        }
        Ok(())
    })
}

fn main() -> ExitCode {
    match run() {
        Ok(Some(id)) => println!("{{\"id\":{id},\"pid\":{}}}", process::id()),
        Ok(None) => println!("null"),
        Err(error) => {
            eprintln!("{error}");
            return ExitCode::FAILURE;
        }
    }
    ExitCode::SUCCESS
}
