mod sqlite;

use serde_json::json;
use sqlite::Database;
use std::{env, path::PathBuf, process::ExitCode};

fn snapshot(path: PathBuf) -> Result<serde_json::Value, String> {
    let db = Database::open_snapshot(&path)?;
    let schema = db.read("SELECT type, name, tbl_name, CAST(rootpage AS TEXT), sql \
        FROM sqlite_schema ORDER BY type COLLATE BINARY, name COLLATE BINARY")?;
    let columns = db.read("SELECT CAST(cid AS TEXT), name, type, CAST([notnull] AS TEXT), \
        dflt_value, CAST(pk AS TEXT) FROM pragma_table_info('records') ORDER BY cid")?;
    let records = db.read("SELECT key, value FROM records ORDER BY key COLLATE BINARY")?;
    let trace = if schema.iter().any(|row| row[0].as_deref() == Some("table") &&
        row[1].as_deref() == Some("runtime_trace")) {
        Some(db.read("SELECT CAST(seq AS TEXT), event FROM runtime_trace ORDER BY seq")?)
    } else {
        None
    };
    Ok(json!({"sqliteVersion": db.version()?, "schema": schema, "recordColumns": columns,
        "records": records, "trace": trace}))
}

fn main() -> ExitCode {
    let mut args = env::args_os().skip(1);
    let result = match (args.next(), args.next()) {
        (Some(path), None) => snapshot(path.into()),
        _ => Err("usage: teamharness-sqlite-store-snapshot SEALED_FIXTURE.sqlite".into()),
    };
    match result {
        Ok(value) => {
            println!("{value}");
            ExitCode::SUCCESS
        }
        Err(error) => {
            eprintln!("SQLite snapshot: {error}");
            ExitCode::FAILURE
        }
    }
}
