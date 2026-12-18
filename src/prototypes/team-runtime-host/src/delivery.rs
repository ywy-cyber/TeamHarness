use crate::{reception, sqlite::{Database, Value::{Integer, Text}}};
use serde_json::{Value, json};

#[derive(Clone, Copy)]
pub enum Delivery {
    Interrupt,
    Preload,
    Deferred,
}

pub fn enqueue(db: &Database, generation: i64, agent: &str, delivery: Delivery, mut context: Value)
    -> Result<(), String>
{
    if matches!(delivery, Delivery::Deferred) || reception::blocked(db, agent)? {
        return Ok(());
    }
    context["delivery"] = match delivery {
        Delivery::Interrupt => json!("interrupt"),
        Delivery::Preload => json!("preload"),
        Delivery::Deferred => unreachable!(),
    };
    db.run(c"INSERT INTO team_dispatch(generation,agent,context,status) VALUES (?,?,?,'pending')",
        &[Integer(generation), Text(agent), Text(&context.to_string())])
}
