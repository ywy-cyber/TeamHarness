use crate::{Reply, config_presets, read_json, sqlite::Database, storage};
use serde_json::{Value, json};
use std::{fmt::Write, fs, path::Path};
use teamharness_agent_library as schema;
use teamharness_permission_policy as policy;

pub fn session_catalog(config: &Path, online_presets: Option<&Value>, root: &Database) -> Reply {
    let mut sessions = read_json(root, "SELECT value FROM records WHERE substr(key,1,13)='conversation:' ORDER BY key")?;
    sessions.sort_by_key(|record| std::cmp::Reverse(record["created_at"].as_i64().unwrap_or(0)));
    sessions.insert(0, default_session());
    let presets = online_presets.map_or_else(|| config_presets(config), |value| Ok(value.clone()))?;
    // 新建会话的默认工作区 = 服务进程当前目录（工程根），前端用它预填。
    let default_workspace = std::env::current_dir().ok()
        .map(|path| Value::String(path.display().to_string()))
        .unwrap_or(Value::Null);
    Ok(json!({"sessions":sessions,"presets":presets,"default_workspace":default_workspace}))
}

pub fn session_record(root: &Database, id: &str) -> Reply {
    if id == "default" { return Ok(default_session()); }
    record(root, &format!("conversation:{id}"))?.ok_or(("not_found", "会话不存在".into()))
}

fn default_session() -> Value {
    json!({"id":"default","title":"默认会话","created_at":null})
}

fn library_profiles(config: &Path) -> Result<Value, (&'static str, String)> {
    let config: Value = serde_json::from_slice(&fs::read(config).map_err(storage)?)
        .map_err(storage)?;
    Ok(config["profiles"].as_object()
        .map(|profiles| Value::Object(profiles.clone()))
        .ok_or_else(|| storage("missing profiles"))?)
}

pub fn library(config: &Path, root: &Database) -> Reply {
    let config: Value = serde_json::from_slice(&fs::read(config).map_err(storage)?)
        .map_err(storage)?;
    let profiles = config["profiles"].as_object().ok_or_else(|| storage("missing profiles"))?;
    // 不再用 SQL 的 ORDER BY key：v10 会排到 v9 前面，读侧统一按数值版本号排序。
    let mut versions = read_json(root, "SELECT value FROM records WHERE substr(key,1,14)='agent-library:'")?;
    schema::sort_records(&mut versions);
    Ok(json!({"versions":versions,"profiles":profiles.keys().collect::<Vec<_>>() }))
}

/// 新格式读投影：旧 `{profile,prompt}` 记录在这里补出 `personal_prompt` 与 `model`。
pub fn canonical_library(config: &Path, root: &Database) -> Reply {
    let profiles = library_profiles(config)?;
    let mut versions = read_json(root, "SELECT value FROM records WHERE substr(key,1,14)='agent-library:'")?;
    versions = versions.iter()
        .map(|record| schema::project(record, &profiles)
            .map_err(|error| (error.code(), error.message().to_owned())))
        .collect::<Result<Vec<_>, _>>()?;
    schema::sort_records(&mut versions);
    let names = profiles.as_object().map(|profiles| profiles.keys().collect::<Vec<_>>())
        .unwrap_or_default();
    Ok(json!({"versions":versions,"profiles":names}))
}

pub fn permission(db: &Database, config: &Path, gate: policy::Gate) -> Reply {
    let stored = record(db, "conversation-permission")?;
    let stored = policy::Mode::from_record(stored.as_ref().and_then(Value::as_str)).map_err(storage)?;
    let mode = gate.effective(stored);
    // 配置缺失/损坏时仍返回档位与三档枚举（受限于空 profile，只读档可用），不让读投影 500。
    let document: Value = fs::read(config).ok()
        .and_then(|raw| serde_json::from_slice(&raw).ok()).unwrap_or_else(|| json!({}));
    let tools = policy::conversation_tools_from_config(&document);
    let mut payload = policy::modes_payload(mode, gate, &tools, None);
    // 与宿主 `permission_state` 同口径：两个字段恒存在，便于前端区分"库里的档"与"实际生效档"。
    payload["stored_mode"] = json!(stored.as_str());
    payload["mode_clamped"] = json!(stored != mode);
    Ok(payload)
}

pub fn role(db: &Database, agent: &str) -> Reply {
    require_member(db, agent)?;
    let mut result = record(db, &format!("agent-role:{agent}"))?
        .filter(|value| !value.is_null()).unwrap_or_else(|| json!({"agent_ref":null,"workspace_prompt":null}));
    result.as_object_mut().ok_or_else(|| storage("invalid stored agent role"))?
        .insert("workspace_prompt_available".into(), json!(false));
    Ok(result)
}

/// 会话配置的成员归属（只读投影，校验仍在 `team-runtime-host/src/session_config.rs`）。
fn membership(db: &Database, session: &str, agent: &str) -> Result<Value, (&'static str, String)> {
    let stored = record(db, &format!("conversation-config:{session}"))?;
    let (source, agents) = match stored {
        Some(value) => {
            let agents = value["agents"].as_array().map_or_else(Vec::new, |items| {
                items.iter().filter_map(Value::as_str).map(str::to_owned).collect()
            });
            ("explicit", agents)
        }
        None => {
            let team = crate::state::roster_team(db, true)?;
            let agents = read_json(db, &format!("SELECT json_quote(agent) FROM ledger_roster
                WHERE team_id='{team}' AND active=1 ORDER BY agent"))?
                .into_iter().filter_map(|value| value.as_str().map(str::to_owned)).collect();
            ("fallback", agents)
        }
    };
    let in_config = agents.iter().any(|name| name == agent);
    Ok(json!({"source":source,"agent":agent,"agents":agents,"in_config":in_config}))
}

/// 成员设置的写能力：成员在生效配置内 + 服务可写 + 成员有可用 profile + 档位不是只读。
/// 与 `PATCH …/settings` 的准入同源；不可写时返回稳定原因码，绝不默认 `true`。
pub fn settings_capability(scope: &Value, projection: &Value, service_writable: bool) -> (bool, Option<&'static str>) {
    if !scope["membership"]["in_config"].as_bool().unwrap_or(false) {
        return (false, Some("not_in_config"));
    }
    if !service_writable {
        return (false, Some("read_only_service"));
    }
    if projection["availability"].as_str() != Some("configured") {
        return (false, Some("offline"));
    }
    if scope["permissionMode"].as_str() == Some(policy::Mode::ReadOnly.as_str()) {
        return (false, Some("permission_read_only"));
    }
    (true, None)
}

pub fn capability_reason(code: &str) -> &'static str {
    match code {
        "not_in_config" => "该 Agent 不在当前会话配置的成员表内",
        "read_only_service" => "当前服务以只读方式运行，成员设置不可写",
        "offline" => "该 Agent 没有可用 profile（离线或凭据缺失）",
        "permission_read_only" => "会话处于只读档位，成员设置不可写",
        _ => "成员设置不可写",
    }
}

/// `GET/PATCH /config` 的对外形状：四个必备块 + 逐成员文本/错误。文本读不到时只在
/// `workspace_prompt_errors` 里给显式错误码，绝不用空串冒充“已读到”。
pub fn conversation_config(view: &Value) -> Reply {
    let missing = |field: &str| ("config", format!("会话配置读投影缺少 {field}"));
    let agents = view["agents"].as_array().ok_or_else(|| missing("agents"))?;
    let workspace_prompt = view["workspace_prompt"].as_object().ok_or_else(|| missing("workspace_prompt"))?;
    let consistent = view["consistent"].as_bool().ok_or_else(|| missing("consistent"))?;
    let text = view["workspace_prompt_text"].as_object().ok_or_else(|| missing("workspace_prompt_text"))?;
    let errors = view["workspace_prompt_errors"].as_object().ok_or_else(|| missing("workspace_prompt_errors"))?;
    let mut result = json!({
        "session": view["session"],
        "source": view["source"],
        "workspace": view["workspace"],
        "agents": agents,
        "workspace_prompt": workspace_prompt,
        "consistent": consistent,
        "workspace_prompt_text": text,
        "workspace_prompt_errors": errors,
        "files": view["files"],
        "roster": view["roster"],
    });
    for field in ["changed", "migrated"] {
        if view.get(field).is_some_and(|value| !value.is_null()) {
            result[field] = view[field].clone();
        }
    }
    Ok(result)
}

/// Agent 库里该 id 的最新版本（数值版本号最大）。会话层不再读取 `agent-role`。
fn latest_library(db: &Database, agent: &str) -> Result<Option<Value>, (&'static str, String)> {
    let versions = read_json(db, "SELECT value FROM records
        WHERE substr(key,1,14)='agent-library:'")?;
    Ok(versions.into_iter().filter(|value| value["id"].as_str() == Some(agent))
        .max_by_key(|value| value["version"].as_i64().unwrap_or(0)))
}

pub fn member_tool_scope(db: &Database, catalog: &Database, session: &str, agent: &str, saved: bool) -> Reply {
    require_member(db, agent)?;
    let agent_version = latest_library(catalog, agent)?;
    let role_profile = agent_version.as_ref()
        .and_then(|version| version["profile"].as_str().map(str::to_owned));
    let member_settings = record(db, &format!("agent-settings:{agent}"))?;
    let override_tools = member_settings.as_ref().and_then(|settings| settings.get("tools"));
    let generation = read_json(db, "SELECT json(coalesce(json_extract(value,'$'),0)) FROM records
        WHERE key='control:run-generation'")?.pop().and_then(|value| value.as_i64()).unwrap_or(0);
    let stored = record(db, "conversation-permission")?;
    let mode = policy::Mode::from_record(stored.as_ref().and_then(Value::as_str)).map_err(storage)?;
    Ok(json!({"actor":agent, "saved":saved, "activeProfile":record(db, "active-profile")?,
        "roleProfile":role_profile, "permission":stored, "permissionMode":mode.as_str(),
        "membership":membership(db, session, agent)?,
        "memberSettings":override_tools.map(|tools| json!({"tools":tools})),
        "agentVersion":agent_version, "generation":generation}))
}

fn require_member(db: &Database, agent: &str) -> Result<(), (&'static str, String)> {
    let team = crate::state::roster_team(db, true)?;
    let member = read_json(db, &format!("SELECT json(1) FROM ledger_roster
        WHERE team_id='{team}' AND active=1 AND agent={}", text_literal(agent)))?;
    if member.is_empty() { return Err(("not_found", "会话中没有该 Agent".into())); }
    Ok(())
}

fn record(db: &Database, key: &str) -> Result<Option<Value>, (&'static str, String)> {
    Ok(read_json(db, &format!("SELECT value FROM records WHERE key={}", text_literal(key)))?.pop())
}

fn text_literal(text: &str) -> String {
    let mut literal = String::from("CAST(x'");
    for byte in text.bytes() {
        write!(literal, "{byte:02x}").expect("writing to String cannot fail");
    }
    literal.push_str("' AS TEXT)");
    literal
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scope(in_config: bool, mode: &str) -> Value {
        json!({"actor":"A","membership":{"in_config":in_config},"permissionMode":mode})
    }

    #[test]
    fn settings_capability_reports_a_stable_reason_for_every_false_case() {
        let configured = json!({"availability":"configured","tools":["read"]});
        let offline = json!({"availability":"offline","tools":[]});
        assert_eq!(settings_capability(&scope(true, policy::Mode::WorkspaceWrite.as_str()), &configured, true), (true, None));
        assert_eq!(settings_capability(&scope(false, policy::Mode::WorkspaceWrite.as_str()), &configured, true),
            (false, Some("not_in_config")));
        assert_eq!(settings_capability(&scope(true, policy::Mode::ReadOnly.as_str()), &configured, true),
            (false, Some("permission_read_only")));
        assert_eq!(settings_capability(&scope(true, policy::Mode::WorkspaceWrite.as_str()), &offline, true),
            (false, Some("offline")));
        assert_eq!(settings_capability(&scope(true, policy::Mode::WorkspaceWrite.as_str()), &configured, false),
            (false, Some("read_only_service")));
        for code in ["not_in_config", "read_only_service", "offline", "permission_read_only"] {
            assert!(!capability_reason(code).is_empty(), "{code}");
        }
    }

    #[test]
    fn conversation_config_keeps_four_blocks_and_never_turns_an_error_into_empty_text() {
        let view = json!({"session":"default","source":"explicit","agents":["A"],"roster":["A"],
            "consistent":true,"workspace_prompt":{"A":"SCOPE.md"},
            "workspace_prompt_text":{},
            "workspace_prompt_errors":{"A":{"error":"instructions","message":"unavailable"}},
            "files":[]});
        let result = conversation_config(&view).unwrap();
        assert_eq!(result["agents"], json!(["A"]));
        assert_eq!(result["workspace_prompt"], json!({"A":"SCOPE.md"}));
        assert_eq!(result["consistent"], json!(true));
        assert_eq!(result["workspace_prompt_text"], json!({}));
        assert_eq!(result["workspace_prompt_errors"]["A"]["error"], json!("instructions"));
        let mut broken = view.clone();
        broken.as_object_mut().expect("object").remove("workspace_prompt_text");
        assert_eq!(conversation_config(&broken).unwrap_err().0, "config");
    }
}
