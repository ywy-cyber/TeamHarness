#[allow(dead_code)]
mod writer {
    include!("../../sqlite-new-task/src/sqlite.rs");
}

use super::{BEARER, Failure, SECRET, storage};
use crate::sqlite::Database;
use serde_json::{Value, json};
use std::{
    collections::BTreeSet, ffi::CString, fs,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
use writer::Value::{Integer, Text};
use teamharness_permission_policy as policy;

const TABLES: &str = "'records','ledger_counter','ledger_message',
    'ledger_agent_state','ledger_agent_wait','ledger_roster',
    'stream','ledger_search','team_dispatch'";

pub fn record(library: &BTreeSet<String>, body: &Value,
    default_workspace: Option<&Path>, gate: policy::Gate) -> Result<(Value, Option<PathBuf>, policy::Mode), Failure> {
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
    gate.require(permission_mode).map_err(|message| ("permission", message))?;
    let title = body["title"].as_str().unwrap_or_default().trim_matches(super::js_space);
    let title = BEARER.replace_all(title, "Bearer [REDACTED]");
    let title = SECRET.replace_all(&title, "[REDACTED]");
    if !(1..=80).contains(&title.encode_utf16().count()) {
        return Err(("conversation", "会话名称须为 1–80 个字符".into()));
    }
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

fn clear_staging_sidecars(path: &Path) -> std::io::Result<()> {
    for suffix in ["-wal", "-shm"] {
        let mut sidecar = path.as_os_str().to_os_string();
        sidecar.push(suffix);
        match fs::symlink_metadata(&sidecar) {
            Ok(metadata) if !metadata.is_file() || (suffix == "-wal" && metadata.len() != 0) => {
                return Err(std::io::Error::other("staged database has an unexpected SQLite sidecar"));
            }
            Ok(_) => fs::remove_file(&sidecar)?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
    }
    Ok(())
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
    // 只对新建库生效；已存在的 rollback 库不迁移。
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
    if db.integer(c"PRAGMA wal_checkpoint(TRUNCATE)", &[]).map_err(storage)? != Some(0) {
        return Err(storage("could not checkpoint staged conversation"));
    }
    drop(db);
    clear_staging_sidecars(&stage.path).map_err(storage)?;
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

    fn test_directory() -> PathBuf {
        let mut bytes = [0u8; 16];
        crate::platform::random_bytes(&mut bytes).unwrap();
        let directory = std::env::temp_dir().canonicalize().unwrap()
            .join(format!("teamharness-staging-{:032x}", u128::from_be_bytes(bytes)));
        fs::create_dir(&directory).unwrap();
        directory
    }

    #[test]
    fn staging_cleanup_preserves_a_nonempty_wal() {
        let directory = test_directory();
        let stage = directory.join(".session.building");
        let wal = directory.join(".session.building-wal");
        let shm = directory.join(".session.building-shm");
        fs::write(&wal, b"uncheckpointed").unwrap();
        fs::write(&shm, b"index").unwrap();
        assert!(clear_staging_sidecars(&stage).is_err());
        assert_eq!(fs::read(&wal).unwrap(), b"uncheckpointed");
        assert!(shm.exists());
        fs::write(&wal, []).unwrap();
        clear_staging_sidecars(&stage).unwrap();
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 0);
        fs::remove_dir(directory).unwrap();
    }

    #[test]
    fn published_conversation_is_readable_without_staging_sidecars() {
        let directory = test_directory();
        let root_path = directory.join("root.sqlite");
        crate::platform::create_private(&root_path).unwrap();
        let root_writer = writer::Database::open_existing(&root_path).unwrap();
        for table in TABLES.replace(['\'', '\n', ' '], "").split(',') {
            let columns = match table {
                "records" => "key TEXT PRIMARY KEY,value TEXT",
                "ledger_roster" => "team_id TEXT,agent TEXT,active INTEGER,joined_at INTEGER",
                _ => "id INTEGER",
            };
            root_writer.run(&CString::new(format!("CREATE TABLE {table} ({columns})")).unwrap(), &[]).unwrap();
        }
        drop(root_writer);
        let root = Database::open_snapshot(&root_path).unwrap();
        let conversations = directory.join("conversations");
        let record = json!({"id":"00000000-0000-4000-8000-000000000001","agents":["A"],"created_at":1});
        let staged = initialize(&root, &conversations, &record, None, policy::Mode::ReadOnly, false, true).unwrap();
        assert_eq!(fs::read_dir(&conversations).unwrap().count(), 1);
        {
            let published = Database::open_snapshot(&staged.path).unwrap();
            assert_eq!(published.read("SELECT team_id,agent FROM ledger_roster").unwrap(),
                vec![vec![Some("default".into()), Some("A".into())]]);
        }
        drop(staged);
        drop(root);
        fs::remove_dir_all(directory).unwrap();
    }

    #[test]
    fn conversation_create_accepts_explicit_permission_mode_and_defaults_to_read_only() {
        let library: BTreeSet<String> = ["A".to_owned()].into_iter().collect();
        let base = json!({"title":"新会话","agents":["A"]});
        let (created, workspace, mode) = record(&library, &base, None, policy::Gate::CLOSED)
            .expect("default permission accepted");
        assert_eq!(created["title"], "新会话");
        assert!(workspace.is_none());
        assert_eq!(mode, policy::Mode::ReadOnly);
        let mut explicit = base.clone();
        explicit["permission_mode"] = json!("full-access");
        let denied = record(&library, &explicit, None, policy::Gate::CLOSED).unwrap_err();
        assert_eq!(denied.0, "permission");
        assert!(denied.1.contains("operator_not_enabled"));
        assert_eq!(record(&library, &explicit, None, policy::Gate::open(true))
            .expect("explicit permission accepted").2, policy::Mode::FullAccess);
        for invalid in [json!("danger-full-access"), json!("legacy"), json!(1), json!(null)] {
            let mut body = base.clone();
            body["permission_mode"] = invalid;
            let error = record(&library, &body, None, policy::Gate::open(true))
                .expect_err("invalid mode must be rejected");
            assert_eq!(error.0, "invalid_config");
        }
        let mut unknown = base;
        unknown["extra"] = json!(true);
        assert_eq!(record(&library, &unknown, None, policy::Gate::CLOSED)
            .expect_err("unknown field rejected").0, "conversation");
    }
}
