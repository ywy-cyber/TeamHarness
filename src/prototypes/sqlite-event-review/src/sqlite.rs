include!("../../sqlite-grant-transaction/src/sqlite.rs");

#[link(name = "sqlite3")]
unsafe extern "C" {
    fn sqlite3_column_text(stmt: *mut c_void, index: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut c_void, index: c_int) -> c_int;
    fn sqlite3_busy_handler(db: *mut c_void, callback: Option<unsafe extern "C" fn(*mut c_void, c_int) -> c_int>,
        context: *mut c_void) -> c_int;
    fn sqlite3_busy_timeout(db: *mut c_void, milliseconds: c_int) -> c_int;
}

unsafe extern "C" fn signal_busy(_: *mut c_void, retries: c_int) -> c_int {
    if retries == 0 {
        use std::io::Write;
        let _ = writeln!(std::io::stderr().lock(), "waiting for SQLite writer lock");
    }
    if retries >= 500 {
        return 0;
    }
    std::thread::sleep(std::time::Duration::from_millis(10));
    1
}

impl Database {
    pub fn configure_busy(&self, signal: bool) -> Result<(), String> {
        let code = unsafe {
            if signal {
                sqlite3_busy_handler(self.0, Some(signal_busy), ptr::null_mut())
            } else {
                sqlite3_busy_timeout(self.0, 5000)
            }
        };
        self.check(code)
    }

    pub fn text(&self, sql: &CStr, params: &[Value<'_>]) -> Result<String, String> {
        self.with_statement(sql, params, |stmt| match unsafe { sqlite3_step(stmt.0) } {
            SQLITE_DONE => Err("missing SQLite text".into()),
            SQLITE_ROW if unsafe { sqlite3_column_type(stmt.0, 0) } == 3 => {
                let data = unsafe { sqlite3_column_text(stmt.0, 0) };
                if data.is_null() {
                    return Err("SQLite text unavailable".into());
                }
                let len = unsafe { sqlite3_column_bytes(stmt.0, 0) } as usize;
                String::from_utf8(unsafe { std::slice::from_raw_parts(data, len) }.to_vec())
                    .map_err(|error| error.to_string())
            }
            SQLITE_ROW => Err("expected JSON text".into()),
            code => Err(self.error(code)),
        })
    }
}
