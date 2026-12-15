# SQLite Windows x64 vendor

Official SQLite 3.55.0 Windows x64 DLL package from
<https://www.sqlite.org/2026/sqlite-dll-win-x64-3550000.zip> (public domain).

- `sqlite3.dll` SHA-256: `1F6993A4EB45403B6BF7145A1F08193634AEA21B69B84EE8CE5CE2861E7AC94D`
- `sqlite3.def` is the official export list shipped in that zip.
- `sqlite3.lib` was generated locally from `sqlite3.def` with MSVC `lib.exe`
  (`/machine:x64 /name:sqlite3.dll`, Library Manager 14.44.35222.0), SHA-256:
  `A3F23FF345141C1C53ADE0EF6CFEB806515778A4A71EC9D9695B9568A8797BA6`.

The Rust prototypes link the system `sqlite3` on Unix; on Windows their
`build.rs` points rustc at this directory and copies `sqlite3.dll` beside the
built test/binary so cargo tests can run locally.
