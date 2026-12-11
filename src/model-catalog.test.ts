import { describe, expect, test } from "bun:test";

import {
  getModelChoices,
  modelDisplayName,
  presentConfiguredModel,
  presentLaunchedModel,
  resolveModelChoice,
} from "./model-catalog";
import { CLEAR_VALUE } from "./broker/lane-overrides";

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

describe("unified model catalog", () => {
  test("offers strictly built-in Gemini (agy) and ChatGPT (codex) ACP routes plus default", () => {
    const choices = getModelChoices(undefined, providers());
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
    expect([...choices, { name: "Default", value: CLEAR_VALUE }]).toHaveLength(9);
    expect(choices.find((choice) => choice.value === "gemini:carbon")).toEqual({
      name: "Gemini (agy): Gemini 4 Carbon (gemini-4-carbon)",
      value: "gemini:carbon",
    });
    expect(choices.find((choice) => choice.value === "chatgpt:sol")).toEqual({
      name: "ChatGPT (codex): GPT 6.2 Sol (gpt-6.2-sol)",
      value: "chatgpt:sol",
    });
    expect(choices[0]?.name).toBe("Gemini (agy): Gemini 4 Neon (gemini-4-neon)");
    expect(choices[4]?.name).toBe("ChatGPT (codex): GPT 6.2 Sol (gpt-6.2-sol)");
  });

  test("resolves numbers, friendly labels, ACP shorthands, and full ACP routes while rejecting non-ACP routes", () => {
    expect(resolveModelChoice("2", undefined, providers())).toBe("gemini:carbon");
    expect(resolveModelChoice("5", undefined, providers())).toBe("chatgpt:sol");
    expect(resolveModelChoice("gemini", undefined, providers())).toBe("gemini:carbon");
    expect(resolveModelChoice("agy", undefined, providers())).toBe("gemini:carbon");
    expect(resolveModelChoice("agy:gemini-4-neon", undefined, providers())).toBe("gemini:neon");
    expect(resolveModelChoice("Gemini 4 Hydrogen", undefined, providers())).toBe("gemini:hydrogen");
    expect(resolveModelChoice("chatgpt", undefined, providers())).toBe("chatgpt:sol");
    expect(resolveModelChoice("codex", undefined, providers())).toBe("chatgpt:sol");
    expect(resolveModelChoice("codex:gpt-6.2-astra", undefined, providers())).toBe("chatgpt:astra");
    expect(resolveModelChoice("codex:gpt-6.3-astra", undefined, providers())).toBe("chatgpt:astra");
    expect(resolveModelChoice("GPT 6.2 Sol", undefined, providers())).toBe("chatgpt:sol");
    expect(resolveModelChoice("opus", undefined, providers())).toBeUndefined();
    expect(resolveModelChoice("claude:opus", undefined, providers())).toBeUndefined();
    expect(resolveModelChoice("openai:sol", undefined, providers())).toBeUndefined();
    expect(resolveModelChoice("kimi:k3.1-pro", undefined, providers())).toBeUndefined();
    expect(resolveModelChoice("9", undefined, providers())).toBeUndefined();
    expect(resolveModelChoice("opencode", undefined, providers())).toBeUndefined();
    expect(resolveModelChoice("gpt-9", undefined, providers())).toBeUndefined();
    expect(resolveModelChoice("0", undefined, providers())).toBeUndefined();

    const opencodeModels = { huihui: "cpa/huihui-qwen3.8-27b" };
    expect(getModelChoices(undefined, providers(), undefined, opencodeModels)).toHaveLength(9);
    expect(resolveModelChoice("9", undefined, providers(), undefined, opencodeModels)).toBe(
      "opencode:huihui"
    );
    expect(resolveModelChoice("opencode", undefined, providers(), undefined, opencodeModels)).toBe(
      "opencode:huihui"
    );
    expect(
      resolveModelChoice("opencode:cpa/huihui-qwen3.8-27b", undefined, providers(), undefined, opencodeModels)
    ).toBe("opencode:huihui");
  });

  test("presents configured route, actual backend, and provider without decoys", () => {
    expect(presentConfiguredModel("openai:luna", undefined, { laneProviders: providers() })).toEqual({
      requestedId: "openai:luna",
      backendId: "gpt-6-luna",
      name: "GPT 6 Luna",
      provider: "openai",
    });
    expect(presentConfiguredModel("gemini:carbon", undefined, { laneProviders: providers() })).toEqual({
      requestedId: "gemini:carbon",
      backendId: "gemini-4-carbon",
      name: "Gemini 4 Carbon",
      provider: "agy",
    });
    expect(presentConfiguredModel("chatgpt:sol", undefined, { laneProviders: providers() })).toEqual({
      requestedId: "chatgpt:sol",
      backendId: "gpt-6.2-sol",
      name: "GPT 6.2 Sol",
      provider: "codex",
    });
    expect(
      presentConfiguredModel("opencode:cpa/huihui-qwen3.8-27b", undefined, { laneProviders: providers() })
    ).toEqual({
      requestedId: "opencode:cpa/huihui-qwen3.8-27b",
      backendId: "cpa/huihui-qwen3.8-27b",
      name: "cpa/huihui-qwen3.8-27b",
      provider: "opencode",
    });
    expect(
      presentLaunchedModel(
        "claude-haiku-4-5-20251001[1m]",
        {
          modelOverrides: { "claude-haiku-4-5-20251001": "kimi-k3.1-pro" },
          skipped: [],
        },
        "kimi"
      )
    ).toEqual({
      requestedId: "claude-haiku-4-5-20251001[1m]",
      backendId: "kimi-k3.1-pro",
      name: "Kimi 3.1 Pro",
      provider: "kimi",
    });
    expect(presentLaunchedModel(undefined)).toBeUndefined();
  });

  test("presents legacy configured routes and native default provider cleanly", () => {
    const laneApi = { baseUrl: "https://cp.test", keychainService: "svc-cp" };
    const mapping = { opus: "gpt-6.1-sol" };
    expect(presentConfiguredModel("opus", mapping, { laneApi, laneProviders: providers() })).toEqual({
      requestedId: "opus",
      backendId: "gpt-6.1-sol",
      name: "GPT 6.1 Sol",
      provider: "laneApi",
    });
    expect(presentConfiguredModel("", undefined, { laneApi })).toEqual({
      requestedId: "default",
      backendId: "default",
      name: "default",
      provider: "laneApi",
    });
  });

  test("keeps unknown backend ids raw and native default free of mapping.default", () => {
    expect(modelDisplayName("custom-backend-9")).toBe("custom-backend-9");
    for (const empty of ["", "  "]) {
      expect(presentConfiguredModel(empty, { default: "kimi-k3.1-pro" }, {})).toEqual({
        requestedId: "default",
        backendId: "default",
        name: "default",
        provider: "claude",
      });
    }
  });
});
