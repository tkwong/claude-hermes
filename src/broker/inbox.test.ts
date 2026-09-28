import { describe, expect, test } from "bun:test";

import {
  backlogSessions,
  closeInbox,
  getRow,
  getRowByMsgId,
  latestChatFor,
  latestChatSource,
  latestRouteFor,
  logMessage,
  markAnswered,
  markAnsweredThrough,
  markDelivered,
  markDeliveredAnsweredThrough,
  maxDeliveredSeq,
  MESSAGE_LOG_CHAT_CAP,
  openInbox,
  pruneAnsweredRows,
  quarantineOwed,
  QUARANTINED_TEXT,
  readMessageLog,
  recordInbound,
  replayFor,
  saveWorkflowWatch,
  deleteWorkflowWatch,
  loadWorkflowWatches,
  unansweredSince,
  WORKFLOW_COMPLETE_MSG_PREFIX,
  type InboxMeta,
  metaSource,
  type MessageSource,
} from "./inbox";

function meta(chatId: string): InboxMeta {
  return { chat_id: chatId, message_id: "x", user: "", user_id: "", ts: "t", cwd: "/tmp" };
}

const metaFor = (sk: string, id: string): InboxMeta => ({
  chat_id: "c1",
  message_id: id,
  user: "",
  user_id: "",
  ts: new Date().toISOString(),
  cwd: "/tmp/p",
});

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
    expect(backlogSessions(db, Date.now() - 60_000).map((s) => s.sessionKey)).toEqual(["thread:discord:1"]); // cutoff in past → included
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
    expect(got.map((w) => [w.chatId, w.startedAt]).sort()).toEqual([
      ["a", 1500],
      ["b", 2000],
    ]);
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

describe("maxDeliveredSeq + markDeliveredAnsweredThrough — final-reply widen-close (2026-07-18 又答兩次)", () => {
  test("widen-close touches only DELIVERED rows; pending (unseen) rows survive", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:widen";
    const a = record(db, sk, "wa");
    markDelivered(db, a.seq);
    const b = record(db, sk, "wb");
    markDelivered(db, b.seq);
    const c = record(db, sk, "wc"); // pending — never delivered to the lane
    expect(maxDeliveredSeq(db, sk)).toBe(b.seq);
    markDeliveredAnsweredThrough(db, sk, b.seq);
    expect(getRow(db, a.seq)?.state).toBe("answered");
    expect(getRow(db, b.seq)?.state).toBe("answered");
    expect(getRow(db, c.seq)?.state).toBe("pending"); // at-least-once preserved
    expect(maxDeliveredSeq(db, sk)).toBeNull();
    closeInbox(db);
  });
});

describe("quarantineOwed — usage-policy guard (2026-09-28)", () => {
  test("closes every owed row (pending AND delivered, wf nudges too) so a reset replays none", () => {
    const db = openInbox(":memory:");
    const sk = "workspace:q";
    const a = record(db, sk, "a");
    markDelivered(db, a.seq);
    const nudge = record(db, sk, `${WORKFLOW_COMPLETE_MSG_PREFIX}${sk}:/p/wf.json`);
    const b = record(db, sk, "b"); // pending — the lane never saw it

    expect(quarantineOwed(db, sk).map((r) => r.seq)).toEqual([a.seq, nudge.seq, b.seq]);

    expect(replayFor(db, sk)).toEqual([]);
    for (const r of [a, nudge, b]) expect(getRow(db, r.seq)?.state).toBe("answered");
    expect(unansweredSince(db, sk)).toBeNull();
    closeInbox(db);
  });

  test("leaves other sessions alone and returns 0 when nothing is owed", () => {
    const db = openInbox(":memory:");
    const other = record(db, "workspace:other", "o");
    markDelivered(db, other.seq);

    expect(quarantineOwed(db, "workspace:mine")).toEqual([]);
    expect(getRow(db, other.seq)?.state).toBe("delivered");
    closeInbox(db);
  });

  test("blanks the fetch_history copy of each quarantined row, and nothing else", () => {
    // 2026-09-28: a /reset with the rows closed still died — the fresh session
    // called fetch_history, which reads message_log, and got the text back.
    const db = openInbox(":memory:");
    const sk = "workspace:q";
    const inbound = (id: string, content: string, key = sk) =>
      recordInbound(db, {
        sessionKey: key,
        discordMsgId: id,
        chatId: "c1",
        threadId: null,
        content,
        meta: metaFor(key, id),
      });
    const log = (content: string, direction: "in" | "out" = "in", key = sk) =>
      logMessage(db, { source: "telegram", chatId: "c1", sessionKey: key, direction, content, ts: 1 });

    const done = inbound("m1", "old-turn");
    markAnswered(db, done.seq);
    log("old-turn");
    log("lane-reply", "out");
    const owed = inbound("m2", "owed-turn");
    markDelivered(db, owed.seq);
    log("owed-turn");
    log("owed-turn", "in", "workspace:other"); // same text, another lane's log

    expect(quarantineOwed(db, sk)).toEqual([{ seq: owed.seq, cwd: "/tmp/p" }]);

    expect(readMessageLog(db, "telegram", "c1", 10, sk).map((r) => r.content)).toEqual([
      "old-turn",
      "lane-reply",
      QUARANTINED_TEXT,
    ]);
    expect(readMessageLog(db, "telegram", "c1", 10, "workspace:other")[0]?.content).toBe("owed-turn");
    expect(getRow(db, owed.seq)?.content).toBe("owed-turn"); // the inbox keeps its record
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
    const a = recordInbound(db, {
      sessionKey: "s:a",
      discordMsgId: "m1",
      chatId: "c1",
      threadId: null,
      content: "x",
      meta: metaFor("s:a", "m1"),
    });
    recordInbound(db, {
      sessionKey: "s:a",
      discordMsgId: "m2",
      chatId: "c1",
      threadId: null,
      content: "y",
      meta: metaFor("s:a", "m2"),
    });
    const got = unansweredSince(db, "s:a");
    expect(got?.seq).toBe(a.seq); // oldest
    expect(typeof got?.createdAt).toBe("number");
    expect(got?.chatId).toBe("c1"); // the reply-egress nudge names this chat in its text
    markAnsweredThrough(db, "s:a", got!.seq + 1); // answer both
    expect(unansweredSince(db, "s:a")).toBeNull();
    db.close();
  });
});

describe("latestChatFor — resolve session's channel for status posts", () => {
  test("latestChatFor returns the most-recent chat_id for a session", () => {
    const db = openInbox(":memory:");
    expect(latestChatFor(db, "s:b")).toBeNull();
    recordInbound(db, {
      sessionKey: "s:b",
      discordMsgId: "m1",
      chatId: "chan-OLD",
      threadId: null,
      content: "x",
      meta: metaFor("s:b", "m1"),
    });
    recordInbound(db, {
      sessionKey: "s:b",
      discordMsgId: "m2",
      chatId: "chan-NEW",
      threadId: null,
      content: "y",
      meta: metaFor("s:b", "m2"),
    });
    expect(latestChatFor(db, "s:b")).toBe("chan-NEW");
    db.close();
  });
});

describe("message_log — unified recall store", () => {
  test("returns the new row id so the caller can stamp provenance on a mirror", () => {
    const db = openInbox(":memory:");
    const row = {
      source: "discord" as const,
      chatId: "c1",
      sessionKey: "workspace:a",
      direction: "out" as const,
      content: "x",
      ts: 1000,
    };
    const first = logMessage(db, row);
    const second = logMessage(db, { ...row, content: "y" });
    expect(first).toBeGreaterThan(0);
    expect(second).toBe(first + 1);
    closeInbox(db);
  });

  test("logs in/out rows and reads them back newest-last per chat", () => {
    const db = openInbox(":memory:");
    logMessage(db, {
      source: "telegram",
      chatId: "c1",
      sessionKey: "workspace:a",
      direction: "in",
      content: "hi",
      ts: 1000,
    });
    logMessage(db, {
      source: "telegram",
      chatId: "c1",
      sessionKey: "workspace:a",
      direction: "out",
      content: "yo",
      ts: 1001,
    });
    logMessage(db, {
      source: "discord",
      chatId: "c2",
      sessionKey: "workspace:b",
      direction: "in",
      content: "other",
      ts: 1002,
    });
    const got = readMessageLog(db, "telegram", "c1", 10, "workspace:a");
    expect(got.map((m) => m.content)).toEqual(["hi", "yo"]); // chronological, only c1
    closeInbox(db);
  });

  test("caps rows per (source,chat) at MESSAGE_LOG_CHAT_CAP", () => {
    const db = openInbox(":memory:");
    for (let i = 0; i < MESSAGE_LOG_CHAT_CAP + 5; i++) {
      logMessage(db, {
        source: "telegram",
        chatId: "c",
        sessionKey: "s",
        direction: "in",
        content: `m${i}`,
        ts: i,
      });
    }
    expect(readMessageLog(db, "telegram", "c", MESSAGE_LOG_CHAT_CAP + 10, "s").length).toBe(
      MESSAGE_LOG_CHAT_CAP
    );
    closeInbox(db);
  });

  describe("SECURITY: session_key isolation in readMessageLog", () => {
    test("session A cannot read session B's chat history (cross-lane exfiltration blocked)", () => {
      const db = openInbox(":memory:");

      // Session A logs messages in chat "cA"
      logMessage(db, {
        source: "telegram",
        chatId: "cA",
        sessionKey: "session:A",
        direction: "in",
        content: "A user message",
        ts: 1000,
      });
      logMessage(db, {
        source: "telegram",
        chatId: "cA",
        sessionKey: "session:A",
        direction: "out",
        content: "A bot reply",
        ts: 1001,
      });

      // Session B logs messages in chat "cB"
      logMessage(db, {
        source: "telegram",
        chatId: "cB",
        sessionKey: "session:B",
        direction: "in",
        content: "B user message",
        ts: 2000,
      });
      logMessage(db, {
        source: "telegram",
        chatId: "cB",
        sessionKey: "session:B",
        direction: "out",
        content: "B bot reply",
        ts: 2001,
      });

      // Session A tries to read session B's chat "cB" — must return empty (blocked)
      const stolen = readMessageLog(db, "telegram", "cB", 10, "session:A");
      expect(stolen).toEqual([]); // A cannot read B's chat

      // Session A reads its OWN chat "cA" — must return A's rows correctly
      const own = readMessageLog(db, "telegram", "cA", 10, "session:A");
      expect(own.map((m) => m.content)).toEqual(["A user message", "A bot reply"]);

      // Session B reads its OWN chat "cB" — must return B's rows correctly
      const ownB = readMessageLog(db, "telegram", "cB", 10, "session:B");
      expect(ownB.map((m) => m.content)).toEqual(["B user message", "B bot reply"]);

      closeInbox(db);
    });

    test("spoofed chat_id from another session returns no rows (not a partial match)", () => {
      const db = openInbox(":memory:");

      // Only session B has rows for chat "shared-chat"
      logMessage(db, {
        source: "discord",
        chatId: "shared-chat",
        sessionKey: "session:B",
        direction: "in",
        content: "secret",
        ts: 1000,
      });

      // Session A queries "shared-chat" — must be empty even though the chat_id exists in DB
      const result = readMessageLog(db, "discord", "shared-chat", 10, "session:A");
      expect(result).toEqual([]);

      closeInbox(db);
    });
  });
});

describe("metaSource — #telegram source discriminator", () => {
  test("returns telegram when set", () => {
    expect(metaSource({ source: "telegram" })).toBe("telegram");
  });
  test("defaults a legacy (sourceless) meta to discord", () => {
    expect(metaSource({})).toBe("discord");
    expect(metaSource(null)).toBe("discord");
    expect(metaSource(undefined)).toBe("discord");
  });
});

describe("latestChatSource — source resolution for fetch_history", () => {
  const SK = "workspace:lat";
  const CHAT = "c-lat";

  test("returns 'telegram' when the newest message_log row has source=telegram", () => {
    const db = openInbox(":memory:");
    logMessage(db, {
      source: "telegram",
      chatId: CHAT,
      sessionKey: SK,
      direction: "in",
      content: "hi",
      ts: 1000,
    });
    expect(latestChatSource(db, SK, CHAT)).toBe("telegram");
    closeInbox(db);
  });

  test("returns 'discord' when the newest message_log row has source=discord", () => {
    const db = openInbox(":memory:");
    logMessage(db, {
      source: "discord",
      chatId: CHAT,
      sessionKey: SK,
      direction: "in",
      content: "hi",
      ts: 1000,
    });
    expect(latestChatSource(db, SK, CHAT)).toBe("discord");
    closeInbox(db);
  });

  test("falls back to inbox meta_json source=telegram when no message_log row exists", () => {
    const db = openInbox(":memory:");
    // Insert an inbox row whose meta_json has source: "telegram"
    const metaWithTelegram: InboxMeta = {
      chat_id: CHAT,
      message_id: "m1",
      user: "u",
      user_id: "uid",
      ts: "t",
      cwd: "/tmp",
      source: "telegram",
    };
    db.run(
      `INSERT INTO inbox (session_key, discord_msg_id, chat_id, thread_id, content, meta_json, state, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, 'pending', ?)`,
      [SK, "msg-lat-1", CHAT, "x", JSON.stringify(metaWithTelegram), Date.now()]
    );
    expect(latestChatSource(db, SK, CHAT)).toBe("telegram");
    closeInbox(db);
  });

  test("returns 'discord' when neither message_log nor inbox row exists (default)", () => {
    const db = openInbox(":memory:");
    expect(latestChatSource(db, SK, CHAT)).toBe("discord");
    closeInbox(db);
  });

  test("returns 'discord' when the inbox row has malformed meta_json and no message_log (try/catch path)", () => {
    const db = openInbox(":memory:");
    db.run(
      `INSERT INTO inbox (session_key, discord_msg_id, chat_id, thread_id, content, meta_json, state, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, 'pending', ?)`,
      [SK, "msg-lat-bad", CHAT, "x", "not-valid-json{{{", Date.now()]
    );
    expect(latestChatSource(db, SK, CHAT)).toBe("discord");
    closeInbox(db);
  });
});

describe("latestRouteFor — schedule-creation ownership route (chat + cwd + source)", () => {
  const SK = "workspace:route";

  function insertRow(db: ReturnType<typeof openInbox>, msgId: string, chatId: string, m: InboxMeta) {
    recordInbound(db, {
      sessionKey: SK,
      discordMsgId: msgId,
      chatId,
      threadId: null,
      content: "x",
      meta: m,
    });
  }

  test("returns the LATEST row's chat, cwd and source", () => {
    const db = openInbox(":memory:");
    insertRow(db, "r-1", "chan-old", {
      chat_id: "chan-old",
      message_id: "r-1",
      user: "",
      user_id: "",
      ts: "t",
      cwd: "/tmp/old",
    });
    insertRow(db, "r-2", "chan-new", {
      chat_id: "chan-new",
      message_id: "r-2",
      user: "",
      user_id: "",
      ts: "t",
      cwd: "/tmp/new",
    });
    expect(latestRouteFor(db, SK)).toEqual({ chatId: "chan-new", cwd: "/tmp/new", source: "discord" });
    closeInbox(db);
  });

  test("honours a telegram source", () => {
    const db = openInbox(":memory:");
    insertRow(db, "r-tg", "188021034", {
      chat_id: "188021034",
      message_id: "r-tg",
      user: "",
      user_id: "",
      ts: "t",
      cwd: "/tmp/tg",
      source: "telegram",
    });
    expect(latestRouteFor(db, SK)).toEqual({ chatId: "188021034", cwd: "/tmp/tg", source: "telegram" });
    closeInbox(db);
  });

  test("fail-closed: null when the lane owns no rows", () => {
    const db = openInbox(":memory:");
    expect(latestRouteFor(db, SK)).toBeNull();
    closeInbox(db);
  });

  test("fail-closed: null when the latest row's meta is malformed or missing cwd", () => {
    const db = openInbox(":memory:");
    db.run(
      `INSERT INTO inbox (session_key, discord_msg_id, chat_id, thread_id, content, meta_json, state, created_at)
       VALUES (?, ?, ?, NULL, ?, ?, 'pending', ?)`,
      [SK, "r-bad", "chan-x", "x", "not-json{{{", Date.now()]
    );
    expect(latestRouteFor(db, SK)).toBeNull();
    closeInbox(db);
  });
});
