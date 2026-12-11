# Private G27 subprocess transport (offline)

The trusted caller supplies the verified, fixed absolute executable path and an open directory descriptor. The descriptor is inherited as child fd 3; neither the transport nor G28 opens the root by pathname. The child runs without arguments, shell, inherited environment or stderr logging. There is no fallback and no production caller.

`prepare({relativeRoot, filename})` returns a frozen offer for the held object. Obtain operator approval for that exact offer and scope before passing it to `confirm(offer)`; offer identity is not itself authorization. The grant token stays in the transport. Pass the active transport to G28 with the approved scope; do not disclose bytes without the caller's final authorization recheck. Revoking G28 closes and kills the dedicated helper rather than queuing a revoke behind a read. Await `transport.exited` before replacing it; do not restore old grants.

The transport implements the G27 README contract (one request in flight, 4,096-byte inbound and 192,000-byte outbound frames including LF). It rejects oversized data before decode/parse. Faults, timeout, abort and exit seal the channel. Explicit helper denials return no content. These are isolated process tests, not production authorization tests.

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g29-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/root-markdown-helper/Cargo.toml
ROOT_MARKDOWN_HELPER="$CARGO_TARGET_DIR/debug/root-markdown-helper" \
  node --test tests/root-markdown-{host,transport}.test.mjs
```
