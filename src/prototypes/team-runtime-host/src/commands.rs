use crate::{Host, members};
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;
use teamharness_parse_command::{Command, parse_command};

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

pub fn redact(value: &str) -> String {
    let redacted = BEARER.replace_all(value, "Bearer [REDACTED]");
    SECRET.replace_all(&redacted, "[REDACTED]").into_owned()
}

pub fn admit(host: &Host<'_>, frame: &Value) -> Result<Value, String> {
    members::reconcile(host)?;
    let raw = frame["text"].as_str().ok_or("expected command text")?;
    let raw = raw.trim_matches(|character: char| {
        let mut buffer = [0; 4];
        SPACE.is_match(character.encode_utf8(&mut buffer))
    });
    let operation = frame["op"].as_str().ok_or("expected user command operation")?;
    if operation == "compact" {
        return member_commands::compact(host, raw);
    }
    if operation == "commander_permission" {
        return member_commands::commanders(host, raw);
    }
    let parsed = parse_command(&raw.encode_utf16().collect::<Vec<_>>())
        .map_err(|error| error.message)?;
    let body = utf16(&parsed.raw)?;
    match parsed.command {
        Command::AddAgent { agents } if operation == "add_agent" =>
            return member_commands::change(host, operation, &redact(&body), &agents),
        Command::RemoveAgent { agents } if operation == "remove_agent" =>
            return member_commands::change(host, operation, &redact(&body), &agents),
        Command::ListAgent if operation == "list_agent" =>
            return member_commands::query(host, operation),
        Command::Help if operation == "help" =>
            return member_commands::query(host, operation),
        _ => Err("expected member command".into()),
    }
}
