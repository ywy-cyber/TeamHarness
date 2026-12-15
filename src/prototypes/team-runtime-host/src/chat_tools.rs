use crate::{GENERATION, Host, audit, full_access, now, permission, sqlite::Value::{Integer, Text},
    workspace_prompt};
use serde_json::{Value, json};
use std::{
    process::{Child, Command, Stdio},
    time::{Duration, Instant},
};
use teamharness_permission_policy as policy;

#[path = "direct_tools.rs"]
mod direct_tools;
#[path = "handoff.rs"]
mod handoff;
#[path = "ledger_tools.rs"]
mod ledger_tools;

/// 已启动但尚未收尾的 `exec`：宿主把它挂在主循环上轮询，等待期间仍能服务其他成员。
pub struct PendingExec {
    pub dispatch: i64,
    pub actor: String,
    target: String,
    pub child: Child,
    pub deadline: Instant,
    #[cfg(unix)]
    output: [Vec<u8>; 2],
    #[cfg(unix)]
    output_error: Option<&'static str>,
}

impl PendingExec {
    pub fn ready(&mut self) -> bool {
        #[cfg(unix)]
        if let Err(error) = self.drain() {
            self.output_error = Some(error);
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
        let mut total = self.output.iter().map(Vec::len).sum::<usize>();
        for (stream, output) in streams.into_iter().zip(&mut self.output) {
            let Some(stream) = stream else { continue };
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(size) => {
                        total += size;
                        if total > 20_000 { return Err("output_limit"); }
                        output.extend_from_slice(&buf[..size]);
                    }
                    Err(error) if error.kind() == ErrorKind::WouldBlock => break,
                    Err(_) => return Err("exec_failed"),
                }
            }
        }
        Ok(())
    }
}

pub enum Outcome {
    Done(Value),
    Pending(PendingExec),
}

/// `defer` 为真时 `exec` 只做授权与启动，由调用方轮询收尾，避免一条慢命令卡住整个宿主。
pub fn run(host: &Host<'_>, dispatch: i64, name: &str, call_id: &str, args: &Value, observed: i64,
    defer: bool) -> Result<Outcome, String> {
    if !host.children.contains_key(&dispatch) || observed < 0 ||
        !(1..=128).contains(&call_id.len()) ||
        !call_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_-".contains(&byte)) {
        return Err("tool_permission".into());
    }
    if matches!(name, "satisfy_item" | "review_item") {
        return crate::control::worker_review(host, dispatch, name, args).map(Outcome::Done);
    }
    if name == "read" {
        let actor = claimed_actor(host, dispatch)?;
        return read_tool(host, dispatch, &actor, args).map(Outcome::Done);
    }
    // 写工具（含提示词改写与自我反省）在 claim 失效时也要留一条 denied 审计。
    if matches!(name, "write" | "edit" | "exec" | workspace_prompt::UPDATE_TOOL | workspace_prompt::SELF_REVIEW_TOOL) {
        let target = requested_target(name, args);
        let actor = match claimed_actor(host, dispatch) {
            Ok(actor) => actor,
            Err(error) => {
                let agent = dispatched_agent(host, dispatch);
                audit_write(host, &agent, name, &target, 0, "denied", static_code(&error))?;
                return Err(error);
            }
        };
        if name == "exec" && defer {
            return exec_begin(host, dispatch, &actor, args).map(Outcome::Pending);
        }
        return match name {
            "write" => write_tool(host, dispatch, &actor, args),
            "edit" => edit_tool(host, dispatch, &actor, args),
            "exec" => exec_tool(host, dispatch, &actor, args),
            _ => prompt_tool(host, dispatch, &actor, name, args),
        }.map(Outcome::Done);
    }
    host.db.immediate(|| {
        let db = &host.db;
        let actor = claimed_actor(host, dispatch)?;
        match name {
            "broadcast_to_team" => broadcast(host, dispatch, &actor, call_id, args, observed),
            "handoff" => handoff::run_in_transaction(db, host.team(), &actor, args, now()),
            "stop_working" => stop(host, dispatch, &actor, args),
            "send_message_to_team_member" | "reply_message" =>
                direct_tools::run(host, dispatch, &actor, name, call_id, args),
            "team_event" | "team_task" => ledger_tools::run(host, &actor, name, args),
            _ => Err("tool_permission".into()),
        }
    }).map(Outcome::Done)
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

/// `write`：档位授予 → 落盘（`full-access` 可写根外，其余只写工作区根内）→ 落审计。
fn write_tool(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value) -> Result<Value, String> {
    let args = args.as_object().ok_or("arguments")?;
    if args.len() != 2 { return Err("arguments".into()); }
    let relative = args.get("path").and_then(Value::as_str).filter(|path| !path.is_empty())
        .ok_or("arguments")?;
    let content = args.get("content").and_then(Value::as_str).ok_or("arguments")?;
    let outcome = (|| {
        authorize_tool(host, dispatch, actor, "write")?;
        let root = host.workspace_read.as_ref().ok_or("tool_permission")?;
        let bytes = if permission::effective(host)? == policy::Mode::FullAccess {
            full_access::write(root.path(), relative, content.as_bytes())?
        } else {
            root.write(relative, content.as_bytes())?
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
        let root = host.workspace_read.as_ref().ok_or("tool_permission")?;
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
            root.write(relative, updated.as_bytes())?
        };
        authorize_tool(host, dispatch, actor, "edit")?;
        Ok(json!({"path":relative, "changed":true, "bytes":bytes}))
    })();
    audited(host, actor, "edit", relative, outcome)
}

/// `exec`：档位 + 白名单 + 禁解释器；`full-access` 不再查白名单但仍是"非交互"执行
/// （stdin 恒为 /dev/null、不开 pty、5 秒超时、输出 20KB 上限）。
fn exec_tool(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value) -> Result<Value, String> {
    let mut pending = exec_begin(host, dispatch, actor, args)?;
    while !pending.ready() {
        std::thread::sleep(Duration::from_millis(10));
    }
    exec_finish(host, pending)
}

fn exec_begin(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value) -> Result<PendingExec, String> {
    let target = exec_target_of(args)?;
    let started = (|| {
        let (command, argv) = exec_arguments(args)?;
        authorize_tool(host, dispatch, actor, "exec")?;
        let mode = permission::effective(host)?;
        policy::exec_allowed(mode, &command, &argv, &policy::exec_allowlist_for(mode))?;
        let root = host.workspace_read.as_ref().ok_or("tool_permission")?;
        let mut child = Command::new(&command).args(&argv).current_dir(root.path())
            .env_clear().env("PATH", "/usr/bin:/bin").stdin(Stdio::null())
            .stdout(Stdio::piped()).stderr(Stdio::piped())
            .spawn().map_err(|_| "exec_failed".to_owned())?;
        #[cfg(unix)]
        {
            use std::os::fd::AsRawFd;
            let output = child.stdout.as_ref().unwrap().as_raw_fd();
            let error = child.stderr.as_ref().unwrap().as_raw_fd();
            if [output, error].into_iter().any(|fd| unsafe { libc::fcntl(fd, libc::F_SETFL, libc::O_NONBLOCK) } < 0) {
                let _ = child.kill();
                let _ = child.wait();
                return Err("exec_failed".to_owned());
            }
        }
        Ok(child)
    })();
    match started {
        Ok(child) => Ok(PendingExec {dispatch, actor: actor.to_owned(), target,
            child, deadline: Instant::now() + Duration::from_secs(5),
            #[cfg(unix)] output: Default::default(), #[cfg(unix)] output_error: None}),
        Err(error) => audited(host, actor, "exec", &target, Err(error)).map(|_| unreachable!()),
    }
}

fn exec_arguments(args: &Value) -> Result<(String, Vec<String>), String> {
    let args = args.as_object().ok_or("arguments")?;
    if args.len() != 2 { return Err("arguments".into()); }
    let command = args.get("command").and_then(Value::as_str).ok_or("arguments")?.to_owned();
    let argv: Vec<String> = args.get("args").and_then(Value::as_array).ok_or("arguments")?
        .iter().map(|value| value.as_str().map(str::to_owned).ok_or("arguments".into()))
        .collect::<Result<_, String>>()?;
    Ok((command, argv))
}

fn exec_target_of(args: &Value) -> Result<String, String> {
    let (command, argv) = exec_arguments(args)?;
    Ok(exec_target(&command, &argv))
}

/// 收尾一个已启动的 `exec`：退出即取输出，超过截止时间即杀进程并报 `tool_timeout`。
pub fn exec_finish(host: &Host<'_>, mut pending: PendingExec) -> Result<Value, String> {
    let target = pending.target.clone();
    let actor = pending.actor.clone();
    #[cfg(unix)]
    if let Some(code) = pending.output_error {
        let _ = pending.child.kill();
        let _ = pending.child.wait();
        return audited(host, &actor, "exec", &target, Err(code.into()));
    }
    let finished = pending.child.try_wait().map_err(|_| "exec_failed".to_owned());
    let outcome = match finished {
        Ok(None) => {
            let _ = pending.child.kill();
            let _ = pending.child.wait();
            Err("tool_timeout".to_owned())
        }
        Ok(Some(status)) => (|| {
            authorize_tool(host, pending.dispatch, &actor, "exec")?;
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
            if stdout.len() + stderr.len() > 20_000 { return Err("output_limit".to_owned()); }
            if !status.success() { return Err("exec_failed".to_owned()); }
            Ok(json!({"stdout":String::from_utf8_lossy(&stdout).to_string(),
                "stderr":String::from_utf8_lossy(&stderr).to_string(),
                "exit":status.code().unwrap_or(-1), "stopped":true,
                "bytes":stdout.len() + stderr.len()}))
        })(),
        Err(error) => Err(error),
    };
    audited(host, &actor, "exec", &target, outcome)
}

/// 提示词工具：`update_workspace_prompt` / `self_review` 与 write 同档位，归属与大小校验
/// 都在 `workspace_prompt` 里，这里只负责授权、审计与错误码收敛。
fn prompt_tool(host: &Host<'_>, dispatch: i64, actor: &str, name: &str, args: &Value) -> Result<Value, String> {
    let target = workspace_prompt::declared_filename(host, actor);
    let outcome = (|| -> Result<Value, (&'static str, String)> {
        authorize_tool(host, dispatch, actor, name).map_err(|error| (static_code(&error), error))?;
        if name == workspace_prompt::UPDATE_TOOL {
            workspace_prompt::update(host, actor, args)
        } else {
            workspace_prompt::self_review(host, actor, args)
        }
    })();
    let (decision, bytes, reason) = match &outcome {
        Ok(value) => ("allowed", value["bytes"].as_i64().unwrap_or(0), ""),
        Err((code, _)) => ("denied", 0, *code),
    };
    audit_write(host, actor, name, &target, bytes, decision, reason)?;
    outcome.map_err(|(code, _)| code.to_owned())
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

/// 审计里的目标：写/编辑是路径，exec 是命令行（截断到 4096 字符），提示词工具按参数推断。
fn requested_target(tool: &str, args: &Value) -> String {
    match tool {
        "write" | "edit" => args["path"].as_str().unwrap_or_default().chars().take(4096).collect(),
        "exec" => args["command"].as_str().map(|command| command.chars().take(4096).collect())
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn exec_target(command: &str, args: &[String]) -> String {
    let mut target = command.to_owned();
    for argument in args {
        if target.len() + argument.len() + 1 > 4096 { break; }
        target.push(' ');
        target.push_str(argument);
    }
    target
}

/// 把宿主内部的字符串错误收敛到固定错误码集合（与 `main::tool_error_code` 同源语义）。
fn static_code(error: &str) -> &'static str {
    match error {
        "arguments" => "arguments",
        "message" => "message",
        "handoff" => "handoff",
        "targets" => "targets",
        "tool_permission" => "tool_permission",
        "prompt_target_missing" => "prompt_target_missing",
        "greeting_reply_required" => "greeting_reply_required",
        "control_stop" => "control_stop",
        "permission" => "permission",
        "evidence" => "evidence",
        "self_review" => "self_review",
        "review_pending" => "review_pending",
        "review" => "review",
        "event" => "event",
        "not_found" => "not_found",
        "path" => "path",
        "output_limit" => "output_limit",
        "not_text" => "not_text",
        "exec_denied" => "exec_denied",
        "exec_failed" => "exec_failed",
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

fn broadcast(host: &Host<'_>, dispatch: i64, actor: &str, call_id: &str, args: &Value, observed: i64)
    -> Result<Value, String> {
    let args = args.as_object().ok_or("arguments")?;
    if args.keys().any(|key| !matches!(key.as_str(), "text" | "audience")) {
        return Err("arguments".into());
    }
    let body = args.get("text").and_then(Value::as_str).map(str::trim)
        .filter(|text| !text.is_empty() && !text.contains('\0') && text.encode_utf16().count() <= 20_000)
        .ok_or("message")?;
    let kind = match args.get("audience") {
        None => "team_broadcast",
        Some(value) if value == "team" => "team_broadcast",
        Some(value) if value == "user" => "speech",
        _ => return Err("arguments".into()),
    };
    let db = &host.db;
    let prefix = format!("r4:{dispatch}:");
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
    if kind == "speech" {
        let greeting = db.integer(c"SELECT 1 FROM team_dispatch WHERE id=? AND json_extract(context,'$.replyMode')='greeting'",
            &[Integer(dispatch)])? == Some(1);
        let public_after = db.text(c"SELECT coalesce((SELECT json_object('seq',s.seq,'at',s.at,'source',m.source,'body',m.body)
            FROM stream s JOIN ledger_message m ON m.id=s.ref_id AND m.team_id=s.team_id
            WHERE s.team_id=? AND s.kind='speech' AND s.seq>? AND m.source<>?
            AND EXISTS(SELECT 1 FROM json_each(m.targets) WHERE value=?)
            ORDER BY s.seq LIMIT 1),'null')", &[Text(host.team()), Integer(observed), Text(actor), Text(actor)])?;
        let winner: Value = serde_json::from_str(&public_after).map_err(|error| error.to_string())?;
        if !greeting && !winner.is_null() {
            let source = winner["source"].as_str().ok_or("message")?;
            let text = format!("[speech #{}] Agent {source} 向用户回复\n{}", winner["seq"],
                winner["body"].as_str().ok_or("message")?);
            return Ok(json!({"channelConflict":{"source":source,"message":{"role":"user",
                "timestamp":winner["at"],"teamBroadcastSeq":winner["seq"],"content":[{"type":"text","text":text}]}}}));
        }
    }
    let targets = db.text(c"SELECT json_group_array(agent) FROM
        (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 AND agent<>? ORDER BY agent)",
        &[Text(host.team()), Text(actor)])?;
    let (task, event) = if kind == "speech" && host.operations_pi.is_some() {
        let context: Value = serde_json::from_str(&db.text(c"SELECT context FROM team_dispatch WHERE id=?",
            &[Integer(dispatch)])?).map_err(|error| error.to_string())?;
        let event = if let Some(id) = context["eventId"].as_str().filter(|id| !id.is_empty()) {
            let event = ledger_tools::run(host, actor, "team_event", &json!({"action":"get","event_id":id}))?;
            if event.is_null() { return Err("not_found".into()); }
            event
        } else { Value::Null };
        let requested = context["taskId"].as_str().filter(|id| !id.is_empty());
        let attached = event["task_id"].as_str();
        if requested.zip(attached).is_some_and(|(task, attached)| task != attached) { return Err("message".into()); }
        let task = if let Some(id) = requested.or(attached) {
            let task = ledger_tools::run(host, actor, "team_task", &json!({"action":"get","task_id":id}))?;
            if task.is_null() { return Err("not_found".into()); }
            task
        } else { Value::Null };
        (task, event)
    } else { (Value::Null, Value::Null) };
    let task_id = task["id"].as_str().unwrap_or_default();
    let event_id = event["id"].as_str().unwrap_or_default();
    let counter = db.integer(c"SELECT value FROM ledger_counter WHERE name='M'", &[])?.unwrap_or(0)
        .checked_add(1).filter(|value| (1..=9_007_199_254_740_991).contains(value)).ok_or("message_counter")?;
    let id = format!("M-{counter:04}");
    let at = now();
    db.run(c"INSERT INTO ledger_counter(name,value) VALUES('M',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
        &[Integer(counter)])?;
    db.run(c"INSERT INTO ledger_message(id,team_id,kind,source,targets,task_id,event_id,points,body,created_at,external_id)
        VALUES (?,?,?,?,?,nullif(?,''),nullif(?,''),'[]',?,?,?)", &[Text(&id), Text(host.team()), Text(kind), Text(actor),
        Text(&targets), Text(task_id), Text(event_id), Text(body), Integer(at), Text(&external)])?;
    let seq = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("message_sequence")?;
    let targets: Vec<String> = serde_json::from_str(&targets).map_err(|error| error.to_string())?;
    let message = json!({"seq":seq,"id":id,"team_id":host.team(),"kind":kind,"source":actor,"targets":targets,
        "task_id":task["id"],"event_id":event["id"],"reply_to":null,"points":[],"body":body,"created_at":at,"external_id":external});
    let summary = if kind == "speech" { format!("{actor} 向用户回复") } else { format!("{actor} 在群聊发言") };
    let indexed = format!("{kind}\n{id}\n{actor}\n{}\n{body}\n{summary}", targets.join(" "));
    let payload = json!({"message":message,"task":task,"event":event}).to_string();
    db.run(c"INSERT INTO stream(team_id,kind,ref_id,task_id,event_id,source,summary,index_text,payload,at)
        VALUES (?,?,?,nullif(?,''),nullif(?,''),?,?,?,?,?)", &[Text(host.team()), Text(kind), Text(&id),
        Text(task_id), Text(event_id), Text(actor), Text(&summary), Text(&indexed), Text(&payload), Integer(at)])?;
    let stream = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("message_sequence")?;
    db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id,task_id,event_id) VALUES (?,?,?,?,nullif(?,''),nullif(?,''))",
        &[Integer(stream), Text(&indexed), Text(kind), Text(&id), Text(task_id), Text(event_id)])?;
    Ok(message)
}

fn stop(host: &Host<'_>, dispatch: i64, actor: &str, args: &Value) -> Result<Value, String> {
    if args.as_object().is_none_or(|object| object.len() != 2) || args["action"] != "stop" ||
        args["reason"].as_str().is_none_or(|reason| reason.trim().is_empty() || reason.len() > 20_000) {
        return Err("arguments".into());
    }
    let db = &host.db;
    let prefix = format!("r4:{dispatch}:");
    if db.integer(c"SELECT 1 FROM team_dispatch WHERE id=? AND json_extract(context,'$.replyMode')='greeting'
        AND NOT EXISTS (SELECT 1 FROM ledger_message WHERE team_id=? AND source=? AND kind='speech'
            AND substr(external_id,1,length(?))=?)", &[Integer(dispatch), Text(host.team()), Text(actor),
        Text(&prefix), Text(&prefix)])? == Some(1) {
        return Err("greeting_reply_required".into());
    }
    let at = now();
    db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?", &[Text(host.team()), Text(actor)])?;
    db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at) VALUES(?,?,'idle',?)
        ON CONFLICT(team_id,agent) DO UPDATE SET state='idle',updated_at=excluded.updated_at",
        &[Text(host.team()), Text(actor), Integer(at)])?;
    let state = db.text(c"SELECT json_object('team_id',team_id,'agent',agent,'chat_cursor',chat_cursor,
        'inbox_cursor',inbox_cursor,'state',state,'updated_at',updated_at)
        FROM ledger_agent_state WHERE team_id=? AND agent=?", &[Text(host.team()), Text(actor)])?;
    serde_json::from_str(&state).map_err(|error| error.to_string())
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
    fn permission_grant_sets_are_the_single_filter() {
        let profile: Vec<String> = ["read", "write", "edit", "exec", "bash"]
            .iter().map(|name| (*name).to_owned()).collect();
        assert_eq!(policy::granted_tools(policy::Mode::ReadOnly, &profile, None), vec!["read"]);
        assert_eq!(policy::granted_tools(policy::Mode::WorkspaceWrite, &profile, None)[0], "read");
        assert!(policy::granted_tools(policy::Mode::WorkspaceWrite, &profile, None).contains(&"write".to_owned()));
        assert!(!policy::granted_tools(policy::Mode::FullAccess, &profile, None).contains(&"bash".to_owned()));
        assert_eq!(policy::granted_tools(policy::Mode::FullAccess, &profile, Some(&vec!["read".to_owned()])),
            vec!["read"]);
    }
}
