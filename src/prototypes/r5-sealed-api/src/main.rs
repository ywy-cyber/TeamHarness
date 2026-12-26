mod sqlite;
mod http;
mod platform;
mod harness;
mod config_validate;
mod legacy_tasks;
mod state;
mod runtime;
mod operations;
mod workspace_bind;

use serde_json::{Value, json};
use sqlite::Database;
use teamharness_permission_policy as policy;
use std::{env, fs, path::{Path, PathBuf}, process::ExitCode};

type Reply = Result<Value, (&'static str, String)>;

fn storage(error: impl ToString) -> (&'static str, String) {
    ("sealed_store", error.to_string())
}

fn read_json(db: &Database, sql: &str) -> Result<Vec<Value>, (&'static str, String)> {
    db.read(sql).map_err(storage)?.into_iter().map(|row| {
        let text = row.into_iter().next().flatten().ok_or_else(|| storage("expected JSON column"))?;
        serde_json::from_str(&text).map_err(storage)
    }).collect()
}

fn open(path: &Path) -> Result<Database, (&'static str, String)> {
    if fs::symlink_metadata(path).map_err(storage)?.file_type().is_symlink() {
        return Err(storage("sealed SQLite files must be regular files"));
    }
    let db = Database::open_snapshot(path).map_err(storage)?;
    let marker = read_json(&db, "SELECT value FROM records WHERE key='fixture:r5-sealed'")?;
    if marker.as_slice() != [json!(true)] {
        return Err(storage("sealed fixture marker missing"));
    }
    Ok(db)
}

fn uuid(id: &str) -> bool {
    id.len() == 36 && id.bytes().enumerate().all(|(index, byte)| {
        if [8, 13, 18, 23].contains(&index) { byte == b'-' }
        else { byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) }
    })
}

fn decode(part: &str) -> Vec<u8> {
    let mut output = Vec::new();
    let mut input = part.as_bytes().iter().copied().peekable();
    let hex = |byte: u8| (byte as char).to_digit(16).map(|value| value as u8);
    while let Some(byte) = input.next() {
        if byte == b'%' {
            let mut lookahead = input.clone();
            if let Some((first, second)) = lookahead.next().and_then(hex).zip(lookahead.next().and_then(hex)) {
                output.push(first * 16 + second);
                input = lookahead;
                continue;
            }
        }
        output.push(if byte == b'+' { b' ' } else { byte });
    }
    output
}

fn trace_number(query: &str, name: &str, fallback: u64, min: u64, max: u64) -> Result<u64, (&'static str, String)> {
    let mut matches = query.split('&').filter_map(|entry| {
        let (key, value) = entry.split_once('=').unwrap_or((entry, ""));
        (decode(key) == name.as_bytes()).then(|| decode(value))
    });
    let Some(value) = matches.next() else { return Ok(fallback); };
    if matches.next().is_none() && value.iter().all(u8::is_ascii_digit) {
        if let Some(number) = std::str::from_utf8(&value).ok().and_then(|text| text.parse::<u64>().ok()) {
            if (min..=max).contains(&number) { return Ok(number); }
        }
    }
    Err(("trace_query", format!("轨迹参数 {name} 必须是 {min}–{max} 的整数")))
}

fn trace(db: &Database, query: &str) -> Reply {
    const MAX_SAFE: u64 = 9_007_199_254_740_991;
    let after = trace_number(query, "after", 0, 0, MAX_SAFE)?;
    let limit = trace_number(query, "limit", 100, 1, 200)?;
    let recent = trace_number(query, "recent", 0, 1, 1)? == 1
        && !query.split('&').any(|entry| decode(entry.split('=').next().unwrap_or("")) == b"after");
    let version = read_json(db, "SELECT value FROM records WHERE key='runtime-trace:version'")?;
    if version.as_slice() != [json!(1)] { return Err(storage("seal a Node-initialized trace")); }
    let sql = if recent {
        format!("SELECT CAST(seq AS TEXT),event FROM (SELECT seq,event FROM runtime_trace ORDER BY seq DESC LIMIT {limit}) ORDER BY seq")
    } else {
        format!("SELECT CAST(seq AS TEXT),event FROM runtime_trace WHERE seq>{after} ORDER BY seq LIMIT {limit}")
    };
    let events = db.read(&sql).map_err(storage)?.into_iter().map(|row| {
        let [Some(sequence), Some(event)] = row.as_slice() else { return Err(storage("invalid trace row")); };
        let sequence = sequence.parse::<u64>().map_err(storage)?;
        let mut event: Value = serde_json::from_str(event).map_err(storage)?;
        let fields = event.as_object_mut().ok_or_else(|| storage("expected trace event object"))?;
        fields.entry("seq").or_insert(json!(sequence));
        Ok(event)
    }).collect::<Result<Vec<_>, _>>()?;
    let cursor = events.last().and_then(|event| event["seq"].as_u64()).unwrap_or(after);
    Ok(json!({"events":events,"next_cursor":cursor}))
}

fn presets(config: Value) -> Reply {
    let profiles = config["profiles"].as_object().ok_or_else(|| storage("missing profiles"))?;
    let presets = config["agent_presets"].as_object().ok_or_else(|| storage("missing agent presets"))?;
    let active = config["active"].as_str().and_then(|name| profiles.get(name))
        .ok_or_else(|| storage("missing active profile"))?;
    if active["network"] != false || active["tools"] != json!([]) {
        return Err(storage("expected an offline active profile with empty tools"));
    }
    let entries = presets.iter().map(|(id, profile)| {
        let name = profile.as_str().ok_or_else(|| storage("invalid preset profile"))?;
        let settings = profiles.get(name).ok_or_else(|| storage("unknown preset profile"))?;
        if settings["network"] != false || settings["tools"] != json!([]) || !settings["model"].is_string() {
            return Err(storage("expected an offline fixture profile with empty tools"));
        }
        Ok(json!({"id":id,"profile":name,"model":settings["model"],"tools":[],"network":false,"run_status":"offline"}))
    }).collect::<Result<Vec<_>, _>>()?;
    Ok(json!(entries))
}

fn config_presets(file: &Path) -> Reply {
    let config = fs::read(file).map_err(storage)?;
    presets(serde_json::from_slice(&config).map_err(storage)?)
}

fn fixture_presets(directory: &Path) -> Reply {
    config_presets(&directory.join("fixture-config.json"))
}

fn sealed_state(directory: &Path, db: &Database) -> Reply {
    fixture_presets(directory)?;
    state::read(db, None)
}

fn dispatch(directory: &Path, endpoint: &str) -> Reply {
    let (route, query) = endpoint.split_once('?').unwrap_or((endpoint, ""));
    let parts: Vec<_> = route.split('/').filter(|part| !part.is_empty()).collect();
    let missing = || ("not_found", "会话不存在".into());
    let unsupported = || ("not_found", "会话中没有此记录".into());
    let default = json!({"id":"default","title":"默认会话","created_at":null});
    let root = open(&directory.join("catalog.sqlite"))?;
    if let Some(id) = legacy_tasks::route(endpoint) {
        return legacy_tasks::read(&root, id);
    }
    if parts.as_slice() == ["api", "v2", "trace"] { return trace(&root, query); }
    if parts.as_slice() == ["api", "v2", "state"] { return sealed_state(directory, &root); }
    let ["api", "v2", "conversations", tail @ ..] = parts.as_slice() else {
        return Err(unsupported());
    };
    let sessions = read_json(&root, "SELECT value FROM records WHERE substr(key,1,13)='conversation:' ORDER BY key")?;
    let Some((id, resource)) = tail.split_first() else {
        let mut sessions = sessions;
        sessions.sort_by_key(|record| std::cmp::Reverse(record["created_at"].as_u64().unwrap_or(0)));
        sessions.insert(0, default);
        return Ok(json!({"sessions":sessions,"presets":fixture_presets(directory)?}));
    };
    if *id == "default" {
        return match resource {
            [] => Ok(default),
            ["trace"] => trace(&root, query),
            ["state"] => sealed_state(directory, &root),
            _ => Err(unsupported()),
        };
    }
    if !uuid(id) { return Err(missing()); }
    let record = sessions.into_iter().find(|record| record["id"] == *id).ok_or_else(missing)?;
    match resource {
        [] => Ok(record),
        ["trace"] => trace(&open(&directory.join(format!("{id}.sqlite")))?, query),
        ["state"] => sealed_state(directory, &open(&directory.join(format!("{id}.sqlite")))?),
        _ => Err(unsupported()),
    }
}

fn sealed_directory(directory: &std::ffi::OsStr) -> Result<PathBuf, (&'static str, String)> {
    let directory = PathBuf::from(directory).canonicalize().map_err(storage)?;
    if !directory.is_dir() || directory.extension().and_then(|value| value.to_str()) != Some("r5-sealed") {
        return Err(storage("expected a dedicated .r5-sealed fixture directory"));
    }
    Ok(directory)
}

fn api(directory: &Path, method: &str, endpoint: &str) -> Reply {
    if method != "GET" { return Err(storage("expected read-only api GET")); }
    dispatch(directory, endpoint)
}

fn api_cli(directory: &Path, method: &str, endpoint: &str) -> Result<String, (&'static str, String)> {
    if method != "GET" { return Err(storage("expected read-only api GET")); }
    if let Some(id) = legacy_tasks::route(endpoint) {
        return legacy_tasks::cli(&open(&directory.join("catalog.sqlite"))?, id);
    }
    api(directory, method, endpoint).map(|body| body.to_string())
}

/// P7：full-access 操作员闸门由服务自己的启动参数/环境决定，并显式传给每个子宿主。
fn gate() -> policy::Gate {
    policy::Gate::from_environment(env::args().skip(1))
}

static MEMORY_LIMIT: std::sync::OnceLock<u64> = std::sync::OnceLock::new();

fn main() -> ExitCode {
    let mut args: Vec<_> = env::args_os().skip(1).collect();
    args.retain(|argument| argument.to_str() != Some(policy::FULL_ACCESS_FLAG));
    if matches!(args.first().and_then(|arg| arg.to_str()), Some("serve-runtime" | "serve-operations")) {
        #[cfg(unix)]
        if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &libc::rlimit { rlim_cur: 0, rlim_max: 0 }) } != 0 {
            eprintln!("cannot disable core dumps: {}", std::io::Error::last_os_error());
            return ExitCode::FAILURE;
        }
        let value = if let Some(index) = args.iter().position(|arg| arg == "--memory_limit") {
            args.remove(index);
            Some(if index < args.len() { args.remove(index) } else { Default::default() })
        } else { env::var_os("TEAMHARNESS_MEMORY_LIMIT") };
        if let Some(value) = value {
            let Some(limit) = value.to_str().and_then(|raw| raw.parse::<u64>().ok()).filter(|limit| (1..=65536).contains(limit)) else {
                eprintln!("memory_limit 必须为 1–65536 MiB");
                return ExitCode::FAILURE;
            };
            MEMORY_LIMIT.set(limit).expect("startup memory limit");
        }
    }
    let result = match args.as_slice() {
        [command, directory, method, endpoint] if command == "api" => sealed_directory(directory)
            .and_then(|directory| api_cli(&directory, method.to_str().unwrap_or(""), endpoint.to_str().unwrap_or(""))),
        [command, directory] if command == "serve" => {
            match sealed_directory(directory).and_then(|directory| http::serve_sealed(&directory)) {
                Ok(()) => return ExitCode::SUCCESS,
                Err(error) => Err(error),
            }
        }
        [command, file, host, worker] if command == "serve-runtime" => {
            match runtime::serve_runtime(Path::new(file), Path::new(host), Path::new(worker), None, gate()) {
                Ok(()) => return ExitCode::SUCCESS,
                Err(error) => Err(error),
            }
        }
        [command, file, host, worker, flag, node] if command == "serve-runtime" && flag == "--pi-node" => {
            match runtime::serve_runtime(Path::new(file), Path::new(host), Path::new(worker), Some(Path::new(node)), gate()) {
                Ok(()) => return ExitCode::SUCCESS,
                Err(error) => Err(error),
            }
        }
        [command, approval, file, config, web, port, host, worker]
            if command == "serve-operations" && approval == "--approve-write-root" =>
        {
            match operations::Approval::new(Path::new(file), Path::new(config), Path::new(web), port.to_str().unwrap_or(""))
                .and_then(|approval| runtime::serve_operations(&approval, Path::new(host), Path::new(worker), gate()))
            {
                Ok(()) => return ExitCode::SUCCESS,
                Err(error) => Err(error),
            }
        }
        [command, approval, file, config, web, port, host, worker, pi, node]
            if command == "serve-operations" && approval == "--approve-write-root" && pi == "--pi-node" =>
        {
            match operations::Approval::with_pi(Path::new(file), Path::new(config), Path::new(web), port.to_str().unwrap_or(""), Some(Path::new(node)))
                .and_then(|approval| runtime::serve_operations(&approval, Path::new(host), Path::new(worker), gate()))
            {
                Ok(()) => return ExitCode::SUCCESS,
                Err(error) => Err(error),
            }
        }
        _ => Err(storage("usage: teamharness-r5-sealed-api api SEAL GET PATH | serve SEAL | serve-operations --approve-write-root ROOT CONFIG WEB_OUT PORT HOST WORKER [--pi-node NODE] [--memory_limit MiB]")),
    };
    match result {
        Ok(body) => { println!("{body}"); ExitCode::SUCCESS }
        Err((code, message)) => { eprintln!("{}", json!({"error":code,"message":message})); ExitCode::FAILURE }
    }
}
