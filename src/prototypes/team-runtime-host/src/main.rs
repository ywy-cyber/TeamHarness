mod audit;
mod platform;
#[cfg(windows)]
mod windows_workspace;
mod chat;
mod chat_tools;
mod control;
mod context_ops;
mod credentials;
mod full_access;
mod operations;
mod manual_run;
mod members;
mod new_task;
mod goals;
mod permission;
mod reception;
mod workspace_read;
mod workspace_write;
mod workspace_setup;
mod workspace_prompt;
mod session_config;
mod trace;

enum PiReceipt {
    Ended([i64; 3]),
    Unauthorized,
    /// Worker 自述的已知失败（`pi_outcome` status/reason）。是否收尾取决于该派发是否
    /// 已经产生宿主可见的副作用；有副作用的已知失败必须落错误并结束派发，不能留
    /// `needs_check` 卡死同一 Agent 的后续消息。
    Failed { status: String, reason: String },
}
#[path = "../../sqlite-manual-dispatch/src/claim.rs"]
mod manual_claim;
#[path = "../../sqlite-event-review/src/transaction.rs"]
mod event_review;
use teamharness_sqlite_new_task::sqlite;

#[allow(dead_code)]
mod manual {
    include!("../../team-runtime-candidate/src/main.rs");

    pub fn dispatch(file: &Path, worker: &Path, now: u64, prompt: &str) -> Result<(i64, i64), String> {
        let claim = Candidate::reopen(file, worker, now)?.run(prompt)?;
        Ok((claim.id, claim.generation))
    }
}

#[allow(dead_code)]
mod recovery {
    include!("../../team-runtime-recovery/src/lib.rs");

    pub(super) fn saved_id(file: &Path) -> Option<&str> {
        let directory = file.parent()?;
        if directory.extension()?.to_str()? != "conversations"
            || directory.parent()?.extension()?.to_str()? != "r5-runtime"
            || file.extension()?.to_str()? != "sqlite" {
            return None;
        }
        let id = file.file_stem()?.to_str()?;
        (id.len() == 36 && id.bytes().enumerate().all(|(index, byte)| {
            if [8, 13, 18, 23].contains(&index) { byte == b'-' }
            else { byte.is_ascii_hexdigit() }
        })).then_some(id)
    }

    pub fn open_host_fixture(file: &Path, team: &str) -> Result<RecoveryStore, String> {
        let saved = saved_id(file);
        if !file.is_file() || (saved.is_none() && !file.file_name().and_then(|name| name.to_str())
            .is_some_and(|name| name.ends_with(".manual-dispatch-fixture.sqlite"))) {
            return Err("expected synthetic manual-dispatch fixture".into());
        }
        let db = Database::open_existing(file)?;
        if let Some(id) = saved {
            let authorized = db.integer(c"SELECT 1 FROM records
                WHERE key='fixture:r5-runtime-conversation' AND json_extract(value,'$')=?
                AND EXISTS(SELECT 1 FROM records WHERE key='fixture:r5-runtime-writer' AND value='true')
                AND NOT EXISTS(SELECT 1 FROM records WHERE key='fixture:r5-sealed')", &[Text(id)])?;
            if authorized != Some(1) {
                return Err("saved fixture writer or identity marker mismatch".into());
            }
        }
        if db.integer(MARKER, &[Text(team)])? != Some(1) {
            return Err("fixture team marker mismatch".into());
        }
        Ok(RecoveryStore { db, team: team.into(), require_fixture: true })
    }

    impl RecoveryStore {
        pub fn idle_operations(file: &Path) -> Result<Self, String> {
            Ok(Self { db: Database::open_existing(file)?, team: super::operations::TEAM.into(), require_fixture: false })
        }
    }
}

use serde_json::{Value, json};
use sqlite::{Database, Value::{Integer, Text}};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs::OpenOptions,
    io::{self, BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{self, Child, Command, ExitCode, Stdio},
    sync::mpsc::{self, RecvTimeoutError},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use recovery::RecoveryStore;
use teamharness_permission_policy as policy;

const TEAM: &str = "fixture";
const PI_CANCELLED: i32 = 42;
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
    const KNOWN: [&str; 24] = ["arguments", "message", "handoff", "targets", "tool_permission",
        "prompt_target_missing", "audit", "greeting_reply_required", "control_stop", "permission",
        "evidence", "self_review", "runtime_busy",
        "review_pending", "review", "event", "not_found", "path", "output_limit", "not_text",
        "exec_denied", "exec_failed", "tool_timeout", "edit_mismatch"];
    KNOWN.iter().copied().find(|code| *code == error).unwrap_or("tool_failed")
}

/// 宿主可见的副作用工具：成功调用后，本次派发不再是"未产生任何状态"的纯尝试。
fn side_effect_tool(name: &str) -> bool {
    matches!(name, "write" | "edit" | "exec" | "update_workspace_prompt" | "self_review" |
        "broadcast_to_team" | "handoff" | "send_message_to_team_member" | "reply_message" |
        "team_task" | "team_event" | "satisfy_item" | "review_item")
}

fn now() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).expect("wall clock after Unix epoch").as_millis() as i64
}

fn emit(message: Value) {
    println!("{message}");
}

/// 已启动、等待收尾的 `exec`：连同轨迹步骤一起挂起，退出或超时后统一回执。
struct PendingTool {
    exec: chat_tools::PendingExec,
    run: Option<trace::Run>,
    step: Option<String>,
    call_id: String,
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
    children: BTreeMap<i64, Child>,
    side_effects: BTreeSet<i64>,
    runs: BTreeMap<i64, trace::Run>,
    receipts: BTreeMap<i64, std::thread::JoinHandle<Option<PiReceipt>>>,
    pending: BTreeMap<i64, PendingTool>,
    worker_tools: mpsc::SyncSender<(i64, i64, Value)>,
}

impl Drop for Host<'_> {
    fn drop(&mut self) {
        for tool in self.pending.values_mut() {
            let _ = tool.exec.child.kill();
            let _ = tool.exec.child.wait();
        }
        for child in self.children.values_mut() {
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
            skills::load(&config, &version, &settings, request.as_str()?).map(Value::String)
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
            match session_config::workspace_prompt(self, &agent) {
                Ok(Some(prompt)) => json!({"event":"prompt_prefix","call_id":call_id,"ok":true,
                    "workspace":{"filename":prompt.filename,"text":prompt.text}}),
                Ok(None) => json!({"event":"prompt_prefix","call_id":call_id,"ok":true,"workspace":null}),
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

    fn start_worker(&mut self, id: i64) -> Result<(), String> {
        let agent = self.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')", &[Integer(id)])?;
        let granted = serde_json::to_string(&permission::grants(self, &agent)?)
            .map_err(|error| error.to_string())?;
        let mut command = if let Some(node) = self.node {
            let mut command = Command::new(node);
            command.arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("pi-worker.mjs"))
                .arg(id.to_string()).arg(self.generation.to_string()).arg(self.fixture)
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
        let mut child = command.stdin(Stdio::piped()).spawn()
            .map_err(|error| error.to_string())?;
        if let Some(stdout) = child.stdout.take() {
            let generation = self.generation;
            let tools = self.worker_tools.clone();
            self.receipts.insert(id, std::thread::spawn(move || {
                let mut receipt = None;
                let mut tool_started = false;
                for line in BufReader::new(stdout).lines() {
                    let line = line.ok()?;
                    let frame: Value = serde_json::from_str(&line).ok()?;
                    if frame["id"] != id || frame["generation"] != generation { return None; }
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
                        if tools.try_send((id, generation, frame)).is_err() { return None; }
                    } else if frame["event"] == "prompt_request" {
                        if receipt.is_some() { return None; }
                        if tools.try_send((id, generation, frame)).is_err() { return None; }
                    } else if frame["event"] == "pi_outcome" {
                        if receipt.is_none() {
                            let status = frame["status"].as_str().unwrap_or("error");
                            if status != "ended" {
                                receipt = Some(PiReceipt::Failed {
                                    status: status.to_owned(),
                                    reason: frame["reason"].as_str().unwrap_or("pi_failed").to_owned(),
                                });
                            }
                        }
                        emit(frame);
                    } else {
                        emit(frame);
                    }
                }
                receipt
            }));
        }
        let pid = child.id();
        // 先登记子进程再写轨迹：轨迹失败时 `drop` 仍能杀掉已启动的 worker。
        self.children.insert(id, child);
        let run = trace::begin(&self.db, id, &agent, now())?;
        // worker 已启动、尚未读回执：先把生命周期落到 state，避免整段运行期间前端显示 idle。
        self.set_agent_state(&agent, "running")?;
        self.runs.insert(id, run);
        emit(json!({"event":"started","id":id,"pid":pid,"generation":self.generation,"at":now()}));
        Ok(())
    }

    fn worker_tool(&mut self, id: i64, generation: i64, frame: Value) -> Result<(), String> {
        if self.generation != generation || !self.children.contains_key(&id) { return Ok(()); }
        let (Some(name), Some(call_id), Some(observed)) = (frame["name"].as_str(), frame["call_id"].as_str(),
            frame["observed_broadcast_seq"].as_i64()) else { return Ok(()); };
        let run = self.runs.get(&id).cloned();
        let step = match &run {
            Some(run) => Some(trace::tool_started(&self.db, run, name, now())?),
            None => None,
        };
        let outcome = if name == "exec" && self.pending.contains_key(&id) {
            Err("runtime_busy".into())
        } else {
            chat_tools::run(self, id, name, call_id, &frame["args"], observed, true)
        };
        let (reply, failure) = match outcome {
            Ok(chat_tools::Outcome::Done(result)) =>
                (json!({"event":"tool_result","call_id":call_id,"ok":true,"result":result}), None),
            Err(error) => (json!({"event":"tool_result","call_id":call_id,"ok":false,
                "error":tool_error_code(&error)}), Some(trace::tool_failure_code(&error))),
            Ok(chat_tools::Outcome::Pending(exec)) => {
                // 已启动的命令挂了槽位，主循环每轮轮询；期间仍能服务其他 worker。
                self.side_effects.insert(id);
                self.pending.insert(id, PendingTool {exec, run, step, call_id: call_id.to_owned()});
                return Ok(());
            }
        };
        if let (Some(run), Some(step)) = (&run, step) {
            trace::tool_finished(&self.db, run, &step, failure, now())?;
        }
        if reply["ok"] == true && side_effect_tool(name) {
            self.side_effects.insert(id);
        }
        if let Some(input) = self.children.get_mut(&id).and_then(|child| child.stdin.as_mut()) {
            let _ = writeln!(input, "{reply}");
        }
        if reply["ok"] == true && matches!(name, "send_message_to_team_member" | "reply_message" | "satisfy_item" | "review_item") {
            self.refresh()?;
        }
        Ok(())
    }

    /// 主循环轮询已启动的 `exec`；完成后照常回执、审计与刷新，不让慢命令阻塞其他成员。
    fn poll_pending(&mut self) -> Result<bool, String> {
        let ready: Vec<i64> = self.pending.iter_mut().filter_map(|(id, tool)| {
            tool.exec.ready().then_some(*id)
        }).collect();
        for id in &ready {
            let Some(tool) = self.pending.remove(id) else { continue };
            let name = "exec";
            let PendingTool {exec, run, step, call_id} = tool;
            let result = chat_tools::exec_finish(self, exec);
            let (reply, failure) = match result {
                Ok(value) => (json!({"event":"tool_result","call_id":call_id,"ok":true,"result":value}), None),
                Err(error) => (json!({"event":"tool_result","call_id":call_id,"ok":false,
                    "error":tool_error_code(&error)}), Some(trace::tool_failure_code(&error))),
            };
            if let (Some(run), Some(step)) = (&run, step) {
                trace::tool_finished(&self.db, run, &step, failure, now())?;
            }
            if reply["ok"] == true && side_effect_tool(name) { self.side_effects.insert(*id); }
            if let Some(input) = self.children.get_mut(id).and_then(|child| child.stdin.as_mut()) {
                let _ = writeln!(input, "{reply}");
            }
        }
        Ok(!ready.is_empty())
    }

    fn recover(&mut self) -> Result<(), String> {
        goals::tick(&self.db, self.team(), self.generation)?;
        let concurrency = permission::concurrency(&self.db)?;
        let result = self.recovery.recover_with_limit(self.generation, now(), self.owner, alive,
            |_| true, concurrency as usize)?;
        self.deadline = result.next_deadline;
        for id in result.claimed {
            self.start_worker(id)?;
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
        let (id, generation) = manual::dispatch(self.fixture, self.dispatch_worker, now() as u64, prompt)?;
        self.db.immediate(|| {
            if generation != self.generation || self.db.integer(GENERATION, &[])?.unwrap_or(0) != generation {
                return Err("control_stop".into());
            }
            self.db.run(c"UPDATE team_dispatch SET claimant_pid=? WHERE id=? AND generation=? AND status='claimed'",
                &[Integer(self.owner), Integer(id), Integer(generation)])?;
            if self.db.integer(c"SELECT changes()", &[])? != Some(1) { return Err("control_stop".into()); }
            Ok(())
        })?;
        self.start_worker(id)
    }

    fn run_preflight(&self, agent: &str, value: &str, task: &Value) -> Result<Value, String> {
        let node = self.node.ok_or("missing Pi executable")?;
        let mut command = Command::new(node);
        command.arg(Path::new(env!("CARGO_MANIFEST_DIR")).join("run-preflight.mjs"))
            .arg(self.fixture).arg(agent).arg(value).arg(task.to_string());
        if let Some(scope) = &self.operations_pi {
            command.arg(scope.identity.to_string()).arg(&scope.config);
        }
        credentials::apply(&mut command, self.operations_pi.as_ref().map(|scope| scope.config.as_path()));
        let result = command.output().map_err(|_| "manual run preflight unavailable")?;
        if !result.status.success() { return Err("manual run preflight unavailable".into()); }
        serde_json::from_slice(&result.stdout).map_err(|_| "invalid manual run preflight".into())
    }

    fn command_eligibility(&self, members: &[String]) -> Result<(&'static str, Vec<String>), String> {
        if self.operations_pi.is_none() {
            return Ok(if self.node.is_some() { ("ready", members.to_vec()) } else { ("offline", vec![]) });
        }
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
            if let Err(error) = self.start_worker(id) {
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
            goals::projected(&self.db, self.team(), self.generation, id)?;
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
            if let Some(run) = run { trace::finished(&self.db, run, now())?; }
            Ok(())
        })
    }

    /// 有副作用的已知失败：派发收尾，写一条可查询的系统错误（含 worker 自述的码）。
    /// 不再保留 needs_check——副作用已由宿主记录，重放与否不应靠猜。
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
            self.db.run(c"UPDATE team_dispatch SET status='finished'
                WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                &[Integer(id), Integer(self.generation), Integer(self.owner)])?;
            if self.db.integer(c"SELECT changes()", &[])? != Some(1) {
                return Err("control_stop".into());
            }
            // 已知失败（工具拒绝、超时、轮次上限等）只结束本轮，成员回空闲可继续派活；
            // 「错误」状态留给无法判定、需要人工重启的情况（见 reap 的未知结局分支）。
            self.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at)
                VALUES (?,?,'idle',?) ON CONFLICT(team_id,agent) DO UPDATE SET
                state='idle', updated_at=excluded.updated_at",
                &[Text(self.team()), Text(&agent), Integer(at)])?;
            let summary = format!("{agent} 运行失败：{reason}");
            let indexed = format!("system\n{agent}\n{reason}\n{summary}");
            let payload = json!({"agent":agent, "error":reason, "status":status, "dispatch_id":id,
                "session":session}).to_string();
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
        let mut stale = vec![];
        for &id in self.children.keys() {
            if generation != self.generation || self.db.integer(c"SELECT 1 FROM team_dispatch
                WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                &[Integer(id), Integer(generation), Integer(self.owner)])? != Some(1) {
                stale.push(id);
            }
        }
        self.drop_pending(&stale)?;
        let confirmed = self.cancel_workers(&stale)?;
        self.generation = generation;
        if !stale.is_empty() {
            emit(json!({"event":"interrupted","generation":generation,"cancelled":stale,"piConfirmed":confirmed}));
        }
        self.recover()
    }

    fn reap(&mut self) -> Result<bool, String> {
        let mut exited = vec![];
        for (id, child) in &mut self.children {
            if let Some(status) = child.try_wait().map_err(|error| error.to_string())? {
                exited.push((*id, status.success()));
            }
        }
        for &(id, success) in &exited {
            self.children.remove(&id);
            if let Some(mut tool) = self.pending.remove(&id) {
                let _ = tool.exec.child.kill();
                let _ = tool.exec.child.wait();
            }
            let reader = self.receipts.remove(&id);
            let projected = reader.map(|reader| reader.join().ok().flatten());
            let success = success && !matches!(projected, Some(None));
            let failed = match &projected {
                Some(Some(PiReceipt::Failed {status, reason})) => Some((status.clone(), reason.clone())),
                _ => None,
            };
            // 只有"有宿主可见副作用"的已知失败才收尾；纯尝试失败仍留给人工核对。
            let run = self.runs.get(&id).cloned();
            let closed = failed.as_ref().is_some_and(|(_, reason)| reason != "unknown_outcome"
                && (self.side_effects.contains(&id) || reason == "tool_timeout"));
            if closed {
                let (status, reason) = failed.as_ref().expect("closed failure");
                self.finish_failed(id, status, reason, run.as_ref())?;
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
                let agent = self.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')",
                    &[Integer(id)])?;
                self.db.immediate(|| {
                    if self.db.integer(GENERATION, &[])?.unwrap_or(0) != self.generation {
                        return Err("control_stop".into());
                    }
                    self.db.run(c"UPDATE team_dispatch SET status='needs_check'
                        WHERE id=? AND generation=? AND status='claimed' AND claimant_pid=?",
                        &[Integer(id), Integer(self.generation), Integer(self.owner)])?;
                    if self.db.integer(c"SELECT changes()", &[])? != Some(1) {
                        return Err("control_stop".into());
                    }
                    self.db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at)
                        VALUES (?,?,'error',?) ON CONFLICT(team_id,agent) DO UPDATE SET
                        state='error', updated_at=excluded.updated_at",
                        &[Text(self.team()), Text(&agent), Integer(now())])?;
                    if let Some(run) = run.as_ref() {
                        trace::cancelled(&self.db, run, "unknown_outcome", now())?;
                    }
                    Ok(())
                })?;
            }
            self.runs.remove(&id);
            self.side_effects.remove(&id);
            let mut event = json!({"event":if closed || success {"finished"} else {"needs_check"},"id":id});
            if closed {
                let (status, reason) = failed.as_ref().expect("closed failure");
                event["status"] = json!(status);
                event["error"] = json!(reason);
            }
            emit(event);
        }
        Ok(!exited.is_empty())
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
        self.generation = generation;
        self.deadline = None;
        let cancelled: Vec<_> = self.children.keys().copied().collect();
        self.drop_pending(&cancelled)?;
        let confirmed = self.cancel_workers(&cancelled)?;
        Ok(json!({"event":"stopped","generation":generation,"cancelled":cancelled,"piConfirmed":confirmed}))
    }

    fn release(&mut self, id: i64) -> Result<(), String> {
        let input = self.children.get_mut(&id).and_then(|child| child.stdin.as_mut())
            .ok_or("no active dispatch")?;
        writeln!(input, "finish").map_err(|error| error.to_string())
    }

    /// 派发被取消时先杀未收尾的命令：命令可能已产生副作用，取消不代表它是纯尝试。
    fn drop_pending(&mut self, ids: &[i64]) -> Result<(), String> {
        for id in ids {
            if let Some(mut tool) = self.pending.remove(id) {
                let _ = tool.exec.child.kill();
                let _ = tool.exec.child.wait();
            }
        }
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
            if self.node.is_some() && status.code() == Some(PI_CANCELLED) {
                confirmed.push(id);
            }
        }
        Ok(confirmed)
    }

    fn wait_duration(&self) -> Option<Duration> {
        let deadline = self.deadline.map(|value| Duration::from_millis(value.saturating_sub(now()).max(0) as u64));
        if self.children.is_empty() { deadline } else {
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
        node: node.as_deref(), recovery, db,
        owner: i64::from(process::id()), generation, deadline: None, children: BTreeMap::new(),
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
                    match chat::admit(&host.db, TEAM, host.generation, now(), text) {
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
                    match chat_tools::run(&host, id, name, "fixture-call", &args, 0, false) {
                        Ok(chat_tools::Outcome::Done(result)) =>
                            emit(json!({"event":"tool_result","ok":true,"result":result})),
                        Ok(chat_tools::Outcome::Pending(_)) =>
                            emit(json!({"event":"tool_result","ok":false,"error":"tool_failed"})),
                        Err(error) => emit(json!({"event":"tool_result","ok":false,"error":tool_error_code(&error)})),
                    }
                }
                ("stop", "") => emit(host.stop()?),
                ("refresh", "") => host.refresh()?,
                ("quit", "") if host.children.is_empty() && host.pending.is_empty() => break,
                _ => emit(json!({"event":"rejected","error":"invalid command or workers still active"})),
            },
            Err(RecvTimeoutError::Disconnected) => break,
            Err(RecvTimeoutError::Timeout) => (),
        }
        for (id, generation, frame) in tool_requests.try_iter().take(32) {
            if frame["event"] == "prompt_request" {
                host.worker_prompt(id, generation, &frame)?;
            } else {
                host.worker_tool(id, generation, frame)?;
            }
        }
        host.poll_pending()?;
        if host.reap()? || host.deadline.is_some_and(|deadline| now() >= deadline) {
            host.recover()?;
        }
    }
    Ok(())
}

fn main() -> ExitCode {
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
