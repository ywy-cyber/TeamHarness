//! P7 审计流：`write`/`edit`/`bash`/提示词改写/自我反省的每一次实际尝试都落一条记录
//! （含被拒绝的尝试），落在会话库里可查询的 `audit_event` 表。
//!
//! 唯一写入点在本模块；读入口是宿主 control op `audit_log`（HTTP 侧
//! `GET /api/v2/conversations/:id/audit` 只是它的薄投影）。审计与副作用同源：先取档位
//! 与目标，再按结果写 `allowed`/`denied`，因此不存在"改了文件却没有审计行"的路径。

use crate::{now, sqlite::{Database, Value::{Integer, Text}}};
use serde_json::{Value, json};
use teamharness_permission_policy as policy;

/// 单页上限（读入口与 control op 共用）。
pub const MAX_LIMIT: u64 = 500;
/// 允许的判定值；写库前校验，不接受第三种。
pub const DECISIONS: [&str; 2] = ["allowed", "denied"];

/// 建表是幂等的；宿主启动时调用一次，写入点再兜底一次。
pub fn ensure_schema(db: &Database) -> Result<(), String> {
    db.run(c"CREATE TABLE IF NOT EXISTS audit_event(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session TEXT NOT NULL,
        agent TEXT NOT NULL,
        mode TEXT NOT NULL,
        tool TEXT NOT NULL,
        target TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        ts INTEGER NOT NULL)", &[])?;
    db.run(c"CREATE INDEX IF NOT EXISTS audit_event_session ON audit_event(session, id)", &[])
}

fn table_exists(db: &Database) -> Result<bool, String> {
    Ok(db.integer(c"SELECT 1 FROM sqlite_master WHERE type='table' AND name='audit_event'", &[])?.is_some())
}

pub struct Event<'a> {
    pub session: &'a str,
    pub agent: &'a str,
    pub mode: policy::Mode,
    pub tool: &'a str,
    pub target: &'a str,
    pub bytes: i64,
    pub decision: &'a str,
    pub reason: &'a str,
}

/// 写一条审计；返回审计行 id。字段全部来自调用点，不接受调用方拼 SQL。
pub fn record(db: &Database, event: &Event<'_>) -> Result<i64, String> {
    if !DECISIONS.contains(&event.decision) {
        return Err("audit: invalid decision".into());
    }
    if event.tool.is_empty() || event.session.is_empty() {
        return Err("audit: invalid event identity".into());
    }
    if event.bytes < 0 {
        return Err("audit: invalid byte count".into());
    }
    ensure_schema(db)?;
    let bytes = event.bytes;
    db.run(c"INSERT INTO audit_event(session,agent,mode,tool,target,bytes,decision,reason,ts)
        VALUES (?,?,?,?,?,?,?,?,?)", &[Text(event.session), Text(event.agent),
        Text(event.mode.as_str()), Text(event.tool), Text(event.target), Integer(bytes),
        Text(event.decision), Text(event.reason), Integer(now())])?;
    db.integer(c"SELECT last_insert_rowid()", &[])?.ok_or_else(|| "audit: missing rowid".to_owned())
}

/// 读入口：`after` 为上一次的 `next_cursor`，`limit` 为 1..=MAX_LIMIT。
pub fn list(db: &Database, session: &str, after: i64, limit: u64) -> Result<Value, String> {
    let after = after.max(0);
    let limit = limit.clamp(1, MAX_LIMIT);
    if !table_exists(db)? {
        return Ok(json!({"session":session,"events":[],"next_cursor":after}));
    }
    let raw = db.text(c"SELECT coalesce((SELECT json_group_array(json_object(
            'id',id,'session',session,'agent',agent,'mode',mode,'tool',tool,'target',target,
            'bytes',bytes,'decision',decision,'reason',reason,'ts',ts))
        FROM (SELECT * FROM audit_event WHERE session=? AND id>? ORDER BY id LIMIT ?)),'[]')",
        &[Text(session), Integer(after), Integer(limit as i64)])?;
    let events: Vec<Value> = serde_json::from_str(&raw).map_err(|error| error.to_string())?;
    let cursor = events.last().and_then(|event| event["id"].as_i64()).unwrap_or(after);
    Ok(json!({"session":session,"events":events,"next_cursor":cursor}))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf, sync::atomic::{AtomicU64, Ordering}};

    struct Fixture(PathBuf);

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = fs::remove_file(&self.0); }
    }

    fn fixture() -> (Fixture, Database) {
        static NEXT_FIXTURE: AtomicU64 = AtomicU64::new(0);
        let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH)
            .expect("wall clock after epoch").as_nanos();
        let sequence = NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!("teamharness-audit-{}-{nanos}-{sequence}.sqlite", std::process::id()));
        fs::OpenOptions::new().write(true).create_new(true).open(&path).unwrap();
        let fixture = Fixture(path);
        let db = Database::open_existing(&fixture.0).unwrap();
        (fixture, db)
    }

    fn event() -> Event<'static> {
        Event { session: "default", agent: "A", mode: policy::Mode::WorkspaceWrite, tool: "write",
            target: "notes.txt", bytes: 3, decision: "allowed", reason: "" }
    }

    #[test]
    fn records_every_decision_with_complete_fields() {
        let (_fixture, db) = fixture();
        let mut denied = event();
        denied.decision = "denied";
        denied.reason = "tool_permission";
        let first = record(&db, &event()).unwrap();
        let second = record(&db, &denied).unwrap();
        assert!(second > first);
        let page = list(&db, "default", 0, 10).unwrap();
        let events = page["events"].as_array().unwrap();
        assert_eq!(events.len(), 2);
        for key in ["id", "session", "agent", "mode", "tool", "target", "bytes", "decision", "reason", "ts"] {
            assert!(events[0].get(key).is_some(), "missing {key}");
        }
        assert_eq!(events[1]["decision"], "denied");
        assert_eq!(events[1]["reason"], "tool_permission");
        assert_eq!(page["next_cursor"], second);
        // 分页按 id 递增，不重不漏。
        let next = list(&db, "default", first, 10).unwrap();
        assert_eq!(next["events"].as_array().unwrap().len(), 1);
        assert_eq!(list(&db, "other", 0, 10).unwrap()["events"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn rejects_unknown_decisions_and_missing_tables_read_empty() {
        let (_fixture, db) = fixture();
        let mut invalid = event();
        invalid.decision = "maybe";
        assert!(record(&db, &invalid).is_err());
        assert_eq!(list(&db, "default", 0, 10).unwrap(), json!({"session":"default","events":[],"next_cursor":0}));
        assert!(record(&db, &event()).is_ok());
    }
}
