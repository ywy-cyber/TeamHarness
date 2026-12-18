//! P7：`full-access` 档的根外文件读写。与 `workspace_write` 的区别只有一条 ——
//! **不再把路径限制在工作区根内**：绝对路径按绝对路径落盘，相对路径相对工作区根解析。
//!
//! 仍然保留的护栏（不是沙箱，是"别把路径写歪"）：
//! - 路径必须是普通、非空、无 NUL；叶子不能是 `.`/`..`；
//! - 父目录必须已存在（不自动建目录），解析后按真实路径拼接；
//! - 叶子拒绝符号链接/重解析点与多硬链接；
//! - 单文件上限沿用 `workspace_write::MAX_BYTES`（256 KiB），读同样受限且必须是 UTF-8。
//!
//! 真正的闸门在档位与操作员闸门（`permission_policy::Gate`）上：没有
//! `--enable-full-access` 时宿主根本不会走到这个模块。

use std::fs::OpenOptions;
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

pub const MAX_BYTES: usize = crate::workspace_write::MAX_BYTES;
#[cfg(unix)]
const FLAGS: i32 = libc::O_NOFOLLOW | libc::O_CLOEXEC;

/// 解析目标为 `(规范父目录, 叶子名)`；父目录不存在、路径非法或叶子越界一律拒绝。
fn resolve(cwd: &Path, raw: &str) -> Result<(PathBuf, String), String> {
    if raw.is_empty() || raw.len() > 4096 || raw.contains('\0') {
        return Err("path".into());
    }
    let requested = if Path::new(raw).is_absolute() { PathBuf::from(raw) } else { cwd.join(raw) };
    let leaf = requested.file_name().and_then(|name| name.to_str())
        .filter(|name| !name.is_empty() && *name != "." && *name != ".." && !name.contains('\0'))
        .ok_or("path")?
        .to_owned();
    let parent = requested.parent().ok_or("path")?;
    let directory = std::fs::canonicalize(parent).map_err(|_| "path".to_owned())?;
    if !directory.is_dir() {
        return Err("path".into());
    }
    #[cfg(windows)]
    let directory = crate::platform::normalize_canonical(&directory);
    Ok((directory, leaf))
}

fn checked_regular(path: &Path, allow_missing: bool, single_link: bool) -> Result<Option<crate::platform::FileInfo>, String> {
    match crate::platform::file_info(path) {
        Ok(info) => {
            if info.reparse || !info.is_file || (single_link && info.links != 1) {
                return Err("tool_permission".into());
            }
            Ok(Some(info))
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound && allow_missing => Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Err("path".into()),
        Err(_) => Err("tool_permission".into()),
    }
}

/// 写文件；返回写入字节数。父目录不存在、叶子是符号链接/硬链接或超限时拒绝。
pub fn write(cwd: &Path, raw: &str, content: &[u8]) -> Result<usize, String> {
    if content.len() > MAX_BYTES {
        return Err("output_limit".into());
    }
    let (directory, leaf) = resolve(cwd, raw)?;
    let path = directory.join(&leaf);
    checked_regular(&path, true, true)?;
    let mut options = OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    options.mode(0o600).custom_flags(FLAGS);
    let mut file = options.open(&path).map_err(|_| "tool_permission".to_owned())?;
    checked_regular(&path, false, true)?;
    let metadata = file.metadata().map_err(|_| "tool_permission")?;
    if !metadata.is_file() {
        return Err("tool_permission".into());
    }
    file.write_all(content).map_err(|_| "tool_permission".to_owned())?;
    Ok(content.len())
}

/// 读文本文件；只读普通文件、不跟随符号链接、单文件上限 `MAX_BYTES`。
pub fn read(cwd: &Path, raw: &str) -> Result<String, String> {
    let (directory, leaf) = resolve(cwd, raw)?;
    let path = directory.join(&leaf);
    checked_regular(&path, false, false)?;
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    options.custom_flags(FLAGS);
    let file = options.open(&path).map_err(|_| "tool_permission".to_owned())?;
    let metadata = file.metadata().map_err(|_| "tool_permission")?;
    if !metadata.is_file() {
        return Err("tool_permission".into());
    }
    if metadata.len() > MAX_BYTES as u64 {
        return Err("output_limit".into());
    }
    let mut bytes = Vec::new();
    file.take((MAX_BYTES + 1) as u64).read_to_end(&mut bytes).map_err(|_| "tool_permission".to_owned())?;
    if bytes.len() > MAX_BYTES {
        return Err("output_limit".into());
    }
    String::from_utf8(bytes).map_err(|_| "not_text".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("teamharness-full-access-{}-{}", std::process::id(),
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()));
            std::fs::create_dir_all(path.join("workspace")).unwrap();
            std::fs::create_dir_all(path.join("outside")).unwrap();
            Self(crate::platform::normalize_canonical(&path.canonicalize().unwrap()))
        }

        fn root(&self) -> PathBuf {
            self.0.join("workspace")
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn writes_outside_the_workspace_root() {
        let fixture = Fixture::new();
        let target = fixture.0.join("outside/report.txt");
        assert_eq!(write(&fixture.root(), target.to_str().unwrap(), b"hello"), Ok(5));
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "hello");
        assert_eq!(read(&fixture.root(), target.to_str().unwrap()).unwrap(), "hello");
        // 相对路径仍然相对工作区根解析。
        assert_eq!(write(&fixture.root(), "inside.txt", b"in"), Ok(2));
        assert_eq!(std::fs::read_to_string(fixture.root().join("inside.txt")).unwrap(), "in");
    }

    #[test]
    fn refuses_symlinks_hardlinks_and_missing_parents() {
        let fixture = Fixture::new();
        std::fs::write(fixture.0.join("outside/secret.txt"), "secret").unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(fixture.0.join("outside/secret.txt"), fixture.0.join("outside/link.txt")).unwrap();
            assert_eq!(write(&fixture.root(), fixture.0.join("outside/link.txt").to_str().unwrap(), b"x"),
                Err("tool_permission".into()));
        }
        std::fs::hard_link(fixture.0.join("outside/secret.txt"), fixture.0.join("outside/hard.txt")).unwrap();
        assert_eq!(write(&fixture.root(), fixture.0.join("outside/hard.txt").to_str().unwrap(), b"x"),
            Err("tool_permission".into()));
        assert_eq!(read(&fixture.root(), fixture.0.join("outside/secret.txt").to_str().unwrap()).unwrap(), "secret");
        // 根外写入是本档的合法能力；只有父目录不存在/路径非法才拒。
        assert_eq!(write(&fixture.root(), "../missing-p7/x.txt", b"x"), Err("path".into()));
        assert_eq!(write(&fixture.root(), fixture.0.join("missing-p7/dir/file.txt").to_str().unwrap(), b"x"), Err("path".into()));
        assert_eq!(write(&fixture.root(), "", b"x"), Err("path".into()));
        assert_eq!(write(&fixture.root(), &"a/".repeat(2200), b"x"), Err("path".into()));
        assert_eq!(write(&fixture.root(), fixture.0.join("outside/big.txt").to_str().unwrap(),
            &vec![b'x'; MAX_BYTES + 1]), Err("output_limit".into()));
    }
}
