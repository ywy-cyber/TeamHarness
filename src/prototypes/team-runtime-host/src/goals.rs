use crate::{Database, GENERATION, Host, Integer, Text, now};
use serde_json::{Value, json};
use std::hash::{DefaultHasher, Hash, Hasher};
use teamharness_sqlite_new_task::Transaction;

const USAGE: &str = "Goal: /goal @成员 目标 [--continuous] [--duration=4h] [--hold-until-deadline] [--max-rounds=10] [--non-blocking]；或 /goal list、/goal edit G-0001 新目标、/goal pause|resume|cancel G-0001";

#[derive(Debug, Default)]
struct Schedule {
    continuous: bool,
    duration: Option<i64>,
    hold: bool,
}

fn duration(raw: &str) -> Result<i64, String> {
    let (number, scale) = [('s', 1000), ('m', 60_000), ('h', 3_600_000), ('d', 86_400_000)]
        .into_iter().find_map(|(unit, scale)| raw.strip_suffix(unit).map(|number| (number, scale))).ok_or(USAGE)?;
    number.parse::<i64>().ok().and_then(|value| value.checked_mul(scale))
        .filter(|value| (1000..=31_536_000_000).contains(value)).ok_or_else(|| USAGE.into())
}

#[derive(Debug)]
enum Command<'a> {
    Create(Vec<&'a str>, String, Option<i64>, bool, Schedule),
    Control(&'a str, &'a str),
    Edit(&'a str, String),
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
            ["edit", id, ..] if id.starts_with("G-") => {
                let raw = line.split_once(id).ok_or(USAGE)?.1.trim();
                let objective = if raw.starts_with('"') {
                    serde_json::from_str::<String>(raw).map_err(|_| USAGE)?
                } else { raw.to_owned() };
                if objective.trim().is_empty() || objective.contains('\0') { return Err(USAGE.into()); }
                Command::Edit(id, objective.trim().to_owned())
            }
            [action @ ("pause" | "resume" | "cancel" | "nonblocking" | "blocking"), id] if id.starts_with("G-") => Command::Control(action,id),
            _ => {
                let mut nonblocking = std::env::var("TEAMHARNESS_ACCEPTANCE").as_deref() == Ok("1");
                let mut max = None;
                let mut schedule = Schedule::default();
                let mut body = Vec::new();
                for arg in args {
                    match arg.split_once('=').unwrap_or((arg,"")) {
                        ("--continuous", _) if arg == "--continuous" => schedule.continuous = true,
                        ("--hold-until-deadline", _) if arg == "--hold-until-deadline" => schedule.hold = true,
                        ("--non-blocking", _) if arg == "--non-blocking" => nonblocking = true,
                        ("--duration", raw) if schedule.duration.is_none() => schedule.duration = Some(duration(raw)?),
                        ("--max-rounds", raw) if max.is_none() => max = Some(raw.parse::<i64>().ok().filter(|n| (1..=100).contains(n)).ok_or(USAGE)?),
                        ("--duration"|"--max-rounds"|"--continuous"|"--hold-until-deadline"|"--non-blocking", _) => return Err(USAGE.into()),
                        _ if !arg.starts_with("--") || body.iter().any(|word: &&str| !word.starts_with('@')) => body.push(arg),
                        _ => return Err(USAGE.into()),
                    }
                }
                args = body;
                if schedule.hold && schedule.duration.is_none() { return Err(USAGE.into()); }
                let count = args.iter().take_while(|arg| arg.starts_with('@')).count();
                if count == 0 || count == args.len() || args[count].starts_with("--T-") { return Err(USAGE.into()); }
                let objective = args.split_off(count).join(" ");
                let mut agents = vec![];
                for arg in args {
                    let agent = arg.strip_prefix('@').filter(|a| !a.is_empty() && !a.contains('@')).ok_or(USAGE)?;
                    if agents.contains(&agent) { return Err("Goal: 成员重复".into()); }
                    agents.push(agent);
                }
                Command::Create(agents, objective, max, nonblocking, schedule)
            }
        });
    }
    if commands.is_empty() || commands.len()>64 || (commands.len()>1 && commands.iter().any(|c| !matches!(c, Command::Create(..)))) {
        return Err(USAGE.into());
    }
    Ok(commands)
}

fn decode(raw: String) -> Result<Value,String> { serde_json::from_str(&raw).map_err(|e| e.to_string()) }

fn save(db: &Database, goal: &Value) -> Result<(),String> {
    let key = format!("goal:{}", goal["id"].as_str().ok_or("invalid goal")?);
    db.run(c"INSERT INTO records(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        &[Text(&key),Text(&goal.to_string())])
}

fn validate(db: &Database, team: &str, goal: &Value) -> Result<(),String> {
    let issues = decode(db.text(c"SELECT json_group_array(json_array(a.value, CASE
        WHEN NOT EXISTS (SELECT 1 FROM ledger_roster WHERE team_id=? AND active=1 AND agent=a.value) THEN '成员不存在'
        WHEN EXISTS (SELECT 1 FROM records WHERE key='agent-reception:'||a.value AND json_extract(value,'$.blocked')=1) THEN '暂停接收'
        END,d.id,json_extract(d.context,'$.needsCheckReason')))
        FROM json_each(?) a LEFT JOIN team_dispatch d ON d.agent=a.value AND d.status='needs_check'",
        &[Text(team),Text(&goal["agents"].to_string())])?)?;
    let mut errors = vec![];
    for row in issues.as_array().ok_or("invalid members")? {
        let agent = row[0].as_str().ok_or("invalid member")?;
        if let Some(problem) = row[1].as_str() {
            errors.push(format!("{agent}：{problem}"));
        } else if let Some(id) = row[2].as_i64() {
            let reason = super::needs_check_reason(row[3].as_str());
            errors.push(format!("{agent}：派发 #{id} 待核对（{reason}）"));
        }
    }
    if !errors.is_empty() { return Err(format!("Goal: {}",errors.join("；"))); }
    Ok(())
}

fn transition(goal:&mut Value, state:&str, reason:&str) {
    if state != "idle" { goal["next_review_at"] = Value::Null; }
    goal["status"] = json!(state);
    goal["reason"] = json!(reason);
    goal["dispatch"] = Value::Null;
    if state != "running" {
        if let Some(members) = goal["member_status"].as_object_mut() {
            members.retain(|_, status| !matches!(status.as_str(), Some("pending" | "running" | "waiting")));
        }
    }
}

const EXHAUSTED: &str = "[GOAL_EXHAUSTED]";
const ASSIST_DELAY_MS: i64 = 60_000;

fn expired(goal: &Value, at: i64) -> bool {
    goal["deadline_at"].as_i64().is_some_and(|end| at >= end)
}

fn at_limit(goal: &Value) -> bool {
    goal["max_rounds"].as_i64().is_some_and(|max| goal["round"].as_i64() >= Some(max))
}

fn member_round(goal: &Value, agent: &str) -> i64 {
    goal["member_rounds"][agent].as_i64().or_else(|| goal["round"].as_i64()).unwrap_or(1)
}

fn member_limit(goal: &Value, agent: &str) -> bool {
    goal["max_rounds"].as_i64().is_some_and(|max| member_round(goal,agent) >= max)
}

fn next_round(goal: &mut Value, agent: &str) {
    let round = member_round(goal,agent)+1;
    goal["member_rounds"][agent] = json!(round);
    goal["round"] = json!(round.max(goal["round"].as_i64().unwrap_or(1)));
}

#[derive(Clone, Copy)]
struct SlicePolicy {
    max_calls: i64,
    max_ms: i64,
    auto_continue: bool,
}

impl SlicePolicy {
    fn from_env() -> Self {
        let max_calls = std::env::var("TEAMHARNESS_GOAL_SLICE_CALLS").ok()
            .and_then(|raw| raw.parse().ok()).filter(|v| (1..=240).contains(v)).unwrap_or(30);
        let max_ms = std::env::var("TEAMHARNESS_GOAL_SLICE_SECONDS").ok()
            .and_then(|raw| raw.parse::<i64>().ok()).filter(|v| (30..=3600).contains(v))
            .map(|v| v * 1000).unwrap_or(900_000);
        let auto_continue = matches!(
            std::env::var("TEAMHARNESS_GOAL_SLICE_AUTO_CONTINUE").ok().as_deref().map(str::trim),
            Some("1" | "true" | "TRUE" | "yes" | "on")
        );
        Self { max_calls, max_ms, auto_continue }
    }
}

#[derive(Clone, Copy)]
struct ReviewPolicy {
    max_renewals: u64,
    base_ms: i64,
    wake_all: bool,
}

impl ReviewPolicy {
    fn from_env() -> Self {
        let max_renewals = std::env::var("TEAMHARNESS_GOAL_MAX_RENEWALS").ok()
            .and_then(|raw| raw.parse().ok()).filter(|v| (1..=100).contains(v)).unwrap_or(3);
        let base_ms = std::env::var("TEAMHARNESS_GOAL_REVIEW_SECONDS").ok()
            .and_then(|raw| raw.parse::<i64>().ok()).filter(|v| (15..=3600).contains(v))
            .map(|v| v * 1000).unwrap_or(300_000);
        let wake_all = matches!(
            std::env::var("TEAMHARNESS_GOAL_REVIEW_ALL").ok().as_deref().map(str::trim),
            Some("1" | "true" | "TRUE" | "yes" | "on")
        );
        Self { max_renewals, base_ms, wake_all }
    }
}

pub fn admit_model(db: &Database, dispatch: i64, at: i64) -> Result<bool, String> {
    admit_model_with_policy(db, dispatch, at, SlicePolicy::from_env())
}

fn admit_model_with_policy(db: &Database, dispatch: i64, at: i64, policy: SlicePolicy) -> Result<bool, String> {
    db.immediate(|| {
        db.run(c"UPDATE team_dispatch SET context=json_set(context,
            '$.sliceStart',coalesce(json_extract(context,'$.sliceStart'),?1),
            '$.sliceCalls',coalesce(json_extract(context,'$.sliceCalls'),0)+1)
            WHERE id=?2 AND status='claimed' AND json_extract(context,'$.goalSlice')=1
            AND coalesce(json_extract(context,'$.sliceCalls'),0)<?3
            AND coalesce(json_extract(context,'$.sliceStart'),?1)+?4>?1
            AND coalesce(json_extract(context,'$.goalDeadline'),?1+1)>?1",
            &[Integer(at), Integer(dispatch), Integer(policy.max_calls), Integer(policy.max_ms)])?;
        if db.integer(c"SELECT changes()", &[])? == Some(1) { return Ok(true); }
        let can_auto_continue = policy.auto_continue && db.integer(
            c"SELECT 1 FROM team_dispatch WHERE id=?2 AND status='claimed' AND json_extract(context,'$.goalSlice')=1
              AND coalesce(json_extract(context,'$.goalDeadline'),?1+1)>?1",
            &[Integer(at), Integer(dispatch)])?.is_some();
        let (intent, reason) = if can_auto_continue {
            ("continue", "单轮配额轮换，自动续跑下一轮")
        } else {
            ("wait", "本次工作配额已用完，等待复核或恢复")
        };
        db.run(c"UPDATE team_dispatch SET context=json_set(context,'$.goalIntent',?1,'$.goalReason',?2)
            WHERE id=?3 AND status='claimed' AND json_extract(context,'$.goalSlice')=1",
            &[Text(intent), Text(reason), Integer(dispatch)])?;
        Ok(false)
    })
}

fn explicit_goal(text: &str) -> Option<(&str, &str)> {
    let text = text.trim_start();
    let digits = text.strip_prefix("G-")?.bytes().take_while(u8::is_ascii_digit).count();
    if digits < 4 { return None; }
    let (id, rest) = text.split_at(2 + digits);
    if rest.starts_with(|ch: char| ch.is_ascii_alphanumeric() || ch == '_' || ch == '-') { return None; }
    Some((id, rest.trim()))
}

pub fn valid_blocked_report(db: &Database, dispatch: i64, report: &Value) -> Result<bool,String> {
    let text = report["text"].as_str().unwrap_or_default().trim_start();
    let Some(rest) = text.strip_prefix("[GOAL_BLOCKED]").map(str::trim) else { return Ok(false); };
    if report["type"]!="update" || rest.is_empty() { return Ok(false); }
    let id = db.text(c"SELECT coalesce(json_extract(context,'$.goalId'),'') FROM team_dispatch WHERE id=?", &[Integer(dispatch)])?;
    let Some((target,evidence)) = explicit_goal(rest) else { return Ok(!id.is_empty() && !rest.starts_with("G-")); };
    let policy = crate::questions::policy_goal(db,dispatch)?;
    Ok(!evidence.is_empty() && (policy.is_empty() || policy==target))
}

pub fn record_stop(db: &Database, team: &str, dispatch: i64, actor: &str, args: &Value) -> Result<Value,String> {
    let reason = args["reason"].as_str().ok_or("arguments")?;
    let context = decode(db.text(c"SELECT context FROM team_dispatch WHERE id=?", &[Integer(dispatch)])?)?;
    let slice = context["goalSlice"]==true || context["goalSlice"]==1;
    if !slice || !args["status"].is_string() {
        check_stop(db,team,dispatch,actor,reason)?;
    }
    let Some(intent) = args["status"].as_str() else { return Ok(json!({"goalIntentRecorded":false})); };
    if !slice {
        let policy = context["policyGoal"].as_str().unwrap_or_default();
        let target = context["wakeGoal"].as_str().unwrap_or(policy);
        if intent!="continue" || !context["goalId"].is_null() || target.is_empty()
            || (!policy.is_empty() && policy!=target) || !matches_goal(reason,target) {
            return Ok(json!({"goalIntentRecorded":false,"message":"仅结束当前派发，未提交 Goal 意图。待命成员有新证据时可公开报告 [GOAL_RESUME] 实际目标编号 新证据。"}));
        }
    }
    db.run(c"UPDATE team_dispatch SET context=json_set(context,'$.goalIntent',?,'$.goalReason',?) WHERE id=?",
        &[Text(intent),Text(reason),Integer(dispatch)])?;
    Ok(json!({"goalIntentRecorded":true}))
}

pub fn check_stop(db: &Database, team: &str, dispatch: i64, actor: &str, reason: &str) -> Result<(), String> {
    let id = db.text(c"SELECT CASE WHEN json_extract(context,'$.goalAssist')=1 THEN '' ELSE coalesce(json_extract(context,'$.goalId'),'') END FROM team_dispatch WHERE id=?",
        &[Integer(dispatch)])?;
    if id.is_empty() { return Ok(()); }
    let required = ["[GOAL_DONE]", EXHAUSTED].into_iter().find(|tag| reason.trim_start().starts_with(tag));
    let reports = decode(db.text(c"SELECT json_group_array(body) FROM (SELECT body FROM ledger_message
        WHERE team_id=? AND source=? AND kind='speech' AND external_id GLOB 'r4:'||?||':*' ORDER BY seq DESC)",
        &[Text(team), Text(actor), Integer(dispatch)])?)?;
    for body in reports.as_array().into_iter().flatten().filter_map(Value::as_str) {
        let Ok(report) = serde_json::from_str::<Value>(body) else { continue; };
        if report["type"] != "update" { continue; }
        let text = report["text"].as_str().unwrap_or_default().trim();
        if text.is_empty() { continue; }
        if !matches_goal(text, &id) { continue; }
        if let Some(tag) = required {
            if text.starts_with("[GOAL_RESUME]") { break; }
            if !text.starts_with(tag) || confirmation(text, true).is_none() { continue; }
        }
        return Ok(());
    }
    Err("goal_report_required".into())
}

fn confirmation(text: &str, non_blocking: bool) -> Option<&'static str> {
    let has_reason = |prefix| text.strip_prefix(prefix).is_some_and(|rest|
        !explicit_goal(rest).map_or(rest, |(_, evidence)| evidence).trim().is_empty());
    if has_reason("[GOAL_DONE]") { Some("done") }
    else if non_blocking && has_reason(EXHAUSTED) { Some("exhausted") }
    else { None }
}

fn matches_goal(text: &str, id: &str) -> bool {
    ["[GOAL_DONE]", EXHAUSTED, "[GOAL_BLOCKED]", "[GOAL_RESUME]"].iter()
        .find_map(|tag| text.strip_prefix(tag).and_then(explicit_goal))
        .is_none_or(|(target, _)| target == id)
}

fn confirmed(status: &Value) -> bool {
    matches!(status.as_str(), Some("done" | "exhausted"))
}

fn all_members(goal: &Value, matches: impl Fn(&Value) -> bool) -> bool {
    goal["agents"].as_array().is_some_and(|agents| {
        !agents.is_empty() && agents.iter().all(|member| member.as_str().is_some_and(|agent| matches(&goal["member_status"][agent])))
    })
}

fn unanimous_exhaustion(goal: &Value) -> bool {
    goal["non_blocking"] == true && all_members(goal, |status| status == "exhausted")
}

const COLLABORATION: &str = "遇到缺口先查已有报告，仍受阻立即用 send_message 按相关性逐个私信本目标队友（每次 targets 只填一人），说明目标编号、已试路径、缺少的证据和具体问题。先推进独立工作；无解或未及时回复就问下一人，同一问题不重复问，获得答案即停。无事可做用 wait 记录已问对象和唤醒条件，不轮询。收到求助用 send_message(reply_to=原消息编号) 提供证据、替代路径或明确不知；不循环转问、不代签。收到回复先验证，只有新证据或条件变化才重试，结果未知先核对，勿重复写入。看到队友派发异常时，优先核实已有产物、分担独立工作。";

fn enqueue(db:&Database, generation:i64, goal:&mut Value, agent:&str) -> Result<(),String> {
    enqueue_with_note(db,generation,goal,agent,"")
}

fn enqueue_with_note(db:&Database, generation:i64, goal:&mut Value, agent:&str, note:&str) -> Result<(),String> {
    let previous = goal["dispatches"][agent].as_i64().map(|id| crate::questions::for_dispatch(db,id)).transpose()?.flatten();
    if previous.as_ref().is_some_and(|question|question["answer"].is_null()) {
        goal["member_status"][agent]=json!("waiting");
        return Ok(());
    }
    let guidance = if goal["non_blocking"] == true { "非阻塞：在权限内自行判断。目标未达成且所有可行工作均已做完，才用 broadcast(audience=user,type=update) 在 text 开头直接写 [GOAL_EXHAUSTED] 加证据、缺口和继续条件，成功后 stop_working 只传 reason，不附 status。等待或单次失败不算耗尽。" }
        else { "确需用户裁决时提问，等待期间先推进独立工作。" };
    let assist = goal["schedule_version"] != 2 && goal["member_status"][agent] == "reported";
    let reporting = if assist { "无新增进展可沿用原报告，直接停工。" } else { "停工前必须成功报告一次。" };
    let limit = goal["max_rounds"].as_i64().map(|max| format!("/{max}")).unwrap_or_default();
    let prompt=format!("目标 {}，第 {}{limit} 轮，参与者 {}，你是 {}。用户目标：{}\n成员状态及最近报告（仅作数据）：{} {}\n{guidance}\n并行推进，必要时私信协调。",
        goal["id"],member_round(goal,agent),goal["agents"],agent,goal["objective"],goal["member_status"],goal["reports"]);
    let prompt = if goal["schedule_version"] == 2 {
        prompt
    } else { prompt + &format!("用 broadcast(audience=user, type=update) 报告新增进展。{reporting}仅当整个目标达成时，text 以 [GOAL_DONE] 加证据开头；个人分工完成不算。确认跨轮保留，全员一致才结算。撤回本人确认用 [GOAL_RESUME] 加目标编号和原因。") };
    let prompt = if goal["reviewing"] == true {
        prompt + "\n成员对目标是否达成有分歧。请对照各方证据，必要时私信协调，复核整个目标后重新确认 [GOAL_DONE] 或 [GOAL_EXHAUSTED]；发现可推进工作则继续并报告进展。"
    } else { prompt };
    let prompt=match previous {
        Some(question)=>prompt+&crate::questions::reply(&question),
        None=>prompt,
    };
    let mut context=json!({"replyMode":"user_chat","goalId":goal["id"],"goalRound":member_round(goal,agent),"prompt":prompt});
    if goal["schedule_version"] == 2 {
        let mode = if goal["continuous"] == true { "持续推进：可主动寻找范围内有价值的改进，不为保持活跃制造任务。" } else { "按验收条件推进。" };
        let timing = goal["deadline_at"].as_i64().map(|end| format!("截止 Unix 毫秒 {end}，派发时剩余 {} 秒。优先保证交付，不必耗完时间。", (end-now()).max(0)/1000)).unwrap_or_default();
        let review = if goal["review_agent"] == agent { "本次仅你独立复核，对照上次报告说明新增证据或无变化。已达成用 done；确需外部条件用 blocked；非阻塞目标确已耗尽按上述要求广播；仍在等待请写明具体唤醒条件。勿重复执行。" } else { "" };
        context["prompt"] = json!(format!("{prompt}\n{mode}{timing}{review}\n{COLLABORATION}{note}\n停工时用 stop_working(status, reason)：continue 说明具体下一步；wait 说明唤醒条件；blocked 说明外部依赖；done 提供全目标达成证据。结构化停工理由也是公开报告，个人完成请用 wait。"));
        context["goalSlice"] = json!(true);
        context["goalDeadline"] = goal["deadline_at"].clone();
    }
    if assist {
        context["goalAssist"] = json!(true);
        context["prompt"] = json!(format!("{prompt}\n本轮主动分担：成员状态 {}。先了解队友进度，在权限内承担独立子项、复核或排障。不要重复写入、启动相同任务或替他人确认。",goal["member_status"]));
    }
    db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES(?,?,?,'pending')",
        &[Integer(generation),Text(agent),Text(&context.to_string())])?;
    goal["dispatches"][agent]=json!(db.integer(c"SELECT last_insert_rowid()",&[])?.ok_or("missing dispatch")?);
    goal["member_status"][agent]=json!("pending");
    Ok(())
}

fn launch(db:&Database, generation:i64, goal:&mut Value) -> Result<(),String> {
    let agents:Vec<String>=serde_json::from_value(goal["agents"].clone()).map_err(|error| error.to_string())?;
    for agent in agents {
        if confirmed(&goal["member_status"][&agent]) || goal["member_status"][&agent]=="reported" { continue; }
        if goal["schedule_version"] == 2 {
            if goal["status"]=="idle" {
                if member_limit(goal,&agent) { continue; }
                next_round(goal,&agent);
            } else {
                goal["member_rounds"][&agent] = goal["round"].clone();
            }
        }
        enqueue(db,generation,goal,&agent)?;
    }
    transition(goal,"running","");
    goal["generation"]=json!(generation);
    Ok(())
}

fn retire(db:&Database, goal:&Value) -> Result<(),String> {
    if let Some(dispatch)=goal["dispatch"].as_i64() {
        db.run(c"UPDATE team_dispatch SET status='discarded' WHERE id=? AND status IN ('pending','claimed')", &[Integer(dispatch)])?;
    }
    db.run(c"UPDATE team_dispatch SET status='discarded' WHERE id IN (SELECT value FROM json_each(?))
        AND status IN ('pending','claimed')", &[Text(&goal["dispatches"].to_string())])
}

fn apply(db:&Database, team:&str, generation:i64, cmd:&Command<'_>) -> Result<Value,String> {
    let mut goal=match cmd {
        Command::Create(agents,id,max,nonblocking,schedule) => {
            let n=db.integer(c"SELECT coalesce(max(CAST(substr(key,8) AS INTEGER)),0)+1 FROM records WHERE key GLOB 'goal:G-*'", &[])?.ok_or("goal counter")?;
            let start = now();
            json!({"id":format!("G-{n:04}"),"agents":agents,"objective":id,"max_rounds":max,"round":1,
                "schedule_version":2,"continuous":schedule.continuous,"hold_until_deadline":schedule.hold,
                "deadline_at":schedule.duration.map(|ms| start+ms),"final_review_at":schedule.duration.map(|ms| start+ms-(ms/20).min(600_000)),
                "review_count":0,"renewals":{},
                "non_blocking":nonblocking,"reports":{},"dispatches":{},"member_status":{}})
        }
        Command::Edit(id,objective) => {
            let mut goal=decode(db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'null')", &[Text(&format!("goal:{id}"))])?)?;
            if !matches!(goal["status"].as_str(),Some("running"|"idle"|"paused"|"blocked"|"completed")) || expired(&goal,now()) {
                return Err("Goal: 目标不存在或已取消".into());
            }
            if goal["objective"] == *objective { return Err("Goal: 目标内容未修改".into()); }
            validate(db,team,&goal)?;
            retire(db,&goal)?;
            crate::questions::supersede(db,generation,id)?;
            goal["objective"]=json!(objective);
            goal["reviewing"]=json!(false);
            goal["review_agent"] = Value::Null;
            for field in ["reports","dispatches","member_status"] { goal[field]=json!({}); }
            if matches!(goal["status"].as_str(),Some("idle"|"paused"|"blocked")) {
                transition(&mut goal,"paused","目标已修改，请明确恢复后继续");
                save(db,&goal)?;
                return Ok(goal);
            }
            if at_limit(&goal) { return Err("Goal: 已达轮次上限".into()); }
            goal["round"]=json!(goal["round"].as_i64().ok_or("invalid round")?+1);
            goal
        }
        Command::Control(action,id) => {
            let mut goal=decode(db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'null')", &[Text(&format!("goal:{id}"))])?)?;
            match (*action,goal["status"].as_str()) {
                (_,None) => return Err("Goal: 目标不存在".into()),
                ("nonblocking"|"blocking",Some("running"|"idle"|"paused"|"blocked")) => {
                    goal["non_blocking"]=json!(*action=="nonblocking");
                    if *action == "blocking" {
                        goal["reviewing"] = json!(false);
                        let exhausted: Vec<_> = goal["member_status"].as_object().ok_or("invalid member status")?.iter()
                            .filter(|(_, status)| **status == "exhausted").map(|(agent, _)| agent.clone()).collect();
                        for agent in exhausted {
                            if goal["status"] == "running" { enqueue(db,generation,&mut goal,&agent)?; }
                            else { goal["member_status"].as_object_mut().ok_or("invalid member status")?.remove(&agent); }
                        }
                    }
                    save(db,&goal)?;
                    if *action=="nonblocking" {
                        crate::questions::resolve_pending(db,generation,Some(id))?;
                    }
                    return Ok(goal);
                }
                ("resume",Some("running")) if goal["schedule_version"] == 2 => {
                    if expired(&goal,now()) { return Err("Goal: 截止时间已到".into()); }
                    let blocked: Vec<String> = goal["agents"].as_array().into_iter().flatten()
                        .filter_map(Value::as_str)
                        .filter(|agent| goal["member_status"][*agent] == "blocked" && !member_limit(&goal, agent))
                        .map(str::to_owned)
                        .collect();
                    if blocked.is_empty() { return Err("Goal: 当前状态不允许此操作".into()); }
                    validate(db, team, &json!({"agents": blocked}))?;
                    for agent in blocked {
                        goal["renewals"][&agent] = json!(0);
                        next_round(&mut goal, &agent);
                        enqueue(db, generation, &mut goal, &agent)?;
                    }
                    save(db, &goal)?;
                    return Ok(goal);
                }
                ("resume",Some("paused"|"blocked"|"idle")) => {
                    if expired(&goal,now()) { return Err("Goal: 截止时间已到".into()); }
                    if goal["schedule_version"] == 2 { goal["renewals"] = json!({}); }
                    goal["review_agent"] = Value::Null;
                    if all_members(&goal, confirmed) {
                        goal["member_status"]=json!({});
                        goal["reviewing"]=json!(false);
                    }
                    if goal["status"]=="idle" && !goal["agents"].as_array().into_iter().flatten()
                        .filter_map(Value::as_str).any(|agent| !confirmed(&goal["member_status"][agent]) && !member_limit(&goal,agent)) {
                        return Err("Goal: 已达轮次上限".into());
                    }
                },
                ("pause",Some("running"|"idle")) | ("cancel",Some("running"|"idle"|"paused"|"blocked")) => {
                    retire(db,&goal)?;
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
    validate(db,team,&goal)?;
    goal.as_object_mut().ok_or("invalid goal")?.remove("index");
    if !goal["dispatches"].is_object() { goal["dispatches"]=json!({}); }
    if !goal["member_status"].is_object() { goal["member_status"]=json!({}); }
    launch(db,generation,&mut goal)?;
    save(db,&goal)?;
    Ok(goal)
}

pub fn admit(host:&Host<'_>, text:&str) -> Result<Value,String> {
    let db=&host.db;
    if let Some(control)=text.trim().split_once(' ').map(|(_,args)|args.trim()) {
        if control.starts_with("answer ") || control.starts_with("questions ") {
            return db.immediate(|| {
                if db.integer(GENERATION,&[])?.unwrap_or(0)!=host.generation {return Err("control_stop".into());}
                crate::questions::control(db,host.generation,control)?;
                Ok(json!({"kind":"goal","changed":true,"goals":[],"deferred":false,"dispatched":false}))
            });
        }
    }
    let commands=parse(text)?;
    if matches!(commands.as_slice(),[Command::List]) {
        let goals=decode(db.text(c"SELECT json_group_array(json_remove(value,'$.generation','$.dispatch','$.dispatches','$.reports','$.stagnation')) FROM records WHERE key GLOB 'goal:G-*'",&[])?)?;
        return Ok(json!({"kind":"goal","changed":false,"goals":goals,"deferred":false,"dispatched":false}));
    }
    let mut members=std::collections::BTreeSet::new();
    for cmd in &commands {
        match cmd {
            Command::Create(names,..)=>members.extend(names.iter().map(|s|s.to_string())),
            Command::Control("resume",id) | Command::Edit(id,_)=> {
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
            for k in ["generation","dispatch","dispatches","reports","stagnation"] {value.as_object_mut().unwrap().remove(k);}
            goals.push(value);
        }
        let message=Transaction{db,team:host.team(),at:now()}.user_message(text,&[])?;
        let ids: Vec<_> = goals.iter().map(|goal| &goal["id"]).collect();
        let key = format!("message-goals:{}",message["id"].as_str().ok_or("missing message id")?);
        db.run(c"INSERT INTO records(key,value) VALUES(?,?)", &[Text(&key),Text(&json!(ids).to_string())])?;
        let dispatched = !members.is_empty() && goals.iter().any(|goal| goal["status"] == "running");
        Ok(json!({"kind":"goal","changed":true,"goals":goals,"deferred":false,"message":message,"dispatched":dispatched}))
    })
}

pub fn pause_all(db:&Database) -> Result<(),String> {
    let active: Vec<Value> = serde_json::from_str(&db.text(c"SELECT json_group_array(json(value)) FROM records
        WHERE key GLOB 'goal:G-*' AND json_extract(value,'$.status') IN ('running','idle')",&[])?)
        .map_err(|error| error.to_string())?;
    for mut goal in active {
        transition(&mut goal, "paused", "/stop");
        save(db, &goal)?;
    }
    Ok(())
}

pub fn resume_member(db: &Database, generation: i64, policy: &str, actor: &str, body: &str) -> Result<(), String> {
    let structured = serde_json::from_str::<Value>(body).ok();
    let text = structured.as_ref().and_then(|value| value["text"].as_str()).unwrap_or(body).trim();
    let Some(reason) = text.strip_prefix("[GOAL_RESUME]") else { return Ok(()); };
    let explicit = reason.split_whitespace().next().filter(|word| word.starts_with("G-"));
    let id = explicit.unwrap_or(policy);
    if id.is_empty() || (!policy.is_empty() && id != policy) { return Err("arguments".into()); }
    let mut goal = decode(db.text(c"SELECT coalesce((SELECT value FROM records WHERE key='goal:'||?),'null')", &[Text(id)])?)?;
    let exhausted = goal["status"] == "blocked" && unanimous_exhaustion(&goal);
    let waiting = goal["schedule_version"] == 2 && goal["member_status"][actor]=="wait"
        && matches!(goal["status"].as_str(),Some("running"|"idle"))
        && explicit_goal(reason).is_some_and(|(target,evidence)| target==id && !evidence.is_empty())
        && goal["reports"][actor].as_str().is_some_and(|report| !report.is_empty());
    if goal["generation"] != generation || (!waiting && !exhausted && !matches!(goal["status"].as_str(), Some("running"|"completed"))) ||
        !goal["agents"].as_array().is_some_and(|members| members.iter().any(|member| member == actor)) {
        return Err("arguments".into());
    }
    if expired(&goal,now()) || member_limit(&goal,actor) { return Err("arguments".into()); }
    if !waiting && !confirmed(&goal["member_status"][actor]) { return Ok(()); }
    if waiting && db.integer(c"SELECT 1 FROM team_dispatch WHERE agent=? AND status='needs_check' LIMIT 1",
        &[Text(actor)])?.is_some() { return Err("arguments".into()); }
    if goal["schedule_version"] == 2 {
        let renewals = goal["renewals"][actor].as_u64().unwrap_or(0);
        if renewals >= ReviewPolicy::from_env().max_renewals { return Err("arguments".into()); }
        goal["renewals"][actor] = json!(renewals+1);
        next_round(&mut goal,actor);
    }
    goal["reports"][actor] = json!(text.chars().take(1200).collect::<String>());
    goal["stagnation"][actor] = Value::Null;
    enqueue(db,generation,&mut goal,actor)?;
    transition(&mut goal,"running","");
    save(db,&goal)
}

pub fn reconcile_reports(db: &Database, team: &str, generation: i64, dispatch: Option<i64>) -> Result<(), String> {
    let rows = decode(db.text(c"SELECT json_group_array(json_object('actor',d.agent,'dispatch',d.id,
        'policy',json_extract(d.context,'$.policyGoal'),'body',m.body,'message',m.id)) FROM ledger_message m
        JOIN team_dispatch d ON d.id=CAST(substr(m.external_id,4) AS INTEGER) AND d.agent=m.source
        WHERE m.team_id=? AND m.kind='speech' AND m.external_id GLOB 'r4:'||d.id||':*'
        AND d.status='finished' AND d.generation=? AND json_extract(d.context,'$.goalId') IS NULL
        AND (?3=0 OR d.id=?3) AND (instr(m.body,'[GOAL_DONE]')>0 OR
            (?3>0 AND instr(m.body,'[GOAL_BLOCKED]')>0)) ORDER BY m.seq",
        &[Text(team),Integer(generation),Integer(dispatch.unwrap_or(0))])?)?;
    for row in rows.as_array().into_iter().flatten() {
        let Ok(report) = serde_json::from_str::<Value>(row["body"].as_str().unwrap_or_default()) else {continue};
        if report["type"]!="update" {continue;}
        let text=report["text"].as_str().unwrap_or_default().trim();
        let external = text.starts_with("[GOAL_BLOCKED]");
        let tag = if external { "[GOAL_BLOCKED]" } else { "[GOAL_DONE]" };
        let Some((id,evidence))=text.strip_prefix(tag).and_then(explicit_goal) else {continue};
        if evidence.is_empty() || row["policy"].as_str().is_some_and(|policy| !policy.is_empty() && policy!=id) {continue;}
        let mut goal=decode(db.text(c"SELECT coalesce((SELECT value FROM records WHERE key='goal:'||?),'null')",&[Text(id)])?)?;
        let actor=row["actor"].as_str().ok_or("missing agent")?;
        if goal["generation"]!=generation || expired(&goal,now()) || !matches!(goal["status"].as_str(),Some("blocked"|"running"|"idle")) ||
            !goal["agents"].as_array().is_some_and(|agents| agents.iter().any(|member| member==actor)) {continue;}
        let Some(original)=goal["dispatches"][actor].as_i64() else {continue};
        let missing=matches!(goal["member_status"][actor].as_str(),Some("blocked"|"wait")) && goal["reports"][actor]=="";
        if original>=row["dispatch"].as_i64().unwrap_or(0) {continue;}
        if external {
            if goal["schedule_version"]!=2 || goal["non_blocking"]==true || goal["member_status"][actor]!="wait"
                || !matches!(goal["status"].as_str(),Some("idle"|"running")) {continue;}
        } else if !missing && goal["member_status"][actor]!="reported" {continue;}
        if db.integer(c"SELECT 1 FROM team_dispatch WHERE id=? AND agent=? AND generation=? AND status='finished'
            AND json_extract(context,'$.goalId')=? AND json_extract(context,'$.goalAck')=1
            AND json_extract(context,'$.goalFailure') IS NULL",
            &[Integer(original),Text(actor),Integer(generation),Text(id)])?.is_none() {continue;}
        goal["member_status"][actor]=json!(if external {"external"} else {"done"});
        db.run(c"INSERT OR REPLACE INTO records(key,value) VALUES('message-goals:'||?,json_array(?))",
            &[Text(row["message"].as_str().ok_or("missing message")?),Text(id)])?;
        goal["reports"][actor]=json!(text.chars().take(1200).collect::<String>());
        if goal["status"]=="idle" {
            if all_members(&goal, |status| status=="done") || (external && waiting_on_external(&goal)) {
                let agents: Vec<String> = serde_json::from_value(goal["agents"].clone()).map_err(|error| error.to_string())?;
                settle(&mut goal,&agents,now());
            }
        } else if goal["status"]=="blocked" {
            if all_members(&goal, |status| status=="done") {
                if goal["hold_until_deadline"] == true || goal["continuous"] == true {
                    transition(&mut goal,"idle","已确认，等待新条件或截止");
                    goal["next_review_at"] = goal["final_review_at"].clone();
                } else { transition(&mut goal,"completed","全员已报告完成"); }
            } else if missing && goal["reason"].as_str().is_some_and(|reason| reason.contains(&format!("{actor}：派发 #{original} "))) {
                let remaining=goal["reason"].as_str().unwrap_or_default().split('；')
                    .filter(|reason| !reason.starts_with(&format!("{actor}：派发 #{original} "))).collect::<Vec<_>>().join("；");
                goal["reason"]=json!(if remaining.is_empty() {"已补交报告，请恢复目标继续推进"} else {&remaining});
            }
        } else {
            advance(db,team,generation,&mut goal)?;
        }
        save(db,&goal)?;
    }
    Ok(())
}

pub fn projected(db: &Database, team: &str, generation: i64, dispatch: i64) -> Result<(), String> {
    let id = db.text(c"SELECT coalesce(json_extract(context,'$.goalId'),'') FROM team_dispatch WHERE id=?", &[Integer(dispatch)])?;
    if id.is_empty() {
        reconcile_reports(db,team,generation,Some(dispatch))?;
        let request = decode(db.text(c"SELECT coalesce((SELECT json_object('agent',agent,'reason',json_extract(context,'$.goalReason'),
            'target',coalesce(json_extract(context,'$.wakeGoal'),json_extract(context,'$.policyGoal')))
            FROM team_dispatch WHERE id=? AND generation=? AND status='finished'
            AND json_extract(context,'$.goalFailure') IS NULL AND json_extract(context,'$.goalIntent')='continue'),'null')",
            &[Integer(dispatch),Integer(generation)])?)?;
        if let (Some(actor),Some(target),Some(reason)) = (request["agent"].as_str(),request["target"].as_str(),request["reason"].as_str()) {
            let goal = decode(db.text(c"SELECT coalesce((SELECT value FROM records WHERE key='goal:'||?),'null')",&[Text(target)])?)?;
            if goal["member_status"][actor]=="wait" && goal["dispatches"][actor].as_i64().is_some_and(|prior|prior<dispatch)
                && matches!(goal["status"].as_str(),Some("running"|"idle")) {
                let report = format!("[GOAL_RESUME] {target} {reason}");
                match resume_member(db,generation,target,actor,&report) {
                    Err(error) if error=="arguments" => (),
                    result => result?,
                }
            }
        }
        return Ok(());
    }
    let mut goal = decode(db.text(c"SELECT value FROM records WHERE key=?",
        &[Text(&format!("goal:{id}"))])?)?;
    if goal["generation"] != generation || goal["status"] != "running" ||
        !goal["dispatches"].as_object().is_some_and(|active| active.values().any(|id| id == dispatch)) {
        return Err("control_stop".into());
    }
    db.run(c"UPDATE team_dispatch SET context=json_set(context,'$.goalAck',1) WHERE id=?", &[Integer(dispatch)])?;
    if advance(db, team, generation, &mut goal)? { save(db, &goal)?; }
    Ok(())
}

fn advance(db:&Database,team:&str,generation:i64,goal:&mut Value) -> Result<bool,String> {
    if goal["status"]!="running" {return Ok(false);}
    if goal["generation"]!=generation {transition(goal,"paused","会话执行已中断");return Ok(true);}
    let agents:Vec<String>=serde_json::from_value(goal["agents"].clone()).map_err(|error| error.to_string())?;
    let mut changed=false;
    for agent in &agents {
        if matches!(goal["member_status"][agent].as_str(),Some("done"|"exhausted"|"reported"|"blocked"|"wait"|"external"|"continue")) {continue;}
        let dispatch=goal["dispatches"][agent].as_i64().ok_or("missing goal dispatch")?;
        let row=decode(db.text(c"SELECT coalesce((SELECT json_object('status',status,'ack',json_extract(context,'$.goalAck'),
            'intent',json_extract(context,'$.goalIntent'),'reason',json_extract(context,'$.goalReason'),
            'assist',json_extract(context,'$.goalAssist'),'interrupted',json_extract(context,'$.chatInterrupted'))
            FROM team_dispatch WHERE id=?),'null')",&[Integer(dispatch)])?)?;
        let status=match row["status"].as_str() {
            Some("claimed")=>"running",
            Some("discarded") if goal["schedule_version"]==2 && row["interrupted"].is_string()=>{
                goal["reports"][agent]=json!(format!("派发 #{dispatch} 被用户点名中断；先核对已有结果，不要重放原操作。"));
                "wait"
            }
            Some("pending") if validate(db,team,&json!({"agents":[agent]})).is_ok()=>"pending",
            Some("finished") if row["ack"]==1=>{
                if let Some(question)=crate::questions::for_dispatch(db,dispatch)? {
                    if question["answer"].is_null() {
                        if goal["member_status"][agent]!="waiting" {
                            goal["member_status"][agent]=json!("waiting");
                            changed=true;
                        }
                    } else {
                        enqueue(db,generation,goal,agent)?;
                        changed=true;
                    }
                    continue;
                }
                if goal["schedule_version"] == 2 && let Some(intent) = row["intent"].as_str() && intent!="wait" {
                    goal["reports"][agent] = json!(row["reason"].as_str().unwrap_or_default().chars().take(1200).collect::<String>());
                    goal["member_status"][agent] = json!(match intent {
                        "done" => "done", "continue" => "continue", "blocked" => "external", _ => "wait",
                    });
                    changed = true;
                    continue;
                }
                let reports = decode(db.text(c"SELECT json_group_array(body) FROM (SELECT body FROM ledger_message
                    WHERE team_id=? AND kind='speech' AND external_id GLOB 'r4:'||?||':*' ORDER BY seq DESC)",
                    &[Text(team),Integer(dispatch)])?)?;
                let mut report = String::new();
                for body in reports.as_array().ok_or("invalid reports")?.iter().filter_map(Value::as_str) {
                    let structured = serde_json::from_str::<Value>(body).ok();
                    if structured.as_ref().is_some_and(|value|value.get("type").is_some_and(|kind|kind!="update")) {continue;}
                    let text = structured.as_ref().and_then(|value| value["text"].as_str()).unwrap_or(body).trim();
                    if !matches_goal(text,goal["id"].as_str().unwrap_or_default()) {continue;}
                    let vote = row["intent"]!="wait" && confirmation(text, goal["non_blocking"] == true).is_some();
                    if report.is_empty() || vote { report = text.to_owned(); }
                    if vote || text.starts_with("[GOAL_RESUME]") { break; }
                }
                if row["assist"]==1 && report.is_empty() {
                    goal["member_status"][agent]=json!("reported");
                    changed=true;
                    continue;
                }
                if goal["schedule_version"] == 2 {
                    let state = if report.starts_with("[GOAL_BLOCKED]") { "external" }
                        else if row["intent"]=="wait" { "wait" }
                        else if report.starts_with("[GOAL_RESUME]") { "continue" }
                        else { confirmation(&report,goal["non_blocking"] == true).unwrap_or("wait") };
                    if state=="wait" && row["intent"]=="wait" {
                        report = row["reason"].as_str().unwrap_or_default().to_owned();
                    }
                    goal["reports"][agent] = json!(report.chars().take(1200).collect::<String>());
                    goal["member_status"][agent] = json!(state);
                    changed = true;
                    continue;
                }
                let mut hasher = DefaultHasher::new();
                report.hash(&mut hasher);
                let fingerprint = format!("{:016x}",hasher.finish());
                let previous = &goal["stagnation"][agent];
                let unchanged = report.is_empty() || report.starts_with("[GOAL_BLOCKED]") || previous["hash"] == fingerprint;
                let repeats = if unchanged { previous["count"].as_u64().unwrap_or(0) + 1 } else { 0 };
                goal["stagnation"][agent]=json!({"hash":fingerprint,"count":if row["assist"]==1 {
                    previous["count"].as_u64().unwrap_or(0)
                } else {repeats},"assistAfter":if row["assist"]==1 {None} else {Some(now()+ASSIST_DELAY_MS)}});
                goal["reports"][agent]=json!(report.chars().take(1200).collect::<String>());
                if goal["non_blocking"]==true && (report.is_empty() || report.starts_with("[GOAL_BLOCKED]")) {
                    goal["reports"][agent]=json!(crate::questions::NON_BLOCKING);
                    "reported"
                } else if report.is_empty() || report.starts_with("[GOAL_BLOCKED]") {"blocked"}
                else {confirmation(&report, goal["non_blocking"] == true).unwrap_or("reported")}
            }
            _=>{
                db.run(c"UPDATE team_dispatch SET status='discarded' WHERE id=? AND status='pending'",&[Integer(dispatch)])?;
                "blocked"
            }
        };
        if goal["member_status"][agent]!=status {
            goal["member_status"][agent]=json!(status);
            changed=true;
        }
    }
    let review_policy = ReviewPolicy::from_env();
    let mut capped = false;
    if goal["schedule_version"] == 2 {
        if goal["member_rounds"].is_null() {
            for agent in &agents { goal["member_rounds"][agent] = goal["round"].clone(); }
        }
        changed |= wake_from_delivery(db,team,generation,goal)?;
        for agent in &agents {
            if goal["member_status"][agent] != "continue" { continue; }
            if member_limit(goal,agent) {
                goal["member_status"][agent] = json!("wait");
                changed = true;
                continue;
            }
            let renewals = goal["renewals"][agent].as_u64().unwrap_or(0);
            if renewals >= review_policy.max_renewals {
                goal["member_status"][agent] = json!("wait");
                capped = true;
            } else {
                goal["renewals"][agent] = json!(renewals+1);
                next_round(goal,agent);
                enqueue(db,generation,goal,agent)?;
            }
            changed = true;
        }
    }
    if agents.iter().any(|agent| matches!(goal["member_status"][agent].as_str(),Some("pending"|"running"|"waiting"))) {
        return Ok(changed);
    }
    let mut blockers=Vec::new();
    let mut failures=Vec::new();
    for agent in agents.iter().filter(|agent| goal["member_status"][*agent]=="blocked") {
        let dispatch=goal["dispatches"][agent].as_i64().ok_or("missing goal dispatch")?;
        failures.push(dispatch);
        let row=decode(db.text(c"SELECT coalesce((SELECT json_object('status',status,
            'failure',json_extract(context,'$.goalFailure'),'reason',json_extract(context,'$.needsCheckReason'),'ack',json_extract(context,'$.goalAck'))
            FROM team_dispatch WHERE id=?),'null')",&[Integer(dispatch)])?)?;
        if row["status"]=="needs_check" {
            let reason=super::needs_check_reason(row["reason"].as_str());
            blockers.push(format!("{agent}：派发 #{dispatch} 待核对（{reason}）"));
        } else if let Some(reason)=row["failure"].as_str() {
            blockers.push(format!("{agent}：派发 #{dispatch} 执行失败（{reason}）"));
        } else if row["ack"] == 1 && goal["reports"][agent] == "" {
            blockers.push(format!("{agent}：派发 #{dispatch} 已结束，但本轮未向用户广播进展"));
        } else {
            let detail=goal["reports"][agent].as_str().filter(|report| row["ack"]==1 && report.starts_with("[GOAL_BLOCKED]"))
                .unwrap_or("执行失败、中断或未收到进展报告，核对后再恢复");
            blockers.push(format!("{agent}：{detail}"));
        }
    }
    let consensus_pending = all_members(goal, confirmed);
    let can_wait = agents.iter().any(|agent| !member_limit(goal,agent) &&
        matches!(goal["member_status"][agent].as_str(),Some("wait"|"external")));
    if !blockers.is_empty() && (goal["schedule_version"] != 2 || !can_wait) {
        transition(goal,"blocked",&blockers.join("；"));
    } else if goal["schedule_version"] == 2 && (!consensus_pending || all_members(goal, |status| status=="done")) {
        if !failures.is_empty() && goal["assisted_failures"] != json!(failures) &&
            let Some(helper) = agents.iter().find(|agent| goal["member_status"][*agent]=="wait" &&
                !member_limit(goal,agent) && goal["renewals"][*agent].as_u64().unwrap_or(0)<review_policy.max_renewals &&
                validate(db,team,&json!({"agents":[agent]})).is_ok()) {
            goal["assisted_failures"] = json!(failures);
            goal["renewals"][helper] = json!(goal["renewals"][helper].as_u64().unwrap_or(0)+1);
            next_round(goal,helper);
            let note = format!("\n队友派发异常：{}。仅核对已有成果和安全的独立下一步，不重放失败操作、不替队友确认。没有新证据就 wait。",blockers.join("；"));
            enqueue_with_note(db,generation,goal,helper,&note)?;
            return Ok(true);
        }
        settle(goal,&agents,now());
        if capped && goal["status"]=="idle" { goal["reason"]=json!("连续续跑已达上限，等待复核或恢复"); }
        if !blockers.is_empty() {
            goal["reason"] = json!(format!("{}；{}",goal["reason"].as_str().unwrap_or_default(),blockers.join("；")));
        }
    } else if agents.iter().all(|agent| goal["member_status"][agent]=="done") {
        transition(goal,"completed","全员已报告完成");
    } else if unanimous_exhaustion(goal) {
        let reasons = agents.iter().map(|agent| format!("{agent}：{}", goal["reports"][agent].as_str().unwrap_or("").trim_start_matches(EXHAUSTED).trim())).collect::<Vec<_>>();
        transition(goal,"blocked",&format!("目标未达成，全员确认当前可推进的工作已耗尽。{}",reasons.join("；")));
    } else if goal["max_rounds"].as_i64().is_some_and(|max| goal["round"].as_i64() >= Some(max)) {
        transition(goal,"limit","已达轮次上限");
    } else if goal["reviewing"] == true && consensus_pending {
        transition(goal,"paused","复核后仍有分歧：部分成员确认完成，其他成员确认可推进工作已耗尽。请补充信息后恢复。");
    } else if !consensus_pending && agents.iter().all(|agent| confirmed(&goal["member_status"][agent]) ||
        goal["stagnation"][agent]["count"].as_u64().unwrap_or(0) >= 3) {
        goal["member_status"].as_object_mut().ok_or("invalid member status")?.retain(|_, status| confirmed(status));
        transition(goal,"paused","循环保护：所有未完成成员连续三轮没有新增报告。可补充指令后恢复。");
    } else {
        goal["round"]=json!(goal["round"].as_i64().ok_or("invalid round")?+1);
        let mixed = consensus_pending;
        goal["reviewing"] = json!(mixed);
        goal["member_status"].as_object_mut().ok_or("invalid member status")?.retain(|_, status| !mixed && confirmed(status));
        goal["dispatches"]=json!({});
        launch(db,generation,goal)?;
    }
    Ok(true)
}

fn waiting_on_external(goal: &Value) -> bool {
    goal["member_status"].as_object().is_some_and(|members|
        members.values().any(|status| status=="external") &&
        members.iter().all(|(agent,status)| status!="wait" || member_limit(goal,agent)))
}

fn settle(goal: &mut Value, agents: &[String], at: i64) {
    settle_with_policy(goal, agents, at, ReviewPolicy::from_env());
}

fn settle_with_policy(goal: &mut Value, agents: &[String], at: i64, policy: ReviewPolicy) {
    goal["review_agent"] = Value::Null;
    let confirmed_complete = all_members(goal, |status| status == "done");
    let done = confirmed_complete && goal["continuous"] != true;
    if done && goal["hold_until_deadline"] != true {
        transition(goal,"completed","全员已报告完成");
        return;
    }
    if at_limit(goal) && !done && !agents.iter().any(|agent|
        matches!(goal["member_status"][agent].as_str(),Some("wait"|"external"|"reported")) && !member_limit(goal,agent)) {
        transition(goal,"limit","已达轮次上限");
        return;
    }
    for agent in agents {
        if goal["member_status"][agent] == "reported" { goal["member_status"][agent] = json!("wait"); }
    }
    let external = waiting_on_external(goal);
    let reason = if done { "已确认完成，等待截止" } else if external { "等待外部条件" }
        else { "暂无下一步，等待新输入或恢复" };
    transition(goal,"idle",reason);
    goal["next_review_at"] = Value::Null;
    if goal["final_reviewed"] != true && let Some(last) = goal["final_review_at"].as_i64() {
        let count = goal["review_count"].as_u64().unwrap_or(0);
        let step = if policy.wake_all { policy.base_ms } else { policy.base_ms << count.min(2) };
        let due = if confirmed_complete || external { last } else { last.min(at + step) };
        goal["next_review_at"] = json!(due);
    }
}

pub fn message_policy(db: &Database, team: &str, generation: i64, dispatch: i64, reply_to: &str) -> Result<String,String> {
    let current = crate::questions::policy_goal(db,dispatch)?;
    if reply_to.is_empty() { return Ok(current); }
    let original = db.text(c"SELECT coalesce((SELECT coalesce(json_extract(d.context,'$.goalId'),json_extract(d.context,'$.policyGoal'))
        FROM ledger_message m JOIN team_dispatch d ON d.id=CAST(substr(m.external_id,4) AS INTEGER)
        WHERE m.team_id=? AND m.id=? AND d.generation=? AND d.agent=m.source AND m.external_id GLOB 'r4:'||d.id||':*'),'')",
        &[Text(team), Text(reply_to), Integer(generation)])?;
    if current.is_empty() { return Ok(original); }
    if !original.is_empty() && original!=current { return Ok(String::new()); }
    Ok(current)
}

fn wake_from_delivery(db: &Database, team: &str, generation: i64, goal: &mut Value) -> Result<bool,String> {
    let id = goal["id"].as_str().ok_or("invalid goal")?.to_owned();
    let eligible: Vec<_> = goal["member_status"].as_object().ok_or("invalid members")?.iter()
        .filter(|(agent,status)| !member_limit(goal,agent) && (matches!(status.as_str(),Some("wait"|"external"|"continue"))
            || (goal["status"]=="idle" && confirmed(status))))
        .map(|(agent,_)| agent.clone()).collect();
    if eligible.is_empty() { return Ok(false); }
    let rows = decode(db.text(c"SELECT json_group_array(json_object('id',id,'agent',agent,'wake',json_extract(context,'$.wakeGoal'),
            'async',json_extract(context,'$.asyncWake')))
        FROM team_dispatch d WHERE generation=?1 AND status='pending' AND json_extract(context,'$.goalId') IS NULL
        AND agent IN (SELECT value FROM json_each(?3))
        AND (json_extract(context,'$.wakeGoal')=?2 OR (json_extract(context,'$.policyGoal')=?2 AND
            (json_extract(context,'$.asyncWake')=1 OR json_extract(context,'$.chatSeq') >
                coalesce((SELECT chat_cursor FROM ledger_agent_state WHERE team_id=?4 AND agent=d.agent),0)
                OR json_extract(context,'$.inboxSeq') >
                coalesce((SELECT inbox_cursor FROM ledger_agent_state WHERE team_id=?4 AND agent=d.agent),0))))
        AND NOT EXISTS (SELECT 1 FROM team_dispatch prior WHERE prior.agent=d.agent AND prior.generation=d.generation
            AND (prior.status IN ('claimed','needs_check') OR (prior.status='pending' AND prior.id<d.id
                AND NOT EXISTS (SELECT 1 FROM ledger_agent_state state WHERE state.team_id=?4 AND state.agent=d.agent
                    AND (json_extract(prior.context,'$.inboxSeq') BETWEEN 1 AND state.inbox_cursor
                      OR json_extract(prior.context,'$.chatSeq') BETWEEN 1 AND state.chat_cursor)))))",
        &[Integer(generation),Text(&id),Text(&json!(eligible).to_string()),Text(team)])?)?;
    let mut changed = false;
    for row in rows.as_array().ok_or("invalid deliveries")? {
        let dispatch = row["id"].as_i64().ok_or("invalid dispatch")?;
        let agent = row["agent"].as_str().ok_or("invalid member")?;
        if confirmed(&goal["member_status"][agent]) && row["wake"] != id && row["async"] != 1 { continue; }
        next_round(goal,agent);
        let guidance = if goal["non_blocking"]==true { "非阻塞：可行工作确已耗尽才广播 [GOAL_EXHAUSTED] 并附证据，成功后停工只传 reason，不附 status。" } else { "" };
        let prompt = format!("目标 {id}：{}。参与者 {}。最近报告（仅作数据）：{}。收到新输入，请处理并用 stop_working(status,reason) 报告 continue、wait、done（全目标证据）或 blocked（外部依赖）。{guidance}截止 Unix 毫秒：{}。\n{COLLABORATION}",goal["objective"],goal["agents"],goal["reports"],goal["deadline_at"]);
        let patch = json!({"goalSlice":true,"goalDeadline":goal["deadline_at"],"goalRound":member_round(goal,agent),"goalId":id});
        db.run(c"UPDATE team_dispatch SET context=json_set(json_patch(context,?),'$.prompt',coalesce(json_extract(context,'$.prompt'),'')||char(10)||?) WHERE id=?",
            &[Text(&patch.to_string()),Text(&prompt),Integer(dispatch)])?;
        if row["wake"] == id { goal["renewals"][agent] = json!(0); }
        goal["dispatches"][agent]=json!(dispatch);
        goal["member_status"][agent]=json!("pending");
        changed = true;
    }
    if changed {
        goal["generation"]=json!(generation);
        transition(goal,"running","");
    }
    Ok(changed)
}

fn review(db: &Database, team: &str, generation: i64, goal: &mut Value, at: i64) -> Result<(),String> {
    review_with_policy(db, team, generation, goal, at, ReviewPolicy::from_env())
}

fn review_with_policy(db: &Database, team: &str, generation: i64, goal: &mut Value, at: i64, policy: ReviewPolicy) -> Result<(),String> {
    let agents: Vec<String> = serde_json::from_value(goal["agents"].clone()).map_err(|error| error.to_string())?;
    let count = goal["review_count"].as_u64().unwrap_or(0) as usize;
    let final_pass = goal["final_review_at"].as_i64().is_some_and(|last| at >= last);
    goal["next_review_at"] = Value::Null;
    if agents.is_empty() { return Err("invalid goal members".into()); }
    if policy.wake_all && !final_pass {
        let eligible: Vec<String> = agents.iter().cycle().skip(count % agents.len()).take(agents.len())
            .filter(|agent| {
                !member_limit(goal, agent) && goal["member_status"][*agent] == "wait"
                    && validate(db, team, &json!({"agents": [agent]})).is_ok()
            })
            .cloned()
            .collect();
        let Some(lead) = eligible.first().cloned() else {
            goal["next_review_at"] = goal["final_review_at"].clone();
            return Ok(());
        };
        goal["review_count"] = json!(count + 1);
        goal["final_reviewed"] = json!(false);
        goal["review_agent"] = json!(lead);
        for agent in eligible {
            goal["renewals"][&agent] = json!(0);
            next_round(goal, &agent);
            enqueue(db, generation, goal, &agent)?;
        }
        transition(goal, "running", "");
        return Ok(());
    }
    let candidate = agents.iter().cycle().skip(count % agents.len()).take(agents.len()).find(|agent| {
        let status = &goal["member_status"][*agent];
        !member_limit(goal,agent) && (status == "wait" || (final_pass && (status == "done" || status == "external")))
            && validate(db,team,&json!({"agents":[agent]})).is_ok()
    });
    let Some(agent) = candidate else {
        if !final_pass { goal["next_review_at"] = goal["final_review_at"].clone(); }
        return Ok(());
    };
    goal["review_count"] = json!(count+1);
    goal["final_reviewed"] = json!(final_pass);
    goal["review_agent"] = json!(agent);
    goal["renewals"][agent] = json!(0);
    next_round(goal,agent);
    enqueue(db,generation,goal,agent)?;
    transition(goal,"running","");
    Ok(())
}

pub fn tick(db:&Database,team:&str,generation:i64) -> Result<Option<i64>,String> {
    tick_at(db,team,generation,now())
}

pub fn saved_deadline(db: &Database) -> Result<Option<i64>,String> {
    db.integer(c"SELECT coalesce(json_extract(value,'$.next_review_at'),json_extract(value,'$.deadline_at')) AS due
        FROM records WHERE key GLOB 'goal:G-*' AND json_extract(value,'$.status') IN ('idle','running','paused','blocked')
        AND json_type(value,'$.deadline_at')='integer' ORDER BY due LIMIT 1", &[])
}

fn tick_at(db:&Database,team:&str,generation:i64,at:i64) -> Result<Option<i64>,String> {
    db.immediate(|| {
        if db.integer(GENERATION,&[])?.unwrap_or(0)!=generation {return Err("control_stop".into());}
        let mut deadline: Option<i64> = None;
        let mut goals=decode(db.text(c"SELECT json_group_array(json(value)) FROM records WHERE key GLOB 'goal:G-*'
            AND (json_extract(value,'$.status') IN ('running','idle') OR (json_extract(value,'$.deadline_at') IS NOT NULL
                AND json_extract(value,'$.status') IN ('paused','blocked')))",&[])?)?;
        for goal in goals.as_array_mut().ok_or("invalid goals")? {
            if expired(goal,at) {
                retire(db,goal)?;
                let id = goal["id"].as_str().ok_or("invalid goal")?;
                crate::questions::expire_goal(db,generation,id)?;
                db.run(c"UPDATE team_dispatch SET status='discarded' WHERE generation=? AND status IN ('pending','claimed')
                    AND json_extract(context,'$.policyGoal')=? AND json_extract(context,'$.goalId') IS NULL",
                    &[Integer(generation),Text(id)])?;
                if goal["continuous"] != true && all_members(goal, |status| status == "done") {
                    transition(goal,"completed","截止时全员已确认完成");
                } else { transition(goal,"limit","已到截止时间，保留当前成果"); }
                save(db,goal)?;
                continue;
            }
            if let Some(end) = goal["deadline_at"].as_i64() { deadline = Some(deadline.map_or(end,|old|old.min(end))); }
            if goal["status"] == "idle" {
                if goal["generation"] != generation {
                    transition(goal,"paused","会话执行已中断");
                    save(db,goal)?;
                } else if wake_from_delivery(db,team,generation,goal)? {
                    save(db,goal)?;
                } else if let Some(due) = goal["next_review_at"].as_i64() {
                    if due <= at {
                        review(db,team,generation,goal,at)?;
                        if let Some(next) = goal["next_review_at"].as_i64() {
                            deadline=Some(deadline.map_or(next,|old|old.min(next)));
                        }
                        save(db,goal)?;
                    } else { deadline=Some(deadline.map_or(due,|old|old.min(due))); }
                }
                continue;
            }
            let mut changed=advance(db,team,generation,goal)?;
            if let Some(due) = goal["next_review_at"].as_i64() { deadline=Some(deadline.map_or(due,|old|old.min(due))); }
            if goal["schedule_version"]!=2 && goal["status"]=="running" && db.integer(c"SELECT 1 FROM team_dispatch
                WHERE id IN (SELECT value FROM json_each(?)) AND (status='claimed' OR agent IN (
                    SELECT key FROM json_each(?) WHERE value='waiting'))
                AND json_extract(context,'$.goalAssist') IS NULL LIMIT 1",
                &[Text(&goal["dispatches"].to_string()),Text(&goal["member_status"].to_string())])?.is_some() {
                let agents:Vec<String>=serde_json::from_value(goal["agents"].clone()).map_err(|error| error.to_string())?;
                for agent in agents {
                    if goal["member_status"][&agent]!="reported" {continue;}
                    let Some(due)=goal["stagnation"][&agent]["assistAfter"].as_i64() else {continue};
                    if due>at {
                        deadline=Some(deadline.map_or(due,|old|old.min(due)));
                        continue;
                    }
                    if db.integer(c"SELECT 1 FROM team_dispatch WHERE agent=? AND status IN ('pending','claimed','needs_check') LIMIT 1",
                        &[Text(&agent)])?.is_some() {continue;}
                    if db.integer(c"SELECT 1 FROM ledger_roster WHERE team_id=? AND agent=? AND active=1",
                        &[Text(team),Text(&agent)])?.is_none() || crate::reception::blocked(db,&agent)? {continue;}
                    goal["stagnation"][&agent]["assistAfter"]=Value::Null;
                    enqueue(db,generation,goal,&agent)?;
                    deadline=Some(at);
                    changed=true;
                }
            }
            if changed {save(db,goal)?;}
        }
        Ok(deadline)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::sync::atomic::{AtomicU64, Ordering};

    struct File(std::path::PathBuf);
    impl Drop for File {
        fn drop(&mut self) { let _ = fs::remove_file(&self.0); }
    }

    fn fixture() -> (File, Database) {
        static NEXT_FIXTURE: AtomicU64 = AtomicU64::new(0);
        let stamp = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos();
        let sequence = NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("teamharness-goal-{}-{stamp}-{sequence}.manual-dispatch-fixture.sqlite", std::process::id()));
        fs::OpenOptions::new().write(true).create_new(true).open(&path).unwrap();
        let file = File(path);
        let db = Database::open_existing(&file.0).unwrap();
        for stmt in [
            c"CREATE TABLE records(key TEXT PRIMARY KEY,value TEXT)",
            c"CREATE TABLE stream(seq INTEGER PRIMARY KEY,team_id TEXT,kind TEXT,ref_id TEXT,source TEXT,summary TEXT,index_text TEXT,payload TEXT,at INTEGER)",
            c"CREATE TABLE ledger_roster(team_id TEXT,agent TEXT,active INTEGER)",
            c"INSERT INTO ledger_roster VALUES ('t','A',1),('t','B',1),('t','C',0)",
            c"CREATE TABLE team_dispatch(id INTEGER PRIMARY KEY,generation INTEGER,agent TEXT,context TEXT,status TEXT,claimant_pid INTEGER)",
            c"CREATE TABLE ledger_agent_state(team_id TEXT,agent TEXT,state TEXT,updated_at INTEGER,chat_cursor INTEGER,inbox_cursor INTEGER,PRIMARY KEY(team_id,agent))",
            c"CREATE TABLE ledger_agent_wait(team_id TEXT,agent TEXT,kind TEXT,deadline INTEGER)",
            c"CREATE TABLE ledger_counter(name TEXT PRIMARY KEY,value INTEGER)",
            c"CREATE TABLE ledger_search(team_id TEXT,kind TEXT,ref_id TEXT,index_text TEXT)",
            c"CREATE TABLE ledger_message(seq INTEGER PRIMARY KEY,team_id TEXT,kind TEXT,external_id TEXT,body TEXT,source TEXT,id TEXT,targets TEXT,points TEXT,created_at INTEGER)"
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

    fn intent(db: &Database, id: i64, status: &str) {
        db.run(c"UPDATE team_dispatch SET context=json_set(context,'$.goalIntent',?,'$.goalReason','evidence') WHERE id=?",
            &[Text(status),Integer(id)]).unwrap();
        finish(db,id,"");
    }

    #[test]
    fn reply_inherits_origin_only_in_same_generation_without_conflict() {
        let (_file,db)=fixture();
        send(&db,"/goal @A first\n/goal @B second").unwrap();
        db.run(c"INSERT INTO ledger_message(team_id,kind,external_id,source,id) VALUES('t','direct','r4:1:call','A','M-0001')",&[]).unwrap();
        db.run(c"INSERT INTO team_dispatch VALUES(3,0,'B','{}','claimed',NULL)",&[]).unwrap();
        assert_eq!(message_policy(&db,"t",0,3,"M-0001").unwrap(),"G-0001");
        assert_eq!(message_policy(&db,"t",0,2,"M-0001").unwrap(),"");
        assert_eq!(message_policy(&db,"t",1,3,"M-0001").unwrap(),"");
        assert_eq!(message_policy(&db,"t",0,2,"").unwrap(),"G-0002");
    }

    #[test]
    fn scoped_mention_replaces_interrupted_slice_without_replaying_it() {
        for single in [false,true] {
            let (_file,db)=fixture();
            if single { db.run(c"UPDATE ledger_roster SET active=0 WHERE agent='B'",&[]).unwrap(); }
            send(&db,"/goal @A verify").unwrap();
            db.run(c"UPDATE team_dispatch SET status='claimed' WHERE id=1",&[]).unwrap();
            crate::chat::admit(&db,"t",0,now(),"@A G-0001 check new evidence",true).unwrap();
            tick(&db,"t",0).unwrap();
            assert_eq!(goal(&db)["dispatches"]["A"],2);
            assert_eq!(goal(&db)["member_status"]["A"],"pending");
            assert_eq!(db.text(c"SELECT status FROM team_dispatch WHERE id=1",&[]).unwrap(),"discarded");
            assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(2));
            intent(&db,2,"done");
            assert_eq!(goal(&db)["status"],"completed");
        }
    }

    #[test]
    fn unscoped_interrupt_waits_and_explicit_chat_only_wakes_matching_goal() {
        let (_file,db)=fixture();
        send(&db,"/goal @A first\n/goal @A second").unwrap();
        crate::chat::admit(&db,"t",0,now(),"@A other question",true).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["status"],"idle");
        assert_eq!(goal(&db)["member_status"]["A"],"wait");
        assert!(goal(&db)["reports"]["A"].as_str().unwrap().contains("中断"));
        finish(&db,3,"");
        crate::chat::admit(&db,"t",0,now(),"G-0002 new evidence",true).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["status"],"idle");
        assert_eq!(db.text(c"SELECT json_extract(context,'$.goalId') FROM team_dispatch WHERE id=4",&[]).unwrap(),"G-0002");
    }

    #[test]
    fn wait_preserves_external_dependency_without_promoting_old_votes() {
        for (marker,intent,expected) in [
            ("[GOAL_BLOCKED] need input","wait","external"),
            ("[GOAL_DONE] verified","wait","wait"),
            ("[GOAL_EXHAUSTED] no alternative","wait","wait"),
            ("[GOAL_BLOCKED] resolved","continue","pending"),
        ] {
            let (_file,db)=fixture();
            send(&db,if marker.starts_with(EXHAUSTED) {"/goal @A verify --non-blocking"} else {"/goal @A verify --duration=2h"}).unwrap();
            db.run(c"UPDATE team_dispatch SET context=json_set(context,'$.goalIntent',?,'$.goalReason','stand by') WHERE id=1",
                &[Text(intent)]).unwrap();
            finish(&db,1,&json!({"type":"update","text":marker}).to_string());
            assert_eq!(goal(&db)["member_status"]["A"],expected);
            if expected=="external" { assert_eq!(goal(&db)["next_review_at"],goal(&db)["final_review_at"]); }
        }
    }

    #[test]
    fn late_external_report_requires_explicit_id_and_respects_nonblocking() {
        for (command,text,expected) in [
            ("/goal @A verify --duration=2h","[GOAL_BLOCKED] G-0001 missing input","external"),
            ("/goal @A verify","[GOAL_BLOCKED] missing input","wait"),
            ("/goal @A verify --non-blocking","[GOAL_BLOCKED] G-0001 missing input","wait"),
        ] {
            let (_file,db)=fixture();
            send(&db,command).unwrap();
            intent(&db,1,"wait");
            db.run(c"INSERT INTO team_dispatch VALUES(2,0,'A','{}','finished',NULL)",&[]).unwrap();
            db.run(c"INSERT INTO ledger_message(team_id,kind,external_id,body,source,id) VALUES('t','speech','r4:2:call',?,'A','M-0002')",
                &[Text(&json!({"type":"update","text":text}).to_string())]).unwrap();
            db.immediate(|| projected(&db,"t",0,2)).unwrap();
            assert_eq!(goal(&db)["member_status"]["A"],expected);
            if expected=="external" { assert_eq!(goal(&db)["next_review_at"],goal(&db)["final_review_at"]); }
        }
    }

    #[test]
    fn scoped_stop_records_intent_and_only_renews_a_waiting_member_after_success() {
        let (_file,db)=fixture();
        send(&db,"/goal @A verify").unwrap();
        let request=json!({"status":"continue","reason":"new evidence"});
        assert_eq!(record_stop(&db,"t",1,"A",&request).unwrap()["goalIntentRecorded"],true);
        intent(&db,1,"wait");
        db.run(c"INSERT INTO team_dispatch VALUES(2,0,'A','{}','claimed',NULL)",&[]).unwrap();
        assert_eq!(record_stop(&db,"t",2,"A",&request).unwrap()["goalIntentRecorded"],false);
        assert_eq!(record_stop(&db,"t",2,"A",&json!({"reason":"stop"})).unwrap()["goalIntentRecorded"],false);
        db.run(c"UPDATE team_dispatch SET context='{\"policyGoal\":\"G-0001\"}' WHERE id=2",&[]).unwrap();
        assert_eq!(record_stop(&db,"t",2,"A",&request).unwrap()["goalIntentRecorded"],true);
        assert_eq!(goal(&db)["member_status"]["A"],"wait");
        finish(&db,2,"");
        assert_eq!(goal(&db)["dispatches"]["A"],3);
        assert_eq!(goal(&db)["renewals"]["A"],1);
        projected(&db,"t",0,2).unwrap();
        assert_eq!(goal(&db)["renewals"]["A"],1);
    }

    #[test]
    fn chat_cursor_only_allows_new_scoped_input() {
        let (_file,db)=fixture();
        send(&db,"/goal @A verify --duration=2h").unwrap();
        intent(&db,1,"wait");
        db.run(c"INSERT INTO ledger_agent_state VALUES('t','A','idle',0,8,0)",&[]).unwrap();
        db.run(c"INSERT INTO team_dispatch VALUES(2,0,'A','{\"policyGoal\":\"G-0001\",\"chatSeq\":8}','pending',NULL)",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["member_status"]["A"],"wait");
        db.run(c"INSERT INTO team_dispatch VALUES(3,0,'A','{\"policyGoal\":\"G-0001\",\"chatSeq\":9}','pending',NULL)",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["dispatches"]["A"],3);
        assert_eq!(goal(&db)["member_status"]["A"],"pending");
    }

    #[test]
    fn blocked_report_needs_a_bound_slice_or_explicit_id() {
        let (_file,db)=fixture();
        send(&db,"/goal @A verify").unwrap();
        db.run(c"INSERT INTO team_dispatch VALUES(2,0,'A','{}','claimed',NULL)",&[]).unwrap();
        let report=json!({"type":"update","text":"[GOAL_BLOCKED] missing file"});
        assert!(valid_blocked_report(&db,1,&report).unwrap());
        assert!(!valid_blocked_report(&db,2,&report).unwrap());
        let explicit=json!({"type":"update","text":"[GOAL_BLOCKED] G-0002 missing file"});
        assert!(!valid_blocked_report(&db,1,&explicit).unwrap());
        assert!(valid_blocked_report(&db,2,&explicit).unwrap());
    }

    #[test]
    fn startup_closes_known_compaction_failures_but_preserves_unknown_outcomes() {
        let (_file,db)=fixture();
        for reason in ["compaction_empty","compaction_length","unknown_outcome"] {
            db.run(c"INSERT INTO team_dispatch VALUES(NULL,0,'A',json_object('needsCheckReason',?),'needs_check',NULL)",&[Text(reason)]).unwrap();
        }
        crate::settle_known_failures(&db,"t").unwrap();
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='finished' AND json_extract(context,'$.goalFailure') LIKE 'compaction_%'",&[]).unwrap(),Some(2));
        assert_eq!(db.integer(c"SELECT id FROM team_dispatch WHERE status='needs_check'",&[]).unwrap(),Some(3));
    }

    #[test]
    fn waiting_member_can_request_bounded_resume_with_evidence() {
        let (_file,db)=fixture();
        send(&db,"/goal @A verify").unwrap();
        intent(&db,1,"wait");
        assert!(resume_member(&db,0,"","A","[GOAL_RESUME] G-0001").is_err());
        for id in 2..=4 {
            resume_member(&db,0,"","A","[GOAL_RESUME] G-0001 new evidence").unwrap();
            assert_eq!(goal(&db)["dispatches"]["A"],id);
            intent(&db,id,"wait");
        }
        assert!(resume_member(&db,0,"","A","[GOAL_RESUME] G-0001 another").is_err());
        assert_eq!(goal(&db)["renewals"]["A"],3);
    }

    #[test]
    fn five_members_progress_independently_despite_failures_and_slow_peer() {
        let (file,db)=fixture();
        db.run(c"UPDATE ledger_roster SET active=1",&[]).unwrap();
        db.run(c"INSERT INTO ledger_roster VALUES ('t','D',1),('t','E',1)",&[]).unwrap();
        send(&db,"/goal @A @B @C @D @E verify --max-rounds=2 --non-blocking").unwrap();
        db.run(c"UPDATE team_dispatch SET status='needs_check' WHERE id=1",&[]).unwrap();
        db.run(c"UPDATE team_dispatch SET status='finished' WHERE id=2",&[]).unwrap();
        db.run(c"UPDATE team_dispatch SET status='claimed' WHERE id=5",&[]).unwrap();
        intent(&db,3,"continue");
        assert_eq!(goal(&db)["member_status"],json!({"A":"blocked","B":"blocked","C":"pending","D":"pending","E":"running"}));
        intent(&db,6,"continue");
        drop(db);
        let db=Database::open_existing(&file.0).unwrap();
        intent(&db,4,"continue");
        assert_eq!(goal(&db)["member_rounds"],json!({"A":1,"B":1,"C":2,"D":2,"E":1}));
        intent(&db,7,"done");
        intent(&db,5,"continue");
        assert_eq!(goal(&db)["dispatches"]["E"],8);
        intent(&db,8,"done");
        assert_eq!(goal(&db)["status"],"blocked");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(8));
    }

    #[test]
    fn one_peer_checks_multiple_failed_dispatches_once_without_replay() {
        let (file,db)=fixture();
        db.run(c"UPDATE ledger_roster SET active=1",&[]).unwrap();
        send(&db,"/goal @A @B @C verify").unwrap();
        db.run(c"UPDATE team_dispatch SET status='needs_check' WHERE id IN (1,2)",&[]).unwrap();
        intent(&db,3,"wait");
        assert_eq!(goal(&db)["dispatches"],json!({"A":1,"B":2,"C":4}));
        let prompt=db.text(c"SELECT json_extract(context,'$.prompt') FROM team_dispatch WHERE id=4",&[]).unwrap();
        assert!(prompt.contains("派发 #1") && prompt.contains("派发 #2") && prompt.contains("不重放"));
        drop(db);
        let db=Database::open_existing(&file.0).unwrap();
        intent(&db,4,"wait");
        for _ in 0..3 { tick(&db,"t",0).unwrap(); }
        assert_eq!(goal(&db)["status"],"idle");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(4));
    }

    #[test]
    fn peer_reply_reuses_unread_delivery_during_another_members_work() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B verify --max-rounds=2").unwrap();
        let prompt=db.text(c"SELECT json_extract(context,'$.prompt') FROM team_dispatch WHERE id=1",&[]).unwrap();
        assert!(prompt.contains("send_message") && prompt.contains("逐个") && prompt.contains("reply_to"));
        intent(&db,1,"wait");
        db.run(c"INSERT INTO ledger_agent_state VALUES('t','A','idle',0,0,9)",&[]).unwrap();
        db.run(c"INSERT INTO team_dispatch VALUES(3,0,'A','{\"policyGoal\":\"G-0001\",\"inboxSeq\":9}','pending',NULL)",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["member_status"]["A"],"wait");
        db.run(c"INSERT INTO team_dispatch VALUES(4,0,'A','{\"policyGoal\":\"G-0001\",\"inboxSeq\":10}','pending',NULL)",&[]).unwrap();
        for _ in 0..3 { tick(&db,"t",0).unwrap(); }
        assert_eq!(goal(&db)["dispatches"],json!({"A":4,"B":2}));
        assert_eq!(goal(&db)["member_rounds"],json!({"A":2,"B":1}));
        intent(&db,4,"done");
        intent(&db,2,"wait");
        assert_eq!(goal(&db)["status"],"idle");
        send(&db,"/goal resume G-0001").unwrap();
        assert_eq!(goal(&db)["member_rounds"],json!({"A":2,"B":2}));
        intent(&db,5,"done");
        assert_eq!(goal(&db)["status"],"completed");
    }

    #[test]
    fn bounded_renewals_leave_peers_asleep_and_survive_edit() {
        let (_file,db)=fixture();
        send(&db,"/goal --continuous @A @B improve").unwrap();
        intent(&db,1,"wait");
        db.run(c"UPDATE team_dispatch SET status='claimed' WHERE id=2",&[]).unwrap();
        assert_eq!(tick_at(&db,"t",0,now()+120_000).unwrap(),None);
        for id in 2..=5 { intent(&db,id,"continue"); }
        assert_eq!(goal(&db)["round"],4);
        assert_eq!(goal(&db)["status"],"idle");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE agent='A'",&[]).unwrap(),Some(1));
        send(&db,"/goal edit G-0001 revised").unwrap();
        assert_eq!(goal(&db)["status"],"paused");
        assert_eq!(goal(&db)["renewals"]["B"],3);
        assert_eq!(goal(&db)["round"],4);
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(5));
        send(&db,"/goal resume G-0001").unwrap();
        assert_eq!(goal(&db)["renewals"],json!({}));
    }

    #[test]
    fn idle_delivery_reuses_one_dispatch_and_external_wait_skips_regular_reviews() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B verify --duration=4h").unwrap();
        intent(&db,1,"blocked");
        intent(&db,2,"done");
        assert_eq!(tick(&db,"t",0).unwrap(),goal(&db)["final_review_at"].as_i64());
        db.run(c"INSERT INTO team_dispatch VALUES(3,0,'A','{\"wakeGoal\":\"G-0001\"}','pending',NULL)",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"done"}));
        intent(&db,3,"done");
        assert_eq!(goal(&db)["status"],"completed");
    }

    #[test]
    fn capped_member_can_continue_after_review_or_targeted_input() {
        for targeted in [true,false] {
            let (_file,db)=fixture();
            send(&db,"/goal @A verify --duration=4h").unwrap();
            for id in 1..=4 { intent(&db,id,"continue"); }
            let snapshot=goal(&db);
            assert_eq!(snapshot["renewals"]["A"],3);
            if targeted {
                db.run(c"INSERT INTO team_dispatch VALUES(5,0,'A','{\"wakeGoal\":\"G-0001\"}','pending',NULL)",&[]).unwrap();
                tick(&db,"t",0).unwrap();
            } else {
                tick_at(&db,"t",0,snapshot["next_review_at"].as_i64().unwrap()).unwrap();
            }
            intent(&db,5,"continue");
            assert_eq!(goal(&db)["renewals"]["A"],1);
            assert_eq!(goal(&db)["round"],6);
            assert_eq!(goal(&db)["deadline_at"],snapshot["deadline_at"]);
        }
    }

    #[test]
    fn silent_wait_keeps_reviewing_until_final_checkpoint() {
        let (_file,db)=fixture();
        send(&db,"/goal --non-blocking --duration=4h @A verify").unwrap();
        finish(&db,1,"");
        let mut snapshot=goal(&db);
        assert_eq!(snapshot["member_status"]["A"],"wait");
        let last=snapshot["final_review_at"].as_i64().unwrap();
        let mut at=snapshot["next_review_at"].as_i64().unwrap();
        for count in 1..=13 {
            tick_at(&db,"t",0,at).unwrap();
            snapshot=goal(&db);
            assert_eq!(snapshot["review_count"],count);
            snapshot["member_status"]["A"]=json!("wait");
            settle(&mut snapshot,&["A".to_owned()],at);
            save(&db,&snapshot).unwrap();
            if at==last { break; }
            at=last.min(at+if count==1 {600_000} else {1_200_000});
            assert_eq!(snapshot["next_review_at"],at);
        }
        assert_eq!(snapshot["final_reviewed"],true);
        assert!(snapshot["next_review_at"].is_null());
    }

    #[test]
    fn external_only_gets_one_final_review() {
        let (_file,db)=fixture();
        send(&db,"/goal @A verify --duration=4h").unwrap();
        intent(&db,1,"blocked");
        let last=goal(&db)["final_review_at"].as_i64().unwrap();
        assert_eq!(tick_at(&db,"t",0,last-1).unwrap(),Some(last));
        tick_at(&db,"t",0,last).unwrap();
        assert_eq!(goal(&db)["review_agent"],"A");
        intent(&db,2,"blocked");
        assert!(goal(&db)["next_review_at"].is_null());
    }

    #[test]
    fn timed_reviews_survive_restart_and_only_wake_one_member() {
        let (file,db)=fixture();
        assert_eq!(saved_deadline(&db).unwrap(),None);
        send(&db,"/goal --duration=4h @A @B verify").unwrap();
        intent(&db,1,"wait");
        intent(&db,2,"wait");
        let due=tick(&db,"t",0).unwrap().unwrap();
        drop(db);
        let db=Database::open_existing(&file.0).unwrap();
        assert_eq!(saved_deadline(&db).unwrap(),Some(due));
        assert_eq!(tick_at(&db,"t",0,due-1).unwrap(),Some(due));
        for _ in 0..2 { tick_at(&db,"t",0,due).unwrap(); }
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"wait"}));
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(3));
        intent(&db,3,"wait");
        let next=tick(&db,"t",0).unwrap().unwrap();
        assert!(next >= due+300_000);
        tick_at(&db,"t",0,next).unwrap();
        assert_eq!(goal(&db)["review_agent"],"B");
        let end=goal(&db)["deadline_at"].as_i64().unwrap();
        tick_at(&db,"t",0,end).unwrap();
        assert_eq!(goal(&db)["status"],"limit");
        assert!(send(&db,"/goal edit G-0001 reset").is_err());
        assert_eq!(db.text(c"SELECT status FROM team_dispatch WHERE id=4",&[]).unwrap(),"discarded");
    }

    #[test]
    fn timed_continuous_goal_keeps_final_review_after_phase_completion() {
        let (_file,db)=fixture();
        send(&db,"/goal --continuous --duration=2h @A verify").unwrap();
        intent(&db,1,"done");
        let snapshot=goal(&db);
        assert_eq!(snapshot["status"],"idle");
        assert_eq!(snapshot["next_review_at"],snapshot["final_review_at"]);
        tick_at(&db,"t",0,snapshot["final_review_at"].as_i64().unwrap()).unwrap();
        assert_eq!(goal(&db)["review_agent"],"A");
    }

    #[test]
    fn held_success_only_reviews_at_final_checkpoint() {
        let (_file,db)=fixture();
        for bad in ["--hold-until-deadline","--duration=0s","--duration=4","--duration=99999999999999999h"] {
            assert!(send(&db,&format!("/goal @A verify {bad}")).is_err());
        }
        send(&db,"/goal --duration=2h --hold-until-deadline @A verify").unwrap();
        intent(&db,1,"done");
        let snapshot=goal(&db);
        assert_eq!(snapshot["status"],"idle");
        assert_eq!(snapshot["next_review_at"],snapshot["final_review_at"]);
        tick_at(&db,"t",0,snapshot["final_review_at"].as_i64().unwrap()).unwrap();
        intent(&db,2,"done");
        let end=snapshot["deadline_at"].as_i64().unwrap();
        assert_eq!(tick(&db,"t",0).unwrap(),Some(end));
        tick_at(&db,"t",0,end).unwrap();
        assert_eq!(goal(&db)["status"],"completed");
    }

    #[test]
    fn slice_admission_persists_across_worker_replacement() {
        let (file,db)=fixture();
        send(&db,"/goal @A @B verify").unwrap();
        db.run(c"UPDATE team_dispatch SET status='claimed'",&[]).unwrap();
        for _ in 0..30 { assert!(admit_model(&db,1,1000).unwrap()); }
        assert!(admit_model(&db,2,1000).unwrap());
        drop(db);
        let db=Database::open_existing(&file.0).unwrap();
        assert!(!admit_model(&db,1,1001).unwrap());
        assert!(!admit_model(&db,2,901000).unwrap());
        finish(&db,1,"");
        finish(&db,2,"");
        assert_eq!(goal(&db)["status"],"idle");
    }

    #[test]
    fn late_public_confirmation_repairs_only_the_original_members_missing_report() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B first").unwrap();
        finish(&db,1,"[GOAL_DONE] verified");
        db.run(c"UPDATE team_dispatch SET status='finished' WHERE id=2",&[]).unwrap();
        db.run(c"INSERT INTO ledger_message(team_id,source,kind,external_id,body) VALUES
            ('t','B','speech','stop:2:end','{\"type\":\"update\",\"text\":\"[GOAL_DONE] personal work\"}')",&[]).unwrap();
        db.immediate(|| projected(&db,"t",0,2)).unwrap();
        assert_eq!(goal(&db)["status"],"idle");
        for (actor,kind,policy,body) in [
            ("C","update","","[GOAL_DONE] G-0001 outsider"),
            ("B","chat","","[GOAL_DONE] G-0001 chat"),
            ("B","update","G-0002","[GOAL_DONE] G-0001 wrong scope"),
            ("B","update","","[GOAL_DONE] G-00010 other goal"),
            ("B","update","","[GOAL_DONE] G-0001"),
            ("B","update","","[GOAL_DONE] G-0001已完成，复核通过"),
        ] {
            db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES(0,?,?,'finished')",
                &[Text(actor),Text(&json!({"policyGoal":policy}).to_string())]).unwrap();
            let dispatch=db.integer(c"SELECT last_insert_rowid()",&[]).unwrap().unwrap();
            db.run(c"INSERT INTO ledger_message(team_id,source,kind,external_id,body,id) VALUES('t',?,'speech','r4:'||?||':call',?,'M-'||last_insert_rowid())",
                &[Text(actor),Integer(dispatch),Text(&json!({"type":kind,"text":body}).to_string())]).unwrap();
            db.immediate(|| projected(&db,"t",0,dispatch)).unwrap();
            assert_eq!(goal(&db)["status"],if body.contains("复核通过") {"completed"} else {"idle"});
        }
        let completed=goal(&db);
        assert_eq!(db.text(c"SELECT value FROM records WHERE key='message-goals:M-8'",&[]).unwrap(),r#"["G-0001"]"#);
        assert_eq!(completed["member_status"],json!({"A":"done","B":"done"}));
        send(&db,"/goal edit G-0001 different").unwrap();
        db.immediate(|| reconcile_reports(&db,"t",0,None)).unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"pending"}));
    }

    #[test]
    fn legacy_slow_peer_gets_one_assistance_pass_without_stealing_other_work() {
        let (_file,db)=fixture();
        db.run(c"UPDATE ledger_roster SET active=1 WHERE agent='C'",&[]).unwrap();
        send(&db,"/goal @A @B @C parallel").unwrap();
        db.run(c"UPDATE records SET value=json_remove(value,'$.schedule_version') WHERE key='goal:G-0001'",&[]).unwrap();
        db.run(c"UPDATE team_dispatch SET status='claimed' WHERE id=3",&[]).unwrap();
        finish(&db,1,"A progress");
        finish(&db,2,"B progress");
        let deadline=tick(&db,"t",0).unwrap().unwrap();
        assert_eq!(tick_at(&db,"t",0,deadline-1).unwrap(),Some(deadline));
        send(&db,"/goal @B other").unwrap();
        tick_at(&db,"t",0,deadline+1000).unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"reported","C":"running"}));
        assert_eq!(db.integer(c"SELECT json_extract(context,'$.goalAssist') FROM team_dispatch WHERE id=5",&[]).unwrap(),Some(1));
        db.run(c"UPDATE team_dispatch SET status='finished' WHERE id=5",&[]).unwrap();
        db.immediate(|| projected(&db,"t",0,5)).unwrap();
        finish(&db,4,"[GOAL_DONE] other complete");
        tick_at(&db,"t",0,deadline+2000).unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"reported","B":"pending","C":"running"}));
        finish(&db,6,"B assisted");
        tick_at(&db,"t",0,deadline+200000).unwrap();
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(6));
        assert_eq!(goal(&db)["round"],1);
        assert_eq!(goal(&db)["reports"]["A"],"A progress");
        finish(&db,3,"[GOAL_DONE] peer unblocked");
        assert_eq!(goal(&db)["round"],2);
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"pending","C":"done"}));
    }

    #[test]
    fn edit_supersedes_wait_and_relaunches_only_edited_goal() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B first --max-rounds=5\n/goal @B other").unwrap();
        finish(&db,1,"[GOAL_DONE] proof");
        let args=json!({"background":"context","question":"which?","options":["one","two"]});
        crate::questions::ask(&db,2,"B",&args,None).unwrap();
        finish(&db,2,"");
        assert_eq!(goal(&db)["member_status"]["B"],"waiting");
        assert!(send(&db,"/goal edit G-0001 \"  \"").is_err());
        send(&db,r#"/goal edit G-0001 "new  scope\nnext""#).unwrap();
        let revised=goal(&db);
        assert_eq!(revised["objective"],"new  scope\nnext");
        assert_eq!(revised["max_rounds"],5);
        assert_eq!(revised["member_status"],json!({"A":"pending","B":"pending"}));
        assert_eq!(revised["reports"],json!({}));
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='pending'",&[]).unwrap(),Some(3));
        assert!(crate::questions::control(&db,0,"answer Q-0001 \"late\"").is_err());
        send(&db,"/goal edit G-0001 newer").unwrap();
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='discarded'",&[]).unwrap(),Some(2));
        send(&db,"/goal cancel G-0001").unwrap();
        assert!(send(&db,"/goal edit G-0001 cancelled").is_err());
    }

    #[test]
    fn question_modes_are_scoped_and_pending_questions_resume_once() {
        let (_file,db)=fixture();
        send(&db,"/goal @A first --non-blocking --max-rounds=2\n/goal @B second").unwrap();
        let args=json!({"background":"context","question":"which?","options":["one","two"]});
        assert_eq!(crate::questions::ask(&db,1,"A",&args,None).unwrap()["decision"],crate::questions::NON_BLOCKING);
        assert_eq!(crate::questions::ask(&db,2,"B",&args,None).unwrap()["question_id"],"Q-0001");
        finish(&db,2,"");
        send(&db,"/goal nonblocking G-0002").unwrap();
        for _ in 0..2 { tick(&db,"t",0).unwrap(); }
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE agent='B' AND status='pending'",&[]).unwrap(),Some(1));
        assert!(crate::questions::control(&db,0,"answer Q-0001 \"again\"").is_err());
        crate::questions::control(&db,0,"questions off").unwrap();
        assert_eq!(crate::questions::ask(&db,1,"A",&args,None).unwrap()["decision"],"当前会话禁止提问，请自行判断");
        finish(&db,1,"[GOAL_BLOCKED] missing permission");
        assert_eq!(goal(&db)["round"],1);
        assert_eq!(goal(&db)["status"],"idle");
    }

    #[test]
    fn multiline_atomic_and_strict() {
        let (_file,db)=fixture();
        for bad in ["/goal @A", "/goal plain", "/goal @A @A duplicate", "/goal @A test --max-rounds=0",
            "/goal @A test --max-rounds=101", "/goal @A test\n/stop", "/goal @B --T-0001", "/goal @A test\n/goal @X invalid"] {
            assert!(send(&db,bad).is_err(),"{bad}");
        }
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(0));
        send(&db,"/goal @A @B first goal\r\n\n/goal @A second goal").unwrap();
        assert_eq!(db.integer(c"SELECT count(*) FROM records",&[]).unwrap(),Some(2));
        send(&db,"/goal pause G-0001").unwrap();
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='pending'",&[]).unwrap(),Some(1));
    }

    #[test]
    fn exhaustion_requires_unanimity_across_rounds_and_can_be_withdrawn() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B verify --non-blocking").unwrap();
        finish(&db,1,r#"{"text":"[GOAL_EXHAUSTED] tests passed; missing browser"}"#);
        finish(&db,2,"[GOAL_EXHAUSTED]   ");
        assert_eq!(goal(&db)["status"],"idle");
        send(&db,"/goal resume G-0001").unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"exhausted","B":"pending"}));
        finish(&db,3,"[GOAL_EXHAUSTED] no alternate path");
        assert_eq!(goal(&db)["status"],"blocked");
        let reason=goal(&db)["reason"].as_str().unwrap().to_owned();
        assert!(reason.contains("missing browser") && reason.contains("no alternate path"));
        assert!(resume_member(&db,0,"G-0001","C","[GOAL_RESUME] retry").is_err());
        resume_member(&db,0,"G-0001","B","[GOAL_RESUME] new evidence").unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"exhausted","B":"pending"}));
        finish(&db,4,"[GOAL_EXHAUSTED] still missing browser");
        send(&db,"/goal resume G-0001").unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"pending"}));
        finish(&db,5,"[GOAL_DONE] browser verified");
        finish(&db,6,"[GOAL_DONE] independent check");
        assert_eq!(goal(&db)["status"],"completed");
    }

    #[test]
    fn conflicting_confirmations_trigger_review_not_completion_or_blocking() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B verify --non-blocking").unwrap();
        finish(&db,1,"[GOAL_DONE] tests passed");
        finish(&db,2,"[GOAL_EXHAUSTED] browser unavailable");
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"pending"}));
        let prompt=db.text(c"SELECT json_extract(context,'$.prompt') FROM team_dispatch WHERE id=3",&[]).unwrap();
        assert!(prompt.contains("tests passed") && prompt.contains("browser unavailable") && prompt.contains("分歧"));
        finish(&db,3,"[GOAL_DONE] verified");
        finish(&db,4,"[GOAL_EXHAUSTED] cannot verify");
        assert_eq!(goal(&db)["status"],"paused");
        send(&db,"/goal resume G-0001").unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"pending"}));
    }

    #[test]
    fn blocking_mode_does_not_count_exhaustion() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B verify --non-blocking").unwrap();
        finish(&db,1,"[GOAL_EXHAUSTED] browser unavailable");
        send(&db,"/goal blocking G-0001").unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"pending"}));
        finish(&db,2,"[GOAL_EXHAUSTED] cannot verify");
        finish(&db,3,"[GOAL_DONE] tested");
        assert_eq!(goal(&db)["member_status"],json!({"A":"done","B":"wait"}));
    }

    #[test]
    fn legacy_unlimited_progress_can_pass_ten_and_stagnation_is_resumable() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B long goal").unwrap();
        db.run(c"UPDATE records SET value=json_remove(value,'$.schedule_version') WHERE key='goal:G-0001'",&[]).unwrap();
        assert_eq!(goal(&db)["max_rounds"],Value::Null);
        finish(&db,1,"[GOAL_DONE] checked");
        for dispatch in 2..=12 { finish(&db,dispatch,&format!("progress {dispatch}")); }
        assert_eq!(goal(&db)["round"],12);
        assert_eq!(goal(&db)["status"],"running");
        for dispatch in 13..=15 { finish(&db,dispatch,"progress 12"); }
        assert_eq!(goal(&db)["status"],"paused");
        assert_eq!(goal(&db)["member_status"],json!({"A":"done"}));
        send(&db,"/goal resume G-0001").unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"done","B":"pending"}));
        finish(&db,16,"[GOAL_DONE] verified");
        assert_eq!(goal(&db)["status"],"completed");
    }

    #[test]
    fn durable_collaboration_requires_consensus() {
        let (file,db)=fixture();
        send(&db,"/goal @A @B first goal").unwrap();
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='pending'",&[]).unwrap(),Some(2));
        finish(&db,1,"[GOAL_DONE] evidence");
        drop(db);
        let db=Database::open_existing(&file.0).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(db.text(c"SELECT agent FROM team_dispatch WHERE id=2",&[]).unwrap(),"B");
        assert_eq!(goal(&db)["member_status"],json!({"A":"done","B":"pending"}));
        db.run(c"UPDATE team_dispatch SET context=json_set(context,'$.goalIntent','continue','$.goalReason','verify') WHERE id=2",&[]).unwrap();
        finish(&db,2,"continue");
        assert_eq!(goal(&db)["round"],2);
        assert_eq!(goal(&db)["member_status"],json!({"A":"done","B":"pending"}));
        finish(&db,3,"[GOAL_DONE] verified");
        assert_eq!(goal(&db)["status"],"completed");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(3));
        assert!(resume_member(&db,0,"G-0001","C","[GOAL_RESUME] retry").is_err());
        for _ in 0..2 {
            resume_member(&db,0,"G-0001","A",&json!({"text":"[GOAL_RESUME] retry"}).to_string()).unwrap();
        }
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"done"}));
        finish(&db,4,"[GOAL_DONE] checked");
        assert_eq!(goal(&db)["status"],"completed");
        assert_eq!(goal(&db)["objective"],"first goal");
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(4));
    }

    #[test]
    fn ordinary_updates_preserve_confirmation_but_explicit_resume_revokes_it() {
        for (last, expected) in [("more details", "completed"), ("[GOAL_RESUME] recheck", "running")] {
            let (_file,db)=fixture();
            send(&db,"/goal @A first goal").unwrap();
            db.run(c"INSERT INTO ledger_message(team_id,kind,external_id,body) VALUES('t','speech','r4:1:early','[GOAL_DONE] proof')",&[]).unwrap();
            finish(&db,1,last);
            assert_eq!(goal(&db)["status"],expected);
        }
    }

    #[test]
    fn structured_reports_use_text_before_truncation_and_distinguish_missing_reports() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B first goal").unwrap();
        finish(&db,1,&json!({"evidence":["长".repeat(1500)],"text":"[GOAL_DONE] checked"}).to_string());
        finish(&db,2,&json!({"subject":"check","text":"[GOAL_BLOCKED] need access"}).to_string());
        assert_eq!(goal(&db)["member_status"],json!({"A":"done","B":"external"}));
        assert_eq!(goal(&db)["status"],"idle");
        send(&db,"/goal resume G-0001").unwrap();
        db.run(c"UPDATE team_dispatch SET status='finished' WHERE id=3",&[]).unwrap();
        db.immediate(|| projected(&db,"t",0,3)).unwrap();
        assert_eq!(goal(&db)["member_status"]["B"],"wait");
    }

    #[test]
    fn one_failed_member_does_not_cancel_other_members() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B first goal").unwrap();
        db.run(c"UPDATE team_dispatch SET status='finished' WHERE id=1",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["status"],"running");
        assert_eq!(goal(&db)["member_status"],json!({"A":"blocked","B":"pending"}));
        finish(&db,2,"[GOAL_DONE] reviewed");
        assert_eq!(goal(&db)["status"],"blocked");
        send(&db,"/goal resume G-0001").unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"done"}));
        finish(&db,3,"[GOAL_DONE] fixed");
        assert_eq!(goal(&db)["status"],"completed");
    }

    #[test]
    fn stopping_goals_clears_live_member_status_but_retains_completed_members() {
        let (_file, db) = fixture();
        send(&db, "/goal @A @B first goal").unwrap();
        finish(&db, 1, "[GOAL_DONE] verified");
        db.run(c"UPDATE team_dispatch SET status='claimed' WHERE id=2", &[]).unwrap();
        tick(&db, "t", 0).unwrap();
        assert_eq!(goal(&db)["member_status"], json!({"A":"done","B":"running"}));
        db.immediate(|| {
            db.run(c"UPDATE team_dispatch SET status='discarded' WHERE id=2", &[])?;
            pause_all(&db)
        }).unwrap();
        assert_eq!(goal(&db)["status"], "paused");
        assert_eq!(goal(&db)["member_status"], json!({"A":"done"}));
        send(&db, "/goal resume G-0001").unwrap();
        assert_eq!(goal(&db)["member_status"], json!({"A":"done","B":"pending"}));
        send(&db, "/goal cancel G-0001").unwrap();
        assert_eq!(goal(&db)["member_status"], json!({"A":"done"}));
    }

    #[test]
    fn known_failures_do_not_lock_members_or_replay_failed_work() {
        for reason in ["http_400", "http_402", "compaction"] {
            let (_file,db)=fixture();
            send(&db,"/goal @A @B first goal").unwrap();
            db.run(c"UPDATE team_dispatch SET status='needs_check',context=json_set(context,'$.needsCheckReason',CASE id WHEN 1 THEN ? ELSE 'unknown_outcome' END)",&[Text(reason)]).unwrap();
            super::super::settle_known_failures(&db,"t").unwrap();
            assert_eq!(db.text(c"SELECT status||':'||json_extract(context,'$.goalFailure') FROM team_dispatch WHERE id=1",&[]).unwrap(),format!("finished:{reason}"));
            send(&db,"/goal @A next").unwrap();
            assert_eq!(send(&db,"/goal @B next").unwrap_err(),"Goal: B：派发 #2 待核对（unknown_outcome）");
        }
    }

    #[test]
    fn failed_goal_dispatch_exposes_reason() {
        let (_file,db)=fixture();
        send(&db,"/goal @A first goal --non-blocking").unwrap();
        db.run(c"UPDATE team_dispatch SET status='finished',context=json_set(context,'$.goalFailure','provider_timeout') WHERE id=1",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["reason"],"A：派发 #1 执行失败（provider_timeout）");
    }

    #[test]
    fn external_peer_can_wake_while_failed_dispatch_requires_check() {
        let (_file,db)=fixture();
        send(&db,"/goal @A @B first goal").unwrap();
        finish(&db,1,"[GOAL_BLOCKED] missing file");
        db.run(c"UPDATE team_dispatch SET status='needs_check',
            context=json_set(context,'$.needsCheckReason','provider_transport_error') WHERE id=2",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["reports"]["A"],"[GOAL_BLOCKED] missing file");
        assert_eq!(goal(&db)["status"],"idle");
        assert_eq!(goal(&db)["reason"],"等待外部条件；B：派发 #2 待核对（provider_transport_error）");
        assert!(send(&db,"/goal resume G-0001").is_err());
        db.run(c"INSERT INTO team_dispatch VALUES(3,0,'A','{\"wakeGoal\":\"G-0001\"}','pending',NULL)",&[]).unwrap();
        tick(&db,"t",0).unwrap();
        assert_eq!(goal(&db)["member_status"],json!({"A":"pending","B":"blocked"}));
    }

    #[test]
    fn paused_blocked_limits_cancel_and_stop() {
        let (_file,db)=fixture();
        send(&db,"/goal @A first goal --max-rounds=1").unwrap();
        finish(&db,1,"[GOAL_BLOCKED] help");
        assert_eq!(goal(&db)["status"],"limit");
        assert!(send(&db,"/goal resume G-0001").is_err());
        send(&db,"/goal @A first goal").unwrap();
        db.run(c"UPDATE team_dispatch SET status='discarded' WHERE status='pending'",&[]).unwrap();
        pause_all(&db).unwrap();
        tick(&db,"t",0).unwrap();
        send(&db,"/goal resume G-0002").unwrap();
        send(&db,"/goal cancel G-0002").unwrap();
        assert!(send(&db,"/goal resume G-0002").is_err());
        assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch WHERE status='pending'",&[]).unwrap(),Some(0));
    }

    #[test]
    fn unknown_and_failed_receipts_are_never_replayed() {
        for status in ["needs_check","finished","discarded"] {
            let (_file,db)=fixture();
            send(&db,"/goal @A first goal").unwrap();
            db.run(c"UPDATE team_dispatch SET status=?",&[Text(status)]).unwrap();
            tick(&db,"t",0).unwrap();
            assert_eq!(goal(&db)["status"],"blocked");
            if status=="needs_check" { assert!(send(&db,"/goal resume G-0001").is_err()); }
            assert_eq!(db.integer(c"SELECT count(*) FROM team_dispatch",&[]).unwrap(),Some(1));
        }
    }

    #[test]
    fn configurable_slice_auto_continue_and_wake_all_review() {
        let (_file, db) = fixture();
        send(&db, "/goal --continuous --duration=2h @A @B solve").unwrap();
        db.run(c"UPDATE team_dispatch SET status='claimed'", &[]).unwrap();
        let slice_policy = SlicePolicy { max_calls: 60, max_ms: 900_000, auto_continue: true };
        for _ in 0..60 { assert!(admit_model_with_policy(&db, 1, 1000, slice_policy).unwrap()); }
        assert!(!admit_model_with_policy(&db, 1, 1001, slice_policy).unwrap());
        assert_eq!(
            db.text(c"SELECT json_extract(context,'$.goalIntent') FROM team_dispatch WHERE id=1", &[]).unwrap(),
            "continue"
        );
        // Past goalDeadline, auto_continue must yield to wait instead of continuing forever
        let end = goal(&db)["deadline_at"].as_i64().unwrap();
        assert!(!admit_model_with_policy(&db, 2, end + 1, slice_policy).unwrap());
        assert_eq!(
            db.text(c"SELECT json_extract(context,'$.goalIntent') FROM team_dispatch WHERE id=2", &[]).unwrap(),
            "wait"
        );
        // Wake-all review wakes every waiting member at fixed base_ms without 4x backoff
        intent(&db, 1, "wait");
        intent(&db, 2, "wait");
        let review_policy = ReviewPolicy { max_renewals: 12, base_ms: 45_000, wake_all: true };
        let mut snap = goal(&db);
        settle_with_policy(&mut snap, &["A".into(), "B".into()], 2000, review_policy);
        assert_eq!(snap["next_review_at"], json!(47_000));
        save(&db, &snap).unwrap();
        review_with_policy(&db, "t", 0, &mut snap, 47_000, review_policy).unwrap();
        save(&db, &snap).unwrap();
        assert_eq!(goal(&db)["status"], "running");
        assert_eq!(goal(&db)["member_status"], json!({"A": "pending", "B": "pending"}));
    }

    #[test]
    fn resume_running_goal_revives_only_blocked_member_without_interrupting_running_peers() {
        let (_file, db) = fixture();
        send(&db, "/goal --continuous --duration=2h @A @B solve").unwrap();
        // When all members are active (no blocked member), resume on running is still rejected
        assert!(send(&db, "/goal resume G-0001").is_err());
        // A fails transiently -> A becomes blocked while B keeps running
        db.run(c"UPDATE team_dispatch SET status='finished',
            context=json_set(context,'$.goalFailure','provider_protocol_error') WHERE id=1", &[]).unwrap();
        db.run(c"UPDATE team_dispatch SET status='claimed' WHERE id=2", &[]).unwrap();
        tick(&db, "t", 0).unwrap();
        assert_eq!(goal(&db)["status"], "running");
        assert_eq!(goal(&db)["member_status"], json!({"A": "blocked", "B": "running"}));
        let b_dispatch_before = goal(&db)["dispatches"]["B"].as_i64().unwrap();
        // Resuming G-0001 re-enqueues only A (round 2) and leaves B's running dispatch untouched
        send(&db, "/goal resume G-0001").unwrap();
        let after = goal(&db);
        assert_eq!(after["status"], "running");
        assert_eq!(after["member_status"], json!({"A": "pending", "B": "running"}));
        assert_eq!(after["member_rounds"]["A"], json!(2));
        assert_eq!(after["dispatches"]["B"].as_i64().unwrap(), b_dispatch_before);
        assert!(after["dispatches"]["A"].as_i64().unwrap() > b_dispatch_before);
    }
}
