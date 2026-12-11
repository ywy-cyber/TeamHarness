use super::{Reply, sqlite::Database, storage};
use serde_json::Value;
use std::fmt::Write;

fn visible(task: &Value) -> bool {
    !match &task["deleted"] {
        Value::Null => false,
        Value::Bool(value) => *value,
        Value::Number(value) => value.as_f64().is_some_and(|value| value != 0.0),
        Value::String(value) => !value.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

pub fn route(endpoint: &str) -> Option<Option<&str>> {
    let path = endpoint.split_once('?').map_or(endpoint, |(path, _)| path);
    let mut parts = path.split('/').filter(|part| !part.is_empty());
    (parts.next() == Some("api") && parts.next() == Some("tasks")).then(|| parts.next())
}

type Records = Result<Vec<(String, Value)>, (&'static str, String)>;

fn records(db: &Database, id: Option<&str>) -> Records {
    let sql = match id {
        None => "SELECT value FROM records WHERE substr(key, 1, 5)='task:' ORDER BY key".into(),
        Some(id) => {
            let key = b"task:".iter().chain(id.as_bytes()).fold(String::new(), |mut hex, byte| {
                write!(hex, "{byte:02x}").expect("writing into String is infallible");
                hex
            });
            format!("SELECT value FROM records WHERE key=CAST(X'{key}' AS TEXT)")
        }
    };
    let mut tasks = Vec::new();
    for row in db.read(&sql).map_err(storage)? {
        let source = row.into_iter().next().flatten().ok_or_else(|| storage("expected JSON column"))?;
        let task = serde_json::from_str(&source).map_err(storage)?;
        if visible(&task) && !task.is_null() {
            tasks.push((source, task));
        }
    }
    if id.is_some() && tasks.is_empty() {
        return Err(("not_found", "任务不存在".into()));
    }
    Ok(tasks)
}

pub fn read(db: &Database, id: Option<&str>) -> Reply {
    let mut tasks = records(db, id)?.into_iter().map(|(_, value)| value);
    Ok(if id.is_some() { tasks.next().expect("detail contains a record") } else { Value::Array(tasks.collect()) })
}

pub fn cli(db: &Database, id: Option<&str>) -> Result<String, (&'static str, String)> {
    let tasks = records(db, id)?;
    let mut output = String::new();
    if id.is_none() { output.push('['); }
    for (index, (source, _)) in tasks.iter().enumerate() {
        if id.is_none() {
            if index > 0 { output.push(','); }
            indent(&mut output, 1);
        }
        pretty_record(&mut output, source, usize::from(id.is_none()));
    }
    if id.is_none() {
        if !tasks.is_empty() { output.push('\n'); }
        output.push(']');
    }
    Ok(output)
}

fn indent(output: &mut String, depth: usize) {
    output.push('\n');
    for _ in 0..depth { output.push_str("  "); }
}

fn pretty_record(output: &mut String, source: &str, mut depth: usize) {
    let mut chars = source.chars().peekable();
    let mut previous = '\0';
    while let Some(token) = chars.next() {
        match token {
            '"' => {
                output.push(token);
                while let Some(character) = chars.next() {
                    output.push(character);
                    match character {
                        '"' => break,
                        '\\' => output.push(chars.next().expect("validated JSON escape")),
                        _ => {}
                    }
                }
            }
            '{' | '[' => {
                output.push(token);
                depth += 1;
                while chars.next_if(|character| character.is_ascii_whitespace()).is_some() {}
                if !matches!(chars.peek(), Some('}' | ']')) { indent(output, depth); }
            }
            '}' | ']' => {
                depth -= 1;
                if !matches!(previous, '{' | '[') { indent(output, depth); }
                output.push(token);
            }
            ',' => { output.push(','); indent(output, depth); }
            ':' => output.push_str(": "),
            whitespace if whitespace.is_ascii_whitespace() => continue,
            character => output.push(character),
        }
        previous = token;
    }
}
