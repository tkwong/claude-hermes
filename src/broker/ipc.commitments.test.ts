/**
 * Commitment ledger wiring through broker IPC: a reply frame carrying
 * `commitments` writes the ledger, the next inbound to that lane carries the
 * injection block, and HERMES_COMMITMENT_LEDGER=0 disables both.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connect, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { openInbox, type InboxMeta } from "./inbox";
import { getCommitment, openCommitmentsFor } from "./commitments";
import { startBrokerIpc, frame, createFrameDecoder, type BrokerIpc } from "./ipc";

function metaFor(msgId: string): InboxMeta {
  return {
    chat_id: "chan-A",
    message_id: msgId,
    user: "tester",
    user_id: "u1",
    ts: new Date().toISOString(),
    cwd: "/tmp/projA",
  };
}

class FakeShim {
  socket: Socket;
  frames: Record<string, unknown>[] = [];
  private decode: (chunk: Buffer) => void;
  private waiters: Array<{
    pred: (m: Record<string, unknown>) => boolean;
    resolve: (m: Record<string, unknown>) => void;
  }> = [];
  connected: Promise<void>;

  constructor(sockPath: string) {
    this.decode = createFrameDecoder((m) => {
      this.frames.push(m);
      this.waiters = this.waiters.filter((w) => {
        if (w.pred(m)) {
          w.resolve(m);
          return false;
        }
        return true;
      });
    });
    this.socket = connect(sockPath);
    this.connected = new Promise<void>((resolve) => {
      this.socket.once("connect", () => resolve());
    });
    this.socket.on("data", (d: Buffer) => this.decode(d));
    this.socket.on("error", () => {});
  }

  async hello(sessionKey: string, tok: string): Promise<void> {
    await this.connected;
    this.send({ type: "hello", sessionKey, token: tok, shimPid: 1 });
  }

  send(obj: object): void {
    this.socket.write(frame(obj));
  }

  waitFor(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 3000): Promise<Record<string, unknown>> {
    const existing = this.frames.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("waitFor timeout")), timeoutMs);
      this.waiters.push({
        pred,
        resolve: (m) => {
          clearTimeout(t);
          resolve(m);
        },
      });
    });
  }

  close(): void {
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
  }
}

describe("commitment ledger over broker ipc", () => {
  let dir: string;
  let db: Database;
  let ipc: BrokerIpc;
  let sockPath: string;
  const token = "test-token";

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "hermes-ledger-test-"));
    db = openInbox(":memory:");
    sockPath = join(dir, "broker.sock");
    ipc = await startBrokerIpc({
      sockPath,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
    });
  });

  afterEach(async () => {
    delete process.env.HERMES_COMMITMENT_LEDGER;
    await ipc.close().catch(() => {});
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("reply commitments land in ledger; next inbound injects them; done+evidence clears", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s1", token);
    await shim.waitFor((m) => m.type === "hello_ack");

    const first = await ipc.sendInbound("s1", "please do the thing", metaFor("m1"));
    const inbound1 = await shim.waitFor((m) => m.type === "inbound" && m.seq === first.seq);
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: first.seq });
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: first.seq });
    expect(inbound1.content).toBe("please do the thing"); // nothing owed yet

    shim.send({
      type: "reply",
      rpcId: "r1",
      chat_id: "chan-A",
      text: "started",
      final: true,
      completed_seqs: [first.seq],
      commitments: [{ id: "task-1", title: "do the thing", status: "open" }],
    });
    const ack1 = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "r1");
    expect(ack1.ok).toBe(true);
    expect(openCommitmentsFor(db, "s1").map((c) => c.id)).toEqual(["task-1"]);

    const second = await ipc.sendInbound("s1", "any update?", metaFor("m2"));
    const inbound2 = await shim.waitFor((m) => m.type === "inbound" && m.seq === second.seq);
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: second.seq });
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: second.seq });
    expect(String(inbound2.content)).toContain("any update?");
    expect(String(inbound2.content)).toContain("[task-1]");
    expect(String(inbound2.content)).toContain("do the thing");

    shim.send({
      type: "reply",
      rpcId: "r2",
      chat_id: "chan-A",
      text: "done",
      final: true,
      completed_seqs: [second.seq],
      commitments: [{ id: "task-1", title: "do the thing", status: "done", evidence: "commit abc123" }],
    });
    await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "r2");
    expect(getCommitment(db, "task-1")?.status).toBe("done");

    const third = await ipc.sendInbound("s1", "thanks", metaFor("m3"));
    const inbound3 = await shim.waitFor((m) => m.type === "inbound" && m.seq === third.seq);
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: third.seq });
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: third.seq });
    expect(inbound3.content).toBe("thanks"); // closed commitments stop injecting
    shim.close();
  });

  test("old lane reply without commitments field is unaffected", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s1", token);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rec = await ipc.sendInbound("s1", "hi", metaFor("m1"));
    await shim.waitFor((m) => m.type === "inbound" && m.seq === rec.seq);
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: rec.seq });
    shim.send({
      type: "reply",
      rpcId: "r1",
      chat_id: "chan-A",
      text: "hello",
      final: true,
      completed_seqs: [rec.seq],
    });
    const ack = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "r1");
    expect(ack.ok).toBe(true);
    expect(openCommitmentsFor(db, "s1")).toEqual([]);
    shim.close();
  });

  test("flag off: no ledger writes, no injection", async () => {
    process.env.HERMES_COMMITMENT_LEDGER = "0";
    const shim = new FakeShim(sockPath);
    await shim.hello("s1", token);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rec = await ipc.sendInbound("s1", "hi", metaFor("m1"));
    await shim.waitFor((m) => m.type === "inbound" && m.seq === rec.seq);
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: rec.seq });
    shim.send({
      type: "reply",
      rpcId: "r1",
      chat_id: "chan-A",
      text: "started",
      final: true,
      completed_seqs: [rec.seq],
      commitments: [{ id: "task-1", title: "do the thing", status: "open" }],
    });
    const ack = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "r1");
    expect(ack.ok).toBe(true);
    expect(getCommitment(db, "task-1")).toBeNull();

    const next = await ipc.sendInbound("s1", "update?", metaFor("m2"));
    const inbound = await shim.waitFor((m) => m.type === "inbound" && m.seq === next.seq);
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: next.seq });
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: next.seq });
    expect(inbound.content).toBe("update?");
    shim.close();
  });

  test("runtime gate: date title without due_at rejected via ack error + next injection; resubmit with due_at stored; due-soon reminded", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s1", token);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rec = await ipc.sendInbound("s1", "hi", metaFor("m1"));
    await shim.waitFor((m) => m.type === "inbound" && m.seq === rec.seq);
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: rec.seq });
    shim.send({
      type: "reply",
      rpcId: "r1",
      chat_id: "chan-A",
      text: "started",
      final: true,
      completed_seqs: [rec.seq],
      commitments: [{ id: "g1", title: "submit by 2026-12-31", status: "open" }],
    });
    const ack = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "r1");
    expect(ack.ok).toBe(true); // egress succeeded
    expect(String(ack.error)).toContain("due_at");
    expect(getCommitment(db, "g1")).toBeNull();

    const next = await ipc.sendInbound("s1", "update?", metaFor("m2"));
    const inbound = await shim.waitFor((m) => m.type === "inbound" && m.seq === next.seq);
    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: next.seq });
    expect(String(inbound.content)).toContain("REJECTED");
    shim.send({
      type: "reply",
      rpcId: "r2",
      chat_id: "chan-A",
      text: "fixed",
      final: true,
      completed_seqs: [next.seq],
      commitments: [
        { id: "g1", title: "submit by 2026-12-31", status: "open", due_at: Date.now() + 3600_000 },
      ],
    });
    const ack2 = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "r2");
    expect(ack2.error).toBeUndefined();
    expect(getCommitment(db, "g1")?.dueAt).not.toBeNull();

    const third = await ipc.sendInbound("s1", "again", metaFor("m3"));
    const inbound3 = await shim.waitFor((m) => m.type === "inbound" && m.seq === third.seq);
    expect(String(inbound3.content)).toContain("due soon");
    shim.close();
  });
});
