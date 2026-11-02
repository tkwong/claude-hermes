import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmWithRetry } from "../../tests/helpers/rm-with-retry";

// ---------------------------------------------------------------------------
// Module under test — RED until src/shim/completion-verifier.ts exists
// ---------------------------------------------------------------------------
import {
  type JudgeInput,
  type Judgment,
  type VerifierEvent,
  VerifierError,
  type VerifierProfile,
  appendVerifierEvent,
  judgeCandidate,
  loadVerifierProfile,
  readVerifierKeychainSecret,
} from "./completion-verifier";

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

let tmpDir: string;
const originalFetch = globalThis.fetch;

const BASE_PROFILE: VerifierProfile = {
  version: 1,
  enabled: true,
  mode: "shadow",
  sessionKey: "thread:discord:123",
  chatId: "123",
  stateRoot: "/tmp/verifier-state",
  model: "claude-sonnet-4-6",
  timeoutMs: 5000,
  maxEvidenceChars: 2000,
};

const BASE_INPUT: JudgeInput = {
  originalGoal: "Fix the login page CSS",
  laterInstructions: ["Also update the footer"],
  candidate: "Done — I fixed the login CSS and updated the footer.",
  evidenceDigest: "tools: Edit(login.css) ok; Edit(footer.html) ok",
  seq: 42,
  repairCount: 0,
};

const BASE_ENV: NodeJS.ProcessEnv = {
  ANTHROPIC_BASE_URL: "http://fake-anthropic.invalid",
  ANTHROPIC_AUTH_TOKEN: "test-token-not-real",
};

function writeRawProfile(raw: string, mode = 0o600): string {
  const dir = join(tmpDir, "profile-dir");
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, "profile.json");
  writeFileSync(filePath, raw, { mode });
  // writeFileSync mode only applies on create; force-chmod to be sure
  chmodSync(filePath, mode);
  return filePath;
}

function writeProfile(overrides: Partial<VerifierProfile> = {}, mode = 0o600): string {
  return writeRawProfile(JSON.stringify({ ...BASE_PROFILE, ...overrides }), mode);
}

function mockFetchJson(body: unknown, status = 200): void {
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      })
    )) as unknown as typeof globalThis.fetch;
}

function mockFetchText(text: string, status = 200): void {
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(text, {
        status,
        headers: { "content-type": "text/plain" },
      })
    )) as unknown as typeof globalThis.fetch;
}

function mockFetchHang(): void {
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) {
        if (signal.aborted) {
          reject(new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        signal.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      }
      // Never resolves otherwise — simulates a hung connection
    });
  }) as unknown as typeof globalThis.fetch;
}

function mockFetchNetworkError(): void {
  globalThis.fetch = (() =>
    Promise.reject(new TypeError("fetch failed"))) as unknown as typeof globalThis.fetch;
}

/** Build a well-formed Anthropic /v1/messages response wrapping `text`. */
function anthropicResponse(text: string): unknown {
  return {
    id: "msg_fake",
    type: "message",
    role: "assistant",
    content: [{ type: "text", text }],
    model: "claude-sonnet-4-6",
    stop_reason: "end_turn",
    usage: { input_tokens: 100, output_tokens: 50 },
  };
}

// ---------------------------------------------------------------------------
// Setup / teardown
// ---------------------------------------------------------------------------

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "verifier-test-"));
});

afterAll(async () => {
  await rmWithRetry(tmpDir);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// ---------------------------------------------------------------------------
// 1. loadVerifierProfile
// ---------------------------------------------------------------------------

describe("loadVerifierProfile", () => {
  test("returns undefined when file does not exist", () => {
    const result = loadVerifierProfile(join(tmpDir, "nonexistent.json"), "thread:discord:123", "123");
    expect(result).toBeUndefined();
  });

  test("returns undefined when file mode is not 0600", () => {
    const path = writeProfile({}, 0o644);
    const result = loadVerifierProfile(path, "thread:discord:123", "123");
    expect(result).toBeUndefined();
  });

  test("returns undefined when profile is disabled", () => {
    const path = writeProfile({ enabled: false });
    const result = loadVerifierProfile(path, "thread:discord:123", "123");
    expect(result).toBeUndefined();
  });

  test("returns undefined when sessionKey does not match", () => {
    const path = writeProfile();
    const result = loadVerifierProfile(path, "thread:discord:999", "123");
    expect(result).toBeUndefined();
  });

  test("returns undefined when chatId does not match", () => {
    const path = writeProfile();
    const result = loadVerifierProfile(path, "thread:discord:123", "999");
    expect(result).toBeUndefined();
  });

  test("returns profile when everything matches", () => {
    const path = writeProfile();
    const result = loadVerifierProfile(path, "thread:discord:123", "123");
    expect(result).toBeDefined();
    expect(result!.version).toBe(1);
    expect(result!.mode).toBe("shadow");
    expect(result!.model).toBe("claude-sonnet-4-6");
    expect(result!.timeoutMs).toBe(5000);
    expect(result!.maxEvidenceChars).toBe(2000);
  });

  test("returns undefined when profile JSON is malformed", () => {
    const dir = join(tmpDir, "bad-json-dir");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, "profile.json");
    writeFileSync(filePath, "{not valid json", { mode: 0o600 });
    chmodSync(filePath, 0o600);
    const result = loadVerifierProfile(filePath, "thread:discord:123", "123");
    expect(result).toBeUndefined();
  });

  test("returns undefined when required fields are missing", () => {
    const dir = join(tmpDir, "missing-fields-dir");
    mkdirSync(dir, { recursive: true });
    const filePath = join(dir, "profile.json");
    // Missing timeoutMs, maxEvidenceChars, stateRoot
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        enabled: true,
        mode: "shadow",
        sessionKey: "thread:discord:123",
        chatId: "123",
        model: "claude-sonnet-4-6",
      }),
      { mode: 0o600 }
    );
    chmodSync(filePath, 0o600);
    const result = loadVerifierProfile(filePath, "thread:discord:123", "123");
    expect(result).toBeUndefined();
  });

  test("returns undefined when version is not 1", () => {
    const path = writeProfile({ version: 2 as unknown as 1 });
    const result = loadVerifierProfile(path, "thread:discord:123", "123");
    expect(result).toBeUndefined();
  });

  test("returns undefined when keychainService is empty", () => {
    const path = writeProfile({ keychainService: "" });
    expect(loadVerifierProfile(path, "thread:discord:123", "123")).toBeUndefined();
  });

  test("returns undefined when timeoutMs is Infinity", () => {
    const raw = JSON.stringify(BASE_PROFILE).replace('"timeoutMs":5000', '"timeoutMs":1e400');
    const path = writeRawProfile(raw);
    expect(loadVerifierProfile(path, "thread:discord:123", "123")).toBeUndefined();
  });

  test("returns undefined when timeoutMs is fractional", () => {
    const path = writeProfile({ timeoutMs: 1.5 });
    expect(loadVerifierProfile(path, "thread:discord:123", "123")).toBeUndefined();
  });

  test("returns undefined when maxEvidenceChars is Infinity", () => {
    const raw = JSON.stringify(BASE_PROFILE).replace('"maxEvidenceChars":2000', '"maxEvidenceChars":1e400');
    const path = writeRawProfile(raw);
    expect(loadVerifierProfile(path, "thread:discord:123", "123")).toBeUndefined();
  });

  test("returns undefined when maxEvidenceChars overflows the configured bound", () => {
    const path = writeProfile({ maxEvidenceChars: Number.MAX_SAFE_INTEGER });
    expect(loadVerifierProfile(path, "thread:discord:123", "123")).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// 2. judgeCandidate
// ---------------------------------------------------------------------------

describe("judgeCandidate", () => {
  test('returns {verdict:"complete"} on valid response', async () => {
    const verdict = { verdict: "complete", reason: "All deliverables addressed." };
    mockFetchJson(anthropicResponse(JSON.stringify(verdict)));

    const result = await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
    expect(result.verdict).toBe("complete");
    expect(result.reason).toBe("All deliverables addressed.");
  });

  test('returns {verdict:"incomplete"} on valid response', async () => {
    const verdict = { verdict: "incomplete", reason: "Footer was not updated." };
    mockFetchJson(anthropicResponse(JSON.stringify(verdict)));

    const result = await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
    expect(result.verdict).toBe("incomplete");
    expect(result.reason).toBe("Footer was not updated.");
  });

  test('returns {verdict:"needs_input"} on valid response', async () => {
    const verdict = { verdict: "needs_input", reason: "Which CSS framework?" };
    mockFetchJson(anthropicResponse(JSON.stringify(verdict)));

    const result = await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
    expect(result.verdict).toBe("needs_input");
    expect(result.reason).toBe("Which CSS framework?");
  });

  test("throws VerifierError(malformed) on non-JSON judge output", async () => {
    mockFetchJson(anthropicResponse("This is not JSON at all"));

    try {
      await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("malformed");
    }
  });

  test("throws VerifierError(malformed) when verdict is invalid", async () => {
    const verdict = { verdict: "banana", reason: "Invalid verdict value" };
    mockFetchJson(anthropicResponse(JSON.stringify(verdict)));

    try {
      await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("malformed");
    }
  });

  test("throws VerifierError(malformed) when reason exceeds 4000 chars", async () => {
    const verdict = { verdict: "complete", reason: "x".repeat(4001) };
    mockFetchJson(anthropicResponse(JSON.stringify(verdict)));

    try {
      await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("malformed");
    }
  });

  test("throws VerifierError(non2xx) on non-2xx response", async () => {
    mockFetchText("Internal Server Error", 500);

    try {
      await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("non2xx");
    }
  });

  test("throws VerifierError(timeout) on timeout", async () => {
    mockFetchHang();

    const shortProfile = { ...BASE_PROFILE, timeoutMs: 100 };

    try {
      await judgeCandidate(BASE_INPUT, shortProfile, BASE_ENV);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("timeout");
    }
  });

  test("times out when headers arrive but the response body stalls", async () => {
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init?.signal?.addEventListener("abort", () => {
            controller.error(new DOMException("The operation was aborted.", "AbortError"));
          });
        },
      });
      return Promise.resolve(
        new Response(body, {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    let watchdog: ReturnType<typeof setTimeout> | undefined;
    const watchdogFailure = new Promise<never>((_resolve, reject) => {
      watchdog = setTimeout(() => reject(new Error("watchdog: body deadline was cleared")), 500);
    });

    try {
      await Promise.race([
        judgeCandidate(BASE_INPUT, { ...BASE_PROFILE, timeoutMs: 100 }, BASE_ENV),
        watchdogFailure,
      ]);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("timeout");
    } finally {
      if (watchdog) clearTimeout(watchdog);
    }
  });

  test("throws VerifierError(transport) on network error", async () => {
    mockFetchNetworkError();

    try {
      await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("transport");
    }
  });

  test("sends request to correct URL with auth header", async () => {
    const captured: { url?: string; init?: RequestInit } = {};
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      captured.url = typeof input === "string" ? input : input.toString();
      captured.init = init;
      const verdict = { verdict: "complete", reason: "ok" };
      return Promise.resolve(
        new Response(JSON.stringify(anthropicResponse(JSON.stringify(verdict))), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
    expect(captured.url).toBe("http://fake-anthropic.invalid/v1/messages");
    expect(captured.init?.method).toBe("POST");
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["authorization"]).toBe("Bearer test-token-not-real");
    expect(headers["content-type"]).toBe("application/json");
    expect(headers["anthropic-version"]).toBe("2023-06-01");
  });

  test("truncates evidence to maxEvidenceChars", async () => {
    const captured: { init?: RequestInit } = {};
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      captured.init = init;
      const verdict = { verdict: "complete", reason: "ok" };
      return Promise.resolve(
        new Response(JSON.stringify(anthropicResponse(JSON.stringify(verdict))), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    const longInput = {
      ...BASE_INPUT,
      evidenceDigest: "E".repeat(5000),
    };
    const smallProfile = { ...BASE_PROFILE, maxEvidenceChars: 100 };

    await judgeCandidate(longInput, smallProfile, BASE_ENV);
    const body = JSON.parse(captured.init?.body as string);
    // The user message should contain truncated evidence (100 chars), not 5000
    const userContent = body.messages[0].content as string;
    // Evidence section should be truncated
    expect(userContent).not.toContain("E".repeat(200));
  });

  test("uses x-api-key when only ANTHROPIC_API_KEY is available", async () => {
    const captured: { init?: RequestInit } = {};
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      captured.init = init;
      const verdict = { verdict: "complete", reason: "ok" };
      return Promise.resolve(
        new Response(JSON.stringify(anthropicResponse(JSON.stringify(verdict))), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    const envWithApiKey: NodeJS.ProcessEnv = {
      ANTHROPIC_BASE_URL: "http://fake-anthropic.invalid",
      ANTHROPIC_API_KEY: "fallback-key",
    };

    await judgeCandidate(BASE_INPUT, BASE_PROFILE, envWithApiKey);
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers["x-api-key"]).toBe("fallback-key");
    expect(headers["authorization"]).toBeUndefined();
  });

  test("uses the profile keychain service when env credentials are absent", async () => {
    const captured: { init?: RequestInit } = {};
    const services: string[] = [];
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      captured.init = init;
      return Promise.resolve(
        new Response(
          JSON.stringify(anthropicResponse(JSON.stringify({ verdict: "complete", reason: "ok" }))),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          }
        )
      );
    }) as unknown as typeof globalThis.fetch;

    await judgeCandidate(
      BASE_INPUT,
      { ...BASE_PROFILE, keychainService: "husky-proxy-token" },
      { ANTHROPIC_BASE_URL: "http://fake-anthropic.invalid" },
      (service) => {
        services.push(service);
        return "keychain-test-token";
      }
    );
    expect(services).toEqual(["husky-proxy-token"]);
    const headers = captured.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe("Bearer keychain-test-token");
    expect(headers["x-api-key"]).toBeUndefined();
  });

  test("environment credentials win without reading the keychain", async () => {
    mockFetchJson(anthropicResponse(JSON.stringify({ verdict: "complete", reason: "ok" })));
    await judgeCandidate(BASE_INPUT, { ...BASE_PROFILE, keychainService: "unused" }, BASE_ENV, () => {
      throw new Error("keychain must not be read");
    });
  });

  test("keychain read failures normalize to transport without calling fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (() => {
      fetchCalled = true;
      return Promise.reject(new Error("must not fetch"));
    }) as unknown as typeof globalThis.fetch;
    const services: string[] = [];
    try {
      await judgeCandidate(
        BASE_INPUT,
        { ...BASE_PROFILE, keychainService: "missing-service" },
        { ANTHROPIC_BASE_URL: "http://fake-anthropic.invalid" },
        (service) => {
          services.push(service);
          throw new Error("not found");
        }
      );
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("transport");
    }
    expect(services).toEqual(["missing-service"]);
    expect(fetchCalled).toBe(false);
  });

  test("keychain subprocess has a bounded timeout", () => {
    let seenTimeout: number | undefined;
    let seenCommand = "";
    let seenArgs: string[] = [];
    const stalled = new Error("stalled keychain lookup");
    expect(() =>
      readVerifierKeychainSecret("service", (command, args, options) => {
        seenCommand = command;
        seenArgs = args;
        seenTimeout = options.timeout;
        throw stalled;
      })
    ).toThrow(stalled);
    expect(seenTimeout).toBe(5000);
    expect(seenCommand).toBe("/usr/bin/security");
    expect(seenArgs).toEqual(["find-generic-password", "-a", process.env.USER ?? "", "-s", "service", "-w"]);
  });

  test("throws VerifierError(malformed) when response content array is empty", async () => {
    mockFetchJson({
      id: "msg_fake",
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-sonnet-4-6",
      stop_reason: "end_turn",
      usage: { input_tokens: 100, output_tokens: 0 },
    });

    try {
      await judgeCandidate(BASE_INPUT, BASE_PROFILE, BASE_ENV);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("malformed");
    }
  });
});

// ---------------------------------------------------------------------------
// 3. appendVerifierEvent
// ---------------------------------------------------------------------------

describe("appendVerifierEvent", () => {
  const baseEvent: VerifierEvent = {
    timestamp: "2026-11-01T00:00:00.000Z",
    seq: 1,
    mode: "shadow",
    verdict: "complete",
    reason: "judge_complete",
    latencyMs: 150,
    model: "claude-sonnet-4-6",
    candidateHash: "a".repeat(64),
    repairCount: 0,
  };

  test("creates stateRoot directory with 0700 mode", () => {
    const root = join(tmpDir, "event-state");

    appendVerifierEvent(root, baseEvent);
    expect(existsSync(root)).toBe(true);
    const stats = statSync(root);
    const mode = stats.mode & 0o777;
    expect(mode).toBe(0o700);
  });

  test("appends NDJSON line to events file", () => {
    const root = join(tmpDir, "event-ndjson");
    const event1 = baseEvent;
    const event2: VerifierEvent = {
      ...baseEvent,
      timestamp: "2026-11-01T00:00:01.000Z",
      seq: 2,
      mode: "enforce",
      verdict: "error",
      reason: "judge_error",
      latencyMs: 200,
      candidateHash: "b".repeat(64),
      repairCount: 1,
      errorCode: "timeout",
    };

    appendVerifierEvent(root, event1);
    appendVerifierEvent(root, event2);

    const eventsFile = join(root, "events.ndjson");
    const content = readFileSync(eventsFile, "utf-8");
    const lines = content.trim().split("\n");
    expect(lines.length).toBe(2);

    const parsed1 = JSON.parse(lines[0]);
    expect(parsed1.seq).toBe(1);
    expect(parsed1.verdict).toBe("complete");
    expect(parsed1.errorCode).toBeUndefined();

    const parsed2 = JSON.parse(lines[1]);
    expect(parsed2.seq).toBe(2);
    expect(parsed2.verdict).toBe("error");
    expect(parsed2.errorCode).toBe("timeout");
  });

  test("serializes only whitelisted fields when given extra runtime properties", () => {
    const root = join(tmpDir, "event-extra-fields");
    const candidateText = "secret candidate body";
    const userText = "secret user body";
    const toolOutput = "secret tool output";
    const event = {
      ...baseEvent,
      candidate: candidateText,
      userText,
      toolOutput,
    } as VerifierEvent;

    appendVerifierEvent(root, event);
    const content = readFileSync(join(root, "events.ndjson"), "utf-8");
    expect(content).not.toContain(candidateText);
    expect(content).not.toContain(userText);
    expect(content).not.toContain(toolOutput);

    const parsed = JSON.parse(content.trim());
    expect(Object.keys(parsed).sort()).toEqual(
      [
        "timestamp",
        "seq",
        "mode",
        "verdict",
        "reason",
        "latencyMs",
        "model",
        "candidateHash",
        "repairCount",
      ].sort()
    );
  });

  test("rejects raw content in reason instead of writing it", () => {
    const root = join(tmpDir, "event-raw-reason");
    const candidateText = "This candidate text must never reach the event log";
    const event = { ...baseEvent, reason: candidateText } as unknown as VerifierEvent;

    try {
      appendVerifierEvent(root, event);
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("event_invalid");
    }
    expect(existsSync(join(root, "events.ndjson"))).toBe(false);
  });

  test("event on disk contains no candidate or user text", () => {
    const root = join(tmpDir, "event-no-leak");
    const candidateText = "This is the secret candidate reply text";
    const userText = "This is the secret user message text";

    // Hash the candidate (as the caller would) — the hash is fine, the text is not
    const { createHash } = require("node:crypto");
    const hash = createHash("sha256").update(candidateText).digest("hex");

    appendVerifierEvent(root, { ...baseEvent, candidateHash: hash });
    const eventsFile = join(root, "events.ndjson");
    const content = readFileSync(eventsFile, "utf-8");

    // The raw candidate/user text must NOT appear anywhere in the events file
    expect(content).not.toContain(candidateText);
    expect(content).not.toContain(userText);
    // But the hash should be there
    expect(content).toContain(hash);
  });

  test("rotates events file when it exceeds size limit", () => {
    const root = join(tmpDir, "event-rotate");
    mkdirSync(root, { recursive: true, mode: 0o700 });

    // Write a large events file (just over 1MB)
    const eventsFile = join(root, "events.ndjson");
    const bigLine = JSON.stringify({ ...baseEvent, reason: "judge_complete" });
    const lines = Array.from({ length: 5000 }, () => bigLine).join("\n") + "\n";
    writeFileSync(eventsFile, lines);

    appendVerifierEvent(root, { ...baseEvent, seq: 2 });

    // Old file should have been rotated
    expect(existsSync(join(root, "events.ndjson.old"))).toBe(true);
    // New file should contain only the new event
    const content = readFileSync(eventsFile, "utf-8");
    const newLines = content.trim().split("\n");
    expect(newLines.length).toBe(1);
    expect(JSON.parse(newLines[0]).seq).toBe(2);
  });

  test("surfaces rotation failure without appending to the oversized active log", () => {
    const root = join(tmpDir, "event-rotate-failure");
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const eventsFile = join(root, "events.ndjson");
    const bigLine = JSON.stringify(baseEvent);
    writeFileSync(eventsFile, Array.from({ length: 5000 }, () => bigLine).join("\n") + "\n");
    // renameSync(file, existing-directory) fails on POSIX.
    mkdirSync(join(root, "events.ndjson.old"));
    const sizeBefore = statSync(eventsFile).size;

    try {
      appendVerifierEvent(root, { ...baseEvent, seq: 2 });
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(err).toBeInstanceOf(VerifierError);
      expect((err as VerifierError).code).toBe("event_io");
    }
    expect(statSync(eventsFile).size).toBe(sizeBefore);
  });
});

// ---------------------------------------------------------------------------
// 4. VerifierError
// ---------------------------------------------------------------------------

describe("VerifierError", () => {
  test("carries a typed error code", () => {
    const err = new VerifierError("timeout", "judge timed out");
    expect(err.code).toBe("timeout");
    expect(err.message).toBe("judge timed out");
    expect(err.name).toBe("VerifierError");
    expect(err).toBeInstanceOf(Error);
  });
});
