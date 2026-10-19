/**
 * Standing watches (2026/10/19) — a counterparty filter that stays armed.
 *
 * A one-shot watch only exists when a lane expects a reply. Mail a lane never
 * predicted (an accountant sending accounts with a deadline, unprompted) woke
 * nobody. A standing watch is registered once per counterparty (email, domain
 * or regex), fires on EVERY matching arrival, and has no deadline — it is a
 * filter, not a wait.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InboxMeta, openInbox, recordInbound } from "./inbox";
import {
  createSubscription,
  describeMatch,
  dueDeadlines,
  fireSubscriptionHit,
  hitFrame,
  listSubscriptions,
  normaliseEmailMatch,
  openSubscriptions,
} from "./subscriptions";

const HOUR = 3600_000;
const NOW = 1_758_600_000_000;

function sub(over: Partial<Parameters<typeof createSubscription>[1]> = {}) {
  return {
    sessionKey: "lane-A",
    chatId: "chat-1",
    source: "discord" as const,
    cwd: "/tmp/sg",
    kind: "email" as const,
    match: { from: "vodich.com.sg" },
    prompt: "Vodich wrote — read it, act on any deadline, report in chat.",
    deadlineAt: NOW + 72 * HOUR,
    ...over,
  };
}

describe("regex match fields", () => {
  test("from_regex / subject_regex are accepted, kept verbatim, and count as a real predicate", () => {
    const r = normaliseEmailMatch({ from_regex: "@(vodich\\.com\\.sg|vodich\\.sg)>?$" });
    expect(r).toEqual({ match: { fromRegex: "@(vodich\\.com\\.sg|vodich\\.sg)>?$" } });
    const s = normaliseEmailMatch({ subject_regex: "^RE: HUSKY TECHNOLOGY" });
    expect(s).toEqual({ match: { subjectRegex: "^RE: HUSKY TECHNOLOGY" } });
  });

  test("an invalid regex is rejected at creation, not discovered as silence", () => {
    const r = normaliseEmailMatch({ from_regex: "(unclosed" });
    expect("error" in r && r.error).toContain("from_regex");
  });

  test("describeMatch shows the regex fields", () => {
    expect(describeMatch({ fromRegex: "vodich", subjectRegex: "tax" })).toBe("from=/vodich/i subject=/tax/i");
  });
});

describe("standing watch store", () => {
  let db: Database;
  beforeEach(() => {
    db = openInbox(":memory:");
  });
  afterEach(() => db.close());

  test("round-trips standing, and is never due for a deadline sweep", () => {
    const row = createSubscription(db, sub({ standing: true }), NOW);
    expect(row.standing).toBe(true);
    expect(listSubscriptions(db, "lane-A")[0].standing).toBe(true);
    expect(dueDeadlines(db, NOW + 10_000 * 24 * HOUR)).toHaveLength(0);
    const oneShot = createSubscription(db, sub({ prompt: "one-shot" }), NOW);
    expect(oneShot.standing).toBe(false);
  });

  test("a watch created without standing is one-shot", () => {
    const row = createSubscription(db, sub(), NOW);
    expect(row.standing).toBe(false);
  });

  /** sendInbound stub backed by the REAL inbox de-dup (recordInbound). */
  function realSend(injected: Array<{ content: string; meta: InboxMeta }>) {
    return async (sessionKey: string, content: string, meta: InboxMeta) => {
      injected.push({ content, meta });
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

  test("fires on every distinct arrival and stays open", async () => {
    const row = createSubscription(db, sub({ standing: true }), NOW);
    const injected: Array<{ content: string; meta: InboxMeta }> = [];
    const send = realSend(injected);
    expect(await fireSubscriptionHit(db, send, row.id, "gm-1", "one", NOW)).toBe(true);
    expect(await fireSubscriptionHit(db, send, row.id, "gm-2", "two", NOW + 1000)).toBe(true);
    expect(injected.map((i) => i.meta.message_id)).toEqual([`watch:${row.id}:gm-1`, `watch:${row.id}:gm-2`]);
    expect(openSubscriptions(db, "email").map((s) => s.id)).toEqual([row.id]);
  });

  test("a re-delivered arrival does not wake the lane twice", async () => {
    const row = createSubscription(db, sub({ standing: true }), NOW);
    const injected: Array<{ content: string; meta: InboxMeta }> = [];
    const send = realSend(injected);
    expect(await fireSubscriptionHit(db, send, row.id, "gm-1", "one", NOW)).toBe(true);
    expect(await fireSubscriptionHit(db, send, row.id, "gm-1", "one", NOW + 1000)).toBe(false);
  });

  test("the hit frame says the watch stays armed", () => {
    const row = createSubscription(db, sub({ standing: true }), NOW);
    const f = hitFrame(row, "From: Jeanne");
    expect(f).toContain("still armed");
    expect(f).not.toContain("now spent");
  });

  test("standing is part of the creation receipt payload", () => {
    createSubscription(db, sub({ creationKey: "vodich" }), NOW);
    expect(() => createSubscription(db, sub({ creationKey: "vodich", standing: true }), NOW)).toThrow(
      "different payload"
    );
  });
});

describe("migration", () => {
  test("a pre-standing inbox.db gains the column; its rows stay one-shot and still sweep", () => {
    const dir = mkdtempSync(join(tmpdir(), "subs-migrate-"));
    const path = join(dir, "inbox.db");
    try {
      const old = new Database(path);
      old.exec(`CREATE TABLE subscriptions (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, chat_id TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'discord', cwd TEXT NOT NULL, kind TEXT NOT NULL,
        match_json TEXT NOT NULL, prompt TEXT NOT NULL, note TEXT, created_at INTEGER NOT NULL,
        deadline_at INTEGER NOT NULL, fired_at INTEGER)`);
      old.run(
        `INSERT INTO subscriptions (session_key, chat_id, cwd, kind, match_json, prompt, created_at, deadline_at)
         VALUES ('lane-A', 'chat-1', '/tmp', 'email', '{"from":"x"}', 'p', ?, ?)`,
        [NOW, NOW + HOUR]
      );
      old.close();
      const db = openInbox(path);
      expect(openSubscriptions(db, "email")[0].standing).toBe(false);
      expect(dueDeadlines(db, NOW + 2 * HOUR)).toHaveLength(1);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
