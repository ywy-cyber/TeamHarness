//! P7：会话声明的 workspace 提示词文件可被模型自己改写，且**每次改写都版本化**。
//!
//! 归属规则（唯一来源）：目标文件只能来自 `conversation-config:<session>` 里
//! `workspace_prompt[agent]` 对**本 Agent** 的声明；没有声明、声明成别人的文件、
//! 声明成 harness 层文件或不是单段 basename，一律显式拒绝。
//!
//! 前置条件与错误码：会话必须显式配置（fallback 不算），且必须为本 Agent 声明一个
//! 合法的单段 basename；这两条缺失返回 `prompt_target_missing`。成员、保留名、与他人
//! 共用文件仍返回 `tool_permission`，路径非法返回 `path`。`self_review` 与
//! `update_workspace_prompt` 共用这一条判定链，档位只决定工具是否被授予。
//!
//! 版本化：`workspace_prompt_version` 表 append-only，按 `(session, agent, filename)`
//! 递增 `version`；回滚不删行，而是把旧版本的正文写成新版本（`kind='rollback'`）。
//!
//! 两个模型可见工具都走同一个 `commit`：`update_workspace_prompt`（整篇替换）与
//! `self_review`（把结构化反省追加成新的小节）。审计行由 `chat_tools` 统一落，
//! 控制面（版本读取/回滚）由 `control` 调用本模块。

use crate::{Host, now, session_config, sqlite::Value::{Integer, Text}, store_failure};
use serde_json::{Value, json};

/// 单篇上限沿用 `agents_md` 的 10000 字符（按 UTF-16 计，与 session_config 一致）。
pub const MAX_PROMPT_CHARS: usize = session_config::MAX_PROMPT_CHARS;
/// harness 层文件名：任何会话都不许把提示词指向它们，更不许改写。
pub const RESERVED: [&str; 3] = ["harness_system_prompt", "harness-system-prompt", "harness-system-prompt.mjs"];
pub const MAX_OBSERVATIONS: usize = 32;
pub const MAX_LINE_CHARS: usize = 2000;
pub const UPDATE_TOOL: &str = "update_workspace_prompt";
pub const SELF_REVIEW_TOOL: &str = "self_review";
/// 前置条件缺失（会话未显式配置 / 未给本 Agent 声明文件）用独立错误码：
/// 这不是"档位不允许写"，而是"还没声明可写的目标"，前端与模型都应能区分。
pub const TARGET_MISSING: &str = "prompt_target_missing";

/// 工具码 + 文本原因（`chat_tools` 只取码，控制面取文本）。
pub type Failure = (&'static str, String);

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

fn other_owner(config: &session_config::SessionConfig, agent: &str, filename: &str) -> bool {
    config.workspace_prompt.iter().any(|(owner, name)| owner != agent && name == filename)
}

/// 解析本 Agent 被允许改写的唯一文件名；所有越权判定都在这里，先于任何读写。
pub fn filename(host: &Host<'_>, agent: &str) -> Result<String, Failure> {
    let Some(config) = session_config::load(&host.db, host.session())
        .map_err(store_failure)? else {
        return Err((TARGET_MISSING, "会话没有显式配置，模型不得自行创建或改写 workspace 提示词文件".into()));
    };
    if !config.agents.iter().any(|name| name == agent) {
        return Err(("tool_permission", format!("{agent} 不是该会话的成员")));
    }
    let Some(filename) = config.workspace_prompt.get(agent).cloned() else {
        return Err((TARGET_MISSING, format!("会话未为本 Agent 声明 workspace 提示词文件：{agent}")));
    };
    if !session_config::valid_prompt_path(&filename) {
        return Err(("path", format!("workspace 提示词路径不合法（只接受单段 basename 或受管目录内的相对路径）：{filename}")));
    }
    if reserved(&filename) {
        return Err(("tool_permission", format!("harness 层提示词不允许被改写：{filename}")));
    }
    if other_owner(&config, agent, &filename) {
        return Err(("tool_permission", format!("该文件同时属于其他 Agent，不能改写：{filename}")));
    }
    Ok(filename)
}

/// 审计用：尽量取"本次尝试想改的那个文件名"，不做任何授权判定。
///
/// 正常配置走 `load`；配置整体非法（例如声明了 `../x`）时退回读原始记录，
/// 保证越权尝试的审计行仍能记下目标文件，而不是一个空串。
pub fn declared_filename(host: &Host<'_>, agent: &str) -> String {
    if let Ok(Some(config)) = session_config::load(&host.db, host.session()) {
        if let Some(filename) = config.workspace_prompt.get(agent) {
            return filename.clone();
        }
    }
    host.db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')",
        &[Text(&session_config::key(host.session()))]).ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|value| value["workspace_prompt"][agent].as_str().map(str::to_owned))
        .unwrap_or_default()
}

/// 解析本 Agent 被允许改写的唯一文件（正文一并读出）；任何越权都在这里被拒。
pub fn target(host: &Host<'_>, agent: &str) -> Result<Target, Failure> {
    let filename = filename(host, agent)?;
    let Some(workspace) = host.workspace_read.as_ref() else {
        return Err(("tool_permission", "宿主未持有工作区根目录".into()));
    };
    let content = match workspace.read_direct(&filename) {
        Ok(text) => text,
        Err(error) if error == "output_limit" =>
            return Err(("output_limit", "workspace 提示词文件超过读取上限".into())),
        // 文件尚不存在：允许由工具创建（版本从 v1 起）。
        Err(error) if error == "tool_permission" => String::new(),
        Err(error) => return Err(("path", format!("workspace 提示词文件不可读（{error}）"))),
    };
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

/// 版本小节用的 UTC 时间戳（毫秒 → `YYYY-MM-DDTHH:MM:SSZ`，不引第三方 crate）。
fn stamp(at: i64) -> String {
    let seconds = at.div_euclid(1000);
    let days = seconds.div_euclid(86_400);
    let within = seconds.rem_euclid(86_400);
    let (year, month, day) = civil_from_days(days);
    format!("{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z", within / 3600, (within % 3600) / 60, within % 60)
}

fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let shifted = days + 719_468;
    let era = shifted.div_euclid(146_097);
    let day_of_era = shifted.rem_euclid(146_097);
    let year_of_era = (day_of_era - day_of_era / 1_460 + day_of_era / 36_524 - day_of_era / 146_096) / 365;
    let year = year_of_era + era * 400;
    let day_of_year = day_of_era - (365 * year_of_era + year_of_era / 4 - year_of_era / 100);
    let mp = (5 * day_of_year + 2) / 153;
    let day = day_of_year - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    (if month <= 2 { year + 1 } else { year }, month, day)
}

/// 唯一落盘 + 记版本入口：写文件、追加版本行、返回回执。审计由调用方落。
pub fn commit(host: &Host<'_>, agent: &str, target: &Target, content: &str, kind: &str, reason: &str)
    -> Result<Value, Failure>
{
    let chars = bounded(content)?;
    let Some(workspace) = host.workspace_read.as_ref() else {
        return Err(("tool_permission", "宿主未持有工作区根目录".into()));
    };
    let bytes = workspace.write(&target.filename, content.as_bytes())
        .map_err(|error| ("path", format!("workspace 提示词写入失败（{error}）")))?;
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

fn string_list(value: &Value, field: &str) -> Result<Vec<String>, Failure> {
    let Some(items) = value.as_array() else {
        return Err(("arguments", format!("{field} 必须是字符串数组")));
    };
    if items.len() > MAX_OBSERVATIONS {
        return Err(("arguments", format!("{field} 最多 {MAX_OBSERVATIONS} 条")));
    }
    items.iter().map(|item| -> Result<String, Failure> {
        let text = item.as_str().filter(|text| !text.trim().is_empty())
            .ok_or_else(|| ("arguments", format!("{field} 只能是非空字符串")))?;
        if text.contains('\0') || text.encode_utf16().count() > MAX_LINE_CHARS {
            return Err(("arguments", format!("{field} 单条不得超过 {MAX_LINE_CHARS} 字符")));
        }
        Ok(text.trim().to_owned())
    }).collect()
}

/// `update_workspace_prompt`：整篇替换本 Agent 声明的那个文件。
pub fn update(host: &Host<'_>, agent: &str, args: &Value) -> Result<Value, Failure> {
    let object = args.as_object().ok_or(("arguments", "参数必须是对象".to_owned()))?;
    if object.keys().any(|key| !matches!(key.as_str(), "content" | "reason")) {
        return Err(("arguments", "只接受 content 与 reason".into()));
    }
    let content = object.get("content").and_then(Value::as_str)
        .ok_or(("arguments", "content 必须是字符串".to_owned()))?;
    let reason = object.get("reason").and_then(Value::as_str)
        .map(str::trim).filter(|reason| !reason.is_empty() && reason.encode_utf16().count() <= MAX_LINE_CHARS)
        .ok_or(("arguments", "reason 必须是 1..=2000 字符的原因说明".to_owned()))?;
    let target = target(host, agent)?;
    commit(host, agent, &target, content, "update", reason)
}

/// `self_review`：把结构化反省追加成新版本的一节；不改 harness 层，不越权，不超限。
pub fn self_review(host: &Host<'_>, agent: &str, args: &Value) -> Result<Value, Failure> {
    let object = args.as_object().ok_or(("arguments", "参数必须是对象".to_owned()))?;
    if object.keys().any(|key| !matches!(key.as_str(), "observations" | "prompt_rules" | "reason")) {
        return Err(("arguments", "只接受 observations、prompt_rules 与 reason".into()));
    }
    let observations = string_list(&object.get("observations").cloned().unwrap_or(Value::Null), "observations")?;
    let rules = string_list(&object.get("prompt_rules").cloned().unwrap_or(Value::Null), "prompt_rules")?;
    if observations.is_empty() && rules.is_empty() {
        return Err(("arguments", "自我反省至少要有一条观察或一条规则".into()));
    }
    let reason = object.get("reason").and_then(Value::as_str)
        .map(str::trim).filter(|reason| !reason.is_empty() && reason.encode_utf16().count() <= MAX_LINE_CHARS)
        .ok_or(("arguments", "reason 必须是 1..=2000 字符的原因说明".to_owned()))?;
    let target = target(host, agent)?;
    let at = now();
    let mut content = target.content.trim_end().to_owned();
    if !content.is_empty() {
        content.push_str("\n\n");
    }
    let stamp = stamp(at);
    content.push_str(&format!("## 自我反省 · {agent} · {stamp}\n"));
    if !observations.is_empty() {
        content.push_str("\n### 观察\n");
        for line in &observations {
            content.push_str(&format!("- {line}\n"));
        }
    }
    if !rules.is_empty() {
        content.push_str("\n### 提示词规则\n");
        for line in &rules {
            content.push_str(&format!("- {line}\n"));
        }
    }
    content.push_str(&format!("\n原因：{reason}\n"));
    commit(host, agent, &target, &content, "self_review", reason)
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
            FROM (SELECT * FROM workspace_prompt_version WHERE session=? AND agent=? AND filename=?
                ORDER BY version)),'[]')", &[Text(host.session()), Text(agent), Text(&filename)])
            .map_err(store_failure)?;
        serde_json::from_str::<Vec<Value>>(&raw).map_err(|error| ("tool_permission", error.to_string()))?
    } else {
        Vec::new()
    };
    let current_chars = host.workspace_read.as_ref()
        .and_then(|workspace| workspace.read_direct(&filename).ok())
        .map(|text| text.encode_utf16().count());
    Ok(json!({"session":host.session(), "agent":agent, "filename":filename,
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
    fn timestamps_are_utc_and_stable() {
        assert_eq!(stamp(0), "1970-01-01T00:00:00Z");
        assert_eq!(stamp(1_700_000_000_000), "2023-11-14T22:13:20Z");
        assert_eq!(stamp(1_709_164_800_000), "2024-02-29T00:00:00Z");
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

    #[test]
    fn string_lists_are_bounded_and_nonempty() {
        assert_eq!(string_list(&json!(["观察"]), "observations"), Ok(vec!["观察".to_owned()]));
        assert_eq!(string_list(&json!([""]), "observations").unwrap_err().0, "arguments");
        assert_eq!(string_list(&json!([]), "observations"), Ok(Vec::new()));
        assert_eq!(string_list(&json!("x"), "observations").unwrap_err().0, "arguments");
        let too_many: Vec<String> = (0..MAX_OBSERVATIONS + 1).map(|index| index.to_string()).collect();
        assert_eq!(string_list(&json!(too_many), "observations").unwrap_err().0, "arguments");
        assert_eq!(string_list(&json!(["x".repeat(MAX_LINE_CHARS + 1)]), "observations").unwrap_err().0, "arguments");
    }
}
