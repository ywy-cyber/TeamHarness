//! Windows path-based workspace IO for the host.
//!
//! The Unix host pins a root directory descriptor and walks with openat/fstatat.
//! Windows has no equivalent std API. Writes retain no-delete/no-write-sharing
//! handles for the checked ancestor directories through the operation. This is
//! still path-based, not an OS sandbox.

use crate::platform;
use crate::workspace_write::{MAX_BYTES, WriteMode};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

const FILE_SHARE_READ: u32 = 1;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;

pub fn validate_relative(relative: &str) -> Result<Vec<&str>, String> {
    if relative.is_empty() || relative.len() > 4096 || relative.contains('\0')
        || relative.starts_with('/') || relative.starts_with('\\')
        || relative.as_bytes().get(1) == Some(&b':')
    {
        return Err("path".into());
    }
    let parts: Vec<&str> = relative.split(['/', '\\']).collect();
    if parts.iter().any(|part| part.is_empty() || *part == "." || *part == ".."
        || part.len() > 255 || part.ends_with(['.', ' '])
        || part.chars().any(|ch| ch.is_control() || ":<>\"|?*".contains(ch)))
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

pub fn read_text(root: &Path, relative: &str, max_bytes: usize) -> Result<String, String> {
    let parts = validate_relative(relative)?;
    let Some((leaf, parents)) = parts.split_last() else { return Err("path".into()) };
    if is_credentials(leaf) {
        return Err("path".into());
    }
    let parent = walk_parent(root, parents)?;
    let path = parent.join(leaf);
    let before = checked_file(&path)?;
    let file = File::open(&path).map_err(|error| if error.kind() == io::ErrorKind::NotFound {
        "path".to_owned()
    } else {
        "tool_permission".to_owned()
    })?;
    let metadata = file.metadata().map_err(|_| "tool_permission")?;
    if metadata.len() > max_bytes as u64 {
        return Err("output_limit".into());
    }
    let mut bytes = Vec::new();
    file.take((max_bytes + 1) as u64).read_to_end(&mut bytes).map_err(|_| "tool_permission".to_owned())?;
    if bytes.len() > max_bytes {
        return Err("output_limit".into());
    }
    let after = platform::file_info(&path).map_err(|_| "tool_permission".to_owned())?;
    if after.reparse || !after.is_file || after.links != 1 || after.identity != before.identity {
        return Err("tool_permission".into());
    }
    String::from_utf8(bytes).map_err(|_| "not_text".to_owned())
}

fn hold_directory(path: &Path) -> io::Result<File> {
    let file = OpenOptions::new().read(true).share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS).open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::from(io::ErrorKind::PermissionDenied));
    }
    Ok(file)
}

pub fn write_workspace(root: &Path, root_identity: (u64, u64), relative: &str, content: &[u8], mode: WriteMode)
    -> Result<usize, String>
{
    if content.len() > MAX_BYTES {
        return Err("output_limit".into());
    }
    let parts = validate_relative(relative)?;
    let Some((leaf, parents)) = parts.split_last() else { return Err("path".into()) };
    if is_credentials(leaf) {
        return Err("path".into());
    }
    let denied = |_: io::Error| "tool_permission".to_owned();
    let mut anchors = Vec::new();
    for ancestor in root.ancestors().collect::<Vec<_>>().into_iter().rev() {
        anchors.push(hold_directory(ancestor).map_err(denied)?);
    }
    if platform::file_identity(anchors.last().ok_or("tool_permission")?).map_err(denied)? != root_identity {
        return Err("tool_permission".into());
    }
    let mut path = root.to_path_buf();
    for part in parents {
        path.push(part);
        let directory = match hold_directory(&path) {
            Ok(directory) => directory,
            Err(error) if error.kind() == io::ErrorKind::NotFound && mode == WriteMode::Parents => {
                match fs::create_dir(&path) {
                    Ok(()) => {}
                    Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
                    Err(error) => return Err(denied(error)),
                }
                hold_directory(&path).map_err(denied)?
            }
            Err(error) => return Err(denied(error)),
        };
        if platform::file_identity(&directory).map_err(denied)?.0 != root_identity.0 {
            return Err("tool_permission".into());
        }
        anchors.push(directory);
    }
    path.push(leaf);
    let previous = match platform::file_info(&path) {
        Ok(info) => {
            if info.reparse || !info.is_file || info.links != 1 {
                return Err("tool_permission".into());
            }
            Some(info.identity)
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound && mode != WriteMode::Existing => None,
        Err(_) => return Err("path".into()),
    };
    let mut file = OpenOptions::new().write(true).share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT).create_new(previous.is_none())
        .open(&path).map_err(denied)?;
    let metadata = file.metadata().map_err(denied)?;
    let (identity, links) = platform::file_identity_and_links(&file).map_err(denied)?;
    if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || links != 1 || identity.0 != root_identity.0 || previous.is_some_and(|prior| prior != identity)
    {
        return Err("tool_permission".into());
    }
    file.set_len(0).and_then(|()| file.write_all(content)).map_err(denied)?;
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
