use std::path::Path;

const RESERVE_MIB: u64 = 256;

#[cfg(unix)]
pub fn available(path: &Path) -> Option<u64> {
    use std::{ffi::CString, mem::MaybeUninit, os::unix::ffi::OsStrExt};
    let path = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut buffer = MaybeUninit::uninit();
    if unsafe { libc::statvfs(path.as_ptr(), buffer.as_mut_ptr()) } != 0 { return None; }
    let stats = unsafe { buffer.assume_init() };
    Some((stats.f_bavail as u64).saturating_mul(stats.f_frsize as u64) / 1048576)
}

#[cfg(not(unix))]
pub fn available(_: &Path) -> Option<u64> { None }

pub fn check(path: &Path) -> Result<(), String> {
    if available(path).is_some_and(|free| free < RESERVE_MIB) {
        return Err("disk_pressure".into());
    }
    Ok(())
}
