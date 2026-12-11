use serde_json::{Value, json};
use std::io;
use teamharness_task_domain::{accept, continuation_ready, control, review};

fn main() {
    let inputs: Vec<Value> = serde_json::from_reader(io::stdin().lock()).unwrap();
    let mut output = Vec::new();
    for mut input in inputs {
        let events = input["events"].take();
        let records = input["records"].as_object_mut().unwrap();
        let mut observations = Vec::new();
        for event in events.as_array().unwrap() {
            let key = event["key"].as_str().unwrap();
            let op = event["op"].as_str().unwrap();
            if op == "fixture" {
                records.insert(key.into(), event["value"].clone());
                continue;
            }
            let lookup = |key: &str| records.get(key);
            let task = &records[key];
            if op == "ready" {
                observations.push(match continuation_ready(task, &lookup) {
                    Ok(result) => json!({"result":result,"writes":[]}),
                    Err((code, message)) => json!({"error":{"code":code,"message":message},"writes":[]}),
                });
                continue;
            }
            let decision = match op {
                "review" => review(task, event["item"].as_str().unwrap(), &event["input"], &lookup),
                "accept" => accept(task, &event["input"], &lookup),
                "control" => control::decide(task["status"].as_str(), event["action"].as_str(), || false)
                    .map(|intent| {
                        let mut next = task.clone();
                        match intent {
                            control::WriteIntent::Keep => (),
                            control::WriteIntent::SetStatus(status) => next["status"] = json!(status),
                            control::WriteIntent::MarkDeleted => next["deleted"] = json!(true),
                        }
                        next
                    }).map_err(|error| (error.code, error.message)),
                _ => unreachable!(),
            };
            observations.push(match decision {
                Ok(result) => {
                    records.insert(key.into(), result.clone());
                    json!({"result":result,"writes":[[key,result]]})
                }
                Err((code, message)) => json!({"error":{"code":code,"message":message},"writes":[]}),
            });
        }
        output.push(observations);
    }
    println!("{}", json!(output));
}
