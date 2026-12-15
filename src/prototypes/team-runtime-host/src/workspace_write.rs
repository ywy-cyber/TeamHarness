//! workspace-write 档的文件写入：Unix 经已固定的工作区根 fd 逐段 openat；Windows 由
//! `windows_workspace` 做路径式检查（见该模块说明）。

pub const MAX_BYTES: usize = 20_000;

#[cfg(unix)]
mod unix_impl {
    use super::MAX_BYTES;
    use std::ffi::CString;
    use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};

    const OPEN_DIRECTORY: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    const OPEN_EXISTING: libc::c_int = libc::O_WRONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    const OPEN_NEW: libc::c_int = OPEN_EXISTING | libc::O_CREAT | libc::O_EXCL;

    #[derive(Debug, PartialEq, Eq)]
    pub enum WriteError {
        InvalidPath,
        TooLarge,
        Denied,
    }

    impl WriteError {
        pub fn code(&self) -> &'static str {
            match self {
                Self::InvalidPath => "path",
                Self::TooLarge => "output_limit",
                Self::Denied => "tool_permission",
            }
        }
    }

    fn open_at(directory: BorrowedFd<'_>, name: &CString, flags: libc::c_int, mode: libc::c_int)
        -> Result<OwnedFd, WriteError>
    {
        let descriptor = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags, mode) };
        if descriptor < 0 {
            return Err(WriteError::Denied);
        }
        Ok(unsafe { OwnedFd::from_raw_fd(descriptor) })
    }

    fn regular_single_link(descriptor: BorrowedFd<'_>) -> Result<(), WriteError> {
        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe { libc::fstat(descriptor.as_raw_fd(), stat.as_mut_ptr()) } != 0 {
            return Err(WriteError::Denied);
        }
        let stat = unsafe { stat.assume_init() };
        if stat.st_mode & libc::S_IFMT != libc::S_IFREG || stat.st_nlink != 1 {
            return Err(WriteError::Denied);
        }
        Ok(())
    }

    /// 在固定的工作区根下写文件。返回写入字节数。
    pub fn write_workspace(root: BorrowedFd<'_>, relative: &str, content: &[u8]) -> Result<usize, WriteError> {
        if content.len() > MAX_BYTES {
            return Err(WriteError::TooLarge);
        }
        if relative.is_empty() || relative.len() > 4096 || relative.starts_with('/') || relative.contains('\0')
            || relative.split('/').any(|part| part.is_empty() || part == "." || part == ".." || part.len() > 255)
        {
            return Err(WriteError::InvalidPath);
        }
        let names: Vec<CString> = relative.split('/')
            .map(|part| CString::new(part.as_bytes()).map_err(|_| WriteError::InvalidPath))
            .collect::<Result<_, _>>()?;
        let Some((leaf, directories)) = names.split_last() else { return Err(WriteError::InvalidPath) };
        let duplicate = unsafe { libc::dup(root.as_raw_fd()) };
        if duplicate < 0 { return Err(WriteError::Denied); }
        let mut directory = unsafe { OwnedFd::from_raw_fd(duplicate) };
        for name in directories {
            directory = open_at(directory.as_fd(), name, OPEN_DIRECTORY, 0)?;
        }
        // 先按目录项核对类型与链接数，再打开；打开后复核，最后才截断，避免"拒绝但已清空"的副作用。
        let mut entry = std::mem::MaybeUninit::<libc::stat>::uninit();
        let exists = unsafe { libc::fstatat(directory.as_raw_fd(), leaf.as_ptr(), entry.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW) } == 0;
        if exists {
            let entry = unsafe { entry.assume_init() };
            if entry.st_mode & libc::S_IFMT != libc::S_IFREG || entry.st_nlink != 1 {
                return Err(WriteError::Denied);
            }
        }
        let file = open_at(directory.as_fd(), leaf, if exists { OPEN_EXISTING } else { OPEN_NEW }, 0o600)?;
        regular_single_link(file.as_fd())?;
        if exists && unsafe { libc::ftruncate(file.as_raw_fd(), 0) } != 0 {
            return Err(WriteError::Denied);
        }
        let mut written = 0;
        while written < content.len() {
            let count = unsafe { libc::write(file.as_raw_fd(), content[written..].as_ptr().cast(), content.len() - written) };
            if count <= 0 {
                return Err(WriteError::Denied);
            }
            written += count as usize;
        }
        Ok(written)
    }
}

#[cfg(unix)]
pub use unix_impl::{WriteError, write_workspace};

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::ffi::CString;
    use std::fs::{self, OpenOptions};
    use std::os::fd::AsFd;
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::PathBuf;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("teamharness-write-{}-{}", std::process::id(),
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
            fs::create_dir_all(path.join("root/sub")).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn root(fixture: &Fixture) -> std::fs::File {
        OpenOptions::new().read(true).custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW).open(fixture.0.join("root")).unwrap()
    }

    #[test]
    fn writes_inside_the_pinned_root() {
        let fixture = Fixture::new();
        let directory = root(&fixture);
        assert_eq!(write_workspace(directory.as_fd(), "sub/note.txt", b"hello"), Ok(5));
        assert_eq!(fs::read_to_string(fixture.0.join("root/sub/note.txt")).unwrap(), "hello");
    }

    #[test]
    fn rejects_escape_absolute_and_parent_paths() {
        let fixture = Fixture::new();
        let directory = root(&fixture);
        for path in ["../escape.txt", "sub/../../escape.txt", "/etc/escape.txt", "./note.txt", "sub//note.txt"] {
            assert_eq!(write_workspace(directory.as_fd(), path, b"x"), Err(WriteError::InvalidPath), "{path}");
        }
        assert!(!fixture.0.join("escape.txt").exists());
    }

    #[test]
    fn rejects_symlink_leaf_and_symlink_directory() {
        let fixture = Fixture::new();
        let directory = root(&fixture);
        std::os::unix::fs::symlink(fixture.0.join("outside.txt"), fixture.0.join("root/link")).unwrap();
        std::os::unix::fs::symlink(fixture.0.join("outside"), fixture.0.join("root/sub/alias")).unwrap();
        assert_eq!(write_workspace(directory.as_fd(), "link", b"x"), Err(WriteError::Denied));
        assert_eq!(write_workspace(directory.as_fd(), "sub/alias/note.txt", b"x"), Err(WriteError::Denied));
        assert!(!fixture.0.join("outside.txt").exists());
    }

    #[test]
    fn rejects_hardlink_and_oversize() {
        let fixture = Fixture::new();
        let directory = root(&fixture);
        fs::write(fixture.0.join("outside.txt"), "outside").unwrap();
        fs::hard_link(fixture.0.join("outside.txt"), fixture.0.join("root/linked")).unwrap();
        assert_eq!(write_workspace(directory.as_fd(), "linked", b"x"), Err(WriteError::Denied));
        assert_eq!(fs::read_to_string(fixture.0.join("outside.txt")).unwrap(), "outside");
        assert_eq!(write_workspace(directory.as_fd(), "sub/big", &vec![b'x'; MAX_BYTES + 1]), Err(WriteError::TooLarge));
    }
}
