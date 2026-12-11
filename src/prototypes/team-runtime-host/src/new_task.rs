use crate::{Host, members, now, sqlite::Value::Text};
use regex::Regex;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;
use teamharness_parse_command::{Command, parse_command};

#[path = "user_commands.rs"]
mod user_commands;
#[path = "member_commands.rs"]
mod member_commands;

const JS_SPACE: &str = r"\x09-\x0d\x20\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
static SPACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("[{JS_SPACE}]")).unwrap());
static BEARER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("(?i-u:Bearer)[{JS_SPACE}]+[^{JS_SPACE}]+")).unwrap());
static SECRET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"sk-[A-Za-z0-9_-]+").unwrap());

fn utf16(units: &[u16]) -> Result<String, String> {
    String::from_utf16(units).map_err(|_| "command contains an unpaired UTF-16 surrogate".into())
}

fn redact(value: &str) -> String {
    let redacted = BEARER.replace_all(value, "Bearer [REDACTED]");
    SECRET.replace_all(&redacted, "[REDACTED]").into_owned()
}

pub fn admit(host: &Host<'_>, frame: &Value) -> Result<Value, String> {
    // 任何命令入口（新建任务、事项、成员增删）执行前都对账，避免用失效成员继续派发。
    members::reconcile(host)?;
    let raw = frame["text"].as_str().ok_or("expected command text")?;
    let raw = raw.trim_matches(|character: char| {
        let mut buffer = [0; 4];
        SPACE.is_match(character.encode_utf8(&mut buffer))
    });
    let run = match frame.get("run") {
        None => true,
        Some(value) => value.as_bool().ok_or("invalid run")?,
    };
    let key = frame.get("command_request_id").map(|value| {
        value.as_str().filter(|id| (1..=128).contains(&id.len()) &&
            id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte)))
            .ok_or("invalid command_request_id")
    }).transpose()?;
    let redacted = redact(raw);
    let operation = frame["op"].as_str().ok_or("expected user command operation")?;
    let parser_input = if operation == "new_task" { &redacted } else { raw };
    let parsed = parse_command(&parser_input.encode_utf16().collect::<Vec<_>>())
        .map_err(|error| error.message)?;
    let body = utf16(&parsed.raw)?;
    let (agents, title, goal, acceptance) = match parsed.command {
        Command::NewTask { agents, title, goal, acceptance } if operation == "new_task" =>
            (agents, title, goal, acceptance),
        Command::SatisfyTask { task_id, evidence } if operation == "satisfy_task" => {
            if key.is_some() { return Err("request_id".into()); }
            return user_commands::satisfy(host, &redacted, &task_id, &redact(&utf16(&evidence)?));
        }
        Command::Event { agents, task_id, title, spec } if operation == "event" => {
            if key.is_some() { return Err("request_id".into()); }
            return user_commands::event(host, &redacted, &agents, task_id.as_deref(),
                &redact(&utf16(&title)?), &redact(&utf16(&spec)?), run);
        }
        Command::AddAgent { agents } if operation == "add_agent" && key.is_none() =>
            return member_commands::change(host, operation, &redact(&body), &agents),
        Command::RemoveAgent { agents } if operation == "remove_agent" && key.is_none() =>
            return member_commands::change(host, operation, &redact(&body), &agents),
        Command::ListAgent if operation == "list_agent" && key.is_none() =>
            return member_commands::query(host, operation),
        Command::Help if operation == "help" && key.is_none() =>
            return member_commands::query(host, operation),
        _ => return Err("expected user task or event command".into()),
    };
    let roster = host.db.text(c"SELECT json_group_array(agent) FROM
        (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 ORDER BY agent)", &[Text(host.team())])?;
    let roster: Vec<String> = serde_json::from_str(&roster).map_err(|error| error.to_string())?;
    let selected = if agents.is_empty() { &roster } else { &agents };
    let (status, dispatch_agents) = host.command_eligibility(selected)?;
    let mut input = json!({
        "team":host.team(), "at":now(), "body":body, "agents":agents,
        "title":utf16(&title)?, "goal":utf16(&goal)?, "acceptance":utf16(&acceptance)?,
        "run":run, "status":status,
        "dispatchAgents":dispatch_agents,
    });
    if let Some(key) = key {
        let digest = Sha256::digest(key.as_bytes());
        let fingerprint = Sha256::digest(json!([raw, run]).to_string().as_bytes());
        input["key"] = json!(format!("command-receipt-v2:{digest:x}"));
        input["legacyKey"] = json!(format!("command-receipt:{key}"));
        input["fingerprint"] = json!(format!("{fingerprint:x}"));
    }
    if host.operations_pi.is_some() {
        teamharness_sqlite_new_task::submit_from_approved_host(&host.db, &input, host.generation)
    } else {
        teamharness_sqlite_new_task::submit(&host.db, &input, Some(host.generation))
    }
}
