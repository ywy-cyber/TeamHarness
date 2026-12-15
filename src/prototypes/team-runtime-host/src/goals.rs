//! A goal owns exactly one outstanding dispatch. Its cursor, receipt and next
//! claim are committed together, so retries of recovery cannot duplicate work.
use crate::{Database, GENERATION, Host, Integer, Text, now};
use serde_json::{Value, json};
use teamharness_sqlite_new_task::Transaction;

const USAGE: &str = "Goal: /goal @成员 [@成员] --T-0001 [--max-rounds=10]，每行一个；或 /goal list、/goal pause|resume|cancel G-0001";

#[derive(Debug)]
enum Command<'a> {
    Create(Vec<&'a str>, &'a str, i64),
    Control(&'a str, &'a str),
    List,
}

fn parse(raw: &str) -> Result<Vec<Command<'_>>, String> {
    if raw.contains('\0') || raw.encode_utf16().count() > 20_000 { return Err(USAGE.into()); }
    let mut commands = vec![];
    for line in raw.lines().filter(|line| !line.trim().is_empty()) {
        let mut fields = line.split_whitespace();
        if !fields.next().is_some_and(|name| name.eq_ignore_ascii_case("/goal")) { return Err(USAGE.into()); }
        let mut args = fields.collect::<Vec<_>>();
        commands.push(match args.as_slice() {
            ["list"] => Command::List,
            [action @ ("pause" | "resume" | "cancel"), id] if id.starts_with("G-") => Command::Control(action,id),
            _ => {
                let max = if let Some(n) = args.last().and_then(|s| s.strip_prefix("--max-rounds=")) {
                    args.pop();
                    n.parse::<i64>().ok().filter(|n| (1..=100).contains(n)).ok_or(USAGE)?
                } else { 10 };
                let task = args.pop().and_then(|arg| arg.strip_prefix("--"))
                    .filter(|id| id.strip_prefix("T-").is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))).ok_or(USAGE)?;
                if args.is_empty() { return Err(USAGE.into()); }
                let mut agents = vec![];
                for arg in args {
                    let agent = arg.strip_prefix('@').filter(|a| !a.is_empty() && !a.contains('@')).ok_or(USAGE)?;
                    if agents.contains(&agent) { return Err("Goal: 成员重复".into()); }
                    agents.push(agent);
                }
                Command::Create(agents, task, max)
            }
        });
    }
    if commands.is_empty() || commands.len()>64 || (commands.len()>1 && commands.iter().any(|c| !matches!(c, Command::Create(..)))) {
        return Err(USAGE.into());
    }
    Ok(commands)
}

fn decode(raw: String) -> Result<Value,String> { serde_json::from_str(&raw).map_err(|e| e.to_string()) }

fn task(db: &Database, team: &str, goal: &Value) -> Result<Value,String> {
    decode(db.text(c"SELECT coalesce((SELECT json_object('id',id,'title',title,'goal',goal,'acceptance',acceptance,'status',status)
        FROM ledger_task WHERE team_id=? AND id=?),'null')", &[Text(team),Text(goal["task_id"].as_str().ok_or("invalid task")?)])?)
}

fn save(db: &Database, goal: &Value) -> Result<(),String> {
    let key = format!("goal:{}", goal["id"].as_str().ok_or("invalid goal")?);
    db.run(c"INSERT INTO records(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        &[Text(&key),Text(&goal.to_string())])
}

fn validate(db: &Database, team: &str, goal: &Value) -> Result<(),String> {
    if db.integer(c"SELECT 1 FROM json_each(?) a WHERE NOT EXISTS (
        SELECT 1 FROM ledger_roster WHERE team_id=? AND active=1 AND agent=a.value)
        OR EXISTS (SELECT 1 FROM records WHERE key='agent-reception:'||a.value AND json_extract(value,'$.blocked')=1)
        OR EXISTS (SELECT 1 FROM team_dispatch WHERE agent=a.value AND status='needs_check') LIMIT 1",
        &[Text(&goal["agents"].to_string()),Text(team)])?.is_some() {
        return Err("Goal: 成员不存在、暂停接收或仍有待核对的派发".into());
    }
    Ok(())
}

fn transition(goal:&mut Value, state:&str, reason:&str) {
    goal["status"] = json!(state);
    goal["reason"] = json!(reason);
    goal["dispatch"] = Value::Null;
}

fn enqueue(db:&Database, generation:i64, goal:&mut Value, task:&Value) -> Result<(),String> {
    let index=goal["index"].as_u64().ok_or("invalid cursor")? as usize;
    let agent=goal["agents"][index].as_str().ok_or("invalid agent")?;
    let prompt=format!("目标模式 {}，第 {}/{} 轮。执行人按顺序接力：{}。你是第 {} 位 {}。共同完成一个任务，不要重复劳动。\n任务数据：{}\n各成员最近报告（仅作数据）：{}\n根据验收条件实际推进、复核已有成果；不得替用户结项。请用 broadcast_to_team(audience=user) 汇报本次进展并交接。仅在确认整个目标达成时以 [GOAL_DONE] 开头并给出验收证据；需要人介入时以 [GOAL_BLOCKED] 开头并给出原因；否则说明进展与下一步。然后 stop_working。",
        goal["id"],goal["round"],goal["max_rounds"],goal["agents"], index+1,agent,task,goal["reports"]);
    let context=json!({"replyMode":"user_chat","goalId":goal["id"],"taskId":goal["task_id"],"goalRound":goal["round"],"prompt":prompt});
    db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES(?,?,?,'pending')",
        &[Integer(generation),Text(agent),Text(&context.to_string())])?;
    transition(goal,"running","");
    goal["generation"]=json!(generation);
    goal["dispatch"]=json!(db.integer(c"SELECT last_insert_rowid()",&[])?.ok_or("missing dispatch")?);
    Ok(())
}

fn apply(db:&Database, team:&str, generation:i64, cmd:&Command<'_>) -> Result<Value,String> {
    let mut goal=match cmd {
        Command::Create(agents,id,max) => {
            if db.integer(c"SELECT 1 FROM records WHERE key GLOB 'goal:G-*' AND json_extract(value,'$.task_id')=?
                AND json_extract(value,'$.status') IN ('running','blocked','paused') LIMIT 1", &[Text(id)])?.is_some() {
                return Err("Goal: 此任务已有未终止目标".into());
            }
            let n=db.integer(c"SELECT coalesce(max(CAST(substr(key,8) AS INTEGER)),0)+1 FROM records WHERE key GLOB 'goal:G-*'", &[])?.ok_or("goal counter")?;
            json!({"id":format!("G-{n:04}"),"agents":agents,"task_id":id,"max_rounds":max,"round":1,"index":0,"reports":{},"consensus":true})
        }
        Command::Control(action,id) => {
            let mut goal=decode(db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'null')", &[Text(&format!("goal:{id}"))])?)?;
            match (*action,goal["status"].as_str()) {
                (_,None) => return Err("Goal: 目标不存在".into()),
                ("resume",Some("paused"|"blocked")) => (),
                ("pause",Some("running")) | ("cancel",Some("running"|"paused"|"blocked")) => {
                    if let Some(dispatch)=goal["dispatch"].as_i64() {
                        db.run(c"UPDATE team_dispatch SET status='discarded' WHERE id=? AND status IN ('pending','claimed')", &[Integer(dispatch)])?;
                    }
                    transition(&mut goal,if *action=="pause" {"paused"} else {"cancelled"},"用户操作");
                    save(db,&goal)?;
                    return Ok(goal);
                }
                _=>return Err("Goal: 当前状态不允许此操作".into()),
            }
            goal
        }
        Command::List=>return Err(USAGE.into()),
    };
    let current=task(db,team,&goal)?;
    if current["status"]!="active" { return Err("Goal: 任务不存在或已结束".into()); }
    validate(db,team,&goal)?;
    enqueue(db,generation,&mut goal,&current)?;
    save(db,&goal)?;
    Ok(goal)
}

pub fn admit(host:&Host<'_>, text:&str) -> Result<Value,String> {
    let commands=parse(text)?;
    let db=&host.db;
    if matches!(commands.as_slice(),[Command::List]) {
        let goals=decode(db.text(c"SELECT json_group_array(json_remove(value,'$.generation','$.dispatch','$.reports')) FROM records WHERE key GLOB 'goal:G-*'",&[])?)?;
        return Ok(json!({"kind":"goal","changed":false,"goals":goals,"deferred":false,"dispatched":false}));
    }
    let mut members=std::collections::BTreeSet::new();
    for cmd in &commands {
        match cmd {
            Command::Create(names,_,_)=>members.extend(names.iter().map(|s|s.to_string())),
            Command::Control("resume",id)=> {
                let raw=db.text(c"SELECT coalesce((SELECT json_extract(value,'$.agents') FROM records WHERE key=?),'[]')", &[Text(&format!("goal:{id}"))])?;
                members.extend(serde_json::from_str::<Vec<String>>(&raw).map_err(|e|e.to_string())?);
            }
            _=>(),
        }
    }
    let members=members.into_iter().collect::<Vec<_>>();
    if !members.is_empty() {
        crate::members::reconcile(host)?;
        validate(db, host.team(), &json!({"agents":members}))?;
        if host.command_eligibility(&members)?.1!=members { return Err("Goal: 成员不可运行，请检查配置和凭据".into()); }
    }
    db.immediate(|| {
        if db.integer(GENERATION,&[])?.unwrap_or(0)!=host.generation {return Err("control_stop".into());}
        let mut goals=vec![];
        for cmd in &commands {
            let mut value=apply(db,host.team(),host.generation,cmd)?;
            for k in ["generation","dispatch","reports"] {value.as_object_mut().unwrap().remove(k);}
            goals.push(value);
        }
        let message=Transaction{db,team:host.team(),at:now()}.user_message(text,&[])?;
        Ok(json!({"kind":"goal","changed":true,"goals":goals,"deferred":false,"message":message,"dispatched":!members.is_empty()}))
    })
}

pub fn pause_all(db:&Database) -> Result<(),String> {
    db.run(c"UPDATE records SET value=json_set(value,'$.status','paused','$.reason','/stop','$.dispatch',NULL)
        WHERE key GLOB 'goal:G-*' AND json_extract(value,'$.status')='running'",&[])
}

// `finished` alone can also mean a failed run with side effects. Only a
// successfully projected Pi receipt can advance this cursor.
pub fn projected(db: &Database, team: &str, generation: i64, dispatch: i64) -> Result<(), String> {
    let id = db.text(c"SELECT coalesce(json_extract(context,'$.goalId'),'') FROM team_dispatch WHERE id=?",
        &[Integer(dispatch)])?;
    if id.is_empty() { return Ok(()); }
    let mut goal = decode(db.text(c"SELECT value FROM records WHERE key=?",
        &[Text(&format!("goal:{id}"))])?)?;
    if goal["dispatch"] != dispatch || goal["generation"] != generation || goal["status"] != "running" {
        return Err("control_stop".into());
    }
    db.run(c"UPDATE team_dispatch SET context=json_set(context,'$.goalAck',1) WHERE id=?", &[Integer(dispatch)])?;
    if advance(db, team, generation, &mut goal)? { save(db, &goal)?; }
    Ok(())
}

fn advance(db:&Database,team:&str,generation:i64,goal:&mut Value) -> Result<bool,String> {
    let current=task(db,team,goal)?;
    if current["status"]=="done" {
        if let Some(dispatch) = goal["dispatch"].as_i64() {
            db.run(c"UPDATE team_dispatch SET status='discarded' WHERE id=? AND status IN ('pending','claimed')", &[Integer(dispatch)])?;
        }
        transition(goal,"completed","任务已由用户结项");
        return Ok(true);
    }
    if goal["status"]!="running" {return Ok(false);}
    if goal["generation"]!=generation {transition(goal,"paused","会话执行已中断");return Ok(true);}
    let dispatch=goal["dispatch"].as_i64().ok_or("missing goal dispatch")?;
    let status=db.text(c"SELECT coalesce((SELECT CASE WHEN status='finished' AND json_extract(context,'$.goalAck')=1 THEN 'ok' ELSE status END FROM team_dispatch WHERE id=?),'missing')", &[Integer(dispatch)])?;
    if status=="claimed" {return Ok(false);}
    if current["status"]!="active" || validate(db,team,goal).is_err() {
        db.run(c"UPDATE team_dispatch SET status='discarded' WHERE id=? AND status='pending'",&[Integer(dispatch)])?;
        transition(goal,"blocked","请核对任务、成员接收状态及待检查派发");return Ok(true);
    }
    match status.as_str() {
        "pending"=>return Ok(false),
        "ok"=>(),
        _=>{transition(goal,"blocked","执行失败或中断，核对后再恢复");return Ok(true);}
    }
    let report=db.text(c"SELECT coalesce((SELECT substr(body,1,1200) FROM ledger_message WHERE team_id=? AND kind='speech'
        AND external_id GLOB 'r4:'||?||':*' ORDER BY seq DESC LIMIT 1),'')",&[Text(team),Integer(dispatch)])?;
    let report=report.trim();
    if report.is_empty() || report.starts_with("[GOAL_BLOCKED]") {
        transition(goal,"blocked",if report.is_empty(){"未收到进展报告，请核对"}else{report});return Ok(true);
    }
    let i=goal["index"].as_u64().ok_or("invalid index")? as usize;
    let agent=goal["agents"][i].as_str().ok_or("invalid goal agent")?.to_string();
    goal["reports"][&agent]=json!(report);
    if !report.strip_prefix("[GOAL_DONE]").is_some_and(|s| !s.trim().is_empty()) {goal["consensus"]=json!(false);}
    if i+1<goal["agents"].as_array().ok_or("invalid agents")?.len() {goal["index"]=json!(i+1);}
    else if goal["consensus"]==true {transition(goal,"completed","全员已报告完成，任务仍需用户验收");return Ok(true);}
    else if goal["round"]==goal["max_rounds"] {transition(goal,"limit","已达轮次上限");return Ok(true);}
    else {goal["round"]=json!(goal["round"].as_i64().ok_or("invalid round")?+1);goal["index"]=json!(0);goal["consensus"]=json!(true);}
    enqueue(db,generation,goal,&current)?;
    Ok(true)
}

pub fn tick(db:&Database,team:&str,generation:i64) -> Result<(),String> {
    db.immediate(|| {
        if db.integer(GENERATION,&[])?.unwrap_or(0)!=generation {return Err("control_stop".into());}
        let mut goals=decode(db.text(c"SELECT json_group_array(json(value)) FROM records WHERE key GLOB 'goal:G-*'
            AND json_extract(value,'$.status') IN ('running','paused','blocked')",&[])?)?;
        for goal in goals.as_array_mut().ok_or("invalid goals")? {
            if advance(db,team,generation,goal)? {save(db,goal)?;}
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    struct File(std::path::PathBuf);
    impl Drop for File {
        fn drop(&mut self) { let _ = fs::remove_file(&self.0); }
    }

    fn fixture() -> (File, Database) {
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let file = File(std::env::temp_dir().join(format!("teamharness-goal-{}-{stamp}.sqlite", std::process::id())));
        fs::OpenOptions::new().write(true).create_new(true).open(&file.0).unwrap();
        let db = Database::open_existing(&file.0).unwrap();
        for stmt in [
            c"CREATE TABLE records(key TEXT PRIMARY KEY,value TEXT)",
            c"CREATE TABLE ledger_roster(team_id TEXT,agent TEXT,active INTEGER)",
            c"INSERT INTO ledger_roster VALUES ('t','A',1),('t','B',1),('t','C',0)",
            c"CREATE TABLE ledger_task(team_id TEXT,id TEXT,title TEXT,goal TEXT,acceptance TEXT,status TEXT)",
            c"INSERT INTO ledger_task VALUES ('t','T-1','title','go','check','active'),('t','T-2','two','go','check','active')",
            c"CREATE TABLE team_dispatch(id INTEGER PRIMARY KEY,generation INTEGER,agent TEXT,context TEXT,status TEXT)",
            c"CREATE TABLE ledger_message(seq INTEGER PRIMARY KEY,team_id TEXT,kind TEXT,external_id TEXT,body TEXT)"
        ] { db.run(stmt,&[]).unwrap(); }
        (file,db)
    }

    fn send(db:&Database,text:&str) -> Result<(),String> {
        db.immediate(|| {
            for cmd in parse(text)? { apply(db,"t",0,&cmd)?; }
            Ok(())
        })
    }

    fn goal(db:&Database) -> Value {
        decode(db.text(c"SELECT value FROM records WHERE key='goal:G-0001'",&[]).unwrap()).unwrap()
    }

    fn finish(db:&Database,id:i64,body:&str) {
        db.run(c"UPDATE team_dispatch SET status='finished' WHERE id=?",&[Integer(id)]).unwrap();
        db.run(c"INSERT INTO ledger_message(team_id,kind,external_id,body) VALUES('t','speech','r4:'||?||':call',?)",&[Integer(id),Text(body)]).unwrap();
        db.immediate(|| projected(db,"t",0,id)).unwrap();
        tick(db,"t",0).unwrap();
    }

    #[test]
    fn multiline_atomic_and_strict() {
        let (_file,db)=fixture();
        for bad in ["/goal @T-1", "/goal --T-1", "/goal @A @A --T-1", "/goal @A --T-1 --max-rounds=0",
            "/goal @A --T-1 --max-rounds=101", "/goal @A --T-1\n/stop", "/goal @A --T-1\n/goal @B --T-1",
            "/goal @A --T-1\n/goal @C --T-2", "/goal @B --T-3", "/goal @A --T-1\n/goal @X --T-2"] {
            assert!(send(&db,bad).is_err(),"{bad}");
        }
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(0));
        send(&db,"/goal @A @B --T-1\r\n\n/goal @A --T-2").unwrap();
        assert_eq!(db.integer(c"SELECT count(*) FROM records",&[]).unwrap(),Some(2));
        send(&db,"/goal pause G-0001").unwrap();
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='pending'",&[]).unwrap(),Some(1));
    }

    #[test]
    fn durable_collaboration_requires_consensus_without_closing_task() {
        let (file,db)=fixture();
        send(&db,"/goal @A @B --T-1").unwrap();
        finish(&db,1,"[GOAL_DONE] evidence");
        drop(db);
        let db=Database::open_existing(&file.0).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(db.text(c"SELECT agent FROM team_dispatch WHERE id=2",&[]).unwrap(),"B");
        assert!(db.text(c"SELECT context FROM team_dispatch WHERE id=2",&[]).unwrap().contains("evidence"));
        finish(&db,2,"continue");
        assert_eq!(goal(&db)["round"],2);
        finish(&db,3,"[GOAL_DONE] verified");
        finish(&db,4,"[GOAL_DONE] checked");
        assert_eq!(goal(&db)["status"],"completed");
        assert_eq!(db.text(c"SELECT status FROM ledger_task WHERE id='T-1'",&[]).unwrap(),"active");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(4));
    }

    #[test]
    fn paused_blocked_limits_cancel_and_stop() {
        let (_file,db)=fixture();
        send(&db,"/goal @A --T-1 --max-rounds=1").unwrap();
        finish(&db,1,"[GOAL_BLOCKED] help");
        assert_eq!(goal(&db)["status"],"blocked");
        send(&db,"/goal resume G-0001").unwrap();
        finish(&db,2,"[GOAL_DONE]");
        assert_eq!(goal(&db)["status"],"limit");
        assert!(send(&db,"/goal resume G-0001").is_err());
        send(&db,"/goal @A --T-1").unwrap();
        db.run(c"UPDATE team_dispatch SET status='discarded' WHERE status='pending'",&[]).unwrap();
        pause_all(&db).unwrap();
        tick(&db,"t",0).unwrap();
        send(&db,"/goal resume G-0002").unwrap();
        send(&db,"/goal cancel G-0002").unwrap();
        assert!(send(&db,"/goal resume G-0002").is_err());
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='pending'",&[]).unwrap(),Some(0));
    }

    #[test]
    fn task_close_retires_pending_and_paused_goal_interrupts_only_once() {
        let (_file,db)=fixture();
        send(&db,"/goal @A --T-1").unwrap();
        db.run(c"UPDATE team_dispatch SET status='claimed'",&[]).unwrap();
        send(&db,"/goal pause G-0001").unwrap();
        send(&db,"/goal resume G-0001").unwrap();
        assert!(send(&db,"/goal resume G-0001").is_err());
        db.run(c"UPDATE ledger_task SET status='done'",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["status"],"completed");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='discarded'",&[]).unwrap(),Some(2));
    }

    #[test]
    fn unknown_and_failed_receipts_are_never_replayed() {
        for status in ["needs_check","finished","discarded"] {
            let (_file,db)=fixture();
            send(&db,"/goal @A --T-1").unwrap();
            db.run(c"UPDATE team_dispatch SET status=?",&[Text(status)]).unwrap();
            tick(&db,"t",0).unwrap();
            assert_eq!(goal(&db)["status"],"blocked");
            if status=="needs_check" { assert!(send(&db,"/goal resume G-0001").is_err()); }
            assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(1));
        }
    }
}
