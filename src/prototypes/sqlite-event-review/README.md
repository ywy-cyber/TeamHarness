# V2 event review SQLite transaction

The Rust adapter takes the G59 planner as a Cargo path dependency. It reads the active roster, event and linked task, review, counter and matching wait state after `BEGIN IMMEDIATE`. It applies the returned intents on the same connection, checks affected row counts, and returns the result and notification after commit. The stream append uses the generated sequence for its FTS entry.

The executable takes a Node-created fixture database with the `fixture:rust-event-review` marker. Its input uses authenticated actor names, typed tool arguments, redacted evidence, and a supplied clock. The executable returns notification metadata for the calling layer. Dispatch and wake delivery belong to Runtime. The adapter uses the system SQLite library with JSON operators and FTS5 trigram support.

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g63-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/sqlite-event-review/Cargo.toml
RUST_SQLITE_EVENT_REVIEW="$CARGO_TARGET_DIR/debug/teamharness-sqlite-event-review" node --test tests/rust-sqlite-event-review.test.mjs
```

The tests compare reopened SQLite rows with the real Node tool sequence, including the FTS index and linked task. A SQLite busy callback signals that Rust encountered the writer lock so Node can commit before Rust reads its snapshot. SQL triggers inject a stream append failure and both an exception and a zero-row update at the final agent-state write. Each failure is followed by a Node reopen and comparison with the preceding snapshot.
