use std::ffi::{CStr, CString};
use std::fs::File;
use std::io::Read;
use std::mem::MaybeUninit;
use std::os::fd::{AsFd, AsRawFd, BorrowedFd, FromRawFd};
use std::os::unix::fs::MetadataExt;

pub const MAX_BYTES: usize = 30_000;
const FLAGS: libc::c_int = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;

#[derive(Debug, PartialEq, Eq)]
pub enum ReadError {
    InvalidPath,
    NotFound,
    Denied,
    TooLarge,
    InvalidUtf8,
    Changed,
}

fn lookup_error() -> ReadError {
    if std::io::Error::last_os_error().raw_os_error() == Some(libc::ENOENT) { ReadError::NotFound }
    else { ReadError::Denied }
}

fn open(parent: BorrowedFd<'_>, name: &CStr, flags: libc::c_int) -> Result<File, ReadError> {
    let descriptor = unsafe { libc::openat(parent.as_raw_fd(), name.as_ptr(), flags) };
    if descriptor < 0 {
        return Err(lookup_error());
    }
    Ok(unsafe { File::from_raw_fd(descriptor) })
}

fn regular_entry(parent: BorrowedFd<'_>, name: &CStr) -> Result<libc::stat, ReadError> {
    let mut stat = MaybeUninit::<libc::stat>::uninit();
    if unsafe { libc::fstatat(parent.as_raw_fd(), name.as_ptr(), stat.as_mut_ptr(), libc::AT_SYMLINK_NOFOLLOW) } != 0 {
        return Err(lookup_error());
    }
    let stat = unsafe { stat.assume_init() };
    if stat.st_mode & libc::S_IFMT != libc::S_IFREG || stat.st_nlink != 1 {
        return Err(ReadError::Denied);
    }
    Ok(stat)
}

pub fn read_workspace(root: BorrowedFd<'_>, relative: &str) -> Result<String, ReadError> {
    read_workspace_bounded(root, relative, MAX_BYTES)
}

pub fn read_workspace_bounded(root: BorrowedFd<'_>, relative: &str, max_bytes: usize) -> Result<String, ReadError> {
    if relative.len() > 1024 || relative.split('/').count() > 16 {
        return Err(ReadError::InvalidPath);
    }
    let mut parts = relative.split('/').map(|part| {
        if part.len() > 255 || matches!(part, "" | "." | "..") {
            return Err(ReadError::InvalidPath);
        }
        CString::new(part).map_err(|_| ReadError::InvalidPath)
    }).collect::<Result<Vec<_>, _>>()?;
    let leaf = parts.pop().ok_or(ReadError::InvalidPath)?;
    let mut parent = open(root, c".", FLAGS | libc::O_DIRECTORY)?;
    let device = parent.metadata().map_err(|_| ReadError::Denied)?.dev();
    let mut ancestors = Vec::with_capacity(parts.len());
    for part in &parts {
        let next = open(parent.as_fd(), part, FLAGS | libc::O_DIRECTORY)?;
        let metadata = next.metadata().map_err(|_| ReadError::Denied)?;
        if metadata.dev() != device { return Err(ReadError::Denied); }
        ancestors.push((parent, metadata.ino()));
        parent = next;
    }
    let entry = regular_entry(parent.as_fd(), &leaf)?;
    let mut file = open(parent.as_fd(), &leaf, FLAGS).map_err(|e| if e == ReadError::NotFound { ReadError::Changed } else { e })?;
    let before = file.metadata().map_err(|_| ReadError::Denied)?;
    if !before.is_file() || before.dev() != device || before.nlink() != 1
        || entry.st_dev as u64 != device || entry.st_ino as u64 != before.ino() {
        return Err(ReadError::Denied);
    }
    if before.len() > max_bytes as u64 { return Err(ReadError::TooLarge); }
    let mut content = Vec::new();
    (&mut file).take((max_bytes + 1) as u64).read_to_end(&mut content).map_err(|_| ReadError::Denied)?;
    if content.len() > max_bytes { return Err(ReadError::TooLarge); }
    let after = file.metadata().map_err(|_| ReadError::Denied)?;
    if after.nlink() != 1 || before.len() != after.len() || before.mtime() != after.mtime()
        || before.mtime_nsec() != after.mtime_nsec() || before.ctime() != after.ctime()
        || before.ctime_nsec() != after.ctime_nsec() || content.len() as u64 != after.len()
    {
        return Err(ReadError::Changed);
    }
    for (part, (ancestor, inode)) in parts.iter().zip(ancestors) {
        let actual = open(ancestor.as_fd(), part, FLAGS | libc::O_DIRECTORY).map_err(|_| ReadError::Changed)?;
        let metadata = actual.metadata().map_err(|_| ReadError::Denied)?;
        if metadata.dev() != device || metadata.ino() != inode { return Err(ReadError::Changed); }
    }
    let current = regular_entry(parent.as_fd(), &leaf).map_err(|_| ReadError::Changed)?;
    if current.st_dev as u64 != device || current.st_ino as u64 != after.ino() {
        return Err(ReadError::Changed);
    }
    String::from_utf8(content).map_err(|_| ReadError::InvalidUtf8)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink, path::PathBuf, time::{SystemTime, UNIX_EPOCH}};

    struct Fixture(PathBuf);

    impl Fixture {
        fn new() -> Self {
            let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
            let path = std::env::temp_dir().join(format!("teamharness-root-read-{}-{nonce}", std::process::id()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Fixture {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    #[test]
    fn pinned_root_and_bounded_utf8_files() {
        let fixture = Fixture::new();
        let root_path = fixture.0.join("root");
        fs::create_dir_all(root_path.join("nested")).unwrap();
        fs::write(root_path.join("nested/样本"), "合成内容").unwrap();
        fs::write(root_path.join("bad"), [0xff]).unwrap();
        fs::write(root_path.join("max"), vec![b'x'; MAX_BYTES]).unwrap();
        fs::write(root_path.join("large"), vec![b'x'; MAX_BYTES + 1]).unwrap();
        let root = File::open(&root_path).unwrap();
        fs::rename(&root_path, fixture.0.join("moved")).unwrap();
        fs::create_dir(&root_path).unwrap();
        assert_eq!(read_workspace(root.as_fd(), "nested/样本").unwrap(), "合成内容");
        assert_eq!(read_workspace(root.as_fd(), "bad"), Err(ReadError::InvalidUtf8));
        assert_eq!(read_workspace(root.as_fd(), "max").unwrap().len(), MAX_BYTES);
        assert_eq!(read_workspace(root.as_fd(), "large"), Err(ReadError::TooLarge));
    }

    #[test]
    fn denies_path_escape_and_nonregular_files() {
        let fixture = Fixture::new();
        let root_path = fixture.0.join("root");
        fs::create_dir(&root_path).unwrap();
        fs::write(fixture.0.join("outside"), "outside").unwrap();
        symlink(&fixture.0, root_path.join("dir-link")).unwrap();
        symlink(fixture.0.join("outside"), root_path.join("file-link")).unwrap();
        fs::hard_link(fixture.0.join("outside"), root_path.join("hard-link")).unwrap();
        let fifo = CString::new(root_path.join("fifo").as_os_str().as_encoded_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        let root = File::open(&root_path).unwrap();
        for path in ["", "../outside", "/outside", "dir//file", "./file", "file\0hidden"] {
            assert_eq!(read_workspace(root.as_fd(), path), Err(ReadError::InvalidPath));
        }
        for path in ["dir-link/outside", "file-link", "hard-link", "fifo"] {
            assert_eq!(read_workspace(root.as_fd(), path), Err(ReadError::Denied));
        }
    }
}
