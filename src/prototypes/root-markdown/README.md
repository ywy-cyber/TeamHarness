# Root-anchored Markdown reader

Offline Unix library prototype; not wired into TeamHarness. The caller must acquire and authorize the directory descriptor before supplying it. Do not reopen a workspace path on each request. The API accepts a single ASCII Markdown basename, so there are no intermediate path components to traverse after authorization.

The reader opens the child relative to the supplied descriptor without following a final symlink. It checks the opened object for regular-file type and a single link before reading, reads at most 30,001 bytes, and rejects oversized or invalid UTF-8 input. This does not provide an immutable snapshot against concurrent writes to the same regular file. It does not create a sandbox or authorize the initial root, mounts, or the file contents for disclosure. Live integration must separately enforce those policies.

From the project root, run `CARGO_TARGET_DIR="$PWD/tmp/root-markdown-g26-target" ROOT_MARKDOWN_TEST_DIR="$PWD/tmp" "$HOME/.cargo/bin/cargo" test --offline --locked --manifest-path src/prototypes/root-markdown/Cargo.toml`. The replacement test deterministically renames an ancestor after opening the authorized directory and checks that a replacement tree is not read.
