use crate::{Host, now, session_config, sqlite::Value::{Integer, Text}, store_failure};
use serde_json::{Value, json};

/// 单篇上限沿用 `agents_md` 的 10000 字符（按 UTF-16 计，与 session_config 一致）。
pub const MAX_PROMPT_CHARS: usize = session_config::MAX_PROMPT_CHARS;
/// harness 层文件名：任何会话都不许把提示词指向它们，更不许改写。
pub const RESERVED: [&str; 3] = ["harness_system_prompt", "harness-system-prompt", "harness-system-prompt.mjs"];
pub const MAX_LINE_CHARS: usize = 2000;

/// 工具码 + 文本原因（`chat_tools` 只取码，控制面取文本）。
pub type Failure = (&'static str, String);

pub fn commanders(host: &Host<'_>) -> Result<Vec<String>, String> {
    let raw = host.db.text(c"SELECT json_group_array(agent) FROM (SELECT agent FROM ledger_roster
        JOIN records ON key='commander:'||agent AND value='true'
        WHERE team_id=? AND active=1 ORDER BY agent)", &[Text(host.team())])?;
    serde_json::from_str(&raw).map_err(|error| error.to_string())
}

pub fn names(agents: &[String]) -> String {
    if agents.is_empty() { "未指定".into() } else { format!("@{}", agents.join("、@")) }
}

pub fn fixed(agents: &[String], agent: &str) -> String {
    let mut text = format!("当前会话指挥官：{}。以最新的工作规范和指挥官名单为准。", names(agents));
    if agents.iter().any(|name| name == agent) {
        text.push_str("\n你具有指挥官权限，可用 update_workspace_prompt 调整其他成员的工作规范，用 send_message 指派和协调工作。不得超出用户授权。");
    }
    text
}

pub fn snapshot(host: &Host<'_>, agent: &str) -> Result<Value, String> {
    let fixed = fixed(&commanders(host)?,agent);
    let prompt = session_config::workspace_prompt(host,agent)?.unwrap_or_else(||
        session_config::WorkspacePrompt {filename:"session".into(),text:String::new()});
    Ok(json!({"filename":prompt.filename,"text":prompt.text,"fixed":fixed}))
}

pub fn latest(host: &Host<'_>, agent: &str, filename: &str) -> Result<Option<String>, String> {
    let raw = host.db.text(c"SELECT coalesce((SELECT json_quote(content) FROM workspace_prompt_version
        WHERE session=? AND agent=? AND filename=? ORDER BY version DESC LIMIT 1),'null')",
        &[Text(host.session()), Text(agent), Text(filename)])?;
    serde_json::from_str(&raw).map_err(|error| error.to_string())
}

pub fn update(host: &Host<'_>, actor: Option<&str>, args: &Value) -> Result<Value, Failure> {
    let agent = match args.get("agent") {
        Some(value) => value.as_str(),
        None => actor,
    }.ok_or(("arguments", "需要成员名称".into()))?;
    if let Some(author) = actor {
        if author != agent && !commanders(host).map_err(store_failure)?.iter().any(|name| name == author) {
            return Err(("tool_permission", "仅指挥官可以修改他人的工作规范".into()));
        }
    }
    let content = args["content"].as_str().ok_or(("arguments","需要工作规范正文".into()))?;
    let target = target(host, agent)?;
    let current = next_version(&host.db,host.session(),agent,&target.filename).map_err(store_failure)? - 1;
    if args.get("expected_version").is_some_and(|version| version.as_i64()!=Some(current)) {
        return Err(("edit_mismatch","工作规范已更新，请重新打开配置后再保存".into()));
    }
    let mut result = commit(host, agent, &target, content, "update", actor.unwrap_or("user"))?;
    result["agent"] = json!(agent);
    Ok(result)
}

pub fn ensure_schema(db: &crate::sqlite::Database) -> Result<(), String> {
    db.run(c"CREATE TABLE IF NOT EXISTS workspace_prompt_version(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        version INTEGER NOT NULL,
        session TEXT NOT NULL,
        agent TEXT NOT NULL,
        filename TEXT NOT NULL,
        content TEXT NOT NULL,
        kind TEXT NOT NULL,
        reason TEXT NOT NULL,
        ts INTEGER NOT NULL)", &[])?;
    db.run(c"CREATE UNIQUE INDEX IF NOT EXISTS workspace_prompt_version_scope
        ON workspace_prompt_version(session, agent, filename, version)", &[])
}

fn table_exists(db: &crate::sqlite::Database) -> Result<bool, String> {
    Ok(db.integer(c"SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_prompt_version'",
        &[])?.is_some())
}

pub fn reserved(filename: &str) -> bool {
    let lowered = filename.to_ascii_lowercase();
    RESERVED.iter().any(|reserved| lowered == **reserved || lowered.contains("harness_system_prompt"))
}

pub struct Target {
    pub filename: String,
    pub content: String,
}

pub fn filename(host: &Host<'_>, agent: &str) -> Result<String, Failure> {
    if !session_config::roster(&host.db,host.team()).map_err(store_failure)?.iter().any(|name| name == agent) {
        return Err(("tool_permission", format!("{agent} 不是当前会话成员")));
    }
    let Some(config) = session_config::load(&host.db, host.session())
        .map_err(store_failure)? else {
        return Ok("session".into());
    };
    if !config.agents.iter().any(|name| name == agent) {
        return Err(("tool_permission", format!("{agent} 不是该会话的成员")));
    }
    let Some(filename) = config.workspace_prompt.get(agent).cloned() else {
        return Ok("session".into());
    };
    if !session_config::valid_prompt_path(&filename) {
        return Err(("path", format!("workspace 提示词路径不合法（只接受单段 basename 或受管目录内的相对路径）：{filename}")));
    }
    if reserved(&filename) {
        return Err(("tool_permission", format!("harness 层提示词不允许被改写：{filename}")));
    }
    Ok(filename)
}

/// 解析本 Agent 被允许改写的唯一文件（正文一并读出）；任何越权都在这里被拒。
pub fn target(host: &Host<'_>, agent: &str) -> Result<Target, Failure> {
    let filename = filename(host, agent)?;
    let content = session_config::workspace_prompt(host, agent).map_err(store_failure)?
        .map(|prompt| prompt.text).unwrap_or_default();
    Ok(Target { filename, content })
}

fn bounded(content: &str) -> Result<usize, Failure> {
    let chars = content.encode_utf16().count();
    if chars > MAX_PROMPT_CHARS {
        return Err(("output_limit", format!("workspace 提示词超过 {MAX_PROMPT_CHARS} 字符（当前 {chars}）")));
    }
    if content.contains('\0') {
        return Err(("arguments", "workspace 提示词不得包含 NUL".into()));
    }
    Ok(chars)
}

/// 行级 diff 摘要：公共前缀/后缀之外的行数变化 + 字符变化。
pub fn diff(old: &str, new: &str) -> Value {
    let old_lines: Vec<&str> = old.lines().collect();
    let new_lines: Vec<&str> = new.lines().collect();
    let prefix = old_lines.iter().zip(new_lines.iter()).take_while(|(left, right)| left == right).count();
    let room = old_lines.len().min(new_lines.len()).saturating_sub(prefix);
    let suffix = old_lines.iter().rev().zip(new_lines.iter().rev())
        .take_while(|(left, right)| left == right).count().min(room);
    let removed = old_lines.len().saturating_sub(prefix + suffix);
    let added = new_lines.len().saturating_sub(prefix + suffix);
    let chars = new.chars().count() as i64;
    let delta = chars - old.chars().count() as i64;
    json!({"added_lines":added, "removed_lines":removed, "common_prefix_lines":prefix,
        "chars":chars, "delta_chars":delta,
        "preview":new.chars().take(200).collect::<String>()})
}

fn next_version(db: &crate::sqlite::Database, session: &str, agent: &str, filename: &str) -> Result<i64, String> {
    let max = db.integer(c"SELECT coalesce(max(version),0) FROM workspace_prompt_version
        WHERE session=? AND agent=? AND filename=?", &[Text(session), Text(agent), Text(filename)])?;
    max.unwrap_or(0).checked_add(1).ok_or_else(|| "version overflow".to_owned())
}

pub fn commit(host: &Host<'_>, agent: &str, target: &Target, content: &str, kind: &str, reason: &str)
    -> Result<Value, Failure>
{
    let chars = bounded(content)?;
    let bytes = content.len();
    let summary = diff(&target.content, content);
    let version = host.db.immediate(|| {
        ensure_schema(&host.db)?;
        let version = next_version(&host.db, host.session(), agent, &target.filename)?;
        host.db.run(c"INSERT INTO workspace_prompt_version(version,session,agent,filename,content,kind,reason,ts)
            VALUES (?,?,?,?,?,?,?,?)", &[Integer(version), Text(host.session()), Text(agent),
            Text(&target.filename), Text(content), Text(kind), Text(reason), Integer(now())])?;
        Ok(version)
    }).map_err(store_failure)?;
    Ok(json!({"applied":true, "version":version, "filename":target.filename, "kind":kind,
        "chars":chars, "bytes":bytes, "diff":summary}))
}

/// 控制面：本 Agent 在该会话里的版本清单（不含正文，避免把整篇塞进列表）。
pub fn versions(host: &Host<'_>, args: &Value) -> Result<Value, Failure> {
    let agent = args.get("agent").and_then(Value::as_str)
        .ok_or(("arguments", "需要 agent".to_owned()))?;
    // 只读入口不要求宿主持有工作区根：读投影只需要归属声明与版本表。
    let filename = filename(host, agent)?;
    let rows = if table_exists(&host.db).map_err(store_failure)? {
        let raw = host.db.text(c"SELECT coalesce((SELECT json_group_array(json_object(
                'version',version,'agent',agent,'filename',filename,'chars',length(content),
                'kind',kind,'reason',reason,'ts',ts))
            FROM (SELECT * FROM workspace_prompt_version WHERE session=? AND agent=? AND filename=? AND version>0
                ORDER BY version)),'[]')", &[Text(host.session()), Text(agent), Text(&filename)])
            .map_err(store_failure)?;
        serde_json::from_str::<Vec<Value>>(&raw).map_err(|error| ("tool_permission", error.to_string()))?
    } else {
        Vec::new()
    };
    let current = target(host,agent)?;
    let commanders = commanders(host).map_err(store_failure)?;
    let current_chars = current.content.encode_utf16().count();
    Ok(json!({"session":host.session(), "agent":agent, "filename":filename,
        "content":current.content,"fixed":fixed(&commanders,agent),"commanders":commanders,
        "version":rows.last().map(|row|&row["version"]).cloned().unwrap_or(json!(0)),
        "versions":rows, "current_chars":current_chars}))
}

/// 控制面：按版本读回正文（必须属于本会话 + 本 Agent + 本文件）。
pub fn version(host: &Host<'_>, args: &Value) -> Result<Value, Failure> {
    let agent = args.get("agent").and_then(Value::as_str)
        .ok_or(("arguments", "需要 agent".to_owned()))?;
    let number = args.get("version").and_then(Value::as_i64).filter(|version| *version >= 1)
        .ok_or(("arguments", "version 必须是正整数".to_owned()))?;
    let filename = filename(host, agent)?;
    if !table_exists(&host.db).map_err(store_failure)? {
        return Err(("not_found", format!("版本不存在：v{number}")));
    }
    let raw = host.db.text(c"SELECT coalesce((SELECT json_object('version',version,'agent',agent,
            'filename',filename,'content',content,'kind',kind,'reason',reason,'ts',ts)
        FROM workspace_prompt_version WHERE session=? AND agent=? AND filename=? AND version=?),'null')",
        &[Text(host.session()), Text(agent), Text(&filename), Integer(number)])
        .map_err(store_failure)?;
    let record: Value = serde_json::from_str(&raw).map_err(|error| ("tool_permission", error.to_string()))?;
    if record.is_null() {
        return Err(("not_found", format!("版本不存在：v{number}")));
    }
    Ok(record)
}

/// 控制面：回滚 = 把旧版本正文写成新版本（append-only，历史不删不改）。
pub fn rollback(host: &Host<'_>, args: &Value) -> Result<Value, Failure> {
    let agent = args.get("agent").and_then(Value::as_str)
        .ok_or(("arguments", "需要 agent".to_owned()))?;
    let number = args.get("version").and_then(Value::as_i64).filter(|version| *version >= 1)
        .ok_or(("arguments", "version 必须是正整数".to_owned()))?;
    let reason = args.get("reason").and_then(Value::as_str).map(str::trim)
        .filter(|reason| !reason.is_empty() && reason.encode_utf16().count() <= MAX_LINE_CHARS)
        .unwrap_or("按版本回滚");
    let source = version(host, &json!({"agent":agent,"version":number}))?;
    let content = source["content"].as_str().ok_or(("tool_permission", "版本正文缺失".to_owned()))?;
    let target = target(host, agent)?;
    let mut receipt = commit(host, agent, &target, content, "rollback", reason)?;
    receipt["restored_from"] = json!(source["version"]);
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_reports_added_and_removed_lines() {
        let base = "line1\nline2\nline3\n";
        let appended = "line1\nline2\nline3\nline4\n";
        let summary = diff(base, appended);
        assert_eq!(summary["added_lines"], 1);
        assert_eq!(summary["removed_lines"], 0);
        let replaced = diff(base, "line1\nchanged\nline3\n");
        assert_eq!(replaced["added_lines"], 1);
        assert_eq!(replaced["removed_lines"], 1);
        assert_eq!(diff(base, base)["added_lines"], 0);
    }

    #[test]
    fn reserved_names_and_bounds_are_explicit() {
        assert!(reserved("harness_system_prompt.md"));
        assert!(reserved("HARNESS-SYSTEM-PROMPT.mjs"));
        assert!(reserved("harness-system-prompt.mjs"));
        assert!(!reserved("AGENTS.md"));
        assert_eq!(bounded(&"x".repeat(MAX_PROMPT_CHARS)), Ok(MAX_PROMPT_CHARS));
        assert_eq!(bounded(&"x".repeat(MAX_PROMPT_CHARS + 1)).unwrap_err().0, "output_limit");
        assert_eq!(bounded("a\0b").unwrap_err().0, "arguments");
    }

}
