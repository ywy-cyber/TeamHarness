use crate::{GENERATION, Host, audit, full_access, now, permission, sqlite::Value::{Integer, Text},
    workspace_prompt};
use serde_json::{Value, json};
use std::{
    process::{Child, Stdio},
    time::{Duration, Instant},
};
use teamharness_permission_policy as policy;

#[path = "direct_tools.rs"]
mod direct_tools;

/// 已启动但尚未收尾的 `bash`：宿主把它挂在主循环上轮询，等待期间仍能服务其他成员。
pub struct PendingExec {
    pub dispatch: i64,
    pub actor: String,
    child: Child,
    permit: crate::memory::Permit,
    pub deadline: Instant,
    #[cfg(unix)]
    output: [Vec<u8>; 2],
    #[cfg(unix)]
    failure: Option<&'static str>,
    truncated: bool,
    sandboxed: bool,
}

impl PendingExec {
    pub fn pid(&self) -> u32 { self.child.id() }

    fn terminate_group(&self) {
        #[cfg(unix)]
        unsafe { libc::kill(-(self.child.id() as i32), libc::SIGKILL); }
    }

    pub fn terminate(&mut self) {
        self.terminate_group();
        let _ = self.child.kill();
        let _ = self.child.wait();
    }

    pub fn ready(&mut self, exceeded: bool) -> bool {
        self.permit.expire();
        #[cfg(unix)]
        if exceeded && matches!(self.child.try_wait(), Ok(None)) {
            self.failure = Some("bash_memory_limit");
            return true;
        }
        #[cfg(unix)]
        if let Err(error) = self.drain() {
            self.failure = Some(error);
            return true;
        }
        self.child.try_wait().map(|status| status.is_some()).unwrap_or(true)
            || Instant::now() >= self.deadline
    }

    #[cfg(unix)]
    fn drain(&mut self) -> Result<(), &'static str> {
        use std::io::{Read, ErrorKind};
        let mut buf = [0; 4096];
        let streams: [Option<&mut dyn Read>; 2] = [
            self.child.stdout.as_mut().map(|pipe| pipe as &mut dyn Read),
            self.child.stderr.as_mut().map(|pipe| pipe as &mut dyn Read),
        ];
        for (stream, output) in streams.into_iter().zip(&mut self.output) {
            let Some(stream) = stream else { continue };
            for _ in 0..64 {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(size) => {
                        let excess = (output.len() + size).saturating_sub(16 * 1024);
                        if excess > 0 {
                            output.drain(..excess);
                            self.truncated = true;
                        }
                        output.extend_from_slice(&buf[..size]);
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => break,
                    Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                    Err(_) => return Err("exec_failed"),
                }
            }
        }
        Ok(())
    }
}

pub enum Execution {
    Waiting { actor: String, args: Value, since: Instant },
    Running(PendingExec),
}

impl Execution {
    pub fn terminate(&mut self) {
        if let Self::Running(exec) = self { exec.terminate(); }
    }

    pub fn waiting(&self) -> Option<Instant> {
        match self {
            Self::Waiting { since, .. } => Some(*since),
            Self::Running(_) => None,
        }
    }
}

pub enum Outcome {
    Done(Value),
    Pending(Execution),
}

/// `defer` 为真时 `bash` 只做授权与启动，由调用方轮询收尾，避免一条慢命令卡住整个宿主。
pub fn run(host: &Host<'_>, dispatch: i64, name: &str, call_id: &str, args: &Value, observed: i64,
    defer: bool, job: Option<&str>) -> Result<Outcome, String> {
    let background = job.is_some();
    if !host.children.contains_key(&dispatch) || observed < 0 ||
        !(1..=128).contains(&call_id.len()) ||
        !call_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte)) {
        return Err("tool_permission".into());
    }
    if name == "update_workspace_prompt" {
        let actor = claimed_actor(host, dispatch)?;
        let result = workspace_prompt::update(host, Some(&actor), args).map_err(|(code,_)| code.to_owned());
        return audited(host,&actor,name,args["agent"].as_str().unwrap_or(&actor),result).map(Outcome::Done);
    }
    if name == "read" {
        let actor = claimed_actor(host, dispatch)?;
        return read_tool(host, dispatch, &actor, args).map(Outcome::Done);
    }
    // 写工具（含提示词改写与自我反省）在 claim 失效时也要留一条 denied 审计。
    if matches!(name, "write" | "edit" | "bash") {
        let target = requested_target(name, args);
        let actor = match claimed_actor(host, dispatch) {
            Ok(actor) => actor,
            Err(error) => {
                let agent = dispatched_agent(host, dispatch);
                audit_write(host, &agent, name, &target, 0, "denied", static_code(&error))?;
                return Err(error);
            }
        };
        if name == "bash" && defer {
            let queued = host.pending.values().any(|tool| tool.exec.waiting().is_some());
            return match exec_begin(host, dispatch, &actor, args, None, queued) {
                Ok(exec) => Ok(Outcome::Pending(Execution::Running(exec))),
                Err(error) if error == "memory_limit" => Ok(Outcome::Pending(Execution::Waiting {
                    actor, args: args.clone(), since: Instant::now(),
                })),
                Err(error) => Err(error),
            };
        }
        return match name {
            "write" => write_tool(host, dispatch, &actor, args),
            "edit" => edit_tool(host, dispatch, &actor, args),
            "bash" => exec_tool(host, dispatch, &actor, args),
            _ => unreachable!(),
        }.map(Outcome::Done);
    }
    if name == "broadcast" && args["subject"].as_str().is_some_and(|subject|
        subject.trim_start().starts_with("[GOAL_BLOCKED]")) {
        return Ok(Outcome::Done(json!({"decision":"未发送。subject 只写标题，使用 audience=user、type=update，在 text 开头写 [GOAL_BLOCKED] 实际目标编号 外部依赖和证据。","rejected":true,"code":"arguments"})));
    }
    let formatted;
    let args = if matches!(name, "send_message" | "broadcast") {
        if (name == "broadcast") != args.get("audience").is_some() { return Err("arguments".into()); }
        formatted = format_message(args)?;
        &formatted
    } else { args };
    host.db.immediate(|| {
        let db = &host.db;
        let actor = claimed_actor(host, dispatch)?;
        if name == "ask_for_confirmation" {
            return crate::questions::ask(db,dispatch,&actor,args,job);
        }
        let blocked_report = name=="broadcast" && args["audience"]=="user" && args["text"].as_str().is_some_and(|body| {
            let structured=serde_json::from_str::<Value>(body).ok();
            structured.as_ref().and_then(|value|value["text"].as_str()).unwrap_or(body).trim_start().starts_with("[GOAL_BLOCKED]")
        });
        if blocked_report {
            if let Some(message)=crate::questions::restriction(db,dispatch,false)? {
                return Ok(json!({"decision":message,"rejected":true}));
            }
            let report: Value = serde_json::from_str(args["text"].as_str().unwrap_or_default()).map_err(|_| "arguments")?;
            if !crate::goals::valid_blocked_report(db,dispatch,&report)? {
                return Ok(json!({"decision":"未发送。请使用 user + update，在 text 开头写 [GOAL_BLOCKED] 实际目标编号 外部依赖和证据，编号须与本轮目标一致。","rejected":true,"code":"arguments"}));
            }
        }
        match name {
            "broadcast" => broadcast(host, dispatch, &actor, call_id, args, observed, background),
            "stop_working" => stop(host, dispatch, &actor, call_id, args, background),
            "send_message" =>
                direct_tools::run(host, dispatch, &actor, call_id, args),
            _ => Err("tool_permission".into()),
        }
    }).map(Outcome::Done)
}

fn format_message(input: &Value) -> Result<Value, String> {
    let mut args = input.clone();
    let fields = args.as_object_mut().ok_or("arguments")?;
    if fields.get("audience").is_some_and(|value| value != "user" && value != "team") {
        return Err("arguments".into());
    }
    if ["audience", "targets", "reply_to"].iter().filter(|key| fields.contains_key(**key)).count() != 1 {
        return Err("arguments".into());
    }
    if ["audience", "type", "subject", "references", "evidence"].iter().any(|key| fields.contains_key(*key)) {
        let mut content = json!({});
        for key in ["type", "subject", "text", "references", "evidence"] {
            if let Some(value) = fields.remove(key) { content[key] = value; }
        }
        let broadcast = fields.contains_key("audience");
        let valid_type = if broadcast {
            matches!(content["type"].as_str(), Some("chat" | "update" | "private"))
        } else {
            matches!(content["type"].as_str(), Some("request" | "feedback" | "proposal" | "decision" | "update" | "question"))
        };
        if content["type"] == "private" {
            if fields.get("audience") != Some(&json!("user")) { return Err("arguments".into()); }
            fields.insert("audience".into(), json!("private"));
        }
        if !valid_type ||
            content["text"].as_str().is_none_or(|text| text.trim().is_empty()) ||
            (content.get("subject").is_some() || !fields.contains_key("reply_to")) &&
            content["subject"].as_str().is_none_or(|text| text.trim().is_empty() || text.len()>512) {
            return Err("arguments".into());
        }
        for key in ["references", "evidence"] {
            if let Some(value) = content.get(key) {
                let items = value.as_array().ok_or("arguments")?;
                if items.len()>32 || items.iter().any(|item| item.as_str().is_none_or(|text| text.trim().is_empty() || text.len()>2048)) {
                    return Err("arguments".into());
                }
            }
        }
        fields.insert("text".into(), Value::String(content.to_string()));
    }
    Ok(args)
}

fn claimed_actor(host: &Host<'_>, dispatch: i64) -> Result<String, String> {
    if host.db.integer(GENERATION, &[])?.unwrap_or(0) != host.generation {
        return Err("control_stop".into());
    }
    let actor = host.db.text(c"SELECT coalesce((SELECT d.agent FROM team_dispatch d JOIN ledger_roster r
        ON r.team_id=? AND r.agent=d.agent AND r.active=1
        WHERE d.id=? AND d.generation=? AND d.claimant_pid=? AND d.status='claimed'),'')",
        &[Text(host.team()), Integer(dispatch), Integer(host.generation), Integer(host.owner)])
        .map_err(|_| "control_stop")?;
    if actor.is_empty() { Err("tool_permission".into()) } else { Ok(actor) }
}

fn read_tool(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value) -> Result<Value, String> {
    let args = args.as_object().ok_or("arguments")?;
    if args.len() != 1 { return Err("arguments".into()); }
    let relative = args.get("path").and_then(Value::as_str).filter(|path| !path.is_empty())
        .ok_or("arguments")?;
    let root = host.workspace_read.as_ref().ok_or("tool_permission")?;
    authorize_tool(host, dispatch, actor, "read")?;
    let content = root.read(relative, Duration::from_millis(2000))?;
    if !root.still_pinned() { return Err("tool_permission".into()); }
    authorize_tool(host, dispatch, actor, "read")?;
    Ok(json!({"text":content, "truncated":false}))
}

fn check_file_target(host: &Host<'_>, relative: &str) -> Result<(), String> {
    if crate::session_config::load(&host.db,host.session())?
        .is_some_and(|config| config.workspace_prompt.values().any(|path| path == relative)) {
        return Err("tool_permission".into());
    }
    Ok(())
}

fn write_tool(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value) -> Result<Value, String> {
    let args = args.as_object().ok_or("arguments")?;
    if args.len() != 2 { return Err("arguments".into()); }
    let relative = args.get("path").and_then(Value::as_str).filter(|path| !path.is_empty())
        .ok_or("arguments")?;
    let content = args.get("content").and_then(Value::as_str).ok_or("arguments")?;
    let outcome = (|| {
        authorize_tool(host, dispatch, actor, "write")?;
        check_file_target(host,relative)?;
        let root = host.workspace_read.as_ref().ok_or("tool_permission")?;
        crate::storage::check(root.path())?;
        let bytes = if permission::effective(host)? == policy::Mode::FullAccess {
            full_access::write(root.path(), relative, content.as_bytes())?
        } else {
            root.write(relative, content.as_bytes(), crate::workspace_write::WriteMode::Parents)?
        };
        authorize_tool(host, dispatch, actor, "write")?;
        Ok(json!({"path":relative, "bytes":bytes}))
    })();
    audited(host, actor, "write", relative, outcome)
}

/// `edit`：唯一匹配后落盘；读与写同源档位，授权前后各核对一次。
fn edit_tool(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value) -> Result<Value, String> {
    let args = args.as_object().ok_or("arguments")?;
    if args.len() != 3 { return Err("arguments".into()); }
    let relative = args.get("path").and_then(Value::as_str).filter(|path| !path.is_empty())
        .ok_or("arguments")?;
    let old = args.get("old").and_then(Value::as_str).filter(|old| !old.is_empty())
        .ok_or("arguments")?;
    let replacement = args.get("replacement").and_then(Value::as_str).ok_or("arguments")?;
    let outcome = (|| {
        authorize_tool(host, dispatch, actor, "edit")?;
        check_file_target(host,relative)?;
        let root = host.workspace_read.as_ref().ok_or("tool_permission")?;
        crate::storage::check(root.path())?;
        let full = permission::effective(host)? == policy::Mode::FullAccess;
        let original = if full {
            full_access::read(root.path(), relative)?
        } else {
            root.read(relative, Duration::from_millis(2000))?
        };
        if original.matches(old).count() != 1 { return Err("edit_mismatch".into()); }
        let updated = original.replacen(old, replacement, 1);
        let bytes = if full {
            full_access::write(root.path(), relative, updated.as_bytes())?
        } else {
            root.write(relative, updated.as_bytes(), crate::workspace_write::WriteMode::Existing)?
        };
        authorize_tool(host, dispatch, actor, "edit")?;
        Ok(json!({"path":relative, "changed":true, "bytes":bytes}))
    })();
    audited(host, actor, "edit", relative, outcome)
}

fn exec_tool(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value) -> Result<Value, String> {
    let mut pending = match exec_begin(host, dispatch, actor, args, None, false) {
        Err(error) if error == "memory_limit" => return audited(host, actor, "bash", "", Err(error)),
        result => result?,
    };
    let mut sample = Instant::now();
    let mut monitor = crate::memory::Monitor::default();
    loop {
        let exceeded = if Instant::now() >= sample {
            sample = Instant::now() + crate::memory::SAMPLE_INTERVAL;
            !host.memory.watch(&mut monitor, std::iter::once(pending.pid()), std::iter::empty()).bash.is_empty()
        } else { false };
        if pending.ready(exceeded) { break; }
        std::thread::sleep(Duration::from_millis(10));
    }
    exec_finish(host, pending, false)
}

pub fn resume(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value, job: Option<&str>,
    since: Instant) -> Result<Option<PendingExec>, String> {
    if since.elapsed() >= crate::memory::QUEUE_TIMEOUT {
        return audited(host, actor, "bash", "", Err("memory_limit".into())).map(|_| unreachable!());
    }
    match exec_begin(host, dispatch, actor, args, job, false) {
        Err(error) if error == "memory_limit" => Ok(None),
        result => result.map(Some),
    }
}

fn exec_begin(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value, job: Option<&str>,
    queued: bool) -> Result<PendingExec, String> {
    let started = (|| {
        let (script, timeout) = bash_arguments(args)?;
        if let Some(job) = job {
            let key = format!("async-tool:{job}");
            if host.db.integer(GENERATION, &[])?.unwrap_or(0) != host.generation ||
                host.db.integer(c"SELECT 1 FROM records JOIN ledger_roster r ON r.agent=json_extract(value,'$.agent')
                    WHERE key=? AND r.team_id=? AND r.active=1 AND r.agent=? AND json_extract(value,'$.origin')=?
                    AND json_extract(value,'$.generation')=? AND json_extract(value,'$.delegated')=1
                    AND json_extract(value,'$.name')='bash' AND json_type(value,'$.result') IS NULL",
                    &[Text(&key), Text(host.team()), Text(actor), Integer(dispatch), Integer(host.generation)])? != Some(1) {
                return Err("control_stop".to_owned());
            }
            require_tool_grant(host, actor, "bash")?;
        } else {
            authorize_tool(host, dispatch, actor, "bash")?;
        }
        let mode = permission::effective(host)?;
        let root = host.workspace_read.as_ref().ok_or("tool_permission")?;
        let sandboxed = mode == policy::Mode::WorkspaceWrite;
        crate::storage::check(root.path())?;
        if queued { return Err("memory_limit".into()); }
        let permit = host.memory.bash()?;
        let mut command = crate::bash::command(mode, root, script)?;
        host.memory.isolate(&mut command).map_err(|_| "sandbox_unavailable".to_owned())?;
        let mut child = command.stdin(Stdio::null())
            .stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn().map_err(|_| if sandboxed { "sandbox_unavailable" } else { "exec_failed" }.to_owned())?;
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let output = child.stdout.as_ref().unwrap().as_raw_fd();
            let error = child.stderr.as_ref().unwrap().as_raw_fd();
            if [output, error].into_iter().any(|fd| unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) } < 0) {
                unsafe { libc::kill(-(child.id() as i32), libc::SIGKILL); }
                let _ = child.kill();
                let _ = child.wait();
                return Err("exec_failed".to_owned());
            }
        }
        Ok((child, timeout, sandboxed, permit))
    })();
    match started {
        Ok((child, timeout, sandboxed, permit)) => Ok(PendingExec {dispatch, actor: actor.to_owned(), permit,
            child, deadline: Instant::now() + timeout, truncated: false, sandboxed,
            #[cfg(unix)] output: Default::default(), #[cfg(unix)] failure: None}),
        Err(error) if error == "memory_limit" => Err(error),
        Err(error) => audited(host, actor, "bash", "", Err(error)).map(|_| unreachable!()),
    }
}

fn bash_arguments(args: &Value) -> Result<(&str, Duration), String> {
    let args = args.as_object().ok_or("arguments")?;
    if args.keys().any(|key| !matches!(key.as_str(), "command" | "timeout")) { return Err("arguments".into()); }
    let command = args.get("command").and_then(Value::as_str)
        .filter(|text| !text.trim().is_empty() && text.len() <= 32_768 && !text.contains('\0')).ok_or("arguments")?;
    if crate::trace::has_http_url_credentials(command) { return Err("credential_in_url".into()); }
    crate::bash::check_waits(command)?;
    let timeout = match args.get("timeout") {
        None => 120,
        Some(value) => value.as_u64().filter(|seconds| (1..=600).contains(seconds)).ok_or("arguments")?,
    };
    Ok((command, Duration::from_secs(timeout)))
}

/// 收尾一个已启动的 `bash`：退出即取输出，超过截止时间即杀进程并报 `tool_timeout`。
pub fn exec_finish(host: &Host<'_>, mut pending: PendingExec, background: bool) -> Result<Value, String> {
    let actor = pending.actor.clone();
    #[cfg(unix)]
    if let Some(code) = pending.failure {
        pending.terminate();
        if code == "bash_memory_limit" {
            audit_write(host, &actor, "bash", "", 0, "allowed", code)?;
            return Err(code.into());
        }
        return audited(host, &actor, "bash", "", Err(code.into()));
    }
    let finished = pending.child.try_wait().map_err(|_| "exec_failed".to_owned());
    let outcome = match finished {
        Ok(None) => {
            pending.terminate();
            Err("tool_timeout".to_owned())
        }
        Ok(Some(status)) => (|| {
            pending.terminate_group();
            if background {
                if host.db.integer(GENERATION, &[])?.unwrap_or(0) != host.generation ||
                    host.db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1",
                        &[Text(host.team()), Text(&actor)])? != Some(1) ||
                    !host.workspace_read.as_ref().is_some_and(|root| root.still_pinned()) ||
                    (!pending.sandboxed && permission::effective(host)? != policy::Mode::FullAccess) {
                    return Err("tool_permission".into());
                }
                require_tool_grant(host, &actor, "bash")?;
            } else {
                authorize_tool(host, pending.dispatch, &actor, "bash")?;
            }
            #[cfg(unix)]
            let (stdout, stderr, status) = {
                pending.drain()?;
                let [stdout, stderr] = pending.output;
                (stdout, stderr, status)
            };
            #[cfg(not(unix))]
            let (stdout, stderr, status) = {
                let _ = status;
                let output = pending.child.wait_with_output().map_err(|_| "exec_failed".to_owned())?;
                (output.stdout, output.stderr, output.status)
            };
            let stderr_text = String::from_utf8_lossy(&stderr);
            if pending.sandboxed && !status.success() && stderr_text.lines().any(|line|
                line.starts_with("sandbox-exec:") || line.starts_with("bwrap:")) {
                return Err("sandbox_unavailable".into());
            }
            Ok(json!({"stdout":String::from_utf8_lossy(&stdout).to_string(),
                "stderr":stderr_text,
                "exit":status.code().unwrap_or(-1), "stopped":true,
                "truncated":pending.truncated,"bytes":stdout.len() + stderr.len()}))
        })(),
        Err(error) => { pending.terminate(); Err(error) },
    };
    // Nonzero exit is a known command outcome, not a failed launch. Keep the
    // bounded output for the caller (e.g. du emits partial sizes and exits 1).
    if let Ok(value) = &outcome {
        if value["exit"] != 0 {
            audit_write(host, &actor, "bash", "", value["bytes"].as_i64().unwrap_or(0), "allowed", "exec_failed")?;
            return outcome;
        }
    }
    audited(host, &actor, "bash", "", outcome)
}

/// 审计落点：每次写类尝试都恰写一行；审计写不进去就整单失败（不静默丢审计）。
fn audited(host: &Host<'_>, actor: &str, tool: &str, target: &str, outcome: Result<Value, String>)
    -> Result<Value, String>
{
    let (decision, bytes, reason) = match &outcome {
        Ok(value) => ("allowed", value["bytes"].as_i64().unwrap_or(0), ""),
        Err(error) => ("denied", 0, static_code(error)),
    };
    audit_write(host, actor, tool, target, bytes, decision, reason)?;
    outcome
}

fn audit_write(host: &Host<'_>, agent: &str, tool: &str, target: &str, bytes: i64, decision: &str,
    reason: &str) -> Result<(), String>
{
    let mode = permission::effective(host).unwrap_or(policy::DEFAULT_MODE);
    audit::record(&host.db, &audit::Event { session: host.session(), agent, mode, tool, target,
        bytes, decision, reason }).map(|_| ()).map_err(|_| "audit".to_owned())
}

fn dispatched_agent(host: &Host<'_>, dispatch: i64) -> String {
    host.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')", &[Integer(dispatch)])
        .unwrap_or_default()
}

/// 只从写入和编辑的参数中取审计目标，不把 Bash 命令文本写入审计。
fn requested_target(tool: &str, args: &Value) -> String {
    match tool {
        "write" | "edit" => args["path"].as_str().unwrap_or_default().chars().take(4096).collect(),
        _ => String::new(),
    }
}

/// 把宿主内部的字符串错误收敛到固定错误码集合（与 `main::tool_error_code` 同源语义）。
fn static_code(error: &str) -> &'static str {
    match error {
        "disk_pressure" => "disk_pressure",
        "memory_limit" => "memory_limit",
        "arguments" => "arguments",
        "message" => "message",
        "targets" => "targets",
        "tool_permission" => "tool_permission",
        "prompt_target_missing" => "prompt_target_missing",
        "goal_report_required" => "goal_report_required",
        "control_stop" => "control_stop",
        "permission" => "permission",
        "evidence" => "evidence",
        "review_pending" => "review_pending",
        "review" => "review",
        "event" => "event",
        "not_found" => "not_found",
        "path" => "path",
        "output_limit" => "output_limit",
        "not_text" => "not_text",
        "exec_denied" => "exec_denied",
        "exec_failed" => "exec_failed",
        "credential_in_url" => "credential_in_url",
        "sleep_disabled" => "sleep_disabled",
        "sandbox_unavailable" => "sandbox_unavailable",
        "tool_timeout" => "tool_timeout",
        "edit_mismatch" => "edit_mismatch",
        "runtime_busy" => "runtime_busy",
        "audit" => "audit",
        _ => "tool_failed",
    }
}

/// 唯一的工具授权闸门：当前 claim + 代次 + 共享过滤函数给出的授予集合。
fn authorize_tool(host: &Host<'_>, dispatch: i64, agent: &str, tool: &str) -> Result<(), String> {
    claim_gate(&host.db, host.team(), dispatch, host.generation, host.owner, agent)?;
    require_tool_grant(host, agent, tool)
}

fn require_tool_grant(host: &Host<'_>, agent: &str, tool: &str) -> Result<(), String> {
    if !permission::grants(host, agent)?.iter().any(|name| name == tool) {
        return Err("tool_permission".into());
    }
    // 权限不删减模型可见的工具清单；在调用时拒绝不允许的工具。
    if policy::deny_reason(permission::effective(host)?, tool).is_some() {
        return Err("tool_permission".into());
    }
    Ok(())
}

fn claim_gate(db: &crate::sqlite::Database, team: &str, dispatch: i64, generation: i64,
    owner: i64, agent: &str) -> Result<(), String> {
    let actor = db.text(c"SELECT coalesce((SELECT d.agent FROM team_dispatch d JOIN ledger_roster r
        ON r.team_id=? AND r.agent=d.agent AND r.active=1
        WHERE d.id=? AND d.generation=? AND d.claimant_pid=? AND d.status='claimed'),'')",
        &[Text(team), Integer(dispatch), Integer(generation), Integer(owner)])?;
    if actor != agent {
        return Err("tool_permission".into());
    }
    if db.integer(GENERATION, &[])?.unwrap_or(0) != generation {
        return Err("control_stop".into());
    }
    Ok(())
}

fn broadcast(host: &Host<'_>, dispatch: i64, actor: &str, call_id: &str, args: &Value, observed: i64, background: bool)
    -> Result<Value, String> {
    let args = args.as_object().ok_or("arguments")?;
    if args.keys().any(|key| !matches!(key.as_str(), "text" | "audience")) {
        return Err("arguments".into());
    }
    let body = args.get("text").and_then(Value::as_str).map(str::trim)
        .filter(|text| !text.is_empty() && !text.contains('\0') && text.encode_utf16().count() <= 20_000)
        .ok_or("message")?;
    let kind = match args.get("audience") {
        Some(value) if value == "team" => "team_broadcast",
        Some(value) if value == "user" => "speech",
        Some(value) if value == "private" => "private_user",
        Some(value) if value == "stop_update" => "speech",
        _ => return Err("arguments".into()),
    };
    let db = &host.db;
    let stopping = args["audience"] == "stop_update";
    let prefix = if stopping { format!("stop:{dispatch}:") } else { format!("r4:{dispatch}:") };
    let external = format!("{prefix}{call_id}");
    let previous = db.text(c"SELECT coalesce((SELECT s.payload FROM stream s
        JOIN ledger_message m ON m.id=s.ref_id AND m.team_id=s.team_id
        WHERE m.team_id=? AND m.source=? AND (m.external_id=? OR
          (?='speech' AND m.kind='speech' AND m.body=? AND substr(m.external_id,1,length(?))=?))
        LIMIT 1),'null')", &[Text(host.team()), Text(actor), Text(&external), Text(kind),
        Text(body), Text(&prefix), Text(&prefix)])?;
    let previous: Value = serde_json::from_str(&previous).map_err(|error| error.to_string())?;
    if let Some(message) = previous.get("message") {
        if message["body"] != body || message["kind"] != kind { return Err("tool_permission".into()); }
        return Ok(message.clone());
    }
    if kind != "private_user" && !stopping {
        let public_after = db.text(c"SELECT coalesce((SELECT json_object('seq',s.seq,'source',m.source,'kind',s.kind)
            FROM stream s JOIN ledger_message m ON m.id=s.ref_id AND m.team_id=s.team_id
            WHERE s.team_id=? AND s.kind IN ('team_broadcast','speech') AND s.seq>? AND m.source<>?
            AND coalesce(m.external_id,'') NOT GLOB 'stop:*'
            AND EXISTS(SELECT 1 FROM json_each(m.targets) WHERE value=?)
            ORDER BY s.seq LIMIT 1),'null')", &[Text(host.team()), Integer(observed), Text(actor), Text(actor)])?;
        let winner: Value = serde_json::from_str(&public_after).map_err(|error| error.to_string())?;
        if !winner.is_null() {
            if !background {
                db.run(c"UPDATE team_dispatch SET context=json_set(context,'$.deferredConflict',json(?)) WHERE id=?",
                    &[Text(&json!({"seq":winner["seq"],"call":call_id}).to_string()), Integer(dispatch)])?;
            }
            return Ok(json!({"channelConflict":winner}));
        }
    }
    let targets = if kind == "private_user" { "[]".to_owned() } else { db.text(c"SELECT json_group_array(agent) FROM
        (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 AND agent<>? ORDER BY agent)",
        &[Text(host.team()), Text(actor)])? };
    let counter = db.integer(c"SELECT value FROM ledger_counter WHERE name='M'", &[])?.unwrap_or(0)
        .checked_add(1).filter(|value| (1..=9_007_199_254_740_991).contains(value)).ok_or("message_counter")?;
    let id = format!("M-{counter:04}");
    let at = now();
    db.run(c"INSERT INTO ledger_counter(name,value) VALUES('M',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
        &[Integer(counter)])?;
    db.run(c"INSERT INTO ledger_message(id,team_id,kind,source,targets,points,body,created_at,external_id)
        VALUES (?,?,?,?,?,'[]',?,?,?)", &[Text(&id), Text(host.team()), Text(kind), Text(actor),
        Text(&targets), Text(body), Integer(at), Text(&external)])?;
    let seq = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("message_sequence")?;
    let targets: Vec<String> = serde_json::from_str(&targets).map_err(|error| error.to_string())?;
    let message = json!({"seq":seq,"id":id,"team_id":host.team(),"kind":kind,"source":actor,"targets":targets,
        "reply_to":null,"points":[],"body":body,"created_at":at,"external_id":external});
    let summary = match kind {
        "private_user" => format!("{actor} 私信用户"),
        "speech" => format!("{actor} 向用户回复"),
        _ => format!("{actor} 在群聊发言"),
    };
    let indexed = format!("{kind}\n{id}\n{actor}\n{}\n{body}\n{summary}", targets.join(" "));
    let payload = json!({"message":message}).to_string();
    db.run(c"INSERT INTO stream(team_id,kind,ref_id,source,summary,index_text,payload,at)
        VALUES (?,?,?,?,?,?,?,?)", &[Text(host.team()), Text(kind), Text(&id),
        Text(actor), Text(&summary), Text(&indexed), Text(&payload), Integer(at)])?;
    let stream = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("message_sequence")?;
    if kind == "private_user" { return Ok(message); }
    db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id) VALUES (?,?,?,?)",
        &[Integer(stream), Text(&indexed), Text(kind), Text(&id)])?;
    let delivery = if kind == "team_broadcast" { crate::delivery::Delivery::Preload }
        else { crate::delivery::Delivery::Deferred };
    let policy = crate::questions::policy_goal(db,dispatch)?;
    if kind == "speech" && !stopping {
        crate::goals::resume_member(db, host.generation, &policy, actor, body)?;
    }
    for target in &targets {
        crate::delivery::enqueue(db, host.generation, target, delivery,
            json!({"replyMode":"peer_message","broadcastSeq":stream,"policyGoal":policy}))?;
    }
    Ok(message)
}

fn stop(host: &Host<'_>, dispatch: i64, actor: &str, call_id: &str, args: &Value, background: bool) -> Result<Value, String> {
    let fields = args.as_object().ok_or("arguments")?;
    if fields.keys().any(|key| key != "reason" && key != "status") ||
        fields.get("status").is_some_and(|value| !matches!(value.as_str(),Some("continue"|"wait"|"done"|"blocked"))) ||
        args["reason"].as_str().is_none_or(|reason| reason.trim().is_empty() || reason.contains('\0') || reason.len() > 20_000) {
        return Err("arguments".into());
    }
    let db = &host.db;
    if background {
        return Ok(json!({"stopped":false,"goalIntentRecorded":false,"message":"后台调用不会结束当前运行；如需停止，请同步调用 stop_working。"}));
    }
    let receipt = crate::goals::record_stop(db,host.team(),dispatch,actor,args)?;
    let update = json!({"type":"update","subject":format!("{actor}暂停当前工作"),"text":args["reason"]});
    let publication = broadcast(host, dispatch, actor, call_id,
        &json!({"audience":"stop_update","text":update.to_string()}), 0, false)?;
    let at = now();
    db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?", &[Text(host.team()), Text(actor)])?;
    db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at) VALUES(?,?,'idle',?)
        ON CONFLICT(team_id,agent) DO UPDATE SET state='idle',updated_at=excluded.updated_at",
        &[Text(host.team()), Text(actor), Integer(at)])?;
    let state = db.text(c"SELECT json_object('team_id',team_id,'agent',agent,'chat_cursor',chat_cursor,
        'inbox_cursor',inbox_cursor,'state',state,'updated_at',updated_at)
        FROM ledger_agent_state WHERE team_id=? AND agent=?", &[Text(host.team()), Text(actor)])?;
    let mut result: Value = serde_json::from_str(&state).map_err(|error| error.to_string())?;
    result["id"] = publication["id"].clone();
    result.as_object_mut().ok_or("invalid stop state")?.extend(receipt.as_object().unwrap().clone());
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sqlite::Database;
    use std::fs;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = fs::remove_file(&self.0); }
    }

    fn fixture() -> (Fixture, Database) {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let file = std::env::temp_dir().join(format!("teamharness-read-gate-{}-{stamp}.sqlite", std::process::id()));
        fs::OpenOptions::new().write(true).create_new(true).open(&file).unwrap();
        let db = Database::open_existing(&file).unwrap();
        for statement in [c"CREATE TABLE records(key TEXT PRIMARY KEY, value TEXT)",
            c"CREATE TABLE ledger_roster(team_id TEXT, agent TEXT, active INTEGER)",
            c"CREATE TABLE team_dispatch(id INTEGER PRIMARY KEY, generation INTEGER, agent TEXT, claimant_pid INTEGER, status TEXT)",
            c"INSERT INTO records VALUES ('control:run-generation','7')",
            c"INSERT INTO ledger_roster VALUES ('fixture','A',1)",
            c"INSERT INTO team_dispatch VALUES (1,7,'A',42,'claimed')"] {
            db.run(statement, &[]).unwrap();
        }
        (Fixture(file), db)
    }

    #[test]
    fn read_gate_requires_live_claim_member_and_current_generation() {
        let (_fixture, db) = fixture();
        assert_eq!(claim_gate(&db, "fixture", 1, 7, 42, "A"), Ok(()));
        db.run(c"UPDATE ledger_roster SET active=0", &[]).unwrap();
        assert_eq!(claim_gate(&db, "fixture", 1, 7, 42, "A"), Err("tool_permission".into()));
        db.run(c"UPDATE ledger_roster SET active=1", &[]).unwrap();
        db.run(c"UPDATE team_dispatch SET status='finished'", &[]).unwrap();
        assert_eq!(claim_gate(&db, "fixture", 1, 7, 42, "A"), Err("tool_permission".into()));
        db.run(c"UPDATE team_dispatch SET status='claimed'", &[]).unwrap();
        db.run(c"UPDATE records SET value='8' WHERE key='control:run-generation'", &[]).unwrap();
        assert_eq!(claim_gate(&db, "fixture", 1, 7, 42, "A"), Err("control_stop".into()));
    }

    #[test]
    fn bash_rejects_sleep_commands_not_prose() {
        for command in [
            "sleep 290; python3 poll15.py; date", "echo before && /bin/sleep 1",
            "while true; do sleep 2; done", "echo \"$(sleep 10)\"", "env A=1 command sleep 3",
            "bash -lc 'date; sleep 4'", "sleep 10 &", "date | 'sleep' 2", "A=1 /usr/bin/sleep 1",
        ] {
            assert_eq!(bash_arguments(&json!({"command":command})), Err("sleep_disabled".into()), "{command}");
        }
        for command in ["echo sleep", "rg 'sleep 290' .", "date # sleep 10", "cat <<'EOF'\nsleep 2\nEOF",
            "python3 sleep.py", "printf 'a; sleep 5'", "bash -c 'echo sleep'"] {
            assert!(bash_arguments(&json!({"command":command})).is_ok(), "{command}");
        }
    }

    #[test]
    fn bash_rejects_inline_http_url_credentials() {
        for command in [
            "git ls-remote 'https://oauth2:example@host.test/repo'",
            r#"git ls-remote "https://oauth2:${TOKEN}@host.test/repo""#,
            "curl HTTPS://account@host.test",
        ] {
            assert_eq!(bash_arguments(&json!({"command":command})), Err("credential_in_url".into()));
        }
        for command in ["curl https://host.test/repo/@path?email=a@b.test", "printf '%s' 'name@host.test'"] {
            assert!(bash_arguments(&json!({"command":command})).is_ok());
        }
    }

    #[test]
    fn permission_grant_sets_are_the_single_filter() {
        let profile: Vec<String> = ["read", "write", "edit", "exec", "bash"]
            .iter().map(|name| (*name).to_owned()).collect();
        assert_eq!(policy::granted_tools(policy::Mode::ReadOnly, &profile, None), vec!["read"]);
        assert_eq!(policy::granted_tools(policy::Mode::WorkspaceWrite, &profile, None)[0], "read");
        assert!(policy::granted_tools(policy::Mode::WorkspaceWrite, &profile, None).contains(&"write".to_owned()));
        assert!(policy::granted_tools(policy::Mode::FullAccess, &profile, None).contains(&"bash".to_owned()));
        assert_eq!(policy::granted_tools(policy::Mode::FullAccess, &profile, Some(&vec!["read".to_owned()])),
            vec!["read"]);
    }
}
