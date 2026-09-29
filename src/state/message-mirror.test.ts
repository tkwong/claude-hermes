/**
 * Live mirror: every broker message also lands in the lane's own `messages`
 * table, so recall_memory keeps working without a second backfill.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyMigrations, closeDb, type Database, openDb } from "./index";
import { mirrorMessage, redactMirrored, writeMirror } from "./message-mirror";
import { stateDbFile } from "../paths";
import { getSharedDb, resetSharedDbCache } from "./shared-db";
import { search } from "./repos/messages";

let db: Database;
const CWD = "/Users/x/Projects/claude-hermes";

const base = {
  cwd: CWD,
  sessionKey: "thread:discord:1541766511851479130",
  source: "discord",
  chatId: "1541766511851479130",
  threadId: "1541766511851479130",
};

beforeEach(async () => {
  db = openDb({ path: ":memory:" });
  await applyMigrations(db);
});

afterEach(() => closeDb(db));

describe("writeMirror", () => {
  test("makes an inbound message searchable in the lane's own db", () => {
    writeMirror(db, {
      ...base,
      role: "user",
      content: "recall_memory 搵唔到嘢",
      origin: "inbox",
      originId: "42",
    });
    expect(search(db, "搵唔到嘢").length).toBe(1);
  });

  test("creates the session row the search JOIN needs", () => {
    writeMirror(db, {
      ...base,
      role: "assistant",
      content: "hello",
      origin: "message_log",
      originId: "7",
    });
    const row = db.query("SELECT key, scope, workspace FROM sessions").get() as {
      key: string;
      scope: string;
      workspace: string;
    };
    expect(row).toEqual({ key: base.sessionKey, scope: "per-thread", workspace: CWD });
  });

  test("a redelivered message with the same origin id is not stored twice", () => {
    const msg = {
      ...base,
      role: "user" as const,
      content: "dup",
      origin: "inbox" as const,
      originId: "42",
    };
    expect(writeMirror(db, msg).inserted).toBe(1);
    expect(writeMirror(db, msg).inserted).toBe(0);
    const n = db.query("SELECT COUNT(*) c FROM messages").get() as { c: number };
    expect(n.c).toBe(1);
  });

  test("the same id from the other broker table is a different message", () => {
    writeMirror(db, { ...base, role: "user", content: "in", origin: "inbox", originId: "9" });
    writeMirror(db, {
      ...base,
      role: "assistant",
      content: "out",
      origin: "message_log",
      originId: "9",
    });
    const n = db.query("SELECT COUNT(*) c FROM messages").get() as { c: number };
    expect(n.c).toBe(2);
  });

  test("stores the supplied epoch-ms timestamp as ISO", () => {
    writeMirror(db, {
      ...base,
      role: "user",
      content: "x",
      origin: "inbox",
      originId: "1",
      tsMs: 1_700_000_000_000,
    });
    const row = db.query("SELECT ts FROM messages").get() as { ts: string };
    expect(row.ts).toBe(new Date(1_700_000_000_000).toISOString());
  });
});

describe("mirrorMessage", () => {
  const msg = { role: "user" as const, content: "x", origin: "inbox" as const, originId: "1" };
  const dirs: string[] = [];
  const tmp = (tag: string) => {
    const d = mkdtempSync(join(tmpdir(), `hermes-mirror-${tag}-`));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("writes into the lane's own state.db and reports that it did", async () => {
    const dir = tmp("cwd");
    expect(await mirrorMessage({ ...base, ...msg, cwd: dir })).toBe("mirrored");
    expect(existsSync(stateDbFile(dir))).toBe(true);
  });

  test("skips a message whose lane cwd is unknown rather than pooling it", async () => {
    // Falling back to process.cwd() would write one channel's traffic into the
    // daemon's own state.db — the DB a DM lane can already read. Skipping loses
    // a recall row; pooling leaks a conversation. Lose the row.
    expect(await mirrorMessage({ ...base, ...msg, cwd: undefined })).toBe("skipped");
  });

  test("never throws — a mirror failure must not break egress", async () => {
    // A cwd under a plain file: the directory can never be created. The mirror
    // must absorb that, because the reply it belongs to has already been sent.
    const wedged = join(tmp("bad"), "not-a-dir");
    await Bun.write(wedged, "x");
    expect(await mirrorMessage({ ...base, ...msg, cwd: join(wedged, "lane") })).toBe("failed");
  });
});

describe("redactMirrored — usage-policy guard (2026-09-28)", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await resetSharedDbCache();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  test("blanks the quarantined inbound rows so recall_memory cannot return them", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hermes-redact-"));
    dirs.push(dir);
    const at = { ...base, cwd: dir };
    await mirrorMessage({ ...at, role: "user", content: "owed turn text", origin: "inbox", originId: "7" });
    await mirrorMessage({
      ...at,
      role: "user",
      content: "earlier turn text",
      origin: "inbox",
      originId: "6",
    });
    // Same id, other table: a reply, not the quarantined inbound.
    await mirrorMessage({
      ...at,
      role: "assistant",
      content: "reply turn text",
      origin: "message_log",
      originId: "7",
    });

    await redactMirrored(
      [
        { seq: 7, cwd: dir },
        { seq: 8, cwd: undefined }, // no cwd: skipped, never the daemon's db
      ],
      "[quarantined]"
    );

    const lane = await getSharedDb(dir);
    expect(search(lane, "owed").length).toBe(0); // FTS re-indexed, not just the row
    expect(search(lane, "earlier").length).toBe(1);
    expect(search(lane, "reply").length).toBe(1);
    expect(search(lane, "quarantined").length).toBe(1);
  });

  test("never throws — a redaction failure must not block the reset", async () => {
    const d = mkdtempSync(join(tmpdir(), "hermes-redact-bad-"));
    dirs.push(d);
    const wedged = join(d, "not-a-dir");
    await Bun.write(wedged, "x");
    await expect(
      redactMirrored([{ seq: 1, cwd: join(wedged, "lane") }], "[quarantined]")
    ).resolves.toBeUndefined();
  });
});
