use serde_json::{Value, json};
use std::{collections::BTreeMap, io};
use teamharness_legacy_team_flow::{Context, Decision, Plan, Route, continuation_ready, decide, inspect, open, reply, route};

fn run(records: &BTreeMap<String, Value>, event: &Value) -> Decision {
    let lookup = |key: &str| records.get(key);
    let body = &event["body"];
    let id = event["teamId"].as_str().unwrap_or("unused");
    let fingerprint = event["fingerprint"].as_str().unwrap_or_default();
    let now = 12345;
    match event["op"].as_str().unwrap() {
        "open" => open(&lookup, body, id, fingerprint),
        "get" => inspect(&lookup, id),
        "handoff" => route(&lookup, id, Route::Handoff { actor: &body["actor"], target: &body["target"], reason: &body["reason"] }, now),
        "chat" => {
            if body.as_object().unwrap().keys().any(|key| !matches!(key.as_str(), "text" | "target")) {
                return Err(("chat", "用户消息字段不合法".into()));
            }
            route(&lookup, id, Route::UserChat { text: &body["text"], target: body.get("target") }, now)
        }
        "consume" => route(&lookup, id, Route::Consume { actor: &body["actor"] }, now),
        "ready" => continuation_ready(&records[&format!("task:{}", event["successorId"].as_str().unwrap())], &lookup)
            .map(|ready| Plan { result: json!(ready), writes: vec![] }).map_err(|(code, message)| (code, message.into())),
        "reply" | "decide" => {
            let team = &records[&format!("team:{id}")];
            let parent = &records[&format!("task:{}", team["taskId"].as_str().unwrap())];
            if event["op"] == "reply" {
                let mut input = json!({"actor":body["actor"],"version":body["previous_version"],
                    "submissionId":body["submission_id"],"payload":body["payload"]});
                if let Some(confirmations) = body.get("deletion_confirmations") { input["confirmations"] = confirmations.clone(); }
                reply(team, parent, &input, fingerprint)
            } else {
                let sessions = records.iter().filter(|(key, _)| key.starts_with("session:"))
                    .map(|(_, value)| value.clone()).collect::<Vec<_>>();
                decide(team, parent, body, fingerprint, Context { sessions: &sessions,
                    successor_id: event["successorId"].as_str().unwrap_or("unused"),
                    sequence: records.get("task-sequence").and_then(Value::as_u64).unwrap_or(0), now })
            }
        }
        op => panic!("unknown fixture operation: {op}"),
    }
}

fn main() {
    let input: Value = serde_json::from_reader(io::stdin().lock()).unwrap();
    let mut records = serde_json::from_value::<BTreeMap<_, _>>(input["records"].clone()).unwrap();
    let mut observations = Vec::new();
    for event in input["events"].as_array().unwrap() {
        if event["op"] == "fixture" {
            records.insert(event["key"].as_str().unwrap().into(), event["value"].clone());
            continue;
        }
        observations.push(match run(&records, event) {
            Ok(plan) => {
                for (key, value) in &plan.writes { records.insert(key.clone(), value.clone()); }
                json!({"result":plan.result,"writes":plan.writes})
            }
            Err((code, message)) => json!({"error":{"code":code,"message":message},"writes":[]}),
        });
    }
    println!("{}", json!(observations));
}
