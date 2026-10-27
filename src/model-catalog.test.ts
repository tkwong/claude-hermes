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
  test("offers all five coding routes plus legacy/direct choices and default", () => {
    const choices = getModelChoices(undefined, providers());
    expect(choices.map((choice) => choice.value)).toEqual([
      "opus",
      "sonnet",
      "haiku",
      "fable",
      "claude:opus",
      "claude:sonnet",
      "claude:haiku",
      "claude:fable",
      "openai:sol",
      "openai:astra",
      "openai:luna",
      "kimi:k3.1-pro",
      "kimi:k3.1-pro-highspeed",
    ]);
    expect([...choices, { name: "Default", value: CLEAR_VALUE }]).toHaveLength(14);
    expect(choices.find((choice) => choice.value === "openai:sol")).toEqual({
      name: "openai: GPT 6.1 Sol (gpt-6.1-sol)",
      value: "openai:sol",
    });
    expect(choices.find((choice) => choice.value === "kimi:k3.1-pro-highspeed")).toEqual({
      name: "kimi: Kimi 3.1 Pro Highspeed (kimi-k3.1-pro-highspeed)",
      value: "kimi:k3.1-pro-highspeed",
    });
    expect(choices[0]?.name).toBe("Claude Opus (latest alias)");
    expect(choices[4]?.name).toBe("Claude direct: Claude Opus (latest alias)");
  });

  test("resolves numbers, friendly labels, and full routes to canonical full routes", () => {
    expect(resolveModelChoice("9", undefined, providers())).toBe("openai:sol");
    expect(resolveModelChoice("Kimi 3.1 Pro", undefined, providers())).toBe("kimi:k3.1-pro");
    expect(resolveModelChoice("openai:luna", undefined, providers())).toBe("openai:luna");
    expect(resolveModelChoice("gpt-9", undefined, providers())).toBeUndefined();
    expect(resolveModelChoice("0", undefined, providers())).toBeUndefined();
  });

  test("presents configured route, actual backend, and provider without decoys", () => {
    expect(presentConfiguredModel("openai:luna", undefined, { laneProviders: providers() })).toEqual({
      requestedId: "openai:luna",
      backendId: "gpt-6-luna",
      name: "GPT 6 Luna",
      provider: "openai",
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

  test("uses laneApi for mapped legacy choices and the native default provider", () => {
    const laneApi = { baseUrl: "https://cp.test", keychainService: "svc-cp" };
    const mapping = { opus: "gpt-6.1-sol" };
    expect(getModelChoices(mapping, providers(), laneApi)[0]).toEqual({
      name: "laneApi: GPT 6.1 Sol (gpt-6.1-sol)",
      value: "opus",
    });
    expect(resolveModelChoice("laneApi: GPT 6.1 Sol (gpt-6.1-sol)", mapping, providers(), laneApi)).toBe(
      "opus"
    );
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
