use crate::{Host, now, sqlite::Value::{Integer, Text}};
use serde_json::{Value, json};
use std::ffi::CString;

const TASK: &str = "json_object('id',id,'team_id',team_id,'title',title,'goal',goal,
    'acceptance',acceptance,'status',status,'owner',owner,'participants',json(participants),
    'priority',priority,'revision',revision,'created_by',created_by,'created_at',created_at,
    'closed_at',closed_at,'close_evidence',close_evidence)";
const EVENT: &str = "json_object('id',id,'team_id',team_id,'kind',kind,'task_id',task_id,
    'parent_event_id',parent_event_id,'title',title,'spec',spec,'status',status,
    'assignee',json(assignee),'revision',revision,'created_by',created_by,'created_at',created_at,
    'closed_at',closed_at,'close_evidence',close_evidence)";

pub(super) fn run(host: &Host<'_>, actor: &str, name: &str, args: &Value) -> Result<Value, String> {
    let action = match field(args, "action")? {
        "read" => "get",
        "search" => "list",
        "edit" => "update",
        other => other,
    };
    let event = name == "team_event";
    let id_field = if event { "event_id" } else { "task_id" };
    let allowed: &[&str] = match (event, action) {
        (_, "get") => &[id_field],
        (true, "list") => &["task_id", "parent_event_id", "kind", "status"],
        (false, "list") => &["status"],
        (true, "create") => &["kind", "task_id", "parent_event_id", "title", "spec", "assignee"],
        (true, "update") => &["event_id", "title", "spec", "assignee"],
        (false, "update") => &["task_id", "title", "goal", "acceptance", "owner", "participants", "priority"],
        _ => return Err("arguments".into()),
    };
    if args.as_object().is_none_or(|value| value.keys().any(|key| key != "action" && !allowed.contains(&key.as_str()))) {
        return Err("arguments".into());
    }
    match action {
        "get" => row(host, event, field(args, id_field)?),
        "list" => list(host, event, args),
        "create" => create_event(host, actor, args),
        "update" if event => update_event(host, actor, args),
        "update" => update_task(host, actor, args),
        _ => unreachable!(),
    }
}

fn projection(event: bool) -> (&'static str, &'static str) {
    if event { ("ledger_event", EVENT) } else { ("ledger_task", TASK) }
}

fn query(host: &Host<'_>, sql: String, params: &[crate::sqlite::Value<'_>]) -> Result<Value, String> {
    let sql = CString::new(sql).map_err(|error| error.to_string())?;
    serde_json::from_str(&host.db.text(&sql, params)?).map_err(|error| error.to_string())
}

fn row(host: &Host<'_>, event: bool, id: &str) -> Result<Value, String> {
    let (table, shape) = projection(event);
    query(host, format!("SELECT coalesce((SELECT {shape} FROM {table} WHERE team_id=? AND id=?),'null')"),
        &[Text(host.team()), Text(id)])
}

fn list(host: &Host<'_>, event: bool, args: &Value) -> Result<Value, String> {
    let (table, shape) = projection(event);
    let filters = if event { &["task_id", "parent_event_id", "kind", "status"][..] } else { &["status"][..] };
    let mut where_clause = String::from("team_id=?");
    let mut params = vec![Text(host.team())];
    for &key in filters {
        if args.get(key).is_some() {
            let value = field(args, key)?;
            if !value.is_empty() || matches!(key, "task_id" | "parent_event_id") {
                where_clause.push_str(&format!(" AND {key}=?"));
                params.push(Text(value));
            }
        }
    }
    query(host, format!("SELECT json_group_array(json(record)) FROM
        (SELECT {shape} AS record FROM {table} WHERE {where_clause} ORDER BY created_at DESC)"), &params)
}

fn field<'value>(object: &'value Value, key: &str) -> Result<&'value str, String> {
    match object.get(key) {
        None => Ok(""),
        Some(value) => value.as_str().map(str::trim).filter(|text| !text.contains('\0'))
            .ok_or_else(|| "arguments".into()),
    }
}

fn patch_text<'value>(args: &'value Value, current: &'value Value, key: &str) -> Result<&'value str, String> {
    field(if args.get(key).is_some() { args } else { current }, key)
}

fn member(host: &Host<'_>, agent: &str) -> Result<(), String> {
    if host.db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1",
        &[Text(host.team()), Text(agent)])? != Some(1) {
        return Err("targets".into());
    }
    Ok(())
}

fn members(host: &Host<'_>, args: &Value, current: &Value, key: &str) -> Result<String, String> {
    let Some(value) = args.get(key) else {
        return Ok(current.get(key).map_or_else(|| "[]".into(), Value::to_string));
    };
    let mut agents = Vec::new();
    for value in value.as_array().ok_or("arguments")? {
        let agent = value.as_str().map(str::trim).ok_or("arguments")?;
        member(host, agent)?;
        agents.push(agent);
    }
    Ok(json!(agents).to_string())
}

fn create_event(host: &Host<'_>, actor: &str, args: &Value) -> Result<Value, String> {
    let kind = match field(args, "kind")? {
        "" | "item" => "item",
        "plan" => "plan",
        _ => return Err("arguments".into()),
    };
    let mut task_id = field(args, "task_id")?;
    let parent_id = field(args, "parent_event_id")?;
    let parent;
    if kind == "plan" {
        parent = row(host, true, parent_id)?;
        if parent["kind"] != "item" { return Err("message".into()); }
        if let Some(parent_task) = parent["task_id"].as_str() {
            if !task_id.is_empty() && task_id != parent_task { return Err("message".into()); }
            task_id = parent_task;
        }
    } else if !parent_id.is_empty() {
        return Err("arguments".into());
    }
    if !task_id.is_empty() && row(host, false, task_id)?.is_null() {
        return Err("message".into());
    }
    let title = field(args, "title")?;
    if title.is_empty() { return Err("arguments".into()); }
    let assignee = members(host, args, &Value::Null, "assignee")?;
    let db = &host.db;
    let counter = db.integer(c"SELECT value FROM ledger_counter WHERE name='E'", &[])?.unwrap_or(0)
        .checked_add(1).filter(|value| (1..=9_007_199_254_740_991).contains(value)).ok_or("message")?;
    let id = format!("E-{counter:04}");
    let at = now();
    db.run(c"INSERT INTO ledger_counter(name,value) VALUES('E',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
        &[Integer(counter)])?;
    db.run(c"INSERT INTO ledger_event(id,team_id,kind,task_id,parent_event_id,title,spec,status,assignee,revision,created_by,created_at)
        VALUES (?,?,?,nullif(?,''),nullif(?,''),?,?,'proposed',?,1,?,?)",
        &[Text(&id), Text(host.team()), Text(kind), Text(task_id), Text(parent_id), Text(title), Text(field(args, "spec")?),
            Text(&assignee), Text(actor), Integer(at)])?;
    let result = row(host, true, &id)?;
    event_stream(host, actor, "event_created", result)
}

fn update_event(host: &Host<'_>, actor: &str, args: &Value) -> Result<Value, String> {
    let id = field(args, "event_id")?;
    let current = row(host, true, id)?;
    if current.is_null() || matches!(current["status"].as_str(), Some("done" | "rejected")) {
        return Err("message".into());
    }
    let title = patch_text(args, &current, "title")?;
    if title.is_empty() { return Err("arguments".into()); }
    let spec = patch_text(args, &current, "spec")?;
    let assignee = members(host, args, &current, "assignee")?;
    host.db.run(c"UPDATE ledger_event SET title=?,spec=?,assignee=?,revision=revision+1 WHERE team_id=? AND id=?",
        &[Text(title), Text(spec), Text(&assignee), Text(host.team()), Text(id)])?;
    event_stream(host, actor, "event_updated", row(host, true, id)?)
}

fn update_task(host: &Host<'_>, actor: &str, args: &Value) -> Result<Value, String> {
    let id = field(args, "task_id")?;
    let current = row(host, false, id)?;
    if current["status"] != "active" { return Err("message".into()); }
    let owner = patch_text(args, &current, "owner")?;
    if args.get("owner").is_some() { member(host, owner)?; }
    let participants = members(host, args, &current, "participants")?;
    let priority = args.get("priority").unwrap_or(&current["priority"]).as_f64()
        .filter(|value| (0.0..=9.0).contains(value) && value.fract() == 0.0).ok_or("arguments")? as i64;
    host.db.run(c"UPDATE ledger_task SET title=?,goal=?,acceptance=?,owner=?,participants=?,priority=?,revision=revision+1
        WHERE team_id=? AND id=?", &[Text(patch_text(args, &current, "title")?), Text(patch_text(args, &current, "goal")?),
        Text(patch_text(args, &current, "acceptance")?), Text(owner), Text(&participants), Integer(priority), Text(host.team()), Text(id)])?;
    let task = row(host, false, id)?;
    let labels = [ "task", id, field(&task, "title")?, "active", owner, &joined(&task["participants"]),
        field(&task, "goal")?, field(&task, "acceptance")? ];
    write_stream(host, actor, "task_updated", id, id, "", &format!("{actor} 更新了任务 {id}"),
        &index_text(&labels), &json!({"task":task}))?;
    Ok(task)
}

fn joined(values: &Value) -> String {
    values.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")
}

fn index_text(parts: &[&str]) -> String {
    parts.iter().copied().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n")
}

fn event_stream(host: &Host<'_>, actor: &str, kind: &str, event: Value) -> Result<Value, String> {
    let id = field(&event, "id")?;
    let task_id = event["task_id"].as_str().unwrap_or_default();
    let task = if task_id.is_empty() { Value::Null } else { row(host, false, task_id)? };
    let title = field(&event, "title")?;
    let event_kind = field(&event, "kind")?;
    let summary = if kind == "event_created" {
        let label = if event_kind == "plan" { "计划" } else { "事项" };
        let mount = if task_id.is_empty() { String::new() } else { format!("，从属于任务 {task_id}") };
        format!("{actor} 新建了{label} {id} {title}{mount}")
    } else { format!("{actor} 更新了事件 {id}") };
    let indexed = index_text(&["event", id, event_kind, title, field(&event, "status")?, &joined(&event["assignee"]),
        field(&task, "title")?, field(&event, "spec")?]);
    write_stream(host, actor, kind, id, task_id, id, &summary, &indexed, &json!({"event":event,"task":task}))?;
    Ok(event)
}

fn write_stream(host: &Host<'_>, actor: &str, kind: &str, id: &str, task_id: &str, event_id: &str,
    summary: &str, indexed: &str, payload: &Value) -> Result<(), String> {
    host.db.run(c"INSERT INTO stream(team_id,kind,ref_id,task_id,event_id,source,summary,index_text,payload,at)
        VALUES (?,?,?,nullif(?,''),nullif(?,''),?,?,?,?,?)",
        &[Text(host.team()), Text(kind), Text(id), Text(task_id), Text(event_id), Text(actor), Text(summary),
            Text(indexed), Text(&payload.to_string()), Integer(now())])?;
    host.db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id,task_id,event_id)
        VALUES (last_insert_rowid(),?,?,?,nullif(?,''),nullif(?,''))",
        &[Text(indexed), Text(kind), Text(id), Text(task_id), Text(event_id)])
}
