use crate::{Host, now, sqlite::Value::{Integer, Text}};
use serde_json::{Value, json};
use teamharness_sqlite_new_task::Transaction;

fn parse(body: &str) -> Result<Value, String> {
    serde_json::from_str(body).map_err(|error| error.to_string())
}

fn task(transaction: &Transaction<'_>, task_id: &str) -> Result<Value, String> {
    parse(&transaction.db.text(c"SELECT coalesce((SELECT
        json_object('id',id,'team_id',team_id,'title',title,'goal',goal,'acceptance',acceptance,
            'status',status,'owner',owner,'participants',json(participants),'priority',priority,
            'revision',revision,'created_by',created_by,'created_at',created_at,
            'closed_at',closed_at,'close_evidence',close_evidence)
        FROM ledger_task WHERE team_id=? AND id=?),'null')",
        &[Text(transaction.team), Text(task_id)])?)
}

fn roster(transaction: &Transaction<'_>) -> Result<Vec<Value>, String> {
    let raw = transaction.db.text(c"SELECT json_group_array(agent) FROM
        (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 ORDER BY agent)",
        &[Text(transaction.team)])?;
    serde_json::from_str(&raw).map_err(|error| error.to_string())
}

pub(super) fn satisfy(host: &Host<'_>, raw: &str, task_id: &str, evidence: &str) -> Result<Value, String> {
    if evidence.is_empty() { return Err("evidence".into()); }
    host.db.immediate(|| {
        let transaction = Transaction {db: &host.db, team: host.team(), at: now()};
        let current = task(&transaction, task_id)?;
        if current.is_null() { return Err("grant".into()); }
        if current["status"] != "active" { return Err("task".into()); }
        let (_, stopped) = transaction.hard_stop(Some(host.generation), &roster(&transaction)?)?;
        let message = transaction.user_message(raw, &[])?;
        let grant = transaction.consumed_grant("satisfy_task", task_id, raw)?;
        host.db.run(c"UPDATE ledger_task SET status='done',closed_at=?,close_evidence=?,revision=revision+1
            WHERE team_id=? AND id=? AND status='active'",
            &[Integer(transaction.at), Text(evidence), Text(transaction.team), Text(task_id)])?;
        if host.db.integer(c"SELECT changes()", &[])? != Some(1) { return Err("task".into()); }
        let closed = task(&transaction, task_id)?;
        let participants = closed["participants"].as_array().ok_or("task")?.iter()
            .filter_map(Value::as_str).collect::<Vec<_>>().join(" ");
        let index = indexed(&["task", task_id, text(&closed, "title"), "done",
            text(&closed, "owner"), &participants, text(&closed, "goal"), text(&closed, "acceptance")]);
        transaction.stream("task_closed", task_id, task_id, "", &format!("user 将任务 {task_id} 结项为 done"),
            &index, json!({"task":closed,"evidence":evidence,"by":"user"}))?;
        Ok(json!({"kind":"satisfy_task","message":message,"task":closed,"grant":grant,
            "stopped":stopped,"deferred":false,"dispatched":false}))
    })
}

pub(super) fn event(host: &Host<'_>, raw: &str, requested: &[String], task_id: Option<&str>,
    title: &str, spec: &str, run: bool) -> Result<Value, String> {
    let transaction = Transaction {db: &host.db, team: host.team(), at: now()};
    let candidates = if requested.is_empty() {
        roster(&transaction)?.iter().map(|value| value.as_str().map(str::to_owned).ok_or("targets"))
            .collect::<Result<Vec<_>, _>>()?
    } else { requested.to_vec() };
    let (status, eligible) = host.command_eligibility(&candidates)?;
    host.db.immediate(|| {
        let roster = roster(&transaction)?;
        let members = if requested.is_empty() {
            roster.iter().map(|agent| agent.as_str().ok_or("targets")).collect::<Result<Vec<_>, _>>()?
        } else {
            requested.iter().map(String::as_str).collect()
        };
        if members.is_empty() || members.iter().any(|agent| !roster.iter().any(|value| value.as_str() == Some(agent))) {
            return Err("targets".into());
        }
        let attached = if let Some(id) = task_id {
            let record = task(&transaction, id)?;
            if record.is_null() { return Err("not_found".into()); }
            record
        } else { Value::Null };
        let (generation, stopped) = transaction.hard_stop(Some(host.generation), &roster)?;
        let message = transaction.user_message(raw, &members)?;
        let id = transaction.next_id("E")?;
        let task_key = task_id.unwrap_or_default();
        host.db.run(c"INSERT INTO ledger_event(id,team_id,kind,task_id,title,spec,status,assignee,revision,created_by,created_at)
            VALUES (?,?,'item',nullif(?,''),?,?,'proposed',?,1,'user',?)",
            &[Text(&id), Text(transaction.team), Text(task_key), Text(title), Text(spec), Text(&json!(members).to_string()),
                Integer(transaction.at)])?;
        let event = json!({"id":id,"team_id":transaction.team,"kind":"item","task_id":task_id,"parent_event_id":null,
            "title":title,"spec":spec,"status":"proposed","assignee":members,"revision":1,"created_by":"user",
            "created_at":transaction.at,"closed_at":null,"close_evidence":null});
        let mount = task_id.map_or_else(String::new, |task| format!("，从属于任务 {task}"));
        let index = indexed(&["event", &id, "item", title, "proposed", &members.join(" "),
            text(&attached, "title"), spec]);
        transaction.stream("event_created", &id, task_key, &id, &format!("user 新建了事项 {id} {title}{mount}"),
            &index, json!({"event":event,"task":attached}))?;
        let dispatched = run && status == "ready";
        if dispatched {
            let context = json!({"taskId":task_id,"eventId":id}).to_string();
            for agent in &eligible {
                if crate::reception::blocked(&host.db, agent)? { continue; }
                host.db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES (?,?,?,'pending')",
                    &[Integer(generation), Text(agent), Text(&context)])?;
            }
        }
        Ok(json!({"kind":"event","message":message,"event":event,"agents":members,"stopped":stopped,
            "deferred":!dispatched,"dispatched":dispatched,"run_status":status}))
    })
}

fn text<'value>(record: &'value Value, key: &str) -> &'value str {
    record[key].as_str().unwrap_or_default()
}

fn indexed(parts: &[&str]) -> String {
    parts.iter().copied().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n")
}
