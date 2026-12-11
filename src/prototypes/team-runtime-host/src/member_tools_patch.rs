use serde_json::{Value, json};
use std::collections::BTreeSet;

pub const INVALID_PATCH: &str = "config: 仅接受 tools 数组或 null";
pub const DENIED_TOOL: &str = "permission: 只能选择当前权限允许且宿主已注册的可选工具";
pub const UNAVAILABLE: &str = "permission: 成员工具配置不可用";

pub fn next_override(current: Option<&Value>, projection: &Value, patch: &Value) -> Result<Value, &'static str> {
    let fields = patch.as_object().filter(|fields| fields.len() == 1).ok_or(INVALID_PATCH)?;
    let requested = fields.get("tools").ok_or(INVALID_PATCH)?;
    if projection["availability"] != "configured" { return Err(UNAVAILABLE); }
    let selectable = tool_names(&projection["available_tools"])?;
    let defaults = tool_names(&projection["defaults"]["tools"])?;
    let granted = tool_names(&projection["tools"])?;
    let fixed = tool_names(&projection["core_tools"])?;
    let unsupported = tool_names(&projection["unsupported_tools"])?;
    let restricted = tool_names(&projection["restricted_tools"])?;
    let eligible = |name: &str| name != "bash" && defaults.contains(name) && !fixed.contains(name)
        && !unsupported.contains(name) && !restricted.contains(name);
    if !defaults.iter().all(|name| eligible(name)) { return Err(UNAVAILABLE); }
    let mut next = match current {
        None | Some(Value::Null) => json!({}),
        Some(value) if value.is_object() => value.clone(),
        _ => return Err(UNAVAILABLE),
    };
    let next_fields = next.as_object_mut().ok_or(UNAVAILABLE)?;
    if requested.is_null() {
        if defaults.iter().any(|name| non_grantable(name) && !granted.contains(name)) {
            return Err(DENIED_TOOL);
        }
        next_fields.remove("tools");
        next_fields.remove("workspaceReadTools");
    } else {
        let tools = requested.as_array().ok_or(INVALID_PATCH)?;
        let mut seen = BTreeSet::new();
        for tool in tools {
            let name = tool.as_str().ok_or(DENIED_TOOL)?;
            if !seen.insert(name) || !eligible(name) ||
                !(if non_grantable(name) { granted.contains(name) } else { selectable.contains(name) }) {
                return Err(DENIED_TOOL);
            }
        }
        next_fields.insert("tools".into(), requested.clone());
    }
    Ok(next)
}

fn non_grantable(name: &str) -> bool {
    matches!(name, "edit" | "exec" | "write")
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
        json!({"availability":"configured", "available_tools":["read","team_task"],
            "defaults":{"tools":["read","team_task","edit"]}, "tools":["team_task","edit"],
            "core_tools":["stop_working"],"unsupported_tools":["exec"],"restricted_tools":["view"]})
    }

    #[test]
    fn validates_optional_capabilities_and_preserves_unrelated_overrides() {
        let projected = projection();
        let current = json!({"agents_md":"old", "workspaceReadTools":true, "tools":["team_task","edit"]});
        assert_eq!(next_override(Some(&current), &projected, &json!({"tools":["read","edit"]})),
            Ok(json!({"agents_md":"old","workspaceReadTools":true,"tools":["read","edit"]})));
        assert_eq!(next_override(Some(&current), &projected, &json!({"tools":null})), Ok(json!({"agents_md":"old"})));
        assert_eq!(next_override(None, &projected, &json!({"tools":[]})), Ok(json!({"tools":[]})));
    }

    #[test]
    fn rejects_new_high_risk_grants_duplicates_and_inconsistent_projection() {
        let mut projected = projection();
        for tools in [json!(["bash"]), json!(["write"]), json!(["exec"]), json!(["view"]),
            json!(["stop_working"]), json!(["read","read"]), json!([true])] {
            assert_eq!(next_override(None, &projected, &json!({"tools":tools})), Err(DENIED_TOOL));
        }
        assert_eq!(next_override(None, &projected, &json!({"tools":[],"agents_md":"bad"})), Err(INVALID_PATCH));
        projected["defaults"]["tools"] = json!(["read","team_task","edit","write"]);
        assert_eq!(next_override(None, &projected, &json!({"tools":null})), Err(DENIED_TOOL));
        projected["defaults"]["tools"] = json!(["bash"]);
        assert_eq!(next_override(None, &projected, &json!({"tools":null})), Err(UNAVAILABLE));
        projected["availability"] = json!("offline");
        assert_eq!(next_override(None, &projected, &json!({"tools":[]})), Err(UNAVAILABLE));
    }
}
