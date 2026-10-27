import { describe, expect, test } from "bun:test";
import { DEFAULT_DECOY_POOL, isNativeModelId, modelSpawnArgs, planLaneFallback } from "./lane-fallback";

describe("isNativeModelId", () => {
  test("claude-* ids and bare aliases are native", () => {
    for (const id of ["claude-sonnet-4-6", "claude-opus-5", "opus", "sonnet", "haiku", "default"]) {
      expect(isNativeModelId(id)).toBe(true);
    }
  });
  test("foreign provider ids are not", () => {
    for (const id of ["gpt-5.6-sol", "gpt-5.4-mini", "glm-4.6", "deepseek-chat"]) {
      expect(isNativeModelId(id)).toBe(false);
    }
  });
});

describe("planLaneFallback", () => {
  test("no chain configured produces nothing to merge", () => {
    expect(planLaneFallback(undefined, "claude-opus-5")).toEqual({ skipped: [] });
    expect(planLaneFallback([], "claude-opus-5")).toEqual({ skipped: [] });
  });

  test("native ids pass straight through with no overrides", () => {
    const p = planLaneFallback(["claude-sonnet-5", "claude-haiku-4-5-20251001"], "claude-opus-5");
    expect(p.fallbackModel).toEqual(["claude-sonnet-5", "claude-haiku-4-5-20251001"]);
    expect(p.modelOverrides).toBeUndefined();
    expect(p.skipped).toEqual([]);
  });

  test("a foreign id is swapped for a decoy plus an override", () => {
    const p = planLaneFallback(["claude-sonnet-5", "gpt-5.6-sol"], "claude-opus-5");
    expect(p.fallbackModel).toEqual(["claude-sonnet-5", "claude-sonnet-4-6"]);
    expect(p.modelOverrides).toEqual({ "claude-sonnet-4-6": "gpt-5.6-sol" });
    expect(p.skipped).toEqual([]);
  });

  test("a decoy never shadows the lane's own model", () => {
    // Lane is /model'd onto the first-choice decoy: it must pick the next one,
    // otherwise the lane's PRIMARY turn silently runs the foreign model.
    const p = planLaneFallback(["gpt-5.6-sol"], "claude-sonnet-4-6");
    expect(p.fallbackModel).toEqual(["claude-haiku-4-5-20251001"]);
    expect(p.modelOverrides).toEqual({ "claude-haiku-4-5-20251001": "gpt-5.6-sol" });
  });

  test("a decoy never shadows another chain entry", () => {
    const p = planLaneFallback(["claude-sonnet-4-6", "gpt-5.6-sol"], "claude-opus-5");
    expect(p.fallbackModel).toEqual(["claude-sonnet-4-6", "claude-haiku-4-5-20251001"]);
    expect(p.modelOverrides).toEqual({ "claude-haiku-4-5-20251001": "gpt-5.6-sol" });
  });

  test("two foreign ids get two distinct decoys", () => {
    const p = planLaneFallback(["gpt-5.6-sol", "gpt-5.4-mini"], "claude-opus-5");
    expect(p.fallbackModel).toEqual(["claude-sonnet-4-6", "claude-haiku-4-5-20251001"]);
    expect(p.modelOverrides).toEqual({
      "claude-sonnet-4-6": "gpt-5.6-sol",
      "claude-haiku-4-5-20251001": "gpt-5.4-mini",
    });
  });

  test("exhausting the decoy pool reports the drop instead of guessing", () => {
    const p = planLaneFallback(["gpt-5.6-sol", "gpt-5.4-mini"], "claude-opus-5", ["claude-sonnet-4-6"]);
    expect(p.fallbackModel).toEqual(["claude-sonnet-4-6"]);
    expect(p.modelOverrides).toEqual({ "claude-sonnet-4-6": "gpt-5.6-sol" });
    expect(p.skipped).toEqual(["gpt-5.4-mini"]);
  });

  test("falling back to the primary is dropped as a no-op", () => {
    const p = planLaneFallback(["claude-opus-5", "claude-sonnet-5"], "claude-opus-5");
    expect(p.fallbackModel).toEqual(["claude-sonnet-5"]);
  });

  test("blanks, dupes and casing are normalised away", () => {
    const p = planLaneFallback(["  claude-sonnet-5  ", "", "CLAUDE-SONNET-5", "  "], "claude-opus-5");
    expect(p.fallbackModel).toEqual(["claude-sonnet-5"]);
  });

  test("the shipped decoy pool is disjoint from the ids hermes runs lanes on", () => {
    for (const laneModel of ["claude-opus-5", "claude-sonnet-5", "claude-fable-5"]) {
      expect(DEFAULT_DECOY_POOL).not.toContain(laneModel);
    }
  });
});

describe("primary model mapping", () => {
  const mapping = {
    "claude-opus-5-5": "gpt-6.1-sol",
    "claude-fable-5-1": "gpt-6-astra",
    opus: "gpt-6.1-sol",
    fable: "gpt-6-astra",
  };

  test("mapped primary is decoyed even without a fallback chain", () => {
    expect(planLaneFallback(undefined, "claude-opus-5-5", DEFAULT_DECOY_POOL, mapping)).toEqual({
      primaryModel: "claude-sonnet-4-6[1m]",
      fallbackModel: undefined,
      modelOverrides: { "claude-sonnet-4-6": "gpt-6.1-sol" },
      autoCompactWindow: 800000,
      skipped: [],
    });
  });

  test("primary and fallbacks share decoys and deduplicate actual backends", () => {
    const plan = planLaneFallback(
      ["gpt-6.1-sol", "opus", "claude-fable-5-1", "fable", "claude-sonnet-4-6"],
      "claude-opus-5-5",
      DEFAULT_DECOY_POOL,
      mapping
    );
    expect(plan.primaryModel).toBe("claude-haiku-4-5-20251001[1m]");
    expect(plan.fallbackModel).toEqual(["claude-opus-4-6[1m]", "claude-sonnet-4-6"]);
    expect(plan.autoCompactWindow).toBe(800000);
    expect(plan.modelOverrides).toEqual({
      "claude-haiku-4-5-20251001": "gpt-6.1-sol",
      "claude-opus-4-6": "gpt-6-astra",
    });
  });

  test("mapping is one step, not an alias chain", () => {
    const plan = planLaneFallback(undefined, "opus", DEFAULT_DECOY_POOL, {
      opus: "gpt-6.1-sol",
      "gpt-6.1-sol": "gpt-6-astra",
    });
    expect(plan.modelOverrides).toEqual({ "claude-sonnet-4-6": "gpt-6.1-sol" });
  });

  test("a foreign primary without an available decoy fails instead of requesting Claude", () => {
    expect(() => planLaneFallback(["claude-sonnet-4-6"], "opus", ["claude-sonnet-4-6"], mapping)).toThrow(
      "No decoy available for primary model"
    );
  });

  test("metered primary uses the same mapping", () => {
    expect(modelSpawnArgs("opus", DEFAULT_DECOY_POOL, mapping)).toEqual([
      "--model",
      "claude-sonnet-4-6[1m]",
      "--settings",
      JSON.stringify({ modelOverrides: { "claude-sonnet-4-6": "gpt-6.1-sol" }, autoCompactWindow: 800000 }),
    ]);
  });
});

describe("backend context budget", () => {
  for (const backend of ["gpt-6.1-sol", "gpt-6-astra", "GPT-6.1-SOL"]) {
    test(`${backend} reaches attached and metered settings with a 1M compact budget`, () => {
      const plan = planLaneFallback(undefined, backend);
      expect(plan.primaryModel).toBe("claude-sonnet-4-6[1m]");
      expect(plan.modelOverrides).toEqual({ "claude-sonnet-4-6": backend });
      expect(plan).toHaveProperty("autoCompactWindow", 800000);
      const args = modelSpawnArgs(backend);
      expect(args[1]).toBe("claude-sonnet-4-6[1m]");
      expect(JSON.parse(args[3]!)).toEqual({
        modelOverrides: { "claude-sonnet-4-6": backend },
        autoCompactWindow: 800000,
      });
    });
  }

  test("Kimi 3.1 Pro gets a 1M window without guessing highspeed or Luna", () => {
    expect(planLaneFallback(undefined, "kimi-k3.1-pro")).toHaveProperty("autoCompactWindow", 1000000);
    expect(planLaneFallback(undefined, "kimi-k3.1-pro-highspeed")).not.toHaveProperty("autoCompactWindow");
    expect(planLaneFallback(undefined, "gpt-6-luna")).not.toHaveProperty("autoCompactWindow");
  });

  test("the default native fallback does not shrink the mapped primary's 1M budget", () => {
    const plan = planLaneFallback(["claude-sonnet-5-5"], "claude-opus-5-5", DEFAULT_DECOY_POOL, {
      "claude-opus-5-5": "gpt-6.1-sol",
    });
    expect(plan.primaryModel).toBe("claude-sonnet-4-6[1m]");
    expect(plan.fallbackModel).toEqual(["claude-sonnet-5-5"]);
    expect(plan.autoCompactWindow).toBe(800000);
  });

  test("an unknown foreign fallback caps a wide primary at the old 200K budget", () => {
    const plan = planLaneFallback(["gpt-5.6-sol"], "gpt-6.1-sol");
    expect(plan.primaryModel).toBe("claude-sonnet-4-6[1m]");
    expect(plan.fallbackModel).toEqual(["claude-haiku-4-5-20251001"]);
    expect(plan).toHaveProperty("autoCompactWindow", 200000);
  });

  test("a native 1M primary reserves its bare model id against decoy reuse", () => {
    const plan = planLaneFallback(["gpt-6.1-sol"], "claude-sonnet-4-6[1m]");
    expect(plan.modelOverrides?.["claude-sonnet-4-6"]).toBeUndefined();
    expect(plan.modelOverrides).toEqual({ "claude-haiku-4-5-20251001": "gpt-6.1-sol" });
    expect(plan).toHaveProperty("autoCompactWindow", 800000);
  });

  test("unknown and native models do not inherit a wider window", () => {
    expect(planLaneFallback(undefined, "deepseek-chat")).not.toHaveProperty("autoCompactWindow");
    expect(modelSpawnArgs("deepseek-chat")[1]).toBe("claude-sonnet-4-6");
    expect(planLaneFallback(undefined, "claude-opus-5-5[1m]")).toEqual({ skipped: [] });
  });
});

describe("modelSpawnArgs", () => {
  test("a native id produces exactly the argv the metered path built before", () => {
    expect(modelSpawnArgs("claude-opus-5")).toEqual(["--model", "claude-opus-5"]);
    expect(modelSpawnArgs("  sonnet  ")).toEqual(["--model", "sonnet"]);
  });

  test("an empty model adds nothing, so claude keeps its own default", () => {
    expect(modelSpawnArgs("")).toEqual([]);
    expect(modelSpawnArgs("   ")).toEqual([]);
  });

  test("a foreign id rides a decoy plus a one-key modelOverrides", () => {
    const args = modelSpawnArgs("gpt-5.6-sol");
    expect(args[0]).toBe("--model");
    expect(args[1]).toBe(DEFAULT_DECOY_POOL[0]);
    expect(args[2]).toBe("--settings");
    expect(JSON.parse(args[3]!)).toEqual({
      modelOverrides: { [DEFAULT_DECOY_POOL[0]!]: "gpt-5.6-sol" },
    });
  });

  test("the settings blob carries nothing but the override", () => {
    // It is a whole extra settings layer on the metered path; anything else in
    // here would silently apply to heartbeat and scheduled jobs too.
    const parsed = JSON.parse(modelSpawnArgs("deepseek-chat")[3]!);
    expect(Object.keys(parsed)).toEqual(["modelOverrides"]);
  });

  test("with no decoy available the foreign id is still requested by name", () => {
    expect(modelSpawnArgs("gpt-5.6-sol", [])).toEqual(["--model", "gpt-5.6-sol"]);
  });
});
