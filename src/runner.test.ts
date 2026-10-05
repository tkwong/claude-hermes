import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmWithRetry } from "../tests/helpers/rm-with-retry";

const ORIG_CWD = process.cwd();
const FAKE_CLAUDE_ABS = join(import.meta.dir, "..", "tests", "fixtures", "fake-claude.ts");

let tmpProj: string;
let runner: typeof import("./runner");
let sessions: typeof import("./sessions");
let config: typeof import("./config");

const MIN_SETTINGS = {
  model: "",
  api: "",
  fallback: { model: "", api: "" },
  agentic: { enabled: false, defaultMode: "implementation", modes: [] },
  timezone: "UTC",
  timezoneOffsetMinutes: 0,
  heartbeat: { enabled: false, interval: 15, prompt: "", excludeWindows: [], forwardToTelegram: false },
  telegram: { token: "", allowedUserIds: [] },
  discord: { token: "", allowedUserIds: [], listenChannels: [] },
  security: { level: "moderate", allowedTools: [], disallowedTools: [] },
  stt: { baseUrl: "", model: "" },
};

beforeAll(async () => {
  tmpProj = mkdtempSync(join(tmpdir(), "hermes-runner-"));
  process.chdir(tmpProj);
  mkdirSync(join(tmpProj, ".claude", "hermes", "logs"), { recursive: true });
  writeFileSync(join(tmpProj, ".claude", "hermes", "settings.json"), JSON.stringify(MIN_SETTINGS, null, 2));
  process.env.HERMES_CLAUDE_BIN = `bun run ${FAKE_CLAUDE_ABS}`;

  config = await import("./config");
  await config.loadSettings();
  sessions = await import("./sessions");
  runner = await import("./runner");
});

afterAll(async () => {
  // Drop the shared-db cache so Windows can release the tmp workspace.
  const { resetSharedDbCache } = await import("./state/shared-db");
  await resetSharedDbCache();
  process.chdir(ORIG_CWD);
  delete process.env.HERMES_CLAUDE_BIN;
  delete process.env.HERMES_FAKE_DELAY_MS;
  delete process.env.HERMES_FAKE_REPLY;
  delete process.env.HERMES_FAKE_ECHO_PROMPT;
  delete process.env.HERMES_FAKE_ECHO_APPEND_SYSTEM_PROMPT;
  delete process.env.HERMES_FAKE_SESSION_ID;
  delete process.env.HERMES_FAKE_RATE_LIMIT;
  delete process.env.HERMES_FAKE_EXIT;
  delete process.env.HERMES_FAKE_STDERR;
  await rmWithRetry(tmpProj);
});

afterEach(async () => {
  delete process.env.HERMES_FAKE_DELAY_MS;
  delete process.env.HERMES_FAKE_REPLY;
  delete process.env.HERMES_FAKE_ECHO_PROMPT;
  delete process.env.HERMES_FAKE_ECHO_APPEND_SYSTEM_PROMPT;
  delete process.env.HERMES_FAKE_SESSION_ID;
  delete process.env.HERMES_FAKE_RATE_LIMIT;
  delete process.env.HERMES_FAKE_EXIT;
  delete process.env.HERMES_FAKE_STDERR;
  // Force a fresh global session for the next test's "new session" assertions.
  await sessions.resetSession();
});

describe("metered model mapping", () => {
  async function readLog(name: string): Promise<string> {
    const logs = join(tmpProj, ".claude", "hermes", "logs");
    const file = readdirSync(logs).find((file) => file.startsWith(`${name}-`));
    expect(file).toBeDefined();
    return await readFile(join(logs, file!), "utf8");
  }

  async function withMapping(fn: () => Promise<void>) {
    const path = join(tmpProj, ".claude", "hermes", "settings.json");
    const original = await readFile(path, "utf8");
    await writeFile(
      path,
      JSON.stringify({
        ...MIN_SETTINGS,
        model: "claude-opus-5-5",
        fallback: { model: "fable", api: "" },
        modelMapping: {
          "claude-opus-5-5": "gpt-6.1-sol",
          fable: "gpt-6.1-sol",
          "gpt-6.1-sol": "gpt-6-astra",
        },
      })
    );
    await config.reloadSettings();
    process.env.HERMES_FAKE_ECHO_MODEL = "1";
    try {
      await fn();
    } finally {
      delete process.env.HERMES_FAKE_ECHO_MODEL;
      delete process.env.HERMES_FAKE_CALLS_FILE;
      await writeFile(path, original);
      await config.reloadSettings();
    }
  }

  for (const streaming of [false, true]) {
    test(`mapped ${streaming ? "streaming" : "buffered"} job sends one-step backend via a decoy`, async () => {
      await withMapping(async () => {
        const { createFakeSink } = await import("./status/sink");
        const sink = createFakeSink();
        const result = await runner.run(
          `mapped-${streaming}`,
          "synthetic test",
          undefined,
          streaming ? sink : undefined
        );
        expect(JSON.parse(result.stdout)).toEqual({
          model: "claude-sonnet-4-6[1m]",
          settings: {
            modelOverrides: { "claude-sonnet-4-6": "gpt-6.1-sol" },
            autoCompactWindow: 1000000,
          },
        });
        const log = await readLog(`mapped-${streaming}`);
        expect(log).toContain("Requested model: claude-opus-5-5");
        expect(log).toContain("Backend model: gpt-6.1-sol");
      });
    });
  }

  test("different logical models mapped to one backend do not cause a duplicate fallback attempt", async () => {
    await withMapping(async () => {
      const calls = join(tmpProj, "mapped-calls.jsonl");
      process.env.HERMES_FAKE_CALLS_FILE = calls;
      process.env.HERMES_FAKE_RATE_LIMIT = "1";
      const result = await runner.run("mapped-dedup", "synthetic test");
      expect((await readFile(calls, "utf8")).trim().split("\n")).toHaveLength(1);
      expect(await readLog("mapped-dedup")).toContain("Model config: primary");
    });
  });

  test("operator compact uses the mapped backend", async () => {
    await withMapping(async () => {
      await sessions.createSession("mapped-compact-session");
      const calls = join(tmpProj, "mapped-compact.jsonl");
      process.env.HERMES_FAKE_CALLS_FILE = calls;
      await runner.compactCurrentSession();
      expect(JSON.parse((await readFile(calls, "utf8")).trim())).toEqual({
        model: "claude-sonnet-4-6[1m]",
        settings: {
          modelOverrides: { "claude-sonnet-4-6": "gpt-6.1-sol" },
          autoCompactWindow: 1000000,
        },
      });
    });
  });
});

describe("runner queue scheduling", () => {
  test("global queue serializes back-to-back calls on the same session", async () => {
    process.env.HERMES_FAKE_DELAY_MS = "300";
    const start = Date.now();
    const [r1, r2] = await Promise.all([runner.run("seq-a", "hi"), runner.run("seq-b", "hi")]);
    const elapsed = Date.now() - start;
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    // 2 spawns × 300ms delay each + spawn overhead. Serialized must clearly
    // exceed one call's worth.
    expect(elapsed).toBeGreaterThan(550);
  });

  test("per-thread queues run in parallel across distinct threads", async () => {
    process.env.HERMES_FAKE_DELAY_MS = "400";
    const start = Date.now();
    const [r1, r2] = await Promise.all([
      runner.run("par-a", "hi", "thread-X"),
      runner.run("par-b", "hi", "thread-Y"),
    ]);
    const elapsed = Date.now() - start;
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    // Two independent thread queues should both finish in roughly one delay
    // window plus spawn overhead — well under 2× delay.
    expect(elapsed).toBeLessThan(700);
  });

  test("messages within the same thread queue are serialized", async () => {
    process.env.HERMES_FAKE_DELAY_MS = "300";
    const start = Date.now();
    const [r1, r2] = await Promise.all([
      runner.run("samethread-a", "hi", "thread-Z"),
      runner.run("samethread-b", "hi", "thread-Z"),
    ]);
    const elapsed = Date.now() - start;
    expect(r1.exitCode).toBe(0);
    expect(r2.exitCode).toBe(0);
    expect(elapsed).toBeGreaterThan(550);
  });
});

describe("runner happy path", () => {
  test("creates session from fake-claude JSON on first call, resumes on second", async () => {
    process.env.HERMES_FAKE_SESSION_ID = "fake-fixed-session-001";
    process.env.HERMES_FAKE_REPLY = "first-call";
    const r1 = await runner.run("hp-new", "hello");
    expect(r1.exitCode).toBe(0);
    expect(r1.stdout.trim()).toBe("first-call");

    const created = await sessions.peekSession();
    expect(created?.sessionId).toBe("fake-fixed-session-001");
    expect(created?.turnCount).toBe(0); // new session does not increment

    process.env.HERMES_FAKE_REPLY = "second-call";
    const r2 = await runner.run("hp-resume", "hello again");
    expect(r2.exitCode).toBe(0);
    expect(r2.stdout.trim()).toBe("second-call");

    const after = await sessions.peekSession();
    expect(after?.sessionId).toBe("fake-fixed-session-001"); // still the same session
    expect(after?.turnCount).toBe(1); // resume increments
  });

  test("default: writes a metadata-only per-run log file (no body leak)", async () => {
    process.env.HERMES_FAKE_REPLY = "logged-output";
    const before = readdirSync(join(tmpProj, ".claude", "hermes", "logs")).length;
    const result = await runner.run("logwrite", "secret-prompt");
    expect(result.exitCode).toBe(0);

    const files = readdirSync(join(tmpProj, ".claude", "hermes", "logs"));
    expect(files.length).toBe(before + 1);
    const newFile = files.find((f) => f.startsWith("logwrite-"));
    expect(newFile).toBeDefined();
    const contents = await readFile(join(tmpProj, ".claude", "hermes", "logs", newFile!), "utf8");
    // Header metadata still present...
    expect(contents).toContain("# logwrite");
    expect(contents).toContain("Exit code: 0");
    // ...but the prompt and stdout bodies are redacted by default.
    expect(contents).not.toContain("secret-prompt");
    expect(contents).not.toContain("logged-output");
    expect(contents).toContain("bodies redacted");
  });

  test("logging.includeBodies=true: prompt + stdout land in the log file", async () => {
    process.env.HERMES_FAKE_REPLY = "optin-output";
    // Flip the setting on disk, then reload so parseSettings picks it up.
    const settingsPath = join(tmpProj, ".claude", "hermes", "settings.json");
    const raw = JSON.parse(await readFile(settingsPath, "utf8"));
    raw.logging = { includeBodies: true };
    await Bun.write(settingsPath, JSON.stringify(raw, null, 2) + "\n");
    const config = await import("./config");
    await config.reloadSettings();

    try {
      const result = await runner.run("logbodies", "optin-prompt");
      expect(result.exitCode).toBe(0);

      const files = readdirSync(join(tmpProj, ".claude", "hermes", "logs"));
      const newFile = files.find((f) => f.startsWith("logbodies-"));
      expect(newFile).toBeDefined();
      const contents = await readFile(join(tmpProj, ".claude", "hermes", "logs", newFile!), "utf8");
      expect(contents).toContain("optin-prompt");
      expect(contents).toContain("optin-output");
    } finally {
      // Revert settings on disk + in cache so subsequent tests see defaults.
      delete raw.logging;
      await Bun.write(settingsPath, JSON.stringify(raw, null, 2) + "\n");
      await config.reloadSettings();
    }
  });

  test("returns a structured RunResult with stdout, stderr, exitCode", async () => {
    process.env.HERMES_FAKE_REPLY = "ok";
    const r = await runner.run("shape-check", "hi");
    expect(typeof r.stdout).toBe("string");
    expect(typeof r.stderr).toBe("string");
    expect(typeof r.exitCode).toBe("number");
  });
});

describe("runner thread sessions", () => {
  test("creates an independent session per threadId", async () => {
    const sessionMgr = await import("./sessionManager");
    process.env.HERMES_FAKE_SESSION_ID = "thread-session-A";
    const ra = await runner.run("ta", "hi", "thread-iso-A");
    expect(ra.exitCode).toBe(0);
    process.env.HERMES_FAKE_SESSION_ID = "thread-session-B";
    const rb = await runner.run("tb", "hi", "thread-iso-B");
    expect(rb.exitCode).toBe(0);

    const a = await sessionMgr.peekThreadSession("cli", "thread-iso-A");
    const b = await sessionMgr.peekThreadSession("cli", "thread-iso-B");
    expect(a?.sessionId).toBe("thread-session-A");
    expect(b?.sessionId).toBe("thread-session-B");
    expect(a?.sessionId).not.toBe(b?.sessionId);
  });
});

/**
 * Regression for the 2026-08-19 Discord alert flood.
 *
 * A `sessions` row and its transcript file have independent lifetimes — session
 * ids do not sync across machines, and Claude Code prunes old transcripts — so a
 * row can outlive its transcript. `--resume` then exits 1 forever and the
 * forwarder reproduced one `error (exit 1): …` per heartbeat interval, on three
 * servers at once. Clearing the row on claude's own verdict ends it after one.
 */
describe("stale-session self-heal", () => {
  const STALE_MARKER = (id: string) => `No conversation found with session ID: ${id}`;

  test("clears the session when claude cannot load the resumed transcript", async () => {
    await sessions.createSession("orphaned-session-id");
    process.env.HERMES_FAKE_EXIT = "1";
    process.env.HERMES_FAKE_STDERR = STALE_MARKER("orphaned-session-id");

    const result = await runner.run("job", "do the thing");
    expect(result.exitCode).toBe(1);

    // Cleared -> the next run cold-starts and succeeds, so the failure (and its
    // alert) happens exactly once instead of on every interval.
    expect(await sessions.getSession()).toBeNull();

    delete process.env.HERMES_FAKE_EXIT;
    delete process.env.HERMES_FAKE_STDERR;
    process.env.HERMES_FAKE_SESSION_ID = "recovered-session-id";
    const next = await runner.run("job", "do the thing");
    expect(next.exitCode).toBe(0);
    expect((await sessions.peekSession())?.sessionId).toBe("recovered-session-id");
  });

  test("does NOT clear the session for an unrelated failure", async () => {
    // Scoping guard: a transient error (network, rate limit, a bad prompt) must
    // not cost the user their conversation state.
    await sessions.createSession("healthy-session-id");
    process.env.HERMES_FAKE_EXIT = "1";
    process.env.HERMES_FAKE_STDERR = "Error: connect ECONNREFUSED 127.0.0.1:443";

    const result = await runner.run("job", "do the thing");
    expect(result.exitCode).toBe(1);
    expect((await sessions.peekSession())?.sessionId).toBe("healthy-session-id");
  });

  test("does NOT clear anything when the run was already a fresh session", async () => {
    // No row to resume -> isNew, so there is nothing stale to blame. Guards
    // against clearing the session a *failed first run* just created.
    await sessions.resetSession();
    process.env.HERMES_FAKE_EXIT = "1";
    process.env.HERMES_FAKE_STDERR = STALE_MARKER("whatever-id");

    const result = await runner.run("job", "do the thing");
    expect(result.exitCode).toBe(1);
  });

  test("clears the THREAD session, not the workspace one, for a thread run", async () => {
    const sessionMgr = await import("./sessionManager");
    process.env.HERMES_FAKE_SESSION_ID = "thread-stale-session";
    expect((await runner.run("t-stale", "hi", "thread-stale")).exitCode).toBe(0);
    expect((await sessionMgr.peekThreadSession("cli", "thread-stale"))?.sessionId).toBe(
      "thread-stale-session"
    );

    await sessions.createSession("workspace-session-must-survive");
    delete process.env.HERMES_FAKE_SESSION_ID;
    process.env.HERMES_FAKE_EXIT = "1";
    process.env.HERMES_FAKE_STDERR = STALE_MARKER("thread-stale-session");

    const result = await runner.run("t-stale", "hi", "thread-stale");
    expect(result.exitCode).toBe(1);
    expect(await sessionMgr.peekThreadSession("cli", "thread-stale")).toBeNull();
    expect((await sessions.peekSession())?.sessionId).toBe("workspace-session-must-survive");
  });
});

describe("runUserMessage", () => {
  test("prefixes prompt with a clock line that the model sees", async () => {
    process.env.HERMES_FAKE_ECHO_PROMPT = "1";
    process.env.HERMES_FAKE_SESSION_ID = "echo-session";
    const r = await runner.runUserMessage("clock-prefix", "what time is it");
    expect(r.exitCode).toBe(0);
    // fake-claude echoes the prompt back; the runner injects a clock prefix
    // before user content, so the reply should contain both the user words
    // and a 4-digit year.
    expect(r.stdout).toContain("what time is it");
    expect(r.stdout).toMatch(/20\d{2}/);
  });
});

describe("runner proactive DB-backed memory layer", () => {
  test("fresh turns append a deterministic prior-context section sourced from state.db", async () => {
    await sessions.resetSession();
    const sharedDb = await import("./state/shared-db");
    const sessionsRepo = await import("./state/repos/sessions");
    const messagesRepo = await import("./state/repos/messages");
    const memoryRepo = await import("./state/repos/memory");

    const db = await sharedDb.getSharedDb(tmpProj);
    db.exec("DELETE FROM messages");
    db.exec("DELETE FROM memory_entries");
    db.exec("DELETE FROM sessions");
    const priorSession = sessionsRepo.upsertSession(db, {
      key: "workspace:seed-prior-context",
      scope: "workspace",
      source: "cli",
      workspace: tmpProj,
      claudeSessionId: "seed-prior-claude-session",
    });
    messagesRepo.appendMessage(db, {
      sessionId: priorSession.id,
      ts: "2024-01-01T00:00:00.000Z",
      role: "user",
      content: "Previous user request: keep proactive memory enabled.",
    });
    messagesRepo.appendMessage(db, {
      sessionId: priorSession.id,
      ts: "2024-01-01T00:00:01.000Z",
      role: "assistant",
      content: "Previous assistant reply: state.db lives in .claude/hermes/state.db.",
    });
    memoryRepo.insertMemory(db, {
      scope: "workspace",
      key: "operator-preference",
      value: "User prefers proactive memory review on fresh turns.",
      sourceSessionId: priorSession.id,
    });

    process.env.HERMES_FAKE_ECHO_APPEND_SYSTEM_PROMPT = "1";
    process.env.HERMES_FAKE_SESSION_ID = "fresh-session-with-prior-context";

    const result = await runner.run("db-backed-prior-context", "start a fresh turn");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("<state-digest>");
    expect(result.stdout).toContain("Recent durable facts:");
    expect(result.stdout).toContain(
      "- workspace.operator-preference = User prefers proactive memory review on fresh turns."
    );
    expect(result.stdout).toContain("Recent persisted conversation context:");
    expect(result.stdout).toContain("- workspace:seed-prior-context [cli/workspace]");
    expect(result.stdout).toContain("  user: Previous user request: keep proactive memory enabled.");
    expect(result.stdout).toContain(
      "  assistant: Previous assistant reply: state.db lives in .claude/hermes/state.db."
    );
    expect(result.stdout).toContain("</state-digest>");
    expect(result.stdout).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);

    const headerIdx = result.stdout.indexOf("<state-digest>");
    const memoryIdx = result.stdout.indexOf("Recent durable facts:");
    const snippetIdx = result.stdout.indexOf("Recent persisted conversation context:");
    const userIdx = result.stdout.indexOf("  user: Previous user request: keep proactive memory enabled.");
    const assistantIdx = result.stdout.indexOf(
      "  assistant: Previous assistant reply: state.db lives in .claude/hermes/state.db."
    );

    expect(headerIdx).toBeGreaterThanOrEqual(0);
    expect(memoryIdx).toBeGreaterThan(headerIdx);
    expect(snippetIdx).toBeGreaterThan(memoryIdx);
    expect(userIdx).toBeGreaterThan(snippetIdx);
    expect(assistantIdx).toBeGreaterThan(userIdx);
  });
});

describe("bootstrap", () => {
  test("is a no-op when a session already exists", async () => {
    await sessions.createSession("preexisting-session-id");
    const before = await sessions.peekSession();
    process.env.HERMES_FAKE_REPLY = "should-not-be-called";
    await runner.bootstrap();
    const after = await sessions.peekSession();
    expect(after?.sessionId).toBe(before?.sessionId);
  });

  test("creates a session when none exists", async () => {
    process.env.HERMES_FAKE_SESSION_ID = "bootstrapped-session";
    process.env.HERMES_FAKE_REPLY = "wakeup-ok";
    await runner.bootstrap();
    const after = await sessions.peekSession();
    expect(after?.sessionId).toBe("bootstrapped-session");
  });
});

describe("compactCurrentSession", () => {
  test("returns failure when no active session exists", async () => {
    const result = await runner.compactCurrentSession();
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/No active session/i);
  });

  test("returns success when fake-claude exits 0 on /compact", async () => {
    await sessions.createSession("compactable-session-id");
    process.env.HERMES_FAKE_REPLY = "compacted";
    const result = await runner.compactCurrentSession();
    expect(result.success).toBe(true);
    expect(result.message).toContain("compactable-session-id".slice(0, 8));
  });
});

describe("heartbeat degenerate-session recovery (#64)", () => {
  test("clears the persisted session when a heartbeat times out and /compact also fails", async () => {
    // Reproduce #64: a resumed heartbeat whose transcript is so bloated it
    // times out (exit 124) AND /compact can't load it either. Both fake
    // spawns exit 124, so the initial run times out and runCompact fails —
    // the confirmed "session too bloated" double-failure. Left alone, the
    // next heartbeat resumes the SAME bloated session and repeats the loop
    // forever, so the degenerate session must be cleared.
    await sessions.createSession("bloated-heartbeat-session");
    expect((await sessions.peekSession())?.sessionId).toBe("bloated-heartbeat-session");

    process.env.HERMES_FAKE_EXIT = "124";
    const result = await runner.run("heartbeat", "heartbeat check");
    expect(result.exitCode).toBe(124);

    // Cleared → the NEXT heartbeat starts a FRESH session (isNew) instead of
    // resuming the bloated transcript. The heartbeat re-injects its whole
    // memory layer via --append-system-prompt each run, so nothing is lost.
    expect(await sessions.getSession()).toBeNull();
  });

  test("does NOT clear the session for a non-heartbeat run that times out + compact-fails", async () => {
    // Scoping guard: clear-on-degenerate is heartbeat-only. A normal/thread/
    // job run carries real user conversation state that must survive a
    // transient timeout+compact double-failure, so its session is preserved.
    await sessions.createSession("job-session-keepme");

    process.env.HERMES_FAKE_EXIT = "124";
    const result = await runner.run("job", "some job work");
    expect(result.exitCode).toBe(124);

    expect((await sessions.peekSession())?.sessionId).toBe("job-session-keepme");
  });
});

describe("ensureProjectClaudeMd", () => {
  const projectClaudeMd = () => join(tmpProj, "CLAUDE.md");
  const legacyClaudeMd = () => join(tmpProj, ".claude", "CLAUDE.md");

  afterEach(async () => {
    for (const path of [projectClaudeMd(), legacyClaudeMd()]) {
      if (existsSync(path)) rmSync(path);
    }
  });

  test("creates CLAUDE.md with the new managed block when no file exists", async () => {
    expect(existsSync(projectClaudeMd())).toBe(false);
    await runner.ensureProjectClaudeMd();
    expect(existsSync(projectClaudeMd())).toBe(true);
    const body = await readFile(projectClaudeMd(), "utf8");
    expect(body).toContain("<!-- hermes:managed:start -->");
    expect(body).toContain("<!-- hermes:managed:end -->");
  });

  test("is a no-op when CLAUDE.md already exists", async () => {
    const userContent = "# my hand-written notes\nDo not touch.\n";
    await writeFile(projectClaudeMd(), userContent, "utf8");
    await runner.ensureProjectClaudeMd();
    const body = await readFile(projectClaudeMd(), "utf8");
    expect(body).toBe(userContent);
  });

  test("rewrites legacy markers in the migrated content to the new marker name", async () => {
    const legacy = [
      "# My agent",
      "",
      "<!-- claudeclaw:managed:start -->",
      "old managed content",
      "<!-- claudeclaw:managed:end -->",
      "",
    ].join("\n");
    await writeFile(legacyClaudeMd(), legacy, "utf8");
    await runner.ensureProjectClaudeMd();
    expect(existsSync(projectClaudeMd())).toBe(true);
    const body = await readFile(projectClaudeMd(), "utf8");
    expect(body).toContain("<!-- hermes:managed:start -->");
    expect(body).toContain("<!-- hermes:managed:end -->");
    expect(body).not.toContain("<!-- claudeclaw:managed:start -->");
    expect(body).not.toContain("<!-- claudeclaw:managed:end -->");
    expect(body).toContain("# My agent"); // user header preserved
  });

  test("appends a managed block when legacy file has user content but no managed markers", async () => {
    const legacy = "# Notes only, no managed block\nLine two.\n";
    await writeFile(legacyClaudeMd(), legacy, "utf8");
    await runner.ensureProjectClaudeMd();
    const body = await readFile(projectClaudeMd(), "utf8");
    expect(body).toContain("# Notes only, no managed block");
    expect(body).toContain("Line two.");
    expect(body).toContain("<!-- hermes:managed:start -->");
  });
});

describe("compact event listener registration", () => {
  test("onCompactEvent accepts a listener without throwing", () => {
    const calls: unknown[] = [];
    expect(() => runner.onCompactEvent((e) => calls.push(e))).not.toThrow();
  });
});

describe("loadHeartbeatPromptTemplate", () => {
  test("returns a non-empty string when a prompt file is shipped", async () => {
    const template = await runner.loadHeartbeatPromptTemplate();
    expect(typeof template).toBe("string");
    // The bundled HEARTBEAT.md exists in prompts/heartbeat/. If a future
    // refactor removes it, this will break and tell the maintainer.
    expect(template.length).toBeGreaterThan(0);
  });
});

// --- StatusSink integration ---
// When a caller attaches a StatusSink, execClaude switches to
// runClaudeOnceStreaming (stream-json --verbose) and drives events into the
// sink. These tests share the outer beforeAll's tmpProj + fake-claude wiring.

describe("runner.run with a StatusSink", () => {
  test("streams events into the sink and returns the assistant's final text as stdout", async () => {
    const { createFakeSink } = await import("./status/sink");
    const { writeFile } = await import("node:fs/promises");
    const scenarioPath = join(tmpProj, `sink-ok-${Date.now()}.json`);
    await writeFile(
      scenarioPath,
      JSON.stringify({
        streamEvents: [
          { type: "system", subtype: "init", session_id: "sess-sink-ok", model: "fake" },
          {
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "/a.ts" } }],
            },
          },
          {
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "tu-1", content: "ok" }],
            },
          },
          {
            type: "assistant",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "final user-visible reply" }],
            },
          },
          {
            type: "result",
            subtype: "success",
            result: "final user-visible reply",
            session_id: "sess-sink-ok",
            num_turns: 1,
          },
        ],
      }),
      "utf8"
    );
    const prevScenario = process.env.HERMES_FAKE_SCENARIO_PATH;
    process.env.HERMES_FAKE_SCENARIO_PATH = scenarioPath;
    try {
      const sink = createFakeSink();
      const result = await runner.run("sink-ok", "hi", "thread-sink-ok", sink);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("final user-visible reply");
      const kinds = sink.events().map((e) => e.kind);
      expect(kinds).toContain("task_start");
      expect(kinds).toContain("tool_use_start");
      expect(kinds).toContain("tool_use_end");
      expect(kinds).toContain("task_complete");
      expect(sink.calls[0]?.kind).toBe("open");
      expect(sink.calls.at(-1)?.kind).toBe("close");
    } finally {
      if (prevScenario === undefined) delete process.env.HERMES_FAKE_SCENARIO_PATH;
      else process.env.HERMES_FAKE_SCENARIO_PATH = prevScenario;
    }
  });

  test("sink close() is called with ok=false when Claude exits non-zero", async () => {
    const { createFakeSink } = await import("./status/sink");
    const prevExit = process.env.HERMES_FAKE_EXIT;
    const prevStderr = process.env.HERMES_FAKE_STDERR;
    process.env.HERMES_FAKE_EXIT = "3";
    process.env.HERMES_FAKE_STDERR = "fake crash";
    try {
      const sink = createFakeSink();
      const result = await runner.run("sink-fail", "hi", "thread-sink-fail", sink);
      expect(result.exitCode).toBe(3);
      const closeCall = sink.calls.at(-1);
      expect(closeCall?.kind).toBe("close");
      if (closeCall?.kind === "close") {
        expect(closeCall.result.ok).toBe(false);
      }
    } finally {
      if (prevExit === undefined) delete process.env.HERMES_FAKE_EXIT;
      else process.env.HERMES_FAKE_EXIT = prevExit;
      if (prevStderr === undefined) delete process.env.HERMES_FAKE_STDERR;
      else process.env.HERMES_FAKE_STDERR = prevStderr;
    }
  });

  test("streaming fallback extracts the final reply from a JSON-array line instead of leaking envelopes", async () => {
    const { createFakeSink } = await import("./status/sink");
    const { writeFile } = await import("node:fs/promises");
    const scenarioPath = join(tmpProj, `sink-array-${Date.now()}.json`);
    await writeFile(
      scenarioPath,
      JSON.stringify({
        streamEvents: [
          [
            { type: "system", subtype: "init", session_id: "sess-sink-array", model: "fake" },
            {
              type: "assistant",
              message: {
                role: "assistant",
                content: [{ type: "text", text: "intermediate text" }],
              },
            },
            {
              type: "result",
              subtype: "success",
              result: "final array reply",
              session_id: "sess-sink-array",
              num_turns: 1,
            },
          ],
        ],
      }),
      "utf8"
    );
    const prevScenario = process.env.HERMES_FAKE_SCENARIO_PATH;
    process.env.HERMES_FAKE_SCENARIO_PATH = scenarioPath;
    try {
      const sink = createFakeSink();
      const result = await runner.run("sink-array", "hi", "thread-sink-array", sink);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("final array reply");
      expect(result.stdout).not.toContain('"type":"result"');
      expect(result.stdout).not.toContain('"type":"assistant"');
    } finally {
      if (prevScenario === undefined) delete process.env.HERMES_FAKE_SCENARIO_PATH;
      else process.env.HERMES_FAKE_SCENARIO_PATH = prevScenario;
    }
  });

  test("without a sink, behavior is unchanged — buffered JSON path still used", async () => {
    process.env.HERMES_FAKE_REPLY = "buffered reply";
    process.env.HERMES_FAKE_SESSION_ID = "sess-buffered-check";
    try {
      const result = await runner.run("sink-absent", "hi", "thread-sink-absent");
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe("buffered reply");
    } finally {
      delete process.env.HERMES_FAKE_REPLY;
      delete process.env.HERMES_FAKE_SESSION_ID;
    }
  });
});

describe("extractSessionAndResult", () => {
  test("parses the array-of-envelopes shape the real CLI emits", () => {
    const payload = [
      { type: "system", subtype: "init", session_id: "abc", model: "x" },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hey" }] } },
      { type: "result", subtype: "success", session_id: "abc", result: "hey", num_turns: 1 },
    ];
    expect(runner.extractSessionAndResult(payload)).toEqual({ sessionId: "abc", result: "hey" });
  });

  test("accepts the legacy single-object shape for backwards compatibility", () => {
    expect(runner.extractSessionAndResult({ session_id: "s1", result: "r1" })).toEqual({
      sessionId: "s1",
      result: "r1",
    });
  });

  test("prefers the result envelope's session_id over the init envelope's", () => {
    const payload = [
      { type: "system", subtype: "init", session_id: "init-sid" },
      { type: "result", subtype: "success", session_id: "final-sid", result: "ok" },
    ];
    expect(runner.extractSessionAndResult(payload)).toEqual({ sessionId: "final-sid", result: "ok" });
  });

  test("returns empty object for a non-object/array payload", () => {
    expect(runner.extractSessionAndResult("nope")).toEqual({});
    expect(runner.extractSessionAndResult(null)).toEqual({});
  });
});

// --- compactCurrentSession status-sink integration ---
// When a caller passes `{ sink }`, compactCurrentSession drives the sink's
// open/close lifecycle around the underlying runCompact. No update() calls
// are required — the contract only pins open-before and close-after.

interface RecorderSinkCall {
  kind: "open" | "update" | "close";
  payload: unknown;
}

function createRecorderSink() {
  const calls: RecorderSinkCall[] = [];
  const sink = {
    async open(taskId: string, label: string) {
      calls.push({ kind: "open", payload: { taskId, label } });
    },
    async update(event: unknown) {
      calls.push({ kind: "update", payload: event });
    },
    async close(result: unknown) {
      calls.push({ kind: "close", payload: result });
    },
  };
  return { calls, sink };
}

describe("compactCurrentSession — status sink", () => {
  test("happy path: sink sees open then close{ok:true} in order", async () => {
    // Seed an active session by running a normal turn first.
    process.env.HERMES_FAKE_SESSION_ID = "compact-sink-happy";
    process.env.HERMES_FAKE_REPLY = "seed";
    const seed = await runner.run("compact-sink-seed", "hi");
    expect(seed.exitCode).toBe(0);

    const { calls, sink } = createRecorderSink();
    process.env.HERMES_FAKE_REPLY = "compacted";
    const result = await (
      runner.compactCurrentSession as unknown as (opts: {
        sink: unknown;
      }) => Promise<{ success: boolean; message: string }>
    )({ sink });
    expect(result.success).toBe(true);

    const kinds = calls.map((c) => c.kind);
    const openIdx = kinds.indexOf("open");
    const closeIdx = kinds.indexOf("close");
    expect(openIdx).toBeGreaterThanOrEqual(0);
    expect(closeIdx).toBeGreaterThanOrEqual(0);
    expect(openIdx).toBeLessThan(closeIdx);

    // Exactly one open, exactly one close.
    expect(kinds.filter((k) => k === "open").length).toBe(1);
    expect(kinds.filter((k) => k === "close").length).toBe(1);

    const closeCall = calls[closeIdx]!;
    const closePayload = closeCall.payload as { ok: boolean };
    expect(closePayload.ok).toBe(true);
  });

  test("label passed to open() contains 'compact' (case-insensitive)", async () => {
    process.env.HERMES_FAKE_SESSION_ID = "compact-sink-label";
    process.env.HERMES_FAKE_REPLY = "seed";
    const seed = await runner.run("compact-sink-label-seed", "hi");
    expect(seed.exitCode).toBe(0);

    const { calls, sink } = createRecorderSink();
    process.env.HERMES_FAKE_REPLY = "compacted";
    await (
      runner.compactCurrentSession as unknown as (opts: {
        sink: unknown;
      }) => Promise<{ success: boolean; message: string }>
    )({ sink });

    const openCall = calls.find((c) => c.kind === "open");
    expect(openCall).toBeDefined();
    const { label } = openCall!.payload as { taskId: string; label: string };
    expect(typeof label).toBe("string");
    expect(label.toLowerCase()).toContain("compact");
  });

  test("failure path: close() carries ok=false with a non-empty errorShort", async () => {
    process.env.HERMES_FAKE_SESSION_ID = "compact-sink-fail";
    process.env.HERMES_FAKE_REPLY = "seed";
    const seed = await runner.run("compact-sink-fail-seed", "hi");
    expect(seed.exitCode).toBe(0);

    // Force the compact invocation to exit non-zero.
    process.env.HERMES_FAKE_EXIT = "5";

    const { calls, sink } = createRecorderSink();
    const result = await (
      runner.compactCurrentSession as unknown as (opts: {
        sink: unknown;
      }) => Promise<{ success: boolean; message: string }>
    )({ sink });
    expect(result.success).toBe(false);

    const closeCall = calls.find((c) => c.kind === "close");
    expect(closeCall).toBeDefined();
    const payload = closeCall!.payload as { ok: boolean; errorShort?: string };
    expect(payload.ok).toBe(false);
    expect(typeof payload.errorShort).toBe("string");
    expect((payload.errorShort ?? "").length).toBeGreaterThan(0);
  });

  test("no active session: sink.open/close are not called", async () => {
    // Fresh state — afterEach's resetSession should have cleared anything, but
    // be explicit to keep the test self-contained.
    await sessions.resetSession();

    const { calls, sink } = createRecorderSink();
    const result = await (
      runner.compactCurrentSession as unknown as (opts: {
        sink: unknown;
      }) => Promise<{ success: boolean; message: string }>
    )({ sink });

    expect(result.success).toBe(false);
    expect(result.message).toMatch(/No active session/i);

    const kinds = calls.map((c) => c.kind);
    expect(kinds).not.toContain("open");
    expect(kinds).not.toContain("close");
  });

  test("backward compat: compactCurrentSession() with no args still returns {success, message}", async () => {
    process.env.HERMES_FAKE_SESSION_ID = "compact-sink-compat";
    process.env.HERMES_FAKE_REPLY = "seed";
    const seed = await runner.run("compact-sink-compat-seed", "hi");
    expect(seed.exitCode).toBe(0);

    process.env.HERMES_FAKE_REPLY = "compacted";
    const result = await runner.compactCurrentSession();
    expect(typeof result.success).toBe("boolean");
    expect(typeof result.message).toBe("string");
    expect(result.success).toBe(true);
  });
});

// --- status label must not leak the user's prompt ---
// Regression: the Discord status sink posts a "agent working… — <label>"
// header. Earlier revisions passed prompt.slice(0, 140) as the label, which
// echoed the user's own message back into the public status channel. The
// label must be an internal task identifier, never the prompt body.
describe("status label — user message must not leak", () => {
  test("run(name, prompt, ..., sink) passes name (not prompt) to sink.open", async () => {
    process.env.HERMES_FAKE_SESSION_ID = "label-leak-test";
    process.env.HERMES_FAKE_REPLY = "ok";

    const { calls, sink } = createRecorderSink();
    const secretPrompt = "private-user-secret-abc123";
    const result = await runner.run("discord", secretPrompt, undefined, sink as unknown as undefined);
    expect(result.exitCode).toBe(0);

    const openCall = calls.find((c) => c.kind === "open");
    expect(openCall).toBeDefined();
    const payload = openCall!.payload as { taskId: string; label: string };
    // The label must be the task identifier ("discord"), not the prompt text.
    expect(payload.label).toBe("discord");
    expect(payload.label).not.toContain("private-user-secret-abc123");
  });
});

// --- Broker lane hard-failure feedback (#5) ---
// When the broker path throws (e.g. sendInbound/awaitDelivered errors), the
// runner must return a non-empty stdout so discord.ts bypasses the ack-only
// sentinel guard and shows the user a feedback message instead of silence.
describe("broker lane hard-failure returns user-visible feedback (#5)", () => {
  let origSettings: unknown;

  beforeAll(async () => {
    // Save the settings file, inject broker mode, reload.
    const { writeFile, readFile } = await import("node:fs/promises");
    const { settingsFile } = await import("./paths");
    origSettings = await readFile(settingsFile(), "utf8");
    const base = config.getSettings();
    await writeFile(
      settingsFile(),
      JSON.stringify({
        ...base,
        discord: { ...base.discord, useBrokerSessions: true },
      })
    );
    await config.reloadSettings();
  });

  afterAll(async () => {
    // Restore original settings.
    runner.setBrokerIpc(null);
    const { writeFile } = await import("node:fs/promises");
    const { settingsFile } = await import("./paths");
    if (typeof origSettings === "string") {
      await writeFile(settingsFile(), origSettings, "utf8");
    }
    await config.reloadSettings();
  });

  afterEach(() => {
    runner.setBrokerIpc(null);
  });

  test("sendInbound failure → non-empty stdout with recovery message", async () => {
    const mockIpc = {
      sendInbound: async () => {
        throw new Error("DB exploded");
      },
      awaitDelivered: async () => {},
      close: async () => {},
      sockPath: "/tmp/fake.sock",
    };
    runner.setBrokerIpc(mockIpc as any);

    const r = await runner.runUserMessage("discord-test", "hello", undefined, undefined, "discord");
    expect(r.exitCode).toBe(0);
    // Must NOT be the ack-only empty sentinel.
    expect(r.stdout).not.toBe("");
    // Must contain the recovery message so the user is not left with silence.
    expect(r.stdout).toContain("session recovers");
  });

  test("awaitDelivered failure → non-empty stdout with recovery message", async () => {
    const mockIpc = {
      sendInbound: async () => ({ seq: 1, inserted: true }),
      awaitDelivered: async () => {
        throw new Error("timeout");
      },
      close: async () => {},
      sockPath: "/tmp/fake.sock",
    };
    runner.setBrokerIpc(mockIpc as any);

    const r = await runner.runUserMessage("discord-test2", "hello2", undefined, undefined, "discord");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).not.toBe("");
    expect(r.stdout).toContain("session recovers");
  });

  test("normal broker path (inserted=true, awaitDelivered ok) → empty-stdout sentinel", async () => {
    const mockIpc = {
      sendInbound: async () => ({ seq: 1, inserted: true }),
      awaitDelivered: async () => {},
      close: async () => {},
      sockPath: "/tmp/fake.sock",
    };
    runner.setBrokerIpc(mockIpc as any);

    const r = await runner.runUserMessage("discord-test3", "hello3", undefined, undefined, "discord");
    expect(r.exitCode).toBe(0);
    // Normal path: broker owns egress, sentinel is empty stdout.
    expect(r.stdout).toBe("");
    expect(r.stderr).toBe("");
  });
});
