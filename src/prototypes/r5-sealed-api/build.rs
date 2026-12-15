use std::env;
use std::fs;
use std::path::PathBuf;

fn main() {
    println!("cargo:rerun-if-changed=../vendor/sqlite-win-x64/sqlite3.lib");
    println!("cargo:rerun-if-changed=../vendor/sqlite-win-x64/sqlite3.dll");
    if env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let manifest = PathBuf::from(env::var("CARGO_MANIFEST_DIR").expect("cargo manifest dir"));
    let vendor = manifest.join("../vendor/sqlite-win-x64");
    let library = vendor.join("sqlite3.lib");
    assert!(library.is_file(), "missing vendored SQLite import library: {}", library.display());
    println!("cargo:rustc-link-search=native={}", vendor.display());
    if let Some(out) = env::var_os("OUT_DIR") {
        let out = PathBuf::from(out);
        if let Some(profile) = out.ancestors().nth(3) {
            let target = profile.join("sqlite3.dll");
            if target != vendor.join("sqlite3.dll") {
                let _ = fs::copy(vendor.join("sqlite3.dll"), target);
            }
        }
    }
}
