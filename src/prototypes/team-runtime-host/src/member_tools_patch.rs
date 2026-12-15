use serde_json::{Value, json};
use std::collections::BTreeSet;

pub const INVALID_PATCH: &str = "config: 仅接受 tools、skills、personal_prompt、reasoning_effort、agents_md 或 revision";
pub const DENIED_TOOL: &str = "permission: 只能选择 Agent 默认工具中已注册的可选工具";
pub const UNAVAILABLE: &str = "permission: 成员工具配置不可用";
pub const CONFLICT: &str = "conflict: 成员配置已改变，请重新打开配置后再保存";
const REASONING_OPTIONS: [&str; 6] = ["default", "off", "low", "medium", "high", "max"];

/// 校验并生成新的成员覆盖。工具的装载范围只由 Agent 版本默认值/可用工具决定，
/// 会话权限不参与这里的选择；写入校验只禁止 bash、必需核心工具与不可用项。
/// 同时允许保存会话成员的个人提示词与思考强度，revision 用于乐观并发。
pub fn next_override(current: Option<&Value>, projection: &Value, patch: &Value) -> Result<Value, &'static str> {
    let fields = patch.as_object().filter(|fields| !fields.is_empty()).ok_or(INVALID_PATCH)?;
    if fields.keys().any(|key| !matches!(key.as_str(),
        "tools" | "skills" | "personal_prompt" | "reasoning_effort" | "agents_md" | "revision"))
    {
        return Err(INVALID_PATCH);
    }
    if projection["availability"] != "configured" { return Err(UNAVAILABLE); }
    let available = tool_names(&projection["available_tools"])?;
    let defaults = tool_names(&projection["defaults"]["tools"])?;
    let fixed = tool_names(&projection["core_tools"])?;
    let unsupported = tool_names(&projection["unsupported_tools"])?;
    let restricted = tool_names(&projection["restricted_tools"])?;
    let blocked = |name: &str| name == "bash" || fixed.contains(name) || unsupported.contains(name)
        || restricted.contains(name);
    if defaults.iter().any(|name| blocked(name)) || available.iter().any(|name| blocked(name) || !defaults.contains(name)) {
        return Err(UNAVAILABLE);
    }
    let mut next = match current {
        None | Some(Value::Null) => json!({}),
        Some(value) if value.is_object() => value.clone(),
        _ => return Err(UNAVAILABLE),
    };
    let current_revision = next.get("revision").and_then(Value::as_u64).unwrap_or(0);
    if let Some(revision) = fields.get("revision") {
        if !revision.as_u64().is_some_and(|value| value == current_revision) { return Err(CONFLICT); }
    }
    let next_fields = next.as_object_mut().ok_or(UNAVAILABLE)?;
    if let Some(requested) = fields.get("skills") {
        if requested.is_null() {
            next_fields.remove("skills");
        } else {
            let allowed = tool_names(&projection["available_skills"])?;
            let names = teamharness_agent_library::skills::parse(requested).map_err(|_| INVALID_PATCH)?;
            if names.iter().any(|n| !allowed.contains(n.as_str())) {
                return Err("permission: 只能选择该 Agent 已授权的技能");
            }
            next_fields.insert("skills".into(), requested.clone());
        }
    }
    if let Some(requested) = fields.get("tools") {
        if requested.is_null() {
            next_fields.remove("tools");
            next_fields.remove("workspaceReadTools");
        } else {
            let tools = requested.as_array().ok_or(INVALID_PATCH)?;
            let mut seen = BTreeSet::new();
            for tool in tools {
                let name = tool.as_str().ok_or(DENIED_TOOL)?;
                if !seen.insert(name) || !available.contains(name) {
                    return Err(DENIED_TOOL);
                }
            }
            next_fields.insert("tools".into(), requested.clone());
        }
    }
    if let Some(prompt) = fields.get("personal_prompt") {
        match prompt {
            Value::Null => { next_fields.remove("personal_prompt"); }
            Value::String(text) if text.len() <= 30_000 => { next_fields.insert("personal_prompt".into(), prompt.clone()); }
            _ => return Err("config: 成员提示词须为不超过30000字节的字符串，或null恢复继承"),
        }
    }
    if let Some(effort) = fields.get("reasoning_effort") {
        match effort {
            Value::Null => { next_fields.remove("reasoning_effort"); }
            Value::String(text) if REASONING_OPTIONS.contains(&text.as_str()) => {
                next_fields.insert("reasoning_effort".into(), effort.clone());
            }
            _ => return Err("config: 思考程度必须是 default/off/low/medium/high/max 之一"),
        }
    }
    if let Some(agents_md) = fields.get("agents_md") {
        match agents_md {
            Value::Null => { next_fields.remove("agents_md"); }
            Value::String(_) => { next_fields.insert("agents_md".into(), agents_md.clone()); }
            _ => return Err("config: agents_md 须为字符串或null"),
        }
    }
    Ok(next)
}

fn tool_names(value: &Value) -> Result<BTreeSet<&str>, &'static str> {
    let array = value.as_array().ok_or(UNAVAILABLE)?;
    let tools = array.iter().map(|value| value.as_str().ok_or(UNAVAILABLE))
        .collect::<Result<BTreeSet<_>, _>>()?;
    if tools.len() != array.len() { return Err(UNAVAILABLE); }
    Ok(tools)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projection() -> Value {
        json!({"availability":"configured", "available_tools":["read","write","edit","exec"],
            "defaults":{"tools":["read","write","edit","exec"]}, "tools":["read"],
            "core_tools":["stop_working","broadcast_to_team"],"unsupported_tools":[],"restricted_tools":[]})
    }

    #[test]
    fn skills_override_narrows_or_inherits() {
        let mut projected = projection();
        projected["available_skills"] = json!(["sample"]);
        for names in [json!(["other"]), json!(["sample","sample"]), json!("sample")] {
            assert!(next_override(None, &projected, &json!({"skills":names})).is_err());
        }
        let empty = next_override(None, &projected, &json!({"skills":[]})).unwrap();
        assert_eq!(empty, json!({"skills":[]}));
        assert_eq!(next_override(Some(&empty), &projected, &json!({"skills":null})), Ok(json!({})));
    }

    #[test]
    fn allows_optional_tools_prompt_reasoning_and_preserves_unrelated_overrides() {
        let projected = projection();
        let current = json!({"agents_md":"old", "workspaceReadTools":true, "tools":["read"], "revision":2});
        assert_eq!(next_override(Some(&current), &projected, &json!({"tools":["write","edit","exec"],
            "personal_prompt":"会话级提示词", "reasoning_effort":"medium", "revision":2})),
            Ok(json!({"agents_md":"old","workspaceReadTools":true,"tools":["write","edit","exec"],
                "revision":2,"personal_prompt":"会话级提示词","reasoning_effort":"medium"})));
        assert_eq!(next_override(Some(&current), &projected, &json!({"tools":null})), Ok(json!({"agents_md":"old","revision":2})));
        assert_eq!(next_override(None, &projected, &json!({"tools":[]})), Ok(json!({"tools":[]})));
    }

    #[test]
    fn rejects_unknown_required_duplicate_and_inconsistent_tools() {
        let mut projected = projection();
        for tools in [json!(["bash"]), json!(["write","write"]), json!(["stop_working"]),
            json!(["read","unknown"]), json!([true])] {
            assert_eq!(next_override(None, &projected, &json!({"tools":tools})), Err(DENIED_TOOL));
        }
        assert_eq!(next_override(None, &projected, &json!({"tools":[],"agents_md":"bad","extra":1})), Err(INVALID_PATCH));
        assert_eq!(next_override(Some(&json!({"revision":1})), &projected, &json!({"reasoning_effort":"high","revision":2})), Err(CONFLICT));
        assert_eq!(next_override(None, &projected, &json!({"reasoning_effort":"turbo"})), Err("config: 思考程度必须是 default/off/low/medium/high/max 之一"));
        projected["defaults"]["tools"] = json!(["read","write"]);
        projected["available_tools"] = json!(["read","exec"]);
        assert_eq!(next_override(None, &projected, &json!({"tools":null})), Err(UNAVAILABLE));
        projected["defaults"]["tools"] = json!(["bash"]);
        assert_eq!(next_override(None, &projected, &json!({"tools":null})), Err(UNAVAILABLE));
        projected["availability"] = json!("offline");
        assert_eq!(next_override(None, &projected, &json!({"tools":[]})), Err(UNAVAILABLE));
    }
}
