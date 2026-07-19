# Post-final ⏳ working indicator — spec (2026-07-19)

## Problem
A lane that sends a `final:true` reply and then **keeps working autonomously** (same-turn
follow-up, background verify, report writing) is **invisible from the channel**: the typing
indicator + status line follow "has an open inbound row", and `final` closes the row, stops
typing and disarms the feed. Live case 2026-07-19: the OpenViking-sync lane replied
final:true "幾分鐘內 report", then ran verify + wrote the report for minutes — Benjamin saw
nothing and assumed it hung («佢無再有 loading/working 之類。係唔係做緊野?»).

## Approaches considered
- **A. Sweep + `onStatus` one-shot** (the nudge/busy-defer family): easy, but `onStatus`
  posts are fire-and-forget — no message id, so no edit, no delete. The task wants the
  indicator **cleared** when work stops; an undeletable ⏳ accumulates as channel noise.
- **B. Event-driven watcher armed at final-reply time in `start.ts`**: real-time, but it
  misses bursts that start LATER with no inbound (background `Agent` task notifications
  re-invoke the lane directly — no broker inbound, no typing), and it adds a second
  polling machine next to the sweep.
- **C. Sweep detects, activity-feed machinery surfaces.** ← chosen. The feed path
  (`feedStatus`/`feedClear` in `start.ts`) already does post-first/edit-after/**delete**,
  is **source-aware** (Discord REST + Telegram transports — B1 parity for free), and has
  the #67 in-flight/generation guards. The sweep already owns pane+transcript liveness
  primitives. One new callback joins them.

## Design (C)

### Detection — supervisor sweep (`sessions.ts`, 30s cadence)
New opt `onWorking?: (sessionKey, text: string | null) => void` — feature is enabled only
when wired. Per **live** lane, per sweep, when past `suspendGraceUntil`, tmux alive,
**healthy** (conn not dropped, pong fresh — a wedged lane's recycle path owns it),
**no owed row** (`oldestUnansweredAt` null) and **no `relayPending`**:

- `busy` := `parsePaneStatus(capturePane)` non-null (spinner OR subagent tree, the #64/#76
  definition) **OR** transcript mtime within `workingActiveWindowMs` (45s).
- Burst state on the entry (runtime-only, never meaningfully persisted — reconcileOnBoot
  cold-starts entries): `working = { busySince, noted, lastText, quietSince }` +
  `workingLastEndAt`.
- **Fire** when busy has been sustained ≥ `workingGraceMs` (45s) and
  `now - workingLastEndAt ≥ workingMinGapMs` (120s):
  `onWorking(sk, "⏳ 覆完之後仲做緊嘢 / still working (post-reply)" + "\n" + paneStatus?)`.
  Grace math guarantees a plain turn-end transcript tail can never fire: the mtime-only
  signal goes stale (45s window) before the grace (45s past first-seen, i.e. ≥60s after
  the last write at sweep cadence) can elapse; only a live pane or continued writes keep
  the burst alive.
- **While noted**: re-fire only when the composed text CHANGES (supervisor-side dedupe —
  Telegram `editMessageText` with identical text 400s, which would put `feedStatus` into
  a delete/repost loop).
- **Clear** when not-busy sustained ≥ `workingQuietMs` (60s): `onWorking(sk, null)`,
  reset burst, stamp `workingLastEndAt`. Also clear (fire null once, NO gap-stamp) as a
  **handoff** when an owed row / relay appears mid-burst or the lane stops looking
  healthy — the continue-after-final case must not be delayed by a gap stamped at
  handoff time. `recycleSession` itself clears any noted burst (gap-stamped) so a stale
  ⏳ can't outlive the process it described. A busy blip shorter than `workingQuietMs`
  neither clears nor re-posts — same burst continues.

### Surface — `start.ts` wiring
`onWorking(sk, text)` → `chatId = latestChatFor(inboxDb, sk)`; `src = latestChatSource`.
- `text === null` → `feedClear(chatId)` (unconditional — a mid-burst settings flip must
  still clear).
- else: skip when the platform flag is off, or when `streamWatchers.has(chatId)` (a live
  feed already shows richer status; mutually exclusive by phase anyway — feed = open
  turn, indicator = owed==0). Otherwise `feedStatus(chatId, text, src)`.

Convergent clears already wired for free: `onInbound → disarmFeed` (new turn: indicator
deleted before typing takes over) and `onReply(final) → disarmFeed` (the awaited report
lands and the ⏳ vanishes in the same beat). Known-minor: a daemon crash mid-burst orphans
the indicator message (feedMsg is in-memory) — same accepted class as the activity feed.

### Config (`config.ts`)
`discord.workingIndicator?: boolean` + `telegram.workingIndicator?: boolean`, **default
true**. Default-on is the point of the feature (the complaint case must work with zero
config); the off-switch is per-platform, checked at egress time against the target chat's
source. Spam-safety of default-on: fires only after ≥45s sustained post-final work, one
edit-in-place message per burst, deleted on quiet/next-turn, ≥120s between bursts, edits
at 30s sweep cadence (far under both platforms' flood limits).

### Supervisor tunables (all injectable, tests use fake `now`)
| opt | default | meaning |
|---|---|---|
| `workingActiveWindowMs` | 45_000 | transcript mtime younger than this = active |
| `workingGraceMs` | 45_000 | busy must sustain this long before ⏳ posts |
| `workingQuietMs` | 60_000 | quiet must sustain this long before clear |
| `workingMinGapMs` | 120_000 | min gap between burst posts (message-churn bound) |

## Non-goals / follow-ups
- Idle-reap awareness of post-final work (a >4h silent autonomous grind can still be
  reaped mid-work — pre-existing, separate fix if ever seen live).
- Persisting the indicator message id across daemon restarts.
- Richer 3s-cadence streaming post-final (streamChannels already exists for that; this
  indicator is deliberately the cheap default-on tier).

## References
- Live complaint 2026-07-19 (OpenViking-sync lane); memory `openviking-sync-design`.
- Sibling features: reply-egress nudge (spec 2026-07-18, `587d67b`), busy-defer one-shot
  (`8764a94`), activity feed + #67 guards (`2188365` era), #64/#76 busy semantics.
- Build: TDD, full `bun test` gate, commit to `feat/broker-poc`, **no daemon restart**
  (operator deploys).
