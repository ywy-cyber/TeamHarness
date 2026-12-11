use serde_json::{Value, json};
use std::{collections::BTreeMap, io};
use teamharness_v2_event_review::{Snapshot, Write};

fn main() {
    let input: Value = serde_json::from_reader(io::stdin().lock()).unwrap();
    let mut records: BTreeMap<String, Value> = serde_json::from_value(input["records"].clone()).unwrap();
    let mut counter = 0;
    let mut observations = Vec::new();
    for step in input["steps"].as_array().unwrap() {
        let lookup = |key: &str| records.get(key);
        let snapshot = Snapshot {
            lookup: &lookup, participants: input["participants"].as_array().unwrap(),
            team_id: "default", review_counter: counter, now: step["now"].as_u64().unwrap(),
            wait_deadline: step["deadline"].as_u64(),
        };
        let actor = step["actor"].as_str().unwrap();
        let plan = if step["op"] == "request" {
            snapshot.request(actor, &step["args"])
        } else {
            snapshot.decide(actor, &step["args"])
        };
        let mut writes = Vec::new();
        let outcome = match plan {
            Err((code, message)) => json!({"error": {"code":code,"message":message}}),
            Ok(plan) => {
                for write in plan.writes {
                    match write {
                        Write::Counter(value) => {
                            counter = value;
                            writes.push(json!(["counter","R",value]));
                        }
                        Write::Review(review) => {
                            let pending_key = format!("pending:{}", review["event_id"].as_str().unwrap());
                            let id = review["id"].as_str().unwrap();
                            if review["verdict"] == "pending" {
                                records.insert(pending_key, json!(id));
                            } else {
                                records.remove(&pending_key);
                            }
                            records.insert(format!("review:{id}"), review.clone());
                            writes.push(json!(["review",id,review]));
                        }
                        Write::Event(event) => {
                            let id = event["id"].as_str().unwrap();
                            records.insert(format!("event:{id}"), event.clone());
                            writes.push(json!(["event",id,event]));
                        }
                        Write::Stream(stream) => writes.push(json!(["stream",stream["ref_id"],stream])),
                        Write::PutWait { agent, wait } => {
                            records.insert(format!("wait:{agent}"), wait.clone());
                            writes.push(json!(["wait",agent,wait]));
                        }
                        Write::ClearWait(agent) => {
                            records.remove(&format!("wait:{agent}"));
                            writes.push(json!(["wait",agent,null]));
                        }
                        Write::AgentState(state) => {
                            let agent = state["agent"].as_str().unwrap();
                            records.insert(format!("agent:{agent}"), state.clone());
                            writes.push(json!(["agent",agent,state]));
                        }
                    }
                }
                json!({"result":plan.result,"notify":[plan.notify]})
            }
        };
        let projection = |prefix: &str| -> Vec<&Value> {
            records.iter().filter_map(|(key, value)| key.starts_with(prefix).then_some(value)).collect()
        };
        observations.push(json!({"outcome":outcome,"writes":writes,"events":projection("event:"),
            "reviews":projection("review:"),"tasks":projection("task:")}));
    }
    println!("{}", json!(observations));
}
