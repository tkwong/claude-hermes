/**
 * The shim leg of `silent: true`, end to end: a REAL `channel-shim.ts` child
 * process driven over stdio JSON-RPC, talking to a REAL broker IPC server.
 *
 * ipc.test.ts already pins what the broker does with a `silent` frame. What it
 * cannot see is how the shim BUILDS that frame — and that is where the one
 * subtle contract lives: silent replies require an exact obligation scope.
 * A missing scope must error, never downgrade to visible progress or guess a row.
 * Explicit batches must also remove all and only their selected shim FIFO entries.
 *
 * The shim writes nothing to stdout except JSON-RPC (its logging is stderr /
 * appendFileSync), so stdio stays a clean transport here.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInbox, getRow } from "../broker/inbox";
import { startBrokerIpc, type BrokerIpc } from "../broker/ipc";
import type { Database } from "bun:sqlite";

interface RecordedReply {
  chatId: string;
  text: string;
  final?: boolean;
  silent?: boolean;
}

const SESSION_KEY = "s-shim-silent";
const TOKEN = "shim-test-token";

describe("channel-shim reply frame (real shim child + real broker)", () => {
  let dir: string;
  let db: Database;
  let ipc: BrokerIpc;
  // Typed pipes (not the loose ReturnType<typeof Bun.spawn>) so stdin is a
  // FileSink and stdout a ReadableStream rather than the number|… union.
  let proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  const replies: RecordedReply[] = [];
  const inboundSeqs: string[] = [];
  let failReply = false;
  /** Resolves once the real shim has authenticated — before that, rpcReply has no socket. */
  let helloSeen: () => void;
  const helloed = new Promise<void>((r) => {
    helloSeen = r;
  });

  /** One pending JSON-RPC response per id, keyed off the shim's stdout stream. */
  const rpcWaiters = new Map<number, (msg: Record<string, unknown>) => void>();

  function send(msg: object): void {
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
    proc.stdin.flush();
  }

  function request(id: number, method: string, params?: object): Promise<Record<string, unknown>> {
    const done = new Promise<Record<string, unknown>>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`rpc ${method} timed out`)), 10_000);
      rpcWaiters.set(id, (m) => {
        clearTimeout(t);
        resolve(m);
      });
    });
    send({ jsonrpc: "2.0", id, method, params: params ?? {} });
    return done;
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "hermes-shim-silent-"));
    db = openInbox(":memory:");
    ipc = await startBrokerIpc({
      sockPath: join(dir, "broker.sock"),
      inboxDb: db,
      onReply: async (r) => {
        if (failReply) throw new Error("fake send failure");
        replies.push({ chatId: r.chatId, text: r.text, final: r.final, silent: r.silent });
      },
      ensureSession: async () => {},
      recycleSession: async () => {},
      markDisconnect: () => {},
      onCreateThread: async () => ({ threadId: "t", parentId: "chan-A" }),
      verifyToken: (_sk, t) => {
        if (t === TOKEN) helloSeen();
        return t === TOKEN;
      },
      pingIntervalMs: 5_000,
      maxMissedPongs: 5,
    });

    proc = Bun.spawn(["bun", join(import.meta.dir, "channel-shim.ts")], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: {
        ...process.env,
        HERMES_BROKER_SOCK: ipc.sockPath,
        HERMES_SESSION_KEY: SESSION_KEY,
        HERMES_TOKEN: TOKEN,
        HERMES_CHANNEL_READY_GRACE_MS: "0",
      },
    });

    // Newline-delimited JSON-RPC off the child's stdout.
    void (async () => {
      let buf = "";
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) {
        buf += decoder.decode(chunk, { stream: true });
        let nl = buf.indexOf("\n");
        while (nl !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.method === "notifications/claude/channel") {
              inboundSeqs.push((msg.params as { meta: { inbound_seq: string } }).meta.inbound_seq);
            }
            const w = typeof msg.id === "number" ? rpcWaiters.get(msg.id) : undefined;
            if (w) {
              rpcWaiters.delete(msg.id as number);
              w(msg);
            }
          }
          nl = buf.indexOf("\n");
        }
      }
    })();

    await request(1, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "silent-test", version: "0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await helloed;
  });

  afterAll(async () => {
    proc?.kill();
    await ipc.close().catch(() => {});
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("schedule tool carries stable identity across separate MCP calls", async () => {
    await ipc.sendInbound(SESSION_KEY, "schedule duty", {
      chat_id: "schedule-chat",
      message_id: "schedule-request",
      user: "test",
      user_id: "test-user",
      ts: new Date().toISOString(),
      cwd: "/tmp/test",
    });
    const args = { spec: "every:60", prompt: "check", creation_key: "stable-duty" };
    const first = await request(80, "tools/call", { name: "schedule_task", arguments: args });
    const retry = await request(81, "tools/call", { name: "schedule_task", arguments: args });
    expect((first.result as { isError?: boolean }).isError).not.toBe(true);
    expect(retry.result).toEqual(first.result);
    // A shim/broker version skew must never cost a lane its schedule: no key is
    // accepted (unguarded, so a retry can duplicate) rather than rejected.
    const missing = await request(82, "tools/call", {
      name: "schedule_task",
      arguments: { spec: "every:60", prompt: "check" },
    });
    expect((missing.result as { isError?: boolean }).isError).not.toBe(true);
  });

  test("silent reply with no scope fails without posting or guessing", async () => {
    // No inbound was routed here: neither post the reason nor guess another row.
    const res = await request(2, "tools/call", {
      name: "reply",
      arguments: { chat_id: "chan-A", text: "no change since last check", silent: true },
    });

    expect((res.result as { isError?: boolean } | undefined)?.isError).toBe(true);
    expect(replies).toHaveLength(0);
  });

  test("a reply with no text (e.g. `message` instead of `text`) errors and posts nothing", async () => {
    const before = replies.length;
    const res = await request(90, "tools/call", {
      name: "reply",
      arguments: { chat_id: "chan-A", message: "the real answer" },
    });
    const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("`text`");
    expect(result.content[0].text).toContain("message");
    expect(replies).toHaveLength(before);
  });

  test("silent tool result says nothing was posted, so the lane never claims it replied", async () => {
    await ipc.sendInbound(SESSION_KEY, "scheduled check", {
      chat_id: "chan-A",
      message_id: "silent-duty",
      user: "test",
      user_id: "u",
      ts: new Date().toISOString(),
      cwd: dir,
    });
    await ipc.awaitDelivered(SESSION_KEY, "silent-duty", 2000);
    const res = await request(3, "tools/call", {
      name: "reply",
      arguments: { chat_id: "chan-A", text: "still nothing", silent: true },
    });
    const content = (res.result as { content: Array<{ text: string }> }).content;
    expect(content[0].text).toBe("silent-ack (nothing posted)");
    expect(replies[0].silent).toBe(true);
  });

  test("an ordinary reply with no seq stays NON-final — silent did not widen the rule", async () => {
    const res = await request(4, "tools/call", {
      name: "reply",
      arguments: { chat_id: "chan-B", text: "hello" },
    });
    expect((res.result as { isError?: boolean } | undefined)?.isError).toBeUndefined();
    const last = replies[replies.length - 1];
    expect(last.chatId).toBe("chan-B");
    expect(last.final).toBe(false);
    expect(last.silent).toBeFalsy();
  });

  test("#94 progress closes nothing; default final and silent close only one oldest row", async () => {
    const rows: number[] = [];
    for (const id of ["scope-A", "scope-B", "scope-C"]) {
      const row = await ipc.sendInbound(SESSION_KEY, id, {
        chat_id: "scope-chat",
        message_id: id,
        user: "test",
        user_id: "u",
        ts: new Date().toISOString(),
        cwd: dir,
      });
      rows.push(row.seq);
      await ipc.awaitDelivered(SESSION_KEY, id, 2000);
    }
    const states = () => rows.map((seq) => getRow(db, seq)?.state);
    await request(60, "tools/call", {
      name: "reply",
      arguments: { chat_id: "scope-chat", text: "working", final: false },
    });
    expect(states()).toEqual(["delivered", "delivered", "delivered"]);
    const invalid = [[], null, [rows[0], rows[0]], [rows[0]]];
    for (const [i, scope] of invalid.entries()) {
      const res = await request(61 + i, "tools/call", {
        name: "reply",
        arguments: {
          chat_id: "scope-chat",
          text: "invalid",
          completed_seqs: scope,
          ...(i === 3 ? { final: false } : {}),
        },
      });
      expect((res.result as { isError?: boolean }).isError).toBe(true);
    }
    expect(states()).toEqual(["delivered", "delivered", "delivered"]);
    await request(65, "tools/call", {
      name: "reply",
      arguments: { chat_id: "scope-chat", text: "A done", reply_to: "scope-C" },
    });
    expect(states()).toEqual(["answered", "delivered", "delivered"]);
    await request(66, "tools/call", {
      name: "reply",
      arguments: { chat_id: "scope-chat", text: "B quiet", silent: true },
    });
    expect(states()).toEqual(["answered", "answered", "delivered"]);
    await request(67, "tools/call", {
      name: "reply",
      arguments: { chat_id: "elsewhere", text: "C done", completed_seqs: [rows[2]] },
    });
    expect(states()).toEqual(["answered", "answered", "answered"]);
  });

  test("#94 explicit out-of-order batch consumes only selected seqs; next default answers the remainder", async () => {
    const rows: number[] = [];
    for (const id of ["A", "B", "C"]) {
      const row = await ipc.sendInbound(SESSION_KEY, id, {
        chat_id: "chan-A",
        message_id: id,
        user: "test",
        user_id: "u",
        ts: new Date().toISOString(),
        cwd: dir,
      });
      rows.push(row.seq);
      await ipc.awaitDelivered(SESSION_KEY, id, 2000);
    }
    // Failed egress must retain the whole selection so a retry can close it.
    failReply = true;
    const failed = await request(50, "tools/call", {
      name: "reply",
      arguments: { chat_id: "chan-A", text: "B+C done", completed_seqs: rows.slice(1) },
    });
    expect((failed.result as { isError?: boolean }).isError).toBe(true);
    expect(rows.map((seq) => getRow(db, seq)?.state)).toEqual(["delivered", "delivered", "delivered"]);
    failReply = false;
    const result = await request(5, "tools/call", {
      name: "reply",
      arguments: { chat_id: "chan-A", text: "B+C done", completed_seqs: rows.slice(1) },
    });
    expect((result.result as { isError?: boolean }).isError).toBeUndefined();
    expect(rows.map((seq) => getRow(db, seq)?.state)).toEqual(["delivered", "answered", "answered"]);
    await request(6, "tools/call", { name: "reply", arguments: { chat_id: "chan-A", text: "A done" } });
    expect(rows.map((seq) => getRow(db, seq)?.state)).toEqual(["answered", "answered", "answered"]);
    expect(inboundSeqs).toEqual(expect.arrayContaining(rows.map(String)));
  });
});
