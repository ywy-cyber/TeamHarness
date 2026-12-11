use crate::sqlite::{Database, Value::{Integer, Text}};
use serde_json::{Value, json};

pub(super) fn run_in_transaction(db: &Database, team: &str, actor: &str, args: &Value, at: i64)
    -> Result<Value, String> {
    if args.as_object().is_none_or(|fields| fields.len() != 2) || args["action"] != "handoff" {
        return Err("arguments".into());
    }
    let body = args["reason"].as_str().ok_or("arguments")?
        .trim_matches(|character: char| character == '\u{feff}' ||
            (character.is_whitespace() && character != '\u{0085}'));
    if body.is_empty() { return Err("handoff".into()); }
    if body.contains('\0') || body.encode_utf16().count() > 20_000 { return Err("message".into()); }

    let counter = db.integer(c"SELECT value FROM ledger_counter WHERE name='M'", &[])?.unwrap_or(0)
        .checked_add(1).filter(|value| (1..=9_007_199_254_740_991).contains(value)).ok_or("message")?;
    let id = format!("M-{counter:04}");
    db.run(c"INSERT INTO ledger_counter(name,value) VALUES('M',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
        &[Integer(counter)])?;
    db.run(c"INSERT INTO ledger_message(id,team_id,kind,source,targets,points,body,created_at)
        VALUES (?,?,'handoff',?,'[\"user\"]','[]',?,?)", &[Text(&id), Text(team), Text(actor), Text(body), Integer(at)])?;
    let sequence = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("message")?;
    let message = json!({"seq":sequence,"id":id,"team_id":team,"kind":"handoff","source":actor,"targets":["user"],
        "task_id":null,"event_id":null,"reply_to":null,"points":[],"body":body,"created_at":at,"external_id":null});
    let summary = format!("{actor} 在群聊发言");
    let indexed = format!("handoff\n{id}\n{actor}\nuser\n{body}\n{summary}");
    let payload = json!({"message":message,"task":null,"event":null}).to_string();
    db.run(c"INSERT INTO stream(team_id,kind,ref_id,source,summary,index_text,payload,at)
        VALUES (?,'handoff',?,?,?,?,?,?)", &[Text(team), Text(&id), Text(actor), Text(&summary),
        Text(&indexed), Text(&payload), Integer(at)])?;
    db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id) VALUES (last_insert_rowid(),?,'handoff',?)",
        &[Text(&indexed), Text(&id)])?;
    Ok(message)
}
