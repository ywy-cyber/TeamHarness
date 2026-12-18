//! 会话权限的宿主适配层：档位读写、事务化切档与工具授予都委托 `teamharness-permission-policy`。
//! 这里只保存宿主需要的事务与配置解析，不复制档位枚举或工具过滤规则。

use crate::sqlite::{Database, Value::{Integer, Text}};
use crate::{Host, GENERATION};
use serde_json::{Value, json};
use std::{env, fs, path::{Path, PathBuf}};
use teamharness_permission_policy as policy;
use teamharness_permission_policy::Mode;

pub const CONFIG_ENV: &str = "TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG";

fn invalid_error() -> String {
    format!("permission: {}", policy::invalid_patch())
}

pub fn mode(db: &Database) -> Result<Mode, String> {
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key='conversation-permission'),'')", &[])?;
    Mode::from_record((!raw.is_empty()).then_some(raw.as_str()))
}

pub const DEFAULT_CONCURRENCY: i64 = 3;

pub fn concurrency(db: &Database) -> Result<i64, String> {
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key='conversation-concurrency'),'')", &[])?;
    let value = serde_json::from_str::<Value>(&raw).ok().and_then(|value| value.as_i64())
        .filter(|value| (1..=8).contains(value))
        .unwrap_or(DEFAULT_CONCURRENCY);
    Ok(value)
}

/// 并发上限修改：只接受 `{"concurrency": 1..8}`；不推进代次、不打断正在运行的成员。
pub fn set_concurrency(db: &Database, expected: i64, patch: &Value) -> Result<i64, String> {
    let fields = patch.as_object().filter(|fields| fields.len() == 1)
        .ok_or("permission: 只接受 mode 或 concurrency")?;
    let value = fields.get("concurrency").and_then(Value::as_i64)
        .filter(|value| (1..=8).contains(value))
        .ok_or("permission: 并发上限须为 1–8 的整数")?;
    db.immediate(|| {
        if db.integer(GENERATION, &[])?.unwrap_or(0) != expected {
            return Err("control_stop".into());
        }
        db.run(c"INSERT INTO records(key,value) VALUES('conversation-concurrency',?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value", &[Text(&value.to_string())])?;
        if db.integer(c"SELECT changes()", &[])? != Some(1) {
            return Err("conversation concurrency write affected zero rows".into());
        }
        Ok(value)
    })
}

/// 当前档位对应的实际执行档：`full-access` 未过操作员闸门时回落到 `workspace-write`。
pub fn effective(host: &Host<'_>) -> Result<Mode, String> {
    Ok(host.gate.effective(mode(&host.db)?))
}

/// 切档：任意档到任意档，同一事务内推进代次、废止旧派发、打断运行中会话并清除等待。
/// 返回新代次；档位未变化时返回 `None` 且不推进代次。
///
/// `full-access` 先过操作员闸门：宿主未被显式启用时切档直接拒绝，存储值不动。
pub fn restrict(db: &Database, team: &str, expected: i64, at: i64, patch: &Value, gate: policy::Gate)
    -> Result<Option<i64>, String>
{
    let target = policy::parse_patch(patch).map_err(|_| invalid_error())?;
    gate.require(target).map_err(|message| format!("permission: {message}"))?;
    db.immediate(|| {
        // 用「库里显式记录的档位」判断是否真的没变：未记录时 mode() 会回落到缺省档，
        // 那样把它修复成缺省档会被误判为无变化，会话永远停留在「权限无效」。
        let stored = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key='conversation-permission'),'')", &[])?;
        let existing = (!stored.trim().is_empty())
            .then(|| policy::Mode::from_record(Some(&stored)).ok())
            .flatten();
        if existing == Some(target) {
            return Ok(None);
        }
        let current = gate.effective(existing.unwrap_or(policy::DEFAULT_MODE));
        if current == gate.effective(target) {
            // 实际执行档没有变化（典型是未设置时补写缺省档）：只落显式记录，
            // 不推进代次、不打断在途，避免无意义的运行中断。
            db.run(c"INSERT INTO records(key,value) VALUES('conversation-permission',?)
                ON CONFLICT(key) DO UPDATE SET value=excluded.value", &[Text(&target.encode())])?;
            if db.integer(c"SELECT changes()", &[])? != Some(1) {
                return Err("conversation permission write affected zero rows".into());
            }
            return Ok(None);
        }
        if db.integer(GENERATION, &[])?.unwrap_or(0) != expected {
            return Err("control_stop".into());
        }
        let generation = expected.checked_add(1)
            .filter(|value| *value <= 9_007_199_254_740_991).ok_or("generation overflow")?;
        db.run(c"INSERT INTO records(key,value) VALUES('control:run-generation',?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value", &[Text(&generation.to_string())])?;
        db.run(c"UPDATE team_dispatch SET status='discarded'
            WHERE generation < ? AND status IN ('pending','claimed')", &[Integer(generation)])?;
        db.run(c"UPDATE records SET value=json_set(value,'$.status','interrupted','$.error',
                CASE WHEN coalesce(json_extract(value,'$.error'),'')='' THEN '用户切换会话权限档位'
                    ELSE json_extract(value,'$.error')||char(10)||'用户切换会话权限档位' END)
            WHERE substr(key,1,8)='session:'
              AND json_extract(value,'$.status') IN ('running','pause_requested','cancel_requested')", &[])?;
        db.run(c"DELETE FROM ledger_agent_wait WHERE team_id IN (?,'default') AND EXISTS
            (SELECT 1 FROM ledger_roster r WHERE r.team_id=ledger_agent_wait.team_id
             AND r.agent=ledger_agent_wait.agent AND r.active=1)", &[Text(team)])?;
        db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=? WHERE team_id IN (?,'default')
            AND state IN ('waiting','running') AND EXISTS (SELECT 1 FROM ledger_roster r WHERE r.team_id=ledger_agent_state.team_id
            AND r.agent=ledger_agent_state.agent AND r.active=1)", &[Integer(at), Text(team)])?;
        db.run(c"INSERT INTO records(key,value) VALUES('conversation-permission',?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value", &[Text(&target.encode())])?;
        if db.integer(c"SELECT changes()", &[])? != Some(1) {
            return Err("conversation permission write affected zero rows".into());
        }
        Ok(Some(generation))
    })
}

fn configured_path(host: &Host<'_>) -> Option<PathBuf> {
    host.approved_config.map(Path::to_path_buf).or_else(|| env::var_os(CONFIG_ENV).map(PathBuf::from))
}

fn configured_document(host: &Host<'_>) -> Result<Option<Value>, String> {
    let Some(path) = configured_path(host) else { return Ok(None) };
    let raw = fs::read(&path).map_err(|_| "tool_permission")?;
    serde_json::from_slice(&raw).map(Some).map_err(|_| "tool_permission".into())
}

fn stored_active(host: &Host<'_>) -> Result<Option<String>, String> {
    let raw = host.db.text(c"SELECT coalesce((SELECT value FROM records WHERE key='active-profile'),'')", &[])?;
    Ok(serde_json::from_str::<Value>(&raw).ok().and_then(|value| value.as_str().map(str::to_owned)))
}

/// 成员的 profile 工具上限。配置缺失时读夹具策略。
/// 会话层不再读取 `agent-role`：成员 profile 取 Agent 库里该 id 的最新版本（版本属于 harness 层）。
pub fn profile_tools(host: &Host<'_>, agent: &str) -> Result<Vec<String>, String> {
    if configured_document(host)?.is_some() {
        if let Some(record) = crate::members::latest_library(host, agent)? {
            // 模型供应商不绑定工具集；Agent 版本未指定可选工具时默认全部装载。
            return Ok(policy::agent_default_tools(Some(&record)));
        }
    }
    if let Some(document) = configured_document(host)? {
        let role_profile = crate::members::latest_library(host, agent)?
            .and_then(|record| record["profile"].as_str().map(str::to_owned));
        let active = stored_active(host)?;
        // 根会话取 active-profile；保存会话取 agent_presets[agent]，与 run-preflight 一致。
        let tools = role_profile
            .and_then(|profile| policy::profile_tools_from_config(&document, None, Some(&profile)))
            .or_else(|| if host.approved_root {
                policy::profile_tools_from_config(&document, None, active.as_deref())
            } else {
                policy::profile_tools_from_config(&document, Some(agent), active.as_deref())
            })
            .ok_or_else(|| "tool_permission".to_owned())?;
        return Ok(tools);
    }
    let raw = host.db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')",
        &[Text(&format!("fixture:rust-r4-tool-policy:{agent}"))])?;
    if raw.is_empty() {
        return Ok(Vec::new());
    }
    let value: Value = serde_json::from_str(&raw).map_err(|_| "tool_permission")?;
    Ok(value["tools"].as_array().map(|tools| tools.iter().filter_map(Value::as_str)
        .map(str::to_owned).collect()).unwrap_or_default())
}

pub fn member_tools(db: &Database, agent: &str) -> Result<Option<Vec<String>>, String> {
    let raw = db.text(c"SELECT coalesce((SELECT value FROM records WHERE key=?),'')",
        &[Text(&format!("agent-settings:{agent}"))])?;
    if raw.is_empty() {
        return Ok(None);
    }
    let value: Value = serde_json::from_str(&raw).map_err(|_| "tool_permission")?;
    Ok(value.get("tools").and_then(Value::as_array)
        .map(|tools| tools.iter().filter_map(Value::as_str).map(str::to_owned).collect()))
}

/// 当前档位下该成员实际被授予的工具（供宿主闸门与 worker 工具清单共用）。
pub fn grants(host: &Host<'_>, agent: &str) -> Result<Vec<String>, String> {
    let profile = profile_tools(host, agent)?;
    let member = member_tools(&host.db, agent)?;
    // 会话权限只在工具调用时拦截，不在这里删减模型可见的工具清单。
    let mode = effective(host)?;
    Ok(policy::offered_tools(&profile, member.as_deref()).into_iter()
        .filter(|tool| tool != "bash" || policy::allows(mode, tool)).collect())
}

pub fn roster(db: &Database, team: &str) -> Result<Vec<String>, String> {
    let raw = db.text(c"SELECT json_group_array(agent) FROM (SELECT agent FROM ledger_roster
        WHERE team_id=? AND active=1 ORDER BY agent)", &[Text(team)])?;
    serde_json::from_str(&raw).map_err(|_| "tool_permission".into())
}

fn conversation_profile_tools(host: &Host<'_>) -> Result<Vec<String>, String> {
    let mut union: Vec<String> = Vec::new();
    for agent in roster(&host.db, host.team())? {
        for tool in profile_tools(host, &agent)? {
            if !union.contains(&tool) { union.push(tool); }
        }
    }
    Ok(union)
}

/// 会话级响应：三档真枚举、当前档、缺省档、操作员闸门、未实现的 approval policy。
///
/// 同时暴露 `stored_mode`（库里存的值）与 `mode_clamped`（是否因闸门关闭回落），
/// 两个字段**恒存在**，否则"库里 full-access、闸门关了、实际 workspace-write"不可观测。
pub fn conversation_state(host: &Host<'_>) -> Result<Value, String> {
    let profile = conversation_profile_tools(host)?;
    let active = effective(host)?;
    let stored = mode(&host.db)?;
    let mut payload = policy::modes_payload(active, host.gate, &profile, None);
    payload["stored_mode"] = json!(stored.as_str());
    payload["mode_clamped"] = json!(stored != active);
    payload["concurrency"] = json!(concurrency(&host.db)?);
    payload["concurrency_range"] = json!([1, 8]);
    Ok(payload)
}

/// 逐成员的实际授予工具集，供阻断核对与验收。
pub fn state(host: &Host<'_>) -> Result<Value, String> {
    let profile = conversation_profile_tools(host)?;
    let active = effective(host)?;
    let stored = mode(&host.db)?;
    let mut agents = Vec::new();
    for agent in roster(&host.db, host.team())? {
        let tools = profile_tools(host, &agent)?;
        let member = member_tools(&host.db, &agent)?;
        agents.push(json!({
            "agent": agent,
            "profile_tools": tools,
            "tools": policy::offered_tools(&tools, member.as_deref()),
            "denied_tools": policy::denials(active, &tools, member.as_deref()),
        }));
    }
    let mut payload = policy::modes_payload(active, host.gate, &profile, None);
    payload["stored_mode"] = json!(stored.as_str());
    payload["mode_clamped"] = json!(stored != active);
    payload["agents"] = json!(agents);
    payload["concurrency"] = json!(concurrency(&host.db)?);
    payload["concurrency_range"] = json!([1, 8]);
    Ok(payload)
}
