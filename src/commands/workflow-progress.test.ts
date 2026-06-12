import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  formatElapsed,
  isAllowedRunDir,
  resolveRunDir,
  resultFileFor,
  watchWorkflow,
  type WorkflowWatcher,
} from "./workflow-progress";

/** Collector that records every (chatId, text) the watcher posts. */
function collector() {
  const posts: Array<{ chatId: string; text: string }> = [];
  return {
    posts,
    postProgress: (chatId: string, text: string) => {
      posts.push({ chatId, text });
    },
    texts: () => posts.map((p) => p.text),
  };
}

/** Sleep a few real poll intervals so the unref'd timer can fire. */
function ticks(pollMs: number, n = 3): Promise<void> {
  return new Promise((r) => setTimeout(r, pollMs * n));
}

describe("isAllowedRunDir", () => {
  const root = join(homedir(), ".claude", "projects");

  test("accepts a real transcript dir under ~/.claude/projects", () => {
    expect(isAllowedRunDir(join(root, "-Users-x-proj", "uuid", "subagents", "workflows", "wf_1"))).toBe(true);
  });

  test("refuses paths outside ~/.claude/projects", () => {
    expect(isAllowedRunDir("/etc/passwd")).toBe(false);
    expect(isAllowedRunDir("/tmp/whatever")).toBe(false);
    expect(isAllowedRunDir(homedir())).toBe(false);
    expect(isAllowedRunDir(root)).toBe(false); // the root itself, not a child
  });

  test("refuses a `..` escape even if it textually mentions the root", () => {
    expect(isAllowedRunDir(join(root, "..", "..", "etc"))).toBe(false);
  });

  test("refuses relative / empty paths", () => {
    expect(isAllowedRunDir("")).toBe(false);
    expect(isAllowedRunDir("relative/path")).toBe(false);
  });
});

describe("resolveRunDir", () => {
  const root = join(homedir(), ".claude", "projects");
  let proj: string;

  beforeEach(() => {
    mkdirSync(root, { recursive: true });
    proj = mkdtempSync(join(root, "hermes-rrd-proj-"));
  });
  afterEach(() => {
    rmSync(proj, { recursive: true, force: true });
  });

  test("returns the passed dir unchanged when it already holds the journal", () => {
    const dir = join(proj, "sessA", "subagents", "workflows", "wf_1");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "journal.jsonl"), "");
    expect(resolveRunDir(dir)).toBe(resolve(dir));
  });

  test("finds the journal under a SIBLING session dir (the Workflow fork)", () => {
    // Lane passed its OWN session path — phantom, no journal.
    const laneDir = join(proj, "laneSess", "subagents", "workflows", "wf_xyz");
    mkdirSync(laneDir, { recursive: true });
    // The workflow actually ran under a forked session — journal lives there.
    const forkDir = join(proj, "forkSess", "subagents", "workflows", "wf_xyz");
    mkdirSync(forkDir, { recursive: true });
    writeFileSync(join(forkDir, "journal.jsonl"), `${JSON.stringify({ type: "started", agentId: "a1" })}\n`);

    expect(resolveRunDir(laneDir)).toBe(resolve(forkDir));
  });

  test("falls back to the passed dir when no sibling has the wf id", () => {
    const laneDir = join(proj, "laneSess", "subagents", "workflows", "wf_missing");
    mkdirSync(laneDir, { recursive: true });
    // A sibling session exists but for a DIFFERENT wf id → no match.
    mkdirSync(join(proj, "other", "subagents", "workflows", "wf_other"), { recursive: true });
    writeFileSync(join(proj, "other", "subagents", "workflows", "wf_other", "journal.jsonl"), "");
    expect(resolveRunDir(laneDir)).toBe(resolve(laneDir));
  });
});

describe("resultFileFor", () => {
  const root = join(homedir(), ".claude", "projects");

  test("maps a run dir to its sibling <sessionDir>/workflows/<wfId>.json", () => {
    const runDir = join(root, "-Users-x-proj", "sessUUID", "subagents", "workflows", "wf_abc-123");
    expect(resultFileFor(runDir)).toBe(
      join(root, "-Users-x-proj", "sessUUID", "workflows", "wf_abc-123.json"),
    );
  });

  test("returns null for a path that isn't a subagents/workflows run dir", () => {
    expect(resultFileFor(join(root, "-Users-x-proj", "sessUUID"))).toBeNull();
    expect(resultFileFor("/tmp/whatever")).toBeNull();
  });
});

describe("formatElapsed", () => {
  test("renders s / m+s / h+m", () => {
    expect(formatElapsed(47_000)).toBe("47s");
    expect(formatElapsed(171_000)).toBe("2m51s");
    expect(formatElapsed(3_780_000)).toBe("1h3m");
    expect(formatElapsed(-5)).toBe("0s");
  });
});

describe("watchWorkflow", () => {
  // A real run-dir shape UNDER ~/.claude/projects: <proj>/<sess>/subagents/
  // workflows/<wfId>, with the aggregated result file at <sess>/workflows/
  // <wfId>.json (whose appearance is the terminal-completion signal). Cleaned up
  // after each test.
  let proj: string;
  let runDir: string;
  let journal: string;
  let resultFile: string;
  let watcher: WorkflowWatcher | null = null;
  let clock = 0;
  const now = () => clock;
  const POLL = 8;

  beforeEach(() => {
    const root = join(homedir(), ".claude", "projects");
    mkdirSync(root, { recursive: true });
    proj = mkdtempSync(join(root, "hermes-wf-test-"));
    const sessionDir = join(proj, "sess");
    runDir = join(sessionDir, "subagents", "workflows", "wf_1");
    mkdirSync(runDir, { recursive: true });
    mkdirSync(join(sessionDir, "workflows"), { recursive: true });
    journal = join(runDir, "journal.jsonl");
    resultFile = join(sessionDir, "workflows", "wf_1.json");
    clock = 0;
    watcher = null;
  });

  afterEach(() => {
    watcher?.stop();
    rmSync(proj, { recursive: true, force: true });
  });

  function append(type: "started" | "result", agentId: string): void {
    appendFileSync(journal, `${JSON.stringify({ type, key: "k", agentId })}\n`);
  }

  /** Write the aggregated result file — the terminal-completion signal. */
  function complete(): void {
    writeFileSync(resultFile, JSON.stringify({ status: "completed", result: { ok: true } }));
  }

  test("posts increasing N/launched and de-dupes unchanged polls", async () => {
    writeFileSync(journal, "");
    append("started", "a1");
    append("started", "a2");

    const c = collector();
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir,
      label: "deploy",
      postProgress: c.postProgress,
      clearStatus: () => {},
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    await ticks(POLL); // first poll: 0/2
    const afterFirst = c.posts.length;
    expect(afterFirst).toBeGreaterThanOrEqual(1);
    expect(c.texts().some((t) => t.includes("🔬 deploy") && t.includes("0/2"))).toBe(true);

    // No journal change → no new post (de-dupe).
    await ticks(POLL, 2);
    expect(c.posts.length).toBe(afterFirst);

    // One agent finishes → a fresh 1/2 post.
    append("result", "a1");
    await ticks(POLL, 2);
    expect(c.texts().some((t) => t.includes("1/2"))).toBe(true);
    const afterSecond = c.posts.length;
    expect(afterSecond).toBeGreaterThan(afterFirst);

    // Another agent launches → 1/3.
    append("started", "a3");
    await ticks(POLL, 2);
    expect(c.texts().some((t) => t.includes("1/3"))).toBe(true);
    expect(c.posts.length).toBeGreaterThan(afterSecond);
  });

  test("posts a ✅ final line on completion and stops (does not clearStatus)", async () => {
    writeFileSync(journal, "");
    append("started", "a1");
    append("started", "a2");

    let cleared = 0;
    const c = collector();
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir,
      label: "build",
      postProgress: c.postProgress,
      clearStatus: () => {
        cleared++;
      },
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    await ticks(POLL); // 0/2
    append("result", "a1");
    append("result", "a2");
    // done===launched is NOT completion on its own — the result file must appear.
    await ticks(POLL, 2);
    expect(c.texts().some((t) => t.startsWith("✅"))).toBe(false);

    complete(); // runtime writes the aggregated result file → terminal signal
    await ticks(POLL, 3);

    const finals = c.texts().filter((t) => t.startsWith("✅ build"));
    expect(finals.length).toBe(1);
    expect(finals[0]).toContain("2 agents done");
    // The lane's final reply clears the status, NOT the watcher.
    expect(cleared).toBe(0);

    // After completion the watcher is stopped: further journal writes don't post.
    const postCount = c.posts.length;
    append("started", "a3");
    await ticks(POLL, 3);
    expect(c.posts.length).toBe(postCount);
  });

  test("elapsed string reflects the injected clock", async () => {
    writeFileSync(journal, "");
    append("started", "a1");

    const c = collector();
    clock = 0;
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir,
      label: "x",
      postProgress: c.postProgress,
      clearStatus: () => {},
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    clock = 171_000; // 2m51s before the first poll fires
    await ticks(POLL);
    expect(c.texts().some((t) => t.includes("2m51s"))).toBe(true);
  });

  test("SECURITY: refuses a runDir outside ~/.claude/projects (no watch armed)", async () => {
    const badDir = mkdtempSync(join(tmpdir(), "hermes-wf-bad-"));
    writeFileSync(join(badDir, "journal.jsonl"), JSON.stringify({ type: "started", agentId: "a1" }));

    const c = collector();
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir: badDir,
      label: "evil",
      postProgress: c.postProgress,
      clearStatus: () => {},
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    await ticks(POLL, 3);
    // It must NOT relay any agent counts from the forbidden dir.
    expect(c.texts().some((t) => t.includes("🔬"))).toBe(false);
    // A single refusal notice is acceptable; it must mention the refusal.
    expect(c.texts().every((t) => !t.includes("agents done") || t.startsWith("⚠️"))).toBe(true);
    expect(c.texts().some((t) => t.includes("refused"))).toBe(true);

    rmSync(badDir, { recursive: true, force: true });
  });

  test("gives up if journal.jsonl never appears within the grace", async () => {
    const c = collector();
    clock = 0;
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir, // exists, but no journal.jsonl written
      label: "ghost",
      postProgress: c.postProgress,
      clearStatus: () => {},
      now: () => clock,
      pollMs: POLL,
      graceMs: 50,
    });

    clock = 100; // past the grace window on the next poll
    await ticks(POLL, 3);
    expect(c.texts().some((t) => t.includes("🔬"))).toBe(false);
  });

  test("onComplete fires EXACTLY once when the result file appears (not on done===launched alone)", async () => {
    writeFileSync(journal, "");
    append("started", "a1");
    append("started", "a2");

    const c = collector();
    const completions: Array<{ done: number; runDir: string; resultFile: string | null }> = [];
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir,
      label: "build",
      postProgress: c.postProgress,
      clearStatus: () => {},
      onComplete: (info) => completions.push(info),
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    await ticks(POLL); // 0/2
    append("result", "a1");
    append("result", "a2");
    // done===launched is NOT enough — no completion until the result file exists.
    await ticks(POLL, 3);
    expect(completions.length).toBe(0);

    complete();
    await ticks(POLL, 3);

    expect(completions.length).toBe(1);
    expect(completions[0].done).toBe(2);
    expect(completions[0].runDir).toBe(resolve(runDir)); // journal is right here
    expect(completions[0].resultFile).toBe(resultFile);

    // After completion the watcher is stopped: further writes don't re-fire.
    append("started", "a3");
    append("result", "a3");
    await ticks(POLL, 3);
    expect(completions.length).toBe(1);
  });

  test("onComplete does NOT fire on the hard cap (no result file → ambiguous, not completion)", async () => {
    writeFileSync(journal, "");
    append("started", "a1");
    append("started", "a2");
    append("result", "a1"); // 1/2 — and no result file ever written

    const c = collector();
    const completions: Array<{ done: number; runDir: string; resultFile: string | null }> = [];
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir,
      label: "slow",
      postProgress: c.postProgress,
      clearStatus: () => {},
      onComplete: (info) => completions.push(info),
      now,
      pollMs: POLL,
      graceMs: 1000,
      hardCapMs: 100,
    });

    clock = 200; // past the hard cap
    await ticks(POLL, 4);
    expect(completions.length).toBe(0);
    // Hard cap posts a "still running" note, NOT a ✅ completion line.
    expect(c.texts().some((t) => t.startsWith("✅"))).toBe(false);
  });

  test("completes even past the hard cap when the result file is present", async () => {
    writeFileSync(journal, "");
    append("started", "a1");
    append("result", "a1");
    complete(); // result file already there

    const completions: Array<{ done: number; runDir: string; resultFile: string | null }> = [];
    const c = collector();
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir,
      label: "long",
      postProgress: c.postProgress,
      clearStatus: () => {},
      onComplete: (info) => completions.push(info),
      now,
      pollMs: POLL,
      graceMs: 1000,
      hardCapMs: 100,
    });

    clock = 500; // well past the hard cap — result file still wins
    await ticks(POLL, 3);
    expect(completions.length).toBe(1);
    expect(c.texts().some((t) => t.startsWith("✅ long"))).toBe(true);
  });

  test("onComplete does not fire after stop()", async () => {
    writeFileSync(journal, "");
    append("started", "a1");

    const c = collector();
    const completions: Array<{ done: number; runDir: string; resultFile: string | null }> = [];
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir,
      label: "x",
      postProgress: c.postProgress,
      clearStatus: () => {},
      onComplete: (info) => completions.push(info),
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    watcher.stop();
    append("result", "a1");
    complete(); // would complete, but we already stopped
    await ticks(POLL, 3);
    expect(completions.length).toBe(0);
  });

  test("does NOT complete on a half-written (torn JSON) result file; completes once whole", async () => {
    writeFileSync(journal, "");
    append("started", "a1");
    append("result", "a1");

    const completions: Array<{ done: number }> = [];
    const c = collector();
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir,
      label: "torn",
      postProgress: c.postProgress,
      clearStatus: () => {},
      onComplete: (info) => completions.push(info),
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    await ticks(POLL); // 1/1 progress
    // Torn result file: size>0 but invalid JSON → must NOT complete.
    writeFileSync(resultFile, '{"status":"comp');
    await ticks(POLL, 3);
    expect(completions.length).toBe(0);

    // Fully written now → completes.
    complete();
    await ticks(POLL, 3);
    expect(completions.length).toBe(1);
  });

  test("FALLBACK: completes on done===launched stable when the result file can't be derived", async () => {
    // A non-standard run dir (no .../subagents/workflows/<wfId>) → resultFileFor
    // returns null → the watcher falls back to the done===launched heuristic.
    const oddRun = join(proj, "oddRunDir");
    mkdirSync(oddRun, { recursive: true });
    const oddJournal = join(oddRun, "journal.jsonl");
    writeFileSync(oddJournal, "");
    appendFileSync(oddJournal, `${JSON.stringify({ type: "started", agentId: "a1" })}\n`);

    const completions: Array<{ done: number; resultFile: string | null }> = [];
    const c = collector();
    watcher = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir: oddRun,
      label: "odd",
      postProgress: c.postProgress,
      clearStatus: () => {},
      onComplete: (info) => completions.push(info),
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    await ticks(POLL); // 0/1
    appendFileSync(oddJournal, `${JSON.stringify({ type: "result", agentId: "a1" })}\n`);
    await ticks(POLL, 5); // changed poll + 2 stable polls → fallback completion
    expect(completions.length).toBe(1);
    expect(completions[0].resultFile).toBeNull();
  });

  test("watches the journal under a FORKED sibling session dir (phantom runDir passed)", async () => {
    // The lane passes its OWN session path (no journal); the workflow ran under a
    // sibling fork. The watcher must re-resolve and track the real journal.
    const root = join(homedir(), ".claude", "projects");
    const proj = mkdtempSync(join(root, "hermes-wf-fork-"));
    const laneDir = join(proj, "laneSess", "subagents", "workflows", "wf_fork1");
    mkdirSync(laneDir, { recursive: true });
    const forkSessionDir = join(proj, "forkSess");
    const forkDir = join(forkSessionDir, "subagents", "workflows", "wf_fork1");
    mkdirSync(forkDir, { recursive: true });
    mkdirSync(join(forkSessionDir, "workflows"), { recursive: true });
    const forkJournal = join(forkDir, "journal.jsonl");
    const forkResult = join(forkSessionDir, "workflows", "wf_fork1.json");
    writeFileSync(forkJournal, "");
    appendFileSync(forkJournal, `${JSON.stringify({ type: "started", agentId: "a1" })}\n`);

    const c = collector();
    const completions: Array<{ done: number; runDir: string; resultFile: string | null }> = [];
    const w = watchWorkflow({
      sessionKey: "wf",
      chatId: "chan-A",
      runDir: laneDir, // phantom
      label: "forked",
      postProgress: c.postProgress,
      clearStatus: () => {},
      onComplete: (info) => completions.push(info),
      now,
      pollMs: POLL,
      graceMs: 1000,
    });

    await ticks(POLL, 2); // re-resolves to forkDir, posts 0/1
    expect(c.texts().some((t) => t.includes("🔬 forked") && t.includes("0/1"))).toBe(true);

    appendFileSync(forkJournal, `${JSON.stringify({ type: "result", agentId: "a1" })}\n`);
    writeFileSync(forkResult, JSON.stringify({ status: "completed", result: {} }));
    await ticks(POLL, 4);
    expect(completions.length).toBe(1);
    expect(completions[0].runDir).toBe(resolve(forkDir));
    expect(completions[0].resultFile).toBe(forkResult); // result file under the fork session

    w.stop();
    rmSync(proj, { recursive: true, force: true });
  });
});
