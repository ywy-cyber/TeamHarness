//! 会话首次绑定工作区时的 `.teamharness/` 结构初始化。
//!
//! 规则（与 `docs/session-workspace.md` 一致）：
//! - 目录：`<ws>/.teamharness/`、`<ws>/.teamharness/workspace-prompts/` 不存在就创建；
//! - `config.toml` 不存在才写一份最小内容，**已存在绝不覆盖**（`O_CREAT|O_EXCL`，不是先读后写）；
//! - 提示词文件只在不存在时创建 0 字节文件，已存在绝不截断。
//!
//! 所有操作都从已固定的工作区根 fd 出发，逐段 `openat`/`mkdirat` 且带 `O_NOFOLLOW`：
//! 不跟随符号链接，目录被换成符号链接时直接拒绝，不会把写入带到根外。

use crate::workspace_read::WorkspaceRoot;
#[cfg(unix)]
use std::ffi::CString;
#[cfg(unix)]
use std::mem::MaybeUninit;
#[cfg(unix)]
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd, OwnedFd};

#[cfg(unix)]
const DIRECTORY: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
#[cfg(unix)]
const CREATE: libc::c_int =
    libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;

pub const TEAM_DIR: &str = ".teamharness";
pub const PROMPT_DIR: &str = ".teamharness/workspace-prompts";
pub const CONFIG_FILE: &str = "config.toml";
#[cfg(unix)]
pub const BASH_RUNTIME_DIR: &str = "bash-runtime";

pub struct Setup {
    pub directory_created: bool,
    pub config_created: bool,
}

#[cfg(unix)]
fn name(text: &str) -> Result<CString, String> {
    CString::new(text.as_bytes()).map_err(|_| "path".to_owned())
}

#[cfg(unix)]
fn error_code() -> String {
    "path".to_owned()
}

#[cfg(unix)]
fn open_dir(parent: BorrowedFd<'_>, child: &CString) -> Result<OwnedFd, String> {
    let descriptor = unsafe { libc::openat(parent.as_raw_fd(), child.as_ptr(), DIRECTORY, 0) };
    if descriptor < 0 {
        return Err(error_code());
    }
    Ok(unsafe { OwnedFd::from_raw_fd(descriptor) })
}

#[cfg(unix)]
fn make_dir(parent: BorrowedFd<'_>, child: &CString, mode: libc::mode_t) -> Result<bool, String> {
    if unsafe { libc::mkdirat(parent.as_raw_fd(), child.as_ptr(), mode) } == 0 {
        return Ok(true);
    }
    if std::io::Error::last_os_error().kind() == std::io::ErrorKind::AlreadyExists {
        return Ok(false);
    }
    Err(error_code())
}

#[cfg(unix)]
pub fn ensure_bash_runtime(root: &WorkspaceRoot) -> Result<(), String> {
    let team = name(TEAM_DIR)?;
    make_dir(root.descriptor(), &team, 0o755)?;
    let team_dir = open_dir(root.descriptor(), &team)?;
    let runtime = name(BASH_RUNTIME_DIR)?;
    make_dir(team_dir.as_fd(), &runtime, 0o700)?;
    open_dir(team_dir.as_fd(), &runtime)?;
    Ok(())
}

#[cfg(unix)]
fn entry_at(parent: BorrowedFd<'_>, child: &CString) -> Result<Option<libc::stat>, String> {
    let mut entry = MaybeUninit::<libc::stat>::uninit();
    let exists = unsafe {
        libc::fstatat(parent.as_raw_fd(), child.as_ptr(), entry.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW)
    } == 0;
    if !exists {
        return match std::io::Error::last_os_error().raw_os_error() {
            Some(libc::ENOENT) => Ok(None),
            _ => Err(error_code()),
        };
    }
    Ok(Some(unsafe { entry.assume_init() }))
}

#[cfg(unix)]
fn regular_single_link(entry: &libc::stat) -> Result<(), String> {
    if entry.st_mode & libc::S_IFMT != libc::S_IFREG || entry.st_nlink != 1 {
        return Err(error_code());
    }
    Ok(())
}

#[cfg(unix)]
fn write_all(descriptor: BorrowedFd<'_>, content: &[u8]) -> Result<(), String> {
    let mut written = 0;
    while written < content.len() {
        let count = unsafe {
            libc::write(descriptor.as_raw_fd(), content[written..].as_ptr().cast(), content.len() - written)
        };
        if count <= 0 {
            return Err(error_code());
        }
        written += count as usize;
    }
    Ok(())
}

/// `config.toml` 的最小内容。路径按 TOML basic string 转义（`\` 与 `"`）。
#[cfg(unix)]
fn config_text(workspace: &std::path::Path) -> String {
    let path = workspace.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
    format!("[workspace]\npath = \"{path}\"\n")
}

/// 确保 `.teamharness/`、`workspace-prompts/` 与 `config.toml` 存在。幂等；已存在的文件不覆盖。
pub fn ensure(root: &WorkspaceRoot) -> Result<Setup, String> {
    #[cfg(unix)]
    {
        let team = name(TEAM_DIR)?;
        let directory_created = make_dir(root.descriptor(), &team, 0o755)?;
        let team_dir = open_dir(root.descriptor(), &team)?;
        let prompts = name("workspace-prompts")?;
        make_dir(team_dir.as_fd(), &prompts, 0o755)?;
        // 立刻打开一次，确认它是真实目录而不是符号链接。
        let _prompt_dir = open_dir(team_dir.as_fd(), &prompts)?;
        let config = name(CONFIG_FILE)?;
        let config_created = match entry_at(team_dir.as_fd(), &config)? {
            Some(entry) => {
                regular_single_link(&entry)?;
                false
            }
            None => {
                let descriptor = unsafe {
                    libc::openat(team_dir.as_raw_fd(), config.as_ptr(), CREATE, 0o644)
                };
                if descriptor < 0 {
                    // 并发下可能刚被别人创建：按“已存在”处理，绝不截断。
                    if std::io::Error::last_os_error().raw_os_error() == Some(libc::EEXIST) {
                        if let Some(entry) = entry_at(team_dir.as_fd(), &config)? {
                            regular_single_link(&entry)?;
                        }
                        false
                    } else {
                        return Err(error_code());
                    }
                } else {
                    let descriptor = unsafe { OwnedFd::from_raw_fd(descriptor) };
                    write_all(descriptor.as_fd(), config_text(root.path()).as_bytes())?;
                    true
                }
            }
        };
        if !root.still_pinned() {
            return Err(error_code());
        }
        Ok(Setup { directory_created, config_created })
    }
    #[cfg(windows)]
    {
        if !root.still_pinned() {
            return Err("path".into());
        }
        let (directory_created, config_created) = crate::windows_workspace::ensure_setup(root.path())?;
        if !root.still_pinned() {
            return Err("path".into());
        }
        Ok(Setup { directory_created, config_created })
    }
}

/// 在受管目录内确保一个空文件存在；已存在（含非空内容）时原样保留。
/// 返回是否新建。只接受相对工作区根、无 `..` 的路径。
pub fn ensure_empty_file(root: &WorkspaceRoot, relative: &str) -> Result<bool, String> {
    #[cfg(unix)]
    {
        if relative.is_empty() || relative.starts_with('/') || relative.contains('\0') {
            return Err(error_code());
        }
        let parts: Vec<&str> = relative.split('/').collect();
        if parts.iter().any(|part| part.is_empty() || *part == "." || *part == ".." || part.len() > 255) {
            return Err(error_code());
        }
        let names: Vec<CString> = parts.iter().map(|part| name(part)).collect::<Result<_, _>>()?;
        let (leaf, directories) = names.split_last().expect("validated nonempty relative path");
        let mut directory = {
            // dup 根 fd，后面的逐段 openat 不会改变原 fd 的偏移/状态。
            let duplicate = unsafe { libc::dup(root.descriptor().as_raw_fd()) };
            if duplicate < 0 {
                return Err(error_code());
            }
            unsafe { OwnedFd::from_raw_fd(duplicate) }
        };
        for child in directories {
            let mut next = open_dir(directory.as_fd(), child);
            if next.is_err() {
                make_dir(directory.as_fd(), child, 0o755)?;
                next = open_dir(directory.as_fd(), child);
            }
            directory = next?;
        }
        if let Some(entry) = entry_at(directory.as_fd(), leaf)? {
            regular_single_link(&entry)?;
            if !root.still_pinned() {
                return Err(error_code());
            }
            return Ok(false);
        }
        let descriptor = unsafe { libc::openat(directory.as_raw_fd(), leaf.as_ptr(), CREATE, 0o644) };
        if descriptor < 0 {
            if std::io::Error::last_os_error().raw_os_error() == Some(libc::EEXIST) {
                return Ok(false);
            }
            return Err(error_code());
        }
        drop(unsafe { OwnedFd::from_raw_fd(descriptor) });
        if !root.still_pinned() {
            return Err(error_code());
        }
        Ok(true)
    }
    #[cfg(windows)]
    {
        if !root.still_pinned() {
            return Err("path".into());
        }
        let created = crate::windows_workspace::ensure_empty_file(root.path(), relative)?;
        if !root.still_pinned() {
            return Err("path".into());
        }
        Ok(created)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace_read::WorkspaceRoot;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    use std::path::{Path, PathBuf};
    use std::time::{SystemTime, UNIX_EPOCH};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("teamharness-ws-setup-{}-{nonce}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(crate::platform::normalize_canonical(&path.canonicalize().unwrap()))
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn open(path: &Path) -> WorkspaceRoot {
        WorkspaceRoot::open_path(path).unwrap()
    }

    #[test]
    fn creates_structure_once_and_never_overwrites_config() {
        let fixture = Fixture::new();
        let root = open(&fixture.0);
        let setup = ensure(&root).unwrap();
        assert!(setup.directory_created && setup.config_created);
        let config = fixture.0.join(".teamharness/config.toml");
        let expected_path = fixture.0.display().to_string().replace('\\', "\\\\").replace('"', "\\\"");
        let expected = format!("[workspace]\npath = \"{expected_path}\"\n");
        assert_eq!(fs::read_to_string(&config).unwrap(), expected);
        assert!(fixture.0.join(".teamharness/workspace-prompts").is_dir());

        fs::write(&config, "sentinel\n").unwrap();
        let second = ensure(&root).unwrap();
        assert!(!second.config_created);
        assert_eq!(fs::read_to_string(&config).unwrap(), "sentinel\n");
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_team_directory() {
        let fixture = Fixture::new();
        let outside = fixture.0.join("outside");
        fs::create_dir(&outside).unwrap();
        symlink(&outside, fixture.0.join(".teamharness")).unwrap();
        let root = open(&fixture.0);
        assert!(ensure(&root).is_err());
        assert!(!outside.join("config.toml").exists());
    }

    #[test]
    fn empty_prompt_file_is_created_and_kept() {
        let fixture = Fixture::new();
        let root = open(&fixture.0);
        ensure(&root).unwrap();
        let relative = ".teamharness/workspace-prompts/A.md";
        assert!(ensure_empty_file(&root, relative).unwrap());
        assert_eq!(fs::metadata(fixture.0.join(relative)).unwrap().len(), 0);
        fs::write(fixture.0.join(relative), "authored").unwrap();
        assert!(!ensure_empty_file(&root, relative).unwrap());
        assert_eq!(fs::read_to_string(fixture.0.join(relative)).unwrap(), "authored");
        assert!(ensure_empty_file(&root, "../escape.md").is_err());
        assert!(ensure_empty_file(&root, "/etc/passwd").is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_prompt_leaf() {
        let fixture = Fixture::new();
        let root = open(&fixture.0);
        ensure(&root).unwrap();
        let outside = fixture.0.join("outside.md");
        fs::write(&outside, "outside").unwrap();
        let relative = ".teamharness/workspace-prompts/A.md";
        symlink(&outside, fixture.0.join(relative)).unwrap();
        assert!(ensure_empty_file(&root, relative).is_err());
        assert_eq!(fs::read_to_string(&outside).unwrap(), "outside");
    }
}
