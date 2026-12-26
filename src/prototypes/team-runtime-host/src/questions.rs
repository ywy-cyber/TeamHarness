use crate::{Database, Integer, Text, now};
use serde_json::{Value, json};

pub const NON_BLOCKING: &str = "当前目标被用户设置为非阻塞目标，请在尽可能推进目标的前提下自行判断";
const DISABLED: &str = "当前会话禁止提问，请自行判断";

pub fn policy_goal(db: &Database, dispatch: i64) -> Result<String, String> {
    db.text(c"SELECT coalesce(json_extract(context,'$.goalId'),json_extract(context,'$.policyGoal'),'') FROM team_dispatch WHERE id=?", &[Integer(dispatch)])
}

pub fn restriction(db: &Database, dispatch: i64, asking: bool) -> Result<Option<&'static str>, String> {
    if asking && db.integer(c"SELECT 1 FROM records WHERE key='questions-disabled' AND value='true'", &[])?.is_some() {
        return Ok(Some(DISABLED));
    }
    let goal = policy_goal(db, dispatch)?;
    Ok(db.integer(c"SELECT 1 FROM records WHERE key='goal:'||? AND json_extract(value,'$.non_blocking')=1",
        &[Text(&goal)])?.map(|_| NON_BLOCKING))
}

fn notify_peers(db: &Database, question: &Value, kind: &str) -> Result<(), String> {
    let actor = question["agent"].as_str().ok_or("missing question agent")?;
    let id = question["id"].as_str().ok_or("missing question id")?;
    let summary = if kind == "question" { format!("{actor} 提问 {id}") } else { format!("{id} 已答复") };
    db.run(c"INSERT INTO stream(team_id,kind,ref_id,source,summary,index_text,payload,at)
        SELECT team_id,?,?,?,?,'','{}',? FROM ledger_roster WHERE agent=? LIMIT 1",
        &[Text(kind),Text(id),Text(actor),Text(&summary),Integer(now()),Text(actor)])
}

pub fn ask(db: &Database, dispatch: i64, actor: &str, args: &Value, job: Option<&str>) -> Result<Value, String> {
    if let Some(message) = restriction(db, dispatch, true)? {
        return Ok(json!({"decision":message}));
    }
    let valid = |value: &Value| value.as_str().is_some_and(|text| !text.trim().is_empty() && !text.contains('\0'));
    if !valid(&args["background"]) || !valid(&args["question"]) || args.to_string().len()>32768 ||
        !args["options"].as_array().is_some_and(|items| items.len()>=2 && items.iter().all(valid)) {
        return Err("arguments".into());
    }
    let number = db.integer(c"SELECT count(*)+1 FROM records WHERE key GLOB 'question:Q-*'", &[])?.ok_or("question counter")?;
    let id = format!("Q-{number:04}");
    let member = db.integer(c"SELECT 1 FROM team_dispatch WHERE id=? AND json_extract(context,'$.goalId') IS NOT NULL",&[Integer(dispatch)])?.is_some();
    let question = json!({"id":id,"agent":actor,"dispatch":dispatch,"goal":policy_goal(db,dispatch)?,
        "background":args["background"],"question":args["question"],"options":args["options"],
        "job":job,"member":member,"created_at":now()});
    db.run(c"INSERT INTO records(key,value) VALUES(?,?)", &[Text(&format!("question:{id}")),Text(&question.to_string())])?;
    notify_peers(db, &question, "question")?;
    Ok(json!({"question_id":id,"waiting":job.is_none()}))
}

pub fn for_dispatch(db: &Database, dispatch: i64) -> Result<Option<Value>, String> {
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key GLOB 'question:Q-*'
        AND json_extract(value,'$.dispatch')=? AND json_extract(value,'$.job') IS NULL),'null')", &[Integer(dispatch)])?;
    serde_json::from_str(&raw).map_err(|error| error.to_string())
}

pub fn reply(question: &Value) -> String {
    let source = if question["automatic"]==true { "系统按提问策略处理了" } else { "用户已回复" };
    format!("\n{source} {}，请据此继续工作。背景：{}\n问题：{}\n选项：{}\n答复：{}",
        question["id"],question["background"],question["question"],question["options"],question["answer"])
}

fn answer(db: &Database, generation: i64, id: &str, text: &str, automatic: bool) -> Result<(),String> {
    let key = format!("question:{id}");
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=? AND json_type(value,'$.answer') IS NULL),'null')", &[Text(&key)])?;
    let mut question: Value = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    if question.is_null() || !id.starts_with("Q-") { return Err("Goal: 问题不存在或已处理".into()); }
    question["answer"]=json!(text);
    question["automatic"]=json!(automatic);
    question["answered_at"]=json!(now());
    db.run(c"UPDATE records SET value=? WHERE key=?", &[Text(&question.to_string()), Text(&key)])?;
    notify_peers(db, &question, "question_answer")?;
    if let Some(job)=question["job"].as_str() {
        crate::async_tools::save_result(db,job,&json!({"ok":true,"text":reply(&question)}))?;
    } else if question["member"]!=true {
        let agent = question["agent"].as_str().ok_or("missing question agent")?;
        if db.integer(c"SELECT 1 FROM team_dispatch WHERE id=? AND generation=? AND status IN ('claimed','finished')
            AND EXISTS(SELECT 1 FROM ledger_roster WHERE agent=? AND active=1)",
            &[Integer(question["dispatch"].as_i64().ok_or("missing dispatch")?),Integer(generation),Text(agent)])?.is_some() {
            crate::delivery::enqueue(db,generation,agent,crate::delivery::Delivery::Preload,
                json!({"replyMode":"user_chat","prompt":reply(&question),"policyGoal":question["goal"]}))?;
        }
    }
    Ok(())
}

pub fn resolve_pending(db: &Database, generation: i64, goal: Option<&str>) -> Result<(),String> {
    resolve(db,generation,goal,if goal.is_some() { NON_BLOCKING } else { DISABLED })
}

pub fn expire_goal(db: &Database, generation: i64, goal: &str) -> Result<(),String> {
    resolve(db,generation,Some(goal),"目标已截止，此问题已失效。")
}

pub fn supersede(db: &Database, generation: i64, goal: &str) -> Result<(),String> {
    resolve(db,generation,Some(goal),"目标已修改，此问题已失效。请按最新目标继续。")
}

fn resolve(db: &Database, generation: i64, goal: Option<&str>, message: &str) -> Result<(),String> {
    let raw=db.text(c"SELECT json_group_array(json_extract(value,'$.id')) FROM records WHERE key GLOB 'question:Q-*'
        AND json_type(value,'$.answer') IS NULL AND (?='' OR json_extract(value,'$.goal')=?)",
        &[Text(goal.unwrap_or("")),Text(goal.unwrap_or(""))])?;
    for id in serde_json::from_str::<Vec<String>>(&raw).map_err(|error|error.to_string())? {
        answer(db,generation,&id,message,true)?;
    }
    Ok(())
}

pub fn control(db: &Database, generation: i64, command: &str) -> Result<(),String> {
    match command {
        "questions on" => db.run(c"DELETE FROM records WHERE key='questions-disabled'", &[]),
        "questions off" => {
            db.run(c"INSERT OR REPLACE INTO records(key,value) VALUES('questions-disabled','true')",&[])?;
            resolve_pending(db,generation,None)
        }
        _ => {
            let (id,raw)=command.strip_prefix("answer ").and_then(|args|args.split_once(' ')).ok_or("Goal: 无效问题指令")?;
            let text=serde_json::from_str::<String>(raw).map_err(|_|"Goal: 无效答复")?;
            if text.trim().is_empty() || text.contains('\0') || text.len()>16384 { return Err("Goal: 答复为空或过长".into()); }
            answer(db,generation,id,text.trim(),false)
        }
    }
}
