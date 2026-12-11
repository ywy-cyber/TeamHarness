#![cfg(unix)]

use root_markdown::{MAX_BYTES, read_markdown};
use std::fs::{self, File};
use std::os::fd::AsFd;
use std::os::unix::fs::symlink;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let root = std::env::var_os("ROOT_MARKDOWN_TEST_DIR").map_or_else(std::env::temp_dir, PathBuf::from);
        loop {
            let candidate = root.join(format!("root-markdown-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
            match fs::create_dir(&candidate) {
                Ok(()) => return Self(candidate),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
                Err(error) => panic!("failed to create fixture: {error}"),
            }
        }
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

#[test]
fn replacing_ancestor_after_authorization_cannot_redirect_read() {
    let fixture = Fixture::new();
    let ancestor = fixture.0.join("parent");
    let root = ancestor.join("workspace");
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("role.md"), "authorized").unwrap();
    let authorized = File::open(&root).unwrap();
    fs::rename(&ancestor, fixture.0.join("moved")).unwrap();
    fs::create_dir_all(&root).unwrap();
    fs::write(root.join("role.md"), "replacement").unwrap();
    assert_eq!(read_markdown(authorized.as_fd(), "role.md").unwrap(), "authorized");
    assert_eq!(fs::read_to_string(root.join("role.md")).unwrap(), "replacement");
}

#[test]
fn rejects_escapes_symlinks_and_non_regular_objects() {
    let fixture = Fixture::new();
    let root = File::open(&fixture.0).unwrap();
    fs::write(fixture.0.join("plain.md"), "fixture").unwrap();
    symlink("plain.md", fixture.0.join("alias.md")).unwrap();
    fs::create_dir(fixture.0.join("dir.md")).unwrap();
    fs::hard_link(fixture.0.join("plain.md"), fixture.0.join("hard.md")).unwrap();
    for name in ["../plain.md", "/plain.md", "dir.md/file.md", "alias.md", "dir.md", "hard.md", "bad\0.md", "plain.txt"] {
        assert!(read_markdown(root.as_fd(), name).is_err(), "accepted {name:?}");
    }
}

#[test]
fn enforces_byte_limit_and_utf8() {
    let fixture = Fixture::new();
    let root = File::open(&fixture.0).unwrap();
    let target = fixture.0.join("bounded.MD");
    fs::write(&target, vec![b'a'; MAX_BYTES]).unwrap();
    assert_eq!(read_markdown(root.as_fd(), "bounded.MD").unwrap().len(), MAX_BYTES);
    fs::write(&target, vec![b'a'; MAX_BYTES + 1]).unwrap();
    assert!(read_markdown(root.as_fd(), "bounded.MD").is_err());
    fs::write(&target, [0xff]).unwrap();
    assert!(read_markdown(root.as_fd(), "bounded.MD").is_err());
}
