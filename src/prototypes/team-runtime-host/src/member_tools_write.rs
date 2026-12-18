use crate::sqlite::{Database, Value::{Integer, Text}};
use serde_json::{Value, json};

#[path = "member_tools_patch.rs"]
mod patch;

pub struct AuthorizedPatch<'a> {
    pub generation: i64,
    pub scope: &'a Value,
    pub projection: &'a Value,
    pub request: &'a Value,
}

fn stored(db: &Database, key: &str) -> Result<Value, String> {
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'null')", &[Text(key)])?;
    serde_json::from_str(&raw).map_err(|_| "invalid stored member tool state".into())
}

pub fn apply(db: &Database, team: &str, agent: &str, at: i64, authorized: AuthorizedPatch<'_>) -> Result<bool, String> {
    db.immediate(|| {
        let member = [Text(team), Text(agent)];
        if db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1", &member)? != Some(1) {
            return Err("not_found: 会话中没有该 Agent".into());
        }
        let key = format!("agent-settings:{agent}");
        let stored_current = stored(db, &key)?;
        let current = if stored_current.is_null() { json!({}) } else { stored_current };
        let scope = authorized.scope;
        let scoped_settings = scope.get("memberSettings").cloned().unwrap_or(Value::Null);
        let scoped_settings = if scoped_settings.is_null() { json!({}) } else { scoped_settings };
        // 会话层不再读取 `agent-role`：CAS 只核对成员设置、档位与代次。
        if scope["actor"] != agent || scope["activeProfile"] != stored(db, "active-profile")?
            || scope["permission"] != stored(db, "conversation-permission")? || scoped_settings != current
            || db.integer(c"SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'", &[])?.unwrap_or(0)
                != authorized.generation
        {
            return Err("permission: 成员工具设置已改变，请重新读取".into());
        }
        let mut next = patch::next_override(Some(&current), authorized.projection, authorized.request)?;
        if next == current { return Ok(false); }
        let revision = current.get("revision").and_then(Value::as_u64).unwrap_or(0) + 1;
        if let Some(fields) = next.as_object_mut() {
            fields.insert("revision".into(), json!(revision));
        }
        db.run(c"INSERT INTO records(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            &[Text(&key), Text(&next.to_string())])?;
        if db.integer(c"SELECT changes()", &[])? != Some(1) { return Err("member tool write affected zero rows".into()); }
        db.run(c"UPDATE team_dispatch SET status='discarded' WHERE agent=? AND status IN ('pending','claimed')", &[Text(agent)])?;
        db.run(c"UPDATE records SET value=json_set(value,'$.status','interrupted','$.error',
                CASE WHEN coalesce(json_extract(value,'$.error'),'')='' THEN 'Agent 工具权限已改变，须重新派发'
                    ELSE json_extract(value,'$.error')||char(10)||'Agent 工具权限已改变，须重新派发' END)
            WHERE substr(key,1,8)='session:' AND json_extract(value,'$.actor')=?
              AND json_extract(value,'$.status') IN ('running','pause_requested','cancel_requested')", &[Text(agent)])?;
        db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?", &member)?;
        db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=?
            WHERE team_id=? AND agent=? AND state IN ('waiting','running')", &[Integer(at), Text(team), Text(agent)])?;
        Ok(true)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf, time::{SystemTime, UNIX_EPOCH}};

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = fs::remove_file(&self.0); }
    }

    fn fixture() -> (Fixture, Database) {
        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let fixture = Fixture(std::env::temp_dir().join(format!("teamharness-member-cas-{}-{stamp}.sqlite", std::process::id())));
        fs::OpenOptions::new().write(true).create_new(true).open(&fixture.0).unwrap();
        let db = Database::open_existing(&fixture.0).unwrap();
        for statement in [c"CREATE TABLE records(key TEXT PRIMARY KEY, value TEXT)",
            c"CREATE TABLE ledger_roster(team_id TEXT, agent TEXT, active INTEGER)",
            c"CREATE TABLE team_dispatch(agent TEXT, status TEXT)", c"CREATE TABLE ledger_agent_wait(team_id TEXT, agent TEXT)",
            c"CREATE TABLE ledger_agent_state(team_id TEXT, agent TEXT, state TEXT, updated_at INTEGER)",
            c"INSERT INTO ledger_roster VALUES ('fixture','A',1),('fixture','B',1)",
            c"INSERT INTO team_dispatch VALUES ('A','claimed'),('A','pending'),('B','claimed')",
            c"INSERT INTO ledger_agent_wait VALUES ('fixture','A'),('fixture','B')",
            c"INSERT INTO ledger_agent_state VALUES ('fixture','A','running',0),('fixture','B','waiting',0)",
            c"INSERT INTO records VALUES ('control:run-generation','7'), ('session:a','{\"actor\":\"A\",\"status\":\"running\"}'),
                ('session:b','{\"actor\":\"B\",\"status\":\"running\"}')"] {
            db.run(statement, &[]).unwrap();
        }
        (fixture, db)
    }

    fn projection() -> Value {
        json!({"availability":"configured","tools":["read","bash"],"available_tools":["read","bash"],
            "defaults":{"tools":["read","bash"]},"core_tools":["stop_working"],"unsupported_tools":[],"restricted_tools":[]})
    }

    fn scope() -> Value {
        json!({"actor":"A","permission":null,"activeProfile":null,"memberSettings":null})
    }

    #[test]
    fn changing_tools_invalidates_only_the_target_and_replays_without_side_effects() {
        let (_fixture, db) = fixture();
        let mut scope = scope();
        let projection = projection();
        let request = json!({"tools":["bash"]});
        let change = |scope: &Value| apply(&db, "fixture", "A", 12, AuthorizedPatch {generation:7, scope, projection:&projection, request:&request});
        assert_eq!(change(&scope), Ok(true));
        assert_eq!(stored(&db, "agent-settings:A").unwrap(), json!({"tools":["bash"],"revision":1}));
        assert_eq!(stored(&db, "session:a").unwrap()["status"], "interrupted");
        assert_eq!(stored(&db, "session:b").unwrap()["status"], "running");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE agent='A' AND status='discarded'", &[]), Ok(Some(2)));
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE agent='B' AND status='claimed'", &[]), Ok(Some(1)));
        assert_eq!(db.integer(c"SELECT count(*) FROM ledger_agent_wait WHERE agent='A'", &[]), Ok(Some(0)));
        assert!(change(&scope).is_err());
        scope["memberSettings"] = json!({"tools":["bash"],"revision":1});
        db.run(c"INSERT INTO team_dispatch VALUES ('A','claimed')", &[]).unwrap();
        assert_eq!(change(&scope), Ok(false));
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE agent='A' AND status='claimed'", &[]), Ok(Some(1)));
    }

    #[test]
    fn rejects_stale_or_invalid_requests_and_rolls_back_side_effect_failures() {
        let (_fixture, db) = fixture();
        let mut scope = scope();
        let projection = projection();
        let run = |generation, scope: &Value, request: &Value| apply(&db, "fixture", "A", 12,
            AuthorizedPatch {generation, scope, projection:&projection, request});
        assert!(run(6, &scope, &json!({"tools":[]})).is_err());
        scope["memberSettings"] = json!({"tools":["read"]});
        assert!(run(7, &scope, &json!({"tools":[]})).is_err());
        scope["memberSettings"] = Value::Null;
        assert!(run(7, &scope, &json!({"tools":["exec"]})).is_err());
        db.run(c"CREATE TRIGGER abort_revocation BEFORE UPDATE ON team_dispatch BEGIN SELECT raise(abort,'test failure'); END", &[]).unwrap();
        assert!(run(7, &scope, &json!({"tools":[]})).is_err());
        assert_eq!(stored(&db, "agent-settings:A").unwrap(), Value::Null);
        assert_eq!(stored(&db, "session:a").unwrap()["status"], "running");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='discarded'", &[]), Ok(Some(0)));
    }
}
