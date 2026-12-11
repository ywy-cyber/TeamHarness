# R2: legacy task control decision

Ports only `Tasks.control` from `src/domain/tasks.mjs`. The caller supplies an existing, non-deleted task's status (or `None`), the action, and a snapshot predicate for live dependents that is queried only when deletion is otherwise allowed. Accepted decisions require exactly one task write, including `Keep` (the original record is written unchanged); rejected decisions return a code/message and no write intent. `pause_requested` and `cancel_requested` are not stop confirmations. This slice has no actor authorization check in Node; integration must preserve the surrounding authorization boundary, not infer permission from a successful decision. `stopped`, versioning, dispatch, V2 tasks, SQLite transactions and production routing are outside this slice.

The test imports the real Node class and records its store calls; it compares full returned records, error codes/messages, dependency-list access, and exact ordered writes against the Rust example, carrying state forward between actions. The recording store is not a SQLite rollback test.

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g40-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/task-control/Cargo.toml --example differential
RUST_TASK_CONTROL_DIFF="$CARGO_TARGET_DIR/debug/examples/differential" node --test tests/rust-task-control.test.mjs
```
