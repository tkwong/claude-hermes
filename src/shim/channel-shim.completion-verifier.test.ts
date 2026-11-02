import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRow, openInbox } from "../broker/inbox";
import { startBrokerIpc, type BrokerIpc } from "../broker/ipc";

const SESSION_KEY = "s-completion-verifier";
const TOKEN = "completion-test-token";
const CHAT_ID = "completion-chat";

type JudgeResponse =
  | { kind: "verdict"; verdict: "complete" | "incomplete" | "needs_input"; reason: string; delayMs?: number }
  | { kind: "malformed" };

describe("channel-shim completion verifier", () => {
  let dir: string;
  let db: Database;
  let ipc: BrokerIpc;
  let proc: Bun.Subprocess<"pipe", "pipe", "ignore">;
  let judge: ReturnType<typeof Bun.serve>;
  let rpcId = 0;
  let judgeCalls = 0;
  let judgeGate: Promise<void> | undefined;
  const judgeQueue: JudgeResponse[] = [];
  const judgeBodies: string[] = [];
  const replies: Array<{ chatId: string; text: string; final?: boolean }> = [];
  const rpcWaiters = new Map<number, (msg: Record<string, unknown>) => void>();
  let helloSeen!: () => void;
  const helloed = new Promise<void>((resolve) => {
    helloSeen = resolve;
  });

  function writeProfile(mode: "shadow" | "enforce", enabled = true): void {
    const path = join(dir, "profile.json");
    writeFileSync(
      path,
      JSON.stringify({
        version: 1,
        enabled,
        mode,
        sessionKey: SESSION_KEY,
        chatId: CHAT_ID,
        stateRoot: join(dir, "state"),
        model: "fake-judge",
        timeoutMs: 60,
        maxEvidenceChars: 2000,
      }),
      { mode: 0o600 }
    );
    chmodSync(path, 0o600);
  }

  function send(msg: object): void {
    proc.stdin.write(`${JSON.stringify(msg)}\n`);
    proc.stdin.flush();
  }

  function request(method: string, params?: object): Promise<Record<string, unknown>> {
    const id = ++rpcId;
    const done = new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`rpc ${method} timed out`)), 3000);
      rpcWaiters.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
    send({ jsonrpc: "2.0", id, method, params: params ?? {} });
    return done;
  }

  async function inbound(text: string): Promise<number> {
    const messageId = `message-${text}-${Math.random()}`;
    const row = await ipc.sendInbound(SESSION_KEY, text, {
      chat_id: CHAT_ID,
      message_id: messageId,
      user: "test",
      user_id: "u",
      ts: new Date().toISOString(),
      cwd: dir,
    });
    await ipc.awaitDelivered(SESSION_KEY, messageId, 2000);
    return row.seq;
  }

  async function callReply(args: Record<string, unknown>): Promise<{
    isError?: boolean;
    text: string;
  }> {
    const response = await request("tools/call", {
      name: "reply",
      arguments: { chat_id: CHAT_ID, text: "candidate", ...args },
    });
    const result = response.result as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError, text: result.content[0]?.text ?? "" };
  }

  async function waitForJudgeCalls(count: number): Promise<void> {
    const deadline = Date.now() + 2000;
    while (judgeCalls < count && Date.now() < deadline) await Bun.sleep(10);
    expect(judgeCalls).toBeGreaterThanOrEqual(count);
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "hermes-completion-gate-"));
    mkdirSync(join(dir, "state"), { recursive: true, mode: 0o700 });
    writeProfile("shadow");
    judge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        judgeCalls += 1;
        judgeBodies.push(await request.text());
        if (judgeGate) await judgeGate;
        const next = judgeQueue.shift() ?? { kind: "verdict", verdict: "complete", reason: "ok" };
        if (next.kind === "verdict" && next.delayMs) await Bun.sleep(next.delayMs);
        const text = next.kind === "malformed" ? "not json" : JSON.stringify(next);
        return Response.json({ content: [{ type: "text", text }] });
      },
    });

    db = openInbox(":memory:");
    ipc = await startBrokerIpc({
      sockPath: join(dir, "broker.sock"),
      inboxDb: db,
      onReply: async (reply) => {
        replies.push({ chatId: reply.chatId, text: reply.text, final: reply.final });
      },
      ensureSession: async () => {},
      recycleSession: async () => {},
      markDisconnect: () => {},
      verifyToken: (_session, token) => {
        if (token === TOKEN) helloSeen();
        return token === TOKEN;
      },
      pingIntervalMs: 5000,
      maxMissedPongs: 5,
    });

    proc = Bun.spawn([process.execPath, join(import.meta.dir, "channel-shim.ts")], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      env: {
        ...process.env,
        HERMES_BROKER_SOCK: ipc.sockPath,
        HERMES_SESSION_KEY: SESSION_KEY,
        HERMES_TOKEN: TOKEN,
        HERMES_CHANNEL_READY_GRACE_MS: "0",
        HERMES_COMPLETION_VERIFIER_PROFILE: join(dir, "profile.json"),
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${judge.port}`,
        ANTHROPIC_AUTH_TOKEN: "fake-judge-token",
      },
    });

    void (async () => {
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const chunk of proc.stdout) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            const msg = JSON.parse(line) as Record<string, unknown>;
            const waiter = typeof msg.id === "number" ? rpcWaiters.get(msg.id) : undefined;
            if (waiter) {
              rpcWaiters.delete(msg.id as number);
              waiter(msg);
            }
          }
          newline = buffer.indexOf("\n");
        }
      }
    })();

    await request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "completion-test", version: "0" },
    });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await helloed;
  });

  beforeEach(() => {
    judgeQueue.length = 0;
    judgeGate = undefined;
    writeProfile("shadow");
  });

  afterAll(async () => {
    proc?.kill();
    await ipc.close().catch(() => {});
    judge.stop(true);
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("progress, silent, files, and multi-seq replies bypass the judge", async () => {
    const first = await inbound("bypass");
    const before = judgeCalls;
    await callReply({ text: "working", final: false });
    await callReply({ text: "file answer", files: ["/tmp/result.pdf"] });
    const quiet = await inbound("quiet");
    await callReply({ text: "nothing to report", silent: true, completed_seqs: [quiet] });
    const second = await inbound("batch two");
    await callReply({ text: "batch done", completed_seqs: [second, await inbound("batch three")] });
    expect(judgeCalls).toBe(before);
    expect(getRow(db, first)?.state).toBe("answered");
  });

  test("an already-pipelined default reply bypasses v1 even with one completed seq", async () => {
    writeProfile("enforce");
    const first = await inbound("pipeline one");
    const second = await inbound("pipeline two");
    const before = judgeCalls;
    const result = await callReply({ text: "pipeline answer" });
    expect(result.isError).toBeUndefined();
    expect(judgeCalls).toBe(before);
    expect(getRow(db, first)?.state).toBe("answered");
    expect(getRow(db, second)?.state).toBe("delivered");
    writeProfile("enforce", false);
    await callReply({ text: "pipeline cleanup", completed_seqs: [second] });
  });

  test("shadow records an incomplete verdict but sends the candidate unchanged", async () => {
    const seq = await inbound("shadow goal");
    judgeQueue.push({ kind: "verdict", verdict: "incomplete", reason: "missing artifact" });
    const result = await callReply({ text: "background only" });
    expect(result.isError).toBeUndefined();
    expect(replies.at(-1)?.text).toBe("background only");
    expect(getRow(db, seq)?.state).toBe("answered");
    const events = readFileSync(join(dir, "state", "events.ndjson"), "utf8");
    expect(events).toContain("judge_incomplete");
    expect(events).not.toContain("background only");
    expect(events).not.toContain("missing artifact");
  });

  test("enforce complete sends through the existing ACK path", async () => {
    writeProfile("enforce");
    const seq = await inbound("complete goal");
    judgeQueue.push({ kind: "verdict", verdict: "complete", reason: "done" });
    const before = judgeCalls;
    const result = await callReply({ text: "complete answer" });
    expect(result.isError).toBeUndefined();
    expect(judgeCalls).toBe(before + 1);
    expect(replies.at(-1)?.text).toBe("complete answer");
    expect(getRow(db, seq)?.state).toBe("answered");
  });

  test("first rejection leaves the seq open and a repaired candidate sends", async () => {
    writeProfile("enforce");
    const seq = await inbound("revise the email");
    judgeQueue.push(
      { kind: "verdict", verdict: "incomplete", reason: "The revised email body is missing." },
      { kind: "verdict", verdict: "complete", reason: "The email is now present." }
    );
    const before = replies.length;
    const rejected = await callReply({ text: "I checked the background." });
    expect(rejected.isError).toBe(true);
    expect(rejected.text).toContain("The revised email body is missing.");
    expect(replies).toHaveLength(before);
    expect(getRow(db, seq)?.state).toBe("delivered");

    const repaired = await callReply({ text: "Here is the revised email: ..." });
    expect(repaired.isError).toBeUndefined();
    expect(replies.at(-1)?.text).toBe("Here is the revised email: ...");
    expect(getRow(db, seq)?.state).toBe("answered");
  });

  test("a second rejection exhausts the one-repair bound and fails open", async () => {
    writeProfile("enforce");
    const seq = await inbound("bounded repair");
    judgeQueue.push(
      { kind: "verdict", verdict: "incomplete", reason: "first gap" },
      { kind: "verdict", verdict: "incomplete", reason: "second gap" }
    );
    const first = await callReply({ text: "first candidate" });
    expect(first.isError).toBe(true);
    const second = await callReply({ text: "second candidate" });
    expect(second.isError).toBeUndefined();
    expect(judgeCalls).toBeGreaterThanOrEqual(2);
    expect(replies.at(-1)?.text).toBe("second candidate");
    expect(getRow(db, seq)?.state).toBe("answered");
  });

  test("concurrent replies for one seq allow only one initial rejection", async () => {
    writeProfile("enforce");
    const seq = await inbound("concurrent repair");
    judgeQueue.push(
      { kind: "verdict", verdict: "incomplete", reason: "first concurrent gap" },
      { kind: "verdict", verdict: "incomplete", reason: "second concurrent gap" }
    );
    let release!: () => void;
    judgeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const judgeBefore = judgeCalls;
    const repliesBefore = replies.length;
    const first = callReply({ text: "first concurrent candidate" });
    await waitForJudgeCalls(judgeBefore + 1);
    const second = callReply({ text: "second concurrent candidate" });
    release();
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(firstResult.isError).toBe(true);
    expect(secondResult.isError).toBeUndefined();
    expect(judgeCalls).toBe(judgeBefore + 2);
    expect(replies).toHaveLength(repliesBefore + 1);
    expect(getRow(db, seq)?.state).toBe("answered");
  });

  test("needs_input returns the judge's specific question as feedback without sending", async () => {
    writeProfile("enforce");
    const seq = await inbound("ambiguous request");
    judgeQueue.push({
      kind: "verdict",
      verdict: "needs_input",
      reason: "Which recipient should receive it?",
    });
    const result = await callReply({ text: "Which thing?" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Which recipient should receive it?");
    expect(getRow(db, seq)?.state).toBe("delivered");
    judgeQueue.push({ kind: "verdict", verdict: "complete", reason: "question asked" });
    await callReply({ text: "Which recipient should receive it?" });
    expect(getRow(db, seq)?.state).toBe("answered");
  });

  test("judge timeout and malformed output both fail open", async () => {
    writeProfile("enforce");
    const timeoutSeq = await inbound("timeout");
    const before = judgeCalls;
    judgeQueue.push({ kind: "verdict", verdict: "incomplete", reason: "late", delayMs: 150 });
    const timeout = await callReply({ text: "timeout candidate" });
    expect(timeout.isError).toBeUndefined();
    expect(judgeCalls).toBe(before + 1);
    expect(getRow(db, timeoutSeq)?.state).toBe("answered");

    const malformedSeq = await inbound("malformed");
    judgeQueue.push({ kind: "malformed" });
    const malformed = await callReply({ text: "malformed candidate" });
    expect(malformed.isError).toBeUndefined();
    expect(getRow(db, malformedSeq)?.state).toBe("answered");
  });

  test("a newer inbound fences a stale enforced judgment", async () => {
    writeProfile("enforce");
    const original = await inbound("original goal");
    let release!: () => void;
    judgeGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const callsBefore = judgeCalls;
    const pending = callReply({ text: "stale candidate" });
    await waitForJudgeCalls(callsBefore + 1);
    const newer = await inbound("new followup");
    release();
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.text).toContain("Newer user message");
    expect(replies.some((reply) => reply.text === "stale candidate")).toBe(false);
    expect(getRow(db, original)?.state).toBe("delivered");
    expect(getRow(db, newer)?.state).toBe("delivered");
    writeProfile("enforce", false);
    await callReply({ text: "cleanup", completed_seqs: [original, newer] });
    expect(getRow(db, original)?.state).toBe("answered");
    expect(getRow(db, newer)?.state).toBe("answered");
  });

  for (const kind of ["timeout", "malformed"] as const) {
    test(`a newer inbound fences a stale candidate after judge ${kind}`, async () => {
      writeProfile("enforce");
      const original = await inbound(`${kind} original`);
      let release!: () => void;
      judgeGate = new Promise<void>((resolve) => {
        release = resolve;
      });
      judgeQueue.push(
        kind === "timeout"
          ? { kind: "verdict", verdict: "incomplete", reason: "late", delayMs: 150 }
          : { kind: "malformed" }
      );
      const callsBefore = judgeCalls;
      const pending = callReply({ text: `${kind} stale candidate` });
      await waitForJudgeCalls(callsBefore + 1);
      const newer = await inbound(`${kind} followup`);
      release();
      const result = await pending;
      expect(result.isError).toBe(true);
      expect(result.text).toContain("Newer user message");
      expect(replies.some((reply) => reply.text === `${kind} stale candidate`)).toBe(false);
      expect(getRow(db, original)?.state).toBe("delivered");
      expect(getRow(db, newer)?.state).toBe("delivered");
      writeProfile("enforce", false);
      await callReply({ text: `${kind} cleanup`, completed_seqs: [original, newer] });
    });
  }

  test("disabling the profile restores normal egress on the next reply", async () => {
    const seq = await inbound("disabled gate");
    writeProfile("enforce", false);
    const before = judgeCalls;
    const result = await callReply({ text: "ordinary answer" });
    expect(result.isError).toBeUndefined();
    expect(judgeCalls).toBe(before);
    expect(getRow(db, seq)?.state).toBe("answered");
  });
});
