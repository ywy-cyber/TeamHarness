# Node role-file read host (offline prototype)

One instance owns one private transport for one trusted, already-bound session/member/binding/generation. Neither the host nor its transport read API accepts a filesystem path. The transport is injected; this module does not launch a process, grant a permission, or define a Rust wire format.

The local transport contract is `read({signal})` returning text (or rejecting), `closed` as an `AbortSignal` aborted on process/channel loss, and synchronous `close()` to dispose of the dedicated channel. A transport must correlate reads to replies and validate frames before resolving. The host permits one outstanding read; revocation, lost channel, invalid reply or timeout permanently closes the instance. A late result cannot reopen it. A new generation needs a fresh, independently authorized channel; the caller must revoke on lifecycle changes and recheck authorization before any production use of returned bytes.

Offline unit test: `node --test tests/root-markdown-host.test.mjs`.
