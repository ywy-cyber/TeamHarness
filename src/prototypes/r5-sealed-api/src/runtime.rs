use super::{Reply, http, read_json, sqlite::Database, state, storage, trace, uuid};
use teamharness_permission_policy as policy;
use super::operations::{self, Approval};
use serde_json::{Value, json};
#[path = "web_reads.rs"]
mod web_reads;
#[path = "create_session.rs"]
mod create_session;
#[path = "search.rs"]
mod search;
use std::{
    cell::Cell, rc::Rc,
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{Arc, LazyLock, atomic::{AtomicBool, Ordering}, mpsc::{self, Receiver}},
    time::{Duration, Instant},
};

static BEARER: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"(?i-u:Bearer)[\t-\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+[^\t-\r \u{00a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}]+").expect("valid bearer redaction")
});
static SECRET: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(r"sk-[A-Za-z0-9_-]+").expect("valid secret redaction")
});

type Failure = (&'static str, String);

struct WriterFile {
    path: PathBuf,
    identity: (u64, u64),
    _pinned: File,
    _lease: File,
}

impl WriterFile {
    fn check(&self) -> Result<(), Failure> {
        let info = crate::platform::file_info(&self.path).map_err(storage)?;
        let canonical = self.path.canonicalize().map_err(storage)?;
        if !info.is_file || info.reparse || info.links != 1 || !info.writable || info.identity != self.identity
            || !crate::platform::canonical_matches(&self.path, &canonical)
        {
            return Err(storage("runtime writer path or physical identity changed"));
        }
        Ok(())
    }
}

fn startup_reader(path: &Path) -> Result<Database, Failure> {
    match Database::open_snapshot(path) {
        Ok(db) => Ok(db),
        Err(error) if error == "snapshot has SQLite sidecar; refusing immutable open" => {
            for suffix in ["-wal", "-shm", "-journal"] {
                let mut sidecar = path.as_os_str().to_owned();
                sidecar.push(suffix);
                match crate::platform::file_info(Path::new(&sidecar)) {
                    Ok(info) if info.is_file && !info.reparse && info.links == 1 => {}
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {}
                    _ => return Err(storage("runtime SQLite sidecar path mismatch")),
                }
            }
            Database::open_live_reader(path).map_err(storage)
        }
        Err(error) => Err(storage(error)),
    }
}

fn writer_fixture(path: &Path, saved: Option<(&Path, &str)>, approval: Option<&Approval>) -> Result<WriterFile, Failure> {
    let original = fs::symlink_metadata(path).map_err(storage)?;
    if !original.is_file() {
        return Err(storage(if approval.is_some() { "approved writer requires a canonical, singly linked writable database" }
            else { "expected an isolated writable runtime fixture, never a sealed database" }));
    }
    let path = path.canonicalize().map_err(storage)?;
    let parent = path.parent().ok_or_else(|| storage("missing fixture directory"))?;
    let correct_path = match saved {
        None if approval.is_some() => approval.is_some_and(|grant| grant.root == path),
        None => parent.extension().and_then(|value| value.to_str()) == Some("r5-runtime")
            && path.file_name().and_then(|name| name.to_str()).is_some_and(|name| name.ends_with(".manual-dispatch-fixture.sqlite")),
        Some((directory, id)) => parent == directory && path == directory.join(format!("{id}.sqlite")),
    };
    let info = crate::platform::file_info(&path).map_err(storage)?;
    if !info.is_file || info.reparse || info.links != 1 || !info.writable
        || !correct_path
        || path.ancestors().any(|part| part.extension().and_then(|value| value.to_str()) == Some("r5-sealed"))
    {
        return Err(storage(if approval.is_some() { "approved writer requires a canonical, singly linked writable database" }
            else { "expected an isolated writable runtime fixture, never a sealed database" }));
    }
    let pinned = File::open(&path).map_err(storage)?;
    let (device, inode) = info.identity;
    if crate::platform::file_identity(&pinned).map_err(storage)? != (device, inode) {
        return Err(storage("runtime writer physical identity changed during validation"));
    }
    let runtime_directory = if saved.is_some() { parent.parent() } else { Some(parent) };
    let lock_directory = if let Some(grant) = approval { grant.root.parent() }
        else { runtime_directory.and_then(Path::parent) }.ok_or_else(|| storage("missing fixture workspace"))?;
    let lock_path = lock_directory.join(format!(".r5-writer-{device}-{inode}.lock"));
    let lease = if approval.is_some() { operations::lease(&lock_path)? } else {
        let lease = OpenOptions::new().write(true).create(true).truncate(false).open(lock_path).map_err(storage)?;
        lease.try_lock()
            .map_err(|error| storage(format!("fixture already has a host: physical database lock: {error}")))?;
        lease
    };
    let file = WriterFile { path, identity: (device, inode), _pinned: pinned, _lease: lease };
    file.check()?;
    let probe = if approval.is_some() { Database::open_snapshot(&file.path).map_err(storage)? }
        else { startup_reader(&file.path)? };
    probe.read("BEGIN").map_err(storage)?;
    if approval.is_some() {
        operations::check_queue(&probe)?;
        file.check()?;
        return Ok(file);
    }
    let seals = read_json(&probe, "SELECT value FROM records WHERE key='fixture:r5-sealed'")?;
    if !seals.is_empty() { return Err(storage("sealed fixture cannot be used as a writer")); }
    let grant = read_json(&probe, "SELECT value FROM records WHERE key='fixture:r5-runtime-writer'")?;
    if grant.as_slice() != [json!(true)] { return Err(storage("missing runtime writer capability marker")); }
    if let Some((_, id)) = saved {
        let marker = read_json(&probe, "SELECT value FROM records WHERE key='fixture:r5-runtime-conversation'")?;
        if marker.as_slice() != [json!(id)] { return Err(storage("saved writer conversation identity mismatch")); }
    }
    file.check()?;
    Ok(file)
}

struct Host {
    child: Child,
    frames: Rc<Receiver<Result<Value, String>>>,
    request: u64,
    pending: Rc<Cell<Option<Value>>>,
}

impl Host {
    fn is_observational(operation: &str) -> bool {
        operation == "context_usage"
    }

    fn start(file: &WriterFile, binary: &Path, worker: &Path, node: Option<&Path>, session: &str,
        approval: Option<(&Approval, (u64, u64))>, gate: policy::Gate) -> Result<Self, Failure> {
        let mut command = Command::new(binary.canonicalize().map_err(storage)?);
        if let Some(limit) = crate::MEMORY_LIMIT.get() {
            command.env("TEAMHARNESS_API_PID", std::process::id().to_string())
                .env("TEAMHARNESS_MEMORY_LIMIT", limit.to_string());
        }
        command.arg(&file.path).arg(worker.canonicalize().map_err(storage)?);
        if let Some((grant, _)) = approval {
            command.arg("--approved-operations").arg(&grant.config)
                .arg(format!("{}:{}", file.identity.0, file.identity.1))
                .arg(if session == "default" { "root" } else { "saved" });
        }
        if let Some(node) = node {
            command.arg("--pi-node").arg(node.canonicalize().map_err(storage)?);
            if let Some((grant, (device, inode))) = approval {
                command.arg(session).arg(&grant.root).arg(format!("{device}:{inode}"));
                if let Some(pi) = grant.pi.as_ref() {
                    command.arg("--workspace-root").arg(&pi.workspace)
                        .arg("--workspace-root-identity").arg(&pi.workspace_identity);
                }
            }
        }
        // P7：full-access 操作员闸门要显式传给子宿主；默认不带该参数 = 关闭。
        if gate.full_access() { command.arg(policy::FULL_ACCESS_FLAG); }
        let mut child = command
            .stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().map_err(storage)?;
        let stdout = child.stdout.take().expect("host stdout is piped");
        let (send, frames) = mpsc::sync_channel(64);
        let session = session.to_owned();
        let fixture = approval.is_none();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let frame = line.map_err(|error| error.to_string())
                    .and_then(|line| serde_json::from_str::<Value>(&line).map_err(|error| error.to_string()));
                match &frame {
                    Ok(value) if value["event"] == "pi_waiting" => {
                        eprintln!("{}", json!({"event":"pi_waiting","session":session,"id":value["id"],"generation":value["generation"]}));
                    }
                    Ok(value) if fixture && value["event"] == "interrupted"
                        && value["generation"].is_u64() && receipt_ids(&value["cancelled"])
                        && receipt_ids(&value["piConfirmed"]) => {
                        eprintln!("{}", json!({"event":"interrupted","session":session,"generation":value["generation"],
                            "cancelled":value["cancelled"],"piConfirmed":value["piConfirmed"]}));
                    }
                    Ok(value) if value["event"] != "ready" && value["event"] != "control_result" => continue,
                    _ => if send.try_send(frame).is_err() { break; },
                }
            }
        });
        let mut host = Self { child, frames: Rc::new(frames), request: 0, pending: Default::default() };
        host.await_frame("ready", None)?;
        Ok(host)
    }

    fn await_frame(&mut self, expected: &str, request: Option<&str>) -> Reply {
        self.await_frame_timeout(expected, request, Duration::from_secs(5))
    }

    fn await_frame_timeout(&mut self, expected: &str, request: Option<&str>, timeout: Duration) -> Reply {
        let deadline = Instant::now() + timeout;
        loop {
            let frame = self.frames.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .map_err(|error| ("runtime_outcome_unknown", error.to_string()))?
                .map_err(|error| ("runtime_outcome_unknown", error))?;
            if frame["event"] == expected && request.is_none_or(|id| frame["request_id"] == id) {
                return Ok(frame);
            }
        }
    }

    fn begin_control(&mut self, operation: &str, mut frame: Value) -> Reply {
        if Rc::strong_count(&self.frames) > 1 {
            return Err(("session_busy", "该会话正在压缩上下文，本次请求未发送，请稍后重试".into()));
        }
        if let Some(status) = self.child.try_wait().map_err(storage)? {
            let pending = self.pending.take();
            let uncertain = pending.as_ref().is_some_and(|frame| frame["op"] != "context_usage");
            self.pending.set(pending);
            return if uncertain {
                Err(("runtime_outcome_unknown", format!("会话宿主已退出（{status}），上次操作结果待核对，本次请求未发送")))
            } else {
                Err(("offline", format!("会话宿主已退出（{status}），本次请求未发送，请先核对未完成任务")))
            };
        }
        if let Some(previous) = self.pending.take() {
            let operation = previous["op"].as_str().unwrap_or_default();
            if !Self::is_observational(operation) {
                let id = previous["request_id"].as_str();
                let result = self.await_frame_timeout("control_result", id, Duration::ZERO)
                    .and_then(|reply| Self::validate_reply(operation, &previous, reply));
                if let Err((code, detail)) = result {
                    if !matches!(code, "runtime_rejected" | "memory_limit") {
                        let message = format!("上次 {operation} #{} 尚未确认，本次请求未发送：{detail}", self.request);
                        self.pending.set(Some(previous));
                        return Err(("runtime_outcome_unknown", message));
                    }
                }
            }
        }
        self.request += 1;
        let id = self.request.to_string();
        let input = self.child.stdin.as_mut().ok_or_else(|| storage("host stdin is closed"))?;
        frame["request_id"] = json!(id);
        frame["op"] = json!(operation);
        if let Err(error) = writeln!(input, "{frame}").and_then(|()| input.flush()) {
            if !Self::is_observational(operation) { self.pending.set(Some(frame)); }
            return Err(("runtime_outcome_unknown", format!("{operation} #{id} 写入未确认：{error}，勿重复提交")));
        }
        Ok(frame)
    }

    fn compact(&mut self, operation: &'static str, body: Value, wait: &mut Option<http::Wait>) -> Reply {
        let frame = self.begin_control(operation, body)?;
        let count = frame["text"].as_str().unwrap_or_default().matches('@').count().max(1);
        let deadline = Instant::now() + Duration::from_secs(900 * count as u64);
        let frames = Rc::clone(&self.frames);
        let pending = Rc::clone(&self.pending);
        *wait = Some((deadline, Box::new(move || loop {
            let result = match frames.try_recv() {
                Ok(Ok(reply)) if reply["request_id"] != frame["request_id"] || reply["event"] != "control_result" => continue,
                Ok(Ok(reply)) => Self::validate_reply(operation, &frame, reply),
                Ok(Err(detail)) => Err(("runtime_outcome_unknown", detail)),
                Err(mpsc::TryRecvError::Empty) if Instant::now() < deadline => return None,
                Err(error) => Err(("runtime_outcome_unknown", format!("压缩回执未确认：{error}"))),
            };
            if matches!(result, Err(("runtime_outcome_unknown", _))) { pending.set(Some(frame.clone())); }
            return Some(result.map_err(if operation == "compact" { command_failure } else { context_failure }));
        })));
        Ok(Value::Null)
    }

    fn control(&mut self, operation: &str, body: Value) -> Reply {
        let frame = self.begin_control(operation, body)?;
        let id = self.request.to_string();
        let timeout = if matches!(operation, "preview_context" | "context_usage" | "rename_agent") { 60 } else { 5 };
        let result = self.await_frame_timeout("control_result", Some(&id), Duration::from_secs(timeout))
            .and_then(|reply| Self::validate_reply(operation, &frame, reply));
        if let Err(("runtime_outcome_unknown", detail)) = &result {
            if !Self::is_observational(operation) {
                self.pending.set(Some(frame));
            }
            return Err(("runtime_outcome_unknown", format!("{operation} #{id} 回执未确认：{detail}。请先核对状态，勿重复提交。")));
        }
        result
    }

    fn validate_reply(operation: &str, frame: &Value, reply: Value) -> Reply {
            match reply["ok"].as_bool() {
                Some(false) if reply["error"] == "memory_limit" => Err(("memory_limit", "内存不足，未启动，请稍后重试".into())),
                Some(false) => Err(("runtime_rejected", reply["error"].as_str().unwrap_or("host rejected request").into())),
                Some(true) if match operation {
                    "manual_run" => reply["result"]["agent"] == frame["body"]["agent"] &&
                        (reply["result"]["status"] == "busy" ||
                        (reply["result"]["status"] == "claimed" &&
                            reply["result"]["dispatch"].as_i64().is_some_and(|value| value > 0) &&
                            reply["result"]["generation"].as_i64().is_some_and(|value| value >= 0))),
                    "chat" => reply["result"]["event"] == "chat_accepted",
                    "goal" => reply["result"]["kind"] == "goal" && reply["result"]["goals"].is_array(),
                    "compact" => reply["result"]["kind"] == operation &&
                        reply["result"]["results"].as_array().is_some_and(|results| !results.is_empty() &&
                            results.iter().all(|item| item["agent"].is_string() && match item["status"].as_str() {
                                Some("compacted" | "not_needed") => true,
                                Some("failed") => item["error"].is_string(),
                                _ => false,
                            })),
                    "commander_permission" => reply["result"]["kind"] == operation && receipt_strings(&reply["result"]["commanders"]),
                    "add_agent" | "remove_agent" => reply["result"]["kind"] == operation
                        && reply["result"]["message"].is_object() && receipt_strings(&reply["result"]["agents"])
                        && receipt_strings(&reply["result"]["participants"]) && receipt_strings(&reply["result"]["stopped"])
                        && reply["result"]["deferred"] == false && reply["result"]["dispatched"] == false,
                    "list_agent" | "help" => reply["result"]["kind"] == operation
                        && reply["result"]["help"].is_string()
                        && (operation == "help" || receipt_strings(&reply["result"]["participants"]))
                        && reply["result"]["stopped"] == json!([])
                        && reply["result"]["deferred"] == false && reply["result"]["dispatched"] == false,
                    "restrict_permission" => reply["result"]["event"] == "permission_restricted",
                    "rename_agent" => reply["result"]["id"] == frame["id"] && reply["result"]["previous"] == frame["agent"],
                    "append_agent_version" => reply["result"]["id"].is_string()
                        && reply["result"]["version"].as_u64().is_some_and(|version| version > 0)
                        && (reply["result"]["model"].is_object() && reply["result"]["personal_prompt"].is_string()
                            || reply["result"]["profile"].is_string() && reply["result"]["prompt"].is_string()),
                    "bind_agent_role" => reply["result"]["workspace_prompt_available"] == false,
                    "patch_member_tools" => reply["result"]["event"] == "member_tools_patched"
                        && reply["result"]["changed"].is_boolean(),
                    "patch_reception" => reply["result"]["agent"].is_string()
                        && reply["result"]["blocked"].is_boolean(),
                    "rename_conversation" => reply["result"]["id"].is_string()
                        && reply["result"]["title"].is_string(),
                    "archive_conversation" => reply["result"]["id"].is_string()
                        && reply["result"]["archived"] == json!(true),
                    "preview_context" => reply["result"]["agent"].is_string()
                        && reply["result"]["messages"].is_array()
                        && reply["result"]["tools"].is_array()
                        && reply["result"]["system_prompt"].is_string(),
                    "compact_agent" => reply["result"]["agent"].is_string()
                        && reply["result"]["status"].is_string(),
                    "context_usage" => reply["result"].is_object(),
                    "conversation_config" | "set_conversation_config" | "patch_conversation_config"
                    | "migrate_conversation_config" => reply["result"]["agents"].is_array()
                        && reply["result"]["roster"].is_array()
                        && reply["result"]["consistent"].is_boolean()
                        && reply["result"]["workspace_prompt"].is_object()
                        && reply["result"]["workspace_prompt_text"].is_object()
                        && reply["result"]["workspace_prompt_errors"].is_object(),
                    "publish_conversation" => reply["result"]["event"] == "conversation_published"
                        && reply["result"]["id"] == frame["conversation"]["id"],
                    "stop" => reply["result"]["event"] == "stopped" && reply["result"]["cancelled"].is_array(),
                    // P7：审计流与提示词版本的读入口 / 回滚回执。
                    "audit_log" => reply["result"]["events"].is_array()
                        && reply["result"]["next_cursor"].as_i64().is_some_and(|cursor| cursor >= 0),
                    "workspace_prompt_versions" => reply["result"]["versions"].is_array()
                        && reply["result"]["filename"].is_string(),
                    "workspace_prompt_version" => reply["result"]["version"].as_i64().is_some_and(|version| version > 0)
                        && reply["result"]["content"].is_string(),
                    "update_workspace_prompt" => reply["result"]["version"].as_i64().is_some_and(|version| version > 0),
                    "rollback_workspace_prompt" => reply["result"]["version"].as_i64().is_some_and(|version| version > 0)
                        && reply["result"]["kind"] == "rollback",
                    _ => false,
                } => Ok(reply["result"].clone()),
                _ => Err(("runtime_outcome_unknown", "invalid host reply".into())),
            }
    }
}

#[test]
fn offline_host_does_not_send_or_forget_uncertain_writes() {
    let mut child = Command::new("true").spawn().unwrap();
    child.wait().unwrap();
    let (_, frames) = mpsc::channel();
    let mut host = Host {child, frames: Rc::new(frames), request: 96, pending: Default::default()};
    for (operation, expected) in [("context_usage", "offline"), ("chat", "runtime_outcome_unknown")] {
        host.pending.set(Some(json!({"op":operation,"request_id":"96"})));
        assert_eq!(host.control("chat", json!({})).unwrap_err().0, expected);
        assert_eq!(host.request, 96);
        assert_eq!(host.pending.take().unwrap()["op"], operation);
    }
}

#[test]
fn compact_wait_does_not_block_or_lose_its_receipt_to_state_polling() {
    let child = Command::new("cat").stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    let (send, frames) = mpsc::channel();
    let mut host = Host {child, frames: Rc::new(frames), request: 0, pending: Default::default()};
    let mut wait = None;
    chat(&mut host, &json!({"text":"/compact @A @B"}), true, &mut wait).unwrap();
    let (deadline, poll) = wait.unwrap();
    assert!(deadline > Instant::now() + Duration::from_secs(1700));
    assert!(poll().is_none());
    assert_eq!(host.control("context_usage", json!({})).unwrap_err().0, "session_busy");
    let result = json!({"kind":"compact","results":[{"agent":"A","status":"not_needed"},{"agent":"B","status":"compacted"}]});
    send.send(Ok(json!({"event":"control_result","request_id":"1","ok":true,"result":result}))).unwrap();
    assert_eq!(poll().unwrap().unwrap(), result);
    drop(poll);
    send.send(Ok(json!({"event":"control_result","request_id":"2","ok":true,"result":{}}))).unwrap();
    assert!(host.control("context_usage", json!({})).is_ok());
}

#[test]
fn writer_waits_for_matching_valid_late_receipt_without_replay() {
    let child = Command::new("cat").stdin(Stdio::piped()).stdout(Stdio::null()).spawn().unwrap();
    let (send, frames) = mpsc::channel();
    let mut host = Host {child, frames: Rc::new(frames), request: 1, pending: Rc::new(Cell::new(Some(json!({"op":"chat","request_id":"1"}))))};
    let receipt = |id: &str, result: Value| Ok(json!({"event":"control_result","request_id":id,"ok":true,"result":result}));
    send.send(receipt("0", json!({"event":"chat_accepted"}))).unwrap();
    send.send(receipt("1", json!({}))).unwrap();
    assert!(host.control("context_usage", json!({})).is_err());
    assert_eq!(host.request, 1);
    send.send(receipt("1", json!({"event":"chat_accepted"}))).unwrap();
    send.send(receipt("2", json!({"usage":42}))).unwrap();
    assert_eq!(host.control("context_usage", json!({})).unwrap()["usage"], 42);
    assert_eq!(host.request, 2);
}

fn stop(host: &mut Host) -> Reply {
    host.control("stop", json!({}))
}

fn manual_run(file: &WriterFile, host: &mut Host, body: Value, wait: &mut Option<http::Wait>) -> Reply {
    let receipt = host.control("manual_run", json!({"body":body})).map_err(|failure| {
        let ("runtime_rejected", message) = &failure else { return failure; };
        for code in ["agent", "permission", "network", "missing_key", "agent_library", "unknown_member",
            "not_found", "runtime_outcome_unknown"] {
            if let Some(message) = message.strip_prefix(code).and_then(|value| value.strip_prefix(':')) {
                return (code, message.into());
            }
        }
        failure
    })?;
    if receipt["status"] == "busy" {
        return Ok(receipt);
    }
    let id = receipt["dispatch"].as_i64().ok_or_else(|| storage("invalid dispatch id"))?;
    let generation = receipt["generation"].as_i64().ok_or_else(|| storage("invalid dispatch generation"))?;
    let path = file.path.clone();
    let expected_identity = file.identity;
    let owner = host.child.id();
    let agent = receipt["agent"].clone();
    *wait = Some((Instant::now() + Duration::from_secs(300), Box::new(move || {
        let outcome = (|| {
            let info = crate::platform::file_info(&path).map_err(storage)?;
            if !info.is_file || info.reparse || info.links != 1 || info.identity != expected_identity {
                return Err(storage("runtime writer path or physical identity changed"));
            }
            let db = Database::open_live_reader(&path).map_err(storage)?;
            let status = read_json(&db, &format!("SELECT json_object('status',status,'session',session_id,
                'tools',json_extract(context,'$.manualTools'), 'sessionStatus',json_extract(records.value,'$.status'),
                'sessionError',json_extract(records.value,'$.error')) FROM team_dispatch
                LEFT JOIN records ON records.key='session:' || team_dispatch.session_id
                WHERE id={id} AND generation={generation} AND claimant_pid={owner}"))?;
            let row = status.first().ok_or(("runtime_outcome_unknown", "无法确认手动运行结果".into()))?;
            let session = || row["session"].as_str().filter(|id| uuid(id))
                .ok_or(("runtime_outcome_unknown", "无法确认手动运行会话".into()));
            match row["status"].as_str() {
                Some("claimed") => Ok(None),
                Some("finished") => {
                    let tools = row["tools"].as_u64().ok_or(("runtime_outcome_unknown", "无法确认手动运行工具数".into()))?;
                    let mut reply = json!({"agent":agent,"session":session()?,"status":"ended","speech":null,"tools":tools});
                    if row["sessionStatus"] == "error" {
                        const UNAUTHORIZED: &str = "http_401: provider HTTP 401；响应正文未写入日志";
                        if row["sessionError"] != UNAUTHORIZED {
                            return Err(("runtime_outcome_unknown", "无法确认手动运行结果".into()));
                        }
                        reply["status"] = json!("error");
                        reply["error"] = json!(UNAUTHORIZED);
                    }
                    Ok(Some(reply))
                }
                Some("discarded") => Ok(Some(json!({"agent":agent,"session":session()?,"status":"interrupted","speech":null,"tools":0}))),
                _ => Err(("runtime_outcome_unknown", "无法确认手动运行结果".into())),
            }
        })();
        outcome.transpose()
    })));
    Ok(Value::Null)
}

fn stopped_dispatches(receipt: &Value) -> Vec<String> {
    receipt["cancelled"].as_array().into_iter().flatten().filter_map(Value::as_i64)
        .map(|dispatch| format!("dispatch:{dispatch}")).collect()
}

fn receipt_strings(value: &Value) -> bool {
    value.as_array().is_some_and(|items| items.iter().all(Value::is_string))
}

fn receipt_ids(value: &Value) -> bool {
    value.as_array().is_some_and(|items| items.iter().all(|id| id.as_u64().is_some_and(|id| id > 0)))
}

/// 宿主校验失败以 `config: …` 前缀返回；对外统一成显式 `config` 错误码，不落成 500。
fn config_error(failure: Failure) -> Failure {
    if failure.0 == "runtime_rejected" {
        if let Some(details) = failure.1.strip_prefix("config:") {
            return ("config", details.trim_start().to_owned());
        }
    }
    failure
}

/// 宿主控制面的拒绝码映射：`permission:` / `config:` / `prompt_target_missing:` 前缀转成对外错误码，
/// 其余保持原样。`prompt_target_missing` 是"会话未声明 workspace 提示词目标"的校验码，必须原样透出，
/// 否则会被兜底的 `storage()` 包成 `sealed_store`（D-08：存储类错误码，前端无法据此区分）。
fn host_failure(failure: Failure) -> Failure {
    match failure {
        ("runtime_rejected", message) => match message.split_once(": ") {
            Some(("permission", details)) => ("permission", details.into()),
            Some(("edit_mismatch", details)) => ("conflict", details.into()),
            Some(("output_limit", details)) => ("config", details.into()),
            Some(("config", details)) => ("config", details.into()),
            Some(("not_found", details)) => ("not_found", details.into()),
            Some(("prompt_target_missing", details)) => ("prompt_target_missing", details.into()),
            _ => storage(message),
        },
        other => other,
    }
}

fn context_failure(failure: Failure) -> Failure {
    if failure.0 == "runtime_rejected" {
        if let Some((code, details)) = failure.1.split_once(": ") {
            let mapped = match code {
                "not_found" => "not_found",
                "session_busy" => "session_busy",
                "agent_blocked" => "agent_blocked",
                "invalid_config" => "invalid_config",
                "config" => "config",
                "network" => "network",
                "missing_key" => "missing_key",
                "provider_config" => "provider_config",
                "conflict" => "conflict",
                "context_limit" => "context_limit",
                "agent_library" => "agent_library",
                "permission" => "permission",
                _ => return storage(failure.1),
            };
            return (mapped, details.to_owned());
        }
    }
    failure
}

fn js_space(character: char) -> bool {
    character == '\u{feff}' || (character != '\u{0085}' && character.is_whitespace())
}

fn role_reference(root: &Database, reference: &Value) -> Result<&'static str, Failure> {
    if reference.is_null() { return Ok("none"); }
    if !reference.as_object().is_some_and(|fields| fields.len() == 2) { return Ok("invalid"); }
    let Some(id) = reference["id"].as_str().filter(|id| {
        (1..=64).contains(&id.len()) && id.as_bytes()[0].is_ascii_alphanumeric()
            && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    }) else { return Ok("invalid"); };
    let Some(version) = reference["version"].as_f64().filter(|version| {
        (1.0..=9_007_199_254_740_991.0).contains(version) && version.fract() == 0.0
    }) else { return Ok("invalid"); };
    let matches = read_json(root, &format!(
        "SELECT json(1) FROM records WHERE key='agent-library:{id}:{version:.0}' AND value<>'null'"
    ))?;
    Ok(if matches.is_empty() { "missing" } else { "present" })
}

fn command_failure(failure: Failure) -> Failure {
    let ("runtime_rejected", message) = failure else { return failure; };
    if let Some(message) = message.strip_prefix("agent: ") { ("agent", message.into()) }
    else if let Some(message) = message.strip_prefix("not_found: ") { ("not_found", message.into()) }
    else if message.starts_with("用法：") { ("command", message) }
    else { ("runtime_rejected", message) }
}

fn chat(host: &mut Host, body: &Value, pi: bool, wait: &mut Option<http::Wait>) -> Reply {
    let invalid = || ("chat", "用户消息字段不合法".into());
    let fields = body.as_object().ok_or_else(invalid)?;
    if !fields.keys().all(|key| matches!(key.as_str(), "text" | "targets" | "run" | "request_id")) {
        return Err(invalid());
    }
    let text = body["text"].as_str().map(|text| text.trim_matches(js_space))
        .filter(|text| !text.is_empty())
        .ok_or(("chat", "用户消息不能为空".into()))?;
    let request_id = fields.get("request_id").map(|value| {
        value.as_str().filter(|key| (1..=128).contains(&key.len()) &&
            key.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte)))
            .ok_or(("request_id", "request_id 须为 1–128 个字母、数字或 . _ : -".into()))
    }).transpose()?;
    if text.starts_with('/') {
        if fields.get("targets").is_some_and(|targets| !targets.is_null() && targets != &json!([])) {
            return Err(("chat", "原语目标写在命令的@提及里".into()));
        }
        let name = text.split(js_space).next().unwrap_or(text);
        if name.eq_ignore_ascii_case("/goal") {
            if request_id.is_some() || fields.get("run").is_some_and(|run| run != &json!(true)) {
                return Err(("command", "/goal 不接受 request_id 或禁用运行".into()));
            }
            return host.control("goal", json!({"text":text})).map_err(|error| match error {
                ("runtime_rejected", message) if message.starts_with("Goal:") => ("command", message),
                other => other,
            });
        }
        if name.eq_ignore_ascii_case("/stop") {
            if text.len() != name.len() { return Err(("command", "用法：/stop".into())); }
            if request_id.is_some() { return Err(("request_id", "聊天不支持 request_id".into())); }
            return stop(host).map(|receipt| json!({"kind":"stop","stopped":stopped_dispatches(&receipt),
                "deferred":false,"dispatched":false}));
        }
        if let Some(operation) = ["add_agent", "remove_agent", "list_agent", "help", "commander_permission", "compact"].into_iter()
            .find(|operation| name.strip_prefix('/').is_some_and(|name| name.eq_ignore_ascii_case(operation)))
        {
            if request_id.is_some() { return Err(("request_id", "聊天不支持 request_id".into())); }
            if operation == "compact" { return host.compact(operation, json!({"text":text}), wait); }
            return host.control(operation, json!({"text":text})).map_err(command_failure);
        }
        return Err(("command", "未知命令，请用 /help 查看支持的命令".into()));
    }
    if request_id.is_some() {
        return Err(("request_id", "聊天不支持 request_id".into()));
    }
    if fields.get("run").is_some_and(|run| !run.is_boolean()) {
        return Err(("chat", "run 须为布尔值".into()));
    }
    if fields.get("targets").is_some_and(|targets| targets != &json!([])) {
        return Err(("chat", "目标请写在正文 @提及中".into()));
    }
    if !pi {
        return Err(("network", "候选聊天需要注入 Pi 执行器".into()));
    }
    let cleaned = BEARER.replace_all(text, "Bearer [REDACTED]");
    let cleaned = SECRET.replace_all(&cleaned, "[REDACTED]");
    let run = fields.get("run").and_then(Value::as_bool).unwrap_or(true);
    let accepted = host.control("chat", json!({"text":cleaned,"run":run}))?;
    Ok(json!({"message":accepted["message"],"grant":null,"stopped":[],
        "deferred":!run,"run_status":"ready"}))
}

impl Drop for Host {
    fn drop(&mut self) {
        drop(self.child.stdin.take());
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Session {
    host: Host,
    file: WriterFile,
}

fn session_permission_valid(file: &WriterFile, config: &Path, gate: policy::Gate) -> Result<(), Failure> {
    let db = Database::open_live_reader(&file.path).map_err(storage)?;
    let permission = web_reads::permission(&db, config, gate)?;
    if permission["valid"] != json!(true) {
        return Err(("invalid_config", "会话权限无效，请先配置权限".into()));
    }
    Ok(())
}

fn create_saved_session(sessions: &mut BTreeMap<String, Session>, binary: &Path, worker: &Path,
    node: Option<&Path>, record: Value, workspace: Option<&Path>, permission_mode: policy::Mode,
    inject_failure: bool, approval: Option<&Approval>, gate: policy::Gate) -> Reply {
    let id = record["id"].as_str().expect("generated conversation id");
    let root = &sessions["default"].file;
    root.check()?;
    let directory = root.path.with_extension("sqlite.conversations");
    let path = directory.join(format!("{id}.sqlite"));
    let mut staged = {
        let db = Database::open_live_reader(&root.path).map_err(storage)?;
        create_session::initialize(&db, &directory, &record, workspace, permission_mode,
            inject_failure, approval.is_some())?
    };
    let file = writer_fixture(&path, Some((&directory, id)), approval)?;
    let host = Host::start(&file, binary, worker, node, id, approval.map(|grant| (grant, root.identity)), gate)?;
    file.check()?;
    let root = sessions.get_mut("default").expect("default writer");
    root.file.check()?;
    match root.host.control("publish_conversation", json!({"conversation":record})) {
        Ok(_) => {}
        Err(("runtime_rejected", message)) if !message.contains("rollback status:") => {
            return Err(("runtime_rejected", message));
        }
        Err(error) => {
            staged.keep();
            let committed = Database::open_live_reader(&root.file.path).ok()
                .and_then(|db| web_reads::session_record(&db, id).ok()).as_ref() == Some(&record);
            if !committed { return Err(("runtime_outcome_unknown", error.1)); }
        }
    }
    staged.keep();
    sessions.insert(id.into(), Session { host, file });
    Ok(record)
}

fn writer_files(root: WriterFile, approval: Option<&Approval>) -> Result<BTreeMap<String, WriterFile>, Failure> {
    let db = startup_reader(&root.path)?;
    let records = read_json(&db, "SELECT json_array(key,json(value)) FROM records
        WHERE substr(key,1,13)='conversation:' ORDER BY key")?;
    let directory = root.path.with_extension("sqlite.conversations");
    if !records.is_empty() && directory.canonicalize().map_err(storage)? != directory {
        return Err(storage("saved conversation directory path mismatch"));
    }
    let mut identities = BTreeSet::from([root.identity]);
    let mut files = BTreeMap::from([("default".into(), root)]);
    let mut archived = BTreeSet::new();
    for record in records {
        let id = record[1]["id"].as_str().filter(|id| uuid(id))
            .ok_or_else(|| storage("invalid saved conversation catalog identity"))?;
        if record[0] != format!("conversation:{id}") {
            return Err(storage("saved conversation catalog key mismatch"));
        }
        if record[1].get("archived_at").is_some_and(|value| !value.is_null()) {
            archived.insert(id.to_owned());
            continue;
        }
        let file = writer_fixture(&directory.join(format!("{id}.sqlite")), Some((&directory, id)), approval)?;
        if !identities.insert(file.identity) {
            return Err(storage("runtime writers share one physical database"));
        }
        files.insert(id.into(), file);
    }
    if approval.is_some() && directory.exists() {
        if fs::symlink_metadata(&directory).map_err(storage)?.file_type().is_symlink()
            || directory.canonicalize().map_err(storage)? != directory
        {
            return Err(storage("saved conversation directory path mismatch"));
        }
        for entry in fs::read_dir(&directory).map_err(storage)? {
            let entry = entry.map_err(storage)?;
            let name = entry.file_name();
            let name = name.to_str().ok_or_else(|| storage("invalid saved conversation file name"))?;
            let base = ["-wal", "-shm", "-journal"].iter().find_map(|suffix| name.strip_suffix(suffix)).unwrap_or(name);
            let orphan = base.strip_suffix(".sqlite").is_some_and(|id| id == "default"
                || (!files.contains_key(id) && !archived.contains(id)));
            if orphan || name.ends_with(".building") {
                return Err(storage("operator must reconcile orphan or staged saved databases before startup"));
            }
        }
    }
    Ok(files)
}

pub fn serve_runtime(file: &Path, binary: &Path, worker: &Path, node: Option<&Path>, gate: policy::Gate)
    -> Result<(), Failure>
{
    serve(file, binary, worker, node, None, gate)
}

pub fn serve_operations(approval: &Approval, binary: &Path, worker: &Path, gate: policy::Gate)
    -> Result<(), Failure>
{
    serve(&approval.root, binary, worker, approval.pi.as_ref().map(|pi| pi.node.as_path()), Some(approval), gate)
}

fn serve(file: &Path, binary: &Path, worker: &Path, node: Option<&Path>, approval: Option<&Approval>,
    gate: policy::Gate) -> Result<(), Failure> {
    let listener = http::bind_loopback(approval.map_or(0, |grant| grant.port))?;
    let root = writer_fixture(file, None, approval)?;
    let root_identity = root.identity;
    let root_database_path = root.path.clone();
    let directory = root.path.parent().expect("validated fixture directory").to_owned();
    let fixture_config = directory.join("fixture-config.json");
    let config = approval.map_or(fixture_config.as_path(), |grant| grant.config.as_path());
    let fixture_provider = approval.is_none().then(|| std::env::var_os("TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG"))
        .flatten().map(PathBuf::from);
    let provider = approval.and_then(|grant| grant.pi.as_ref().map(|_| config)).or(fixture_provider.as_deref());
    let online_presets = approval.and_then(|grant| grant.pi.as_ref()).map(|pi| &pi.presets);
    let fixture_web = directory.join("web/out");
    let web = approval.map_or(fixture_web.as_path(), |grant| grant.web.as_path());
    let mut sessions = BTreeMap::new();
    for (id, file) in writer_files(root, approval)? {
        file.check()?;
        let host = Host::start(&file, binary, worker, node, &id, approval.map(|grant| (grant, root_identity)), gate)?;
        file.check()?;
        sessions.insert(id, Session { host, file });
    }
    let interruptible = std::env::var_os("TEAMHARNESS_FIXTURE_EXIT_ON_STDIN_EOF").as_deref() == Some("1".as_ref());
    let shutdown = Arc::new(AtomicBool::new(false));
    let mut fail_initialization_once = interruptible &&
        std::env::var_os("TEAMHARNESS_FIXTURE_CREATE_FAIL_INIT_ONCE").as_deref() == Some("1".as_ref());
    if interruptible {
        let shutdown = Arc::clone(&shutdown);
        std::thread::spawn(move || {
            let _ = io::copy(&mut io::stdin().lock(), &mut io::sink());
            shutdown.store(true, Ordering::Release);
        });
    }
    let result = http::serve_bound(&directory, web, listener, |method, endpoint, body, wait| {
        let (path, query) = endpoint.split_once('?').unwrap_or((endpoint, ""));
        let parts: Vec<_> = path.split('/').filter(|part| !part.is_empty()).collect();
        let missing = || ("not_found", "会话中没有此记录".into());
        if parts.as_slice() == ["api", "v2", "harness"] {
            if method == "GET" { return crate::harness::view(config, approval.is_some()); }
            if method == "PATCH" {
                let referenced: BTreeSet<String> = {
                    let root = sessions.get("default").ok_or_else(missing)?;
                    root.file.check()?;
                    let db = Database::open_live_reader(&root.file.path).map_err(storage)?;
                    read_json(&db, "SELECT value FROM records WHERE substr(key,1,14)='agent-library:'")?
                        .into_iter().filter_map(|record| record["profile"].as_str().map(str::to_owned))
                        .collect()
                };
                return crate::harness::patch(config, &body, &referenced, approval.is_some());
            }
            return Err(("not_found", "接口不存在".into()));
        }
        if method == "POST" && parts.as_slice() == ["api", "v2", "conversations"] {
            let library = {
                let root = sessions.get("default").ok_or_else(missing)?;
                root.file.check()?;
                let db = Database::open_live_reader(&root.file.path).map_err(storage)?;
                let values = read_json(&db,
                    "SELECT value FROM records WHERE substr(key,1,14)='agent-library:'")?;
                values.iter().filter_map(|value| value["id"].as_str().map(str::to_owned))
                    .collect::<BTreeSet<_>>()
            };
            // 缺省工作区 = 当前工程根（运维配置里唯一的 workspace）；夹具模式没有该概念则为 None。
            let default_workspace = approval.and_then(|grant| grant.pi.as_ref())
                .map(|pi| pi.workspace.as_path());
            let (record, workspace, permission_mode) = create_session::record(&library, &body, default_workspace, gate)?;
            return create_saved_session(&mut sessions, binary, worker, node, record,
                workspace.as_deref(), permission_mode, std::mem::take(&mut fail_initialization_once), approval, gate);
        }
        if ((method == "DELETE" && parts.len() == 4)
            || (method == "POST" && parts.len() == 5 && parts[4] == "archive"))
            && parts.get(..3) == Some(&["api", "v2", "conversations"][..])
        {
            let id = parts[3];
            if id == "default" { return Err(("permission", "默认会话不能清理".into())); }
            let stop_first = method == "DELETE" && body == json!({"stop":true});
            if stop_first {
                let session = sessions.get_mut(id).ok_or_else(missing)?;
                session.file.check()?;
                stop(&mut session.host)?;
            } else {
                let session = sessions.get(id).ok_or_else(missing)?;
                session.file.check()?;
                let db = Database::open_live_reader(&session.file.path).map_err(storage)?;
                db.read("BEGIN").map_err(storage)?;
                let busy = read_json(&db, "SELECT json(EXISTS(SELECT 1 FROM team_dispatch
                    WHERE status IN ('pending','claimed','needs_check'))
                    OR EXISTS(SELECT 1 FROM ledger_agent_wait)
                    OR EXISTS(SELECT 1 FROM records WHERE substr(key,1,8)='session:'
                        AND (json_extract(value,'$.status') IN ('running','pause_requested','cancel_requested')
                            OR (coalesce(json_type(value,'$.pendingTools'),'')='array'
                                AND json_array_length(value,'$.pendingTools')>0))))")?;
                if busy.first() != Some(&json!(0)) {
                    return Err(("session_busy", "会话仍有派发、等待或待核对记录，请确认停止并删除".into()));
                }
            }
            {
                let root = sessions.get_mut("default").ok_or_else(missing)?;
                root.file.check()?;
                let receipt = match root.host.control("archive_conversation", json!({"id":id})) {
                    Ok(receipt) => receipt,
                    Err(("runtime_rejected", message)) => return Err(match message.split_once(": ") {
                        Some(("not_found", details)) => ("not_found", details.to_owned()),
                        Some(("permission", details)) => ("permission", details.to_owned()),
                        Some(("config", details)) => ("config", details.to_owned()),
                        _ => storage(message),
                    }),
                    Err(error) => return Err(error),
                };
                if receipt["archived"] != json!(true) {
                    return Err(storage("invalid archive receipt"));
                }
            }
            sessions.remove(id);
            return Ok(json!({"id":id, "archived":true}));
        }
        if method == "PATCH" && parts.len() == 4 && parts[..3] == ["api", "v2", "conversations"] {
            let id = parts[3];
            let root = sessions.get_mut("default").ok_or_else(missing)?;
            root.file.check()?;
            return match root.host.control("rename_conversation", json!({"id":id,"body":body})) {
                Ok(record) => Ok(record),
                Err(("runtime_rejected", message)) => match message.split_once(": ") {
                    Some(("not_found", details)) => Err(("not_found", details.to_owned())),
                    Some(("permission", details)) => Err(("permission", details.to_owned())),
                    Some(("config", details)) => Err(("config", details.to_owned())),
                    _ => Err(storage(message)),
                },
                Err(error) => Err(error),
            };
        }
        if method == "PATCH" && parts.as_slice() == ["api", "v2", "agent-library"] {
            let old = body["previous"].as_str().unwrap_or_default();
            let new = body["id"].as_str().unwrap_or_default();
            if approval.is_none() || node.is_none() || body.as_object().is_none_or(|fields| fields.len()!=2)
                || !crate::harness::color_agent(old) || !crate::harness::color_agent(new)
                || new.len() > 32 || new.eq_ignore_ascii_case("all") || old == new {
                return Err(("config", "需要有效且不同的原 ID 和新 ID，新 ID 使用英文字母或数字开头，后接字母、数字、下划线或连字符，最多 32 位".into()));
            }
            let mut identities = BTreeMap::new();
            for (id, session) in &sessions {
                session.file.check()?;
                if id == "default" { continue; }
                let db = Database::open_live_reader(&session.file.path).map_err(storage)?;
                if !read_json(&db, &format!("SELECT json(1) FROM ledger_roster WHERE agent COLLATE NOCASE IN ('{old}','{new}') LIMIT 1"))?.is_empty() {
                    identities.insert(id, format!("{}:{}",session.file.identity.0,session.file.identity.1));
                }
            }
            let settings = crate::harness::view(config, true)?;
            let request = json!({"agent":old,"id":new,"sessions":identities});
            let root = sessions.get_mut("default").ok_or_else(missing)?;
            let mut result = root.host.control("rename_agent", request).map_err(context_failure)?;
            if let Some(hue) = settings["agent_colors"].get(old) {
                if crate::harness::patch(config, &json!({"expected_revision":settings["revision"],
                    "agent_colors":{(old):null,(new):hue}}), &BTreeSet::new(), true).is_err() {
                    result["warning"] = json!("ID 已修改，配色未迁移，请重新设置。");
                }
            }
            return Ok(result);
        }
        if method == "POST" && parts.as_slice() == ["api", "v2", "agent-library"] {
            let root = sessions.get_mut("default").ok_or_else(missing)?;
            root.file.check()?;
            return root.host.control("append_agent_version", json!({"draft": body}))
                .map_err(|error| match error {
                    ("runtime_rejected", message) => {
                        let details = |code: &str| message.strip_prefix(&format!("{code}:"))
                            .map(|details| details.trim_start_matches(' ').to_owned());
                        if let Some(details) = details("agent_library") { ("agent_library", details) }
                        else if let Some(details) = details("credential") { ("credential", details) }
                        else { storage(message) }
                    }
                    other => other,
                });
        }
        let open_reader = |session: &Session| {
            session.file.check()?;
            let db = Database::open_live_reader(&session.file.path).map_err(storage)?;
            db.read("BEGIN").map_err(storage)?;
            Ok(db)
        };
        if let ("GET", ["api", "v2", "conversations", id, "agents", agent, "transcript"]) =
            (method, parts.as_slice())
        {
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            let session = sessions.get(*id).ok_or_else(missing)?;
            if query.split('&').any(|entry| entry == "view=monitor") {
                return web_reads::agent_transcript_monitor(&open_reader(session)?, &name);
            }
            if let Some(before) = query.split('&').find_map(|field| field.strip_prefix("before=")) {
                return web_reads::agent_transcript_history(&open_reader(session)?, &name, before);
            }
            return web_reads::agent_transcript(&open_reader(session)?, &name);
        }
        if let ("PATCH", ["api", "v2", "conversations", id, "agents", agent, "reception"]) =
            (method, parts.as_slice())
        {
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            return session.host.control("patch_reception", json!({"agent":name, "patch":body}))
                .map_err(|error| match error {
                    ("runtime_rejected", message) => match message.split_once(": ") {
                        Some(("not_found", details)) => ("not_found", details.into()),
                        Some(("config", details)) => ("config", details.into()),
                        Some(("permission", details)) => ("permission", details.into()),
                        _ => storage(message),
                    },
                    other => other,
                });
        }
        if let ("GET", ["api", "v2", "conversations", id, "agents", agent, "context"]) =
            (method, parts.as_slice())
        {
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            return session.host.control("preview_context", json!({"agent":name}))
                .map_err(context_failure);
        }
        if let ("POST", ["api", "v2", "conversations", id, "agents", agent, "compact"]) =
            (method, parts.as_slice())
        {
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            let instructions = body.get("instructions").cloned().unwrap_or(Value::Null);
            return session.host.compact("compact_agent", json!({"agent":name, "instructions":instructions}), wait)
                .map_err(context_failure);
        }
        if let ("GET" | "PATCH", ["api", "v2", "conversations", id, "agents", agent, "settings"]) =
            (method, parts.as_slice())
        {
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            let read_scope = |sessions: &BTreeMap<String, Session>| -> Reply {
                let db = open_reader(sessions.get(*id).ok_or_else(missing)?)?;
                let catalog = if *id == "default" { None } else { Some(open_reader(&sessions["default"])?) };
                web_reads::member_tool_scope(&db, catalog.as_ref().unwrap_or(&db), id, &name, *id != "default")
            };
            let project = |scope: Value| -> Reply {
                match (node, provider) {
                    (Some(_), Some(provider)) => operations::project_member_tools(provider, scope),
                    _ => Ok(operations::offline_member_tools()),
                }
            };
            // 服务可写 = 宿主进程仍在 + 会话库通过写者校验；不可写时不谎报 true。
            let service_writable = {
                let session = sessions.get_mut(*id).ok_or_else(missing)?;
                session.file.check()?;
                session.host.child.try_wait().map_err(storage)?.is_none()
            };
            let scope = read_scope(&sessions)?;
            let projection = project(scope.clone())?;
            let (writable, reason) = web_reads::settings_capability(&scope, &projection, service_writable);
            let decorate = |mut projection: Value| {
                projection["agent"] = json!(name);
                projection["writable"] = json!(writable);
                projection["writable_reason"] = reason.map_or(Value::Null, |code| json!(code));
                projection["writable_message"] = reason.map_or(Value::Null, |code| json!(web_reads::capability_reason(code)));
                projection["permission_mode"] = scope["permissionMode"].clone();
                projection
            };
            if method == "GET" { return Ok(decorate(projection)); }
            if !writable {
                let message = reason.map_or("成员设置不可写", web_reads::capability_reason);
                return Err(("permission", format!("成员设置不可写：{message}")));
            }
            let generation = scope["generation"].as_i64().ok_or_else(|| storage("invalid run generation"))?;
            {
                let session = sessions.get_mut(*id).ok_or_else(missing)?;
                session.file.check()?;
                session.host.control("patch_member_tools", json!({"agent":name.clone(), "generation":generation,
                    "scope":scope, "projection":projection, "request":body}))
                    .map_err(|error| match error {
                        ("runtime_rejected", message) => match message.split_once(": ") {
                            Some(("permission", details)) => ("permission", details.into()),
                            Some(("not_found", details)) => ("not_found", details.into()),
                            Some(("config", details)) => ("config", details.into()),
                            Some(("conflict", details)) => ("conflict", details.into()),
                            _ => storage(message),
                        },
                        other => other,
                    })?;
            }
            return project(read_scope(&sessions)?).map(decorate);
        }
        if let ("GET" | "PATCH", ["api", "v2", "conversations", id, "config"]) = (method, parts.as_slice()) {
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            let receipt = if method == "GET" {
                session.host.control("conversation_config", json!({})).map_err(config_error)?
            } else {
                session.host.control("patch_conversation_config", json!({"patch": body}))
                    .map_err(config_error)?
            };
            return web_reads::conversation_config(&receipt);
        }
        if let ("POST", ["api", "v2", "conversations", id, "config", "migrate"]) = (method, parts.as_slice()) {
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            let mut receipt = session.host.control("migrate_conversation_config", json!({}))
                .map_err(config_error)?;
            receipt["changed"] = receipt["migrated"].clone();
            return web_reads::conversation_config(&receipt);
        }
        if let ("PATCH" | "GET", ["api", "v2", "conversations", id, "agents", agent, "role"]) =
            (method, parts.as_slice())
        {
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            if method == "GET" {
                let session = sessions.get(*id).ok_or_else(missing)?;
                return web_reads::role(&open_reader(session)?, &name);
            }
            if !sessions.contains_key(*id) { return Err(missing()); }
            let reference = role_reference(&open_reader(&sessions["default"])?, &body["agent_ref"])?;
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            return session.host.control("bind_agent_role", json!({"agent":name,"patch":body,"reference":reference}))
                .map_err(|error| match error {
                    ("runtime_rejected", message) => match message.split_once(": ") {
                        Some(("not_found", details)) => ("not_found", details.into()),
                        Some(("agent_library", details)) => ("agent_library", details.into()),
                        Some(("instructions", details)) => ("instructions", details.into()),
                        _ => storage(message),
                    },
                    other => other,
                });
        }
        // P7：审计流读入口（GET）。写入口是宿主的 audit_event 表，这里只做分页投影。
        let audit_scope = match parts.as_slice() {
            ["api", "v2", "audit"] => Some("default"),
            ["api", "v2", "conversations", id, "audit"] => Some(*id),
            _ => None,
        };
        if method == "GET" {
            if let Some(id) = audit_scope {
                let after = super::trace_number(query, "after", 0, 0, 9_007_199_254_740_991)?;
                let limit = super::trace_number(query, "limit", 100, 1, 500)?;
                let session = sessions.get_mut(id).ok_or_else(missing)?;
                session.file.check()?;
                return session.host.control("audit_log", json!({"after":after, "limit":limit}))
                    .map_err(host_failure);
            }
        }
        // P7：workspace 提示词版本读入口与回滚（版本表 append-only，回滚也追加新版本）。
        if let ["api", "v2", "conversations", id, "agents", agent, "workspace-prompt"] = parts.as_slice() {
            if !matches!(method, "GET" | "PATCH") { return Err(missing()); }
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            if method == "PATCH" {
                if body["expected_version"].as_u64().is_none() { return Err(("config","请提供当前工作规范版本".into())); }
                return session.host.control("update_workspace_prompt", json!({"agent":name,
                    "content":body["content"],"expected_version":body["expected_version"]})).map_err(host_failure);
            }
            return session.host.control("workspace_prompt_versions", json!({"agent":name}))
                .map_err(host_failure);
        }
        if let ["api", "v2", "conversations", id, "agents", agent, "workspace-prompt", "versions", number] =
            parts.as_slice()
        {
            if method != "GET" { return Err(missing()); }
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            let version: i64 = number.parse().map_err(|_| ("config", "版本号必须是正整数".into()))?;
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            return session.host.control("workspace_prompt_version", json!({"agent":name, "version":version}))
                .map_err(host_failure);
        }
        if let ["api", "v2", "conversations", id, "agents", agent, "workspace-prompt", "rollback"] =
            parts.as_slice()
        {
            if method != "POST" { return Err(missing()); }
            let name = String::from_utf8(super::decode(&agent.replace('+', "%2B")))
                .map_err(|_| ("not_found", "Agent 不存在".into()))?;
            let session = sessions.get_mut(*id).ok_or_else(missing)?;
            session.file.check()?;
            return session.host.control("rollback_workspace_prompt", json!({"agent":name,
                "version":body["version"], "reason":body["reason"]})).map_err(host_failure);
        }
        if method == "GET" {
            let root = &sessions["default"];
            match parts.as_slice() {
                ["api", "v2", "conversations"] => {
                    let mut catalog = web_reads::session_catalog(config, online_presets, &open_reader(root)?, gate)?;
                    let mut activity = BTreeMap::new();
                    for (id, session) in sessions.iter_mut() {
                        let owner = match session.host.child.try_wait() {
                            Ok(None) => Some(session.host.child.id()),
                            Ok(Some(_)) => None,
                            Err(_) => continue,
                        };
                        if let Ok(summary) = open_reader(session).and_then(|db| state::activity(&db, owner)) {
                            activity.insert(id, summary);
                        }
                    }
                    catalog["activity"] = json!(activity);
                    return Ok(catalog);
                }
                ["api", "v2", "agent-library"] => {
                    let db = open_reader(root)?;
                    return if query.split('&').any(|entry| entry == "schema=canonical") {
                        web_reads::canonical_library(config, &db)
                    } else {
                        web_reads::library(config, &db)
                    };
                }
                ["api", "v2", "conversations", id] if sessions.contains_key(*id) => {
                    return web_reads::session_record(&open_reader(root)?, id);
                }
                _ => {}
            }
        }
        let (id, resource) = match parts.as_slice() {
            ["api", "v2", resource] => ("default", *resource),
            ["api", "v2", "conversations", id, resource] => (*id, *resource),
            ["api", "v2", "runtime", "stop"] => ("default", "runtime-stop"),
            ["api", "v2", "conversations", id, "runtime", "stop"] => (*id, "runtime-stop"),
            _ => return Err(missing()),
        };
        if (method, resource) == ("POST", "view") {
            let session = sessions.get(id).ok_or(("not_found", "会话不存在".into()))?;
            return search::view(&open_reader(session)?, &body);
        }
        let Session { file, host } = sessions.get_mut(id).ok_or(("not_found", "会话不存在".into()))?;
        file.check()?;
        match (method, resource) {
            ("GET", "state") => {
                let db = Database::open_live_reader(&file.path).map_err(storage)?;
                db.read("BEGIN").map_err(storage)?;
                let owner = if host.child.try_wait().map_err(storage)?.is_none() { host.child.id() } else { 0 };
                let mut state = state::read(&db, Some((owner, owner != 0 && node.is_some())))?;
                let permission = web_reads::permission(&db, config, gate)?;
                state["concurrency"] = permission["concurrency"].clone();
                state["permission"] = permission;
                let root_db = Database::open_live_reader(&root_database_path).map_err(storage)?;
                web_reads::state_compaction(&mut state, &db, &root_db, config)?;
                drop(root_db);
                drop(db);
                if owner != 0 && let Ok(mut usage) = host.control("context_usage", json!({"include_memory":crate::MEMORY_LIMIT.get().is_some()})) {
                    if let Some(limit) = crate::MEMORY_LIMIT.get() {
                        state["memory_limit_mib"] = json!(limit);
                        state["memory_blocked"] = usage["memory_blocked"].take();
                        state["worker_resources"] = usage["workers"].take();
                        usage = usage["usage"].take();
                    }
                    state["context_usage"] = usage;
                }
                Ok(state)
            }
            ("GET", "trace") => {
                let db = Database::open_live_reader(&file.path).map_err(storage)?;
                db.read("BEGIN").map_err(storage)?;
                match trace(&db, query) {
                    Err(("sealed_store", message)) if message == "seal a Node-initialized trace"
                        && read_json(&db, "SELECT json(1) FROM records WHERE substr(key,1,8)='session:' LIMIT 1")?.is_empty() =>
                    {
                        let after = super::trace_number(query, "after", 0, 0, 9_007_199_254_740_991)?;
                        Ok(json!({"events":[],"next_cursor":after}))
                    }
                    result => result,
                }
            }
            ("GET", "permission") =>
                web_reads::permission(&Database::open_live_reader(&file.path).map_err(storage)?, config, gate),
            ("PATCH", "permission") => {
                host.control("restrict_permission", json!({"patch":body}))
                    .map_err(|error| match error {
                        ("runtime_rejected", message) if message.starts_with("permission: ") =>
                            ("permission", message["permission: ".len()..].into()),
                        other => other,
                    })?;
                let db = Database::open_live_reader(&file.path).map_err(storage)?;
                web_reads::permission(&db, config, gate)
            }
            ("POST", "chat") => {
                session_permission_valid(file, config, gate)?;
                chat(host, &body, node.is_some(), wait)
            }
            ("POST", "run") if approval.is_some() && node.is_none() => Err(("network", "运维模式未启用 Agent 执行".into())),
            ("POST", "run") => {
                session_permission_valid(file, config, gate)?;
                manual_run(file, host, body, wait)
            }
            ("POST", "stop") => stop(host).map(|receipt| json!({"stopped":stopped_dispatches(&receipt)})),
            ("POST", "runtime-stop") => stop(host),
            _ => Err(missing()),
        }
    }, || shutdown.load(Ordering::Acquire), interruptible);
    result?;
    let mut shutdown_failure = None;
    for session in sessions.values_mut() {
        let closed = (|| {
            session.file.check()?;
            if approval.is_none() { stop(&mut session.host)?; }
            drop(session.host.child.stdin.take());
            if !session.host.child.wait().map_err(storage)?.success() {
                return Err(storage("runtime host failed during shutdown"));
            }
            Ok(())
        })();
        if let Err(error) = closed {
            shutdown_failure.get_or_insert(error);
        }
    }
    shutdown_failure.map_or(Ok(()), Err)
}
