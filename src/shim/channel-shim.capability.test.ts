import { expect, test } from "bun:test";
import { createServer, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Only a temporary fake broker and the real stdio shim; no daemon/Claude/tmux.
for (const capability of [undefined, "unknown-v2", "exact-v1"]) {
  test(`#94 shim completion capability ${capability ?? "legacy absent"}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "scope-cap-"));
    const path = join(dir, "broker.sock");
    const replies: Record<string, unknown>[] = [];
    const peers = new Set<Socket>();
    let delivered!: () => void;
    const ready = new Promise<void>((resolve) => {
      delivered = resolve;
    });
    const server = createServer((socket) => {
      peers.add(socket);
      socket.on("close", () => peers.delete(socket));
      let buffer = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
        while (buffer.length >= 4 && buffer.length >= 4 + buffer.readUInt32BE(0)) {
          const size = buffer.readUInt32BE(0);
          const msg = JSON.parse(buffer.subarray(4, 4 + size).toString());
          buffer = buffer.subarray(4 + size);
          const send = (frame: object) => {
            const body = Buffer.from(JSON.stringify(frame));
            const header = Buffer.alloc(4);
            header.writeUInt32BE(body.length);
            socket.write(Buffer.concat([header, body]));
          };
          if (msg.type === "hello") {
            send({ type: "hello_ack", replayCount: 0, completionScope: capability });
            send({ type: "inbound", seq: 1, content: "A", meta: { chat_id: "chat", message_id: "A" } });
            send({ type: "inbound", seq: 2, content: "B", meta: { chat_id: "chat", message_id: "B" } });
          } else if (msg.type === "inbound_ack" && msg.seq === 2) delivered();
          else if (msg.type === "reply") {
            replies.push(msg);
            send({ type: "reply_ack", rpcId: msg.rpcId, ok: true, id: "sent" });
          }
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(path, resolve));
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "channel-shim.ts")], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: {
        ...process.env,
        HERMES_BROKER_SOCK: path,
        HERMES_SESSION_KEY: "test",
        HERMES_TOKEN: "fake",
        HERMES_CHANNEL_READY_GRACE_MS: "0",
      },
    });
    const waiters = new Map<number, (msg: any) => void>();
    const reader = (async () => {
      let buffer = "";
      for await (const chunk of proc.stdout) {
        buffer += new TextDecoder().decode(chunk);
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const msg = JSON.parse(buffer.slice(0, nl));
          buffer = buffer.slice(nl + 1);
          waiters.get(msg.id)?.(msg);
        }
      }
    })();
    let id = 0;
    const request = async (method: string, params: object) => {
      const key = ++id;
      const result = new Promise<any>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`shim ${method} timeout`)), 2000);
        waiters.set(key, (msg) => {
          clearTimeout(timer);
          waiters.delete(key);
          resolve(msg);
        });
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: key, method, params })}\n`);
      proc.stdin.flush();
      return result;
    };
    try {
      await request("initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "test", version: "0" },
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
      proc.stdin.flush();
      await ready;
      const result = await request("tools/call", {
        name: "reply",
        arguments: { chat_id: "chat", text: "A done" },
      });
      if (capability === "exact-v1") {
        expect(result.result.isError).toBeUndefined();
        expect(replies).toHaveLength(1);
        expect(replies[0].completed_seqs).toEqual([1]);
        expect(replies[0].seq).toBeUndefined();
        expect(replies[0].final).toBe(true);
      } else {
        expect(result.result.isError).toBe(true);
        expect(replies).toHaveLength(0);
        const silent = await request("tools/call", {
          name: "reply",
          arguments: { chat_id: "chat", text: "quiet", silent: true },
        });
        expect(silent.result.isError).toBe(true);
        expect(replies).toHaveLength(0);
      }
      await request("tools/call", {
        name: "reply",
        arguments: { chat_id: "chat", text: "working", final: false },
      });
      expect(replies.at(-1)?.final).toBe(false);
      expect(replies.at(-1)?.completed_seqs).toBeUndefined();
    } finally {
      proc.kill();
      await proc.exited;
      await reader;
      for (const peer of peers) peer.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
