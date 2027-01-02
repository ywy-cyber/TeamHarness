//! 会话权限档位与工具过滤的唯一实现。
//!
//! 三档：`read-only` / `workspace-write` / `full-access`（`danger-full-access` 为别名）。
//! 档位只收紧，profile 的 `tools` 始终是上限，成员设置只能再收窄。
//! 本模块不实现逐命令审批；宿主在启动 Bash 前选定对应执行后端。

use serde_json::{Value, json};
use std::collections::BTreeSet;

pub const STORAGE_KEY: &str = "conversation-permission";

pub fn session_limit() -> i64 {
    std::env::var("TEAMHARNESS_SESSION_LIMIT").ok()
        .and_then(|raw| raw.parse().ok()).filter(|limit| (1..=16).contains(limit)).unwrap_or(8)
}

pub fn session_concurrency(saved: Option<i64>) -> i64 {
    let limit = session_limit();
    saved.filter(|value| (1..=limit).contains(value)).unwrap_or(3).min(limit)
}

/// Harness 必需的团队工具：始终装载，不受会话权限或 Agent 可选工具配置影响。
pub const REQUIRED_TOOLS: [&str; 6] = [
    "update_workspace_prompt",
    "broadcast", "send_message", "stop_working", "trace", "ask_for_confirmation",
];
/// 已注册的可选工具：Agent 新建未指定时默认全部装载；会话权限只在调用时放行或拒绝。
pub const OPTIONAL_TOOLS: [&str; 4] = ["read", "write", "edit", "bash"];

pub const DEFAULT_MODE: Mode = Mode::WorkspaceWrite;
pub const MODES: [Mode; 3] = [Mode::ReadOnly, Mode::WorkspaceWrite, Mode::FullAccess];
/// 会改落地状态的工具：`read-only` 档一律不授予（含提示词改写与自我反省）。
pub const WRITE_TOOLS: [&str; 2] = ["write", "edit"];
pub const MODE_SENSITIVE_TOOLS: [&str; 4] =
    ["read", "write", "edit", "bash"];
const RETIRED_TOOLS: [&str; 13] = ["self_review", "team_task", "team_event", "broadcast_to_team", "send_message_to_team_member",
    "reply_message", "handoff", "satisfy_item", "review_item", "view", "exec", "list_directory", "background_wait"];
/// full-access 的操作员闸门：宿主必须被显式启用，默认关闭。
pub const FULL_ACCESS_FLAG: &str = "--enable-full-access";
pub const FULL_ACCESS_ENV: &str = "TEAMHARNESS_ENABLE_FULL_ACCESS";
pub const OPERATOR_NOT_ENABLED: &str = "operator_not_enabled";

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Mode {
    ReadOnly,
    WorkspaceWrite,
    FullAccess,
}

impl Mode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read-only",
            Self::WorkspaceWrite => "workspace-write",
            Self::FullAccess => "full-access",
        }
    }

    /// 接受三个档位名，以及 Codex 的 `danger-full-access` 别名。
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim() {
            "read-only" => Some(Self::ReadOnly),
            "workspace-write" => Some(Self::WorkspaceWrite),
            "full-access" | "danger-full-access" => Some(Self::FullAccess),
            _ => None,
        }
    }

    /// 未设置（`None`）= 缺省档；显式值可以是 JSON 字符串（`"read-only"`）或裸串。
    pub fn from_record(value: Option<&str>) -> Result<Self, String> {
        let Some(raw) = value.map(str::trim).filter(|raw| !raw.is_empty()) else {
            return Ok(DEFAULT_MODE);
        };
        let raw = match serde_json::from_str::<Value>(raw) {
            Ok(Value::String(text)) => text,
            Ok(_) | Err(_) => raw.to_owned(),
        };
        Self::parse(&raw).ok_or_else(|| format!("非法会话权限档位: {raw}"))
    }

    /// 存储用的显式值（JSON 字符串）。
    pub fn encode(self) -> String {
        json!(self.as_str()).to_string()
    }
}

/// 操作员闸门：`full-access` 只有在宿主被显式启用时才可选、才真正生效。
///
/// 默认关闭；启用方式是宿主启动参数 `--enable-full-access` 或环境变量
/// `TEAMHARNESS_ENABLE_FULL_ACCESS=1`。闸门关闭时，`full-access` 在 `available_modes`
/// 里是 `available:false` + 原因码 `operator_not_enabled`，且实际执行档回落到 `workspace-write`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Gate {
    full_access: bool,
}

impl Gate {
    pub const CLOSED: Self = Self { full_access: false };

    pub const fn open(full_access: bool) -> Self {
        Self { full_access }
    }

    pub const fn full_access(self) -> bool {
        self.full_access
    }

    /// 启动参数优先，其次环境变量；两者都没有 = 关闭。
    pub fn from_environment<S: AsRef<str>>(arguments: impl IntoIterator<Item = S>) -> Self {
        let flagged = arguments.into_iter().any(|argument| argument.as_ref() == FULL_ACCESS_FLAG);
        let exported = std::env::var(FULL_ACCESS_ENV).ok()
            .is_some_and(|value| matches!(value.trim(), "1" | "true" | "yes"));
        Self { full_access: flagged || exported }
    }

    /// 档位准入：只有 `full-access` 受闸门约束。
    pub fn admits(self, mode: Mode) -> Result<(), &'static str> {
        if mode == Mode::FullAccess && !self.full_access { Err(OPERATOR_NOT_ENABLED) } else { Ok(()) }
    }

    pub fn require(self, mode: Mode) -> Result<(), String> {
        self.admits(mode).map_err(|code| format!("{} 需要操作员显式启用（{code}）", mode.as_str()))
    }

    /// 未开闸门时的实际执行档；写入边界与 Bash 都按这个档位走。
    pub fn effective(self, mode: Mode) -> Mode {
        if mode == Mode::FullAccess && !self.full_access { Mode::WorkspaceWrite } else { mode }
    }
}

/// 默认档位名。
pub fn default_mode() -> &'static str {
    DEFAULT_MODE.as_str()
}

pub fn invalid_patch() -> String {
    "仅支持 read-only、workspace-write、full-access（danger-full-access 作为 full-access 别名）".to_owned()
}

/// 唯一校验入口：patch 必须恰好是 `{"mode": <档位>}`。
pub fn parse_patch(patch: &Value) -> Result<Mode, String> {
    let object = patch.as_object().ok_or_else(invalid_patch)?;
    if object.len() != 1 {
        return Err(invalid_patch());
    }
    let raw = object.get("mode").and_then(Value::as_str).ok_or_else(invalid_patch)?;
    Mode::parse(raw).ok_or_else(invalid_patch)
}

/// 档位对单个工具的否决原因；`None` 表示不额外收紧。
pub fn deny_reason(mode: Mode, tool: &str) -> Option<&'static str> {
    if RETIRED_TOOLS.contains(&tool) {
        return Some("工具已移除");
    }
    if mode == Mode::ReadOnly && WRITE_TOOLS.contains(&tool) {
        return Some("read-only 档不授予写工具");
    }
    if mode == Mode::ReadOnly && tool == "bash" {
        return Some("read-only 档不授予 bash");
    }
    None
}

pub fn allows(mode: Mode, tool: &str) -> bool {
    deny_reason(mode, tool).is_none()
}

/// 唯一的工具过滤函数：档位 ∩ profile 上限 ∩ 成员设置（成员设置只能收窄）。
///
/// 顺序沿用 profile 声明顺序并去重。
pub fn granted_tools(mode: Mode, profile: &[String], member: Option<&[String]>) -> Vec<String> {
    let member: Option<BTreeSet<&str>> = member.map(|tools| tools.iter().map(String::as_str).collect());
    let mut seen = BTreeSet::new();
    profile.iter()
        .filter(|tool| allows(mode, tool))
        .filter(|tool| member.as_ref().is_none_or(|member| member.contains(tool.as_str())))
        .filter(|tool| seen.insert(tool.as_str()))
        .cloned()
        .collect()
}

/// 当前档位下未授予的模式相关工具及原因，用于 `available_modes` 与运维核对。
pub fn denials(mode: Mode, profile: &[String], member: Option<&[String]>) -> Vec<Value> {
    let allowed = granted_tools(mode, profile, member);
    let granted: BTreeSet<&str> = allowed.iter().map(String::as_str).collect();
    let member_set: Option<BTreeSet<&str>> = member.map(|tools| tools.iter().map(String::as_str).collect());
    MODE_SENSITIVE_TOOLS.iter().filter(|tool| !granted.contains(**tool))
        .map(|tool| {
            let (code, reason) = if let Some(reason) = deny_reason(mode, tool) {
                ("mode", reason.to_owned())
            } else if !profile.iter().any(|name| name == tool) {
                ("profile_ceiling", format!("profile 未授予 {tool}"))
            } else if member_set.as_ref().is_some_and(|member| !member.contains(*tool)) {
                ("member_override", format!("成员设置未包含 {tool}"))
            } else {
                ("unavailable", format!("{tool} 未注册"))
            };
            json!({"tool": tool, "code": code, "reason": reason})
        })
        .collect()
}

/// 三档真枚举：每档是否可用、原因码与说明。
///
/// `full-access` 先过操作员闸门：未显式启用时一律 `available:false` + `operator_not_enabled`。
pub fn available_modes(gate: Gate) -> Vec<Value> {
    // 档位可用性不由工具清单决定：工具始终装载，权限只在调用时拒绝。
    MODES.iter().map(|mode| {
        let (available, code, reason) = match *mode {
            Mode::ReadOnly => (true, "available", "文件只读；不允许 Bash".to_owned()),
            Mode::WorkspaceWrite => (true, "available", "仅允许写入工作区。Bash 在沙箱中运行，不能联网。".to_owned()),
            Mode::FullAccess if gate.admits(*mode).is_err() => (false, OPERATOR_NOT_ENABLED,
                "本机 Bash 不受沙箱限制，可联网和访问工作区外文件。服务尚未启用此档位，启动时需设置 TEAMHARNESS_ENABLE_FULL_ACCESS=1 或 --enable-full-access。".to_owned()),
            Mode::FullAccess => (true, "available", "Bash 以本机账号直接运行，不经过沙箱，可联网和访问工作区外文件。".to_owned()),
        };
        json!({"mode": mode.as_str(), "available": available, "code": code, "reason": reason})
    }).collect()
}

/// 档位响应体：三档枚举 + 当前档 + 缺省档 + 操作员闸门 + 未实现的 approval policy。
pub fn modes_payload(mode: Mode, gate: Gate, profile: &[String], member: Option<&[String]>) -> Value {
    json!({
        "mode": mode.as_str(),
        "default_mode": default_mode(),
        "available_modes": available_modes(gate),
        "granted_tools": granted_tools(mode, profile, member),
        "denied_tools": denials(mode, profile, member),
        "approval_policy": "not_implemented",
        "bash": match gate.effective(mode) {
            Mode::ReadOnly => "disabled",
            Mode::WorkspaceWrite => "sandbox_required",
            Mode::FullAccess => "local",
        },
        "full_access": {
            "enabled": gate.full_access(),
            "reason": if gate.full_access() { Value::Null } else { json!(OPERATOR_NOT_ENABLED) },
            "enable": FULL_ACCESS_FLAG,
            "environment": FULL_ACCESS_ENV,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tools(names: &[&str]) -> Vec<String> {
        names.iter().map(|name| (*name).to_owned()).collect()
    }

    #[test]
    fn parses_three_tiers_and_codex_alias() {
        assert_eq!(Mode::parse("read-only"), Some(Mode::ReadOnly));
        assert_eq!(Mode::parse("workspace-write"), Some(Mode::WorkspaceWrite));
        assert_eq!(Mode::parse("full-access"), Some(Mode::FullAccess));
        assert_eq!(Mode::parse("danger-full-access"), Some(Mode::FullAccess));
        assert_eq!(Mode::parse("workspace"), None);
        assert_eq!(Mode::FullAccess.as_str(), "full-access");
        assert_eq!(Mode::FullAccess.encode(), "\"full-access\"");
    }

    #[test]
    fn unset_record_uses_default_and_explicit_record_is_parsed() {
        assert_eq!(Mode::from_record(None).unwrap(), DEFAULT_MODE);
        assert_eq!(Mode::from_record(Some("\"read-only\"")).unwrap(), Mode::ReadOnly);
        assert_eq!(Mode::from_record(Some("workspace-write")).unwrap(), Mode::WorkspaceWrite);
        assert!(Mode::from_record(Some("\"root\"")).is_err());
    }

    #[test]
    fn patch_requires_exactly_one_mode_field() {
        assert_eq!(parse_patch(&json!({"mode": "read-only"})).unwrap(), Mode::ReadOnly);
        assert_eq!(parse_patch(&json!({"mode": "danger-full-access"})).unwrap(), Mode::FullAccess);
        for patch in [json!({}), json!({"mode": "read-only", "extra": true}), json!({"mode": "workspace"}),
            json!({"mode": 1}), json!(null)] {
            assert_eq!(parse_patch(&patch), Err(invalid_patch()));
        }
    }

    #[test]
    fn profile_is_a_ceiling_and_retired_tools_are_not_granted() {
        let profile = tools(&["read", "write", "edit", "exec", "bash", "trace"]);
        assert_eq!(granted_tools(Mode::ReadOnly, &profile, None), tools(&["read", "trace"]));
        assert_eq!(granted_tools(Mode::WorkspaceWrite, &profile, None),
            tools(&["read", "write", "edit", "bash", "trace"]));
        assert_eq!(granted_tools(Mode::FullAccess, &profile, None),
            tools(&["read", "write", "edit", "bash", "trace"]));
        let narrow = tools(&["read", "trace"]);
        assert_eq!(granted_tools(Mode::FullAccess, &profile, Some(&narrow)), narrow);
        assert_eq!(granted_tools(Mode::FullAccess, &tools(&["read"]), None), tools(&["read"]));
    }

    #[test]
    fn modes_are_available_independently_of_profile_tools() {
        let gate = Gate::CLOSED;
        let read_only_profile = tools(&["read", "trace"]);
        let writable = tools(&["read", "write", "bash"]);
        let payload = modes_payload(Mode::WorkspaceWrite, gate, &read_only_profile, None);
        let writable_payload = modes_payload(Mode::WorkspaceWrite, gate, &writable, None);
        let modes = payload["available_modes"].as_array().unwrap();
        assert_eq!(payload["available_modes"], writable_payload["available_modes"]);
        assert_eq!(modes.len(), 3);
        assert_eq!(modes[0]["mode"], "read-only");
        assert_eq!(modes[0]["available"], true);
        assert_eq!(modes[1]["mode"], "workspace-write");
        assert_eq!(modes[1]["available"], true);
        assert!(modes[1]["reason"].as_str().unwrap().contains("工作区"));
        // 默认算子闸门关闭，full-access 仍不可用；与工具清单无关。
        assert_eq!(modes[2]["available"], false);

        let modes = available_modes(Gate::open(true));
        assert!(modes.iter().all(|mode| mode["available"] == true));
        assert!(modes.iter().all(|mode| mode.get("tools").is_none()));
    }

    #[test]
    fn full_access_requires_the_operator_gate() {
        let closed = available_modes(Gate::CLOSED);
        assert_eq!(closed[2]["available"], false);
        assert_eq!(closed[2]["code"], OPERATOR_NOT_ENABLED);
        assert_eq!(closed[2]["mode"], "full-access");
        let open = available_modes(Gate::open(true));
        assert_eq!(open[2]["available"], true);
        assert_eq!(open[2]["code"], "available");
        assert_eq!(Gate::CLOSED.admits(Mode::ReadOnly), Ok(()));
        assert_eq!(Gate::CLOSED.admits(Mode::WorkspaceWrite), Ok(()));
        assert_eq!(Gate::CLOSED.admits(Mode::FullAccess), Err(OPERATOR_NOT_ENABLED));
        assert_eq!(Gate::open(true).admits(Mode::FullAccess), Ok(()));
        // 闸门关闭时实际执行档回落到 workspace-write，写路径与 exec 行为随之下调。
        assert_eq!(Gate::CLOSED.effective(Mode::FullAccess), Mode::WorkspaceWrite);
        assert_eq!(Gate::open(true).effective(Mode::FullAccess), Mode::FullAccess);
        assert_eq!(Gate::open(true).effective(Mode::ReadOnly), Mode::ReadOnly);
        // 启动参数即视为显式启用；不带该参数时只看环境变量（此处不设，避免污染测试进程）。
        assert_eq!(Gate::from_environment([FULL_ACCESS_FLAG]).full_access(), true);
        assert_eq!(Gate::from_environment([FULL_ACCESS_FLAG, "--other"]).full_access(), true);
    }

    #[test]
    fn payload_marks_approval_policy_unimplemented() {
        let profile = tools(&["read", "write", "bash", "exec", "list_directory"]);
        let payload = modes_payload(Mode::FullAccess, Gate::open(true), &profile, None);
        assert_eq!(payload["mode"], "full-access");
        assert_eq!(payload["default_mode"], "workspace-write");
        assert_eq!(payload["approval_policy"], "not_implemented");
        assert_eq!(payload["bash"], "local");
        assert_eq!(payload["full_access"]["enabled"], true);
        assert_eq!(payload["available_modes"][2]["available"], true);
        assert_eq!(payload["granted_tools"], json!(["read", "write", "bash"]));
        let closed = modes_payload(Mode::WorkspaceWrite, Gate::CLOSED, &profile, None);
        assert_eq!(closed["bash"], "sandbox_required");
        assert_eq!(closed["full_access"]["enabled"], false);
        assert_eq!(closed["full_access"]["reason"], OPERATOR_NOT_ENABLED);
        assert_eq!(closed["available_modes"][2]["available"], false);
        let readonly = modes_payload(Mode::ReadOnly, Gate::CLOSED, &profile, None);
        assert_eq!(readonly["bash"], "disabled");
        assert!(readonly["denied_tools"].as_array().unwrap().iter()
            .any(|entry| entry["tool"] == "bash" && entry["code"] == "mode"));
    }
}

/// 配置文档里的 profile 工具上限。`stored_active` 来自会话库 `active-profile`。
pub fn profile_tools_from_config(document: &Value, agent: Option<&str>, stored_active: Option<&str>) -> Option<Vec<String>> {
    let profiles = document["profiles"].as_object()?;
    let presets = document["agent_presets"].as_object().or_else(|| document["presets"].as_object());
    let profile = agent.and_then(|agent| presets.and_then(|presets| presets.get(agent)).and_then(Value::as_str))
        .or(stored_active)
        .or_else(|| document["active"].as_str())?;
    let tools = profiles.get(profile)?["tools"].as_array()?;
    Some(tools.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

/// 会话级工具上限：有 presets 时取全员 profile 的并集，否则取 active profile。
pub fn conversation_tools_from_config(document: &Value) -> Vec<String> {
    let presets = document["agent_presets"].as_object().or_else(|| document["presets"].as_object())
        .filter(|presets| !presets.is_empty());
    let mut out: Vec<String> = Vec::new();
    match presets {
        Some(presets) => for agent in presets.keys() {
            for tool in profile_tools_from_config(document, Some(agent), None).unwrap_or_default() {
                if !out.contains(&tool) { out.push(tool); }
            }
        },
        None => out = profile_tools_from_config(document, None, None).unwrap_or_default(),
    }
    out
}

/// Agent 版本的默认可选工具：未配置 `tools` 时默认全部可选工具；显式配置只保留已注册可选工具。
pub fn default_optional_tools(version: Option<&Value>) -> Vec<String> {
    let Some(tools) = version.and_then(|record| record.get("tools")) else {
        return OPTIONAL_TOOLS.iter().map(|tool| (*tool).to_owned()).collect();
    };
    let Some(values) = tools.as_array() else { return Vec::new(); };
    OPTIONAL_TOOLS.iter()
        .filter(|tool| values.iter().any(|value| value.as_str() == Some(**tool)))
        .map(|tool| (*tool).to_owned())
        .collect()
}

/// Agent 的默认工具集合（必需工具 + 默认可选工具）。
pub fn agent_default_tools(version: Option<&Value>) -> Vec<String> {
    let mut tools: Vec<String> = REQUIRED_TOOLS.iter().map(|tool| (*tool).to_owned()).collect();
    tools.extend(default_optional_tools(version));
    tools
}

/// 实际提供给模型的工具集合：必需工具始终包含，可选工具按 Agent 默认与会话覆盖过滤。
/// 会话权限不在这里删减工具；权限档位在执行工具时检查。
pub fn offered_tools(defaults: &[String], member: Option<&[String]>) -> Vec<String> {
    let member_set: Option<BTreeSet<&str>> = member.map(|tools| tools.iter().map(String::as_str).collect());
    let mut out: Vec<String> = REQUIRED_TOOLS.iter().map(|tool| (*tool).to_owned()).collect();
    for tool in OPTIONAL_TOOLS {
        if defaults.iter().any(|name| name == tool)
            && member_set.as_ref().is_none_or(|member| member.contains(tool))
            && !out.iter().any(|name| name == tool)
        {
            out.push(tool.to_owned());
        }
    }
    for tool in defaults {
        if !REQUIRED_TOOLS.contains(&tool.as_str()) && !OPTIONAL_TOOLS.contains(&tool.as_str())
            && !RETIRED_TOOLS.contains(&tool.as_str())
            && member_set.as_ref().is_none_or(|member| member.contains(tool.as_str()))
            && !out.iter().any(|name| name == tool)
        {
            // 保留 workspace_prompt/self_review 等额外注册工具。
            out.push(tool.clone());
        }
    }
    out
}

#[cfg(test)]
mod toolset_tests {
    use super::*;

    #[test]
    fn new_agents_default_to_all_optional_tools_and_required_tools() {
        assert_eq!(OPTIONAL_TOOLS, ["read", "write", "edit", "bash"]);
        let defaults = agent_default_tools(None);
        assert_eq!(defaults, REQUIRED_TOOLS.into_iter().chain(OPTIONAL_TOOLS).collect::<Vec<_>>());
        assert_eq!(default_optional_tools(Some(&json!({"tools": []}))), Vec::<String>::new());
        assert_eq!(default_optional_tools(Some(&json!({"tools": ["write", "unknown"]}))), vec!["write"]);
    }

    #[test]
    fn offered_tools_keep_required_tools_and_never_filter_by_permission_mode() {
        let defaults = agent_default_tools(None);
        let offered = offered_tools(&defaults, None);
        assert_eq!(offered, defaults);
        let narrowed = offered_tools(&defaults, Some(&["read".to_owned()]));
        assert_eq!(narrowed, REQUIRED_TOOLS.into_iter().chain(["read"]).collect::<Vec<_>>());
        // 即使成员覆盖为空，必需团队工具仍保留。
        assert_eq!(offered_tools(&defaults, Some(&[])), REQUIRED_TOOLS);
        assert_eq!(allows(Mode::ReadOnly, "write"), false);
        assert!(!allows(Mode::ReadOnly, "bash"));
        assert_eq!(default_optional_tools(Some(&json!({"tools": ["read", "exec", "list_directory"]}))), vec!["read"]);
    }
}
