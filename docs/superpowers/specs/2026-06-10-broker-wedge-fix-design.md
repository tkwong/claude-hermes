# Broker two-daemon / socket-wedge fix — design

**Date:** 2026-06-10
**Status:** approved (A+B+C), TDD implementation
**Branch:** feat/broker-poc

## Problem

A broker lane (long-running `claude --channels` in tmux + an MCP channel-shim)
can lose its AF_UNIX connection to the broker and never recover, going silently
mute. Observed live 2026-06-10: a lane's `reply`/`progress` tool calls looped on
`broker socket not connected`; the lane fell back to posting via Discord REST and
duplicated a message 3×; manual `launchctl kickstart` was required to clear it.

Three independent gaps combine:

1. **Socket theft** — `startBrokerIpc` unconditionally `unlink()`s the socket
   path before `bind`, with no liveness probe (`ipc.ts:277`). A second daemon
   that slips past the PID-file gate (stale/lost pidfile) steals the socket from
   a live incumbent, orphaning its shims.
2. **Wedged lane never self-heals (core)** — once a shim loses the socket it
   reconnect-loops; if the broker it reaches can't verify its token (new daemon /
   stolen socket) the hello is rejected, so the orphan never re-enters the IPC
   heartbeat's `conns` set and is never pinged/recycled. The supervisor sweep's
   only "live" branch (`sessions.ts`) fires on **dead tmux** (`!tmuxHasSession`);
   a wedged lane has a **live** tmux, so it is missed. It sits `state:"live"`
   with a frozen `lastPongAt` forever.
3. **No boot prune of dead daemons** — `kill -9` skips the SIGTERM cleanup, so a
   dead pid lingers in `daemons.json` (confirmed: pid 85452). Nothing prunes it
   at boot; only `--stop-all` culls dead rows.

## Fixes (three layers)

### Layer A — single-flight (prevent the theft + clean the registry)
- **A1 (`daemon-registry.ts` + `start.ts`):** add `pruneDeadDaemons()` —
  drop rows whose `process.kill(pid,0)` throws. Call it in
  `checkStartupPreconditions` **after** `migrateGlobalRegistry` (so freshly
  migrated dead rows are pruned too). Exclude `process.pid` /
  `HERMES_PARENT_PID`.
- **A2 (`ipc.ts`):** before binding, probe the existing socket with a
  short-timeout `connect`. A successful connect ⇒ a **live owner** ⇒ **refuse to
  bind** (throw a tagged error; let boot abort with a clear message rather than
  silently steal). `ECONNREFUSED`/`ENOENT` ⇒ stale/none ⇒ `unlink` + bind (today's
  behavior). Probe timeout ~300ms.

### Layer B — sweep self-heals a wedged-but-live lane (the core auto-heal)
- **(`sessions.ts` `sweepOnce`):** new branch — a lane that is `state:"live"`
  AND whose tmux **is alive** AND `now() - lastPongAt > staleLanePongMs` is a
  wedged shim → `recycleSession(automatic)`. A healthy connected lane pongs every
  `PING_INTERVAL_MS` (10s, `ipc.ts`) regardless of claude busyness (the shim
  answers pings in its socket handler), so a stale `lastPongAt` specifically
  means the shim↔broker link is dead.
- **Threshold:** `staleLanePongMs` option, default **90s** = 3× the IPC's 30s
  connected-wedge window, so the IPC heartbeat gets first crack at lanes still in
  `conns` and the sweep only mops up the orphans-not-in-`conns` after a longer
  grace. Exempt `state:"spawning"` (connect watchdog owns that).
- Expose `sweep(): void` on `SessionSupervisor` so the fix is deterministically
  testable (the timer calls the same function).

### Layer C — boot reconcile robustness
- **(`sessions.ts` `reconcileOnBoot`):** at boot every persisted lane is from a
  prior broker and unadoptable (token unverifiable — registry is empty). Kill its
  tmux **unconditionally** (best-effort; `tmuxKillSession` is idempotent) instead
  of gating on `tmuxHasSession`, closing the transient-false-negative hole that
  could leak an orphan past a restart.

## Testing (TDD, `src/broker/sessions.test.ts` + `ipc`/`daemon-registry` tests)
- **B:** pre-seed a `live` entry with an old `lastPongAt` + a live tmux → assert
  `sweep()` recycles it; a fresh `lastPongAt` → NOT recycled; a `spawning` entry
  → untouched by the wedge branch.
- **C:** pre-write `broker-sessions.json` with a row whose tmux is live → assert
  the constructed supervisor issued `kill-session`; also when `has-session` would
  read false, the kill still fires (no gate).
- **A1:** `pruneDeadDaemons` drops a dead pid, keeps a live one (inject a
  kill-probe), never removes `process.pid`.
- **A2:** `isSocketAlive(path)` true against a real bound unix socket, false for
  a missing path and a stale socket file; `startBrokerIpc` throws when the socket
  is live.

## Out of scope / non-goals
- No new `settings.json` knobs (thresholds stay code defaults).
- Not changing the metered (non-broker) path.
- Not redesigning token rotation; recycle (kill + respawn with a fresh token) is
  the heal primitive, reused as-is.
