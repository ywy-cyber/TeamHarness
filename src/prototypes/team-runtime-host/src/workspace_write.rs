//! workspace-write 档的文件写入：Unix 经已固定的工作区根 fd 逐段 openat；Windows 由
//! `windows_workspace` 做路径式检查（见该模块说明）。

pub const MAX_BYTES: usize = 256 * 1024;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum WriteMode {
    Existing,
    File,
    Parents,
}

#[cfg(unix)]
mod unix_impl {
    use super::{MAX_BYTES, WriteMode};
    use std::ffi::CString;
    use std::io::{self, ErrorKind, Write};
    use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};

    const OPEN_DIRECTORY: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    const OPEN_EXISTING: libc::c_int = libc::O_WRONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC | libc::O_NONBLOCK;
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
        -> io::Result<OwnedFd>
    {
        let descriptor = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags, mode) };
        if descriptor < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(unsafe { OwnedFd::from_raw_fd(descriptor) })
    }

    fn stat_fd(descriptor: BorrowedFd<'_>) -> Result<libc::stat, WriteError> {
        let mut stat = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe { libc::fstat(descriptor.as_raw_fd(), stat.as_mut_ptr()) } != 0 {
            return Err(WriteError::Denied);
        }
        Ok(unsafe { stat.assume_init() })
    }

    fn regular_single_link(stat: &libc::stat) -> Result<(), WriteError> {
        if stat.st_mode & libc::S_IFMT != libc::S_IFREG || stat.st_nlink != 1 {
            return Err(WriteError::Denied);
        }
        Ok(())
    }

    fn entry_at(directory: BorrowedFd<'_>, leaf: &CString) -> Result<Option<libc::stat>, WriteError> {
        let mut entry = std::mem::MaybeUninit::<libc::stat>::uninit();
        if unsafe { libc::fstatat(directory.as_raw_fd(), leaf.as_ptr(), entry.as_mut_ptr(),
            libc::AT_SYMLINK_NOFOLLOW) } == 0 {
            Ok(Some(unsafe { entry.assume_init() }))
        } else if io::Error::last_os_error().kind() == ErrorKind::NotFound {
            Ok(None)
        } else {
            Err(WriteError::Denied)
        }
    }

    /// 在固定的工作区根下写文件。返回写入字节数。
    pub fn write_workspace(root: BorrowedFd<'_>, relative: &str, content: &[u8], mode: WriteMode) -> Result<usize, WriteError> {
        if content.len() > MAX_BYTES {
            return Err(WriteError::TooLarge);
        }
        if relative.is_empty() || relative.len() > 1024 || relative.split('/').count() > 16
            || relative.starts_with('/') || relative.contains('\0')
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
        let device = stat_fd(directory.as_fd())?.st_dev;
        let mut ancestors = Vec::with_capacity(directories.len());
        for name in directories {
            let next = match open_at(directory.as_fd(), name, OPEN_DIRECTORY, 0) {
                Ok(next) => next,
                Err(error) if error.kind() == ErrorKind::NotFound && mode == WriteMode::Parents => {
                    if unsafe { libc::mkdirat(directory.as_raw_fd(), name.as_ptr(), 0o700) } != 0
                        && io::Error::last_os_error().kind() != ErrorKind::AlreadyExists
                    {
                        return Err(WriteError::Denied);
                    }
                    // A racing creator may have supplied a symlink; never follow it.
                    open_at(directory.as_fd(), name, OPEN_DIRECTORY, 0).map_err(|_| WriteError::Denied)?
                }
                _ => return Err(WriteError::Denied),
            };
            let info = stat_fd(next.as_fd())?;
            if info.st_dev != device { return Err(WriteError::Denied); }
            ancestors.push((directory, info.st_ino));
            directory = next;
        }
        for (name, (parent, inode)) in directories.iter().zip(&ancestors) {
            let entry = entry_at(parent.as_fd(), name)?.ok_or(WriteError::Denied)?;
            if entry.st_dev != device || entry.st_ino != *inode { return Err(WriteError::Denied); }
        }
        // Validate both the directory entry and opened handle before truncating.
        let entry = entry_at(directory.as_fd(), leaf)?;
        if let Some(entry) = &entry {
            regular_single_link(entry)?;
            if entry.st_dev != device { return Err(WriteError::Denied); }
        } else if mode == WriteMode::Existing {
            return Err(WriteError::Denied);
        }
        let file = open_at(directory.as_fd(), leaf, if entry.is_some() { OPEN_EXISTING } else { OPEN_NEW }, 0o600)
            .map_err(|_| WriteError::Denied)?;
        let opened = stat_fd(file.as_fd())?;
        regular_single_link(&opened)?;
        if opened.st_dev != device || entry.is_some_and(|prior| prior.st_ino != opened.st_ino) {
            return Err(WriteError::Denied);
        }
        let mut file = std::fs::File::from(file);
        file.set_len(0).and_then(|()| file.write_all(content)).map_err(|_| WriteError::Denied)?;
        Ok(content.len())
    }
}

#[cfg(unix)]
pub use unix_impl::write_workspace;

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use super::unix_impl::WriteError;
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
        assert_eq!(write_workspace(directory.as_fd(), "sub/note.txt", b"hello", WriteMode::Parents), Ok(5));
        assert_eq!(fs::read_to_string(fixture.0.join("root/sub/note.txt")).unwrap(), "hello");
    }

    #[test]
    fn rejects_escape_absolute_and_parent_paths() {
        let fixture = Fixture::new();
        let directory = root(&fixture);
        for path in ["../escape.txt", "sub/../../escape.txt", "/etc/escape.txt", "./note.txt", "sub//note.txt"] {
            assert_eq!(write_workspace(directory.as_fd(), path, b"x", WriteMode::Parents), Err(WriteError::InvalidPath), "{path}");
        }
        assert!(!fixture.0.join("escape.txt").exists());
    }

    #[test]
    fn rejects_symlink_leaf_and_symlink_directory() {
        let fixture = Fixture::new();
        let directory = root(&fixture);
        std::os::unix::fs::symlink(fixture.0.join("outside.txt"), fixture.0.join("root/link")).unwrap();
        std::os::unix::fs::symlink(fixture.0.join("outside"), fixture.0.join("root/sub/alias")).unwrap();
        assert_eq!(write_workspace(directory.as_fd(), "link", b"x", WriteMode::Parents), Err(WriteError::Denied));
        assert_eq!(write_workspace(directory.as_fd(), "sub/alias/nested/note.txt", b"x", WriteMode::Parents), Err(WriteError::Denied));
        assert!(!fixture.0.join("outside.txt").exists());
    }

    #[test]
    fn rejects_hardlink_and_oversize() {
        let fixture = Fixture::new();
        let directory = root(&fixture);
        fs::write(fixture.0.join("outside.txt"), "outside").unwrap();
        fs::hard_link(fixture.0.join("outside.txt"), fixture.0.join("root/linked")).unwrap();
        assert_eq!(write_workspace(directory.as_fd(), "linked", b"x", WriteMode::Parents), Err(WriteError::Denied));
        assert_eq!(fs::read_to_string(fixture.0.join("outside.txt")).unwrap(), "outside");
        assert_eq!(write_workspace(directory.as_fd(), "new/nested/big", &vec![b'x'; MAX_BYTES + 1], WriteMode::Parents), Err(WriteError::TooLarge));
        assert!(!fixture.0.join("root/new").exists());
    }
}
