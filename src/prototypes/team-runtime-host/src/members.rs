//! 有效成员判定与会话对账。
//!
//! 上游删了，下游必须消失：成员满足任一条件才算有效——
//! a) 在 config 的 `agent_presets` 里；
//! b) 在 Agent 库里存在该 id 的任意版本（根目录 catalog 的 `agent-library:<id>:<version>`）。
//!
//! 会话层不再读取 `agent-role:<agent>` 版本绑定：旧记录保留作历史，但不参与成员判定、
//! 模型解析或提示词解析（版本属于 harness 层 / Agent 库）。
//! a/b 都不满足的成员在会话打开与派发前被移除，同时写一条 `system` 流。
//! 旧配置完全没有 `agent_presets` 时沿用冻结的 A/B/C 夹具口径，不把历史夹具全部判废。

use crate::{Host, now, session_config, sqlite::{Database, Value::{Integer, Text}}};
use serde_json::{Value, json};
use std::{collections::BTreeSet, env, fs, path::PathBuf};
use teamharness_sqlite_new_task::Transaction;

const CONFIG_ENV: &str = "TEAMHARNESS_CANDIDATE_PROVIDER_CONFIG";
const LEGACY_PRESETS: [&str; 3] = ["A", "B", "C"];

pub struct Catalog {
    presets: BTreeSet<String>,
    library: BTreeSet<String>,
}

fn config_path(host: &Host<'_>) -> Option<PathBuf> {
    host.approved_config.map(PathBuf::from).or_else(|| env::var_os(CONFIG_ENV).map(PathBuf::from))
        .or_else(|| {
            let directory = host.fixture.parent()?;
            let root = if directory.extension().is_some_and(|extension| extension == "conversations") {
                directory.parent()?
            } else {
                directory
            };
            Some(root.join("fixture-config.json"))
        })
}

fn catalog_path(host: &Host<'_>) -> PathBuf {
    let Some(parent) = host.fixture.parent() else { return host.fixture.to_path_buf() };
    let Some(name) = parent.file_name().and_then(|name| name.to_str()) else {
        return host.fixture.to_path_buf();
    };
    // 保存会话路径形如 `<root>.conversations/<id>.sqlite`；catalog 是去掉 `.conversations` 的根库文件。
    if let Some(root) = name.strip_suffix(".conversations") {
        parent.parent().map_or_else(|| host.fixture.to_path_buf(), |directory| directory.join(root))
    } else {
        host.fixture.to_path_buf()
    }
}

/// 在 catalog（根库）上读 Agent 库；默认会话的 catalog 就是当前库。
fn with_catalog<T>(host: &Host<'_>, action: impl FnOnce(&Database) -> Result<T, String>) -> Result<T, String> {
    let path = catalog_path(host);
    if path == host.fixture {
        action(&host.db)
    } else {
        let db = Database::open_existing(&path)?;
        action(&db)
    }
}

fn preset_names(host: &Host<'_>) -> Result<BTreeSet<String>, String> {
    let Some(path) = config_path(host) else { return Ok(BTreeSet::new()) };
    let Ok(raw) = fs::read(&path) else { return Ok(BTreeSet::new()) };
    let Ok(document) = serde_json::from_slice::<Value>(&raw) else { return Ok(BTreeSet::new()) };
    Ok(document.get("agent_presets").and_then(Value::as_object)
        .map(|presets| presets.keys().cloned().collect()).unwrap_or_default())
}

fn library_names(host: &Host<'_>) -> Result<BTreeSet<String>, String> {
    with_catalog(host, |db| {
        let raw = db.text(c"SELECT json_group_array(json(value)) FROM
            (SELECT value FROM records WHERE substr(key,1,14)='agent-library:')", &[])?;
        let values: Vec<Value> = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
        Ok(values.iter().filter_map(|value| value["id"].as_str().map(str::to_owned)).collect())
    })
}

/// 该成员在 Agent 库里的最新版本（按数值版本号取最大）。会话层不再读取 `agent-role`，
/// 个人提示词与模型一律以这条记录为准。catalog 里没有该 id 时返回 `None`。
pub fn latest_library(host: &Host<'_>, agent: &str) -> Result<Option<Value>, String> {
    with_catalog(host, |db| {
        let raw = db.text(c"SELECT json_group_array(json(value)) FROM
            (SELECT value FROM records WHERE substr(key,1,14)='agent-library:')", &[])?;
        let values: Vec<Value> = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
        Ok(values.into_iter().filter(|value| value["id"].as_str() == Some(agent))
            .max_by_key(|value| value["version"].as_i64().unwrap_or(0)))
    })
}

impl Catalog {
    pub fn load(host: &Host<'_>) -> Result<Self, String> {
        Ok(Self { presets: preset_names(host)?, library: library_names(host)? })
    }

    pub fn valid(&self, _host: &Host<'_>, agent: &str) -> Result<bool, String> {
        Ok(self.presets.contains(agent)
            || (self.presets.is_empty() && LEGACY_PRESETS.contains(&agent))
            || self.library.contains(agent))
    }

    fn candidates(&self, host: &Host<'_>) -> Result<BTreeSet<String>, String> {
        let mut candidates = self.presets.clone();
        if candidates.is_empty() {
            candidates.extend(LEGACY_PRESETS.iter().map(|agent| (*agent).to_owned()));
        }
        candidates.extend(self.library.iter().cloned());
        candidates.extend(session_config::roster(&host.db, host.team())?);
        Ok(candidates)
    }
}

/// 精确匹配优先；匹配不到再大小写不敏感匹配，且只接受唯一结果。
/// 返回规范名（例如输入 `fuhua` 返回库里的 `Fuhua`）。
pub fn resolve(host: &Host<'_>, requested: &str) -> Result<String, String> {
    let candidates = Catalog::load(host)?.candidates(host)?;
    if candidates.contains(requested) {
        return Ok(requested.to_owned());
    }
    let matches: Vec<String> = candidates.iter()
        .filter(|candidate| candidate.eq_ignore_ascii_case(requested)).cloned().collect();
    match matches.as_slice() {
        [] => Ok(requested.to_owned()),
        [canonical] => Ok(canonical.clone()),
        _ => Err(format!("agent: Agent 名称大小写不唯一: {requested}")),
    }
}

/// 移除无效成员，写 `system` 流；成员被清空时保留空会话并留提示，不删会话。
pub fn reconcile(host: &Host<'_>) -> Result<Vec<String>, String> {
    let config = session_config::load(&host.db, host.session())?;
    let active = session_config::roster(&host.db, host.team())?;
    let catalog = Catalog::load(host)?;
    let mut candidates: BTreeSet<String> = active.iter().cloned().collect();
    if let Some(config) = &config {
        candidates.extend(config.agents.iter().cloned());
    }
    let mut invalid = Vec::new();
    for agent in candidates {
        if !catalog.valid(host, &agent)? {
            invalid.push(agent);
        }
    }
    if invalid.is_empty() {
        return Ok(invalid);
    }
    let mut config = config;
    let at = now();
    host.db.immediate(|| {
        let transaction = Transaction {db: &host.db, team: host.team(), at};
        for agent in &invalid {
            host.db.run(c"UPDATE ledger_roster SET active=0 WHERE team_id=? AND agent=? AND active=1",
                &[Text(host.team()), Text(agent)])?;
            host.db.run(c"UPDATE ledger_agent_state SET state='idle',updated_at=?
                WHERE team_id=? AND agent=? AND state IN ('waiting','running')",
                &[Integer(at), Text(host.team()), Text(agent)])?;
            host.db.run(c"DELETE FROM ledger_agent_wait WHERE team_id=? AND agent=?",
                &[Text(host.team()), Text(agent)])?;
            host.db.run(c"UPDATE team_dispatch SET status='discarded'
                WHERE agent=? AND status IN ('pending','claimed')", &[Text(agent)])?;
            let summary = format!("成员 {agent} 已不在 Agent 配置中，已从本会话移除");
            let index = format!("system\n{agent}\nremoved\n{summary}");
            transaction.stream("system", agent, "", "invalid_member", &summary, &index,
                json!({"agent":agent,"reason":"not_in_presets_or_library"}))?;
        }
        let remaining = if let Some(config) = config.as_mut() {
            config.workspace_prompt.retain(|agent, _| !invalid.contains(agent));
            config.agents.retain(|agent| !invalid.contains(agent));
            session_config::write(&host.db, host.session(), config)?;
            config.agents.len()
        } else {
            active.iter().filter(|agent| !invalid.contains(agent)).count()
        };
        if remaining == 0 {
            let summary = "本会话暂无成员，请用 /add_agent 添加";
            transaction.stream("system", "session", "", "empty_roster", summary,
                &format!("system\nempty\n{summary}"), json!({"reason":"empty_roster"}))?;
        }
        Ok(())
    })?;
    Ok(invalid)
}
