# Layer-rationalization analysis (C) — 2026-06-22

**Scope: ANALYSIS ONLY. No code changes.** Per Benjamin's call ("C 緩, 只做分析唔郁手"):
inventory every fleet-health / recovery mechanism in the broker, classify each by the failure
class it serves, and mark which layers are **intentionally complementary** vs **genuinely
redundant**. Changing a working recovery mechanism is the highest-risk edit in this codebase
("改多錯多" — T1a was exactly an interaction bug between two of these layers), so this doc is a
map + watch-list, not a refactor plan.

Bar being measured against (Benjamin's): **one mechanism per failure class.**

## Inventory by failure class

| # | Failure class | Mechanism(s) | Location | Trigger |
|---|---|---|---|---|
| A | One lane mute (others fine) | IPC heartbeat recycle | `ipc.ts` `PING_INTERVAL_MS`=10s, `MAX_MISSED_PONGS`=3 → ~30s | a **still-connected** conn stops ponging |
| A | One lane mute | Sweep wedge-recycle | `sessions.ts` `staleLanePongMs`=90s | a `live` lane's pong is stale (fell out of the connected set) |
| A | One lane mute | **Conn-count watchdog (B, new)** | `sessions.ts` `connLostGraceMs`=30s | a `live` lane's socket **dropped** (`connected===false`) while pong still fresh |
| B | Whole fleet mute | Fleet-IPC watchdog → `process.exit(1)` | `sessions.ts` `fleetSilenceMs`=5min | **no** lane has ponged fleet-wide |
| C | Discord REST transport dead | REST watchdog → `process.exit(1)` | `discord-api.ts` | N consecutive fetch network/timeout failures |
| D | The self-exit recovery itself loops | **Restart-storm brake (new)** | `restart-guard.ts` `maxExits`=3 / `windowMs`=10min | ≥3 self-exits in the window → stop exiting |
| E | Lane won't boot | Connect-timeout recycle | `sessions.ts` `connectTimeoutMs` (prod 300s) | `spawning` past timeout (incl. live-tmux-never-hello) |
| E | Lane won't boot | Per-lane circuit breaker | `sessions.ts` `breakerThreshold`=5, cooldown 5min | N rapid spawn failures → hold + half-open retry |
| E | Lane won't boot | Backoff | `sessions.ts` 1s→30s exp | inter-retry spacing |
| F | 429 rate-limit storm | Global-429 breaker | `discord-api.ts` `globalBlockedUntil` | Discord `global:true` / Cloudflare → fast-fail w/o fetch |
| F | 429 rate-limit storm | Egress watchdog (`watchdogFetch`, T3) | `discord.ts`/`discord-api.ts` | routes raw egress through the REST watchdog + breaker |
| G | Abandoned-lane leak | Idle-reap | `sessions.ts` `idleReapMs`=1hr | no USER activity → kill, cold-start next inbound |
| H | Sleep/wake clock-jump | Suspend-grace (T1a) | `sessions.ts` `suspendGraceMs`=30s | a clock jump opens a reconnect window that suppresses A briefly |

## Complementary vs redundant

### A — the 3-layer per-lane liveness is the "looks redundant but isn't" trap
All three "recycle a non-responsive lane", so they read as redundant. They are **disjoint by the
(connected, pong) state**:

| Layer | sees | catches the case |
|---|---|---|
| IPC heartbeat (30s) | conns **still in** the map | connected, but claude/shim wedged → stopped ponging |
| Conn-count (30s grace) | registry `connected===false` | socket **dropped**, pong still **fresh** |
| Sweep wedge (90s) | registry pong age | gone/stale, incl. `connected===undefined` (reconciled-not-rehello'd) that conn-count skips |

Collapsing any two re-opens exactly the gap it was built to close. The live `general`-lane mute
(the reason for B) is the proof: it was invisible to IPC heartbeat (conn deleted on socket-close →
not in the map) AND to the sweep wedge (pong still fresh) — only the new conn-count signal sees it.
**Verdict: complementary. Keep all three.** The 90s/30s/30s spread is deliberate layering, not
duplication.

### E — boot-failure handling is staged, not duplicated
Connect-timeout = *detect* a stuck boot; breaker = *hold* after repeated failures; backoff = *space*
the retries. Different stages of one lifecycle. **Verdict: complementary.**
Minor intentional redundancy: connect-timeout fires from BOTH a `setTimeout` watchdog AND a sweep
backup branch (added with the 64-min-stuck fix, for when the timer is lost/raced). Low-cost
belt-and-suspenders. **Keep.**

### F — 429 handling is two roles
Global-429 breaker = a *cooldown gate* (fast-fail during the storm); egress watchdog = makes raw
egress paths *participate* in the watchdog/breaker so a wedged pool still trips C. **Complementary.**

### B / C / D — clean 1:1, plus one meta-layer
Fleet-IPC watchdog (B) and REST watchdog (C) are the only two `process.exit` paths; the
restart-storm brake (D) is a single meta-guard over **both**. No redundancy — D exists precisely
because B and C are blunt (exit + respawn) and need a give-up backstop launchd doesn't provide.

### G / H — single mechanisms
Idle-reap (G) and suspend-grace (H) are each one mechanism. H is a **modifier** on class A (it
suppresses A's recyclers during the post-wake window), not a recycler itself.

## Tension with "one mechanism per failure class"
Class A has three mechanisms — superficially over the bar. But they are **one mechanism per failure
MODE**, not three for one signal. Read the bar as "one mechanism per *distinguishable failure
mode*" and every layer is justified. The only place the bar is genuinely strained is the
connect-timeout timer+sweep duplication (E), and that is a deliberate, cheap backup.

## Highest interaction-risk surface (the real thing to watch)
T1a was an **interaction** bug: suspend-grace (H) was corrupting the pong clock that the wedge
recycler (A) reads. The remaining surface with the same shape:

- **Suspend-grace (H) × {wedge-recycle, conn-count} (A).** Both A-recyclers are now gated on
  `now() > suspendGraceUntil`. If the grace window logic ever regresses, it silently disables BOTH
  recyclers, not one. This is the single most important invariant to preserve. (Currently correct:
  grace only *gates*, never *mutates* pong age or the connected flag.)
- **Conn-count (A) × reconcile-on-boot.** A reconciled lane is `connected===undefined` until its
  first re-hello; conn-count deliberately skips `undefined` (only `=== false` triggers) so a
  freshly-adopted lane isn't recycled before it can re-bind. Keep that `=== false` (not falsy) check.

## Recommendation
**Keep every layer.** The inventory shows the apparent redundancy is overwhelmingly intentional
layering, each closing a real historical incident. Do **not** collapse working mechanisms
preemptively — the expected value is negative (low cleanup gain, high reintroduce-a-race risk).
Act only when a concrete interaction bug appears (as with T1a), and when it does, look first at the
two interaction surfaces above. This doc is the map for that future debugging, not a to-do list.
