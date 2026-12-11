use serde_json::{Value, json};
use std::{collections::HashMap, io};
use teamharness_task_dependencies::{Target, decide};

fn strings(value: &Value) -> Option<Vec<String>> {
    value.as_array()?.iter().map(|entry| entry.as_str().map(str::to_owned)).collect()
}

fn main() {
    let input: Vec<Value> = serde_json::from_reader(io::stdin().lock()).unwrap();
    let mut output = Vec::new();
    for mut scenario in input {
        let events = scenario["events"].take();
        let records = scenario["records"].as_object_mut().unwrap();
        let mut graph: HashMap<_, _> = records.iter()
            .filter(|(_, record)| record["deleted"] != true)
            .map(|(id, record)| (id.clone(), strings(&record["deps"]).unwrap())).collect();
        let mut observations = Vec::new();
        for event in events.as_array().unwrap() {
            let id = event["id"].as_str().unwrap();
            let proposed = strings(&event["deps"]);
            let mut reads = vec![format!("task:{id}")];
            let target = records.get(id).filter(|record| record["deleted"] != true).map(|record| Target {
                status: record["status"].as_str().unwrap(),
                has_review: record["teamId"].as_str().is_some_and(|id| !id.is_empty()),
                has_session: record["sessionId"].as_str().is_some_and(|id| !id.is_empty()),
            });
            let observation = match decide(id, target, proposed.as_deref(), |dependency| {
                reads.push(format!("task:{dependency}"));
                graph.get(dependency).map(Vec::as_slice)
            }) {
                Ok(intent) => {
                    let task = records.get_mut(intent.id).unwrap();
                    task["deps"] = json!(intent.dependencies);
                    graph.insert(id.into(), intent.dependencies.to_vec());
                    json!({"result":task,"reads":reads,"writes":[[format!("task:{id}"),task]]})
                }
                Err(error) => json!({"error":{"code":error.code,"message":error.message},"reads":reads,"writes":[]}),
            };
            observations.push(observation);
        }
        output.push(observations);
    }
    println!("{}", json!(output));
}
