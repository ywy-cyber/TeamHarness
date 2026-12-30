mod audit;
mod async_tools;
mod platform;
#[cfg(windows)]
mod windows_workspace;
mod chat;
mod delivery;
mod chat_tools;
mod control;
mod context_ops;
mod context_history;
mod credentials;
mod full_access;
mod operations;
mod manual_fixture;
mod manual_run;
mod memory;
mod storage;
mod members;
mod commands;
mod goals;
mod questions;
mod permission;
mod reception;
mod workspace_read;
mod bash;
mod workspace_write;
mod workspace_setup;
mod workspace_prompt;
mod session_config;
mod trace;
mod worker_transcript;

enum PiReceipt {
    Ended([i64; 3]),
    Unauthorized,
    Recycled,
    /// Worker 自述的已知失败（`pi_outcome` status/reason）。是否收尾取决于该派发是否
    /// 已经产生宿主可见的副作用；有副作用的已知失败必须落错误并结束派发，不能留
    /// `needs_check` 卡死同一 Agent 的后续消息。
    Failed { status: String, reason: String },
}
#[path = "../../sqlite-manual-dispatch/src/claim.rs"]
mod manual_claim;
use teamharness_sqlite_new_task::sqlite;

mod recovery;

use serde_json::{Value, json};
use sqlite::{Database, Value::{Integer, Text}};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs::OpenOptions,
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{self, Child, Command, ExitCode, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    sync::{Arc, atomic::{AtomicUsize, Ordering}},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use recovery::RecoveryStore;
use teamharness_permission_policy as policy;

const TEAM: &str = "fixture";
const PI_CANCELLED: i32 = 42;

fn node_worker(node: &Path, entry: &str) -> Result<Command, String> {
    let mut command = Command::new(node);
    if let Some(root) = env::var_os("TEAMHARNESS_FROZEN_RUNTIME") {
        let root = PathBuf::from(root);
        let directory = root.join("src/prototypes/team-runtime-host");
        let loader = directory.join("frozen-loader.mjs");
        let worker = directory.join(entry);
        if !root.is_absolute() || !loader.is_file() || !worker.is_file() {
            return Err("frozen Pi runtime is incomplete".into());
        }
        command.arg("--import").arg(loader).arg(worker);
    } else {
        command.arg(Path::new(env!("CARGO_MANIFEST_DIR")).join(entry));
    }
    Ok(command)
}
const CANCEL_GRACE: Duration = Duration::from_secs(2);
const GENERATION: &std::ffi::CStr = c"SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'";

#[cfg(unix)]
unsafe extern "C" {
    fn kill(pid: i32, signal: i32) -> i32;
}

#[cfg(unix)]
fn alive(pid: i64) -> bool {
    let Ok(pid) = i32::try_from(pid) else { return false };
    pid > 0 && (unsafe { kill(pid, 0) } == 0 || io::Error::last_os_error().raw_os_error() != Some(3))
}

#[cfg(windows)]
fn alive(pid: i64) -> bool {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn OpenProcess(access: u32, inherit: i32, pid: u32) -> *mut c_void;
        fn GetExitCodeProcess(process: *mut c_void, code: *mut u32) -> i32;
        fn CloseHandle(handle: *mut c_void) -> i32;
    }
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;
    const STILL_ACTIVE: u32 = 259;
    let Ok(pid) = u32::try_from(pid) else { return false };
    if pid == 0 { return false; }
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() { return false; }
    let mut code = 0u32;
    let ok = unsafe { GetExitCodeProcess(handle, &mut code) };
    unsafe { CloseHandle(handle) };
    ok != 0 && code == STILL_ACTIVE
}

/// SQLite 忙锁分类。错误文本由 `sqlite.rs::error` 生成（`SQLite status 5: database is locked`）。
/// 忙锁是瞬时可重试状态，**不是权限拒绝**；把它折成 `tool_permission` 会伪造越权结论。
pub fn busy_store_error(error: &str) -> bool {
    let lowered = error.to_ascii_lowercase();
    error.contains("SQLite status 5") || lowered.contains("database is locked")
        || lowered.contains("database table is locked") || lowered.contains("sqlite_busy")
}

/// 存储错误 -> `(错误码, 正文)`：忙锁归 `runtime_busy`，其余维持调用点原来的
/// `tool_permission` 语义。只用于那些「读库失败就假定越权」的旧分支。
pub fn store_failure(error: String) -> (&'static str, String) {
    if busy_store_error(&error) { ("runtime_busy", error) } else { ("tool_permission", error) }
}

/// 工具错误码白名单；未知错误一律 `tool_failed`，不把内部错误文本暴露给模型。
fn tool_error_code(error: &str) -> &'static str {
    const KNOWN: [&str; 29] = ["memory_limit", "bash_memory_limit", "disk_pressure", "arguments", "message", "targets", "tool_permission", "goal_report_required", "sleep_disabled",
        "prompt_target_missing", "audit", "control_stop", "permission",
        "evidence", "self_review", "runtime_busy",
        "review_pending", "review", "event", "not_found", "path", "output_limit", "not_text",
        "sandbox_unavailable", "exec_denied", "exec_failed", "tool_timeout", "edit_mismatch", "credential_in_url"];
    KNOWN.iter().copied().find(|code| *code == error).unwrap_or("tool_failed")
}

/// 宿主可见的副作用工具：成功调用后，本次派发不再是"未产生任何状态"的纯尝试。
fn side_effect_tool(name: &str) -> bool {
    matches!(name, "write" | "edit" | "bash" |
        "broadcast" | "send_message" | "stop_working" | "ask_for_confirmation" | "update_workspace_prompt")
}

fn settle_known_failures(db: &Database, team: &str) -> Result<(), String> {
    db.immediate(|| {
        db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=? WHERE team_id=? AND state='error'
            AND agent IN (SELECT agent FROM team_dispatch WHERE status='needs_check')
            AND NOT EXISTS (SELECT 1 FROM team_dispatch d WHERE d.agent=ledger_agent_state.agent AND d.status='needs_check'
                AND coalesce(json_extract(d.context,'$.needsCheckReason'),'') NOT IN ('http_400','http_402','compaction','compaction_length','compaction_empty'))", &[Integer(now()), Text(team)])?;
        db.run(c"UPDATE team_dispatch SET status='finished',context=json_set(json_remove(context,'$.needsCheckReason'),
                '$.goalFailure',json_extract(context,'$.needsCheckReason'))
            WHERE status='needs_check' AND json_extract(context,'$.needsCheckReason') IN ('http_400','http_402','compaction','compaction_length','compaction_empty')", &[])
    })
}

fn needs_check_reason(reason: Option<&str>) -> &str {
    reason.filter(|reason| !reason.is_empty() && reason.len() <= 64 &&
        reason.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_'))
        .unwrap_or("missing_or_invalid_receipt")
}

fn audited_outcome(frame: &Value) -> Value {
    let status = match frame["status"].as_str() {
        Some(value @ ("ended" | "cancelled" | "disconnected" | "provider_rejected" | "recycled" | "error")) => value,
        _ => "error",
    };
    let mut event = json!({"event":"pi_outcome", "id":frame["id"], "generation":frame["generation"],
        "at":now(), "status":status});
    if let Some(reason) = frame.get("reason") {
        event["reason"] = json!(needs_check_reason(reason.as_str()));
    }
    event
}

#[test]
fn outcome_excludes_arbitrary_worker_details() {
    let event = audited_outcome(&json!({"id":7,"generation":3,"status":"private status",
        "reason":"error: private response","body":"private text"}));
    assert_eq!(event["status"],"error");
    assert_eq!(event["reason"],"missing_or_invalid_receipt");
    assert!(!event.to_string().contains("private"));
    assert_eq!(event["generation"],3);
    assert!(event["at"].is_i64());
}

#[test]
fn needs_check_distinguishes_receipt_failure_without_leaking_details() {
    assert_eq!(needs_check_reason(Some("http_503")), "http_503");
    assert_eq!(needs_check_reason(None), "missing_or_invalid_receipt");
    assert_eq!(needs_check_reason(Some("error: private response")), "missing_or_invalid_receipt");
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).expect("wall clock after Unix epoch").as_millis() as i64
}

fn emit(message: Value) {
    println!("{message}");
}

struct PendingTool {
    exec: chat_tools::Execution,
    run: Option<trace::Run>,
    step: Option<String>,
    job: Option<String>,
}

struct WorkerReader {
    handle: std::thread::JoinHandle<Option<PiReceipt>>,
    pending: Arc<AtomicUsize>,
    transcript: worker_transcript::Buffer,
}

impl WorkerReader {
    fn drained(&self) -> bool {
        self.handle.is_finished() && self.pending.load(Ordering::Acquire) == 0
    }

    fn join(self) -> Option<PiReceipt> {
        self.handle.join().ok().flatten()
    }
}

struct Worker {
    child: Child,
    permit: memory::Permit,
    checkpoint: Option<Value>,
    committed_revision: Option<i64>,
    restart_at: Instant,
    recycled: Vec<Instant>,
    retiring: bool,
    killed: bool,
    resources: Option<Value>,
}

impl std::ops::Deref for Worker {
    type Target = Child;
    fn deref(&self) -> &Child { &self.child }
}

impl std::ops::DerefMut for Worker {
    fn deref_mut(&mut self) -> &mut Child { &mut self.child }
}

struct Host<'fixture> {
    fixture: &'fixture Path,
    approved_config: Option<&'fixture Path>,
    approved_root: bool,
    session: String,
    workspace_read: Option<workspace_read::WorkspaceRoot>,
    gate: policy::Gate,
    operations_pi: Option<operations::PiScope>,
    dispatch_worker: &'fixture Path,
    node: Option<&'fixture Path>,
    recovery: RecoveryStore,
    db: Database,
    owner: i64,
    generation: i64,
    deadline: Option<i64>,
    memory: memory::Budget,
    memory_blocked: bool,
    next_memory_sample: Instant,
    monitor: memory::Monitor,
    memory_waiters: std::collections::VecDeque<(i64, String, Instant)>,
    children: BTreeMap<i64, Worker>,
    detached: BTreeMap<i64, Worker>,
    side_effects: BTreeSet<i64>,
    runs: BTreeMap<i64, trace::Run>,
    receipts: BTreeMap<i64, WorkerReader>,
    pending: BTreeMap<(i64, String), PendingTool>,
    worker_tools: mpsc::SyncSender<(i64, i64, Value)>,
}

impl Drop for Host<'_> {
    fn drop(&mut self) {
        for tool in self.pending.values_mut() {
            tool.exec.terminate();
        }
        for child in self.children.values_mut().chain(self.detached.values_mut()) {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

impl Host<'_> {
    fn team(&self) -> &'static str {
        if self.approved_config.is_some() { operations::TEAM } else { TEAM }
    }

    fn session(&self) -> &str {
        &self.session
    }

    fn worker_skills(&self, agent: &str, request: &Value) -> Option<Value> {
        use teamharness_agent_library::skills;
        let version = members::latest_library(self, agent).ok()??;
        let raw = self.db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'null')",
            &[Text(&format!("agent-settings:{agent}"))]).ok()?;
        let settings: Value = serde_json::from_str(&raw).ok()?;
        let config: Value = serde_json::from_slice(&std::fs::read(members::config_path(self)?).ok()?).ok()?;
        if request.is_null() {
            let names = skills::effective(&version, &settings);
            Some(json!(skills::descriptions(&config, &names)))
        } else {
            let name = request.as_str()?;
            let text = skills::load(&config, &version, &settings, name)?;
            let mode = permission::effective(self).ok()?;
            let directory = if mode == policy::Mode::FullAccess && self.workspace_read.is_some()
                && permission::grants(self, agent).ok()?.iter().any(|tool| tool == "bash") {
                Some(skills::root(&config)?.join(name))
            } else { None };
            Some(json!({"text":text,"directory":directory,"mode":mode.as_str()}))
        }
    }

    /// 每请求按会话配置重建 workspace 提示词；显式声明读不到就显式失败，不静默当没有。
    fn worker_prompt(&mut self, id: i64, generation: i64, frame: &Value) -> Result<(), String> {
        if self.generation != generation { return Ok(()); }
        let Some(call_id) = frame["call_id"].as_str() else { return Ok(()) };
        let agent = self.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')",
            &[Integer(id)])?;
        let active = !agent.is_empty() && self.db.integer(c"SELECT 1 FROM ledger_roster
            WHERE team_id=? AND agent=? AND active=1", &[Text(self.team()), Text(&agent)])? == Some(1);
        let reply = if !active {
            json!({"event":"prompt_prefix","call_id":call_id,"ok":false,"error":"tool_permission"})
        } else if let Some(name) = frame.get("skill") {
            match self.worker_skills(&agent, name) {
                Some(value) => json!({"event":"prompt_prefix","call_id":call_id,"ok":true,"skill":value}),
                None => json!({"event":"prompt_prefix","call_id":call_id,"ok":false,"error":"tool_permission"}),
            }
        } else {
            match workspace_prompt::snapshot(self, &agent) {
                Ok(workspace) => json!({"event":"prompt_prefix","call_id":call_id,"ok":true,"workspace":workspace,
                    "memory":self.memory.snapshot(),"disk":self.workspace_read.as_ref().and_then(|root| storage::available(root.path()))}),
                Err(error) => {
                    let (code, message) = error.split_once(':').unwrap_or(("instructions", error.as_str()));
                    emit(json!({"event":"session_config_error","id":id,"code":code,
                        "message":message.trim_start()}));
                    json!({"event":"prompt_prefix","call_id":call_id,"ok":false,"error":code})
                }
            }
        };
        if let Some(input) = self.children.get_mut(&id).and_then(|child| child.stdin.as_mut()) {
            let _ = writeln!(input, "{reply}");
        }
        Ok(())
    }

    /// Agent 生命周期写口：前端右栏读 `ledger_agent_state.state`，派发表只决定 `running` 数组。
    /// 两者由同一次派发生命周期驱动：认领后开跑置 `running`，收尾置 `idle`/`error`。
    fn set_agent_state(&self, agent: &str, state: &str) -> Result<(), String> {
        self.db.immediate(|| self.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at)
            VALUES (?,?,?,?) ON CONFLICT(team_id,agent) DO UPDATE SET
            state=excluded.state, updated_at=excluded.updated_at",
            &[Text(self.team()), Text(agent), Text(state), Integer(now())]))
    }

    fn start_worker(&mut self, id: i64, permit: memory::Permit) -> Result<(), String> {
        let resume = self.children.get(&id).and_then(|worker| worker.checkpoint.as_ref());
        let continuing = resume.is_some();
        let agent = self.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')", &[Integer(id)])?;
        let granted = serde_json::to_string(&permission::grants(self, &agent)?)
            .map_err(|error| error.to_string())?;
        let mut command = if let Some(node) = self.node {
            let mut command = node_worker(node, "pi-worker.mjs")?;
            command.arg(id.to_string()).arg(self.generation.to_string()).arg(self.fixture)
                .stdout(Stdio::piped());
            if let Some(scope) = &self.operations_pi {
                command.arg(scope.identity.to_string()).arg(&scope.config);
            }
            command
        } else {
            let mut command = Command::new(env::current_exe().map_err(|error| error.to_string())?);
            command.arg("--fixture-worker").stdout(Stdio::null());
            command
        };
        command.env("TEAMHARNESS_WORKSPACE_READ", if self.workspace_read.is_some() { "1" } else { "0" });
        command.env("TEAMHARNESS_GRANTED_TOOLS", &granted);
        credentials::apply(&mut command, self.operations_pi.as_ref().map(|scope| scope.config.as_path()));
        command.env("TEAMHARNESS_EFFECTIVE_MODE", permission::effective(self)?.as_str());
        if let Some(checkpoint) = resume {
            command.env("TEAMHARNESS_RESUME", checkpoint.to_string());
        }
        self.memory.isolate(&mut command)?;
        let mut child = command.stdin(Stdio::piped()).spawn()
            .map_err(|error| error.to_string())?;
        if let Some(stdout) = child.stdout.take() {
            let generation = self.generation;
            let tools = self.worker_tools.clone();
            let pending = Arc::new(AtomicUsize::new(0));
            let transcript = worker_transcript::Buffer::default();
            let reader_pending = pending.clone();
            let reader_transcript = transcript.clone();
            let handle = std::thread::spawn(move || {
                let enqueue = |frame| {
                    reader_pending.fetch_add(1, Ordering::Release);
                    if tools.try_send((id, generation, frame)).is_ok() { return true; }
                    reader_pending.fetch_sub(1, Ordering::Release);
                    false
                };
                let mut receipt = None;
                let mut tool_started = false;
                let mut recycling = false;
                for line in BufReader::new(stdout).lines() {
                    let line = line.ok()?;
                    let frame: Value = serde_json::from_str(&line).ok()?;
                    if frame["id"] != id || frame["generation"] != generation { return None; }
                    if frame["event"] == "pi_resources" {
                        if receipt.is_none() && reader_pending.load(Ordering::Acquire) == 0 {
                            let _ = enqueue(frame);
                        }
                        continue;
                    }
                    if recycling && frame["event"] != "pi_outcome" { return None; }
                    if frame["event"] == "pi_cursors" {
                        let cursors: [i64; 3] = serde_json::from_value(frame["cursors"].clone()).ok()?;
                        if receipt.is_some() || cursors.iter().any(|cursor| *cursor < 0) { return None; }
                        receipt = Some(PiReceipt::Ended(cursors));
                    } else if frame["event"] == "pi_provider_rejected_401" {
                        if receipt.is_some() || tool_started { return None; }
                        receipt = Some(PiReceipt::Unauthorized);
                    } else if frame["event"] == "tool_request" {
                        if receipt.is_some() { return None; }
                        tool_started = true;
                        if !enqueue(frame) { return None; }
                    } else if matches!(frame["event"].as_str(), Some("prompt_request" | "pi_usage" | "pi_history" | "pi_local_tool" |
                        "memory_wait" | "goal_admit" | "pi_recycle" | "async_tool_begin" | "async_tool_local" | "async_tool_ack" | "pi_detach")) {
                        if receipt.is_some() { return None; }
                        recycling = frame["event"] == "pi_recycle";
                        if matches!(frame["event"].as_str(), Some("async_tool_begin" | "pi_local_tool")) { tool_started = true; }
                        if !enqueue(frame) { return None; }
                    } else if frame["event"] == "pi_transcript" {
                        if receipt.is_none() { reader_transcript.push(id, &frame); }
                    } else if frame["event"] == "pi_outcome" {
                        let frame = audited_outcome(&frame);
                        if receipt.is_none() {
                            let status = frame["status"].as_str().unwrap_or("error");
                            if status == "recycled" && recycling {
                                receipt = Some(PiReceipt::Recycled);
                            } else if status != "ended" {
                                receipt = Some(PiReceipt::Failed {
                                    status: status.to_owned(),
                                    reason: frame["reason"].as_str().unwrap_or("pi_failed").to_owned(),
                                });
                            }
                        }
                        if frame["status"] != "recycled" { emit(frame); }
                    } else {
                        emit(frame);
                    }
                }
                receipt
            });
            self.receipts.insert(id, WorkerReader { handle, pending, transcript });
        }
        let pid = child.id();
        // 先登记子进程再写轨迹：轨迹失败时 `drop` 仍能杀掉已启动的 worker。
        let mut recycled = self.children.remove(&id).map(|worker| worker.recycled).unwrap_or_default();
        if continuing { recycled.push(Instant::now()); }
        self.children.insert(id, Worker { child, permit, checkpoint: None, committed_revision: None,
            restart_at: Instant::now(), recycled, retiring: false, killed: false, resources: None });
        if continuing {
            eprintln!("worker_resumed dispatch={id} pid={pid}");
            return Ok(());
        }
        let run = trace::begin(&self.db, id, &agent, now())?;
        // worker 已启动、尚未读回执：先把生命周期落到 state，避免整段运行期间前端显示 idle。
        self.set_agent_state(&agent, "running")?;
        self.runs.insert(id, run);
        emit(json!({"event":"started","id":id,"pid":pid,"generation":self.generation,"at":now()}));
        Ok(())
    }

    fn recycle(&mut self, id: i64, frame: &Value) -> Result<(), String> {
        let Some(worker) = self.children.get_mut(&id) else { return Ok(()) };
        let checkpoint = &frame["checkpoint"];
        let revision = checkpoint["revision"].as_i64();
        let last = checkpoint["lastId"].as_str().unwrap_or_default();
        let valid = !worker.killed && worker.checkpoint.is_none() && revision.is_some()
            && revision == worker.committed_revision && !last.is_empty() && last.len() <= 128
            && ["sequence","callRef","jobs"].iter().all(|key| checkpoint[key].as_u64().is_some_and(|value| value <= 1_000_000))
            && !self.pending.iter().any(|((dispatch, _), tool)| *dispatch == id && tool.job.is_none())
            && self.db.integer(c"SELECT 1 FROM team_dispatch d JOIN context_log_meta m
                ON m.history_key='context-history:agent:'||d.agent JOIN context_log_entry e
                ON e.history_key=m.history_key AND e.seq=m.last_seq
                WHERE d.id=? AND d.generation=? AND d.claimant_pid=? AND d.status='claimed'
                AND m.revision=? AND m.last_id=? AND json_extract(e.payload,'$.message.role')='toolResult'
                AND d.generation=(SELECT CAST(value AS INTEGER) FROM records WHERE key='control:run-generation')",
                &[Integer(id),Integer(self.generation),Integer(self.owner),Integer(revision.unwrap_or_default()),Text(last)])? == Some(1);
        if valid {
            worker.checkpoint = Some(json!({"revision":revision,"lastId":last,"sequence":checkpoint["sequence"],
                "callRef":checkpoint["callRef"],"jobs":checkpoint["jobs"]}));
        }
        self.reply_tool(id, json!({"event":"tool_result","call_id":frame["call_id"],"ok":valid}));
        Ok(())
    }

    fn worker_tool(&mut self, id: i64, generation: i64, frame: Value) -> Result<(), String> {
        if self.generation != generation || !self.children.contains_key(&id) { return Ok(()); }
        let (Some(name), Some(call_id), Some(observed)) = (frame["name"].as_str(), frame["call_id"].as_str(),
            frame["observed_broadcast_seq"].as_i64()) else { return Ok(()); };
        let job = frame["async_job"].as_str();
        if let Some(job) = job {
            if !matches!(async_tools::delegate(&self.db, id, job, name), Ok(true)) {
                self.reply_tool(id, json!({"event":"tool_result","call_id":call_id,"ok":false,"error":"tool_permission"}));
                return Ok(());
            }
            self.reply_tool(id, json!({"event":"tool_result","call_id":call_id,"ok":true,"result":{"queued":true}}));
        }
        let run = job.is_none().then(|| self.runs.get(&id).cloned()).flatten();
        let step = match &run {
            Some(run) => Some(trace::tool_started(&self.db, run, name, now())?),
            None => None,
        };
        let outcome = if name == "bash" && (self.pending.contains_key(&(id, call_id.to_owned())) ||
            job.is_none() && self.pending.iter().any(|((dispatch, _), tool)| *dispatch == id && tool.job.is_none())) {
            Err("runtime_busy".into())
        } else {
            chat_tools::run(self, id, name, call_id, &frame["args"], observed, true, job)
        };
        let (reply, failure) = match outcome {
            Ok(chat_tools::Outcome::Done(result)) if result.get("channelConflict").is_some() =>
                (json!({"event":"tool_result","call_id":call_id,"ok":false,"error":"channel_conflict",
                    "conflict":result["channelConflict"]}), Some("tool_error")),
            Ok(chat_tools::Outcome::Done(result)) =>
                (json!({"event":"tool_result","call_id":call_id,"ok":true,"result":result}), None),
            Err(error) => (json!({"event":"tool_result","call_id":call_id,"ok":false,
                "error":tool_error_code(&error)}), Some(trace::tool_failure_code(&error))),
            Ok(chat_tools::Outcome::Pending(exec)) => {
                if exec.waiting().is_none() { self.side_effects.insert(id); }
                self.pending.insert((id, call_id.to_owned()), PendingTool {exec, run, step, job: job.map(str::to_owned)});
                return Ok(());
            }
        };
        if let (Some(run), Some(step)) = (&run, step) {
            trace::tool_finished(&self.db, run, &step, name, failure, now())?;
        }
        if reply["ok"] == true && side_effect_tool(name) {
            self.side_effects.insert(id);
        }
        if let Some(job) = job {
            if name == "ask_for_confirmation" && reply["result"]["question_id"].is_string() {
                return Ok(());
            }
            async_tools::complete(&self.db, job, &reply)?;
            self.deadline = Some(now());
        } else {
            self.reply_tool(id, reply.clone());
        }
        if reply["ok"] == true && matches!(name, "send_message" | "broadcast") {
            self.refresh()?;
        }
        Ok(())
    }

    fn reply_tool(&mut self, id: i64, reply: Value) {
        if let Some(input) = self.children.get_mut(&id).or_else(|| self.detached.get_mut(&id))
            .and_then(|child| child.stdin.as_mut()) {
            let _ = writeln!(input, "{reply}");
        }
    }

    fn worker_async_local(&mut self, id: i64, generation: i64, frame: &Value) -> Result<(), String> {
        if self.generation != generation { return Ok(()); }
        let (Some(job), Some(call_id)) = (frame["job"].as_str(), frame["call_id"].as_str()) else { return Ok(()); };
        let admitted = async_tools::local_result(&self.db, id, job, &frame["result"]).unwrap_or(false);
        if admitted {
            self.deadline = Some(now());
        }
        self.reply_tool(id, json!({"event":"tool_result","call_id":call_id,"ok":admitted}));
        Ok(())
    }

    fn detach_worker(&mut self, id: i64, generation: i64, frame: &Value) -> Result<(), String> {
        if self.generation != generation || !self.children.contains_key(&id) { return Ok(()); }
        let Some(call_id) = frame["call_id"].as_str() else { return Ok(()); };
        let cursors = serde_json::from_value::<[i64; 3]>(frame["cursors"].clone()).ok()
            .filter(|cursors| cursors.iter().all(|cursor| *cursor >= 0));
        if let Some(cursors) = cursors {
            self.flush_transcript(id)?;
            self.finish_projected(id, cursors, self.runs.get(&id))?;
            if let Some(child) = self.children.remove(&id) { self.detached.insert(id, child); }
            self.runs.remove(&id);
            self.side_effects.remove(&id);
            self.reply_tool(id, json!({"event":"tool_result","call_id":call_id,"ok":true}));
            emit(json!({"event":"finished","id":id}));
            self.deadline = Some(now());
        } else {
            self.reply_tool(id, json!({"event":"tool_result","call_id":call_id,"ok":false}));
        }
        Ok(())
    }

    /// 主循环轮询已启动的命令，不让慢命令阻塞其他成员。
    fn poll_pending(&mut self) -> Result<(), String> {
        use chat_tools::Execution::{Running, Waiting};
        for worker in self.children.values_mut().chain(self.detached.values_mut()) {
            worker.permit.expire();
        }
        if self.pending.is_empty() && self.children.is_empty() && self.detached.is_empty() { return Ok(()); }
        let sample = Instant::now() >= self.next_memory_sample;
        let exceeded = if sample {
            let workers = self.children.iter().chain(self.detached.iter()).filter_map(|(id, worker)| {
                if worker.killed || worker.checkpoint.is_some() { return None; }
                let protected = self.side_effects.contains(id) || self.pending.keys().any(|(dispatch, _)| dispatch == id);
                Some((worker.id(), protected))
            });
            let actions = self.memory.watch(&mut self.monitor, self.pending.values().filter_map(|tool| match &tool.exec {
                Running(exec) => Some(exec.pid()),
                Waiting { .. } => None,
            }), workers);
            self.next_memory_sample = Instant::now() + if actions.fast { memory::FAST_INTERVAL } else { memory::SAMPLE_INTERVAL };
            for (id, worker) in self.children.iter_mut().chain(self.detached.iter_mut()) {
                let pid = worker.id();
                if actions.kill == Some(pid) && matches!(worker.try_wait(), Ok(None)) && worker.kill().is_ok() {
                    worker.killed = true;
                    eprintln!("worker_memory_limit dispatch={id} pid={pid} free={:?} resources={:?}", actions.free, worker.resources);
                } else if !worker.retiring && actions.retire.contains(&pid) {
                    if let Some(input) = worker.stdin.as_mut() {
                        worker.retiring = writeln!(input, "recycle").is_ok();
                    }
                }
            }
            actions.bash
        } else { Default::default() };
        if sample && !self.memory_waiters.is_empty() {
            let blocked = self.memory.blocked();
            while let Some((id, call_id, since)) = self.memory_waiters.front() {
                let expired = since.elapsed() >= memory::QUEUE_TIMEOUT;
                if blocked && !expired { break; }
                let id = *id;
                let reply = json!({"event":"tool_result","call_id":call_id,"ok":!expired});
                self.memory_waiters.pop_front();
                self.reply_tool(id, reply);
                if !expired { break; }
            }
        }
        let mut ready: Vec<_> = self.pending.iter_mut().filter_map(|(key, tool)| {
            let Running(exec) = &mut tool.exec else { return None };
            exec.ready(exceeded.contains(&exec.pid())).then(|| key.clone())
        }).collect();
        if sample || !ready.is_empty() {
            let mut waiting: Vec<_> = self.pending.iter().filter_map(|(key, tool)|
                tool.exec.waiting().map(|since| (since, key.clone()))).collect();
            waiting.sort_unstable();
            ready.extend(waiting.into_iter().map(|(_, key)| key));
        }
        for key in ready {
            let Some(mut tool) = self.pending.remove(&key) else { continue };
            let result = match tool.exec {
                Running(exec) => chat_tools::exec_finish(self, exec, tool.job.is_some()),
                Waiting { ref actor, ref args, since } => {
                    match chat_tools::resume(self, key.0, actor, args, tool.job.as_deref(), since) {
                        Ok(Some(exec)) => {
                            if self.children.contains_key(&key.0) { self.side_effects.insert(key.0); }
                            tool.exec = Running(exec);
                            self.pending.insert(key, tool);
                            continue;
                        }
                        Ok(None) => {
                            self.pending.insert(key, tool);
                            break;
                        }
                        Err(error) => Err(error),
                    }
                }
            };
            let (id, call_id) = key;
            let PendingTool {run, step, job, ..} = tool;
            let (reply, failure) = match result {
                Ok(value) => {
                    let failure = value["exit"].as_i64().filter(|exit| *exit != 0)
                        .map(|_| trace::tool_failure_code("exec_failed"));
                    (json!({"event":"tool_result","call_id":call_id,"ok":true,"result":value}), failure)
                }
                Err(error) => (json!({"event":"tool_result","call_id":call_id,"ok":false,
                    "error":tool_error_code(&error)}), Some(trace::tool_failure_code(&error))),
            };
            if let (Some(run), Some(step)) = (&run, step) {
                trace::tool_finished(&self.db, run, &step, "bash", failure, now())?;
            }
            if let Some(job) = job {
                let mut reply = reply;
                if reply["result"]["exit"].as_i64().is_some_and(|exit| exit != 0) {
                    reply["ok"] = json!(false);
                    reply["error"] = json!("exec_failed");
                    reply["text"] = json!(format!("exec_failed\n{}", reply["result"]));
                }
                async_tools::complete(&self.db, &job, &reply)?;
                self.deadline = Some(now());
            } else {
                self.reply_tool(id, reply);
            }
        }
        Ok(())
    }

    fn recover(&mut self) -> Result<(), String> {
        async_tools::tick(&self.db, self.team(), self.generation, now())?;
        let mut assistance = goals::tick(&self.db, self.team(), self.generation)?;
        self.cancel_stale(self.generation)?;
        let concurrency = permission::concurrency(&self.db)?;
        let mut permits = Vec::new();
        let mut blocked = false;
        let result = self.recovery.recover_with_limit(self.generation, now(), self.owner, alive,
            |_| match self.memory.acquire() {
                Ok(permit) => { permits.push(permit); true }
                Err(_) => { blocked = true; false }
            }, concurrency as usize)?;
        if !result.claimed.is_empty() {
            assistance = goals::tick(&self.db, self.team(), self.generation)?;
        }
        self.memory_blocked = blocked;
        self.deadline = result.next_deadline.into_iter().chain(assistance)
            .chain(blocked.then(|| now() + 1000)).min();
        for (id, permit) in result.claimed.into_iter().zip(permits) {
            self.start_worker(id, permit)?;
        }
        self.settle_agent_state()?;
        Ok(())
    }

    /// 收敛点：`state='running'` 只能由当前宿主仍持有的 `claimed` 派发支撑。
    /// 每次 reap/recover 之后，把失去依据的 running 收敛为 error（needs_check，结果未知）
    /// 或 idle（派发已结束/废弃），杜绝“运行已结束但 state 仍是 running”的长尾。
    fn settle_agent_state(&self) -> Result<(), String> {
        self.db.immediate(|| self.db.run(c"UPDATE ledger_agent_state SET
            state=CASE WHEN EXISTS(SELECT 1 FROM team_dispatch AS pending
                WHERE pending.agent=ledger_agent_state.agent AND pending.status='needs_check')
              THEN 'error' ELSE 'idle' END, updated_at=?
            WHERE team_id=? AND state='running' AND NOT EXISTS (
              SELECT 1 FROM team_dispatch AS live WHERE live.agent=ledger_agent_state.agent
                AND live.generation=? AND live.status='claimed' AND live.claimant_pid=?)",
            &[Integer(now()), Text(self.team()), Integer(self.generation), Integer(self.owner)]))
    }

    fn dispatch(&mut self, prompt: &str) -> Result<(), String> {
        let permit = self.memory.acquire()?;
        let (id, generation) = manual_fixture::dispatch(self.fixture, self.dispatch_worker, now() as u64, prompt)?;
        self.db.immediate(|| {
            if generation != self.generation || self.db.integer(GENERATION, &[])?.unwrap_or(0) != generation {
                return Err("control_stop".into());
            }
            self.db.run(c"UPDATE team_dispatch SET claimant_pid=? WHERE id=? AND generation=? AND status='claimed'",
                &[Integer(self.owner), Integer(id), Integer(generation)])?;
            if self.db.integer(c"SELECT changes()", &[])? != Some(1) { return Err("control_stop".into()); }
            Ok(())
        })?;
        self.start_worker(id, permit)
    }

    fn run_preflight(&self, agent: &str, value: &str, task: &Value) -> Result<Value, String> {
        let node = self.node.ok_or("missing Pi executable")?;
        let mut command = node_worker(node, "run-preflight.mjs")?;
        command.arg(self.fixture).arg(agent).arg(value).arg(task.to_string());
        if let Some(scope) = &self.operations_pi {
            command.arg(scope.identity.to_string()).arg(&scope.config);
        }
        credentials::apply(&mut command, self.operations_pi.as_ref().map(|scope| scope.config.as_path()));
        self.memory.isolate(&mut command)?;
        let result = command.output().map_err(|_| "manual run preflight unavailable")?;
        if !result.status.success() { return Err("manual run preflight unavailable".into()); }
        serde_json::from_slice(&result.stdout).map_err(|_| "invalid manual run preflight".into())
    }

    fn command_eligibility(&self, members: &[String]) -> Result<(&'static str, Vec<String>), String> {
        if self.operations_pi.is_none() {
            return Ok(if self.node.is_some() { ("ready", members.to_vec()) } else { ("offline", vec![]) });
        }
        let _permit = self.memory.acquire()?;
        let statuses = self.run_preflight("--statuses", &json!(members).to_string(), &Value::Null)?;
        let statuses = statuses.as_array().filter(|list| list.len() == members.len())
            .ok_or("approved command preflight unavailable")?;
        let mut eligible = vec![];
        let mut missing = false;
        for (agent, status) in members.iter().zip(statuses) {
            match status.as_str() {
                Some("ready") => eligible.push(agent.clone()),
                Some("missing_credential") => missing = true,
                Some("offline") => (),
                _ => return Err("invalid command preflight status".into()),
            }
        }
        let status = if !eligible.is_empty() { "ready" } else if missing { "missing_credential" } else { "offline" };
        Ok((status, eligible))
    }

    fn kickoff(&mut self, body: &Value) -> Result<Value, String> {
        let permit = self.memory.acquire()?;
        // 派发前对账：无效成员先移除；若调用方仍点名它，admit 会明确拒绝 unknown_member。
        members::reconcile(self)?;
        let catalog = members::Catalog::load(self)?;
        let receipt = manual_run::admit(
            &self.db, self.team(), self.generation, now(), self.owner, self.node.is_some(), body,
            |agent| catalog.valid(self, agent),
            |agent| {
                let plan = self.run_preflight(agent, &now().to_string(), &body["task_id"])?;
                if let (Some(code), Some(message)) = (plan["error"].as_str(), plan["message"].as_str()) {
                    return Err(format!("{code}:{message}"));
                }
                if plan["session"]["id"].as_str().is_none() || plan["tools"].as_u64().is_none() {
                    return Err("invalid manual run preflight".into());
                }
                Ok(plan)
            },
            |db, team, agent, generation, clock, owner, context| {
                manual_claim::admit(db, team, agent, generation, clock, owner, context, || {
                    manual_run::require_member(db, team, agent)
                })
            },
        )?;
        if let Some(id) = receipt["dispatch"].as_i64() {
            if let Err(error) = self.start_worker(id, permit) {
                self.db.immediate(|| self.db.run(c"UPDATE team_dispatch SET status='needs_check'
                    WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                    &[Integer(id), Integer(self.generation), Integer(self.owner)]))?;
                return Err(format!("runtime_outcome_unknown:{error}"));
            }
        }
        Ok(receipt)
    }

    fn finish_projected(&self, id: i64, [chat, inbox, broadcast]: [i64; 3], run: Option<&trace::Run>)
        -> Result<(), String>
    {
        let at = now();
        self.db.immediate(|| {
            if self.db.integer(GENERATION, &[])?.unwrap_or(0) != self.generation {
                return Err("control_stop".into());
            }
            self.db.run(c"UPDATE team_dispatch SET status='finished'
                WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                &[Integer(id), Integer(self.generation), Integer(self.owner)])?;
            if self.db.integer(c"SELECT changes()", &[])? != Some(1) {
                return Err("control_stop".into());
            }
            self.db.run(c"UPDATE records SET value=json_set(value,'$.status','ended')
                WHERE key=(SELECT 'session:' || session_id FROM team_dispatch WHERE id=?
                    AND json_extract(context,'$.replyMode')='manual_run')", &[Integer(id)])?;
            // 正常收尾回 idle；但若本轮已申请审核并留下 review 等待，保持 waiting，
            // 与 `state.rs` 的投影及 event_review 的裁决解锁一致（不得把等待覆盖成 idle）。
            self.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,chat_cursor,inbox_cursor,state,updated_at)
                SELECT ?,agent,?,?,'idle',? FROM team_dispatch WHERE id=?
                ON CONFLICT(team_id,agent) DO UPDATE SET
                  chat_cursor=max(chat_cursor,excluded.chat_cursor), inbox_cursor=max(inbox_cursor,excluded.inbox_cursor),
                  state=CASE WHEN EXISTS(SELECT 1 FROM ledger_agent_wait AS wait
                    WHERE wait.team_id=ledger_agent_state.team_id AND wait.agent=ledger_agent_state.agent
                      AND wait.kind='review' AND wait.deadline>?) THEN 'waiting' ELSE 'idle' END,
                  updated_at=excluded.updated_at",
                &[Text(self.team()), Integer(chat), Integer(inbox), Integer(at), Integer(id), Integer(at)])?;
            self.db.run(c"INSERT INTO records(key,value)
                SELECT 'team-broadcast-seen:' || agent,? FROM team_dispatch WHERE id=?
                ON CONFLICT(key) DO UPDATE SET value=max(json_extract(value,'$'),json_extract(excluded.value,'$'))",
                &[Text(&broadcast.to_string()), Integer(id)])?;
            goals::projected(&self.db, self.team(), self.generation, id)?;
            if let Some(run) = run { trace::finished(&self.db, run, now())?; }
            Ok(())
        })
    }

    fn finish_failed(&self, id: i64, status: &str, reason: &str, run: Option<&trace::Run>)
        -> Result<(), String>
    {
        let at = now();
        self.db.immediate(|| {
            if self.db.integer(GENERATION, &[])?.unwrap_or(0) != self.generation {
                return Err("control_stop".into());
            }
            let agent = self.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')",
                &[Integer(id)])?;
            let session = self.db.text(c"SELECT coalesce((SELECT session_id FROM team_dispatch WHERE id=?),'')",
                &[Integer(id)])?;
            self.db.run(c"UPDATE team_dispatch SET status='finished',
                context=CASE WHEN json_extract(context,'$.goalId') IS NOT NULL
                    THEN json_set(context,'$.goalFailure',?) ELSE context END
                WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                &[Text(reason), Integer(id), Integer(self.generation), Integer(self.owner)])?;
            if self.db.integer(c"SELECT changes()", &[])? != Some(1) {
                return Err("control_stop".into());
            }
            // 已知失败（工具拒绝、超时、轮次上限等）只结束本轮，成员回空闲可继续派活；
            // 「错误」状态留给无法判定、需要人工重启的情况（见 reap 的未知结局分支）。
            self.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at)
                VALUES (?,?,'idle',?) ON CONFLICT(team_id,agent) DO UPDATE SET
                state='idle', updated_at=excluded.updated_at",
                &[Text(self.team()), Text(&agent), Integer(at)])?;
            let detail = match reason {
                "memory_wait_timeout" => "内存不足，模型请求排队超时，未发送。请减少并发后再继续。",
                "http_400" => "供应商拒绝模型请求（HTTP 400），请检查请求格式和历史工具回执。",
                "http_402" => "供应商拒绝请求（HTTP 402 Payment Required），请检查密钥余额或计费状态后重试。",
                "compaction_length" => "上下文压缩失败：摘要达到输出上限，未保存截断的摘要。原历史已保留。",
                "compaction_empty" => "上下文压缩失败：模型未返回摘要正文。原历史已保留。",
                "compaction" => "上下文压缩失败：摘要未正常生成。原历史已保留。",
                _ => reason,
            };
            let summary = format!("{agent} 运行失败：{detail}");
            let indexed = format!("system\n{agent}\n{reason}\n{summary}");
            let payload = json!({"agent":agent, "error":reason, "status":status, "dispatch_id":id,
                "session":session,"generation":self.generation}).to_string();
            self.db.run(c"INSERT INTO stream(team_id,kind,ref_id,source,summary,index_text,payload,at)
                VALUES (?,'system',?,?,?,?,?,?)", &[Text(self.team()), Text(&id.to_string()),
                Text(&agent), Text(&summary), Text(&indexed), Text(&payload), Integer(at)])?;
            self.db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id)
                VALUES (last_insert_rowid(),?,'system',?)", &[Text(&indexed), Text(&id.to_string())])?;
            if let Some(run) = run { trace::failed(&self.db, run, trace::failure_code(reason), at)?; }
            Ok(())
        })
    }

    fn finish_unauthorized(&self, id: i64, run: Option<&trace::Run>) -> Result<(), String> {
        let at = now();
        let agent = self.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')",
            &[Integer(id)])?;
        self.db.immediate(|| {
            if self.db.integer(GENERATION, &[])?.unwrap_or(0) != self.generation {
                return Err("control_stop".into());
            }
            self.db.run(c"UPDATE records SET value=json_set(value,'$.status','error','$.error',?)
                WHERE key=(SELECT 'session:' || session_id FROM team_dispatch WHERE id=? AND generation=?
                    AND status='claimed' AND claimant_pid=? AND json_extract(context,'$.replyMode')='manual_run')",
                &[Text("http_401: provider HTTP 401；响应正文未写入日志"), Integer(id), Integer(self.generation), Integer(self.owner)])?;
            if self.db.integer(c"SELECT changes()", &[])? != Some(1) {
                return Err("control_stop".into());
            }
            self.db.run(c"UPDATE team_dispatch SET status='finished' WHERE id=? AND generation=?
                AND status='claimed' AND claimant_pid=?", &[Integer(id), Integer(self.generation), Integer(self.owner)])?;
            if self.db.integer(c"SELECT changes()", &[])? != Some(1) { return Err("control_stop".into()); }
            self.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at)
                VALUES (?,?,'error',?) ON CONFLICT(team_id,agent) DO UPDATE SET
                state='error', updated_at=excluded.updated_at",
                &[Text(self.team()), Text(&agent), Integer(at)])?;
            if let Some(run) = run { trace::failed(&self.db, run, "provider_error", at)?; }
            Ok(())
        })
    }

    fn refresh(&mut self) -> Result<(), String> {
        if self.approved_config.is_some() && self.operations_pi.is_none() { return Ok(()); }
        let generation = self.db.integer(GENERATION, &[])?.unwrap_or(0);
        self.cancel_stale(generation)?;
        self.recover()
    }

    fn cancel_stale(&mut self, generation: i64) -> Result<(), String> {
        let mut stale = vec![];
        for &id in self.children.keys() {
            if generation != self.generation || self.db.integer(c"SELECT 1 FROM team_dispatch
                WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                &[Integer(id), Integer(generation), Integer(self.owner)])? != Some(1) {
                stale.push(id);
            }
        }
        self.drop_pending(&stale, generation)?;
        let confirmed = self.cancel_workers(&stale)?;
        self.generation = generation;
        if !stale.is_empty() {
            emit(json!({"event":"interrupted","generation":generation,"cancelled":stale,"piConfirmed":confirmed}));
        }
        Ok(())
    }

    fn reap(&mut self) -> Result<bool, String> {
        let mut detached_exits = vec![];
        for (id, child) in &mut self.detached {
            if child.try_wait().map_err(|error| error.to_string())?.is_some()
                && self.receipts.get(id).is_none_or(WorkerReader::drained) { detached_exits.push(*id); }
        }
        for id in &detached_exits {
            self.detached.remove(id);
            if let Some(reader) = self.receipts.remove(id) { let _ = reader.join(); }
            async_tools::worker_exited(&self.db, *id)?;
        }
        let mut exited = vec![];
        let mut resume = vec![];
        for (id, child) in &mut self.children {
            if child.restart_at > Instant::now() { continue; }
            if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
                if !self.receipts.get(id).is_none_or(WorkerReader::drained) { continue; }
                if status.code() == Some(43) && child.checkpoint.is_some() && !child.killed {
                    child.recycled.retain(|at| at.elapsed() < Duration::from_secs(300));
                    if child.recycled.len() >= 3 {
                        child.restart_at = child.recycled[0] + Duration::from_secs(300);
                        eprintln!("worker_recycle_backoff dispatch={id}");
                        continue;
                    }
                    if let Ok(permit) = self.memory.acquire() {
                        resume.push((*id, permit));
                    } else {
                        child.restart_at = Instant::now() + memory::SAMPLE_INTERVAL;
                    }
                    continue;
                }
                exited.push((*id, status.success()));
            }
        }
        for (id, permit) in resume {
            self.flush_transcript(id)?;
            if !matches!(self.receipts.remove(&id).and_then(WorkerReader::join), Some(PiReceipt::Recycled)) {
                exited.push((id, false));
                continue;
            }
            if self.db.integer(GENERATION, &[])?.unwrap_or(0) != self.generation ||
                self.db.integer(c"SELECT 1 FROM team_dispatch WHERE id=? AND generation=? AND claimant_pid=? AND status='claimed'",
                    &[Integer(id),Integer(self.generation),Integer(self.owner)])? != Some(1) {
                self.refresh()?;
                return Ok(true);
            }
            if let Err(error) = self.start_worker(id, permit) {
                eprintln!("worker_resume_failed dispatch={id} error={error}");
                exited.push((id, false));
            }
        }
        for &(id, success) in &exited {
            self.flush_transcript(id)?;
            let killed = self.children.remove(&id).is_some_and(|worker| worker.killed);
            self.memory_waiters.retain(|(owner, _, _)| *owner != id);
            async_tools::worker_exited(&self.db, id)?;
            let foreground: Vec<_> = self.pending.iter().filter(|((dispatch, _), tool)|
                *dispatch == id && tool.job.is_none()).map(|(key, _)| key.clone()).collect();
            for key in foreground {
                if let Some(mut tool) = self.pending.remove(&key) {
                    tool.exec.terminate();
                    if let (Some(run), Some(step)) = (&tool.run, &tool.step) {
                        trace::tool_finished(&self.db, run, step, "bash", Some("unknown_outcome"), now())?;
                    }
                }
            }
            let reader = self.receipts.remove(&id);
            let projected = reader.map(WorkerReader::join);
            let success = success && !matches!(projected, Some(None | Some(PiReceipt::Recycled)));
            let failed = match &projected {
                Some(Some(PiReceipt::Failed {status, reason})) => Some((status.clone(), reason.clone())),
                _ => None,
            };
            let run = self.runs.get(&id).cloned();
            let closed = failed.as_ref().is_some_and(|(_, reason)| reason != "unknown_outcome"
                && (self.side_effects.contains(&id) || matches!(reason.as_str(), "tool_timeout" | "memory_wait_timeout" | "http_400" | "http_402"
                    | "compaction" | "compaction_length" | "compaction_empty")));
            let mut event = json!({"event":if closed || success {"finished"} else {"needs_check"},
                "id":id,"generation":self.generation});
            if closed {
                let (status, reason) = failed.as_ref().expect("closed failure");
                self.finish_failed(id, status, reason, run.as_ref())?;
                event["status"] = json!(status);
                event["error"] = json!(reason);
            } else if success {
                match projected {
                    Some(Some(PiReceipt::Ended(cursors))) => self.finish_projected(id, cursors, run.as_ref())?,
                    Some(Some(PiReceipt::Unauthorized)) => self.finish_unauthorized(id, run.as_ref())?,
                    _ => {
                        self.recovery.finish(self.generation, id, self.owner)?;
                        if let Some(run) = &run { trace::finished(&self.db, run, now())?; }
                    }
                }
            } else {
                // Keep the recovery gate, but distinguish a missing receipt from a reported error.
                let reason = if killed { "worker_memory_limit" } else {
                    needs_check_reason(failed.as_ref().map(|(_, reason)| reason.as_str()))
                };
                event["error"] = json!(reason);
                eprintln!("dispatch_needs_check id={id} reason={reason} generation={}", self.generation);
                let agent = self.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')",
                    &[Integer(id)])?;
                self.db.immediate(|| {
                    if self.db.integer(GENERATION, &[])?.unwrap_or(0) != self.generation {
                        return Err("control_stop".into());
                    }
                    self.db.run(c"UPDATE team_dispatch SET status='needs_check',
                        context=json_set(coalesce(context,'{}'),'$.needsCheckReason',?)
                        WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                        &[Text(reason), Integer(id), Integer(self.generation), Integer(self.owner)])?;
                    if self.db.integer(c"SELECT changes()", &[])? != Some(1) {
                        return Err("control_stop".into());
                    }
                    self.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at)
                        VALUES (?,?,'error',?) ON CONFLICT(team_id,agent) DO UPDATE SET
                        state='error', updated_at=excluded.updated_at",
                        &[Text(self.team()), Text(&agent), Integer(now())])?;
                    if let Some(run) = run.as_ref() {
                        let code = trace::failure_code(reason);
                        if code.starts_with("provider_") || code == "worker_memory_limit" {
                            trace::failed(&self.db, run, code, now())?;
                        } else {
                            trace::cancelled(&self.db, run, "unknown_outcome", now())?;
                        }
                    }
                    Ok(())
                })?;
            }
            self.runs.remove(&id);
            self.side_effects.remove(&id);
            event["at"] = json!(now());
            emit(event);
        }
        Ok(!exited.is_empty() || !detached_exits.is_empty())
    }

    fn flush_transcript(&self, id: i64) -> Result<(), String> {
        if let Some(reader) = self.receipts.get(&id) {
            reader.transcript.flush(&self.db, id, self.generation, self.owner)?;
        }
        Ok(())
    }

    fn stop(&mut self) -> Result<Value, String> {
        let generation = self.generation.checked_add(1)
            .filter(|value| *value <= 9_007_199_254_740_991).ok_or("generation overflow")?;
        self.db.immediate(|| {
            if self.db.integer(GENERATION, &[])?.unwrap_or(0) != self.generation {
                return Err("control_stop".into());
            }
            self.db.run(c"INSERT INTO records(key,value) VALUES('control:run-generation',?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value", &[Text(&generation.to_string())])?;
            self.db.run(c"UPDATE records SET value=json_set(value,'$.status','cancelled')
                WHERE key IN (SELECT 'session:' || session_id FROM team_dispatch WHERE generation<?
                    AND status='claimed' AND json_extract(context,'$.replyMode')='manual_run')",
                &[Integer(generation)])?;
            self.db.run(c"UPDATE team_dispatch SET status='discarded'
                WHERE generation < ? AND status IN ('pending','claimed')", &[Integer(generation)])?;
            goals::pause_all(&self.db)?;
            self.db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=?", &[Text(self.team())])?;
            self.db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=?
                WHERE team_id=? AND state IN ('waiting','running')", &[Integer(now()), Text(self.team())])
        })?;
        self.deadline = None;
        self.memory_blocked = false;
        let cancelled: Vec<_> = self.children.keys().copied().collect();
        self.drop_pending(&cancelled, generation)?;
        self.generation = generation;
        let confirmed = self.cancel_workers(&cancelled)?;
        Ok(json!({"event":"stopped","generation":generation,"cancelled":cancelled,"piConfirmed":confirmed}))
    }

    fn release(&mut self, id: i64) -> Result<(), String> {
        let input = self.children.get_mut(&id).and_then(|child| child.stdin.as_mut())
            .ok_or("no active dispatch")?;
        writeln!(input, "finish").map_err(|error| error.to_string())
    }

    /// 派发被取消时先杀未收尾的命令：命令可能已产生副作用，取消不代表它是纯尝试。
    fn drop_pending(&mut self, ids: &[i64], generation: i64) -> Result<(), String> {
        let changed = generation != self.generation;
        self.memory_waiters.retain(|(id, _, _)| !changed && !ids.contains(id));
        if changed {
            for (id, mut child) in std::mem::take(&mut self.detached) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(reader) = self.receipts.remove(&id) { let _ = reader.join(); }
            }
        }
        let cancelled: Vec<_> = self.pending.keys().filter(|(id, _)| changed || ids.contains(id)).cloned().collect();
        for key in cancelled {
            if let Some(mut tool) = self.pending.remove(&key) {
                tool.exec.terminate();
                if !changed {
                    if let Some(job) = &tool.job {
                        async_tools::complete(&self.db, job, &json!({"ok":false,"error":"interrupted"}))?;
                    }
                }
                if let (Some(run), Some(step)) = (&tool.run, &tool.step) {
                    trace::tool_finished(&self.db, run, step, "bash", Some("control_stop"), now())?;
                }
            }
        }
        if changed { async_tools::interrupt(&self.db, generation, false)?; }
        Ok(())
    }

    fn cancel_workers(&mut self, ids: &[i64]) -> Result<Vec<i64>, String> {
        if self.node.is_some() {
            for id in ids {
                let child = self.children.get_mut(id).expect("selected active worker");
                if let Some(input) = child.stdin.as_mut() {
                    let _ = writeln!(input, "cancel");
                }
            }
        }
        let deadline = Instant::now() + CANCEL_GRACE;
        let mut confirmed = vec![];
        for &id in ids {
            let child = self.children.get_mut(&id).expect("selected active worker");
            let status = loop {
                if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
                    break status;
                }
                if self.node.is_none() || Instant::now() >= deadline {
                    if let Err(error) = child.kill() {
                        if child.try_wait().map_err(|failure| failure.to_string())?.is_none() {
                            return Err(error.to_string());
                        }
                    }
                    break child.wait().map_err(|error| error.to_string())?;
                }
                std::thread::sleep(Duration::from_millis(10));
            };
            self.children.remove(&id);
            if let Some(run) = self.runs.remove(&id) {
                trace::cancelled(&self.db, &run, "user_cancelled", now())?;
            }
            self.side_effects.remove(&id);
            if let Some(reader) = self.receipts.remove(&id) { let _ = reader.join(); }
            async_tools::worker_exited(&self.db, id)?;
            if self.node.is_some() && status.code() == Some(PI_CANCELLED) {
                confirmed.push(id);
            }
        }
        Ok(confirmed)
    }

    fn wait_duration(&self) -> Option<Duration> {
        let deadline = self.deadline.map(|value| Duration::from_millis(value.saturating_sub(now()).max(0) as u64));
        if self.children.is_empty() && self.pending.is_empty() && self.detached.is_empty() { deadline } else {
            Some(deadline.unwrap_or(Duration::MAX).min(Duration::from_millis(10)))
        }
    }
}

fn serve(fixture: PathBuf, worker: PathBuf, node: Option<PathBuf>,
    approval: Option<(&Path, &str, bool)>, operations_pi: Option<operations::PiScope>,
    workspace_read: Option<workspace_read::WorkspaceRoot>, gate: policy::Gate) -> Result<(), String> {
    let canonical = fixture.canonicalize().map_err(|error| error.to_string())?;
    if approval.is_some() && canonical.as_os_str() != fixture.as_os_str() {
        return Err("approved writer path is not canonical".into());
    }
    let fixture = canonical;
    let lock_path = fixture.with_extension("host.lock");
    let _lock = if approval.is_some() { operations::lease(&lock_path)? } else {
        let lock = OpenOptions::new().create(true).truncate(false).write(true)
            .open(lock_path).map_err(|error| error.to_string())?;
        lock.try_lock().map_err(|error| format!("fixture already has a host: {error}"))?;
        lock
    };
    let db = Database::open_existing(&fixture)?;
    // P7：审计流与提示词版本表都是幂等建表，宿主启动时落地一次。
    audit::ensure_schema(&db)?;
    workspace_prompt::ensure_schema(&db)?;
    trace::ensure_schema(&db)?;
    let recovery = if let Some((_, identity, _)) = approval {
        operations::verify(&fixture, identity, &db)?;
        recovery::RecoveryStore::idle_operations(&fixture)?
    } else {
        recovery::open_host_fixture(&fixture, TEAM)?
    };
    let generation = db.integer(GENERATION, &[])?.unwrap_or(0);
    let session = operations_pi.as_ref().map(|scope| scope.session.clone())
        .or_else(|| recovery::saved_id(&fixture).map(str::to_owned)).unwrap_or_else(|| "default".into());
    let (worker_tools, tool_requests) = mpsc::sync_channel(128);
    let mut host = Host { fixture: &fixture, approved_config: approval.map(|grant| grant.0), operations_pi,
        approved_root: approval.is_some_and(|grant| grant.2), session, workspace_read, gate,
        dispatch_worker: &worker,
        node: node.as_deref(), recovery, db, memory: memory::Budget::new(&fixture)?, memory_blocked: false,
        next_memory_sample: Instant::now(),
        monitor: memory::Monitor::default(),
        memory_waiters: Default::default(),
        owner: i64::from(process::id()), generation, deadline: None, children: BTreeMap::new(), detached: BTreeMap::new(),
        side_effects: BTreeSet::new(), runs: BTreeMap::new(),
        receipts: BTreeMap::new(), pending: BTreeMap::new(), worker_tools };
    let (send, receive) = mpsc::sync_channel(32);
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if send.send(line).is_err() { break; }
        }
    });
    // P9：会话配置里的 workspace 是唯一可信来源；宿主自己重做 canonicalize/符号链接校验后
    // 打开根并初始化 `.teamharness/`，不采用调用方传入的 identity。
    match session_config::bind_workspace(&mut host) {
        Ok(Some(info)) => emit(json!({"event":"workspace_bound","session":host.session(),
            "workspace":info["path"],"config_created":info["config_created"],
            "directory_created":info["directory_created"],"prompts":info["prompts"]})),
        Ok(None) => {}
        Err(error) => return Err(error),
    }
    match members::reconcile(&host) {
        Ok(removed) if !removed.is_empty() => emit(json!({"event":"members_reconciled",
            "session":host.session(),"removed":removed})),
        Ok(_) => {}
        Err(error) => emit(json!({"event":"member_reconcile_failed","session":host.session(),"error":error})),
    }
    if let Err(error) = session_config::reconcile(&host.db, host.team(), host.session()) {
        emit(json!({"event":"session_config_invalid","session":host.session(),"error":error}));
    }
    async_tools::interrupt(&host.db, host.generation, true)?;
    settle_known_failures(&host.db, host.team())?;
    if host.operations_pi.is_some() {
        host.db.immediate(|| goals::reconcile_reports(&host.db, host.team(), host.generation, None))?;
        host.deadline = goals::saved_deadline(&host.db)?;
    }
    if approval.is_none() { host.recover()?; }
    emit(json!({"event":"ready","generation":host.generation,"nextDeadline":host.deadline}));
    loop {
        let incoming = match host.wait_duration() {
            Some(delay) => receive.recv_timeout(delay),
            None => receive.recv().map_err(|_| RecvTimeoutError::Disconnected),
        };
        match incoming {
            Ok(line) if line.trim_start().starts_with('{') => control::handle(&mut host, &line)?,
            Ok(_) if approval.is_some() => return Err("operations host requires structured control".into()),
            Ok(line) => match line.split_once(' ').unwrap_or((&line, "")) {
                ("dispatch", prompt) if !prompt.is_empty() => {
                    if let Err(error) = members::reconcile(&host) {
                        emit(json!({"event":"rejected","error":format!("config: {error}")}));
                    } else if let Err(error) = host.dispatch(prompt) {
                        emit(json!({"event":"rejected","error":error}));
                    }
                }
                ("chat", text) => {
                    if let Err(error) = members::reconcile(&host) {
                        emit(json!({"event":"rejected","error":format!("config: {error}")}));
                        continue;
                    }
                    match chat::admit(&host.db, TEAM, host.generation, now(), text, true) {
                        Ok(receipt) => {
                            emit(receipt);
                            host.refresh()?;
                        }
                        Err(error) => emit(json!({"event":"rejected","error":error})),
                    }
                }
                ("release", id) => {
                    let id = id.parse::<i64>().map_err(|error| error.to_string())?;
                    let _ = host.release(id);
                }
                ("late", ticket) => {
                    let (epoch, id) = ticket.split_once(' ').ok_or("expected epoch and id")?;
                    let epoch = epoch.parse::<i64>().map_err(|error| error.to_string())?;
                    let id = id.parse::<i64>().map_err(|error| error.to_string())?;
                    if epoch >= host.generation {
                        return Err("late callback probe requires a previous generation".into());
                    }
                    match host.recovery.finish(epoch, id, host.owner) {
                        Err(error) if error == "control_stop" => emit(json!({"event":"late_rejected","id":id,"error":error})),
                        Err(error) => return Err(error),
                        Ok(()) => return Err("stale completion accepted".into()),
                    }
                }
                ("tool", rest) if approval.is_none() => {
                    let mut parts = rest.splitn(3, ' ');
                    let id = parts.next().and_then(|value| value.parse::<i64>().ok()).filter(|id| *id > 0)
                        .ok_or("expected dispatch id")?;
                    let name = parts.next().filter(|name| !name.is_empty()).ok_or("expected tool name")?;
                    let args: Value = serde_json::from_str(parts.next().unwrap_or("{}"))
                        .map_err(|_| "invalid tool arguments")?;
                    match chat_tools::run(&host, id, name, "fixture-call", &args, 0, false, None) {
                        Ok(chat_tools::Outcome::Done(result)) =>
                            emit(json!({"event":"tool_result","ok":true,"result":result})),
                        Ok(chat_tools::Outcome::Pending(_)) =>
                            emit(json!({"event":"tool_result","ok":false,"error":"tool_failed"})),
                        Err(error) => emit(json!({"event":"tool_result","ok":false,"error":tool_error_code(&error)})),
                    }
                }
                ("stop", "") => emit(host.stop()?),
                ("refresh", "") => host.refresh()?,
                ("quit", "") if host.children.is_empty() && host.pending.is_empty() && host.detached.is_empty() => break,
                _ => emit(json!({"event":"rejected","error":"invalid command or workers still active"})),
            },
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => (),
        }
        for (id, generation, frame) in tool_requests.try_iter().take(32) {
            if let Some(reader) = host.receipts.get(&id) { reader.pending.fetch_sub(1, Ordering::Release); }
            if frame["event"] == "pi_usage" {
                if let Some(tokens) = frame["tokens"].as_i64().filter(|n| (1..=12_000_000).contains(n)) {
                    host.db.run(c"INSERT INTO records(key,value)
                        SELECT 'context-usage:' || agent, ? FROM team_dispatch
                        WHERE id=? AND generation=? AND claimant_pid=? AND status='claimed'
                        AND generation=coalesce((SELECT CAST(value AS INTEGER) FROM records WHERE key='control:run-generation'),0)
                        ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                        &[Text(&tokens.to_string()), Integer(id), Integer(generation), Integer(host.owner)])?;
                }
            } else if frame["event"] == "pi_history" {
                if generation == host.generation && host.children.contains_key(&id) {
                    context_history::append(&host, id, &frame)?;
                    host.children.get_mut(&id).unwrap().committed_revision = frame["revision"].as_i64()
                        .and_then(|revision| revision.checked_add(1));
                }
            } else if frame["event"] == "pi_recycle" {
                if generation == host.generation { host.recycle(id, &frame)?; }
            } else if frame["event"] == "pi_resources" {
                if generation == host.generation && let Some(worker) = host.children.get_mut(&id) {
                    worker.resources = Some(json!({"rss":frame["rss"].as_u64(),"heapUsed":frame["heapUsed"].as_u64(),
                        "heapLimit":frame["heapLimit"].as_u64(),"external":frame["external"].as_u64(),
                        "arrayBuffers":frame["arrayBuffers"].as_u64(),"phase":frame["phase"].as_str().filter(|value|
                            matches!(*value,"startup"|"admission"|"streaming"|"tool"|"checkpoint"))}));
                }
            } else if frame["event"] == "pi_local_tool" {
                if generation != host.generation || !host.children.contains_key(&id) { continue; }
                let Some(run) = host.runs.get(&id) else { continue; };
                let Some(name) = frame["name"].as_str().filter(|name| trace::identifier(name)) else { continue; };
                let failure = match frame.get("failure") {
                    Some(Value::Null) => None,
                    Some(Value::String(code)) if matches!(code.as_str(),
                        "invalid_tool_arguments" | "unknown_outcome" | "tool_timeout" | "memory_limit" | "exec_failed" |
                        "bash_memory_limit" | "disk_pressure" | "edit_mismatch" | "tool_error") => Some(code.as_str()),
                    _ => continue,
                };
                let at = now();
                host.db.immediate(|| {
                    let step = trace::tool_started(&host.db, run, name, at)?;
                    trace::tool_finished(&host.db, run, &step, name, failure, at)
                })?;
            } else if frame["event"] == "prompt_request" {
                host.worker_prompt(id, generation, &frame)?;
            } else if frame["event"] == "goal_admit" {
                if host.generation == generation && host.children.contains_key(&id) {
                    let admitted = goals::admit_model(&host.db,id,now())?;
                    host.reply_tool(id,json!({"event":"tool_result","call_id":frame["call_id"],"ok":admitted}));
                }
            } else if frame["event"] == "memory_wait" {
                if host.generation == generation && host.children.contains_key(&id)
                    && let Some(call_id) = frame["call_id"].as_str().filter(|value| value.len() <= 128) {
                    if !host.memory_waiters.is_empty() || host.memory.blocked() {
                        host.memory_waiters.push_back((id, call_id.to_owned(), Instant::now()));
                    } else {
                        host.reply_tool(id, json!({"event":"tool_result","call_id":call_id,"ok":true}));
                    }
                }
            } else if frame["event"] == "async_tool_local" {
                host.worker_async_local(id, generation, &frame)?;
            } else if frame["event"] == "async_tool_begin" {
                if host.generation == generation {
                    if let (Some(call_id), Some(job), Some(name)) =
                        (frame["call_id"].as_str(), frame["job"].as_str(), frame["name"].as_str()) {
                        let admitted = async_tools::capacity(&host.db)? &&
                            async_tools::admit(&host, id, job, name).unwrap_or(false);
                        host.reply_tool(id, json!({"event":"tool_result","call_id":call_id,"ok":admitted}));
                    }
                }
            } else if frame["event"] == "async_tool_ack" {
                if host.generation == generation { async_tools::acknowledge(&host, id, &frame["jobs"])?; }
            } else if frame["event"] == "pi_detach" {
                host.detach_worker(id, generation, &frame)?;
            } else {
                host.worker_tool(id, generation, frame)?;
            }
        }
        for &id in host.children.keys() { host.flush_transcript(id)?; }
        host.poll_pending()?;
        if host.reap()? || host.deadline.is_some_and(|deadline| now() >= deadline) {
            host.recover()?;
        }
    }
    Ok(())
}

fn main() -> ExitCode {
    #[cfg(unix)]
    if unsafe { libc::setrlimit(libc::RLIMIT_CORE, &libc::rlimit { rlim_cur: 0, rlim_max: 0 }) } != 0 {
        eprintln!("cannot disable core dumps: {}", std::io::Error::last_os_error());
        return ExitCode::FAILURE;
    }
    let mut args: Vec<_> = env::args_os().skip(1).collect();
    // P7：full-access 操作员闸门。参数优先，环境变量兜底；解析后从参数里摘掉，
    // 既有位置参数形态不受影响。
    let gate = policy::Gate::from_environment(args.iter().filter_map(|argument| argument.to_str()));
    args.retain(|argument| argument.to_str() != Some(policy::FULL_ACCESS_FLAG));
    if args == ["--fixture-worker"] {
        let mut line = String::new();
        return if io::stdin().read_line(&mut line).is_ok() && line.trim_end() == "finish" {
            ExitCode::SUCCESS
        } else {
            ExitCode::FAILURE
        };
    }
    let result = match args.as_slice() {
        [fixture, worker] => serve(fixture.into(), worker.into(), None, None, None, None, gate),
        [fixture, worker, flag, node] if flag == "--pi-node" => {
            serve(fixture.into(), worker.into(), Some(node.into()), None, None, None, gate)
        }
        [fixture, worker, root_flag, root, identity_flag, identity]
            if root_flag == "--workspace-root" && identity_flag == "--workspace-root-identity" =>
        {
            workspace_read::WorkspaceRoot::open(Path::new(root), identity.to_str().unwrap_or(""))
                .and_then(|workspace| serve(fixture.into(), worker.into(), None, None, None, Some(workspace), gate))
        }
        [fixture, worker, flag, node, root_flag, root, identity_flag, identity]
            if flag == "--pi-node" && root_flag == "--workspace-root"
                && identity_flag == "--workspace-root-identity" =>
        {
            workspace_read::WorkspaceRoot::open(Path::new(root), identity.to_str().unwrap_or(""))
                .and_then(|workspace| serve(fixture.into(), worker.into(), Some(node.into()),
                    None, None, Some(workspace), gate))
        }
        [fixture, worker, flag, config, identity, kind] if flag == "--approved-operations"
            && (kind == "root" || kind == "saved") =>
        {
            serve(fixture.into(), worker.into(), None,
                Some((Path::new(config), identity.to_str().unwrap_or(""), kind == "root")), None, None, gate)
        }
        [fixture, worker, flag, config, identity, kind, pi, node, session, root, root_identity]
            if flag == "--approved-operations" && pi == "--pi-node"
                && ((kind == "root" && session == "default") || (kind == "saved" && session != "default")) =>
        {
            let _ = (config, identity, kind, pi, node, session, root, root_identity);
            Err("approved operations host requires --workspace-root and --workspace-root-identity".into())
        }
        [fixture, worker, flag, config, identity, kind, pi, node, session, root, root_identity,
            workspace_flag, workspace, workspace_identity_flag, workspace_identity]
            if flag == "--approved-operations" && pi == "--pi-node"
                && ((kind == "root" && session == "default") || (kind == "saved" && session != "default"))
                && workspace_flag == "--workspace-root" && workspace_identity_flag == "--workspace-root-identity" =>
        {
            let config = Path::new(config);
            let identity = identity.to_str().unwrap_or("");
            workspace_read::WorkspaceRoot::open(Path::new(workspace),
                workspace_identity.to_str().unwrap_or("")).and_then(|workspace_read| {
                operations::PiScope::new(Path::new(fixture), config, identity, session.to_str().unwrap_or(""),
                    Path::new(root), root_identity.to_str().unwrap_or("")).and_then(|scope| {
                    serve(fixture.into(), worker.into(), Some(node.into()), Some((config, identity, kind == "root")),
                        Some(scope), Some(workspace_read), gate)
                })
            })
        }
        _ => Err("expected tagged fixture database and G49 binary, optionally --pi-node NODE".into()),
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => { eprintln!("{error}"); ExitCode::FAILURE }
    }
}
