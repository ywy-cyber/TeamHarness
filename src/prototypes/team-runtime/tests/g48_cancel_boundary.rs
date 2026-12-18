use serde_json::Value;
use teamharness_team_runtime::{Conversation, Effect, Input, reduce};

#[test]
fn ordinary_chat_does_not_cancel_before_the_targeted_chat() {
    let fixture: Value = serde_json::from_str(include_str!("../../../../tests/r4-runtime-fixtures.json")).unwrap();
    let scenario = fixture["cases"].as_array().unwrap().iter()
        .find(|case| case["id"] == "ordinary-preload-targeted-interrupt-isolation").unwrap();
    let string = |key: &str| scenario[key].as_str().unwrap().to_owned();
    let mut state = Conversation::new(scenario["participants"].as_array().unwrap().iter()
        .map(|agent| agent.as_str().unwrap().to_owned()).collect());
    let (_, effects) = reduce(&mut state, "primary", Input::Run {
        agent: string("agent"), prompt: string("prompt"),
    }, 1).unwrap();
    let [Effect::Request { ticket, .. }] = effects.as_slice() else { panic!("expected original request"); };
    let cancel_original = Effect::Cancel(ticket.clone());
    let (ordinary, effects) = reduce(&mut state, "primary", Input::Chat(string("ordinary")), 2).unwrap();
    assert_eq!(Value::from(ordinary.stopped.len()), scenario["expect"]["ordinaryStopped"]);
    assert!(!effects.iter().any(|effect| matches!(effect, Effect::Cancel(_))), "ordinary chat emitted Cancel");
    let (targeted, effects) = reduce(&mut state, "primary", Input::Chat(string("targeted")), 3).unwrap();
    assert_eq!(Value::from(targeted.stopped.len()), scenario["expect"]["targetedStopped"]);
    assert_eq!(effects.contains(&cancel_original), scenario["expect"]["abortedAfterTarget"]["old"].as_bool().unwrap());
}
