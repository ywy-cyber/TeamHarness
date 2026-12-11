mod proposal;
mod resolution;

pub use proposal::reply;
pub use resolution::{Context, decide};
pub use teamharness_task_domain::continuation_ready;

use serde_json::Value;

#[derive(Debug)]
pub struct Plan {
    pub result: Value,
    pub writes: Vec<(String, Value)>,
}

pub type Failure = (&'static str, String);
pub type Decision = Result<Plan, Failure>;

fn fail(code: &'static str, message: impl Into<String>) -> Failure { (code, message.into()) }

fn list(value: &Value) -> &[Value] { value.as_array().map_or(&[], Vec::as_slice) }

fn text(value: &Value) -> &str { value.as_str().unwrap_or_default() }

fn nonblank(value: &Value) -> bool {
    text(value).chars().any(|ch| !matches!(ch, '\u{9}'..='\u{d}' | ' ' | '\u{a0}' | '\u{1680}' |
        '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

fn exact(value: &Value, keys: &[&str]) -> bool {
    value.as_object().is_some_and(|object| object.len() == keys.len() && keys.iter().all(|key| object.contains_key(*key)))
}

fn push_unique(values: &mut Vec<Value>, value: &Value) {
    if !values.contains(value) { values.push(value.clone()); }
}

fn expand(affected: &mut Vec<Value>, items: &Value, extra: impl Fn(&Value) -> bool) {
    loop {
        let before = affected.len();
        for item in list(items) {
            if !affected.contains(&item["id"]) && list(&item["deps"]).iter().any(|dep| affected.contains(dep) || extra(dep)) {
                affected.push(item["id"].clone());
            }
        }
        if before == affected.len() { return; }
    }
}
