use crate::sqlite::{Database, Value::{Integer, Text}};
use serde_json::{Value, json};

pub fn require_member(db: &Database, team: &str, agent: &str) -> Result<(), String> {
    if db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1",
        &[Text(team), Text(agent)])? != Some(1) {
        return Err(format!("permission:不是队伍成员: {agent}"));
    }
    Ok(())
}

fn roster_team<'a>(db: &Database, team: &'a str) -> Result<&'a str, String> {
    if db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? LIMIT 1", &[Text(team)])?.is_some() {
        return Ok(team);
    }
    Ok("default")
}

pub fn admit(
    db: &Database,
    team: &str,
    generation: i64,
    clock: i64,
    owner: i64,
    ready: bool,
    body: &Value,
    valid: impl FnOnce(&str) -> Result<bool, String>,
    preflight: impl FnOnce(&str) -> Result<Value, String>,
    claim: impl FnOnce(&Database, &str, &str, i64, i64, i64, &str) -> Result<Option<i64>, String>,
) -> Result<Value, String> {
    let agent = body["agent"].as_str().filter(|agent| !agent.is_empty())
        .ok_or("agent:缺少agent")?;
    // 无效成员在派发前拒绝。对账通常已把它移出 roster；这里仍按 Agent 配置/库口径复核，
    // 返回稳定错误码 unknown_member，而不是静默回退 active profile 让它继续跑。
    if !valid(agent)? {
        return Err(format!("unknown_member:成员 {agent} 不在 Agent 配置或 Agent 库中"));
    }
    require_member(db, roster_team(db, team)?, agent)?;
    if !ready {
        return Err(format!("network:Agent {agent} 的预设不可在线运行"));
    }
    let plan = preflight(agent)?;
    let context = json!({
        "prompt": body["prompt"],
        "taskId": body["task_id"],
        "eventId": body["event_id"],
        "replyMode": "manual_run",
        "manualTools": plan["tools"],
    }).to_string();
    match claim(db, team, agent, generation, clock, owner, &context)? {
        Some(dispatch) => {
            bind_session(db, dispatch, generation, owner, &plan["session"])?;
            Ok(json!({"agent":agent,"status":"claimed","dispatch":dispatch,"generation":generation}))
        }
        None => Ok(json!({"agent":agent,"status":"busy"})),
    }
}

fn bind_session(db: &Database, dispatch: i64, generation: i64, owner: i64, session: &Value) -> Result<(), String> {
    let id = session["id"].as_str().ok_or("invalid manual session")?;
    db.immediate(|| {
        db.run(c"UPDATE team_dispatch SET session_id=? WHERE id=? AND generation=?
            AND claimant_pid=? AND status='claimed' AND session_id IS NULL",
            &[Text(id), Integer(dispatch), Integer(generation), Integer(owner)])?;
        if db.integer(c"SELECT changes()", &[])? != Some(1) {
            return Err("control_stop".into());
        }
        db.run(c"INSERT INTO records(key,value) VALUES (?,?)",
            &[Text(&format!("session:{id}")), Text(&session.to_string())])
    })
}
