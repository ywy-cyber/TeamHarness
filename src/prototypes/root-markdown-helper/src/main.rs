use serde_json::{Value, json};
use std::ffi::CString;
use std::fs::File;
use std::io::{self, BufRead, Read, Write};
use std::os::fd::{AsFd, AsRawFd, FromRawFd};
use std::os::unix::fs::MetadataExt;

const REQUEST_LIMIT: usize = 4096;
const RESPONSE_LIMIT: usize = 192_000;
const ANCHOR_FD: libc::c_int = 3;
const DIRECTORY_FLAGS: libc::c_int = libc::O_RDONLY | libc::O_DIRECTORY
    | libc::O_NOFOLLOW | libc::O_CLOEXEC;

struct Grant {
    token: String,
    root: File,
    filename: String,
    confirmed: bool,
}

fn owned_descriptor(fd: libc::c_int) -> io::Result<File> {
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_fd(fd) })
}

fn token() -> Result<String, &'static str> {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|_| "unavailable")?;
    Ok(bytes.iter().map(|byte| format!("{byte:02x}")).collect())
}

fn valid_filename(name: &str) -> bool {
    name.len() <= 123
        && name.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && name.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
        && name.rsplit_once('.').is_some_and(|(_, suffix)| suffix.eq_ignore_ascii_case("md"))
}

fn open_root(anchor: &File, relative: &str) -> Result<File, &'static str> {
    let device = anchor.metadata().map_err(|_| "root_denied")?.dev();
    let mut root = anchor.try_clone().map_err(|_| "root_denied")?;
    if relative == "." {
        return Ok(root);
    }
    if relative.len() > 1024 || relative.split('/').count() > 16 {
        return Err("root_denied");
    }
    for part in relative.split('/') {
        if part.is_empty() || matches!(part, "." | "..") || part.len() > 255 {
            return Err("root_denied");
        }
        let name = CString::new(part).map_err(|_| "root_denied")?;
        root = owned_descriptor(unsafe { libc::openat(root.as_raw_fd(), name.as_ptr(), DIRECTORY_FLAGS) })
            .map_err(|_| "root_denied")?;
        if root.metadata().map_err(|_| "root_denied")?.dev() != device {
            return Err("root_denied");
        }
    }
    Ok(root)
}

fn dispatch(anchor: &File, grant: &mut Option<Grant>, request: Value) -> Result<Value, &'static str> {
    let object = request.as_object().ok_or("invalid_request")?;
    let string = |field: &str| object.get(field).and_then(Value::as_str).ok_or("invalid_request");
    let operation = string("op")?;
    match operation {
        "prepare_grant" if object.len() == 3 => {
            if grant.is_some() {
                return Err("grant_exists");
            }
            let filename = string("filename")?;
            if !valid_filename(filename) {
                return Err("invalid_filename");
            }
            let root = open_root(anchor, string("relative_root")?)?;
            let identity = root.metadata().map_err(|_| "root_denied")?;
            let token = token()?;
            let response = json!({"token": token, "device": identity.dev().to_string(),
                "inode": identity.ino().to_string(), "filename": filename});
            *grant = Some(Grant { token, root, filename: filename.into(), confirmed: false });
            Ok(response)
        }
        "confirm_grant" | "read" | "revoke" if object.len() == 2 => {
            let token = string("token")?;
            let current = grant.as_mut().filter(|current| current.token == token).ok_or("grant_denied")?;
            match operation {
                "confirm_grant" if !current.confirmed => {
                    current.confirmed = true;
                    Ok(json!({}))
                }
                "read" if current.confirmed => {
                    let content = root_markdown::read_markdown(current.root.as_fd(), &current.filename)
                        .map_err(|_| "read_denied")?;
                    Ok(json!({"content": content}))
                }
                "revoke" => {
                    *grant = None;
                    Ok(json!({}))
                }
                _ => Err("grant_denied"),
            }
        }
        _ => Err("invalid_request"),
    }
}

fn serve(anchor: &File, mut input: impl BufRead, mut output: impl Write) -> io::Result<()> {
    let mut grant = None;
    let mut frame = Vec::new();
    loop {
        frame.clear();
        if (&mut input).take((REQUEST_LIMIT + 1) as u64).read_until(b'\n', &mut frame)? == 0 {
            return Ok(());
        }
        if frame.len() > REQUEST_LIMIT || frame.last() != Some(&b'\n') {
            return Err(io::Error::other("invalid frame"));
        }
        let request = serde_json::from_slice(&frame).map_err(|_| io::Error::other("invalid JSON"))?;
        let response = match dispatch(anchor, &mut grant, request) {
            Ok(data) => json!({"ok": true, "data": data}),
            Err(code) => json!({"ok": false, "error": code}),
        };
        let bytes = serde_json::to_vec(&response)?;
        if bytes.len() + 1 > RESPONSE_LIMIT {
            return Err(io::Error::other("response exceeds frame limit"));
        }
        output.write_all(&bytes)?;
        output.write_all(b"\n")?;
        output.flush()?;
    }
}

fn main() -> io::Result<()> {
    let anchor = owned_descriptor(unsafe { libc::fcntl(ANCHOR_FD, libc::F_DUPFD_CLOEXEC, 4) })?;
    if !anchor.metadata()?.is_dir() {
        return Err(io::Error::other("invalid anchor descriptor"));
    }
    unsafe { libc::close(ANCHOR_FD) };
    serve(&anchor, io::stdin().lock(), io::stdout().lock())
}
