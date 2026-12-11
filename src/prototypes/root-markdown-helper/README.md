# Root Markdown helper — integration contract

This executable is not wired into TeamHarness. Start the verified binary by absolute path, without shell or arguments, with minimal environment and private standard input/output pipes. Pass an already trusted directory descriptor as child FD 3 (Node `spawn` stdio slot 3). Establish this anchor outside candidate-controlled paths; never derive it from persisted role settings or accept a raw path from an agent. Keep the surrounding mount namespace trusted: the helper rejects device changes while descending, but device equality does not prove absence of same-device mount aliases.

Protocol: UTF-8 newline-delimited JSON, one outstanding request; limits include LF (4,096 bytes inbound and 192,000 bytes outbound). Success is `{"ok":true,"data":{...}}`; command denial is `{"ok":false,"error":"code"}`. Malformed JSON, partial or oversized frames, and IO failure are terminal. The host must enforce response limits before parsing and treat unexpected responses or exit as terminal.

| `op` | Other request fields | Success data |
|---|---|---|
| `prepare_grant` | `relative_root` (`.` or a bounded descent), `filename` (one Markdown basename) | `token`, `device`, `inode`, `filename` |
| `confirm_grant` | `token` | `{}` |
| `read` | `token` | `content` (UTF-8, at most 30,000 bytes) |
| `revoke` | `token` | `{}` |

One pending or active grant per process. The host binds the offer to a specific conversation, member, file and disclosure policy, and obtains trusted operator approval of the *held object* before `confirm_grant`. Device/inode are offer metadata, not proof of authorization or a restoration key. Preparing a grant holds the opened directory; confirmation does not reopen by path. The grant binds a filename, not immutable content or a specific file inode. Use only in approved roots with an appropriate mount and writer policy.

The host must invalidate its local epoch before revocation, suppress stale responses and recheck permission before forwarding content. The helper processes frames sequentially; a queued revoke cannot preempt a blocked read. Use a bounded host deadline (suggested one second per command), terminate on timeout, in-flight cancellation or protocol fault, and await exit before replacement. Never persist or replay authority. Both host and helper restart must require a new operator confirmation; the helper starts with no grant. Never expose the private protocol via a generic client/agent proxy or log tokens/content.

Offline verification from project root:

```sh
export CARGO_TARGET_DIR="$PWD/tmp/g27-target"
"$HOME/.cargo/bin/cargo" build --offline --locked --manifest-path src/prototypes/root-markdown-helper/Cargo.toml
ROOT_MARKDOWN_HELPER="$CARGO_TARGET_DIR/debug/root-markdown-helper" ROOT_MARKDOWN_TEST_DIR="$PWD/tmp" \
  node --test src/prototypes/root-markdown-helper/tests/protocol.mjs
```
