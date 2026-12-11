pub use teamharness_task_control as control;
pub use teamharness_task_dependencies as dependencies;

use serde_json::{Value, json};

pub type Lookup<'a> = dyn Fn(&str) -> Option<&'a Value> + 'a;
pub type Decision = Result<Value, (&'static str, &'static str)>;

fn nonblank(value: &Value) -> bool {
    value.as_str().is_some_and(|text| text.chars().any(|ch| !matches!(ch,
        '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' |
        '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')))
}

fn list(value: &Value) -> &[Value] {
    value.as_array().map_or(&[], Vec::as_slice)
}

fn team<'a>(task: &Value, lookup: &Lookup<'a>) -> Option<&'a Value> {
    lookup(&format!("team:{}", task["teamId"].as_str()?))
}

fn accepted(decision: &Value) -> bool {
    decision["action"] == "accept" && decision["superseded"] != true
}

pub fn continuation_ready(task: &Value, lookup: &Lookup<'_>) -> Result<bool, (&'static str, &'static str)> {
    let next = &task["continuation"];
    if next.is_null() { return Ok(true); }
    let source = lookup(&format!("task:{}", next["taskId"].as_str().unwrap()))
        .filter(|source| source["deleted"] != true).ok_or(("not_found", "任务不存在"))?;
    for id in list(&next["waitFor"]).iter().filter_map(Value::as_str) {
        let result = &source["itemResults"][id];
        if !item_current(source, id, lookup)? || result["validation"]["passed"] != true ||
            (!next["basis"].is_null() && next["basis"].get(id) != result.get("session")) {
            return Ok(false);
        }
    }
    Ok(true)
}

fn item_current(task: &Value, id: &str, lookup: &Lookup<'_>) -> Result<bool, (&'static str, &'static str)> {
    let team = team(task, lookup);
    if !continuation_ready(task, lookup)? { return Ok(false); }
    let Some(team) = team else { return Ok(false); };
    let decisions = &team["decisions"];
    let blocked = decisions.as_object().is_some_and(|items| items.values().any(|decision|
        decision["action"] != "accept" && list(&decision["affected"]).iter().any(|item| item == id)));
    let result = &task["itemResults"][id];
    let current = &team["current"][id];
    Ok(!blocked && (list(&team["accepted"]).iter().any(|item| item == id) || accepted(&decisions[id])) &&
        !result.is_null() && !current.is_null() && result["stale"] != true &&
        result.get("info") == current.get("info") && result.get("revision") == current.get("revision"))
}

fn team_ready(task: &Value, lookup: &Lookup<'_>) -> Result<bool, (&'static str, &'static str)> {
    let Some(team) = team(task, lookup) else { return Ok(false); };
    if team["state"] != "agreed" && !list(&team["unresolved"]).iter().all(|id|
        accepted(&team["decisions"][id.as_str().unwrap()])) { return Ok(false); }
    let items = list(&task["items"]);
    for item in items {
        let id = item["id"].as_str().unwrap();
        if !item_current(task, id, lookup)? || task["itemResults"][id]["validation"]["passed"] != true {
            return Ok(false);
        }
    }
    Ok(!items.is_empty())
}

pub fn review(task: &Value, id: &str, input: &Value, lookup: &Lookup<'_>) -> Decision {
    if !matches!(task["status"].as_str(), Some("todo" | "blocked")) {
        return Err(("task_busy", "先等待当前执行实际停止，再验收条目"));
    }
    if !list(&task["items"]).iter().any(|item| item["id"] == id) || !item_current(task, id, lookup)? {
        return Err(("stale_result", "条目未交付、未获同意或版本/依赖已变，不能沿用旧验收"));
    }
    let result = &task["itemResults"][id];
    if !nonblank(&input["reviewer"]) || input["reviewer"] == result["executor"] {
        return Err(("self_review", "独立验收者不能是执行者"));
    }
    let Some(passed) = input["passed"].as_bool().filter(|_| nonblank(&input["evidence"])) else {
        return Err(("evidence", "须提供实际核对证据及布尔passed；同意不替代验证"));
    };
    let session = lookup(&format!("session:{}", result["session"].as_str().unwrap()));
    if !session.is_some_and(|session| session["status"] == "ended" && list(&session["pendingTools"]).is_empty()) {
        return Err(("reconcile", "条目执行未正常结束或有未知操作"));
    }
    let mut next = task.clone();
    next["itemResults"][id]["validation"] = validation(input, passed);
    next["itemResults"][id]["review"] = json!(if passed { "独立验收通过" } else { "独立验收驳回，待返工" });
    if team_ready(&next, lookup)? {
        next["status"] = json!("review");
        next["result"] = json!("全部授权条目已交付并逐项独立验收；等待整体验收");
        next["evidence"] = json!(list(&next["items"]).iter().map(|item| {
            let id = item["id"].as_str().unwrap();
            let result = &next["itemResults"][id];
            format!("{id} session:{} {}", result["session"].as_str().unwrap(), result["validation"]["evidence"].as_str().unwrap())
        }).collect::<Vec<_>>());
    }
    Ok(next)
}

fn validation(input: &Value, passed: bool) -> Value {
    json!({"reviewer":input["reviewer"], "evidence":input["evidence"], "passed":passed})
}

pub fn accept(task: &Value, input: &Value, lookup: &Lookup<'_>) -> Decision {
    if task["status"] != "review" { return Err(("state", "任务尚未提交验收")); }
    let has_team = task["teamId"].as_str().is_some_and(|id| !id.is_empty());
    if has_team && !team_ready(task, lookup)? {
        return Err(("team_not_ready", "Team版本/依赖或逐项验收不满足，不能完成"));
    }
    let reviewer = &input["reviewer"];
    let executor = task["executedBy"].as_str().filter(|id| !id.is_empty()).or(task["owner"].as_str());
    if !reviewer.as_str().is_some_and(|id| !id.is_empty() && Some(id) != executor) ||
        (has_team && task["itemResults"].as_object().is_some_and(|items| items.values().any(|item| item["executor"] == *reviewer))) {
        return Err(("self_review", "独立验收者不能是执行者；重新分配负责人不改变交付来源"));
    }
    if !nonblank(&input["evidence"]) { return Err(("evidence", "同意不能代替实际验证证据")); }
    let passed = input["passed"].as_bool().ok_or(("evidence", "passed须为布尔值"))?;
    let mut next = task.clone();
    next["status"] = json!(if passed { "done" } else { "blocked" });
    next["validation"] = validation(input, passed);
    Ok(next)
}
