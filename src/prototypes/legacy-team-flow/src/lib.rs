use serde_json::{Value, json};
pub use teamharness_legacy_team_domain::{Context, Decision, Failure, Plan, continuation_ready, decide, reply};

pub type Lookup<'a> = dyn Fn(&str) -> Option<&'a Value> + 'a;

fn list(value: &Value) -> &[Value] { value.as_array().map_or(&[], Vec::as_slice) }
fn text(value: &Value) -> &str { value.as_str().unwrap_or_default() }
fn truth(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => number.as_f64() != Some(0.0),
        Value::String(string) => !string.is_empty(),
        _ => true,
    }
}
fn trim(value: &Value) -> &str {
    text(value).trim_matches(|ch| matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}
fn valid_text(value: &Value, limit: usize) -> bool {
    !trim(value).is_empty() && text(value).encode_utf16().count() <= limit
}
fn read(result: Value) -> Decision { Ok(Plan { result, writes: vec![] }) }
fn error(code: &'static str, message: &str) -> Failure { (code, message.into()) }
fn task<'a>(lookup: &Lookup<'a>, id: &str) -> Result<&'a Value, Failure> {
    lookup(&format!("task:{id}")).filter(|task| !truth(&task["deleted"]))
        .ok_or_else(|| error("not_found", "任务不存在"))
}
fn team<'a>(lookup: &Lookup<'a>, id: &str) -> Result<&'a Value, Failure> {
    lookup(&format!("team:{id}")).ok_or_else(|| error("not_found", "交互不存在"))
}

pub fn open(lookup: &Lookup<'_>, input: &Value, id: &str, fingerprint: &str) -> Decision {
    let task_id = text(&input["task_id"]);
    let parent = task(lookup, task_id)?;
    if truth(&parent["teamId"]) {
        let existing = team(lookup, text(&parent["teamId"]))?;
        let attempt = &existing["submissions"][text(&input["submission_id"])];
        return if attempt["fingerprint"] == fingerprint { read(attempt["response"].clone()) }
            else { Err(error("already_open", "任务已有交互；不能重开重置三轮")) };
    }
    let actor = text(&input["actor"]);
    let peer = text(&input["peer"]);
    if actor.is_empty() || peer.is_empty() || actor == peer {
        return Err(error("self_review", "A/B须为不同参与者；角色对等、权限仍最小授权"));
    }
    let fresh = json!({"id":id,"taskId":task_id,"participants":[actor,peer],"messages":[],"stream":[],
        "routing":{"nextActor":peer,"lastAgent":actor,"awaitingUser":false,"suspendedBy":null},
        "version":0,"rounds":0,"state":"active","phase":"proposal","proposer":actor,"seen":[],
        "current":{},"deletions":{},"submissions":{},"escalation":null,"accepted":[],"unresolved":[]});
    let mut plan = reply(&fresh, parent, &json!({"actor":actor,"version":0,
        "submissionId":input["submission_id"],"payload":input["payload"]}), fingerprint)
        .map_err(|(code, mut message)| {
            if let Some(base) = message.strip_suffix("\n当前前表:{\"version\":0}") {
                message = base.to_owned();
            }
            (code, message)
        })?;
    let mut updated = parent.clone();
    updated["teamId"] = json!(id);
    plan.writes.push((format!("task:{task_id}"), updated));
    Ok(plan)
}

pub fn routing(team: &Value) -> Value {
    let state = &team["routing"];
    json!({"next_actor":state["nextActor"],"last_agent":state["lastAgent"],
        "awaiting_user":state["awaitingUser"] == true,"suspended_by":state["suspendedBy"]})
}

pub enum Route<'a> {
    Handoff { actor: &'a Value, target: &'a Value, reason: &'a Value },
    UserChat { text: &'a Value, target: Option<&'a Value> },
    Consume { actor: &'a Value },
}

fn append(team: &mut Value, mut message: Value, now: u64) -> Value {
    if team["stream"].is_null() { team["stream"] = json!([]); }
    let stream = team["stream"].as_array_mut().expect("canonical Team stream");
    message["seq"] = json!(stream.last().and_then(|last| last["seq"].as_u64()).unwrap_or(0) + 1);
    message["at"] = json!(now);
    stream.push(message.clone());
    message
}

pub fn route(lookup: &Lookup<'_>, id: &str, action: Route<'_>, now: u64) -> Decision {
    match action {
        Route::Handoff { target, reason, .. } => {
            if trim(target).is_empty() { return Err(error("handoff", "移交目标不能为空")); }
            if !valid_text(reason, 2000) { return Err(error("handoff", "移交须说明理由（1–2000字符）")); }
        }
        Route::UserChat { text, target } => {
            if !valid_text(text, 4000) { return Err(error("chat", "用户消息须为1–4000字符")); }
            if target.is_some_and(|target| trim(target).is_empty() || target == "user") {
                return Err(error("handoff", "用户目标须为参与者或all"));
            }
        }
        Route::Consume { .. } => {}
    }
    let mut current = team(lookup, id)?.clone();
    if current["routing"].is_null() { current["routing"] = json!({}); }
    let waiting = truth(&current["routing"]["awaitingUser"]);
    let mut result = match action {
        Route::Handoff { actor, target, reason } => {
            let members = list(&current["participants"]);
            if !members.contains(actor) { return Err(error("permission", "只有Team参与者可移交")); }
            if target != "user" && !members.contains(target) { return Err(error("handoff", "只能移交给Team参与者或user")); }
            if actor == target { return Err(error("self_handoff", "不能把控制权移交给自己")); }
            if waiting { return Err(error("awaiting_user", "控制权已在用户；须由用户消息恢复")); }
            let message = append(&mut current, json!({"type":"handoff","source":actor,"target":target,"reason":trim(reason)}), now);
            current["routing"]["lastAgent"] = actor.clone();
            current["routing"]["suspendedBy"] = if target == "user" { actor.clone() } else { Value::Null };
            current["routing"]["awaitingUser"] = json!(target == "user");
            current["routing"]["nextActor"] = if target == "user" { Value::Null } else { target.clone() };
            json!({"message":message})
        }
        Route::UserChat { text, target } => {
            let message = append(&mut current, json!({"type":"chat","source":"user","text":trim(text)}), now);
            let state = &current["routing"];
            let destination = target.unwrap_or_else(|| if waiting { &state["lastAgent"] } else {
                [&state["nextActor"], &state["lastAgent"], &current["participants"][0]]
                    .into_iter().find(|value| truth(value)).unwrap_or(&Value::Null)
            }).clone();
            let mut result = json!({"message":message});
            if truth(&destination) && destination != "all" {
                if !list(&current["participants"]).contains(&destination) {
                    return Err(error("handoff", "用户只能唤醒Team参与者"));
                }
                result["handoff"] = append(&mut current, json!({"type":"handoff","source":"user","target":destination,
                    "reason":if waiting { "用户消息恢复执行" } else { "用户消息指派" }}), now);
                current["routing"]["nextActor"] = destination.clone();
                current["routing"]["lastAgent"] = destination;
            } else { current["routing"]["nextActor"] = Value::Null; }
            current["routing"]["awaitingUser"] = json!(false);
            current["routing"]["suspendedBy"] = Value::Null;
            result
        }
        Route::Consume { actor } => {
            if !waiting {
                if &current["routing"]["nextActor"] == actor { current["routing"]["nextActor"] = Value::Null; }
                current["routing"]["lastAgent"] = actor.clone();
            }
            return Ok(Plan { result: routing(&current), writes: vec![(format!("team:{id}"), current)] });
        }
    };
    result["routing"] = routing(&current);
    Ok(Plan { result, writes: vec![(format!("team:{id}"), current)] })
}

pub fn executable(lookup: &Lookup<'_>, id: &str) -> Result<Value, Failure> {
    let team = team(lookup, id)?;
    let parent = task(lookup, text(&team["taskId"]))?;
    if !truth(&parent["authorized"]) { return Ok(json!([])); }
    for dependency in list(&parent["deps"]) {
        if task(lookup, text(dependency))?["status"] != "done" { return Ok(json!([])); }
    }
    let decisions = &team["decisions"];
    let accepted = |id: &Value| {
        let decision = &decisions[text(id)];
        decision["action"] == "accept" && !truth(&decision["superseded"])
    };
    let authorized = |id: &Value| {
        !decisions.as_object().is_some_and(|values| values.values().any(|value| {
            value["action"] != "accept" && list(&value["affected"]).contains(id)
        })) && (list(&team["accepted"]).contains(id) || accepted(id))
    };
    let resolved = list(&team["unresolved"]).iter().all(accepted);
    Ok(Value::Array(list(&parent["items"]).iter().filter(|item| {
        authorized(&item["id"]) && (team["state"] == "agreed" || item["independent"] == true || resolved)
            && list(&item["deps"]).iter().all(authorized)
    }).map(|item| item["id"].clone()).collect()))
}

pub fn inspect(lookup: &Lookup<'_>, id: &str) -> Decision {
    let mut result = team(lookup, id)?.clone();
    result["routing"] = routing(&result);
    result["executable"] = executable(lookup, id)?;
    read(result)
}
