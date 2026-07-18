# Watchdog / recovery-layer audit — 2026-07-18 (feeds #84 layer-rationalization)

Produced by a read-only audit subagent during the reply-egress-nudge live test (this doubled as the
Phase-A long-task). Sources read in full: `src/broker/sessions.ts`, `src/broker/ipc.ts`,
`src/broker/restart-guard.ts`, wiring in `src/commands/start.ts`, plus `transcript-activity.ts`,
`discord-api.ts`, `sessions.test.ts`, and the 2026-07-03 Fable-5 review (H1 = #84).

## Boot / spawn-failure layer
| Mechanism | Signal → Threshold | Action | Uniquely catches |
|---|---|---|---|
| Connect-timeout watchdog | no hello since spawn → `connectTimeoutMs` (config `connectTimeoutSeconds`, **120s** prod) | recycle "connect timeout (no hello)" | boot-hang / MCP-handshake stall before first pong. Duplicate-by-design sweep backup exists for a lost timer (intentional) |
| Backoff + circuit breaker | `failures` counter, any recordFailure | 1s→30s capped backoff; `breakerThreshold=5` → breaker-open; `breakerCooldownMs=5min` half-open; `stableResetMs=60s` resets | a crash-looping lane; caps respawn storms |
| Boot-vs-runtime classification (`lastFailureKind`) | decision logic, not a detector | half-open retry: abandon transcript (boot failure) vs resume (runtime wedge) | stops a healthy transcript being discarded on a runtime wedge (2026-06-12 regression) |

## Liveness layer — the H1 quartet
| Mechanism | File | Signal → Threshold | Action | Uniquely catches |
|---|---|---|---|---|
| IPC heartbeat | ipc.ts | `lastPongAt` → 10s × 3 missed = **30s** | direct recycle ("missed pong") | first-line for any lane still in `conns` (always beats the 90s sweep) |
| Pong-wedge sweep | sessions.ts | live+tmux-alive, pong stale → `staleLanePongMs=90s` | recycle "shim wedged" | orphans out of `conns` + `connected===undefined` post-reconcile lanes |
| Conn-count watchdog | sessions.ts | `connected===false` → `connLostGraceMs=30s` | recycle + alert | pong fresh but socket demonstrably dropped (general-lane mute incident) |
| Reply-SLA | sessions.ts | connected, pong-fresh, owed + transcript stale → `replySlaMs=5min` | sub-branches below | claude itself wedged (transport fine) — invisible to the other three |

Suspend-grace is implemented TWICE independently (ipc heartbeat + sessions sweep, ~30s each, cross-referenced #78, no shared code).

## Reply-SLA sub-branches (priority order)
| Branch | Condition | Threshold | Action |
|---|---|---|---|
| Relay-arm | `hasInteractiveSelector(pane)` | `relayBoundMs=10min` | arm relayPending, post prompt/buttons, hold recycle |
| Busy-defer | `parsePaneStatus(pane)` non-null | — | defer (2026-06-26/07-05 false-positive fixes) |
| **Egress-nudge (2026-07-18, `587d67b`)** | transcript advanced after the owed msg | `nudgeMaxCount=2`, `nudgeCooldownMs=120s`, per-owedAt budget | type a reply-tool reminder via send-keys instead of recycling |
| N-cap recycle | none of the above | `slaMaxRecycles=5`, keyed on `slaOwedAt` | recycle; past cap alert once + stop (2026-07-09 8h/99× incident) |

## Housekeeping
| Mechanism | Signal → Threshold | Action | Uniquely catches |
|---|---|---|---|
| Idle-reap | `max(lastActivityAt, tx mtime)` → `idleReapMinutes` (**240min** prod) | kill + drop row (cold-start next inbound) | abandoned conversations leaking claude processes |
| Orphan-tmux sweep (#80) | `hermes-*` tmux with this sock, not in registry | kill every sweep | crash between new-session and persist() |
| reconcileOnBoot | on-disk registry rows at construction | kill unconditionally | prior-broker-crash orphans |
| Backoff-retry sweep | lane stuck in `backoff` past window | respawn (no failure counted) | black-holed inbox row with no new trigger |

## Whole-process layer
| Mechanism | Signal → Threshold | Action | Uniquely catches |
|---|---|---|---|
| Fleet-IPC watchdog | no pong fleet-wide → `fleetSilenceMs=5min` | restart-guard-gated exit(1) | dead IPC socket server |
| Discord REST watchdog | 12 consecutive network throws, gap-reset 120s (#61) | restart-guard-gated exit(1) | poisoned Bun keep-alive pool (2026-06-10) |
| Global-429 breaker | global 429 / CF code:0 → cooldown `retry_after`\|60s | process-wide fail-fast | global rate-limit storm (2026-06-15) |
| Cross-restart brake (restart-guard.ts) | persisted exits → 3 per 10min | refuse exit, alert, stay degraded | launchd restart-storm class |

Supporting (not detectors): REPLAY marker (ghost-answer loop break), markAnsweredThrough batch-close,
per-call 60s egress timeout, boot backlog-drain (2h window, 4s stagger), gateway single-flight lock.

## Top 3 consolidation candidates (#84 input)
1. **Retire the 90s pong-wedge sweep into conn-count.** For lanes in `conns` the 30s IPC heartbeat always wins; the sweep's only unique territory is `connected===undefined` post-reconcile — fold that into conn-count (undefined = disconnected after grace) and delete the branch.
2. **The H1 question (SLA vs the liveness trio) can now be answered with data, not more code:** `recycleTally()`/`recycleReasonCategory` already logs hourly buckets. The mutual-exclusion gates mean overlap-evidence will never appear on its own — needs a deliberate read-the-tally decision.
3. **N-cap duplicates the breaker only because `stableResetMs` wipes `failures` between SLA recycles.** Teach stable-reset to require "no reply currently owed" and the breaker absorbs this class; the bespoke slaOwedAt/slaRecycles machinery can then go.
