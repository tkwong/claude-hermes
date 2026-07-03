# Fable-5 review — recent features + architecture (2026-07-03)

**Scope:** 31 commits since T1a (`880e3c9^..41cb9fb`), ~6.4k insertions across 36 files — reply-SLA, prompt-relay/button-relay, activity-feed (/peek+/watch, feed-v2, telegram feed), the Telegram merge, plus T1a/conn-count/brake.
**Method:** 4 parallel Fable-5 agents — 3 code-review clusters + 1 architecture review — synthesised here (deduped + reranked). Full `bun test` baseline: **1454 pass / 1 fail** (the 1 fail = a pre-existing flaky wall-clock timing test in `src/runner.test.ts`, "per-thread queues run in parallel", threshold 700ms / got 987–1020ms; `runner.ts` is untouched in the range → NOT a recent-feature regression).

## Cross-cutting theme (4 agents converged independently)
**Telegram is a second-class citizen on every recovery + observability path.** The reply/progress/typing paths were made source-aware, but `onStatus`, `onPrompt`, `onAlert`, and the feed-disarm were left Discord-hardwired. Because the daemon-cwd lane is *shared* between Discord DMs and Telegram DMs, this is not just "TG misses a feature" — it silently misroutes and leaks. This is the single most important finding and the root of B1 + several MEDIUMs.

---

## BLOCKERS — fix before relying on these features in production

### B1. Telegram lanes get no wedge/SLA/prompt/alert surface, and the feed leaks cross-chat  [arch F3 · feed HIGH · tg MEDIUM · sla MEDIUM]
- `onStatus` posts via the Discord REST `statusPoster`; `onPrompt` via `discordPostButtons`; `onAlert` DMs the Discord operator; the `onReply` **final** branch calls `disarmFeed` only in the Discord arm (`start.ts:1076-1089`). None branch on `latestChatSource`.
- Failure: a Telegram-origin lane trips the SLA / hits a selector → status+buttons POST to `discord.com/channels/<tg-chat-id>/messages` → 404, swallowed by `catch {}` → the user sees nothing, yet `relayPending` is armed so their **next TG message is typed into the tmux pane and bulk-closed** (never answered). Separately, the TG feed watcher is never disarmed → it keeps `capture-pane`-polling a possibly-reaped lane, and on the shared default lane a later Discord turn's pane activity is painted into the stale TG feed message = **cross-chat/cross-platform activity leak**.
- **Fix:** one egress facade per source (`{reply,progress,typing,status,prompt,alert,feed,clearTurn}`) resolved once from `meta.source` (cached per chatId); route `onStatus`/`onPrompt`/`onAlert`/disarm through it; Telegram falls back to plain `sendMessage` text for status/prompt.

### B2. getUpdates batch offset → permanent Telegram message loss  [tg HIGH]
- `allPersisted` is per-update but `offset` is shared across the batch loop (`telegram.ts:416-514`). Batch `[U1000,U1001]`: U1000's `sendInbound` throws (e.g. transient SQLITE_BUSY) but U1001 succeeds → `offset=1002` written → Telegram never re-delivers U1000, and it was never persisted so the inbox can't replay it → **message gone**, and the user was told "⚠️ saved" (false). Defeats the exact mechanism `1c972a1` built; slipped because tests only cover single-update batches.
- **Fix:** on the first `allPersisted=false`, `break` the batch loop (don't advance past it; re-poll + dedup handles the rest); only claim "saved" when `rec.inserted`.

### B3. Prompt-relay failure paths (three HIGH)  [sla]
- **(a) reconnect-replay hijack** (`ipc.ts:484-496` + hello-replay loop): `deliverRow` runs `tryRelayInbound` unconditionally, including on the hello-replay path. A flapping shim re-hellos → the owed row replays → the lane's **own unanswered question** is typed into the live selector (text+Enter can confirm a highlighted option) + `markAnsweredThrough` closes it. `ab7fa98` fixed this signature for the *recycle*-replay path only. Fix: skip the relay gate when `conn.replaying`, or only relay rows with `createdAt > relayPending.since`.
- **(b) tmux `send-keys -l` has no `--` guard** (`sessions.ts:770-775`): a relayed answer starting with `-` ("-v", "-1", "--help") → tmux exits 1 (`unknown flag`) typing nothing, but the discarded status still returns true → `relayPending` cleared + `markAnsweredThrough` closes **both** messages → lane stuck at the prompt, SLA disarmed, mute until 4h idle-reap. **Empirically verified on this machine.** Fix: `["send-keys","-t",name,"-l","--",keys]`, check status, don't clear `relayPending` on failure.
- **(c) one-shot SLA status eaten by the debounce** (`discord.ts:1095-1101`): `status()`'s first call per chat only *arms* the 2.5s debounce and returns; the supervisor's `onStatus` calls are all one-shot and `firstSeen` is wiped every inbound → the "⚠️ … reply to answer" notice + the 🔄 recycle indicator **never post**. In the no-buttons fallback the user is never told the lane is at a prompt, yet their next message is still consumed by send-keys → from the user's view a message vanishes. Fix: post-first/edit-after for one-shots (like the feed transport).

### B4. Telegram gateway `callApi` has no timeout  [tg HIGH, operational]
- The inbound gateway is a bare `fetch` (`telegram.ts:142-152`) while `telegram-egress.ts` deliberately added `AbortSignal.timeout(30s)`. A half-open socket after macOS sleep/wake (this daemon's proven failure genre) leaves the loop awaiting forever; unlike Discord there is **no watchdog** on TG inbound → dead until a manual restart. Fix: `AbortSignal.timeout(~45s)` on every gateway call + a "no successful poll in N min" alert.

### B5. idle-reap erases the poison-abandon / `/reset` decision  [arch F2]
- Session-identity lives in 3 stores with 3 lifetimes; idle-reap does `registry.delete + persist` (`sessions.ts:1370`), destroying the persisted `freshSessionId`. Chain: breaker half-open abandons a resume-crashing transcript onto a fresh id → lane runs fine → idles 4h → reaped → restart → `newEntry()` finds no carry-over → cold-start `--resume`s the **known-poisoned** deterministic transcript → replays the whole failure storm (and discards the good conversation). Same chain loses a user's `/reset`. Fix: durable identity tombstones (a small `lane_identity` table in the inbox DB), written at decision time, read at every `newEntry()`.

---

## HIGH-MEDIUM — architecture + hardening

- **H1. reply-SLA is a 4th disjoint watchdog, not the promised subsumer  [arch F1].** Its gates (`sessions.ts:1438-1445`: fire only if `connected !== false` AND pong fresh) explicitly cede the dropped-socket case to conn-count and the stale-pong case to the wedge sweep — so the v2-lite roadmap's "retire the trio behind evidence" can *never* gather that evidence. Class A now has 4 mechanisms. **Decide:** (A) declare SLA a permanent complementary layer + delete roadmap step 5, or (B) remove the gates, run the trio in shadow-mode (log "would recycle"), then delete them (idle-reap now covers their residual value).
- **H2. SLA-recycle × breaker → a healthy-but-slow lane escalates to breaker-open mute  [arch F6; live 2026-06-26].** An SLA recycle is a `recordFailure`; a lane legitimately transcript-silent >5 min (awaiting a long background subagent) converges in ≤5 cycles to breaker-open + operator alert. `parsePaneStatus` already reads the native "working" spinner but the SLA only checks `hasInteractiveSelector`. Fix: treat non-null `parsePaneStatus` as activity (reset the SLA clock) and/or exempt SLA recycles from breaker accounting.
- **H3. Two selector signatures still unanchored substring**  [sla] (`sessions.ts:488-494`: `/Press Enter to continue/i`, `/Enter to confirm · Esc to cancel/i`) → claude's own prose (this repo's channel literally discusses these prompts) false-arms the relay. Fix: restrict to the last pane lines / require selector chrome.
- **H4. `relay:<counter>` custom_ids not unique across restart**  [sla] — counter resets to 0, old enabled buttons persist; a stale click resolves to the NEW spec and fires the new prompt's keys (label/keys can disagree, possibly wrong channel). Fix: per-boot nonce or embed sessionKey+armedAt.
- **H5. Telegram intake/egress asymmetry**  [tg] — (a) a mapped group dir that doesn't exist: intake keys on the raw path, egress `resolveGroupCwd`-falls-back to daemon cwd → keys diverge → replies throw forever. (b) unmapped groups are accepted at intake (esp. `respondToAllGroupMessages:true`) but refused at egress → token burn + rows replay to the 48h cap. Fix: resolve cwd once (existsSync) in the gateway so both sides key identically; skip unmapped-group messages at intake.
- **H6. `reply_to` composite id never parses**  [tg] (`telegram-egress.ts:288`) — meta stamps `tg:<chat>:<msg>`, egress does `Number(replyTo)`→NaN → quote-reply dropped and `[react:]` reactions silently swallowed (CLAUDE.md tells the persona to use them). Fix: parse the composite in egress.
- **H7. Feed robustness**  [feed] — `feedStatus` error path deletes the map entry without deleting the posted message → orphan status message per error episode + unserialized double-post race (`start.ts:872`); `statusRe` is unanchored (`transcript-activity.ts:60`) → posts arbitrary `Word... (parenthetical)` from claude's prose as if it were the native spinner. Fix: serialize per-chat + `del` old id on failure; anchor the regex to the spinner glyph at line-start.

---

## LOW / cleanup
- `/peek` posts the raw pane tail as a **public (non-ephemeral)** channel message (`discord.ts:2158`) — panes can echo secrets/env; also unmapped channels fall back to the default lane → cross-context dump. Make it `flags:64`. [feed + sla]
- **startBroker is a 590-line complexity sink**  [arch F5] — 5 per-chat ephemeral-UI state maps (typing/feed/statusPoster/brokerStatusMsg/workflowWatchers), each cleared at different lifecycle points, each platform-forked by hand → this violates the simplicity bar more than the watchdog stack does. Unify into one per-chat `TurnPresence` lifecycle object.
- **3 side-channels into claude**  [arch F4] — shim socket + tmux send-keys + capture-pane scraping; the `sessions.ts:18-20` "never scrape PTY" invariant comment is now false; pane parsing is version-coupled to Claude Code's renderer with no version pin (fails closed → quiet degradation). Consolidate pane parse/type into one module with per-version fixture canaries.
- Daemon commands (`/reset`,`/compact`,`/status`) on Telegram are now forwarded to the model as `<command-name>` prompts instead of executed [tg] — the model will improvise a reset it can't perform. Intercept or document.
- Dead code: `extractLastToolActivity`+`readTail` unused since feed-v2 [feed]; `edited_message`/`channel_post` handling unreachable (`allowed_updates` doesn't subscribe them) [tg].
- `telegram.allowedUserIds` not number-coerced + `token` not trimmed [tg] → silent inbound mute on string ids. `subRe` shows stale done-subagents as running [feed]. Multi-line relayed text submits fragments [sla]. `latestChatFor` targets the session's newest chat, not the owed row's chat [sla]. Feed config captured once at bring-up (settings reload needs restart) [feed].

---

## Architecture verdict
**Does reply-SLA subsume heartbeat+wedge+conn-count?** As written, **no — deliberately gated disjoint** (4 layers now). In principle yes at a latency cost (30–90s → 5 min), but the code neither replaces the trio nor can gather the evidence to; idle-reap already moots most of the trio's residual value. Resolve H1 explicitly.

**Health:** the core is genuinely well-engineered — durable replayable inbox as the single message source-of-truth, disciplined injected-callback seams keeping sessions/ipc/discord acyclic + unit-testable, and nearly every guard traceable to a real incident (the keep/migrate "fragility = rent for the subscription-flat-rate arbitrage" framing is fully borne out). **The drift is the last two weeks' shape of accretion:** +~50% prod LOC in 9 days, liveness gained a *4th* mechanism instead of consolidating to one, per-chat presence gained a *5th* map instead of a lifecycle object, and the Telegram merge covers the happy path but not the failure path — so complexity is growing faster than the failure modes justify, in exactly the scattered-state shape (B5, B1) that produced the last three incident classes. None of the fixes require leaving the persistent-attached model.

## Suggested priority
1. **B3(b)** tmux `--` guard + **B2** batch-offset break — smallest diffs, worst outcomes (silent message loss/black-hole).
2. **B1** source-aware egress facade — closes the biggest surface (Telegram recovery + the cross-chat feed leak) and subsumes H6/H7-TG + several LOWs.
3. **B3(a)** replay-vs-relay guard, **B3(c)** SLA-notice debounce, **B4** gateway timeout.
4. **B5** durable identity tombstone; **H2** SLA×breaker exemption (known live false-positive).
5. **H1** decide the SLA's role (unblocks the consolidation story); then the hardening + cleanup batch.
