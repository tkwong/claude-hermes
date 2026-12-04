import { describe, expect, test } from "bun:test";

import {
  isLaneModelChoice,
  laneModelChoices,
  parseLaneProviders,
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
    for (const id of ["claude", "default", "laneApi", "gemini", "chatgpt", "agy", "codex"]) {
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
  test("leads with Gemini/ChatGPT ACP choices and appends named routes without non-ACP Claude entries", () => {
    const providers = parseLaneProviders({ kimi: kimiProfile() });
    const choices = laneModelChoices(providers);
    expect(choices.slice(0, 8).map((choice) => choice.value)).toEqual([
      "gemini:neon",
      "gemini:carbon",
      "gemini:hydrogen",
      "gemini:orchestrator",
      "chatgpt:sol",
      "chatgpt:astra",
      "chatgpt:terra",
      "chatgpt:luna",
    ]);
    for (const removed of [
      "opus",
      "sonnet",
      "haiku",
      "fable",
      "claude:opus",
      "claude:sonnet",
      "claude:haiku",
      "claude:fable",
    ]) {
      expect(choices.some((choice) => choice.value === removed)).toBe(false);
    }
    expect(choices).toContainEqual({
      name: "kimi: Kimi 3.1 Pro (kimi-k3.1-pro)",
      value: "kimi:k3.1-pro",
    });
    expect(new Set(choices.map((choice) => choice.value)).size).toBe(choices.length);
  });

  test("enforces 24 settable choices even for a hand-built map", () => {
    const models = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`m${i}`, `wire-${i}`]));
    const providers = {
      kimi: { baseUrl: "https://kimi.test", keychainService: "svc", models },
    } as LaneProviderMap;
    expect(() => laneModelChoices(providers)).toThrow(/24/);
  });

  test("validator accepts exactly the generated values", () => {
    const providers = parseLaneProviders({ kimi: kimiProfile() });
    for (const choice of laneModelChoices(providers)) {
      expect(isLaneModelChoice(choice.value, providers)).toBe(true);
    }
    for (const value of [
      "default",
      "opus",
      "claude:opus",
      "kimi:missing",
      "openai:gpt",
      "gpt",
      "",
      null,
      3,
    ]) {
      expect(isLaneModelChoice(value, providers)).toBe(false);
    }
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
      wireModel: "gpt-6.2-astra",
      explicit: true,
      acp: { cli: "codex", model: "gpt-6.2-astra" },
    });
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
      ":opus",
      "kimi:",
      "kimi:k3.1-pro:extra",
      "claude:gpt-6.1-sol",
    ]) {
      expect(() => resolveLaneRoute(value, { laneProviders })).toThrow();
    }
  });
});
