use crate::{Host, async_tools, sqlite::Value::{Integer, Text}};
use serde_json::Value;

pub fn append(host: &Host<'_>, id: i64, frame: &Value) -> Result<(), String> {
    let db = &host.db;
    let entries = frame["entries"].as_array().filter(|entries| !entries.is_empty()).ok_or("empty history")?;
    db.immediate(|| {
        let agent = db.text(c"SELECT coalesce((SELECT agent FROM team_dispatch
            WHERE id=? AND generation=? AND claimant_pid=? AND status='claimed'
              AND generation=coalesce((SELECT CAST(value AS INTEGER) FROM records WHERE key='control:run-generation'),0)),'')",
            &[Integer(id), Integer(host.generation), Integer(host.owner)])?;
        if agent.is_empty() { return Ok(()); }
        let key = format!("context-history:agent:{agent}");
        db.run(c"CREATE TABLE IF NOT EXISTS context_log_meta (
            history_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, last_seq INTEGER NOT NULL,
            last_id TEXT, checkpoint_count INTEGER NOT NULL DEFAULT 0, checkpoint_at TEXT)", &[])?;
        db.run(c"CREATE TABLE IF NOT EXISTS context_log_entry (
            history_key TEXT NOT NULL, seq INTEGER NOT NULL, entry_id TEXT NOT NULL,
            type TEXT NOT NULL, payload TEXT NOT NULL,
            PRIMARY KEY(history_key,seq), UNIQUE(history_key,entry_id))", &[])?;
        db.run(c"CREATE INDEX IF NOT EXISTS context_log_checkpoint ON context_log_entry(history_key,type,seq)", &[])?;
        db.run(c"INSERT OR IGNORE INTO context_log_meta(history_key,revision,last_seq) VALUES (?,0,0)", &[Text(&key)])?;
        let revision = db.integer(c"SELECT revision FROM context_log_meta WHERE history_key=?", &[Text(&key)])?;
        if revision != frame["revision"].as_i64() { return Err("context revision conflict".into()); }
        let mut seq = db.integer(c"SELECT last_seq FROM context_log_meta WHERE history_key=?", &[Text(&key)])?.ok_or("history missing")?;
        let mut parent = db.text(c"SELECT coalesce(last_id,'') FROM context_log_meta WHERE history_key=?", &[Text(&key)])?;
        for payload in entries {
            let raw = payload.as_str().ok_or("invalid context payload")?;
            let entry: Value = serde_json::from_str(raw).map_err(|error| error.to_string())?;
            if entry["parentId"].as_str().unwrap_or_default() != parent { return Err("context parent mismatch".into()); }
            let entry_id = entry["id"].as_str().ok_or("history id missing")?;
            let kind = match entry["type"].as_str() {
                Some("message") if matches!(entry["message"]["role"].as_str(), Some("assistant" | "user" | "toolResult")) => "message",
                Some("compaction") => {
                    let kept = entry["firstKeptEntryId"].as_str().ok_or("missing compaction boundary")?;
                    if db.integer(c"SELECT 1 FROM context_log_entry WHERE history_key=? AND entry_id=? AND type='message'",
                        &[Text(&key), Text(kept)])? != Some(1) { return Err("invalid compaction boundary".into()); }
                    db.run(c"UPDATE context_log_meta SET checkpoint_count=checkpoint_count+1,checkpoint_at=? WHERE history_key=?",
                        &[Text(entry["timestamp"].as_str().ok_or("missing timestamp")?), Text(&key)])?;
                    "compaction"
                }
                _ => return Err("invalid history entry".into()),
            };
            seq += 1;
            db.run(c"INSERT INTO context_log_entry(history_key,seq,entry_id,type,payload) VALUES (?,?,?,?,?)",
                &[Text(&key), Integer(seq), Text(entry_id), Text(kind), Text(raw)])?;
            parent = entry_id.to_owned();
        }
        db.run(c"UPDATE context_log_meta SET revision=revision+1,last_seq=?,last_id=? WHERE history_key=?",
            &[Integer(seq), Text(&parent), Text(&key)])?;
        async_tools::acknowledge(host, id, &frame["jobs"])
    })
}
