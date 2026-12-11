# R2 legacy task domain: review, version, successor readiness

This is the shared legacy task-domain entry: it re-exports the frozen G40 control and G42 dependency APIs via path dependencies without modifying either implementation. The differential sequence exercises G40 rework control in the middle of review; G42 keeps its existing independent oracle. Prefer adding adjacent legacy decisions here rather than creating a parallel facade.

New rules consume existing live, well-formed task/Team/session snapshots with string IDs, scalar `info`/revision fields, boolean flags and acyclic continuation links. They port `continuationReady`, item authorization/currentness, `teamReady`, `reviewItem`, and `accept`. A successful mutation produces a replacement task record; refusal produces no write. The test compares actual Node `Tasks` outputs, error codes/messages and exact writes across a sequence. External Team version, decision, and session changes are supplied as explicit fixture events, not presented as migrated Team commands.

**R2 exit gaps:** legacy `Team.reply` proposal/version/round transitions and envelope/idempotency rules; `Team.decide` authorization, decision persistence, successor creation and invalidation, and runnable-item selection; remaining legacy `Tasks` creation/claim, resource admission, submit/stopped, and `reworkItem` result invalidation. V2 ledger task/item version, dependency, and acceptance are a separate model and are not covered here. No SQLite, production wiring or cutover evidence.

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g44-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/task-domain/Cargo.toml --example differential
RUST_TASK_DOMAIN_DIFF="$CARGO_TARGET_DIR/debug/examples/differential" node --test tests/rust-task-domain.test.mjs
```
