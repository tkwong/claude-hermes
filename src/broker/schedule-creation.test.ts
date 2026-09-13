import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInbox } from "./inbox";
import {
  createSchedule,
  cancelSchedule,
  listSchedules,
  advanceSchedule,
  pruneExpiredSchedules,
  MAX_SCHEDULES_PER_SESSION,
} from "./schedules";

const input = {
  sessionKey: "lane-a",
  chatId: "chat",
  source: "discord" as const,
  cwd: "/tmp/test",
  spec: "every:60",
  prompt: "check",
  creationKey: "request-123:monitor",
};

test("creation identity survives lost ACK, database reopen, advancement and cancellation", () => {
  const dir = mkdtempSync(join(tmpdir(), "schedule-creation-"));
  let db = openInbox(join(dir, "inbox.db"));
  try {
    const first = createSchedule(db, input, 1000);
    advanceSchedule(db, first.id, first.nextFireAt, 62000);
    db.close();
    db = openInbox(join(dir, "inbox.db"));
    expect(createSchedule(db, input, 999000)).toEqual(first);
    expect(listSchedules(db, input.sessionKey)).toHaveLength(1);
    cancelSchedule(db, input.sessionKey, first.id);
    expect(createSchedule(db, input, 999000)).toEqual(first);
    expect(listSchedules(db, input.sessionKey)).toHaveLength(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("expiry and owner-scoped cancellation preserve receipts across independent connections", () => {
  const dir = mkdtempSync(join(tmpdir(), "schedule-connections-"));
  const path = join(dir, "inbox.db");
  const db = openInbox(path);
  const other = openInbox(path);
  try {
    const expiring = { ...input, expiresAt: 70000 };
    const first = createSchedule(db, expiring, 1000);
    expect(createSchedule(other, expiring, 2000)).toEqual(first);
    const laneB = createSchedule(other, { ...expiring, sessionKey: "lane-b" }, 1000);
    expect(cancelSchedule(other, "lane-b", first.id)).toBe(false);
    expect(listSchedules(db, input.sessionKey)).toHaveLength(1);
    expect(cancelSchedule(db, input.sessionKey, first.id)).toBe(true);
    expect(createSchedule(other, expiring, 3000)).toEqual(first);
    expect(listSchedules(other, input.sessionKey)).toHaveLength(0);
    expect(listSchedules(db, "lane-b")).toEqual([laneB]);
    expect(pruneExpiredSchedules(other, 70001)).toBe(1);
    expect(createSchedule(db, { ...expiring, sessionKey: "lane-b" }, 80000)).toEqual(laneB);
    expect(listSchedules(db, "lane-b")).toHaveLength(0);
    const recreated = createSchedule(db, { ...input, creationKey: "new-duty" }, 80000);
    expect(recreated.id).not.toBe(first.id);
    expect(recreated.id).not.toBe(laneB.id);
  } finally {
    other.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("receipt failure rolls back schedule insertion atomically", () => {
  const db = openInbox(":memory:");
  try {
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON schedule_creations BEGIN SELECT RAISE(ABORT, 'simulated receipt failure'); END"
    );
    expect(() => createSchedule(db, input, 1000)).toThrow(/simulated/);
    expect(listSchedules(db, input.sessionKey)).toHaveLength(0);
    db.exec("DROP TRIGGER fail_receipt");
    const first = createSchedule(db, input, 1000);
    expect(createSchedule(db, input, 2000)).toEqual(first);
  } finally {
    db.close();
  }
});

test("additive migration preserves legacy schedules and does not invent identities", () => {
  const dir = mkdtempSync(join(tmpdir(), "schedule-migration-"));
  const path = join(dir, "inbox.db");
  let db = openInbox(path);
  try {
    const legacy = createSchedule(db, { ...input, creationKey: undefined }, 1000);
    db.exec("DROP TABLE schedule_creations"); // pre-v2 schema
    db.close();
    db = openInbox(path);
    expect(listSchedules(db, input.sessionKey)).toEqual([legacy]);
    const fresh = createSchedule(db, input, 2000);
    expect(fresh.id).not.toBe(legacy.id);
    expect(createSchedule(db, input, 3000)).toEqual(fresh);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("key reuse rejects changed payload, permits distinct keys and scopes to lane", () => {
  const db = openInbox(":memory:");
  try {
    const first = createSchedule(db, input, 1000);
    for (const change of [
      { prompt: "different" },
      { spec: "every:120" },
      { expiresAt: 90000 },
      { chatId: "other" },
      { cwd: "/tmp/other" },
      { source: "telegram" as const },
    ]) {
      expect(() => createSchedule(db, { ...input, ...change }, 1000)).toThrow(/creation key.*payload/i);
    }
    expect(createSchedule(db, { ...input, creationKey: "intentional-second" }, 1000).id).not.toBe(first.id);
    expect(createSchedule(db, { ...input, sessionKey: "lane-b" }, 1000).id).not.toBe(first.id);
  } finally {
    db.close();
  }
});

test("retries succeed at capacity; invalid explicit keys fail closed; legacy callers remain distinct", () => {
  const db = openInbox(":memory:");
  try {
    for (const creationKey of ["", " ", "x".repeat(257), null, 123]) {
      expect(() => createSchedule(db, { ...input, creationKey: creationKey as string })).toThrow(
        /creation key/i
      );
    }
    const first = createSchedule(db, input, 1000);
    for (let i = 1; i < MAX_SCHEDULES_PER_SESSION; i++)
      createSchedule(db, { ...input, creationKey: undefined }, 1000);
    expect(createSchedule(db, input, 9000)).toEqual(first);
    expect(listSchedules(db, input.sessionKey)).toHaveLength(MAX_SCHEDULES_PER_SESSION);
  } finally {
    db.close();
  }
});
