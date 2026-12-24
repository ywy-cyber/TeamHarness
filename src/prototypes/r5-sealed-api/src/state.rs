use super::{Reply, read_json, sqlite::Database, storage};
use serde_json::{Value, json};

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

fn background_activity(db: &Database, online: bool) -> Reply {
    if !online { return Ok(json!({"pending_async_tools":0,"background_goal_ids":[]})); }
    read_json(db, "SELECT json_object('pending_async_tools',count(*),
        'background_goal_ids',json_group_array(DISTINCT substr(goal.key,6)) FILTER (WHERE goal.key IS NOT NULL))
        FROM records job
        LEFT JOIN team_dispatch origin ON origin.id=json_extract(job.value,'$.origin')
        LEFT JOIN records goal ON goal.key='goal:'||coalesce(json_extract(origin.context,'$.goalId'),
            json_extract(origin.context,'$.policyGoal')) AND goal.key GLOB 'goal:G-[0-9]*'
        WHERE job.key GLOB 'async-tool:*' AND json_type(job.value,'$.result') IS NULL
        AND json_extract(job.value,'$.generation')=coalesce(
            (SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'),0)")?
        .into_iter().next().ok_or_else(|| storage("missing background activity"))
}

pub fn activity(db: &Database, owner: Option<u32>) -> Reply {
    let team = roster_team(db, true)?;
    let offline = owner.is_none();
    let owner = owner.map_or_else(|| "NULL".into(), |pid| pid.to_string());
    let mut activity = read_json(db, &format!("SELECT json_object(
        'offline',json('{offline}'),
        'total',count(*), 'running',count(DISTINCT CASE WHEN agent IN (
            SELECT agent FROM team_dispatch WHERE status='claimed' AND claimant_pid={owner}
            AND generation=coalesce((SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'),0)
        ) THEN agent END),
        'unanswered',(SELECT count(*) FROM records WHERE key GLOB 'question:Q-*' AND json_extract(value,'$.answer') IS NULL)
        ) FROM ledger_roster WHERE team_id='{team}' AND active=1"))?
        .into_iter().next().ok_or_else(|| storage("missing session activity"))?;
    activity["pending_async_tools"] = background_activity(db, !offline)?["pending_async_tools"].clone();
    Ok(activity)
}

pub fn read(db: &Database, runtime: Option<(u32, bool)>) -> Reply {
    let team = roster_team(db, runtime.is_some())?;
    let ready = runtime.is_some_and(|(_, pi)| pi);
    let status = if ready { "ready" } else { "offline" };
    let participants = read_json(db, &format!("SELECT json_quote(agent) FROM ledger_roster WHERE team_id='{team}' AND active=1 ORDER BY agent"))?;
    // 注意：本投影面向人看的 Web 层，不是 Agent 上下文。私信可见性（收件人边界、发送者
    // 排除、正文不写入共享 FTS 检索）由 team-runtime-host 的 `direct_tools.rs`/`chat_tools.rs`
    // 与 `appendMessage` 的 indexText 规则原样负责，**不得**把本投影复用为 Agent 视野。
    let messages = rows(db, "(SELECT m.*, coalesce((SELECT value FROM records WHERE key='message-goals:'||m.id), CASE
        WHEN m.external_id GLOB 'r4:[0-9]*:*' OR m.external_id GLOB 'stop:[0-9]*:*' THEN
        (SELECT json_array(coalesce(json_extract(d.context,'$.goalId'),json_extract(d.context,'$.policyGoal')))
         FROM team_dispatch d WHERE d.id=CAST(substr(m.external_id,instr(m.external_id,':')+1) AS INTEGER) AND d.agent=m.source
         AND coalesce(json_extract(d.context,'$.goalId'),json_extract(d.context,'$.policyGoal')) GLOB 'G-[0-9]*')
        END) AS goal_ids FROM ledger_message m ORDER BY m.seq DESC LIMIT 200)",
        "seq id team_id kind source targets reply_to points body created_at external_id goal_ids",
        &["targets", "points", "goal_ids"], "ORDER BY seq")?;
    let stream = rows(db, "(SELECT * FROM stream ORDER BY seq DESC LIMIT 200)",
        "seq team_id kind ref_id source summary index_text payload at",
        &["payload"], "ORDER BY seq")?;
    let queued = read_json(db, "SELECT json_array(agent,json(context)) FROM team_dispatch
        WHERE status='pending' AND generation=coalesce((SELECT json_extract(value,'$') FROM records
        WHERE key='control:run-generation'),0) ORDER BY id")?;
    let needs_check = read_json(db, "SELECT json_object('id',id,'generation',generation,'agent',agent,
        'context',json(context),'session_id',session_id) FROM team_dispatch WHERE status='needs_check' ORDER BY id")?;
    let running_dispatches = match runtime {
        Some((pid, _)) => read_json(db, &format!("SELECT json_object('agent',agent,'dispatch',id,
            'kind',CASE WHEN json_extract(context,'$.goalId') GLOB 'G-[0-9]*'
                AND substr(json_extract(context,'$.goalId'),3) NOT GLOB '*[^0-9]*'
                THEN 'goal'
                WHEN json_type(context,'$.asyncWake')='true' THEN 'async_result'
                WHEN json_extract(context,'$.replyMode')='peer_message' THEN 'peer_message' ELSE 'other' END)
            FROM team_dispatch
            WHERE status='claimed' AND claimant_pid={pid} AND generation=coalesce(
            (SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'),0) ORDER BY id"))?,
        None => Vec::new(),
    };
    let running: Vec<_> = running_dispatches.iter().map(|dispatch| &dispatch["agent"]).collect();
    let background = background_activity(db, ready)?;
    let agents = read_json(db, &format!("SELECT json_object('team_id',r.team_id,'agent',r.agent,
        'active_tool', (SELECT json_extract(activity.value,'$.tool') FROM records activity
            JOIN team_dispatch dispatch ON dispatch.id=json_extract(activity.value,'$.dispatch')
            WHERE activity.key='agent-activity:'||r.agent AND dispatch.agent=r.agent AND dispatch.status='claimed'
            AND dispatch.generation=coalesce((SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'),0)),
        'chat_cursor',coalesce(s.chat_cursor,0),'inbox_cursor',coalesce(s.inbox_cursor,0),
        'state',coalesce(s.state,'idle'),
        'blocked',json(CASE WHEN EXISTS(SELECT 1 FROM records WHERE key='agent-reception:'||r.agent
            AND json_extract(value,'$.blocked')=1) THEN 'true' ELSE 'false' END),
        'updated_at',coalesce(s.updated_at,0),
        'can_run',json('{ready}'),'run_status','{status}')
        FROM ledger_roster r LEFT JOIN ledger_agent_state s ON s.team_id=r.team_id AND s.agent=r.agent
        WHERE r.team_id='{team}' AND r.active=1 ORDER BY r.agent"))?;
    Ok(json!({"participants":participants,"can_run":ready,"run_status":status,"running":running,
        "running_dispatches":running_dispatches,
        "pending_async_tools":background["pending_async_tools"],
        "background_goal_ids":background["background_goal_ids"],
        "questions_disabled":!read_json(db,"SELECT value FROM records WHERE key='questions-disabled' AND value='true'")?.is_empty(),
        "questions":read_json(db,"SELECT json_remove(value,'$.dispatch','$.job','$.member') FROM records WHERE key GLOB 'question:Q-*' ORDER BY json_extract(value,'$.created_at') DESC")?,
        "goals":read_json(db, "SELECT json_remove(value,'$.generation','$.dispatch','$.dispatches','$.reports','$.stagnation') FROM records WHERE key GLOB 'goal:G-*' ORDER BY key DESC")?,
        "queued":queued,"dispatch_needs_check":needs_check,"stream":stream,
        "messages":messages,"agents":agents}))
}
