use serde_json::{Value, json};
use crate::sqlite::{Database, Value as Bind, Value::{Integer, Text}};
use std::{collections::BTreeMap, ffi::{CStr, CString}};
use teamharness_v2_event_review::{Snapshot, Write};

type Result<T> = std::result::Result<T, String>;
const MARKER: &CStr = c"SELECT 1 FROM records WHERE key='fixture:rust-event-review' AND value='true'";
fn optional_json(db: &Database, sql: &CStr, params: &[Bind<'_>]) -> Result<Option<Value>> {
    let query = CString::new(format!("SELECT coalesce(({}), 'null')",
        sql.to_str().map_err(|error| error.to_string())?)).map_err(|error| error.to_string())?;
    let value: Value = serde_json::from_str(&db.text(&query, params)?).map_err(|error| error.to_string())?;
    Ok((!value.is_null()).then_some(value))
}

fn insert_record(records: &mut BTreeMap<String, Value>, prefix: &str, id: &str, value: Option<Value>) {
    if let Some(value) = value {
        records.insert(format!("{prefix}:{id}"), value);
    }
}

fn named(value: &Value, field: &str) -> Result<String> {
    value[field].as_str().map(str::to_owned).ok_or_else(|| format!("invalid {field}"))
}

fn snapshot_rows(db: &Database, team: &str, request: bool, args: &Value) -> Result<BTreeMap<String, Value>> {
    let mut records = BTreeMap::new();
    let event_id = if request {
        named(args, "event_id")?
    } else {
        let id = named(args, "review_id")?;
        let Some(review) = optional_json(db, c"SELECT json_object(
            'id',id,'team_id',team_id,'event_id',event_id,'requester',requester,'reviewer',reviewer,
            'evidence',evidence,'verdict',verdict,'note',note,'created_at',created_at,'decided_at',nullif(decided_at,0))
            FROM ledger_review WHERE id=? AND team_id=?", &[Text(&id), Text(team)])?
        else {
            return Ok(records);
        };
        let requester = named(&review, "requester")?;
        let event_id = named(&review, "event_id")?;
        let wait = optional_json(db, c"SELECT json_object('kind',kind,'ref_id',ref_id,'deadline',deadline)
            FROM ledger_agent_wait WHERE team_id=? AND agent=? AND kind='review'", &[Text(team), Text(&requester)])?;
        let agent = optional_json(db, c"SELECT json_object('team_id',team_id,'agent',agent,'chat_cursor',chat_cursor,
            'inbox_cursor',inbox_cursor,'state',state,'updated_at',updated_at)
            FROM ledger_agent_state WHERE team_id=? AND agent=?", &[Text(team), Text(&requester)])?;
        insert_record(&mut records, "wait", &requester, wait);
        insert_record(&mut records, "agent", &requester, agent);
        insert_record(&mut records, "review", &id, Some(review));
        event_id
    };
    if let Some(event) = optional_json(db, c"SELECT json_object('id',id,'team_id',team_id,'kind',kind,
        'task_id',task_id,'parent_event_id',parent_event_id,'title',title,'spec',spec,'status',status,
        'assignee',json(assignee),'revision',revision,'created_by',created_by,'created_at',created_at,
        'closed_at',nullif(closed_at,0),'close_evidence',close_evidence)
        FROM ledger_event WHERE id=? AND team_id=?", &[Text(&event_id), Text(team)])? {
        if let Some(task_id) = event["task_id"].as_str() {
            let task = optional_json(db, c"SELECT json_object('id',id,'team_id',team_id,'title',title,'goal',goal,
                'acceptance',acceptance,'status',status,'owner',owner,'participants',json(participants),
                'priority',priority,'revision',revision,'created_by',created_by,'created_at',created_at,
                'closed_at',nullif(closed_at,0),'close_evidence',close_evidence)
                FROM ledger_task WHERE id=? AND team_id=?", &[Text(task_id), Text(team)])?;
            insert_record(&mut records, "task", task_id, task);
        }
        insert_record(&mut records, "event", &event_id, Some(event));
    }
    if request && db.integer(c"SELECT 1 FROM ledger_review WHERE event_id=? AND team_id=? AND verdict='pending' LIMIT 1",
        &[Text(&event_id), Text(team)])?.is_some() {
        insert_record(&mut records, "pending", &event_id, Some(json!(true)));
    }
    Ok(records)
}

fn execute_one(db: &Database, sql: &CStr, params: &[Bind<'_>]) -> Result<()> {
    db.run(sql, params)?;
    if db.integer(c"SELECT changes()", &[])? != Some(1) {
        return Err("planned SQLite write affected a different number of rows than expected".into());
    }
    Ok(())
}

fn apply(db: &Database, team: &str, write: Write, request: bool) -> Result<Option<i64>> {
    match write {
        Write::Counter(value) => execute_one(db, c"INSERT INTO ledger_counter(name,value) VALUES('R',?)
            ON CONFLICT(name) DO UPDATE SET value=excluded.value", &[Integer(i64::try_from(value).map_err(|_| "invalid counter")?)]),
        Write::Review(row) => {
            let statement = if request {
                c"INSERT INTO ledger_review(id,team_id,event_id,requester,reviewer,evidence,verdict,note,created_at,decided_at)
                SELECT ?1->>'$.id',?1->>'$.team_id',?1->>'$.event_id',?1->>'$.requester',?1->>'$.reviewer',
                ?1->>'$.evidence',?1->>'$.verdict',?1->>'$.note',?1->>'$.created_at',?1->>'$.decided_at'"
            } else {
                c"UPDATE ledger_review SET verdict=?1->>'$.verdict',note=?1->>'$.note',decided_at=?1->>'$.decided_at'
                WHERE id=?1->>'$.id' AND team_id=?1->>'$.team_id'"
            };
            execute_one(db, statement, &[Text(&row.to_string())])
        }
        Write::Event(row) => {
            let statement = if request {
                c"UPDATE ledger_event SET status=?1->>'$.status',revision=?1->>'$.revision'
                WHERE id=?1->>'$.id' AND team_id=?1->>'$.team_id'"
            } else {
                c"UPDATE ledger_event SET status=?1->>'$.status',revision=?1->>'$.revision',
                closed_at=?1->>'$.closed_at',close_evidence=?1->>'$.close_evidence'
                WHERE id=?1->>'$.id' AND team_id=?1->>'$.team_id'"
            };
            execute_one(db, statement, &[Text(&row.to_string())])
        }
        Write::Stream(row) => {
            let units = serde_json::from_value::<Vec<u16>>(row["summary_utf16"].clone()).map_err(|error| error.to_string())?;
            let summary = String::from_utf16_lossy(&units);
            execute_one(db, c"INSERT INTO stream(team_id,kind,ref_id,task_id,event_id,source,summary,index_text,payload,at)
                SELECT ?1->>'$.team_id',?1->>'$.kind',?1->>'$.ref_id',?1->>'$.task_id',?1->>'$.event_id',
                ?1->>'$.source',?2,?1->>'$.index_text',?1->>'$.payload',?1->>'$.at'",
                &[Text(&row.to_string()), Text(&summary)])?;
            let seq = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("missing stream seq")?;
            execute_one(db, c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id,task_id,event_id)
                SELECT seq,index_text,kind,ref_id,task_id,event_id FROM stream WHERE seq=?", &[Integer(seq)])?;
            return Ok(Some(seq));
        }
        Write::PutWait { agent, wait } => execute_one(db, c"INSERT INTO ledger_agent_wait(team_id,agent,kind,ref_id,deadline)
            VALUES(?1,?2,?3->>'$.kind',?3->>'$.ref_id',?3->>'$.deadline')
            ON CONFLICT(team_id,agent) DO UPDATE SET kind=excluded.kind,ref_id=excluded.ref_id,deadline=excluded.deadline",
            &[Text(team), Text(&agent), Text(&wait.to_string())]),
        Write::ClearWait(agent) => execute_one(db, c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?",
            &[Text(team), Text(&agent)]),
        Write::AgentState(row) => execute_one(db, c"UPDATE ledger_agent_state
            SET state=?1->>'$.state',updated_at=?1->>'$.updated_at'
            WHERE team_id=?1->>'$.team_id' AND agent=?1->>'$.agent'", &[Text(&row.to_string())]),
    }?;
    Ok(None)
}

pub fn transact(db: &Database, team: &str, input: &Value,
    bind_actor: impl FnOnce() -> Result<String>,
    persist_wake: impl FnOnce(&Value, i64) -> Result<()>) -> Result<Value> {
    transact_bound(db, team, input, || {
        if db.integer(MARKER, &[])? != Some(1) {
            return Err("marked event-review fixture required".into());
        }
        bind_actor()
    }, persist_wake)
}

pub(super) fn transact_bound(db: &Database, team: &str, input: &Value,
    bind_actor: impl FnOnce() -> Result<String>,
    persist_wake: impl FnOnce(&Value, i64) -> Result<()>) -> Result<Value> {
    let request = match input["op"].as_str() {
        Some("request") => true,
        Some("decide") => false,
        _ => return Err("unknown operation".into()),
    };
    let now = input["now"].as_u64().filter(|now| (1..=9_007_199_254_740_991).contains(now))
        .ok_or("invalid fixture clock")?;
    let args = &input["args"];
    db.immediate(|| {
        let actor = bind_actor()?;
        let records = snapshot_rows(db, team, request, args)?;
        let participants = optional_json(db, c"SELECT json_group_array(agent) FROM
            (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 ORDER BY agent)", &[Text(team)])?
            .ok_or("missing roster")?;
        let counter = db.integer(c"SELECT value FROM ledger_counter WHERE name='R'", &[])?.unwrap_or(0);
        let snapshot = Snapshot {
            lookup: &|key| records.get(key),
            participants: participants.as_array().ok_or("invalid roster")?,
            team_id: team,
            review_counter: u64::try_from(counter).ok().filter(|value| *value < 9_007_199_254_740_991)
                .ok_or("invalid review counter")?,
            now,
            wait_deadline: input["deadline"].as_u64(),
        };
        let plan = if request { snapshot.request(&actor, args) } else { snapshot.decide(&actor, args) };
        match plan {
            Err((code, message)) => Ok(json!({"error":{"code":code,"message":message}})),
            Ok(plan) => {
                let mut wake_seq = None;
                for write in plan.writes {
                    if let Some(seq) = apply(db, team, write, request)? { wake_seq = Some(seq); }
                }
                persist_wake(&plan.notify, wake_seq.ok_or("missing review wake stream sequence")?)?;
                Ok(json!({"result":plan.result,"notify":plan.notify}))
            }
        }
    })
}
