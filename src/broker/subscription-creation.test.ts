import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInbox } from "./inbox";
import {
  MAX_SUBSCRIPTIONS_PER_SESSION,
  cancelSubscription,
  createSubscription,
  listSubscriptions,
  markFired,
} from "./subscriptions";

const input = {
  sessionKey: "lane-a",
  chatId: "chat",
  source: "discord" as const,
  cwd: "/tmp/test",
  kind: "email" as const,
  match: { from: "corpsec@vodich.sg" },
  prompt: "read the AGM papers",
  deadlineAt: 1000 + 72 * 3600_000,
  creationKey: "request-123:vodich",
};

test("creation identity survives lost ACK, database reopen, a fire and cancellation", () => {
  const dir = mkdtempSync(join(tmpdir(), "subscription-creation-"));
  let db = openInbox(join(dir, "inbox.db"));
  try {
    const first = createSubscription(db, input, 1000);
    db.close();
    db = openInbox(join(dir, "inbox.db"));
    expect(createSubscription(db, input, 999000)).toEqual(first);
    expect(listSubscriptions(db, input.sessionKey)).toHaveLength(1);

    // A watch is one-shot, so a retry arriving after it already fired must not
    // silently re-arm it — the receipt answers with the original row.
    markFired(db, first.id, 500000);
    expect(createSubscription(db, input, 999000)).toEqual(first);
    expect(listSubscriptions(db, input.sessionKey)).toHaveLength(0);

    cancelSubscription(db, input.sessionKey, first.id);
    expect(createSubscription(db, input, 999000)).toEqual(first);
    expect(listSubscriptions(db, input.sessionKey)).toHaveLength(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same key with a different payload is a bug, not a second watch", () => {
  const db = openInbox(":memory:");
  try {
    createSubscription(db, input, 1000);
    expect(() => createSubscription(db, { ...input, prompt: "something else" }, 1000)).toThrow(
      /different payload/
    );
    expect(() => createSubscription(db, { ...input, match: { subject: "agm" } }, 1000)).toThrow(
      /different payload/
    );
    expect(() => createSubscription(db, { ...input, deadlineAt: input.deadlineAt + 1 }, 1000)).toThrow(
      /different payload/
    );
    expect(listSubscriptions(db, input.sessionKey)).toHaveLength(1);
  } finally {
    db.close();
  }
});

test("receipts are scoped per session, and a malformed key is refused", () => {
  const db = openInbox(":memory:");
  try {
    const mine = createSubscription(db, input, 1000);
    const theirs = createSubscription(db, { ...input, sessionKey: "lane-b" }, 1000);
    expect(theirs.id).not.toBe(mine.id);

    expect(() => createSubscription(db, { ...input, creationKey: "  " }, 1000)).toThrow(/nonblank/);
    expect(() => createSubscription(db, { ...input, creationKey: "x".repeat(257) }, 1000)).toThrow(/256/);
  } finally {
    db.close();
  }
});

// The cap is checked inside the transaction the receipt wraps, so a retry of an
// already-recorded creation still answers from the receipt instead of failing
// on a full session.
test("a replayed creation is honoured even when the session is at its cap", () => {
  const db = openInbox(":memory:");
  try {
    const first = createSubscription(db, input, 1000);
    for (let i = 1; i < MAX_SUBSCRIPTIONS_PER_SESSION; i++) {
      createSubscription(db, { ...input, creationKey: `filler-${i}` }, 1000);
    }
    expect(() => createSubscription(db, { ...input, creationKey: "one-too-many" }, 1000)).toThrow(/max /);
    expect(createSubscription(db, input, 1000)).toEqual(first);
  } finally {
    db.close();
  }
});
