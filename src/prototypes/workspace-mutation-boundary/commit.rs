#![cfg(unix)]

use std::ffi::{CStr, CString};
use std::fs::{self, DirBuilder, File};
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::path::PathBuf;
use std::sync::Mutex;
use std::sync::atomic::{AtomicU64, Ordering};

const LIMIT: usize = 20_000;
static NEXT: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, PartialEq)]
enum Denied {
    ExclusiveRootUnproven,
    InvalidLeaf,
    Revoked,
    Conflict,
    UnsafeFile,
    Limit,
    Injected,
    Io(io::ErrorKind),
}

impl From<io::Error> for Denied {
    fn from(error: io::Error) -> Self {
        Self::Io(error.kind())
    }
}

enum Root<'a> {
    Unverified,
    FixtureExclusive(&'a File),
}

fn nonce() -> String {
    format!("{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed))
}

fn open(root: &File, name: &CStr, flags: libc::c_int) -> io::Result<File> {
    let descriptor = unsafe {
        libc::openat(root.as_raw_fd(), name.as_ptr(), flags | libc::O_CLOEXEC | libc::O_NOFOLLOW, 0o600 as libc::c_int)
    };
    if descriptor < 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(unsafe { File::from_raw_fd(descriptor) })
    }
}

struct Stage<'a> {
    root: &'a File,
    name: CString,
    armed: bool,
}

impl Drop for Stage<'_> {
    fn drop(&mut self) {
        if self.armed {
            unsafe { libc::unlinkat(self.root.as_raw_fd(), self.name.as_ptr(), 0) };
        }
    }
}

fn commit(
    root: Root<'_>,
    generation: &Mutex<u64>,
    ticket: u64,
    leaf: &str,
    expected_edit_bytes: Option<&[u8]>,
    replacement: &[u8],
    before_rename: impl FnOnce() -> Result<(), Denied>,
) -> Result<(), Denied> {
    let Root::FixtureExclusive(root) = root else {
        return Err(Denied::ExclusiveRootUnproven);
    };
    if leaf.is_empty() || matches!(leaf, "." | "..") || leaf.contains('/') || leaf.starts_with(".stage-") {
        return Err(Denied::InvalidLeaf);
    }
    let leaf = CString::new(leaf).map_err(|_| Denied::InvalidLeaf)?;
    if replacement.len() > LIMIT {
        return Err(Denied::Limit);
    }
    let grant = generation.lock().map_err(|_| Denied::Revoked)?;
    if *grant != ticket {
        return Err(Denied::Revoked);
    }
    match open(root, &leaf, libc::O_RDONLY | libc::O_NONBLOCK) {
        Ok(existing) => {
            let meta = existing.metadata()?;
            if !meta.is_file() || meta.nlink() != 1 || meta.dev() != root.metadata()?.dev() {
                return Err(Denied::UnsafeFile);
            }
            if let Some(expected) = expected_edit_bytes {
                let mut actual = Vec::new();
                existing.take((LIMIT + 1) as u64).read_to_end(&mut actual)?;
                if actual.len() > LIMIT {
                    return Err(Denied::Limit);
                }
                if actual != expected {
                    return Err(Denied::Conflict);
                }
            }
        }
        Err(error) if error.kind() == io::ErrorKind::NotFound && expected_edit_bytes.is_none() => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Err(Denied::Conflict),
        Err(error) if error.raw_os_error() == Some(libc::ELOOP) => return Err(Denied::UnsafeFile),
        Err(error) => return Err(error.into()),
    }
    let name = CString::new(format!(".stage-{}", nonce())).unwrap();
    let mut file = open(root, &name, libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL)?;
    let mut staged = Stage { root, name, armed: true };
    file.write_all(replacement)?;
    file.sync_all()?;
    before_rename()?;
    if unsafe { libc::renameat(root.as_raw_fd(), staged.name.as_ptr(), root.as_raw_fd(), leaf.as_ptr()) } < 0 {
        return Err(io::Error::last_os_error().into());
    }
    staged.armed = false;
    drop(grant);
    Ok(())
}

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!("th-mutation-{}", nonce()));
        DirBuilder::new().mode(0o700).create(&path).unwrap();
        Self(path)
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn commit_changes_name_atomically_and_precommit_failure_preserves_old_inode() {
    let fixture = Fixture::new();
    let root = File::open(&fixture.0).unwrap();
    let path = fixture.0.join("entry");
    let generation = Mutex::new(4);
    let attempt = |expected, content, fail| {
        commit(Root::FixtureExclusive(&root), &generation, 4, "entry", expected, content, || {
            if fail { Err(Denied::Injected) } else { Ok(()) }
        })
    };
    assert_eq!(attempt(None, b"before", false), Ok(()));
    let mut old = File::open(&path).unwrap();
    let old_inode = old.metadata().unwrap().ino();
    assert_eq!(attempt(Some(b"before"), b"after", true), Err(Denied::Injected));
    assert_eq!(fs::metadata(&path).unwrap().ino(), old_inode);
    assert_eq!(fs::read(&path).unwrap(), b"before");
    assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 1);
    assert_eq!(attempt(Some(b"stale"), b"after", false), Err(Denied::Conflict));
    assert_eq!(attempt(Some(b"before"), b"after", false), Ok(()));
    assert_ne!(fs::metadata(&path).unwrap().ino(), old_inode);
    assert_eq!(fs::read(path).unwrap(), b"after");
    let mut held_bytes = Vec::new();
    old.read_to_end(&mut held_bytes).unwrap();
    assert_eq!(held_bytes, b"before");
}

#[test]
fn token_revoke_and_commit_share_one_linearization_gate() {
    let fixture = Fixture::new();
    let root = File::open(&fixture.0).unwrap();
    let generation = Mutex::new(4);
    let attempt = |ticket, bytes| {
        commit(Root::FixtureExclusive(&root), &generation, ticket, "entry", None, bytes, || {
            assert!(matches!(generation.try_lock(), Err(std::sync::TryLockError::WouldBlock)));
            Ok(())
        })
    };
    assert_eq!(attempt(4, b"first"), Ok(()));
    *generation.lock().unwrap() = 5;
    assert_eq!(attempt(4, b"old"), Err(Denied::Revoked));
    assert_eq!(fs::read(fixture.0.join("entry")).unwrap(), b"first");
    assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 1);
}

#[test]
fn a_private_mode_and_held_fd_do_not_prove_namespace_exclusivity() {
    let fixture = Fixture::new();
    let original = fixture.0.join("root");
    let moved = fixture.0.join("moved");
    DirBuilder::new().mode(0o700).create(&original).unwrap();
    let held = File::open(&original).unwrap();
    fs::rename(&original, &moved).unwrap();
    assert_eq!(held.metadata().unwrap().ino(), fs::metadata(&moved).unwrap().ino());
    assert_eq!(held.metadata().unwrap().mode() & 0o777, 0o700);
    assert!(!original.exists());
    let denied = commit(Root::Unverified, &Mutex::new(4), 4, "entry", None, b"never", || unreachable!());
    assert_eq!(denied, Err(Denied::ExclusiveRootUnproven));
    assert_eq!(fs::read_dir(&moved).unwrap().count(), 0);
}

#[test]
fn fixture_boundary_denies_subpaths_symlinks_and_hardlinks_without_staging() {
    let fixture = Fixture::new();
    let root = File::open(&fixture.0).unwrap();
    let target = fixture.0.join("target");
    fs::write(&target, b"sentinel").unwrap();
    std::os::unix::fs::symlink(&target, fixture.0.join("symbolic")).unwrap();
    fs::hard_link(&target, fixture.0.join("hard")).unwrap();
    for (leaf, expected) in [("nested/item", Denied::InvalidLeaf), ("symbolic", Denied::UnsafeFile), ("hard", Denied::UnsafeFile)] {
        assert_eq!(commit(Root::FixtureExclusive(&root), &Mutex::new(4), 4, leaf, None, b"never", || unreachable!()), Err(expected));
    }
    assert_eq!(fs::read(target).unwrap(), b"sentinel");
    assert_eq!(fs::read_dir(&fixture.0).unwrap().count(), 3);
}
