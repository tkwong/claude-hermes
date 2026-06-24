import { describe, expect, test } from "bun:test";

import {
  backlogSessions,
  closeInbox,
  getRow,
  getRowByMsgId,
  latestChatFor,
  markAnswered,
  markAnsweredThrough,
  markDelivered,
  openInbox,
  pruneAnsweredRows,
  recordInbound,
  replayFor,
  saveWorkflowWatch,
  deleteWorkflowWatch,
  loadWorkflowWatches,
  unansweredSince,
  WORKFLOW_COMPLETE_MSG_PREFIX,
  type InboxMeta,
} from "./inbox";

function meta(chatId: string): InboxMeta {
  return { chat_id: chatId, message_id: "x", user: "", user_id: "", ts: "t", cwd: "/tmp" };
}

const metaFor = (sk: string, id: string): InboxMeta => ({ chat_id: "c1", message_id: id, user: "", user_id: "", ts: new Date().toISOString(), cwd: "/tmp/p" });

function record(db: ReturnType<typeof openInbox>, sk: string, msgId: string) {
  return recordInbound(db, {
    sessionKey: sk,
    discordMsgId: msgId,
    chatId: "c1",
    threadId: null,
    content: "x",
    meta: meta("c1"),
  });
}

describe("replayFor — workflow-completion nudges are one-shot", () => {
  test("normal delivered row replays; delivered wf-complete row does NOT; pending wf-complete DOES", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:abc";

    // A normal user message, delivered-not-answered → must replay (at-least-once).
    const normal = record(db, sk, "msg-1");
    markDelivered(db, normal.seq);

    // A wf-complete nudge still PENDING (lane was dead at injection) → must replay
    // once so a cold-started lane gets it.
    const pendingNudge = record(db, sk, `${WORKFLOW_COMPLETE_MSG_PREFIX}${sk}:/p/wf1.json`);

    // A wf-complete nudge DELIVERED-not-answered (lane got it, never replied) →
    // must NOT replay, else it forever-nags the channel on every reconnect.
    const deliveredNudge = record(db, sk, `${WORKFLOW_COMPLETE_MSG_PREFIX}${sk}:/p/wf2.json`);
    markDelivered(db, deliveredNudge.seq);

    const seqs = replayFor(db, sk).map((r) => r.seq);
    expect(seqs).toContain(normal.seq);
    expect(seqs).toContain(pendingNudge.seq);
    expect(seqs).not.toContain(deliveredNudge.seq);

    closeInbox(db);
  });

  test("answered wf-complete row is not replayed (normal terminal state)", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:xyz";
    const nudge = record(db, sk, `${WORKFLOW_COMPLETE_MSG_PREFIX}${sk}:/p/wf.json`);
    markDelivered(db, nudge.seq);
    markAnswered(db, nudge.seq);
    expect(replayFor(db, sk).map((r) => r.seq)).not.toContain(nudge.seq);
    closeInbox(db);
  });
});

describe("pruneAnsweredRows — #13 retention", () => {
  function answered(db: ReturnType<typeof openInbox>, sk: string, msgId: string) {
    const r = record(db, sk, msgId);
    markDelivered(db, r.seq);
    markAnswered(db, r.seq); // answered_at = Date.now()
    return r;
  }

  test("deletes answered rows older than the cutoff; keeps pending + recent", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:p";
    answered(db, sk, "old-answered");
    record(db, sk, "still-pending"); // never answered

    // cutoff in the future → the answered row's answered_at is < cutoff → deleted.
    const deleted = pruneAnsweredRows(db, Date.now() + 60_000);
    expect(deleted).toBe(1);
    expect(getRowByMsgId(db, "old-answered")).toBeNull();
    expect(getRowByMsgId(db, "still-pending")).not.toBeNull();
    closeInbox(db);
  });

  test("keeps a recently-answered row when the cutoff is in the past", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:q";
    answered(db, sk, "recent");
    expect(pruneAnsweredRows(db, Date.now() - 60_000)).toBe(0);
    expect(getRowByMsgId(db, "recent")).not.toBeNull();
    closeInbox(db);
  });
});

describe("backlogSessions — restart drain", () => {
  test("returns sessions with replay-eligible backlog + cwd; skips answered + one-shot nudges", () => {
    const db = openInbox(":memory:");
    const a = record(db, "thread:discord:1", "real-1");
    markDelivered(db, a.seq); // delivered real message → backlog
    record(db, "workspace:2", "pending-1"); // pending → backlog
    const c = record(db, "thread:discord:3", "done-1");
    markDelivered(db, c.seq);
    markAnswered(db, c.seq); // answered → NOT backlog
    const d = record(db, "thread:discord:4", `${WORKFLOW_COMPLETE_MSG_PREFIX}x:/p/wf.json`);
    markDelivered(db, d.seq); // delivered one-shot nudge → NOT backlog

    const got = backlogSessions(db);
    expect(got.map((s) => s.sessionKey).sort()).toEqual(["thread:discord:1", "workspace:2"]);
    expect(got.every((s) => s.cwd === "/tmp")).toBe(true); // cwd recovered from meta
    closeInbox(db);
  });

  test("the sinceMs age floor excludes rows older than the cutoff", () => {
    const db = openInbox(":memory:");
    const a = record(db, "thread:discord:1", "real-1");
    markDelivered(db, a.seq); // created_at ≈ now
    expect(backlogSessions(db, Date.now() + 60_000)).toEqual([]); // cutoff in future → excluded
    expect(backlogSessions(db, Date.now() - 60_000).map((s) => s.sessionKey)).toEqual([
      "thread:discord:1",
    ]); // cutoff in past → included
    closeInbox(db);
  });
});

describe("workflow_watches table — #55 (replaces the JSON watch store)", () => {
  const watch = (chatId: string, startedAt: number) => ({
    sessionKey: "thread:discord:1",
    chatId,
    runDir: "/Users/x/.claude/projects/-p/s/subagents/workflows/wf_1",
    label: "research",
    laneCwd: "/Users/x/proj",
    startedAt,
  });

  test("save → load round-trips; upsert by chatId; delete removes", () => {
    const db = openInbox(":memory:");
    saveWorkflowWatch(db, watch("a", 1000));
    saveWorkflowWatch(db, watch("b", 2000));
    saveWorkflowWatch(db, { ...watch("a", 1500), label: undefined }); // upsert a
    let got = loadWorkflowWatches(db, 0);
    expect(got.map((w) => [w.chatId, w.startedAt]).sort()).toEqual([["a", 1500], ["b", 2000]]);
    expect(got.find((w) => w.chatId === "a")?.label).toBeUndefined();
    deleteWorkflowWatch(db, "a");
    got = loadWorkflowWatches(db, 0);
    expect(got.map((w) => w.chatId)).toEqual(["b"]);
    closeInbox(db);
  });

  test("load drops watches older than the cutoff (true launch age)", () => {
    const db = openInbox(":memory:");
    saveWorkflowWatch(db, watch("old", 1000));
    saveWorkflowWatch(db, watch("fresh", 90_000));
    const got = loadWorkflowWatches(db, 50_000);
    expect(got.map((w) => w.chatId)).toEqual(["fresh"]);
    // the old row was deleted, not just filtered
    expect(loadWorkflowWatches(db, 0).map((w) => w.chatId)).toEqual(["fresh"]);
    closeInbox(db);
  });
});

describe("markAnsweredThrough — #57 batch close (close ≤ seq, not just the one)", () => {
  test("closes every pending/delivered row ≤ seq for the session; leaves later rows replayable", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:t";
    const a = record(db, sk, "a");
    markDelivered(db, a.seq);
    const b = record(db, sk, "b");
    markDelivered(db, b.seq);
    const c = record(db, sk, "c");
    markDelivered(db, c.seq);

    markAnsweredThrough(db, sk, b.seq);

    const replay = replayFor(db, sk).map((r) => r.seq);
    expect(replay).not.toContain(a.seq); // < seq → closed
    expect(replay).not.toContain(b.seq); // == seq → closed
    expect(replay).toContain(c.seq); // > seq → still open
    closeInbox(db);
  });

  test("does not touch rows belonging to another session", () => {
    const db = openInbox(":memory:");
    const mine = record(db, "workspace:mine", "m");
    markDelivered(db, mine.seq);
    const other = record(db, "workspace:other", "o");
    markDelivered(db, other.seq);

    markAnsweredThrough(db, "workspace:mine", 9_999_999);

    expect(getRow(db, mine.seq)?.state).toBe("answered");
    expect(getRow(db, other.seq)?.state).toBe("delivered"); // untouched
    closeInbox(db);
  });

  test("preserves an earlier wf-complete nudge (its own one-shot lifecycle) while closing the normal batch", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:wf";
    const nudge = record(db, sk, `${WORKFLOW_COMPLETE_MSG_PREFIX}${sk}:/p/wf.json`); // earlier, pending
    const userMsg = record(db, sk, "user-msg"); // later
    markDelivered(db, userMsg.seq);

    markAnsweredThrough(db, sk, userMsg.seq);

    expect(getRow(db, userMsg.seq)?.state).toBe("answered"); // batch closed
    expect(getRow(db, nudge.seq)?.state).toBe("pending"); // nudge preserved → still replays
    expect(replayFor(db, sk).map((r) => r.seq)).toContain(nudge.seq);
    closeInbox(db);
  });

  test("still closes the triggering row when it IS a wf-complete nudge", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:wf2";
    const nudge = record(db, sk, `${WORKFLOW_COMPLETE_MSG_PREFIX}${sk}:/p/wf.json`);
    markDelivered(db, nudge.seq);

    markAnsweredThrough(db, sk, nudge.seq); // a reply driven BY the nudge answers it

    expect(getRow(db, nudge.seq)?.state).toBe("answered");
    closeInbox(db);
  });
});

describe("replayFor — delivered age cap (#57 backstop)", () => {
  test("excludes a delivered row older than the floor; keeps pending regardless of age", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:age";
    const stale = record(db, sk, "stale");
    markDelivered(db, stale.seq);
    const pending = record(db, sk, "pending"); // never delivered → never age-capped

    // floor in the FUTURE → the delivered row's created_at is below the floor → dropped.
    const replay = replayFor(db, sk, Date.now() + 60_000).map((r) => r.seq);
    expect(replay).not.toContain(stale.seq);
    expect(replay).toContain(pending.seq);
    closeInbox(db);
  });

  test("a delivered row newer than the floor still replays", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:age2";
    const fresh = record(db, sk, "fresh");
    markDelivered(db, fresh.seq);
    expect(replayFor(db, sk, Date.now() - 60_000).map((r) => r.seq)).toContain(fresh.seq);
    closeInbox(db);
  });

  test("default (no floor arg) replays all delivered rows — backward compatible", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:age3";
    const r = record(db, sk, "d");
    markDelivered(db, r.seq);
    expect(replayFor(db, sk).map((x) => x.seq)).toContain(r.seq);
    closeInbox(db);
  });
});

describe("unansweredSince — oldest open row for reply-SLA", () => {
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
});

describe("latestChatFor — resolve session's channel for status posts", () => {
  test("latestChatFor returns the most-recent chat_id for a session", () => {
    const db = openInbox(":memory:");
    expect(latestChatFor(db, "s:b")).toBeNull();
    recordInbound(db, { sessionKey: "s:b", discordMsgId: "m1", chatId: "chan-OLD", threadId: null, content: "x", meta: metaFor("s:b", "m1") });
    recordInbound(db, { sessionKey: "s:b", discordMsgId: "m2", chatId: "chan-NEW", threadId: null, content: "y", meta: metaFor("s:b", "m2") });
    expect(latestChatFor(db, "s:b")).toBe("chan-NEW");
    db.close();
  });
});
