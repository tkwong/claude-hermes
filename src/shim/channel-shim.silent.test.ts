/**
 * The shim leg of `silent: true`, end to end: a REAL `channel-shim.ts` child
 * process driven over stdio JSON-RPC, talking to a REAL broker IPC server.
 *
 * ipc.test.ts already pins what the broker does with a `silent` frame. What it
 * cannot see is how the shim BUILDS that frame — and that is where the one
 * genuinely subtle line lives:
 *
 *     final: silent || seq !== undefined
 *
 * A reply normally becomes final only when the shim resolved the inbound seq it
 * answers. But the broker honours `silent` on FINAL frames only (a non-final
 * frame carrying it is treated as a progress note), so the obvious
 * `final: seq !== undefined` silently POSTS the text whenever no seq resolved —
 * exactly the "nothing to report" case the flag exists for. Nothing short of
 * running the real shim catches that: it is a mistake in the wire frame, not in
 * either side's logic.
 *
 * The shim writes nothing to stdout except JSON-RPC (its logging is stderr /
 * appendFileSync), so stdio stays a clean transport here.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openInbox } from "../broker/inbox";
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

  test("silent reply is sent as FINAL even when no inbound seq resolved", async () => {
    // No inbound was ever routed to this chat, so the shim's per-chat FIFO has no
    // seq — the case a naive `final: seq !== undefined` gets wrong. The broker's
    // no-seq final branch still closes the lane's oldest open row, so the row is
    // answered and the reply-SLA watchdog stays away.
    const res = await request(2, "tools/call", {
      name: "reply",
      arguments: { chat_id: "chan-A", text: "no change since last check", silent: true },
    });

    expect((res.result as { isError?: boolean } | undefined)?.isError).toBeUndefined();
    expect(replies).toHaveLength(1);
    expect(replies[0].silent).toBe(true);
    expect(replies[0].final).toBe(true);
    // The reason rides in `text` for the daemon log — it is not a chat message.
    expect(replies[0].text).toBe("no change since last check");
  });

  test("silent tool result says nothing was posted, so the lane never claims it replied", async () => {
    const res = await request(3, "tools/call", {
      name: "reply",
      arguments: { chat_id: "chan-A", text: "still nothing", silent: true },
    });
    const content = (res.result as { content: Array<{ text: string }> }).content;
    expect(content[0].text).toBe("silent-ack (nothing posted)");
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
});
