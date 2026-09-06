# 2026/09/06 · iMac daemon crash loop — cold-lane SLA false breach

## Symptom (what Benjamin saw)
"SG compliance FY2026 — husky" Discord channel: his 07:33 question unanswered,
then 3× "5/6 分鐘冇回應,重啟緊條 lane / restarting (no reply 5m)" at 07:38.

## Verified timeline (iMac daemon.log)
- `04:40:54` boot pid 63222 — the `f9c3e87` deploy. Healthy.
- `05:10 → 07:11` heartbeats every 30 min, turn count 790 → 794. **2h45m healthy on the new sha.**
- `07:23:26` `schedule 19 fired for workspace:e3b21d572855` → first lane spawn since boot (cold).
- `07:28:56` `reply-SLA breach (owed 330s, transcript silent Infinitys); recycling (1/5)`
- 30s sweep cadence → 5 strikes in 2 min → `circuit breaker OPEN … manual /discord recycle required`
- Both of the host's 2 lanes held → `FLEET-WIDE silence 307s (no pong from any of 2 lane(s)); exiting for a clean respawn`
  → `[FATAL]` → launchd respawn → repeat. `runs = 29`, `last exit code = 1`.

## Root cause
A **cold-spawned lane has no transcript file yet**, so the silence computation
returns `Infinity`. The sweep reads that as "infinitely silent" instead of
"still booting", so the first SLA evaluation at +5 min is an automatic breach —
Claude Code boot + MCP load + the scheduled prompt does not finish inside the
window, and the lane is recycled before it can ever write a transcript. Each
recycle re-cold-starts it, so the strike counter reaches 5/5 in two minutes.

The breaker then holds **every** lane on the host (there are only 2), which
trips the fleet-wide-silence self-kill, which respawns the daemon, which
re-drains the backlog into the same trap. Self-reinforcing.

## Ruled out (empirically, not by inspection)
- **`f9c3e87` / PR #95** — not the trigger: the daemon ran 2h45m healthy on it
  before the first breach, and the mini on the same sha is clean
  (`last exit code = 0`, 0 breaches, 0 breaker opens in its last 300 log lines).
- **Auth / keychain drift** — the pane prints
  `⚠ Both ANTHROPIC_AUTH_TOKEN and ANTHROPIC_API_KEY set · auth may not work`,
  but that warning is **benign here**: a live `tmux send-keys` probe into the
  held lane answered `PROBE_OK` in 2 s. The lanes are alive and responsive.
- **Lane死咗 / tmux gone** — both tmux sessions exist and are at a ready prompt.

## Fix as originally proposed (superseded — see Resolution below)
Give a freshly spawned lane a spawn grace: treat "no transcript yet" as
*starting*, not as infinite silence. Concretely, in the sweep's breach
predicate, skip the SLA check while `now - spawnedAt < graceMs` **or** while the
transcript is absent and the lane is younger than the grace window.
Suggested grace: 120 s (Claude Code cold boot + MCP load measured ~20-40 s,
plus the turn itself).

Secondary, same PR: the fleet-wide-silence self-kill should not fire when every
lane is breaker-held — restarting the daemon cannot clear a breaker that a held
lane caused, so it is a guaranteed loop on a host with few lanes.

## Resolution (2026-09-06, same morning)

### 1 · Stopped the bleeding — no code, no restart
The loop had exactly **one** live fuel row: `seq 1731`,
`[Scheduled task #19 - daily:07:23] [lane-audit]`, delivered 07:23:26, never
answerable because the lane was recycled every 30 s before it could reply.
Behind it sat **55 dead `delivered` rows** from June/August across ~19 finished
threads, which replay into every cold lane spawn.

`runtime/.claude/hermes/inbox.db` backed up to `inbox.db.bak-20260906-rescue`
(2 191 360 bytes), then all `delivered` rows older than 1 day plus seq 1731
marked `answered`: **56 delivered -> 0**, `answered` 235 -> 291. Schedule #19
re-fires on its own at 07:23 tomorrow, so nothing is lost.

### 2 · The code fix (`src/broker/sessions.ts`)
Two changes, both minimal, both regression-tested:

- **Cold-lane grace.** `txStale = slaTx === null ? Infinity : now() - slaTx`
  became `slaTx === null ? now() - entry.bootAt : now() - slaTx`. No transcript
  is not infinite silence — it is a lane that has not written its first turn.
  `entry.bootAt` is already reset on every spawn (`trySpawn`), so a recycled
  lane gets a full SLA to produce something, while a genuinely boot-hung lane
  still breaches once `bootAt` ages past the SLA. No new config knob.
- **Fleet-silence guard.** The self-kill now counts only `relayable()` lanes
  (`live` / `spawning`) instead of `registry.size`. A breaker-held or
  backing-off lane is deliberately not running, so its silence is the breaker
  working — and exiting can never clear it.

Tests added to `src/broker/sessions.test.ts` (one per fix). **Negative control
run**: applied to unpatched `f9c3e87` in a throwaway worktree -> `143 pass,
2 fail`; on the patched tree -> `145 pass, 0 fail`. Full `src/broker` suite:
395 pass, 0 fail.

## Two things found on the way that are NOT this incident

- **`lane spawn failed (#N)` is a mislabelled log line.** It is emitted by
  `recordFailure()` for *every* failure kind, so an SLA breach prints as a spawn
  failure. Nothing spawned wrong on the iMac. Left alone deliberately (operator
  tooling may grep the string) but it cost ~30 min of misdiagnosis.
- **`bun run verify` fails on this checkout for an unrelated reason.**
  `src/shim/channel-shim.silent.test.ts` `#94` fails. Isolated with three
  worktree controls against clean `f9c3e87`: clean -> pass; clean + the
  uncommitted `inbox.ts` WIP -> pass; clean + the uncommitted
  `src/shim/channel-shim.ts` WIP -> **fail**. That file is another session's
  live in-progress edit; it was not present in this session's opening
  `git status` and appeared mid-session. Not touched, not committed.

## Immediate state
- Fuel cleared; iMac out of the respawn loop.
- Fix committed and deployed to the **iMac only**. Air + mini carry the same
  latent bug (the Air survives it because 4 lanes mean fleet-wide silence never
  trips) and are queued for the 04:35 maintenance window.
