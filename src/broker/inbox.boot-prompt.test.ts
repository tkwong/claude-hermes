/**
 * Boot-time TUI-prompt wedge — the inbox half (2026-08-23, #browser-pool).
 *
 * When a cold-spawned lane freezes at Claude Code's "Is this a project you
 * trust?" menu, the shim never connects, so the row the user just sent is
 * recorded but never marked DELIVERED — it sits at `pending` while a human
 * answers the dialog (which can take hours: nobody is watching the pane).
 *
 * Surfacing the prompt as buttons (see sessions.boot-prompt.test.ts) is only
 * half a fix. The other half is the claim that no new delivery code is needed:
 * once the dialog is answered and the shim finally says hello, the ORIGINAL row
 * must still be served. These tests pin that claim down, because it rests on
 * two easy-to-break properties of `replayFor`:
 *
 *   1. it replays `pending` as well as `delivered`, and
 *   2. the #57 delivered-age cap is scoped to `delivered` rows ONLY — a pending
 *      row is never aged out, however long the lane sat at the dialog.
 *
 * If someone ever "simplifies" that WHERE clause to cap every row by age, a
 * lane wedged overnight would silently eat the message that woke it up. That is
 * exactly the failure this file exists to catch.
 */
import { describe, expect, test } from "bun:test";

import {
  closeInbox,
  getRow,
  markAnsweredThrough,
  markDelivered,
  openInbox,
  recordInbound,
  replayFor,
  REPLAY_MAX_DELIVERED_AGE_MS,
  unansweredSince,
  type InboxMeta,
} from "./inbox";

const SK = "browser-pool:boot";

function meta(id: string): InboxMeta {
  return { chat_id: "c-bp", message_id: id, user: "ben", user_id: "1", ts: "t", cwd: "/tmp/p" };
}

function send(db: ReturnType<typeof openInbox>, msgId: string, content = "hi") {
  return recordInbound(db, {
    sessionKey: SK,
    discordMsgId: msgId,
    chatId: "c-bp",
    threadId: null,
    content,
    meta: meta(msgId),
  });
}

describe("boot-wedge rows survive the trust dialog (no new delivery code needed)", () => {
  test("a row queued while the lane is wedged stays pending and is replayed on the eventual hello", () => {
    const db = openInbox(":memory:");
    // The lane is frozen at the trust menu: the shim never connected, so
    // nothing ever calls markDelivered for this row.
    const row = send(db, "m1");
    expect(getRow(db, row.seq)?.state).toBe("pending");

    // Human answers the dialog → Claude finishes booting → shim says hello.
    const replay = replayFor(db, SK, Date.now() - REPLAY_MAX_DELIVERED_AGE_MS);
    expect(replay.map((r) => r.seq)).toEqual([row.seq]);
    expect(replay[0]?.content).toBe("hi");
    closeInbox(db);
  });

  test("the delivered-age cap never ages out a pending row — an overnight wedge still delivers", () => {
    const db = openInbox(":memory:");
    const row = send(db, "m1");
    // Floor far in the FUTURE: every delivered row would be dropped by the cap.
    // A pending row must be immune, because the cap's job is to stop re-nagging
    // about messages the lane already saw — this one it never saw.
    const replay = replayFor(db, SK, Date.now() + 365 * 24 * 60 * 60_000);
    expect(replay.map((r) => r.seq)).toEqual([row.seq]);
    closeInbox(db);
  });

  test("several messages sent at the dialog replay once each, in order, then stop once answered", () => {
    const db = openInbox(":memory:");
    const a = send(db, "m1", "first");
    const b = send(db, "m2", "second");
    const c = send(db, "m3", "third");

    expect(replayFor(db, SK).map((r) => r.content)).toEqual(["first", "second", "third"]);

    // Shim connects, drains all three, lane answers with one final reply.
    for (const r of [a, b, c]) markDelivered(db, r.seq);
    markAnsweredThrough(db, SK, c.seq);

    expect(replayFor(db, SK)).toEqual([]);
    expect(unansweredSince(db, SK)).toBeNull();
    closeInbox(db);
  });

  test("the wedged row is what the reply-SLA sees, so surfacing must not fake-close it", () => {
    const db = openInbox(":memory:");
    const row = send(db, "m1");
    // Posting selector buttons is a STATUS emission, not an answer: nothing in
    // the surfacing path may mark the row answered, or the user's message would
    // be dropped the moment we asked them which menu option they wanted.
    const open = unansweredSince(db, SK);
    expect(open?.seq).toBe(row.seq);
    expect(open?.chatId).toBe("c-bp");
    expect(getRow(db, row.seq)?.state).toBe("pending");
    closeInbox(db);
  });
});
