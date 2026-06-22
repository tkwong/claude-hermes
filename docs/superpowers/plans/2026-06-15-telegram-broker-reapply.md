# Telegram Broker Re-apply Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Telegram as a second messaging platform to hermes-broker (same-brain shared lane, no mirroring), re-applied onto the 2026-06-13 hardened `main` so the Telegram path inherits all current broker hardening.

**Architecture:** The broker core (ipc/sessions/inbox) stays platform-agnostic. A `source` discriminator flows through inbox meta; the `onReply`/`onProgress` callbacks in `start.ts` become source-aware routers. Telegram gets its own gateway (`telegram.ts`, getUpdates long-poll), egress (`telegram-egress.ts`), and allowlist gate, mirroring Discord's shape. `feat/telegram-broker` (commit `64c980c`) is the **reference implementation** to port from — NOT merged (16 commits stale, conflicts in `inbox.ts`/`start.ts`).

**Tech Stack:** TypeScript + Bun, bun:sqlite, Telegram Bot API (getUpdates/sendMessage), bun:test.

**Spec:** `docs/superpowers/specs/2026-06-14-telegram-broker-reapply-design.md`

---

## Drift re-review (2026-06-21) — plan still SOUND, two notes

Re-validated against `main` after 6 days of broker hardening (commits `e25950c`…`c66c1e6`). Verdict: **plan applies as written**, with these adjustments:

- **Baseline is now 1276 tests, 0 fail** (was 1253). Task 0's expectation = `0 fail` (count is immaterial).
- Tasks 1, 2, 5, 7 are unaffected — `inbox.ts` has no `source`/`metaSource`/`message_log` yet; `config.ts` `telegram` is still `{token, allowedUserIds}`; port branch `64c980c` intact; `channel-shim.ts` was NOT touched by the duplicate-shim fix (only `.mcp.json` was renamed) so the Task 3 port seam is clean (the `:28` doc comment is mildly stale — ignore).
- **Task 4/Task 6 egress note (NEW):** `discord-api.ts` gained a **global-429 circuit breaker + REST watchdog** (`45e8782`/`ee92411`) — the formal fix for the 2026-06-15 ~1hr outage we hit. These guard `discordApi()` calls ONLY. Telegram egress goes to `api.telegram.org` and does NOT inherit them. So `telegram-egress.ts` MUST do its own rate-limit safety: honor Telegram's `parameters.retry_after` on a 429, and NEVER retry-storm (a self-sustaining global block is exactly what muted the fleet on 06-15). Simplest correct v1 = no-retry POST (#44) + respect `retry_after`; do not wire Telegram through the Discord breaker.

---

## File Structure

| File | Responsibility | Action |
|---|---|---|
| `src/broker/inbox.ts` | + `MessageSource` type, `source?` on `InboxMeta`, `metaSource()`, `message_log` table + `logMessage`/`readMessageLog` | Modify |
| `src/broker/ipc.ts` | + `onFetchHistory` option + handler; thread `source` through sendInbound meta | Modify |
| `src/shim/channel-shim.ts` | + `fetch_history` tool + `rpcFetchHistory` round-trip | Modify |
| `src/commands/telegram-egress.ts` | `brokerTelegramReply`/`brokerTelegramProgress`/`assertTelegramEgressAllowed`/`resolveGroupCwd`/`chunkTelegramText` | Create (port) |
| `src/commands/telegram.ts` | getUpdates gateway → broker inbound (v1: text; offset persistence) | Create (port, trimmed to v1) |
| `src/commands/start.ts` | source-aware `onReply`/`onProgress`/`onFetchHistory` router; wire telegram gateway + offset | Modify |
| `src/config.ts` | telegram `groupDirectories` + `useBrokerSessions` | Modify |

**Port rule for the two large ports (`telegram.ts`, `telegram-egress.ts`):** start from the branch file (`git show feat/telegram-broker:<path>`), then apply the listed deltas. These are real, tested files — porting + adapting is the task, not re-typing 1000 lines. Each port task adds NEW integration tests against the seams that the hardened main changed.

---

## Task 0: Worktree

- [ ] **Step 1: Create the worktree** (via `superpowers:using-git-worktrees`)

```bash
git worktree add ../claude-hermes-telegram -b feat/telegram-reapply main
cd ../claude-hermes-telegram
```

- [ ] **Step 2: Baseline test run**

Run: `bun test src 2>&1 | tail -3`
Expected: `0 fail` (1253 pass baseline).

---

## Task 1: `source` on the inbox (broker core)

**Files:**
- Modify: `src/broker/inbox.ts` (the `InboxMeta` interface ~line 40; add type + helper near it)
- Test: `src/broker/inbox.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
import { metaSource, type MessageSource } from "./inbox";

describe("metaSource — #telegram source discriminator", () => {
  test("returns telegram when set", () => {
    expect(metaSource({ source: "telegram" })).toBe("telegram");
  });
  test("defaults a legacy (sourceless) meta to discord", () => {
    expect(metaSource({})).toBe("discord");
    expect(metaSource(null)).toBe("discord");
    expect(metaSource(undefined)).toBe("discord");
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/broker/inbox.test.ts -t metaSource`
Expected: FAIL — `metaSource` not exported.

- [ ] **Step 3: Implement**

In `src/broker/inbox.ts`, above `export interface InboxMeta`:

```typescript
export type MessageSource = "discord" | "telegram";
```

Add to the `InboxMeta` interface (after `cwd: string;`):

```typescript
  /**
   * Which platform the inbound came from. A row persisted before telegram
   * existed has no `source` in its meta_json, so a reader MUST treat an absent
   * value as "discord" — use metaSource().
   */
  source?: MessageSource;
```

After the interface:

```typescript
/** Read an InboxMeta's source, defaulting a legacy (sourceless) row to discord. */
export function metaSource(meta: { source?: MessageSource } | null | undefined): MessageSource {
  return meta?.source === "telegram" ? "telegram" : "discord";
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/broker/inbox.test.ts -t metaSource` → Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/broker/inbox.ts src/broker/inbox.test.ts
git commit -m "Broker: source discriminator on InboxMeta (legacy rows default to discord)"
```

---

## Task 2: `message_log` table + logMessage/readMessageLog

**Files:**
- Modify: `src/broker/inbox.ts` (SCHEMA const + new functions)
- Test: `src/broker/inbox.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
import { openInbox, closeInbox, logMessage, readMessageLog, MESSAGE_LOG_CHAT_CAP } from "./inbox";

describe("message_log — unified recall store", () => {
  test("logs in/out rows and reads them back newest-last per chat", () => {
    const db = openInbox(":memory:");
    logMessage(db, { source: "telegram", chatId: "c1", sessionKey: "workspace:a", direction: "in", content: "hi", ts: 1000 });
    logMessage(db, { source: "telegram", chatId: "c1", sessionKey: "workspace:a", direction: "out", content: "yo", ts: 1001 });
    logMessage(db, { source: "discord", chatId: "c2", sessionKey: "workspace:b", direction: "in", content: "other", ts: 1002 });
    const got = readMessageLog(db, "telegram", "c1", 10);
    expect(got.map((m) => m.content)).toEqual(["hi", "yo"]); // chronological, only c1
    closeInbox(db);
  });

  test("caps rows per (source,chat) at MESSAGE_LOG_CHAT_CAP", () => {
    const db = openInbox(":memory:");
    for (let i = 0; i < MESSAGE_LOG_CHAT_CAP + 5; i++) {
      logMessage(db, { source: "telegram", chatId: "c", sessionKey: "s", direction: "in", content: `m${i}`, ts: i });
    }
    expect(readMessageLog(db, "telegram", "c", MESSAGE_LOG_CHAT_CAP + 10).length).toBe(MESSAGE_LOG_CHAT_CAP);
    closeInbox(db);
  });
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `bun test src/broker/inbox.test.ts -t message_log` → Expected: FAIL — functions not defined.

- [ ] **Step 3: Implement**

In the `SCHEMA` template literal (after the `workflow_watches` table), add:

```sql
CREATE TABLE IF NOT EXISTS message_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT    NOT NULL,
  chat_id     TEXT    NOT NULL,
  session_key TEXT    NOT NULL,
  direction   TEXT    NOT NULL CHECK (direction IN ('in','out')),
  content     TEXT    NOT NULL,
  ts          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_log_chat ON message_log (source, chat_id, id);
```

After `pruneAnsweredRows`, add:

```typescript
/** Per-(source,chat) row cap — message_log is bounded by COUNT, not age. */
export const MESSAGE_LOG_CHAT_CAP = 2000;

export interface MessageLogRow {
  source: MessageSource;
  chatId: string;
  sessionKey: string;
  direction: "in" | "out";
  content: string;
  ts: number;
}

export function logMessage(db: Database, m: MessageLogRow): void {
  db.run(
    `INSERT INTO message_log (source, chat_id, session_key, direction, content, ts) VALUES (?, ?, ?, ?, ?, ?)`,
    [m.source, m.chatId, m.sessionKey, m.direction, m.content, m.ts],
  );
  // Trim oldest beyond the cap for this (source, chat).
  db.run(
    `DELETE FROM message_log WHERE source = ? AND chat_id = ? AND id NOT IN (
       SELECT id FROM message_log WHERE source = ? AND chat_id = ? ORDER BY id DESC LIMIT ?
     )`,
    [m.source, m.chatId, m.source, m.chatId, MESSAGE_LOG_CHAT_CAP],
  );
}

/** Newest `limit` rows for a (source,chat), returned oldest-first (chronological). */
export function readMessageLog(db: Database, source: MessageSource, chatId: string, limit: number): MessageLogRow[] {
  const rows = db
    .query(`SELECT * FROM message_log WHERE source = ? AND chat_id = ? ORDER BY id DESC LIMIT ?`)
    .all(source, chatId, limit) as Array<{ source: string; chat_id: string; session_key: string; direction: string; content: string; ts: number }>;
  return rows
    .reverse()
    .map((r) => ({ source: r.source as MessageSource, chatId: r.chat_id, sessionKey: r.session_key, direction: r.direction as "in" | "out", content: r.content, ts: r.ts }));
}
```

- [ ] **Step 4: Run to verify it passes**

Run: `bun test src/broker/inbox.test.ts -t message_log` → Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/broker/inbox.ts src/broker/inbox.test.ts
git commit -m "Broker: unified message_log (bounded per chat) + logMessage/readMessageLog"
```

---

## Task 3: `fetch_history` shim tool + broker handler (#51)

**Files:**
- Modify: `src/broker/ipc.ts` (add `onFetchHistory` to options + a `fetch_history` frame handler, mirroring `onRecallMemory`)
- Modify: `src/shim/channel-shim.ts` (port the `fetch_history` tool + `rpcFetchHistory` round-trip from the branch)
- Modify: `src/commands/start.ts` (wire `onFetchHistory` → `readMessageLog` scoped to the lane's session_key)
- Test: `src/broker/ipc.test.ts`

**Port reference:** `git show feat/telegram-broker:src/shim/channel-shim.ts` (the `fetch_history` tool block + `rpcFetchHistory`/`renderHistory`/`pendingFetchHistory`) and the `onFetchHistory` wiring in its `ipc.ts`.

- [ ] **Step 1: Write the failing test** (broker handler is gated to the authed session_key)

```typescript
// In ipc.test.ts, following the onRecallMemory test pattern:
test("fetch_history returns only the lane's own session_key messages", async () => {
  const calls: string[] = [];
  const ipc = await startTestIpc({
    onFetchHistory: async (sessionKey, chatId, limit) => {
      calls.push(sessionKey);
      return [{ direction: "in", content: "past", ts: 1 }];
    },
  });
  // ... connect a shim with a known sessionKey, send a fetch_history frame ...
  // assert the handler was called with THAT sessionKey (not a caller-supplied one).
  expect(calls).toEqual([THE_AUTHED_SESSION_KEY]);
  await ipc.close();
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `bun test src/broker/ipc.test.ts -t fetch_history` → Expected: FAIL — `onFetchHistory` not in options.

- [ ] **Step 3: Implement** — port the branch's pieces:

(a) `ipc.ts`: add `onFetchHistory?: (sessionKey: string, chatId: string, limit: number) => Promise<Array<{ direction: string; content: string; ts: number }>>` to the IPC options (mirror `onRecallMemory`); add a `handleFetchHistory` that reads `c.sessionKey` (the AUTHED key, never a frame field) and answers a `fetch_history_ack` frame.

(b) `channel-shim.ts`: port the `fetch_history` tool registration + `rpcFetchHistory` + `renderHistory` + `pendingFetchHistory` map from the branch verbatim (it does not touch today's hardened paths).

(c) `start.ts`: wire `onFetchHistory: async (sessionKey, _chatId, limit) => readMessageLog(inboxDb, /* source from supervisor.get(sessionKey) cwd's last source? */ ...)`. Since a shared lane spans sources, fetch BOTH and merge by ts: read discord + telegram logs for the lane's chats and return the newest `limit`. (Simplest correct v1: the shim passes its current `chat_id`+`source`; `onFetchHistory` reads that one log.)

- [ ] **Step 4: Run to verify it passes**

Run: `bun test src/broker/ipc.test.ts -t fetch_history` → Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/broker/ipc.ts src/shim/channel-shim.ts src/commands/start.ts src/broker/ipc.test.ts
git commit -m "Broker #51: fetch_history shim tool (own-lane recall over the message_log)"
```

---

## Task 4: Telegram egress (`telegram-egress.ts`)

**Files:**
- Create: `src/commands/telegram-egress.ts` (port from branch)
- Test: `src/commands/telegram-egress.test.ts` (port + the no-retry seam)

**Port reference:** `git show feat/telegram-broker:src/commands/telegram-egress.ts` — port `brokerTelegramReply`, `brokerTelegramProgress`, `assertTelegramEgressAllowed`, `resolveGroupCwd`, `chunkTelegramText`, `callApi`.

**Deltas vs branch:**
- `callApi` POST: pass `{ maxRetries: 0 }` if it routes through `discordApi`; if it uses raw `fetch`, mirror #44 — a `sendMessage` POST that throws a network error is NOT retried (a TG message may have landed). Add a one-line comment referencing #44. The inbox at-least-once replay recovers a genuinely-dropped send.
- `assertTelegramEgressAllowed` reads `getSettings().telegram.groupDirectories` + `allowedUserIds` (added in Task 7) — gate on the lane's own group/DM, fail-closed.

- [ ] **Step 1: Write the failing test**

```typescript
import { chunkTelegramText, TELEGRAM_MAX_LEN } from "./telegram-egress";

describe("telegram-egress", () => {
  test("chunkTelegramText splits over the 4096 limit on boundaries", () => {
    const big = "x".repeat(TELEGRAM_MAX_LEN + 100);
    const chunks = chunkTelegramText(big);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= TELEGRAM_MAX_LEN)).toBe(true);
    expect(chunks.join("")).toBe(big);
  });
});
```

(Port the branch's egress test file and add a `brokerTelegramReply` no-retry test using a fetch mock that throws once, asserting a single `sendMessage` POST and a thrown error — mirroring `discord.test.ts`'s #44 test.)

- [ ] **Step 2: Run to verify it fails**

Run: `bun test src/commands/telegram-egress.test.ts` → Expected: FAIL — module missing.

- [ ] **Step 3: Implement** — create the file by porting + applying the deltas above.

- [ ] **Step 4: Run to verify it passes** → Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/commands/telegram-egress.ts src/commands/telegram-egress.test.ts
git commit -m "Telegram egress: brokerTelegramReply/Progress + allowlist gate (no-retry POST #44)"
```

---

## Task 5: Telegram gateway (`telegram.ts`, v1 text path)

**Files:**
- Create: `src/commands/telegram.ts` (port the v1 text path; defer rich media)
- Test: `src/commands/telegram.test.ts`

**Port reference:** `git show feat/telegram-broker:src/commands/telegram.ts`. Port the getUpdates loop + the message→inbound mapping + the group/DM allowlist + sessionKey derivation. **v1 trim:** keep text + commands; DEFER image/audio/document download helpers (`downloadImageFromMessage` etc.) behind a follow-up — they are not needed for same-brain text and are the bulk of the 1128 lines.

**Deltas vs branch (hardened-main seams):**
- Inbound meta MUST set `source: "telegram"` (Task 1).
- On inbound, call `logMessage(db, { source:"telegram", direction:"in", ... })` (Task 2) before/after `sendInbound`.
- **Persist the getUpdates offset to disk** (`<hermesDir>/telegram-offset.json`) and resume from it on boot — this is the free #18-equivalent gap recovery. Add a tiny `readOffset()/writeOffset()` like discord.ts's `gateway-last-alive.json`.

- [ ] **Step 1: Write the failing test** (mapping + allowlist + offset, no real network)

```typescript
import { telegramMessageToInbound, isTelegramAllowed } from "./telegram";

describe("telegram gateway mapping", () => {
  test("a group message maps to its groupDirectories cwd + workspace lane", () => {
    const inbound = telegramMessageToInbound(
      { message_id: 7, chat: { id: -100, type: "supergroup" }, from: { id: 42, username: "u" }, text: "hi" },
      { groupDirectories: { "-100": "/p/proj" }, allowedUserIds: [42] },
    );
    expect(inbound?.meta.source).toBe("telegram");
    expect(inbound?.meta.chat_id).toBe("-100");
    expect(inbound?.cwd).toBe("/p/proj");
    expect(inbound?.sessionKey).toContain("workspace:");
  });

  test("isTelegramAllowed fail-closed: empty allowlist rejects everyone", () => {
    expect(isTelegramAllowed(42, { groupDirectories: {}, allowedUserIds: [] })).toBe(false);
    expect(isTelegramAllowed(42, { groupDirectories: {}, allowedUserIds: [42] })).toBe(true);
  });
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL — module/exports missing.

- [ ] **Step 3: Implement** — create `telegram.ts` by porting the v1 text path + applying the deltas. Export `telegramMessageToInbound` + `isTelegramAllowed` as pure functions (the getUpdates loop calls them) so they are unit-testable.

- [ ] **Step 4: Run to verify it passes** → PASS

- [ ] **Step 5: Commit**

```bash
git add src/commands/telegram.ts src/commands/telegram.test.ts
git commit -m "Telegram gateway: getUpdates → broker inbound (v1 text); offset persistence = gap recovery"
```

---

## Task 6: source-aware egress router (`start.ts`)

**Files:**
- Modify: `src/commands/start.ts` (the `onReply`/`onProgress` callbacks + wire the telegram gateway/egress)
- Test: covered by Task 8's integration pass + a focused router unit test here.

**Reference:** the branch's `onReply` uses a `bySource = { discord: () => brokerReply(...), telegram: () => brokerTelegramReply(...) }; bySource[metaSource(meta)]()` dispatch.

- [ ] **Step 1: Write the failing test** — extract the routing decision into a pure helper for testability:

```typescript
// New tiny pure function in start.ts (exported) or a helper module:
//   export function egressTarget(source: MessageSource): "discord" | "telegram"
import { egressTarget } from "./start-egress";
test("egressTarget routes by source", () => {
  expect(egressTarget("telegram")).toBe("telegram");
  expect(egressTarget("discord")).toBe("discord");
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Implement** — in `start.ts onReply`:
  - `supervisor.markActivity(sessionKey)` FIRST (both platforms — #1).
  - Look up the row's source: `const source = metaSource(getRow(inboxDb, /*seq*/)?.meta ...)` — OR thread `source` through the `onReply` callback args (cleaner: add `source` to the reply callback payload from ipc.ts, defaulting via metaSource). Recommended: add `source` to the `onReply`/`onProgress` payload in ipc.ts (read from the row's meta) so start.ts doesn't re-query.
  - `if (source === "telegram") { await brokerTelegramReply(sessionKey, chatId, text, replyTo, files); } else { /* existing discord path: clearBrokerStatus, brokerReply, stopTyping, clearChatRedirect — UNCHANGED */ }`.
  - `onProgress`: same source split; `markActivity` for both.
  - `logMessage(inboxDb, { source, direction:"out", ... })` after a successful reply (mirror the inbound log).
  - Wire the telegram gateway start (behind `settings.telegram.token && settings.telegram.useBrokerSessions`) + its offset persistence.

- [ ] **Step 4: Run to verify it passes** + full suite

Run: `bun test src` → Expected: `0 fail`.

- [ ] **Step 5: Commit**

```bash
git add src/commands/start.ts src/commands/start-egress.ts src/broker/ipc.ts
git commit -m "Broker: source-aware egress router (telegram vs discord); markActivity both; out-log"
```

---

## Task 7: Config (`telegram.groupDirectories` + `useBrokerSessions`)

**Files:**
- Modify: `src/config.ts` (the `TelegramConfig` type + defaults + the `telegram:` parse block ~line 345)
- Test: `src/config.test.ts`

- [ ] **Step 1: Write the failing test**

```typescript
test("telegram config parses groupDirectories + useBrokerSessions", async () => {
  // write a settings.json with telegram.groupDirectories + useBrokerSessions, reloadSettings()
  const cfg = getSettings().telegram;
  expect(cfg.groupDirectories).toEqual({ "-100": "/p/proj" });
  expect(cfg.useBrokerSessions).toBe(true);
});
```

- [ ] **Step 2: Run to verify it fails** → FAIL.

- [ ] **Step 3: Implement** — extend `TelegramConfig` with `groupDirectories?: Record<string,string>` + `useBrokerSessions?: boolean`; default `groupDirectories: {}`, `useBrokerSessions: false`; parse them in the `telegram:` block (mirror discord's `channelDirectories`/`useBrokerSessions`). Extend the #26 allowlist-cache-clear hot-reload to also fire when `telegram.allowedUserIds` changes.

- [ ] **Step 4: Run to verify it passes** → PASS, then `bun test src` → `0 fail`.

- [ ] **Step 5: Commit**

```bash
git add src/config.ts src/config.test.ts
git commit -m "Config: telegram.groupDirectories + useBrokerSessions (mirrors discord)"
```

---

## Task 8: ultracode comprehensive test + adversarial review pass

After Tasks 1–7 land and `bun test src` is green, run an ultracode Workflow:

- [ ] **Step 1:** Adversarial review (parallel lenses): does the Telegram path inherit each hardening (boot-drain re-drives a stranded TG message? idle-reap safe? truthful ack? workflow-completion routes to telegram source? prune/one-shot-replay source-agnostic?). Verify each finding against the code.
- [ ] **Step 2:** Test-gap finder: per component, list missing test cases (offset resume after restart; DM 互通 → daemon-cwd lane; allowlist fail-closed in both gateway + egress; source defaulting on legacy rows; out-log on reply). Write the confirmed gaps.
- [ ] **Step 3:** Triage confirmed findings, fix inline, re-run `bun test src`.

- [ ] **Step 4: Live validation** (manual): fresh bot token in ONE group; verify same-brain (a Discord-mapped cwd's lane answers a TG message in the same brain), DM 互通, and restart gap replay (send while daemon down → comes back → answered).

- [ ] **Step 5: Merge** — only after live validation: `git checkout main && git merge --ff-only feat/telegram-reapply` (or PR), deploy, flip.

---

## Notes for the implementer

- The lane/inbox/supervisor are platform-agnostic by design — do NOT add `if discord` branches in the core; keep platform logic in `telegram.ts`/`telegram-egress.ts`/`discord.ts` and the `start.ts` router.
- Telegram has NO threads in v1 — `onCreateThread` is Discord-only; the thread redirect (#2), typing indicator, and system-message-reply fallback stay Discord-only by construction (gated on source).
- Telegram chat ids can be negative (groups) and large — keep them as strings in `chat_id` (the inbox already uses string chat_id).
