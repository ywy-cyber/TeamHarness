use crate::sqlite::{Database, Value::{Integer, Text}};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::{Arc, Mutex}};

const MAX_FRAME_BYTES: usize = 2 * 1024 * 1024;
const MAX_BUFFER_BYTES: usize = 16 * 1024 * 1024;

#[derive(Default)]
struct Pending {
    activity: Option<String>,
    frames: BTreeMap<i64, String>,
    bytes: usize,
}

#[derive(Clone, Default)]
pub struct Buffer(Arc<Mutex<Pending>>);

impl Buffer {
    pub fn push(&self, dispatch: i64, frame: &Value) {
        if let Some(tool) = frame.get("active_tool") {
            let name = tool.as_str().filter(|name| name.len() <= 128);
            self.0.lock().unwrap().activity = Some(json!({"dispatch":dispatch,"tool":name}).to_string());
            return;
        }
        let Some(sequence) = frame["sequence"].as_i64().filter(|sequence| (1..=4096).contains(sequence))
            else { return; };
        let Some(entries) = frame["entries"].as_array().filter(|entries| !entries.is_empty() && entries.len() <= 130)
            else { return; };
        let data = json!({"dispatch":dispatch,"sequence":sequence,"entries":entries}).to_string();
        if data.len() > MAX_FRAME_BYTES { return; }
        let mut pending = self.0.lock().unwrap();
        pending.bytes += data.len();
        if let Some(previous) = pending.frames.insert(sequence, data) {
            pending.bytes -= previous.len();
        }
        while pending.bytes > MAX_BUFFER_BYTES {
            if let Some((_, oldest)) = pending.frames.pop_first() { pending.bytes -= oldest.len(); }
        }
    }

    pub fn flush(&self, db: &Database, dispatch: i64, generation: i64, owner: i64) -> Result<(), String> {
        let pending = std::mem::take(&mut *self.0.lock().unwrap());
        if pending.frames.is_empty() && pending.activity.is_none() { return Ok(()); }
        db.immediate(|| {
            if let Some(activity) = pending.activity {
                db.run(c"INSERT OR REPLACE INTO records(key,value) SELECT 'agent-activity:'||agent, ?
                    FROM team_dispatch WHERE id=? AND generation=? AND claimant_pid=? AND status='claimed'",
                    &[Text(&activity), Integer(dispatch), Integer(generation), Integer(owner)])?;
            }
            for (sequence, data) in pending.frames {
                db.run(c"INSERT INTO records(key,value)
                    SELECT 'agent-transcript:' || agent || ':' || id || ':' || ?, ? FROM team_dispatch
                    WHERE id=? AND generation=? AND claimant_pid=? AND status='claimed'
                    AND generation=coalesce((SELECT CAST(value AS INTEGER) FROM records WHERE key='control:run-generation'),0)
                    ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    &[Integer(sequence), Text(&data), Integer(dispatch), Integer(generation), Integer(owner)])?;
            }
            Ok(())
        })
    }
}
