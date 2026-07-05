# Plan — feed-v2 (rich activity feed from capture-pane)

**Branch:** `feat/broker-poc`  **Base:** `5d201e3` (post button-relay)
**Goal:** the opt-in activity feed (`discord.streamChannels`) shows Claude Code's
NATIVE bottom status line + active subagent tree, instead of `⏳ <tool>`.
Benjamin: "我想係我見到佢點做，同有無做緊野" / "而家得一句無乜用".

## Grounding (verified live 2026-06-26 by capturing a working lane pane)

- **Native status line** (real capture): `✶ Cogitating… (1m 17s · ↓ 4.9k tokens)`
  = `<spinner glyph> <Verb>… (<elapsed> · ↓ <tokens>)`. The spinner (`✶`/`✻`/`✽`…)
  ANIMATES between captures; elapsed ticks each second; the `· ↓ Nk tokens` part is
  absent very early in a turn (e.g. `(3s)`). The `…` is U+2026 (some builds render `...`).
- **Subagent line** (Benjamin's screenshot): `○ general-purpose Build /peek /watch commands 16s · ↓ 65.2k tokens`
  = `○ <agentType> <desc…> <elapsed> · ↓ <tokens>`. (Confirm the exact glyph/format
  by capturing the pane while an SDD subagent runs during this build.)
- **Exclude:** the bottom `⏵⏵ bypass permissions on (shift+tab…) · esc to interrupt`
  MODE line, the `❯` input box + separator rules, and `⎿ Tip: …` lines.
- **Current feed:** `armFeed` (`src/commands/start.ts:851`) wires
  `watchTranscriptActivity({ readActivity: () => extractLastToolActivity(path),
  postActivity: (t) => feedStatus(chatId, ` + "`⏳ ${t}`" + `) })`. The watcher
  (`src/broker/transcript-activity.ts`) is SOURCE-AGNOSTIC — a generic poll loop
  (`pollMs` 3s) that calls `postActivity` whenever `readActivity()` returns a value
  `!== last`. `capturePane(sessionKey)` exists on the supervisor (added by /peek).

## Design

Swap the feed's read source from the transcript to the rendered pane. One pure
parser + a ~5-line rewire of `armFeed`. The watcher, `feedStatus`, and
`capturePane` are reused unchanged.

Because elapsed ticks every second, `parsePaneStatus` returns a different string
each poll during a turn → the feed edits every ~3s showing the live
`(elapsed · tokens)` — that ticking IS the feature. When idle (no status line) it
returns null and the feed doesn't post (the existing reply→disarmFeed→feedClear
still clears at turn end).

## Task (single)

### `parsePaneStatus` + rewire `armFeed`

**1. `parsePaneStatus(paneText: string): string | null`** — add to
`src/broker/transcript-activity.ts` (pure, no I/O).
- Find the native status line: a line matching `<Verb>(…|...) (<...>)` — e.g.
  regex `/([A-Z][a-zA-Z]+)(?:…|\.\.\.)\s*\(([^)]*)\)/`. Take the LAST match in the
  pane (closest to the input box = current). Re-emit it normalized:
  `✶ <Verb>… (<inside>)` (fixed leading `✶`, single `…`). If none → return null.
- Collect subagent lines: lines matching `/^\s*[○●◯]\s+(.+?)\s+(\d+m\s*\d+s|\d+s)\s*·\s*(.+?)\s*$/`
  (agent+desc / elapsed / tokens). Keep them verbatim-ish, prefixed `○ `.
- Compose: status line, then each subagent line on its own line indented 2 spaces;
  cap the whole string at ~600 chars. Return null only when NO status line matched.

**2. Rewire `armFeed`** (`src/commands/start.ts:851-860`): replace the
`watchTranscriptActivity({...})` args with
```ts
readActivity: () => {
  const pane = supervisor.capturePane(sessionKey);
  return pane ? parsePaneStatus(pane) : null;
},
postActivity: (t) => void feedStatus(chatId, t),
```
(Drop the `⏳ ${t}` prefix — `parsePaneStatus` already returns the rich line.) The
`path`/`transcriptPathFor`/`extractLastToolActivity` line in `armFeed` becomes
unused for the feed — remove it if nothing else needs it (check; `extractLastToolActivity`
stays exported/used elsewhere only if referenced — otherwise leave it, it's harmless).

## Global constraints (review lens)

1. `parsePaneStatus` is PURE — no I/O, no side effects.
2. Exclude the mode line (`⏵⏵ … permissions …`), input box, separator rules, tips.
3. Return null when no active status line (idle) so the feed never posts stale chrome.
4. Reuse the existing watcher + `feedStatus` + `capturePane`. No new deps, no new
   Discord surface.
5. Do not regress Phase C's arm/disarm lifecycle (disarm+rearm per inbound,
   clear on final reply) — only the read source + post format change.

## TDD fixtures (write first)

Use the REAL captured chrome as fixtures (status line embedded in surrounding lines):
1. status only — pane with `✶ Cogitating… (1m 17s · ↓ 4.9k tokens)` plus a `❯`
   input box, a `⏵⏵ bypass permissions on …` mode line, and a `⎿ Tip: …` line
   → returns exactly `✶ Cogitating… (1m 17s · ↓ 4.9k tokens)` (mode/tip/input excluded).
2. status + subagent — also contains `○ general-purpose Build feed-v2 16s · ↓ 65.2k tokens`
   → returns the status line AND a line with that subagent.
3. early turn, no tokens — `✶ Forging… (4s)` → `✶ Forging… (4s)`.
4. idle — only `❯` + mode line, no `<Verb>… (...)` → null.
5. `...` ellipsis + different spinner — `✻ Pondering... (8s · ↓ 1.2k tokens)` →
   matched, re-emitted with `…` + `✶`.
6. two status-ish lines (a stale one scrolled up + the live one) → the LAST is used.

## Verify

`bun test src/broker/transcript-activity.test.ts` green, `bun x tsc --noEmit`
clean, full `bun test src` green. Final opus whole-branch review. Then **deploy ALL
three** (/peek + button-relay + feed-v2) via one kickstart (Benjamin chose B).
