use crate::{Host, now, sqlite::Value::{Integer, Text}};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(super) fn run(host: &Host<'_>, dispatch: i64, actor: &str, name: &str, call: &str,
    args: &Value) -> Result<Value, String> {
    let db = &host.db;
    let (kind, allowed, action) = if name == "reply_message" {
        ("reply", &["action", "message_id", "text", "points"][..], "reply")
    } else {
        ("direct", &["action", "targets", "task_id", "event_id", "text", "points"][..], "send")
    };
    if args.as_object().is_none_or(|object| object.keys().any(|key| !allowed.contains(&key.as_str())))
        || args["action"] != action {
        return Err("arguments".into());
    }
    let body = args["text"].as_str().map(str::trim)
        .filter(|text| !text.is_empty() && !text.contains('\0') && text.encode_utf16().count() <= 20_000)
        .ok_or("message")?;
    let optional = |key| args.get(key).map(|value| value.as_str().map(str::trim).ok_or("arguments"))
        .transpose().map(|value| value.unwrap_or_default());
    let mut task = optional("task_id")?.to_string();
    let mut event = optional("event_id")?.to_string();
    let reply_to = optional("message_id")?;
    let targets: Vec<String> = if kind == "reply" {
        let original = db.text(c"SELECT json_object('source',m.source,'task',coalesce(m.task_id,''),
            'event',coalesce(m.event_id,'')) FROM ledger_message m WHERE m.team_id=? AND m.id=?
            AND m.kind IN ('direct','reply') AND EXISTS(SELECT 1 FROM json_each(m.targets) WHERE value=?)",
            &[Text(host.team()), Text(reply_to), Text(actor)]).map_err(|error|
                if crate::busy_store_error(&error) { "runtime_busy" } else { "tool_permission" })?;
        let original: Value = serde_json::from_str(&original).map_err(|_| "message")?;
        task = original["task"].as_str().ok_or("message")?.into();
        event = original["event"].as_str().ok_or("message")?.into();
        vec![original["source"].as_str().ok_or("message")?.into()]
    } else {
        args["targets"].as_array().ok_or("targets")?.iter()
            .map(|value| value.as_str().map(str::trim).filter(|target| !target.is_empty())
                .map(str::to_owned).ok_or("targets"))
            .collect::<Result<_, _>>()?
    };
    if targets.is_empty() || targets.iter().collect::<BTreeSet<_>>().len() != targets.len() {
        return Err("targets".into());
    }
    for target in &targets {
        if target == actor || db.integer(c"SELECT 1 FROM ledger_roster
            WHERE team_id=? AND agent=? AND active=1", &[Text(host.team()), Text(target)])? != Some(1) {
            return Err("targets".into());
        }
    }
    if !event.is_empty() {
        let linked = db.text(c"SELECT coalesce(task_id,'') FROM ledger_event WHERE team_id=? AND id=?",
            &[Text(host.team()), Text(&event)]).map_err(|_| "message")?;
        if task.is_empty() { task = linked; }
        else if !linked.is_empty() && task != linked { return Err("message".into()); }
    }
    if !task.is_empty() && db.integer(c"SELECT 1 FROM ledger_task WHERE team_id=? AND id=?",
        &[Text(host.team()), Text(&task)])? != Some(1) {
        return Err("message".into());
    }
    let mut points = Vec::new();
    if let Some(raw) = args.get("points") {
        for (index, point) in raw.as_array().ok_or("arguments")?.iter().enumerate() {
            let text = point.as_str().filter(|text| !text.contains('\0')).ok_or("message")?;
            points.push(json!({"id":format!("P{}", index + 1),"text":text.trim()}));
        }
    }
    let targets_json = serde_json::to_string(&targets).map_err(|_| "message")?;
    let points_json = serde_json::to_string(&points).map_err(|_| "message")?;
    let external = format!("r4:{dispatch}:{call}");
    if let Some(seq) = db.integer(c"SELECT seq FROM ledger_message WHERE team_id=? AND external_id=?",
        &[Text(host.team()), Text(&external)])? {
        let duplicate = db.integer(c"SELECT 1 FROM ledger_message WHERE seq=? AND kind=? AND source=?
            AND targets=? AND coalesce(task_id,'')=? AND coalesce(event_id,'')=? AND coalesce(reply_to,'')=?
            AND points=? AND body=?", &[Integer(seq), Text(kind), Text(actor), Text(&targets_json),
            Text(&task), Text(&event), Text(reply_to), Text(&points_json), Text(body)])?;
        if duplicate != Some(1) { return Err("tool_permission".into()); }
        return message(host, seq);
    }
    let counter = db.integer(c"SELECT value FROM ledger_counter WHERE name='M'", &[])?.unwrap_or(0)
        .checked_add(1).filter(|value| (1..=9_007_199_254_740_991).contains(value)).ok_or("message")?;
    let id = format!("M-{counter:04}");
    let at = now();
    db.run(c"INSERT INTO ledger_counter(name,value) VALUES('M',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
        &[Integer(counter)])?;
    db.run(c"INSERT INTO ledger_message(id,team_id,kind,source,targets,task_id,event_id,reply_to,points,body,created_at,external_id)
        VALUES (?,?,?,?,?,nullif(?,''),nullif(?,''),nullif(?,''),?,?,?,?)",
        &[Text(&id), Text(host.team()), Text(kind), Text(actor), Text(&targets_json), Text(&task), Text(&event),
        Text(reply_to), Text(&points_json), Text(body), Integer(at), Text(&external)])?;
    let seq = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("message")?;
    let summary = if kind == "direct" { format!("{actor} 向 {} 发送消息", targets.join("、")) }
        else { format!("{actor} 回复 {}", targets.join("、")) };
    let indexed = format!("{kind}\n{id}\n{actor}\n{}", targets.join(" "));
    // 面向 Web 的读投影带上正文，供前端生成 ≤20 字摘要；不进入共享检索（index_text 不含 body）。
    let payload = json!({"message_id":id,"source":actor,"targets":targets,"body":body}).to_string();
    db.run(c"INSERT INTO stream(team_id,kind,ref_id,task_id,event_id,source,summary,index_text,payload,at)
        VALUES (?,'direct_exchange',?,nullif(?,''),nullif(?,''),?,?,?,?,?)",
        &[Text(host.team()), Text(&id), Text(&task), Text(&event), Text(actor), Text(&summary),
        Text(&indexed), Text(&payload), Integer(at)])?;
    db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id,task_id,event_id)
        VALUES (last_insert_rowid(),?,'direct_exchange',?,nullif(?,''),nullif(?,''))",
        &[Text(&indexed), Text(&id), Text(&task), Text(&event)])?;
    let context = json!({"inboxSeq":seq,"replyMode":"peer_message",
        "taskId":(!task.is_empty()).then_some(&task),"eventId":(!event.is_empty()).then_some(&event)}).to_string();
    for target in &targets {
        if crate::reception::blocked(db, target)? { continue; }
        db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES (?,?,?,'pending')",
            &[Integer(host.generation), Text(target), Text(&context)])?;
    }
    message(host, seq)
}

fn message(host: &Host<'_>, seq: i64) -> Result<Value, String> {
    let value = host.db.text(c"SELECT json_object('seq',seq,'id',id,'team_id',team_id,'kind',kind,'source',source,
        'targets',json(targets),'task_id',task_id,'event_id',event_id,'reply_to',reply_to,'points',json(points),
        'body',body,'created_at',created_at,'external_id',external_id) FROM ledger_message WHERE seq=?",
        &[Integer(seq)])?;
    serde_json::from_str(&value).map_err(|_| "message".into())
}
