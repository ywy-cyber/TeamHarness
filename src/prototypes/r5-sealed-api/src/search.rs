use crate::{Reply, read_json, sqlite::Database, storage};
use regex::Regex;
use serde_json::{Value, json};
use std::{fmt::Write, sync::LazyLock};

const JS_SPACE: &str = r"\x09-\x0d\x20\u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}";
static SPACE: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("[{JS_SPACE}]+")).unwrap());
static BEARER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(&format!("(?i-u:Bearer)[{JS_SPACE}]+[^{JS_SPACE}]+")).unwrap());
static SECRET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"sk-[A-Za-z0-9_-]+").unwrap());

fn literal(value: &str) -> String {
    let mut encoded = String::from("CAST(x'");
    for byte in value.bytes() {
        write!(encoded, "{byte:02x}").expect("write SQL text to String");
    }
    encoded.push_str("' AS TEXT)");
    encoded
}

fn group(kind: &str) -> &[&str] {
    match kind {
        "task" => &["task_created", "task_updated", "task_closed"],
        "item" | "event" => &["event_created", "event_updated", "event_closed", "review_requested", "review_result"],
        "chat" => &["user", "speech", "chat", "team_broadcast"],
        "message" => &["direct_exchange"],
        "agent" => &["agent_added", "agent_removed", "agent_waiting"],
        "system" => &["system", "help"],
        _ => &[],
    }
}

fn session(db: &Database, name: &str) -> Reply {
    let rows = read_json(db, &format!("SELECT value FROM records
        WHERE substr(key,1,8)='session:' AND json_extract(value,'$.actor')={}
        ORDER BY coalesce(json_extract(value,'$.created_at'),0) DESC,key LIMIT 1", literal(name)))?;
    let record = rows.first().ok_or(("not_found", format!("没有 {name} 的会话")))?;
    let messages = record["messages"].as_array().ok_or_else(|| storage("invalid session messages"))?;
    let mut projected = Vec::new();
    for message in messages {
        let Some(blocks) = message["content"].as_array() else { continue };
        if record["teamRun"] == true && (message["teamInternal"] == true ||
            message["role"] == "assistant" && !blocks.iter().any(|block| block["type"] == "toolCall")) {
            continue;
        }
        let text = blocks.iter().filter(|block| block["type"] == "text")
            .map(|block| block["text"].as_str().unwrap_or_default()).collect::<Vec<_>>().join("\n");
        if !text.is_empty() {
            projected.push(json!({"role":message["role"],"text":text}));
        }
    }
    let recent = &projected[projected.len().saturating_sub(10)..];
    Ok(json!({"agent":name,"session_id":record["id"],"messages":recent}))
}

pub fn view(db: &Database, body: &Value) -> Reply {
    let invalid = |message: &str| ("view", message.to_owned());
    let limit = match &body["limit"] {
        Value::Null | Value::Bool(false) => 20,
        value if value.as_f64() == Some(0.0) => 20,
        value => value.as_f64().filter(|value| value.fract() == 0.0 && (1.0..=100.0).contains(value))
            .ok_or_else(|| invalid("limit须为1–100"))? as u64,
    };
    let raw = body["query"].as_str().unwrap_or_default();
    let normalized = BEARER.replace_all(raw, "Bearer [REDACTED]");
    let normalized = SECRET.replace_all(&normalized, "[REDACTED]");
    let needle = SPACE.find_iter(&normalized).next().filter(|matched| matched.start() == 0)
        .map_or(normalized.as_ref(), |matched| &normalized[matched.end()..]);
    let needle = SPACE.find_iter(needle).last().filter(|matched| matched.end() == needle.len())
        .map_or(needle, |matched| &needle[..matched.start()]);
    let mut filters = Vec::new();
    if !body["kinds"].is_null() {
        let kinds = body["kinds"].as_array().filter(|kinds| !kinds.is_empty())
            .ok_or_else(|| invalid("kinds须为非空数组"))?;
        let expanded = kinds.iter().flat_map(|kind| {
            let name = kind.as_str().unwrap_or_default();
            let group = group(name);
            if group.is_empty() { vec![literal(name)] } else { group.iter().map(|member| literal(member)).collect() }
        }).collect::<Vec<_>>().join(",");
        filters.push(format!("ledger_search.kind IN ({expanded})"));
    }
    for field in ["task_id", "event_id"] {
        if let Some(id) = body[field].as_str().filter(|id| !id.is_empty()) {
            filters.push(format!("ledger_search.{field}={}", literal(id)));
        }
    }
    if let Some(agent) = body["agent"].as_str().filter(|agent| !agent.is_empty()) {
        let agent = literal(agent);
        filters.push(format!("(s.source={agent} OR instr(s.index_text,{agent})>0)"));
    }
    let cursor = &body["cursor"];
    if !cursor.is_null() {
        let cursor = cursor.as_f64().or_else(|| cursor.as_str().and_then(|text| text.trim().parse::<f64>().ok()));
        filters.push(cursor.filter(|number| number.is_finite())
            .map_or_else(|| "0".into(), |number| format!("ledger_search.rowid<{number}")));
    }
    let ranked = needle.encode_utf16().count() >= 3;
    if ranked {
        let terms = SPACE.split(needle).map(|term| format!("\"{}\"", term.replace('"', "\"\"")))
            .collect::<Vec<_>>().join(" AND ");
        filters.push(format!("ledger_search MATCH {}", literal(&terms)));
    } else if !needle.is_empty() {
        let pattern = needle.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
        filters.push(format!("s.index_text LIKE {} ESCAPE '\\'", literal(&format!("%{pattern}%"))));
    }
    let where_clause = if filters.is_empty() { "1".into() } else { filters.join(" AND ") };
    let (score, order) = if ranked {
        ("bm25(ledger_search)", "bm25(ledger_search)")
    } else {
        ("0", "ledger_search.rowid DESC")
    };
    let hits = read_json(db, &format!("SELECT json_object('seq',ledger_search.rowid,
        'kind',ledger_search.kind,'ref_id',ledger_search.ref_id,'task_id',ledger_search.task_id,
        'event_id',ledger_search.event_id,'source',s.source,'summary',s.summary,'at',s.at,'score',{score})
        FROM ledger_search JOIN stream s ON s.seq=ledger_search.rowid
        WHERE {where_clause} ORDER BY {order} LIMIT {limit}"))?;
    let next_cursor = hits.last().map(|hit| &hit["seq"]);
    let mut result = json!({"query":needle,"hits":hits,"next_cursor":next_cursor});
    if let Some(names) = body["include_session"].as_array().filter(|names| !names.is_empty()) {
        let sessions = names.iter().map(|name| session(db, name.as_str().unwrap_or_default()))
            .collect::<Result<Vec<_>, _>>()?;
        result["sessions"] = json!(sessions);
    }
    Ok(result)
}
