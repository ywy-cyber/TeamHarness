//! 会话工作区绑定：`POST /api/v2/conversations` 的 `workspace` 校验。
//!
//! 只接受“绝对、规范（不经符号链接/`..`）、存在、是目录、可写”的路径；否则返回
//! 顶层错误码 `workspace`。宿主启动时会从会话配置里重新读取这个路径并再做一次同样的
//! 校验（见 `team-runtime-host/src/session_config.rs::bind_workspace`），这里只是早拒绝。

use serde_json::Value;
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

type Failure = (&'static str, String);

fn invalid(message: impl Into<String>) -> Failure {
    ("workspace", message.into())
}

/// `value` 为题面里的 `workspace` 字段；缺省用 `default`（当前工程根）。都没有则 `None`
/// （仅限无工作区概念的夹具模式）。
pub fn resolve(value: Option<&Value>, default: Option<&Path>) -> Result<Option<PathBuf>, Failure> {
    let path = match value {
        None | Some(Value::Null) => default.map(Path::to_path_buf),
        Some(Value::String(text)) => Some(PathBuf::from(text)),
        Some(_) => return Err(invalid("workspace 必须是绝对路径字符串")),
    };
    let Some(path) = path else { return Ok(None) };
    validate(&path)?;
    Ok(Some(path))
}

/// 绝对 + 规范 + 已存在 + 目录 + 可写。规范检查会拒绝任何一段符号链接与 `..`
/// （`canonicalize()` 的结果必须与输入逐字节一致），因此不存在“登记一个链接、运行时
/// 被换到别处”的口子。
pub fn validate(path: &Path) -> Result<(), Failure> {
    let text = path.to_str().ok_or_else(|| invalid("workspace 必须是 UTF-8 绝对路径"))?;
    #[cfg(unix)]
    if !path.is_absolute() || !text.starts_with('/') {
        return Err(invalid("workspace 必须是绝对路径"));
    }
    #[cfg(windows)]
    if !path.is_absolute() || text.starts_with("\\\\") || text.starts_with("//")
        || !text.as_bytes().get(1).is_some_and(|byte| *byte == b':')
    {
        return Err(invalid("workspace 必须是本地盘符绝对路径"));
    }
    if path.parent().is_none() {
        return Err(invalid("workspace 不能是文件系统根"));
    }
    if text.contains('\0') || text.chars().any(char::is_control) || text.len() > 4096 {
        return Err(invalid("workspace 路径包含非法字符"));
    }
    let entry = fs::symlink_metadata(path)
        .map_err(|_| invalid("workspace 路径不存在或不可访问"))?;
    let info = crate::platform::file_info(path)
        .map_err(|_| invalid("workspace 路径不存在或不可访问"))?;
    if entry.file_type().is_symlink() || info.reparse {
        return Err(invalid("workspace 不允许符号链接或重解析点"));
    }
    if !entry.is_dir() {
        return Err(invalid("workspace 必须是目录"));
    }
    let canonical = path.canonicalize()
        .map_err(|_| invalid("workspace 路径不存在或不可访问"))?;
    if !crate::platform::canonical_matches(path, &canonical) {
        return Err(invalid("workspace 必须是绝对规范路径（不得经符号链接或 .. 逃逸）"));
    }
    if entry.permissions().readonly() {
        return Err(invalid("workspace 目录不可写"));
    }
    writable_probe(path)?;
    Ok(())
}

/// 真实写一次探针文件：ACL / 只读挂载这类 mode 位看不出来的情况也会被拒。
/// 探针用完立即删除，不留痕；不与稍后创建的 `.teamharness` 同名。
fn writable_probe(path: &Path) -> Result<(), Failure> {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_nanos())
        .unwrap_or_default();
    let probe = path.join(format!(".teamharness-probe-{}-{nonce}", std::process::id()));
    let mut file = crate::platform::create_private(&probe)
        .map_err(|_| invalid("workspace 目录不可写"))?;
    let result = file.write_all(b"probe").map_err(|_| invalid("workspace 目录不可写"));
    drop(file);
    let _ = fs::remove_file(&probe);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;

    fn normalized(path: PathBuf) -> PathBuf {
        #[cfg(windows)]
        {
            let text = path.to_string_lossy();
            if let Some(stripped) = text.strip_prefix(r"\\?\") {
                return PathBuf::from(stripped);
            }
        }
        path
    }

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("teamharness-bind-{}-{nonce}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(normalized(path.canonicalize().unwrap()))
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&self.0, fs::Permissions::from_mode(0o700));
            }
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn accepts_canonical_writable_directory() {
        let fixture = Fixture::new();
        assert_eq!(validate(&fixture.0), Ok(()));
        assert_eq!(resolve(None, Some(&fixture.0)).unwrap(), Some(fixture.0.clone()));
        assert!(fs::read_dir(&fixture.0).unwrap().next().is_none(), "probe must be removed");
    }

    #[test]
    fn rejects_relative_missing_symlink_and_file() {
        let fixture = Fixture::new();
        assert!(validate(Path::new("relative/dir")).is_err());
        assert!(validate(&fixture.0.join("missing")).is_err());
        let file = fixture.0.join("file.txt");
        fs::write(&file, "x").unwrap();
        assert!(validate(&file).is_err());
        #[cfg(unix)]
        {
            let link = fixture.0.join("link");
            symlink(&fixture.0, &link).unwrap();
            assert!(validate(&link).is_err());
        }
        let nested = fixture.0.join("a/../b");
        fs::create_dir_all(fixture.0.join("b")).unwrap();
        assert!(validate(&nested).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_read_only_directory() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = Fixture::new();
        fs::set_permissions(&fixture.0, fs::Permissions::from_mode(0o555)).unwrap();
        assert_eq!(validate(&fixture.0).unwrap_err().0, "workspace");
        fs::set_permissions(&fixture.0, fs::Permissions::from_mode(0o700)).unwrap();
    }
}
