# R4 manual-dispatch candidate

Run `node src/prototypes/team-runtime-candidate/verify.mjs` from the project root. It builds both Rust artifacts offline with their lockfiles, creates a synthetic SQLite replica from the Node schema, and reads it back after the Rust scenario. JS does not drive business transitions or write the expected outcome.

The candidate passes G50 request effects to the actual G49 binary for atomic enqueue/claim. A G50 cancel decision advances the persisted epoch and discards older dispatches in one Rust SQLite transaction. Terminal callbacks must pass the persisted claim gate in their write transaction; on clean reopen the reducer starts with the persisted epoch as its base, allowing a new claim without re-authorizing the old ticket. The executor is an injected terminal result, not a model. The G49 PID is short-lived and not an ownership lease for a production worker.

Scope: serialized, synthetic single-agent path with no bound runtime session; reopening closes and opens the SQLite connection and rebuilds the reducer. Outstanding work fails closed instead of being replayed. No active-run recovery, wait rescheduling, tool-effect replay, production integration, or general G50 parity claim. The additional G48 mapping test checks that ordinary chat emits no Cancel before targeted chat; G48 and G50 are unchanged.
