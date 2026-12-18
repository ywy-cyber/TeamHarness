pub mod sqlite {
    include!("sqlite.rs");

    #[link(name = "sqlite3")]
    unsafe extern "C" {
        fn sqlite3_column_text(stmt: *mut c_void, index: c_int) -> *const u8;
        fn sqlite3_column_bytes(stmt: *mut c_void, index: c_int) -> c_int;
    }

    impl Database {
        pub fn text(&self, sql: &CStr, params: &[Value<'_>]) -> Result<String, String> {
            self.optional_text(sql, params)?.ok_or_else(|| "missing SQLite text".into())
        }

        pub(super) fn optional_text(&self, sql: &CStr, params: &[Value<'_>]) -> Result<Option<String>, String> {
            self.with_statement(sql, params, |stmt| match unsafe { sqlite3_step(stmt.0) } {
                SQLITE_DONE => Ok(None),
                SQLITE_ROW if unsafe { sqlite3_column_type(stmt.0, 0) } == 3 => {
                    let data = unsafe { sqlite3_column_text(stmt.0, 0) };
                    if data.is_null() { return Err("SQLite text unavailable".into()); }
                    let len = unsafe { sqlite3_column_bytes(stmt.0, 0) } as usize;
                    String::from_utf8(unsafe { std::slice::from_raw_parts(data, len) }.to_vec())
                        .map(Some).map_err(|error| error.to_string())
                }
                SQLITE_ROW => Err("non-text SQLite column".into()),
                code => Err(self.error(code)),
            })
        }
    }
}

use serde_json::{Value, json};
use sqlite::{Database, Value::{Integer, Text}};

type Outcome<T> = Result<T, String>;
pub const MARKER: &std::ffi::CStr = c"SELECT 1 FROM records WHERE key='fixture:rust-new-task' AND value='true'";

fn from_json(body: &str) -> Outcome<Value> {
    serde_json::from_str(body).map_err(|error| error.to_string())
}

fn field<'a>(input: &'a Value, name: &str) -> Outcome<&'a str> {
    input[name].as_str().filter(|value| !value.is_empty()).ok_or_else(|| format!("missing {name}"))
}

fn next_id(db: &Database, prefix: &str) -> Outcome<String> {
    let next = db.integer(c"SELECT value FROM ledger_counter WHERE name=?", &[Text(prefix)])?
        .unwrap_or(0).checked_add(1).filter(|value| (1..=9_007_199_254_740_991).contains(value))
        .ok_or("invalid ledger counter")?;
    db.run(c"INSERT INTO ledger_counter(name,value) VALUES (?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
        &[Text(prefix), Integer(next)])?;
    Ok(format!("{prefix}-{next:04}"))
}

pub struct Transaction<'a> {
    pub db: &'a Database,
    pub team: &'a str,
    pub at: i64,
}

impl Transaction<'_> {
    pub fn hard_stop(&self, expected: Option<i64>, roster: &[Value]) -> Outcome<(i64, Value)> {
        let db = self.db;
        let current = db.integer(c"SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'", &[])?.unwrap_or(0);
        if expected.is_some_and(|expected| expected != current) { return Err("control_stop".into()); }
        let generation = current.checked_add(1).filter(|value| (1..=9_007_199_254_740_991).contains(value)).ok_or("invalid generation")?;
        db.run(c"INSERT INTO records(key,value) VALUES ('control:run-generation',CAST(? AS TEXT)) ON CONFLICT(key) DO UPDATE SET value=excluded.value", &[Integer(generation)])?;
        let stopped = db.text(c"SELECT json_group_array(json_extract(value,'$.id')) FROM (SELECT value FROM records
            WHERE substr(key,1,8)='session:' AND json_extract(value,'$.status') IN ('running','pause_requested','cancel_requested') ORDER BY key)", &[])?;
        db.run(c"UPDATE records SET value=json_set(value,'$.status','interrupted','$.error',CASE
                WHEN coalesce(json_extract(value,'$.error'),'')='' THEN '用户消息硬停止'
                ELSE json_extract(value,'$.error')||char(10)||'用户消息硬停止' END)
            WHERE substr(key,1,8)='session:' AND json_extract(value,'$.status') IN ('running','pause_requested','cancel_requested')", &[])?;
        db.run(c"UPDATE team_dispatch SET status='discarded' WHERE generation<? AND status IN ('pending','claimed')", &[Integer(generation)])?;
        for agent in roster.iter().filter_map(Value::as_str) {
            db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?", &[Text(self.team),Text(agent)])?;
            db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=? WHERE team_id=? AND agent=? AND state IN ('waiting','running')",
                &[Integer(self.at),Text(self.team),Text(agent)])?;
        }
        Ok((generation, from_json(&stopped)?))
    }

    pub fn stream(&self, kind: &str, id: &str, task: &str, event: &str, summary: &str, index: &str, payload: Value) -> Outcome<()> {
        let indexed = format!("{index}\n{summary}");
        self.db.run(c"INSERT INTO stream(team_id,kind,ref_id,task_id,event_id,source,summary,index_text,payload,at)
            VALUES (?,?,?,nullif(?,''),nullif(?,''),'user',?,?,?,?)",
            &[Text(self.team), Text(kind), Text(id), Text(task), Text(event), Text(summary), Text(&indexed), Text(&payload.to_string()), Integer(self.at)])?;
        let seq = self.db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("missing stream seq")?;
        self.db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id,task_id,event_id)
            VALUES (?,?,?,?,nullif(?,''),nullif(?,''))",
            &[Integer(seq), Text(&indexed), Text(kind), Text(id), Text(task), Text(event)])
    }

    pub fn next_id(&self, prefix: &str) -> Outcome<String> {
        next_id(self.db, prefix)
    }

    pub fn user_message(&self, raw: &str, members: &[&str]) -> Outcome<Value> {
        let db = self.db;
        if raw.is_empty() || raw.contains('\0') || raw.encode_utf16().count() > 20_000 {
            return Err("message".into());
        }
        let member_json = json!(members).to_string();
        let message_id = next_id(db, "M")?;
        db.run(c"INSERT INTO ledger_message(id,team_id,kind,source,targets,points,body,created_at)
            VALUES (?,?,'user','user',?,'[]',?,?)", &[Text(&message_id), Text(self.team), Text(&member_json), Text(raw), Integer(self.at)])?;
        let seq = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("missing message seq")?;
        let message = json!({"seq":seq,"id":message_id,"team_id":self.team,"kind":"user","source":"user",
            "targets":members,"task_id":null,"event_id":null,"reply_to":null,"points":[],"body":raw,"created_at":self.at,"external_id":null});
        let targets = members.join(" ");
        let indexed = ["user", &message_id, "user", &targets, raw].into_iter()
            .filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n");
        self.stream("user", &message_id, "", "", "user 在群聊发言", &indexed,
            json!({"message":message,"task":null,"event":null}))?;
        for agent in members {
            db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at) VALUES (?,?,'idle',?)
                ON CONFLICT(team_id,agent) DO UPDATE SET state='idle',updated_at=excluded.updated_at",
                &[Text(self.team), Text(agent), Integer(self.at)])?;
        }

        Ok(message)
    }

    pub fn consumed_grant(&self, kind: &str, task_id: &str, raw: &str) -> Outcome<Value> {
        let db = self.db;
        let grant_id = self.next_id("G")?;
        let expires = self.at + 1_800_000;
        db.run(c"INSERT INTO ledger_grant(id,team_id,kind,task_id,message,created_by,created_at,expires_at)
            VALUES (?,?,?,nullif(?,''),?,'user',?,?)", &[Text(&grant_id), Text(self.team), Text(kind), Text(task_id),
                Text(raw), Integer(self.at), Integer(expires)])?;
        let grant = json!({"id":grant_id,"team_id":self.team,"kind":kind,"task_id":(!task_id.is_empty()).then_some(task_id),"message":raw,
            "created_by":"user","created_at":self.at,"expires_at":expires,"used_at":null,"used_by":null});
        db.run(c"UPDATE ledger_grant SET used_at=?,used_by='user' WHERE id=? AND team_id=? AND kind=?
            AND task_id IS nullif(?,'') AND used_at IS NULL AND expires_at>?",
            &[Integer(self.at), Text(&grant_id), Text(self.team), Text(kind), Text(task_id), Integer(self.at)])?;
        if db.integer(c"SELECT changes()", &[])? != Some(1) { return Err("grant consumption failed".into()); }
        Ok(grant)
    }

    fn create(&self, input: &Value, members: &[&str], generation: i64) -> Outcome<Value> {
        let db = self.db;
        let raw = field(input, "body")?;
        let title = field(input, "title")?;
        let goal = field(input, "goal")?;
        let acceptance = field(input, "acceptance")?;
        if raw.encode_utf16().count() > 20_000 || format!("user 新建了任务 T-9007199254740991 {title}").encode_utf16().count() > 400 {
            return Err("outside fixture text bounds".into());
        }
        let message = self.user_message(raw, members)?;
        let grant = self.consumed_grant("new_task", "", raw)?;
        let member_json = json!(members).to_string();
        let task_id = next_id(db, "T")?;
        let owner = members[0];
        db.run(c"INSERT INTO ledger_task(id,team_id,title,goal,acceptance,status,owner,participants,priority,revision,created_by,created_at)
            VALUES (?,?,?,?,?,'active',?,?,5,1,'user',?)",
            &[Text(&task_id), Text(self.team), Text(title), Text(goal), Text(acceptance), Text(owner), Text(&member_json), Integer(self.at)])?;
        let task = json!({"id":task_id,"team_id":self.team,"title":title,"goal":goal,"acceptance":acceptance,"status":"active",
            "owner":owner,"participants":members,"priority":5,"revision":1,"created_by":"user","created_at":self.at,
            "closed_at":null,"close_evidence":null});
        self.stream("task_created", &task_id, &task_id, "", &format!("user 新建了任务 {task_id} {title}"),
            &format!("task\n{task_id}\n{title}\nactive\n{owner}\n{}\n{goal}\n{acceptance}", members.join(" ")), json!({"task":task}))?;

        let status = field(input, "status")?;
        let deferred = !(input["run"].as_bool().ok_or("invalid run")? && status == "ready");
        if !deferred {
            let context = json!({"taskId":task_id}).to_string();
            let eligible = input["dispatchAgents"].as_array().ok_or("missing dispatch eligibility")?;
            for agent in members.iter().filter(|agent| eligible.iter().any(|value| value.as_str() == Some(**agent))) {
                db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES (?,?,?,'pending')",
                    &[Integer(generation), Text(agent), Text(&context)])?;
            }
        }
        Ok(json!({"kind":"new_task","message":message,"task":task,"agents":members,"grant":grant,"deferred":deferred,"run_status":status}))
    }
}

pub fn submit(db: &Database, input: &Value, expected_generation: Option<i64>) -> Outcome<Value> {
    submit_with_scope(db, input, expected_generation, false)
}

pub fn submit_from_approved_host(db: &Database, input: &Value, expected_generation: i64) -> Outcome<Value> {
    submit_with_scope(db, input, Some(expected_generation), true)
}

fn submit_with_scope(db: &Database, input: &Value, expected_generation: Option<i64>, approved_host: bool) -> Outcome<Value> {
    let team = field(input, "team")?;
    let key = input.get("key").map(|_| field(input, "key")).transpose()?;
    let fingerprint = key.map(|_| field(input, "fingerprint")).transpose()?;
    if key.is_some_and(|key| !key.strip_prefix("command-receipt-v2:").is_some_and(
        |digest| digest.len()==64 && digest.bytes().all(|byte| byte.is_ascii_hexdigit()))) {
        return Err("invalid receipt key".into());
    }
    if expected_generation.is_none() && key.is_none() { return Err("missing key".into()); }
    let at = input["at"].as_i64().filter(|value| (1..=9_007_199_252_940_991).contains(value)).ok_or("invalid fixture clock")?;
    db.immediate(|| {
        if approved_host {
            if team != "default" || db.integer(c"SELECT 1 FROM records WHERE key IN ('fixture:r5-sealed','fixture:rust-r4-recovery-team') LIMIT 1", &[])?.is_some() {
                return Err("expected an approved Node writer database".into());
            }
        } else {
            let authorized = if expected_generation.is_some() {
                db.integer(c"SELECT 1 FROM records WHERE key='fixture:rust-r4-recovery-team' AND json_extract(value,'$')=?", &[Text(team)])?
            } else {
                db.integer(MARKER, &[])?
            };
            if authorized != Some(1) { return Err("missing synthetic fixture marker".into()); }
        }
        if let Some(key) = key {
            let mut stored = db.optional_text(c"SELECT value FROM records WHERE key=?", &[Text(key)])?;
            if stored.as_deref().is_none_or(|value| value == "null") {
                if let Some(legacy) = input["legacyKey"].as_str().filter(|key| key.starts_with("command-receipt:")) {
                    stored = db.optional_text(c"SELECT value FROM records WHERE key=?", &[Text(legacy)])?;
                }
            }
            if let Some(stored) = stored.as_deref().filter(|value| *value != "null") {
                let receipt = from_json(stored)?;
                if receipt["fingerprint"].as_str() != fingerprint { return Err("idempotency_conflict".into()); }
                let mut reply = receipt["result"].clone();
                if !reply.is_object() { return Err("invalid stored receipt".into()); }
                reply["stopped"] = json!([]);
                reply["dispatched"] = json!(false);
                reply["replayed"] = json!(true);
                return Ok(reply);
            }
        }

        let roster = db.text(c"SELECT json_group_array(agent) FROM (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 ORDER BY agent)", &[Text(team)])?;
        let roster = from_json(&roster)?;
        let roster = roster.as_array().ok_or("invalid roster")?;
        let requested = input["agents"].as_array().ok_or("invalid targets")?;
        let members = if requested.is_empty() { roster } else { requested };
        if members.is_empty() || members.iter().any(|agent| !roster.contains(agent)) { return Err("targets".into()); }
        let members: Vec<_> = members.iter().map(|agent| agent.as_str().ok_or("invalid member")).collect::<Result<_,_>>()?;
        let transaction = Transaction {db, team, at};
        let (generation, stopped) = if approved_host {
            let current = db.integer(c"SELECT json_extract(value,'$') FROM records WHERE key='control:run-generation'", &[])?
                .unwrap_or(0);
            if expected_generation != Some(current) { return Err("control_stop".into()); }
            (current, json!([]))
        } else {
            transaction.hard_stop(expected_generation, roster)?
        };
        let mut result = transaction.create(input, &members, generation)?;
        if let Some(key) = key {
            let receipt = json!({"fingerprint":fingerprint,"result":result}).to_string();
            db.run(c"INSERT INTO records(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                &[Text(key),Text(&receipt)])?;
            if db.integer(c"SELECT changes()", &[])? != Some(1) { return Err("receipt write failed".into()); }
        }
        result["stopped"] = stopped;
        result["dispatched"] = json!(result["deferred"] == false);
        Ok(result)
    })
}
