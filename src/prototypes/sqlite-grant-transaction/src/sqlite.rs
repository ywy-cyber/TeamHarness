use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::path::Path;
use std::ptr;

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const SQLITE_TEXT: c_int = 3;
const SQLITE_OPEN_READWRITE: c_int = 2;

/// 有界忙等待：SQLite 在锁冲突时最多重试 5s 才返回 `SQLITE_BUSY`。
///
/// 取值理由：宿主一次 `BEGIN IMMEDIATE` 只做几条 JSON 列更新（毫秒级），并发写者之间的
/// 瞬时重叠远小于 5s；把等待上界压到 5s 既能吸收并发冒烟里的锁碰撞，又不会让真正卡住
/// 的写者永久挂起调用方（超时仍以 `SQLite status 5: database is locked` 暴露）。
const BUSY_TIMEOUT_MS: c_int = 5_000;

#[link(name = "sqlite3")]
unsafe extern "C" {
    fn sqlite3_open_v2(path: *const c_char, db: *mut *mut c_void, flags: c_int, vfs: *const c_char) -> c_int;
    fn sqlite3_close(db: *mut c_void) -> c_int;
    fn sqlite3_errmsg(db: *mut c_void) -> *const c_char;
    #[link_name = "sqlite3_busy_timeout"]
    fn sqlite3_busy_timeout_alias(db: *mut c_void, milliseconds: c_int) -> c_int;
    fn sqlite3_prepare_v2(db: *mut c_void, sql: *const c_char, bytes: c_int,
        statement: *mut *mut c_void, tail: *mut *const c_char) -> c_int;
    fn sqlite3_finalize(statement: *mut c_void) -> c_int;
    fn sqlite3_step(statement: *mut c_void) -> c_int;
    fn sqlite3_bind_parameter_count(statement: *mut c_void) -> c_int;
    fn sqlite3_bind_int64(statement: *mut c_void, index: c_int, value: i64) -> c_int;
    fn sqlite3_bind_text(statement: *mut c_void, index: c_int, text: *const c_char,
        bytes: c_int, destroy: Option<unsafe extern "C" fn(*mut c_void)>) -> c_int;
    fn sqlite3_column_type(statement: *mut c_void, index: c_int) -> c_int;
    fn sqlite3_column_int64(statement: *mut c_void, index: c_int) -> i64;
    // 个别扩展模块（sqlite-new-task / sqlite-event-review）已在自己的模块里以原名声明
    // 这两项并实现 `text()`；这里用别名链接，避免同一模块内重复定义。
    #[allow(dead_code)]
    #[link_name = "sqlite3_column_text"]
    fn sqlite3_column_text_alias(statement: *mut c_void, index: c_int) -> *const u8;
    #[allow(dead_code)]
    #[link_name = "sqlite3_column_bytes"]
    fn sqlite3_column_bytes_alias(statement: *mut c_void, index: c_int) -> c_int;
}

pub struct Database(*mut c_void);
struct Statement(*mut c_void);

pub enum Value<'a> {
    Text(&'a str),
    Integer(i64),
}

impl Drop for Database {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { sqlite3_close(self.0) };
        }
    }
}

impl Drop for Statement {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { sqlite3_finalize(self.0) };
        }
    }
}

impl Database {
    pub fn open_existing(path: &Path) -> Result<Self, String> {
        let name = CString::new(path.as_os_str().as_encoded_bytes()).map_err(|error| error.to_string())?;
        let mut db = Self(ptr::null_mut());
        let code = unsafe { sqlite3_open_v2(name.as_ptr(), &mut db.0, SQLITE_OPEN_READWRITE, ptr::null()) };
        db.check(code)?;
        // 与 Node `Store` 的 `PRAGMA busy_timeout=5000` 口径一致：瞬时锁在访问层等待，
        // 不直接冒成致命错误；等待上界见 `BUSY_TIMEOUT_MS`。
        let code = unsafe { sqlite3_busy_timeout_alias(db.0, BUSY_TIMEOUT_MS) };
        db.check(code)?;
        Ok(db)
    }

    /// 读取一条 PRAGMA 的文本结果（例如 `PRAGMA journal_mode=WAL` 返回 `wal`）。
    /// PRAGMA 会返回一行而不是 `SQLITE_DONE`，不能复用 `run`。
    #[allow(dead_code)]
    pub fn pragma_text(&self, sql: &CStr) -> Result<String, String> {
        self.with_statement(sql, &[], |stmt| match unsafe { sqlite3_step(stmt.0) } {
            SQLITE_ROW if unsafe { sqlite3_column_type(stmt.0, 0) } == SQLITE_TEXT => {
                let data = unsafe { sqlite3_column_text_alias(stmt.0, 0) };
                if data.is_null() {
                    return Err("SQLite text unavailable".into());
                }
                let len = unsafe { sqlite3_column_bytes_alias(stmt.0, 0) } as usize;
                String::from_utf8(unsafe { std::slice::from_raw_parts(data, len) }.to_vec())
                    .map_err(|error| error.to_string())
            }
            SQLITE_ROW => Err("non-text SQLite pragma value".into()),
            code => Err(self.error(code)),
        })
    }

    fn error(&self, code: c_int) -> String {
        if self.0.is_null() {
            return format!("SQLite status {code}");
        }
        let message = unsafe { CStr::from_ptr(sqlite3_errmsg(self.0)) };
        format!("SQLite status {code}: {}", message.to_string_lossy())
    }

    fn check(&self, code: c_int) -> Result<(), String> {
        if code == SQLITE_OK { Ok(()) } else { Err(self.error(code)) }
    }

    fn with_statement<T>(&self, sql: &CStr, values: &[Value<'_>],
        action: impl FnOnce(&Statement) -> Result<T, String>) -> Result<T, String> {
        let mut statement = Statement(ptr::null_mut());
        let code = unsafe { sqlite3_prepare_v2(self.0, sql.as_ptr(), -1, &mut statement.0, ptr::null_mut()) };
        self.check(code)?;
        if statement.0.is_null() || unsafe { sqlite3_bind_parameter_count(statement.0) } as usize != values.len() {
            return Err("invalid SQL statement or bind count".into());
        }
        for (offset, value) in values.iter().enumerate() {
            let index = (offset + 1) as c_int;
            let code = match value {
                Value::Integer(number) => unsafe { sqlite3_bind_int64(statement.0, index, *number) },
                Value::Text(text) => {
                    let len = c_int::try_from(text.len()).map_err(|_| "SQL input too long")?;
                    unsafe { sqlite3_bind_text(statement.0, index, text.as_ptr().cast(), len, None) }
                }
            };
            self.check(code)?;
        }
        action(&statement)
    }

    pub fn run(&self, sql: &CStr, values: &[Value<'_>]) -> Result<(), String> {
        self.with_statement(sql, values, |stmt| {
            let code = unsafe { sqlite3_step(stmt.0) };
            if code == SQLITE_DONE { Ok(()) } else { Err(self.error(code)) }
        })
    }

    pub fn integer(&self, sql: &CStr, values: &[Value<'_>]) -> Result<Option<i64>, String> {
        self.with_statement(sql, values, |stmt| match unsafe { sqlite3_step(stmt.0) } {
            SQLITE_DONE => Ok(None),
            SQLITE_ROW if unsafe { sqlite3_column_type(stmt.0, 0) } == 1 => {
                Ok(Some(unsafe { sqlite3_column_int64(stmt.0, 0) }))
            }
            SQLITE_ROW => Err("non-integer SQLite column".into()),
            code => Err(self.error(code)),
        })
    }

    pub fn immediate<T>(&self, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        self.run(c"BEGIN IMMEDIATE", &[])?;
        let result = work().and_then(|result| {
            self.run(c"COMMIT", &[])?;
            Ok(result)
        });
        if let Err(error) = result {
            if let Err(rollback) = self.run(c"ROLLBACK", &[]) {
                return Err(format!("{error}; rollback status: {rollback}"));
            }
            return Err(error);
        }
        result
    }
}
