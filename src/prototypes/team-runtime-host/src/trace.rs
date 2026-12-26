//! 运行轨迹（runtime trace）：把宿主可见的 run / step 写进 `runtime_trace`。
//!
//! 表结构与行语义对齐现役 Node `src/infrastructure/trace.mjs`：
//! 单表 `runtime_trace(seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL)`，
//! `event` 是 JSON，字段集由 `contracts/trace.schema.json` 固定。写入只发生在宿主
//! 真正驱动一次派发（run）时，不做历史回填，也不改写任何既有行。
//!
//! 脱敏沿用两条 Node 口径：
//! 1. `trace.mjs` 的标识符白名单：`agent_id` / `tool_name` 只在匹配
//!    `^[a-zA-Z0-9_.-]{1,64}$` 时才写，否则 `agent_id` 写 `null`、`tool_name` 整个字段省略；
//! 2. `config.mjs` 的 `redact`：`Bearer <token>` → `Bearer [REDACTED]`、`sk-…` → `[REDACTED]`。
//! 行内不落消息正文、工具参数、工具结果或错误文本，只落契约允许的字段，所以结构上
//! 就没有承载敏感串的位置；`redact` 是在标识符字段上再做一层防御。

use crate::sqlite::{Database, Value::{Integer, Text}};
use regex::Regex;
use serde_json::{Value, json};
use std::sync::LazyLock;

static BEARER: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u:Bearer)[\t-\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+[^\t-\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+")
        .expect("valid bearer redaction"));
static SECRET: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"sk-[A-Za-z0-9_-]+").expect("valid secret redaction"));
static HTTP_URL_CREDENTIALS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"(?i)(https?://)[^\s/?#"'<>|]*@"#).expect("valid URL credential redaction"));

pub fn has_http_url_credentials(text: &str) -> bool {
    HTTP_URL_CREDENTIALS.is_match(text)
}

/// `config.mjs::redact` 的同口径实现。
pub fn redact(text: &str) -> String {
    let url = HTTP_URL_CREDENTIALS.replace_all(text, "${1}[REDACTED]@");
    let bearer = BEARER.replace_all(&url, "Bearer [REDACTED]");
    SECRET.replace_all(&bearer, "[REDACTED]").into_owned()
}

/// `trace.mjs` 的标识符白名单：ASCII 字母数字与 `_.-`，长度 1–64。
pub fn identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
}

/// 一次运行的因果根：`run_id == root.step_id`，工具步骤的 `parent_step_id` 指向它。
#[derive(Clone, Debug)]
pub struct Run {
    pub id: String,
    pub agent: Option<String>,
}

/// 幂等建表 + 读端版本标记。Node 在 `Trace.initialize()` 里写同名标记，Rust 写同样
/// 的 `1`，既有 `/api/v2/trace` 读投影（要求该标记）才能读到清空表后的新行。
pub fn ensure_schema(db: &Database) -> Result<(), String> {
    db.immediate(|| {
        db.run(c"CREATE TABLE IF NOT EXISTS runtime_trace (seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL)", &[])?;
        db.run(c"INSERT INTO records(key,value) VALUES('runtime-trace:version','1') ON CONFLICT(key) DO NOTHING", &[])
    })
}

fn append(db: &Database, event: &Value) -> Result<(), String> {
    let text = event.to_string();
    db.run(c"INSERT INTO runtime_trace(event) VALUES (?)", &[Text(&text)])
}

/// 随机 UUID v4：用 SQLite 的 `randomblob` 取熵，不引入新依赖。
fn fresh_id(db: &Database) -> Result<String, String> {
    let raw = db.text(c"SELECT lower(hex(randomblob(16)))", &[])?;
    let mut hex = raw.into_bytes();
    if hex.len() != 32 {
        return Err("invalid random blob".into());
    }
    hex[12] = b'4';
    hex[16] = match hex[16] {
        b'0' | b'1' | b'2' | b'3' => b'8',
        b'4' | b'5' | b'6' | b'7' => b'9',
        b'8' | b'9' | b'a' | b'b' => b'a',
        _ => b'b',
    };
    let hex = String::from_utf8(hex).map_err(|error| error.to_string())?;
    Ok(format!("{}-{}-{}-{}-{}", &hex[0..8], &hex[8..12], &hex[12..16], &hex[16..20], &hex[20..32]))
}

/// 首个 run 用会话 id（Node 同一规则），该会话已有轨迹则另开新 run id，
/// 避免同会话多次运行被前端按 `run_id` 合并成一条。
fn run_id(db: &Database, dispatch: i64) -> Result<String, String> {
    let session = db.text(c"SELECT coalesce((SELECT session_id FROM team_dispatch WHERE id=?),'')",
        &[Integer(dispatch)])?;
    if !session.is_empty()
        && db.integer(c"SELECT 1 FROM runtime_trace WHERE json_extract(event,'$.run_id')=? LIMIT 1",
            &[Text(&session)])?.is_none()
    {
        return Ok(session);
    }
    fresh_id(db)
}

/// run 开始：`agent_id` 走标识符白名单，`step_id = run_id`、`parent_step_id = null`。
pub fn begin(db: &Database, dispatch: i64, agent: &str, at: i64) -> Result<Run, String> {
    let id = run_id(db, dispatch)?;
    let run = Run { id: id.clone(), agent: identifier(agent).then(|| redact(agent)) };
    append(db, &json!({"agent_id":run.agent.clone(), "run_id":id, "step_id":run.id.clone(),
        "parent_step_id":Value::Null, "kind":"run_started", "at":at}))?;
    Ok(run)
}

/// 工具步骤开始：返回本步骤 id（同一调用的结束行复用它）。
pub fn tool_started(db: &Database, run: &Run, name: &str, at: i64) -> Result<String, String> {
    let step = fresh_id(db)?;
    let mut event = json!({"agent_id":run.agent.clone(), "run_id":run.id.clone(), "step_id":step,
        "parent_step_id":run.id.clone(), "kind":"tool_started", "at":at});
    if identifier(name) {
        event["tool_name"] = json!(redact(name));
    }
    append(db, &event)?;
    Ok(step)
}

/// 工具步骤结束：成功为 `tool_finished`；失败为 `tool_failed` + 契约错误码。
pub fn tool_finished(db: &Database, run: &Run, step: &str, name: &str, code: Option<&str>, at: i64)
    -> Result<(), String>
{
    let (kind, mut event) = match code {
        None => ("tool_finished", json!({})),
        Some(code) => ("tool_failed", json!({"code":code})),
    };
    event["agent_id"] = json!(run.agent.clone());
    event["run_id"] = json!(run.id.clone());
    event["step_id"] = json!(step);
    event["parent_step_id"] = json!(run.id.clone());
    event["kind"] = json!(kind);
    event["at"] = json!(at);
    if identifier(name) {
        event["tool_name"] = json!(redact(name));
    }
    append(db, &event)
}

fn terminal(db: &Database, run: &Run, kind: &str, code: Option<&str>, at: i64) -> Result<(), String> {
    let mut event = json!({"agent_id":run.agent.clone(), "run_id":run.id.clone(), "step_id":run.id.clone(),
        "parent_step_id":Value::Null, "kind":kind, "at":at});
    if let Some(code) = code {
        event["code"] = json!(code);
    }
    append(db, &event)
}

pub fn finished(db: &Database, run: &Run, at: i64) -> Result<(), String> {
    terminal(db, run, "run_finished", None, at)
}

pub fn failed(db: &Database, run: &Run, code: &str, at: i64) -> Result<(), String> {
    terminal(db, run, "run_failed", Some(code), at)
}

pub fn cancelled(db: &Database, run: &Run, code: &str, at: i64) -> Result<(), String> {
    terminal(db, run, "run_cancelled", Some(code), at)
}

/// 工具失败分类（`trace.mjs::toolFailure`）：仅保留明确列出的诊断码。
pub fn tool_failure_code(error: &str) -> &'static str {
    match error {
        "unknown" => "unknown_outcome",
        "arguments" => "invalid_tool_arguments",
        "tool_timeout" => "tool_timeout",
        "memory_limit" => "memory_limit",
        "disk_pressure" => "disk_pressure",
        "bash_memory_limit" => "bash_memory_limit",
        "exec_failed" => "exec_failed",
        "edit_mismatch" => "edit_mismatch",
        _ => "tool_error",
    }
}

/// run 失败码映射（`trace.mjs::modelFailure` 与 `legacyFailure` 的显式分支）：
/// 供应商侧 `http_*` → `provider_error`；其余未列出的码 → `runtime_error`。
pub fn failure_code(reason: &str) -> &'static str {
    match reason {
        "memory_wait_timeout" => "memory_wait_timeout",
        "worker_memory_limit" => "worker_memory_limit",
        "malformed_tool_arguments" => "malformed_tool_arguments",
        "truncated_tool_call" | "output_limit" | "compaction_length" => "output_limit",
        "compaction_empty" => "provider_protocol_error",
        "missing_key" | "missing_credential" => "missing_credential",
        "turn_limit" => "turn_limit",
        "context_limit" => "context_limit",
        "control_stop" => "control_stop",
        "network_denied" => "network_denied",
        "runtime_busy" => "runtime_error",
        "tool_error" | "not_found" => "tool_error",
        "provider_timeout" => "provider_timeout",
        "provider_transport_error" => "provider_transport_error",
        "provider_protocol_error" => "provider_protocol_error",
        "provider_in_band_error" => "provider_in_band_error",
        "provider_error" => "provider_error",
        _ if reason.strip_prefix("http_").is_some_and(|rest| !rest.is_empty()
            && rest.bytes().all(|byte| byte.is_ascii_digit())) => "provider_error",
        _ => "runtime_error",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identifier_matches_node_allowlist() {
        assert!(identifier("A"));
        assert!(identifier("read_file"));
        assert!(identifier("team_task.v2-x"));
        assert!(!identifier(""));
        assert!(!identifier("组员"));
        assert!(!identifier("with space"));
        assert!(!identifier(&"a".repeat(65)));
    }

    #[test]
    fn redact_follows_config_rules() {
        assert_eq!(redact("Authorization: Bearer sk-abc_DEF-1"),
            "Authorization: Bearer [REDACTED]");
        assert_eq!(redact("token sk-live-123456"), "token [REDACTED]");
        assert_eq!(redact("HTTPS://name:example@host.test"), "HTTPS://[REDACTED]@host.test");
        assert_eq!(redact("no secret here"), "no secret here");
    }

    #[test]
    fn failure_codes_follow_trace_mappings() {
        assert_eq!(failure_code("http_500"), "provider_error");
        assert_eq!(failure_code("http_401"), "provider_error");
        assert_eq!(failure_code("provider_timeout"), "provider_timeout");
        assert_eq!(failure_code("provider_transport_error"), "provider_transport_error");
        assert_eq!(failure_code("provider_protocol_error"), "provider_protocol_error");
        assert_eq!(failure_code("provider_in_band_error"), "provider_in_band_error");
        assert_eq!(failure_code("tool_error"), "tool_error");
        assert_eq!(failure_code("not_found"), "tool_error");
        assert_eq!(failure_code("output_limit"), "output_limit");
        assert_eq!(failure_code("missing_key"), "missing_credential");
        assert_eq!(failure_code("turn_limit"), "turn_limit");
        assert_eq!(failure_code("pi_failed"), "runtime_error");
        assert_eq!(failure_code("runtime_busy"), "runtime_error");
        assert_eq!(failure_code("http_"), "runtime_error");
        assert_eq!(tool_failure_code("arguments"), "invalid_tool_arguments");
        assert_eq!(tool_failure_code("unknown"), "unknown_outcome");
        assert_eq!(tool_failure_code("tool_timeout"), "tool_timeout");
        assert_eq!(tool_failure_code("exec_failed"), "exec_failed");
        assert_eq!(tool_failure_code("edit_mismatch"), "edit_mismatch");
        assert_eq!(tool_failure_code("exec_denied"), "tool_error");
    }
}
