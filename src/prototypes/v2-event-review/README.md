# R2 V2 event review

The workbench reads event status and review history from `GET /api/v2/state`. Agents request closure through `satisfy_item` and decide it through `review_item`. The Rust snapshot planner covers `proposed` or `working` → `review_pending` → `working` on rejection or `done` on approval. It checks the designated reviewer, distinguishes a duplicate pending review from a finished review, and returns writes and notification only on success. Mounted and standalone events use the same rules. The linked task is read for the stream payload and search context.

## SQLite integration boundary

Build the snapshot and apply the plan inside the session Store's existing `BEGIN IMMEDIATE` transaction. Read the event, review or pending-review lookup, optional linked task, `R` counter and requester wait/agent state from that connection. Commit the ordered intents to `ledger_counter`, `ledger_review`, `ledger_event`, `stream`, `ledger_search`, `ledger_agent_wait` and `ledger_agent_state` as applicable. The `Stream` intent is one logical append. Insert the `stream` row first and use its generated sequence for the matching FTS row. The plan carries the summary as up to 400 JavaScript UTF-16 code units. Convert those units for SQLite TEXT at the adapter boundary.

Pass authenticated actor and roster values, schema-validated IDs and arguments, ledger-redacted evidence, and the clock and wait policy from the host. The existing host owns dispatch persistence and wake delivery, using the notification recipient and context from the returned plan. The adapter and its concurrency, rollback, and recovery checks are future integration work. The compatibility `Ledger.closeEvent` helper, direct event creation, task completion and wait expiry are outside this review slice.

## Offline differential

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g59-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/v2-event-review/Cargo.toml --example v2-event-review-differential
RUST_V2_EVENT_REVIEW_DIFF="$CARGO_TARGET_DIR/debug/examples/v2-event-review-differential" node --test tests/rust-v2-event-review.test.mjs
```

The fixture uses real Node tools, an in-memory SQLite Store, and the in-process state endpoint. It compares exact results, refusal text, notification metadata, ordered logical writes, and event/review/task projections. TEMP triggers capture the SQLite mutation order. The test independently checks that each stream entry has a matching FTS row. On refusals it checks SQLite `total_changes()` as well as the Rust write list. Seeded wait rows keep agent state consistent during workbench reads, which otherwise reconcile orphaned waits before returning state.
