# Fleet-death analysis + 治本 plan (2026-06-20)

Host is a **NOTEBOOK** that sleeps/wakes often (Benjamin) → sleep/wake resilience is a PRIMARY requirement.
Synthesised from 3 parallel read-only audits (broker/daemon SPOF, lane lifecycle, egress/gateway).

## The fleet-death modes (what can mute ALL lanes at once)

### Smoking gun — sleep/wake (matches the live 7.8h all-lanes-mute, all pong stale in the same second)
- **F1 — suspend-grace early-return.** `sessions.ts` `sweepOnce()`: on a detected clock jump (sinceLastSweep
  > 3× cadence) it bumps every lane's `lastPongAt = now()` and `return`s — SKIPPING the wedge self-heal AND
  the backoff-retry branches. The IPC heartbeat loop (`ipc.ts`) does the same grace bump. So after a wake,
  lanes whose shim socket actually died are spared (look healthy) and NOTHING recycles them → permanent mute.
- **F2 — no broker-IPC watchdog.** `ipc.ts` `server.on("error")` logs only; nothing detects "the IPC server
  is dead / no lane has ponged in N minutes" and `process.exit`s. Contrast: `discord-api.ts` HAS a REST
  watchdog that exits on persistent fetch failure (start.ts wires it to process.exit → launchd respawns).
  There is NO equivalent for the broker IPC layer.

### Lane lifecycle
- **F3 — 64-min stuck "spawning" bug.** `sessions.ts` sweep's spawning-recycle branch is gated on
  `state==="spawning" && past connectTimeoutMs && !tmuxHasSession(...)`. A lane whose tmux is ALIVE but whose
  claude never says hello (cold-start hang) fails the `!tmuxHasSession` gate → never recycled. The
  connect-watchdog `setTimeout` is fire-and-forget (stored nowhere), races `ensureSession`'s warm-branch
  which returns early because tmux is alive. Result: stuck "spawning" for an hour.
- **F4 — no per-lane MCP scoping.** Every lane cold-starts the FULL ~10 heavy global MCPs (playwright /
  stealth-browser / safari / workspace / tg-agent / browser-pool / academic / memory…). Lever: the lane
  launch passes `--settings '{"enabledPlugins":{...}}'`; extend it with an `mcpServers` narrowing (a per-cwd
  / per-channel "profile"). This is the lane-slim治本.
- **F5 — no cold-start concurrency limit.** boot-drain staggers (4s), but normal/parallel spawns don't;
  many heavy cold-starts at once cause the contention that blows even the 300s connect timeout.
- **F6 — backoff / breaker have no sweep-driven retry in some paths** (breaker-open only half-opens on the
  next inbound; a quiet channel stays muted). Lower priority.

### Egress
- **F7 — 5 raw `fetch()` bypass the REST watchdog + global-429 breaker** (sendFilesToChannel + 4 webhook
  paths in discord.ts). A wedged Bun pool on these never trips the watchdog.
- **F8 — global-429 breaker is sticky, not cleared on a successful gateway reconnect** (decays naturally;
  minor). Gateway fatal-close handling + resume-url normalization are already correct (no action).

## 治本 plan (priority by notebook reality)

**Tier 1 — sleep/wake fleet-recovery (HIGHEST; no user input needed):**
- T1a Fix F1: after granting suspend grace, do NOT skip — on the NEXT sweep (clock now sane) run the normal
  wedge/backoff checks; OR grant grace once then resume liveness checks, so genuinely-dead lanes recycle.
- T1b Add F2: a fleet-IPC watchdog — if NO lane has ponged in N minutes (fleet-wide silence), `process.exit(1)`
  so launchd respawns a clean daemon (mirror the REST watchdog). This is the ultimate backstop for ANY
  fleet-wide IPC death, sleep/wake or otherwise.

**Tier 2 — lane lifecycle:**
- T2a Fix F3: sweep must recycle a lane stuck "spawning" past connectTimeout EVEN IF tmux is alive (drop the
  `!tmuxHasSession` gate for the timeout case; a live-tmux-but-never-hello lane is exactly the wedge).
- T2b lane-slim (F4): per-channel MCP profile. NEEDS Benjamin's policy — proposed default below.

**Tier 3 — egress hardening:**
- T3a Route the 5 raw fetch() through discordApi (or make them participate in the watchdog/breaker).
- T3b (minor) reset global-429 breaker on a clean gateway READY.

## Proposed default MCP policy for lane-slim (Benjamin to confirm)
- **Chat-only channels** (claude-hermes, general, most project channels): NO browser MCPs. Keep only light
  ones (memory, the channel shim). → fast cold-start, cheap restart.
- **Work channels that need automation** (browser-pool, husky, anything doing web/SSH/deploy): keep their
  needed MCPs.
- Mechanism: a `discord.laneMcpProfiles` config (channelId/cwd → MCP set or "slim"/"full"), injected into the
  lane's `--settings` at spawn. Default unlisted channels to "slim".

## Status
- 2026-06-20: analysis done (this doc).
- **Tier 1 DONE** — `5b61af6` fleet-IPC watchdog (the core sleep/wake治本): tracks newest real pong from any
  lane (not bumped by suspend grace) + everPonged; fleet silent past fleetSilenceMs (5min) → onFleetSilence →
  start.ts process.exit(1) → launchd clean respawn. Suspend gap resets the window; one ponging lane keeps it
  alive; armed only after first pong. Full suite 1261 green.
- **T1a DONE — `880e3c9` (2026-06-22), CORRECTING an earlier wrong judgment.** I had judged T1a "NOT needed —
  the fleet-IPC watchdog backstops it." WRONG: the watchdog only covers WHOLE-fleet silence; a SINGLE wedged
  lane during repeated sleep is masked, never recycled (the live math_prep wedge proved it). Root cause: the
  old suspend-grace **bumped every lane's `lastPongAt = now()`** on each gap, so a dead-shim lane that never
  re-pongs had its wedge countdown re-armed on every wake → masked forever on a notebook that keeps sleeping.
  Fix: grace is now a separate post-wake reconnect WINDOW (`suspendGraceMs`, default 30s) that suppresses the
  wedge recycle for 30s after a gap (mass-recycle prevention intact) but leaves the REAL pong age untouched —
  so a genuinely dead lane IS recycled the instant the window passes, across repeated gaps. TDD RED→GREEN
  (repeated-suspend-gap test); full suite 1277 green, tsc clean. **DEPLOYED + VERIFIED 2026-06-22**
  (Benjamin said "restart 啦" → `launchctl kickstart -k`; main was already ff'd to 880e3c9). New daemon
  pid 20454, `Ready as claude_hermes`, Rejoined 36-37 threads, 0 429, running source = tip 880e3c9
  (suspendGraceMs ×5 present), 4 lanes all pong-fresh (3 live + 1 cold-starting), 0 stale. All 7 fixes now LIVE.
- **T2a DONE** — `3fc1856` (recycle a lane stuck "spawning" past connectTimeout even if tmux is alive).
- **Tier 3 (T3a) DONE** — `ee92411` `watchdogFetch` wrapper; all 5 Discord-egress raw fetch()
  (sendFiles multipart + 4 interaction/webhook) now count toward the REST watchdog + respect the global-429
  breaker (attachment-DOWNLOAD fetch stays raw — not egress). Full suite 1264 green. T3b (reset breaker on
  gateway READY) SKIPPED as marginal — the breaker self-decays in ≤60s.
- **T2b lane-slim (F4) — RULED OUT 2026-06-21 (empirical).** The 11 lane MCPs are all USER-scope in
  `~/.claude.json`; the only flag that strips them is `--strict-mcp-config`. A live throwaway test-lane
  (trusted cwd = repo, claude fully started to its interactive `❯` prompt, 50s) with
  `--strict-mcp-config --mcp-config '{"mcpServers":{}}' --channels plugin:discord@…` spawned NO
  `server.ts` child = the discord plugin's channel server did NOT load → **channel-kill confirmed** (the
  "Channels (experimental) … inject directly" banner is cosmetic and prints even with no server). This
  EMPIRICALLY CONTRADICTS the docs-based claim that plugin servers bypass `--strict-mcp-config` — exactly
  why we live-tested. claude has no per-server selective-disable for user-scope MCPs (`claude mcp` only
  add/list; `--settings` has no user-scope `disabledMcpServers`). So there is NO clean lane-slim lever via
  flags; the only workaround is re-architecting the launch (drop the plugin masquerade, point
  `--mcp-config` straight at channel-shim.ts = the old POC `server:hermes-shim` mode) — high-risk, not
  worth it. **DROPPED**: fleet-death is already 治本'd by the fleet-IPC watchdog + connectTimeout=300 +
  64-min-stuck fix; lane-slim was only a cold-start speedup, not a stability requirement. (If ever
  revisited: the re-architecture is the only path, and it needs the work-channel list browser-pool+husky.)
- **DEPLOYED + VERIFIED 2026-06-21** — Benjamin said "而家deploy?" → `launchctl kickstart -k`. main
  fast-forwarded to `ee92411` first. Verified: new daemon pid 80701, `Ready as claude_hermes`, `Rejoined 33
  threads`, 0 429, fleet-IPC watchdog code present in the running source, lanes back `live` (incl. the
  previously-64-min-stuck claude-hermes lane), and the broker reply tool reconnected (confirmed by replying
  through it, not REST). All 6 fixes now LIVE: 45e8782 / connectTimeoutSeconds=300 / 4e75c9e / 5b61af6 /
  3fc1856 / ee92411.

## CAMPAIGN COMPLETE (2026-06-21)
6 fleet-death fixes shipped + deployed; lane-slim empirically ruled out (no safe flag lever). The recurring
sleep/wake fleet-mute now has the fleet-IPC watchdog as a 5-min auto-recovery backstop. No open items.
