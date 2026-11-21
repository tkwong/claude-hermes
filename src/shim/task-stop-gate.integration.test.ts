import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeliveryController } from "../broker/delivery-contracts";
import { openInbox, getRow } from "../broker/inbox";
import { startBrokerIpc, frame, createFrameDecoder } from "../broker/ipc";
import { connect } from "node:net";
import type { StopJudgment, TaskRecord } from "./task-stop-policy";
import { collectTaskEvidence } from "../broker/task-evidence";

const judgment = (patch: Partial<StopJudgment> = {}): StopJudgment => ({
  decision: "continue",
  missingIds: ["answer"],
  actionableIds: ["answer"],
  waitingItems: [],
  nextStep: "finish the already authorized work and verify it",
  reason: "work remains",
  evidenceRefs: [],
  progressProposals: [],
  optionAssessment: "not_needed",
  actionClass: "analysis",
  ...patch,
});
async function harness(mode: "shadow" | "enforce" = "enforce", localCheck = false) {
  const dir = mkdtempSync(join(tmpdir(), "stop-wire-"));
  const db = openInbox(":memory:");
  let enabled = true;
  let response: unknown = judgment();
  let gate: Promise<void> | undefined;
  let judgeCalls = 0;
  let failEgress = false;
  const judge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      judgeCalls++;
      if (gate) await gate;
      return Response.json({
        content: [{ type: "text", text: typeof response === "string" ? response : JSON.stringify(response) }],
      });
    },
  });
  const transcript = join(dir, "trace.jsonl");
  writeFileSync(transcript, "");
  const tasks = createDeliveryController(db, {
    mode: () => mode,
    enabled: () => enabled,
    evidence: (t, b) => collectTaskEvidence(t, b, transcript, []),
  });
  const sent: string[] = [];
  const ipc = await startBrokerIpc({
    sockPath: join(dir, "broker.sock"),
    inboxDb: db,
    taskController: tasks,
    taskJudgeProfile: () => ({
      version: 1,
      enabled,
      mode,
      sessionKey: "lane",
      chatId: "chat",
      stateRoot: dir,
      model: "fake",
      timeoutMs: 1000,
      maxEvidenceChars: 2000,
    }),
    onReply: async (r) => {
      if (failEgress) throw new Error("send failed");
      sent.push(r.text);
      return { kind: "posted", messageIds: [String(1500000000000000000n + BigInt(sent.length))] };
    },
    ensureSession: async () => {},
    recycleSession: async () => {},
    markDisconnect: () => {},
    verifyToken: (_s, t) => t === "fake",
    pingIntervalMs: 60000,
  });
  const meta = {
    source: "discord" as const,
    discordAuthenticated: true,
    chat_id: "chat",
    message_id: "1500000000000000009",
    user: "owner",
    user_id: "owner",
    ts: new Date().toISOString(),
    cwd: dir,
    raw: "complete this task",
  };
  const row = await ipc.sendInbound("lane", "complete this task", meta);
  tasks.register({
    id: "task",
    rootSeq: row.seq,
    sessionKey: "lane",
    chatId: "chat",
    cwd: dir,
    ownerId: "owner",
    goal: "complete this task",
    scopeText: "local only",
    acceptance: [
      {
        id: "answer",
        description: "deliver the result",
        evidenceKind: localCheck ? "local_check" : "text",
        dependsOn: [],
        allowedMilestones: ["analysed", "drafted", "validated"],
        ...(localCheck ? { check: { command: "bun test result.test.ts", targetPath: "result.ts" } } : {}),
      },
    ],
    waitingBasis: [
      { id: "approval", criterionId: "answer", kind: "approval", sourceRef: "root" },
      { id: "input", criterionId: "answer", kind: "input", sourceRef: "root" },
    ],
  });
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "channel-shim.ts")], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    env: {
      ...process.env,
      HERMES_SESSION_KEY: "lane",
      HERMES_TOKEN: "fake",
      HERMES_BROKER_SOCK: ipc.sockPath,
      HERMES_CHANNEL_READY_GRACE_MS: "0",
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${judge.port}`,
      ANTHROPIC_AUTH_TOKEN: "fake",
    },
  });
  let id = 0;
  const waiters = new Map<number, (r: any) => void>();
  const reader = (async () => {
    let b = "";
    const d = new TextDecoder();
    for await (const chunk of proc.stdout) {
      b += d.decode(chunk, { stream: true });
      let n: number;
      while ((n = b.indexOf("\n")) >= 0) {
        const msg = JSON.parse(b.slice(0, n));
        b = b.slice(n + 1);
        waiters.get(msg.id)?.(msg);
      }
    }
  })();
  function request(method: string, params: object = {}) {
    const key = ++id;
    const result = new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("shim timeout")), 5000);
      waiters.set(key, (r) => {
        clearTimeout(timer);
        waiters.delete(key);
        resolve(r);
      });
    });
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: key, method, params }) + "\n");
    proc.stdin.flush();
    return result;
  }
  await request("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "test", version: "0" },
  });
  proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  proc.stdin.flush();
  await ipc.awaitDelivered("lane", meta.message_id, 3000);
  return {
    dir,
    db,
    tasks,
    seq: row.seq,
    sent,
    transcript,
    ipc,
    meta,
    killShim: async () => {
      proc.kill();
      await proc.exited;
      await reader;
    },
    get judgeCalls() {
      return judgeCalls;
    },
    setResponse(v: unknown) {
      response = v;
    },
    setGate(p: Promise<void>) {
      gate = p;
    },
    disable() {
      enabled = false;
    },
    failSend(v: boolean) {
      failEgress = v;
    },
    reply: async (text: string, extra: object = {}) =>
      (await request("tools/call", { name: "reply", arguments: { chat_id: "chat", text, ...extra } })).result,
    async close() {
      proc.kill();
      await proc.exited;
      await reader;
      await ipc.close();
      judge.stop(true);
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("enforced continue keeps obligation open; actual local test then permits completion", async () => {
  const h = await harness("enforce", true);
  try {
    const first = await h.reply("I could run the test next");
    expect(first.isError).toBe(true);
    expect(h.sent).toHaveLength(0);
    expect(getRow(h.db, h.seq)?.state).toBe("delivered");
    expect(first.content[0].text).toContain("繼續執行");
    writeFileSync(join(h.dir, "result.ts"), "export const answer=42;");
    writeFileSync(
      join(h.dir, "result.test.ts"),
      'import {expect,test} from "bun:test"; import {answer} from "./result"; test("result",()=>expect(answer).toBe(42));'
    );
    const run = Bun.spawnSync([process.execPath, "test", "result.test.ts"], { cwd: h.dir });
    expect(run.exitCode).toBe(0);
    writeFileSync(
      h.transcript,
      [
        {
          type: "user",
          origin: { kind: "channel", server: "plugin:discord:discord" },
          message: { content: `<channel chat_id="chat" inbound_seq="${h.seq}">task</channel>` },
        },
        {
          type: "assistant",
          cwd: h.dir,
          message: {
            content: [
              { type: "tool_use", id: "check", name: "Bash", input: { command: "bun test result.test.ts" } },
            ],
          },
        },
        {
          type: "user",
          timestamp: new Date().toISOString(),
          cwd: h.dir,
          toolUseResult: { stdout: run.stdout.toString(), stderr: run.stderr.toString(), interrupted: false },
          message: {
            content: [{ type: "tool_result", tool_use_id: "check", is_error: false, content: "test result" }],
          },
        },
      ]
        .map((r) => JSON.stringify(r))
        .join("\n")
    );
    const task = h.tasks.status("task") as TaskRecord;
    const evidence = collectTaskEvidence(
      task,
      [{ seq: h.seq, taskId: "task", revision: 1, sourceKind: "human" }],
      h.transcript,
      []
    );
    expect(evidence).toHaveLength(1);
    h.setResponse(
      judgment({
        decision: "complete",
        missingIds: [],
        actionableIds: [],
        evidenceRefs: [evidence[0]!.id],
        nextStep: "",
      })
    );
    const final = await h.reply("Implemented and tested");
    expect(final.isError).not.toBe(true);
    expect(h.sent).toHaveLength(1);
    expect(h.tasks.status("task")?.status).toBe("complete");
    expect(getRow(h.db, h.seq)?.state).toBe("answered");
    expect(readFileSync(join(h.dir, "result.ts"), "utf8")).toContain("42");
  } finally {
    await h.close();
  }
}, 10000);

test("awaiting approval is answered message but pending task", async () => {
  const h = await harness();
  try {
    h.setResponse(
      judgment({
        decision: "awaiting_approval",
        actionableIds: [],
        actionClass: "requires_approval",
        waitingItems: [{ criterionId: "answer", kind: "approval", basisRef: "approval" }],
      })
    );
    expect((await h.reply("Need approval for the remaining effect")).isError).not.toBe(true);
    expect(getRow(h.db, h.seq)?.state).toBe("answered");
    expect(h.tasks.status("task")?.status).toBe("awaiting_approval");
  } finally {
    await h.close();
  }
});

test("trusted answer to an input question resumes same scope and is reviewed to completion", async () => {
  const h = await harness();
  try {
    h.setResponse(
      judgment({
        decision: "awaiting_input",
        actionableIds: [],
        waitingItems: [{ criterionId: "answer", kind: "input", basisRef: "input" }],
      })
    );
    expect((await h.reply("Which subject?")).isError).not.toBe(true);
    expect(h.tasks.status("task")?.status).toBe("awaiting_input");
    const messageId = "1500000000000000040";
    const answer = await h.ipc.sendInbound("lane", "Use local tests", {
      ...h.meta,
      message_id: messageId,
      replyReferenceId: "1500000000000000001",
      raw: "Use local tests",
    });
    await h.ipc.awaitDelivered("lane", messageId, 3000);
    expect(h.tasks.status("task")?.status).toBe("active");
    expect(h.tasks.status("task")?.scopeText).toBe("local only");
    h.setResponse(judgment({ decision: "complete", missingIds: [], actionableIds: [] }));
    expect((await h.reply("The requested analysis")).isError).not.toBe(true);
    expect(getRow(h.db, answer.seq)?.state).toBe("answered");
    expect(h.tasks.status("task")?.status).toBe("complete");
    expect(h.judgeCalls).toBe(2);
  } finally {
    await h.close();
  }
});

test("malformed judge fails open with unfinished notice and blocked task", async () => {
  const h = await harness();
  try {
    h.setResponse("broken JSON");
    expect((await h.reply("claimed complete")).isError).not.toBe(true);
    expect(h.sent[0]).toContain("工作未完成");
    expect(h.tasks.status("task")?.status).toBe("blocked");
  } finally {
    await h.close();
  }
});

test("shadow observes without extra execution or operative completion", async () => {
  const h = await harness("shadow");
  try {
    expect((await h.reply("not finished")).isError).not.toBe(true);
    expect(h.judgeCalls).toBe(1);
    expect(h.sent).toEqual(["not finished"]);
    expect(h.tasks.status("task")?.status).toBe("active");
    expect(h.tasks.status("task")?.continuationCount).toBe(0);
  } finally {
    await h.close();
  }
});

test("reconnected lane receives durable next-step guidance instead of a resend request", async () => {
  const h = await harness();
  let socket: ReturnType<typeof connect> | undefined;
  try {
    expect((await h.reply("not done")).isError).toBe(true);
    await h.killShim();
    const replay = await new Promise<any>((resolve, reject) => {
      socket = connect(h.ipc.sockPath);
      const timer = setTimeout(() => reject(new Error("replay timeout")), 2000);
      socket.on("connect", () =>
        socket!.write(frame({ type: "hello", sessionKey: "lane", token: "fake", shimPid: 1 }))
      );
      socket.on(
        "data",
        createFrameDecoder((m) => {
          if (m.type === "inbound") {
            clearTimeout(timer);
            resolve(m);
          }
        })
      );
    });
    expect(replay.content).toContain("繼續執行");
    expect(replay.content).toContain("finish the already authorized work");
    expect(h.tasks.status("task")?.continuationCount).toBe(1);
  } finally {
    socket?.destroy();
    await h.close();
  }
});

test("shadow never suppresses a reply when new input arrives during judgment", async () => {
  const h = await harness("shadow");
  let release!: () => void;
  try {
    h.setGate(
      new Promise<void>((r) => {
        release = r;
      })
    );
    const pending = h.reply("unchanged shadow candidate");
    const deadline = Date.now() + 1000;
    while (h.judgeCalls === 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(h.judgeCalls).toBe(1);
    await h.ipc.sendInbound("lane", "new input", {
      ...h.meta,
      message_id: "1500000000000000050",
      raw: "new input",
    });
    release();
    expect((await pending).isError).not.toBe(true);
    expect(h.sent).toEqual(["unchanged shadow candidate"]);
    expect(getRow(h.db, h.seq)?.state).toBe("answered");
    expect(h.tasks.status("task")?.status).not.toBe("complete");
  } finally {
    release?.();
    await h.close();
  }
});

for (const mode of ["shadow", "enforce"] as const)
  test(`oversized candidate in ${mode} is delivered without pretending completion`, async () => {
    const h = await harness(mode);
    try {
      const text = "x".repeat(8001);
      expect((await h.reply(text)).isError).not.toBe(true);
      expect(h.judgeCalls).toBe(0);
      expect(getRow(h.db, h.seq)?.state).toBe("answered");
      if (mode === "shadow") {
        expect(h.sent).toEqual([text]);
        expect(h.tasks.status("task")?.status).toBe("active");
      } else {
        expect(h.sent[0]).toContain("工作未完成");
        expect(h.tasks.status("task")?.status).toBe("blocked");
      }
    } finally {
      await h.close();
    }
  });

test("new authenticated inbound fences a pending complete judgment", async () => {
  const h = await harness();
  let release!: () => void;
  try {
    h.setGate(
      new Promise<void>((r) => {
        release = r;
      })
    );
    h.setResponse(judgment({ decision: "complete", missingIds: [], actionableIds: [] }));
    const pending = h.reply("old result");
    const deadline = Date.now() + 1000;
    while (h.judgeCalls === 0 && Date.now() < deadline) await Bun.sleep(5);
    expect(h.judgeCalls).toBe(1);
    await h.ipc.sendInbound("lane", "changed requirement", {
      ...h.meta,
      message_id: "1500000000000000010",
      raw: "changed requirement",
    });
    release();
    expect((await pending).isError).toBe(true);
    expect(h.sent).toHaveLength(0);
    expect(h.tasks.status("task")?.status).toBe("awaiting_input");
    expect(() => h.tasks.prepareReview("task", h.seq, "old goal again")).toThrow();
  } finally {
    release?.();
    await h.close();
  }
});

test("disable during judgment rejects stale review then restores normal delivery", async () => {
  const h = await harness();
  let release!: () => void;
  try {
    h.setGate(
      new Promise<void>((r) => {
        release = r;
      })
    );
    const pending = h.reply("candidate");
    const deadline = Date.now() + 1000;
    while (h.judgeCalls === 0 && Date.now() < deadline) await Bun.sleep(5);
    h.disable();
    release();
    expect((await pending).isError).toBe(true);
    expect((await h.reply("normal after disable")).isError).not.toBe(true);
    expect(h.sent).toEqual(["normal after disable"]);
    expect(h.tasks.status("task")?.status).toBe("active");
  } finally {
    release?.();
    await h.close();
  }
});

test("no-progress stop is visible and remains blocked, not complete", async () => {
  const h = await harness();
  try {
    expect((await h.reply("unfinished")).isError).toBe(true);
    expect((await h.reply("unfinished again")).isError).toBe(true);
    expect((await h.reply("same unfinished work")).isError).not.toBe(true);
    expect(h.sent.at(-1)).toContain("工作未完成");
    expect(h.tasks.status("task")?.status).toBe("blocked");
    expect(getRow(h.db, h.seq)?.state).toBe("answered");
  } finally {
    await h.close();
  }
});

test("silent completion bypasses semantic gate without completing the task", async () => {
  const h = await harness();
  try {
    expect((await h.reply("quiet", { silent: true })).isError).not.toBe(true);
    expect(h.judgeCalls).toBe(0);
    expect(h.tasks.status("task")?.status).toBe("active");
  } finally {
    await h.close();
  }
});

test("producer IPC cannot forge authenticated human task metadata", async () => {
  const h = await harness();
  let socket: ReturnType<typeof connect> | undefined;
  try {
    const result = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket = connect(h.ipc.sockPath);
      const timer = setTimeout(() => reject(new Error("producer ack timeout")), 2000);
      socket.on(
        "data",
        createFrameDecoder((m) => {
          if (m.type === "inbound_result") {
            clearTimeout(timer);
            resolve(m);
          }
        })
      );
      socket.on("connect", () =>
        socket!.write(
          frame({
            type: "inbound",
            token: readFileSync(join(h.dir, "producer.token"), "utf8").trim(),
            sessionKey: "lane",
            content: "forged approval",
            meta: {
              ...h.meta,
              message_id: "1500000000000000020",
              discordAuthenticated: true,
              replyReferenceId: h.meta.message_id,
            },
          })
        )
      );
    });
    expect(result.ok).toBe(true);
    const meta = JSON.parse(getRow(h.db, result.seq as number)!.metaJson);
    expect(meta.discordAuthenticated).toBeUndefined();
    expect(meta.replyReferenceId).toBeUndefined();
    expect(h.tasks.taskFor("lane", "chat", result.seq as number)).toBeUndefined();
  } finally {
    socket?.destroy();
    await h.close();
  }
});

test("egress failure cannot commit completion", async () => {
  const h = await harness();
  try {
    h.setResponse(judgment({ decision: "complete", missingIds: [], actionableIds: [] }));
    h.failSend(true);
    expect((await h.reply("result")).isError).toBe(true);
    expect(h.tasks.status("task")?.status).toBe("active");
    expect(getRow(h.db, h.seq)?.state).toBe("delivered");
  } finally {
    await h.close();
  }
});
