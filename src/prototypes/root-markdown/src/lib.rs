#![cfg(unix)]

pub mod workspace_read;

use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, BorrowedFd, FromRawFd};
use std::os::unix::fs::MetadataExt;

pub const MAX_BYTES: usize = 30_000;

pub fn read_markdown(root: BorrowedFd<'_>, name: &str) -> io::Result<String> {
    let valid_name = name.len() <= 123
        && name.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && name.as_bytes().iter().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(byte))
        && name.rsplit_once('.').is_some_and(|(_, extension)| extension.eq_ignore_ascii_case("md"));
    if !valid_name {
        return Err(io::Error::new(io::ErrorKind::InvalidInput, "expected one Markdown filename"));
    }
    let name = CString::new(name).map_err(io::Error::other)?;
    let descriptor = unsafe {
        libc::openat(root.as_raw_fd(), name.as_ptr(),
            libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_NONBLOCK | libc::O_CLOEXEC)
    };
    if descriptor < 0 {
        return Err(io::Error::last_os_error());
    }
    let file = unsafe { File::from_raw_fd(descriptor) };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.nlink() != 1 {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "expected a regular file with one link"));
    }
    let mut content = Vec::new();
    file.take((MAX_BYTES + 1) as u64).read_to_end(&mut content)?;
    if content.len() > MAX_BYTES {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "Markdown exceeds byte limit"));
    }
    String::from_utf8(content).map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))
}
