#[allow(dead_code)]
mod writer {
    include!("../../sqlite-grant-transaction/src/sqlite.rs");
}

use super::{BEARER, Failure, SECRET, storage};
use crate::{config_presets, sqlite::Database};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet, ffi::CString, fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use writer::Value::{Integer, Text};
use teamharness_permission_policy as policy;

const TABLES: &str = "'records','ledger_counter','ledger_task','ledger_event','ledger_message',
    'ledger_review','ledger_grant','ledger_agent_state','ledger_agent_wait','ledger_roster',
    'stream','ledger_search','team_dispatch'";

pub fn record(config: &Path, online_presets: Option<&Value>, library: &BTreeSet<String>,
    body: &Value, default_workspace: Option<&Path>) -> Result<(Value, Option<PathBuf>, policy::Mode), Failure> {
    let bad_body = || ("conversation", "只接受会话名称、Agent 预设、workspace 与 permission_mode".into());
    if !body.as_object().is_some_and(|fields| fields.keys()
        .all(|key| matches!(key.as_str(), "title" | "agents" | "workspace" | "permission_mode")))
    {
        return Err(bad_body());
    }
    let permission_mode = match body.get("permission_mode") {
        None => policy::Mode::ReadOnly,
        Some(Value::String(mode)) if matches!(mode.as_str(), "read-only" | "workspace-write" | "full-access") =>
            policy::Mode::parse(mode).expect("explicit mode validated"),
        Some(_) => return Err(("invalid_config", "会话权限必须明确选择三档之一".into())),
    };
    let title = body["title"].as_str().unwrap_or_default().trim_matches(super::js_space);
    let title = BEARER.replace_all(title, "Bearer [REDACTED]");
    let title = SECRET.replace_all(&title, "[REDACTED]");
    if !(1..=80).contains(&title.encode_utf16().count()) {
        return Err(("conversation", "会话名称须为 1–80 个字符".into()));
    }
    let _presets = online_presets.map_or_else(|| config_presets(config), |value| Ok(value.clone()))?;
    let invalid_agent = || ("agent", "会话成员只能从 Agents 管理里已建的 Agent 中选择，且不得重复".into());
    let agents = body["agents"].as_array().filter(|agents| !agents.is_empty()).ok_or_else(invalid_agent)?;
    let mut selected = BTreeSet::new();
    for agent in agents {
        let name = agent.as_str().ok_or_else(invalid_agent)?;
        // 成员来源：只认 Agent 库；config 预设不再放行（与 Node 现役约束一致）。
        if !selected.insert(name) || !library.contains(name) {
            return Err(invalid_agent());
        }
    }
    let workspace = crate::workspace_bind::resolve(body.get("workspace"), default_workspace)?;
    let time = SystemTime::now().duration_since(UNIX_EPOCH).map_err(storage)?.as_millis();
    let mut bytes = [0u8; 16];
    crate::platform::random_bytes(&mut bytes).map_err(storage)?;
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    let number = u128::from_be_bytes(bytes);
    let id = format!("{:08x}-{:04x}-{:04x}-{:04x}-{:012x}",
        number >> 96, (number >> 80) & 0xffff, (number >> 64) & 0xffff,
        (number >> 48) & 0xffff, number & 0xffff_ffff_ffff);
    let workspace_value = workspace.as_ref()
        .map(|path| Value::String(path.display().to_string()))
        .unwrap_or(Value::Null);
    Ok((json!({"id": id, "title": title, "agents": agents, "created_at": time,
        "workspace": workspace_value}), workspace, permission_mode))
}

pub struct Staged {
    path: PathBuf,
    remove: bool,
}

impl Staged {
    fn new(path: PathBuf) -> Self {
        Self { path, remove: true }
    }

    pub fn keep(&mut self) {
        self.remove = false;
    }
}

impl Drop for Staged {
    fn drop(&mut self) {
        if self.remove {
            let _ = fs::remove_file(&self.path);
        }
    }
}

pub fn initialize(root: &Database, directory: &Path, record: &Value, workspace: Option<&Path>,
    permission_mode: policy::Mode, inject_failure: bool, operations: bool) -> Result<Staged, Failure> {
    match fs::create_dir(directory) {
        Ok(()) => crate::platform::sync_directory(directory.parent().expect("validated runtime root"))
            .map_err(storage)?,
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => return Err(storage(error)),
    }
    if fs::symlink_metadata(directory).map_err(storage)?.file_type().is_symlink() ||
        directory.canonicalize().map_err(storage)? != directory || !directory.is_dir() {
        return Err(storage("saved conversation directory path mismatch"));
    }
    let id = record["id"].as_str().expect("generated id");
    let stage_path = directory.join(format!(".{id}.building"));
    crate::platform::create_private(&stage_path).map_err(storage)?;
    let mut stage = Staged::new(stage_path);
    let schema = root.read(&format!("SELECT name,sql FROM sqlite_schema
        WHERE type IN ('table','index') AND tbl_name IN ({TABLES}) AND sql IS NOT NULL
        ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name")).map_err(storage)?;
    let required = TABLES.split(',').count();
    let present = root.read(&format!("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ({TABLES})"))
        .map_err(storage)?;
    if present.len() != required { return Err(storage("root schema cannot initialize a saved conversation")); }
    let db = writer::Database::open_existing(&stage.path).map_err(storage)?;
    // 与 Node `Store` 基线对齐：新建会话库在第一次写入前就切 WAL。
    // 只对新建库生效；已存在的 rollback 库不迁移（见 docs/rust-cutover-runbook.md §1.1）。
    let mode = db.pragma_text(c"PRAGMA journal_mode=WAL").map_err(storage)?;
    if mode != "wal" {
        return Err(storage(format!("saved conversation journal_mode={mode}, expected wal")));
    }
    let at = record["created_at"].as_i64().expect("generated timestamp");
    db.immediate(|| {
        for row in schema {
            let [Some(_), Some(sql)] = row.as_slice() else { return Err("invalid fixture schema".into()); };
            let sql = CString::new(sql.as_bytes()).map_err(|error| error.to_string())?;
            db.run(&sql, &[])?;
        }
        let insert = c"INSERT INTO records(key,value) VALUES (?,?)";
        db.run(insert, &[Text("conversation-permission"), Text(&json!(permission_mode.as_str()).to_string())])?;
        if !operations {
            db.run(insert, &[Text("fixture:r5-runtime-writer"), Text("true")])?;
            db.run(insert, &[Text("fixture:r5-runtime-conversation"), Text(&json!(id).to_string())])?;
            db.run(insert, &[Text("fixture:rust-r4-recovery-team"), Text("\"fixture\"")])?;
        }
        let agents = record["agents"].as_array().expect("validated selection");
        for agent in agents {
            let agent = agent.as_str().expect("validated agent");
            let teams: &[&str] = if operations { &["default"] } else { &["fixture", "default"] };
            for team in teams {
                db.run(c"INSERT INTO ledger_roster(team_id,agent,active,joined_at) VALUES (?,?,1,?)",
                    &[Text(team), Text(agent), Integer(at)])?;
            }
        }
        // P9：新会话在创建时就绑定工作区。配置先落库，宿主启动时只认这条记录里的路径，
        // 并据此初始化 `.teamharness/`、为成员落空提示词。空映射由宿主补齐。
        if let Some(workspace) = workspace {
            let mut names = BTreeSet::new();
            for agent in agents {
                names.insert(agent.as_str().expect("validated agent"));
            }
            let config = json!({"agents": names, "workspace_prompt": {},
                "workspace": workspace.to_string_lossy()});
            db.run(insert, &[Text(&format!("conversation-config:{id}")), Text(&config.to_string())])?;
        }
        if inject_failure {
            db.run(insert, &[Text("fixture:r5-runtime-writer"), Text("false")])?;
        }
        Ok(())
    }).map_err(storage)?;
    drop(db);
    fs::OpenOptions::new().write(true).open(&stage.path).and_then(|file| file.sync_all()).map_err(storage)?;
    let final_path = directory.join(format!("{id}.sqlite"));
    fs::hard_link(&stage.path, &final_path).map_err(storage)?;
    let staged = Staged::new(final_path);
    fs::remove_file(&stage.path).map_err(storage)?;
    stage.keep();
    crate::platform::sync_directory(directory).map_err(storage)?;
    Ok(staged)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversation_create_accepts_explicit_permission_mode_and_defaults_to_read_only() {
        let library: BTreeSet<String> = ["A".to_owned()].into_iter().collect();
        let base = json!({"title":"新会话","agents":["A"]});
        let (created, workspace, mode) = record(Path::new("unused.json"), Some(&json!([])), &library, &base, None)
            .expect("default permission accepted");
        assert_eq!(created["title"], "新会话");
        assert!(workspace.is_none());
        assert_eq!(mode, policy::Mode::ReadOnly);
        let mut explicit = base.clone();
        explicit["permission_mode"] = json!("full-access");
        assert_eq!(record(Path::new("unused.json"), Some(&json!([])), &library, &explicit, None)
            .expect("explicit permission accepted").2, policy::Mode::FullAccess);
        for invalid in [json!("danger-full-access"), json!("legacy"), json!(1), json!(null)] {
            let mut body = base.clone();
            body["permission_mode"] = invalid;
            let error = record(Path::new("unused.json"), Some(&json!([])), &library, &body, None)
                .expect_err("invalid mode must be rejected");
            assert_eq!(error.0, "invalid_config");
        }
        let mut unknown = base;
        unknown["extra"] = json!(true);
        assert_eq!(record(Path::new("unused.json"), Some(&json!([])), &library, &unknown, None)
            .expect_err("unknown field rejected").0, "conversation");
    }
}
