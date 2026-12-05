import { beforeEach, describe, expect, test } from "bun:test";
import {
  buildAcpOneShotCommand,
  buildChildEnv,
  parseAcpPrintJsonOutput,
  resetLaneApiAlertForTest,
} from "./runner";

// Heartbeat / scheduled / compact runs are spawned by runner.ts, NOT by the
// broker supervisor — so until 2026-08-20 they were the only thing on the box
// still authenticating with the host's subscription OAuth. When that OAuth
// expired the lanes carried on (they inject cliproxy at spawn) while every
// heartbeat exited 1, flooding the channel with `error (exit 1): Unknown`.
// These tests pin the precedence that makes both spawn paths agree.

const LANE_API = { baseUrl: "https://proxy.example/api", keychainService: "hermes-cliproxy" };

function reader(token: string | null) {
  const calls: string[] = [];
  return {
    calls,
    read: (service: string) => {
      calls.push(service);
      return token;
    },
  };
}

beforeEach(() => resetLaneApiAlertForTest());

describe("buildChildEnv — laneApi (cliproxy) for non-lane spawns", () => {
  test("applies the proxy base URL and keychain token", () => {
    const r = reader("tok-abc");
    const env = buildChildEnv({ HOME: "/h" }, "", "", { laneApi: LANE_API, readSecret: r.read });

    expect(env.ANTHROPIC_BASE_URL).toBe("https://proxy.example/api");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("tok-abc");
    // Both names — the CLI has read either depending on version, and
    // broker/sessions.ts sets both for exactly the same reason.
    expect(env.ANTHROPIC_API_KEY).toBe("tok-abc");
    expect(r.calls).toEqual(["hermes-cliproxy"]);
  });

  test("preserves the rest of the base env", () => {
    const env = buildChildEnv({ HOME: "/h", PATH: "/usr/bin" }, "", "", {
      laneApi: LANE_API,
      readSecret: reader("tok").read,
    });
    expect(env.HOME).toBe("/h");
    expect(env.PATH).toBe("/usr/bin");
  });

  test("an explicit settings api wins — laneApi is not even read", () => {
    const r = reader("tok-abc");
    const env = buildChildEnv({}, "", "explicit-key", { laneApi: LANE_API, readSecret: r.read });

    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("explicit-key");
    expect(env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(r.calls).toEqual([]);
  });

  test("an unreadable keychain falls back to host auth instead of breaking the run", () => {
    const r = reader(null);
    const env = buildChildEnv({ HOME: "/h" }, "", "", { laneApi: LANE_API, readSecret: r.read });

    expect(env).not.toHaveProperty("ANTHROPIC_BASE_URL");
    expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env.HOME).toBe("/h");
    expect(r.calls).toEqual(["hermes-cliproxy"]);
  });

  test("no laneApi configured = pre-2026-08-20 behaviour, env untouched", () => {
    const env = buildChildEnv({ HOME: "/h" }, "", "", { laneApi: null });
    expect(env).toEqual({ HOME: "/h" });
  });

  test("omitting deps reads settings and must not throw when they aren't loaded", () => {
    // getSettings() throws before loadSettings(); `claude-hermes send` and the
    // unit suite both reach buildChildEnv that way.
    expect(() => buildChildEnv({ HOME: "/h" }, "", "")).not.toThrow();
  });
});

describe("buildChildEnv — GLM is a different provider, not a proxy target", () => {
  test("glm keeps its own base URL and never spends the cliproxy token", () => {
    const r = reader("tok-abc");
    const env = buildChildEnv({}, "GLM", "", { laneApi: LANE_API, readSecret: r.read });

    expect(env.ANTHROPIC_BASE_URL).toBe("https://api.z.ai/api/anthropic");
    expect(env.API_TIMEOUT_MS).toBe("3000000");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(r.calls).toEqual([]);
  });

  test("glm with its own api key still gets that key", () => {
    const env = buildChildEnv({}, "glm", "zai-key", { laneApi: LANE_API, readSecret: reader("tok").read });
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("zai-key");
    expect(env.ANTHROPIC_BASE_URL).toBe("https://api.z.ai/api/anthropic");
  });
});

describe("buildChildEnv — unchanged legacy behaviour", () => {
  test("a plain model with an api key sets only the token", () => {
    const env = buildChildEnv({ HOME: "/h" }, "sonnet", "sk-test", { laneApi: null });
    expect(env).toEqual({ HOME: "/h", ANTHROPIC_AUTH_TOKEN: "sk-test" });
  });

  test("whitespace-only api is not a key", () => {
    const env = buildChildEnv({ HOME: "/h" }, "", "   ", { laneApi: null });
    expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
  });

  test("ACP routes strip ANTHROPIC_* env vars cleanly and parseAcpPrintJsonOutput extracts conversation_id + response", () => {
    const env = buildChildEnv(
      { HOME: "/h", ANTHROPIC_BASE_URL: "https://old.test", ANTHROPIC_API_KEY: "old" },
      "gemini:orchestrator",
      "",
      { laneApi: LANE_API }
    );
    expect(env).toEqual({ HOME: "/h" });

    const parsed = parseAcpPrintJsonOutput(
      '{"conversation_id":"conv-99","status":"SUCCESS","response":"HEARTBEAT_OK\\n"}'
    );
    expect(parsed).toEqual({ sessionId: "conv-99", resultText: "HEARTBEAT_OK" });
  });

  test("buildAcpOneShotCommand never passes --effort to agy and puts flags before -p", () => {
    const agyCmd = buildAcpOneShotCommand(
      { cli: "agy", model: "gemini-pro-orchestrator-neon" },
      "Check heartbeat",
      "/tmp/work",
      { agyBin: "/usr/local/bin/agy" }
    );
    expect(agyCmd).toEqual([
      "/usr/local/bin/agy",
      "--output-format",
      "json",
      "--dangerously-skip-permissions",
      "--model",
      "gemini-pro-orchestrator-neon",
      "-p",
      "Check heartbeat",
    ]);
    expect(agyCmd).not.toContain("--effort");

    const codexCmd = buildAcpOneShotCommand(
      { cli: "codex", model: "gpt-6.2-sol" },
      "Check heartbeat",
      "/tmp/work",
      { codexBin: "/usr/local/bin/codex" }
    );
    expect(codexCmd).toEqual([
      "/usr/local/bin/codex",
      "exec",
      "--dangerously-bypass-approvals-and-sandbox",
      "-m",
      "gpt-6.2-sol",
      "--skip-git-repo-check",
      "-C",
      "/tmp/work",
      "Check heartbeat",
    ]);

    const opencodeCmd = buildAcpOneShotCommand(
      { cli: "opencode", model: "cpa/huihui-qwen3.8-27b" },
      "-leading-dash prompt",
      "/tmp/work",
      { opencodeBin: "/home/hermes/.npm-global/bin/opencode" }
    );
    expect(opencodeCmd).toEqual([
      "/home/hermes/.npm-global/bin/opencode",
      "run",
      "--auto",
      "-m",
      "cpa/huihui-qwen3.8-27b",
      "--dir",
      "/tmp/work",
      "--",
      "-leading-dash prompt",
    ]);

    const opencodeEnv = buildChildEnv(
      { HOME: "/h", ANTHROPIC_BASE_URL: "http://127.0.0.1:18317", ANTHROPIC_AUTH_TOKEN: "old" },
      "opencode:cpa/huihui-qwen3.8-27b",
      "",
      { laneApi: LANE_API }
    );
    expect(opencodeEnv).toEqual({ HOME: "/h" });
  });
});
