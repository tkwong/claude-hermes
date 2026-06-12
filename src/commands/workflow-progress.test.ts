import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { formatElapsed, isAllowedRunDir, watchWorkflow, type WorkflowWatcher } from "./workflow-progress";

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

describe("formatElapsed", () => {
  test("renders s / m+s / h+m", () => {
    expect(formatElapsed(47_000)).toBe("47s");
    expect(formatElapsed(171_000)).toBe("2m51s");
    expect(formatElapsed(3_780_000)).toBe("1h3m");
    expect(formatElapsed(-5)).toBe("0s");
  });
});

describe("watchWorkflow", () => {
  // A sandbox dir UNDER ~/.claude/projects (the watcher refuses anything else),
  // cleaned up after each test.
  let runDir: string;
  let journal: string;
  let watcher: WorkflowWatcher | null = null;
  let clock = 0;
  const now = () => clock;
  const POLL = 8;

  beforeEach(() => {
    const root = join(homedir(), ".claude", "projects");
    mkdirSync(root, { recursive: true });
    runDir = mkdtempSync(join(root, "hermes-wf-test-"));
    journal = join(runDir, "journal.jsonl");
    clock = 0;
    watcher = null;
  });

  afterEach(() => {
    watcher?.stop();
    rmSync(runDir, { recursive: true, force: true });
  });

  function append(type: "started" | "result", agentId: string): void {
    appendFileSync(journal, `${JSON.stringify({ type, key: "k", agentId })}\n`);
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
    // Completion needs one stable extra poll after done===launched, so allow several.
    await ticks(POLL, 5);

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
});
