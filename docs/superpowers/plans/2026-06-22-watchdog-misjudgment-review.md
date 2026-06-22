# Self-heal / watchdog misjudgment review (2026-06-22)

Benjamin's question: 呢類自動重生/自癒機制會唔會「越搞越有問題」—— 例如一個 legitimate-but-slow
操作要搞好耐,watchdog 會唔會誤判佢做故障然後殺咗,反而令件事更差?

## TL;DR

- **Misjudging a BUSY/slow lane as dead is structurally near-impossible.** Every liveness signal is the
  shim's PONG (broker pings each shim every 10s, the shim's read-loop echoes), which is **independent of
  claude's workload** (ipc.ts §327: "the read loop keeps answering pings"). There is **no "turn too long →
  kill" timer anywhere**. A lane can think for hours and stay alive as long as its shim answers pings.
- **The real misjudgment risk is the opposite direction: a `process.exit`-based watchdog firing on a
  NON-transient cause → launchd respawns every 15s forever (restart storm), each respawn killing the whole
  fleet + paying expensive cold-starts.** There is no "give up after N crashes" brake. ← the watchdog-breaker
  (this work) fixes this.
- Secondary: **layered interference** — 10 mechanisms with overlapping signals; the T1a bug was literally
  suspend-grace masking the wedge-sweep.

## Mechanism inventory

| # | Mechanism (file) | Trigger | Signal | Misjudge a healthy/busy lane? | Action / blast | Brake |
|---|---|---|---|---|---|---|
| 1 | IPC heartbeat (ipc.ts) | 3 missed pongs (~30s) on a CONNECTED conn | pong (busy-immune) | No | recycle that conn | — |
| 2 | Per-lane wedge-sweep (sessions.ts) | live + tmux alive + no pong 90s | pong (busy-immune) | No | kill+respawn 1 lane | breaker |
| 3 | Fleet-IPC watchdog (sessions.ts→start.ts) | no pong from ANY lane 5min | pong (busy-immune) | No (busy); **YES on systemic** | `process.exit` → respawn whole daemon | **none → restart storm** |
| 4 | REST watchdog (discord-api.ts) | 12 consecutive network/timeout fails | network failure, NOT slow-response | No (a slow-but-answering Discord doesn't count) | `process.exit` → respawn whole daemon | **none → restart storm** |
| 5 | Connect-timeout (sessions.ts) | spawning >300s, no hello | hello arrival | **MEDIUM** — a genuinely slow cold-start (heavy MCPs + big resume) looks like a failed boot | recycle 1 lane | breaker |
| 6 | Suspend-grace (sessions.ts, T1a) | clock jump >3× sweep cadence | wall-clock gap | Low — a reconnect slower than 30s could be recycled | opens 30s reconnect window | — |
| 7 | Breaker (sessions.ts) | 5 rapid failures | failure count | — (this IS the anti-loop brake) | hold lane 5min, half-open on next inbound | self |
| 8 | Backoff (sessions.ts) | failed spawn | failure | — | 1s→30s retry | capped |
| 9 | Idle-reap (sessions.ts) | 1hr no USER activity | inbound activity | No (egress bumps it; **default OFF** in prod) | kill (cold-start next inbound) | off |
| 10 | Egress timeout (ipc.ts) | a single delivery callback >60s | callback settle | No — bounds a stuck network push, **does not kill the lane**, only drops that one delivery | reject that callback | — |

## Misjudgment risks, ranked

1. **Restart storm (worst, and the one that bites hardest).** #3 and #4 are `process.exit`. If the root cause
   is NOT cleared by a fresh process — Discord outage, corrupt DB/config, a persistent network block, a
   systemic bug — the daemon exits, launchd respawns it after `ThrottleInterval` (15s), it hits the same
   condition, exits again… **forever**. Each cycle kills every lane and pays full cold-start. launchd does
   NOT auto-disable after repeated crashes. So a self-heal meant to recover becomes a fleet-wide outage
   generator. **This is exactly the "越搞越有問題" the question names.**
2. **Layered interference.** 10 mechanisms, several keyed on the same pong signal + two on `process.exit`.
   They can mask or race each other. Concrete: the T1a bug was suspend-grace bumping `lastPongAt`, which
   masked the wedge-sweep AND (still open) keeps resetting `lastAnyPongAt` so the fleet-watchdog can be
   defeated by repeated sleep. More layers = more of this surface.
3. **Slow cold-start misjudged as a failed boot (#5).** A heavy-MCP lane that legitimately needs >300s to
   come up gets recycled, retried, and after 5 tries the breaker holds it 5min. Bounded, but a genuinely-slow
   lane can be denied. (lane-slim would have helped here, but it was ruled out — no flag lever.)
4. **Replay re-do loop.** A recycle replays the lane's unanswered inbox; if that very task is what makes the
   lane look unhealthy, it can re-do indefinitely. Bounded by the breaker.

## Overlap / interaction matrix

- **#1 IPC-heartbeat (conn, 30s) vs #2 wedge-sweep (registry, 90s):** complementary, intentionally layered —
  heartbeat handles a CONNECTED-but-silent conn; wedge-sweep mops up a lane that fell OUT of `conns`. 90s =
  3× 30s so heartbeat acts first. Not redundant.
- **#2 wedge-sweep (1 lane) vs #3 fleet-watchdog (all lanes):** the fleet case is the union of all lanes
  wedging. If the whole fleet wedges, the fleet-watchdog (checked BEFORE the per-lane loop) exits first and
  wins the race — by design. But both are pong-based, so a ponging-but-mute fleet (the 2026-06-22 incident)
  escapes BOTH. → motivates a **conn-count** signal (recommend B).
- **#6 suspend-grace gates #2 (and should gate #3):** the single most bug-prone interaction (T1a + the open
  fleet-watchdog reset). One knob silencing two watchdogs.
- **#3 and #4 both `process.exit`** with no shared coordination or shared brake → compounding restart-storm
  risk (either can trigger the loop independently).

## Recommendations

- **A. watchdog-breaker (BUILDING NOW).** A persistent self-exit circuit breaker: the daemon records each
  watchdog-triggered `process.exit` to disk (must persist — each exit wipes memory). If it has self-exited
  ≥ M times within a rolling window, the next watchdog trigger does NOT exit — it logs + DMs the operator and
  stays up (degraded). Converts an infinite fleet-killing restart loop into "one alert, human decides."
  Defaults: window 10min, max 3.
- **B. conn-count fleet signal.** Complement the pong-based fleet-watchdog with "registry has live lanes but
  broker `conns` size == 0 for > N min → fleet death." Catches the ponging-but-mute / broker-accept-wedge
  mode that pong-age can't see (the 2026-06-22 incident). (Separate change; not in this commit.)
- **C. Rationalize layers (Benjamin's bar: one mechanism per failure class).** Open question to settle: after
  T1a, does the suspend-grace `lastAnyPongAt = now()` reset still earn its place, or does it just create the
  fleet-watchdog-defeat interaction? Candidate simplification: gate BOTH watchdogs on the one grace window
  and stop mutating the pong signals at all. (Separate change.)

## Status
- Review: done (this doc).
- A (watchdog-breaker): implemented this session — see `src/broker/restart-guard.ts` + wiring in start.ts.
- B, C: proposed, not yet built (await Benjamin).
