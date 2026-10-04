/**
 * Event-driven watches (spec 2026-09-23) — store + validation + fire logic.
 *
 * A lane waiting on an email has no way to be woken by one, so it degrades into
 * a daily schedule_task poll and learns the news up to 24h late. These tests pin
 * the broker-owned replacement: a ONE-SHOT subscription row that an
 * out-of-process watcher fires the moment a match lands, injected on the same
 * durable path as a schedule with a DETERMINISTIC message_id
 * (`watch:<id>:<hitKey>`) so a re-delivering watcher de-dups instead of waking
 * the lane twice — plus a MANDATORY deadline, because a lane that dropped its
 * daily check for a watch that never fires would be strictly worse off than
 * before.
 */

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import type { Database } from "bun:sqlite";
import { openInbox, recordInbound, type InboxMeta } from "./inbox";
import {
  DEFAULT_DEADLINE_MS,
  MAX_DEADLINE_MS,
  MAX_SUBSCRIPTIONS_PER_SESSION,
  MIN_DEADLINE_MS,
  WATCH_MSG_PREFIX,
  cancelSubscription,
  countOpenSubscriptions,
  createSubscription,
  deadlineFrame,
  describeMatch,
  dueDeadlines,
  fireDueDeadlines,
  fireSubscriptionHit,
  hitFrame,
  isSubscriptionKind,
  listSubscriptions,
  markFired,
  normaliseEmailMatch,
  openSubscriptions,
  resolveDeadline,
} from "./subscriptions";

const HOUR = 3600_000;
const NOW = 1_758_600_000_000;

function baseSub(overrides: Partial<Parameters<typeof createSubscription>[1]> = {}) {
  return {
    sessionKey: "lane-A",
    chatId: "chat-1",
    source: "discord" as const,
    cwd: "/tmp/husky",
    kind: "email" as const,
    match: { from: "corpsec@vodich.sg" },
    prompt: "The Vodich AGM papers landed — read them and answer the outstanding questions.",
    deadlineAt: NOW + 72 * HOUR,
    ...overrides,
  };
}

describe("normaliseEmailMatch", () => {
  test("lowercases the fuzzy fields and leaves the thread id alone", () => {
    const r = normaliseEmailMatch({
      account: "Benjamin@HuskyData.com",
      from: "CorpSec@Vodich.SG",
      subject: "  AGM Papers  ",
      thread_id: "18fA3Bc9",
    });
    expect(r).toEqual({
      match: {
        account: "benjamin@huskydata.com",
        from: "corpsec@vodich.sg",
        subject: "agm papers",
        threadId: "18fA3Bc9",
      },
    });
  });

  test("accepts either spelling of the thread id", () => {
    expect(normaliseEmailMatch({ threadId: "abc" })).toEqual({ match: { threadId: "abc" } });
    expect(normaliseEmailMatch({ thread_id: "abc" })).toEqual({ match: { threadId: "abc" } });
  });

  // Fail-closed: an unknown key is nearly always a typo for one of the four that
  // work, and accepting it silently yields a watch that matches nothing.
  test("rejects an unknown field instead of ignoring it", () => {
    const r = normaliseEmailMatch({ from: "a@b.c", sender: "a@b.c" });
    expect(r).toHaveProperty("error");
    expect((r as { error: string }).error).toContain("sender");
  });

  test("rejects a non-object predicate", () => {
    expect(normaliseEmailMatch(null)).toHaveProperty("error");
    expect(normaliseEmailMatch("from:a@b.c")).toHaveProperty("error");
    expect(normaliseEmailMatch([{ from: "a@b.c" }])).toHaveProperty("error");
  });

  test("rejects blank, non-string and oversized values", () => {
    expect(normaliseEmailMatch({ from: "   " })).toHaveProperty("error");
    expect(normaliseEmailMatch({ from: 42 })).toHaveProperty("error");
    expect(normaliseEmailMatch({ subject: "x".repeat(513) })).toHaveProperty("error");
    expect(normaliseEmailMatch({ subject: "x".repeat(512) })).toEqual({
      match: { subject: "x".repeat(512) },
    });
  });

  test("skips null/undefined values but still demands a real predicate", () => {
    expect(normaliseEmailMatch({ from: "a@b.c", subject: null })).toEqual({ match: { from: "a@b.c" } });
    expect(normaliseEmailMatch({ from: null, subject: undefined })).toHaveProperty("error");
  });

  // account alone is every message in the mailbox — a firehose, not a watch.
  test("rejects an account-only predicate", () => {
    const r = normaliseEmailMatch({ account: "benjamin@huskydata.com" });
    expect(r).toHaveProperty("error");
    expect((r as { error: string }).error).toContain("account alone");
  });
});

describe("resolveDeadline", () => {
  test("defaults to 72h when unset", () => {
    expect(resolveDeadline(undefined, NOW)).toEqual({ at: NOW + DEFAULT_DEADLINE_MS });
    expect(resolveDeadline(null, NOW)).toEqual({ at: NOW + DEFAULT_DEADLINE_MS });
  });

  test("clamps both ends of the supported window", () => {
    expect(resolveDeadline(NOW + MIN_DEADLINE_MS, NOW)).toEqual({ at: NOW + MIN_DEADLINE_MS });
    expect(resolveDeadline(NOW + MAX_DEADLINE_MS, NOW)).toEqual({ at: NOW + MAX_DEADLINE_MS });
    expect(resolveDeadline(NOW + MIN_DEADLINE_MS - 1, NOW)).toHaveProperty("error");
    expect(resolveDeadline(NOW + MAX_DEADLINE_MS + 1, NOW)).toHaveProperty("error");
  });

  // A deadline already in the past is a stale computed timestamp; firing it on
  // the next sweep would hide the caller's bug behind an instant wake.
  test("rejects a deadline in the past", () => {
    expect(resolveDeadline(NOW - 1, NOW)).toHaveProperty("error");
  });

  test("rejects a non-finite timestamp", () => {
    expect(resolveDeadline(Number.NaN, NOW)).toHaveProperty("error");
    expect(resolveDeadline(Number.POSITIVE_INFINITY, NOW)).toHaveProperty("error");
  });
});

// Kinds are added together with their watcher, never ahead of it: a kind with
// nothing watching it can only ever fire on its deadline, which is polling
// dressed up as a push.
describe("isSubscriptionKind", () => {
  test("accepts only the kinds that have a watcher", () => {
    expect(isSubscriptionKind("email")).toBe(true);
    expect(isSubscriptionKind("whatsapp")).toBe(false);
    expect(isSubscriptionKind("telegram")).toBe(false);
    expect(isSubscriptionKind(undefined)).toBe(false);
  });
});

describe("subscription store", () => {
  let db: Database;
  beforeEach(() => {
    db = openInbox(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  test("round-trips the row, including the match predicate", () => {
    const row = createSubscription(db, baseSub({ note: "SG compliance FY2026" }), NOW);
    expect(row).toMatchObject({
      sessionKey: "lane-A",
      chatId: "chat-1",
      source: "discord",
      cwd: "/tmp/husky",
      kind: "email",
      match: { from: "corpsec@vodich.sg" },
      note: "SG compliance FY2026",
      createdAt: NOW,
      deadlineAt: NOW + 72 * HOUR,
      firedAt: null,
    });
    expect(listSubscriptions(db, "lane-A")).toEqual([row]);
  });

  test("rejects an unsupported kind and a blank prompt", () => {
    expect(() => createSubscription(db, baseSub({ kind: "whatsapp" as never }), NOW)).toThrow(
      /unsupported watch kind/
    );
    expect(() => createSubscription(db, baseSub({ prompt: "  " }), NOW)).toThrow(/nonblank/);
  });

  test("caps open watches per session, and a cancel or a fire frees the slot", () => {
    for (let i = 0; i < MAX_SUBSCRIPTIONS_PER_SESSION; i++) {
      createSubscription(db, baseSub({ prompt: `watch ${i}` }), NOW);
    }
    expect(countOpenSubscriptions(db, "lane-A")).toBe(MAX_SUBSCRIPTIONS_PER_SESSION);
    expect(() => createSubscription(db, baseSub(), NOW)).toThrow(/max /);

    const open = listSubscriptions(db, "lane-A");
    expect(cancelSubscription(db, "lane-A", open[0].id)).toBe(true);
    expect(createSubscription(db, baseSub({ prompt: "after cancel" }), NOW)).toBeTruthy();

    expect(markFired(db, open[1].id, NOW)).toBe(true);
    expect(createSubscription(db, baseSub({ prompt: "after fire" }), NOW)).toBeTruthy();
    expect(countOpenSubscriptions(db, "lane-A")).toBe(MAX_SUBSCRIPTIONS_PER_SESSION);
  });

  test("list and cancel are owner-scoped and open-only", () => {
    const mine = createSubscription(db, baseSub(), NOW);
    const theirs = createSubscription(db, baseSub({ sessionKey: "lane-B" }), NOW);

    expect(listSubscriptions(db, "lane-A")).toHaveLength(1);
    expect(listSubscriptions(db, "lane-B").map((r) => r.id)).toEqual([theirs.id]);

    // Owner-scoped in the WHERE clause: a wrong-owner id and an unknown id are
    // indistinguishable, so cancel is not an existence oracle.
    expect(cancelSubscription(db, "lane-A", theirs.id)).toBe(false);
    expect(cancelSubscription(db, "lane-A", 9999)).toBe(false);
    expect(listSubscriptions(db, "lane-B")).toHaveLength(1);

    markFired(db, mine.id, NOW);
    expect(listSubscriptions(db, "lane-A")).toHaveLength(0);
    expect(cancelSubscription(db, "lane-A", mine.id)).toBe(false);
  });

  test("openSubscriptions is the watcher's cross-session view of the open set", () => {
    const a = createSubscription(db, baseSub(), NOW);
    const b = createSubscription(db, baseSub({ sessionKey: "lane-B", chatId: "chat-2" }), NOW);
    expect(openSubscriptions(db, "email").map((r) => r.id)).toEqual([a.id, b.id]);
    markFired(db, a.id, NOW);
    expect(openSubscriptions(db, "email").map((r) => r.id)).toEqual([b.id]);
  });

  test("dueDeadlines returns only open rows whose deadline has passed", () => {
    const soon = createSubscription(db, baseSub({ deadlineAt: NOW + HOUR }), NOW);
    const late = createSubscription(db, baseSub({ deadlineAt: NOW + 48 * HOUR }), NOW);
    expect(dueDeadlines(db, NOW)).toHaveLength(0);
    expect(dueDeadlines(db, NOW + HOUR).map((r) => r.id)).toEqual([soon.id]);
    markFired(db, soon.id, NOW + HOUR);
    expect(dueDeadlines(db, NOW + 99 * HOUR).map((r) => r.id)).toEqual([late.id]);
  });

  // Two callers can land in the same tick — a watcher hit and the deadline
  // sweep. Exactly one wins, and the winner is the one that delivers.
  test("markFired is the race winner", () => {
    const row = createSubscription(db, baseSub(), NOW);
    expect(markFired(db, row.id, NOW)).toBe(true);
    expect(markFired(db, row.id, NOW + 1)).toBe(false);
  });
});

describe("frames", () => {
  let db: Database;
  beforeEach(() => {
    db = openInbox(":memory:");
  });
  afterEach(() => {
    db.close();
  });

  test("describeMatch renders every supplied field", () => {
    expect(describeMatch({ account: "a@b.c", from: "x@y.z", subject: "agm", threadId: "t1" })).toBe(
      "account=a@b.c from~x@y.z subject~agm thread=t1"
    );
    expect(describeMatch({ subject: "agm" })).toBe("subject~agm");
  });

  test("a hit frame carries the summary, the prompt, and says the watch is spent", () => {
    const row = createSubscription(db, baseSub(), NOW);
    const f = hitFrame(row, "from corpsec@vodich.sg — AGM papers for signature");
    expect(f).toContain(`[Watch #${row.id} fired`);
    expect(f).toContain("AGM papers for signature");
    expect(f).toContain(row.prompt);
    expect(f).toContain("ONE final reply");
    expect(f).toContain("spent");
  });

  // The lane must never report "the email came" off the back of a timeout.
  test("a deadline frame says NOTHING arrived and names what was awaited", () => {
    const row = createSubscription(db, baseSub({ match: { subject: "agm" } }), NOW);
    const f = deadlineFrame(row);
    expect(f).toContain("expired");
    expect(f).toContain("subject~agm");
    expect(f).toContain("NOTHING arrived");
    expect(f).toContain("do not report the awaited item as received");
    expect(f).not.toContain("arrived]");
  });
});

describe("fireSubscriptionHit", () => {
  let db: Database;
  beforeEach(() => {
    db = openInbox(":memory:");
  });
  afterEach(() => {
    db.close();
  });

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

  test("injects the hit on the lane's own route with a deterministic id", async () => {
    const row = createSubscription(db, baseSub(), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];

    expect(
      await fireSubscriptionHit(db, realSendInbound(injected), row.id, "gmail-199af", "subject: AGM", NOW)
    ).toBe(true);

    expect(injected).toHaveLength(1);
    const inj = injected[0];
    expect(inj.sessionKey).toBe("lane-A");
    expect(inj.meta.message_id).toBe(`${WATCH_MSG_PREFIX}${row.id}:gmail-199af`);
    expect(inj.meta.chat_id).toBe("chat-1");
    expect(inj.meta.cwd).toBe("/tmp/husky");
    expect(inj.meta.source).toBe("discord");
    expect(inj.meta.ts).toBe(new Date(NOW).toISOString());
    expect(inj.content).toContain("subject: AGM");
    expect(inj.meta.raw).toBeUndefined(); // prompt-relay must never type this (#69)
  });

  test("is one-shot: a second fire is refused, and an unknown id is a no-op", async () => {
    const row = createSubscription(db, baseSub(), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    const send = realSendInbound(injected);

    expect(await fireSubscriptionHit(db, send, row.id, "hit-1", "one", NOW)).toBe(true);
    expect(await fireSubscriptionHit(db, send, row.id, "hit-2", "two", NOW + 1000)).toBe(false);
    expect(await fireSubscriptionHit(db, send, 9999, "hit-3", "three", NOW)).toBe(false);
    expect(injected).toHaveLength(1);
  });

  // The watcher re-delivering the same arrival after a restart must collapse
  // onto the existing inbox row rather than waking the lane a second time.
  test("the deterministic id de-dups a re-delivered arrival at the inbox", async () => {
    const row = createSubscription(db, baseSub(), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    const send = realSendInbound(injected);

    const first = await send(row.sessionKey, "x", {
      chat_id: row.chatId,
      message_id: `${WATCH_MSG_PREFIX}${row.id}:gmail-199af`,
      user: "watch",
      user_id: "",
      ts: new Date(NOW).toISOString(),
      cwd: row.cwd,
      source: row.source,
    });
    const second = await send(row.sessionKey, "x", {
      chat_id: row.chatId,
      message_id: `${WATCH_MSG_PREFIX}${row.id}:gmail-199af`,
      user: "watch",
      user_id: "",
      ts: new Date(NOW + 5000).toISOString(),
      cwd: row.cwd,
      source: row.source,
    });
    expect(first.inserted).toBe(true);
    expect(second.inserted).toBe(false);
    expect(second.seq).toBe(first.seq);
  });

  // A row marked fired with nothing delivered is a silently dropped wake — the
  // one outcome this whole feature exists to prevent.
  test("un-marks the row and rethrows when the injection fails", async () => {
    const row = createSubscription(db, baseSub(), NOW);
    const boom = async () => {
      throw new Error("broker socket closed");
    };

    await expect(fireSubscriptionHit(db, boom, row.id, "hit-1", "one", NOW)).rejects.toThrow(
      "broker socket closed"
    );
    expect(listSubscriptions(db, "lane-A")).toHaveLength(1);

    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    expect(await fireSubscriptionHit(db, realSendInbound(injected), row.id, "hit-1", "one", NOW + 1000)).toBe(
      true
    );
    expect(injected).toHaveLength(1);
  });
});

describe("fireDueDeadlines", () => {
  let db: Database;
  beforeEach(() => {
    db = openInbox(":memory:");
  });
  afterEach(() => {
    db.close();
  });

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

  test("wakes a lane whose watch expired unseen, and leaves the future ones alone", async () => {
    const due = createSubscription(db, baseSub({ deadlineAt: NOW + HOUR }), NOW);
    const later = createSubscription(db, baseSub({ deadlineAt: NOW + 48 * HOUR }), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];

    await fireDueDeadlines(db, realSendInbound(injected), NOW + HOUR);

    expect(injected).toHaveLength(1);
    expect(injected[0].meta.message_id).toBe(`${WATCH_MSG_PREFIX}${due.id}:deadline`);
    expect(injected[0].content).toContain("NOTHING arrived");
    expect(injected[0].meta.raw).toBeUndefined(); // prompt-relay must never type this (#69)
    expect(listSubscriptions(db, "lane-A").map((r) => r.id)).toEqual([later.id]);
  });

  test("is idempotent across sweeps", async () => {
    createSubscription(db, baseSub({ deadlineAt: NOW + HOUR }), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    const send = realSendInbound(injected);

    await fireDueDeadlines(db, send, NOW + HOUR);
    await fireDueDeadlines(db, send, NOW + 2 * HOUR);
    expect(injected).toHaveLength(1);
  });

  // The whole point of the deadline is to be the loser of this race: if the
  // thing actually arrived, the lane must be told it arrived, not that nothing did.
  test("a hit that landed first makes the deadline sweep a no-op", async () => {
    const row = createSubscription(db, baseSub({ deadlineAt: NOW + HOUR }), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    const send = realSendInbound(injected);

    expect(await fireSubscriptionHit(db, send, row.id, "gmail-199af", "it came", NOW + HOUR - 1)).toBe(true);
    await fireDueDeadlines(db, send, NOW + HOUR);

    expect(injected).toHaveLength(1);
    expect(injected[0].content).toContain("it came");
    expect(injected[0].content).not.toContain("NOTHING arrived");
  });

  // A failing injection must not take the sweep down with it, and must not
  // consume the watch — the lane is owed a wake either way.
  test("leaves a failed deadline open and retries it on the next sweep", async () => {
    const row = createSubscription(db, baseSub({ deadlineAt: NOW + HOUR }), NOW);
    const boom = async () => {
      throw new Error("broker socket closed");
    };

    await fireDueDeadlines(db, boom, NOW + HOUR);
    expect(listSubscriptions(db, "lane-A").map((r) => r.id)).toEqual([row.id]);

    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    await fireDueDeadlines(db, realSendInbound(injected), NOW + 2 * HOUR);
    expect(injected).toHaveLength(1);
    expect(listSubscriptions(db, "lane-A")).toHaveLength(0);
  });

  test("keeps going after one lane's injection fails", async () => {
    createSubscription(db, baseSub({ deadlineAt: NOW + HOUR }), NOW);
    const second = createSubscription(db, baseSub({ sessionKey: "lane-B", deadlineAt: NOW + HOUR }), NOW);
    const injected: Array<{ sessionKey: string; content: string; meta: InboxMeta }> = [];
    const send = realSendInbound(injected);

    await fireDueDeadlines(
      db,
      async (sk, content, meta) => {
        if (sk === "lane-A") throw new Error("that lane is gone");
        return send(sk, content, meta);
      },
      NOW + HOUR
    );

    expect(injected.map((i) => i.sessionKey)).toEqual(["lane-B"]);
    expect(listSubscriptions(db, "lane-B")).toHaveLength(0);
    expect(listSubscriptions(db, "lane-A")).toHaveLength(1); // still owed, retried next sweep
    expect(second.sessionKey).toBe("lane-B");
  });
});
