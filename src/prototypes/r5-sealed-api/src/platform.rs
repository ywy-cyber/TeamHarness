//! Windows/Unix portability helpers for the serving API.
//!
//! Unix keeps the original descriptor/mode-based checks. Windows uses
//! `GetFileInformationByHandle` for volume/file identity and link counts, and
//! mirrors the Node baseline's path/reparse-point checks. This is not an OS
//! sandbox; it exists to keep the serving API buildable on the host platform.

use std::fs::File;
use std::io;
use std::path::Path;

#[derive(Clone, Copy, Debug)]
pub struct FileInfo {
    pub identity: (u64, u64),
    pub links: u32,
    pub is_file: bool,
    pub is_dir: bool,
    pub reparse: bool,
    pub writable: bool,
}

#[cfg(windows)]
mod win {
    use std::ffi::c_void;
    use std::fs::{self, File};
    use std::io;
    use std::os::windows::fs::MetadataExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;

    const FILE_ATTRIBUTE_READONLY: u32 = 0x0000_0001;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0000_0400;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const GENERIC_READ: u32 = 0x8000_0000;
    const FILE_SHARE_READ: u32 = 0x0000_0001;
    const FILE_SHARE_WRITE: u32 = 0x0000_0002;
    const FILE_SHARE_DELETE: u32 = 0x0000_0004;
    const OPEN_EXISTING: u32 = 3;
    const INVALID_HANDLE_VALUE: *mut c_void = -1isize as *mut c_void;
    const BCRYPT_USE_SYSTEM_PREFERRED_RNG: u32 = 0x0000_0002;

    #[repr(C)]
    struct ByHandleFileInformation {
        file_attributes: u32,
        creation_time_low: u32,
        creation_time_high: u32,
        last_access_time_low: u32,
        last_access_time_high: u32,
        last_write_time_low: u32,
        last_write_time_high: u32,
        volume_serial_number: u32,
        file_size_high: u32,
        file_size_low: u32,
        number_of_links: u32,
        file_index_high: u32,
        file_index_low: u32,
    }

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateFileW(
            file_name: *const u16,
            desired_access: u32,
            share_mode: u32,
            security_attributes: *mut c_void,
            creation_disposition: u32,
            flags_and_attributes: u32,
            template_file: *mut c_void,
        ) -> *mut c_void;
        fn GetFileInformationByHandle(
            file: *mut c_void,
            information: *mut ByHandleFileInformation,
        ) -> i32;
        fn CloseHandle(object: *mut c_void) -> i32;
        fn SetFileAttributesW(file_name: *const u16, attributes: u32) -> i32;
    }

    #[link(name = "bcrypt")]
    unsafe extern "system" {
        fn BCryptGenRandom(
            algorithm: *mut c_void,
            buffer: *mut u8,
            length: u32,
            flags: u32,
        ) -> i32;
    }

    fn wide(path: &Path) -> io::Result<Vec<u16>> {
        let text = path.to_str().ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "non-UTF-8 path"))?;
        if text.contains('\0') {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL"));
        }
        let mut out: Vec<u16> = text.encode_utf16().collect();
        out.push(0);
        Ok(out)
    }

    fn handle_info(handle: *mut c_void) -> io::Result<(u64, u64, u32)> {
        let mut info = std::mem::MaybeUninit::<ByHandleFileInformation>::uninit();
        if unsafe { GetFileInformationByHandle(handle, info.as_mut_ptr()) } == 0 {
            return Err(io::Error::last_os_error());
        }
        let info = unsafe { info.assume_init() };
        Ok((
            info.volume_serial_number as u64,
            ((info.file_index_high as u64) << 32) | info.file_index_low as u64,
            info.number_of_links,
        ))
    }

    pub fn file_info(path: &Path) -> io::Result<super::FileInfo> {
        let meta = fs::symlink_metadata(path)?;
        let attrs = meta.file_attributes();
        let reparse = meta.file_type().is_symlink() || attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0;
        if reparse {
            return Ok(super::FileInfo {
                identity: (0, 0),
                links: 0,
                is_file: meta.is_file(),
                is_dir: meta.is_dir(),
                reparse: true,
                writable: attrs & FILE_ATTRIBUTE_READONLY == 0,
            });
        }
        let is_dir = meta.is_dir();
        let name = wide(path)?;
        let flags = if is_dir { FILE_FLAG_BACKUP_SEMANTICS } else { 0 };
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ,
                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                std::ptr::null_mut(),
                OPEN_EXISTING,
                flags,
                std::ptr::null_mut(),
            )
        };
        if handle == INVALID_HANDLE_VALUE || handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        let result = handle_info(handle);
        unsafe { CloseHandle(handle) };
        let (volume, index, links) = result?;
        Ok(super::FileInfo {
            identity: (volume, index),
            links,
            is_file: meta.is_file(),
            is_dir,
            reparse,
            writable: attrs & FILE_ATTRIBUTE_READONLY == 0,
        })
    }

    pub fn file_identity(file: &File) -> io::Result<(u64, u64)> {
        let (volume, index, _) = handle_info(file.as_raw_handle() as *mut c_void)?;
        Ok((volume, index))
    }

    pub fn create_private(path: &Path) -> io::Result<File> {
        std::fs::OpenOptions::new().write(true).create_new(true).open(path)
    }

    pub fn sync_directory(_path: &Path) -> io::Result<()> {
        // Windows 不支持用标准 File::open 打开并 Flush 目录；文件本身已 sync_all。
        Ok(())
    }

    pub fn random_bytes(buffer: &mut [u8]) -> io::Result<()> {
        if buffer.len() > u32::MAX as usize {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "random buffer too large"));
        }
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status < 0 {
            return Err(io::Error::other(format!("BCryptGenRandom status {status}")));
        }
        Ok(())
    }

    pub fn canonical_matches(path: &Path, resolved: &Path) -> bool {
        fn normalized(path: &Path) -> Option<String> {
            let value = path.to_str()?.replace('/', "\\");
            let value = value.strip_prefix(r"\\?\").unwrap_or(&value).to_string();
            if value.starts_with(r"\\") || value.starts_with(r"\\.\") {
                return None;
            }
            Some(value.trim_end_matches('\\').to_lowercase())
        }
        matches!((normalized(path), normalized(resolved)), (Some(left), Some(right)) if left == right)
    }

    #[allow(dead_code)]
    pub fn hide_or_clear_readonly(path: &Path, read_only: bool) -> io::Result<()> {
        let name = wide(path)?;
        let attrs = fs::metadata(path)?.file_attributes();
        let next = if read_only { attrs | FILE_ATTRIBUTE_READONLY } else { attrs & !FILE_ATTRIBUTE_READONLY };
        if unsafe { SetFileAttributesW(name.as_ptr(), next) } == 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}

#[cfg(unix)]
mod unix {
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, Read};
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    use std::path::Path;

    pub fn file_info(path: &Path) -> io::Result<super::FileInfo> {
        let meta = fs::symlink_metadata(path)?;
        Ok(super::FileInfo {
            identity: (meta.dev(), meta.ino()),
            links: meta.nlink() as u32,
            is_file: meta.is_file(),
            is_dir: meta.is_dir(),
            reparse: meta.file_type().is_symlink(),
            writable: meta.mode() & 0o200 != 0,
        })
    }

    pub fn file_identity(file: &File) -> io::Result<(u64, u64)> {
        let meta = file.metadata()?;
        Ok((meta.dev(), meta.ino()))
    }

    pub fn create_private(path: &Path) -> io::Result<File> {
        OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)
    }

    pub fn sync_directory(path: &Path) -> io::Result<()> {
        File::open(path)?.sync_all()
    }

    pub fn random_bytes(buffer: &mut [u8]) -> io::Result<()> {
        File::open("/dev/urandom")?.read_exact(buffer)
    }

    pub fn canonical_matches(path: &Path, resolved: &Path) -> bool {
        path.as_os_str() == resolved.as_os_str()
    }
}

#[cfg(windows)]
use win as os;
#[cfg(unix)]
use unix as os;

pub fn file_info(path: &Path) -> io::Result<FileInfo> {
    os::file_info(path)
}

pub fn file_identity(file: &File) -> io::Result<(u64, u64)> {
    os::file_identity(file)
}

pub fn create_private(path: &Path) -> io::Result<File> {
    os::create_private(path)
}

pub fn sync_directory(path: &Path) -> io::Result<()> {
    os::sync_directory(path)
}

pub fn random_bytes(buffer: &mut [u8]) -> io::Result<()> {
    os::random_bytes(buffer)
}

pub fn canonical_matches(path: &Path, resolved: &Path) -> bool {
    os::canonical_matches(path, resolved)
}
