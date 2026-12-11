use super::*;
use serde_json::json;

const ROWS: &str = "新任务信息表";
const OPINIONS: &str = "观点表";

fn id_valid(id: &Value) -> bool {
    text(id).strip_prefix('I').is_some_and(|suffix| suffix.len() >= 3 && suffix.bytes().all(|byte| byte.is_ascii_digit()))
}

fn validate(payload: &Value, previous: &Value) -> Result<(), Failure> {
    if !exact(payload, &[OPINIONS, ROWS, "自由信息"]) {
        return Err(fail("structure", "消息精确包含观点表/新任务信息表/自由信息"));
    }
    if !payload[OPINIONS].is_array() || !payload[ROWS].is_array() || !payload["自由信息"].is_string() {
        return Err(fail("structure", "观点表/信息表须为数组，自由信息须为string"));
    }
    let mut actual = Vec::new();
    let mut duplicates = Vec::new();
    for opinion in list(&payload[OPINIONS]) {
        let id = &opinion["编号"];
        if !exact(opinion, &["编号", "态度", "观点"]) || !id_valid(id) || !nonblank(&opinion["观点"]) {
            return Err(fail("structure", "观点元素精确为{编号,态度,观点}且观点非空"));
        }
        if !matches!(text(&opinion["态度"]), "agree" | "disagree") {
            return Err(fail("attitude", format!("非法态度 {}，只允许agree/disagree", text(&opinion["态度"]))));
        }
        if actual.contains(&id) { push_unique(&mut duplicates, id); }
        actual.push(id);
    }
    let expected: Vec<_> = list(&previous["payload"][ROWS]).iter().map(|row| &row["编号"]).collect();
    let ids = |values: Vec<&Value>| if values.is_empty() { "无".into() } else {
        values.into_iter().map(text).collect::<Vec<_>>().join(",")
    };
    let missing = ids(expected.iter().copied().filter(|id| !actual.contains(id)).collect());
    let unknown = ids(actual.iter().copied().filter(|id| !expected.contains(id)).collect());
    let counts = format!("预期{}实际{}", expected.len(), actual.len());
    if !duplicates.is_empty() {
        return Err(fail("duplicate_id", format!("重复观点ID；{counts}；重复ID:{}；缺失ID:{missing}；未知ID:{unknown}", ids(duplicates.iter().collect()))));
    }
    if expected.len() != actual.len() || missing != "无" || unknown != "无" {
        return Err(fail("opinion_ids", format!("{counts}；缺失ID:{missing}；未知ID:{unknown}；首条观点必须[]")));
    }
    let mut seen = Vec::new();
    for row in list(&payload[ROWS]) {
        if !exact(row, &["编号", "信息"]) || !id_valid(&row["编号"]) || !nonblank(&row["信息"]) {
            return Err(fail("structure", "信息元素为{编号,信息}且信息非空"));
        }
        seen.push(&row["编号"]);
    }
    if seen.iter().enumerate().any(|(index, id)| seen[..index].contains(id)) {
        return Err(fail("duplicate_id", "新表ID重复"));
    }
    Ok(())
}

pub fn reply(team: &Value, task: &Value, input: &Value, fingerprint: &str) -> Decision {
    let actor = &input["actor"];
    let result = apply(team, task, input, fingerprint);
    result.map_err(|(code, mut message)| {
        if matches!(code, "structure" | "attitude" | "duplicate_id" | "opinion_ids" | "stale_version" | "submission" |
            "retired_id" | "identity" | "idempotency" | "deletion_confirmation" | "scope_changed") && list(&team["participants"]).contains(actor) {
            let mut current = json!({"version":team["version"]});
            if let Some(previous) = list(&team["messages"]).last() { current["previous"] = previous.clone(); }
            message.push_str(&format!("\n当前前表:{current}"));
        }
        (code, message)
    })
}

fn apply(original: &Value, task: &Value, input: &Value, fingerprint: &str) -> Decision {
    let mut team = original.clone();
    let actor = &input["actor"];
    let version = team["version"].as_u64().unwrap();
    let submission = &input["submissionId"];
    let submission_id = text(submission);
    let payload = &input["payload"];
    let confirmations = list(&input["confirmations"]);
    if !nonblank(submission) { return Err(fail("submission", "必须提供稳定提交ID")); }
    if (input.get("confirmations").is_some() && !input["confirmations"].is_array()) ||
        confirmations.iter().enumerate().any(|(index, id)| !id_valid(id) || confirmations[..index].contains(id)) {
        return Err(fail("deletion_confirmation", "删除确认须为唯一编号数组"));
    }
    if let Some(prior) = team["submissions"].get(submission_id) {
        if prior["fingerprint"] != fingerprint { return Err(fail("idempotency", "同一提交ID的内容发生变化")); }
        return Ok(Plan { result: prior["response"].clone(), writes: vec![] });
    }
    let participants = list(&team["participants"]).to_vec();
    let rounds = team["rounds"].as_u64().unwrap();
    if !participants.contains(actor) { return Err(fail("permission", "非参与者不能提交")); }
    if team["state"] != "active" || rounds >= 3 { return Err(fail("round_limit", "交互已收敛/已升级；禁止第4轮或重置计数")); }
    if input["version"] != version { return Err(fail("stale_version", format!("过期前表；预期{version}实际{}", input["version"]))); }
    let response_phase = team["phase"] == "response";
    if response_phase && *actor == team["proposer"] { return Err(fail("self_review", "本轮提案者不可自审")); }
    if version == 0 && *actor != team["proposer"] { return Err(fail("sender", "首条提交者不匹配")); }
    validate(payload, list(&team["messages"]).last().unwrap_or(&Value::Null))?;
    let rows = list(&payload[ROWS]);
    if version == 0 && rows.is_empty() { return Err(fail("empty_proposal", "首条信息表不能为空")); }
    for id in confirmations.iter().map(text) {
        let deletion = &mut team["deletions"][id];
        if deletion.is_null() || deletion["confirmed"] == true || deletion["by"] == *actor || rows.iter().any(|row| row["编号"] == id) {
            return Err(fail("deletion_confirmation", format!("编号{id}不是可由本参与者确认的待删除项")));
        }
        if deletion["wasAgreed"] != true { return Err(fail("scope_changed", "争议项不能靠删除绕过三轮升级；范围变更须用户决定")); }
        deletion["confirmed"] = json!(true);
        deletion["confirmedBy"] = actor.clone();
        deletion["confirmedAtVersion"] = json!(version + 1);
    }
    let mut old = team["current"].clone();
    let last_rows = list(&original["messages"]).last().map_or(&[][..], |message| list(&message["payload"][ROWS]));
    for row in rows {
        let id = text(&row["编号"]);
        if list(&team["seen"]).contains(&row["编号"]) && old.get(id).is_none() {
            return Err(fail("retired_id", format!("编号{id}已删除或待删除，禁止复用；新增信息需新编号")));
        }
        if let Some(existing) = last_rows.iter().map(|row| text(&row["编号"]))
            .find(|key| *key != id && old[*key]["info"] == row["信息"]) {
            return Err(fail("identity", format!("相同信息须沿用{existing}，不得因排序/换号改变身份")));
        }
    }
    for opinion in list(&payload[OPINIONS]) {
        let record = &mut old[text(&opinion["编号"])];
        record["reasons"][text(actor)] = opinion.clone();
        let support = record["support"].as_array_mut().unwrap();
        if opinion["态度"] == "agree" { push_unique(support, actor); }
        else { support.retain(|member| member != actor); }
    }
    let mut changed = Vec::new();
    let mut next = json!({});
    for row in rows {
        let id = text(&row["编号"]);
        let record = &old[id];
        next[id] = if record.is_null() || record["info"] != row["信息"] {
            changed.push(row["编号"].clone());
            let mut reasons = record.get("reasons").cloned().unwrap_or(json!({}));
            reasons[text(actor)] = json!({"编号":id,"态度":"agree","观点":"提交本版本信息；仍需对方确认"});
            json!({"info":row["信息"],"support":[actor],"reasons":reasons,"revision":version+1})
        } else { record.clone() };
        push_unique(team["seen"].as_array_mut().unwrap(), &row["编号"]);
    }
    let mut deletion_order = Vec::new();
    for pair in list(&team["messages"]).windows(2) {
        let after = list(&pair[1]["payload"][ROWS]);
        for row in list(&pair[0]["payload"][ROWS]).iter().filter(|row| !after.iter().any(|next| next["编号"] == row["编号"])) {
            push_unique(&mut deletion_order, &row["编号"]);
        }
    }
    for id in last_rows.iter().map(|row| text(&row["编号"])).filter(|id| next.get(*id).is_none()) {
        let record = &old[id];
        push_unique(&mut deletion_order, &json!(id));
        team["deletions"][id] = json!({"info":record["info"],"by":actor,
            "wasAgreed":participants.iter().all(|member| list(&record["support"]).contains(member)),"confirmed":false,"reasons":record["reasons"]});
    }
    let mut affected = changed.clone();
    expand(&mut affected, &task["items"], |dep| team["deletions"].get(text(dep)).is_some_and(|record| record["confirmed"] != true));
    for id in affected.iter().filter(|id| !changed.contains(id)) {
        if let Some(record) = next.get_mut(text(id)) {
            record["support"] = json!([actor]);
            record["affected"] = json!("依赖变更；待对方重确认");
            record["revision"] = json!(version + 1);
        }
    }
    let mut message = json!({"version":version+1,"actor":actor,"payload":payload});
    if !confirmations.is_empty() { message["deletionConfirmations"] = json!(confirmations); }
    team["messages"].as_array_mut().unwrap().push(message);
    let rounds = rounds + u64::from(response_phase);
    team["phase"] = json!(if response_phase { "proposal" } else { "response" });
    if !response_phase { team["proposer"] = actor.clone(); }
    let (agreed, mut unresolved): (Vec<_>, Vec<_>) = rows.iter().map(|row| row["编号"].clone()).partition(|id|
        participants.iter().all(|member| list(&next[text(id)]["support"]).contains(member)));
    let pending: Vec<_> = deletion_order.iter().map(text).map(|id| (id, &team["deletions"][id])).filter(|(_, deletion)| deletion["confirmed"] != true)
        .map(|(id, deletion)| json!({"id":id,"proposed_by":deletion["by"],"info":deletion["info"]})).collect();
    unresolved.extend(pending.iter().map(|record| record["id"].clone()));
    if unresolved.is_empty() && response_phase { team["state"] = json!("agreed"); }
    if rounds == 3 && !unresolved.is_empty() {
        let blocked: Vec<_> = list(&task["items"]).iter().filter(|item| list(&item["deps"]).iter().any(|dep| unresolved.contains(dep))).collect();
        team["state"] = json!("escalated");
        team["escalation"] = json!({"count":1,"agreed":agreed,"unresolved":unresolved,"reasonsAndEvidence":team["messages"],
            "deletions":team["deletions"],"blockedDependencies":blocked,"decision":"请用户决定补证、缩小范围或接受风险；无证据事实不标已证实"});
    }
    team["current"] = next;
    team["version"] = json!(version+1);
    team["rounds"] = json!(rounds);
    team["accepted"] = json!(agreed);
    team["unresolved"] = json!(unresolved);
    let result = json!({"id":team["id"],"version":team["version"],"rounds":rounds,"phase":team["phase"],"state":team["state"],
        "agreed":agreed,"unresolved":unresolved,"escalation":team["escalation"],"pending_deletions":pending});
    team["submissions"][submission_id] = json!({"fingerprint":fingerprint,"response":result});
    Ok(Plan { result, writes: vec![(format!("team:{}", text(&team["id"])), team)] })
}
