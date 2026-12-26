use crate::{GENERATION, sqlite::{Database, Value::{Integer, Text}}};
use serde_json::{Value, json};

const MAX_SAFE: i64 = 9_007_199_254_740_991;

fn mention_boundary(character: char) -> bool {
    character.is_whitespace() || matches!(character, ',' | '，' | ';' | '；')
}

pub fn admit(db: &Database, team: &str, expected: i64, now: i64, body: &str, run: bool) -> Result<Value, String> {
    let body = body.trim();
    if body.is_empty() || body.starts_with('/') || body.encode_utf16().count() > 20_000 {
        return Err("expected nonempty ordinary chat up to 20000 UTF-16 units".into());
    }
    let mut mentions = Vec::new();
    for chunk in body.split_inclusive(mention_boundary) {
        if let Some(candidate) = chunk.strip_prefix('@') {
            let length = candidate.find(|character: char| !character.is_alphanumeric() && character != '_' && character != '-')
                .unwrap_or(candidate.len());
            if length > 0 {
                mentions.push(candidate[..length].to_lowercase());
            }
        }
    }
    db.immediate(|| {
        if db.integer(GENERATION, &[])?.unwrap_or(0) != expected {
            return Err("control_stop".into());
        }
        let targets = db.text(c"SELECT json_group_array(agent) FROM
            (SELECT agent FROM ledger_roster WHERE team_id=? AND active=1 ORDER BY agent)", &[Text(team)])?;
        let agents: Vec<String> = serde_json::from_str(&targets).map_err(|error| error.to_string())?;
        if agents.is_empty() { return Err("empty roster".into()); }
        let everyone = mentions.iter().any(|name| name == "all");
        let interrupted: Vec<_> = agents.iter()
            .filter(|agent| run && (everyone || mentions.contains(&agent.to_lowercase()))).cloned().collect();
        let global_stop = interrupted.len() == agents.len();
        let generation = if global_stop {
            expected.checked_add(1).filter(|value| *value <= MAX_SAFE).ok_or("generation overflow")?
        } else {
            expected
        };

        let counter = db.integer(c"SELECT value FROM ledger_counter WHERE name='M'", &[])?.unwrap_or(0)
            .checked_add(1).filter(|value| (1..=MAX_SAFE).contains(value)).ok_or("invalid message counter")?;
        db.run(c"INSERT INTO ledger_counter(name,value) VALUES('M',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value",
            &[Integer(counter)])?;
        let id = format!("M-{counter:04}");
        db.run(c"INSERT INTO ledger_message(id,team_id,kind,source,targets,points,body,created_at)
            VALUES (?,?,'user','user',?,'[]',?,?)", &[Text(&id), Text(team), Text(&targets), Text(body), Integer(now)])?;
        let message_seq = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("missing message sequence")?;
        let message = json!({"seq":message_seq,"id":id,"team_id":team,"kind":"user","source":"user",
            "targets":agents,"task_id":null,"event_id":null,"reply_to":null,"points":[],"body":body,
            "created_at":now,"external_id":null});
        let busy = if interrupted.is_empty() || global_stop { json!([]) } else {
            serde_json::from_str::<Value>(&db.text(c"SELECT json_group_array(DISTINCT agent) FROM team_dispatch
                WHERE generation=? AND status='claimed'", &[Integer(generation)])?).map_err(|error| error.to_string())?
        };
        let payload = json!({"message":message,"deferred":!run,"interruptedAgents":interrupted,"busyAgents":busy}).to_string();
        let summary = "user 在群聊发言";
        let indexed = format!("user\n{id}\nuser\n{}\n{body}\n{summary}", agents.join(" "));
        db.run(c"INSERT INTO stream(team_id,kind,ref_id,source,summary,index_text,payload,at)
            VALUES (?,'user',?,'user',?,?,?,?)",
            &[Text(team), Text(&id), Text(summary), Text(&indexed), Text(&payload), Integer(now)])?;
        let seq = db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or("missing chat sequence")?;
        db.run(c"INSERT INTO ledger_search(rowid,index_text,kind,ref_id) VALUES (?,?,'user',?)",
            &[Integer(seq), Text(&indexed), Text(&id)])?;

        if global_stop {
            db.run(c"INSERT INTO records(key,value) VALUES('control:run-generation',?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value", &[Text(&generation.to_string())])?;
            db.run(c"UPDATE team_dispatch SET status='discarded' WHERE generation < ?
                AND status IN ('pending','claimed')", &[Integer(generation)])?;
        }
        for agent in &interrupted {
            if !global_stop {
                db.run(c"UPDATE team_dispatch SET status='discarded' WHERE generation=? AND agent=?
                    AND status IN ('pending','claimed')", &[Integer(generation), Text(agent)])?;
            }
            db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?", &[Text(team), Text(agent)])?;
            if global_stop {
                db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=? WHERE team_id=? AND agent=?
                    AND state IN ('running','waiting')", &[Integer(now), Text(team), Text(agent)])?;
            } else {
                db.run(c"INSERT INTO ledger_agent_state(team_id,agent,state,updated_at) VALUES (?,?,'idle',?)
                    ON CONFLICT(team_id,agent) DO UPDATE SET state='idle',updated_at=excluded.updated_at",
                    &[Text(team), Text(agent), Integer(now)])?;
            }
        }
        if run {
            let (recipients, delivery) = if interrupted.is_empty() {
                (&agents, crate::delivery::Delivery::Preload)
            } else {
                (&interrupted, crate::delivery::Delivery::Interrupt)
            };
            for agent in recipients {
                let mut context = json!({"chatSeq":seq,"replyMode":"user_chat"});
                if interrupted.len() == 1 && let Some(id) = body.split_whitespace().find(|word| word.starts_with("G-")) {
                    context["wakeGoal"] = json!(id);
                }
                crate::delivery::enqueue(db, generation, agent, delivery, context)?;
            }
        }
        Ok(json!({"event":"chat_accepted","generation":generation,"chatSeq":seq,
            "message":message,"interruptedAgents":interrupted}))
    })
}
