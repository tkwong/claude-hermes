import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSessionSupervisor, sessionUuidFor, type TmuxResult } from "./sessions";

interface SpawnCall {
  bin: string;
  args: string[];
  env?: Record<string, string>;
}

function makeFakeTmux() {
  const calls: SpawnCall[] = [];
  const live = new Set<string>();
  const spawn = (bin: string, args: string[], o: { env?: Record<string, string> }): TmuxResult => {
    calls.push({ bin, args, env: o.env });
    const sub = args[0];
    if (sub === "has-session") {
      const name = args[args.indexOf("-t") + 1]!;
      return { status: live.has(name) ? 0 : 1, stdout: "", stderr: "" };
    }
    if (sub === "kill-session") {
      const name = args[args.indexOf("-t") + 1]!;
      live.delete(name);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (sub === "list-panes") {
      const name = args[args.indexOf("-t") + 1]!;
      return live.has(name)
        ? { status: 0, stdout: "4242\n", stderr: "" }
        : { status: 1, stdout: "", stderr: "no such session" };
    }
    if (sub === "new-session") {
      const name = args[args.indexOf("-s") + 1]!;
      live.add(name);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (sub === "display-message") {
      return { status: 0, stdout: "4242\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { spawn, calls };
}

describe("session supervisor ACP runtime switching", () => {
  let dir: string;
  let registryPath: string;
  let sockPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hermes-sessions-acp-"));
    registryPath = join(dir, "broker-sessions.json");
    sockPath = join(dir, "broker.sock");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("switches CLI dynamically across /model changes: claude -> agy (Gemini) -> codex (ChatGPT) -> claude", async () => {
    const { spawn, calls } = makeFakeTmux();
    let currentOverride: { model?: string; effort?: string } | undefined;

    const prevBase = process.env.ANTHROPIC_BASE_URL;
    const prevKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_BASE_URL = "https://proxy.example";
    process.env.ANTHROPIC_API_KEY = "leak-check-secret";

    const sup = createSessionSupervisor({
      sockPath,
      registryPath,
      claudeBin: "/usr/local/bin/claude",
      model: "claude-sonnet-4-6",
      effort: "medium",
      laneOverrides: () => currentOverride,
      acpSettings: () => ({
        agyBin: "/custom/bin/agy",
        codexBin: "/custom/bin/codex-acp",
        opencodeBin: "/custom/bin/opencode",
        agyMode: "auto",
        codexSandboxMode: "workspace-write",
        opencodeMode: "build",
        opencodeModels: { huihui: "cpa/huihui-qwen3.8-27b" },
      }),
      spawn,
      sweepIntervalMs: 0,
      listProcesses: () => [],
    });

    try {
      const sk = "workspace:switch-test";
      const cwd = join(dir, "proj");

      // 1. Default spawn -> Claude CLI
      await sup.ensureSession(sk, cwd);
      sup.markPong(sk);
      const launch1 = calls.filter((c) => c.args[0] === "new-session").at(-1)!;
      const cmd1 = launch1.args.at(-1)!;
      expect(cmd1).toContain("/usr/local/bin/claude");
      expect(sup.get(sk)?.launchRuntime).toBe("claude");

      // 2. Switch /model -> gemini:carbon (agy ACP)
      currentOverride = { model: "gemini:carbon", effort: "high" };
      await sup.recycleSession(sk, "operator /model", true);
      sup.markPong(sk);
      const launch2 = calls.filter((c) => c.args[0] === "new-session").at(-1)!;
      const cmd2 = launch2.args.at(-1)!;
      expect(cmd2).toContain("acp-lane-worker.ts");
      expect(cmd2).toContain("--cli agy");
      expect(cmd2).toContain("--model gemini-4-carbon");
      expect(cmd2).toContain("--effort high");
      expect(cmd2).toContain("--mode auto");
      expect(cmd2).toContain("--cli-bin /custom/bin/agy");
      expect(cmd2).not.toContain("leak-check-secret");
      expect(cmd2).not.toContain(sup.get(sk)!.token);
      expect(launch2.env?.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(launch2.env?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(launch2.env?.HERMES_TOKEN).toBeUndefined();
      expect(sup.get(sk)?.launchRuntime).toBe("acp");
      expect(sup.get(sk)?.launchProvider).toBe("agy");
      expect(sup.get(sk)?.launchModel).toBe("gemini-4-carbon");

      // 3. Switch /model -> chatgpt:astra (codex ACP)
      currentOverride = { model: "chatgpt:astra", effort: "xhigh" };
      await sup.recycleSession(sk, "operator /model", true);
      sup.markPong(sk);
      const launch3 = calls.filter((c) => c.args[0] === "new-session").at(-1)!;
      const cmd3 = launch3.args.at(-1)!;
      expect(cmd3).toContain("acp-lane-worker.ts");
      expect(cmd3).toContain("--cli codex");
      expect(cmd3).toContain("--model gpt-6.3-astra");
      expect(cmd3).toContain("--effort xhigh");
      expect(cmd3).toContain("--mode workspace-write");
      expect(cmd3).toContain("--cli-bin /custom/bin/codex-acp");
      expect(sup.get(sk)?.launchRuntime).toBe("acp");
      expect(sup.get(sk)?.launchProvider).toBe("codex");
      expect(sup.get(sk)?.launchModel).toBe("gpt-6.3-astra");

      // 4. /reset rotates --session-slot for ACP lanes
      const defaultSlot = sessionUuidFor(sk);
      expect(cmd3).toContain(`--session-slot ${defaultSlot}`);
      await sup.resetLane(sk, "user /reset");
      sup.markPong(sk);
      const launchReset = calls.filter((c) => c.args[0] === "new-session").at(-1)!;
      const cmdReset = launchReset.args.at(-1)!;
      expect(cmdReset).not.toContain(`--session-slot ${defaultSlot}`);

      // 4b. Switch /model -> opencode:huihui (opencode ACP)
      currentOverride = { model: "opencode:huihui", effort: "high" };
      await sup.recycleSession(sk, "operator /model", true);
      sup.markPong(sk);
      const launchOpencode = calls.filter((c) => c.args[0] === "new-session").at(-1)!;
      const cmdOpencode = launchOpencode.args.at(-1)!;
      expect(cmdOpencode).toContain("acp-lane-worker.ts");
      expect(cmdOpencode).toContain("--cli opencode");
      expect(cmdOpencode).toContain("--model cpa/huihui-qwen3.8-27b");
      expect(cmdOpencode).toContain("--effort high");
      expect(cmdOpencode).toContain("--mode build");
      expect(cmdOpencode).toContain("--cli-bin /custom/bin/opencode");
      expect(cmdOpencode).not.toContain("leak-check-secret");
      expect(launchOpencode.env?.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(launchOpencode.env?.ANTHROPIC_API_KEY).toBeUndefined();
      expect(sup.get(sk)?.launchRuntime).toBe("acp");
      expect(sup.get(sk)?.launchProvider).toBe("opencode");
      expect(sup.get(sk)?.launchModel).toBe("cpa/huihui-qwen3.8-27b");

      // 5. Clear /model -> back to Claude CLI
      currentOverride = undefined;
      await sup.recycleSession(sk, "operator /model", true);
      sup.markPong(sk);
      const launch4 = calls.filter((c) => c.args[0] === "new-session").at(-1)!;
      const cmd4 = launch4.args.at(-1)!;
      expect(cmd4).toContain("/usr/local/bin/claude");
      expect(sup.get(sk)?.launchRuntime).toBe("claude");
    } finally {
      await sup.shutdown();
      if (prevBase === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
    }
  });

  test("SLA activity tracking reads ACP transcript without false recycling active ACP turns", async () => {
    const { spawn } = makeFakeTmux();
    let clock = 1_000_000;
    let owedAt: number | null = null;
    const alerts: string[] = [];

    const sup = createSessionSupervisor({
      sockPath,
      registryPath,
      laneOverrides: () => ({ model: "gemini:neon" }),
      spawn,
      now: () => clock,
      oldestUnansweredAt: () => owedAt,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      sweepIntervalMs: 0,
      listProcesses: () => [],
      onAlert: (_sk, msg) => alerts.push(msg),
    });

    try {
      const sk = "workspace:acp-sla";
      await sup.ensureSession(sk, join(dir, "acp-proj"));
      sup.markPong(sk);

      const entry = sup.get(sk)!;
      expect(entry.acpTranscriptPath).toBeDefined();

      // Owed inbound arrived 90s ago (> 60s SLA), but ACP transcript logged tool_use 5s ago!
      owedAt = clock;
      clock += 90_000;
      sup.markPong(sk);
      writeFileSync(
        entry.acpTranscriptPath!,
        `${JSON.stringify({
          type: "assistant",
          timestamp: new Date(clock - 5_000).toISOString(),
          message: { model: "gemini-4-neon", content: [{ type: "tool_use", name: "Read file" }] },
        })}\n`,
        "utf8"
      );

      await sup.sweep();
      expect(sup.get(sk)?.failures).toBe(0);
      expect(alerts).toEqual([]);
    } finally {
      await sup.shutdown();
    }
  });

  test("ACP lanes skip TUI 'no new activity' notices, send-keys nudges, and post-reply indicators while keeping pong watchdogs active", async () => {
    const { spawn, calls } = makeFakeTmux();
    let clock = 1_000_000;
    let owedAt: number | null = null;
    const workingEvents: Array<{ text: string | null; kind?: string }> = [];
    const statusEvents: string[] = [];
    const alerts: string[] = [];

    const sup = createSessionSupervisor({
      sockPath,
      registryPath,
      laneOverrides: () => ({ model: "gemini:carbon", effort: "medium" }),
      spawn,
      now: () => clock,
      oldestUnansweredAt: () => owedAt,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      workingGraceMs: 10_000,
      workingActiveWindowMs: 45_000,
      sweepIntervalMs: 0,
      listProcesses: () => [],
      onWorking: (_sk, text, kind) => workingEvents.push({ text, kind }),
      onStatus: (_sk, text) => statusEvents.push(text),
      onAlert: (_sk, msg) => alerts.push(msg),
    });

    try {
      const sk = "workspace:acp-no-tui-nudge";
      await sup.ensureSession(sk, join(dir, "acp-proj-2"));
      sup.markPong(sk);
      const entry = sup.get(sk)!;

      // Simulate an open row across 2m, 8m, and 15m with healthy ACP pongs and written prose:
      // must NOT emit "冇新活動 / no new activity", TUI send-keys nudges, or SLA recycles.
      owedAt = clock;
      writeFileSync(
        entry.acpTranscriptPath!,
        `${JSON.stringify({
          type: "assistant",
          timestamp: new Date(clock + 5_000).toISOString(),
          message: { model: "gemini-4-carbon", content: [{ type: "text", text: "done" }] },
        })}\n`,
        "utf8"
      );

      for (const deltaMs of [120_000, 360_000, 420_000]) {
        clock += deltaMs;
        sup.markPong(sk);
        await sup.sweep();
      }

      expect(workingEvents).toEqual([]);
      expect(statusEvents).toEqual([]);
      expect(alerts).toEqual([]);
      expect(calls.filter((c) => c.args[0] === "send-keys")).toEqual([]);
      expect(calls.filter((c) => c.args[0] === "kill-session")).toEqual([]);
      expect(sup.get(sk)?.failures).toBe(0);

      // Clear owedAt immediately after transcript activity: must NOT emit post-reply TUI ⏳ either.
      owedAt = null;
      writeFileSync(
        entry.acpTranscriptPath!,
        `${JSON.stringify({
          type: "assistant",
          timestamp: new Date(clock).toISOString(),
          message: { model: "gemini-4-carbon", content: [{ type: "text", text: "closed" }] },
        })}\n`,
        "utf8"
      );
      clock += 15_000;
      sup.markPong(sk);
      await sup.sweep();
      expect(workingEvents).toEqual([]);

      // Genuine IPC pong silence (> staleLanePongMs) MUST still auto-recycle the ACP lane.
      clock += 95_000;
      await sup.sweep();
      expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(1);
      expect(alerts.some((a) => a.includes("wedged"))).toBe(true);
    } finally {
      await sup.shutdown();
    }
  });

  test("HERMES_LANE_RUN_USER isolates ACP worker and state/transcript files under laneRunHome", async () => {
    const { spawn, calls } = makeFakeTmux();
    const prevUser = process.env.HERMES_LANE_RUN_USER;
    const prevLaneHome = process.env.HERMES_LANE_HOME;
    process.env.HERMES_LANE_RUN_USER = "huihui-lane";
    process.env.HERMES_LANE_HOME = "/home/huihui-lane";

    // Simulate VM109 shared group-writable IPC socket directory (0770) vs private registry dir (0755)
    const sharedSockDir = join(dir, "shared-ipc");
    mkdirSync(sharedSockDir, { mode: 0o770 });
    chmodSync(sharedSockDir, 0o770);
    const privateRuntimeDir = join(dir, "private-runtime");
    mkdirSync(privateRuntimeDir, { mode: 0o755 });
    chmodSync(privateRuntimeDir, 0o755);

    const sup = createSessionSupervisor({
      sockPath: join(sharedSockDir, "broker.sock"),
      registryPath: join(privateRuntimeDir, "broker-sessions.json"),
      model: "opencode:glm-flash",
      acpSettings: () => ({
        opencodeBin: "/home/hermes/.npm-global/bin/opencode",
        opencodeMode: "build",
        onlyOpencodeModels: true,
        opencodeModels: {
          "glm-flash": "cpa/huihui-flash-next-q4",
          qwen4: "cpa/qwen4-35b-a3b-uncensored",
        },
      }),
      spawn,
      sweepIntervalMs: 0,
      listProcesses: () => [],
    });

    try {
      const sk = "workspace:isolated-acp";
      await sup.ensureSession(sk, join(dir, "huihui-proj"));
      const launch = calls.filter((c) => c.args[0] === "new-session").at(-1)!;
      const cmd = launch.args.at(-1)!;
      expect(cmd).toContain("sudo -u huihui-lane");
      expect(cmd).toContain("HOME=/home/huihui-lane");
      expect(cmd).toContain("acp-lane-worker.ts");
      expect(cmd).toContain("--cli opencode");
      expect(cmd).toContain("--model cpa/huihui-flash-next-q4");
      expect(cmd).toContain("/home/huihui-lane/.claude/hermes/acp-sessions/");
    } finally {
      await sup.shutdown();
      if (prevUser === undefined) delete process.env.HERMES_LANE_RUN_USER;
      else process.env.HERMES_LANE_RUN_USER = prevUser;
      if (prevLaneHome === undefined) delete process.env.HERMES_LANE_HOME;
      else process.env.HERMES_LANE_HOME = prevLaneHome;
    }
  });
});
