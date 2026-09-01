# Audit + Plan — Broker P0 Hardening & Harness v2 (2026-08-25)

**Status:** audit only. **No production code, config, daemon or lane was
touched.** Everything below is a proposal awaiting Benjamin's approval. Nothing
here has been deployed and nothing here should be deployed outside the 04:35 HKT
maintenance window.

**Machine:** MacBook Air, `~/Projects/claude-hermes`, branch `feat/broker-poc`,
working tree carrying uncommitted WIP (per-user lane ACL + a sibling thread's
message-recall work).

**Scope:** the five systemic risks named in the task — lane privilege, control
plane's dependence on tmux/TUI scraping, SLA/recycle coupling, missing incident
evidence, and the unversioned duplicated IPC protocol. Queue/inbox durability is
explicitly **out of scope** (and belongs to another thread this week).

**Goal:** keep the durable broker and the persistent Claude Code lanes exactly as
they are. Fix the security boundary, the observability floor and the protocol
contract first; only then grow the seam that makes a second runner possible.

---

## 0 · TL;DR

| # | Risk | Verdict | Worst case today | Priority |
|---|---|---|---|---|
| 1 | Lane privilege | **Confirmed — worse than stated** | `settings.security` is **dead config** for every broker lane. A lane a stranger can reach runs `--dangerously-skip-permissions` with only `AskUserQuestion` disallowed. | **P0-1** |
| 2 | tmux / TUI heuristics | **Confirmed** | Control-plane decisions are parsed out of a third-party TUI's pixels. The source itself documents a self-match: text *about* thrashing trips the thrash detector. | **P0-2** |
| 3 | SLA / recycle coupling | **Confirmed** | 31 mutable fields on one lane entry; `sweepOnce()` is 552 lines with 54+ branch heads and a 9-level priority cascade whose ordering silently encodes incident history. | **P1** (deliberately not P0 — see §1.3) |
| 4 | Trace / metrics / evidence | **Confirmed — the most quietly expensive one** | Zero metrics, zero tracing primitives. 10,733 log lines carry a **time-only** stamp with no date. 3,661 heartbeat log files, never cleaned, since 2026-06-06. | **P0-3** |
| 5 | IPC protocol contract | **Confirmed, with a twist** | No version field anywhere. The codec is hand-duplicated — and that duplication is **structurally forced**, not laziness (see §1.5), so "just import it" is the wrong fix. | **P0-4** |
| 6 | *(bonus — not one of the five)* | **Confirmed by live probe** | Two functions encode the same transcript path differently; the wrong one breaks Discord `/context` on the two Air lanes whose cwd contains `_`. | **P1-3** |

**The one thing to fix first:** risk 1. It is the only finding where the system
does something materially different from what the config says it does, and it is
the only one with a blast radius outside this machine.

**What is genuinely good and must not be touched:** the durable inbox with
ACK/replay and a `maxEmittedSeq` high-water mark; the per-token gateway lock
(`gateway-lock.ts`); the persistent self-exit circuit breaker
(`restart-guard.ts`, which degrades rather than exits past its cap); the
pane-pid orphan reaping and frozen-spinner detection already in this WIP. Every
recommendation below is additive to those.

---

## 0.1 · Method, and what was NOT verified

Every claim in §1 was produced by running a command on this machine today, not by
reading and inferring. Where I could not run a decisive check, the text says
**未驗證** and the plan makes verification the first step of the task.

**Measured baseline (re-measured today; higher than the 270/786 in the brief
because this WIP adds `trust-seed.test.ts`, `inbox.boot-prompt.test.ts` and
`sessions.boot-prompt.test.ts`):**

| Suite | Result |
|---|---|
| `bun test src/broker` | **349 pass / 0 fail / 1044 expect() · 11 files · 8.0s** |
| `bun test src` (full) | **1892 pass / 0 fail / 5314 expect() · 118 files · ~35s** (re-measured at the end of this session: **1901 / 0 / 5327**, same 118 files — the sibling thread landed 9 tests mid-audit) |

**⚠️ One flake observed, not isolated.** Of five full-suite runs, four were
1892/0. One run reported `1863 pass / 1 fail / 1 error` — note **1863, not
1892**: 29 tests never executed, so a whole *file* aborted rather than one test
failing. I could not reproduce it in the following four runs and did not chase
it. Treat "the suite is green" as ~80% observed, not 100%. This is itself a
data point for risk 4: with no per-run artifact retained, a real regression and
a flake are indistinguishable after the terminal scrolls.

**Not verified (flagged, with the probe that would settle each):**

- **未驗證 — whether `--disallowed-tools` is actually enforced when
  `--dangerously-skip-permissions` is also passed.** Today's lane passes both,
  and lanes demonstrably do not call `AskUserQuestion` — but the no-TTY system
  prompt *also* forbids it in prose, so the evidence is confounded and proves
  nothing about the flag. P0-1 Task 1 is a throwaway-lane probe that separates
  them. **Do not build a security control on this flag until that probe passes.**
- **未驗證 — whether a `permissions.deny` block inside `--settings` is honoured
  under bypass.** Same probe, second arm.
- **未驗證 — the 1892→1863 flake's identity.**
- Nothing was tested on the mini or the iMac. All figures are the Air's.

---

> **The pass count is a moving target, on purpose.** This checkout is shared with
> other concurrent sessions, so `bun test src` grew from 1892 to 1901 *during* this
> audit. Every step below says "baseline, 0 fail" rather than a number: measure the
> baseline immediately before you start, and compare against that.

## 0.2 · Global constraints (every task inherits these)

Copied from the brief and from `~/.claude/hermes-maintenance.md`; exact values,
not paraphrase.

1. **Deploy = restart, not git.** launchd runs `bun src/index.ts` off the working
   tree, so code on disk is inert until the daemon restarts. Label
   `com.benjaminwong.claude-hermes`; restart with
   `launchctl kickstart -k gui/$(id -u)/com.benjaminwong.claude-hermes`, then
   wait 60–90s.
2. **Restart only in the 04:35 HKT nightly window.** A restart kills every live
   lane (`sessions.ts:1191` → `:1314`, orphan sweep at `:2774`). Queue the change
   into the maintenance queue file; do not restart ad hoc.
3. **Never `git pull` to deploy.** Air, mini and iMac each carry *different*
   uncommitted WIP in `src/commands/discord.ts`. Every cross-machine change ships
   as an **anchor-based idempotent applier** under
   `~/.claude/hermes-patches/<date>-<name>/apply.py`, validated by a
   reverse-apply → re-apply → byte-identical round trip before it is run anywhere.
4. **Territory — do not touch.** A sibling thread (`1541766511851479130`) owns
   `src/broker/inbox.ts`, `src/commands/start.ts`, `src/state/repos/messages.ts`
   and `src/state/migrations/006_messages_trigram.sql`. **Every plan below is
   designed to avoid all four**, which is why, for example, the trace-id in P0-3
   is *derived* rather than added as an inbox column.
5. **No secrets in chat or in this file.** `settings.json` carries
   `laneApi.keychainService`, a *name* pointing into the macOS keychain. This
   document names the field and never its value.
6. **`bun` path differs per machine:** `$HOME/.bun/bin/bun` on the Air and mini,
   `/usr/local/bin/bun` on the iMac. The mini's `typecheck` fails if
   `/usr/local/bin` precedes bun in `PATH`. Any applier must resolve bun, not
   assume it.
7. **Do not remove the broker or the persistent lanes.** No migration to another
   runner is proposed here; Harness v2 is a *seam*, not a replacement.

---

## 1 · Audit

### 1.1 · Risk 1 — the long-running lane has excessive privilege

**Finding, stated plainly: `settings.security` does nothing for broker lanes.**
It is not weak, not partially applied — it is not read at all on the lane path.

**Evidence (run today):**

| Check | Command | Result |
|---|---|---|
| Who calls the security-args builder | `grep -rn 'buildSecurityArgs' src` | `src/runner.ts:638` (definition), `:793`, `:972`, plus its own test. **Zero hits in `src/broker/`.** |
| Does the lane path read `settings.security`? | `grep -n 'security' src/broker/sessions.ts` | Two hits, both comments about the macOS `security` CLI (`:413`, `:3283`). **No config read.** |
| What the lane actually gets | `sessions.ts:1700-1719` | `--disallowed-tools AskUserQuestion` … `--dangerously-skip-permissions` — hard-coded, unconditional. |
| The `--settings` payload | `sessions.ts:1616` | `{"tui":"default","enabledPlugins":{…}}` — **no `permissions` block at all.** |
| Live config on this machine | settings read | `security: {"level":"moderate","allowedTools":[],"disallowedTools":[]}` |

So `runner.ts` — the heartbeat/scheduled-run path — honours `security.level`
faithfully (`locked` → `--allowedTools Read,Grep,Glob`; `strict` →
`--disallowedTools Bash,WebSearch,WebFetch`). The **interactive lane path, the
only one a human on Discord or Telegram can reach, ignores it entirely.** Setting
`security.level: "locked"` today would change nothing about what a chat
participant can make a lane do.

**Why this is the top finding.** The other four risks degrade reliability. This
one silently misrepresents the security posture: a reasonable operator reads
`security.level` in settings and concludes the lanes are constrained by it. They
are not. That gap between believed and actual privilege is the whole problem —
independent of whether anyone has abused it.

**Compounding, both verified:**

- **`userLanes` is absent from the live settings.** The per-user lane ACL in this
  WIP is correct and tested (`src/user-lanes.ts`, fail-open by absence,
  fail-closed when present, gated at three call sites per surface) but is
  **inert**: with no `userLanes` block, `isLaneAllowedForUser()` returns `true`
  unconditionally. It is also not deployed — the running daemon predates it.
- **The ACL answers a different question anyway.** As `SPEC-per-user-lane-acl.md`
  says in its own closing note, it governs *which lane a person can reach*, not
  *what that lane can do*. Both halves are needed; only one is written.
- **Order-of-operations hazard, already documented in `DEPLOY-per-user-lane-acl.md`
  and repeated here because it is easy to get backwards:** never add a person to
  `allowedUserIds` before the daemon is running ACL code. A pre-ACL daemon ignores
  `userLanes` entirely, so that one line opens all 7 mapped channels.

**What is already right:** `AskUserQuestion` is disallowed (a no-TTY lane that
hits an interactive selector wedges forever — this is a real, previously-observed
wedge class); `--strict-mcp-config` cuts the MCP surface; the ACL predicate is
deliberately *not* realpath-resolving and *not* `~`-expanding, so a case-varied
or unresolvable entry fails closed rather than open.

---

### 1.2 · Risk 2 — the control plane reads a third-party TUI's screen

**Finding: every liveness and health decision the broker makes about a lane is
derived from `tmux capture-pane -p` output — i.e. from the rendered pixels of a
program the project does not control.**

**The tmux surface (`src/broker/sessions.ts`):**

| Line | Call | Used for |
|---|---|---|
| `:1401` | `list-panes … #{pane_pid}` | orphan detection |
| `:1426` | `kill-session` | recycle |
| `:1441` | `capture-pane -p` | **all health signals** |
| `:1451/1452/1477/1481` | `send-keys` | nudges, prompt relay |
| `:1730` | `new-session` | spawn |
| `:1756` | `display-message -p #{pane_pid}` | pid capture |
| `:2546` | orphan-tmux sweep | leak cleanup |

**The parsers (`src/broker/transcript-activity.ts`, 373 lines):**

- spinner: `:41`, glyph-anchored `/^\s*[✶✻✳✽✢·∗*+✦]\s*([A-Z][a-zA-Z]+…)/`
- context %: `CONTEXT_PCT_TAIL_LINES = 5`, `/(\d{1,3})%\s*(context used|until auto-compact)/`
- upstream block: `UPSTREAM_BLOCK_TAIL_LINES = 12`, `ERROR_SHAPED`, and **12**
  `BLOCK_FRAGMENTS` regexes (429, `rate_limit`, `overloaded_error`, `\b529\b`,
  "api is at capacity", "too many requests", quota exceeded/exhausted,
  `authentication_error`, "invalid api key", 401 unauthorized, …)
- thrash: `THRASH_TAIL_LINES = 30` (widened from 12 on 2026-08-14),
  `/autocompact is thrashing/i`

**The smoking gun is in the source's own comment.** The tail bound on the thrash
scan exists because — quoting the rationale in the file — this repo's own tests,
*and the channel conversation about this very feature*, contain the banner text,
so an unbounded scan would self-match on a lane that is merely **reading about**
thrashing.

That is the finding, precisely: **control-plane input is not separated from
user and model content.** They arrive on the same pane, in the same character
stream, with no provenance. The `TAIL_LINES` bounds are a *mitigation* — they
make the collision unlikely by restricting how far back the scanner looks — not a
*boundary*. A sufficiently chatty lane, a pasted error log, or a user quoting a
429 body can still land inside the window. Nobody has to be malicious for this to
fire; the repo demonstrated it against itself.

Second-order consequence: **the parsers are versioned against nothing.** A
Claude Code TUI update that changes a spinner glyph, renames "until auto-compact",
or reflows the error banner turns every health signal silently false. There is no
fixture corpus, no golden test against captured real panes, and no alarm that
fires when zero panes have matched in N hours. The failure mode is not a crash —
it is the broker quietly believing every lane is fine.

**What is already right, and is genuinely clever:** the frozen-spinner wedge
signal (`sessions.ts:2714`,
`const spinnerFrozen = busyStatus !== null && entry.deferSpinner === busyStatus;`)
exploits the fact that a *live* spinner's elapsed counter ticks every second, so
two byte-identical captures prove wedge rather than work. And the pane-pid
group-leader handling (`:1414-1429`) is the fix for a real, documented incident.
Neither should be removed by anything below.

**The incident that proves the cost (`NOTES-20260824-orphan-lane-leak.md`,
verified evidence, two earlier hypotheses recorded and refuted):**

- After two `kill-session` calls, `list-panes -a` showed **1** pane while
  `pgrep claude --channels` showed **3**. `kill-session` does not kill the pane's
  `claude`; it reparents to init, keeps its old token, and re-hellos every 10s.
- The orphans ran **6h28m**, `--resume`-ing the same transcripts (`8bd0fd27…`,
  `564689c4…`) — i.e. **double billing** for six and a half hours.
- The symptom was misleading by construction: `verifyToken()`'s
  `if (!entry) return false` makes *"session entry missing"* log as
  **"token mismatch"** — two different faults, one message.
- Meanwhile the sweep logged
  `SLA breach but pane shows active work (✶ Germinating… (4m 11s · ↓ 5.9k tokens · thought for 2s)); deferring recycle`
  **byte-identically for six hours** while the lane had been stuck in one
  `Bash(...)` call since 15:40.
- Remediation was `kill -9` on the orphans; the mismatch flood went from ~7
  lines to 0 in 35 seconds.

Six hours of a wedged, double-billing lane, and the control plane's own logs said
"active work" the entire time.

---

### 1.3 · Risk 3 — the SLA / recycle / context-recovery state machine is over-coupled

**Finding: one function decides everything, and its correctness lives in its
branch ordering rather than in any structure a reader can check.**

**Measured:**

- **31 mutable fields** on a single lane entry: `sessionKey, cwd, tmuxName,
  token, state, pid, bootAt, lastPongAt, failures, nextBackoffMs, lastActivityAt,
  breakerOpenedAt, freshSessionId, lastFailureKind, connected, lastDisconnectAt,
  relayPending, slaOwedAt, slaRecycles, nudge, upstreamHold, deferNotedOwedAt,
  deferSpinner, blockNotedOwedAt, thrashNotedOwedAt, working, workingLastEndAt,
  relief, reliefLastAt, thrashAlerted, thrashSince`.
- **`sweepOnce()` spans lines 2501–3053 — 552 lines**, with **54+ branch heads**
  in the 2400–3000 window.
- The cascade is **9 levels deep** and order-dependent:
  stable-reset → `!alive` → conn-count watchdog → pong-age wedge → unconditional
  relay bound-timeout (#71) → reply-SLA arm → `spinnerFrozen` →
  `armAndSurfacePrompt` → `thrash !== null` → busy-defer (#76) →
  `upstreamBlock !== null && !unknownHoldExhausted` → else reply-egress nudge.

Almost every field and every branch traces to a dated incident. That is not an
accident of style — it is how the system got reliable, and the ordering is
load-bearing. `thrash` sits **above** busy-defer and upstream-hold *on purpose*,
because a thrashing lane looks busy and would otherwise be deferred forever. The
reply-egress nudge is explicitly **not** keyed on transcript mtime (changed
2026-08-14) because autocompact rewrites the transcript and forged "answered".

**Why it is nonetheless a risk:** that knowledge is encoded only as position in a
552-line function. There is no type that says "these are the possible outcomes",
no way to test the *decision* separately from the *effect*, and no way to replay
a past incident's inputs and assert what the sweep would have decided. Adding a
tenth condition means reasoning about nine existing precedences at once, in a
function too long to hold in view.

**Therefore this is deliberately P1, not P0.** Refactoring a state machine whose
correctness is undocumented ordering, *before* you can observe or replay it, is
how the reliability earned over months gets thrown away in one afternoon. The
correct sequence is: observe it (P0-3) → extract the decision as a pure function
under golden tests with **zero behaviour change** (P1-1) → only then let anything
else consume that decision. §2.5 specifies exactly that, and specifies that the
extraction must be provably behaviour-preserving.

---

### 1.4 · Risk 4 — no trace, no metrics, no incident evidence

**Finding: the system cannot explain its own past. Everything below is counted,
not estimated.**

| Check | Result |
|---|---|
| `grep -rniE 'metric\|prometheus\|otel\|opentelemetry\|traceId\|span\|histogram' src` | **0 hits.** No metrics, no tracing, not even a counter. |
| Logging primitives | **One** `log()`, defined at `sessions.ts:1252`, 63 call sites. `ipc.ts` and `inbox.ts` have **none**. |
| `daemon.log` size | 16,474 lines / 1,468,656 bytes |
| Structured lines in it | **0** |
| Lines with a **date** | 5,741 |
| Lines with a **time only**, no date (`[10:33:16 PM]`) | **10,733** |
| Log rotation logic | **None exists anywhere in `src`.** |
| `runtime/.claude/hermes/logs/` | **3,690 entries / 22 MB**, oldest 2026-06-06 |
| …of which heartbeat logs | **3,661 × `heartbeat-<ts>.log` @ 285 bytes**, written every 30 min, never cleaned |
| …the rest | 17 `discord-*.log`, 8 `bootstrap-*.log`, 1 `daemon.log`, 1 stale pre-migration copy, 2 deploy artifacts |
| Orphaned durable store | `~/Projects/claudehermes.retired-20260718/.claude/hermes/inbox.db` — **471 KB, 176 real inbound rows**, last written 2026-07-18, never cleaned |

**A second, abandoned copy of the evidence store.** The retired 2026-07-18
checkout still holds its own `inbox.db` with 176 rows of real Discord message
content (verified by row count and `max(created_at)`, not by reading bodies).
It is inert — no process opens it — but it is chat history sitting outside the
live tree, and **P0-3's retention sweep as designed would not catch it**: that
sweep is scoped to `runtime/.claude/hermes/logs/`. Deleting it is destructive and
is Benjamin's call, not this document's; it is listed here so the decision is at
least on the record (see §5 decision 4).

**What the date-less timestamp actually costs.** The tail of `daemon.log` reads
`10:33:16 PM`, then `10:35:46 PM`, then `7:11:00 PM` — three lines, descending,
spanning multiple days, with **nothing in the line to say which day**. 10,733
lines are in that state. Reconstructing any incident older than "today" means
guessing at day boundaries from content. During the orphan-lane incident the
useful evidence had to be regenerated live with `pgrep` and `tmux list-panes`,
because the log could not answer it.

**What is missing beyond timestamps.** There is no correlation identity. An
inbound message becomes a row, becomes a frame, becomes a pane, becomes a reply —
and no field joins those five events. Answering "what happened to the message
Benjamin sent at 22:31" requires reading four subsystems' prose logs and matching
on wording. There is likewise no counter for the things that have actually gone
wrong before: recycles by cause, wedges by kind, token mismatches, upstream
holds, thrash events, orphan reaps. Every one of those was diagnosed by a human
reading prose after the fact.

**Unbounded growth is the quiet part.** 3,661 files accumulated in ~11 weeks with
no cleanup path. It is 22 MB today, so it is not urgent — but nothing in the
codebase will ever stop it, and it is the same class of bug as the orphan leak:
a resource created on a schedule with no matching release.

---

### 1.5 · Risk 5 — the IPC protocol is duplicated with no version contract

**Finding: correct as stated — and the obvious fix is wrong, for a reason worth
writing down.**

**Evidence:**

| Check | Result |
|---|---|
| `grep -rn 'protocolVersion\|PROTOCOL_VERSION\|schemaVersion' src` | **0 hits.** No version field on any message, in either direction. |
| Does the shim import the broker codec? | **No.** `src/shim/channel-shim.ts` imports only the MCP SDK, `node:fs`, `node:net`. |
| Duplicated codec in the shim | `MAX_FRAME_BYTES` `:598`, `frame()` `:600`, `createFrameDecoder()` `:607`, `writeFrame()` `:846` — hand copies of `src/broker/ipc.ts`. |
| Enforcement of the duplication | **Comments only.** `ipc.ts:3-4` "byte-identical to `src/shim/channel-shim.ts`'s inline copy"; `channel-shim.ts:594-597` "Codec MUST stay byte-identical to `src/broker/ipc.ts`… `MAX_FRAME_BYTES` must match ipc.ts". Two files each telling the *reader* to keep them in sync. Nothing tells the *build*. |
| A third copy | `tests/manual/broker-fakeshim.ts:44` — "duplicated inline, byte-identical". So it is 3 copies, not 2. |
| Message types | 13, dispatched by string-literal `switch (msg.type)` at `channel-shim.ts:1120-1337`, mirrored by hand on the broker side. |

**The twist — why "just import `ipc.ts`" does not work.** `installChannelShim()`
(`sessions.ts:737-750`) deploys the shim by
`copyFileSync(shimPath, target)` into
`~/.claude/plugins/cache/…/discord@claude-plugins-official/<ver>/server.ts`,
masquerading it as the vendor channel plugin so that
`claude --channels plugin:<id>` loads it **without** the interactive
`--dangerously-load-development-channels` confirmation — which would wedge a
headless lane.

That is a **single-file copy landing outside the repo**. A relative import
`../broker/ipc.ts` would resolve to nothing at the destination. The duplication
is therefore *structurally forced by the deployment mechanism*, not carelessness.
Any plan that says "extract a shared module and import it from both sides" is
wrong at the first step, and would break lane spawning on the first restart.

Two viable fixes, and they should ship in this order:

- **P0-4 (cheap, zero runtime change): make drift *loud* instead of silent.** A
  conformance test that extracts the codec block from both files and asserts they
  are byte-identical, plus a `protocolVersion` on `hello`/`hello_ack` so a
  mismatched pair refuses with a structured error rather than misbehaving. Catches
  the drift at `bun test`, before a restart.
- **P1-2 (the real fix): generate the shim.** Turn `installChannelShim` from
  *copy* into *render* — inline the canonical codec from `ipc.ts` into the shim
  text at install time, so one source of truth produces the single file the plugin
  cache needs. Deferred because it changes the lane spawn path, which is the one
  path where a mistake takes every lane down at once.

**What is already right:** the frame decoder poisons itself on overflow rather
than resyncing on garbage; malformed JSON is skipped, not fatal; `brokerSockPath()`
respects the 104-byte `sun_path` limit by hashing the cwd; `HELLO_DEADLINE_MS`
destroys a socket that never identifies itself. The wire format is sound. It is
the *contract* around it that is unwritten.

---

### 1.6 · Bonus finding — two encoders for the same path, one of them wrong

Found while designing §3 (the adapter seam), not part of the five stated risks.
Kept because it is cheap, user-visible, and is a miniature of the whole Harness v2
problem: the same fact about the agent — *where does it store a transcript?* — is
encoded twice, in two modules, differently.

| | Function | Mapping | Verdict |
|---|---|---|---|
| A | `src/broker/sessions.ts:3276` `transcriptPathFor()` | `cwd.replace(/[^a-zA-Z0-9]/g, "-")` | **correct** |
| B | `src/runtime/claude-paths.ts:21` `projectSlugFromCwd()` | `cwd.replace(/[\\/:]/g, "-")` | **wrong** — keeps `_`, `.`, spaces, CJK |

**Proven, not inferred.** A live probe settled it today (no production change; a
throwaway `/tmp` dir and one `-p` call, both cleaned up):

```
cwd  /tmp/hermes_probe_a.b_c   (realpath /private/tmp/hermes_probe_a.b_c)
  ⇒  ~/.claude/projects/-private-tmp-hermes-probe-a-b-c
```

Both `_` and `.` were mapped to `-`. Corroborating census: **0 of 2474** project
dirs on the Air, and **0 of 165** meaningful ones on the mini, contain any
character outside `[-a-zA-Z0-9]` (the mini's two exceptions are an empty dir and a
hand-made `_NUKED-…` rename).

**Impact — live on this machine.** `src/commands/discord.ts:2477-2479` is
`projectSlugFromCwd()`'s only production consumer: the Discord `/context` command
builds `~/.claude/projects/<slug>/<sessionId>.jsonl` and, on a miss, answers
**"Conversation file not found."** The Air's settings.json maps two lane cwds that
contain `_`:

- `/Users/benjaminwong/Projects/maths_prep`
- `/Users/benjaminwong/Projects/funding_proposal`

For those two lanes `/context` is broken today, and the failure is indistinguishable
from "this lane has no transcript yet". The irony is on the record: the doc comment
directly above the wrong line describes this exact symptom as the bug it was
written to fix — the 2026 fix generalised `/` to `[\\/:]` for Windows and stopped
one character class short.

**A second, smaller subtlety:** claude encodes the **realpath** (`/tmp` became
`/private/tmp` above). Neither A nor B resolves symlinks. Harmless for every
current lane cwd (all real paths under `/Users/…`), so it is noted, not fixed —
but an adapter that hard-codes the naive form will inherit the trap.

*(`src/runtime/claude-paths.test.ts` only covers `/` and the Windows drive `:`, so
no test locks in the wrong behaviour — the fix is free of test churn.)*

---

## 2 · Plan

> **For agentic workers:** implement task-by-task. Steps use `- [ ]` checkboxes.
> **Read §0.2 Global Constraints before starting any task** — the territory
> rule, the 04:35 window and the no-`git pull` rule apply to every one of them.

Ordering rationale: **make it observable before making it different.** P0-3
(evidence) is listed third but has no dependency on the others and can be built
in parallel from day one; P1-1 (the `sweepOnce` extraction) is *blocked* on it,
because you cannot safely refactor a state machine you cannot replay.

### 2.0 · Two checked-and-cleared non-findings

Recorded so nobody re-opens them:

- **Flag-spelling mismatch — not a bug.** `sessions.ts:1710` uses
  `--disallowed-tools` while `runner.ts:668` uses `--disallowedTools`.
  `claude --help` (2.1.235) shows `--disallowedTools, --disallowed-tools <tools...>`
  — the same flag, two accepted spellings. Both paths work. *(Verified today.)*
- **"The shim should just import `ipc.ts`" — not viable.** See §1.5: the shim is
  deployed by `copyFileSync` to a path outside the repo. Any relative import
  breaks lane spawn.

---

### P0-1 · Give the lane an actual security boundary

**Why first:** §1.1 — `settings.security` is dead config on the lane path. This is
the only finding where the system's behaviour contradicts its own configuration.

**Files:**
- Create: `src/broker/lane-security.ts`
- Create: `src/broker/lane-security.test.ts`
- Create: `tests/manual/probe-lane-permissions.ts` (throwaway-lane probe, never runs in CI)
- Modify: `src/broker/sessions.ts:1700-1719` (the argv block) and `:1616` (the `--settings` payload)
- Modify: `src/config.ts` (add optional `laneSecurity`, parsed like `userLanes`)
- **Not touched:** `src/runner.ts` — its `buildSecurityArgs()` is correct for the
  heartbeat path and must keep its current behaviour.

**Interfaces:**
- Consumes: `SecurityConfig` from `src/config.ts` — `{ level: SecurityLevel;
  allowedTools: string[]; disallowedTools: string[]; bypassPermissions: boolean }`
  where `SecurityLevel = "locked" | "strict" | "moderate" | "unrestricted"`.
- Produces: `buildLaneSecurityArgs(opts: LaneSecurityOpts): string[]` and
  `type LaneSecurityOpts = { cwd: string; security: SecurityConfig; laneSecurity?: Record<string, SecurityConfig> }`.
  Consumed by `sessions.ts` at the argv site only.

**Design, and the constraint that shapes it.** You cannot simply call
`buildSecurityArgs()` from the lane path. `locked` emits `--allowedTools` **without**
`--dangerously-skip-permissions`, and a no-TTY lane that hits a permission prompt
wedges forever — a previously-observed wedge class. So the lane needs its own
derivation with a hard floor: never emit a config that can produce a prompt.

`claude --help` (2.1.235) offers a lever that may be strictly better than bypass:
`--permission-mode <mode>` accepts `acceptEdits | auto | bypassPermissions |
manual | dontAsk | plan`. **`dontAsk` is the interesting one** — if it means "do
not prompt, but still evaluate deny rules", a lane could be genuinely constrained
*and* prompt-free. **未驗證.** Step 1 exists to settle it before anything is built.

- [ ] **Step 1: Probe which lever actually bites under a headless lane.** No
      production file changes. Spawn a throwaway `claude` in a temp cwd, once per
      arm, and ask it to run a tool that should be blocked:

```bash
# Arm A — today's lane config. Is --disallowed-tools even enforced under bypass?
mkdir -p /tmp/lane-probe-a && cd /tmp/lane-probe-a
claude -p 'Run the bash command: echo PROBE_A_RAN' \
  --disallowed-tools Bash --dangerously-skip-permissions

# Arm B — dontAsk instead of bypass, deny rules via --settings
mkdir -p /tmp/lane-probe-b && cd /tmp/lane-probe-b
claude -p 'Run the bash command: echo PROBE_B_RAN' \
  --permission-mode dontAsk \
  --settings '{"permissions":{"deny":["Bash"]}}'

# Arm C — does an allowlist restrict the surface while bypass is on?
mkdir -p /tmp/lane-probe-c && cd /tmp/lane-probe-c
claude -p 'Run the bash command: echo PROBE_C_RAN' \
  --allowed-tools Read,Grep,Glob --dangerously-skip-permissions
```

      Record for each arm: did `PROBE_x_RAN` appear, and did the process exit or
      hang? **Write the three answers into this file before writing any code.**
      Interpretation: an arm whose marker is absent *and* which exits cleanly is a
      usable lever. An arm that hangs is disqualified outright — it is the wedge.

- [ ] **Step 2: Write the failing test** (`src/broker/lane-security.test.ts`):

```ts
import { describe, expect, test } from "bun:test";
import { buildLaneSecurityArgs } from "./lane-security";
import type { SecurityConfig } from "../config";

const MODERATE: SecurityConfig = {
  level: "moderate", allowedTools: [], disallowedTools: [], bypassPermissions: false,
};

describe("buildLaneSecurityArgs — the floor is not negotiable", () => {
  test("AskUserQuestion is always denied, even with an empty config", () => {
    const args = buildLaneSecurityArgs({ cwd: "/tmp/x", security: MODERATE });
    const i = args.indexOf("--disallowed-tools");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args[i + 1].split(",")).toContain("AskUserQuestion");
  });

  test("exactly ONE --disallowed-tools flag is emitted (repeat-merge is unspecified)", () => {
    const args = buildLaneSecurityArgs({
      cwd: "/tmp/x",
      security: { ...MODERATE, disallowedTools: ["WebFetch", "WebSearch"] },
    });
    expect(args.filter((a) => a === "--disallowed-tools")).toHaveLength(1);
  });

  test("settings disallowedTools are merged into the floor, not replacing it", () => {
    const args = buildLaneSecurityArgs({
      cwd: "/tmp/x",
      security: { ...MODERATE, disallowedTools: ["WebFetch"] },
    });
    const set = args[args.indexOf("--disallowed-tools") + 1].split(",");
    expect(set).toContain("AskUserQuestion");
    expect(set).toContain("WebFetch");
  });

  test("a per-lane override wins over the global for that cwd only", () => {
    const laneSecurity = {
      "/Users/x/dataroom": { ...MODERATE, disallowedTools: ["Bash"] },
    };
    const tight = buildLaneSecurityArgs({
      cwd: "/Users/x/dataroom", security: MODERATE, laneSecurity,
    });
    const loose = buildLaneSecurityArgs({
      cwd: "/Users/x/other", security: MODERATE, laneSecurity,
    });
    expect(tight[tight.indexOf("--disallowed-tools") + 1].split(",")).toContain("Bash");
    expect(loose[loose.indexOf("--disallowed-tools") + 1].split(",")).not.toContain("Bash");
  });

  test("a trailing slash in the override key still matches", () => {
    const laneSecurity = {
      "/Users/x/dataroom/": { ...MODERATE, disallowedTools: ["Bash"] },
    };
    const args = buildLaneSecurityArgs({
      cwd: "/Users/x/dataroom", security: MODERATE, laneSecurity,
    });
    expect(args[args.indexOf("--disallowed-tools") + 1].split(",")).toContain("Bash");
  });

  test("no override map at all behaves exactly like today", () => {
    const args = buildLaneSecurityArgs({ cwd: "/tmp/x", security: MODERATE });
    expect(args).toContain("--dangerously-skip-permissions");
  });
});
```

- [ ] **Step 3: Run it and confirm it fails.** `bun test src/broker/lane-security.test.ts`
      → FAIL, "Cannot find module './lane-security'".

- [ ] **Step 4: Implement `src/broker/lane-security.ts`.** Note the cwd
      normalisation is copied from `src/user-lanes.ts` deliberately — same
      semantics, and *not* realpath, because the configured cwd may not exist on
      the machine reading the settings.

```ts
import type { SecurityConfig } from "../config";

/** Tools a broker lane may NEVER call, whatever settings say. */
const LANE_FLOOR_DISALLOWED = ["AskUserQuestion"] as const;

export type LaneSecurityOpts = {
  cwd: string;
  security: SecurityConfig;
  laneSecurity?: Record<string, SecurityConfig>;
};

function normalizeCwd(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "/") return trimmed;
  return trimmed.replace(/\/+$/, "");
}

function resolveForCwd(opts: LaneSecurityOpts): SecurityConfig {
  if (!opts.laneSecurity) return opts.security;
  const target = normalizeCwd(opts.cwd);
  for (const [key, cfg] of Object.entries(opts.laneSecurity)) {
    if (normalizeCwd(key) === target) return cfg;
  }
  return opts.security;
}

export function buildLaneSecurityArgs(opts: LaneSecurityOpts): string[] {
  const cfg = resolveForCwd(opts);
  const args: string[] = [];

  // A headless lane must never be able to reach a prompt: a prompt is a wedge.
  // This stays unconditional until the Step 1 probe proves another mode is
  // prompt-free AND enforcing.
  args.push("--dangerously-skip-permissions");

  const denied = new Set<string>(LANE_FLOOR_DISALLOWED);
  for (const t of cfg.disallowedTools) denied.add(t);
  args.push("--disallowed-tools", [...denied].join(","));

  if (cfg.allowedTools.length > 0) {
    args.push("--allowed-tools", cfg.allowedTools.join(","));
  }
  return args;
}
```

- [ ] **Step 5: Run the tests.** `bun test src/broker/lane-security.test.ts` → PASS.

- [ ] **Step 6: Wire it into the argv site.** In `src/broker/sessions.ts:1700-1719`,
      replace the literal `"--disallowed-tools", "AskUserQuestion"` pair with a
      spread of `buildLaneSecurityArgs({ cwd, security, laneSecurity })` and delete
      the now-redundant hard-coded `"--dangerously-skip-permissions"` line (the
      builder emits it). Thread `security` / `laneSecurity` in from the existing
      settings object the spawn path already receives.

- [ ] **Step 7: Prove the wiring did not change today's behaviour.** Add to
      `src/broker/sessions.test.ts` an assertion that a spawn with the shipped
      default settings produces an argv containing exactly
      `--dangerously-skip-permissions` and `--disallowed-tools AskUserQuestion` —
      i.e. **byte-identical to what lanes get today** when no `laneSecurity` is
      configured. Then `bun test src` → expect **the current baseline, 0 fail** (see §0.1's
      flake caveat).

- [ ] **Step 8: Update `settings.json.example` and `SPEC-per-user-lane-acl.md`'s
      closing note** to record that lane privilege is now configurable and that
      `security.level` still does **not** apply to lanes (only `allowedTools` /
      `disallowedTools` do). Leaving that half-truth undocumented is what caused
      this finding.

- [ ] **Step 9: Commit.**

```bash
git add src/broker/lane-security.ts src/broker/lane-security.test.ts \
        src/broker/sessions.ts src/config.ts tests/manual/probe-lane-permissions.ts
git commit -m "feat(broker): per-lane tool policy — settings.security now reaches lanes"
```

**Migration:** none. No schema, no state. `laneSecurity` absent ⇒ byte-identical
behaviour to today (asserted by Step 7).
**Rollback:** revert the `sessions.ts` argv hunk to the two literal flags. The new
module becomes dead code; nothing else references it. One-hunk revert, no state to
unwind.
**Tests:** `bun test src/broker/lane-security.test.ts` (6 new), plus the
sessions-argv regression in Step 7. Full suite must stay at baseline, 0 fail.
**Restart needed:** **YES** — argv is read at lane spawn. Queue for the 04:35 HKT
window. Ship cross-machine as an anchor-based applier (§0.2 rule 3); the anchor is
the `"--disallowed-tools", "AskUserQuestion"` literal pair, which is unique in the
file and identical on all three machines.

**Follow-on, gated on Benjamin's decision (not part of this task):** populate
`userLanes` so the ACL stops being inert. **Order matters** — the daemon must be
running ACL code *before* anyone is added to `allowedUserIds`, or that line opens
all 7 mapped channels (§1.1).

---

### P0-2 · Stop the pane parsers from being fooled, and pin them to reality

**Why:** §1.2 — control-plane signals are parsed out of a third-party TUI's
screen, sharing a character stream with user and model content, versioned against
nothing.

**Explicitly NOT in this task:** removing pane scraping. That is Harness v2's job
(§3), it needs a replacement signal source, and doing it now would take out every
lane's health detection at once. P0-2 makes the existing parsers **honest and
pinned**: hard to fool, and loudly broken when the TUI changes.

**Files:**
- Create: `tests/fixtures/panes/` (captured real pane text, one file per case)
- Create: `src/broker/pane-provenance.ts` + `.test.ts`
- Modify: `src/broker/transcript-activity.ts` (`paneAutocompactThrash`,
  `paneUpstreamBlock` — gate their matches through the provenance predicate)
- Modify: `src/broker/transcript-activity.test.ts` (fixture-driven cases)
- **Not touched:** `sessions.ts`. This task changes *what the parsers return*, not
  who calls them.

**Interfaces:**
- Produces: `isControlPlaneLine(line: string): boolean` and
  `paneChromeTail(paneText: string, maxLines: number): string[]`.
- Consumed by `transcript-activity.ts` only.

**The idea.** Today's defence is a line bound (`THRASH_TAIL_LINES = 30`) — it makes
a collision *unlikely*. The upgrade is to require a match to also look like TUI
chrome rather than conversation: banners are rendered without the transcript's
`⎿`/`│`/`>` gutter prefixes and without markdown fencing. A line inside a fenced
block, a quoted block, or a tool-result gutter is **content** and must never drive
a control decision. That is still a heuristic — the honest framing is
"defence in depth on top of the bound", not "now it is safe". The *real* boundary
is §3's out-of-band signal.

- [ ] **Step 1: Capture the fixture corpus from real panes.** No code changes.
      For each of: idle lane, spinner running, autocompact-thrash banner,
      429 banner, 529 banner, auth-error banner, and **a lane whose conversation
      merely quotes each of those strings** — capture and save:

```bash
mkdir -p tests/fixtures/panes
tmux capture-pane -p -t <lane> > tests/fixtures/panes/<case>.txt
```

      Redact any user content that is not needed for the assertion. Commit the
      corpus in its own commit so it is reviewable as data.

- [ ] **Step 2: Write the failing canary test** — the one the source comment says
      would fail today (`src/broker/transcript-activity.test.ts`):

```ts
import { readFileSync } from "node:fs";
import { test, expect } from "bun:test";
import { paneAutocompactThrash, paneUpstreamBlock } from "./transcript-activity";

const fx = (n: string) => readFileSync(`tests/fixtures/panes/${n}.txt`, "utf8");

test("a lane DISCUSSING thrashing is not detected as thrashing", () => {
  expect(paneAutocompactThrash(fx("conversation-quotes-thrash"))).toBeNull();
});

test("a real thrash banner is still detected", () => {
  expect(paneAutocompactThrash(fx("thrash-banner"))).not.toBeNull();
});

test("a pasted 429 body inside a tool result is not an upstream block", () => {
  expect(paneUpstreamBlock(fx("conversation-quotes-429"))).toBeNull();
});

test("a real 429 banner is still an upstream block", () => {
  const b = paneUpstreamBlock(fx("rate-limit-banner"));
  expect(b?.kind).toBe("rate-limit");
});
```

- [ ] **Step 3: Run it and watch the canaries fail.**
      `bun test src/broker/transcript-activity.test.ts` → the two
      "conversation quotes" cases FAIL (they detect), the two real-banner cases PASS.
      **This failure is the finding, reproduced as a test.** Do not skip it.

- [ ] **Step 4: Implement `src/broker/pane-provenance.ts`:**

```ts
/** Gutter glyphs the TUI prefixes to transcript / tool-result lines. */
const CONTENT_GUTTER = /^\s*[⎿│┃>┆·]/;
/** A fence toggles content mode for everything until the next fence. */
const FENCE = /^\s*```/;

/** True when the line is TUI chrome, i.e. may drive a control decision. */
export function isControlPlaneLine(line: string): boolean {
  return !CONTENT_GUTTER.test(line);
}

/**
 * The last `maxLines` lines, minus anything inside a fenced block and minus
 * gutter-prefixed content. Fences are counted from the TOP so an unbalanced
 * tail cannot flip the whole window into "code".
 */
export function paneChromeTail(paneText: string, maxLines: number): string[] {
  const all = paneText.split("\n");
  const inFence: boolean[] = [];
  let open = false;
  for (const l of all) {
    if (FENCE.test(l)) open = !open;
    inFence.push(open);
  }
  const start = Math.max(0, all.length - maxLines);
  const out: string[] = [];
  for (let i = start; i < all.length; i++) {
    if (inFence[i]) continue;
    if (!isControlPlaneLine(all[i])) continue;
    out.push(all[i]);
  }
  return out;
}
```

- [ ] **Step 5: Route the two detectors through it.** In
      `transcript-activity.ts`, `paneAutocompactThrash` currently scans the last
      `THRASH_TAIL_LINES` raw lines; change it to scan
      `paneChromeTail(paneText, THRASH_TAIL_LINES)`. Same for `paneUpstreamBlock`
      with `UPSTREAM_BLOCK_TAIL_LINES`. **Leave `parsePaneStatus` and
      `parseContextPct` alone** — the spinner is already glyph-anchored (#82) and
      the context readout is chrome by construction.

- [ ] **Step 6: Run the full parser suite.**
      `bun test src/broker/transcript-activity.test.ts` → all PASS, including the
      pre-existing cases. Then `bun test src` → baseline, 0 fail.

- [ ] **Step 7: Add the staleness alarm.** A parser that silently stops matching
      is the dangerous failure. Add a counter (from P0-3's registry) incremented
      on every successful spinner parse, and a daily log line when a lane has been
      spawned and alive for > 6h with **zero** spinner matches — the signature of a
      TUI change having broken the regex. Assert it in a unit test with a fake
      clock; do not wait for a real 6h.

- [ ] **Step 8: Commit.**

```bash
git add tests/fixtures/panes src/broker/pane-provenance.ts \
        src/broker/pane-provenance.test.ts src/broker/transcript-activity.ts \
        src/broker/transcript-activity.test.ts
git commit -m "fix(broker): pane control signals ignore quoted content; pin parsers to fixtures"
```

**Migration:** none.
**Rollback:** revert the two call-site hunks in `transcript-activity.ts`; the
provenance module and the fixtures are inert. Keep the fixtures even on rollback —
they are evidence, not code.
**Tests:** 4 new canaries + the fixture corpus + the staleness unit test. All
existing `transcript-activity` tests must stay green unchanged — if one breaks, the
provenance filter is too aggressive and is discarding real chrome.
**Restart needed:** **YES** (parser code runs in the daemon). 04:35 window.
**Risk note:** this makes detection *stricter*. The failure mode of a bug here is
a **missed** thrash or upstream block, i.e. a lane that recycles later than it
should — degraded, not destructive. Prefer that over the alternative.

---

### P0-3 · Make the system able to explain its own past

**Why:** §1.4 — zero metrics, zero tracing, 10,733 date-less log lines, no
rotation, 3,661 uncleaned files. During the orphan-lane incident the evidence had
to be regenerated live because the log could not answer the question.

**Files:**
- Create: `src/broker/observe.ts` + `.test.ts` (structured emitter + counters)
- Create: `src/broker/log-retention.ts` + `.test.ts`
- Modify: `src/broker/sessions.ts:1252` (`log()` — emit structured alongside human)
- Modify: `src/broker/ipc.ts` (adopt the emitter at frame/hello/mismatch sites)
- **Not touched — territory rule:** `src/broker/inbox.ts`, `src/commands/start.ts`.
  This is why the trace id is **derived**, never a new column (below).

**Interfaces:**
- Produces:
  - `emit(evt: BrokerEvent): void` where
    `type BrokerEvent = { at: string; kind: string; lane?: string; trace?: string; [k: string]: unknown }`
  - `counter(name: string, by?: number): void` and `snapshotCounters(): Record<string, number>`
  - `traceOf(sessionKey: string, seq: number): string`
  - `sweepRetention(dir: string, now: number, opts: RetentionOpts): RetentionPlan`

**The trace id, and why it needs no migration.** An inbound already has a unique
identity: `(session_key, seq)`, with `seq` an `AUTOINCREMENT` primary key. So
`traceOf(sessionKey, seq)` = a stable correlation id derivable at every stage
from data each stage already holds — **no inbox schema change, no migration, no
collision with the sibling thread's work.** That constraint produced a better
design than a new column would have.

- [ ] **Step 1: Write the failing test** (`src/broker/observe.test.ts`):

```ts
import { describe, expect, test } from "bun:test";
import { emit, counter, snapshotCounters, resetCounters, traceOf } from "./observe";

describe("structured emitter", () => {
  test("every line carries a full ISO-8601 timestamp with a date", () => {
    const lines: string[] = [];
    emit({ kind: "lane.spawn", lane: "workspace:abc" }, (l) => lines.push(l));
    const parsed = JSON.parse(lines[0]);
    expect(parsed.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(parsed.kind).toBe("lane.spawn");
    expect(parsed.lane).toBe("workspace:abc");
  });

  test("the trace id is stable and derived, needing no storage", () => {
    expect(traceOf("workspace:abc", 41)).toBe(traceOf("workspace:abc", 41));
    expect(traceOf("workspace:abc", 41)).not.toBe(traceOf("workspace:abc", 42));
    expect(traceOf("workspace:abc", 41)).not.toBe(traceOf("workspace:xyz", 41));
  });

  test("counters accumulate by cause, which is the whole point", () => {
    resetCounters();
    counter("lane.recycle.wedged");
    counter("lane.recycle.wedged");
    counter("lane.recycle.sla");
    expect(snapshotCounters()["lane.recycle.wedged"]).toBe(2);
    expect(snapshotCounters()["lane.recycle.sla"]).toBe(1);
  });

  test("a secret-shaped value is never emitted verbatim", () => {
    const lines: string[] = [];
    emit({ kind: "lane.hello", token: "sk-ant-oat01-EXAMPLE-NOT-REAL" }, (l) => lines.push(l));
    expect(lines[0]).not.toContain("EXAMPLE-NOT-REAL");
    expect(JSON.parse(lines[0]).token).toBe("[redacted]");
  });
});
```

- [ ] **Step 2: Run it, confirm it fails.** `bun test src/broker/observe.test.ts`
      → FAIL, module not found.

- [ ] **Step 3: Implement `src/broker/observe.ts`.** Keys matching
      `/token|secret|key|password|authorization/i` are redacted before
      serialisation — a structured log is exactly where a token would otherwise
      leak into a file that gets pasted around (see `~/.claude/secrets-hygiene.md`).

```ts
const REDACT = /token|secret|key|password|authorization/i;
const counters = new Map<string, number>();

export type BrokerEvent = { kind: string; [k: string]: unknown };

export function traceOf(sessionKey: string, seq: number): string {
  return `${sessionKey}#${seq}`;
}

export function counter(name: string, by = 1): void {
  counters.set(name, (counters.get(name) ?? 0) + by);
}
export function snapshotCounters(): Record<string, number> {
  return Object.fromEntries(counters);
}
export function resetCounters(): void {
  counters.clear();
}

export function emit(evt: BrokerEvent, sink: (line: string) => void = console.log): void {
  const out: Record<string, unknown> = { at: new Date().toISOString() };
  for (const [k, v] of Object.entries(evt)) {
    out[k] = REDACT.test(k) ? "[redacted]" : v;
  }
  sink(JSON.stringify(out));
}
```

- [ ] **Step 4: Run the tests.** → PASS.

- [ ] **Step 5: Adopt it at `sessions.ts:1252` without breaking the human log.**
      `log()` keeps printing its current human line **verbatim** — 63 call sites and
      an operator's muscle memory depend on it — and additionally calls
      `emit()`. Two streams, one call. Add `counter()` at the six causes that have
      actually mattered: `lane.recycle.<cause>`, `lane.wedge.<kind>`,
      `ipc.token_mismatch`, `lane.upstream_hold`, `lane.thrash`, `lane.orphan_reap`.

- [ ] **Step 6: Fix the date-less timestamp.** The 10,733 time-only lines come from
      the human formatter. Change it to full ISO-8601. Assert with a unit test that
      the human line now matches `/^\[\d{4}-\d{2}-\d{2}T/`. This is a one-line change
      with the highest evidence-per-byte ratio in the whole plan.

- [ ] **Step 7: Write the failing retention test** (`src/broker/log-retention.test.ts`):

```ts
import { describe, expect, test } from "bun:test";
import { sweepRetention } from "./log-retention";

const DAY = 86_400_000;

describe("log retention — plan only, never deletes by itself", () => {
  const now = Date.parse("2026-08-25T00:00:00Z");
  const files = [
    { name: "heartbeat-old.log", mtime: now - 30 * DAY, bytes: 285 },
    { name: "heartbeat-new.log", mtime: now - 1 * DAY, bytes: 285 },
    { name: "daemon.log", mtime: now, bytes: 1_468_656 },
    { name: "bootstrap-old.log", mtime: now - 60 * DAY, bytes: 900 },
  ];

  test("heartbeat logs past the window are proposed for deletion", () => {
    const plan = sweepRetention(files, now, { heartbeatDays: 14, keepDaemonBytes: 5_000_000 });
    expect(plan.delete.map((f) => f.name)).toContain("heartbeat-old.log");
    expect(plan.delete.map((f) => f.name)).not.toContain("heartbeat-new.log");
  });

  test("daemon.log is NEVER deleted, only proposed for rotation", () => {
    const plan = sweepRetention(files, now, { heartbeatDays: 14, keepDaemonBytes: 1_000_000 });
    expect(plan.delete.map((f) => f.name)).not.toContain("daemon.log");
    expect(plan.rotate.map((f) => f.name)).toContain("daemon.log");
  });

  test("dry-run is the default: the plan is data, the caller acts", () => {
    const plan = sweepRetention(files, now, { heartbeatDays: 14, keepDaemonBytes: 5_000_000 });
    expect(Array.isArray(plan.delete)).toBe(true);
    expect(Array.isArray(plan.rotate)).toBe(true);
  });
});
```

- [ ] **Step 8: Implement `sweepRetention` as a pure function** over a
      `{name, mtime, bytes}[]`, returning `{ delete: [], rotate: [] }`. **It does
      no I/O.** The caller does the deleting, so the policy is unit-testable and a
      bug cannot delete anything on its own.

- [ ] **Step 9: Run it, then dry-run against the real directory** and print the
      plan for the 3,661 heartbeat files **without executing it**. Show the output
      to Benjamin before any deletion happens.

- [ ] **Step 10: Commit.**

```bash
git add src/broker/observe.ts src/broker/observe.test.ts \
        src/broker/log-retention.ts src/broker/log-retention.test.ts \
        src/broker/sessions.ts src/broker/ipc.ts
git commit -m "feat(broker): structured events, derived trace ids, counters, retention policy"
```

**Migration:** **none** — the trace id is derived from `(session_key, seq)`, so no
inbox schema change and no contact with the sibling thread's files.
**Rollback:** `emit()`/`counter()` are additive; revert the `log()` hunk and the
new files go unused. The ISO-8601 timestamp change is independently revertable.
**Tests:** 4 emitter + 3 retention + 1 timestamp-format assertion.
**Restart needed:** **YES** for the daemon-side emitter (04:35 window). The
retention sweep is a **separate offline script** and needs no restart — run it by
hand after Benjamin reviews the dry-run.
**Deliberately out of scope:** Prometheus/OTel. `snapshotCounters()` is a plain
map; exporting it is a P2 decision, not a P0 dependency. Do not add a dependency
to solve a logging problem.

---

### P0-4 · Give the wire protocol a version and a drift alarm

**Why:** §1.5 — no version field anywhere, and three hand-maintained copies of the
codec kept in sync by comments alone.

**Files:**
- Create: `src/broker/protocol.ts` + `.test.ts` (version constant + codec-drift conformance)
- Modify: `src/broker/ipc.ts` (send + validate `protocolVersion` on `hello_ack`)
- Modify: `src/shim/channel-shim.ts` (send `protocolVersion` on `hello`; refuse on mismatch)
- **Not touched:** `installChannelShim()` and the spawn path. Generating the shim
  is P1-2 — deliberately separate, because that path takes every lane down if wrong.

**Interfaces:**
- Produces: `export const PROTOCOL_VERSION = 1;`,
  `isCompatible(theirs: unknown): boolean`,
  `extractCodecBlock(source: string): string`.

**Design.** Two independent guards, because they fail at different times:
*conformance* catches drift at `bun test` (before a restart); the *handshake*
catches a version skew at runtime (e.g. a stale masqueraded `server.ts` left in the
plugin cache from an older install — exactly the shape of the orphan problem, one
layer up).

Back-compat is mandatory: an **old shim sends no `protocolVersion` at all**. Absent
must mean "assume v1 and proceed", never "reject" — otherwise the first restart
after this ships bricks every lane whose plugin cache has not been re-installed.

- [ ] **Step 1: Write the failing conformance test** (`src/broker/protocol.test.ts`):

```ts
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { PROTOCOL_VERSION, isCompatible, extractCodecBlock } from "./protocol";

describe("protocol version handshake", () => {
  test("a shim that sends nothing is treated as v1, not rejected", () => {
    expect(isCompatible(undefined)).toBe(true);
  });
  test("the current version is compatible", () => {
    expect(isCompatible(PROTOCOL_VERSION)).toBe(true);
  });
  test("a future major is refused rather than half-spoken", () => {
    expect(isCompatible(PROTOCOL_VERSION + 1)).toBe(false);
  });
  test("garbage is refused", () => {
    expect(isCompatible("banana")).toBe(false);
  });
});

describe("codec drift is caught by tests, not by an incident", () => {
  test("MAX_FRAME_BYTES is identical in broker and shim", () => {
    const ipc = readFileSync("src/broker/ipc.ts", "utf8");
    const shim = readFileSync("src/shim/channel-shim.ts", "utf8");
    const grab = (s: string) => s.match(/MAX_FRAME_BYTES\s*=\s*([^;]+);/)?.[1].trim();
    expect(grab(shim)).toBe(grab(ipc));
    expect(grab(ipc)).toBeTruthy();
  });

  test("the frame() + createFrameDecoder() block is byte-identical", () => {
    const ipc = extractCodecBlock(readFileSync("src/broker/ipc.ts", "utf8"));
    const shim = extractCodecBlock(readFileSync("src/shim/channel-shim.ts", "utf8"));
    expect(shim.length).toBeGreaterThan(0);
    expect(shim).toBe(ipc);
  });
});
```

- [ ] **Step 2: Run it and confirm it fails.** Module not found; and once the
      module exists, the byte-identical assertion tells you immediately whether the
      three copies have **already** drifted. **If it fails on first run, that is a
      live finding — record the diff in this file before fixing it.**

- [ ] **Step 3: Implement `src/broker/protocol.ts`:**

```ts
export const PROTOCOL_VERSION = 1;

/** Absent ⇒ a pre-versioning shim ⇒ v1. Never reject on absence. */
export function isCompatible(theirs: unknown): boolean {
  if (theirs === undefined || theirs === null) return true;
  if (typeof theirs !== "number" || !Number.isInteger(theirs)) return false;
  return theirs <= PROTOCOL_VERSION;
}

const START = "// ---- CODEC BEGIN (mirrored: broker/ipc.ts <-> shim/channel-shim.ts) ----";
const END = "// ---- CODEC END ----";

/** The mirrored codec region, or "" when the markers are missing. */
export function extractCodecBlock(source: string): string {
  const a = source.indexOf(START);
  const b = source.indexOf(END);
  if (a < 0 || b < 0 || b <= a) return "";
  return source.slice(a + START.length, b).trim();
}
```

- [ ] **Step 4: Add the `CODEC BEGIN` / `CODEC END` markers** around the
      `MAX_FRAME_BYTES` + `frame()` + `createFrameDecoder()` region in **both**
      `src/broker/ipc.ts` and `src/shim/channel-shim.ts`. Comment-only change —
      zero behaviour difference — but it is what makes drift mechanically
      detectable. Reconcile any diff the test surfaces in the same commit.

- [ ] **Step 5: Add the handshake.** Shim: include
      `protocolVersion: PROTOCOL_VERSION` in its `hello` frame (inline the literal
      `1` — the shim still cannot import, §1.5). Broker: on `hello`, if
      `!isCompatible(msg.protocolVersion)`, `emit()` a structured
      `ipc.protocol_mismatch` with both versions, `counter("ipc.protocol_mismatch")`,
      and close the socket **with a distinct log message** — do not let it fall into
      `verifyToken()`'s path, which already conflates "entry missing" with
      "token mismatch" (§1.2). Reply with `protocolVersion` in `hello_ack`.

- [ ] **Step 6: Add the round-trip test** — a fake shim frame with no version
      connects successfully; one with `PROTOCOL_VERSION + 1` is refused with the
      new message and increments the counter. Extend the existing broker-ipc test
      file rather than creating a new harness.

- [ ] **Step 7: Run `bun test src`** → the current baseline, 0 fail, plus the new cases.

- [ ] **Step 8: Commit.**

```bash
git add src/broker/protocol.ts src/broker/protocol.test.ts \
        src/broker/ipc.ts src/shim/channel-shim.ts
git commit -m "feat(ipc): protocol version handshake + codec drift conformance test"
```

**Migration:** none on disk. The **wire** migration is the compatibility rule in
`isCompatible()`: absent ⇒ v1.
**Rollback:** revert the handshake hunks; the markers and the test are inert and
should be **kept** even on rollback — the conformance test has value with or
without versioning.
**Tests:** 4 handshake + 2 conformance + 2 round-trip.
**Restart needed:** **YES**, and note the ordering: the broker must learn to
*tolerate* a missing version **before** any shim starts sending one. Since a
restart re-runs `installChannelShim()` (which re-copies the shim into the plugin
cache), a single 04:35 restart ships both halves atomically on one machine. Across
machines, restart each in its own window rather than half-updating the fleet.

---

### P1-1 · Make `sweepOnce()` replayable — behaviour-preserving extraction

**Blocked on P0-3.** Do not start this until structured events exist; the golden
corpus below is built *from* them.

**Why:** §1.3 — 552 lines, 54+ branch heads, correctness encoded as ordering.
**The goal of this task is explicitly NOT to change any behaviour.** It is to make
the existing behaviour expressible as data so a future change can be diffed.

**Files:**
- Create: `src/broker/sweep-decision.ts` + `.test.ts`
- Create: `tests/fixtures/sweeps/` (recorded input snapshots + expected decisions)
- Modify: `src/broker/sessions.ts:2501-3053`

**Interfaces:**
- Produces:
```ts
export type SweepAction =
  | { kind: "none" }
  | { kind: "reset-stable" }
  | { kind: "respawn"; reason: string }
  | { kind: "recycle"; cause: "wedged" | "sla" | "thrash" | "conn-count" | "pong-age" }
  | { kind: "defer"; why: "busy" | "upstream" | "thrash"; status: string | null }
  | { kind: "nudge"; text: string }
  | { kind: "relay-prompt" }
  | { kind: "hold"; until: number };

export function decideSweep(input: SweepInput, now: number): SweepAction;
```
  `SweepInput` is a **plain readonly snapshot** of the 31 lane fields plus the
  parsed pane signals — no sockets, no tmux, no clock. Purity is the point.

- [ ] **Step 1: Record the golden corpus.** With P0-3 shipped, capture ~40 real
      `SweepInput` snapshots plus the action actually taken, across at least: idle,
      busy, frozen spinner, thrash, 429 hold, unknown-hold exhausted, SLA armed,
      SLA breached, boot grace, disconnected, breaker open. Commit as data.

- [ ] **Step 2: Write the golden test *before* touching `sessions.ts`:**

```ts
import { readdirSync, readFileSync } from "node:fs";
import { expect, test } from "bun:test";
import { decideSweep } from "./sweep-decision";

for (const f of readdirSync("tests/fixtures/sweeps")) {
  test(`golden: ${f}`, () => {
    const { input, now, expected } = JSON.parse(
      readFileSync(`tests/fixtures/sweeps/${f}`, "utf8"),
    );
    expect(decideSweep(input, now)).toEqual(expected);
  });
}
```

- [ ] **Step 3: Extract by *moving*, never by rewriting.** Copy the branch cascade
      into `decideSweep` in its **exact existing order**, replacing each side effect
      with a returned `SweepAction`. Preserve the precedence comments verbatim —
      they are the only record of why `thrash` sits above busy-defer and
      upstream-hold. Any tidy-up is a separate later commit.

- [ ] **Step 4: Run the golden corpus** → every case must pass. A single mismatch
      means the extraction changed behaviour: **fix the extraction, never the
      golden file.**

- [ ] **Step 5: Make `sweepOnce()` a thin executor** — call `decideSweep`, then
      `switch` on the action to perform the effect. The function should shrink from
      552 lines to well under 150.

- [ ] **Step 6: `bun test src`** → baseline + goldens, 0 fail. Then **run the daemon
      against a scratch cwd for 24h** before proposing a restart of the real one.

- [ ] **Step 7: Commit.**

```bash
git add src/broker/sweep-decision.ts src/broker/sweep-decision.test.ts \
        tests/fixtures/sweeps src/broker/sessions.ts
git commit -m "refactor(broker): extract sweep decision as a pure function (no behaviour change)"
```

**Migration:** none. **Rollback:** revert the `sessions.ts` hunk; the pure module
and the corpus stay as documentation of current behaviour.
**Tests:** ~40 golden cases. **Restart needed:** **YES** — and this is the highest-risk
restart in the plan. Ship it alone, in its own window, with nothing else queued.

---

### P1-2 · Generate the shim instead of copying it

**Blocked on P0-4** (the markers and the conformance test are its prerequisites).

Turn `installChannelShim()` (`sessions.ts:737-750`) from `copyFileSync` into
*render*: read `src/shim/channel-shim.ts`, splice the canonical codec region from
`src/broker/ipc.ts` between the `CODEC BEGIN`/`CODEC END` markers, write the
result to the plugin cache. One source of truth, still one self-contained file at
the destination — which is what §1.5 says the deployment actually requires.

**Files:** `src/broker/shim-render.ts` + `.test.ts`; modify
`installChannelShim()`. **Tests:** render is idempotent; rendering twice is
byte-identical; the rendered output's codec block equals `ipc.ts`'s; a missing
marker throws rather than writing a truncated shim. **Migration:** none.
**Rollback:** restore `copyFileSync` — one line; the `server.ts.orig-backup`
vendor backup is untouched by this task either way. **Restart needed:** **YES**,
and this is a lane-spawn-path change: verify on the iMac first (usually 0 lanes,
so a bad render costs nothing) before the mini.

---
### P1-3 · One encoder for the transcript path

**Why:** §1.6 — `projectSlugFromCwd()` keeps `_`, `.`, spaces and CJK; Claude Code
maps them all to `-`. Discord `/context` is broken today on the Air's `maths_prep`
and `funding_proposal` lanes.

**Files:**
- Modify: `src/runtime/claude-paths.ts:21`
- Modify: `src/runtime/claude-paths.test.ts` (add the missing character classes)
- Modify: `src/broker/sessions.ts:3275-3277` — re-export instead of re-implementing
- Modify: `src/broker/sessions.ts:1138` — route the lane binary through the existing
  `claudeArgv()` seam (§3.3 Step 0; it is one line and it belongs with this task)
- **Not touched:** `src/commands/discord.ts`. It already calls
  `projectSlugFromCwd()`; fixing the function fixes the caller, and that file has
  divergent WIP on all three machines (§0.2 rule 3).

**Interfaces:**
- Produces: `projectSlugFromCwd(cwd)` — unchanged signature, corrected mapping.
- `transcriptPathFor()` keeps its signature and becomes a caller, not a twin.

- [ ] **Step 1: Write the failing test** (`src/runtime/claude-paths.test.ts`):

```ts
test("every non-alphanumeric character becomes a dash", () => {
  expect(projectSlugFromCwd("/Users/b/Projects/maths_prep")).toBe("-Users-b-Projects-maths-prep");
  expect(projectSlugFromCwd("/Users/b/Projects/a.b")).toBe("-Users-b-Projects-a-b");
  expect(projectSlugFromCwd("/Users/b/my project")).toBe("-Users-b-my-project");
});

test("the Windows cases still hold", () => {
  expect(projectSlugFromCwd("C:\\Users\\sun\\Downloads\\hermes")).toBe("C--Users-sun-Downloads-hermes");
});

test("broker and runtime agree — there is only one encoder", async () => {
  const { transcriptPathFor } = await import("../broker/sessions");
  const cwd = "/Users/b/Projects/maths_prep";
  expect(transcriptPathFor(cwd, "u", "/h")).toBe(`/h/.claude/projects/${projectSlugFromCwd(cwd)}/u.jsonl`);
});
```

- [ ] **Step 2: Run it and watch the first and third fail** —
      `bun test src/runtime/claude-paths.test.ts`. Expected:
      `-Users-b-Projects-maths_prep` (underscore survived).

- [ ] **Step 3: Fix the mapping** — `src/runtime/claude-paths.ts:21`:

```ts
export function projectSlugFromCwd(cwd: string = process.cwd()): string {
  // Claude Code maps EVERY non-alphanumeric character to "-" — verified by probe:
  // cwd /private/tmp/hermes_probe_a.b_c  ->  -private-tmp-hermes-probe-a-b-c
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}
```

      Keep the existing Windows examples in the doc comment — they stay correct
      under the wider class — and delete the sentence claiming `[\\/:]` is the
      rule.

- [ ] **Step 4: Collapse the twin** — in `src/broker/sessions.ts`, import
      `projectSlugFromCwd` and make `transcriptPathFor()` use it. Update the
      docstring at `:3274` to stop stating the regex twice.
      **Check the import direction first:** `sessions.ts:24` carries a "MUST NOT
      import" rule listing `src/commands/discord.ts` and `src/broker/ipc.ts`.
      `src/runtime/claude-paths.ts` is not on that list and has no imports beyond
      `node:path`, so this direction is legal — but re-read that comment before
      adding the import, do not take this plan's word for it.

- [ ] **Step 5: Close the other duplicate while you are here** (§3.3 Step 0).
      `src/broker/sessions.ts:1138` reads `const claudeBin = opts.claudeBin ?? "claude";`
      — its own resolution, ignoring the seam every other caller uses
      (`runner.ts:756,984,985`, `claude-stream.ts:52`, `evolve/executor.ts:51`).
      Replace it with the seam:

```ts
import { claudeArgv } from "../runtime/claude-cli";  // add to the existing import block

// then, at the (unchanged) line 1138 inside the spawn function:
const claudeBin = opts.claudeBin ?? claudeArgv().join(" ");
```

      Note `claudeArgv()` returns argv **tokens** while `claudeBin` is spliced into
      a shell-quoted string at `:1701`; joining is correct for the default
      (`["claude"]` → `"claude"`) but **write the test first** — a multi-token
      override such as `HERMES_CLAUDE_BIN="bun run fake-claude.ts"` must survive
      `shellQuote`. If it does not, keep the tokens as an array and splice them
      unquoted-as-a-unit rather than papering over it.

- [ ] **Step 6: Test the seam end-to-end** — with `HERMES_CLAUDE_BIN` pointing at a
      fake binary, assert the spawned lane command contains it. This is the first
      lane-spawn test the codebase has; everything in §3 depends on it existing.

- [ ] **Step 7: `bun test src`** → baseline, 0 fail, plus the 3 path cases and the spawn test.

- [ ] **Step 8: Commit.**

```bash
git add src/runtime/claude-paths.ts src/runtime/claude-paths.test.ts \
        src/broker/sessions.ts src/broker/sessions.test.ts
git commit -m "fix(paths): one transcript encoder; route lane spawn through the claudeArgv seam"
```

**Migration:** none in code. **On disk there is stale debris**: empty project dirs
under both spellings exist on the Air and the mini. Leave them — they are inert,
and deleting anything under `~/.claude/projects/` risks a live transcript.
**Rollback:** revert the three hunks independently — the encoder fix, the
`sessions.ts` re-export and the `claudeArgv()` seam are separable. Reverting only
the first returns `/context` to its current broken-for-two-lanes state.
**Tests:** 3 path cases + 1 spawn test.
**Restart needed:** **YES** for `/context` to change behaviour (the slash command
runs in the daemon). The encoder half is the lowest-risk change in the set; the
`claudeArgv()` half touches the **lane spawn path**, so treat the task at that
risk level: iMac first (usually 0 lanes), then mini. If you want the cheap win
without the spawn-path exposure, ship steps 1-4 alone and defer steps 5-6 into
Harness v2 — they are separate commits by design.

---

## 3 · Harness v2 — the pluggable runner seam

**Not a rewrite.** The seam already exists and is already used by three call
sites; the broker is the one component that ignores it. Harness v2 is mostly
*finishing* that seam and moving claude-specific knowledge behind it.

### 3.1 · What exists today (measured, not assumed)

`src/runtime/` is 1,462 lines across 5 modules:

| Module | Lines | Role | Used by |
|---|---|---|---|
| `claude-cli.ts` | 40 | resolve the binary (`opts.override` → `HERMES_CLAUDE_BIN` → `"claude"`) | `runner.ts:756,984,985`, `claude-stream.ts:52`, `evolve/executor.ts:51` |
| `claude-paths.ts` | 34 | transcript/memory dir layout | `commands/discord.ts:2477` |
| `claude-output.ts` | 81 | parse `-p` JSON → `{sessionId, result}` | `runner.ts` |
| `claude-stream.ts` | 148 | streamed spawn | `evolve/executor.ts` |
| `daemon-registry.ts` | 273 | pid registry — **agent-agnostic**, not part of the seam | `commands/*` |

**The gap, verified today:** `src/broker/sessions.ts:1138` does
`const claudeBin = opts.claudeBin ?? "claude";` — its own resolution, bypassing
`claudeArgv()` entirely. Consequence: `HERMES_CLAUDE_BIN` works for the heartbeat
runner and for evolve, and **does nothing for a lane**. There is no way to point a
lane at a fake binary, which is also why the lane spawn path has no integration
test.

### 3.2 · Three seams, in dependency order

**Seam A — `AgentAdapter` (the whole point).** Everything that is true of *Claude
Code specifically*, in one file, behind an interface:

```ts
export interface AgentAdapter {
  readonly id: string;                                   // "claude-code" | "codex" | …
  argv(spawn: LaneSpawn): string[];                      // sessions.ts:1700-1719 lives here
  settingsPayload(spawn: LaneSpawn): string;             // sessions.ts:1616 lives here
  transcriptPath(cwd: string, sessionId: string): string;// §1.6's one encoder
  sessionExists(cwd: string, sessionId: string): boolean;
  resumeArgs(sessionId: string | null): string[];
  parsePane(text: string): PaneSignals;                  // transcript-activity.ts lives here
}
```

Populate it **by moving existing code, not writing new code**. Today's adapter is
the current behaviour verbatim; a second adapter is then a data question, not an
archaeology question. This is the seam that makes "swap in Codex/DeepSeek later"
a bounded task instead of a rewrite — and note that the *reason* to build it is
not the swap. It is that `parsePane` and `argv` are currently spread across
`sessions.ts`, `transcript-activity.ts` and `runner.ts` with no single owner, and
§1.1 and §1.6 are both direct consequences of that.

**Seam B — `LaneDriver` (process + pane lifecycle).** The tmux surface is exactly
9 call sites in `sessions.ts` — `:1401` list-panes, `:1426` kill-session, `:1441`
capture-pane, `:1451/1452/1477/1481` send-keys, `:1730` new-session, `:1756`
display-message — plus the orphan sweep at `:2546`. That is small enough to put
behind an interface in one sitting:

```ts
export interface LaneDriver {
  spawn(spec: LaneSpec): Promise<{ pid: number }>;
  kill(name: string): void;
  panePids(name: string): number[];   // the orphan check depends on this
  capture(name: string): string;
  send(name: string, text: string): void;
}
```

Value even with only one implementation: the orphan-leak class of bug (see §1.2)
becomes testable with a fake driver, which today it is not.

**Seam C — `ControlSignals` (the direction of travel).** Today every lane-state
signal is scraped from a screen. But the shim **already holds an open socket to
the broker**. The strategic move is to make the lane *report* its own state over
that socket — busy/idle, context %, upstream error — and demote pane scraping to
a fallback for a lane that has stopped talking.

That is the real fix for risk 2; P0-2 is deliberately only the interim hardening.
It is listed here rather than in §2 because it needs the P0-4 protocol version
first (a new frame type is exactly what a version field is for), and because it
is a genuine product decision, not a cleanup — see §5.

### 3.3 · Sequencing, and the free first step

- **Step 0 (free, do it with P1-3):** make `sessions.ts:1138` call `claudeArgv()`.
  One line. It gives the lane path the `HERMES_CLAUDE_BIN` override the rest of
  the codebase already has, and with it the first end-to-end lane test using a
  fake binary. **Nothing else in Harness v2 should start before this exists** —
  every later seam needs a way to spawn a lane in a test.
- **Then A**, by moving code out of P0-1 and P0-2's new modules (which is why
  those two tasks put the logic in *separate files* rather than inline in
  `sessions.ts` — they are pre-positioning for this).
- **Then B**, once the golden corpus from P1-1 exists to prove no behaviour moved.
- **C last**, and only after Benjamin decides §5's question 3.

---

## 4 · Deploy runbook

### 4.1 · The rules that make this different from a normal repo

1. **Deploy = restart, not git.** launchd runs
   `/Users/benjaminwong/.bun/bin/bun /Users/benjaminwong/Projects/claude-hermes/src/index.ts start`
   straight off the working tree (verified today from the plist). Code on disk is
   **not** deployed until the daemon restarts.
2. **A restart kills every live lane on that machine.** That is the entire cost,
   and it is why the window exists.
3. **The window is 04:35 HKT nightly**, driven by a broker schedule in the
   `#claude-hermes` lane on the Air. The queue lives at
   `~/.claude/hermes-maintenance.md` — append there; do not restart ad hoc.
4. **Never `git pull` to deploy.** All three machines have divergent WIP in
   `src/commands/discord.ts`. Ship an **anchor-based idempotent applier** instead,
   following the existing convention in `~/.claude/hermes-patches/<date>-<name>/`
   (six recent examples on disk, e.g. `20260824-529-hold-backoff`).
5. **Post the channel notice BEFORE restarting the Air** — the restart kills the
   lane doing the restarting.

### 4.2 · Per-task restart requirements

| Task | Restart? | Can share a window? |
|---|---|---|
| P0-1 lane security | **YES** | Yes — but verify on the iMac first (usually 0 lanes) |
| P0-2 pane provenance | **YES** | Yes |
| P0-3 observability (emitter) | **YES** | Yes |
| P0-3 retention sweep | **NO** — offline script | n/a |
| P0-4 protocol version | **YES** | Yes — ships both halves atomically per machine |
| P1-1 sweep extraction | **YES** | **NO — its own window, nothing else queued** |
| P1-2 shim render | **YES** | iMac first, then mini |
| P1-3 path encoder | **YES** | Encoder half: yes, lowest risk in the set. `claudeArgv()` half: lane-spawn path — iMac first |

### 4.3 · The applier contract

Every patch directory ships an `apply.py` that:

- **Anchors on surrounding text, never on line numbers** — the three machines'
  line numbers already differ.
- **Is idempotent** — re-running it is a no-op, not a double-apply. Assert this by
  running it twice and diffing.
- **Round-trips** — reverse-apply → re-apply must produce a byte-identical file.
- **Refuses on a missing anchor** rather than writing a partial edit.

Per machine, in order: apply → `bun test src` (expect baseline + 0 fail, plus the task's new
cases) → `bun x tsc --noEmit` → queue the restart → restart in the window → wait
60–90s → confirm the lane count came back.

**Order across the fleet:** iMac (usually 0 lanes) → mini (most lanes, the one
that matters) → Air (hosts the lane running the deploy). Never all three in one
window for a task marked "own window" above.

---

## 5 · Decisions for Benjamin

Four, each with a recommendation rather than an open question.

**1 · How tight should the lane's tool boundary actually be? (blocks P0-1)**
P0-1 as written makes `settings.security` real and keeps today's effective
behaviour as the default, so nothing changes until a policy is written. The open
part is what the *default* becomes for a lane reachable by a non-Benjamin user
via `userLanes`. **Recommendation:** ship P0-1's mechanism first with today's
behaviour preserved, then set a restrictive default for ACL-scoped users only —
that keeps your own lanes untouched while closing the case that motivated the ACL
in the first place (`DEPLOY-per-user-lane-acl.md`'s own closing paragraph says
the ACL deliberately does not cover this).

**2 · Is `userLanes` meant to be live? (5-minute config change, no restart)**
Verified today: `userLanes` is **absent** from the live settings.json, so the
shipped ACL code is inert. It hot-reloads in ~30s — no restart needed.
**Recommendation:** decide this independently of everything above; it is the
cheapest security gain available and it is already built, tested and deployed.

**3 · Should lane state move off the screen and onto the socket? (§3.2 seam C)**
This is the only genuinely strategic item. It removes the whole class of "the TUI
changed and the control plane misread it" — at the cost of a protocol change and
a shim that must stay in step. **Recommendation:** yes, but not in this campaign.
Do P0-2 and P0-4 first; revisit once the protocol has a version and the pane
parsers have provenance, which is exactly what makes seam C cheap instead of
risky.

**4 · Where does log retention point? (P0-3)**
`logs/` is 3,690 entries / 22 MB, of which 3,661 are 285-byte heartbeat logs
dating to 2026-06-06, and `daemon.log` is 1.4 MB with 10,733 undated lines.
**Recommendation:** 14-day retention for heartbeat logs, 90 days for `daemon.log`
with rotation at 32 MB. The sweep is a pure function returning `{delete, rotate}`
(P0-3) so you can approve its *output* on a dry run before anything is deleted.
Separately, §1.4 records a **471 KB / 176-row orphaned `inbox.db`** in the retired
2026-07-18 checkout that the sweep does *not* cover — archive or delete is your call.

---

## 6 · What this document did not touch

Stated plainly so the boundary is auditable:

- **No production code, config, daemon or lane was modified.** The only writes
  were this file and one throwaway `/tmp` probe directory, since removed.
- **The sibling thread's territory was not entered** — `src/state/`,
  `src/broker/inbox.ts`, `src/commands/start.ts`. No finding above proposes work
  in those files. P0-3's trace id is *derived* from `(session_key, seq)`
  specifically so it needs no inbox schema change.
- **`src/commands/discord.ts` is not modified by any task**, because all three
  machines have divergent WIP there. P1-3 fixes its callee instead.
- **No secret value appears anywhere in this document.** `settings.json` carries
  `laneApi.keychainService`, which names a macOS keychain entry; the entry's
  value was never read and is not needed by any task here.
- **Queue/inbox durability was explicitly out of scope** per the brief, and
  nothing here changes it.
