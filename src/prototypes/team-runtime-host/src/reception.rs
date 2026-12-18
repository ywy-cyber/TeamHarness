use crate::{Host, now, sqlite::{Database, Value::{Integer, Text}}};
use serde_json::{Value, json};

pub fn blocked(db: &Database, agent: &str) -> Result<bool, String> {
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')",
        &[Text(&format!("agent-reception:{agent}"))])?;
    Ok(serde_json::from_str::<Value>(&raw).ok()
        .and_then(|value| value.get("blocked").and_then(Value::as_bool)).unwrap_or(false))
}

pub fn patch(host: &mut Host<'_>, parsed: &Value) -> Result<Value, String> {
    let agent = parsed["agent"].as_str().filter(|agent| !agent.is_empty())
        .ok_or("config: 缺少 Agent")?;
    let fields = parsed["patch"].as_object().filter(|fields| fields.len() == 1)
        .ok_or("config: 仅接受 blocked 布尔值")?;
    let blocked = fields.get("blocked").and_then(Value::as_bool)
        .ok_or("config: 仅接受 blocked 布尔值")?;
    let changed = host.db.immediate(|| {
        let db = &host.db;
        if db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1",
            &[Text(host.team()), Text(agent)])? != Some(1)
        {
            return Err("not_found: 会话中没有该 Agent".into());
        }
        let key = format!("agent-reception:{agent}");
        let current = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')", &[Text(&key)])?;
        let was_blocked = serde_json::from_str::<Value>(&current).ok()
            .and_then(|value| value.get("blocked").and_then(Value::as_bool)).unwrap_or(false);
        if was_blocked == blocked { return Ok(false); }
        let chat = db.integer(c"SELECT coalesce(max(seq),0) FROM stream", &[])?.unwrap_or(0);
        let inbox = db.integer(c"SELECT coalesce(max(seq),0) FROM ledger_message", &[])?.unwrap_or(0);
        db.run(c"INSERT INTO records(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            &[Text(&key), Text(&json!({"blocked": blocked}).to_string())])?;
        crate::async_tools::rearm_reception(db, host.generation, agent)?;
        db.run(c"UPDATE team_dispatch SET status='discarded' WHERE generation=? AND agent=?
            AND status IN ('pending','claimed')", &[Integer(host.generation), Text(agent)])?;
        db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?",
            &[Text(host.team()), Text(agent)])?;
        db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,chat_cursor,inbox_cursor,updated_at)
            VALUES (?,?,'idle',?,?,?) ON CONFLICT(team_id,agent) DO UPDATE SET
            state='idle',chat_cursor=excluded.chat_cursor,inbox_cursor=excluded.inbox_cursor,
            updated_at=excluded.updated_at",
            &[Text(host.team()), Text(agent), Integer(chat), Integer(inbox), Integer(now())])?;
        db.run(c"INSERT INTO records(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            &[Text(&format!("team-broadcast-seen:{agent}")), Text(&chat.to_string())])?;
        db.run(c"UPDATE records SET value=json_set(value,'$.status','interrupted',
                '$.hardStop',json('true'),'$.error',CASE WHEN coalesce(json_extract(value,'$.error'),'')=''
                    THEN '用户暂停活动' ELSE json_extract(value,'$.error')||char(10)||'用户暂停活动' END)
            WHERE substr(key,1,8)='session:' AND json_extract(value,'$.actor')=?
              AND json_extract(value,'$.status') IN ('running','pause_requested','cancel_requested')",
            &[Text(agent)])?;
        let summary = format!("Agent {agent} {}，不补投此前消息",
            if blocked { "已暂停活动，不接收消息" } else { "已恢复活动，接收消息" });
        let indexed = format!("agent_reception_changed\n{agent}\n{summary}");
        let payload = json!({"agent": agent, "blocked": blocked}).to_string();
        db.run(c"INSERT INTO stream(team_id,kind,ref_id,source,summary,index_text,payload,at)
            VALUES (?,'agent_reception_changed',?,'harness',?,?,?,?)",
            &[Text(host.team()), Text(agent), Text(&summary), Text(&indexed), Text(&payload), Integer(now())])?;
        let seq = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("missing reception stream")?;
        db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id)
            VALUES (?,?,'agent_reception_changed',?)",
            &[Integer(seq), Text(&indexed), Text(agent)])?;
        Ok(true)
    })?;
    if changed {
        if blocked {
            let active: Vec<i64> = host.children.keys().copied().filter_map(|id| {
                host.db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch WHERE id=?),'')",
                    &[Integer(id)]).ok().and_then(|owner| (owner == agent).then_some(id))
            }).collect();
            if !active.is_empty() { host.cancel_workers(&active)?; }
        }
        host.refresh()?;
    }
    Ok(json!({"agent": agent, "blocked": blocked}))
}
