use serde_json::{Value, json};
use std::collections::BTreeSet;

#[derive(Debug, PartialEq, Eq)]
pub enum Rejection {
    NotFound,
    InvalidPatch,
    Denied,
    Unavailable,
    Conflict,
    OutcomeUnknown,
}

impl Rejection {
    pub fn reply(self) -> (&'static str, String) {
        let (code, message) = match self {
            Self::NotFound => ("not_found", "会话中没有该 Agent"),
            Self::InvalidPatch => ("config", "仅接受 tools 数组或 null"),
            Self::Denied => ("permission", "只能选择当前权限允许且宿主已注册的可选工具"),
            Self::Unavailable => ("member_tools_unavailable", "成员工具配置不可用"),
            Self::Conflict => ("member_tools_conflict", "成员工具设置已改变，请重新读取"),
            Self::OutcomeUnknown => ("runtime_outcome_unknown", "无法确认保存结果，请重新读取，不要自动重试"),
        };
        (code, message.into())
    }
}

pub fn success_projection(trusted: &Value, validated_override: &Value) -> Result<Value, Rejection> {
    if trusted["availability"] != "configured" || !validated_override.is_object() {
        return Err(Rejection::Unavailable);
    }
    let defaults = names(&trusted["defaults"]["tools"])?;
    let available = names(&trusted["available_tools"])?;
    let core = names(&trusted["core_tools"])?;
    let unsupported = names(&trusted["unsupported_tools"])?;
    let restricted = names(&trusted["restricted_tools"])?;
    let forbidden = |tool: &str| tool == "bash" || core.contains(&tool) || unsupported.contains(&tool) || restricted.contains(&tool);
    if defaults.iter().any(|tool| forbidden(tool)) || available.iter().any(|tool| !defaults.contains(tool)) {
        return Err(Rejection::Unavailable);
    }
    let desired = validated_override.get("tools").map(names).transpose()?;
    if desired.as_ref().is_some_and(|tools| tools.iter().any(|tool| !defaults.contains(tool))) {
        return Err(Rejection::Unavailable);
    }
    let tools: Vec<_> = defaults.iter().copied().filter(|tool| desired.as_ref().is_none_or(|tools| tools.contains(tool))).collect();
    Ok(json!({"tools":tools,"available_tools":available,"core_tools":core,"defaults":{"tools":defaults},
        "unsupported_tools":unsupported,"restricted_tools":restricted,"availability":"configured","writable":true}))
}

fn names(value: &Value) -> Result<Vec<&str>, Rejection> {
    let mut seen = BTreeSet::new();
    value.as_array().ok_or(Rejection::Unavailable)?.iter().map(|tool| {
        tool.as_str().filter(|name| !name.is_empty() && seen.insert(*name)).ok_or(Rejection::Unavailable)
    }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn registry() -> Value {
        json!({"availability":"configured","writable":false,"tools":["view","edit"],"available_tools":["view","team_task"],
            "core_tools":["stop_working"],"defaults":{"tools":["view","edit","team_task"],"agents_md":"private"},
            "unsupported_tools":["read"],"restricted_tools":["exec"],"agents_md":"private"})
    }

    #[test]
    fn complete_receipt_uses_canonical_order_and_never_emits_internal_fields() {
        let projection = success_projection(&registry(), &json!({"tools":["team_task","edit","view"],"agents_md":"private"})).unwrap();
        assert_eq!(projection, json!({"tools":["view","edit","team_task"],"available_tools":["view","team_task"],
            "core_tools":["stop_working"],"defaults":{"tools":["view","edit","team_task"]},"unsupported_tools":["read"],
            "restricted_tools":["exec"],"availability":"configured","writable":true}));
        assert_eq!(success_projection(&registry(), &json!({"tools":[]})).unwrap()["tools"], json!([]));
        assert_eq!(success_projection(&registry(), &json!({})).unwrap()["tools"], projection["defaults"]["tools"]);
    }

    #[test]
    fn malformed_projection_or_unvalidated_tools_cannot_produce_success() {
        for invalid in [json!(null),json!({"tools":["exec"]}),json!({"tools":["view","view"]})] {
            assert_eq!(success_projection(&registry(), &invalid), Err(Rejection::Unavailable));
        }
        let mut offline = registry();
        offline["availability"] = json!("offline");
        assert_eq!(success_projection(&offline, &json!({})), Err(Rejection::Unavailable));
    }

    #[test]
    fn stable_error_codes_keep_conflict_distinct_from_lost_commit_receipt() {
        for (error, code) in [(Rejection::NotFound,"not_found"),(Rejection::InvalidPatch,"config"),
            (Rejection::Denied,"permission"),(Rejection::Unavailable,"member_tools_unavailable"),
            (Rejection::Conflict,"member_tools_conflict"),(Rejection::OutcomeUnknown,"runtime_outcome_unknown")] {
            assert_eq!(error.reply().0, code);
        }
    }
}
