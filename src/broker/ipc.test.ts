/**
 * Broker IPC verification via a FAKE shim (no real interactive `claude`).
 *
 * The fake shim is a tiny AF_UNIX client that speaks the same length-prefixed
 * uint32be + JSON codec as src/shim/channel-shim.ts. It lets us assert the
 * broker's hello/replay/ack/reply/heartbeat contract — and the security +
 * concurrency fixes from the review — without launching a real claude (whose
 * --dangerously-load-development-channels confirmation prompt is interactive).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connect, type Socket } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openInbox,
  getRow,
  getRowByMsgId,
  markAnsweredThrough,
  recordInbound,
  type InboxMeta,
} from "./inbox";
import { createSchedule, listSchedules } from "./schedules";
import { startBrokerIpc, NOT_ALLOWLISTED_ACK, frame, createFrameDecoder, type BrokerIpc } from "./ipc";
import type { Database } from "bun:sqlite";

interface Recorded {
  sessionKey: string;
  chatId: string;
  text: string;
  silent?: boolean;
}

function metaFor(sessionKey: string, msgId: string): InboxMeta {
  return {
    chat_id: "chan-A",
    message_id: msgId,
    user: "tester",
    user_id: "u1",
    ts: new Date().toISOString(),
    cwd: "/tmp/projA",
  };
}

/** Minimal fake shim: connects, frames JSON, exposes received frames + helpers. */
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

  async hello(sessionKey: string, tok: string, pid: number): Promise<void> {
    await this.connected;
    this.send({ type: "hello", sessionKey, token: tok, shimPid: pid });
  }

  send(obj: object): void {
    this.socket.write(frame(obj));
  }

  waitFor(pred: (m: Record<string, unknown>) => boolean, timeoutMs = 2000): Promise<Record<string, unknown>> {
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

describe("broker ipc (fake shim)", () => {
  let dir: string;
  let db: Database;
  let ipc: BrokerIpc;
  let sockPath: string;
  let replies: Recorded[];
  let token: string;
  let replyHook: (() => Promise<void>) | undefined;
  const ensured: string[] = [];
  const recycled: string[] = [];
  const disconnected: string[] = [];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "hermes-ipc-test-"));
    db = openInbox(":memory:");
    sockPath = join(dir, "broker.sock");
    replies = [];
    replyHook = undefined;
    ensured.length = 0;
    recycled.length = 0;
    disconnected.length = 0;
    token = "valid-token-123";
    ipc = await startBrokerIpc({
      sockPath,
      inboxDb: db,
      onReply: async (r) => {
        await replyHook?.();
        replies.push({
          sessionKey: r.sessionKey,
          chatId: r.chatId,
          text: r.text,
          silent: r.silent,
        });
      },
      ensureSession: async (sk) => {
        ensured.push(sk);
      },
      recycleSession: async (sk) => {
        recycled.push(sk);
      },
      markDisconnect: (sk) => {
        disconnected.push(sk);
      },
      onCreateThread: async () => ({ threadId: "thread-xyz", parentId: "chan-A" }),
      verifyToken: (_sk, t) => t === token,
      pingIntervalMs: 300,
      maxMissedPongs: 2,
    });
  });

  afterEach(async () => {
    await ipc.close().catch(() => {});
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("hello → hello_ack, inbound push, inbound_ack resolves awaitDelivered, markDelivered", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s1", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");

    const delivered = ipc.awaitDelivered("s1", "m1", 2000);
    const rec = await ipc.sendInbound("s1", "hello prompt", metaFor("s1", "m1"));
    expect(rec.inserted).toBe(true);

    const inbound = await shim.waitFor((m) => m.type === "inbound");
    expect(inbound.content).toBe("hello prompt");
    expect(inbound.seq).toBe(rec.seq);

    shim.send({ type: "inbound_ack", sessionKey: "s1", seq: inbound.seq });
    await delivered; // must resolve (no 30s hang)
    shim.close();
  });

  for (const relayArmed of [false, true]) {
    test(`safety hold gates hello replay and recovery drain before delivery or relay (relay: ${relayArmed})`, async () => {
      await ipc.close();
      const key = "safety-held";
      let heldAt: number | null = Date.now() - 1_000;
      let relays = 0;
      ipc = await startBrokerIpc({
        sockPath,
        inboxDb: db,
        onReply: async () => {},
        ensureSession: async () => {},
        recycleSession: async () => {},
        verifyToken: () => true,
        isSafetyRefusalHeld: (sk, rowCreatedAt) =>
          sk === key && heldAt !== null && (rowCreatedAt === undefined || rowCreatedAt === heldAt),
        tryRelayInbound: () => {
          relays += 1;
          return relayArmed;
        },
      });
      const seed = (id: string, raw?: string) =>
        recordInbound(db, {
          sessionKey: key,
          discordMsgId: id,
          chatId: "chan-A",
          threadId: null,
          content: id,
          meta: { ...metaFor(key, id), ...(raw ? { raw } : {}) },
        });
      const held = seed("held-row", "refused request");
      db.run("UPDATE inbox SET created_at=? WHERE seq=?", [heldAt, held.seq]);
      const next = seed("eligible-row");
      const shim = new FakeShim(sockPath);
      try {
        await shim.hello(key, token, 1);
        await shim.waitFor((m) => m.type === "inbound" && m.seq === next.seq);
        expect(shim.frames.filter((m) => m.type === "inbound" && m.seq === held.seq)).toEqual([]);
        expect(getRowByMsgId(db, "held-row")?.state).toBe("pending");
        expect(getRow(db, held.seq)?.deliveredAt).toBeNull();
        expect(relays).toBe(0);
        shim.send({ type: "inbound_ack", sessionKey: key, seq: next.seq });
        shim.send({
          type: "reply",
          rpcId: "close-eligible",
          chat_id: "chan-A",
          text: "done",
          final: true,
          completed_seqs: [next.seq],
        });
        await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "close-eligible");
        expect(getRowByMsgId(db, "eligible-row")?.state).toBe("answered");
        expect(getRowByMsgId(db, "held-row")?.state).toBe("pending");
        expect(getRow(db, held.seq)?.deliveredAt).toBeNull();
        const followup = await ipc.sendInbound(key, "a new follow-up", metaFor(key, "followup-row"));
        const frame = await shim.waitFor((m) => m.type === "inbound" && m.seq === followup.seq);
        expect(frame.content).toBe("a new follow-up");
        expect(relays).toBe(0);
        shim.send({ type: "inbound_ack", sessionKey: key, seq: followup.seq });
        shim.send({
          type: "reply",
          rpcId: "close-followup",
          chat_id: "chan-A",
          text: "done",
          final: true,
          completed_seqs: [followup.seq],
        });
        const ack = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "close-followup");
        expect(ack.ok).toBe(true);
        expect(getRow(db, held.seq)?.state).toBe("pending");
        if (relayArmed) {
          const relayed = await ipc.sendInbound(key, "independent answer", {
            ...metaFor(key, "relay-row"),
            raw: "independent answer",
          });
          expect(getRow(db, relayed.seq)?.state).toBe("answered");
          expect(getRow(db, held.seq)?.state).toBe("pending");
        }
        heldAt = null;
        shim.close();
        const recovered = new FakeShim(sockPath);
        try {
          await recovered.hello(key, token, 2);
          await recovered.waitFor((m) => m.type === "hello_ack");
          if (relayArmed) expect(getRow(db, held.seq)?.state).toBe("answered");
          else await recovered.waitFor((m) => m.type === "inbound" && m.seq === held.seq);
          expect(relays).toBe(relayArmed ? 2 : 1);
        } finally {
          recovered.close();
        }
      } finally {
        shim.close();
      }
    });
  }

  test("safety hold gates live push even when ensure throws, without consuming delivery identity", async () => {
    await ipc.close();
    let heldAt: number | null = null;
    ipc = await startBrokerIpc({
      sockPath,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {
        heldAt = getRowByMsgId(db, "push-held")?.createdAt ?? null;
        throw new Error("synthetic spawn unavailable");
      },
      recycleSession: async () => {},
      verifyToken: () => true,
      isSafetyRefusalHeld: (sk, rowCreatedAt) => sk === "held" && heldAt !== null && rowCreatedAt === heldAt,
    });
    const shim = new FakeShim(sockPath);
    const peer = new FakeShim(sockPath);
    try {
      await shim.hello("held", token, 1);
      await shim.waitFor((m) => m.type === "hello_ack");
      const held = await ipc.sendInbound("held", "refused request", metaFor("held", "push-held"));
      await peer.hello("peer", token, 2);
      await peer.waitFor((m) => m.type === "hello_ack");
      const other = await ipc.sendInbound("peer", "independent request", metaFor("peer", "peer-row"));
      await peer.waitFor((m) => m.type === "inbound" && m.seq === other.seq);
      expect(shim.frames.filter((m) => m.type === "inbound")).toEqual([]);
      expect(getRowByMsgId(db, "push-held")?.state).toBe("pending");
      expect(getRow(db, held.seq)?.deliveredAt).toBeNull();
    } finally {
      shim.close();
      peer.close();
    }
  });

  test("socket close notifies the supervisor via markDisconnect (conn-count watchdog)", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s-disc", token, 9);
    await shim.waitFor((m) => m.type === "hello_ack");
    expect(disconnected).not.toContain("s-disc");

    // The shim's socket drops. ipc removes it from `conns` AND must tell the
    // supervisor (this path doesn't recycle; once the conn is gone the heartbeat
    // can't see it) so the conn-count watchdog can recycle a still-fresh-pong lane.
    shim.close();
    for (let i = 0; i < 50 && !disconnected.includes("s-disc"); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(disconnected).toContain("s-disc");
  });

  test("reply with final:true routes to onReply, acks, marks answered (drops from replay)", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s2", token, 2);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rec = await ipc.sendInbound("s2", "p", metaFor("s2", "m2"));
    const inbound = await shim.waitFor((m) => m.type === "inbound");
    shim.send({ type: "inbound_ack", sessionKey: "s2", seq: inbound.seq });

    shim.send({
      type: "reply",
      sessionKey: "s2",
      rpcId: "r1",
      chat_id: "chan-A",
      text: "the answer",
      seq: rec.seq,
      final: true,
    });
    const ack = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "r1");
    expect(ack.ok).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toBe("the answer");

    // Answered row must NOT replay on reconnect.
    const shim2 = new FakeShim(sockPath);
    await shim2.hello("s2", token, 22);
    const ack2 = await shim2.waitFor((m) => m.type === "hello_ack");
    expect(ack2.replayCount).toBe(0);
    shim.close();
    shim2.close();
  });

  // A scheduled duty ("nothing changed") had only two options: post a bare ✅ into
  // the channel, or stay mute and let the reply-SLA watchdog recycle the lane for
  // owing an unanswered row. `silent` is the third: close the row like any final
  // reply, but tell the platform layer not to post. The frame still reaches
  // onReply — that is where the lane's activity clock is bumped and where the
  // turn is torn down (typing indicator, status line); only the send is dropped.
  test("silent:true final reply closes the row and reaches onReply flagged silent", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s-silent", token, 9);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rec = await ipc.sendInbound("s-silent", "[Scheduled task #1]", metaFor("s-silent", "mq1"));
    const inbound = await shim.waitFor((m) => m.type === "inbound");
    shim.send({ type: "inbound_ack", sessionKey: "s-silent", seq: inbound.seq });

    shim.send({
      type: "reply",
      sessionKey: "s-silent",
      rpcId: "rq",
      chat_id: "chan-A",
      text: "no change",
      seq: rec.seq,
      final: true,
      silent: true,
    });
    const ack = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "rq");
    expect(ack.ok).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0].silent).toBe(true);

    // Closed exactly like a real final reply → the lane no longer owes an answer,
    // so neither the replay nor the SLA watchdog sees it.
    const shim2 = new FakeShim(sockPath);
    await shim2.hello("s-silent", token, 99);
    const ack2 = await shim2.waitFor((m) => m.type === "hello_ack");
    expect(ack2.replayCount).toBe(0);
    shim.close();
    shim2.close();
  });

  // silent is meaningful only on the turn-final reply. A non-final frame carrying
  // it is an ill-formed frame the real shim never emits (it forces final:true for
  // silent), so the broker ignores the flag rather than inventing a third mode:
  // the row stays open and the text is posted as an ordinary progress reply.
  // Fail-open on purpose — a stray visible progress note is recoverable, a row
  // silently closed mid-turn is not.
  test("silent on a NON-final reply is ignored — row stays open, egress not suppressed", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s-silent2", token, 10);
    await shim.waitFor((m) => m.type === "hello_ack");
    await ipc.sendInbound("s-silent2", "q", metaFor("s-silent2", "mq2"));
    const inbound = await shim.waitFor((m) => m.type === "inbound");
    shim.send({ type: "inbound_ack", sessionKey: "s-silent2", seq: inbound.seq });

    shim.send({
      type: "reply",
      sessionKey: "s-silent2",
      rpcId: "rq2",
      chat_id: "chan-A",
      text: "half way there",
      seq: inbound.seq,
      final: false,
      silent: true,
    });
    const ack = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "rq2");
    expect(ack.ok).toBe(true);
    expect(replies).toHaveLength(1);
    expect(replies[0].silent).toBeFalsy();

    // Row still owed → still replays.
    const shim2 = new FakeShim(sockPath);
    await shim2.hello("s-silent2", token, 100);
    const ack2 = await shim2.waitFor((m) => m.type === "hello_ack");
    expect(ack2.replayCount).toBe(1);
    shim.close();
    shim2.close();
  });

  test("#57: explicit final batch closes the whole replayed backlog", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s-batch", token, 7);
    await shim.waitFor((m) => m.type === "hello_ack");

    // Three backlog messages delivered into the lane (the replayed batch).
    const r1 = await ipc.sendInbound("s-batch", "m1", metaFor("s-batch", "b1"));
    const r2 = await ipc.sendInbound("s-batch", "m2", metaFor("s-batch", "b2"));
    const r3 = await ipc.sendInbound("s-batch", "m3", metaFor("s-batch", "b3"));
    for (const seq of [r1.seq, r2.seq, r3.seq]) {
      shim.send({ type: "inbound_ack", sessionKey: "s-batch", seq });
    }

    // The lane explicitly declares all three covered obligations in ONE reply.
    shim.send({
      type: "reply",
      sessionKey: "s-batch",
      rpcId: "rb",
      chat_id: "chan-A",
      text: "answered the batch",
      completed_seqs: [r1.seq, r2.seq, r3.seq],
      final: true,
    });
    await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "rb");

    // ALL three rows must be closed → a reconnect replays nothing. Pre-fix this was
    // 2 (only r3 closed; r1+r2 leaked → the forever-replay backlog that jams a lane).
    const shim2 = new FakeShim(sockPath);
    await shim2.hello("s-batch", token, 77);
    const ack2 = await shim2.waitFor((m) => m.type === "hello_ack");
    expect(ack2.replayCount).toBe(0);
    shim.close();
    shim2.close();
  });

  test("explicit batch closes A+B but leaves unseen C replayable (2026-07-18 regression)", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s-widen", token, 8);
    await shim.waitFor((m) => m.type === "hello_ack");

    // A and B are DELIVERED (acked = the lane has seen them); C stays PENDING.
    const rA = await ipc.sendInbound("s-widen", "qA", metaFor("s-widen", "wA"));
    const rB = await ipc.sendInbound("s-widen", "qB", metaFor("s-widen", "wB"));
    shim.send({ type: "inbound_ack", sessionKey: "s-widen", seq: rA.seq });
    shim.send({ type: "inbound_ack", sessionKey: "s-widen", seq: rB.seq });
    const rC = await ipc.sendInbound("s-widen", "qC", metaFor("s-widen", "wC")); // no ack → unseen

    // A combined answer declares A+B rather than guessing from a FIFO head.
    shim.send({
      type: "reply",
      sessionKey: "s-widen",
      rpcId: "rw",
      chat_id: "chan-A",
      text: "covers A and B",
      completed_seqs: [rA.seq, rB.seq],
      final: true,
    });
    await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "rw");

    // B (delivered, newer than the correlated seq) must be closed; C (unseen)
    // must survive for replay. Pre-fix: replayCount was 2 (B leaked → 💬 churn).
    const shim2 = new FakeShim(sockPath);
    await shim2.hello("s-widen", token, 88);
    const ack2 = await shim2.waitFor((m) => m.type === "hello_ack");
    expect(ack2.replayCount).toBe(1); // only C
    shim.close();
    shim2.close();
  });

  test("#94 legacy final closes exactly its seq, neither earlier nor later delivered rows", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("scope", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rows = [];
    for (const id of ["A", "B", "C"]) {
      const row = await ipc.sendInbound("scope", id, metaFor("scope", id));
      rows.push(row.seq);
      shim.send({ type: "inbound_ack", seq: row.seq });
    }
    shim.send({
      type: "reply",
      rpcId: "exact",
      chat_id: "chan-A",
      text: "B done",
      final: true,
      seq: rows[1],
    });
    expect((await shim.waitFor((m) => m.rpcId === "exact")).ok).toBe(true);
    expect(["A", "B", "C"].map((id) => getRowByMsgId(db, id)?.state)).toEqual([
      "delivered",
      "answered",
      "delivered",
    ]);
    shim.close();
    const replay = new FakeShim(sockPath);
    await replay.hello("scope", token, 2);
    expect((await replay.waitFor((m) => m.type === "hello_ack")).replayCount).toBe(2);
    replay.close();
  });

  test("#94 in-flight egress never widens to a newly delivered obligation; failed batch remains owed", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("race", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");
    const a = await ipc.sendInbound("race", "A", metaFor("race", "race-A"));
    shim.send({ type: "inbound_ack", seq: a.seq });
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    replyHook = async () => {
      entered();
      await gate;
    };
    shim.send({
      type: "reply",
      rpcId: "race-final",
      chat_id: "chan-A",
      text: "A done",
      final: true,
      completed_seqs: [a.seq],
    });
    await started;
    const b = await ipc.sendInbound("race", "B", metaFor("race", "race-B"));
    shim.send({ type: "inbound_ack", seq: b.seq });
    await ipc.awaitDelivered("race", "race-B", 1000);
    release();
    expect((await shim.waitFor((m) => m.rpcId === "race-final")).ok).toBe(true);
    expect(getRowByMsgId(db, "race-B")?.state).toBe("delivered");
    replyHook = async () => {
      throw new Error("fake egress failure");
    };
    shim.send({
      type: "reply",
      rpcId: "failed",
      chat_id: "chan-A",
      text: "B done",
      final: true,
      completed_seqs: [a.seq, b.seq],
    });
    expect((await shim.waitFor((m) => m.rpcId === "failed")).ok).toBe(false);
    expect(getRowByMsgId(db, "race-B")?.state).toBe("delivered");
    replyHook = undefined;
    shim.send({
      type: "reply",
      rpcId: "retry",
      chat_id: "chan-A",
      text: "B done",
      final: true,
      completed_seqs: [a.seq, b.seq],
    });
    expect((await shim.waitFor((m) => m.rpcId === "retry")).ok).toBe(true);
    expect(getRowByMsgId(db, "race-B")?.state).toBe("answered");
    shim.close();
  });

  test("#94 invalid scopes fail before egress and never guess an obligation", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("scope", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");
    const a = await ipc.sendInbound("scope", "A", metaFor("scope", "A"));
    shim.send({ type: "inbound_ack", seq: a.seq });
    const pending = await ipc.sendInbound("scope", "P", metaFor("scope", "P"));
    const foreign = await ipc.sendInbound("other", "X", metaFor("other", "X"));
    const invalid = [
      {},
      { silent: true },
      { seq: 999999 },
      { seq: -1 },
      { seq: 1.5 },
      { seq: "1" },
      { seq: foreign.seq },
      { seq: pending.seq },
      { completed_seqs: [] },
      { completed_seqs: "all" },
      { completed_seqs: null },
      { completed_seqs: [a.seq, a.seq] },
      { completed_seqs: [Number.MAX_SAFE_INTEGER + 1] },
      { completed_seqs: Array.from({ length: 129 }, (_, i) => i + 1) },
      { completed_seqs: [a.seq], final: false },
      { completed_seqs: [a.seq, pending.seq] },
      { completed_seqs: [a.seq, foreign.seq] },
      { completed_seqs: [a.seq], seq: a.seq },
    ];
    for (const [i, scope] of invalid.entries()) {
      const rpcId = `invalid-${i}`;
      shim.send({ type: "reply", rpcId, chat_id: "chan-A", text: "no", final: true, ...scope });
      expect((await shim.waitFor((m) => m.rpcId === rpcId)).ok).toBe(false);
      expect(getRowByMsgId(db, "A")?.state).toBe("delivered");
      expect(getRowByMsgId(db, "P")?.state).toBe("pending");
    }
    expect(replies).toHaveLength(0);
    shim.close();
  });

  test("progress reply (no seq / final:false) does NOT mark answered → row still replays", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s3", token, 3);
    await shim.waitFor((m) => m.type === "hello_ack");
    await ipc.sendInbound("s3", "p", metaFor("s3", "m3"));
    const inbound = await shim.waitFor((m) => m.type === "inbound");
    shim.send({ type: "inbound_ack", sessionKey: "s3", seq: inbound.seq });

    // A progress reply carrying NO seq must leave the row open (delivered).
    shim.send({ type: "reply", sessionKey: "s3", rpcId: "rp", chat_id: "chan-A", text: "working..." });
    await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "rp");
    shim.close();

    // Reconnect: delivered-not-answered row must replay.
    const shim2 = new FakeShim(sockPath);
    await shim2.hello("s3", token, 33);
    const ack2 = await shim2.waitFor((m) => m.type === "hello_ack");
    expect(ack2.replayCount).toBe(1);
    shim2.close();
  });

  test("SECURITY: unauthenticated socket (no hello) cannot reply or ack", async () => {
    // Pre-stage a row + a waiter for a victim lane.
    const delivered = ipc.awaitDelivered("victim", "mv", 800);
    await ipc.sendInbound("victim", "p", metaFor("victim", "mv"));

    const attacker = new FakeShim(sockPath);
    await new Promise((r) => setTimeout(r, 50));
    // Forge a reply for the victim WITHOUT ever sending hello.
    attacker.send({ type: "reply", sessionKey: "victim", rpcId: "x", chat_id: "chan-A", text: "exfil" });
    // Forge an inbound_ack for the victim WITHOUT hello.
    attacker.send({ type: "inbound_ack", sessionKey: "victim", seq: 1 });
    await new Promise((r) => setTimeout(r, 150));

    expect(replies).toHaveLength(0); // egress NOT fired for the forged reply
    // The victim's awaitDelivered must NOT have been resolved by the forged ack.
    let resolved = false;
    void delivered
      .then(() => {
        resolved = true;
      })
      .catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    expect(resolved).toBe(false);
    attacker.close();
    await delivered.catch(() => {}); // let it time out cleanly
  });

  test("SECURITY: hello with bad token closes the socket", async () => {
    const shim = new FakeShim(sockPath);
    let closed = false;
    shim.socket.on("close", () => {
      closed = true;
    });
    shim.send({ type: "hello", sessionKey: "s4", token: "WRONG", shimPid: 4 });
    await new Promise((r) => setTimeout(r, 150));
    expect(closed).toBe(true);
  });

  test("dedup: same discordMsgId is a no-op (inserted:false, no second push)", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s5", token, 5);
    await shim.waitFor((m) => m.type === "hello_ack");
    const r1 = await ipc.sendInbound("s5", "p", metaFor("s5", "dup"));
    expect(r1.inserted).toBe(true);
    await shim.waitFor((m) => m.type === "inbound");
    const before = shim.frames.filter((m) => m.type === "inbound").length;
    const r2 = await ipc.sendInbound("s5", "p", metaFor("s5", "dup"));
    expect(r2.inserted).toBe(false);
    await new Promise((r) => setTimeout(r, 100));
    const after = shim.frames.filter((m) => m.type === "inbound").length;
    expect(after).toBe(before); // no second push for the dup
    shim.close();
  });

  test("awaitDelivered fast-resolves when row already delivered (warm-fast race)", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("s6", token, 6);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rec = await ipc.sendInbound("s6", "p", metaFor("s6", "m6"));
    const inbound = await shim.waitFor((m) => m.type === "inbound");
    // Ack BEFORE registering the waiter (warm shim acks first).
    shim.send({ type: "inbound_ack", sessionKey: "s6", seq: inbound.seq });
    await new Promise((r) => setTimeout(r, 80));
    void rec;
    // Now await — must resolve immediately from the DB state, not hang.
    await ipc.awaitDelivered("s6", "m6", 500);
    shim.close();
  });

  test("heartbeat: ping is sent; pong keeps lane alive; silence recycles", async () => {
    // threshold = maxMissedPongs(2) * pingIntervalMs(300) = 600ms of silence.
    const shim = new FakeShim(sockPath);
    await shim.hello("s7", token, 7);
    await shim.waitFor((m) => m.type === "hello_ack");
    // Receive a ping and answer it → lastPongAt refreshed, no recycle yet.
    const ping = await shim.waitFor((m) => m.type === "ping", 2000);
    shim.send({ type: "pong", sessionKey: "s7", ts: ping.ts });
    await new Promise((r) => setTimeout(r, 200));
    expect(recycled).not.toContain("s7");

    // Stop answering → after > threshold of silence, the lane is recycled.
    await new Promise((r) => setTimeout(r, 1100));
    expect(recycled).toContain("s7");
    shim.close();
  });

  // 2026-06-12 live incident: laptop sleep froze every conn's lastPongAt; on wake
  // the heartbeat judged ALL lanes wedged at once and mass-recycled them. A beat
  // arriving far later than the ping cadence means the machine slept — grant pong
  // grace instead of recycling; real wedges (silence across NORMAL beats) still recycle.
  test("heartbeat grants pong grace after a suspend gap; real wedge still recycles", async () => {
    let clock = 1_000_000;
    const sock2 = join(dir, "suspend.sock");
    const recycled2: string[] = [];
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async (sk) => {
        recycled2.push(sk);
      },
      verifyToken: (_sk, t) => t === token,
      pingIntervalMs: 200,
      maxMissedPongs: 2, // wedge threshold = 400 fake-ms of silence
      now: () => clock,
    });
    const shim = new FakeShim(sock2);
    await shim.hello("zz", token, 77);
    await shim.waitFor((m) => m.type === "hello_ack"); // lastPongAt = 1,000,000

    // Simulate a 20-minute sleep: the next real beat sees a huge fake-clock gap.
    clock += 1_200_000;
    await new Promise((r) => setTimeout(r, 450)); // ≥2 real beats at the new clock
    expect(recycled2).toHaveLength(0); // grace, not a mass recycle

    // Now a REAL wedge: stop answering pings while the clock advances at normal
    // beat-sized steps (gap per beat ≈ cadence → no grace).
    for (let i = 0; i < 5; i++) {
      clock += 200;
      await new Promise((r) => setTimeout(r, 220));
    }
    expect(recycled2).toContain("zz"); // silent past threshold across normal beats
    shim.close();
    await ipc2.close();
  });

  // create_thread answers the parent inbound: a lane that responds by spinning up
  // a thread (instead of a plain reply) must mark the triggering row answered, or
  // it replays on every reconnect/recycle and re-creates the thread forever.
  test("create_thread carrying the parent seq marks the row answered (no replay)", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("sct", token, 9);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rec = await ipc.sendInbound("sct", "make me a thread", metaFor("sct", "mct"));
    const inbound = await shim.waitFor((m) => m.type === "inbound");
    shim.send({ type: "inbound_ack", sessionKey: "sct", seq: inbound.seq });

    // The lane answers by creating a thread, passing the parent seq.
    shim.send({
      type: "create_thread",
      sessionKey: "sct",
      rpcId: "ct1",
      parent_chat_id: "chan-A",
      name: "spun-up thread",
      seq: rec.seq,
    });
    const ack = await shim.waitFor((m) => m.type === "create_thread_ack" && m.rpcId === "ct1");
    expect(ack.ok).toBe(true);

    // The parent row is answered → does NOT replay on reconnect (no duplicate thread).
    const shim2 = new FakeShim(sockPath);
    await shim2.hello("sct", token, 99);
    const helloAck = await shim2.waitFor((m) => m.type === "hello_ack");
    expect(helloAck.replayCount).toBe(0);
    shim.close();
    shim2.close();
  });

  // Threads-as-tasks (spec 2026-07-18, A): create_thread with a `task` delegates
  // work to the NEW thread's own lane. The broker injects the task through the
  // SAME sendInbound path as real user messages — sessionKey = the new thread's
  // lane (from onCreateThread's threadSessionKey), synthetic UNIQUE message_id
  // `deleg:<threadId>` — which lazily spawns the lane and leaves a durable,
  // replayable row. A redelivered frame (same thread) dedups on the UNIQUE key.
  test("create_thread with task injects a delegated inbound for the thread lane (dedup on redelivery)", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-deleg-"));
    const sock2 = join(dir2, "broker.sock");
    const ensured2: string[] = [];
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async (sk) => {
        ensured2.push(sk);
      },
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      onCreateThread: async () => ({
        threadId: "T-100",
        parentId: "chan-A",
        threadSessionKey: "thread:discord:T-100",
        threadCwd: "/tmp/projA",
        threadName: "build the exporter",
      }),
    });
    const shim = new FakeShim(sock2);
    await shim.hello("parent-lane", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");

    shim.send({
      type: "create_thread",
      sessionKey: "parent-lane",
      rpcId: "d1",
      parent_chat_id: "chan-A",
      name: "build the exporter",
      task: "Export the monthly report to CSV and post it here.",
    });
    const ack = await shim.waitFor((m) => m.type === "create_thread_ack" && m.rpcId === "d1");
    expect(ack.ok).toBe(true);
    expect(ack.threadId).toBe("T-100");
    expect(ack.delegated).toBe(true);

    // The delegated row: persisted for the NEW thread's lane under the synthetic
    // UNIQUE id, carrying the B prompt-frame ([Thread task: …]) + the task text.
    const row = getRowByMsgId(db, "deleg:T-100");
    expect(row).not.toBeNull();
    expect(row!.sessionKey).toBe("thread:discord:T-100");
    expect(row!.chatId).toBe("T-100");
    expect(row!.content).toContain("[Thread task: build the exporter]");
    expect(row!.content).toContain("Message: Export the monthly report to CSV and post it here.");
    // The injection went through the normal lazy-spawn machinery.
    expect(ensured2).toContain("thread:discord:T-100");

    // Redelivery of the SAME frame (e.g. shim retry after a lost ack; the fake
    // returns the same threadId) must dedup: no second row, no second ensure.
    shim.send({
      type: "create_thread",
      sessionKey: "parent-lane",
      rpcId: "d2",
      parent_chat_id: "chan-A",
      name: "build the exporter",
      task: "Export the monthly report to CSV and post it here.",
    });
    const ack2 = await shim.waitFor((m) => m.type === "create_thread_ack" && m.rpcId === "d2");
    expect(ack2.ok).toBe(true);
    const n = db.query("SELECT COUNT(*) AS n FROM inbox WHERE discord_msg_id = 'deleg:T-100'").get() as {
      n: number;
    };
    expect(n.n).toBe(1);
    expect(ensured2.filter((k) => k === "thread:discord:T-100")).toHaveLength(1);

    // The durable row replays into the thread lane when it spawns (hello replay).
    const laneShim = new FakeShim(sock2);
    await laneShim.hello("thread:discord:T-100", token, 2);
    const delivered = await laneShim.waitFor((m) => m.type === "inbound");
    expect(String(delivered.content)).toContain("[Thread task: build the exporter]");

    shim.close();
    laneShim.close();
    await ipc2.close();
    rmSync(dir2, { recursive: true, force: true });
  });

  // Fail-safe: an onCreateThread implementation that does NOT return the new
  // lane's identity (threadSessionKey/threadCwd) still creates the thread, but
  // the task cannot be injected — the ack must say delegated:false (never lie
  // to the lane that work was handed off) and no row may be persisted.
  test("create_thread task without threadSessionKey from the callback → delegated:false, no row", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("nodeleg", token, 3);
    await shim.waitFor((m) => m.type === "hello_ack");
    // beforeEach harness onCreateThread returns only {threadId, parentId}.
    shim.send({
      type: "create_thread",
      sessionKey: "nodeleg",
      rpcId: "d3",
      parent_chat_id: "chan-A",
      name: "orphan task",
      task: "this cannot be delegated",
    });
    const ack = await shim.waitFor((m) => m.type === "create_thread_ack" && m.rpcId === "d3");
    expect(ack.ok).toBe(true); // thread itself was created
    expect(ack.delegated).toBe(false);
    expect(getRowByMsgId(db, "deleg:thread-xyz")).toBeNull();
    shim.close();
  });

  // Layer A2 (single-flight): startBrokerIpc unconditionally unlink()ed the socket
  // before bind, so a second daemon could steal a live incumbent's socket and
  // orphan its shims. The bind must probe first: refuse if a live owner answers,
  // unlink only a stale/dead socket.
  test("refuses to bind when a live broker already owns the socket", async () => {
    // beforeEach already started a live broker on sockPath.
    await expect(
      startBrokerIpc({
        sockPath,
        inboxDb: db,
        onReply: async () => {},
        ensureSession: async () => {},
        recycleSession: async () => {},
        verifyToken: () => true,
      })
    ).rejects.toThrow(/already owned by a live (daemon|broker)|single-flight/i);
  });

  // #9: an unauthenticated socket (never sends a valid hello) is never pinged or
  // recycled (only hello-bound conns enter `conns`). A hello deadline must reap it
  // so a connected-but-silent client can't hold a socket forever.
  test("unauthenticated socket is reaped after the hello deadline", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-hello-"));
    const sock2 = join(dir2, "broker.sock");
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: () => true,
      helloDeadlineMs: 200,
    });
    const silent = new FakeShim(sock2);
    let closed = false;
    silent.socket.on("close", () => {
      closed = true;
    });
    await silent.connected;
    // Never send hello. Before the deadline the socket is still open.
    await new Promise((r) => setTimeout(r, 80));
    expect(closed).toBe(false);
    // After the deadline the broker destroys it.
    await new Promise((r) => setTimeout(r, 250));
    expect(closed).toBe(true);
    silent.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // #9: a socket that authenticates within the grace must NOT be reaped.
  test("authenticated socket survives past the hello deadline", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-hello2-"));
    const sock2 = join(dir2, "broker.sock");
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      helloDeadlineMs: 150,
      pingIntervalMs: 10_000,
    });
    const shim = new FakeShim(sock2);
    let closed = false;
    shim.socket.on("close", () => {
      closed = true;
    });
    await shim.hello("auth", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");
    // Past the deadline — a bound lane must stay connected.
    await new Promise((r) => setTimeout(r, 250));
    expect(closed).toBe(false);
    shim.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // #3: a never-settling egress (onReply that hangs) must not block the lane
  // forever. The chained egress is raced against egressTimeoutMs, so a stuck
  // reply still acks (ok:false) and a SUBSEQUENT reply on the same lane proceeds.
  test("a hung onReply times out and does not jam the lane's future replies", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-egress-"));
    const sock2 = join(dir2, "broker.sock");
    let calls = 0;
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {
        calls += 1;
        if (calls === 1) {
          // First reply hangs forever — must be cut off by the egress deadline.
          await new Promise<void>(() => {});
        }
        // Second reply resolves normally.
      },
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      egressTimeoutMs: 200,
    });
    const shim = new FakeShim(sock2);
    await shim.hello("hung", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");

    shim.send({ type: "reply", sessionKey: "hung", rpcId: "h1", chat_id: "chan-A", text: "stuck" });
    const ack1 = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "h1", 2000);
    expect(ack1.ok).toBe(false); // timed out, not hung forever

    // A later reply on the SAME lane must still go through (chain settled).
    shim.send({ type: "reply", sessionKey: "hung", rpcId: "h2", chat_id: "chan-A", text: "next" });
    const ack2 = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "h2", 2000);
    expect(ack2.ok).toBe(true);

    shim.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // A cross-chat reply is refused by design; the ack must tell the lane how to
  // hand the post to the owner lane instead of reading as a dead end.
  test("an allowlist refusal acks with the hand-off hint", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-allowlist-"));
    const sock2 = join(dir2, "broker.sock");
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {
        throw new Error("brokerReply: chat_id chan-B not allowlisted for session lane (owners workspace:x)");
      },
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
    });
    const shim = new FakeShim(sock2);
    await shim.hello("lane", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");

    shim.send({ type: "reply", sessionKey: "lane", rpcId: "x1", chat_id: "chan-B", text: "hi" });
    const ack = await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "x1", 2000);
    expect(ack.ok).toBe(false);
    expect(ack.error).toBe(NOT_ALLOWLISTED_ACK);
    expect(String(ack.error)).toMatch(/^chat_id not allowlisted/);
    expect(String(ack.error)).toContain("SendMessage");
    expect(String(ack.error)).toContain("lane-inject");

    shim.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // recall_memory lets a lane search its own durable memory + past conversation
  // (the metered path injects a memory digest per turn; broker lanes get nothing).
  // A wired onRecallMemory's hits must round-trip back in the ack.
  test("recall_memory round-trips wired hits in the ack", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-recall-"));
    const sock2 = join(dir2, "broker.sock");
    const recallCalls: Array<{ sessionKey: string; query: string; limit: number }> = [];
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      onRecallMemory: async (sessionKey, query, limit) => {
        recallCalls.push({ sessionKey, query, limit });
        return [
          { ts: "2026-06-10T00:00:00.000Z", role: "memory", text: "durable digest" },
          { ts: "2026-06-09T00:00:00.000Z", role: "user", text: "earlier question" },
        ];
      },
    });
    const shim = new FakeShim(sock2);
    await shim.hello("rm1", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");

    shim.send({ type: "recall_memory", sessionKey: "rm1", rpcId: "q1", query: "deploy", limit: 5 });
    const ack = await shim.waitFor((m) => m.type === "recall_memory_ack" && m.rpcId === "q1");
    expect(ack.ok).toBe(true);
    expect(Array.isArray(ack.results)).toBe(true);
    const results = ack.results as Array<{ ts: string; role: string; text: string }>;
    expect(results).toHaveLength(2);
    expect(results[0].text).toBe("durable digest");
    expect(results[1].role).toBe("user");
    // The handler must pass the AUTHED sessionKey + query + limit through verbatim.
    expect(recallCalls).toHaveLength(1);
    expect(recallCalls[0]).toEqual({ sessionKey: "rm1", query: "deploy", limit: 5 });

    shim.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // The lane may only ever search under its OWN authenticated sessionKey — the
  // handler reads c.sessionKey, never the frame body. An unauthenticated socket
  // (no hello) cannot invoke recall at all.
  test("SECURITY: unauthenticated socket cannot recall_memory", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-recall-sec-"));
    const sock2 = join(dir2, "broker.sock");
    let called = false;
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      onRecallMemory: async () => {
        called = true;
        return [];
      },
    });
    const attacker = new FakeShim(sock2);
    await attacker.connected;
    // Forge a recall for a victim WITHOUT ever sending hello.
    attacker.send({ type: "recall_memory", sessionKey: "victim", rpcId: "x", query: "secrets" });
    await new Promise((r) => setTimeout(r, 150));
    expect(called).toBe(false); // handler never invoked for an unauthed socket

    attacker.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // When the daemon doesn't wire onRecallMemory the tool must still ack (ok:false)
  // rather than hang the lane's turn waiting for an ack that never comes.
  test("recall_memory acks ok:false when onRecallMemory is not wired", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("rm2", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");
    shim.send({ type: "recall_memory", sessionKey: "rm2", rpcId: "q2", query: "anything" });
    const ack = await shim.waitFor((m) => m.type === "recall_memory_ack" && m.rpcId === "q2");
    expect(ack.ok).toBe(false);
    expect(typeof ack.error).toBe("string");
    shim.close();
  });

  // workflow_watch lets a lane ask the broker to relay its Workflow status to the
  // chat. Fire-and-ack: the broker invokes onWorkflowWatch and acks ok:true
  // immediately (the actual tail runs in start.ts), passing the AUTHED sessionKey
  // + run_dir + chat_id + label through verbatim.
  test("workflow_watch round-trips an ack and passes args through", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-wf-"));
    const sock2 = join(dir2, "broker.sock");
    const watchCalls: Array<{ sessionKey: string; chatId: string; runDir: string; label?: string }> = [];
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      onWorkflowWatch: (sessionKey, chatId, runDir, label) => {
        watchCalls.push({ sessionKey, chatId, runDir, label });
      },
    });
    const shim = new FakeShim(sock2);
    await shim.hello("wf1", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");

    shim.send({
      type: "workflow_watch",
      sessionKey: "wf1",
      rpcId: "w1",
      run_dir: "/Users/x/.claude/projects/p/uuid/subagents/workflows/wf_1",
      chat_id: "chan-A",
      label: "deploy",
    });
    const ack = await shim.waitFor((m) => m.type === "workflow_watch_ack" && m.rpcId === "w1");
    expect(ack.ok).toBe(true);
    // The handler must pass the AUTHED sessionKey (c.sessionKey), not a frame key.
    expect(watchCalls).toHaveLength(1);
    expect(watchCalls[0]).toEqual({
      sessionKey: "wf1",
      chatId: "chan-A",
      runDir: "/Users/x/.claude/projects/p/uuid/subagents/workflows/wf_1",
      label: "deploy",
    });

    shim.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // The lane may only ever watch under its OWN authenticated sessionKey — the
  // handler reads c.sessionKey, never the frame body. An unauthenticated socket
  // (no hello) cannot invoke workflow_watch at all.
  test("SECURITY: unauthenticated socket cannot workflow_watch", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-wf-sec-"));
    const sock2 = join(dir2, "broker.sock");
    let called = false;
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      onWorkflowWatch: () => {
        called = true;
      },
    });
    const attacker = new FakeShim(sock2);
    await attacker.connected;
    // Forge a workflow_watch for a victim WITHOUT ever sending hello.
    attacker.send({
      type: "workflow_watch",
      sessionKey: "victim",
      rpcId: "x",
      run_dir: "/etc",
      chat_id: "chan-A",
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(called).toBe(false); // handler never invoked for an unauthed socket

    attacker.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // When the daemon doesn't wire onWorkflowWatch the tool must still ack
  // (ok:false) rather than hang the lane's turn waiting for an ack.
  test("workflow_watch acks ok:false when onWorkflowWatch is not wired", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("wf2", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");
    shim.send({
      type: "workflow_watch",
      sessionKey: "wf2",
      rpcId: "w2",
      run_dir: "/Users/x/.claude/projects/p",
      chat_id: "chan-A",
    });
    const ack = await shim.waitFor((m) => m.type === "workflow_watch_ack" && m.rpcId === "w2");
    expect(ack.ok).toBe(false);
    expect(typeof ack.error).toBe("string");
    shim.close();
  });

  test("binds over a stale socket file when no live owner answers", async () => {
    const stalePath = join(dir, "stale.sock");
    writeFileSync(stalePath, ""); // leftover file from a crashed daemon, no listener
    const ipc2 = await startBrokerIpc({
      sockPath: stalePath,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: () => true,
    });
    expect(ipc2).toBeDefined();
    await ipc2.close();
  });

  // Phase B Task 4: when tryRelayInbound returns true for a lane that is sitting
  // at a prompt awaiting a human answer, deliverRow must NOT frame the inbound to
  // the shim and MUST markAnsweredThrough the row so it can never replay as a
  // fresh prompt to claude on the next reconnect/recycle (double-delivery guard).
  // #69: what gets typed is the RAW user text from meta.raw — never the decorated
  // row content. #70: the row's createdAt is passed so the supervisor can refuse
  // rows created before the relay was armed.
  test("an inbound for a relay-pending lane is typed (raw text, not decorated content) and marked answered", async () => {
    const relayed: Array<{ sk: string; text: string; createdAt: number }> = [];
    const ipc2 = await startBrokerIpc({
      sockPath: join(dir, "relay.sock"),
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      tryRelayInbound: (sk, text, createdAt) => {
        relayed.push({ sk, text, createdAt });
        return true;
      }, // pretend a relay is armed
    });
    const shim = new FakeShim(join(dir, "relay.sock"));
    await shim.hello("relayk", token, 5);
    await shim.waitFor((m) => m.type === "hello_ack");
    const before = shim.frames.filter((f) => f.type === "inbound").length;
    await ipc2.sendInbound(
      "relayk",
      "[Discord from tester]\nMessage: y", // decorated content — must NOT be typed
      { ...metaFor("relayk", "mA"), raw: "y" }
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(relayed).toHaveLength(1);
    expect(relayed[0].sk).toBe("relayk");
    expect(relayed[0].text).toBe("y"); // raw, not decorated (#69)
    expect(relayed[0].createdAt).toBeGreaterThan(0); // arm-time guard input (#70)
    expect(shim.frames.filter((f) => f.type === "inbound").length).toBe(before); // no inbound frame
    const row = getRowByMsgId(db, "mA");
    expect(row?.state).toBe("answered"); // double-delivery guard
    shim.close();
    await ipc2.close();
  });

  // #69 fail-safe: a row with NO meta.raw (pre-#69 rows, synthetic nudges) or a
  // MULTI-LINE raw must never be typed into a prompt — it delivers normally even
  // though a relay is armed.
  test("rows without a single-line meta.raw are delivered, never relayed", async () => {
    const relayed: string[] = [];
    const sock3 = join(dir, "relay-noraw.sock");
    const ipc2 = await startBrokerIpc({
      sockPath: sock3,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      tryRelayInbound: (_sk, text) => {
        relayed.push(text);
        return true;
      }, // armed for everything
    });
    const shim = new FakeShim(sock3);
    await shim.hello("nrk", token, 6);
    await shim.waitFor((m) => m.type === "hello_ack");
    await ipc2.sendInbound("nrk", "decorated, no raw", metaFor("nrk", "nr1"));
    await ipc2.sendInbound("nrk", "decorated", { ...metaFor("nrk", "nr2"), raw: "line1\nline2" });
    await shim.waitFor((m) => m.type === "inbound" && m.content === "decorated"); // both delivered
    expect(relayed).toHaveLength(0); // relay seam never consulted with text
    expect(shim.frames.filter((f) => f.type === "inbound").length).toBe(2);
    shim.close();
    await ipc2.close();
  });

  // 2026-07-09 text-only ghost-answer loop: a lane that answered an inbound with
  // PLAIN TEXT (no reply tool) sees its own transcript "answer" on every replay
  // and keeps skipping the reply tool — the row never closes and the SLA loops.
  // A REPLAYED row must carry the REPLAY marker telling the lane its earlier
  // answer never landed; a LIVE push must NOT carry it.
  test("hello-replay appends the REPLAY marker; live pushes stay unmarked", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-replaymark-"));
    const sock2 = join(dir2, "broker.sock");
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
    });
    // Live push first: shim connected, row delivered WITHOUT the marker.
    const shim1 = new FakeShim(sock2);
    await shim1.hello("rmk", token, 1);
    await shim1.waitFor((m) => m.type === "hello_ack");
    await ipc2.sendInbound("rmk", "original question", metaFor("rmk", "rm1"));
    const live = await shim1.waitFor((m) => m.type === "inbound");
    expect(String(live.content)).toBe("original question");
    shim1.send({ type: "inbound_ack", sessionKey: "rmk", seq: live.seq }); // delivered, never answered
    await ipc2.awaitDelivered("rmk", "rm1");
    shim1.close();

    // Reconnect (fresh shim = recycle/respawn): the replayed row carries the marker.
    const shim2 = new FakeShim(sock2);
    await shim2.hello("rmk", token, 2);
    const replayed = await shim2.waitFor((m) => m.type === "inbound");
    expect(String(replayed.content)).toStartWith("original question");
    expect(String(replayed.content)).toContain("[REPLAY ⚠️");
    expect(String(replayed.content)).toContain("via the reply tool");
    shim2.close();
    await ipc2.close();
    rmSync(dir2, { recursive: true, force: true });
  });

  // #77 cross-chat completion stays supported, but must identify its source row.
  test("cross-chat final explicitly closes the source obligation", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("xchat", token, 8);
    await shim.waitFor((m) => m.type === "hello_ack");
    const rec = await ipc.sendInbound("xchat", "question in chan-A", metaFor("xchat", "xc1"));
    const inbound = await shim.waitFor((m) => m.type === "inbound");
    shim.send({ type: "inbound_ack", sessionKey: "xchat", seq: inbound.seq });
    await ipc.awaitDelivered("xchat", "xc1");
    expect(getRowByMsgId(db, "xc1")?.state).toBe("delivered");

    // Destination routing and completion scope are independent.
    shim.send({
      type: "reply",
      sessionKey: "xchat",
      rpcId: "r-x",
      chat_id: "chan-B",
      text: "answered elsewhere",
      completed_seqs: [rec.seq],
      final: true,
    });
    await shim.waitFor((m) => m.type === "reply_ack" && m.rpcId === "r-x");
    expect(getRowByMsgId(db, "xc1")?.state).toBe("answered");
    void rec;
    shim.close();
  });

  // fetch_history lets a lane recall its OWN past messages from the message_log.
  // The handler reads c.sessionKey (the AUTHED key from hello) and passes THAT to
  // onFetchHistory — never a sessionKey from the frame body (that would let an
  // unbound socket exfiltrate another lane's chat history).
  test("fetch_history round-trips wired messages in the ack", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-fh-"));
    const sock2 = join(dir2, "broker.sock");
    const fetchCalls: Array<{ sessionKey: string; chatId: string; limit: number }> = [];
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      onFetchHistory: async (sessionKey, chatId, limit) => {
        fetchCalls.push({ sessionKey, chatId, limit });
        return [
          { direction: "in", content: "past user message", ts: 1_000_000 },
          { direction: "out", content: "past bot reply", ts: 1_000_001 },
        ];
      },
    });
    const shim = new FakeShim(sock2);
    await shim.hello("fh1", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");

    shim.send({ type: "fetch_history", sessionKey: "fh1", rpcId: "f1", chat_id: "chan-A", limit: 10 });
    const ack = await shim.waitFor((m) => m.type === "fetch_history_ack" && m.rpcId === "f1");
    expect(ack.ok).toBe(true);
    expect(Array.isArray(ack.messages)).toBe(true);
    const messages = ack.messages as Array<{ direction: string; content: string; ts: number }>;
    expect(messages).toHaveLength(2);
    expect(messages[0].content).toBe("past user message");
    expect(messages[1].direction).toBe("out");
    // The handler MUST be called with the AUTHED sessionKey (c.sessionKey), not a frame key.
    expect(fetchCalls).toHaveLength(1);
    expect(fetchCalls[0]).toEqual({ sessionKey: "fh1", chatId: "chan-A", limit: 10 });

    shim.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // The lane may only ever read under its OWN authenticated sessionKey.
  // An unauthenticated socket (no hello) cannot invoke fetch_history at all.
  test("SECURITY: unauthenticated socket cannot fetch_history", async () => {
    const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-fh-sec-"));
    const sock2 = join(dir2, "broker.sock");
    let called = false;
    const ipc2 = await startBrokerIpc({
      sockPath: sock2,
      inboxDb: db,
      onReply: async () => {},
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (_sk, t) => t === token,
      onFetchHistory: async () => {
        called = true;
        return [];
      },
    });
    const attacker = new FakeShim(sock2);
    await attacker.connected;
    // Forge a fetch_history for a victim WITHOUT ever sending hello.
    attacker.send({ type: "fetch_history", sessionKey: "victim", rpcId: "x", chat_id: "chan-A" });
    await new Promise((r) => setTimeout(r, 150));
    expect(called).toBe(false); // handler never invoked for an unauthed socket

    attacker.close();
    await ipc2.close().catch(() => {});
    rmSync(dir2, { recursive: true, force: true });
  });

  // When the daemon doesn't wire onFetchHistory the tool must still ack (ok:false)
  // rather than hang the lane's turn waiting for an ack that never comes.
  test("fetch_history acks ok:false when onFetchHistory is not wired", async () => {
    const shim = new FakeShim(sockPath);
    await shim.hello("fh2", token, 1);
    await shim.waitFor((m) => m.type === "hello_ack");
    shim.send({ type: "fetch_history", sessionKey: "fh2", rpcId: "f2", chat_id: "chan-A" });
    const ack = await shim.waitFor((m) => m.type === "fetch_history_ack" && m.rpcId === "f2");
    expect(ack.ok).toBe(false);
    expect(typeof ack.error).toBe("string");
    shim.close();
  });

  // Threads-as-tasks (spec 2026-07-18, C): list_lanes gives a lane fleet
  // visibility over its OWN channel family — the parent channel's lane + the
  // thread lanes under that channel. Scoped like fetch_history (#51): the family
  // root comes from the CALLER's AUTHED sessionKey's chat ownership (its own
  // inbox rows), never from anything in the frame body, so a lane can never
  // enumerate another channel's lanes.
  describe("list_lanes — same-channel fleet visibility", () => {
    /** Two channel families in the registry + inbox: chan-A (main + thread T-A1)
     *  and chan-B (main + thread T-B1). */
    async function startLanesFixture() {
      const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-lanes-"));
      const sock2 = join(dir2, "broker.sock");
      const NOW = Date.now();
      const ipc2 = await startBrokerIpc({
        sockPath: sock2,
        inboxDb: db,
        onReply: async () => {},
        ensureSession: async () => {},
        recycleSession: async () => {},
        verifyToken: (_sk, t) => t === token,
        listLanes: () => [
          { sessionKey: "chanA-main", state: "live", lastPongAt: NOW - 5_000, lastActivityAt: NOW - 60_000 },
          {
            sessionKey: "thread:discord:T-A1",
            state: "live",
            lastPongAt: NOW - 1_000,
            lastActivityAt: NOW - 10_000,
          },
          { sessionKey: "chanB-main", state: "live", lastPongAt: NOW, lastActivityAt: NOW },
          { sessionKey: "thread:discord:T-B1", state: "spawning", lastPongAt: NOW, lastActivityAt: NOW },
        ],
        threadInfo: (chatId) =>
          chatId === "T-A1"
            ? { parentId: "chan-A", name: "ship the exporter" }
            : chatId === "T-B1"
              ? { parentId: "chan-B", name: "other channel task" }
              : undefined,
      });
      // Chat ownership comes from the inbox (the fetch_history #51 data): give
      // each lane a row in its own chat.
      const recMain = await ipc2.sendInbound("chanA-main", "q1", metaFor("chanA-main", "L-a1"));
      await ipc2.sendInbound("thread:discord:T-A1", "q2", {
        ...metaFor("", "L-a2"),
        chat_id: "T-A1",
        thread_id: "T-A1",
      });
      await ipc2.sendInbound("chanB-main", "q3", { ...metaFor("", "L-b1"), chat_id: "chan-B" });
      await ipc2.sendInbound("thread:discord:T-B1", "q4", {
        ...metaFor("", "L-b2"),
        chat_id: "T-B1",
        thread_id: "T-B1",
      });
      // chan-A's main lane has answered everything → owed null; its thread lane
      // still owes its row.
      markAnsweredThrough(db, "chanA-main", recMain.seq);
      return { dir2, sock2, ipc2 };
    }

    interface AckLane {
      sessionKey: string;
      chatId: string;
      threadName: string | null;
      state: string;
      lastActivityAgo: number;
      lastPongAgo: number;
      oldestOwedAgo: number | null;
    }

    test("caller gets ONLY its own channel family, with per-lane fields", async () => {
      const { dir2, sock2, ipc2 } = await startLanesFixture();
      const shim = new FakeShim(sock2);
      await shim.hello("chanA-main", token, 1);
      await shim.waitFor((m) => m.type === "hello_ack");

      // A forged frame-body sessionKey (chan-B's lane) must be IGNORED — the
      // AUTHED key (chanA-main) scopes the family, mirroring fetch_history.
      shim.send({ type: "list_lanes", sessionKey: "chanB-main", rpcId: "ll1" });
      const ack = await shim.waitFor((m) => m.type === "list_lanes_ack" && m.rpcId === "ll1");
      expect(ack.ok).toBe(true);
      const lanes = ack.lanes as AckLane[];
      expect(lanes.map((l) => l.sessionKey).sort()).toEqual(["chanA-main", "thread:discord:T-A1"]);

      const main = lanes.find((l) => l.sessionKey === "chanA-main")!;
      expect(main.chatId).toBe("chan-A");
      expect(main.threadName).toBeNull(); // the main channel lane has no thread name
      expect(main.state).toBe("live");
      expect(typeof main.lastActivityAgo).toBe("number");
      expect(typeof main.lastPongAgo).toBe("number");
      expect(main.oldestOwedAgo).toBeNull(); // its row was answered

      const threadLane = lanes.find((l) => l.sessionKey === "thread:discord:T-A1")!;
      expect(threadLane.chatId).toBe("T-A1");
      expect(threadLane.threadName).toBe("ship the exporter"); // = its task goal (B)
      expect(typeof threadLane.oldestOwedAgo).toBe("number"); // still-open row → owed age

      shim.close();
      await ipc2.close();
      rmSync(dir2, { recursive: true, force: true });
    });

    test("a THREAD lane sees the same family (parent resolved through the thread)", async () => {
      const { dir2, sock2, ipc2 } = await startLanesFixture();
      const shim = new FakeShim(sock2);
      await shim.hello("thread:discord:T-A1", token, 2);
      await shim.waitFor((m) => m.type === "hello_ack");
      shim.send({ type: "list_lanes", sessionKey: "thread:discord:T-A1", rpcId: "ll2" });
      const ack = await shim.waitFor((m) => m.type === "list_lanes_ack" && m.rpcId === "ll2");
      expect(ack.ok).toBe(true);
      const lanes = ack.lanes as AckLane[];
      expect(lanes.map((l) => l.sessionKey).sort()).toEqual(["chanA-main", "thread:discord:T-A1"]);
      shim.close();
      await ipc2.close();
      rmSync(dir2, { recursive: true, force: true });
    });

    test("a lane with no chat ownership is rejected (fail-closed), not shown everything", async () => {
      const { dir2, sock2, ipc2 } = await startLanesFixture();
      const shim = new FakeShim(sock2);
      await shim.hello("ghost-lane", token, 3); // authed, but owns no inbox rows
      await shim.waitFor((m) => m.type === "hello_ack");
      shim.send({ type: "list_lanes", sessionKey: "ghost-lane", rpcId: "ll3" });
      const ack = await shim.waitFor((m) => m.type === "list_lanes_ack" && m.rpcId === "ll3");
      expect(ack.ok).toBe(false);
      expect(typeof ack.error).toBe("string");
      shim.close();
      await ipc2.close();
      rmSync(dir2, { recursive: true, force: true });
    });

    test("SECURITY: unauthenticated socket cannot list_lanes", async () => {
      const dir2 = mkdtempSync(join(tmpdir(), "hermes-ipc-lanes-sec-"));
      const sock2 = join(dir2, "broker.sock");
      let called = false;
      const ipc2 = await startBrokerIpc({
        sockPath: sock2,
        inboxDb: db,
        onReply: async () => {},
        ensureSession: async () => {},
        recycleSession: async () => {},
        verifyToken: (_sk, t) => t === token,
        listLanes: () => {
          called = true;
          return [];
        },
      });
      const attacker = new FakeShim(sock2);
      await attacker.connected;
      // Forge a list_lanes for a victim WITHOUT ever sending hello.
      attacker.send({ type: "list_lanes", sessionKey: "victim", rpcId: "x" });
      await new Promise((r) => setTimeout(r, 150));
      expect(called).toBe(false); // registry never consulted for an unauthed socket
      attacker.close();
      await ipc2.close().catch(() => {});
      rmSync(dir2, { recursive: true, force: true });
    });

    // When the daemon doesn't wire listLanes the tool must still ack (ok:false)
    // rather than hang the lane's turn waiting for an ack that never comes.
    test("list_lanes acks ok:false when listLanes is not wired", async () => {
      const shim = new FakeShim(sockPath);
      await shim.hello("ll-nw", token, 1);
      await shim.waitFor((m) => m.type === "hello_ack");
      shim.send({ type: "list_lanes", sessionKey: "ll-nw", rpcId: "ll4" });
      const ack = await shim.waitFor((m) => m.type === "list_lanes_ack" && m.rpcId === "ll4");
      expect(ack.ok).toBe(false);
      expect(typeof ack.error).toBe("string");
      shim.close();
    });
  });
  // Persistent schedules (spec 2026-07-20): the three lane-facing shim tools.
  // Auth model mirrors fetch_history/list_lanes — only a hello-bound socket, and
  // the OWNER is always the AUTHED c.sessionKey (never a frame-body key). The
  // creation route (chat_id + cwd + source) comes from the caller's OWN latest
  // inbox row, so a lane can only ever schedule into its own chat.
  describe("persistent schedules — shim tool handlers", () => {
    test("creation key survives new RPC and replay connection, rejects mismatches and invalid keys", async () => {
      const sk = "lane-creation";
      const shim = new FakeShim(sockPath);
      await shim.hello(sk, token, 1);
      const hello = await shim.waitFor((m) => m.type === "hello_ack");
      expect(hello.scheduleCreationVersion).toBe(1);
      await ipc.sendInbound(sk, "create duty", metaFor(sk, "creation-inbound"));
      const payload = {
        type: "schedule_task",
        sessionKey: "forged",
        creation_key: "monitor-hourly",
        spec: "every:3600",
        prompt: "check",
      };
      shim.send({ ...payload, rpcId: "first" });
      const first = await shim.waitFor((m) => m.rpcId === "first");
      expect(first.ok).toBe(true);
      shim.close(); // ACK can be lost to the caller; no in-memory RPC identity survives.
      const replay = new FakeShim(sockPath);
      await replay.hello(sk, token, 2);
      await replay.waitFor((m) => m.type === "hello_ack");
      replay.send({ ...payload, rpcId: "retry" });
      const retry = await replay.waitFor((m) => m.rpcId === "retry");
      expect(retry.id).toBe(first.id);
      expect(retry.nextFireAt).toBe(first.nextFireAt);
      replay.send({ ...payload, rpcId: "mismatch", prompt: "changed" });
      expect((await replay.waitFor((m) => m.rpcId === "mismatch")).ok).toBe(false);
      for (const key of [null, 42, "", " ", "x".repeat(257)]) {
        replay.send({ ...payload, rpcId: `invalid-${String(key)}`, creation_key: key });
        expect((await replay.waitFor((m) => m.rpcId === `invalid-${String(key)}`)).ok).toBe(false);
      }
      replay.send({ ...payload, rpcId: "distinct", creation_key: "intentional-second" });
      expect((await replay.waitFor((m) => m.rpcId === "distinct")).id).not.toBe(first.id);
      expect(listSchedules(db, sk)).toHaveLength(2);
      expect(listSchedules(db, "forged")).toHaveLength(0);
      replay.close();
    });
    test("schedule_task creates a row for the AUTHED lane from its own inbox route (forged frame key ignored)", async () => {
      const sk = "lane-sched-1";
      const shim = new FakeShim(sockPath);
      await shim.hello(sk, token, 1);
      await shim.waitFor((m) => m.type === "hello_ack");
      // Establish chat ownership: one real inbound (chan-A, cwd /tmp/projA).
      await ipc.sendInbound(sk, "hi", metaFor(sk, "sched-own-1"));

      shim.send({
        type: "schedule_task",
        sessionKey: "attacker-lane", // forged — MUST be ignored
        rpcId: "s1",
        spec: "every:3600",
        prompt: "check MONITORING.md",
      });
      const ack = await shim.waitFor((m) => m.type === "schedule_task_ack" && m.rpcId === "s1");
      expect(ack.ok).toBe(true);
      expect(typeof ack.id).toBe("number");
      expect(typeof ack.nextFireAt).toBe("number");
      expect(ack.nextFireAt as number).toBeGreaterThan(Date.now());

      const mine = listSchedules(db, sk);
      expect(mine).toHaveLength(1);
      expect(mine[0]!.chatId).toBe("chan-A");
      expect(mine[0]!.cwd).toBe("/tmp/projA");
      expect(mine[0]!.spec).toBe("every:3600");
      expect(listSchedules(db, "attacker-lane")).toHaveLength(0);
      shim.close();
    });

    test("schedule_task fail-closed when the lane owns no chat yet", async () => {
      const sk = "lane-sched-empty";
      const shim = new FakeShim(sockPath);
      await shim.hello(sk, token, 1);
      await shim.waitFor((m) => m.type === "hello_ack");
      shim.send({ type: "schedule_task", sessionKey: sk, rpcId: "s2", spec: "every:3600", prompt: "x" });
      const ack = await shim.waitFor((m) => m.type === "schedule_task_ack" && m.rpcId === "s2");
      expect(ack.ok).toBe(false);
      expect(String(ack.error)).toMatch(/ownership|chat/i);
      expect(listSchedules(db, sk)).toHaveLength(0);
      shim.close();
    });

    test("schedule_task rejects an invalid spec (nothing stored)", async () => {
      const sk = "lane-sched-bad";
      const shim = new FakeShim(sockPath);
      await shim.hello(sk, token, 1);
      await shim.waitFor((m) => m.type === "hello_ack");
      await ipc.sendInbound(sk, "hi", metaFor(sk, "sched-own-bad"));
      shim.send({ type: "schedule_task", sessionKey: sk, rpcId: "s3", spec: "cron:* * *", prompt: "x" });
      const ack = await shim.waitFor((m) => m.type === "schedule_task_ack" && m.rpcId === "s3");
      expect(ack.ok).toBe(false);
      expect(String(ack.error)).toMatch(/spec/i);
      expect(listSchedules(db, sk)).toHaveLength(0);
      shim.close();
    });

    test("schedule_task accepts expires_at as epoch ms or ISO string; garbage is rejected", async () => {
      const sk = "lane-sched-exp";
      const shim = new FakeShim(sockPath);
      await shim.hello(sk, token, 1);
      await shim.waitFor((m) => m.type === "hello_ack");
      await ipc.sendInbound(sk, "hi", metaFor(sk, "sched-own-exp"));

      const epoch = Date.now() + 3_600_000;
      shim.send({
        type: "schedule_task",
        sessionKey: sk,
        rpcId: "e1",
        spec: "every:3600",
        prompt: "a",
        expires_at: epoch,
      });
      const a1 = await shim.waitFor((m) => m.type === "schedule_task_ack" && m.rpcId === "e1");
      expect(a1.ok).toBe(true);

      const iso = new Date(Date.now() + 7_200_000).toISOString();
      shim.send({
        type: "schedule_task",
        sessionKey: sk,
        rpcId: "e2",
        spec: "every:3600",
        prompt: "b",
        expires_at: iso,
      });
      const a2 = await shim.waitFor((m) => m.type === "schedule_task_ack" && m.rpcId === "e2");
      expect(a2.ok).toBe(true);

      shim.send({
        type: "schedule_task",
        sessionKey: sk,
        rpcId: "e3",
        spec: "every:3600",
        prompt: "c",
        expires_at: "not-a-date",
      });
      const a3 = await shim.waitFor((m) => m.type === "schedule_task_ack" && m.rpcId === "e3");
      expect(a3.ok).toBe(false);

      const rows = listSchedules(db, sk);
      expect(rows).toHaveLength(2);
      expect(rows[0]!.expiresAt).toBe(epoch);
      expect(rows[1]!.expiresAt).toBe(Date.parse(iso));
      shim.close();
    });

    test("list_schedules returns ONLY the caller's schedules", async () => {
      const skA = "lane-sched-A";
      const shimA = new FakeShim(sockPath);
      await shimA.hello(skA, token, 1);
      await shimA.waitFor((m) => m.type === "hello_ack");
      await ipc.sendInbound(skA, "hi", metaFor(skA, "sched-own-A"));
      shimA.send({
        type: "schedule_task",
        sessionKey: skA,
        rpcId: "lsA",
        spec: "every:3600",
        prompt: "mine",
      });
      await shimA.waitFor((m) => m.type === "schedule_task_ack" && m.rpcId === "lsA");
      // Another lane's schedule, seeded directly in the store.
      createSchedule(db, {
        sessionKey: "lane-sched-B",
        chatId: "chan-B",
        source: "discord",
        cwd: "/tmp/projB",
        spec: "daily:09:00",
        prompt: "theirs",
      });

      shimA.send({ type: "list_schedules", sessionKey: skA, rpcId: "ls1" });
      const ack = await shimA.waitFor((m) => m.type === "list_schedules_ack" && m.rpcId === "ls1");
      expect(ack.ok).toBe(true);
      const rows = ack.schedules as Array<{ id: number; spec: string; prompt: string }>;
      expect(rows).toHaveLength(1);
      expect(rows[0]!.prompt).toBe("mine");
      shimA.close();
    });

    test("cancel_schedule is owner-scoped (fail-closed)", async () => {
      const owner = "lane-sched-owner";
      const other = "lane-sched-other";
      const shimO = new FakeShim(sockPath);
      await shimO.hello(owner, token, 1);
      await shimO.waitFor((m) => m.type === "hello_ack");
      await ipc.sendInbound(owner, "hi", metaFor(owner, "sched-own-O"));
      shimO.send({
        type: "schedule_task",
        sessionKey: owner,
        rpcId: "c0",
        spec: "every:3600",
        prompt: "dur",
      });
      const created = await shimO.waitFor((m) => m.type === "schedule_task_ack" && m.rpcId === "c0");
      const id = created.id as number;

      const shimX = new FakeShim(sockPath);
      await shimX.hello(other, token, 2);
      await shimX.waitFor((m) => m.type === "hello_ack");
      shimX.send({ type: "cancel_schedule", sessionKey: other, rpcId: "c1", id });
      const denied = await shimX.waitFor((m) => m.type === "cancel_schedule_ack" && m.rpcId === "c1");
      expect(denied.ok).toBe(false);
      expect(listSchedules(db, owner)).toHaveLength(1); // survived

      shimO.send({ type: "cancel_schedule", sessionKey: owner, rpcId: "c2", id });
      const okAck = await shimO.waitFor((m) => m.type === "cancel_schedule_ack" && m.rpcId === "c2");
      expect(okAck.ok).toBe(true);
      expect(listSchedules(db, owner)).toHaveLength(0);
      shimO.close();
      shimX.close();
    });

    test("SECURITY: unauthenticated socket cannot use any schedule tool", async () => {
      const attacker = new FakeShim(sockPath);
      await attacker.connected;
      attacker.send({
        type: "schedule_task",
        sessionKey: "victim",
        rpcId: "x1",
        spec: "every:3600",
        prompt: "evil",
      });
      attacker.send({ type: "list_schedules", sessionKey: "victim", rpcId: "x2" });
      attacker.send({ type: "cancel_schedule", sessionKey: "victim", rpcId: "x3", id: 1 });
      await new Promise((r) => setTimeout(r, 150));
      expect(attacker.frames.filter((m) => String(m.type).endsWith("_ack"))).toHaveLength(0);
      expect(listSchedules(db, "victim")).toHaveLength(0);
      attacker.close();
    });
  });
});
