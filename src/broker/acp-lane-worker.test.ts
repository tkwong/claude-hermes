import type { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startAcpLaneWorker, type AcpLaneWorkerHandle } from "./acp-lane-worker";
import { getRowByMsgId, openInbox } from "./inbox";
import { startBrokerIpc, type BrokerIpc } from "./ipc";

const FAKE_ACP_AGENT_SRC = `
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const logFile = process.env.FAKE_ACP_LOG || "";
function record(event: object) {
  if (logFile) appendFileSync(logFile, JSON.stringify(event) + "\\n", "utf8");
}

function send(msg: object) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
}

let sessionId = "sess-new-1";
let mcpServerSpec: { name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> } | undefined;
let nextClientReqId = 900;
const pendingClientReq = new Map<number, (res: any) => void>();

const configOptions = [
  {
    id: "model",
    category: "model",
    type: "select",
    currentValue: "gemini-4-neon",
    options: [
      { value: "gemini-4-neon", name: "Gemini 4 Neon" },
      { value: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      { value: "gpt-6.2-sol", name: "GPT 6.2 Sol" },
    ],
  },
  {
    id: "thought_level",
    category: "thought_level",
    type: "select",
    currentValue: "medium",
    options: [
      { value: "low", name: "Low" },
      { value: "medium", name: "Medium" },
      { value: "high", name: "High" },
      { value: "xhigh", name: "Extra" },
    ],
  },
  {
    id: "mode",
    category: "mode",
    type: "select",
    currentValue: "default",
    options: [
      { value: "default", name: "Default" },
      { value: "auto", name: "Auto" },
      { value: "agent-full-access", name: "Full access" },
    ],
  },
];

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  void handleLine(line);
});

async function handleLine(line: string) {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && ("result" in msg || "error" in msg) && !msg.method) {
    const waiter = pendingClientReq.get(msg.id);
    if (waiter) {
      pendingClientReq.delete(msg.id);
      waiter(msg);
    }
    return;
  }

  const { id, method, params } = msg;
  record({ method, params });

  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    return;
  }

  if (method === "session/resume") {
    if (params.sessionId === "sess-reject") {
      send({ id, error: { code: -32000, message: "Session not found" } });
      return;
    }
    sessionId = params.sessionId;
    mcpServerSpec = params.mcpServers?.[0];
    send({ id, result: { sessionId, configOptions } });
    return;
  }

  if (method === "session/new") {
    sessionId = "sess-" + Math.random().toString(36).slice(2, 8);
    mcpServerSpec = params.mcpServers?.[0];
    send({ id, result: { sessionId, configOptions } });
    return;
  }

  if (method === "session/set_config_option") {
    const opt = configOptions.find((o) => o.id === params.configId);
    if (opt) opt.currentValue = params.value;
    send({ id, result: { configOptions } });
    return;
  }

  if (method === "session/prompt") {
    const promptText: string = params.prompt?.[0]?.text ?? "";
    if (promptText.includes("CRASH_MID_TURN")) {
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "HALF_BAKED_PARTIAL" },
          },
        },
      });
      setTimeout(() => process.exit(17), 20);
      return;
    }

    if (promptText.includes("ASK_PERMISSION")) {
      const reqId = nextClientReqId++;
      const permPromise = new Promise<any>((resolve) => pendingClientReq.set(reqId, resolve));
      send({
        id: reqId,
        method: "session/request_permission",
        params: {
          sessionId,
          options: [
            { optionId: "deny-1", kind: "reject_once" },
            { optionId: "allow-always-1", kind: "allow_always" },
          ],
        },
      });
      const permRes = await permPromise;
      record({ permissionOutcome: permRes.result?.outcome });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Permission granted: " + permRes.result?.outcome?.optionId },
          },
        },
      });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    if (promptText.includes("USE_MCP_TOOLS") && mcpServerSpec) {
      const envObj: Record<string, string> = { ...process.env } as Record<string, string>;
      for (const pair of mcpServerSpec.env ?? []) {
        envObj[pair.name] = pair.value;
      }
      const client = new Client({ name: "fake-acp-agent", version: "1.0.0" }, { capabilities: {} });
      const transport = new StdioClientTransport({
        command: mcpServerSpec.command,
        args: mcpServerSpec.args,
        env: envObj,
      });
      await client.connect(transport);
      await client.callTool({
        name: "progress",
        arguments: { chat_id: "chan-acp", text: "🔍 Testing MCP progress" },
      });
      await client.callTool({
        name: "reply",
        arguments: { chat_id: "chan-acp", text: "Explicit MCP reply!", final: true },
      });
      await client.close();
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Trailing prose that should not double post" },
          },
        },
      });
      send({ id, result: { stopReason: "end_turn" } });
      return;
    }

    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-1",
          title: "Read notes",
          status: "completed",
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Auto-delivered ACP prose answer" },
        },
      },
    });
    send({ id, result: { stopReason: "end_turn" } });
    return;
  }

  send({ id, error: { code: -32601, message: "Unknown method " + method } });
}
`;

async function waitFor(pred: () => boolean, timeoutMs = 6000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

describe("ACP lane worker + Hermes MCP bridge", () => {
  let dir: string;
  let db: Database;
  let ipc: BrokerIpc;
  let sockPath: string;
  let fakeAgentPath: string;
  let fakeLogPath: string;
  let stateFile: string;
  let transcriptFile: string;
  let worker: AcpLaneWorkerHandle | undefined;
  let replies: Array<{ chatId: string; text: string; replyTo?: string }>;
  let progresses: Array<{ chatId: string; text: string }>;
  let fatals: string[];
  const sessionKey = "workspace:acp-test";
  const token = "acp-secret-token";

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "hermes-acp-worker-test-"));
    db = openInbox(":memory:");
    sockPath = join(dir, "broker.sock");
    fakeAgentPath = join(dir, "fake-acp-agent.ts");
    fakeLogPath = join(dir, "fake-acp.ndjson");
    stateFile = join(dir, "acp-state.json");
    transcriptFile = join(dir, "acp-transcript.jsonl");
    writeFileSync(fakeAgentPath, FAKE_ACP_AGENT_SRC, "utf8");

    replies = [];
    progresses = [];
    fatals = [];

    ipc = await startBrokerIpc({
      sockPath,
      inboxDb: db,
      onReply: async (r) => {
        replies.push({ chatId: r.chatId, text: r.text, replyTo: r.replyTo });
      },
      onProgress: async (p) => {
        progresses.push({ chatId: p.chatId, text: p.text });
      },
      ensureSession: async () => {},
      recycleSession: async () => {},
      verifyToken: (sk, t) => sk === sessionKey && t === token,
      pingIntervalMs: 500,
    });
  });

  afterEach(async () => {
    await worker?.stop();
    worker = undefined;
    await ipc.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("configures model/effort/mode, auto-delivers end_turn prose, and writes work transcript", async () => {
    process.env.FAKE_ACP_LOG = fakeLogPath;
    worker = await startAcpLaneWorker({
      cli: "agy",
      model: "gemini-4-carbon",
      effort: "max", // clamps to xhigh on agy
      cliBin: process.execPath,
      cliArgs: [fakeAgentPath],
      cwd: dir,
      sessionKey,
      brokerSock: sockPath,
      token,
      sessionSlot: "slot-1",
      stateFile,
      transcriptFile,
      quiet: true,
      onFatal: (r) => fatals.push(r),
    });

    await ipc.sendInbound(sessionKey, "Hello Gemini via ACP", {
      chat_id: "chan-acp",
      message_id: "1001",
      user: "benjamin",
      user_id: "u1",
      ts: new Date().toISOString(),
      cwd: dir,
      source: "discord",
    });

    await waitFor(() => replies.length === 1);
    expect(replies[0]).toEqual({
      chatId: "chan-acp",
      text: "Auto-delivered ACP prose answer",
      replyTo: "1001",
    });
    expect(getRowByMsgId(db, "1001")?.state).toBe("answered");
    expect(fatals).toEqual([]);

    const logRows = readFileSync(fakeLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const configCalls = logRows
      .filter((r) => r.method === "session/set_config_option")
      .map((r) => ({ id: r.params.configId, value: r.params.value }));
    expect(configCalls).toEqual([
      { id: "model", value: "gemini-4-carbon" },
      { id: "thought_level", value: "xhigh" },
      { id: "mode", value: "auto" },
    ]);

    const txContent = readFileSync(transcriptFile, "utf8");
    expect(txContent).toContain("Read notes");
    expect(txContent).toContain("Auto-delivered ACP prose answer");
  });

  test("exposes Hermes MCP tools to ACP child and avoids duplicate reply when reply(final:true) is called", async () => {
    process.env.FAKE_ACP_LOG = fakeLogPath;
    worker = await startAcpLaneWorker({
      cli: "codex",
      model: "gpt-6.2-sol",
      effort: "high",
      cliBin: process.execPath,
      cliArgs: [fakeAgentPath],
      cwd: dir,
      sessionKey,
      brokerSock: sockPath,
      token,
      sessionSlot: "slot-mcp",
      stateFile,
      transcriptFile,
      quiet: true,
      onFatal: (r) => fatals.push(r),
    });

    await ipc.sendInbound(sessionKey, "USE_MCP_TOOLS please", {
      chat_id: "chan-acp",
      message_id: "1002",
      user: "benjamin",
      user_id: "u1",
      ts: new Date().toISOString(),
      cwd: dir,
      source: "discord",
    });

    await waitFor(() => replies.length === 1);
    await Bun.sleep(100);
    expect(progresses).toEqual([{ chatId: "chan-acp", text: "🔍 Testing MCP progress" }]);
    expect(replies).toEqual([{ chatId: "chan-acp", text: "Explicit MCP reply!", replyTo: undefined }]);
    expect(getRowByMsgId(db, "1002")?.state).toBe("answered");
    expect(fatals).toEqual([]);
  });

  test("auto-approves session/request_permission and resumes persisted ACP session on same slot", async () => {
    process.env.FAKE_ACP_LOG = fakeLogPath;
    worker = await startAcpLaneWorker({
      cli: "codex",
      model: "gpt-6.2-sol",
      cliBin: process.execPath,
      cliArgs: [fakeAgentPath],
      cwd: dir,
      sessionKey,
      brokerSock: sockPath,
      token,
      sessionSlot: "slot-resume",
      stateFile,
      transcriptFile,
      quiet: true,
      onFatal: (r) => fatals.push(r),
    });

    await ipc.sendInbound(sessionKey, "ASK_PERMISSION", {
      chat_id: "chan-acp",
      message_id: "1003",
      user: "benjamin",
      user_id: "u1",
      ts: new Date().toISOString(),
      cwd: dir,
      source: "discord",
    });

    await waitFor(() => replies.length === 1);
    expect(replies[0]?.text).toBe("Permission granted: allow-always-1");

    const savedSessionId = JSON.parse(readFileSync(stateFile, "utf8")).sessionId as string;
    expect(savedSessionId).toStartWith("sess-");

    await worker.stop();
    worker = await startAcpLaneWorker({
      cli: "codex",
      model: "gpt-6.2-sol",
      cliBin: process.execPath,
      cliArgs: [fakeAgentPath],
      cwd: dir,
      sessionKey,
      brokerSock: sockPath,
      token,
      sessionSlot: "slot-resume",
      stateFile,
      transcriptFile,
      quiet: true,
      onFatal: (r) => fatals.push(r),
    });

    const logRows = readFileSync(fakeLogPath, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(logRows.some((r) => r.method === "session/resume" && r.params.sessionId === savedSessionId)).toBe(
      true
    );
  });

  test("discards partial output on mid-turn ACP disconnect and leaves inbound unanswered for replay", async () => {
    process.env.FAKE_ACP_LOG = fakeLogPath;
    worker = await startAcpLaneWorker({
      cli: "agy",
      model: "gemini-4-carbon",
      cliBin: process.execPath,
      cliArgs: [fakeAgentPath],
      cwd: dir,
      sessionKey,
      brokerSock: sockPath,
      token,
      sessionSlot: "slot-crash",
      stateFile,
      transcriptFile,
      quiet: true,
      onFatal: (r) => fatals.push(r),
    });

    await ipc.sendInbound(sessionKey, "CRASH_MID_TURN", {
      chat_id: "chan-acp",
      message_id: "1004",
      user: "benjamin",
      user_id: "u1",
      ts: new Date().toISOString(),
      cwd: dir,
      source: "discord",
    });

    await waitFor(() => fatals.length > 0);
    expect(replies).toEqual([]);
    expect(getRowByMsgId(db, "1004")?.state).toBe("delivered");
  });
});
