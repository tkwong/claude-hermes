# Broker Phase C (iii) — opt-in transcript activity feed — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use `- [ ]`.

**Goal:** For a channel the user explicitly opts in (`discord.streamChannels`), show a live "what's claude doing" line — `⏳ Bash`, `⏳ Read sessions.ts` — by tailing the lane's Claude Code transcript and surfacing the current tool, edit-in-place. OFF by default (no noise), no OTEL, no new Discord surface.

**Architecture:** A `setTimeout`-poll watcher (the codebase's established pattern — `watchWorkflow`; there is NO `fs.watch` anywhere) tails the lane's transcript `.jsonl` (located via `transcriptPathFor(cwd, freshSessionId ?? sessionUuidFor(sessionKey))`), extracts the last assistant `tool_use` name, and posts an edit-in-place status via a DEDICATED `makeStatusPoster` instance (its own message — kept separate from the supervisor's wedge/SLA `statusPoster` and the lane's `progress`-tool status). Armed on turn-start (`onInbound`, which already carries `{sessionKey, chatId}`), stopped + cleared on the final reply, registered in `streamWatchers: Map<chatId, Watcher>` and torn down in `brokerShutdown`.

**Tech Stack:** Bun + TypeScript, `bun test`, Discord REST (reused via `makeStatusPoster`).

## Global Constraints
- **TDD mandatory** — red→green; full suite (`bun test`, currently 1385) stays green.
- **Off by default** — empty `streamChannels` = feature dormant; ZERO behaviour change for every existing channel.
- **No fs.watch** — use a self-rescheduling `setTimeout` poll with a `stop()` handle (mirror `src/commands/workflow-progress.ts`); `.unref?.()` the timer.
- **Tail by byte offset** — transcript lines can be hundreds of KB; read only the last ~64 KB each tick, never parse the whole file.
- **Separate status message** — the feed gets its OWN `makeStatusPoster`; it must not edit/clear the supervisor's symbol status or the lane's `progress` status (three writers share a channel — keep the feed's message id map distinct).
- **De-dup** — only post when the extracted activity string CHANGES (mirror `watchWorkflow`'s lastDone guard).
- **Injected seams** — `extractLastToolActivity` testable with a temp file; `watchTranscriptActivity` testable with injected `readActivity`/`postActivity`/`now`.

## File Structure
| File | Change |
|---|---|
| `src/broker/transcript-activity.ts` | NEW — `extractLastToolActivity(path, home?)` + `watchTranscriptActivity(opts)` |
| `src/broker/transcript-activity.test.ts` | NEW — tests for both |
| `src/config.ts` | ADD `streamChannels?: string[]` (interface + parser + default literal) |
| `src/commands/start.ts` | feed `statusPoster` + `streamWatchers` Map; arm in `onInbound`, stop+clear in `onReply(final)`, teardown in `brokerShutdown` |

---

### Task 1: `extractLastToolActivity`

**Files:** Create `src/broker/transcript-activity.ts`; Test `src/broker/transcript-activity.test.ts`

**Interfaces:** Produces `extractLastToolActivity(transcriptPath: string): string | null` — reads the tail of the `.jsonl`, finds the most recent assistant `tool_use`, returns a short label like `"Bash"`, `"Read sessions.ts"`, `"reply"` (mcp prefix stripped, file_path basenamed), or `null` if none / unreadable.

- [ ] **Step 1: Write the failing test**

```ts
import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractLastToolActivity } from "./transcript-activity";

function tx(lines: object[]): string {
  const p = join(mkdtempSync(join(tmpdir(), "hermes-ta-")), "t.jsonl");
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

test("extractLastToolActivity returns the last tool_use label, basename for files, stripped mcp prefix", () => {
  expect(extractLastToolActivity("/no/such/file.jsonl")).toBeNull();
  const bash = tx([{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "ls", description: "list" } }] } }]);
  expect(extractLastToolActivity(bash)).toBe("Bash");
  const read = tx([{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Read", input: { file_path: "/Users/x/Projects/p/src/sessions.ts" } }] } }]);
  expect(extractLastToolActivity(read)).toBe("Read sessions.ts");
  const mcp = tx([{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "mcp__hermes-shim__reply", input: { text: "ok" } }] } }]);
  expect(extractLastToolActivity(mcp)).toBe("reply");
  const noTool = tx([{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }]);
  expect(extractLastToolActivity(noTool)).toBeNull();
});
```

- [ ] **Step 2: Run** `bun test src/broker/transcript-activity.test.ts -t "extractLastToolActivity"` — fails (module absent).
- [ ] **Step 3: Implement**

```ts
// src/broker/transcript-activity.ts
import { openSync, fstatSync, readSync, closeSync } from "node:fs";
import { basename } from "node:path";

const TAIL_BYTES = 64 * 1024;

/** Read the last ~64KB of a (possibly huge-lined) file as text, or null. */
function readTail(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const len = size - start;
    if (len <= 0) return "";
    const buf = Buffer.allocUnsafe(len);
    readSync(fd, buf, 0, len, start);
    return buf.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Most-recent assistant tool_use as a short label, or null. */
export function extractLastToolActivity(transcriptPath: string): string | null {
  const tail = readTail(transcriptPath);
  if (!tail) return null;
  // Walk lines newest→oldest; the first complete assistant line with a tool_use wins.
  const lines = tail.split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    let e: { type?: string; message?: { content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }> } };
    try { e = JSON.parse(lines[i]); } catch { continue; } // a partial first line (tail cut mid-line) — skip
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    const tu = e.message!.content!.filter((b) => b?.type === "tool_use").at(-1);
    if (!tu?.name) continue;
    const name = tu.name.replace(/^mcp__[^_]+(?:_[^_]+)*__/, ""); // strip mcp__<server>__
    const fp = tu.input?.file_path;
    if (typeof fp === "string" && fp) return `${name} ${basename(fp)}`;
    return name;
  }
  return null;
}
```

- [ ] **Step 4: Run** the test — passes.
- [ ] **Step 5: Commit** `feat(broker): extractLastToolActivity — read a lane's current tool from its transcript tail`

---

### Task 2: `watchTranscriptActivity`

**Files:** Modify `src/broker/transcript-activity.ts`; Test `src/broker/transcript-activity.test.ts`

**Interfaces:** Produces:
```ts
export interface ActivityWatcher { stop: () => void; }
export function watchTranscriptActivity(opts: {
  readActivity: () => string | null;            // injected (prod: () => extractLastToolActivity(path))
  postActivity: (text: string) => void;          // injected (prod: statusPoster.status(chatId, "⏳ "+text))
  pollMs?: number;                                // default 3000
  now?: () => number;                             // unused now; reserved
}): ActivityWatcher;
```
Polls `readActivity` every `pollMs`; when the value is non-null AND changed since last post, calls `postActivity`. `stop()` cancels the timer.

- [ ] **Step 1: Write the failing test** (injected reader + spy poster + manual ticks via a tiny pollMs and real setTimeout)

```ts
import { watchTranscriptActivity } from "./transcript-activity";

test("watchTranscriptActivity posts only on change, stops cleanly", async () => {
  const posts: string[] = [];
  let activity: string | null = "Bash";
  const w = watchTranscriptActivity({
    readActivity: () => activity,
    postActivity: (t) => posts.push(t),
    pollMs: 5,
  });
  await new Promise((r) => setTimeout(r, 20));   // a few ticks, same value → ONE post
  expect(posts).toEqual(["Bash"]);
  activity = "Read x.ts";
  await new Promise((r) => setTimeout(r, 20));   // changed → another post
  expect(posts).toEqual(["Bash", "Read x.ts"]);
  activity = null;                                // null → no post, keeps last
  await new Promise((r) => setTimeout(r, 20));
  expect(posts).toEqual(["Bash", "Read x.ts"]);
  w.stop();
  const n = posts.length;
  activity = "Edit y.ts";
  await new Promise((r) => setTimeout(r, 20));    // stopped → no further posts
  expect(posts.length).toBe(n);
});
```

- [ ] **Step 2: Run** `bun test src/broker/transcript-activity.test.ts -t "watchTranscriptActivity"` — fails.
- [ ] **Step 3: Implement** (append to `transcript-activity.ts`)

```ts
export interface ActivityWatcher { stop: () => void; }

export function watchTranscriptActivity(opts: {
  readActivity: () => string | null;
  postActivity: (text: string) => void;
  pollMs?: number;
  now?: () => number;
}): ActivityWatcher {
  const pollMs = opts.pollMs ?? 3000;
  let stopped = false;
  let last: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  function tick(): void {
    if (stopped) return;
    try {
      const a = opts.readActivity();
      if (a && a !== last) { last = a; opts.postActivity(a); }
    } catch { /* a transient read/parse error must not kill the watcher */ }
    timer = setTimeout(tick, pollMs);
    timer.unref?.();
  }
  timer = setTimeout(tick, pollMs);
  timer.unref?.();
  return {
    stop() { stopped = true; if (timer) { clearTimeout(timer); timer = null; } },
  };
}
```

- [ ] **Step 4: Run** the test — passes; run the whole file.
- [ ] **Step 5: Commit** `feat(broker): watchTranscriptActivity — poll the transcript tail + post tool changes`

---

### Task 3: `streamChannels` config

**Files:** Modify `src/config.ts`; Test `src/config.test.ts` (if present)

**Interfaces:** `streamChannels?: string[]` on `DiscordConfig` — opt-in channel ids for the activity feed; default `[]` (off).

- [ ] **Step 1:** If `src/config.test.ts` exists, add a case asserting `streamChannels` parses an array and defaults to `[]`. Run it (red).
- [ ] **Step 2: Implement** — three edits mirroring `listenChannels`:
  - Interface (`config.ts:86` block): `streamChannels?: string[]; // Channel IDs that get the opt-in live activity feed (⏳ <tool>)`
  - Default literal (`config.ts:57`): add `streamChannels: []`.
  - Parser (`config.ts:359` block): `streamChannels: Array.isArray(raw.discord?.streamChannels) ? raw.discord.streamChannels.map(String) : [],`
- [ ] **Step 3: Run** the config test (or `bun test src/config.test.ts`) — green.
- [ ] **Step 4: Commit** `feat(config): discord.streamChannels — opt-in activity-feed channels (default off)`

---

### Task 4: wire the feed in start.ts

**Files:** Modify `src/commands/start.ts`

**Interfaces:** Consumes Tasks 1-3 + `makeStatusPoster`, `transcriptPathFor`, `sessionUuidFor`, `resolveChannelCwd`/`knownThreads`/`threadKey`/`workspaceKey`. No unit test (daemon wiring; covered by Tasks 1-2 + deploy verify).

- [ ] **Step 1:** Build a DEDICATED feed poster (own message, separate from `statusPoster`):
```ts
    const feedPoster = makeStatusPoster({
      now: () => Date.now(), debounceMs: 0, // feed is already throttled by the poll cadence
      post: (chatId, text) => statusTransport.postMessage(chatId, text).then((r) => r.id),
      edit: (chatId, msgId, text) => statusTransport.patchMessage(chatId, msgId, text),
      del: (chatId, msgId) => statusTransport.deleteMessage(chatId, msgId),
    });
    const streamWatchers = new Map<string, import("../broker/transcript-activity").ActivityWatcher>();
    const streamSet = new Set(currentSettings.discord.streamChannels ?? []);
    function streamKeyFor(chatId: string): string | null {
      const parent = knownThreads.get(chatId)?.parentId ?? chatId;
      return streamSet.has(parent) || streamSet.has(chatId) ? parent : null;
    }
```
- [ ] **Step 2:** ARM in `onInbound` (add `sessionKey` to the destructure):
```ts
      onInbound: ({ sessionKey, chatId }) => {
        clearBrokerStatus(chatId);
        void statusPoster.clearFor(chatId).catch(() => {});
        startTyping(chatId);
        // Opt-in activity feed: arm a transcript-tail watcher for this turn.
        if (streamKeyFor(chatId) && !streamWatchers.has(chatId)) {
          const entry = supervisor.get(sessionKey);
          if (entry) {
            const uuid = entry.freshSessionId ?? sessionUuidFor(sessionKey);
            const path = transcriptPathFor(entry.cwd, uuid);
            streamWatchers.set(chatId, watchTranscriptActivity({
              readActivity: () => extractLastToolActivity(path),
              postActivity: (t) => void feedPoster.status(chatId, `⏳ ${t}`).catch(() => {}),
            }));
          }
        }
      },
```
- [ ] **Step 3:** STOP + clear on the final reply (in `onReply`, inside `if (final)`):
```ts
          streamWatchers.get(chatId)?.stop();
          streamWatchers.delete(chatId);
          void feedPoster.clearFor(chatId).catch(() => {});
```
- [ ] **Step 4:** Teardown in `brokerShutdown`:
```ts
      for (const w of streamWatchers.values()) w.stop();
      streamWatchers.clear();
```
- [ ] **Step 5:** Imports: `makeStatusPoster` (already imported), `watchTranscriptActivity` + `extractLastToolActivity` from `../broker/transcript-activity`, `transcriptPathFor` + `sessionUuidFor` from `../broker/sessions` (confirm export). Type-check `bunx tsc --noEmit`.
- [ ] **Step 6: Commit** `feat(broker): wire the opt-in transcript activity feed (arm on inbound, clear on final reply)`

---

### Task 5: full-suite gate + review + deploy
- [ ] **Step 1:** `bun test` — whole suite green (≥1385 + new).
- [ ] **Step 2:** Final whole-branch review of the Phase C range; fix Critical/Important.
- [ ] **Step 3:** Deploy = Benjamin's call (present, don't auto-kickstart).

## Self-Review
- **Off by default:** empty `streamChannels` → `streamKeyFor` returns null → no watcher armed → zero behaviour change. ✓
- **Separate message:** the feed uses its own `feedPoster` (distinct message-id map) — never touches the supervisor `statusPoster` or `brokerStatusMsg`. ✓
- **No fs.watch / huge-line safety:** `setTimeout` poll + tail-by-byte-offset (64KB). ✓
- **Teardown:** stop on final reply + on shutdown — no orphan watcher / stranded message (feedPoster.clearFor deletes it). ✓
- **Type consistency:** `ActivityWatcher.stop()`, `watchTranscriptActivity(opts)`, `extractLastToolActivity(path)` identical across Tasks 1/2/4.
