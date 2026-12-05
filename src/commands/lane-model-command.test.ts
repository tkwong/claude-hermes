import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { readLaneOverride, readLaneOverrides, setLaneOverride } from "../broker/lane-overrides";
import { executeLaneModelCommand, type LaneModelCommandInput } from "./lane-model-command";

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hermes-model-command-"));
  file = join(dir, "lane-overrides.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function providers() {
  return {
    openai: {
      baseUrl: "https://cp.test",
      keychainService: "svc-cp",
      models: {
        sol: "gpt-6.1-sol",
        astra: "gpt-6-astra",
        luna: "gpt-6-luna",
      },
    },
    kimi: {
      baseUrl: "https://kimi.test",
      keychainService: "svc-kimi",
      models: {
        "k3.1-pro": "kimi-k3.1-pro",
        "k3.1-pro-highspeed": "kimi-k3.1-pro-highspeed",
      },
    },
  };
}

function input(overrides: Partial<LaneModelCommandInput> = {}): LaneModelCommandInput {
  return {
    cwd: "/project",
    arg: null,
    globalModel: "claude-sonnet-4-6[1m]",
    laneProviders: providers(),
    overrideFile: file,
    ...overrides,
  };
}

describe("lane model reports", () => {
  test("bare report lists strictly Gemini (agy) and ChatGPT (codex) ACP routes with friendly labels", async () => {
    const result = await executeLaneModelCommand(input({ includeChoices: true }));
    for (const label of [
      "Gemini (agy): Gemini 4 Neon (gemini-4-neon)",
      "Gemini (agy): Gemini 4 Carbon (gemini-4-carbon)",
      "ChatGPT (codex): GPT 6.2 Sol (gpt-6.2-sol)",
      "ChatGPT (codex): GPT 6.2 Astra (gpt-6.2-astra)",
    ]) {
      expect(result.message).toContain(label);
    }
    expect(result.message).not.toContain("openai: GPT");
    expect(result.message).not.toContain("kimi: Kimi");
    expect(result.message).not.toContain("Claude Opus");
    expect(result.message).not.toContain("OpenCode");
  });

  test("includes opt-in opencodeModels in /model choices and switches cleanly only when configured", async () => {
    const opencodeModels = { huihui: "cpa/huihui-qwen3.8-27b" };
    const reportRes = await executeLaneModelCommand(input({ includeChoices: true, opencodeModels }));
    expect(reportRes.message).toContain("OpenCode (opencode): huihui (cpa/huihui-qwen3.8-27b)");

    let recycles = 0;
    const setRes = await executeLaneModelCommand(
      input({
        arg: "opencode",
        opencodeModels,
        recycleLane: async () => {
          recycles++;
        },
      })
    );
    expect(setRes.kind).toBe("set");
    expect(readLaneOverride("/project", file)).toEqual({ model: "opencode:huihui" });
    expect(recycles).toBe(1);
  });

  test("bare report separates configured and last-spawn providers and backends", async () => {
    setLaneOverride("/project", { model: "openai:luna" }, file);
    const result = await executeLaneModelCommand(
      input({
        lane: {
          state: "live",
          launchModel: "claude-sonnet-4-6[1m]",
          launchProvider: "laneApi",
          fallbackPlan: {
            modelOverrides: { "claude-sonnet-4-6": "gpt-6-astra" },
            skipped: [],
          },
        },
      })
    );
    expect(result.kind).toBe("report");
    expect(result.message).toContain("configured: GPT 6 Luna (next lane spawn; channel override)");
    expect(result.message).toContain("configured provider: openai");
    expect(result.message).toContain("active: GPT 6 Astra (last spawn)");
    expect(result.message).toContain("active provider: laneApi");
    expect(result.message).not.toContain("active: GPT 6 Luna");
    expect(result.message).not.toContain("active: claude-sonnet-4-6");
  });

  test("stale configured route renders invalid while retaining last-spawn information", async () => {
    setLaneOverride("/project", { model: "removed:old-model" }, file);
    const result = await executeLaneModelCommand(
      input({
        lane: {
          state: "live",
          launchModel: "claude-sonnet-4-6[1m]",
          launchProvider: "laneApi",
          fallbackPlan: {
            modelOverrides: { "claude-sonnet-4-6": "gpt-6-astra" },
            skipped: [],
          },
        },
      })
    );
    expect(result.kind).toBe("report");
    expect(result.message).toContain("configured: unavailable (invalid route)");
    expect(result.message).toContain("active: GPT 6 Astra (last spawn)");
    expect(result.message).toContain("active provider: laneApi (last spawn)");
  });

  test("no live lane is unavailable rather than the configured backend", async () => {
    setLaneOverride("/project", { model: "openai:luna" }, file);
    const result = await executeLaneModelCommand(input({ lane: null }));
    expect(result.message).toContain("configured: GPT 6 Luna");
    expect(result.message).toContain("active: unavailable (no active lane)");
    expect(result.message).toContain("active provider: unavailable (no active lane)");
    expect(result.message).not.toContain("active: GPT 6 Luna");
  });
});

describe("lane model changes", () => {
  for (const [arg, route] of [
    ["2", "gemini:carbon"],
    ["5", "chatgpt:sol"],
    ["GPT 6.2 Sol", "chatgpt:sol"],
    ["Gemini 4 Hydrogen", "gemini:hydrogen"],
    ["gemini", "gemini:carbon"],
    ["chatgpt", "chatgpt:sol"],
    ["agy:gemini-4-neon", "gemini:neon"],
    ["codex:gpt-6.2-astra", "chatgpt:astra"],
  ] as const) {
    test(`${arg} stores the canonical full route, preserves effort, and recycles once`, async () => {
      setLaneOverride("/project", { model: "sonnet", effort: "xhigh" }, file);
      let recycles = 0;
      const result = await executeLaneModelCommand(
        input({
          arg,
          recycleLane: async () => {
            recycles++;
          },
        })
      );
      expect(result.kind).toBe("set");
      expect(readLaneOverride("/project", file)).toEqual({ model: route, effort: "xhigh" });
      expect(recycles).toBe(1);
      expect(result.message).toContain("lane recycling");
    });
  }

  test("default clears only model and retains effort", async () => {
    setLaneOverride("/project", { model: "kimi:k3.1-pro", effort: "high" }, file);
    const result = await executeLaneModelCommand(input({ arg: "default" }));
    expect(result.kind).toBe("cleared");
    expect(readLaneOverride("/project", file)).toEqual({ effort: "high" });
  });

  test("invalid input performs no write or recycle", async () => {
    setLaneOverride("/project", { model: "sonnet" }, file);
    const before = readLaneOverrides(file);
    let recycles = 0;
    const result = await executeLaneModelCommand(
      input({
        arg: "gpt-9",
        recycleLane: async () => {
          recycles++;
        },
      })
    );
    expect(result.kind).toBe("invalid");
    expect(readLaneOverrides(file)).toEqual(before);
    expect(recycles).toBe(0);
  });

  test("write failure performs no recycle and does not report success", async () => {
    const asDirectory = join(dir, "override-directory");
    mkdirSync(asDirectory);
    let recycles = 0;
    const result = await executeLaneModelCommand(
      input({
        arg: "gemini:carbon",
        overrideFile: asDirectory,
        recycleLane: async () => {
          recycles++;
        },
      })
    );
    expect(result.kind).toBe("writeFailed");
    expect(recycles).toBe(0);
    expect(result.message).toContain("nothing changed");
  });

  test("recycle failure is distinct and preserves the saved full route", async () => {
    const result = await executeLaneModelCommand(
      input({
        arg: "chatgpt:sol",
        recycleLane: async () => {
          throw new Error("tmux unavailable");
        },
      })
    );
    expect(result.kind).toBe("recycleFailed");
    expect(readLaneOverride("/project", file)?.model).toBe("chatgpt:sol");
    expect(result.message).toContain("saved");
    expect(result.message).toContain("next lane spawn");
    expect(result.message).toContain("tmux unavailable");
  });
});
