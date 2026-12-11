use std::fs::{self, File, OpenOptions};
use std::os::fd::{AsFd, BorrowedFd};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::Duration;

#[allow(dead_code)]
#[path = "../../root-markdown/src/workspace_read.rs"]
mod root_read;

#[allow(unused_imports)]
pub use root_read::MAX_BYTES;

const OPEN_FLAGS: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;

pub struct WorkspaceRoot {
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
        if path.canonicalize().map_err(|error| error.to_string())?.as_os_str() != path.as_os_str() {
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

    #[allow(dead_code)]
    pub fn identity(path: &Path) -> Result<String, String> {
        let entry = fs::symlink_metadata(path).map_err(|error| error.to_string())?;
        if entry.file_type().is_symlink() || !entry.is_dir() {
            return Err("workspace root must be a directory".into());
        }
        Ok(format!("{}:{}", entry.dev(), entry.ino()))
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn still_pinned(&self) -> bool {
        self.directory.metadata().map(|metadata| {
            metadata.is_dir() && metadata.dev() == self.device && metadata.ino() == self.inode
        }).unwrap_or(false)
    }

    pub(crate) fn descriptor(&self) -> BorrowedFd<'_> {
        self.directory.as_fd()
    }

    /// workspace-write：仍从同一个固定根 fd 出发，逐段 `openat`，不跟随符号链接。
    pub fn write(&self, relative: &str, content: &[u8]) -> Result<usize, String> {
        let written = crate::workspace_write::write_workspace(self.descriptor(), relative, content)
            .map_err(|error| error.code().to_owned())?;
        if !self.still_pinned() {
            return Err("tool_permission".into());
        }
        Ok(written)
    }

    pub fn read(&self, relative: &str, timeout: Duration) -> Result<String, String> {
        let directory = self.directory.try_clone().map_err(|_| "tool_failed")?;
        let relative = relative.to_owned();
        let (send, receive) = mpsc::channel();
        std::thread::spawn(move || {
            let _ = send.send(root_read::read_workspace(directory.as_fd(), &relative));
        });
        match receive.recv_timeout(timeout) {
            Ok(Ok(content)) => Ok(content),
            Ok(Err(error)) => Err(match error {
                root_read::ReadError::InvalidPath => "path",
                root_read::ReadError::TooLarge => "output_limit",
                root_read::ReadError::InvalidUtf8 => "not_text",
                root_read::ReadError::Denied | root_read::ReadError::Changed => "tool_permission",
            }.into()),
            Err(_) => Err("tool_failed".into()),
        }
    }

    #[allow(dead_code)]
    pub fn read_direct(&self, relative: &str) -> Result<String, String> {
        root_read::read_workspace(self.descriptor(), relative).map_err(|error| match error {
            root_read::ReadError::InvalidPath => "path".to_owned(),
            root_read::ReadError::TooLarge => "output_limit".to_owned(),
            root_read::ReadError::InvalidUtf8 => "not_text".to_owned(),
            root_read::ReadError::Denied | root_read::ReadError::Changed => "tool_permission".to_owned(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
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
        symlink(fixture.0.join("outside.txt"), root.join("link.txt")).unwrap();
        let identity = WorkspaceRoot::identity(&root).unwrap();
        let workspace = WorkspaceRoot::open(&root, &identity).unwrap();
        assert_eq!(workspace.read("link.txt", Duration::from_millis(500)), Err("tool_permission".into()));
        assert_eq!(workspace.read("large.txt", Duration::from_millis(500)), Err("output_limit".into()));
        assert_eq!(workspace.read("../outside.txt", Duration::from_millis(500)), Err("path".into()));
    }
}
