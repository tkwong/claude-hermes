# Schedule creation identity (issue #96, phase 2)

## Contract

`schedule_task` MCP calls should always pass `creation_key`: a nonblank string, at most
256 characters, identifying an intended recurring duty **within the authenticated
lane**. Choose a stable descriptive duty key (or an original durable request ID
plus a duty discriminator), persist it in the task/conversation, and reuse it on
lost-ACK retries, reconnects and inbox replay. Do not derive it from the transient
MCP request ID, socket `rpcId`, time or a fresh UUID on each attempt. An intentional
second schedule, even with identical contents, must use a different key. A key is
not an inferred natural-language identity: callers changing keys cannot be deduped.

The broker uses the hello-bound lane, never the supplied frame session key. Its
SQLite `schedule_creations` primary key is `(session_key, creation_key)`. An
IMMEDIATE transaction atomically stores the schedule and its immutable creation
receipt. Same key + same payload returns the original ID and original first-fire
time, even after restart, advancement, cancellation or expiry. Retries consume no
additional capacity. Receipts survive deletion so stale replay never resurrects a
cancelled duty; use `list_schedules` for current state, and a new key to recreate.

Payload equality compares resolved chat, source, cwd, spec, trimmed prompt and
parsed expiry (missing/null are equivalent). Different payload under an existing
key fails without modification. Route changes therefore fail closed rather than
silently moving a schedule. Spec strings are compared exactly; semantically equal
spellings need not be accepted as equal. Keys are case/whitespace sensitive (only
entirely blank keys are invalid). Malformed explicit keys fail closed.

The key is **optional for one release**, then required. Omitting it registers the
schedule on the legacy unguarded path and warns on the shim's stderr; a retry or a
replay can then duplicate the duty. Only a key that was actually supplied is
validated — the alternative, refusing a call with no key, would turn a shim/broker
version skew into a lane losing its recurring duty outright, which is the worse of
the two failures.

## Migration and mixed versions

`openInbox` adds `schedule_creations` via `CREATE TABLE IF NOT EXISTS`; existing
schedule/inbox rows and IDs are untouched. No existing rows are backfilled: their
original operation identity is unknowable. Existing duplicate schedules require
operator review/cancellation, not automatic deletion. Receipts intentionally have
no foreign key to schedules and currently have no retention/GC policy; dropping
receipts loses replay protection. Include the table in DB backups.

Upgrade broker before shim. A new broker advertises `scheduleCreationVersion: 1`
in `hello_ack`; the shim mirrors that capability and clears it on disconnect, so a
capability learnt from one broker never leaks into the next connection. Against a
broker that advertises nothing the shim still sends the duty — the extra field is
ignored by old brokers — and warns that the creation is unguarded. Old shims /
direct callers omitting the key likewise retain legacy non-idempotent creation
behavior; this is compatibility, **not** an exactly-once guarantee for legacy
clients. Recycle/upgrade callers before claiming coverage.
Rollback leaves the additive table intact but old code does not enforce receipts.

This change does not alter inbox completion, recurring slot deduplication, or
external-effect delivery, and does not include the separate PR #95 changes.

## Isolated verification

Tests use memory/temp SQLite and temporary Unix sockets. The real shim integration
spawns only the MCP shim, not Claude/tmux/a daemon or external messages.

```
bun test src/broker/schedule-creation.test.ts src/broker/schedules.test.ts src/broker/ipc.test.ts src/broker/inbox.test.ts src/shim/channel-shim.silent.test.ts src/shim/channel-shim.schedule-creation.test.ts
bun node_modules/typescript/bin/tsc --noEmit
git diff --check
```

The explicit Bun typecheck avoids the host's old Node interpreter selected by
`bun run typecheck`. This checks the repository tsconfig, not standalone files.
