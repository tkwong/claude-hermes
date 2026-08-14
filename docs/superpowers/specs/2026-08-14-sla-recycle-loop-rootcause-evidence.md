# reply-SLA 5-recycle loop — root-cause evidence (2026-08-14)

Evidence collected from `runtime/.claude/hermes/logs/daemon.log` on the **MacBook Air**
while lane `thread:discord:1537457029554110525` ("Telegram 可以download file…") was
stuck. Written for whoever is building the autocompact-thrash detector in
`src/broker/transcript-activity.ts` — **this file only records observations, it changes
no code.**

## TL;DR — the working theory was wrong

The theory going in was *"the pane is compacting but `parsePaneStatus` reads it as
idle, so the SLA recycles a lane that is genuinely working."*

**The log disproves that.** `parsePaneStatus` reads compaction as **busy**, correctly,
and the defer branch fires exactly as designed. The stuck lane was recycled because it
was **genuinely idle and genuinely owed** — the SLA was right. The illness is upstream.

## Control: the defer branch demonstrably works

A *different* lane, compacting at the same moment, was deferred every single sweep:

```
[8:32:39 AM] lane workspace:b80ec3c80947 SLA breach but pane shows active work (✶ Compacting conversation… (5m 16s)); deferring recycle
[8:33:09 AM] lane workspace:b80ec3c80947 SLA breach but pane shows active work (✶ Compacting conversation… (5m 46s)); deferring recycle
[8:33:39 AM] lane workspace:b80ec3c80947 SLA breach but pane shows active work (✶ Compacting conversation… (6m 16s)); deferring recycle
[8:40:09 AM] lane workspace:b80ec3c80947 SLA breach but pane shows active work (✶ Compacting conversation… (12m 46s · ↓ 5.7k tokens)); deferring recycle
```

That lane survived a **12m 46s** compaction without being recycled. This is the
known-good control: the guard is present, wired, and effective.

## The stuck lane was never deferred — not once

All five recycles, with **zero** `deferring recycle` lines for this lane anywhere in the log:

```
[7:21:08 AM] reply-SLA breach (owed 2330s, transcript silent 322s); recycling (1/5)
[7:38:38 AM] reply-SLA breach (owed 3380s, transcript silent 323s); recycling (2/5)
[7:56:08 AM] reply-SLA breach (owed 4431s, transcript silent 311s); recycling (3/5)
[8:12:09 AM] reply-SLA breach (owed 5391s, transcript silent 314s); recycling (4/5)
[8:28:39 AM] reply-SLA breach (owed 6381s, transcript silent 315s); recycling (5/5)
[8:45:39 AM] reply-SLA gave up after 5 recycles on a stuck owed row (owed 7401s); holding — needs /recycle or a re-send
[8:45:39 AM] ALERT … reply-SLA gave up after 5 recycles — a row is stuck unanswerable (owed 7401s); /recycle or re-send
```

`transcript silent` sat at a flat **311–323s** every time. The transcript really had
stopped. Nothing was in flight.

## What the pane actually showed

Captured at 09:1x, after the breaker had already opened:

```
⏺ Autocompact is thrashing: the context refilled to the limit within 3 turns of
  the previous compact, 3 times in a row. A file being read or a tool output is
  likely too large for the context window. Try reading in smaller chunks, or use
  /clear to start fresh.

✻ Sautéed for 11m 42s
────────────────────────────────────────
❯
────────────────────────────────────────
  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent
                                       0% until auto-compact
```

Two details that matter:

1. **`✻ Sautéed for 11m 42s` is past tense.** Claude Code renders `✻ Verb… (Ns)` while
   working and `✻ Verbed for Ns` once the turn ends. There was no busy verb for
   `parsePaneStatus` to find, because the turn was over. Correctly read as idle.
2. **`0% until auto-compact`** with Claude Code's own thrash breaker tripped. The lane
   could not absorb another turn.

## Corrected causal chain

1. Lane's context hits the ceiling → autocompact fires.
2. Context refills within ≤3 turns → autocompact fires again. Three times running.
3. Claude Code's own thrash breaker opens and prints the banner. The lane stops.
4. The answer it was composing is lost each cycle → `reply` is never called → the row
   stays owed.
5. Transcript goes silent ~5 min → reply-SLA breaches → **recycles, correctly**.
6. The respawn inherits the same oversized context and thrashes again. Loop.
7. Five strikes → breaker opens at 8:45, `holding`, ALERT raised.

**Recycling cannot fix this.** A fresh spawn re-reads the same oversized material and
re-thrashes. Every one of the five recycles was wasted, and each emitted a 🔄 notice
into Benjamin's thread — which is what he saw.

## Implication for the fix

The gate to add is not on `parsePaneStatus` (it is already right). It is:

> If the pane shows the autocompact-thrash banner, **do not recycle** — recycling is
> known-futile. Skip straight to the operator alert, and/or trigger context relief.

Note this also inverts the two cheap guards relief normally relies on, which is what the
in-progress `THRASH_RE` / `AutocompactThrash` work in `transcript-activity.ts` already
observes: a thrashing lane writes transcript continuously (so `idleSince` never ages)
*and* renders "Compacting conversation…" during the compact itself (so `parsePaneStatus`
reads busy). Seeing the banner is the only signal that cuts through both.

## Resolution of this incident

`/clear` was sent into the lane's tmux pane, then a single instruction to call `reply`.
The lane recovered on the first try and the row closed (`nothing owed`). Its
telegram-prune work was already on disk (`src/commands/telegram.ts` —
`downloadTelegramFile` at :710, `pruneOldTelegramAttachments` at :758), so `/clear` cost
only the in-session plan.

## Addendum (2026-08-14, later) — the `main` lane hit the same thing

The control lane above, `workspace:b80ec3c80947` (= the `main` channel, cwd
`/Users/benjaminwong/Projects/claude-hermes`), did **not** merely survive one long
compaction. It went on to thrash for roughly three hours. Its defer lines:

```
[6:57:08 AM] ✶ Compacting conversation… (5m 13s)
[7:05:08 AM] … (13m 13s · ↓ 9.2k tokens)
[8:32:39 AM] … (5m 16s)
[8:40:09 AM] … (12m 46s · ↓ 5.7k tokens)
[9:11:09 AM] … (16m 29s · ↓ 5.0k tokens)
[9:34:09 AM] … (16m 59s · ↓ 5.0k tokens)
```

### Finding 1 — an injected nudge immediately re-triggers a full autocompact

At 9:11:09 the compaction timer read **16m 29s**. Twenty-three minutes later, at
9:34:09, it read **16m 59s** — not ~39m. So the 9:11 compaction ended and a *new* one
began at `9:34:09 − 16m59s` = **9:17:10**.

That is the exact second of:

```
[9:17:10 AM] answered-but-no-egress (owed 2987s); nudged (#2/2)
```

(nudge #1/2 was `[8:54:39 AM] … (owed 1637s); nudged (#1/2)`.)

**The nudge itself pushed the lane back over the ceiling and restarted the thrash.**
So the answered-but-no-egress nudge path is as futile as recycling against a thrashing
lane — worse, it is what keeps the loop alive. Both nudges are hard-capped at 2, so
after this the SLA has nothing left but recycles, which are known-futile.

### Finding 2 — oversized subagent payloads are the concrete "tool output too large"

Claude Code's banner says *"a file being read or a tool output is likely too large."*
On this lane the candidates are visible in the defer lines themselves:

```
[8:02:14 PM] workspace:b80ec3c80947 … ( ○ general-purpose  Adding task injection to handleC… 13m 58s · ↓ 240.4k tokens); deferring
[8:12:14 PM] workspace:b80ec3c80947 … ( ○ general-purpose  Verifying per-commit file stats  23m 58s · ↓ 286.0k tokens); deferring
[4:35:07 PM] thread:discord:1535077977216389252 … ( ○ general-purpose  Batch-fetching nextbuzz report me… 7m 39s · ↓ 206.2k tokens); deferring
```

A `general-purpose` subagent returning 240–286k tokens into the parent's context will
refill a freshly-compacted window in one turn. This is the mechanism, not just a
correlate — and it is not exclusive to `main`.

### Finding 3 — `daemon.log` records inbound message bodies verbatim

Useful as a **known-good control** whenever you need absence-of-string evidence:

```
[H:MM:SS AM] Discord <username>: "<body>"
[H:MM:SS AM] Discord <username> [image]: "<body>"
```

Used it to settle a separate question — text sitting unsubmitted in two lanes' prompt
boxes. Established the control first (two known messages both grepped as hits), then
grepped for the unsubmitted strings: **zero hits**, in a log window that covers both
lanes' spawns. Conclusion: that text never came through the broker, so it is
operator-staged, **not** a lost-Enter injection bug.

### Resolution on `main`

Same recipe, second confirmation. Waited for the past-tense spinner
(`✻ Cogitated for 18m 22s`, no `esc to interrupt`) — never interrupt mid-compaction —
then `/clear` + a one-line instruction to call `reply`. Its context-floor trim work was
already on disk (`src/config.ts`, `src/config.test.ts`, `src/commands/start.ts`,
`docs/superpowers/specs/2026-08-14-context-floor-item0-trim-analysis.md`), so `/clear`
cost only the in-session plan.

## Still 未驗證

- Whether `0% until auto-compact` was reached by one oversized tool output or by
  ordinary accumulation. tmux keeps only current pane state, so the breach-moment panes
  are unrecoverable after the fact.
- Whether the same banner appears verbatim on other Claude Code versions. Observed on
  **v2.1.225**.
