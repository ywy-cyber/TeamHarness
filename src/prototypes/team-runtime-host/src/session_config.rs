//! P5：会话级配置（成员清单 + 每个成员的 workspace-prompt 文件声明）。
//!
//! 真相源约定：`conversation-config:<session>` 记录是**权威**；`ledger_roster` 只是它的
//! 投影。会话配置存在时，宿主在启动、成员原语与显式读写点把 roster 修成配置里的成员；
//! 配置不存在时保持旧行为（roster 为成员来源 + 默认文件名候选）。
//!
//! 本模块只做结构校验、记录读写与工作区文件解析（从宿主持有的工作区根 fd 出发），
//! 不组装 user 消息文本（那是 Node worker 的 `prompt-prefixes.mjs` 的职责）。
//!
//! 工作区绑定（P9）：配置新增可选 `workspace`（绝对规范路径）。会话创建时由
//! `r5-sealed-api` 校验并写入新会话库；宿主启动时只认这条记录里的路径，重做
//! canonicalize/符号链接校验后打开根，并确保 `<ws>/.teamharness/` 结构存在。
//! 未登记的路径永远不能成为工作区根。

use crate::{Host, now, sqlite::Value::{Integer, Text}};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

pub const KEY_PREFIX: &str = "conversation-config:";
/// 旧行为（现役 Node `project-instructions.mjs` 的候选顺序）的冻结快照；仅在没有显式
/// 会话配置时使用，显式配置里的文件名以配置为准。
pub const DEFAULT_FILES: [&str; 5] = ["AGENTS.override.md", "AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
pub const MAX_PROMPT_CHARS: usize = 10_000;
/// 受管 workspace 提示词目录（相对工作区根）。新会话的成员提示词一律落在这里。
pub const PROMPT_DIRECTORY: &str = crate::workspace_setup::PROMPT_DIR;

const CONFIG_FIELDS: [&str; 3] = ["agents", "workspace_prompt", "workspace"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionConfig {
    pub agents: Vec<String>,
    pub workspace_prompt: BTreeMap<String, String>,
    pub workspace: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspacePrompt {
    pub filename: String,
    pub text: String,
}

pub fn key(session: &str) -> String {
    format!("{KEY_PREFIX}{session}")
}

fn config_error(message: impl Into<String>) -> String {
    format!("config: {}", message.into())
}

fn valid_agent(agent: &str) -> bool {
    !agent.is_empty() && agent.len() <= 64 && !agent.chars().any(char::is_control) && !agent.contains(',')
}

/// Agent 名能否安全地用作文件名前缀：拒绝路径分隔符、`.`/`..` 与任何 `..` 片段。
pub fn safe_file_stem(agent: &str) -> bool {
    !agent.is_empty()
        && agent.len() <= 200
        && agent != "."
        && agent != ".."
        && !agent.contains("..")
        && !agent.contains('/')
        && !agent.contains('\\')
        && !agent.contains('\0')
        && !agent.chars().any(char::is_control)
}

/// 新会话为成员落地的提示词相对路径：`.teamharness/workspace-prompts/<agent>.md`。
pub fn prompt_path(agent: &str) -> Option<String> {
    safe_file_stem(agent).then(|| format!("{PROMPT_DIRECTORY}/{agent}.md"))
}

/// workspace 提示词声明：既接受旧配置的单段 basename（兼容），也接受新格式下
/// 受管目录内的相对路径 `.teamharness/workspace-prompts/<agent>.md`。
/// 绝对路径、`..`、空段、反斜杠、控制字符一律拒绝；带 `/` 的路径必须落在受管目录内，
/// 防止配置把任意相对路径当成提示词目标。
pub fn valid_prompt_path(name: &str) -> bool {
    if name.is_empty() || name.len() > 512 || name.starts_with('/') || name.starts_with('~')
        || name.contains('\\') || name.contains('\0') || name.chars().any(char::is_control)
    {
        return false;
    }
    let parts: Vec<&str> = name.split('/').collect();
    if parts.iter().any(|part| part.is_empty() || *part == "." || *part == ".."
        || part.contains("..") || part.len() > 255)
    {
        return false;
    }
    parts.len() == 1 || name.starts_with(&format!("{PROMPT_DIRECTORY}/"))
}

fn valid_workspace(path: &str) -> bool {
    if path.is_empty()
        || path.len() > 4096
        || path.contains('\0')
        || path.chars().any(char::is_control)
    {
        return false;
    }
    #[cfg(unix)]
    { path.starts_with('/') }
    #[cfg(windows)]
    {
        std::path::Path::new(path).is_absolute()
            && path.as_bytes().get(1) == Some(&b':')
            && !path.starts_with("\\\\") && !path.starts_with("//")
    }
}

/// 显式白名单：只接受 `agents` 与 `workspace_prompt`；`agents` 必填、不重复。
/// 读侧允许空成员（对账移除最后一名成员后会话仍保留），写入口继续要求非空。
fn validate_with(value: &Value, allow_empty: bool) -> Result<SessionConfig, String> {
    let object = value.as_object().ok_or_else(|| config_error("会话配置须为对象"))?;
    for field in object.keys() {
        if !CONFIG_FIELDS.contains(&field.as_str()) {
            return Err(config_error(format!("未知会话配置字段: {field}")));
        }
    }
    let agents = object.get("agents").and_then(Value::as_array)
        .ok_or_else(|| config_error("agents 须为数组"))?;
    if agents.is_empty() && !allow_empty {
        return Err(config_error("agents 不能为空"));
    }
    let mut unique = BTreeSet::new();
    for agent in agents {
        let name = agent.as_str().filter(|name| valid_agent(name))
            .ok_or_else(|| config_error("agents 只能是非空、不超过 64 字符的字符串"))?;
        if !unique.insert(name.to_owned()) {
            return Err(config_error(format!("agents 重复: {name}")));
        }
    }
    let mut workspace_prompt = BTreeMap::new();
    if let Some(mapping) = object.get("workspace_prompt") {
        let mapping = mapping.as_object()
            .ok_or_else(|| config_error("workspace_prompt 须为 Agent 到文件名的对象"))?;
        for (agent, filename) in mapping {
            if !unique.contains(agent) {
                return Err(config_error(format!("workspace_prompt 指向非成员 Agent: {agent}")));
            }
            let filename = filename.as_str().filter(|name| valid_prompt_path(name))
                .ok_or_else(|| config_error(format!(
                    "workspace_prompt 必须是单段 basename 或 {PROMPT_DIRECTORY}/ 下的相对路径: {agent}")))?;
            workspace_prompt.insert(agent.clone(), filename.to_owned());
        }
    }
    let workspace = match object.get("workspace") {
        None | Some(Value::Null) => None,
        Some(Value::String(path)) if valid_workspace(path) => Some(path.clone()),
        Some(_) => return Err(config_error("workspace 必须是绝对路径字符串")),
    };
    Ok(SessionConfig {agents: unique.into_iter().collect(), workspace_prompt, workspace})
}

/// 写入口的严格校验：成员增删只走 /add_agent /remove_agent，显式写配置不允许写空。
pub fn validate(value: &Value) -> Result<SessionConfig, String> {
    validate_with(value, false)
}

pub fn load(db: &crate::sqlite::Database, session: &str) -> Result<Option<SessionConfig>, String> {
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')",
        &[Text(&key(session))])?;
    if raw.is_empty() {
        return Ok(None);
    }
    let value: Value = serde_json::from_str(&raw)
        .map_err(|_| config_error("会话配置记录不是合法 JSON"))?;
    validate_with(&value, true).map(Some)
}

/// 写入规范化后的配置；内容相同则不写（幂等）。
pub fn write(db: &crate::sqlite::Database, session: &str, config: &SessionConfig) -> Result<bool, String> {
    // 没有绑定的旧会话不凭空写 `workspace:null`，保持记录形态与旧版本一致。
    let value = match &config.workspace {
        Some(workspace) => json!({"agents": config.agents, "workspace_prompt": config.workspace_prompt,
            "workspace": workspace}),
        None => json!({"agents": config.agents, "workspace_prompt": config.workspace_prompt}),
    }.to_string();
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')",
        &[Text(&key(session))])?;
    if raw == value {
        return Ok(false);
    }
    db.run(c"INSERT INTO records(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        &[Text(&key(session)), Text(&value)])?;
    if db.integer(c"SELECT changes()", &[])? != Some(1) {
        return Err("config: 会话配置写入未命中记录".into());
    }
    Ok(true)
}

pub fn roster(db: &crate::sqlite::Database, team: &str) -> Result<Vec<String>, String> {
    let raw = db.text(c"SELECT json_group_array(agent) FROM
        (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 ORDER BY agent)", &[Text(team)])?;
    serde_json::from_str(&raw).map_err(|error| error.to_string())
}

/// 冲突修复：配置为权威，把 roster 修成配置成员。只在宿主启动与成员变更事务里调用。
/// 修复是显式的（返回 `Some(true)` 表示确实改动了 roster），读侧不静默改库。
pub fn reconcile(db: &crate::sqlite::Database, team: &str, session: &str) -> Result<Option<SessionConfig>, String> {
    let Some(config) = load(db, session)? else { return Ok(None) };
    let active = roster(db, team)?;
    if active == config.agents {
        return Ok(Some(config));
    }
    let removed: Vec<String> = active.iter().filter(|agent| !config.agents.contains(agent)).cloned().collect();
    let at = now();
    db.immediate(|| {
        for agent in &config.agents {
            db.run(c"INSERT INTO ledger_roster(team_id,agent,active,joined_at) VALUES (?,?,1,?)
                ON CONFLICT(team_id,agent) DO UPDATE SET active=1",
                &[Text(team), Text(agent), Integer(at)])?;
        }
        for agent in &removed {
            db.run(c"UPDATE ledger_roster SET active=0 WHERE team_id=? AND agent=?",
                &[Text(team), Text(agent)])?;
            db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=? WHERE team_id=? AND agent=?",
                &[Integer(at), Text(team), Text(agent)])?;
            db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?",
                &[Text(team), Text(agent)])?;
            db.run(c"UPDATE team_dispatch SET status='discarded'
                WHERE agent=? AND status IN ('pending','claimed')", &[Text(agent)])?;
        }
        Ok(())
    })?;
    Ok(Some(config))
}

/// 把成员变更结果写回已有会话配置（没有配置时保持 fallback，不凭空创建）。
pub fn sync_agents(db: &crate::sqlite::Database, team: &str, session: &str) -> Result<bool, String> {
    let Some(mut config) = load(db, session)? else { return Ok(false) };
    let agents = roster(db, team)?;
    config.workspace_prompt.retain(|agent, _| agents.contains(agent));
    config.agents = agents;
    write(db, session, &config)
}

fn read_prompt(host: &Host<'_>, filename: &str) -> Result<Option<String>, String> {
    let Some(workspace) = host.workspace_read.as_ref() else {
        return Err("instructions: 会话声明了 workspace_prompt，但宿主未持有工作区根目录".into());
    };
    match workspace.read_direct(filename) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error == "output_limit" =>
            Err("context_limit: 工作区提示词文件超过读取上限".into()),
        Err(error) if error == "path" =>
            Err("instructions: 工作区提示词文件名不合法".into()),
        Err(error) if error == "not_text" =>
            Err("instructions: 工作区提示词文件不是 UTF-8 文本".into()),
        _ => Err(format!("instructions: 工作区提示词文件不可用: {filename}")),
    }
}

fn bounded(text: String) -> Result<String, String> {
    if text.encode_utf16().count() > MAX_PROMPT_CHARS {
        return Err("context_limit: 工作区提示词超过 10000 字符".into());
    }
    Ok(text)
}

/// 旧行为：按冻结候选顺序取第一个可读文件；文件不存在就跳过（与现役 Node 一致）。
fn fallback_prompt(host: &Host<'_>) -> Result<Option<WorkspacePrompt>, String> {
    let Some(workspace) = host.workspace_read.as_ref() else { return Ok(None) };
    for filename in DEFAULT_FILES {
        match workspace.read_direct(filename) {
            Ok(text) => return Ok(Some(WorkspacePrompt {filename: filename.to_owned(), text: bounded(text)?})),
            Err(error) if error == "tool_permission" => continue,
            Err(error) if error == "output_limit" =>
                return Err("context_limit: 工作区提示词文件超过读取上限".into()),
            Err(error) if error == "path" => continue,
            Err(_) => return Err(format!("instructions: 工作区提示词文件不可用: {filename}")),
        }
    }
    Ok(None)
}

/// 出站拼装时按会话配置解析工作区提示词。配置存在时：声明了文件就必须读得到
/// （缺失/越界/非普通文件显式报 `instructions`），未声明则该成员没有 workspace 前缀。
pub fn workspace_prompt(host: &Host<'_>, agent: &str) -> Result<Option<WorkspacePrompt>, String> {
    let config = load(&host.db, host.session())?;
    let filename = config.as_ref().and_then(|value| value.workspace_prompt.get(agent)).map(String::as_str).unwrap_or("session");
    if let Some(text) = crate::workspace_prompt::latest(host,agent,filename)? {
        return Ok(Some(WorkspacePrompt {filename: filename.to_owned(),text}));
    }
    match config {
        Some(config) => match config.workspace_prompt.get(agent) {
            Some(filename) => read_prompt(host, filename)?
                .map(|text| bounded(text).map(|text| WorkspacePrompt {filename: filename.clone(), text}))
                .transpose(),
            None => Ok(None),
        },
        None => fallback_prompt(host),
    }
}

fn file_view(host: &Host<'_>, agent: &str) -> Value {
    match workspace_prompt(host, agent) {
        Ok(Some(prompt)) => json!({"agent":agent,"filename":prompt.filename,"available":true,
            "chars":prompt.text.encode_utf16().count()}),
        Ok(None) => json!({"agent":agent,"filename":null,"available":false,"reason":"none"}),
        Err(error) => {
            let (code, message) = error.split_once(':').unwrap_or(("instructions", error.as_str()));
            json!({"agent":agent,"filename":null,"available":false,"reason":code,"message":message.trim_start()})
        }
    }
}

/// 读投影：返回权威来源、有效成员与有效文件（显式配置或 fallback），并报告一致性。
pub fn view(host: &Host<'_>) -> Result<Value, String> {
    let roster = roster(&host.db, host.team())?;
    let config = load(&host.db, host.session())?;
    let (source, agents, mapping) = match &config {
        Some(config) => ("explicit", config.agents.clone(), config.workspace_prompt.clone()),
        None => ("fallback", roster.clone(), BTreeMap::new()),
    };
    let files = agents.iter().map(|agent| {
        let mut entry = file_view(host, agent);
        if config.is_none() {
            if let Some(name) = entry["filename"].as_str() {
                entry["filename"] = json!(name);
            }
        }
        entry
    }).collect::<Vec<_>>();
    // 当前生效文本与读失败原因分开给：读不到时只出现在 errors 里，绝不落成空串。
    let mut text = serde_json::Map::new();
    let mut errors = serde_json::Map::new();
    for agent in &agents {
        match workspace_prompt(host, agent) {
            Ok(Some(prompt)) => { text.insert(agent.clone(), json!(prompt.text)); }
            Ok(None) => {}
            Err(error) => { errors.insert(agent.clone(), error_view(&error)); }
        }
    }
    Ok(json!({
        "session": host.session(),
        "source": source,
        "workspace": config.as_ref().and_then(|config| config.workspace.clone()),
        "agents": agents,
        "roster": roster,
        "consistent": config.as_ref().is_none_or(|config| config.agents == roster),
        "workspace_prompt": mapping,
        "workspace_prompt_text": text,
        "workspace_prompt_errors": errors,
        "files": files,
    }))
}

fn error_view(error: &str) -> Value {
    let (code, message) = error.split_once(':').unwrap_or(("instructions", error));
    json!({"error":code, "message":message.trim_start()})
}

/// 显式设置：成员必须与当前 roster 完全一致（成员增删只走 /add_agent /remove_agent，
/// 由它们在同一事务里写回配置），因此这里只改文件声明，不制造第二套成员变更路径。
/// `workspace` 只在创建会话时绑定；已绑定的工作区不允许经配置写入改走别的根。
pub fn set(host: &Host<'_>, value: &Value) -> Result<Value, String> {
    let next = validate(value)?;
    let current = effective(host)?;
    if next.workspace != current.workspace {
        return Err(config_error("workspace 只能在新建会话时绑定，不能经配置写入更换"));
    }
    commit(host, next)
}

/// 当前生效配置：显式配置优先；旧会话按 roster + 空映射（尚未固化），与 `view` 的取法一致。
fn effective(host: &Host<'_>) -> Result<SessionConfig, String> {
    match load(&host.db, host.session())? {
        Some(config) => Ok(config),
        None => Ok(SessionConfig {agents: roster(&host.db, host.team())?, workspace_prompt: BTreeMap::new(),
            workspace: None}),
    }
}

/// PATCH 的语义：只允许改 `workspace_prompt`；`agents` 只作为成员一致性回显（必须与当前
/// 生效成员完全相同）。文件名/成员/未知字段的校验仍然只走本文件的 `validate`。
pub fn patch(host: &Host<'_>, value: &Value) -> Result<Value, String> {
    let object = value.as_object().ok_or_else(|| config_error("会话配置补丁须为对象"))?;
    for field in object.keys() {
        if !CONFIG_FIELDS.contains(&field.as_str()) {
            return Err(config_error(format!("未知会话配置字段: {field}")));
        }
    }
    if object.contains_key("workspace") {
        return Err(config_error("workspace 只能在新建会话时绑定，不能经配置补丁更换"));
    }
    let Some(mapping) = object.get("workspace_prompt") else {
        return Err(config_error("补丁只能修改 workspace_prompt；成员增删请用 /add_agent 与 /remove_agent"));
    };
    let current = effective(host)?;
    if let Some(agents) = object.get("agents") {
        // 复用同一份 agents 校验（非空、唯一、合法 Agent 名），再要求与当前成员一致。
        let agents = validate(&json!({"agents": agents, "workspace_prompt": {}}))?.agents;
        if agents != current.agents {
            return Err(config_error("agents 必须与当前会话成员一致；成员增删请用 /add_agent 与 /remove_agent"));
        }
    }
    let mut config = validate(&json!({"agents": current.agents, "workspace_prompt": mapping}))?;
    // 补丁只改文件声明，绑定关系原样保留。
    config.workspace = current.workspace;
    commit(host, config)
}

fn commit(host: &Host<'_>, config: SessionConfig) -> Result<Value, String> {
    // 写入口也按现有配置修一次 roster：外部漂移不必等重启，配置为权威的规则不只在启动时成立。
    reconcile(&host.db, host.team(), host.session())?;
    let roster = roster(&host.db, host.team())?;
    if config.agents != roster {
        return Err(config_error("agents 必须与当前会话成员一致；成员增删请用 /add_agent 与 /remove_agent"));
    }
    let changed = host.db.immediate(|| write(&host.db, host.session(), &config))?;
    let mut receipt = view(host)?;
    receipt["changed"] = json!(changed);
    Ok(receipt)
}

/// 会话创建后首次绑定工作区：只认 `conversation-config` 里登记的绝对路径，打开根时
/// 重做 canonicalize / 非符号链接 / 目录校验（与 `--approve-write-root` 同一口径），
/// 然后确保 `<ws>/.teamharness/`、`config.toml` 与提示词目录存在。
pub fn bind_workspace(host: &mut Host<'_>) -> Result<Option<Value>, String> {
    let Some(config) = load(&host.db, host.session())? else { return Ok(None) };
    let Some(path) = config.workspace.clone() else { return Ok(None) };
    let root = crate::workspace_read::WorkspaceRoot::open_path(Path::new(&path))
        .map_err(|error| format!("workspace: {error}"))?;
    let setup = crate::workspace_setup::ensure(&root)
        .map_err(|error| format!("workspace: {error}"))?;
    host.workspace_read = Some(root);
    let prompts = materialize_prompts(host, &config.agents)?;
    Ok(Some(json!({
        "path": path,
        "directory_created": setup.directory_created,
        "config_created": setup.config_created,
        "prompts": prompts,
    })))
}

/// `/add_agent` 成功后为新增成员落地空提示词：文件不存在才创建（0 字节），已有文件不动，
/// 并在同一事务里把相对路径写回配置。未绑定工作区的旧会话保持旧行为（不落文件）。
pub fn ensure_agent_prompts(host: &Host<'_>, agents: &[String]) -> Result<Value, String> {
    materialize_prompts(host, agents)
}

fn materialize_prompts(host: &Host<'_>, agents: &[String]) -> Result<Value, String> {
    let Some(mut config) = load(&host.db, host.session())? else {
        return Ok(json!({"created":[], "reason":"no_explicit_config"}));
    };
    if config.workspace.is_none() {
        return Ok(json!({"created":[], "reason":"workspace_not_bound"}));
    }
    let Some(root) = host.workspace_read.as_ref() else {
        return Err("workspace: 会话已绑定工作区，但宿主没有打开根目录".into());
    };
    let mut created = Vec::new();
    for agent in agents {
        let canonical = prompt_path(agent)
            .ok_or_else(|| format!("workspace: Agent 名称不能用作提示词文件名: {agent}"))?;
        match config.workspace_prompt.get(agent) {
            // 已有声明：不覆盖。受管目录里的文件若被删除则补回空文件，旧 basename 声明不动。
            Some(existing) if existing != &canonical => continue,
            Some(_) => {}
            None => {
                config.workspace_prompt.insert(agent.clone(), canonical.clone());
                created.push(agent.clone());
            }
        }
        crate::workspace_setup::ensure_empty_file(root, &canonical)
            .map_err(|error| format!("workspace: {error}"))?;
        if crate::workspace_prompt::latest(host,agent,&canonical)?.is_none() {
            let seed = bounded(root.read_direct(&canonical)?)?;
            host.db.run(c"INSERT INTO workspace_prompt_version(version,session,agent,filename,content,kind,reason,ts)
                VALUES (0,?,?,?,?,'initial','workspace',?)",
                &[Text(host.session()),Text(agent),Text(&canonical),Text(&seed),Integer(now())])?;
        }
    }
    let changed = if created.is_empty() { false } else { write(&host.db, host.session(), &config)? };
    Ok(json!({"created": created, "changed": changed}))
}

/// 显式迁移：把 fallback 会话固化成配置；文件声明取当前可读的默认候选（没有就不声明）。
pub fn migrate(host: &Host<'_>) -> Result<Value, String> {
    if load(&host.db, host.session())?.is_some() {
        let mut receipt = view(host)?;
        receipt["migrated"] = json!(false);
        return Ok(receipt);
    }
    let agents = roster(&host.db, host.team())?;
    let mut workspace_prompt = BTreeMap::new();
    if let Some(workspace) = host.workspace_read.as_ref() {
        for agent in &agents {
            for filename in DEFAULT_FILES {
                if workspace.read_direct(filename).is_ok() {
                    workspace_prompt.insert(agent.clone(), filename.to_owned());
                    break;
                }
            }
        }
    }
    let config = validate(&json!({"agents": agents, "workspace_prompt": workspace_prompt}))?;
    let changed = host.db.immediate(|| write(&host.db, host.session(), &config))?;
    let mut receipt = view(host)?;
    receipt["migrated"] = json!(changed);
    Ok(receipt)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_fields_duplicates_and_bad_filenames() {
        assert!(validate(&json!({"agents":["A"]})).is_ok());
        assert!(validate(&json!({"agents":["A"],"workspace_prompt":{"A":"SCOPE.md"}})).is_ok());
        assert!(validate(&json!({"agents":["A"],"other":1})).is_err());
        assert!(validate(&json!({"agents":[]})).is_err());
        assert!(validate(&json!({"agents":["A","A"]})).is_err());
        assert!(validate(&json!({"agents":["A"],"workspace_prompt":{"B":"x.md"}})).is_err());
        for bad in ["../AGENTS.md", "dir/AGENTS.md", "dir\\AGENTS.md", "..", ".", "a..b", "", ".hidden/",
            "/etc/passwd", ".teamharness/../escape.md", "other/workspace.md"] {
            assert!(validate(&json!({"agents":["A"],"workspace_prompt":{"A":bad}})).is_err(), "{bad}");
        }
        for good in ["AGENTS.md", "TEAM.override.md", "工作区.md"] {
            assert!(validate(&json!({"agents":["A"],"workspace_prompt":{"A":good}})).is_ok(), "{good}");
        }
        let managed = ".teamharness/workspace-prompts/A.md";
        assert!(valid_prompt_path(managed));
        assert!(validate(&json!({"agents":["A"],"workspace_prompt":{"A":managed}})).is_ok());
    }

    #[test]
    fn workspace_must_be_an_absolute_path_string() {
        let (good, foreign) = if cfg!(windows) {
            ("D:\\TeamHarness\\workspace", "/tmp/ws")
        } else {
            ("/tmp/ws", "D:\\TeamHarness\\workspace")
        };
        let config = validate(&json!({"agents":["A"],"workspace":good})).unwrap();
        assert_eq!(config.workspace.as_deref(), Some(good));
        assert_eq!(validate(&json!({"agents":["A"]})).unwrap().workspace, None);
        for bad in [json!("ws"), json!("./ws"), json!(""), json!(1), json!("/tmp/\u{0}"), json!(foreign)] {
            assert!(validate(&json!({"agents":["A"],"workspace":bad})).is_err(), "{bad}");
        }
    }

    #[test]
    fn managed_prompt_paths_are_per_agent() {
        assert_eq!(prompt_path("A").as_deref(), Some(".teamharness/workspace-prompts/A.md"));
        assert_eq!(prompt_path("阿青").as_deref(), Some(".teamharness/workspace-prompts/阿青.md"));
        assert!(prompt_path("../x").is_none());
        assert!(prompt_path("a/b").is_none());
    }

    #[test]
    fn canonical_agents_are_sorted_and_stable() {
        let config = validate(&json!({"agents":["B","A"],"workspace_prompt":{"B":"b.md","A":"a.md"}})).unwrap();
        assert_eq!(config.agents, vec!["A".to_owned(), "B".to_owned()]);
        assert_eq!(config.workspace_prompt["A"], "a.md");
    }
}
