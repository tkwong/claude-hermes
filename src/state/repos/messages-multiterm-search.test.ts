/**
 * Multi-term recall over the messages FTS index.
 *
 * fts5 joins bare terms with an implicit AND, so a natural-language query
 * ("peek slash command picker") only matched a message containing EVERY word —
 * in practice, none. recall_memory silently returned zero hits and the lane
 * answered from a blank slate, which is the exact failure the search was built
 * to prevent. These tests pin the OR fallback: AND first (precise), and only
 * when that finds nothing, retry the terms OR-ed.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { applyMigrations, closeDb, type Database, openDb } from "../index";
import { appendMessage, search } from "./messages";
import { upsertSession } from "./sessions";

let db: Database;
let seq = 0;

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
    key: `k-${seq++}`,
    scope: "workspace",
    source: "discord",
    workspace: "/tmp/p",
  }).id;
  return appendMessage(db, { sessionId: sid, role: "user", content });
}

describe("multi-term recall falls back from AND to OR", () => {
  test("finds the message when only SOME of the query words appear in it", () => {
    seed("permission 真係擋到，但個 picker 唔跟");
    // The lane asked with a whole sentence; no message contains every word.
    expect(search(db, "peek slash command picker").length).toBe(1);
  });

  test("mixed CJK + ASCII sentence still reaches the one matching term", () => {
    seed("三個 Agent OS bot register 同一個 slash command");
    expect(search(db, "揾邊個 machine register").length).toBe(1);
  });

  test("a message containing ALL the terms is still found", () => {
    seed("the picker showed every slash command");
    expect(search(db, "picker command").length).toBe(1);
  });

  test("AND wins when it matches: the both-terms message is the only hit", () => {
    seed("picker and command together here");
    seed("command on its own over here");
    // AND matches exactly one row, so the OR fallback must never run.
    const hits = search(db, "picker command");
    expect(hits.length).toBe(1);
  });

  test("still returns nothing when no term appears anywhere", () => {
    seed("完全無關嘅內容 about widgets");
    expect(search(db, "peek slash command picker").length).toBe(0);
  });

  test("a term with fts5 syntax characters does not throw in the fallback", () => {
    seed("landed on the broker-poc branch today");
    expect(search(db, "nonexistent broker-poc").length).toBe(1);
  });

  test("single-term search is unchanged", () => {
    seed("the orphan lane leak was reaped at 04:35");
    expect(search(db, "orphan").length).toBe(1);
    expect(search(db, "widgets").length).toBe(0);
  });

  test("respects the limit across the fallback", () => {
    seed("picker one");
    seed("command two");
    seed("slash three");
    expect(search(db, "peek picker command slash", { limit: 2 }).length).toBe(2);
  });
});
