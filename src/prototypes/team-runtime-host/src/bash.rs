use crate::workspace_read::WorkspaceRoot;
#[cfg(unix)]
use crate::workspace_setup::{ensure_bash_runtime, BASH_RUNTIME_DIR, TEAM_DIR};
use std::process::Command;
use teamharness_permission_policy::Mode;

pub fn command(mode: Mode, root: &WorkspaceRoot, script: &str) -> Result<Command, String> {
    if mode == Mode::ReadOnly { return Err("tool_permission".into()); }
    if !root.still_pinned() || !root.matches_path() { return Err("tool_permission".into()); }
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        use std::os::unix::process::CommandExt;
        let sandboxed = mode == Mode::WorkspaceWrite;
        let mut command = if sandboxed { sandbox(root)? } else { Command::new("/bin/bash") };
        let workspace = if cfg!(target_os = "linux") && mode == Mode::WorkspaceWrite {
            std::path::Path::new("/workspace")
        } else { root.path() };
        let shell_home = if sandboxed {
            ensure_bash_runtime(root)?;
            workspace.join(TEAM_DIR).join(BASH_RUNTIME_DIR)
        } else { workspace.to_path_buf() };
        command.args(["--noprofile", "--norc", "-c", script]).env_clear()
            .env("PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
            .env("HOME", &shell_home).env("TMPDIR", &shell_home)
            .env("LC_ALL", "C").process_group(0);
        let fd = root.descriptor().as_raw_fd();
        unsafe {
            command.pre_exec(move || {
                if libc::fchdir(fd) == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
            });
        }
        Ok(command)
    }
    #[cfg(not(unix))]
    {
        let _ = script;
        Err("sandbox_unavailable".into())
    }
}

#[cfg(target_os = "macos")]
fn sandbox(root: &WorkspaceRoot) -> Result<Command, String> {
    let path = root.path().to_str().filter(|path| !path.chars().any(char::is_control))
        .ok_or("sandbox_unavailable")?;
    let path = path.replace('\\', "\\\\").replace('"', "\\\"");
    let profile = format!(r#"
        (version 1)
        (allow default)
        (deny network*)
        (deny file-write*)
        (allow file-write* (subpath "{path}") (literal "/dev/null"))
        (deny file-read-data (require-all
            (require-any (subpath "/Users") (subpath "/Volumes") (subpath "/private/tmp")
                (subpath "/private/var/folders") (subpath "/private/var/root")
                (subpath "/System/Volumes/Data/Users"))
            (require-not (subpath "{path}"))))
    "#);
    let mut command = Command::new("/usr/bin/sandbox-exec");
    command.args(["-p", &profile, "/bin/bash"]);
    Ok(command)
}

#[cfg(target_os = "linux")]
fn sandbox(root: &WorkspaceRoot) -> Result<Command, String> {
    let runner = ["/usr/bin/bwrap", "/bin/bwrap"].into_iter()
        .find(|path| std::path::Path::new(path).is_file()).ok_or("sandbox_unavailable")?;
    let mut command = Command::new(runner);
    command.args(["--unshare-all", "--die-with-parent", "--new-session", "--dev", "/dev", "--proc", "/proc"]);
    for path in ["/usr", "/bin", "/sbin", "/lib", "/lib32", "/lib64"] {
        if std::path::Path::new(path).exists() { command.args(["--ro-bind", path, path]); }
    }
    let scratch = format!("/workspace/{TEAM_DIR}/{BASH_RUNTIME_DIR}");
    command.arg("--bind").arg(root.path()).args(["/workspace", "--chdir", "/workspace",
        "--symlink", &scratch, "/tmp", "--", "/bin/bash"]);
    Ok(command)
}

#[cfg(all(unix, not(any(target_os = "linux", target_os = "macos"))))]
fn sandbox(_: &WorkspaceRoot) -> Result<Command, String> {
    Err("sandbox_unavailable".into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::{fs, time::{SystemTime, UNIX_EPOCH}};

    fn fixture() -> std::path::PathBuf {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let fixture = std::env::temp_dir().join(format!("teamharness-bash-{}-{nonce}", std::process::id()));
        fs::create_dir(&fixture).unwrap();
        fixture.canonicalize().unwrap()
    }

    #[test]
    fn full_access_uses_the_host_and_read_only_denies_shell() {
        let fixture = fixture();
        let work = fixture.join("work");
        fs::create_dir(&work).unwrap();
        fs::write(fixture.join("outside"), "outside").unwrap();
        let root = WorkspaceRoot::open_path(&work.canonicalize().unwrap()).unwrap();
        assert_eq!(command(Mode::ReadOnly, &root, "pwd").unwrap_err(), "tool_permission");
        let result = command(Mode::FullAccess, &root, "cat ../outside; printf changed > ../outside")
            .unwrap().output().unwrap();
        assert!(result.status.success());
        assert_eq!(result.stdout, b"outside");
        assert_eq!(fs::read(fixture.join("outside")).unwrap(), b"changed");
        fs::remove_dir_all(fixture).unwrap();
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn sandbox_keeps_shell_home_and_temp_separate_from_deliverables() {
        let workspace = fixture();
        let root = WorkspaceRoot::open_path(&workspace).unwrap();
        let result = command(Mode::WorkspaceWrite, &root,
            "printf cache > \"$HOME/cache\"; printf temp > \"$TMPDIR/temp\"; printf artifact > deliverable")
            .unwrap().output().unwrap();
        assert!(result.status.success(), "{:?}", result.stderr);
        let home = workspace.join(TEAM_DIR).join(BASH_RUNTIME_DIR);
        assert_eq!(fs::read(home.join("cache")).unwrap(), b"cache");
        assert_eq!(fs::read(home.join("temp")).unwrap(), b"temp");
        assert_eq!(fs::read(workspace.join("deliverable")).unwrap(), b"artifact");
        fs::remove_dir_all(&home).unwrap();
        std::os::unix::fs::symlink(&workspace, &home).unwrap();
        assert_eq!(command(Mode::WorkspaceWrite, &root, "pwd").unwrap_err(), "path");
        fs::remove_dir_all(workspace).unwrap();
    }
}
