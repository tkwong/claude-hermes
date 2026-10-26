/**
 * Tests for the per-cwd lane tier overrides written by `/model` and `/effort`.
 *
 * Two properties matter more than the happy path:
 *   1. Reads NEVER throw. This file is consulted on the spawn path, so a
 *      corrupt or unreadable override must degrade to "no override" (the lane
 *      spawns on the global default), never to a lane that cannot start.
 *   2. Writes are field-scoped. `/effort` must not clobber a `/model` override
 *      set five minutes earlier, and clearing one must leave the other alone.
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CLEAR_VALUE,
  EFFORT_LEVELS,
  isEffortLevel,
  isModelChoice,
  laneOverridesFile,
  MODEL_CHOICES,
  readLaneOverride,
  readLaneOverrides,
  setLaneOverride,
} from "./lane-overrides";

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hermes-overrides-"));
  file = join(dir, "lane-overrides.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("readLaneOverrides — fail-soft", () => {
  test("a missing file is {} (the common case: nobody has run /model yet)", () => {
    expect(readLaneOverrides(file)).toEqual({});
    expect(readLaneOverride("/tmp/p", file)).toBeUndefined();
  });

  test("malformed JSON is {} rather than a throw on the spawn path", () => {
    writeFileSync(file, "{not json", "utf8");
    expect(readLaneOverrides(file)).toEqual({});
  });

  test("a non-object top level (array, string, null) is {}", () => {
    for (const junk of ['["a"]', '"nope"', "null", "42"]) {
      writeFileSync(file, junk, "utf8");
      expect(readLaneOverrides(file)).toEqual({});
    }
  });

  test("an unreadable path (a directory) is {}", () => {
    const asDir = join(dir, "adir");
    mkdirSync(asDir);
    expect(readLaneOverrides(asDir)).toEqual({});
  });

  test("bad entries are dropped individually, good ones survive", () => {
    writeFileSync(
      file,
      JSON.stringify({
        "/good": { model: "opus", effort: "high" },
        "/bad-effort": { effort: "turbo" }, // not a CLI level → dropped
        "/bad-shape": "sonnet", // not an object → dropped
        "/empty": {}, // nothing to override → dropped
        "/model-only": { model: "sonnet", effort: 7 },
      }),
      "utf8"
    );
    expect(readLaneOverrides(file)).toEqual({
      "/good": { model: "opus", effort: "high" },
      "/model-only": { model: "sonnet" },
    });
  });
});

describe("setLaneOverride", () => {
  test("writes and reads back, creating the parent directory", () => {
    const nested = join(dir, "a", "b", "lane-overrides.json");
    setLaneOverride("/proj", { model: "sonnet" }, nested);
    expect(readLaneOverride("/proj", nested)).toEqual({ model: "sonnet" });
  });

  test("model and effort merge instead of clobbering each other", () => {
    setLaneOverride("/proj", { model: "sonnet" }, file);
    setLaneOverride("/proj", { effort: "low" }, file);
    expect(readLaneOverride("/proj", file)).toEqual({ model: "sonnet", effort: "low" });
  });

  test("a full provider route round-trips without disturbing effort", () => {
    setLaneOverride("/proj", { model: "kimi:k3.1-pro", effort: "high" }, file);
    expect(readLaneOverride("/proj", file)).toEqual({ model: "kimi:k3.1-pro", effort: "high" });
    setLaneOverride("/proj", { effort: "xhigh" }, file);
    expect(readLaneOverride("/proj", file)).toEqual({ model: "kimi:k3.1-pro", effort: "xhigh" });
  });

  test("null clears one field and leaves the other in place", () => {
    setLaneOverride("/proj", { model: "sonnet", effort: "low" }, file);
    expect(setLaneOverride("/proj", { model: null }, file)).toEqual({ effort: "low" });
    expect(readLaneOverride("/proj", file)).toEqual({ effort: "low" });
  });

  test("clearing the last field removes the cwd entirely (no empty husks)", () => {
    setLaneOverride("/proj", { model: "sonnet" }, file);
    expect(setLaneOverride("/proj", { model: null }, file)).toEqual({});
    expect(readLaneOverrides(file)).toEqual({});
  });

  test("one cwd's override never touches another's — the whole point of per-cwd", () => {
    setLaneOverride("/a", { model: "sonnet" }, file);
    setLaneOverride("/b", { effort: "max" }, file);
    setLaneOverride("/a", { model: null }, file);
    expect(readLaneOverrides(file)).toEqual({ "/b": { effort: "max" } });
  });

  test("an invalid effort is ignored rather than persisted", () => {
    setLaneOverride("/proj", { effort: "turbo" as never }, file);
    expect(readLaneOverrides(file)).toEqual({});
  });
});

describe("validators + choice lists", () => {
  test("isEffortLevel accepts exactly the CLI's five levels", () => {
    for (const level of EFFORT_LEVELS) expect(isEffortLevel(level)).toBe(true);
    for (const junk of ["", "LOW", "turbo", CLEAR_VALUE, undefined, 3]) {
      expect(isEffortLevel(junk)).toBe(false);
    }
  });

  test("isModelChoice is closed over MODEL_CHOICES", () => {
    for (const c of MODEL_CHOICES) expect(isModelChoice(c.value)).toBe(true);
    for (const junk of ["gpt-9", "glm", "", CLEAR_VALUE]) expect(isModelChoice(junk)).toBe(false);
  });

  test("laneOverridesFile lands under the cwd's .claude/hermes", () => {
    expect(laneOverridesFile("/tmp/proj")).toBe("/tmp/proj/.claude/hermes/lane-overrides.json");
  });
});
