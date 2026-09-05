# Issue #94: exact final-reply completion

## Contract

Delivery is not task completion. A final reply must never implicitly complete
other delivered messages, including messages arriving while egress is in flight.

- Broker `hello_ack` advertises `completionScope: "exact-v1"`.
- Channel metadata exposes the durable row as `inbound_seq`.
- The `reply` tool accepts `completed_seqs`: 1–128 unique positive safe integers.
  A batch answer must name **all and only** its completed messages. Out-of-order
  answers and answers routed to another chat use the same explicit scope.
- When omitted, a shim final selects just the oldest unanswered row in that
  destination chat. `reply_to` only quotes a message; it does not choose scope.
- `final:false` closes nothing and cannot carry `completed_seqs`. A normal reply
  without any resolvable row remains non-final. `silent:true` means final
  completion without posting, requires a scope, and retains its historical
  precedence over `final:false` at the tool boundary.
- Before egress, the authenticated lane's scope is validated atomically as a
  selection: unknown, pending/unseen, foreign-lane, malformed, duplicate, empty,
  oversized, or ambiguous (`seq` plus `completed_seqs`) scopes fail without egress.
- Only after successful egress are the selected delivered rows marked answered,
  in one SQLite transaction. Failure leaves obligations and shim FIFO entries
  intact for retry. Success removes only selected FIFO entries across chats.
- Already answered rows with delivery evidence are accepted for lost-ack retries;
  this is idempotent **row closure**, not exactly-once external posting. A retry
  can post twice, and an egress timeout does not cancel a late platform send.

## Compatibility and rollout

New broker + old shim: legacy `seq` on a final means exactly one delivered row,
not a prefix or the whole lane. Missing-correlation finals fail closed. An old
shim cannot express a combined batch and must complete rows separately or upgrade.

New shim + old/unknown broker: completion is rejected locally unless the broker
advertises exactly `exact-v1`; do not send a scope an old broker might ignore and
then widen. Progress remains usable. Capability is reset on disconnect/reconnect.
Upgrade broker before shims. This change does not deploy or restart either side.

No schema migration. Replay still returns uncompleted eligible rows; explicit
batch completion prevents the historical stranded-backlog/duplicate-answer bug
without treating every delivered row as completed. Existing retention and
workflow one-shot replay rules are unchanged. `create_thread` and interactive
relay handoff paths are outside this final-reply fix.

## Isolated verification

```sh
bun test src/broker/inbox.test.ts src/broker/ipc.test.ts src/shim
bun node_modules/typescript/bin/tsc --noEmit
git diff --check
```

Tests use in-memory SQLite, temporary sockets, fake platform egress, fake broker
peers, and real stdio shim children. They do not start a real daemon, tmux, or
Claude. Capability fixtures cover legacy absence, unknown versions, and exact-v1.
Coverage includes legacy singleton, explicit replay batch, out-of-order batch,
A-final/B-still-owed, egress delivery races/failures/retry, progress, silent,
cross-chat selection, quote independence, malformed scopes, and replay exclusion.

The package `typecheck` command can select an obsolete `node` from PATH on this
host; invoking the installed TypeScript CLI with Bun checks the same tsconfig
without changing runtime installations or the shared dependency checkout.
