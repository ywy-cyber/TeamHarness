use std::ffi::{CStr, CString, c_char, c_int, c_uchar, c_void};
use std::fmt::Write;
use std::path::Path;
use std::{fs, ptr, slice, str};

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;
const SQLITE_TEXT: c_int = 3;
const SQLITE_NULL: c_int = 5;
const SQLITE_OPEN_READONLY: c_int = 0x01;
const SQLITE_OPEN_URI: c_int = 0x40;

#[link(name = "sqlite3")]
unsafe extern "C" {
    fn sqlite3_open_v2(uri: *const c_char, db: *mut *mut c_void, flags: c_int, vfs: *const c_char) -> c_int;
    fn sqlite3_close(db: *mut c_void) -> c_int;
    fn sqlite3_db_readonly(db: *mut c_void, name: *const c_char) -> c_int;
    fn sqlite3_errmsg(db: *mut c_void) -> *const c_char;
    fn sqlite3_busy_timeout(db: *mut c_void, milliseconds: c_int) -> c_int;
    fn sqlite3_prepare_v2(db: *mut c_void, sql: *const c_char, length: c_int,
        statement: *mut *mut c_void, tail: *mut *const c_char) -> c_int;
    fn sqlite3_stmt_readonly(statement: *mut c_void) -> c_int;
    fn sqlite3_step(statement: *mut c_void) -> c_int;
    fn sqlite3_finalize(statement: *mut c_void) -> c_int;
    fn sqlite3_column_count(statement: *mut c_void) -> c_int;
    fn sqlite3_column_type(statement: *mut c_void, index: c_int) -> c_int;
    fn sqlite3_column_text(statement: *mut c_void, index: c_int) -> *const c_uchar;
    fn sqlite3_column_bytes(statement: *mut c_void, index: c_int) -> c_int;
}

pub struct Database(*mut c_void);
struct Statement(*mut c_void);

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
    pub fn open_live_reader(path: &Path) -> Result<Self, String> {
        let name = CString::new(path.as_os_str().as_encoded_bytes()).map_err(|error| error.to_string())?;
        let mut db = Self(ptr::null_mut());
        let code = unsafe { sqlite3_open_v2(name.as_ptr(), &mut db.0, SQLITE_OPEN_READONLY, ptr::null()) };
        if code != SQLITE_OK { return Err(db.error(code)); }
        let code = unsafe { sqlite3_busy_timeout(db.0, 5_000) };
        if code != SQLITE_OK { return Err(db.error(code)); }
        Ok(db)
    }

    pub fn open_snapshot(requested: &Path) -> Result<Self, String> {
        let path = requested.canonicalize().map_err(|error| error.to_string())?;
        if !path.is_file() {
            return Err("expected a regular sealed snapshot file".into());
        }
        for suffix in ["-wal", "-shm", "-journal"] {
            let mut sidecar = path.as_os_str().to_owned();
            sidecar.push(suffix);
            match fs::symlink_metadata(&sidecar) {
                Ok(_) => return Err("snapshot has SQLite sidecar; refusing immutable open".into()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.to_string()),
            }
        }

        let mut uri = String::from("file:");
        for &byte in path.as_os_str().as_encoded_bytes() {
            if byte.is_ascii_alphanumeric() || b"/-._~".contains(&byte) {
                uri.push(char::from(byte));
            } else {
                write!(&mut uri, "%{byte:02X}").unwrap();
            }
        }
        uri.push_str("?mode=ro&immutable=1");
        let uri = CString::new(uri).unwrap();
        let mut database = Self(ptr::null_mut());
        let code = unsafe { sqlite3_open_v2(uri.as_ptr(), &mut database.0,
            SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, ptr::null()) };
        if code != SQLITE_OK {
            return Err(database.error(code));
        }
        if unsafe { sqlite3_db_readonly(database.0, c"main".as_ptr()) } != 1 {
            return Err("SQLite did not open main as read-only".into());
        }
        Ok(database)
    }

    fn error(&self, code: c_int) -> String {
        if self.0.is_null() {
            return format!("SQLite status {code}");
        }
        let message = unsafe { CStr::from_ptr(sqlite3_errmsg(self.0)) };
        format!("SQLite status {code}: {}", message.to_string_lossy())
    }

    pub fn read(&self, sql: &str) -> Result<Vec<Vec<Option<String>>>, String> {
        let sql = CString::new(sql).map_err(|error| error.to_string())?;
        let mut statement = Statement(ptr::null_mut());
        let mut tail = ptr::null();
        let code = unsafe { sqlite3_prepare_v2(self.0, sql.as_ptr(), -1, &mut statement.0, &mut tail) };
        if code != SQLITE_OK {
            return Err(self.error(code));
        }
        if statement.0.is_null() || tail.is_null() || !unsafe { CStr::from_ptr(tail) }.to_bytes().is_empty() ||
            unsafe { sqlite3_stmt_readonly(statement.0) } != 1 {
            return Err("expected one read-only SQLite statement".into());
        }
        let mut rows = Vec::new();
        let columns = unsafe { sqlite3_column_count(statement.0) };
        loop {
            match unsafe { sqlite3_step(statement.0) } {
                SQLITE_DONE => return Ok(rows),
                SQLITE_ROW => {
                    let row = (0..columns).map(|index| statement.text(index)).collect::<Result<_, _>>()?;
                    rows.push(row);
                }
                code => return Err(self.error(code)),
            }
        }
    }
}

impl Statement {
    fn text(&self, index: c_int) -> Result<Option<String>, String> {
        match unsafe { sqlite3_column_type(self.0, index) } {
            SQLITE_NULL => Ok(None),
            SQLITE_TEXT => {
                let bytes = unsafe { sqlite3_column_text(self.0, index) };
                if bytes.is_null() {
                    return Err("SQLite text buffer unavailable".into());
                }
                let length = unsafe { sqlite3_column_bytes(self.0, index) };
                let value = unsafe { slice::from_raw_parts(bytes, length as usize) };
                str::from_utf8(value).map(|text| Some(text.to_owned())).map_err(|error| error.to_string())
            }
            _ => Err("snapshot column is neither TEXT nor NULL".into()),
        }
    }
}
