use crate::{Reply, config_presets, read_json, sqlite::Database, storage};
use serde_json::{Value, json};
use std::{collections::BTreeMap, fmt::Write, fs, path::Path};
use teamharness_agent_library as schema;
use teamharness_permission_policy as policy;

type Failure = (&'static str, String);

pub fn session_catalog(config: &Path, online_presets: Option<&Value>, root: &Database, gate: policy::Gate) -> Reply {
    let mut sessions = read_json(root, "SELECT value FROM records WHERE substr(key,1,13)='conversation:' ORDER BY key")?;
    sessions.retain(|record| record.get("archived_at").is_none_or(Value::is_null));
    sessions.sort_by_key(|record| std::cmp::Reverse(record["created_at"].as_i64().unwrap_or(0)));
    sessions.insert(0, default_session());
    let presets = online_presets.map_or_else(|| config_presets(config), |value| Ok(value.clone()))?;
    // 新建会话的默认工作区 = 服务进程当前目录（工程根），前端用它预填。
    let default_workspace = std::env::current_dir().ok()
        .map(|path| Value::String(path.display().to_string()))
        .unwrap_or(Value::Null);
    Ok(json!({"sessions":sessions,"presets":presets,"default_workspace":default_workspace,"available_modes":policy::available_modes(gate)}))
}

pub fn session_record(root: &Database, id: &str) -> Reply {
    if id == "default" { return Ok(default_session()); }
    let record = record(root, &format!("conversation:{id}"))?
        .filter(|record| record.get("archived_at").is_none_or(Value::is_null))
        .ok_or(("not_found", "会话不存在".into()))?;
    Ok(record)
}

fn default_session() -> Value {
    json!({"id":"default","title":"默认会话","created_at":null})
}

fn library_profiles(config: &Path) -> Result<Value, (&'static str, String)> {
    let config: Value = serde_json::from_slice(&fs::read(config).map_err(storage)?)
        .map_err(storage)?;
    let profiles = config["profiles"].as_object().ok_or_else(|| storage("missing profiles"))?;
    Ok(Value::Object(profiles.iter().map(|(name, profile)| {
        crate::config_validate::resolve_profile(&config, name, profile).map(|resolved| (name.clone(), resolved))
    }).collect::<Result<serde_json::Map<_, _>, _>>()?))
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

pub fn permission(db: &Database, _config: &Path, gate: policy::Gate) -> Reply {
    let raw = record(db, "conversation-permission")?;
    let stored_text = raw.as_ref().and_then(Value::as_str);
    // 与 Node 现役一致：缺省/非法档位返回 mode=invalid、valid=false，而不是默认放行。
    let stored_mode = stored_text.and_then(|raw| match raw.trim() {
        "read-only" | "workspace-write" | "full-access" => policy::Mode::parse(raw),
        _ => None,
    });
    let mode = gate.effective(stored_mode.unwrap_or(policy::DEFAULT_MODE));
    let mut payload = policy::modes_payload(mode, gate, &[], None);
    let valid = stored_mode.is_some_and(|saved| gate.admits(saved).is_ok());
    payload["mode"] = json!(if valid { stored_mode.map(policy::Mode::as_str).unwrap_or("invalid") } else { "invalid" });
    payload["valid"] = json!(valid);
    payload["stored_mode"] = json!(stored_text);
    payload["mode_clamped"] = json!(stored_mode.is_some_and(|saved| gate.effective(saved) != saved));
    let concurrency = record(db, "conversation-concurrency")?.and_then(|value| value.as_i64());
    payload["concurrency"] = json!(policy::session_concurrency(concurrency));
    payload["concurrency_range"] = json!([1, policy::session_limit()]);
    // Node 现役的会话权限响应不再带工具清单；工具始终装载，权限在调用时拒绝。
    if let Some(object) = payload.as_object_mut() {
        object.remove("granted_tools");
        object.remove("denied_tools");
    }
    Ok(payload)
}

fn context_checkpoints(db: &Database, agent: &str) -> Result<(i64, Value, Value, Value), Failure> {
    let key = format!("context-history:agent:{agent}");
    let has_table = !read_json(db, "SELECT json(1) FROM sqlite_master
        WHERE type='table' AND name='context_log_meta'")?.is_empty();
    if has_table {
        let rows = read_json(db, &format!("SELECT json_object('checkpoints',coalesce(checkpoint_count,0),
            'harness_version',(SELECT coalesce(json_extract(payload,'$.harnessVersion'),
                json_extract(payload,'$.harnessSnapshot.version'), CASE WHEN json_type(payload,'$.harnessSnapshot')='object' THEN 0 END)
                FROM context_log_entry WHERE history_key=context_log_meta.history_key ORDER BY seq DESC LIMIT 1),
            'last_at',checkpoint_at,'last_auto_at',(SELECT json_extract(payload,'$.automaticAt')
                FROM context_log_entry WHERE history_key=context_log_meta.history_key AND type='compaction'
                AND json_type(payload,'$.automaticAt')='integer' ORDER BY seq DESC LIMIT 1))
            FROM context_log_meta WHERE history_key={}", text_literal(&key)))?;
        if let Some(row) = rows.first() {
            return Ok((row["checkpoints"].as_i64().unwrap_or(0), row["last_at"].clone(), row["last_auto_at"].clone(), row["harness_version"].clone()));
        }
    } else {
        let rows = read_json(db, &format!("SELECT json_object(
            'checkpoints',(SELECT count(*) FROM json_each(records.value,'$.entries') AS item
                WHERE json_extract(item.value,'$.type')='compaction'),
            'last_at',(SELECT json_extract(value,'$.timestamp') FROM json_each(records.value,'$.entries')
                WHERE json_extract(value,'$.type')='compaction' ORDER BY CAST(key AS INTEGER) DESC LIMIT 1))
            FROM records WHERE key={}", text_literal(&key)))?;
        if let Some(row) = rows.first() {
            return Ok((row["checkpoints"].as_i64().unwrap_or(0), row["last_at"].clone(), Value::Null, Value::Null));
        }
    }
    Ok((0, Value::Null, Value::Null, Value::Null))
}

/// 给 state.agents 补上 Node 现役的 compaction 状态投影（开关与检查点计数）。
pub fn state_compaction(state: &mut Value, session_db: &Database, root_db: &Database,
    config: &Path) -> Result<(), Failure> {
    let document: Value = fs::read(config).ok().and_then(|raw| serde_json::from_slice(&raw).ok())
        .unwrap_or_else(|| json!({}));
    let records = read_json(root_db, "SELECT value FROM records WHERE substr(key,1,14)='agent-library:'")?;
    let mut libraries: BTreeMap<String, Value> = BTreeMap::new();
    for record in records {
        let Some(id) = record["id"].as_str() else { continue; };
        let newer = record["version"].as_i64().unwrap_or(0) > libraries.get(id)
            .and_then(|old| old["version"].as_i64()).unwrap_or(-1);
        if newer { libraries.insert(id.to_owned(), record); }
    }
    let Some(agents) = state.get_mut("agents").and_then(Value::as_array_mut) else { return Ok(()); };
    for agent in agents {
        let Some(name) = agent["agent"].as_str() else { continue; };
        let profile = libraries.get(name).and_then(|record| record["profile"].as_str())
            .and_then(|profile| crate::config_validate::resolve_profile(&document, profile, &document["profiles"][profile]).ok());
        let (checkpoints, last_at, last_auto_at, pinned) = context_checkpoints(session_db, name)?;
        agent["system_prompt_version"] = json!({"pinned":pinned,
            "latest":document["harness_system_prompt"]["version"].as_u64().unwrap_or(0)});
        if let Some(profile) = &profile {
            agent["context_budget"] = json!({"window":profile["context_window"], "max_output":profile["max_output"]});
        }
        agent["compaction"] = json!({"enabled":profile.is_some(),
            "checkpoints":checkpoints, "last_at":last_at, "last_auto_at":last_auto_at});
    }
    Ok(())
}

const TRANSCRIPT_CHAT_LIMIT: usize = 200;

fn transcript_visibility(team: &str, agent: &str) -> String {
    let team = text_literal(team);
    let member = text_literal(agent);
    format!("team_id={team} AND (source={member} OR kind='user' OR EXISTS (
        SELECT 1 FROM json_each(ledger_message.targets) WHERE type='text' AND value={member}))")
}

fn transcript_runs(db: &Database, agent: &str, before: Option<(i64, i64)>) -> Result<(Vec<Value>, Option<String>), Failure> {
    let prefix = text_literal(&format!("agent-transcript:{agent}:"));
    let boundary = before.map(|(dispatch, sequence)| format!("AND (dispatch, sequence) < ({dispatch}, {sequence})"))
        .unwrap_or_default();
    let live = read_json(db, &format!("WITH history AS (
        SELECT key, length(CAST(value AS BLOB)) AS size,
            json_extract(value,'$.dispatch') AS dispatch, json_extract(value,'$.sequence') AS sequence
        FROM records WHERE key >= {prefix} AND key < ({prefix} || char(127))), newest AS (
        SELECT * FROM history WHERE dispatch > 0 AND sequence > 0 {boundary}
        ORDER BY dispatch DESC, sequence DESC LIMIT 129), budget AS (
        SELECT *, count(*) OVER () AS available,
            row_number() OVER (ORDER BY dispatch DESC, sequence DESC) AS position,
            coalesce(sum(size) OVER
                (ORDER BY dispatch DESC, sequence DESC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING),0) AS bytes
        FROM newest) SELECT json_object('dispatch', dispatch, 'sequence', sequence,
            'entries', json_extract(value,'$.entries'), 'older', position < available)
        FROM budget JOIN records USING(key)
        WHERE position <= 128 AND bytes < 524288 ORDER BY dispatch, sequence"))?;
    let older = live.first().filter(|entry| entry["older"] == 1)
        .map(|entry| format!("{}.{}", entry["dispatch"], entry["sequence"]));
    let mut runs = Vec::new();
    let mut dispatch = None;
    for mut entry in live {
        let next = entry["dispatch"].as_i64();
        if next != dispatch {
            runs.push(json!({"dispatch":next,"entries":[]}));
            dispatch = next;
        }
        let sequence = entry["sequence"].clone();
        if let (Some(group), Some(entries)) = (runs.last_mut(), entry["entries"].as_array_mut()) {
            for (position, item) in entries.iter_mut().enumerate() {
                if item.is_object() {
                    item["frame"] = sequence.clone();
                    item["position"] = json!(position);
                }
            }
            if let Some(items) = group["entries"].as_array_mut() { items.append(entries); }
        }
    }
    Ok((runs, older))
}

fn transcript_messages(db: &Database, agent: &str, runs: &[Value]) -> Result<Vec<Value>, Failure> {
    let visibility = transcript_visibility(crate::state::roster_team(db, true)?, agent);
    let ids = runs.iter().flat_map(|run| run["entries"].as_array().into_iter().flatten())
        .filter_map(|entry| entry["message_id"].as_str()).collect::<Vec<_>>();
    let selection = if ids.is_empty() {
        format!("ORDER BY seq DESC LIMIT {TRANSCRIPT_CHAT_LIMIT}")
    } else {
        format!("AND id IN (SELECT value FROM json_each({}))", text_literal(&json!(ids).to_string()))
    };
    read_json(db, &format!("SELECT json_object('kind',kind,'seq',seq,'id',id,'at',created_at,
        'from',nullif(source,'user'),'to',json(targets),'text',body,'reply_to',reply_to,'points',json(points),'external_id',external_id)
        FROM (SELECT * FROM ledger_message WHERE {visibility} {selection}) ORDER BY seq ASC"))
}

pub fn agent_transcript_history(db: &Database, agent: &str, before: &str) -> Reply {
    require_member(db, agent)?;
    let number = |value: &str| value.parse::<i64>().ok().filter(|number| *number > 0 && value == number.to_string());
    let (dispatch, sequence) = before.split_once('.').and_then(|(dispatch, sequence)|
        Some((number(dispatch)?, number(sequence)?)))
        .ok_or(("invalid_query", "无效的 Agent 聊天记录游标".into()))?;
    let (runs, older) = transcript_runs(db, agent, Some((dispatch, sequence)))?;
    let conversation = transcript_messages(db, agent, &runs)?;
    let mut page = json!({"agent":agent,"runs":runs,"older_cursor":older});
    if !conversation.is_empty() {
        page["conversation"] = Value::Array(conversation);
    }
    Ok(page)
}

pub fn agent_transcript(db: &Database, agent: &str) -> Reply {
    require_member(db, agent)?;
    let team = crate::state::roster_team(db, true)?;
    let state = read_json(db, &format!("SELECT json_object('chat_cursor',coalesce(chat_cursor,0),
        'inbox_cursor',coalesce(inbox_cursor,0)) FROM ledger_agent_state
        WHERE team_id={} AND agent={}", text_literal(team), text_literal(agent)))?
        .pop().unwrap_or_else(|| json!({"chat_cursor":0, "inbox_cursor":0}));
    let broadcast = record(db, &format!("team-broadcast-seen:{agent}"))?.and_then(|value| value.as_i64()).unwrap_or(0);
    let (runs, older) = transcript_runs(db, agent, None)?;
    let conversation = transcript_messages(db, agent, &runs)?;
    let session = read_json(db, &format!("SELECT value FROM records WHERE key=(
        SELECT key FROM records WHERE key GLOB 'session:*' AND json_extract(value,'$.actor')={}
        ORDER BY CASE WHEN json_type(value,'$.created_at')='integer' THEN json_extract(value,'$.created_at')
            ELSE 0 END DESC, rowid LIMIT 1)", text_literal(agent)))?.pop();
    let session_id = session.as_ref().and_then(|session| session["id"].as_str()).map(str::to_owned);
    let mut last_run = Vec::new();
    if let Some(messages) = session.as_ref().and_then(|session| session["messages"].as_array()) {
        for message in messages {
            if message["role"].as_str() != Some("assistant") { continue; }
            for block in message["content"].as_array().into_iter().flatten() {
                match block["type"].as_str() {
                    Some("thinking") => last_run.push(json!({"kind":"thinking", "text":block["thinking"]})),
                    Some("toolCall") => last_run.push(json!({"kind":"tool", "name":block["name"],
                        "text":block["arguments"].to_string()})),
                    Some("text") => last_run.push(json!({"kind":"text", "text":block["text"]})),
                    _ => {}
                }
            }
        }
    }
    Ok(json!({"agent":agent, "session":session_id, "runs":runs, "older_cursor":older,
        "cursors":{"chat":state["chat_cursor"], "inbox":state["inbox_cursor"], "broadcast":broadcast},
        "conversation":conversation, "last_run":last_run}))
}

pub fn agent_transcript_monitor(db: &Database, agent: &str) -> Reply {
    require_member(db, agent)?;
    let team = crate::state::roster_team(db, true)?;
    let visibility = transcript_visibility(team, agent);
    let chat = read_json(db, &format!("SELECT json_object('count',count(*),'last',max(seq))
        FROM (SELECT seq FROM ledger_message WHERE {visibility} ORDER BY seq DESC LIMIT {TRANSCRIPT_CHAT_LIMIT})"))?
        .pop().ok_or_else(|| storage("missing transcript monitor count".to_owned()))?;
    let prefix = text_literal(&format!("agent-transcript:{agent}:"));
    let mut rows = read_json(db, &format!("WITH newest AS (
        SELECT key,json_extract(value,'$.dispatch') AS dispatch,json_extract(value,'$.sequence') AS sequence
        FROM records WHERE key >= {prefix} AND key < ({prefix} || char(127))
        ORDER BY dispatch DESC, sequence DESC LIMIT 24
    ), items AS (
        SELECT dispatch,sequence,entry.key AS position,entry.value->>'$.kind' AS kind,
            entry.value->>'$.name' AS name,
            CASE WHEN entry.value->>'$.kind' IN ('thinking','text') AND json_type(entry.value,'$.text')='text'
                THEN length(CAST(entry.value->>'$.text' AS BLOB)) END AS text_bytes,
            CASE WHEN entry.value->>'$.status' IN ('ok','error','skipped','queued') THEN entry.value->>'$.status' END AS status,
            CASE WHEN entry.value->>'$.kind'='tool_result' AND entry.value->>'$.status'='error'
                THEN coalesce(entry.value->>'$.code', CASE WHEN length(entry.value->>'$.text')<=24
                    THEN entry.value->>'$.text' END)
            END AS code
        FROM newest JOIN records USING(key),json_each(records.value,'$.entries') AS entry
        WHERE dispatch=(SELECT max(dispatch) FROM newest) AND entry.type='object'
            AND entry.value->>'$.kind' IN ('thinking','text','tool','tool_result')
        ORDER BY sequence DESC,position DESC LIMIT 24
    ) SELECT json_object('run',dispatch,'sequence',sequence,'kind',kind,'name',name,'status',status,'code',code,'text_bytes',text_bytes)
        FROM items ORDER BY sequence,position"))?;
    let run = rows.last().map(|row| row["run"].clone()).unwrap_or(Value::Null);
    for row in &mut rows {
        row.as_object_mut().expect("monitor entry object").remove("run");
        let valid_name = row["name"].as_str().is_some_and(|name| !name.is_empty() && name.len() <= 64 &&
            name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte)));
        let valid_code = matches!(row["code"].as_str(),
            Some("arguments" | "audit" | "control_stop" | "edit_mismatch" | "exec_denied" | "exec_failed" | "invalid_tool_arguments" |
                "not_found" | "not_text" | "output_limit" | "path" | "prompt_target_missing" | "runtime_busy" | "memory_limit" |
                "sandbox_unavailable" | "tool_failed" | "tool_permission" | "tool_timeout" | "bash_memory_limit" | "disk_pressure" | "unknown"));
        let entry = row.as_object_mut().expect("monitor entry object");
        if !valid_name { entry.remove("name"); }
        if !valid_code { entry.remove("code"); }
        if entry["text_bytes"].is_null() { entry.remove("text_bytes"); }
    }
    Ok(json!({"agent":agent,"conversation_count":chat["count"],"last_message":chat["last"],"run":run,"entries":rows}))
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
    if !scope["permissionValid"].as_bool().unwrap_or(true) {
        return (false, Some("permission_invalid"));
    }
    (true, None)
}

pub fn capability_reason(code: &str) -> &'static str {
    match code {
        "not_in_config" => "该 Agent 不在当前会话配置的成员表内",
        "read_only_service" => "当前服务以只读方式运行，成员设置不可写",
        "offline" => "该 Agent 没有可用 profile（离线或凭据缺失）",
        "permission_invalid" => "会话权限未明确配置或无效，成员设置不可写",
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
    let generation = read_json(db, "SELECT json(coalesce(json_extract(value,'$'),0)) FROM records
        WHERE key='control:run-generation'")?.pop().and_then(|value| value.as_i64()).unwrap_or(0);
    let stored = record(db, "conversation-permission")?;
    let mode = policy::Mode::from_record(stored.as_ref().and_then(Value::as_str)).map_err(storage)?;
    let permission_valid = stored.as_ref().and_then(Value::as_str)
        .and_then(policy::Mode::parse).is_some();
    Ok(json!({"actor":agent, "saved":saved, "activeProfile":record(db, "active-profile")?,
        "roleProfile":role_profile, "permission":stored, "permissionMode":mode.as_str(),
        "permissionValid":permission_valid, "membership":membership(db, session, agent)?,
        "memberSettings":member_settings.unwrap_or(Value::Null),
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
        json!({"actor":"A","membership":{"in_config":in_config},"permissionMode":mode,"permissionValid":true})
    }

    #[test]
    fn settings_capability_reports_a_stable_reason_for_every_false_case() {
        let configured = json!({"availability":"configured","tools":["read"]});
        let offline = json!({"availability":"offline","tools":[]});
        assert_eq!(settings_capability(&scope(true, policy::Mode::WorkspaceWrite.as_str()), &configured, true), (true, None));
        assert_eq!(settings_capability(&scope(false, policy::Mode::WorkspaceWrite.as_str()), &configured, true),
            (false, Some("not_in_config")));
        assert_eq!(settings_capability(&scope(true, policy::Mode::ReadOnly.as_str()), &configured, true),
            (true, None));
        let mut invalid = scope(true, policy::Mode::ReadOnly.as_str());
        invalid["permissionValid"] = json!(false);
        assert_eq!(settings_capability(&invalid, &configured, true),
            (false, Some("permission_invalid")));
        assert_eq!(settings_capability(&scope(true, policy::Mode::WorkspaceWrite.as_str()), &offline, true),
            (false, Some("offline")));
        assert_eq!(settings_capability(&scope(true, policy::Mode::WorkspaceWrite.as_str()), &configured, false),
            (false, Some("read_only_service")));
        for code in ["not_in_config", "read_only_service", "offline", "permission_invalid"] {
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
