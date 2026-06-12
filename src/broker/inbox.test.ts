import { describe, expect, test } from "bun:test";

import {
  closeInbox,
  markAnswered,
  markDelivered,
  openInbox,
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
