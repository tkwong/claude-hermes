# Handoff — Prompt-aware bridge (general interactive-prompt robustness)

**Date:** 2026-06-24
**Status:** idea + direction agreed, NOT yet designed/implemented. Pick this up in a fresh session via the brainstorming → writing-plans → TDD flow.
**Owner:** Benjamin
**Origin:** spun out of the 2026-06-24 `#general` mute incident (see memory `broker-wedge-interactive-tui-prompt`).

---

## The goal (Benjamin's framing)

`tui:"default"` (already shipped — see below) only plugs ONE known Claude Code prompt (the fullscreen-renderer upsell). Claude Code will keep adding NEW interactive prompts as it updates (trust-folder, theme picker, login, "new version available", etc.). Each new prompt is a fresh way to wedge a no-TTY lane forever.

Benjamin wants the **bridge itself to be robust to the whole CLASS**, not whack-a-mole per prompt. His words:

> 下次如果問其他嘢咁又無 stuck？會唔會其實會知道有嘢問，就要做一個 response？或者要如實反映比 user 去做 question？咁個 bridge 先會比較穩定。

i.e. the bridge should (a) **detect** when a lane is sitting at an interactive prompt, and either (b) **respond to it automatically**, or (c) **faithfully surface it to the user** (Discord/TG) and feed the human's answer back. That makes the bridge stable against any future prompt.

---

## Background: the 2026-06-24 incident (3 compounding failure modes)

Full detail in memory `broker-wedge-interactive-tui-prompt.md`. Short version:

1. **Renderer wedge.** Claude Code popped its own `Try the new fullscreen renderer? 1.Yes 2.Not now` selector MID-SESSION in the `#general` lane. No-TTY lane → nobody to press Esc → frozen 7:05–10:16.
2. **Transcript corruption (the nastier "成日無覆").** The freeze hit mid-emission of a `progress` tool call, so the partial tool-call XML (`call\n<invoke name="…">…`) was recorded into the transcript as PLAIN TEXT. On `--resume` the model imitated its own text-form examples and stopped making REAL tool calls — turns ended with a text-form "progress" and NO real `reply`, so Discord got nothing while the lane looked healthy (live, real Bash calls early).
3. **Self-inflicted breaker.** The first recovery attempt (move the transcript aside to force a fresh session) left a 322-byte header-only stub; every respawn `--resume`'d the stub, claude crash-looped in <30s, 5 rapid fails → circuit breaker OPEN. Recovered by deleting the stub + `launchctl kickstart`.

**Why the existing self-heal missed all this:** the sweep's wedge signals are pong-age (`staleLanePongMs` 90s), conn-drop (`connLostGraceMs` 30s), and a boot-only connect timeout (`connectTimeoutMs`). A prompt-freeze mid-session can keep the lane in a state none of these catch.

---

## What is ALREADY done + DEPLOYED (do NOT redo)

**Part A — prevention for the known prompt. DONE.**
- `src/broker/sessions.ts:604` — `enableSettings` now `JSON.stringify({ tui: "default", enabledPlugins: { [channelPlugin]: true } })`. Pins the line-based renderer so the fullscreen upsell never renders, AND keeps `tmux capture-pane` scrape-safe (`"fullscreen"` uses the alternate-screen buffer, which breaks scraping).
- Regression test in `src/broker/sessions.test.ts` (the "ensureSession spawns…" test): `expect(joined).toContain('"tui":"default"')`.
- Full suite: **1373 pass, 0 fail.**
- Deployed via `launchctl kickstart -k gui/501/com.benjaminwong.claude-hermes` → daemon pid was 51263. Verified the fresh `#general` lane came up with 8 real `tool_use`, 0 text-form invokes.

**`tui` valid values** (from claude-code-guide research): `"fullscreen"` = alt-screen (breaks capture-pane); `"default"` = line-based, scrape-safe. `--settings` inline JSON is docs-claimed a shallow MERGE over user settings, but empirically the lane did NOT inherit the user's `tui:"fullscreen"`, so don't rely on inheritance — pin it. No documented env var / setting to suppress upsell prompts generically (gap; worth a `/feedback` to Anthropic).

---

## Part B — the idea to develop (NOT started)

A general **prompt-wedge guard** in the bridge. Proposed shape (validate/revise in brainstorming):

### Key architectural insight (makes the design simple)
A correctly-configured lane should NEVER legitimately sit at an interactive TUI prompt:
- The agent's real questions to the human already go through the `reply` tool (chat), not a TUI prompt.
- `AskUserQuestion` (the only tool that renders a real interactive decision menu) is already `--disallowed-tools`.
- Therefore **any** interactive selector that appears is, by construction, Claude Code HARNESS noise (onboarding / upsell / version nag / trust-folder), NOT the agent asking the user.

⇒ The bridge can SAFELY auto-dismiss any such prompt without classifying it. No need to know the prompt's content — just its generic shape.

### Proposed mechanism hierarchy (one detector, graduated response)
1. **Prevent** (cheap, per-prompt): pin settings to kill known prompts. Already: `tui:"default"`, `--disallowed-tools AskUserQuestion`, `--dangerously-skip-permissions`. Reduces how often the guard fires.
2. **Detect** (the core, general): in the existing liveness sweep, for a lane that looks STUCK — strongest signal is the bridge's own ground truth: an `inbox.db` row `delivered` >N min with no `answered_at` while the tmux is alive — `tmux capture-pane -p` and test the tail against a generic interactive-selector signature (`❯ 1.`, `Enter to confirm · Esc to cancel`, `(y/n)`, `Press Enter to continue`, numbered menus, …).
3. **Auto-dismiss**: send the safe key (`Escape`; fall back to selecting the "no/keep current" option). Safe per the insight above. **Log what was dismissed** (so Benjamin can SEE "auto-dismissed a 'fullscreen renderer' prompt on lane X") — never silently.
4. **Escalate to fresh-session recycle** if dismiss doesn't unstick it within K tries. Must be FRESH (`freshSessionId`, abandon transcript) NOT plain `--resume` — because the corruption case (failure mode 2) reloads the poisoned transcript on `--resume`. The breaker half-open path already mints `freshSessionId` for exactly this; reuse that machinery.
5. **Relay + alert (last resort)**: if STILL stuck after a fresh recycle, capture the prompt text, surface it to the user in the channel ("⚠️ stuck at: <prompt>") and fire a broker ALERT — so a genuinely novel un-dismissable prompt (e.g. an interactive login needing credentials) becomes VISIBLE instead of a silent mute. This is Benjamin's "如實反映比 user" fallback.

### Open design questions for the new session (resolve with Benjamin)
- **Default policy:** auto-dismiss-by-default with relay-as-fallback (recommended, per the insight) vs relay-by-default (safer but pesters the user with every harness nag)? Lean: auto-dismiss default.
- **Detection signal:** inbox `delivered`-but-`unanswered` age (ground truth, recommended) vs purely capture-pane scraping vs both? How long is N (e.g. 60–120s)? Must be > legit long-tool-run time so a busy-but-working agent isn't falsely recycled (note: a working agent should be calling `progress`, but `progress` doesn't mark the inbox answered — so use a generous N).
- **Dismiss key safety:** `Esc` in an ACTIVE claude turn ABORTS the turn — so only dismiss when genuinely stuck (no reply N min) AND a selector signature is present. Confirm the exact safe keystroke per prompt shape.
- **Selector signature set:** which patterns to match; how to avoid false positives on normal agent output.
- **Where the code lives:** `ipc.ts` owns the inbox DB (`markAnsweredThrough`, `replayFor`, `onDelivered`, `onReply`); the sweep + recycle live in `sessions.ts` (`sweepOnce`, no inbox handle). Cleanest wiring: inject an `unansweredSinceMs(sessionKey) => number | null` provider into the supervisor (ipc wires it from the inbox DB), and add the capture-pane check + graduated response into `sweepOnce`. Confirm during design.

### Implementation pointers
- `src/broker/sessions.ts`: `sweepOnce()` (the recycle decision loop), the threshold options block (~lines 118–170: `connectTimeoutMs`, `staleLanePongMs`, `suspendGraceMs`, `connLostGraceMs`, `breakerCooldownMs`), `recycleSession`, `freshSessionId` (breaker half-open path), spawn block (~580–665), injectable `spawn`/tmux runner for tests.
- `src/broker/ipc.ts`: owns `inboxDb`; `onDelivered`/`onReply` hooks (~lines 192–210); `markAnsweredThrough`, `replayFor` from `./inbox`.
- `src/broker/sessions.test.ts`: fake-tmux harness (`makeSpawn`/`makeSup`) — assert on the captured `new-session` argv; drive the sweep with `sweepIntervalMs:0` + manual calls.
- Diagnosis recipe (also the detection primitive): `tmux capture-pane -t <hermes-…> -p | tail`.

---

## Constraints / house style for the new session
- **Benjamin's standing bar** (memory `design-simplicity-over-protection`): simple/easy-to-modify beats stacked protective layers; **one mechanism per failure class**. Don't pile on parallel guards — this should be THE mechanism for "lane stuck at an interactive prompt / not answering".
- **TDD is mandatory** in this repo (red → green, full suite must stay green; ~1373 tests).
- **Deploy** = edit repo `src/` (bun runs TS directly, no build) → `launchctl kickstart -k gui/501/com.benjaminwong.claude-hermes`. State (inbox.db, broker-sessions.json, logs) lives in `~/Projects/claudehermes/.claude/hermes/`; code runs from the repo `~/Projects/claude-hermes`.
- **Follow the brainstorming skill**: present a design and get Benjamin's approval BEFORE writing code (HARD-GATE), then writing-plans, then TDD.

## Suggested first step in the new session
Read this doc + the `broker-wedge-interactive-tui-prompt` memory, then run the brainstorming skill: confirm the default policy (auto-dismiss vs relay), nail the detection signal + thresholds, then write the spec to `docs/superpowers/specs/`.
