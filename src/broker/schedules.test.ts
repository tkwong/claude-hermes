/**
 * Persistent schedules (spec 2026-07-20) — store + parse + fire logic.
 *
 * A schedule set inside a lane (/loop, ScheduleWakeup) dies with the process;
 * these tests pin the broker-owned replacement: durable rows in the inbox DB,
 * fired by injecting a synthetic inbound with a DETERMINISTIC message_id
 * (`sched:<id>:<slot>`) so the inbox UNIQUE de-dup makes double-fire impossible
 * even across daemon restarts racing the same slot.
 */

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openInbox, recordInbound, type InboxMeta } from "./inbox";
import {
  MAX_SCHEDULES_PER_SESSION,
  MIN_EVERY_SECONDS,
  SCHED_MSG_PREFIX,
  advanceSchedule,
  cancelSchedule,
  countEnabledSchedules,
  createSchedule,
  dueSchedules,
  fireDueSchedules,
  firstFireAt,
  listSchedules,
  nextFireAfter,
  parseScheduleSpec,
  pruneExpiredSchedules,
  scheduleFrame,
  type ScheduleRow,
} from "./schedules";

const HOUR = 3600_000;

function baseRow(overrides: Partial<Parameters<typeof createSchedule>[1]> = {}) {
  return {
    sessionKey: "lane-A",
    chatId: "chan-A",
    source: "discord" as const,
    cwd: "/tmp/projA",
    spec: "every:3600",
    prompt: "check MONITORING.md and report",
    ...overrides,
  };
}

describe("parseScheduleSpec", () => {
  test("parses the interval form every:<seconds>", () => {
    expect(parseScheduleSpec("every:3600")).toEqual({ kind: "every", seconds: 3600 });
    expect(parseScheduleSpec(`every:${MIN_EVERY_SECONDS}`)).toEqual({
      kind: "every",
      seconds: MIN_EVERY_SECONDS,
    });
  });

  test("parses the daily form daily:HH:MM (single-digit hour tolerated)", () => {
    expect(parseScheduleSpec("daily:09:05")).toEqual({ kind: "daily", hour: 9, minute: 5 });
    expect(parseScheduleSpec("daily:23:59")).toEqual({ kind: "daily", hour: 23, minute: 59 });
    expect(parseScheduleSpec("daily:9:05")).toEqual({ kind: "daily", hour: 9, minute: 5 });
  });

  test("rejects everything else (fail-closed, no cron in v1)", () => {
    for (const bad of [
      "",
      "hourly",
      "every:",
      "every:abc",
      "every:0",
      "every:-5",
      "every:3600.5",
      `every:${MIN_EVERY_SECONDS - 1}`, // below the injection-spam floor
      "daily:24:00",
      "daily:12:60",
      "daily:12",
      "cron:0 9 * * *",
      "every:3600 extra",
    ]) {
      expect(parseScheduleSpec(bad)).toBeNull();
    }
  });
});

describe("fire-time computation (no drift, single catch-up)", () => {
  test("every: first fire is one interval after creation", () => {
    const now = 1_000_000;
    expect(firstFireAt({ kind: "every", seconds: 3600 }, now)).toBe(now + HOUR);
  });

  test("every: advance anchors on the SCHEDULED slot, not the actual fire time", () => {
    const slot = 1_000_000;
    // Fired 25s late (sweep cadence jitter) — next slot is grid-aligned.
    expect(nextFireAfter({ kind: "every", seconds: 3600 }, slot, slot + 25_000)).toBe(slot + HOUR);
  });

  test("every: many missed slots collapse to the FIRST future slot (no burst)", () => {
    const slot = 1_000_000;
    const now = slot + 10 * HOUR + 5_000; // daemon was down ~10h
    const next = nextFireAfter({ kind: "every", seconds: 3600 }, slot, now);
    expect(next).toBe(slot + 11 * HOUR); // grid-aligned, strictly future
    expect(next).toBeGreaterThan(now);
  });

  test("daily: first fire is today's HH:MM when still ahead, else tomorrow's", () => {
    const spec = { kind: "daily", hour: 9, minute: 0 } as const;
    const today8 = new Date(2026, 6, 20, 8, 0, 0, 0).getTime(); // host-local 08:00
    const today9 = new Date(2026, 6, 20, 9, 0, 0, 0).getTime();
    const tomorrow9 = new Date(2026, 6, 21, 9, 0, 0, 0).getTime();
    expect(firstFireAt(spec, today8)).toBe(today9);
    expect(firstFireAt(spec, today9 + 1)).toBe(tomorrow9);
  });

  test("daily: advance after a fire lands strictly in the future", () => {
    const spec = { kind: "daily", hour: 9, minute: 0 } as const;
    const slot = new Date(2026, 6, 20, 9, 0, 0, 0).getTime();
    const next = nextFireAfter(spec, slot, slot + 40_000); // fired 40s late
    expect(next).toBe(new Date(2026, 6, 21, 9, 0, 0, 0).getTime());
  });
});

describe("schedules store", () => {
  let db: Database;
  const NOW = 1_752_900_000_000;

  beforeEach(() => {
    db = openInbox(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  test("createSchedule inserts a row with a computed next_fire_at", () => {
    const row = createSchedule(db, baseRow(), NOW);
    expect(row.id).toBeGreaterThan(0);
    expect(row.sessionKey).toBe("lane-A");
    expect(row.chatId).toBe("chan-A");
    expect(row.cwd).toBe("/tmp/projA");
    expect(row.source).toBe("discord");
    expect(row.enabled).toBe(true);
    expect(row.nextFireAt).toBe(NOW + HOUR);
    expect(row.lastFiredAt).toBeNull();
    expect(row.expiresAt).toBeNull();
  });

  test("createSchedule stores expiresAt and throws on an invalid spec", () => {
    const row = createSchedule(db, baseRow({ expiresAt: NOW + 2 * HOUR }), NOW);
    expect(row.expiresAt).toBe(NOW + 2 * HOUR);
    expect(() => createSchedule(db, baseRow({ spec: "cron:nope" }), NOW)).toThrow(/spec/i);
  });

  test("listSchedules returns ONLY the caller's rows", () => {
    createSchedule(db, baseRow(), NOW);
    createSchedule(db, baseRow({ sessionKey: "lane-B", chatId: "chan-B" }), NOW);
    const mine = listSchedules(db, "lane-A");
    expect(mine.length).toBe(1);
    expect(mine[0]!.sessionKey).toBe("lane-A");
  });

  test("cancelSchedule is owner-scoped (fail-closed)", () => {
    const row = createSchedule(db, baseRow(), NOW);
    expect(cancelSchedule(db, "lane-B", row.id)).toBe(false); // not yours
    expect(listSchedules(db, "lane-A").length).toBe(1); // survived
    expect(cancelSchedule(db, "lane-A", row.id)).toBe(true);
    expect(listSchedules(db, "lane-A").length).toBe(0);
  });

  test("dueSchedules returns enabled, unexpired, past-due rows only", () => {
    const due = createSchedule(db, baseRow(), NOW);
    createSchedule(db, baseRow({ prompt: "future" }), NOW + 3 * HOUR); // next fire NOW+4h — not due
    const disabled = createSchedule(db, baseRow({ prompt: "disabled" }), NOW);
    db.run(`UPDATE schedules SET enabled = 0 WHERE id = ?`, [disabled.id]);
    const expired = createSchedule(db, baseRow({ prompt: "expired", expiresAt: NOW + HOUR }), NOW);
    void expired;
    const at = NOW + 2 * HOUR; // all next_fire_at values are past-due now
    const ids = dueSchedules(db, at).map((s) => s.id);
    expect(ids).toContain(due.id);
    expect(ids).not.toContain(disabled.id);
    expect(ids.length).toBe(1); // future + disabled + expired all excluded
  });

  test("pruneExpiredSchedules deletes only expired rows", () => {
    createSchedule(db, baseRow(), NOW);
    createSchedule(db, baseRow({ prompt: "old", expiresAt: NOW + HOUR }), NOW);
    expect(pruneExpiredSchedules(db, NOW + 2 * HOUR)).toBe(1);
    expect(listSchedules(db, "lane-A").length).toBe(1);
  });

  test("createSchedule caps rows per session (runaway-loop backstop)", () => {
    for (let i = 0; i < MAX_SCHEDULES_PER_SESSION; i++) {
      createSchedule(db, baseRow({ prompt: `duty ${i}` }), NOW);
    }
    expect(() => createSchedule(db, baseRow({ prompt: "one too many" }), NOW)).toThrow(/limit/i);
    // Another lane is unaffected by this lane's cap.
    expect(createSchedule(db, baseRow({ sessionKey: "lane-B" }), NOW).id).toBeGreaterThan(0);
  });

  test("countEnabledSchedules counts enabled rows across all lanes", () => {
    createSchedule(db, baseRow(), NOW);
    createSchedule(db, baseRow({ sessionKey: "lane-B" }), NOW);
    const off = createSchedule(db, baseRow({ prompt: "off" }), NOW);
    db.run(`UPDATE schedules SET enabled = 0 WHERE id = ?`, [off.id]);
    expect(countEnabledSchedules(db)).toBe(2);
  });
});

describe("fireDueSchedules", () => {
  let db: Database;
  const NOW = 1_752_900_000_000;

  /** sendInbound stub backed by the REAL inbox de-dup (recordInbound). */
  function realSendInbound(injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }>) {
    return async (sessionKey: string, content: string, meta: InboxMeta) => {
      injected.push({ sessionKey, content, meta });
      return recordInbound(db, {
        sessionKey,
        discordMsgId: meta.message_id,
        chatId: meta.chat_id,
        threadId: meta.thread_id ?? null,
        content,
        meta,
      });
    };
  }

  beforeEach(() => {
    db = openInbox(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  test("a due schedule injects exactly one inbound with the deterministic sched:<id>:<slot> id", async () => {
    const row = createSchedule(db, baseRow(), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    const logs: string[] = [];
    const at = NOW + HOUR + 5_000;
    const fired = await fireDueSchedules(db, realSendInbound(injected), at, (m) => logs.push(m));
    expect(fired).toBe(1);
    expect(injected.length).toBe(1);
    const inj = injected[0]!;
    expect(inj.sessionKey).toBe("lane-A");
    expect(inj.meta.message_id).toBe(`${SCHED_MSG_PREFIX}${row.id}:${NOW + HOUR}`);
    expect(inj.meta.chat_id).toBe("chan-A");
    expect(inj.meta.cwd).toBe("/tmp/projA");
    expect(inj.meta.source).toBe("discord");
    expect(inj.meta.raw).toBeUndefined(); // prompt-relay must never type this (#69)
    expect(inj.content).toContain(`[Scheduled task #${row.id} — every:3600]`);
    expect(inj.content).toContain("check MONITORING.md and report");
    expect(logs.join("\n")).toContain(`schedule ${row.id} fired for lane-A`);
  });

  test("advance stamps last_fired_at and moves next_fire_at onto the future grid", async () => {
    const row = createSchedule(db, baseRow(), NOW);
    const at = NOW + HOUR + 5_000;
    await fireDueSchedules(db, realSendInbound([]), at);
    const after = listSchedules(db, "lane-A")[0]!;
    expect(after.lastFiredAt).toBe(at);
    expect(after.nextFireAt).toBe(NOW + 2 * HOUR); // anchored on the slot, not `at`
    void row;
  });

  test("a second sweep at the same clock fires nothing (already advanced)", async () => {
    createSchedule(db, baseRow(), NOW);
    const at = NOW + HOUR + 5_000;
    expect(await fireDueSchedules(db, realSendInbound([]), at)).toBe(1);
    expect(await fireDueSchedules(db, realSendInbound([]), at)).toBe(0);
  });

  test("missed-while-down = ONE catch-up fire, then re-aligned to the schedule", async () => {
    const row = createSchedule(db, baseRow(), NOW);
    const at = NOW + 11 * HOUR; // daemon slept through ~10 slots
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    expect(await fireDueSchedules(db, realSendInbound(injected), at)).toBe(1); // single fire, no burst
    expect(injected.length).toBe(1);
    const after = listSchedules(db, "lane-A")[0]!;
    expect(after.nextFireAt).toBeGreaterThan(at);
    expect((after.nextFireAt - (NOW + HOUR)) % HOUR).toBe(0); // still grid-aligned
    void row;
  });

  test("restart race on the same slot cannot double-fire (inbox UNIQUE dedup)", async () => {
    const row = createSchedule(db, baseRow(), NOW);
    const at = NOW + HOUR + 5_000;
    await fireDueSchedules(db, realSendInbound([]), at);
    // Simulate a daemon that fired but CRASHED before advancing: rewind the row.
    db.run(`UPDATE schedules SET next_fire_at = ?, last_fired_at = NULL WHERE id = ?`, [
      NOW + HOUR,
      row.id,
    ]);
    await fireDueSchedules(db, realSendInbound([]), at);
    // The retry hit the UNIQUE key (inserted:false) — still exactly ONE inbox row…
    const count = db
      .query(`SELECT COUNT(*) AS n FROM inbox WHERE discord_msg_id = ?`)
      .get(`${SCHED_MSG_PREFIX}${row.id}:${NOW + HOUR}`) as { n: number };
    expect(count.n).toBe(1);
    // …and the schedule advanced anyway (a dedup'd slot is a fired slot).
    expect(listSchedules(db, "lane-A")[0]!.nextFireAt).toBe(NOW + 2 * HOUR);
  });

  test("a throwing sendInbound leaves the schedule un-advanced (retried next sweep)", async () => {
    createSchedule(db, baseRow(), NOW);
    const at = NOW + HOUR + 5_000;
    const boom = async () => {
      throw new Error("db down");
    };
    expect(await fireDueSchedules(db, boom, at)).toBe(0);
    expect(dueSchedules(db, at).length).toBe(1); // still due — will retry
  });

  test("disabled and expired schedules never fire; expired rows are pruned", async () => {
    const off = createSchedule(db, baseRow({ prompt: "off" }), NOW);
    db.run(`UPDATE schedules SET enabled = 0 WHERE id = ?`, [off.id]);
    createSchedule(db, baseRow({ prompt: "dead", expiresAt: NOW + HOUR }), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    expect(await fireDueSchedules(db, realSendInbound(injected), NOW + 3 * HOUR)).toBe(0);
    expect(injected.length).toBe(0);
    expect(listSchedules(db, "lane-A").map((s) => s.prompt)).toEqual(["off"]); // expired pruned
  });

  test("BOOT RE-ARM: schedules survive a daemon restart (file-backed reopen) and fire", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hermes-sched-test-"));
    const path = join(dir, "inbox.db");
    try {
      const db1 = openInbox(path);
      createSchedule(db1, baseRow(), NOW);
      db1.close(); // daemon dies

      const db2 = openInbox(path); // daemon reboots — no in-memory state carried over
      const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
      const send = async (sessionKey: string, content: string, meta: InboxMeta) => {
        injected.push({ sessionKey, content, meta });
        return recordInbound(db2, {
          sessionKey,
          discordMsgId: meta.message_id,
          chatId: meta.chat_id,
          threadId: meta.thread_id ?? null,
          content,
          meta,
        });
      };
      expect(await fireDueSchedules(db2, send, NOW + HOUR + 5_000)).toBe(1);
      expect(injected.length).toBe(1);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the injected frame tells the lane to close with ONE final reply", () => {
    const row: ScheduleRow = {
      id: 7,
      sessionKey: "lane-A",
      chatId: "chan-A",
      source: "discord",
      cwd: "/tmp/projA",
      spec: "daily:09:00",
      prompt: "morning digest",
      enabled: true,
      createdAt: NOW,
      lastFiredAt: null,
      nextFireAt: NOW,
      expiresAt: null,
    };
    const frame = scheduleFrame(row);
    expect(frame).toContain("[Scheduled task #7 — daily:09:00]");
    expect(frame).toContain("morning digest");
    expect(frame).toMatch(/final reply/i); // ghost-answer class: reply tool or it never lands
  });

  test("advanceSchedule is exercised through fire, but also works standalone", () => {
    const row = createSchedule(db, baseRow(), NOW);
    advanceSchedule(db, row.id, row.nextFireAt, NOW + HOUR + 1_000);
    const after = listSchedules(db, "lane-A")[0]!;
    expect(after.nextFireAt).toBe(NOW + 2 * HOUR);
    expect(after.lastFiredAt).toBe(NOW + HOUR + 1_000);
  });
});
