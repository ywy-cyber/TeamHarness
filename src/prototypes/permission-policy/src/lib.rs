//! 会话权限档位与工具过滤的唯一实现。
//!
//! 三档：`read-only` / `workspace-write` / `full-access`（`danger-full-access` 为别名）。
//! 档位只收紧，profile 的 `tools` 始终是上限，成员设置只能再收窄。
//! 本模块不实现 approval policy：exec 永远是白名单，没有审批通道。

use serde_json::{Value, json};
use std::collections::BTreeSet;

pub const STORAGE_KEY: &str = "conversation-permission";
/// Harness 必需的团队工具：始终装载，不受会话权限或 Agent 可选工具配置影响。
pub const REQUIRED_TOOLS: [&str; 10] = [
    "broadcast_to_team", "send_message_to_team_member", "reply_message", "handoff", "stop_working",
    "team_task", "team_event", "satisfy_item", "review_item", "view",
];
/// 已注册的可选工具：Agent 新建未指定时默认全部装载；会话权限只在调用时放行或拒绝。
pub const OPTIONAL_TOOLS: [&str; 4] = ["read", "write", "edit", "exec"];

pub const DEFAULT_MODE: Mode = Mode::WorkspaceWrite;
pub const MODES: [Mode; 3] = [Mode::ReadOnly, Mode::WorkspaceWrite, Mode::FullAccess];
/// 会改落地状态的工具：`read-only` 档一律不授予（含提示词改写与自我反省）。
pub const WRITE_TOOLS: [&str; 4] = ["write", "edit", "update_workspace_prompt", "self_review"];
pub const MODE_SENSITIVE_TOOLS: [&str; 6] =
    ["read", "write", "edit", "exec", "update_workspace_prompt", "self_review"];
pub const NEVER_GRANTED: [&str; 1] = ["bash"];
pub const DEFAULT_EXEC_ALLOWLIST: [&str; 4] = ["/bin/pwd", "/bin/echo", "/usr/bin/true", "/usr/bin/false"];
/// 已知解释器（按 basename 去掉尾部版本号后比对：`python3.12` → `python`）。
///
/// 解释器本身在 `read-only` / `workspace-write` 下不授予；`full-access` 与 Codex 的
/// `danger-full-access` 对齐，放开解释器（`bash -c` 等）。
pub const INTERPRETERS: [&str; 21] = [
    "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh", "pwsh",
    "python", "node", "perl", "ruby", "php", "lua", "deno", "bun",
    "rscript", "osascript", "tclsh", "expect",
];
pub const EXEC_ALLOWLIST_ENV: &str = "TEAMHARNESS_EXEC_ALLOWLIST";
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

    /// 未开闸门时的实际执行档；写入边界与 exec 都按这个档位走。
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
    if NEVER_GRANTED.contains(&tool) {
        return Some("bash 无条件禁止：不提供 shell 解释器");
    }
    if mode == Mode::ReadOnly && WRITE_TOOLS.contains(&tool) {
        return Some("read-only 档不授予写工具");
    }
    if mode == Mode::ReadOnly && tool == "exec" {
        return Some("read-only 档不授予 exec");
    }
    None
}

pub fn allows(mode: Mode, tool: &str) -> bool {
    deny_reason(mode, tool).is_none()
}

/// 唯一的工具过滤函数：档位 ∩ profile 上限 ∩ 成员设置（成员设置只能收窄）。
///
/// 顺序沿用 profile 声明顺序并去重；`bash` 永远不出现。
pub fn granted_tools(mode: Mode, profile: &[String], member: Option<&[String]>) -> Vec<String> {
    let member: Option<BTreeSet<&str>> = member.map(|tools| tools.iter().map(String::as_str).collect());
    let mut seen = BTreeSet::new();
    profile.iter()
        .filter(|tool| tool.as_str() != "bash" && allows(mode, tool))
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
    MODE_SENSITIVE_TOOLS.iter().chain(NEVER_GRANTED.iter()).filter(|tool| !granted.contains(**tool))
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

/// 三档真枚举：每档是否可用、原因码、原因与实际会授予的工具。
///
/// `full-access` 先过操作员闸门：未显式启用时一律 `available:false` + `operator_not_enabled`。
pub fn available_modes_with(gate: Gate, _profile: &[String], _member: Option<&[String]>) -> Vec<Value> {
    // 档位可用性不由工具清单决定：工具始终装载，权限只在调用时拒绝。
    MODES.iter().map(|mode| {
        let (available, code, reason) = match *mode {
            Mode::ReadOnly => (true, "available", "文件只读；write/edit/exec 在调用时拒绝".to_owned()),
            Mode::WorkspaceWrite => (true, "available", "工作区写入；write/edit/exec 按工作区边界检查".to_owned()),
            Mode::FullAccess if gate.admits(*mode).is_err() => (false, OPERATOR_NOT_ENABLED,
                "操作员未显式启用 full-access：需宿主启动参数 --enable-full-access 或环境变量 TEAMHARNESS_ENABLE_FULL_ACCESS=1".to_owned()),
            Mode::FullAccess => (true, "available", "完整本机访问；由操作员闸门启用".to_owned()),
        };
        json!({"mode": mode.as_str(), "available": available, "code": code, "reason": reason})
    }).collect()
}

/// 闸门关闭（缺省）语义下的三档枚举，等价于 `available_modes_with(Gate::CLOSED, ..)`。
pub fn available_modes(profile: &[String], member: Option<&[String]>) -> Vec<Value> {
    available_modes_with(Gate::CLOSED, profile, member)
}

/// 档位响应体：三档枚举 + 当前档 + 缺省档 + 操作员闸门 + 未实现的 approval policy。
pub fn modes_payload(mode: Mode, gate: Gate, profile: &[String], member: Option<&[String]>) -> Value {
    json!({
        "mode": mode.as_str(),
        "default_mode": default_mode(),
        "available_modes": available_modes_with(gate, profile, member),
        "granted_tools": granted_tools(mode, profile, member),
        "denied_tools": denials(mode, profile, member),
        "approval_policy": "not_implemented",
        "exec": if mode == Mode::FullAccess { "unrestricted" } else { "whitelist" },
        "full_access": {
            "enabled": gate.full_access(),
            "reason": if gate.full_access() { Value::Null } else { json!(OPERATOR_NOT_ENABLED) },
            "enable": FULL_ACCESS_FLAG,
            "environment": FULL_ACCESS_ENV,
        },
    })
}

fn basename(command: &str) -> &str {
    command.rsplit('/').next().unwrap_or(command)
}

/// 仅看命令名本身（去掉路径与尾部版本号）：`/usr/local/bin/python3.12` → 解释器。
pub fn is_interpreter(command: &str) -> bool {
    let name = basename(command).to_ascii_lowercase();
    let stem = name.trim_end_matches(|character: char| character.is_ascii_digit() || character == '.');
    INTERPRETERS.contains(&stem)
}

/// 会"转手执行另一个命令"的包装器：判定必须递归到最终命令，否则 `env bash -c …` 可绕过。
const WRAPPERS: [&str; 13] = [
    "env", "sudo", "nohup", "time", "nice", "xargs", "command",
    "exec", "setsid", "stdbuf", "timeout", "doas", "busybox",
];

/// 包装器选项表：短选项按"末尾字母"识别是否吃独立取值，长选项按名字识别。
struct Flags {
    short: &'static [char],
    long: &'static [&'static str],
}

const NO_FLAGS: Flags = Flags { short: &[], long: &[] };
const ENV_FLAGS: Flags = Flags {
    short: &['u', 'C', 'S'],
    long: &["unset", "chdir", "split-string", "block-signal", "default-signal", "ignore-signal"],
};
const SUDO_FLAGS: Flags = Flags {
    short: &['a', 'C', 'D', 'g', 'p', 'R', 'r', 'T', 't', 'U', 'u'],
    long: &["auth-type", "close-from", "chdir", "group", "prompt", "chroot", "role",
        "command-timeout", "type", "other-user", "user"],
};
const TIME_FLAGS: Flags = Flags {
    short: &['o', 'f'],
    long: &["output", "format"],
};
const NICE_FLAGS: Flags = Flags { short: &['n'], long: &["adjustment"] };
const XARGS_FLAGS: Flags = Flags {
    short: &['a', 'd', 'E', 'e', 'I', 'L', 'l', 'n', 'P', 's', 'J'],
    long: &["arg-file", "delimiter", "eof", "replace", "max-lines", "max-args",
        "max-procs", "max-chars", "max-lines-per-exec"],
};
const COMMAND_FLAGS: Flags = Flags { short: &[], long: &[] };
const EXEC_FLAGS: Flags = Flags { short: &['a'], long: &[] };
const SETSID_FLAGS: Flags = Flags { short: &[], long: &[] };
const STDBUF_FLAGS: Flags = Flags {
    short: &['i', 'o', 'e'],
    long: &["input", "output", "error"],
};
const TIMEOUT_FLAGS: Flags = Flags {
    short: &['s', 'k'],
    long: &["signal", "kill-after"],
};
const DOAS_FLAGS: Flags = Flags { short: &['u', 'C'], long: &[] };

/// 一个选项消耗几个 argv（1 = 自己，2 = 自己 + 独立取值，0 = 不是选项）。
fn option_width(argument: &str, flags: &Flags) -> usize {
    if let Some(long) = argument.strip_prefix("--") {
        if long.is_empty() { return 1; }
        let name = long.split('=').next().unwrap_or(long);
        return if long.contains('=') || !flags.long.contains(&name) { 1 } else { 2 };
    }
    if !argument.starts_with('-') || argument == "-" { return 0; }
    let body = &argument[1..];
    // 短选项簇：从左往右找到第一个取值项；它后面还有字符 = 值已贴在簇里（`-uroot`），
    // 否则取值在下一个 argv（`-u root`、`-Eu root`）。
    let mut tail = body.chars();
    while let Some(character) = tail.next() {
        if flags.short.contains(&character) {
            return if tail.as_str().is_empty() { 2 } else { 1 };
        }
    }
    1
}

/// 第一个位置参数（即真正要执行的命令名）的下标；`--` 之后全算位置参数。
fn first_payload(args: &[String], flags: &Flags) -> Option<usize> {
    let mut index = 0;
    while index < args.len() {
        let argument = args[index].as_str();
        if argument == "--" { return (index + 1 < args.len()).then_some(index + 1); }
        if argument.starts_with('-') && argument != "-" {
            index += option_width(argument, flags);
            continue;
        }
        return Some(index);
    }
    None
}

/// `env` 的 `NAME=VALUE` 赋值：位置在命令之前，不算命令。
fn is_assignment(argument: &str) -> bool {
    argument.split_once('=').is_some_and(|(name, _)| !name.is_empty()
        && !name.contains('/')
        && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_'))
}

enum Payload<'a> {
    /// 包装器里抽出的下一层命令。
    Command(&'a str, &'a [String]),
    /// `env -S 'bash -c …'`：把字符串再拆成 argv，静态解析不了，按绕行处理。
    Split,
    /// 包装器后面没有命令（`xargs` 单独用 = `echo`；`command -v` 只查询）。
    None,
}

fn wrapper_payload<'a>(name: &str, args: &'a [String]) -> Payload<'a> {
    let index = match name {
        "env" => {
            if args.iter().any(|argument| argument == "-S" || argument == "--split-string"
                || argument.starts_with("--split-string=")
                || (argument.starts_with("-S") && argument.len() > 2)) {
                return Payload::Split;
            }
            let mut index = 0;
            while index < args.len() {
                let argument = args[index].as_str();
                if argument == "--" { index += 1; break; }
                if argument.starts_with('-') && argument != "-" {
                    index += option_width(argument, &ENV_FLAGS);
                    continue;
                }
                if is_assignment(argument) { index += 1; continue; }
                break;
            }
            Some(index)
        }
        "sudo" => first_payload(args, &SUDO_FLAGS),
        "nohup" | "busybox" => first_payload(args, &NO_FLAGS),
        "time" => first_payload(args, &TIME_FLAGS),
        "nice" => first_payload(args, &NICE_FLAGS),
        "xargs" => first_payload(args, &XARGS_FLAGS),
        "command" => {
            // `command -v/-V` 只查不跑，不能当作执行入口。
            if args.iter().any(|argument| argument == "-v" || argument == "-V") {
                return Payload::None;
            }
            first_payload(args, &COMMAND_FLAGS)
        }
        "exec" => first_payload(args, &EXEC_FLAGS),
        "setsid" => first_payload(args, &SETSID_FLAGS),
        "stdbuf" => first_payload(args, &STDBUF_FLAGS),
        // `timeout DURATION command …`：第一个位置参数是时长，第二个才是命令。
        "timeout" => first_payload(args, &TIMEOUT_FLAGS).and_then(|duration| args.get(duration + 1).map(|_| duration + 1)),
        "doas" => first_payload(args, &DOAS_FLAGS),
        _ => return Payload::None,
    };
    match index {
        Some(index) => match args.get(index) {
            Some(command) => Payload::Command(command.as_str(), &args[index + 1..]),
            None => Payload::None,
        },
        None => Payload::None,
    }
}

/// 把完整 argv 递归展开到最终要执行的命令；`None` = 该形态无法静态解析
/// （目前只有 `env -S`），调用方按"可能落到解释器"处理。
pub fn resolve_exec<'a>(command: &'a str, args: &'a [String]) -> Option<(&'a str, &'a [String])> {
    let mut command = command;
    let mut args = args;
    for _ in 0..8 {
        let name = basename(command).to_ascii_lowercase();
        if !WRAPPERS.contains(&name.as_str()) {
            return Some((command, args));
        }
        match wrapper_payload(&name, args) {
            Payload::Command(next, rest) => { command = next; args = rest; }
            Payload::None => return Some((command, args)),
            Payload::Split => return None,
        }
    }
    None
}

/// 完整 argv 是否意图落到解释器上（含包装器与 `find -exec` 间接执行）。
pub fn interpreter_denied(command: &str, args: &[String]) -> bool {
    denied_at(command, args, 0)
}

fn denied_at(command: &str, args: &[String], depth: usize) -> bool {
    if depth > 8 { return true; }
    let Some((final_command, final_args)) = resolve_exec(command, args) else { return true };
    if is_interpreter(final_command) { return true; }
    let name = basename(final_command).to_ascii_lowercase();
    if !matches!(name.as_str(), "find" | "gfind") { return false; }
    // `find … -exec <cmd> … ;` 也会执行任意命令，同样递归判定。
    let mut index = 0;
    while index < final_args.len() {
        if !matches!(final_args[index].as_str(), "-exec" | "-execdir" | "-ok" | "-okdir") {
            index += 1;
            continue;
        }
        let rest = &final_args[index + 1..];
        let end = rest.iter().position(|argument| argument == ";" || argument == "\\;" || argument == "+")
            .unwrap_or(rest.len());
        if let Some((command, tail)) = rest[..end].split_first() {
            if denied_at(command, tail, depth + 1) { return true; }
        }
        index += 1 + end + 1;
    }
    false
}

/// workspace-write/full-access 的 exec 白名单：默认固定四条命令，full-access 可经环境变量放宽。
pub fn exec_allowlist_for(mode: Mode) -> Vec<String> {
    let mut list: Vec<String> = DEFAULT_EXEC_ALLOWLIST.iter().map(|command| (*command).to_owned()).collect();
    if mode == Mode::FullAccess {
        if let Ok(raw) = std::env::var(EXEC_ALLOWLIST_ENV) {
            for command in raw.split(':').map(str::trim).filter(|command| command.starts_with('/')) {
                if !list.iter().any(|allowed| allowed == command) {
                    list.push(command.to_owned());
                }
            }
        }
    }
    list
}

/// exec 授权：档位、白名单、解释器三重闸门。返回错误码与 chat_tools 的错误码约定一致。
///
/// - `read-only`：拒绝（无 exec）。
/// - `workspace-write`：只认白名单；解释器拒绝；只有 `/bin/echo` 能带参数。
/// - `full-access`：任意**绝对路径可执行文件**，不再查白名单；**放开解释器**（对齐 Codex
///   `danger-full-access`，`bash -c` 可用），交互式 shell 与伪终端仍由宿主侧保证
///   （stdin 恒为 /dev/null、不开 pty、5 秒超时）。
///
/// 解释器判定解析**完整 argv**：`env` / `sudo` / `nohup` / `time` / `nice` / `xargs` /
/// `command` 等包装器递归展开到最终命令，`find -exec` 也递归判定；被拒时三档统一
/// `tool_permission`。`-c`/`--command` 在**非解释器**命令上仍是 `exec_denied`。
pub fn exec_allowed(mode: Mode, command: &str, args: &[String], allowlist: &[String]) -> Result<(), String> {
    if mode == Mode::ReadOnly {
        return Err("tool_permission".into());
    }
    if command.is_empty() || !command.starts_with('/') || command.len() > 1024 || command.contains('\0') {
        return Err("arguments".into());
    }
    if args.len() > 64 || args.iter().any(|arg| arg.contains('\0')) || args.iter().map(String::len).sum::<usize>() > 2000 {
        return Err("arguments".into());
    }
    // 解释器（含包装器间接执行）在 read-only / workspace-write 统一拒绝；full-access 放开。
    let interpreter = interpreter_denied(command, args);
    if mode != Mode::FullAccess && interpreter {
        return Err("tool_permission".into());
    }
    // `-c`/`--command` 只对解释器有意义：解释器入口已在上一步放行或拒绝，
    // 对非解释器命令仍按旧口径返回 `exec_denied`。
    if !interpreter && args.iter().any(|arg| arg == "-c" || arg == "--command") {
        return Err("exec_denied".into());
    }
    match mode {
        Mode::FullAccess => Ok(()),
        Mode::WorkspaceWrite => {
            if !allowlist.iter().any(|allowed| allowed == command) {
                return Err("tool_permission".into());
            }
            if command != "/bin/echo" && !args.is_empty() {
                return Err("exec_denied".into());
            }
            Ok(())
        }
        Mode::ReadOnly => Err("tool_permission".into()),
    }
}

pub fn write_allowed(mode: Mode) -> bool {
    allows(mode, "write")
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
    fn profile_is_a_ceiling_and_bash_is_never_granted() {
        let profile = tools(&["read", "write", "edit", "exec", "bash", "team_task"]);
        assert_eq!(granted_tools(Mode::ReadOnly, &profile, None), tools(&["read", "team_task"]));
        assert_eq!(granted_tools(Mode::WorkspaceWrite, &profile, None),
            tools(&["read", "write", "edit", "exec", "team_task"]));
        assert_eq!(granted_tools(Mode::FullAccess, &profile, None),
            tools(&["read", "write", "edit", "exec", "team_task"]));
        let narrow = tools(&["read", "team_task"]);
        assert_eq!(granted_tools(Mode::FullAccess, &profile, Some(&narrow)), narrow);
        assert_eq!(granted_tools(Mode::FullAccess, &tools(&["read"]), None), tools(&["read"]));
    }

    #[test]
    fn modes_are_available_independently_of_profile_tools() {
        let read_only_profile = tools(&["read", "team_task"]);
        let modes = available_modes(&read_only_profile, None);
        assert_eq!(modes.len(), 3);
        assert_eq!(modes[0]["mode"], "read-only");
        assert_eq!(modes[0]["available"], true);
        assert_eq!(modes[1]["mode"], "workspace-write");
        assert_eq!(modes[1]["available"], true);
        assert!(modes[1]["reason"].as_str().unwrap().contains("工作区"));
        // 默认算子闸门关闭，full-access 仍不可用；与工具清单无关。
        assert_eq!(modes[2]["available"], false);

        let writable = tools(&["read", "write"]);
        let modes = available_modes_with(Gate::open(true), &writable, None);
        assert!(modes.iter().all(|mode| mode["available"] == true));
        assert!(modes.iter().all(|mode| mode.get("tools").is_none()));
    }

    #[test]
    fn exec_is_whitelist_only_and_interpreters_follow_the_gate() {
        let allowlist = exec_allowlist_for(Mode::WorkspaceWrite);
        assert_eq!(exec_allowed(Mode::ReadOnly, "/bin/pwd", &[], &allowlist), Err("tool_permission".into()));
        assert!(exec_allowed(Mode::WorkspaceWrite, "/bin/pwd", &[], &allowlist).is_ok());
        assert!(!allowlist.iter().any(|command| command == "/bin/bash"));
        // P7 加固：full-access 放开解释器（对齐 Codex danger-full-access）。
        assert!(exec_allowed(Mode::FullAccess, "/bin/bash", &["-c".into(), "echo hi".into()],
            &["/bin/bash".into()]).is_ok());
        // 其余两档统一 tool_permission，不再有第二种解释器拒绝码。
        for mode in [Mode::ReadOnly, Mode::WorkspaceWrite] {
            assert_eq!(exec_allowed(mode, "/bin/bash", &["-c".into(), "id".into()],
                &exec_allowlist_for(mode)), Err("tool_permission".into()));
            assert_eq!(exec_allowed(mode, "/usr/bin/env", &["/bin/bash".into(), "-c".into(), "id".into()],
                &exec_allowlist_for(mode)), Err("tool_permission".into()));
        }
        assert!(exec_allowed(Mode::WorkspaceWrite, "/bin/echo", &["hi".into()], &allowlist).is_ok());
        assert_eq!(exec_allowed(Mode::WorkspaceWrite, "/bin/pwd", &["extra".into()], &allowlist),
            Err("exec_denied".into()));
        // `-c`/`--command` 在非解释器命令上仍是 exec_denied（三档一致）。
        assert_eq!(exec_allowed(Mode::FullAccess, "/opt/tool", &["-c".into()],
            &["/opt/tool".into()]), Err("exec_denied".into()));
        assert_eq!(exec_allowed(Mode::FullAccess, "/opt/tool", &["--command".into(), "x".into()],
            &["/opt/tool".into()]), Err("exec_denied".into()));
        assert_eq!(exec_allowed(Mode::WorkspaceWrite, "/bin/echo", &["-c".into()], &allowlist),
            Err("exec_denied".into()));
        assert!(exec_allowed(Mode::FullAccess, "/opt/tool", &["arg".into()], &["/opt/tool".into()]).is_ok());
        // P7：full-access 不再查白名单，workspace-write 仍只认默认白名单。
        assert_eq!(exec_allowed(Mode::WorkspaceWrite, "/bin/ls", &[], &allowlist), Err("tool_permission".into()));
        assert!(exec_allowed(Mode::FullAccess, "/bin/ls", &["-l".into()], &allowlist).is_ok());
        assert_eq!(exec_allowed(Mode::FullAccess, "relative", &[], &allowlist), Err("arguments".into()));
    }

    #[test]
    fn interpreter_resolution_unwraps_the_full_argv() {
        let argv = |items: &[&str]| items.iter().map(|item| (*item).to_owned()).collect::<Vec<_>>();
        // (命令, 参数, 是否意图执行解释器)
        let samples: [(&str, Vec<&str>, bool); 26] = [
            ("/bin/bash", vec!["-c", "echo hi"], true),
            ("/bin/sh", vec!["-c", "id"], true),
            ("/usr/local/bin/python3", vec!["-c", "print(1)"], true),
            ("/usr/bin/python3.12", vec!["-c", "print(1)"], true),
            ("/usr/bin/node", vec!["-e", "1"], true),
            ("/usr/bin/perl", vec!["-e", "system 'id'"], true),
            ("/usr/bin/env", vec!["/bin/bash", "-c", "echo hi"], true),
            ("/usr/bin/env", vec!["bash", "script.sh"], true),
            ("/usr/bin/env", vec!["-i", "bash", "-c", "id"], true),
            ("/usr/bin/env", vec!["FOO=bar", "bash"], true),
            ("/usr/bin/env", vec!["-S", "bash -c id"], true),
            ("/usr/bin/sudo", vec!["-u", "root", "bash", "-c", "id"], true),
            ("/usr/bin/sudo", vec!["bash", "-c", "id"], true),
            ("/usr/bin/sudo", vec!["-uroot", "bash"], true),
            ("/usr/bin/nohup", vec!["bash", "-c", "id"], true),
            ("/usr/bin/time", vec!["-o", "/tmp/x", "bash", "-c", "id"], true),
            ("/usr/bin/nice", vec!["-n", "5", "bash", "-c", "id"], true),
            ("/usr/bin/xargs", vec!["bash", "-c", "id"], true),
            ("/usr/bin/xargs", vec!["-n", "1", "sh", "-c", "id"], true),
            ("/bin/command", vec!["bash", "-c", "id"], true),
            ("/usr/bin/setsid", vec!["bash", "-c", "id"], true),
            ("/usr/bin/stdbuf", vec!["-o", "L", "bash", "-c", "id"], true),
            ("/usr/bin/timeout", vec!["5", "bash", "-c", "id"], true),
            ("/usr/bin/doas", vec!["-u", "root", "bash", "-c", "id"], true),
            ("/usr/bin/find", vec![".", "-exec", "bash", "-c", "id", ";"], true),
            // 包装器套包装器：env → sudo → bash。
            ("/usr/bin/env", vec!["sudo", "-u", "root", "bash", "-c", "id"], true),
        ];
        for (command, args, expected) in samples {
            let args = argv(&args);
            assert_eq!(interpreter_denied(command, &args), expected,
                "{command} {args:?}: {}", resolve_exec(command, &args).is_none());
        }
        for (command, args) in [
            ("/bin/echo", vec!["bash"]),
            ("/usr/bin/env", vec!["LS_COLORS=1", "/bin/echo", "hi"]),
            ("/usr/bin/xargs", vec![]),
            ("/usr/bin/xargs", vec!["-n", "1", "/bin/echo"]),
            ("/bin/ls", vec!["-c"]),
            ("/usr/bin/find", vec![".", "-name", "bash"]),
            ("/bin/command", vec!["-v", "bash"]),
        ] {
            assert!(!interpreter_denied(command, &argv(&args)), "{command} {args:?}");
        }
        assert!(is_interpreter("/usr/local/bin/python3.12"));
        assert!(is_interpreter("/bin/Rscript"));
        assert!(!is_interpreter("/bin/rm"));
    }

    #[test]
    fn wrapper_samples_are_denied_outside_full_access() {
        let samples: [(&str, Vec<&str>); 9] = [
            ("/usr/bin/env", vec!["/bin/bash", "-c", "echo hi"]),
            ("/usr/bin/env", vec!["-i", "bash", "script.sh"]),
            ("/usr/bin/sudo", vec!["-u", "root", "bash", "-c", "id"]),
            ("/usr/bin/nohup", vec!["bash", "-c", "id"]),
            ("/usr/bin/time", vec!["bash", "-c", "id"]),
            ("/usr/bin/nice", vec!["bash", "-c", "id"]),
            ("/usr/bin/xargs", vec!["bash", "-c", "id"]),
            ("/usr/bin/timeout", vec!["1", "bash", "-c", "id"]),
            ("/usr/bin/find", vec![".", "-exec", "bash", "-c", "id", ";"]),
        ];
        for (command, args) in samples {
            let args: Vec<String> = args.iter().map(|item| (*item).to_owned()).collect();
            for mode in [Mode::ReadOnly, Mode::WorkspaceWrite] {
                assert_eq!(exec_allowed(mode, command, &args, &exec_allowlist_for(mode)),
                    Err("tool_permission".into()), "{command} {args:?}");
            }
            assert!(exec_allowed(Mode::FullAccess, command, &args, &exec_allowlist_for(Mode::FullAccess)).is_ok(),
                "{command} {args:?}");
        }
    }

    #[test]
    fn full_access_requires_the_operator_gate() {
        let profile = tools(&["read", "write", "edit", "exec"]);
        let closed = available_modes_with(Gate::CLOSED, &profile, None);
        assert_eq!(closed[2]["available"], false);
        assert_eq!(closed[2]["code"], OPERATOR_NOT_ENABLED);
        assert_eq!(closed[2]["mode"], "full-access");
        let open = available_modes_with(Gate::open(true), &profile, None);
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
        let payload = modes_payload(Mode::FullAccess, Gate::open(true), &tools(&["read", "write", "exec"]), None);
        assert_eq!(payload["mode"], "full-access");
        assert_eq!(payload["default_mode"], "workspace-write");
        assert_eq!(payload["approval_policy"], "not_implemented");
        assert_eq!(payload["exec"], "unrestricted");
        assert_eq!(payload["full_access"]["enabled"], true);
        assert_eq!(payload["available_modes"][2]["available"], true);
        assert!(payload["denied_tools"].as_array().unwrap().iter()
            .any(|entry| entry["tool"] == "bash" && entry["code"] == "mode"));
        let closed = modes_payload(Mode::WorkspaceWrite, Gate::CLOSED, &tools(&["read", "write", "exec"]), None);
        assert_eq!(closed["exec"], "whitelist");
        assert_eq!(closed["full_access"]["enabled"], false);
        assert_eq!(closed["full_access"]["reason"], OPERATOR_NOT_ENABLED);
        assert_eq!(closed["available_modes"][2]["available"], false);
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
            && tool != "bash"
            && member_set.as_ref().is_none_or(|member| member.contains(tool.as_str()))
            && !out.iter().any(|name| name == tool)
        {
            // 保留原型中额外注册的旧工具（如 workspace_prompt/self_review），但永不授予 bash。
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
        assert_eq!(REQUIRED_TOOLS.len(), 10);
        assert_eq!(OPTIONAL_TOOLS, ["read", "write", "edit", "exec"]);
        let defaults = agent_default_tools(None);
        assert_eq!(defaults.len(), 14);
        assert!(REQUIRED_TOOLS.iter().all(|tool| defaults.iter().any(|name| name == tool)));
        assert!(OPTIONAL_TOOLS.iter().all(|tool| defaults.iter().any(|name| name == tool)));
        assert_eq!(default_optional_tools(Some(&json!({"tools": []}))), Vec::<String>::new());
        assert_eq!(default_optional_tools(Some(&json!({"tools": ["write", "unknown"]}))), vec!["write"]);
    }

    #[test]
    fn offered_tools_keep_required_tools_and_never_filter_by_permission_mode() {
        let defaults = agent_default_tools(None);
        let offered = offered_tools(&defaults, None);
        assert_eq!(offered.len(), 14);
        let narrowed = offered_tools(&defaults, Some(&["read".to_owned()]));
        assert_eq!(narrowed.len(), 11);
        assert!(narrowed.contains(&"read".to_owned()));
        assert!(!narrowed.contains(&"write".to_owned()));
        assert!(narrowed.contains(&"broadcast_to_team".to_owned()));
        // 即使成员覆盖为空，必需团队工具仍保留。
        assert_eq!(offered_tools(&defaults, Some(&[])).len(), REQUIRED_TOOLS.len());
        assert_eq!(allows(Mode::ReadOnly, "write"), false);
    }
}
