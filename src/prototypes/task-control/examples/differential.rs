use serde_json::{Value, json};
use std::io::{self, Read};
use teamharness_task_control::{WriteIntent, decide};

fn main() {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let sequences: Vec<Value> = serde_json::from_str(&input).unwrap();
    let output: Vec<_> = sequences.into_iter().map(|mut sequence| {
        let id = sequence["id"].as_str().unwrap().to_owned();
        let actions = sequence["actions"].take();
        let records = sequence["records"].as_object_mut().unwrap();
        actions.as_array().unwrap().iter().map(|action| {
            let mut listed = false;
            let status = records.get(&id).filter(|task| task["deleted"].as_bool() != Some(true))
                .map(|task| task["status"].as_str().unwrap());
            match decide(status, action.as_str(), || {
                listed = true;
                records.values().filter(|task| task["deleted"].as_bool() != Some(true)).any(|task| {
                    task["deps"].as_array().unwrap().iter().any(|dep| dep.as_str() == Some(&id))
                })
            }) {
                Err(error) => json!({"error": {"code":error.code,"message":error.message}, "writes":[], "listed":listed}),
                Ok(intent) => {
                    let task = records.get_mut(&id).unwrap();
                    match intent {
                        WriteIntent::Keep => (),
                        WriteIntent::SetStatus(status) => task["status"] = json!(status),
                        WriteIntent::MarkDeleted => task["deleted"] = json!(true),
                    }
                    json!({"result":task,"writes":[[format!("task:{id}"),task]],"listed":listed})
                }
            }
        }).collect::<Vec<_>>()
    }).collect();
    println!("{}", json!(output));
}
