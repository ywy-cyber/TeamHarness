use serde_json::{Value, json};
use std::cell::Cell;
use teamharness_team_runtime::*;

#[derive(Default)]
struct TestClock(Cell<u64>);
impl Clock for TestClock {
    fn now(&self) -> u64 {
        let next = self.0.get() + 1;
        self.0.set(next);
        next
    }
}

#[derive(Default)]
struct ExecutorLog(Vec<Effect>);
impl Executor for ExecutorLog {
    fn dispatch(&mut self, effect: Effect) { self.0.push(effect); }
}

fn text(value: &Value) -> &str { value.as_str().expect("fixture string") }
fn names(value: &Value) -> Vec<String> {
    value.as_array().unwrap().iter().map(|item| text(item).into()).collect()
}

fn tool(value: &Value) -> Tool {
    let args = &value["args"];
    match text(&value["name"]) {
        "team_event" => {
            assert_eq!(args["action"], "create");
            assert_eq!(args["kind"], "item");
            Tool::CreateEvent(text(&args["title"]).into())
        }
        "send_message_to_team_member" => {
            assert_eq!(args["action"], "send");
            Tool::Direct { targets: names(&args["targets"]), text: text(&args["text"]).into() }
        }
        "broadcast_to_team" => {
            assert_eq!(args["audience"], "user");
            Tool::Announce(text(&args["text"]).into())
        }
        "stop_working" => {
            assert_eq!(args["action"], "stop");
            Tool::Stop
        }
        other => panic!("unmapped fixture tool {other}"),
    }
}

struct Rig {
    store: MemoryStore,
    clock: TestClock,
    executor: ExecutorLog,
}

impl Rig {
    fn new(case: &Value) -> Self {
        let mut store = MemoryStore::default();
        store.0.insert("primary".into(), Conversation::new(names(&case["participants"])));
        Self { store, clock: TestClock::default(), executor: ExecutorLog::default() }
    }
    fn send(&mut self, session: &str, input: Input) -> Result<Receipt, Error> {
        apply(&mut self.store, &self.clock, &mut self.executor, session, input)
    }
    fn run(&mut self, session: &str, agent: &str, prompt: &Value) {
        self.send(session, Input::Run { agent: agent.into(), prompt: text(prompt).into() }).unwrap();
    }
    fn state(&self, session: &str) -> &Conversation { &self.store.0[session] }
    fn request(&self, index: usize) -> &Ticket {
        let Effect::Request { ticket, .. } = &self.executor.0[index] else { panic!("expected request") };
        ticket
    }
}

fn hard_stop(case: &Value) {
    let expected = &case["expect"];
    let mut rig = Rig::new(case);
    let generation = rig.state("primary").generation();
    rig.run("primary", text(&case["agent"]), &case["prompt"]);
    let ticket = rig.request(0).clone();
    rig.send("primary", Input::Tool { ticket: ticket.clone(), tool: tool(&case["committedTool"]) }).unwrap();
    let stop = rig.send("primary", Input::HardStop).unwrap();
    assert_eq!(json!(stop.stopped.len()), expected["stopped"]);
    assert_eq!(stop.stopped, [ticket.clone()]);
    assert_eq!(rig.executor.0[1], Effect::Cancel(ticket.clone()));
    let snapshot = rig.state("primary").clone();
    let effect_count = rig.executor.0.len();
    assert_eq!(json!(snapshot.generation() - generation), expected["generationDelta"]);
    let rejected = rig.send("primary", Input::Tool { ticket: ticket.clone(), tool: tool(&case["lateTool"]) });
    assert_eq!(rejected, Err(Error::ControlStop));
    assert_eq!(expected["lateCode"], "control_stop");
    let completion = rig.send("primary", Input::Model { ticket, tool: tool(&case["lateModelTool"]) });
    assert_eq!(completion, Err(Error::ControlStop));
    let traces: Vec<_> = snapshot.trace().iter().map(|trace| match trace.kind {
        TraceKind::Started => "run_started", TraceKind::Cancelled => "run_cancelled", TraceKind::Ended => "run_ended",
    }).collect();
    assert_eq!(json!(traces), expected["trace"]);
    let completion_status = match (completion, snapshot.trace().last().unwrap().kind.clone()) {
        (Err(Error::ControlStop), TraceKind::Cancelled) => "interrupted",
        other => panic!("unmapped completion: {other:?}"),
    };
    assert_eq!(expected["result"], completion_status);
    assert_eq!(snapshot.trace().iter().map(|entry| entry.at).collect::<Vec<_>>(), [1, 3]);
    assert_eq!(rig.state("primary"), &snapshot);
    assert_eq!(rig.executor.0.len(), effect_count);
    assert_eq!(json!(snapshot.events()), expected["eventTitles"]);
    assert!(snapshot.speech().is_empty() && snapshot.settled());
}

fn delivery(case: &Value) {
    let expected = &case["expect"];
    let mut rig = Rig::new(case);
    let agent = text(&case["agent"]);
    let separate = text(&case["otherTitle"]);
    rig.store.0.insert(separate.into(), Conversation::new(vec![agent.into()]));
    rig.run("primary", agent, &case["prompt"]);
    rig.run(separate, agent, &case["otherPrompt"]);
    let original = rig.request(0).clone();
    let other = rig.request(1).clone();
    assert_eq!(rig.send(separate, Input::Model { ticket: original.clone(), tool: Tool::Stop }), Err(Error::ControlStop));
    let plain = rig.send("primary", Input::Chat(text(&case["ordinary"]).into())).unwrap();
    assert_eq!(json!(plain.stopped.len()), expected["ordinaryStopped"]);
    assert_eq!(json!(plain.targets), expected["targets"]);
    let peer = rig.request(2).clone();
    assert_ne!(peer.agent(), agent);
    let targeted = rig.send("primary", Input::Chat(text(&case["targeted"]).into())).unwrap();
    assert_eq!(json!(targeted.stopped.len()), expected["targetedStopped"]);
    assert_eq!(json!(targeted.targets), expected["targets"]);
    let cancelled = |ticket: &Ticket| rig.executor.0.contains(&Effect::Cancel(ticket.clone()));
    assert_eq!(json!({"old":cancelled(&original), "peer":cancelled(&peer), "other":cancelled(&other)}),
        expected["abortedAfterTarget"]);
    let replacement = rig.request(4).clone();
    assert_eq!(replacement.agent(), agent);
    let stop = tool(&case["stopTool"]);
    assert_eq!(rig.send("primary", Input::Model { ticket: original, tool: stop.clone() }), Err(Error::ControlStop));
    rig.send("primary", Input::Model { ticket: replacement, tool: stop.clone() }).unwrap();
    rig.send("primary", Input::Model { ticket: peer.clone(), tool: tool(&case["continueTool"]) }).unwrap();
    let continuation = rig.request(5).clone();
    assert_eq!(continuation.agent(), peer.agent());
    assert_eq!(rig.send("primary", Input::Model { ticket: peer, tool: Tool::Stop }), Err(Error::ControlStop));
    rig.send("primary", Input::Model { ticket: continuation, tool: stop.clone() }).unwrap();
    rig.send(separate, Input::Model { ticket: other, tool: stop }).unwrap();

    let mut groups: std::collections::BTreeMap<&str, Vec<String>> = Default::default();
    for effect in &rig.executor.0 {
        let Effect::Request { ticket, prompt, preload } = effect else { continue };
        let group = match prompt.as_deref() {
            Some(prompt) if prompt == text(&case["prompt"]) => "old",
            Some(prompt) if prompt == text(&case["otherPrompt"]) => "other",
            None if ticket.agent() == agent => "replacement",
            None => "peer",
            _ => panic!("unmapped request"),
        };
        groups.entry(group).or_default().push(prompt.iter().chain(preload).cloned().collect::<Vec<_>>().join("\n"));
    }
    let counts: std::collections::BTreeMap<_, _> = groups.iter().map(|(group, requests)| (*group, requests.len())).collect();
    assert_eq!(json!(counts), expected["requests"]);
    for (group, requests) in expected["contextOccurrences"].as_object().unwrap() {
        for (index, markers) in requests.as_array().unwrap().iter().enumerate() {
            for (marker, count) in markers.as_object().unwrap() {
                assert_eq!(json!(groups[group.as_str()][index].matches(text(&case[marker])).count()), *count,
                    "{group}[{index}] {marker}");
            }
        }
    }
    let primary = rig.state("primary");
    let isolated = rig.state(separate);
    assert_eq!(json!(primary.speech().len()), expected["publicSpeechCount"]);
    assert!(isolated.speech().is_empty() && isolated.chat().is_empty());
    assert!(primary.settled() && isolated.settled());
}

#[test]
fn frozen_g48_mapping() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../tests/r4-runtime-fixtures.json")).unwrap();
    assert_eq!(fixture["version"], 1);
    let mut seen = std::collections::BTreeSet::new();
    for case in fixture["cases"].as_array().unwrap() {
        let id = text(&case["id"]);
        assert!(seen.insert(id));
        match id {
            "hard-stop-late-tool" => hard_stop(case),
            "ordinary-preload-targeted-interrupt-isolation" => delivery(case),
            _ => panic!("unmapped case: {id}"),
        }
        println!("PASS {id}");
    }
    assert_eq!(seen, ["hard-stop-late-tool", "ordinary-preload-targeted-interrupt-isolation"].into());
}
