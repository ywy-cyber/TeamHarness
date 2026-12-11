use serde_json::{Value, json};
use std::io;
use teamharness_legacy_team_domain::{Context, continuation_ready, decide, reply};

fn main() {
    let mut input: Value = serde_json::from_reader(io::stdin().lock()).unwrap();
    let events = input["events"].take();
    let records = input["records"].as_object_mut().unwrap();
    let mut output = Vec::new();
    for event in events.as_array().unwrap() {
        let op = event["op"].as_str().unwrap();
        if op == "fixture" {
            records.insert(event["key"].as_str().unwrap().into(), event["value"].clone());
            continue;
        }
        if op == "ready" {
            let lookup = |key: &str| records.get(key);
            output.push(match continuation_ready(&records[event["key"].as_str().unwrap()], &lookup) {
                Ok(result) => json!({"result":result,"writes":[]}),
                Err((code, message)) => json!({"error":{"code":code,"message":message},"writes":[]}),
            });
            continue;
        }
        let fingerprint = event["fingerprint"].as_str().unwrap();
        let team = &records["team:team"];
        let task = &records["task:root"];
        let input = &event["input"];
        let result = if op == "reply" { reply(team, task, input, fingerprint) } else {
            let sessions: Vec<_> = records.iter().filter(|(key, _)| key.starts_with("session:"))
                .map(|(_, record)| record.clone()).collect();
            decide(team, task, input, fingerprint, Context { sessions: &sessions,
                successor_id: event["successorId"].as_str().unwrap_or("unused"),
                sequence: records.get("task-sequence").and_then(Value::as_u64).unwrap_or(0),
                now: 12345 })
        };
        output.push(match result {
            Err((code, message)) => json!({"error":{"code":code,"message":message},"writes":[]}),
            Ok(plan) => {
                for (key, value) in &plan.writes { records.insert(key.clone(), value.clone()); }
                json!({"result":plan.result,"writes":plan.writes})
            }
        });
    }
    println!("{}", json!(output));
}
