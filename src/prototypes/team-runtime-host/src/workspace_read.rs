use std::fs;
#[cfg(unix)]
use std::fs::{File, OpenOptions};
#[cfg(unix)]
use std::os::fd::{AsFd, BorrowedFd};
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

#[cfg(unix)]
#[path = "../../root-markdown/src/workspace_read.rs"]
mod root_read;

use crate::workspace_write::{MAX_BYTES, WriteMode};

#[cfg(unix)]
const OPEN_FLAGS: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;

pub struct WorkspaceRoot {
    #[cfg(unix)]
    directory: File,
    path: PathBuf,
    device: u64,
    inode: u64,
}

impl WorkspaceRoot {
    /// 从会话配置登记的绝对路径打开根：必须是绝对规范目录，任何一段经符号链接都拒绝。
    /// 不接收调用方给的 identity，由本函数自己从打开的 fd 取 dev/ino（会话配置里的路径
    /// 不携带 identity，宿主必须现场核对）。
    pub fn open_path(path: &Path) -> Result<Self, String> {
        if path.parent().is_none() {
            return Err("workspace root must not be the filesystem root".into());
        }
        let entry = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
        if entry.file_type().is_symlink() || !entry.is_dir() {
            return Err("workspace root must be an absolute canonical directory".into());
        }
        let canonical = path.canonicalize().map_err(|error| error.to_string())?;
        #[cfg(unix)]
        {
            if canonical.as_os_str() != path.as_os_str() {
                return Err("workspace root must be an absolute canonical directory".into());
            }
            let directory = OpenOptions::new().read(true).custom_flags(OPEN_FLAGS)
                .open(path).map_err(|error| error.to_string())?;
            let actual = directory.metadata().map_err(|error| error.to_string())?;
            if !actual.is_dir() || actual.dev() != entry.dev() || actual.ino() != entry.ino() {
                return Err("workspace root physical identity mismatch".into());
            }
            Ok(Self { directory, path: path.to_path_buf(), device: actual.dev(), inode: actual.ino() })
        }
        #[cfg(windows)]
        {
            if !crate::platform::canonical_matches(path, &canonical) {
                return Err("workspace root must be an absolute canonical directory".into());
            }
            let normalized = crate::platform::normalize_canonical(&canonical);
            let info = crate::platform::file_info(&normalized).map_err(|error| error.to_string())?;
            if info.reparse || !info.is_dir {
                return Err("workspace root must be an absolute canonical directory".into());
            }
            Ok(Self { path: normalized, device: info.identity.0, inode: info.identity.1 })
        }
    }

    pub fn open(path: &Path, identity: &str) -> Result<Self, String> {
        let expected = identity.split_once(':').ok_or("workspace root identity must be device:inode")?;
        let device: u64 = expected.0.parse().map_err(|_| "invalid workspace root device")?;
        let inode: u64 = expected.1.parse().map_err(|_| "invalid workspace root inode")?;
        let workspace = Self::open_path(path)?;
        if workspace.device != device || workspace.inode != inode {
            return Err("workspace root physical identity mismatch".into());
        }
        Ok(workspace)
    }

    #[cfg(test)]
    fn identity(path: &Path) -> Result<String, String> {
        let entry = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
        if entry.file_type().is_symlink() || !entry.is_dir() {
            return Err("workspace root must be a directory".into());
        }
        #[cfg(unix)]
        {
            Ok(format!("{}:{}", entry.dev(), entry.ino()))
        }
        #[cfg(windows)]
        {
            let info = crate::platform::file_info(path).map_err(|error| error.to_string())?;
            if info.reparse || !info.is_dir {
                return Err("workspace root must be a directory".into());
            }
            Ok(format!("{}:{}", info.identity.0, info.identity.1))
        }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn matches_path(&self) -> bool {
        Self::open_path(&self.path).is_ok_and(|root| root.device == self.device && root.inode == self.inode)
    }

    pub fn still_pinned(&self) -> bool {
        #[cfg(unix)]
        {
            self.directory.metadata().map(|metadata| {
                metadata.is_dir() && metadata.dev() == self.device && metadata.ino() == self.inode
            }).unwrap_or(false)
        }
        #[cfg(windows)]
        {
            crate::platform::file_info(&self.path).map(|info| {
                info.is_dir && !info.reparse && info.identity == (self.device, self.inode)
            }).unwrap_or(false)
        }
    }

    #[cfg(unix)]
    pub(crate) fn descriptor(&self) -> BorrowedFd<'_> {
        use std::os::fd::AsFd;
        self.directory.as_fd()
    }

    /// workspace-write：仍从同一个固定根 fd 出发，逐段 `openat`，不跟随符号链接。
    pub fn write(&self, relative: &str, content: &[u8], mode: WriteMode) -> Result<usize, String> {
        #[cfg(unix)]
        {
            let written = crate::workspace_write::write_workspace(self.descriptor(), relative, content, mode)
                .map_err(|error| error.code().to_owned())?;
            if !self.still_pinned() {
                return Err("tool_permission".into());
            }
            Ok(written)
        }
        #[cfg(windows)]
        {
            if !self.still_pinned() {
                return Err("tool_permission".into());
            }
            let written = crate::windows_workspace::write_workspace(&self.path, (self.device, self.inode), relative, content, mode)?;
            if !self.still_pinned() {
                return Err("tool_permission".into());
            }
            Ok(written)
        }
    }

    pub fn read(&self, relative: &str, timeout: Duration) -> Result<String, String> {
        let (send, receive) = mpsc::channel();
        let relative = relative.to_owned();
        #[cfg(unix)]
        {
            let directory = self.directory.try_clone().map_err(|_| "tool_failed")?;
            std::thread::spawn(move || {
                let _ = send.send(root_read::read_workspace_bounded(directory.as_fd(), &relative, MAX_BYTES));
            });
            match receive.recv_timeout(timeout) {
                Ok(Ok(content)) => Ok(content),
                Ok(Err(error)) => Err(match error {
                    root_read::ReadError::InvalidPath => "path",
                    root_read::ReadError::NotFound => "not_found",
                    root_read::ReadError::TooLarge => "output_limit",
                    root_read::ReadError::InvalidUtf8 => "not_text",
                    root_read::ReadError::Denied | root_read::ReadError::Changed => "tool_permission",
                }.into()),
                Err(_) => Err("tool_failed".into()),
            }
        }
        #[cfg(windows)]
        {
            let root = self.path.clone();
            std::thread::spawn(move || {
                let _ = send.send(crate::windows_workspace::read_text(&root, &relative, MAX_BYTES));
            });
            match receive.recv_timeout(timeout) {
                Ok(result) => result,
                Err(_) => Err("tool_failed".into()),
            }
        }
    }

    pub fn read_direct(&self, relative: &str) -> Result<String, String> {
        #[cfg(unix)]
        {
            root_read::read_workspace(self.descriptor(), relative).map_err(|error| match error {
                root_read::ReadError::InvalidPath => "path".to_owned(),
                root_read::ReadError::TooLarge => "output_limit".to_owned(),
                root_read::ReadError::InvalidUtf8 => "not_text".to_owned(),
                root_read::ReadError::NotFound | root_read::ReadError::Denied | root_read::ReadError::Changed => "tool_permission".to_owned(),
            })
        }
        #[cfg(windows)]
        {
            crate::windows_workspace::read_text(&self.path, relative, 20_000)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("teamharness-host-read-{}-{nonce}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path.canonicalize().unwrap())
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[cfg(unix)]
    #[test]
    fn pinned_directory_keeps_reading_the_original_root() {
        let fixture = Fixture::new();
        let root = fixture.0.join("root");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("doc.txt"), "original").unwrap();
        let identity = WorkspaceRoot::identity(&root).unwrap();
        let workspace = WorkspaceRoot::open(&root, &identity).unwrap();
        fs::rename(&root, fixture.0.join("moved")).unwrap();
        fs::create_dir(&root).unwrap();
        fs::write(root.join("doc.txt"), "replacement").unwrap();
        assert_eq!(workspace.read("doc.txt", Duration::from_millis(500)).unwrap(), "original");
        assert!(workspace.still_pinned());
    }

    #[test]
    fn rejects_symlinks_nonregular_and_oversized_files() {
        let fixture = Fixture::new();
        let root = fixture.0.join("root");
        fs::create_dir(&root).unwrap();
        fs::write(fixture.0.join("outside.txt"), "outside").unwrap();
        fs::write(root.join("large.txt"), vec![b'x'; MAX_BYTES + 1]).unwrap();
        #[cfg(unix)]
        symlink(fixture.0.join("outside.txt"), root.join("link.txt")).unwrap();
        let identity = WorkspaceRoot::identity(&root).unwrap();
        let workspace = WorkspaceRoot::open(&root, &identity).unwrap();
        #[cfg(unix)]
        assert_eq!(workspace.read("link.txt", Duration::from_millis(500)), Err("tool_permission".into()));
        assert_eq!(workspace.read("large.txt", Duration::from_millis(500)), Err("output_limit".into()));
        assert_eq!(workspace.read("../outside.txt", Duration::from_millis(500)), Err("path".into()));
    }

    #[test]
    fn nested_workspace_source_can_be_written_read_and_updated_above_the_old_limit() {
        let fixture = Fixture::new();
        let root = fixture.0.join("root");
        fs::create_dir(&root).unwrap();
        let workspace = WorkspaceRoot::open(&root, &WorkspaceRoot::identity(&root).unwrap()).unwrap();
        let path = "js/core/chess.js";
        let content = "a".repeat(MAX_BYTES);
        assert!(workspace.write(path, b"no create during edit", WriteMode::Existing).is_err());
        assert!(!root.join("js").exists());
        assert_eq!(workspace.write(path, content.as_bytes(), WriteMode::Parents), Ok(MAX_BYTES));
        assert_eq!(workspace.read(path, Duration::from_secs(2)).unwrap(), content);
        assert_eq!(workspace.write(path, b"", WriteMode::Existing), Ok(0));
        assert_eq!(fs::read(root.join(path)).unwrap(), b"");
    }
}
