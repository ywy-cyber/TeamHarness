use super::{Reply, read_json, sqlite::Database, storage};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

fn rows(db: &Database, relation: &str, fields: &str, json_fields: &[&str], order: &str) -> Result<Vec<Value>, (&'static str, String)> {
    let fields = fields.split_whitespace().map(|field| {
        if json_fields.contains(&field) {
            let fallback = if field == "payload" { "{}" } else { "[]" };
            format!("'{field}', json(CASE WHEN json_valid({field}) THEN {field} ELSE '{fallback}' END)")
        } else {
            format!("'{field}', {field}")
        }
    }).collect::<Vec<_>>().join(", ");
    read_json(db, &format!("SELECT json_object({fields}) FROM {relation} {order}"))
}

pub fn roster_team(db: &Database, runtime: bool) -> Result<&'static str, (&'static str, String)> {
    if runtime && !read_json(db, "SELECT json(1) FROM ledger_roster WHERE team_id='fixture' LIMIT 1")?.is_empty() {
        return Ok("fixture");
    }
    Ok("default")
}

pub fn read(db: &Database, runtime: Option<(u32, bool)>) -> Reply {
    let team = roster_team(db, runtime.is_some())?;
    let ready = runtime.is_some_and(|(_, pi)| pi);
    let status = if ready { "ready" } else { "offline" };
    let participants = read_json(db, &format!("SELECT json_quote(agent) FROM ledger_roster WHERE team_id='{team}' AND active=1 ORDER BY agent"))?;
    // Web 读投影，与 Node `ledger.listMessages({limit:200})` 同口径：最近 200 条全量返回，
    // 不按 kind 过滤。前端 `work-trace.tsx` 的「点对点」面板正是从 `state.messages` 筛
    // `direct`/`reply`/`handoff`；滤掉它们后，历史点对点消息会从界面上消失（P8 影子 33 vs 50）。
    // 注意：本投影面向人看的 Web 层，不是 Agent 上下文。私信可见性（收件人边界、发送者
    // 排除、正文不写入共享 FTS 检索）由 team-runtime-host 的 `direct_tools.rs`/`chat_tools.rs`
    // 与 `appendMessage` 的 indexText 规则原样负责，**不得**把本投影复用为 Agent 视野。
    let messages = rows(db, "(SELECT * FROM ledger_message ORDER BY seq DESC LIMIT 200)",
        "seq id team_id kind source targets task_id event_id reply_to points body created_at external_id",
        &["targets", "points"], "ORDER BY seq")?;
    let stream = rows(db, "(SELECT * FROM stream ORDER BY seq DESC LIMIT 200)",
        "seq team_id kind ref_id task_id event_id source summary index_text payload at",
        &["payload"], "ORDER BY seq")?;
    let tasks = rows(db, "ledger_task",
        "id team_id title goal acceptance status owner participants priority revision created_by created_at closed_at close_evidence",
        &["participants"], "ORDER BY created_at DESC")?;
    let events = rows(db, "ledger_event",
        "id team_id task_id kind parent_event_id title spec status assignee revision created_by created_at closed_at close_evidence",
        &["assignee"], "ORDER BY created_at DESC")?;
    let reviews = rows(db, "ledger_review",
        "id team_id event_id requester reviewer evidence verdict note created_at decided_at",
        &[], "ORDER BY created_at DESC")?;
    let queued = read_json(db, "SELECT json_array(agent,json(context)) FROM team_dispatch
        WHERE status='pending' AND generation=coalesce((SELECT json_extract(value,'$') FROM records
        WHERE key='control:run-generation'),0) ORDER BY id")?;
    let needs_check = read_json(db, "SELECT json_object('id',id,'generation',generation,'agent',agent,
        'context',json(context),'session_id',session_id) FROM team_dispatch WHERE status='needs_check' ORDER BY id")?;
    let running = match runtime {
        Some((pid, _)) => read_json(db, &format!("SELECT json_quote(agent) FROM team_dispatch
            WHERE status='claimed' AND claimant_pid={pid} AND generation=coalesce(
            (SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'),0) ORDER BY id"))?,
        None => Vec::new(),
    };
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_err(storage)?.as_millis();
    let agents = read_json(db, &format!("SELECT json_object('team_id',r.team_id,'agent',r.agent,
        'chat_cursor',coalesce(s.chat_cursor,0),'inbox_cursor',coalesce(s.inbox_cursor,0),
        'state',CASE WHEN s.state='waiting' AND (w.kind IS NULL OR w.kind!='review' OR w.deadline<={now})
            THEN 'idle' ELSE coalesce(s.state,'idle') END,
        'blocked',json(CASE WHEN EXISTS(SELECT 1 FROM records WHERE key='agent-reception:'||r.agent
            AND json_extract(value,'$.blocked')=1) THEN 'true' ELSE 'false' END),
        'updated_at',CASE WHEN s.state='waiting' AND (w.kind IS NULL OR w.kind!='review' OR w.deadline<={now})
            THEN {now} ELSE coalesce(s.updated_at,0) END,
        'wait',CASE WHEN w.kind='review' AND w.deadline>{now}
            THEN json_object('kind',w.kind,'ref_id',w.ref_id,'deadline',w.deadline) END,
        'can_run',json('{ready}'),'run_status','{status}')
        FROM ledger_roster r LEFT JOIN ledger_agent_state s ON s.team_id=r.team_id AND s.agent=r.agent
        LEFT JOIN ledger_agent_wait w ON w.team_id=r.team_id AND w.agent=r.agent
        WHERE r.team_id='{team}' AND r.active=1 ORDER BY r.agent"))?;
    Ok(json!({"participants":participants,"can_run":ready,"run_status":status,"running":running,
        "goals":read_json(db, "SELECT json_remove(value,'$.generation','$.dispatch','$.reports') FROM records WHERE key GLOB 'goal:G-*' ORDER BY key DESC")?,
        "queued":queued,"dispatch_needs_check":needs_check,"tasks":tasks,"events":events,"stream":stream,
        "messages":messages,"reviews":reviews,"agents":agents}))
}
