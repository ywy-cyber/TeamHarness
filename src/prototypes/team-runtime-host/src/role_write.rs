use crate::sqlite::{Database, Value::{Integer, Text}};
use serde_json::{Value, json};

pub fn bind(
    db: &Database, team: &str, agent: &str, patch: &Value, reference: &Value, at: i64,
) -> Result<(Value, bool), String> {
    db.immediate(|| {
        let roster = if db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? LIMIT 1", &[Text(team)])?
            == Some(1) { team } else { "default" };
        let member = [Text(roster), Text(agent)];
        if db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1", &member)?
            != Some(1)
        {
            return Err("not_found: 会话中没有该 Agent".into());
        }
        let fields = patch.as_object().filter(|fields| !fields.is_empty()
            && fields.keys().all(|key| matches!(key.as_str(), "agent_ref" | "workspace_prompt")))
            .ok_or("agent_library: 仅接受 agent_ref 和 workspace_prompt")?;
        if !patch["agent_ref"].is_null() {
            match reference.as_str() {
                Some("present") => {}
                Some("missing") => return Err("not_found: Agent 版本不存在".into()),
                _ => return Err("agent_library: 需要合法的 Agent 版本引用".into()),
            }
        }
        if !patch["workspace_prompt"].is_null() {
            return Err("instructions: 当前无法验证根目录句柄隔离，工作区角色文件不可用".into());
        }
        let key = format!("agent-role:{agent}");
        let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'null')", &[Text(&key)])?;
        let stored: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
        let prior = if stored.is_null() { json!({"agent_ref":null,"workspace_prompt":null}) } else { stored };
        let mut next = prior.as_object().ok_or("invalid stored Agent role")?.clone();
        next.extend(fields.clone());
        let mut next = Value::Object(next);
        let changed = next != prior;
        if changed {
            db.run(c"INSERT INTO records(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                &[Text(&key), Text(&next.to_string())])?;
            if db.integer(c"SELECT changes()", &[])? != Some(1) {
                return Err("Agent role write affected zero rows".into());
            }
            db.run(c"UPDATE team_dispatch SET status='discarded' WHERE agent=? AND status IN ('pending','claimed')",
                &[Text(agent)])?;
            db.run(c"UPDATE records SET value=json_set(value,'$.status','interrupted','$.error',
                    CASE WHEN coalesce(json_extract(value,'$.error'),'')='' THEN 'Agent 角色已改变，须重新派发'
                    ELSE json_extract(value,'$.error')||char(10)||'Agent 角色已改变，须重新派发' END)
                WHERE substr(key,1,8)='session:' AND json_extract(value,'$.actor')=?
                  AND json_extract(value,'$.status') IN ('running','pause_requested','cancel_requested')",
                &[Text(agent)])?;
            db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?", &member)?;
            db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=?
                WHERE team_id=? AND agent=? AND state IN ('waiting','running')",
                &[Integer(at), Text(roster), Text(agent)])?;
        }
        next["workspace_prompt_available"] = json!(false);
        Ok((next, changed))
    })
}
