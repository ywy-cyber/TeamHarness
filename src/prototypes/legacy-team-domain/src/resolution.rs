use super::*;
use serde_json::json;

pub struct Context<'a> {
    pub sessions: &'a [Value],
    pub successor_id: &'a str,
    pub sequence: u64,
    pub now: u64,
}

pub fn decide(original: &Value, source: &Value, input: &Value, fingerprint: &str, context: Context<'_>) -> Decision {
    let mut team = original.clone();
    let mut task = source.clone();
    let mut keys = vec!["submission_id", "previous_version", "actor", "item_id", "action", "reason", "evidence"];
    if input.get("successor").is_some() { keys.push("successor"); }
    if !exact(input, &keys) { return Err(fail("decision", "用户决策字段不合法")); }
    for field in ["submission_id", "actor", "item_id", "reason", "evidence"] {
        if !nonblank(&input[field]) { return Err(fail("decision", format!("用户决策缺少{field}"))); }
    }
    let submission = text(&input["submission_id"]);
    if let Some(prior) = team["decisionSubmissions"].get(submission) {
        if prior["fingerprint"] != fingerprint { return Err(fail("idempotency", "同一用户决策ID不能改内容")); }
        return Ok(Plan { result: prior["response"].clone(), writes: vec![] });
    }
    if team["state"] != "escalated" || team["rounds"] != 3 { return Err(fail("decision", "仅处理三轮升级，不能重置或增加协商轮次")); }
    if input["previous_version"] != team["version"] { return Err(fail("stale_version", "用户决策须指向升级的当前版本")); }
    let item = &input["item_id"];
    let item_id = text(item);
    if !list(&team["unresolved"]).contains(item) { return Err(fail("decision", "只能决定明确未决项")); }
    let action = text(&input["action"]);
    if !matches!(action, "accept" | "revise" | "stop") { return Err(fail("decision", "选择accept/revise/stop")); }
    if team["decisions"].get(item_id).is_some() { return Err(fail("decision", "本项已有用户决策；续办从已关联任务进入")); }
    if !matches!(text(&task["status"]), "todo" | "paused" | "blocked") { return Err(fail("task_busy", "先等待旧任务停止，再决定范围")); }
    if context.sessions.iter().filter(|session| session["taskId"] == task["id"] || session["teamTaskId"] == task["id"])
        .any(|session| !list(&session["pendingTools"]).is_empty() || matches!(text(&session["status"]), "running" | "pause_requested" | "cancel_requested" | "unknown")) {
        return Err(fail("reconcile", "旧执行或副作用尚未核对；不能变更标准"));
    }
    let current = team["current"].get(item_id);
    let deletion = team["deletions"].get(item_id);
    if action == "accept" && (current.is_none() || deletion.is_some()) { return Err(fail("decision", "接受须指向现存提案，删除争议请停止或缩范围")); }
    if action != "revise" && input.get("successor").is_some() { return Err(fail("decision", "仅revise可给后继标准")); }
    let mut affected = vec![item.clone()];
    expand(&mut affected, &task["items"], |_| false);
    let mut record = json!({"id":submission,"actor":input["actor"],"source":"trusted-local-user","action":action,"itemId":item,
        "version":team["version"],"reason":input["reason"],"evidence":input["evidence"],
        "factStatus":"未证实；用户决定不替代事实证据","created":context.now,"affected":affected});
    if let Some(proposal) = current.or(deletion) { record["proposal"] = proposal.clone(); }
    let mut writes = Vec::new();
    if action == "revise" {
        let standard = &input["successor"];
        let (mut successor, wait_for) = build_successor(&task, standard, &affected, &context)?;
        let key = format!("task:{}", context.successor_id);
        writes.push(("task-sequence".into(), json!(context.sequence + 1)));
        writes.push((key.clone(), successor.clone()));
        successor["continuation"] = json!({"taskId":task["id"],"teamId":team["id"],"decisionId":submission,
            "version":team["version"],"waitFor":wait_for,"factStatus":record["factStatus"]});
        writes.push((key, successor));
        record["successorTaskId"] = json!(context.successor_id);
        record["newStandard"] = standard.clone();
    }
    if action != "accept" {
        for id in affected.iter().map(text) {
            if let Some(result) = task["itemResults"].get_mut(id) { result["stale"] = json!(true); }
            if let Some(decision) = team["decisions"].get_mut(id) { decision["superseded"] = json!(true); }
        }
    }
    team["decisions"][item_id] = record.clone();
    let remaining: Vec<_> = list(&team["unresolved"]).iter().filter(|id| team["decisions"].get(text(id)).is_none()).collect();
    let result = json!({"decision":record,"rounds":team["rounds"],"version":team["version"],"remaining":remaining,"originalStatus":task["status"]});
    team["decisionSubmissions"][submission] = json!({"fingerprint":fingerprint,"response":result});
    writes.push((format!("task:{}", text(&task["id"])), task));
    writes.push((format!("team:{}", text(&team["id"])), team));
    Ok(Plan { result, writes })
}

fn build_successor(task: &Value, standard: &Value, affected: &[Value], context: &Context<'_>) -> Result<(Value, Vec<Value>), Failure> {
    if !exact(standard, &["goal", "acceptance", "items"]) { return Err(fail("decision", "后继须明确goal/acceptance/items新标准")); }
    let items = list(&standard["items"]);
    if items.is_empty() || !items.iter().all(|item| affected.contains(&item["id"])) {
        return Err(fail("decision", "后继只可包含本项和受影响下游；缩范围可省略"));
    }
    let retained = |id: &Value| items.iter().any(|item| item["id"] == *id);
    let mut wait_for = Vec::new();
    for old in list(&task["items"]).iter().filter(|item| retained(&item["id"])) {
        for id in list(&old["deps"]).iter().filter(|id| !retained(id)) { push_unique(&mut wait_for, id); }
    }
    if items.iter().any(|item| list(&item["deps"]).iter().any(|dep| !retained(dep) && !wait_for.contains(dep))) {
        return Err(fail("dependency", "不能解除未受本决策影响的依赖"));
    }
    let mut next = Vec::new();
    for item in items {
        let original = list(&task["items"]).iter().find(|old| old["id"] == item["id"]);
        if !original.is_some_and(|old| list(&old["deps"]).iter().filter(|dep| retained(dep)).all(|dep| list(&item["deps"]).contains(dep))) {
            return Err(fail("dependency", "不能静默移除范围内原有依赖"));
        }
        let mut item = item.clone();
        item["deps"] = json!(list(&item["deps"]).iter().filter(|dep| retained(dep)).collect::<Vec<_>>());
        next.push(item);
    }
    for (field, source) in [("goal", standard), ("acceptance", standard), ("owner", task)] {
        if !nonblank(&source[field]) { return Err(fail("task", format!("缺少 {field}"))); }
    }
    for (index, item) in next.iter().enumerate() {
        if !nonblank(&item["id"]) || next[..index].iter().any(|old| old["id"] == item["id"]) {
            return Err(fail("task", "任务条目编号须唯一"));
        }
    }
    fn check(item: &Value, path: &mut Vec<Value>, items: &[Value]) -> Result<(), Failure> {
        if path.contains(&item["id"]) { return Err(fail("cycle", "条目依赖环")); }
        path.push(item["id"].clone());
        for dep in list(&item["deps"]) {
            let next = items.iter().find(|entry| entry["id"] == *dep).ok_or_else(|| fail("dependency", format!("未知条目依赖 {}", text(dep))))?;
            check(next, path, items)?;
        }
        path.pop();
        Ok(())
    }
    for item in &next { check(item, &mut Vec::new(), &next)?; }
    Ok((json!({"id":context.successor_id,"goal":standard["goal"],"acceptance":standard["acceptance"],
        "owner":task["owner"],"deps":task["deps"],"priority":task["priority"],"resources":task["resources"],
        "status":"todo","evidence":[],"result":"","authorized":task["authorized"],"items":next,
        "created":context.now,"sequence":context.sequence}), wait_for))
}
