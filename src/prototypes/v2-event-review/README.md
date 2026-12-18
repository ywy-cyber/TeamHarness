# R2 V2 event review（历史实验，不是当前会话功能）

The workbench reads event status and review history from `GET /api/v2/state`. Agents request closure through `team_event(action=request)` and decide it through `team_event(action=decide)`. The Rust snapshot planner covers `proposed` or `working` → `review_pending` → `working` on rejection or `done` on approval. It checks the designated reviewer, distinguishes a duplicate pending review from a finished review, and returns writes and notification only on success. Mounted and standalone events use the same rules. The linked task is read for the stream payload and search context.

## SQLite integration boundary

Build the snapshot and apply the plan inside the session Store's existing `BEGIN IMMEDIATE` transaction. Read the event, review or pending-review lookup, optional linked task, `R` counter and requester wait/agent state from that connection. Commit the ordered intents to `ledger_counter`, `ledger_review`, `ledger_event`, `stream`, `ledger_search`, `ledger_agent_wait` and `ledger_agent_state` as applicable. The `Stream` intent is one logical append. Insert the `stream` row first and use its generated sequence for the matching FTS row. The plan carries the summary as up to 400 JavaScript UTF-16 code units. Convert those units for SQLite TEXT at the adapter boundary.

Pass authenticated actor and roster values, schema-validated IDs and arguments, ledger-redacted evidence, and the clock and wait policy from the host. The host owns dispatch persistence and wake delivery, using the notification recipient and context from the returned plan. Direct event creation, task completion and wait expiry are outside this review slice.

## Regression tests

```sh
node --test tests/rust-pi-event-review.test.mjs tests/rust-host-event-review.test.mjs
```

The host regression builds the host and manual-dispatch binaries unless `RUST_HOST_REVIEW_BIN_DIR` points to prebuilt binaries.
