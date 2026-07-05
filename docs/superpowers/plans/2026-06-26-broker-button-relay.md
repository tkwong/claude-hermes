# Plan — Broker button-based prompt relay

**Branch:** `feat/broker-poc`  **Base:** `d4bcfa1` (post /peek)
**Author:** autopilot (Benjamin greenlit "本身就諗住咁做㗎啦，你快啲做啦")
**Date:** 2026-06-26

## Goal

When a wedged lane is sitting at an *answerable* interactive selector, post the
prompt to Discord as **buttons** (one per option). On click, send the exact
keystroke that selects that option into the lane — no typing, no LLM round-trip.
This is a UI upgrade to the Phase B send-keys relay (`f747362..ab7fa98`): Phase B
posts the prompt text and waits for a *typed* answer (`tryRelayInbound`); this
adds a parallel **click** answer path.

## Grounding (verified against the live tree, 2026-06-26)

- **Selectors we detect** — `SELECTOR_SIGNATURES` at `src/broker/sessions.ts:462`:
  `❯ \d+.` numbered cursor · `Enter to confirm · Esc to cancel` · `(y/n)$` ·
  `Press Enter to continue` · adjacent `1. Yes\n2. No`. `hasInteractiveSelector`
  (sessions.ts:473) is the boolean gate.
- **SLA selector-arm branch** — `sessions.ts:1313-1348`. On SLA breach with
  `hasInteractiveSelector(pane)` true and no existing `relayPending`, it sets
  `entry.relayPending = { since, promptTail }` (promptTail = last 4 non-empty
  lines, ≤300 chars) and posts `onStatus(sk, "⚠️ <tail> — 答我會打返落去 …")`,
  then awaits a typed answer. If `relayPending` already set: bound-timeout
  (`relayBoundMs` = 600_000) → clear + recycle. **This is the integration point.**
- **Send primitive** — `tmuxSendKeys(name, keys)` at `sessions.ts:650` sends
  `send-keys -l <keys>` THEN a separate `Enter`. `tryRelayInbound` (sessions.ts:1406)
  uses it + clears `relayPending` + bumps `lastActivityAt`.
- **DE-RISK FINDING (empirically verified 2026-06-26, isolated tmux + real claude):**
  a `❯ N.` numbered menu accepts a **digit keypress as immediate select+confirm** —
  sending literal `"2"` with **NO Enter** dismissed the menu and applied option 2.
  ⇒ for numbered menus, send the digit ALONE; a trailing Enter is *wrong* (it lands
  in the REPL after the menu closes). y/n and Press-Enter prompts DO take Enter.
- **Discord interaction plumbing** — gateway already dispatches `INTERACTION_CREATE`;
  a type-3 button-click STUB lives in `src/commands/discord.ts` (~2154, acks "OK").
  `sendMessage(token, channelId, text, components?, replyTo?)` and
  `respondToInteraction(interaction, { content, flags?, components? })` already
  accept `components`. channel→sessionKey resolution mirrors `/reset` `/peek`:
  `knownThreads.has(channelId) ? threadKey("discord", channelId) : workspaceKey(resolveChannelCwd(channelId))`.
- **chatId for a sessionKey** — `latestChatFor(inboxDb, sk)` (used by `onStatus`
  wiring in `src/commands/start.ts`).

## Global Constraints (reviewer attention lens — copy verbatim into reviews)

1. **Numbered `❯ N.` menus: send the digit, `enter:false`.** Never append Enter
   for a numbered-menu option — verified to mis-fire into the REPL. Only `(y/n)`
   (`y`/`n`) and `Press Enter` (`""`) options carry `enter:true`.
2. **One answer clears `relayPending`.** Both the click path (`relaySelectorKeys`)
   and the existing typed path (`tryRelayInbound`) must clear it, so a click and a
   late-typed answer can't double-fire. Guard: no-op (return false) if
   `relayPending` is already cleared / lane not live.
3. **custom_id ≤ 100 chars** (Discord hard limit). sessionKeys can be ~50+ chars
   (`workspace:/Users/…`), so do NOT inline the sessionKey raw. Use a module-level
   `Map<token, {sessionKey, keys, enter, label}>` populated when the buttons are
   posted; custom_id = a short token. In-memory map ⇒ buttons go dead after a
   daemon restart (acceptable — the SLA re-arms; document it).
4. **≤5 buttons per action row, ≤5 rows** (Discord limit). Cap options at the
   first 9 (digit ceiling) and pack into rows of 5.
5. **Additive — do not regress Phase B.** If `parseSelectorOptions` returns null
   (selector present but not button-mappable), the SLA branch keeps the existing
   `onStatus` text-prompt path unchanged. The typed-answer fallback stays live.
6. Reuse existing seams (injected callbacks, `latestChatFor`, the `/peek`
   channel→sessionKey mapping). No new infra, no new deps.

## Tasks

### Task 1 — `parseSelectorOptions(paneText)` (pure fn, `src/broker/sessions.ts`)

Add beside `hasInteractiveSelector`. Pure, fully unit-testable.

**Signature:**
```ts
export interface SelectorOption { label: string; keys: string; enter: boolean }
export function parseSelectorOptions(
  paneText: string,
): { prompt: string; options: SelectorOption[] } | null
```

**Behaviour:**
- **Numbered menu** (`❯ N. Label` and/or plain `N. Label` lines, N = 1..9,
  contiguous from 1): one option per line → `{ label: <Label, trimmed, ❯ and
  "N." stripped>, keys: String(N), enter: false }`. `prompt` = the non-option,
  non-separator text lines immediately above the first option, joined + trimmed
  + sliced to 300 (fall back to `"Choose an option"` if empty).
- **`(y/n)`** (matches `/\(y\/n\)[ \t]*$/im` — same anchor as the signature):
  `options = [{label:"Yes", keys:"y", enter:true}, {label:"No", keys:"n", enter:true}]`.
- **`Press Enter to continue`**: `options = [{label:"Continue ⏎", keys:"", enter:true}]`.
- Otherwise → `null`.
- Cap at the first 9 numbered options; ignore any beyond (a `>9` menu falls back
  to plain text via the null-ish path — if >9 detected, still return the first 9).

**TDD tests (write first, in `src/broker/sessions.test.ts`):**
1. **Real fixture from the de-risk capture** — input:
   ```
   ❯ 1. Yes, use my browser
     2. No, keep browser tools off
   Enter to confirm · Esc to keep browser tools off
   ```
   → `options` length 2, `[{label:"Yes, use my browser", keys:"1", enter:false},
   {label:"No, keep browser tools off", keys:"2", enter:false}]`.
2. adjacent `1. Yes\n2. No` (no ❯) → 2 options, keys "1"/"2", enter:false.
3. `running the build… (y/n)` (anchored EOL) → Yes/No, keys y/n, **enter:true**.
4. `Press Enter to continue` → 1 option, keys `""`, enter:true, label "Continue ⏎".
5. plain prose / empty → `null`.
6. menu with 11 options → exactly 9 returned (keys "1".."9").
7. **enter flag invariant:** every numbered-menu option has `enter === false`
   (Constraint 1 regression guard).

### Task 2 — `relaySelectorKeys(sessionKey, keys, enter)` supervisor method (`src/broker/sessions.ts`)

Mirror `tryRelayInbound` but with optional Enter and possibly-empty keys.

**Signature (on the `SessionSupervisor` interface + return object):**
```ts
relaySelectorKeys(sessionKey: string, keys: string, enter: boolean): boolean
```

**Behaviour:** return `false` unless `entry` exists, `entry.relayPending` set,
`state === "live"`, and `tmuxHasSession(entry.tmuxName)`. Then: if `keys` is
non-empty, `tmux send-keys -t name -l keys`; if `enter`, `tmux send-keys -t name
Enter`; set `entry.relayPending = undefined`; `entry.lastActivityAt = now()`;
`log(...)`; return `true`. Factor the raw send out of `tmuxSendKeys` (e.g.
`tmuxSendKeysRaw(name, keys, { enter })`) so both call one path; `tmuxSendKeys`
keeps its literal+Enter contract.

**TDD tests (`src/broker/sessions.test.ts`, using the fake-tmux harness like the
`capturePane`/`tryRelayInbound` tests):**
1. live lane with `relayPending` + `keys:"2", enter:false` → returns true,
   `relayPending` cleared, the recorded tmux calls contain `-l 2` and **NO**
   `Enter`.
2. `keys:"y", enter:true` → records `-l y` AND `Enter`.
3. `keys:"", enter:true` (Press-Enter) → records `Enter` only, no `-l`.
4. unknown sessionKey / non-live / no `relayPending` → returns false, no send.

### Task 3 — Discord buttons + `onPrompt` wiring + click handler

Files: `src/broker/sessions.ts` (callback option + SLA call), `src/commands/start.ts`
(provide `onPrompt`), `src/commands/discord.ts` (builder + click handler).

**3a — supervisor callback.** Add to `SessionSupervisorOptions`:
```ts
onPrompt?: (sessionKey: string, promptText: string, options: SelectorOption[]) => void
```
In the SLA arm branch (`sessions.ts:1338`, right after setting `relayPending`):
parse `const parsed = parseSelectorOptions(pane)`. If `parsed && parsed.options.length
&& onPrompt`, call `onPrompt(sk, parsed.prompt || tail, parsed.options)` (buttons)
INSTEAD of the `onStatus` text post. Else keep the existing `onStatus(sk, "⚠️ …")`.
Wrap in try/catch (a callback must never crash the sweep, like the onStatus calls).

**3b — `start.ts` onPrompt provider.** Beside the `onStatus` wiring: resolve
`chatId = latestChatFor(inboxDb, sk)` (skip if null); build components via the
discord builder; `sendMessage(token, chatId, promptText, components)`; register
each option's token→spec in the shared relay-button map.

**3c — `discord.ts` builder + map + click handler.**
- `buildSelectorButtons(sessionKey, promptText, options): { components, register: Array<[token,spec]> }`
  — pack options into action rows of ≤5; each button `{ type:2, style:1, label:
  option.label.slice(0,80), custom_id: token }`; token = `relay:<n>` from a
  module counter (monotonic, wraps fine). Returns the components + the
  token→{sessionKey, keys, enter, label} pairs to register.
- module `pendingRelayButtons = new Map<string, {sessionKey, keys, enter, label}>()`.
- **Replace the type-3 stub (~discord.ts:2154):** if `custom_id` starts `relay:`,
  look it up in the map. Hit → `brokerSupervisor.relaySelectorKeys(sessionKey,
  keys, enter)`; on true, `respondToInteraction(interaction, { type 7 update:
  disable all buttons (set `disabled:true`), content append "\n✅ sent: <label>" })`
  and delete the sessionKey's other tokens from the map; on false (lane gone /
  already answered) → update message "⚠️ lane no longer waiting". Miss (expired
  token) → ephemeral "⌛ these buttons expired (lane recycled)." flags:64.

**TDD tests:**
- `buildSelectorButtons` (in `discord.test.ts` or a focused unit): 2 options → one
  action row, two type-2 buttons, labels match, distinct custom_ids, register pairs
  carry the right keys/enter. 7 options → 2 rows (5 + 2).
- click path (mock `brokerSupervisor.relaySelectorKeys`): a registered token →
  calls `relaySelectorKeys(sk, keys, enter)` with the mapped spec and responds
  type 7; an unknown token → ephemeral expired, no supervisor call.

## Out of scope (defer)

- Arrow-key navigation for `>9` options or non-1-indexed menus (digit covers the
  real cases; the de-risk confirmed digit-select).
- Persisting the button map across daemon restarts (SLA re-arms; documented).
- A "type your own answer" escape button (the typed-answer fallback already exists
  via `tryRelayInbound`).

## Verify

`bun test src` green, `bun x tsc --noEmit` clean, `bun run lint` introduces no NEW
errors (the 3 pre-existing `restart-guard.test.ts` useConst + the unrelated format
drift predate this branch — do not fold their fixes in here). Final whole-branch
review on the most capable model. Deploy (kickstart) batched with /peek + feed-v2.
