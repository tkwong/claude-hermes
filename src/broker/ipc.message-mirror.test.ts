/**
 * Ingest-side mirror: an inbound the broker persists must also become
 * searchable in the receiving lane's own state.db.
 *
 * This is the gap that made recall_memory useless — the broker wrote every
 * prompt to its inbox.db and nothing ever copied them into the per-lane
 * `messages` table that recall actually queries.
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInbox, type InboxMeta } from "./inbox";
import { startBrokerIpc, type BrokerIpc } from "./ipc";
import { stateDbFile } from "../paths";
import { getSharedDb } from "../state/shared-db";
import { search } from "../state/repos/messages";
import type { Database } from "bun:sqlite";

let dir: string;
let laneCwd: string;
let db: Database;
let ipc: BrokerIpc;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hermes-mirror-test-"));
  laneCwd = dir;
  db = openInbox(":memory:");
  ipc = await startBrokerIpc({
    sockPath: join(dir, "broker.sock"),
    inboxDb: db,
    onReply: async () => {},
    ensureSession: async () => {},
    recycleSession: async () => {},
    markDisconnect: () => {},
    onCreateThread: async () => ({ threadId: "t", parentId: "c" }),
    verifyToken: () => true,
  });
});

afterEach(async () => {
  await ipc.close().catch(() => {});
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

function meta(msgId: string, extra: Partial<InboxMeta> = {}): InboxMeta {
  return {
    chat_id: "chan-A",
    message_id: msgId,
    user: "tester",
    user_id: "u1",
    ts: new Date().toISOString(),
    cwd: laneCwd,
    ...extra,
  };
}

/** The mirror is fired without blocking ingest, so give it a moment to land. */
async function eventually<T>(fn: () => T | Promise<T>, ms = 3000): Promise<T> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      last = err;
      if (Date.now() > deadline) throw last;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
}

test("an inbound prompt becomes searchable in the receiving lane's state.db", async () => {
  await ipc.sendInbound("thread:discord:9", "點解 recall 搵唔到嘢", meta("m1"));

  await eventually(async () => {
    const laneDb = await getSharedDb(laneCwd);
    expect(search(laneDb, "搵唔到嘢").length).toBe(1);
  });
  expect(stateDbFile(laneCwd)).toContain(laneCwd);
});

test("the undecorated text is mirrored, not the [Discord from …] wrapper", async () => {
  await ipc.sendInbound(
    "thread:discord:9",
    "[Discord from tester] Message: deploy 咗未",
    meta("m2", { raw: "deploy 咗未" }),
  );

  await eventually(async () => {
    const laneDb = await getSharedDb(laneCwd);
    const hits = search(laneDb, "deploy");
    expect(hits.length).toBe(1);
    expect(hits[0].snippet).not.toContain("Discord from");
  });
});

test("a gateway-resume duplicate does not produce a second copy", async () => {
  const m = meta("m3");
  await ipc.sendInbound("thread:discord:9", "重覆嘅嘢", m);
  await ipc.sendInbound("thread:discord:9", "重覆嘅嘢", m);

  await eventually(async () => {
    const laneDb = await getSharedDb(laneCwd);
    expect(search(laneDb, "重覆嘅嘢").length).toBe(1);
  });
});
