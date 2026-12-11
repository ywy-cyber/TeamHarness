# R2 legacy Team transitions

`reply` advances an existing legacy Team proposal; `decide` plans trusted-local-user decisions. Each result is a value plus an ordered list of record replacements. Rejections and idempotent replays have no writes. The successor plan preserves Node's sequence write, initial successor write, continuation write, parent write, and Team write, in that order. Successor readiness delegates to frozen G44 via a Cargo path dependency.

The offline contract supplies canonical legacy record snapshots (including complete proposal history), serialized-input fingerprints calculated by the trusted caller using the existing Node rules, a fresh successor ID, a timestamp and the current task sequence. Fingerprints, time, ID allocation, trusted-user authentication and transactional application of a plan are not implemented by this crate. Inherited task defaults/paths/dependency graph are assumed already valid and canonical; arbitrary damaged records and JavaScript coercion are outside this slice.

The differential runs real `Teams.reply` and `Teams.userDecision` plus `Tasks.continuationReady` on a recording store with JSON persistence boundaries. The Node-generated successor ID is supplied to Rust as allocator input. The comparison checks full values, exact ordered writes and refusal text; the previous-table JSON suffix is compared structurally, not by object-key serialization order. No SQLite or live access.

Still outside this slice: `Teams.open` allocation/linking, routing and typed stream actions, runnable-item selection and production integration. V2 ledger rules are separate. This is not an R2 exit claim.

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g46-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/legacy-team-domain/Cargo.toml --example differential
RUST_LEGACY_TEAM_DIFF="$CARGO_TARGET_DIR/debug/examples/differential" node --test tests/rust-legacy-team-domain.test.mjs
```
