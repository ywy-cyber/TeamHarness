use crate::{read_json, sqlite::Database, storage};
use serde_json::{Value, json};
use std::{fs::{self, File, OpenOptions}, io, path::{Path, PathBuf}};
use teamharness_permission_policy as policy;

type Failure = (&'static str, String);

pub struct Approval {
    pub root: PathBuf,
    pub config: PathBuf,
    pub web: PathBuf,
    pub port: u16,
    pub pi: Option<PiApproval>,
}

pub struct PiApproval {
    pub node: PathBuf,
    pub presets: Value,
    pub workspace: PathBuf,
    pub workspace_identity: String,
}

fn canonical(path: &Path, directory: bool) -> Result<PathBuf, Failure> {
    let metadata = fs::symlink_metadata(path).map_err(storage)?;
    let resolved = path.canonicalize().map_err(storage)?;
    if resolved.as_os_str() != path.as_os_str() && !crate::platform::canonical_matches(path, &resolved)
        || if directory { !metadata.is_dir() } else { !metadata.is_file() }
    {
        return Err(storage("operation paths must be absolute canonical files or directories"));
    }
    Ok(resolved)
}

impl Approval {
    pub fn new(root: &Path, config: &Path, web: &Path, port: &str) -> Result<Self, Failure> {
        Self::with_pi(root, config, web, port, None)
    }

    pub fn with_pi(root: &Path, config: &Path, web: &Path, port: &str, node: Option<&Path>) -> Result<Self, Failure> {
        let root = canonical(root, false)?;
        let config = canonical(config, false)?;
        let web = canonical(web, true)?;
        canonical(&web.join("index.html"), false)?;
        let port = port.parse::<u16>().ok().filter(|port| *port != 0)
            .ok_or_else(|| storage("an explicit nonzero loopback port is required"))?;
        let pi = if let Some(node) = node {
            let node = canonical(node, false)?;
            let (presets, workspace) = crate::config_validate::check_config(&config)?;
            let workspace_identity = pin_workspace(&workspace)?;
            Some(PiApproval { node, presets, workspace, workspace_identity })
        } else {
            let settings: Value = serde_json::from_slice(&fs::read(&config).map_err(storage)?).map_err(storage)?;
            crate::presets(settings)?;
            None
        };
        Ok(Self { root, config, web, port, pi })
    }
}

fn pin_workspace(path: &Path) -> Result<String, Failure> {
    let entry = fs::symlink_metadata(path).map_err(storage)?;
    let canonical = path.canonicalize().map_err(storage)?;
    if entry.file_type().is_symlink() || !entry.is_dir()
        || !crate::platform::canonical_matches(path, &canonical)
    {
        return Err(storage("approved workspace root must be an absolute canonical directory"));
    }
    let info = crate::platform::file_info(path).map_err(storage)?;
    if !info.is_dir || info.reparse {
        return Err(storage("approved workspace root is not a canonical directory"));
    }
    Ok(format!("{}:{}", info.identity.0, info.identity.1))
}

pub fn tool_catalog() -> Value {
    let entries = [
        ("broadcast_to_team", "向团队广播消息，或向用户汇报进展。"),
        ("send_message_to_team_member", "向指定团队成员发送消息。"),
        ("reply_message", "回复发给自己的点对点消息，正文不进入群聊。"),
        ("handoff", "把控制权交还用户并说明原因，不用于普通进度汇报。"),
        ("stop_working", "结束本轮工作并说明原因。"),
        ("team_task", "读取或更新任务，只有用户可创建和结项。"),
        ("team_event", "创建、读取或更新事项与计划。"),
        ("satisfy_item", "申请事项结项，指定另一名 Agent 核查。"),
        ("review_item", "审查事项并给出结论。"),
        ("view", "检索团队记录与会话信息。"),
        ("read", "读取允许访问的文件。"),
        ("write", "创建或覆盖文件。"),
        ("edit", "精确修改文件内容。"),
        ("exec", "执行命令；受平台与调用时策略约束。"),
    ];
    let required = |name: &str| policy::REQUIRED_TOOLS.contains(&name);
    json!(entries.iter().map(|(name, description)| json!({
        "name": name, "description": description, "required": required(name)
    })).collect::<Vec<_>>())
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value.and_then(Value::as_array).map(|items| items.iter().filter_map(Value::as_str)
        .map(str::to_owned).collect()).unwrap_or_default()
}

/// 成员工具投影：不调用 Node。默认工具来自 Agent 版本（未指定时全部可选），
/// 会话成员设置只收窄可选工具；会话权限不删减清单，执行时再拒绝。
/// `_node` 保留参数只为兼容调用点，投影本身不再需要 Node。
pub fn project_member_tools(_node: &Path, config: &Path, scope: Value, _workspace_read: bool)
    -> Result<Value, Failure> {
    let document: Value = serde_json::from_slice(&fs::read(config).map_err(storage)?).map_err(storage)?;
    let actor = scope["actor"].as_str().ok_or_else(|| storage("member tool projection missing actor"))?;
    let Some(version) = scope.get("agentVersion").filter(|value| !value.is_null()) else {
        return Err(("not_found", "Agent 预设不存在".into()));
    };
    let profile_name = version["profile"].as_str().ok_or_else(|| storage("agent version missing profile"))?;
    let profiles = document["profiles"].as_object().ok_or_else(|| storage("config missing profiles"))?;
    let raw = profiles.get(profile_name).ok_or_else(|| ("not_found", "Agent 预设不存在".into()))?;
    let profile = crate::config_validate::resolve_profile(&document, profile_name, raw)?;
    let role_network = match scope["roleProfile"].as_str().and_then(|name| profiles.get(name).map(|v| (name, v))) {
        Some((name, raw)) => crate::config_validate::resolve_profile(&document, name, raw)?["network"] == json!(true),
        None => true,
    };
    if profile["network"] != json!(true) || !role_network {
        return Ok(offline_member_tools());
    }
    let defaults = policy::default_optional_tools(Some(version));
    let member_settings = scope.get("memberSettings").filter(|value| value.is_object());
    let member = member_settings.and_then(|value| value.get("tools")).and_then(Value::as_array)
        .map(|items| items.iter().filter_map(Value::as_str).map(str::to_owned).collect::<Vec<_>>());
    let tools: Vec<String> = defaults.iter().filter(|tool| member.as_ref()
        .is_none_or(|selected| selected.iter().any(|name| name == *tool))).cloned().collect();
    let available_skills = teamharness_agent_library::skills::effective(version, &Value::Null);
    let skills = teamharness_agent_library::skills::effective(version, &scope["memberSettings"]);
    let member_prompt = member_settings.and_then(|value| value.get("personal_prompt")).and_then(Value::as_str);
    let personal_prompt = member_prompt
        .or_else(|| version.get("personal_prompt").and_then(Value::as_str))
        .or_else(|| version.get("prompt").and_then(Value::as_str))
        .unwrap_or_default()
        .to_owned();
    let reasoning_effort = member_settings.and_then(|value| value.get("reasoning_effort")).and_then(Value::as_str)
        .unwrap_or("default");
    let model_reasoning_effort = profile.get("reasoning_effort").and_then(Value::as_str).unwrap_or("default");
    let revision = member_settings.and_then(|value| value.get("revision")).and_then(Value::as_u64).unwrap_or(0);
    // 保留旧原型中 profile 的额外工具（如有）但不授予 core 之外未注册项。
    let declared = strings(profile.get("tools"));
    let unsupported: Vec<&str> = declared.iter().map(String::as_str)
        .filter(|name| !policy::REQUIRED_TOOLS.contains(name) && !policy::OPTIONAL_TOOLS.contains(name))
        .collect();
    Ok(json!({
        "agent": actor,
        "revision": revision,
        "tools": tools,
        "available_skills": available_skills,
        "skills": skills,
        "skills_inherited": member_settings.is_none_or(|s| s.get("skills").is_none()),
        "available_tools": defaults,
        "core_tools": policy::REQUIRED_TOOLS,
        "required_tools": policy::REQUIRED_TOOLS,
        "tool_catalog": tool_catalog(),
        "defaults": {"tools": defaults},
        "granted_tools": defaults,
        "active_tools": tools,
        "unsupported_tools": unsupported,
        "restricted_tools": [],
        "availability": "configured",
        "writable": false,
        "personal_prompt": personal_prompt,
        "personal_prompt_inherited": member_prompt.is_none(),
        "reasoning_effort": reasoning_effort,
        "reasoning_options": ["default", "off", "low", "medium", "high", "max"],
        "model_reasoning_effort": model_reasoning_effort,
    }))
}

pub fn offline_member_tools() -> Value {
    json!({"tools":[], "available_tools":[], "core_tools":[], "defaults":{"tools":[]},
        "unsupported_tools":[], "restricted_tools":[], "granted_tools":[], "active_tools":[],
        "availability":"offline", "writable":false})
}

pub fn check_queue(db: &Database) -> Result<(), Failure> {
    let seals = read_json(db, "SELECT value FROM records WHERE key='fixture:r5-sealed'")?;
    if !seals.is_empty() { return Err(storage("sealed database cannot be used as a writer")); }
    let outstanding = read_json(db, "SELECT json_object('status',status,'count',count(*)) FROM team_dispatch
        WHERE status NOT IN ('finished','discarded') GROUP BY status ORDER BY status")?;
    if !outstanding.is_empty() {
        return Err(storage(format!("operator must reconcile nonterminal dispatches before startup: {outstanding:?}")));
    }
    let sessions = read_json(db, "SELECT json(count(*)) FROM records WHERE substr(key,1,8)='session:'
        AND (coalesce(json_extract(value,'$.status'),'') NOT IN ('idle','ended','error','paused','cancelled','interrupted')
        OR coalesce(json_type(value,'$.pendingTools'),'')!='array' OR json_array_length(value,'$.pendingTools')>0)")?;
    if sessions.as_slice() != [serde_json::json!(0)] {
        return Err(storage("operator must reconcile active execution records before startup"));
    }
    let work = read_json(db, "SELECT json(EXISTS(SELECT 1 FROM ledger_agent_wait)
        OR EXISTS(SELECT 1 FROM ledger_agent_state WHERE state NOT IN ('idle','error'))
        OR EXISTS(SELECT 1 FROM records WHERE substr(key,1,5)='task:' AND coalesce(json_extract(value,'$.deleted'),0)=0
            AND coalesce(json_extract(value,'$.status'),'') NOT IN ('todo','review','done','paused','blocked','cancelled')))")?;
    if work.as_slice() != [serde_json::json!(0)] {
        return Err(storage("operator must reconcile outstanding wait, agent or task records before startup"));
    }
    Ok(())
}

pub fn lease(path: &Path) -> Result<File, Failure> {
    let file = match crate::platform::create_private(path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            canonical(path, false)?;
            OpenOptions::new().write(true).open(path).map_err(storage)?
        }
        Err(error) => return Err(storage(error)),
    };
    let actual = file.metadata().map_err(storage)?;
    let entry = crate::platform::file_info(path).map_err(storage)?;
    if !actual.is_file() || !entry.is_file || entry.reparse || entry.links != 1
        || entry.identity != crate::platform::file_identity(&file).map_err(storage)?
    {
        return Err(storage("operations writer lock path or identity mismatch"));
    }
    file.try_lock().map_err(|error| storage(format!("physical database lock: {error}")))?;
    Ok(file)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn member_projection_defaults_to_all_optional_tools_and_never_filters_by_mode() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let path = std::env::temp_dir().join(format!("teamharness-r5-projection-{}-{nonce}.json", std::process::id()));
        fs::write(&path, json!({"providers":{"ds":{"network":true}},"profiles":{"deepseek":{"provider":"ds","tools":["read"]}}}).to_string()).unwrap();
        let scope = json!({"actor":"A","saved":true,"permissionMode":"read-only",
            "agentVersion":{"id":"A","version":1,"profile":"deepseek"},"roleProfile":"deepseek"});
        let result = project_member_tools(Path::new(""), &path, scope.clone(), true).unwrap();
        assert_eq!(result["tools"], json!(["read", "write", "edit", "exec"]));
        assert_eq!(result["available_tools"], json!(["read", "write", "edit", "exec"]));
        assert_eq!(result["core_tools"], json!(policy::REQUIRED_TOOLS));
        assert_eq!(result["restricted_tools"], json!([]));

        let mut narrowed = scope.clone();
        narrowed["memberSettings"] = json!({"tools":["read"],"personal_prompt":"会话级提示词",
            "reasoning_effort":"medium","revision":2});
        let result = project_member_tools(Path::new(""), &path, narrowed, true).unwrap();
        assert_eq!(result["tools"], json!(["read"]));
        assert_eq!(result["available_tools"], json!(["read", "write", "edit", "exec"]));
        assert_eq!(result["personal_prompt"], "会话级提示词");
        assert_eq!(result["personal_prompt_inherited"], false);
        assert_eq!(result["reasoning_effort"], "medium");
        assert_eq!(result["model_reasoning_effort"], "default");
        assert_eq!(result["reasoning_options"], json!(["default", "off", "low", "medium", "high", "max"]));
        assert_eq!(result["revision"], 2);

        let mut explicit = scope;
        explicit["agentVersion"]["tools"] = json!(["read", "exec"]);
        let result = project_member_tools(Path::new(""), &path, explicit, true).unwrap();
        assert_eq!(result["tools"], json!(["read", "exec"]));
        assert_eq!(result["available_tools"], json!(["read", "exec"]));
        let _ = fs::remove_file(path);
    }
}
