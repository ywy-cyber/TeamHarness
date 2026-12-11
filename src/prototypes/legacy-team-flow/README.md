# R2 legacy Team flow

An offline composition of legacy `Teams.open`, routing (`handoff`, user chat, next-actor consumption), and runnable-item selection. `inspect` mirrors the legacy GET projection. The first proposal, subsequent proposals, decisions, and successor readiness reuse the frozen G46 crate via Cargo path (transitively G44); there is no second transition implementation. Open plans write the Team then link its parent, and replay/rejections write nothing. Routing decisions produce typed stream records and a single Team replacement; reads have no writes.

The differential calls the current `Application.route` for `/api/team/*`, and the actual domain methods for internal routing and successor readiness. It applies each Rust plan in order to the Rust snapshot and independently uses a recording JSON-persistence store for Node. Both sides receive the same sequence. It compares full results, exact rejection code/text and ordered writes, including the five successor writes. A fixed clock and Node-generated IDs/fingerprints are supplied as trusted boundaries; Rust does not implement their allocation or verification. Fixtures contain canonical stored records and Unicode scalar strings (no isolated UTF-16 surrogates). The API dispatch/redaction and authorization shell are not covered.

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g51-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/legacy-team-flow/Cargo.toml --example legacy-team-flow-differential
RUST_LEGACY_TEAM_FLOW_DIFF="$CARGO_TARGET_DIR/debug/examples/legacy-team-flow-differential" node --test tests/rust-legacy-team-flow.test.mjs
```

Still outside this slice: ordinary agent chat and chat-context projection, runtime dispatch and admission, transactional storage and authentication/allocator integration, and the remaining task lifecycle rules. No SQLite or live access. V2 is separate. This is not the R2 exit gate.
