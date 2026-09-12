import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  hidSampleFrom,
  insertHidSample,
  openPresence,
  parseHidIdleNs,
  snapshotInbound,
  snapshotOutbound,
  watermark,
} from "./collect";

function presence() {
  return openPresence(join(mkdtempSync(join(tmpdir(), "presence-")), "presence.db"));
}

/** A stand-in for the live inbox.db: same two tables, same column names. */
function fakeInbox() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE inbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL,
      discord_msg_id TEXT NOT NULL UNIQUE, chat_id TEXT NOT NULL, thread_id TEXT,
      content TEXT NOT NULL, meta_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL, delivered_at INTEGER, answered_at INTEGER, observed_at INTEGER
    );
    CREATE TABLE message_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, chat_id TEXT NOT NULL,
      session_key TEXT NOT NULL, direction TEXT NOT NULL, content TEXT NOT NULL, ts INTEGER NOT NULL
    );
  `);
  return db;
}

describe("parseHidIdleNs", () => {
  test("pulls the value out of real ioreg output", () => {
    const out = `    | | |   "HIDIdleTime" = 18825881713583\n`;
    expect(parseHidIdleNs(out)).toBe(18825881713583);
  });

  test("takes the MINIMUM when several devices report — any input counts", () => {
    const out = `"HIDIdleTime" = 900000000000\n"HIDIdleTime" = 5000000000\n`;
    expect(parseHidIdleNs(out)).toBe(5000000000);
  });

  test("undefined when the key is absent — unknown, not idle-forever", () => {
    expect(parseHidIdleNs("")).toBeUndefined();
    expect(parseHidIdleNs("IOHIDSystem, registered, busy 0")).toBeUndefined();
  });
});

describe("hidSampleFrom", () => {
  test("converts ns to ms and derives last_input_at", () => {
    const s = hidSampleFrom(`"HIDIdleTime" = 60000000000`, "air", 1_000_000);
    expect(s).toEqual({ host: "air", ts: 1_000_000, idleMs: 60_000, lastInputAt: 940_000 });
  });

  test("no sample at all when ioreg says nothing", () => {
    expect(hidSampleFrom("nope", "air", 1)).toBeUndefined();
  });
});

describe("snapshots", () => {
  test("copy inbox rows without their content, and stay incremental", () => {
    const p = presence();
    const inbox = fakeInbox();
    const insert = inbox.query(
      `INSERT INTO inbox (session_key, discord_msg_id, chat_id, thread_id, content, meta_json, created_at)
       VALUES ('s', ?, 'c1', 't1', ?, ?, ?)`
    );
    insert.run("m1", "hello there", JSON.stringify({ user: "drfalcon5514" }), 1000);
    insert.run("m2", "second", JSON.stringify({ user: "someone" }), 2000);

    expect(snapshotInbound(p, inbox, "air")).toBe(2);
    const rows = p.query("SELECT * FROM inbound_snapshot ORDER BY seq").all() as Array<
      Record<string, unknown>
    >;
    expect(rows.map((r) => r.user)).toEqual(["drfalcon5514", "someone"]);
    expect(rows.map((r) => r.chars)).toEqual([11, 6]);
    // content is deliberately absent from the schema
    expect(Object.keys(rows[0] as object)).not.toContain("content");

    // second pass copies nothing; a new row copies only itself
    expect(snapshotInbound(p, inbox, "air")).toBe(0);
    insert.run("m3", "third", JSON.stringify({ user: "drfalcon5514" }), 3000);
    expect(snapshotInbound(p, inbox, "air")).toBe(1);
    expect(watermark(p, "inbound_snapshot", "air")).toBe(3);
  });

  test("malformed meta_json stores a null user instead of throwing", () => {
    const p = presence();
    const inbox = fakeInbox();
    inbox
      .query(
        `INSERT INTO inbox (session_key, discord_msg_id, chat_id, content, meta_json, created_at)
         VALUES ('s','m1','c1','hi','{not json',1000)`
      )
      .run();
    expect(snapshotInbound(p, inbox, "air")).toBe(1);
    expect(p.query("SELECT user FROM inbound_snapshot").get()).toEqual({ user: null });
  });

  test("outbound takes direction='out' only", () => {
    const p = presence();
    const inbox = fakeInbox();
    const insert = inbox.query(
      "INSERT INTO message_log (source, chat_id, session_key, direction, content, ts) VALUES ('discord','c1','s',?,?,?)"
    );
    insert.run("out", "a nudge", 1000);
    insert.run("in", "his reply", 2000);
    insert.run("out", "another", 3000);

    expect(snapshotOutbound(p, inbox, "air")).toBe(2);
    expect(p.query("SELECT ts FROM outbound_snapshot ORDER BY ts").all()).toEqual([
      { ts: 1000 },
      { ts: 3000 },
    ]);
  });

  test("per-host primary keys keep three machines' dbs mergeable", () => {
    const p = presence();
    const inbox = fakeInbox();
    inbox
      .query(
        `INSERT INTO inbox (session_key, discord_msg_id, chat_id, content, meta_json, created_at)
         VALUES ('s','m1','c1','hi','{}',1000)`
      )
      .run();
    expect(snapshotInbound(p, inbox, "air")).toBe(1);
    expect(snapshotInbound(p, inbox, "mini")).toBe(1);
    expect(p.query("SELECT count(*) AS n FROM inbound_snapshot").get()).toEqual({ n: 2 });
  });
});

describe("hid_samples", () => {
  test("a window query answers 'was anyone at the keyboard near T'", () => {
    const p = presence();
    const T = 10_000_000;
    insertHidSample(p, { host: "air", ts: T, idleMs: 6 * 60_000, lastInputAt: T - 6 * 60_000 });
    insertHidSample(p, { host: "mini", ts: T, idleMs: 40 * 60_000, lastInputAt: T - 40 * 60_000 });

    const within = (ms: number) =>
      (p.query("SELECT count(*) AS n FROM hid_samples WHERE last_input_at >= ?").get(T - ms) as { n: number })
        .n;
    expect(within(15 * 60_000)).toBe(1); // the Air only
    expect(within(60 * 60_000)).toBe(2);
  });
});
