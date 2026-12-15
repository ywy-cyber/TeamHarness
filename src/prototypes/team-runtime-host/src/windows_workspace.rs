//! Windows path-based workspace IO for the host.
//!
//! The Unix host pins a root directory descriptor and walks with openat/fstatat.
//! Windows has no equivalent std API, so this module mirrors the Node baseline:
//! canonical root plus per-component reparse-point, regular-file, link-count and
//! credential-file checks before each operation. It is not an OS sandbox.

use crate::platform;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

pub const MAX_BYTES: usize = 20_000;

pub fn validate_relative(relative: &str) -> Result<Vec<&str>, String> {
    if relative.is_empty() || relative.len() > 4096 || relative.contains('\0')
        || relative.starts_with('/') || relative.starts_with('\\')
        || relative.as_bytes().get(1) == Some(&b':')
    {
        return Err("path".into());
    }
    let parts: Vec<&str> = relative.split(['/', '\\']).collect();
    if parts.iter().any(|part| part.is_empty() || *part == "." || *part == ".."
        || part.len() > 255 || part.chars().any(|ch| ch.is_control()))
    {
        return Err("path".into());
    }
    Ok(parts)
}

fn is_credentials(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "tokens.json" || lower.contains(".credentials.json")
}

fn checked_dir(path: &Path) -> Result<platform::FileInfo, String> {
    let info = platform::file_info(path).map_err(|_| "path".to_owned())?;
    if info.reparse || !info.is_dir {
        return Err("tool_permission".into());
    }
    Ok(info)
}

fn checked_file(path: &Path) -> Result<platform::FileInfo, String> {
    let info = platform::file_info(path).map_err(|_| "path".to_owned())?;
    if info.reparse || !info.is_file || info.links != 1 {
        return Err("tool_permission".into());
    }
    Ok(info)
}

fn walk_parent(root: &Path, parts: &[&str]) -> Result<PathBuf, String> {
    let mut current = root.to_path_buf();
    for part in parts {
        current.push(part);
        checked_dir(&current)?;
    }
    Ok(current)
}

pub fn read_text(root: &Path, relative: &str) -> Result<String, String> {
    let parts = validate_relative(relative)?;
    let Some((leaf, parents)) = parts.split_last() else { return Err("path".into()) };
    if is_credentials(leaf) {
        return Err("path".into());
    }
    let parent = walk_parent(root, parents)?;
    let path = parent.join(leaf);
    let before = checked_file(&path)?;
    let mut file = File::open(&path).map_err(|error| if error.kind() == io::ErrorKind::NotFound {
        "path".to_owned()
    } else {
        "tool_permission".to_owned()
    })?;
    let metadata = file.metadata().map_err(|_| "tool_permission")?;
    if metadata.len() > MAX_BYTES as u64 {
        return Err("output_limit".into());
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|_| "tool_permission".to_owned())?;
    if bytes.len() > MAX_BYTES {
        return Err("output_limit".into());
    }
    let after = platform::file_info(&path).map_err(|_| "tool_permission".to_owned())?;
    if after.reparse || !after.is_file || after.links != 1 || after.identity != before.identity {
        return Err("tool_permission".into());
    }
    String::from_utf8(bytes).map_err(|_| "not_text".to_owned())
}

pub fn write_workspace(root: &Path, relative: &str, content: &[u8]) -> Result<usize, String> {
    if content.len() > MAX_BYTES {
        return Err("output_limit".into());
    }
    let parts = validate_relative(relative)?;
    let Some((leaf, parents)) = parts.split_last() else { return Err("path".into()) };
    if is_credentials(leaf) {
        return Err("path".into());
    }
    let parent = walk_parent(root, parents)?;
    let path = parent.join(leaf);
    match platform::file_info(&path) {
        Ok(info) => {
            if info.reparse || !info.is_file || info.links != 1 {
                return Err("tool_permission".into());
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(_) => return Err("path".into()),
    }
    let mut file = OpenOptions::new().write(true).create(true).truncate(true)
        .open(&path).map_err(|_| "tool_permission".to_owned())?;
    let info = platform::file_info(&path).map_err(|_| "tool_permission".to_owned())?;
    if info.reparse || !info.is_file || info.links != 1 {
        return Err("tool_permission".into());
    }
    file.write_all(content).map_err(|_| "tool_permission".to_owned())?;
    Ok(content.len())
}

fn config_text(workspace: &Path) -> String {
    let path = workspace.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\"");
    format!("[workspace]\npath = \"{path}\"\n")
}

pub fn ensure_setup(root: &Path) -> Result<(bool, bool), String> {
    let team = root.join(".teamharness");
    let directory_created = match fs::create_dir(&team) {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => false,
        Err(_) => return Err("path".into()),
    };
    checked_dir(&team)?;
    let prompts = team.join("workspace-prompts");
    match fs::create_dir(&prompts) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err("path".into()),
    }
    checked_dir(&prompts)?;
    let config = team.join("config.toml");
    let config_created = match platform::file_info(&config) {
        Ok(info) => {
            if info.reparse || !info.is_file || info.links != 1 {
                return Err("path".into());
            }
            false
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            let mut file = match OpenOptions::new().write(true).create_new(true).open(&config) {
                Ok(file) => file,
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => return Ok((directory_created, false)),
                Err(_) => return Err("path".into()),
            };
            file.write_all(config_text(root).as_bytes()).map_err(|_| "path".to_owned())?;
            true
        }
        Err(_) => return Err("path".into()),
    };
    Ok((directory_created, config_created))
}

pub fn ensure_empty_file(root: &Path, relative: &str) -> Result<bool, String> {
    let parts = validate_relative(relative)?;
    let Some((leaf, parents)) = parts.split_last() else { return Err("path".into()) };
    let mut current = root.to_path_buf();
    for part in parents {
        current.push(part);
        match fs::create_dir(&current) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(_) => return Err("path".into()),
        }
        checked_dir(&current)?;
    }
    let path = current.join(leaf);
    match platform::file_info(&path) {
        Ok(info) => {
            if info.reparse || !info.is_file || info.links != 1 {
                return Err("path".into());
            }
            Ok(false)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            match OpenOptions::new().write(true).create_new(true).open(&path) {
                Ok(_) => Ok(true),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => Ok(false),
                Err(_) => Err("path".into()),
            }
        }
        Err(_) => Err("path".into()),
    }
}
