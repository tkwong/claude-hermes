import { describe, expect, test } from "bun:test";

import {
  isLaneModelChoice,
  laneModelChoices,
  parseLaneProviders,
  parseOpencodeModels,
  resolveLaneRoute,
  type LaneProviderMap,
} from "./lane-providers";

function kimiProfile() {
  return {
    baseUrl: " https://api.kimi.ai/coding/ ",
    keychainService: " hermes-kimi-code ",
    models: {
      "k3.1-pro": " kimi-k3.1-pro ",
      "k3.1-pro-highspeed": "kimi-k3.1-pro-highspeed",
    },
  };
}

describe("parseLaneProviders", () => {
  test("parses and normalizes complete profiles", () => {
    expect(parseLaneProviders({ kimi: kimiProfile() })).toEqual({
      kimi: {
        baseUrl: "https://api.kimi.ai/coding",
        keychainService: "hermes-kimi-code",
        models: {
          "k3.1-pro": "kimi-k3.1-pro",
          "k3.1-pro-highspeed": "kimi-k3.1-pro-highspeed",
        },
      },
    });
    expect(parseLaneProviders(undefined)).toBeUndefined();
  });

  test("rejects malformed profiles and unknown fields", () => {
    const bad = [
      null,
      [],
      "kimi",
      { kimi: null },
      { kimi: { ...kimiProfile(), baseUrl: "" } },
      { kimi: { ...kimiProfile(), keychainService: "" } },
      { kimi: { ...kimiProfile(), models: {} } },
      { kimi: { ...kimiProfile(), models: [] } },
      { kimi: { ...kimiProfile(), models: { "bad alias": "wire" } } },
      { kimi: { ...kimiProfile(), models: { "bad:alias": "wire" } } },
      { kimi: { ...kimiProfile(), models: { good: "" } } },
      { kimi: { ...kimiProfile(), oauth: true } },
    ];
    for (const value of bad) expect(() => parseLaneProviders(value)).toThrow();
  });

  test("rejects reserved and duplicate normalized provider ids", () => {
    for (const id of ["claude", "default", "laneApi", "gemini", "chatgpt", "agy", "codex", "opencode"]) {
      expect(() => parseLaneProviders({ [id]: kimiProfile() })).toThrow(/reserved/i);
    }
    expect(() => parseLaneProviders({ kimi: kimiProfile(), " Kimi ": kimiProfile() })).toThrow(/duplicate/i);
    expect(() => parseLaneProviders({ "bad provider": kimiProfile() })).toThrow(/provider id/i);
  });

  test("rejects an empty model map even after a valid profile", () => {
    expect(() =>
      parseLaneProviders({ kimi: kimiProfile(), broken: { ...kimiProfile(), models: {} } })
    ).toThrow(/at least one model/);
  });

  test("rejects more than 16 named-provider aliases so built-in ACP routes stay under 24", () => {
    const models = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`m${i}`, `wire-${i}`]));
    expect(() => parseLaneProviders({ kimi: { ...kimiProfile(), models } })).toThrow(/16/);
  });
});

describe("laneModelChoices", () => {
  test("offers only native ACP CLI choices (Gemini agy + ChatGPT codex), excluding legacy Claude and proxy providers", () => {
    const providers = parseLaneProviders({ kimi: kimiProfile() });
    const choices = laneModelChoices(providers);
    expect(choices.map((choice) => choice.value)).toEqual([
      "gemini:neon",
      "gemini:carbon",
      "gemini:hydrogen",
      "gemini:orchestrator",
      "chatgpt:sol",
      "chatgpt:astra",
      "chatgpt:terra",
      "chatgpt:luna",
    ]);
    for (const excluded of [
      "opus",
      "sonnet",
      "haiku",
      "fable",
      "claude:opus",
      "kimi:k3.1-pro",
      "openai:sol",
    ]) {
      expect(choices.some((choice) => choice.value === excluded)).toBe(false);
    }
    expect(new Set(choices.map((choice) => choice.value)).size).toBe(choices.length);
  });

  test("validator accepts strictly the ACP model choices and includes opt-in opencodeModels only when configured", () => {
    const providers = parseLaneProviders({ kimi: kimiProfile() });
    for (const choice of laneModelChoices(providers)) {
      expect(isLaneModelChoice(choice.value, providers)).toBe(true);
    }
    for (const value of [
      "default",
      "opus",
      "claude:opus",
      "kimi:k3.1-pro",
      "kimi:missing",
      "openai:sol",
      "openai:gpt",
      "opencode:huihui",
      "gpt",
      "",
      null,
      3,
    ]) {
      expect(isLaneModelChoice(value, providers)).toBe(false);
    }

    const opencodeModels = parseOpencodeModels({ huihui: " cpa/huihui-qwen3.8-27b " });
    expect(opencodeModels).toEqual({ huihui: "cpa/huihui-qwen3.8-27b" });
    expect(isLaneModelChoice("opencode:huihui", providers, opencodeModels)).toBe(true);
    expect(laneModelChoices(providers, opencodeModels).at(-1)).toEqual({
      name: "OpenCode (opencode): huihui (cpa/huihui-qwen3.8-27b)",
      value: "opencode:huihui",
    });

    const dualOpencode = parseOpencodeModels({
      "glm-flash": "cpa/huihui-flash-next-q4",
      qwen4: "cpa/qwen4-35b-a3b-uncensored",
    });
    expect(laneModelChoices(providers, dualOpencode, true)).toEqual([
      {
        name: "OpenCode (opencode): glm-flash (cpa/huihui-flash-next-q4)",
        value: "opencode:glm-flash",
      },
      {
        name: "OpenCode (opencode): qwen4 (cpa/qwen4-35b-a3b-uncensored)",
        value: "opencode:qwen4",
      },
    ]);
    expect(isLaneModelChoice("opencode:glm-flash", providers, dualOpencode, true)).toBe(true);
    expect(isLaneModelChoice("opencode:qwen4", providers, dualOpencode, true)).toBe(true);
    expect(isLaneModelChoice("gemini:carbon", providers, dualOpencode, true)).toBe(false);
  });

  test("parseOpencodeModels rejects malformed aliases and non-provider/model wire ids", () => {
    for (const bad of [
      null,
      [],
      "cpa/model",
      { "bad alias": "cpa/m" },
      { "bad:alias": "cpa/m" },
      { huihui: "" },
      { huihui: "missing-provider-slash" },
      { huihui: "cpa/bad space" },
      { huihui: "cpa/m", " HUIHUI ": "cpa/m2" },
    ]) {
      expect(() => parseOpencodeModels(bad)).toThrow();
    }
    expect(parseOpencodeModels({})).toBeUndefined();
    expect(parseOpencodeModels(undefined)).toBeUndefined();
  });
});

describe("resolveLaneRoute", () => {
  const laneApi = { baseUrl: "https://cp.test", keychainService: "svc-cp" };
  const modelMapping = { opus: "gpt-6.1-sol" };

  test("legacy unprefixed routes retain laneApi and global mapping", () => {
    const providers = parseLaneProviders({ kimi: kimiProfile() });
    expect(resolveLaneRoute("opus", { laneApi, laneProviders: providers, modelMapping })).toEqual({
      value: "opus",
      provider: "laneApi",
      model: "opus",
      wireModel: "gpt-6.1-sol",
      explicit: false,
      api: laneApi,
    });
    expect(resolveLaneRoute("", {}).provider).toBe("claude");
  });

  test("direct Claude bypasses proxy and global mapping", () => {
    const laneProviders = parseLaneProviders({ kimi: kimiProfile() });
    expect(resolveLaneRoute("claude:opus", { laneApi, laneProviders, modelMapping })).toEqual({
      value: "claude:opus",
      provider: "claude",
      model: "opus",
      wireModel: "opus",
      explicit: true,
    });
  });

  test("named routes use only their own profile and model map", () => {
    const laneProviders = parseLaneProviders({ kimi: kimiProfile() });
    expect(resolveLaneRoute("kimi:k3.1-pro", { laneApi, laneProviders, modelMapping })).toEqual({
      value: "kimi:k3.1-pro",
      provider: "kimi",
      model: "k3.1-pro",
      wireModel: "kimi-k3.1-pro",
      explicit: true,
      api: {
        baseUrl: "https://api.kimi.ai/coding",
        keychainService: "hermes-kimi-code",
      },
    });
  });

  test("resolves Gemini routes to agy ACP and ChatGPT routes to codex ACP", () => {
    const laneProviders = parseLaneProviders({ kimi: kimiProfile() });
    expect(resolveLaneRoute("gemini:carbon", { laneApi, laneProviders, modelMapping })).toEqual({
      value: "gemini:carbon",
      provider: "agy",
      model: "gemini:carbon",
      wireModel: "gemini-4-carbon",
      explicit: true,
      acp: { cli: "agy", model: "gemini-4-carbon" },
    });
    expect(resolveLaneRoute("agy:gemini-4-neon", { laneApi, laneProviders, modelMapping })).toEqual({
      value: "gemini:neon",
      provider: "agy",
      model: "gemini:neon",
      wireModel: "gemini-4-neon",
      explicit: true,
      acp: { cli: "agy", model: "gemini-4-neon" },
    });
    expect(resolveLaneRoute("chatgpt:sol", { laneApi, laneProviders, modelMapping })).toEqual({
      value: "chatgpt:sol",
      provider: "codex",
      model: "chatgpt:sol",
      wireModel: "gpt-6.2-sol",
      explicit: true,
      acp: { cli: "codex", model: "gpt-6.2-sol" },
    });
    expect(resolveLaneRoute("codex:gpt-6.2-astra", { laneApi, laneProviders, modelMapping })).toEqual({
      value: "chatgpt:astra",
      provider: "codex",
      model: "chatgpt:astra",
      wireModel: "gpt-6.3-astra",
      explicit: true,
      acp: { cli: "codex", model: "gpt-6.3-astra" },
    });
  });

  test("resolves direct opencode:<provider>/<model> and opt-in acp.opencodeModels aliases to opencode ACP", () => {
    const laneProviders = parseLaneProviders({ kimi: kimiProfile() });
    expect(
      resolveLaneRoute("opencode:cpa/huihui-qwen3.8-27b", { laneApi, laneProviders, modelMapping })
    ).toEqual({
      value: "opencode:cpa/huihui-qwen3.8-27b",
      provider: "opencode",
      model: "opencode:cpa/huihui-qwen3.8-27b",
      wireModel: "cpa/huihui-qwen3.8-27b",
      explicit: true,
      acp: { cli: "opencode", model: "cpa/huihui-qwen3.8-27b" },
    });

    const acp = { opencodeModels: { huihui: "cpa/huihui-qwen3.8-27b" } };
    for (const input of ["opencode", "opencode:huihui", "opencode:cpa/huihui-qwen3.8-27b"]) {
      expect(resolveLaneRoute(input, { laneApi, laneProviders, modelMapping, acp })).toEqual({
        value: "opencode:huihui",
        provider: "opencode",
        model: "opencode:huihui",
        wireModel: "cpa/huihui-qwen3.8-27b",
        explicit: true,
        acp: { cli: "opencode", model: "cpa/huihui-qwen3.8-27b" },
      });
    }
  });

  test("unknown and malformed explicit routes throw", () => {
    const laneProviders = parseLaneProviders({ kimi: kimiProfile() });
    for (const value of [
      "openai:gpt",
      "kimi:missing",
      "gemini:missing",
      "chatgpt:missing",
      "agy:unknown",
      "codex:unknown",
      "opencode:unknown",
      "opencode:",
      "opencode:cpa/model:extra",
      ":opus",
      "kimi:",
      "kimi:k3.1-pro:extra",
      "claude:gpt-6.1-sol",
    ]) {
      expect(() => resolveLaneRoute(value, { laneProviders })).toThrow();
    }
  });
});
