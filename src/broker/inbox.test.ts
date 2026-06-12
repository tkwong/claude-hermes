import { describe, expect, test } from "bun:test";

import {
  backlogSessions,
  closeInbox,
  getRowByMsgId,
  markAnswered,
  markDelivered,
  openInbox,
  pruneAnsweredRows,
  recordInbound,
  replayFor,
  WORKFLOW_COMPLETE_MSG_PREFIX,
  type InboxMeta,
} from "./inbox";

function meta(chatId: string): InboxMeta {
  return { chat_id: chatId, message_id: "x", user: "", user_id: "", ts: "t", cwd: "/tmp" };
}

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
