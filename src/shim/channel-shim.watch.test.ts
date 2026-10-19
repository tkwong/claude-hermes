/**
 * The watch tools end-to-end through the REAL shim against a fake broker peer.
 *
 * The property that matters most here is the one that differs from
 * schedule_task: on version skew the shim must refuse LOCALLY and never put a
 * watch_task frame on the wire. A broker predating watches logs the frame as
 * unknown and never acks, so "send it anyway" costs the lane the full ack
 * timeout and then fails — with the lane believing it was covered in between.
 */

import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFrameDecoder, frame } from "../broker/ipc";

type Message = Record<string, any>;

async function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "shim-watch-"));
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
      HERMES_SESSION_KEY: "watch-test",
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
  const args = {
    kind: "email",
    match: { from: "corpsec@vodich.sg", subject: "AGM" },
    prompt: "read the AGM papers and answer the outstanding questions",
    note: "SG compliance FY2026",
    creation_key: "request-123:vodich",
  };
  const call = (extra: object = {}) =>
    request("tools/call", { name: "watch_task", arguments: { ...args, ...extra } });
  const callRaw = (argumentsObject: object) =>
    request("tools/call", { name: "watch_task", arguments: argumentsObject });
  const text = (result: Message) => result.result.content[0].text as string;
  const stderrText = () => stderrBuffer;
  const watchFrames = () => frames.filter((f) => f.message.type === "watch_task");
  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "watch-test", version: "0" },
  });
  await until(() => frames.find((f) => f.message.type === "hello"));
  return {
    sockets,
    frames,
    until,
    barrier,
    request,
    call,
    callRaw,
    text,
    args,
    stderrText,
    watchFrames,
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

test("the tools are advertised with the one-shot contract in the description", async () => {
  const f = await fixture();
  try {
    const listed = await f.request("tools/list", {});
    const names = listed.result.tools.map((t: Message) => t.name);
    expect(names).toContain("watch_task");
    expect(names).toContain("list_watches");
    expect(names).toContain("cancel_watch");
    const watch = listed.result.tools.find((t: Message) => t.name === "watch_task");
    expect(watch.description).toContain("ONE-SHOT");
    expect(watch.description).toContain("schedule_task");
    expect(watch.inputSchema.required).toEqual(["kind", "match", "prompt"]);
    expect(watch.inputSchema.properties.kind.enum).toEqual(["email"]);
  } finally {
    await f.close();
  }
});

// The whole point of watchVersion: fail fast and locally, so the lane learns
// within a turn that it must fall back to a periodic check.
for (const version of [undefined, null, 2, "1"]) {
  test(`watch_task refuses without reaching the wire for capability ${String(version)}`, async () => {
    const f = await fixture();
    try {
      const socket = f.sockets[0];
      socket.write(frame({ type: "hello_ack", watchVersion: version }));
      await f.barrier(socket); // proves hello_ack was handled, not merely written
      const result = await f.call();
      expect(result.result.isError).toBe(true);
      expect(f.text(result)).toContain("schedule_task");
      await f.barrier(socket);
      expect(f.watchFrames()).toHaveLength(0);
    } finally {
      await f.close();
    }
  });
}

test("an armed watch carries its predicate to the broker and reports the deadline back", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(socket);

    const pending = f.call({ deadline: "2026-09-26T09:09:00Z" });
    const sent = await f.until(() => f.watchFrames()[0]);
    expect(sent.message.sessionKey).toBe("watch-test");
    expect(sent.message.kind).toBe("email");
    expect(sent.message.match).toEqual(f.args.match);
    expect(sent.message.prompt).toBe(f.args.prompt);
    expect(sent.message.note).toBe(f.args.note);
    expect(sent.message.deadline).toBe("2026-09-26T09:09:00Z");
    expect(sent.message.creation_key).toBe(f.args.creation_key);

    const deadlineAt = Date.parse("2026-09-26T09:09:00Z");
    socket.write(
      frame({
        type: "watch_task_ack",
        rpcId: sent.message.rpcId,
        ok: true,
        id: 4,
        deadlineAt,
        match: "from~corpsec@vodich.sg subject~agm",
      })
    );
    const result = await pending;
    expect(result.result.isError).not.toBe(true);
    expect(f.text(result)).toContain("watch #4");
    expect(f.text(result)).toContain("from~corpsec@vodich.sg");
    expect(f.text(result)).toContain(new Date(deadlineAt).toISOString());
    expect(f.text(result)).toContain("One-shot");
  } finally {
    await f.close();
  }
});

test("a broker-side rejection is surfaced verbatim instead of being dressed up as armed", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(socket);
    const pending = f.call();
    const sent = await f.until(() => f.watchFrames()[0]);
    socket.write(
      frame({
        type: "watch_task_ack",
        rpcId: sent.message.rpcId,
        ok: false,
        error: "match needs at least one of: from, subject, thread_id",
      })
    );
    const result = await pending;
    expect(result.result.isError).toBe(true);
    expect(f.text(result)).toContain("thread_id");
  } finally {
    await f.close();
  }
});

test("local validation rejects a bad call before the wire", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(socket);

    expect((await f.callRaw({ kind: "email", match: {}, prompt: "  " })).result.isError).toBe(true);
    expect((await f.callRaw({ kind: "", match: {}, prompt: "x" })).result.isError).toBe(true);
    const arrayMatch = await f.callRaw({ kind: "email", match: [], prompt: "x" });
    expect(arrayMatch.result.isError).toBe(true);
    expect(f.text(arrayMatch)).toContain("match must be an object");
    const blankKey = await f.call({ creation_key: "   " });
    expect(blankKey.result.isError).toBe(true);

    await f.barrier(socket);
    expect(f.watchFrames()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

// Same contract as schedule_task: a missing key costs the lane a duplicate at
// worst, so warn rather than refuse.
test("a watch with no creation_key is armed unguarded and warned", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(socket);
    const pending = f.callRaw({ kind: "email", match: { subject: "agm" }, prompt: "read it" });
    const sent = await f.until(() => f.watchFrames()[0]);
    expect(sent.message.creation_key).toBeUndefined();
    socket.write(
      frame({ type: "watch_task_ack", rpcId: sent.message.rpcId, ok: true, id: 9, deadlineAt: 1 })
    );
    expect((await pending).result.isError).not.toBe(true);
    await f.until(() => (f.stderrText().includes("UNGUARDED") ? true : undefined));
  } finally {
    await f.close();
  }
});

test("list_watches renders the open set, and says so plainly when there is none", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(socket);

    const empty = f.request("tools/call", { name: "list_watches", arguments: {} });
    const firstReq = await f.until(() => f.frames.find((x) => x.message.type === "list_watches"));
    socket.write(frame({ type: "list_watches_ack", rpcId: firstReq.message.rpcId, ok: true, watches: [] }));
    expect(f.text(await empty)).toContain("no open watches");

    const pending = f.request("tools/call", { name: "list_watches", arguments: {} });
    const secondReq = await f.until(() => f.frames.filter((x) => x.message.type === "list_watches")[1]);
    socket.write(
      frame({
        type: "list_watches_ack",
        rpcId: secondReq.message.rpcId,
        ok: true,
        watches: [
          {
            id: 4,
            kind: "email",
            match: "from~corpsec@vodich.sg",
            prompt: "read the AGM papers",
            note: "SG compliance FY2026",
            createdAt: 1_758_600_000_000,
            deadlineAt: Date.parse("2026-09-26T09:09:00Z"),
          },
        ],
      })
    );
    const rendered = f.text(await pending);
    expect(rendered).toContain("#4");
    expect(rendered).toContain("from~corpsec@vodich.sg");
    expect(rendered).toContain("2026-09-26T09:09:00.000Z");
    expect(rendered).toContain("SG compliance FY2026");
  } finally {
    await f.close();
  }
});

test("cancel_watch needs a numeric id and reports what the broker did", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(socket);

    const bad = await f.request("tools/call", { name: "cancel_watch", arguments: { id: "4" } });
    expect(bad.result.isError).toBe(true);

    const pending = f.request("tools/call", { name: "cancel_watch", arguments: { id: 4 } });
    const sent = await f.until(() => f.frames.find((x) => x.message.type === "cancel_watch"));
    expect(sent.message.id).toBe(4);
    socket.write(frame({ type: "cancel_watch_ack", rpcId: sent.message.rpcId, ok: true, cancelled: true }));
    expect((await pending).result.isError).not.toBe(true);
  } finally {
    await f.close();
  }
});

// A reconnect must not leave the shim believing the old broker's capability:
// the new peer may be an older daemon.
test("a disconnect fails the pending watch and clears the capability until the next hello_ack", async () => {
  const f = await fixture();
  try {
    const firstSocket = f.sockets[0];
    firstSocket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(firstSocket);
    const pending = f.call();
    await f.until(() => f.watchFrames()[0]);
    firstSocket.destroy(); // deliberately lose the ack

    const failed = await pending;
    expect(failed.result.isError).toBe(true);
    expect(f.text(failed)).toContain("socket closed");

    const hello = await f.until(() =>
      f.frames.find((x) => x.socket !== firstSocket && x.message.type === "hello")
    );
    const secondSocket = hello.socket;
    await f.barrier(secondSocket);

    const refused = await f.call();
    expect(refused.result.isError).toBe(true);
    expect(f.text(refused)).toContain("schedule_task");
    await f.barrier(secondSocket);
    expect(f.watchFrames()).toHaveLength(1); // nothing new reached the wire

    secondSocket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(secondSocket);
    const retry = f.call();
    const sent = await f.until(() => f.watchFrames()[1]);
    expect(sent.message.creation_key).toBe(f.args.creation_key);
    secondSocket.write(
      frame({ type: "watch_task_ack", rpcId: sent.message.rpcId, ok: true, id: 7, deadlineAt: 1 })
    );
    expect((await retry).result.isError).not.toBe(true);
  } finally {
    await f.close();
  }
}, 10000);

// Standing watches (2026/10/19): an older broker would accept the frame, ignore
// `standing`, and arm a 72h one-shot — so the shim refuses unless the broker
// advertised the feature.
test("a standing watch is refused locally when the broker did not advertise it", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", watchVersion: 1 }));
    await f.barrier(socket);
    const result = await f.call({ standing: true });
    expect(result.result.isError).toBe(true);
    expect(f.text(result)).toContain("standing");
    await f.barrier(socket);
    expect(f.watchFrames()).toHaveLength(0);
  } finally {
    await f.close();
  }
});

test("a standing watch reaches the broker and reports as never-expiring", async () => {
  const f = await fixture();
  try {
    const socket = f.sockets[0];
    socket.write(frame({ type: "hello_ack", watchVersion: 1, watchFeatures: ["standing", "regex"] }));
    await f.barrier(socket);
    const pending = f.call({ standing: true, match: { from_regex: "@vodich\\.com\\.sg" } });
    const sent = await f.until(() => f.watchFrames()[0]);
    expect(sent.message.standing).toBe(true);
    expect(sent.message.match).toEqual({ from_regex: "@vodich\\.com\\.sg" });
    socket.write(
      frame({
        type: "watch_task_ack",
        rpcId: sent.message.rpcId,
        ok: true,
        id: 7,
        deadlineAt: 253_402_300_799_000,
        match: "from=/@vodich\\.com\\.sg/i",
        standing: true,
      })
    );
    const result = await pending;
    expect(result.result.isError).not.toBe(true);
    expect(f.text(result)).toContain("standing watch #7");
    expect(f.text(result)).toContain("never expires");
  } finally {
    await f.close();
  }
});
