# Reply-egress nudge — spec (2026-07-18)

**a.k.a. the "New Bridge Feature" resilience layer.** Benjamin: "提返 claude 佢無覆到 discord … just in case 佢無死但係唔記得."

## Problem
A broker lane's claude sometimes produces a **complete answer** (visible in the tmux pane / transcript) but **forgets to call the `reply` MCP tool** → the answer never reaches Discord → the inbox row stays `delivered` (owed) → the reply-SLA recycles the lane every ~5.5 min. **Recycling doesn't help**: claude `--resume`s and again forgets to call `reply`, so it loops. The N-cap (`a64b887`) bounds the loop to 5 recycles + an alert, but the user's answer is still lost and the lane is needlessly killed.

Live incidents 2026-07-18:
- **OpenViking-sync** thread `1524608110990459060` looped **567 min** owed (claude had a full answer on screen, empty input box, idle at prompt).
- **Migrate MacMini** thread `1524589251868492027` looped **8 h / 99×**.

## Root cause has ≥3 shapes (all "answered but no egress")
1. a **relayed answer stuck unsubmitted** in the input box (button-relay send-keys typed but not submitted);
2. **context-bloat compact-timeout** (exit 124 — claude stuck mid-compact);
3. **claude simply forgot to call `reply`** — bare text to the transcript only (the [[reply-tool-is-the-only-channel]] hazard). ← the OpenViking-sync case.

Common signature: claude "answered" (transcript/screen advanced) but `oldestUnansweredAt` still returns the row → SLA sees it owed.

## Design — NUDGE, not recycle
In the reply-SLA sweep, when a lane is **`owed row` + `transcript recently produced output OR idle at an interactive prompt` + `no final reply for N min`**, the lane is HEALTHY (it answered) — do NOT recycle. Instead **send-keys a nudge** into the pane:

> 你頭先個答案未出到 Discord（chat 收唔到）。請用 `reply` tool send 返俾用戶（chat_id=`<owed row's chat_id>`）。如果你其實仲做緊嘢,忽略呢句。

claude then calls `reply` → the row register-answers → owed clears, WITHOUT a recycle (conversation + context preserved). Fall back to the existing SLA recycle only if the nudge doesn't clear the row within M min (genuinely wedged, e.g. compact-timeout case #2).

## Open questions to decide + implement (TDD)
- **N (nudge threshold)** must fire BEFORE `replySlaMs` recycle so the nudge gets first crack (e.g. N = replySlaMs, recycle = replySlaMs + M).
- **Detection precision**: "produced output but didn't call reply" = transcript mtime advanced (or pane shows a final-answer block + idle `❯` prompt) while `oldestUnansweredAt` is still owed. Reuse `parsePaneStatus` / `capturePane` (already in `sessions.ts`).
- **Nudge cooldown + count cap**: don't spam nudges; after K nudges with no clear → recycle (hand off to N-cap).
- **Placement**: a new branch in the sweep's `live`-lane block, next to the reply-SLA branch (`sessions.ts` ~1697+); interacts with the N-cap (`slaRecycles`) and the busy-pane defer (#76).
- **Safety**: send-keys must use the `-- --` guard (#75) + not fire during suspend-grace; the nudge text must not itself look like an owed inbound.

## References
- Fable-5 review `docs/superpowers/reviews/2026-07-03-fable5-review.md` (B1 source-aware egress; the relay-register root cause).
- Memory `fable5-review-2026-07-03` (the 3 manifestations + "refined fix direction: nudge not recycle").
- Build with **TDD**, full `bun test` gate, commit to `feat/broker-poc`.
