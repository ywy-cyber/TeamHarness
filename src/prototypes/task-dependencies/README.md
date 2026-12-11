# R2: legacy task dependency replacement

Ports the dependency-only branch of `Tasks.update`: editable status, existing review/session scope locks, dependency-array uniqueness, missing/deleted references, and the first cycle in DFS order. Traversal uses the proposed edges for the target and the existing snapshot for other nodes. Success yields one replace intent; errors carry the existing code/message and yield no intent. Shared subgraphs are not cycles.

Scope: string task IDs, live graph records with dependency arrays, and otherwise valid canonical task records. A non-array patch is a modeled rejection; array entries that require JavaScript coercion, other patch fields, item graphs, and unrelated record validation are outside this slice. Review/session gates protect the old scope; this is not an actor-authorization or SQLite transaction test. The differential driver applies each successful intent to an in-memory snapshot and compares results, errors, read order and exact writes against the actual Node `Tasks.update`, via a recording store. No live caller.

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g42-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/task-dependencies/Cargo.toml --example differential
RUST_TASK_DEPS_DIFF="$CARGO_TARGET_DIR/debug/examples/differential" node --test tests/rust-task-dependencies.test.mjs
```
