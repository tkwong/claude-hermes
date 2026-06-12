import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  loadWatches,
  saveWatches,
  workflowWatchStorePath,
  type PersistedWatch,
} from "./workflow-watch-store";

function watch(over: Partial<PersistedWatch> = {}): PersistedWatch {
  return {
    sessionKey: "thread:discord:1",
    chatId: "chan-1",
    runDir: "/Users/x/.claude/projects/-p/s/subagents/workflows/wf_1",
    label: "research",
    laneCwd: "/Users/x/proj",
    startedAt: 1_000_000,
    ...over,
  };
}

describe("workflow-watch-store", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "hermes-wws-"));
  });
  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  test("save then load round-trips entries within the age cap", () => {
    saveWatches([watch({ chatId: "a" }), watch({ chatId: "b" })], cwd);
    const loaded = loadWatches(10_000, 1_005_000, cwd);
    expect(loaded.map((w) => w.chatId).sort()).toEqual(["a", "b"]);
  });

  test("entries older than the age cap are dropped", () => {
    saveWatches([watch({ chatId: "old", startedAt: 1_000 }), watch({ chatId: "fresh", startedAt: 990_000 })], cwd);
    const loaded = loadWatches(50_000, 1_000_000, cwd);
    expect(loaded.map((w) => w.chatId)).toEqual(["fresh"]);
  });

  test("missing file → empty, no throw", () => {
    expect(loadWatches(10_000, 1_000_000, cwd)).toEqual([]);
  });

  test("corrupt file → empty, no throw", () => {
    saveWatches([watch()], cwd);
    require("node:fs").writeFileSync(workflowWatchStorePath(cwd), "{not json");
    expect(loadWatches(10_000, 1_000_000, cwd)).toEqual([]);
  });

  test("malformed entries are filtered out", () => {
    saveWatches([], cwd); // establish the dir
    require("node:fs").writeFileSync(
      workflowWatchStorePath(cwd),
      JSON.stringify([watch({ chatId: "ok" }), { chatId: 123 }, null, { sessionKey: "x" }]),
    );
    const loaded = loadWatches(10_000, 1_005_000, cwd);
    expect(loaded.map((w) => w.chatId)).toEqual(["ok"]);
  });
});
