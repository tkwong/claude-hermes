/**
 * Cantonese / CJK recall over the messages FTS index.
 *
 * The default fts5 tokenizer (unicode61) treats an unbroken run of Han
 * characters as ONE token, so a substring query only matched when the user
 * happened to put a space exactly where the query started. These tests pin
 * the substring behaviour recall_memory actually needs.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { applyMigrations, closeDb, type Database, openDb } from "../index";
import { appendMessage, search } from "./messages";
import { upsertSession } from "./sessions";

let db: Database;

beforeAll(async () => {
  db = openDb({ path: ":memory:" });
  await applyMigrations(db);
});

afterAll(() => {
  closeDb(db);
});

beforeEach(() => {
  db.exec("DELETE FROM messages");
  db.exec("DELETE FROM sessions");
});

function seed(content: string): number {
  const sid = upsertSession(db, {
    key: `k-${content.slice(0, 8)}`,
    scope: "workspace",
    source: "discord",
    workspace: "/tmp/p",
  }).id;
  return appendMessage(db, { sessionId: sid, role: "user", content });
}

describe("CJK substring recall", () => {
  test("finds a 3-character Cantonese substring inside an unspaced run", () => {
    seed("今晚 restart 咗 mini 同 imac，reap咗一隻orphan lane");
    // "咗一隻" sits mid-run with no surrounding spaces — unicode61 tokenises the
    // whole run as one token and misses it.
    expect(search(db, "咗一隻").length).toBe(1);
  });

  test("finds a Cantonese substring that does not start at a token boundary", () => {
    seed("琴日重啟咗個 daemon，之後啲 lane 就返曬嚟");
    expect(search(db, "重啟咗").length).toBe(1);
  });

  test("still finds ASCII words", () => {
    seed("the orphan lane leak was reaped at 04:35");
    expect(search(db, "orphan").length).toBe(1);
  });

  test("does not match content that lacks the substring", () => {
    seed("完全無關嘅內容 about widgets");
    expect(search(db, "咗一隻").length).toBe(0);
  });
});

describe("short-query fallback (below the trigram floor)", () => {
  test("finds a 2-character Cantonese query", () => {
    seed("琴日重啟咗個 daemon，之後啲 lane 就返曬嚟");
    expect(search(db, "重啟").length).toBe(1);
  });

  test("finds a 1-character query", () => {
    seed("今日 reap 咗一隻 orphan lane");
    expect(search(db, "隻").length).toBe(1);
  });

  test("a short query still excludes non-matching rows", () => {
    seed("琴日重啟咗個 daemon");
    seed("完全無關嘅內容 about widgets");
    expect(search(db, "重啟").length).toBe(1);
  });

  test("short queries honour the limit", () => {
    seed("重啟 A");
    seed("重啟 B");
    seed("重啟 C");
    expect(search(db, "重啟", { limit: 2 }).length).toBe(2);
  });

  test("short queries honour the scope filter", () => {
    const sid = upsertSession(db, {
      key: "dm-scoped",
      scope: "per-user",
      source: "discord",
      workspace: "/tmp/p",
    }).id;
    appendMessage(db, { sessionId: sid, role: "user", content: "重啟 個 DM lane" });
    seed("重啟 個 workspace lane");
    expect(search(db, "重啟", { scope: "per-user" }).length).toBe(1);
  });

  test("short queries return a usable snippet", () => {
    seed("琴日重啟咗個 daemon，之後啲 lane 就返曬嚟");
    const [hit] = search(db, "重啟");
    expect(hit.snippet).toContain("重啟");
  });

  test("a short query with FTS operator characters does not throw", () => {
    seed("branch broker-poc landed");
    expect(() => search(db, "b-")).not.toThrow();
  });
});
