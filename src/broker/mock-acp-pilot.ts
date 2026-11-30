import { readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { threadKey } from "../router/session-key";
import type { InboxMeta } from "./inbox";
import { createFrameDecoder, frame } from "./ipc";
import { MOCK_ACP_FAILURE, MOCK_ACP_FAULT, MOCK_ACP_READ } from "./mock-acp-config";

function rpcLine(message: object): string {
  return `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`;
}

async function mockAgent() {
  const sessionId = "mock";
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method, params } = JSON.parse(line);
    const send = (message: object) => process.stdout.write(rpcLine(message));
    const update = (change: object) => send({ method: "session/update", params: { sessionId, update: change } });
    if (method === "initialize") {
      send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
    } else if (method === "session/new" && params.cwd === process.cwd() && params.mcpServers.length === 0) {
      send({ id, result: { sessionId } });
    } else if (method === "session/prompt" && params.sessionId === sessionId) {
      const prompt = params.prompt[0].text;
      if (prompt === MOCK_ACP_FAULT) {
        const change = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "PARTIAL_DISCONNECT" } };
        process.stdout.write(rpcLine({ method: "session/update", params: { sessionId, update: change } }), () => process.exit(17));
        return;
      }
      if (prompt !== MOCK_ACP_READ) throw new Error("Not a mock fixture prompt");
      update({ sessionUpdate: "tool_call", toolCallId: "read-1", title: "Read sample.txt", status: "in_progress" });
      const text = (await readFile(join(process.cwd(), "sample.txt"), "utf8")).trim();
      if (!/^[a-z0-9 -]{1,100}$/i.test(text)) throw new Error("Invalid mock sample");
      update({ sessionUpdate: "tool_call_update", toolCallId: "read-1", status: "completed" });
      update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
      send({ id, result: { stopReason: "end_turn" } });
    } else {
      send({ id, error: { code: -32601, message: "Unsupported mock request" } });
    }
  }
}

async function mockTurn(prompt: string): Promise<string> {
  const child = Bun.spawn([process.execPath, import.meta.path, "--agent"], {
    env: {}, stdin: "pipe", stdout: "pipe", stderr: "ignore",
  });
  const reader = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const send = (id: number, method: string, params: object) => {
    child.stdin.write(rpcLine({ id, method, params }));
    child.stdin.flush();
  };
  const timer = setTimeout(() => child.kill(), 5000);
  let buffer = "";
  let sessionId: string | undefined;
  let text = "";
  const steps = new Set<string>();
  try {
    send(1, "initialize", { protocolVersion: 1, clientCapabilities: {} });
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return MOCK_ACP_FAILURE;
      buffer += value;
      let next: number;
      while ((next = buffer.indexOf("\n")) >= 0) {
        const message = JSON.parse(buffer.slice(0, next));
        buffer = buffer.slice(next + 1);
        if (message.error) return MOCK_ACP_FAILURE;
        if (message.id === 1 && message.result.protocolVersion === 1) {
          send(2, "session/new", { cwd: process.cwd(), mcpServers: [] });
        } else if (message.id === 2 && typeof message.result.sessionId === "string") {
          sessionId = message.result.sessionId;
          send(3, "session/prompt", { sessionId, prompt: [{ type: "text", text: prompt }] });
        } else if (message.method === "session/update" && sessionId && message.params.sessionId === sessionId) {
          const update = message.params.update;
          if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") text += update.content.text;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") steps.add(update.toolCallId);
        } else if (message.id === 3 && message.result.stopReason === "end_turn" && text && steps.size === 1) {
          return `${text}\n\nWorked 1 step\n||Read sample.txt||`;
        }
      }
    }
  } catch {
    return MOCK_ACP_FAILURE;
  } finally {
    clearTimeout(timer);
    child.kill();
    await Promise.allSettled([child.exited, reader.cancel()]);
  }
}

async function runWorker() {
  const [threadId, ownerId] = process.argv.slice(2);
  const { HERMES_BROKER_SOCK: socketPath, HERMES_TOKEN: token } = process.env;
  if (!threadId || !ownerId || !socketPath || !token) throw new Error("Mock worker has no lane binding");
  delete process.env.HERMES_TOKEN;
  const sessionKey = threadKey("discord", threadId);
  const socket = connect(socketPath);
  const send = (message: object) => socket.write(frame(message));
  let connected = false;
  let work = Promise.resolve();
  socket.on("data", createFrameDecoder((message) => {
    if (message.type === "hello_ack") {
      if (message.sessionKey === sessionKey && message.completionScope === "exact-v1") connected = true;
      else socket.destroy();
    } else if (message.type === "ping") {
      send({ type: "pong" });
    } else if (message.type === "reply_ack" && message.ok === false) {
      console.error("Mock ACP reply needs Discord read-back before any retry");
    } else if (message.type === "inbound" && connected && message.sessionKey === sessionKey && typeof message.seq === "number") {
      const meta = message.meta as InboxMeta;
      const seq = message.seq;
      const prompt = meta.raw;
      if (meta.chat_id !== threadId || meta.user_id !== ownerId || !/^\d{17,20}$/.test(meta.message_id)) return;
      if (prompt !== MOCK_ACP_READ && prompt !== MOCK_ACP_FAULT) return;
      send({ type: "inbound_ack", seq });
      work = work.then(async () => {
        const text = await mockTurn(prompt);
        if (socket.destroyed) return;
        try {
          // An interrupted POST can have succeeded; a replay must wait for Discord read-back.
          await writeFile(join(process.cwd(), `.mock-acp-attempt-${meta.message_id}`), "", { mode: 0o600, flag: "wx" });
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
          return;
        }
        if (!socket.destroyed) send({ type: "reply", rpcId: meta.message_id, final: true, completed_seqs: [seq], chat_id: threadId, reply_to: meta.message_id, text });
      }).catch(() => console.error("Mock ACP turn could not finish"));
    }
  }, () => socket.destroy()));
  socket.on("error", () => { process.exitCode = 1; });
  socket.once("connect", () => send({ type: "hello", token, sessionKey, shimPid: process.pid }));
}

if (process.argv[2] === "--agent") await mockAgent();
else await runWorker();
