# Telegram broker integration — re-apply onto hardened main (design)

Supersedes `2026-06-12-telegram-broker-design.md` (still valid in intent; this
revises it for the broker hardening that landed on `main` on 2026-06-13). The
prior `feat/telegram-broker` branch is used as a **reference implementation**, not
merged — it predates that hardening by 16 commits and touches the two files most
heavily rewritten since (`inbox.ts`, `start.ts`).

## Goal

Make hermes-broker the single messaging base for **both Discord and Telegram**, so
the whole base can switch to this broker. Depth = **same-brain (shared lane)**: a
Telegram surface mapped to the same cwd as a Discord surface is the SAME claude
lane — its transcript naturally holds both platforms' messages. NO cross-posting /
mirroring.

## Decisions (carried from the prior dialogue + this revision)

- **互通 depth:** same-brain shared lane. No mirroring.
- **Structure:** ONE Telegram bot; `telegram.groupDirectories: { groupId: cwd }`
  mirrors `discord.channelDirectories`. TG DM → the daemon-cwd DM lane (the same
  lane Discord DMs hit — DMs are 互通 too).
- **No thread mapping in v1.** Telegram has no threads (forum topics out of scope).
- **Reconciliation path:** RE-APPLY FRESH onto hardened main (chosen 2026-06-13).
  Re-implement the Telegram pieces on the clean hardened base so the Telegram path
  inherits ALL of today's fixes, rather than rebasing stale code that interacts
  with the old inbox/egress.
- **Gap recovery for Telegram = free via the getUpdates offset.** Persisting the
  long-poll offset means a restart resumes from the last-seen update and Telegram
  replays anything missed during the gap — so Telegram does NOT need a #18-style
  REST backfill. (This is the Telegram equivalent of #18, simpler.)
- **Migration:** new bot invited per group; old per-project bots retired gradually
  (different tokens → no conflict during overlap). Supercharged-DB import into the
  unified log stays a FOLLOW-UP (needs mac-mini schema discovery).

## Architecture

The broker core (`ipc.ts` / `sessions.ts` / `inbox.ts`) stays platform-agnostic —
egress is already injected via callbacks (it does NOT import `discord.ts`), and the
session-key router already keys on `${source}` (`thread:${source}` / `dm:${source}`
/ `workspace:`). The only core change is a `source` discriminator on the inbox meta.
Telegram gets its own gateway + egress + allowlist gate, mirroring Discord's shape
but adapted to the Bot API. The existing `onReply`/`onProgress` callbacks in
`start.ts` become source-aware routers.

### 1. `source` on the inbox (broker core)

- Add `source: "discord" | "telegram"` to `InboxMeta` (inbox.ts). Persisted in
  `meta_json`; the egress router reads it to decide where a reply goes.
- The synthetic workflow-completion inject (`start.ts armWorkflowWatch`) sets
  `source` from the watched lane's original inbound (carried at `workflow_watch`
  time) so the completion reply egresses to the right platform.
- The `WORKFLOW_COMPLETE_MSG_PREFIX` one-shot replay exclusion, `backlogSessions`,
  `pruneAnsweredRows`, `workflow_watches` table all stay UNCHANGED and are
  source-agnostic (they key on session_key/state/discord_msg_id, not platform).

### 2. Unified message log + `fetch_history` shim tool (#51)

- A `message_log` table (broker DB) records every inbound + outbound across
  platforms: `(seq, source, chat_id, session_key, role, content, ts)`. This is the
  durable recall store — a lane's claude transcript can be compacted, so
  `fetch_history` lets it pull its own past conversation back.
- `fetch_history` shim tool (channel-shim.ts) — gated like `recall_memory`: a lane
  may only read its OWN session_key's log. Especially important for Telegram (the
  Bot API has no message-history endpoint).
- NOTE: same-brain shared-lane context is automatic (one claude session sees both
  platforms live); the log/fetch_history is for RECALL after compaction, not for
  cross-platform stitching.

### 3. Telegram gateway (`telegram.ts`)

- Long-poll `getUpdates(offset)`; persist the offset to disk so a restart resumes
  (the free gap recovery — see Decisions). One bot token.
- Map a Telegram message → broker inbound: `source="telegram"`, `chat_id` = TG
  chat id, `sessionKey` via the router (group → `groupDirectories[groupId]` cwd →
  `workspaceKey`; DM → daemon-cwd DM lane), `cwd` resolved the same way.
- Allowlist gate (Telegram-specific, NOT `assertBrokerEgressAllowed` which is
  Discord-channel-shaped): allowed Telegram user ids + `groupDirectories` groups.
  Fail-closed (empty allowlist rejects everyone), mirroring Discord.
- Attachments/voice/images: v1 handles text + reuses the existing
  download→prompt-path shape where the Bot API exposes file ids; richer media is a
  follow-up.

### 4. Telegram egress (`telegram-egress.ts`)

- `telegramReply(chatId, text)` and `telegramProgress(chatId, text)` via Bot API
  `sendMessage` / `editMessageText` (progress edits one message in place, like
  `brokerProgress`). Telegram has no threads/redirect, so this is strictly simpler
  than `brokerReply` — no reply-reference, no redirect, no system-message fallback.
- Reuses the discordApi-style retry/idempotency lesson: a Telegram `sendMessage`
  POST is non-idempotent → no network-error retry (#44 applies equally), recovered
  by the inbox at-least-once replay.

### 5. Source-aware egress router (`start.ts`)

The `onReply` / `onProgress` / `onCreateThread` callbacks branch on the inbox
row's `source`:

- `onReply`: `supervisor.markActivity(sessionKey)` (BOTH platforms — it's a lane
  signal, #1). Then `source === "telegram"` → `telegramReply`; else → `brokerReply`
  + the Discord-only turn-final work (`clearBrokerStatus`, `stopTyping`,
  `clearChatRedirect` — all gated to discord).
- `onProgress`: `markActivity`; then `telegramProgress` vs `brokerProgress`.
- `onCreateThread`: Discord-only (Telegram has no threads) — reject/no-op for
  telegram source.
- The thread redirect (#2), typing indicator, and system-message-reply fallback
  stay Discord-only by construction (gated on source).

### 6. Config (`config.ts`)

- `telegram: { token, allowedUserIds: number[], groupDirectories: Record<string,
  string>, useBrokerSessions: boolean }`. Mirrors the `discord` block. The
  allowlist change → cache-clear hot-reload (#26) extends to telegram allowlist.

## Error handling / hardening inheritance

Because the lane, inbox, and supervisor are platform-agnostic, the Telegram path
inherits for free: durable inbox + hello-replay, boot backlog-drain (a TG message
stranded by a restart is re-driven), idle-reap safety (#1), truthful delivery acks
(#11), workflow-completion routing, retention prune (#13). The ONLY Telegram-
specific recovery is the getUpdates-offset gap replay (replaces #18).

## Testing

- `inbox`: `source` round-trips through meta; `message_log` insert/query;
  `fetch_history` own-session gating.
- `telegram` gateway: message → inbound mapping (group/DM → correct sessionKey +
  cwd); allowlist fail-closed; offset persistence + resume.
- `telegram-egress`: `telegramReply`/`telegramProgress` hit the right Bot API
  endpoint; non-idempotent no-retry.
- `start.ts` router: `onReply`/`onProgress` route by `source`; Discord-only
  side-effects (redirect/typing) do NOT fire for telegram; `markActivity` fires
  for both.
- Comprehensive test pass authored via ultracode (parallel per-component +
  adversarial review) AFTER the sequential implementation lands.
- Live: fresh bot token in ONE group; verify same-brain (a Discord-mapped cwd's
  lane answers a TG message in the same brain) + DM 互通 + restart gap replay.

## Out of scope (v1)

Cross-posting mirror; forum topics; supercharged-DB import (follow-up); rich TG
media beyond text/basic files; per-user DM lane isolation (#27, Discord-side too).

## Rollout

Implement on a worktree off current `main` (live daemon keeps running). Sequential
build in the Architecture order (core → gateway → egress → router → config),
TDD per step. Then the ultracode test/review pass. User tests with a fresh bot
token in one group; merge + flip only after live validation.
