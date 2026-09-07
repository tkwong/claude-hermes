import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { droppedFrames, reconcileObserved, scanObservedFrames } from "./delivery-observed";
import { type InboxMeta, getRow, markDelivered, openInbox, recordInbound } from "./inbox";

const CWD = "/Users/tester/Projects/claude-hermes/runtime";

/** A real frame, in the shape the shim actually sends. */
function frame(at: string, text: string): string {
  return `[${at} UTC+8]\n[Discord from drfalcon5514]\nMessage: ${text}`;
}

/** The client logs the frame truncated to 80 chars — measured on the Air. */
function payloadOf(f: string): string {
  return f.slice(0, 80);
}

function row(debug: string, atIso: string, cwd: string = CWD): string {
  return JSON.stringify({ debug, timestamp: atIso, sessionId: "aab3db69", cwd });
}

function plant(files: Record<string, string[]>): string {
  const root = mkdtempSync(join(tmpdir(), "obs-"));
  const dir = join(root, CWD.replace(/[/.]/g, "-"), "mcp-logs-plugin-discord-discord");
  mkdirSync(dir, { recursive: true });
  for (const [name, lines] of Object.entries(files)) {
    writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
  }
  return root;
}

function meta(cwd = CWD): InboxMeta {
  return { chat_id: "c1", message_id: "m", user: "", user_id: "", ts: "t", cwd };
}

function seed(db: ReturnType<typeof openInbox>, id: string, content: string, cwd = CWD): number {
  const { seq } = recordInbound(db, {
    sessionKey: "sk",
    discordMsgId: id,
    chatId: "c1",
    threadId: null,
    content,
    meta: meta(cwd),
  });
  markDelivered(db, seq);
  return seq;
}

/** markDelivered stamps Date.now(); pin it so window tests are deterministic. */
function setDelivered(db: ReturnType<typeof openInbox>, seq: number, atMs: number): void {
  db.run(`UPDATE inbox SET delivered_at = ? WHERE seq = ?`, [atMs, seq]);
}

describe("observed_at column", () => {
  test("a fresh DB has it, and a row starts UNKNOWN rather than seen", () => {
    const db = openInbox(":memory:");
    const seq = seed(db, "m1", frame("2026-09-07 09:00:00", "hi"));
    expect(getRow(db, seq)?.observedAt).toBeNull();
    expect(getRow(db, seq)?.deliveredAt).not.toBeNull();
  });

  test("an inbox.db created BEFORE the column gains it on open", () => {
    // CREATE TABLE IF NOT EXISTS is a no-op against an existing table, so
    // without the ALTER the live DB would never get the column at all.
    const dir = mkdtempSync(join(tmpdir(), "oldinbox-"));
    const path = join(dir, "inbox.db");
    const old = openInbox(path);
    old.run(`ALTER TABLE inbox DROP COLUMN observed_at`);
    expect(
      (old.query(`PRAGMA table_info(inbox)`).all() as Array<{ name: string }>).some(
        (c) => c.name === "observed_at"
      )
    ).toBe(false);
    old.close();

    const reopened = openInbox(path);
    const seq = seed(reopened, "m1", frame("2026-09-07 09:00:00", "hi"));
    expect(getRow(reopened, seq)?.observedAt).toBeNull();
  });
});

describe("scanObservedFrames", () => {
  test("harvests the payloads and the window the logs can speak to", () => {
    const f = frame("2026-09-07 09:00:00", "做得啦");
    const root = plant({
      "a.jsonl": [
        row("Starting connection with timeout of 30000ms", "2026-09-07T00:55:00.000Z"),
        row(`notifications/claude/channel: ${payloadOf(f)}`, "2026-09-07T01:00:02.000Z"),
        row("Calling MCP tool: reply", "2026-09-07T01:00:40.000Z"),
      ],
    });
    const scan = scanObservedFrames(CWD, root);
    expect(scan?.payloads.size).toBe(1);
    expect(scan?.windowFromMs).toBe(Date.parse("2026-09-07T00:55:00.000Z"));
    expect(scan?.windowToMs).toBe(Date.parse("2026-09-07T01:00:40.000Z"));
  });

  test("the FIRST sighting wins when the same frame is logged twice", () => {
    const f = frame("2026-09-07 09:00:00", "做得啦");
    const p = payloadOf(f);
    const root = plant({
      "a.jsonl": [row(`notifications/claude/channel: ${p}`, "2026-09-07T01:00:02.000Z")],
      "b.jsonl": [row(`notifications/claude/channel: ${p}`, "2026-09-07T05:30:00.000Z")],
    });
    expect(scanObservedFrames(CWD, root)?.payloads.get(p)).toBe(Date.parse("2026-09-07T01:00:02.000Z"));
  });

  test("a lane that never connected on this machine testifies to NOTHING", () => {
    const root = mkdtempSync(join(tmpdir(), "obs-empty-"));
    expect(scanObservedFrames(CWD, root)).toBeNull();
  });

  test("garbage never escapes as a throw", () => {
    const f = frame("2026-09-07 09:00:00", "ok");
    const root = plant({
      "a.jsonl": ["not json", "{", ""],
      "b.jsonl": [row(`notifications/claude/channel: ${payloadOf(f)}`, "2026-09-07T01:00:02.000Z")],
    });
    expect(scanObservedFrames(CWD, root)?.payloads.size).toBe(1);
  });

  test("another cwd's frames are not this lane's evidence", () => {
    const f = frame("2026-09-07 09:00:00", "ok");
    const root = plant({
      "a.jsonl": [row(`notifications/claude/channel: ${payloadOf(f)}`, "2026-09-07T01:00:02.000Z", "/other")],
    });
    expect(scanObservedFrames(CWD, root)?.payloads.size).toBe(0);
  });
});

describe("reconcileObserved", () => {
  test("stamps the time the model saw it — not the time we handed it over", () => {
    const db = openInbox(":memory:");
    const f = frame("2026-09-07 09:00:00", "4bc 同5 都做得啦。 等乜呀");
    const seq = seed(db, "m1", f);
    const root = plant({
      "a.jsonl": [row(`notifications/claude/channel: ${payloadOf(f)}`, "2026-09-07T01:00:02.000Z")],
    });

    expect(reconcileObserved(db, CWD, root)).toEqual({ scanned: 1, observed: 1 });
    expect(getRow(db, seq)?.observedAt).toBe(Date.parse("2026-09-07T01:00:02.000Z"));
  });

  test("a frame the client discarded stays UNOBSERVED — this is the 2026-09-06 mute", () => {
    const db = openInbox(":memory:");
    const seen = frame("2026-09-06 07:00:00", "earlier message that got through");
    const muted = frame("2026-09-06 07:41:15", "乜事？");
    seed(db, "m1", seen);
    const mutedSeq = seed(db, "m2", muted);
    const root = plant({
      "a.jsonl": [
        row(`notifications/claude/channel: ${payloadOf(seen)}`, "2026-09-05T23:00:02.000Z"),
        // The muted frame was acked and then thrown away inside the client —
        // it leaves a rejection in the log, never a `claude/channel:` line.
        row(
          "Connection error: Uncaught error in notification handler: ProtocolError: " +
            "meta.inbound_seq: Invalid input: expected string, received number",
          "2026-09-05T23:41:16.439Z"
        ),
      ],
    });

    expect(reconcileObserved(db, CWD, root)).toEqual({ scanned: 2, observed: 1 });
    expect(getRow(db, mutedSeq)?.observedAt).toBeNull();
  });

  test("is idempotent and never re-stamps an existing observation", () => {
    const db = openInbox(":memory:");
    const f = frame("2026-09-07 09:00:00", "hi");
    const seq = seed(db, "m1", f);
    const root = plant({
      "a.jsonl": [row(`notifications/claude/channel: ${payloadOf(f)}`, "2026-09-07T01:00:02.000Z")],
    });
    reconcileObserved(db, CWD, root);
    expect(reconcileObserved(db, CWD, root).observed).toBe(0);
    expect(getRow(db, seq)?.observedAt).toBe(Date.parse("2026-09-07T01:00:02.000Z"));
  });

  test("rows belonging to another lane's cwd are left alone", () => {
    const db = openInbox(":memory:");
    const f = frame("2026-09-07 09:00:00", "hi");
    const other = seed(db, "m1", f, "/Users/tester/Projects/elsewhere");
    const root = plant({
      "a.jsonl": [row(`notifications/claude/channel: ${payloadOf(f)}`, "2026-09-07T01:00:02.000Z")],
    });
    expect(reconcileObserved(db, CWD, root)).toEqual({ scanned: 0, observed: 0 });
    expect(getRow(db, other)?.observedAt).toBeNull();
  });

  test("an answered row is not owed, so it is never scanned", () => {
    const db = openInbox(":memory:");
    const f = frame("2026-09-07 09:00:00", "hi");
    const seq = seed(db, "m1", f);
    db.run(`UPDATE inbox SET state = 'answered', answered_at = 1 WHERE seq = ?`, [seq]);
    const root = plant({
      "a.jsonl": [row(`notifications/claude/channel: ${payloadOf(f)}`, "2026-09-07T01:00:02.000Z")],
    });
    expect(reconcileObserved(db, CWD, root)).toEqual({ scanned: 0, observed: 0 });
  });
});

describe("droppedFrames — the only honest reader of a NULL", () => {
  const INSIDE = Date.parse("2026-09-07T01:00:00.000Z");
  const logs = () =>
    plant({
      "a.jsonl": [
        row("Starting connection", "2026-09-07T00:55:00.000Z"),
        row("Calling MCP tool: reply", "2026-09-07T01:05:00.000Z"),
      ],
    });

  test("an unobserved row delivered while the client was logging IS a proven drop", () => {
    const db = openInbox(":memory:");
    const seq = seed(db, "m1", frame("2026-09-07 09:00:00", "乜事？"));
    setDelivered(db, seq, INSIDE);
    expect(droppedFrames(db, CWD, logs()).map((r) => r.seq)).toEqual([seq]);
  });

  test("delivered OUTSIDE the coverage window is unknown, never reported as dropped", () => {
    // This is the rotation case. The evidence is gone, not absent — calling it
    // a drop would invent an incident out of a deleted log file.
    const db = openInbox(":memory:");
    const seq = seed(db, "m1", frame("2026-08-01 09:00:00", "old"));
    setDelivered(db, seq, Date.parse("2026-08-01T01:00:00.000Z"));
    expect(droppedFrames(db, CWD, logs())).toEqual([]);
  });

  test("an OBSERVED row is never a drop, however long it goes unanswered", () => {
    const db = openInbox(":memory:");
    const f = frame("2026-09-07 09:00:00", "hi");
    const seq = seed(db, "m1", f);
    setDelivered(db, seq, INSIDE);
    const root = plant({
      "a.jsonl": [
        row("Starting connection", "2026-09-07T00:55:00.000Z"),
        row(`notifications/claude/channel: ${payloadOf(f)}`, "2026-09-07T01:00:02.000Z"),
        row("Calling MCP tool: reply", "2026-09-07T01:05:00.000Z"),
      ],
    });
    reconcileObserved(db, CWD, root);
    expect(droppedFrames(db, CWD, root)).toEqual([]);
  });

  test("no logs on this machine means no verdict — not a pile of false drops", () => {
    const db = openInbox(":memory:");
    const seq = seed(db, "m1", frame("2026-09-07 09:00:00", "hi"));
    setDelivered(db, seq, INSIDE);
    const empty = mkdtempSync(join(tmpdir(), "obs-empty2-"));
    expect(droppedFrames(db, CWD, empty)).toEqual([]);
  });
});
