# Telegram broker integration + unified message log — design

**Date:** 2026-06-12
**Status:** approved scope (user), implementation on `feat/telegram-broker`
**Base:** feat/broker-poc @ ddb6ff3

## Goal

One hermes Telegram bot (Option B), routed through the SAME broker/lane
machinery as Discord, with cross-platform 互通 at the "same brain" level: a
Telegram group mapped to a project cwd shares its lane (claude session) with
the Discord channel mapped to that cwd. Plus the structural fix the 2026-06-12
amnesia incident exposed: a **unified message log** both platforms write to,
and a **fetch_history** shim tool so a lane can read back conversation it never
saw (Telegram bots have NO history API — a local log is the only recall there).

Replaces the mac mini "telegram-supercharged" fleet (N bots, one shared
session, no persistence, fully split from Discord).

## Decisions (from the design dialogue)

- **互通 depth:** same-brain (shared lane). NO cross-posting/mirroring.
- **Structure:** ONE bot; `telegram.groupDirectories: { groupId: cwd }`
  mirrors `discord.channelDirectories`. TG DM → the daemon-cwd DM lane (the
  same lane Discord DMs hit — DMs are 互通 too).
- **No thread mapping in v1.** TG has no threads (forum topics out of scope).
  A lane's Discord-thread activity simply has no TG surface.
- **Migration:** new bot invited to each group; old per-project bots retired
  gradually (different tokens — no conflict during overlap). Importing the
  telegram-supercharged message DB into the unified log is a FOLLOW-UP (needs
  schema discovery on the mac mini) — filed as an issue, not in this build.

## Architecture

### 1. Source-tagged inbox + unified message log (broker core)

- `InboxMeta` gains `source: "discord" | "telegram"` (legacy rows without it
  read as `"discord"`).
- New table `message_log` in inbox.db (broker remains the single writer):
  `(id, source, chat_id, direction in/out, user, user_id, content, ts)` with
  an index on `(source, chat_id, id)`. Written on `recordInbound` (in) and on
  successful egress (out, from the ipc reply path after `onReply` resolves).
  **Retention:** unlike inbox rows (delivery bookkeeping, pruneable — #13),
  message_log is long-lived; cap by row count per chat (e.g. keep last 2000)
  rather than age.
- Broker keeps `chatSource: Map<chat_id, source>` populated at record/replay
  time, with a DB fallback (last message_log row for that chat_id) so egress
  can route replies for chats not seen this boot. No wire-protocol change —
  the lane keeps passing bare `chat_id`.

### 2. fetch_history shim tool (#51)

- Shim tool `fetch_history({ chat_id, limit?=30, before_id? })` → IPC frame →
  broker queries message_log (read-only) **after the same egress allowlist
  gate as reply** (a lane may only read chats it may write). Returns
  `[{direction, user, content, ts}]` oldest-first. Works identically for both
  platforms; zero external API calls.

### 3. Telegram gateway → broker

- `telegram.ts` long-polling stays; when `telegram.useBrokerSessions` is true
  an authorized inbound goes `sendInbound(sessionKey, content, meta)` instead
  of the metered `runUserMessage`. Reuse the existing pre-processing (voice →
  STT text, photo → downloaded path) before building the prompt, mirroring
  the Discord prompt format.
- sessionKey: group → `workspaceKey(resolveGroupCwd(chatId))` (groupDirectories,
  falling back to daemon cwd); DM → `workspaceKey(daemon cwd)` (the shared DM
  lane). Inbound auth fail-closed on `telegram.allowedUserIds`.

### 4. Telegram egress

- New `brokerTelegramReply(sessionKey, chatId, text, replyTo?, files?)`:
  - Gate: chatId ∈ groupDirectories keys ∪ allowedUserIds (a TG private-chat
    id IS the user id — no API probe needed) + per-session ownership
    (workspaceKey(resolveGroupCwd(chatId)) must equal sessionKey).
  - 4096-char chunking (plain text v1 — no MarkdownV2 escaping pass), files
    via sendDocument/sendPhoto, `[react:]` directive → setMessageReaction.
  - Typing: sendChatAction("typing") wired into onInbound, refreshed like the
    Discord typing loop.
- start.ts egress wiring becomes a ROUTER: `onReply` looks up the chat's
  source (chatSource map) and dispatches to brokerReply (discord) or
  brokerTelegramReply. Same for progress (TG progress = edit one status
  message via editMessageText) and typing.

### 5. Settings

```jsonc
telegram: {
  token, allowedUserIds,           // existing
  useBrokerSessions?: boolean,      // default false — rollback lever, like discord's
  groupDirectories?: { [groupId]: cwd },
}
```

## Testing

- Unit: message_log write/read/caps; chatSource fallback; fetch_history gate
  (allowed chat returns rows; foreign chat rejected); TG egress gate
  (group/DM allowed, foreign chat rejected, ownership mismatch rejected);
  4096 chunking; meta.source threading through record→replay.
- ipc.test.ts: fetch_history frame round-trip via FakeShim; outbound logged to
  message_log on reply success (not on failure).
- Integration: telegram inbound (faked updates) → sendInbound → reply routed
  to a captured TG sender.

## Out of scope (filed/known)

- Cross-posting mirror; forum topics; supercharged DB import (follow-up
  issue); #18 REST backfill; per-user DM lane isolation (#27).

## Rollout

Build + verify on `feat/telegram-broker` (worktree — the live daemon keeps
running feat/broker-poc). User tests with a fresh bot token in one group;
merge → flip the daemon branch only after live validation.
