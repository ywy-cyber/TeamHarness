use crate::Host;
use serde_json::{Value, json};
use std::process::Stdio;

fn run(host: &Host<'_>, agent: &str, command: &str, instructions: Value) -> Result<Value, String> {
    let node = host.node.ok_or("network: 当前没有 Pi 执行器")?;
    let scope = host.operations_pi.as_ref()
        .ok_or("provider_config: 当前不是受控操作模式")?;
    let root = scope.identity["root"].as_str()
        .ok_or("provider_config: 缺少根目录身份")?;
    let instructions = serde_json::to_string(&instructions).map_err(|error| error.to_string())?;
    let _permit = host.memory.acquire()?;
    let mut process = crate::node_worker(node, "context-worker.mjs")?;
    process.arg(host.fixture)
        .arg(root)
        .arg(&scope.config)
        .arg(host.session())
        .arg(agent)
        .arg(command)
        .arg(&instructions)
        .arg(scope.identity.to_string())
        .arg(&scope.config);
    crate::credentials::apply(&mut process, Some(&scope.config));
    host.memory.isolate(&mut process)?;
    let output = process
        .stdin(Stdio::null()).stderr(Stdio::null())
        .output().map_err(|error| format!("context_worker: {error}"))?;
    let value: Value = serde_json::from_slice(&output.stdout)
        .map_err(|_| "context_worker: 返回不是合法 JSON".to_owned())?;
    if value["ok"] != json!(true) {
        let code = value["error"]["code"].as_str().filter(|code| {
            !code.is_empty() && code.len() <= 64 && code.bytes().enumerate().all(|(index, byte)| {
                byte == b'_' || byte.is_ascii_lowercase() || (index > 0 && byte.is_ascii_digit())
            })
        }).unwrap_or("config");
        let message = value["error"]["message"].as_str().unwrap_or("上下文操作失败");
        return Err(format!("{code}: {message}"));
    }
    Ok(value["result"].clone())
}

fn agent(parsed: &Value) -> Result<&str, String> {
    parsed["agent"].as_str().filter(|agent| !agent.is_empty())
        .ok_or("not_found: 会话中没有该 Agent".into())
}

pub fn preview(host: &Host<'_>, parsed: &Value) -> Result<Value, String> {
    let agent = agent(parsed)?;
    run(host, agent, "context", crate::workspace_prompt::snapshot(host,agent)?)
}

pub fn usage(host: &Host<'_>, _parsed: &Value) -> Result<Value, String> {
    match run(host, "*", "usage", Value::Null) {
        Ok(value) if value.is_object() => Ok(value),
        _ => Ok(json!({})),
    }
}

pub fn rename(host: &Host<'_>, parsed: &Value) -> Result<Value, String> {
    run(host, agent(parsed)?, "rename", json!({"id":parsed["id"], "sessions":parsed["sessions"]}))
}

pub fn compact(host: &Host<'_>, parsed: &Value) -> Result<Value, String> {
    let agent = agent(parsed)?;
    let instructions = parsed.get("instructions").cloned().unwrap_or(Value::Null);
    if instructions != Value::Null && !instructions.is_string() {
        return Err("config: 压缩侧重点须为不超过4000字符的字符串".into());
    }
    run(host, agent, "compact", instructions)
}
