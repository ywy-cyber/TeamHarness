# R4 Rust orchestration slice

From the repository root, compare the same frozen cases on both runtimes:

```sh
node tests/r4-runtime-fixture.mjs
CARGO_TARGET_DIR="$PWD/tmp/r4-rust-target" ~/.cargo/bin/cargo test --offline --locked --manifest-path src/prototypes/team-runtime/Cargo.toml -- --nocapture
```

`reduce` takes a conversation, timestamp and typed input and emits request/cancel effects. `apply` obtains state from `Store`, reads injected `Clock` once, and sends effects through `Executor` after mutation. The prototype assumes a serialized host; `MemoryStore` does not provide multi-process transactions or crash recovery. Tickets scope authority to conversation, generation, run and turn. Cancel effects tell the executor to stop, but the reducer rejects late callbacks even if the executor cannot cancel. Model effects carry only new preload fragments; an executor would retain earlier context while continuing a run.

`tests/g48.rs` reads frozen `tests/r4-runtime-fixtures.json` directly. It maps Node's `AbortSignal` observations to cancel effects, tool names/arguments to a closed domain enum, an interrupted completion to cancelled trace plus rejected callback, and provider message markers to the prompt/preload fragments in request effects. The second Node SQLite connection maps to a separate stop input against the same in-memory conversation, not to a simulated database connection. The mapping checks settled queues and unchanged state/effects after rejected callbacks.

No Node/Pi wire integration, live database, timers, tool batch handling, full permissions, or production routing. The committed event and explicit announcement are in-memory fixture projections; direct delivery beyond the late-tool gate is not part of this slice. The mention parser covers the G48 chat slice, not all Node command/Unicode behavior.
