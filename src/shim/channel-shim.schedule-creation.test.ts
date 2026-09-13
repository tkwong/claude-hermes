import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFrameDecoder, frame } from "../broker/ipc";

type Message = Record<string, any>;

// Real MCP shim child, fake length-prefixed broker; no live daemon or messaging.
async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "shim-creation-"));
  const sockets: Socket[] = [];
  const frames: Array<{ socket: Socket; message: Message }> = [];
  const server = createServer((socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.on(
      "data",
      createFrameDecoder((message) => frames.push({ socket, message }))
    );
  });
  const path = join(dir, "broker.sock");
  await new Promise<void>((resolve) => server.listen(path, resolve));
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "channel-shim.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      HERMES_BROKER_SOCK: path,
      HERMES_SESSION_KEY: "creation-test",
      HERMES_TOKEN: "fake-only",
    },
  });
  let stderrBuffer = "";
  const stderrReader = (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stderr) stderrBuffer += decoder.decode(chunk, { stream: true });
  })();
  const responses = new Map<number, Message>();
  const reader = (async () => {
    let buffer = "";
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (line.trim()) {
          const message = JSON.parse(line);
          if (typeof message.id === "number") responses.set(message.id, message);
        }
      }
    }
  })();
  async function until<T>(get: () => T | undefined): Promise<T> {
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const value = get();
      if (value !== undefined) return value;
      await Bun.sleep(5);
    }
    throw new Error("fake-peer event timed out");
  }
  let id = 0;
  function request(method: string, params: object) {
    const requestId = ++id;
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }) + "\n");
    child.stdin.flush();
    return until(() => responses.get(requestId));
  }
  async function barrier(socket: Socket) {
    const ts = ++id;
    socket.write(frame({ type: "ping", ts }));
    await until(() =>
      frames.find((f) => f.socket === socket && f.message.type === "pong" && f.message.ts === ts)
    );
  }
  const args = { spec: "every:60", prompt: "check", creation_key: "stable-duty" };
  const call = () => request("tools/call", { name: "schedule_task", arguments: args });
  const callWith = (extra: object) =>
    request("tools/call", {
      name: "schedule_task",
      arguments: { spec: "every:60", prompt: "check", ...extra },
    });
  const stderrText = () => stderrBuffer;
  const scheduleFrames = () => frames.filter((f) => f.message.type === "schedule_task");
  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "creation-test", version: "0" },
  });
  await until(() => frames.find((f) => f.message.type === "hello"));
  return {
    sockets,
    frames,
    until,
    barrier,
    call,
    callWith,
    args,
    stderrText,
    scheduleFrames,
    async close() {
      child.kill();
      await child.exited;
      await reader;
      await stderrReader;
      sockets.forEach((s) => s.destroy());
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// A broker that predates creation receipts ignores the extra field and registers
// the duty as it always did. Failing closed here would turn a version skew into a
// lane silently losing its recurring duty — strictly worse than losing the dedupe
// guarantee, which we keep but announce on stderr.
for (const version of [undefined, null, 2, "1"]) {
  test(`real shim still registers the duty for capability ${String(version)}, unguarded and warned`, async () => {
    const f = await fixture();
    try {
      const socket = f.sockets[0];
      socket.write(frame({ type: "hello_ack", scheduleCreationVersion: version }));
      await f.barrier(socket); // proves hello_ack was handled, not merely written
      const pending = f.call();
      const sent = await f.until(() => f.scheduleFrames()[0]);
      expect(sent.message.creation_key).toBe(f.args.creation_key);
      socket.write(
        frame({ type: "schedule_task_ack", rpcId: sent.message.rpcId, ok: true, id: 5, nextFireAt: 60000 })
      );
      const result = await pending;
      expect(result.result.isError).not.toBe(true);
      await f.until(() => (f.stderrText().includes("UNGUARDED") ? true : undefined));
    } finally {
      await f.close();
    }
  });
}

test("a duty with no creation_key is registered unguarded and warned; a malformed one is refused", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", scheduleCreationVersion: 1 }));
    await f.barrier(socket);
    const pending = f.callWith({});
    const sent = await f.until(() => f.scheduleFrames()[0]);
    expect(sent.message.creation_key).toBeUndefined();
    socket.write(
      frame({ type: "schedule_task_ack", rpcId: sent.message.rpcId, ok: true, id: 11, nextFireAt: 60000 })
    );
    expect((await pending).result.isError).not.toBe(true);
    await f.until(() => (f.stderrText().includes("UNGUARDED") ? true : undefined));
    // Supplied-but-blank is still a hard error: it would degrade to the unguarded
    // path while the caller believes it is guarded.
    const blank = await f.callWith({ creation_key: "   " });
    expect(blank.result.isError).toBe(true);
    await f.barrier(socket);
    expect(f.scheduleFrames()).toHaveLength(1);
  } finally {
    await f.close();
  }
});

test("disconnect fails pending creation, clears capability before new hello, and isolates stale ACK from retry", async () => {
  const f = await fixture();
  try {
    const firstSocket = f.sockets[0];
    firstSocket.write(frame({ type: "hello_ack", scheduleCreationVersion: 1 }));
    await f.barrier(firstSocket);
    const pending = f.call();
    const first = await f.until(() => f.scheduleFrames()[0]);
    expect(first.message.creation_key).toBe(f.args.creation_key);
    firstSocket.destroy(); // deliberately lose creation ACK
    const failed = await pending;
    expect(failed.result.isError).toBe(true);
    expect(failed.result.content[0].text).toContain("socket closed");
    const hello = await f.until(() =>
      f.frames.find((f) => f.socket !== firstSocket && f.message.type === "hello")
    );
    const secondSocket = hello.socket;
    await f.barrier(secondSocket);
    // The capability learnt on the FIRST socket must not survive it. Reconnecting
    // to a broker that advertises nothing has to warn again — that warning is the
    // only observable proof the flag was cleared.
    secondSocket.write(frame({ type: "hello_ack" }));
    await f.barrier(secondSocket);
    const stale = f.call();
    const staleSent = await f.until(() => f.scheduleFrames()[1]);
    await f.until(() => (f.stderrText().includes("does not advertise") ? true : undefined));
    secondSocket.write(
      frame({ type: "schedule_task_ack", rpcId: staleSent.message.rpcId, ok: true, id: 3, nextFireAt: 60000 })
    );
    expect((await stale).result.isError).not.toBe(true);
    secondSocket.write(frame({ type: "hello_ack", scheduleCreationVersion: 1 }));
    await f.barrier(secondSocket);
    let settled = false;
    const retry = f.call().then((result) => {
      settled = true;
      return result;
    });
    const second = await f.until(() => f.scheduleFrames()[2]);
    expect(second.message.creation_key).toBe(first.message.creation_key);
    expect(second.message.rpcId).not.toBe(first.message.rpcId);
    secondSocket.write(
      frame({ type: "schedule_task_ack", rpcId: first.message.rpcId, ok: true, id: 999, nextFireAt: 60000 })
    );
    await f.barrier(secondSocket);
    expect(settled).toBe(false);
    secondSocket.write(
      frame({ type: "schedule_task_ack", rpcId: second.message.rpcId, ok: true, id: 7, nextFireAt: 60000 })
    );
    const success = await retry;
    expect(success.result.isError).not.toBe(true);
    expect(success.result.content[0].text).toContain("7");
  } finally {
    await f.close();
  }
}, 10000);
