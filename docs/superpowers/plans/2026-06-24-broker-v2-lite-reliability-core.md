# Broker v2-lite Reliability Core — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make broker lanes self-report and self-recover off ONE ground-truth signal — the Claude Code session transcript's write-activity — so a wedged lane becomes visible + recovered instead of a silent mute, and an actively-working long job is never falsely reaped.

**Architecture:** ONE signal (transcript `.jsonl` last-write age) at two thresholds drives both mechanisms in the supervisor's existing `sweepOnce()` loop: **5 min** stale + an unanswered inbox row ⇒ reply-SLA breach (post a symbol status + recycle, fresh-vs-resume); **4 h** stale ⇒ idle-reap. The inbox (owned by `ipc.ts`) is reached through one injected `oldestUnansweredAt(sessionKey)` provider; transcript mtime through an injectable `transcriptMtimeMs(cwd, uuid)` probe (same seam pattern as the existing `claudeSessionExists`); status posting through a new injected `onStatus(sessionKey, text)` egress callback. No new tmux scraping in the hot path — `capture-pane` runs once, only on an SLA breach.

**Tech Stack:** Bun + TypeScript (runs `.ts` directly, no build), `bun:sqlite`, `bun test`, tmux, AF_UNIX IPC.

## Global Constraints

- **TDD mandatory** — red → green; the full suite (`bun test`) must stay green (~1373+ tests). One behavior per test.
- **Simplicity over protection; one mechanism per failure class** — this plan ADDS reply-SLA as the catch-all for "connected-but-can't-reply"; it does NOT retire conn-count/heartbeat (that is a later step, behind evidence).
- **Stay on the flat subscription** — no `claude -p`, no OTEL collector. Transcript mtime is the no-infra signal.
- **Injected seams for tests** — never stat a real file / run real tmux / read a real inbox inside a unit test; inject fakes (mirror the existing `spawn`, `now`, `claudeSessionExists` options).
- **Symbol status is language-neutral** — ⏳ starting/working · 🔄 restarting · ⚠️ stuck · 💤 reaped · ⛔ spawn-failed. Broker-generated status text is symbols, not prose.
- **Encoder gotcha** — the lane's on-disk transcript dir is `cwd.replace(/[^a-zA-Z0-9]/g, "-")` (the `claudeSessionExists` encoder), NOT `projectSlugFromCwd`'s narrower `[\\/:]`. The lane's session id is `entry.freshSessionId ?? sessionUuidFor(entry.sessionKey)`.

## Scope

This plan is the **reliability core (Plan A)**: roadmap steps 2–4 minus the stateful answer-back. It delivers a shippable, testable improvement on its own (visible failures + SLA recycle + Q5 fix).

**In scope:** transcript-activity signal; idle-reap re-key (Q5) + enable at 4 h; reply-SLA detection → symbol status + recycle (fresh-vs-resume); **prompt VISIBILITY** (on an SLA breach the detected prompt text is posted to the user); cadence-belt prompt line; the start.ts wiring + status UX (edit-in-place + debounce).

**Deferred to Plan B (follow-up, see end):** the full **(ii) send-keys answer-back** — capturing the user's next reply and piping it into the tmux pane is a stateful, cross-module inbound-interception subsystem. Plan A already makes a novel prompt VISIBLE; B adds the round-trip. Deferring matches the "ship core → measure → enhance" discipline. Out of scope entirely: (iii) live output stream, OpenAI brain, retiring the trio (roadmap step 5).

## File Structure

| File | Responsibility | Change |
|---|---|---|
| `src/broker/inbox.ts` | inbox DB queries | ADD `unansweredSince`, `latestChatFor` |
| `src/broker/sessions.ts` | lane supervisor, sweep, tmux | ADD `transcriptPathFor`/`transcriptMtimeMs`, `tmuxCapturePane`/`tmuxSendKeys`, `hasInteractiveSelector`; new options `oldestUnansweredAt`/`transcriptMtimeMs`/`onStatus`/`replySlaMs`; idle-reap re-key + SLA branch in `sweepOnce`; cadence line in `noTtyPrompt` |
| `src/commands/start.ts` | daemon wiring | wire the 3 new supervisor providers; `idleReapMinutes` default → 240 |
| `src/commands/discord.ts` | Discord egress | ADD `brokerStatus` (edit-in-place + debounce status poster) |
| `*.test.ts` | tests | one new test block per task |

---

### Task 1: `unansweredSince` inbox query

**Files:**
- Modify: `src/broker/inbox.ts` (add export near `replayFor` ~line 327)
- Test: `src/broker/inbox.test.ts`

**Interfaces:**
- Produces: `unansweredSince(db: Database, sessionKey: string): { seq: number; createdAt: number } | null` — the OLDEST `pending`/`delivered` row for the session, or null if fully answered. (An SLA breach measures the oldest still-open row.)

- [ ] **Step 1: Write the failing test**

```ts
// src/broker/inbox.test.ts — add inside the existing describe
import { unansweredSince } from "./inbox";

test("unansweredSince returns the oldest open row, null when all answered", () => {
  const db = openInbox(":memory:");
  expect(unansweredSince(db, "s:a")).toBeNull();
  const a = recordInbound(db, { sessionKey: "s:a", discordMsgId: "m1", chatId: "c1", threadId: null, content: "x", meta: metaFor("s:a", "m1") });
  recordInbound(db, { sessionKey: "s:a", discordMsgId: "m2", chatId: "c1", threadId: null, content: "y", meta: metaFor("s:a", "m2") });
  const got = unansweredSince(db, "s:a");
  expect(got?.seq).toBe(a.seq); // oldest
  expect(typeof got?.createdAt).toBe("number");
  markAnsweredThrough(db, "s:a", got!.seq + 1); // answer both
  expect(unansweredSince(db, "s:a")).toBeNull();
  db.close();
});
```
(`metaFor` helper: if `inbox.test.ts` lacks one, add `const metaFor = (sk: string, id: string): InboxMeta => ({ chat_id: "c1", message_id: id, user: "", user_id: "", ts: new Date().toISOString(), cwd: "/tmp/p" });`)

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/broker/inbox.test.ts -t "unansweredSince"`
Expected: FAIL — `unansweredSince is not a function` (or import error).

- [ ] **Step 3: Write minimal implementation**

```ts
// src/broker/inbox.ts — add after replayFor
/** Oldest still-open (pending/delivered) row for a session, or null if all answered.
 *  The reply-SLA measures the age of this row. Index idx_inbox_replay covers it. */
export function unansweredSince(
  db: Database,
  sessionKey: string,
): { seq: number; createdAt: number } | null {
  const r = db
    .query(
      `SELECT seq, created_at FROM inbox
       WHERE session_key = ? AND state IN ('pending','delivered')
       ORDER BY seq ASC LIMIT 1`,
    )
    .get(sessionKey) as { seq: number; created_at: number } | null;
  return r ? { seq: r.seq, createdAt: r.created_at } : null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/broker/inbox.test.ts -t "unansweredSince"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/broker/inbox.ts src/broker/inbox.test.ts
git commit -m "feat(inbox): unansweredSince — oldest open row for the reply-SLA"
```

---

### Task 2: `latestChatFor` inbox query

**Files:**
- Modify: `src/broker/inbox.ts`
- Test: `src/broker/inbox.test.ts`

**Interfaces:**
- Produces: `latestChatFor(db: Database, sessionKey: string): string | null` — the `chat_id` of the most-recent row for the session (so the status endpoint can target the channel given only a sessionKey). Null if the session has no rows.

- [ ] **Step 1: Write the failing test**

```ts
import { latestChatFor } from "./inbox";

test("latestChatFor returns the most-recent chat_id for a session", () => {
  const db = openInbox(":memory:");
  expect(latestChatFor(db, "s:b")).toBeNull();
  recordInbound(db, { sessionKey: "s:b", discordMsgId: "m1", chatId: "chan-OLD", threadId: null, content: "x", meta: metaFor("s:b", "m1") });
  recordInbound(db, { sessionKey: "s:b", discordMsgId: "m2", chatId: "chan-NEW", threadId: null, content: "y", meta: metaFor("s:b", "m2") });
  expect(latestChatFor(db, "s:b")).toBe("chan-NEW");
  db.close();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/broker/inbox.test.ts -t "latestChatFor"`
Expected: FAIL — not a function.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/broker/inbox.ts
/** Most-recent chat_id for a session (status endpoint targets the channel by
 *  sessionKey; the column is the durable source — neither ipc maps nor the
 *  supervisor registry hold a chat_id). */
export function latestChatFor(db: Database, sessionKey: string): string | null {
  const r = db
    .query(`SELECT chat_id FROM inbox WHERE session_key = ? ORDER BY seq DESC LIMIT 1`)
    .get(sessionKey) as { chat_id: string } | null;
  return r ? r.chat_id : null;
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/broker/inbox.test.ts -t "latestChatFor"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/broker/inbox.ts src/broker/inbox.test.ts
git commit -m "feat(inbox): latestChatFor — resolve a session's channel for status posts"
```

---

### Task 3: transcript path + mtime helper

**Files:**
- Modify: `src/broker/sessions.ts` (next to `claudeSessionExists` ~line 1338)
- Test: `src/broker/sessions.test.ts`

**Interfaces:**
- Produces:
  - `transcriptPathFor(cwd: string, uuid: string, home?: string): string` — the `~/.claude/projects/<enc>/<uuid>.jsonl` path using the broker's encoder `[^a-zA-Z0-9]→-`.
  - `transcriptMtimeMs(cwd: string, uuid: string, home?: string): number | null` — the file's mtime in epoch-ms, or null if it doesn't exist.
- Refactor `claudeSessionExists` to reuse `transcriptPathFor` (DRY the encoder).

- [ ] **Step 1: Write the failing test**

```ts
// src/broker/sessions.test.ts
import { transcriptPathFor, transcriptMtimeMs } from "./sessions";
import { mkdtempSync, writeFileSync, utimesSync } from "node:fs";

test("transcriptPathFor uses the [^a-zA-Z0-9]→- encoder; transcriptMtimeMs reads mtime or null", () => {
  const home = mkdtempSync(join(tmpdir(), "hermes-tx-"));
  const cwd = "/Users/x/Projects/my-repo";
  const uuid = "abc123";
  const p = transcriptPathFor(cwd, uuid, home);
  expect(p).toBe(join(home, ".claude", "projects", "-Users-x-Projects-my-repo", "abc123.jsonl"));
  expect(transcriptMtimeMs(cwd, uuid, home)).toBeNull(); // no file yet
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, "{}\n");
  const t = Math.floor(Date.UTC(2026, 0, 1) / 1000);
  utimesSync(p, t, t);
  expect(transcriptMtimeMs(cwd, uuid, home)).toBe(t * 1000);
});
```
(Add imports `mkdirSync`, `dirname` if absent.)

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/broker/sessions.test.ts -t "transcriptPathFor"`
Expected: FAIL — not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/broker/sessions.ts — add near claudeSessionExists; add `statSync` to the node:fs import
export function transcriptPathFor(cwd: string, uuid: string, home = process.env.HOME ?? homedir()): string {
  const enc = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return join(home, ".claude", "projects", enc, `${uuid}.jsonl`);
}

export function transcriptMtimeMs(cwd: string, uuid: string, home = process.env.HOME ?? homedir()): number | null {
  try {
    return statSync(transcriptPathFor(cwd, uuid, home)).mtimeMs;
  } catch {
    return null; // no transcript yet (brand-new session) or unreadable
  }
}

// refactor claudeSessionExists to reuse it:
export function claudeSessionExists(cwd: string, uuid: string): boolean {
  return existsSync(transcriptPathFor(cwd, uuid));
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/broker/sessions.test.ts -t "transcriptPathFor"`
Expected: PASS. Also run `bun test src/broker/sessions.test.ts` to confirm the `claudeSessionExists` refactor broke nothing.

- [ ] **Step 5: Commit**

```bash
git add src/broker/sessions.ts src/broker/sessions.test.ts
git commit -m "feat(broker): transcriptPathFor/transcriptMtimeMs — the v2-lite activity signal"
```

---

### Task 4: interactive-selector detector + tmux capture/send helpers

**Files:**
- Modify: `src/broker/sessions.ts` (next to `tmuxHasSession`/`tmuxKillSession` ~line 553)
- Test: `src/broker/sessions.test.ts`

**Interfaces:**
- Produces:
  - `hasInteractiveSelector(paneText: string): boolean` — true if the tmux pane tail looks like a blocking interactive prompt.
  - internal `tmuxCapturePane(tmuxName): string` and `tmuxSendKeys(tmuxName, keys)` — funnel through the existing injectable `tmux()`/`spawn` seam.

- [ ] **Step 1: Write the failing test**

```ts
import { hasInteractiveSelector } from "./sessions";

test("hasInteractiveSelector matches known blocking prompts, not normal output", () => {
  expect(hasInteractiveSelector("❯ 1. Yes\n  2. Not now\nEnter to confirm · Esc to cancel")).toBe(true);
  expect(hasInteractiveSelector("Do you trust the files in this folder? (y/n)")).toBe(true);
  expect(hasInteractiveSelector("Press Enter to continue")).toBe(true);
  expect(hasInteractiveSelector("Reading file, recalled 1 memory\n⏺ done")).toBe(false);
  expect(hasInteractiveSelector("")).toBe(false);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/broker/sessions.test.ts -t "hasInteractiveSelector"`
Expected: FAIL — not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/broker/sessions.ts
const SELECTOR_SIGNATURES: RegExp[] = [
  /❯\s*\d+\./,                         // numbered selector cursor
  /Enter to confirm\s*·\s*Esc to cancel/i,
  /\(y\/n\)/i,
  /Press Enter to continue/i,
  /\b1\.\s+Yes\b.*\b2\.\s+(No|Not now)\b/is,
];

/** A correctly-configured lane never legitimately sits at an interactive TUI
 *  prompt (real questions use the reply tool; AskUserQuestion is disallowed), so
 *  any match is harness noise (upsell / trust-folder / login) worth surfacing. */
export function hasInteractiveSelector(paneText: string): boolean {
  return SELECTOR_SIGNATURES.some((re) => re.test(paneText));
}

// near tmuxHasSession/tmuxKillSession (inside createSessionSupervisor, using `tmux()`):
function tmuxCapturePane(tmuxName: string): string {
  // -p print to stdout; tail is enough to spot a blocking prompt. tui:"default"
  // keeps this scrape-safe (fullscreen/alt-screen would hide it).
  return tmux(["capture-pane", "-p", "-t", tmuxName]).stdout;
}

function tmuxSendKeys(tmuxName: string, keys: string): void {
  tmux(["send-keys", "-t", tmuxName, keys, "Enter"]);
}
```
(`tmuxSendKeys` is unused by Plan A — it's the Plan B seam; keep it `// eslint-disable` or reference it in a Plan B stub. If the linter rejects unused, defer `tmuxSendKeys` to Plan B.)

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/broker/sessions.test.ts -t "hasInteractiveSelector"`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/broker/sessions.ts src/broker/sessions.test.ts
git commit -m "feat(broker): hasInteractiveSelector + capture-pane helper for the SLA trip"
```

---

### Task 5: idle-reap re-keyed to transcript-activity (Q5)

**Files:**
- Modify: `src/broker/sessions.ts` — `SessionSupervisorOptions` (~line 215), resolution (~line 428), idle-reap branch in `sweepOnce` (~line 1136)
- Test: `src/broker/sessions.test.ts`

**Interfaces:**
- Consumes: `transcriptMtimeMs` (Task 3).
- Produces: new option `transcriptMtimeMs?: (cwd: string, uuid: string) => number | null` (default = the real Task-3 fn). Idle-reap reaps only when BOTH `lastActivityAt` AND the transcript mtime are older than `idleReapMs` — so a silently-working long job (transcript still being written) is never reaped.

- [ ] **Step 1: Write the failing test**

```ts
test("idle-reap does NOT reap a lane whose transcript is still being written (Q5 long-job)", async () => {
  let clock = 5_000_000;
  let txMtime = clock; // transcript fresh
  const { sup, live } = makeSup({
    now: () => clock,
    idleReapMs: 1000,
    sweepIntervalMs: 0,
    transcriptMtimeMs: () => txMtime,
  });
  await sup.ensureSession("workspace:longjob", "/tmp/p");
  sup.markPong("workspace:longjob");
  const tmuxName = sup.get("workspace:longjob")?.tmuxName ?? "";

  // No user activity for well past idleReapMs, but the transcript keeps advancing.
  clock += 5000;
  txMtime = clock; // job wrote the transcript just now
  await sup.sweep();
  expect(sup.get("workspace:longjob")?.state).toBe("live"); // NOT reaped
  expect(live.has(tmuxName)).toBe(true);

  // Now the job truly stops: transcript goes stale too → reap proceeds.
  clock += 5000; // txMtime stays at the old value → stale
  await sup.sweep();
  expect(sup.get("workspace:longjob")).toBeUndefined();
  await sup.shutdown();
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/broker/sessions.test.ts -t "Q5 long-job"`
Expected: FAIL — `transcriptMtimeMs` not an accepted option / lane reaped while transcript fresh.

- [ ] **Step 3: Write minimal implementation**

```ts
// SessionSupervisorOptions — add:
  /** Injectable transcript-mtime probe (epoch-ms or null). Default = real statSync
   *  of the lane's .jsonl. Idle-reap + reply-SLA treat a freshly-written transcript
   *  as "actively working" so a silent long job is neither reaped nor SLA-recycled. */
  transcriptMtimeMs?: (cwd: string, uuid: string) => number | null;

// resolution (~line 428):
  const transcriptMtimeFn = opts.transcriptMtimeMs ?? transcriptMtimeMs;

// helper to get a lane's current transcript mtime:
  function laneTranscriptMtime(entry: SessionEntry): number | null {
    return transcriptMtimeFn(entry.cwd, entry.freshSessionId ?? sessionUuidFor(entry.sessionKey));
  }

// idle-reap branch — replace the condition + the inner re-check:
  if (idleReapMs > 0 && entry.state === "live") {
    const tx = laneTranscriptMtime(entry);
    const idleSince = Math.max(entry.lastActivityAt, tx ?? 0);
    if (now() - idleSince > idleReapMs) {
      const reapKey = entry.sessionKey;
      void enqueueLane(reapKey, async () => {
        const e = registry.get(reapKey);
        if (!e || e.state !== "live") return;
        const txr = laneTranscriptMtime(e);
        if (now() - Math.max(e.lastActivityAt, txr ?? 0) <= idleReapMs) return;
        const idleMin = Math.round((now() - Math.max(e.lastActivityAt, txr ?? 0)) / 60_000);
        log(`sweep: reaping idle lane ${reapKey} (idle ${idleMin}m) — tmux killed, will cold-start on next message`);
        if (tmuxHasSession(e.tmuxName)) tmuxKillSession(e.tmuxName);
        registry.delete(reapKey);
        await persist();
      });
      continue;
    }
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/broker/sessions.test.ts -t "Q5 long-job"` then `bun test src/broker/sessions.test.ts` (the existing idle-reap egress-defer test must still pass — `lastActivityAt` is still honored via the `max`).
Expected: PASS, suite green.

- [ ] **Step 5: Commit**

```bash
git add src/broker/sessions.ts src/broker/sessions.test.ts
git commit -m "fix(broker): idle-reap keys off transcript-activity too (don't reap a working long job)"
```

---

### Task 6: reply-SLA branch in the sweep (detect → status → recycle)

**Files:**
- Modify: `src/broker/sessions.ts` — `SessionSupervisorOptions`, resolution, `sweepOnce` live-lane block (~line 1150)
- Test: `src/broker/sessions.test.ts`

**Interfaces:**
- Consumes: `laneTranscriptMtime` (Task 5), `tmuxCapturePane`/`hasInteractiveSelector` (Task 4), `recycleSession`.
- Produces: new options
  - `replySlaMs?: number` (default 300_000 = 5 min; 0 disables),
  - `oldestUnansweredAt?: (sessionKey: string) => number | null` (epoch-ms of the oldest open inbox row, or null),
  - `onStatus?: (sessionKey: string, text: string) => void` (post a symbol status to the lane's channel).
- Behaviour: in a `live` lane, if `oldestUnansweredAt` is older than `replySlaMs` AND the transcript is stale > `replySlaMs`, capture the pane once: if a selector is present, `onStatus(⚠️ + prompt tail)`; else `onStatus(🔄)`; then `recycleSession(...)` (fresh-vs-resume is already handled by the breaker/`lastFailureKind` path). Ordered AFTER the conn/pong wedge checks (those are faster) and gated on `now() > suspendGraceUntil`.

- [ ] **Step 1: Write the failing test**

```ts
test("reply-SLA: unanswered + transcript stale past N → status + recycle; fresh transcript → no trip", async () => {
  let clock = 9_000_000;
  let txMtime = clock;
  let unanswered: number | null = null;
  const statuses: Array<{ sk: string; text: string }> = [];
  const { sup, calls } = makeSup({
    now: () => clock,
    sweepIntervalMs: 0,
    replySlaMs: 300_000,
    staleLanePongMs: 90_000,
    suspendGraceMs: 30_000,
    transcriptMtimeMs: () => txMtime,
    oldestUnansweredAt: () => unanswered,
    onStatus: (sk, text) => statuses.push({ sk, text }),
  });
  await sup.ensureSession("workspace:sla", "/tmp/p");
  sup.markPong("workspace:sla");
  await sup.sweep(); // baseline
  const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

  // A message arrives and the lane keeps working (transcript fresh) → NO trip
  unanswered = clock;            // owes a reply since now
  clock += 400_000;              // > 5 min later
  txMtime = clock;               // but transcript was just written
  await sup.sweep();
  expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);
  expect(statuses).toHaveLength(0);

  // Now it wedges: transcript goes silent past N while still owing a reply → trip
  clock += 400_000;              // txMtime now ~400s stale, unanswered ~800s old
  await sup.sweep();
  expect(statuses[0]?.sk).toBe("workspace:sla");
  expect(statuses[0]?.text.startsWith("🔄")).toBe(true); // no selector in fake pane
  expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
  await sup.shutdown();
});
```
(The fake `makeSpawn` returns `""` for `capture-pane` → no selector → 🔄 path. Add a `capture-pane` case to `makeSpawn` returning a configurable string if you want to exercise the ⚠️ path in a second test.)

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/broker/sessions.test.ts -t "reply-SLA"`
Expected: FAIL — options unknown / no status / no recycle.

- [ ] **Step 3: Write minimal implementation**

```ts
// SessionSupervisorOptions — add:
  /** Reply-SLA: a live lane that owes a reply (oldest open inbox row older than
   *  this) AND whose transcript has been silent this long is wedged — post a
   *  status + recycle. Default 5 min; 0 disables. */
  replySlaMs?: number;
  /** Epoch-ms of the oldest open inbox row for a session, or null. Injected from
   *  ipc's inbox (unansweredSince). The supervisor is otherwise DB-free. */
  oldestUnansweredAt?: (sessionKey: string) => number | null;
  /** Post a language-neutral symbol status to the lane's channel (egress). */
  onStatus?: (sessionKey: string, text: string) => void;

// resolution:
  const replySlaMs = opts.replySlaMs ?? 300_000;
  const oldestUnansweredAt = opts.oldestUnansweredAt;
  const onStatus = opts.onStatus;

// in sweepOnce, inside `if (entry.state === "live") { ... }`, AFTER the pong-age
// wedge `else if`, add a SEPARATE check (not part of the else-chain — a wedge
// recycle already handles those; this catches connected+ponging-but-mute):
        if (
          replySlaMs > 0 &&
          oldestUnansweredAt &&
          now() > suspendGraceUntil &&
          alive &&
          entry.connected !== false // a dropped socket is conn-count's job
        ) {
          const owedAt = oldestUnansweredAt(entry.sessionKey);
          const tx = laneTranscriptMtime(entry);
          const txStale = tx === null ? Infinity : now() - tx;
          if (owedAt !== null && now() - owedAt > replySlaMs && txStale > replySlaMs) {
            const pane = tmuxCapturePane(entry.tmuxName);
            const owedS = Math.round((now() - owedAt) / 1000);
            if (hasInteractiveSelector(pane)) {
              const tail = pane.split("\n").filter((l) => l.trim()).slice(-4).join(" ").slice(0, 300);
              onStatus?.(entry.sessionKey, `⚠️ ${tail}`);
              log(`sweep: lane ${entry.sessionKey} SLA breach at an interactive prompt (owed ${owedS}s); surfacing + recycling`);
            } else {
              onStatus?.(entry.sessionKey, "🔄");
              log(`sweep: lane ${entry.sessionKey} reply-SLA breach (owed ${owedS}s, transcript silent ${Math.round(txStale / 1000)}s); recycling`);
            }
            pending.push(recycleSession(entry.sessionKey, "reply-SLA breach (sweep)").catch(() => undefined));
          }
        }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/broker/sessions.test.ts -t "reply-SLA"` then full `bun test src/broker/sessions.test.ts`.
Expected: PASS, suite green.

- [ ] **Step 5: Commit**

```bash
git add src/broker/sessions.ts src/broker/sessions.test.ts
git commit -m "feat(broker): reply-SLA — recycle a connected-but-mute lane off transcript silence"
```

---

### Task 7: cadence-belt line in the lane system prompt

**Files:**
- Modify: `src/broker/sessions.ts` — `noTtyPrompt` (~line 621)
- Test: `src/broker/sessions.test.ts` (extend the spawn-argv assertion test ~line 133)

**Interfaces:** none (string change). The belt makes a cooperating agent keep its transcript/egress fresh during a long turn so the SLA never false-trips.

- [ ] **Step 1: Write the failing test**

```ts
// extend the existing "ensureSession spawns ... argv" test (or add a focused one)
test("lane prompt carries the reply-SLA cadence belt", async () => {
  const { sup, calls } = makeSup();
  await sup.ensureSession("workspace:cad", "/tmp/projA");
  const joined = (calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
  expect(joined).toContain("every ~4 min");
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/broker/sessions.test.ts -t "cadence belt"`
Expected: FAIL — substring absent.

- [ ] **Step 3: Write minimal implementation**

```ts
// append to the noTtyPrompt concatenation (before the closing `;`):
      "LIVENESS: a watchdog recycles a lane that produces nothing for ~5 min while it still owes the user a reply. " +
      "If a turn will run long, emit a `progress` (or a short ack `reply`) at least every ~4 min so the watchdog sees you working and never restarts a healthy long task. ";
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/broker/sessions.test.ts -t "cadence belt"` then full file.
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/broker/sessions.ts src/broker/sessions.test.ts
git commit -m "feat(broker): cadence-belt line so a long turn keeps the SLA clock alive"
```

---

### Task 8: status egress + daemon wiring

**Files:**
- Modify: `src/commands/discord.ts` — add `brokerStatus` (edit-in-place + debounce)
- Modify: `src/commands/start.ts` — wire `oldestUnansweredAt`, `onStatus`, default `idleReapMinutes` → 240
- Test: `src/commands/discord.test.ts` (or a focused new test for the debounce/edit-in-place logic)

**Interfaces:**
- Consumes: `unansweredSince`, `latestChatFor` (Tasks 1–2); `sendMessage`/edit/delete primitives in `discord.ts`.
- Produces: `brokerStatus(sessionKey, text)` egress that posts ONE edit-in-place status per channel, debounced ~2.5 s, deleted when the next real reply lands. Wired as `onStatus`; `oldestUnansweredAt` wired as `(sk) => unansweredSince(inboxDb, sk)?.createdAt ?? null`.

> The edit-in-place + debounce is the testable unit — extract it as a pure-ish `makeStatusPoster({ post, edit, del, now, debounceMs })` returning `{ status(chatId, text), clearFor(chatId) }`, so it can be tested without Discord. `brokerStatus` is the thin production binding.

- [ ] **Step 1: Write the failing test**

```ts
// src/commands/discord.test.ts (new focused block)
import { makeStatusPoster } from "./discord";

test("status poster debounces, edits in place, and clears on reply", async () => {
  let clock = 0;
  const posts: string[] = []; const edits: string[] = []; const dels: string[] = [];
  const poster = makeStatusPoster({
    now: () => clock,
    debounceMs: 2500,
    post: async (_chat, text) => { posts.push(text); return "msg-1"; },
    edit: async (_chat, _id, text) => { edits.push(text); },
    del: async (_chat, _id) => { dels.push("d"); },
  });

  await poster.status("chanA", "⏳"); // within debounce → not posted yet
  expect(posts).toHaveLength(0);
  clock += 3000;
  await poster.status("chanA", "⏳"); // debounce elapsed → first post
  expect(posts).toEqual(["⏳"]);
  await poster.status("chanA", "🔄"); // same channel → edit in place, no new post
  expect(posts).toHaveLength(1);
  expect(edits).toEqual(["🔄"]);
  await poster.clearFor("chanA");     // real reply landed → delete the status
  expect(dels).toEqual(["d"]);
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test src/commands/discord.test.ts -t "status poster"`
Expected: FAIL — `makeStatusPoster` not exported.

- [ ] **Step 3: Write minimal implementation**

```ts
// src/commands/discord.ts
export function makeStatusPoster(io: {
  now: () => number;
  debounceMs: number;
  post: (chatId: string, text: string) => Promise<string>;     // returns messageId
  edit: (chatId: string, msgId: string, text: string) => Promise<void>;
  del: (chatId: string, msgId: string) => Promise<void>;
}): {
  status: (chatId: string, text: string) => Promise<void>;
  clearFor: (chatId: string) => Promise<void>;
} {
  const firstSeen = new Map<string, number>(); // chatId → when the breach started
  const msgId = new Map<string, string>();      // chatId → live status message id
  return {
    async status(chatId, text) {
      const seen = firstSeen.get(chatId);
      if (seen === undefined) { firstSeen.set(chatId, io.now()); return; } // debounce start
      if (io.now() - seen < io.debounceMs) return;                          // still debouncing
      const live = msgId.get(chatId);
      if (live) { await io.edit(chatId, live, text); return; }              // edit in place
      msgId.set(chatId, await io.post(chatId, text));                       // first post
    },
    async clearFor(chatId) {
      const live = msgId.get(chatId);
      if (live) await io.del(chatId, live);
      msgId.delete(chatId); firstSeen.delete(chatId);
    },
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test src/commands/discord.test.ts -t "status poster"`
Expected: PASS.

- [ ] **Step 5: Wire into the daemon (no new test; covered by the unit + manual verify)**

```ts
// src/commands/start.ts — supervisor options: change the idle-reap default to 4h
      idleReapMs: (currentSettings.discord.idleReapMinutes ?? 240) * 60_000, // was ?? 0

// after inboxDb + the status poster are constructed, wire the two providers:
      oldestUnansweredAt: (sk) => unansweredSince(inboxDb, sk)?.createdAt ?? null,
      onStatus: (sk, text) => {
        const chatId = latestChatFor(inboxDb, sk);
        if (chatId) void statusPoster.status(chatId, text).catch(() => {});
      },
// and clear the status when a final reply lands — in the onReply wiring (~line 931),
// when final===true: void statusPoster.clearFor(chatId).catch(() => {});
```

- [ ] **Step 6: Commit**

```bash
git add src/commands/discord.ts src/commands/discord.test.ts src/commands/start.ts
git commit -m "feat(broker): symbol status endpoint (edit-in-place, debounced) + SLA wiring + 4h idle-reap"
```

---

### Task 9: full-suite gate + deploy

- [ ] **Step 1:** `bun test` — entire suite green (~1373+).
- [ ] **Step 2:** Manual verify per `superpowers:verification-before-completion`: deploy with `launchctl kickstart -k gui/501/com.benjaminwong.claude-hermes`; in a scratch channel, confirm a fresh lane boots, then (a) idle a working long task and confirm it is NOT reaped, (b) measure a cold-start `--resume` latency on the largest lane and bump `discord.connectTimeoutSeconds` if it approaches 120 s (Q3 verification item).
- [ ] **Step 3:** Commit any threshold tune.

---

## Phase B (follow-up plan, NOT in this plan): full (ii) send-keys answer-back

When Plan A is shipped + validated, a second plan adds the round-trip:
- Per-lane `relayPending` state set when an SLA breach detects a selector (instead of recycling): post the prompt, mark the lane "awaiting a human answer".
- Intercept that lane's NEXT inbound in ipc's delivery path: instead of normal delivery, `tmuxSendKeys(tmuxName, answer)` (the Task-4 seam) and clear `relayPending`.
- Re-arm: if the transcript resumes, done; if still stale at the next SLA, recycle. Bound the relay wait so a never-answered prompt still recycles.
This is stateful + cross-module (ipc ↔ supervisor), hence its own spec → plan.

---

## Self-Review

- **Spec coverage:** §3 one-signal-two-thresholds → Tasks 3,5,6. §4 reply-SLA → Task 6 (+ Task 1 inbox, Task 4 capture/detect, Task 7 belt). §5 idle-reap 4h + Q5 → Tasks 5,8. §6 (i) symbol status edit-in-place/debounce → Tasks 2,8. §7 (ii) → prompt VISIBILITY in Task 6; full answer-back deferred to Phase B (documented). §8 keep conn-count/fleet → untouched (verified: Task 6 is a separate check, not replacing them). §9 step 1 done; steps 2–4 = Tasks 5,8 / 8 / 6; step 5 out of scope. §12 verification items → Task 9.
- **Placeholder scan:** none — every code step has real code; `tmuxSendKeys` is the only intentionally-unused symbol (flagged, Plan B).
- **Type consistency:** `transcriptMtimeMs(cwd, uuid)` signature identical in Tasks 3/5/6; `oldestUnansweredAt`/`onStatus`/`replySlaMs` option names identical in Task 6 def + Task 8 wiring; `unansweredSince` returns `{seq, createdAt}` consumed as `.createdAt` in Task 8.
