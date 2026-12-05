import { mkdir, readFile, writeFile } from "fs/promises";
import { join } from "path";
import { existsSync } from "fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { getSession, createSession, incrementTurn, markCompactWarned, resetSession } from "./sessions";
import {
  createThreadSession,
  getThreadSession,
  incrementThreadTurn,
  markThreadCompactWarned,
  removeThreadSession,
  type ThreadSource,
} from "./sessionManager";
import { getSettings, type ModelConfig, type SecurityConfig, type Settings } from "./config";
import { readKeychainSecret } from "./keychain";
import { buildClockPromptPrefix } from "./timezone";
import { selectModel } from "./model-router";
import { claudeArgv } from "./runtime/claude-cli";
import { createStreamParser, type StatusEvent } from "./status/stream";
import type { StatusSink } from "./status/sink";
import {
  LEGACY_MANAGED_BLOCK_END,
  LEGACY_MANAGED_BLOCK_START,
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  legacyProjectClaudeMdFile,
  logsDir,
  projectClaudeMdFile,
  promptsDir,
} from "./paths";
import { threadKey, workspaceKey } from "./router/session-key";
import { composeSystemPrompt } from "./memory/compose";
import { buildRuntimeMemoryDigest } from "./memory/runtime-digest";
import { readAllBlocks } from "./memory/blocks";
import { getSharedDb } from "./state/shared-db";
import { upsertSession } from "./state/repos/sessions";
import { appendMessage } from "./state/repos/messages";
import { captureCandidateSkill } from "./learning/completion-hook";
import { createToolCollector } from "./learning/tool-collector";
import type { TrajectoryToolCall } from "./learning/closed-loop";
import {
  extractSessionAndResult as extractSessionAndResultFromParsed,
  extractSessionAndResultFromText,
} from "./runtime/claude-output";
import type { BrokerIpc } from "./broker/ipc";
import { modelSpawnArgs } from "./broker/lane-fallback";
import { resolveLaneRoute, type AcpRouteSpec, type LaneProviderMap } from "./broker/lane-providers";

// These are anchored to the hermes installation (via import.meta.dir), not the
// project's cwd, so they are safe to freeze at module load.
const PROMPTS_DIR = join(import.meta.dir, "..", "prompts");
const HEARTBEAT_PROMPT_FILE = join(PROMPTS_DIR, "heartbeat", "HEARTBEAT.md");

/**
 * Compact configuration.
 * COMPACT_WARN_THRESHOLD: notify user that context is getting large.
 * COMPACT_TIMEOUT_ENABLED: whether to auto-compact on timeout (exit 124).
 */
const COMPACT_WARN_THRESHOLD = 25;
const COMPACT_TIMEOUT_ENABLED = true;

export type CompactEvent =
  | { type: "warn"; turnCount: number }
  | { type: "auto-compact-start" }
  | { type: "auto-compact-done"; success: boolean }
  | { type: "auto-compact-retry"; success: boolean; stdout: string; stderr: string; exitCode: number };

type CompactEventListener = (event: CompactEvent) => void;
const compactListeners: CompactEventListener[] = [];

/** Register a listener for compact-related events (warnings, auto-compact notifications). */
export function onCompactEvent(listener: CompactEventListener): void {
  compactListeners.push(listener);
}

function emitCompactEvent(event: CompactEvent): void {
  for (const listener of compactListeners) {
    try { listener(event); } catch {}
  }
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Phase-1 broker singleton. `start.ts` injects the live BrokerIpc handle after
 * bring-up (openInbox -> createSessionSupervisor -> startBrokerIpc) so the
 * runner can reach the broker WITHOUT importing src/broker/* at module scope —
 * breaking the runner<->broker import cycle. Null until injected (and on the
 * metered-only path), which keeps execClaude on the existing `claude -p` branch.
 */
let brokerIpc: BrokerIpc | null = null;

export function setBrokerIpc(ipc: BrokerIpc | null): void {
  brokerIpc = ipc;
}

export function getBrokerIpc(): BrokerIpc | null {
  return brokerIpc;
}

// Widened 2026-08-07: the original two phrases only matched Anthropic's DIRECT
// OAuth wording. Since the laneApi/cliproxy flip the upstream 429 reads
// "API Error: Request rejected (429) · All credentials for model <m> are cooling
// down via provider claude", which matched nothing — so the configured fallback
// model never fired on the exact outage it exists for. Alternatives are kept
// error-shaped (not a bare \b429\b) so ordinary transcript text can't trip them.
//
// Widened again 2026-09-19 for the SAME failure in cliproxy's OTHER wording. A
// credential that is drained or expired (not merely cooling down) leaves the
// proxy with nothing to route to, and it answers
// "API Error: 503 auth_unavailable: no auth available (providers=claude,...)".
// None of the 429 alternatives above match that, so the 2026-09-18 stall kept
// retrying the dead primary instead of hopping to settings.fallback.model.
// Deliberately NOT a bare /503/: the discord/telegram/mattermost egress paths
// already carry 503 in their RETRYABLE_STATUS, and Envoy's generic "503 Service
// Unavailable upstream connect error" appears in our own daemon.log — matching
// that shape would drag a lane onto the fallback model over a chat-transport
// hiccup. Anchored instead on cliproxy's own tokens, plus "API Error: 503" at
// line start only (the CLI's error envelope), so prose that merely discusses a
// 503 cannot trip it.
const RATE_LIMIT_PATTERN =
  /you.ve hit your limit|out of extra usage|are cooling down|request rejected \(429\)|rate[_ -]?limit(?:_error|ed)?\b|overloaded_error|overloaded errors?\b|api is at capacity|too many requests|quota (?:exceeded|exhausted)|(?:^|[\n\r])\s*api error:\s*503\b|\b503\s+auth_unavailable\b|auth_unavailable:\s*no auth available/i;

// Serial queue — prevents concurrent --resume on the same session
// Global queue for non-thread messages (backward compatible)
let globalQueue: Promise<unknown> = Promise.resolve();
// Per-thread queues — each thread runs independently in parallel.
// The key is `<source>:<threadId>` to match the session-key contract in
// router/session-key.ts. Keying on bare threadId would force two bridges
// that happen to mint the same string (a Discord channel id and a Telegram
// chat id) onto the same serial lane — pure incidental contention.
const threadQueues = new Map<string, Promise<unknown>>();

function queueKey(threadId: string, source: ThreadSource): string {
  return `${source}:${threadId}`;
}

/**
 * Persist a single user→assistant turn to the SQLite messages store.
 *
 * Best-effort sidecar: any failure (missing tables, locked DB, etc.) is
 * logged and swallowed so the Claude reply still reaches the caller.
 * The session row is upserted so a brand-new session id materialises
 * a row, and a returning session simply bumps last_used_at.
 */
async function persistTurn(opts: {
  cwd: string;
  key: string;
  source: string;
  scope: string;
  workspace: string;
  thread?: string;
  claudeSessionId: string;
  userPrompt: string;
  assistantReply: string;
}): Promise<void> {
  try {
    const db = await getSharedDb(opts.cwd);
    const sessionRow = upsertSession(db, {
      key: opts.key,
      scope: opts.scope,
      source: opts.source,
      workspace: opts.workspace,
      thread: opts.thread ?? null,
      claudeSessionId: opts.claudeSessionId,
    });
    appendMessage(db, {
      sessionId: sessionRow.id,
      role: "user",
      content: opts.userPrompt,
    });
    appendMessage(db, {
      sessionId: sessionRow.id,
      role: "assistant",
      content: opts.assistantReply,
    });
  } catch (e) {
    console.error(`[${new Date().toLocaleTimeString()}] Failed to persist turn to messages store:`, e);
  }
}

function enqueue<T>(fn: () => Promise<T>, threadId?: string, source: ThreadSource = "cli"): Promise<T> {
  if (threadId) {
    const key = queueKey(threadId, source);
    const current = threadQueues.get(key) ?? Promise.resolve();
    const task = current.then(fn, fn);
    const tracked = task.catch(() => {});
    threadQueues.set(key, tracked);
    // Once this task settles, drop the entry if it is still the tail of the
    // queue. Otherwise a newer task has already landed and owns the slot.
    void tracked.finally(() => {
      if (threadQueues.get(key) === tracked) {
        threadQueues.delete(key);
      }
    });
    return task;
  }
  const task = globalQueue.then(fn, fn);
  globalQueue = task.catch(() => {});
  return task;
}

/** Test-only: number of thread queue slots currently held. */
export function _threadQueueSize(): number {
  return threadQueues.size;
}

/** Test-only: direct enqueue so we can assert cleanup without spawning Claude. */
export function _enqueueForTest<T>(
  fn: () => Promise<T>,
  threadId?: string,
  source: ThreadSource = "cli",
): Promise<T> {
  return enqueue(fn, threadId, source);
}

export function extractRateLimitMessage(stdout: string, stderr: string): string | null {
  const candidates = [stdout, stderr];
  for (const text of candidates) {
    const trimmed = text.trim();
    if (trimmed && RATE_LIMIT_PATTERN.test(trimmed)) return trimmed;
  }
  return null;
}

function safeSettings(): Partial<Settings> {
  try {
    return getSettings();
  } catch {
    return {};
  }
}

function sameModelConfig(a: ModelConfig, b: ModelConfig): boolean {
  const settings = safeSettings();
  try {
    const left = resolveLaneRoute(a.model, settings);
    const right = resolveLaneRoute(b.model, settings);
    return (
      left.explicit === right.explicit &&
      left.wireModel.toLowerCase() === right.wireModel.toLowerCase() &&
      left.acp?.cli === right.acp?.cli &&
      left.api?.baseUrl === right.api?.baseUrl &&
      left.api?.keychainService === right.api?.keychainService &&
      a.api.trim() === b.api.trim()
    );
  } catch {
    return a.model.trim().toLowerCase() === b.model.trim().toLowerCase() && a.api.trim() === b.api.trim();
  }
}

function hasModelConfig(value: ModelConfig): boolean {
  return value.model.trim().length > 0 || value.api.trim().length > 0;
}

function isNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "ENOENT") return true;
  const message = String((error as { message?: unknown }).message ?? "");
  return /enoent|no such file or directory/i.test(message);
}

/** One-shot guard so an unreadable keychain logs once, not once per heartbeat. */
let laneApiAlerted = false;

/** Test seam: reset the once-only keychain warning between cases. */
export function resetLaneApiAlertForTest(): void {
  laneApiAlerted = false;
}

/** laneApi as currently configured, or null when settings aren't loaded yet. */
function currentLaneApi(): Settings["laneApi"] | null {
  // getSettings() THROWS before loadSettings() — `claude-hermes send` and unit
  // tests both reach buildChildEnv without a loaded cache.
  try {
    return getSettings().laneApi ?? null;
  } catch {
    return null;
  }
}

export type ChildEnvDeps = {
  /** Omit to read from settings; pass null to force the no-proxy path. */
  laneApi?: Settings["laneApi"] | null;
  readSecret?: (service: string) => string | null;
  laneProviders?: LaneProviderMap;
};

/**
 * Build the env for a spawned `claude` child (heartbeat, scheduled job,
 * /compact, `send`).
 *
 * These runs are NOT broker lanes, so before 2026-08-20 they never picked up
 * the cliproxy `laneApi` config and silently fell back to the host's
 * subscription OAuth. When that OAuth expired, every lane kept working while
 * every heartbeat died with `error (exit 1): Unknown` — a flood of alerts whose
 * only real fix was a manual `claude /login` on all three machines. Applying
 * laneApi here gives both spawn paths one auth story; see
 * broker/sessions.ts:tmuxSpawnLane for the mirror image.
 *
 * Precedence, highest first:
 *   1. `model === "glm"` — a different provider entirely, so laneApi is skipped
 *      (sending a cliproxy token to z.ai would just fail).
 *   2. a non-empty settings `api` — a deliberate operator override.
 *   3. laneApi + a readable keychain token.
 *   4. nothing — inherit host auth, i.e. exactly the pre-2026-08-20 behaviour.
 */
export function buildChildEnv(
  baseEnv: Record<string, string>,
  model: string,
  api: string,
  deps: ChildEnvDeps = {},
): Record<string, string> {
  const childEnv: Record<string, string> = { ...baseEnv };
  if (model.includes(":")) {
    const route = resolveLaneRoute(model, {
      laneProviders:
        deps.laneProviders ??
        (model.trim().toLowerCase().startsWith("claude:") ? undefined : safeSettings().laneProviders),
      acp: safeSettings().acp,
    });
    delete childEnv.ANTHROPIC_BASE_URL;
    delete childEnv.ANTHROPIC_AUTH_TOKEN;
    delete childEnv.ANTHROPIC_API_KEY;
    if (route.api) {
      const token = (deps.readSecret ?? readKeychainSecret)(route.api.keychainService);
      if (!token) throw new Error(`lane provider ${route.provider} credential unavailable`);
      childEnv.ANTHROPIC_BASE_URL = route.api.baseUrl;
      childEnv.ANTHROPIC_AUTH_TOKEN = token;
      childEnv.ANTHROPIC_API_KEY = token;
    }
    return childEnv;
  }
  const normalizedModel = model.trim().toLowerCase();
  const isGlm = normalizedModel === "glm";

  if (api.trim()) {
    childEnv.ANTHROPIC_AUTH_TOKEN = api.trim();
  } else if (!isGlm) {
    const laneApi = deps.laneApi !== undefined ? deps.laneApi : currentLaneApi();
    if (laneApi) {
      const token = (deps.readSecret ?? readKeychainSecret)(laneApi.keychainService);
      if (token) {
        childEnv.ANTHROPIC_BASE_URL = laneApi.baseUrl;
        // Both names: the CLI has accepted either depending on version, and
        // sessions.ts sets both for the same reason.
        childEnv.ANTHROPIC_AUTH_TOKEN = token;
        childEnv.ANTHROPIC_API_KEY = token;
      } else if (!laneApiAlerted) {
        laneApiAlerted = true;
        console.error(
          `[${new Date().toLocaleTimeString()}] laneApi: keychain service "${laneApi.keychainService}" unreadable — heartbeat/scheduled runs falling back to host OAuth`
        );
      }
    }
  }

  if (isGlm) {
    childEnv.ANTHROPIC_BASE_URL = "https://api.z.ai/api/anthropic";
    childEnv.API_TIMEOUT_MS = "3000000";
  }

  return childEnv;
}

/** Default timeout for a single Claude Code invocation (5 minutes). */
const CLAUDE_TIMEOUT_MS = 5 * 60 * 1000;

function extractClaudeBaseArgFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

export function parseAcpPrintJsonOutput(rawOut: string): { sessionId: string; resultText: string } {
  const trimmed = rawOut.trim();
  const candidates = [trimmed, ...trimmed.split("\n").map((l) => l.trim()).reverse()].filter(Boolean);
  for (const candidate of candidates) {
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      const sessionId =
        typeof parsed.conversation_id === "string" && parsed.conversation_id.trim()
          ? parsed.conversation_id.trim()
          : typeof parsed.session_id === "string" && parsed.session_id.trim()
            ? parsed.session_id.trim()
            : randomUUID();
      const resultText =
        typeof parsed.response === "string"
          ? parsed.response.trim()
          : typeof parsed.result === "string"
            ? parsed.result.trim()
            : trimmed;
      return { sessionId, resultText };
    } catch {
      /* try next candidate */
    }
  }
  return { sessionId: randomUUID(), resultText: trimmed };
}

export function buildAcpOneShotCommand(
  acp: AcpRouteSpec,
  combinedPrompt: string,
  cwd: string,
  bins?: { agyBin?: string; codexBin?: string; opencodeBin?: string },
): string[] {
  if (acp.cli === "agy") {
    const agyBin =
      bins?.agyBin?.trim() ||
      Bun.which("agy") ||
      [join(homedir(), ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"].find((p) =>
        existsSync(p),
      ) ||
      "agy";
    // Never pass --effort to `agy -p`: resolveAcpRoute already encodes the
    // effort tier into `acp.model` (e.g. `gemini-4-neon-high`), and
    // orchestrator models (`gemini-pro-orchestrator-neon`) reject `--effort`
    // outright with exit code 1. Place flags before `-p <prompt>` as required
    // by `agy`.
    return [
      agyBin,
      "--output-format",
      "json",
      "--dangerously-skip-permissions",
      "--model",
      acp.model,
      "-p",
      combinedPrompt,
    ];
  }
  if (acp.cli === "opencode") {
    const opencodeBin =
      bins?.opencodeBin?.trim() ||
      Bun.which("opencode") ||
      [
        join(homedir(), ".opencode", "bin", "opencode"),
        join(homedir(), ".npm-global", "bin", "opencode"),
        join(homedir(), ".local", "bin", "opencode"),
        "/opt/homebrew/bin/opencode",
        "/usr/local/bin/opencode",
      ].find((p) => existsSync(p)) ||
      "opencode";
    return [
      opencodeBin,
      "run",
      "--auto",
      "-m",
      acp.model,
      "--dir",
      cwd,
      "--",
      combinedPrompt,
    ];
  }
  const codexBin =
    bins?.codexBin?.trim() ||
    Bun.which("codex") ||
    [join(homedir(), ".local", "bin", "codex"), "/opt/homebrew/bin/codex", "/usr/local/bin/codex"].find((p) =>
      existsSync(p),
    ) ||
    "codex";
  return [
    codexBin,
    "exec",
    "--dangerously-bypass-approvals-and-sandbox",
    "-m",
    acp.model,
    "--skip-git-repo-check",
    "-C",
    cwd,
    combinedPrompt,
  ];
}

async function runAcpOneShot(
  acp: AcpRouteSpec,
  baseArgs: string[],
  baseEnv: Record<string, string>,
  timeoutMs: number,
  cwd: string,
): Promise<{
  rawStdout: string,
  stderr: string,
  exitCode: number,
  sessionId: string,
  finalResult: string,
}> {
  const promptArg = extractClaudeBaseArgFlag(baseArgs, "-p") ?? "";
  const appendSys = extractClaudeBaseArgFlag(baseArgs, "--append-system-prompt") ?? "";
  const outputFormat = extractClaudeBaseArgFlag(baseArgs, "--output-format");
  const wantsJson = outputFormat === "json";

  if (promptArg.trim() === "/compact") {
    const sid = randomUUID();
    const msg = "ACP session context is managed automatically.";
    return {
      rawStdout: wantsJson ? JSON.stringify({ session_id: sid, result: msg }) : msg,
      stderr: "",
      exitCode: 0,
      sessionId: sid,
      finalResult: msg,
    };
  }

  const combinedPrompt = appendSys.trim() ? `${appendSys.trim()}\n\n${promptArg}` : promptArg;
  const childEnv: Record<string, string> = { ...baseEnv };
  delete childEnv.ANTHROPIC_BASE_URL;
  delete childEnv.ANTHROPIC_AUTH_TOKEN;
  delete childEnv.ANTHROPIC_API_KEY;
  const extraPaths = [
    join(homedir(), ".opencode", "bin"),
    join(homedir(), ".npm-global", "bin"),
    join(homedir(), ".local", "bin"),
    join(homedir(), ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ];
  childEnv.PATH = Array.from(new Set([...extraPaths, ...(childEnv.PATH ?? "").split(":").filter(Boolean)])).join(":");

  const rawCmd = buildAcpOneShotCommand(acp, combinedPrompt, cwd, safeSettings().acp);
  const laneRunUser = process.env.HERMES_LANE_RUN_USER?.trim() ?? "";
  const laneRunHome = process.env.HERMES_LANE_HOME?.trim() || (laneRunUser ? `/home/${laneRunUser}` : "");
  const cmd = laneRunUser
    ? [
        "sudo",
        "-u",
        laneRunUser,
        "env",
        `HOME=${laneRunHome}`,
        `PATH=${laneRunHome}/bin:${childEnv.PATH}`,
        ...rawCmd,
      ]
    : rawCmd;

  const proc = Bun.spawn(cmd, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv,
  });

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`ACP ${acp.cli} one-shot timed out after ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
  });

  try {
    const [stdoutText, stderr] = (await Promise.race([
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
      timeoutPromise,
    ])) as [string, string];
    await proc.exited;
    const exitCode = proc.exitCode ?? 1;
    if (exitCode !== 0) {
      return { rawStdout: stdoutText, stderr, exitCode, sessionId: "unknown", finalResult: "" };
    }
    const parsed =
      acp.cli === "agy"
        ? parseAcpPrintJsonOutput(stdoutText)
        : { sessionId: randomUUID(), resultText: stdoutText.trim() };
    return {
      rawStdout: wantsJson
        ? JSON.stringify({ session_id: parsed.sessionId, result: parsed.resultText })
        : parsed.resultText,
      stderr,
      exitCode: 0,
      sessionId: parsed.sessionId,
      finalResult: parsed.resultText,
    };
  } catch (err) {
    try {
      proc.kill("SIGTERM");
    } catch {}
    const killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {}
    }, 5000);
    killTimer.unref?.();
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[${new Date().toLocaleTimeString()}] ${message}`);
    return { rawStdout: "", stderr: message, exitCode: 124, sessionId: "unknown", finalResult: "" };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

async function runClaudeOnce(
  baseArgs: string[],
  model: string,
  api: string,
  baseEnv: Record<string, string>,
  timeoutMs: number = CLAUDE_TIMEOUT_MS,
  cwd: string = process.cwd(),
): Promise<{ rawStdout: string; stderr: string; exitCode: number }> {
  const args = [...baseArgs];
  const route = resolveLaneRoute(model, safeSettings());
  if (route.acp) {
    const acpRes = await runAcpOneShot(route.acp, baseArgs, baseEnv, timeoutMs, cwd);
    return { rawStdout: acpRes.rawStdout, stderr: acpRes.stderr, exitCode: acpRes.exitCode };
  }
  const normalizedModel = route.wireModel.toLowerCase();
  // "glm" is a provider alias buildChildEnv resolves via env, not a model id.
  if (normalizedModel !== "glm") args.push(...modelSpawnArgs(route.wireModel));

  const proc = Bun.spawn(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: buildChildEnv(baseEnv, route.explicit ? model : route.wireModel, api),
  });

  // The timeout timer must be cleared on success — otherwise it keeps the
  // event loop alive (`claude-hermes send` would hang for the full
  // CLAUDE_TIMEOUT_MS after the child has already exited cleanly).
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`Claude session timed out after ${timeoutMs / 1000}s`)),
      timeoutMs
    );
  });

  try {
    const [rawStdout, stderr] = (await Promise.race([
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]),
      timeoutPromise,
    ])) as [string, string];
    await proc.exited;

    return {
      rawStdout,
      stderr,
      exitCode: proc.exitCode ?? 1,
    };
  } catch (err) {
    // Kill the hung process. Use unref() on the SIGKILL fallback so it
    // doesn't itself keep the event loop alive after the function returns.
    try { proc.kill("SIGTERM"); } catch {}
    const killTimer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 5000);
    if (typeof killTimer.unref === "function") killTimer.unref();

    const message = err instanceof Error ? err.message : String(err);
    console.error(`[${new Date().toLocaleTimeString()}] ${message}`);

    return {
      rawStdout: "",
      stderr: message,
      exitCode: 124,
    };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

/**
 * Streaming variant of runClaudeOnce — used when the caller attaches a
 * StatusSink (Discord/Telegram live-status path). Spawns claude with
 * --output-format stream-json --verbose, pipes events through the sink,
 * and returns the same shape runClaudeOnce does plus the sessionId +
 * finalResult already extracted from the stream.
 *
 * rawStdout here is the raw NDJSON (for log files); callers that need a
 * final reply should use finalResult, and callers that need the session
 * id should use sessionId. The JSON.parse() path in execClaude only runs
 * for the buffered (non-streaming) variant.
 */
async function runClaudeOnceStreaming(
  baseArgs: string[],
  model: string,
  api: string,
  baseEnv: Record<string, string>,
  timeoutMs: number,
  sink: StatusSink,
  taskId: string,
  taskLabel: string,
  cwd: string = process.cwd(),
): Promise<{
  rawStdout: string;
  stderr: string;
  exitCode: number;
  sessionId?: string;
  finalResult?: string;
  toolCalls?: TrajectoryToolCall[];
}> {
  const args = [...baseArgs, "--output-format", "stream-json", "--verbose"];
  const route = resolveLaneRoute(model, safeSettings());
  if (route.acp) {
    await sink.open(taskId, taskLabel);
    const acpRes = await runAcpOneShot(route.acp, baseArgs, baseEnv, timeoutMs, cwd);
    try {
      await sink.close({
        ok: acpRes.exitCode === 0,
        finalText: acpRes.finalResult || undefined,
        errorShort: acpRes.exitCode !== 0 ? acpRes.stderr.trim().slice(-200) : undefined,
      });
    } catch {
      /* ignore sink close error */
    }
    return {
      rawStdout: acpRes.rawStdout,
      stderr: acpRes.stderr,
      exitCode: acpRes.exitCode,
      sessionId: acpRes.sessionId !== "unknown" ? acpRes.sessionId : undefined,
      finalResult: acpRes.finalResult,
      toolCalls: [],
    };
  }
  const normalizedModel = route.wireModel.toLowerCase();
  // "glm" is a provider alias buildChildEnv resolves via env, not a model id.
  if (normalizedModel !== "glm") args.push(...modelSpawnArgs(route.wireModel));

  await sink.open(taskId, taskLabel);

  const proc = Bun.spawn(args, {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: buildChildEnv(baseEnv, route.explicit ? model : route.wireModel, api),
  });

  const collector = createToolCollector();

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`Claude session timed out after ${timeoutMs / 1000}s`)),
      timeoutMs,
    );
  });

  const parser = createStreamParser();
  let rawStdout = "";
  let sessionId: string | undefined;
  let finalResult: string | undefined;
  let errorShort: string | undefined;

  async function handleEvents(events: StatusEvent[]): Promise<void> {
    for (const event of events) {
      if (event.kind === "task_start") {
        sessionId = event.sessionId ?? sessionId;
      } else if (event.kind === "task_complete") {
        sessionId = event.sessionId ?? sessionId;
        finalResult = event.result;
      } else if (event.kind === "error") {
        errorShort = event.message;
      }
      // Collect tool-use trajectory OUTSIDE the sink try/catch: a sink throw
      // must never skip collection, since the learning loop relies on this
      // list for SKILL.md bodies.
      collector.handleEvent(event);
      try {
        await sink.update(event);
      } catch {
        // sink failures must never kill the Claude process
      }
    }
  }

  const readStdout = async (): Promise<void> => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = decoder.decode(value, { stream: true });
        rawStdout += chunk;
        await handleEvents(parser.push(chunk));
      }
      const tail = decoder.decode();
      if (tail) {
        rawStdout += tail;
        await handleEvents(parser.push(tail));
      }
      await handleEvents(parser.flush());
    } finally {
      reader.releaseLock();
    }
  };

  try {
    const [, stderr] = (await Promise.race([
      Promise.all([readStdout(), new Response(proc.stderr).text()]),
      timeoutPromise,
    ])) as [void, string];
    await proc.exited;
    const exitCode = proc.exitCode ?? 1;
    const ok = exitCode === 0;
    try {
      const closeResult: { ok: boolean; finalText?: string; errorShort?: string } = { ok };
      if (finalResult !== undefined) closeResult.finalText = finalResult;
      if (!ok && (errorShort ?? stderr)) closeResult.errorShort = errorShort ?? stderr.trim().slice(-200);
      await sink.close(closeResult);
    } catch {
      // close failures must not mask the task result
    }
    const out: {
      rawStdout: string;
      stderr: string;
      exitCode: number;
      sessionId?: string;
      finalResult?: string;
      toolCalls?: TrajectoryToolCall[];
    } = { rawStdout, stderr, exitCode, toolCalls: collector.toolCalls() };
    if (sessionId !== undefined) out.sessionId = sessionId;
    if (finalResult !== undefined) out.finalResult = finalResult;
    return out;
  } catch (err) {
    try { proc.kill("SIGTERM"); } catch {}
    const killTimer = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 5000);
    if (typeof killTimer.unref === "function") killTimer.unref();
    const message = err instanceof Error ? err.message : String(err);
    try {
      await sink.close({ ok: false, errorShort: message });
    } catch {
      // swallow
    }
    return {
      rawStdout: "",
      stderr: message,
      exitCode: 124,
      toolCalls: collector.toolCalls(),
    };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

/**
 * Pull session_id + final reply text from the buffered `--output-format json`
 * response. Newer Claude CLI (≥ late-2025) emits a JSON array of events —
 * like stream-json concatenated — while the legacy CLI and our fake fixture
 * emit a single `{session_id,result}` object. Both shapes are accepted so
 * the daemon doesn't regress on either side.
 */
export function extractSessionAndResult(
  parsed: unknown,
): { sessionId?: string; result?: string } {
  return extractSessionAndResultFromParsed(parsed);
}

function dirScopePrompt(cwd: string = process.cwd()): string {
  return [
    `CRITICAL SECURITY CONSTRAINT: You are scoped to the project directory: ${cwd}`,
    "You MUST NOT read, write, edit, or delete any file outside this directory.",
    "You MUST NOT run bash commands that modify anything outside this directory (no cd /, no /etc, no ~/, no ../.. escapes).",
    "If a request requires accessing files outside the project, refuse and explain why.",
  ].join("\n");
}

/**
 * Anti-hallucination guardrail appended to every run. The daemon answers
 * questions about its own internals (Hermes, Claude Code, configs, code)
 * where confidently-wrong guesses are costly — force verification first.
 */
function verifyBeforeAssertPrompt(): string {
  return [
    "VERIFY BEFORE YOU ASSERT: When asked how this system works — Hermes, Claude Code, this codebase, configs, or whether something needs a restart/setting/file — do NOT answer from memory or from your own injected system prompt. First READ the relevant source or config file, or run a command to check, then answer from what you actually observed.",
    "If you cannot verify a claim, say so explicitly and state your uncertainty rather than guessing. Never present an unverified claim about the system's behaviour as fact.",
  ].join("\n");
}

export async function ensureProjectClaudeMd(): Promise<void> {
  const projectClaudeMd = projectClaudeMdFile();
  const legacyClaudeMd = legacyProjectClaudeMdFile();
  // Preflight-only initialization: never rewrite an existing project CLAUDE.md.
  if (existsSync(projectClaudeMd)) return;

  const promptContent = (await loadPrompts()).trim();
  // We always WRITE the new hermes-named markers. The dual-read regex below
  // accepts the legacy block name so a stale one gets rewritten in place
  // instead of being appended as a second block. The Phase 1D migrator does
  // the same job at daemon startup for files not touched by preflight.
  const managedBlock = [MANAGED_BLOCK_START, promptContent, MANAGED_BLOCK_END].join("\n");

  let content = "";

  if (existsSync(legacyClaudeMd)) {
    try {
      const legacy = await readFile(legacyClaudeMd, "utf8");
      content = legacy.trim();
    } catch (e) {
      console.error(`[${new Date().toLocaleTimeString()}] Failed to read legacy .claude/CLAUDE.md:`, e);
      return;
    }
  }

  const normalized = content.trim();
  const hasManagedBlock =
    (normalized.includes(MANAGED_BLOCK_START) && normalized.includes(MANAGED_BLOCK_END)) ||
    (normalized.includes(LEGACY_MANAGED_BLOCK_START) && normalized.includes(LEGACY_MANAGED_BLOCK_END));
  const managedPattern = new RegExp(
    `(${MANAGED_BLOCK_START}|${LEGACY_MANAGED_BLOCK_START})[\\s\\S]*?(${MANAGED_BLOCK_END}|${LEGACY_MANAGED_BLOCK_END})`,
    "m"
  );

  const merged = hasManagedBlock
    ? `${normalized.replace(managedPattern, managedBlock)}\n`
    : normalized
      ? `${normalized}\n\n${managedBlock}\n`
      : `${managedBlock}\n`;

  try {
    await writeFile(projectClaudeMd, merged, "utf8");
  } catch (e) {
    console.error(`[${new Date().toLocaleTimeString()}] Failed to write project CLAUDE.md:`, e);
  }
}

/**
 * Translate a `SecurityConfig` into the Claude CLI flags that enforce it.
 *
 * Contract:
 *  - `--dangerously-skip-permissions` is auto-emitted for every level whose
 *    intended tool surface can trigger permission prompts (`strict`,
 *    `moderate`, `unrestricted`). Hermes is always headless — heartbeat,
 *    cron jobs, Telegram, Discord — so a prompt means the tool hangs or
 *    fails silently. The only level that runs without bypass is `locked`,
 *    because Read/Grep/Glob never prompt.
 *  - `bypassPermissions: true` is an OR override: it forces bypass on top
 *    of the level-derived default. Useful if someone pins `locked` for its
 *    tool surface but still wants unattended Edit/Write via a narrow
 *    caller-supplied `allowedTools`.
 *  - `allowedTools` / `disallowedTools` are emitted as comma-joined lists
 *    (`Read,Grep,Glob`), not space-joined. Space-joined lists are silently
 *    treated by the CLI as a single tool name and fail closed / open
 *    depending on the flag, which is exactly the kind of silent-failure we
 *    are trying to remove.
 *  - `level` provides the default tool surface for each posture:
 *     locked     → `--allowedTools Read,Grep,Glob`
 *     strict     → `--disallowedTools Bash,WebSearch,WebFetch`
 *     moderate   → no tool constraint (directory scope comes from the
 *                  system prompt the caller already appends)
 *     unrestricted → nothing
 *  - Caller-supplied `allowedTools` / `disallowedTools` arrays are appended
 *    in addition to the level defaults.
 */
export function buildSecurityArgs(security: SecurityConfig): string[] {
  const args: string[] = [];

  const levelNeedsBypass =
    security.level === "strict" ||
    security.level === "moderate" ||
    security.level === "unrestricted";
  if (levelNeedsBypass || security.bypassPermissions) {
    args.push("--dangerously-skip-permissions");
  }

  switch (security.level) {
    case "locked":
      args.push("--allowedTools", "Read,Grep,Glob");
      break;
    case "strict":
      args.push("--disallowedTools", "Bash,WebSearch,WebFetch");
      break;
    case "moderate":
      // Tool surface open; directory scoping comes from the appended system
      // prompt at the caller.
      break;
    case "unrestricted":
      break;
  }

  if (security.allowedTools.length > 0) {
    args.push("--allowedTools", security.allowedTools.join(","));
  }
  if (security.disallowedTools.length > 0) {
    args.push("--disallowedTools", security.disallowedTools.join(","));
  }

  return args;
}

/**
 * Strip the parent Claude Code signalling vars from an env before handing
 * it to a spawned `claude` subprocess.
 *
 * Removes:
 *  - `CLAUDECODE` — the legacy "you are nested under Claude Code" flag.
 *  - `CLAUDE_CODE_*` (all) — entrypoint / exec path / any future IPC var.
 *    Prefix-stripping guards against new vars that a later Claude Code
 *    release might start setting.
 *
 * Preserves everything else, including unrelated `CLAUDE_*` vars (e.g.
 * provider credentials) and `ANTHROPIC_*` tokens — stripping those would
 * break auth.
 */
export function cleanChildEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (k === "CLAUDECODE") continue;
    if (k.startsWith("CLAUDE_CODE_")) continue;
    out[k] = v;
  }
  // Mark this child so `--stop-all` / `--stop` run from inside it can skip
  // our pid. Same class as the /clear bug; see commit 2c9097a. The current
  // process is authoritative — if we're the daemon, our pid is the parent
  // pid the child must protect.
  out.HERMES_PARENT_PID = String(process.pid);
  return out;
}

/** Load and concatenate all prompt files from the prompts/ directory. */
async function loadPrompts(): Promise<string> {
  const selectedPromptFiles = [
    join(PROMPTS_DIR, "RULES.md"),
    join(PROMPTS_DIR, "IDENTITY.md"),
    join(PROMPTS_DIR, "USER.md"),
    join(PROMPTS_DIR, "SOUL.md"),
  ];
  const parts: string[] = [];

  for (const file of selectedPromptFiles) {
    try {
      const content = await Bun.file(file).text();
      if (content.trim()) parts.push(content.trim());
    } catch (e) {
      console.error(`[${new Date().toLocaleTimeString()}] Failed to read prompt file ${file}:`, e);
    }
  }

  return parts.join("\n\n");
}

/**
 * Load the heartbeat prompt template.
 * Project-level override takes precedence: place a file at
 * .claude/hermes/prompts/HEARTBEAT.md to fully replace the built-in template.
 */
export async function loadHeartbeatPromptTemplate(): Promise<string> {
  const projectOverride = join(promptsDir(), "HEARTBEAT.md");
  for (const file of [projectOverride, HEARTBEAT_PROMPT_FILE]) {
    try {
      const content = await Bun.file(file).text();
      if (content.trim()) return content.trim();
    } catch (e) {
      if (!isNotFoundError(e)) {
        console.warn(`[${new Date().toLocaleTimeString()}] Failed to read heartbeat prompt file ${file}:`, e);
      }
    }
  }
  return "";
}

/** Run /compact on the current session to reduce context size. */
export async function runCompact(
  sessionId: string,
  model: string,
  api: string,
  baseEnv: Record<string, string>,
  securityArgs: string[],
  timeoutMs: number
): Promise<boolean> {
  const compactArgs = [
    ...claudeArgv(),
    "-p", "/compact",
    "--output-format", "text",
    "--resume", sessionId,
    ...securityArgs,
  ];
  console.log(`[${new Date().toLocaleTimeString()}] Running /compact on session ${sessionId.slice(0, 8)}...`);
  const result = await runClaudeOnce(compactArgs, model, api, baseEnv, timeoutMs);
  const success = result.exitCode === 0;
  console.log(`[${new Date().toLocaleTimeString()}] Compact ${success ? "succeeded" : `failed (exit ${result.exitCode})`}`);
  return success;
}

/**
 * High-level compact: resolves session + settings internally.
 * Returns { success, message }.
 *
 * If `opts.sink` is provided, the sink's open/close lifecycle is driven
 * around the underlying runCompact call so Discord/Telegram users can see
 * live status. Sink calls are best-effort and never fail compact.
 */
export async function compactCurrentSession(
  opts?: { sink?: StatusSink },
): Promise<{ success: boolean; message: string }> {
  const existing = await getSession();
  if (!existing) return { success: false, message: "No active session to compact." };

  const sink = opts?.sink;
  if (sink) {
    try {
      await sink.open("compact", "Context compaction");
    } catch {
      // sink failures must never break compact
    }
  }

  const settings = getSettings();
  const securityArgs = buildSecurityArgs(settings.security);
  const baseEnv = cleanChildEnv(process.env);
  const timeoutMs = (settings as any).sessionTimeoutMs || CLAUDE_TIMEOUT_MS;

  const ok = await runCompact(
    existing.sessionId,
    settings.model,
    settings.api,
    baseEnv,
    securityArgs,
    timeoutMs
  );

  const message = ok
    ? `✅ Session compact complete (${existing.sessionId.slice(0, 8)})`
    : `❌ Compact failed (${existing.sessionId.slice(0, 8)})`;

  if (sink) {
    try {
      if (ok) {
        await sink.close({ ok: true });
      } else {
        await sink.close({ ok: false, errorShort: message });
      }
    } catch {
      // sink failures must never break compact
    }
  }

  return ok
    ? { success: true, message }
    : { success: false, message };
}

/** Discord routing context for the broker lane: the real channel/thread to
 * reply into (chat_id) and the real message snowflake (gateway-resume de-dup key). */
export interface DiscordRunContext {
  discordAuthenticated?: boolean;
  replyReferenceId?: string;
  channelId: string;
  messageId: string;
  userId?: string;
  user?: string;
  /**
   * The user's UNDECORATED message text. Stored as inbox meta.raw so the
   * prompt-relay can type the bare answer into a wedged pane — relaying the
   * decorated prompt content typed `[Discord from …]\nMessage: y` into the TUI
   * as literal keystrokes (#69).
   */
  rawText?: string;
}

async function execClaude(
  name: string,
  prompt: string,
  threadId?: string,
  sink?: StatusSink,
  source: ThreadSource = "cli",
  cwd: string = process.cwd(),
  discordCtx?: DiscordRunContext,
): Promise<RunResult> {
  // ---- BROKER LANE (subscription-billed). Default-off; metered path below is
  // the instant-rollback else-branch. Gated on the flag + Discord source + an
  // injected BrokerIpc handle (null on the metered-only daemon). ----
  const brokerSettings = getSettings();
  const ipc = getBrokerIpc();
  if (brokerSettings.discord?.useBrokerSessions && source === "discord" && ipc) {
    const sessionKey = threadId ? threadKey(source, threadId) : workspaceKey(cwd);
    // threadId carries the Discord channelId at the discord.ts:599 call site
    // (resolveChannelCwd keys on it). discordMsgId de-dups gateway-resume
    // re-delivery. We append a random UUID so two distinct user messages in the
    // SAME millisecond (or two channels sharing one cwd) never collide onto one
    // UNIQUE key (which would silently drop the second message — the §4 loss
    // failure). TODO Phase-1.1: thread the real Discord message.id through
    // runUserMessage so re-delivery dedups on the true snowflake (and a gateway
    // resume of the SAME message becomes the intended no-op).
    // Prefer the REAL Discord ids threaded from handleMessageCreate: channelId is
    // where the reply must go (chat_id), messageId is the snowflake we de-dup
    // gateway-resume re-delivery on (a resume of the SAME message is now the
    // intended no-op). Fall back to the synthetic form only when no discordCtx
    // was passed, so non-message callers keep working.
    const chatId = discordCtx?.channelId ?? threadId ?? cwd;
    const discordMsgId = discordCtx?.messageId ?? `${sessionKey}:${Date.now()}:${randomUUID()}`;
    const meta = {
      chat_id: chatId,
      message_id: discordMsgId,
      user: discordCtx?.user ?? name,
      user_id: discordCtx?.userId ?? "",
      ts: new Date().toISOString(),
      thread_id: threadId,
      cwd,
      // #69: undecorated user text for the prompt-relay (see DiscordRunContext).
      raw: discordCtx?.rawText,
      source: "discord" as const,
      discordAuthenticated: discordCtx?.discordAuthenticated === true,
      replyReferenceId: discordCtx?.replyReferenceId,
    };
    try {
      // Persist BEFORE dispatch (UNIQUE de-dup), ensure the lane, push, then
      // await DELIVERED ack. The lane releases on delivered+acked; replies flush
      // async via shim->broker->sendMessage (broker owns egress). Skip the await
      // on a dedup (inserted:false) — there's no fresh push, so no ack to wait
      // for; the original turn is already in flight or answered.
      const rec = await ipc.sendInbound(sessionKey, prompt, meta);
      if (rec.inserted) {
        await ipc.awaitDelivered(sessionKey, discordMsgId);
      }
    } catch (e) {
      // Per-session isolation + log-and-keep-serving: never throw out of the lane.
      // #63: an awaitDelivered timeout is an EXPECTED outcome (shim not up yet →
      // the saved-ack fallback below fires) — log it as ONE line, not the raw Bun
      // source-context dump that reads like a broker crash in daemon.log.
      const msg = e instanceof Error ? e.message : String(e);
      if (/awaitDelivered timeout/.test(msg)) {
        // 2026-08-23 (#browser-pool): a cold-spawned lane can freeze at Claude
        // Code's "Is this a project you trust?" menu. With no TTY nobody presses a
        // key, so the shim never says hello and THIS timeout is the only signal the
        // whole system emits — the reply-SLA sweep can't see it (needs a live lane
        // with an owed row; this row is still `pending`) and the connect-timeout
        // watchdogs just respawn into the same dialog. Ask the broker to capture the
        // pane and post the prompt as buttons; when it does, stay quiet here — the
        // operator already has a clickable message and a second "Message saved" line
        // on top of it only adds noise. Best-effort: any failure keeps the saved-ack.
        let surfaced = false;
        try {
          surfaced = ipc.surfacePrompt(sessionKey);
        } catch {
          surfaced = false;
        }
        console.error(
          `[${new Date().toLocaleTimeString()}] ${msg} — ${surfaced ? "lane is at an interactive prompt; surfaced it as buttons" : "falling back to saved-ack"}`,
        );
        if (surfaced) return { stdout: "", stderr: "", exitCode: 0 };
      } else {
        console.error(`[${new Date().toLocaleTimeString()}] broker lane error for ${sessionKey}:`, e);
      }
      // Return a non-empty stdout so discord.ts bypasses the ack-only sentinel guard
      // and sends the feedback message to the user (typing-then-silence otherwise).
      return {
        stdout: "⚠️ Message saved — will answer when the session recovers.",
        stderr: "",
        exitCode: 0,
      };
    }
    // Ack-only sentinel: broker owns egress, so discord.ts must NOT also send
    // (companion guard at discord.ts:611 skips sendMessage on empty stdout).
    return { stdout: "", stderr: "", exitCode: 0 };
  }
  // ---- existing metered path UNCHANGED below (Bun.spawn `claude -p --resume`) ----

  const logs = logsDir();
  await mkdir(logs, { recursive: true });

  const existing = threadId
    ? await getThreadSession(source, threadId)
    : await getSession(cwd);
  const isNew = !existing;
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const logFile = join(logs, `${name}-${timestamp}.log`);

  const settings = getSettings();
  const { security, model, api, fallback, agentic } = settings;

  // Determine which model to use based on agentic routing
  let primaryConfig: ModelConfig;
  let taskType = "unknown";
  let routingReasoning = "";

  if (agentic.enabled) {
    const routing = selectModel(prompt, agentic.modes, agentic.defaultMode);
    primaryConfig = { model: routing.model, api };
    taskType = routing.taskType;
    routingReasoning = routing.reasoning;
    console.log(
      `[${new Date().toLocaleTimeString()}] Agentic routing: ${routing.taskType} → ${routing.model} (${routing.reasoning})`
    );
  } else {
    primaryConfig = { model, api };
  }

  const requestedPrimary = primaryConfig.model;
  const requestedFallback = fallback?.model ?? "";
  const fallbackConfig: ModelConfig = {
    model: requestedFallback,
    api: fallback?.api ?? "",
  };
  const securityArgs = buildSecurityArgs(security);
  const timeoutMs = (settings as any).sessionTimeoutMs || CLAUDE_TIMEOUT_MS;

  console.log(
    `[${new Date().toLocaleTimeString()}] Running: ${name} (${isNew ? "new session" : `resume ${existing.sessionId.slice(0, 8)}`}, security: ${security.level})`
  );

  // New session: use json output to capture Claude's session_id
  // Resumed session: use text output with --resume
  // With sink: streaming path (stream-json --verbose) added inside runClaudeOnceStreaming.
  const outputFormat = isNew ? "json" : "text";
  const args = sink
    ? [...claudeArgv(), "-p", prompt, ...securityArgs]
    : [...claudeArgv(), "-p", prompt, "--output-format", outputFormat, ...securityArgs];

  if (!isNew) {
    args.push("--resume", existing.sessionId);
  }

  // Thinking effort (e.g. "xhigh") — applies to both new and resumed runs.
  if (settings.effort) args.push("--effort", settings.effort);

  // Build the appended system prompt: prompt files + directory scoping
  // This is passed on EVERY invocation (not just new sessions) because
  // --append-system-prompt does not persist across --resume.
  const promptContent = await loadPrompts();
  const appendParts: string[] = [
    "You are running inside Claude Hermes.",
  ];
  if (promptContent) appendParts.push(promptContent);

  // Load the project's CLAUDE.md if it exists
  const projectClaudeMd = projectClaudeMdFile();
  if (existsSync(projectClaudeMd)) {
    try {
      const claudeMd = await Bun.file(projectClaudeMd).text();
      if (claudeMd.trim()) appendParts.push(claudeMd.trim());
    } catch (e) {
      console.error(`[${new Date().toLocaleTimeString()}] Failed to read project CLAUDE.md:`, e);
    }
  }

  // Runtime memory layer: pulls <project-root>/memory/MEMORY.md, any
  // workspace-scoped channel files, all Letta-style memory blocks, a
  // deterministic digest from `state.db`, and a hint about the
  // agent-memory scratchpad through the cache-stable composer. The
  // composer strips volatile timestamp markers from MEMORY.md, while the
  // SQLite digest omits timestamps entirely and uses recency only for
  // selection/order, so stable persisted state yields a stable prompt.
  try {
    let blocks: Awaited<ReturnType<typeof readAllBlocks>> = [];
    let runtimeDigest = "";
    try {
      blocks = await readAllBlocks(cwd);
    } catch {
      // Block read failures are non-fatal: compose without them rather than
      // dropping the whole runtime memory layer.
    }
    try {
      const db = await getSharedDb(cwd);
      runtimeDigest = buildRuntimeMemoryDigest(db);
    } catch {
      // DB digest failures are also non-fatal; file-backed memory still loads.
    }
    const runtimeMemory = await composeSystemPrompt({
      memoryScope: "workspace",
      cwd,
      blocks,
      runtimeDigest,
      includeAgentMemoryHint: true,
    });
    if (runtimeMemory.trim()) appendParts.push(runtimeMemory);
  } catch (e) {
    console.error(`[${new Date().toLocaleTimeString()}] Failed to compose runtime memory layer:`, e);
  }

  appendParts.push(verifyBeforeAssertPrompt());
  if (security.level !== "unrestricted") appendParts.push(dirScopePrompt(cwd));
  if (appendParts.length > 0) {
    args.push("--append-system-prompt", appendParts.join("\n\n"));
  }

  // Strip parent Claude Code signalling vars so the child boots like a
  // fresh terminal invocation (see cleanChildEnv for the full rationale).
  const baseEnv = cleanChildEnv(process.env);

  let exec: {
    rawStdout: string;
    stderr: string;
    exitCode: number;
    sessionId?: string;
    finalResult?: string;
    toolCalls?: TrajectoryToolCall[];
  } = sink
    ? await runClaudeOnceStreaming(
        args,
        primaryConfig.model,
        primaryConfig.api,
        baseEnv,
        timeoutMs,
        sink,
        name,
        name,
        cwd,
      )
    : await runClaudeOnce(args, primaryConfig.model, primaryConfig.api, baseEnv, timeoutMs, cwd);
  const primaryRateLimit = extractRateLimitMessage(exec.rawStdout, exec.stderr);
  let usedFallback = false;

  if (primaryRateLimit && hasModelConfig(fallbackConfig) && !sameModelConfig(primaryConfig, fallbackConfig)) {
    console.warn(
      `[${new Date().toLocaleTimeString()}] Claude limit reached; retrying with fallback${fallbackConfig.model ? ` (${fallbackConfig.model})` : ""}...`
    );
    exec = sink
      ? await runClaudeOnceStreaming(
          args,
          fallbackConfig.model,
          fallbackConfig.api,
          baseEnv,
          timeoutMs,
          sink,
          name,
          name,
          cwd,
        )
      : await runClaudeOnce(args, fallbackConfig.model, fallbackConfig.api, baseEnv, timeoutMs, cwd);
    usedFallback = true;
  }

  const rawStdout = exec.rawStdout;
  const stderr = exec.stderr;
  const exitCode = exec.exitCode;
  const extractedFromRaw = sink ? extractSessionAndResultFromText(rawStdout) : {};
  let stdout = rawStdout;
  let sessionId = existing?.sessionId ?? "unknown";
  const rateLimitMessage = extractRateLimitMessage(rawStdout, stderr);

  if (rateLimitMessage) {
    stdout = rateLimitMessage;
  }

  // For new sessions, extract session_id + result text. Streaming has these
  // already on `exec`; buffered mode requires a JSON.parse of the JSON envelope.
  if (!rateLimitMessage && isNew && exitCode === 0) {
    if (sink) {
      const streamedSessionId = exec.sessionId ?? extractedFromRaw.sessionId;
      const streamedResult = exec.finalResult ?? extractedFromRaw.result;
      if (streamedSessionId) {
        sessionId = streamedSessionId;
        stdout = streamedResult ?? "";
        if (threadId) {
          await createThreadSession(source, threadId, sessionId);
          console.log(`[${new Date().toLocaleTimeString()}] Thread session created: ${sessionId} (thread ${threadId.slice(0, 8)})`);
        } else {
          await createSession(sessionId, cwd);
          console.log(`[${new Date().toLocaleTimeString()}] Session created: ${sessionId}`);
        }
      } else if (streamedResult !== undefined) {
        stdout = streamedResult;
      }
    } else {
      try {
        const parsed = JSON.parse(rawStdout);
        const extracted = extractSessionAndResult(parsed);
        if (!extracted.sessionId) {
          throw new Error("no session_id in claude --output-format json response");
        }
        sessionId = extracted.sessionId;
        stdout = extracted.result ?? "";
        if (threadId) {
          await createThreadSession(source, threadId, sessionId);
          console.log(`[${new Date().toLocaleTimeString()}] Thread session created: ${sessionId} (thread ${threadId.slice(0, 8)})`);
        } else {
          await createSession(sessionId, cwd);
          console.log(`[${new Date().toLocaleTimeString()}] Session created: ${sessionId}`);
        }
      } catch (e) {
        console.error(`[${new Date().toLocaleTimeString()}] Failed to parse session from Claude output:`, e);
      }
    }
  } else if (!rateLimitMessage && !isNew && exitCode === 0 && sink) {
    // Resumed sessions in streaming mode: stdout is the assistant's final text,
    // not the NDJSON.
    const streamedResult = exec.finalResult ?? extractedFromRaw.result;
    if (streamedResult !== undefined) stdout = streamedResult;
  }

  const result: RunResult = {
    stdout,
    stderr,
    exitCode,
  };

  // Persist user + assistant turn into the SQLite messages store. Best-effort;
  // failures here never propagate. Only persist when we have a usable Claude
  // session id and the run actually succeeded — failed turns shouldn't pollute
  // the FTS index with empty assistant rows.
  //
  // Keys MUST match the router's canonical session-key contract
  // (`src/router/session-key.ts`) so router-driven lookups and persisted rows
  // join correctly: `thread:<source>:<thread>` for per-thread runs,
  // `workspace:<hash>` for the workspace lane. Pre-fix, the runner wrote
  // shadow rows under `<source>:<thread>` / bare `sessionId`, which never
  // joined to the live session-manager rows.
  if (exitCode === 0 && !rateLimitMessage && sessionId && sessionId !== "unknown") {
    const persistKey = threadId ? threadKey(source, threadId) : workspaceKey(cwd);
    const persistScope = threadId ? "per-thread" : "workspace";
    const persistSource = threadId ? source : "cli";
    await persistTurn({
      cwd,
      key: persistKey,
      source: persistSource,
      scope: persistScope,
      workspace: cwd,
      thread: threadId,
      claudeSessionId: sessionId,
      userPrompt: prompt,
      assistantReply: stdout,
    });

    if (settings.learning?.captureCandidateSkills) {
      void (async () => {
        try {
          await captureCandidateSkill(
            { prompt, reply: stdout, tools: exec.toolCalls ?? [], cwd },
            { captureCandidateSkills: true },
          );
        } catch {
          // captureCandidateSkill is no-throw by contract; this catch is a
          // belt-and-suspenders so an unexpected throw can never tank the run.
        }
      })();
    }
  }

  const includeBodies = settings.logging?.includeBodies === true;
  const headerLines = [
    `# ${name}`,
    `Date: ${new Date().toISOString()}`,
    `Session: ${sessionId} (${isNew ? "new" : "resumed"})`,
    `Model config: ${usedFallback ? "fallback" : "primary"}`,
    ...(settings.modelMapping ? [
      `Requested model: ${usedFallback ? requestedFallback : requestedPrimary}`,
      `Backend model: ${resolveLaneRoute(usedFallback ? fallbackConfig.model : primaryConfig.model, settings).wireModel}`,
    ] : []),
    ...(agentic.enabled ? [`Task type: ${taskType}`, `Routing: ${routingReasoning}`] : []),
    `Exit code: ${result.exitCode}`,
    `Prompt bytes: ${Buffer.byteLength(prompt, "utf8")}`,
    `Stdout bytes: ${Buffer.byteLength(stdout, "utf8")}`,
    `Stderr bytes: ${Buffer.byteLength(stderr, "utf8")}`,
  ];
  const bodyLines = includeBodies
    ? [
        `Prompt: ${prompt}`,
        "",
        "## Output",
        stdout,
        ...(stderr ? ["## Stderr", stderr] : []),
      ]
    : [
        "",
        "(bodies redacted; set logging.includeBodies=true in settings.json to capture prompt/stdout/stderr)",
      ];
  const output = [...headerLines, ...bodyLines].join("\n");

  await Bun.write(logFile, output);
  console.log(`[${new Date().toLocaleTimeString()}] Done: ${name} → ${logFile}`);

  // --- Auto-compact on timeout (exit 124) ---
  if (COMPACT_TIMEOUT_ENABLED && exitCode === 124 && !isNew && existing) {
    emitCompactEvent({ type: "auto-compact-start" });
    const compactOk = await runCompact(
      existing.sessionId,
      primaryConfig.model,
      primaryConfig.api,
      baseEnv,
      securityArgs,
      timeoutMs
    );
    emitCompactEvent({ type: "auto-compact-done", success: compactOk });

    if (compactOk) {
      console.log(`[${new Date().toLocaleTimeString()}] Retrying ${name} after compact...`);
      const retryExec = await runClaudeOnce(args, primaryConfig.model, primaryConfig.api, baseEnv, timeoutMs);
      const retryResult: RunResult = {
        stdout: retryExec.rawStdout,
        stderr: retryExec.stderr,
        exitCode: retryExec.exitCode,
      };
      emitCompactEvent({
        type: "auto-compact-retry",
        success: retryExec.exitCode === 0,
        stdout: retryResult.stdout,
        stderr: retryResult.stderr,
        exitCode: retryResult.exitCode,
      });

      if (retryExec.exitCode === 0) {
        const count = threadId ? await incrementThreadTurn(source, threadId) : await incrementTurn(cwd);
        console.log(`[${new Date().toLocaleTimeString()}] Turn count: ${count} (after compact + retry)`);
      }
      return retryResult;
    } else if (name === "heartbeat" && !threadId) {
      // Degenerate heartbeat session (#64): the resumed transcript is so
      // bloated it times out (exit 124) AND /compact can't load it to shrink
      // it either. Resuming the same session next tick just repeats the
      // timeout→compact-fail loop forever, burning ~10min/hour delivering
      // nothing. Clear the persisted per-cwd heartbeat session so the NEXT
      // heartbeat mints a FRESH one (isNew) instead of resuming the bloated
      // transcript. Safe because the heartbeat re-injects its entire memory
      // layer (MEMORY.md, memory blocks, SQLite digest, CLAUDE.md) via
      // --append-system-prompt on every run, so it does not depend on the
      // resumed transcript for context — a rare false-positive clear costs
      // nothing. Scoped to the heartbeat: normal/thread/job runs carry real
      // user conversation state and keep their session across a transient
      // double-failure.
      console.log(`[${new Date().toLocaleTimeString()}] Heartbeat session degenerate (timeout + compact-fail) — clearing session so the next heartbeat starts fresh.`);
      await resetSession(cwd);
    }
  }

  // Stale-session self-heal (2026-08-19 alert flood). The `sessions` row and the
  // transcript file have independent lifetimes — session ids do not sync across
  // machines, and Claude Code prunes old transcripts (`cleanupPeriodDays`) — so a
  // row can outlive its transcript and `--resume` then exits 1 with
  // `No conversation found with session ID: <id>` on EVERY interval, forever.
  // Clear the row on claude's own verdict (not on a guess about where it keeps
  // transcripts) so the next run cold-starts and the failure ends after one alert.
  if (exitCode !== 0 && !isNew && /No conversation found with session ID/.test(result.stderr)) {
    console.log(
      `[${new Date().toLocaleTimeString()}] ${name}: claude could not load the resumed session — clearing it so the next run starts fresh.`
    );
    if (threadId) await removeThreadSession(source, threadId);
    else await resetSession(cwd);
  }

  // --- Turn tracking & compact warning ---
  if (exitCode === 0 && !isNew) {
    const turnCount = threadId ? await incrementThreadTurn(source, threadId) : await incrementTurn(cwd);
    console.log(`[${new Date().toLocaleTimeString()}] Turn count: ${turnCount}${threadId ? ` (thread ${threadId.slice(0, 8)})` : ""}`);

    if (turnCount >= COMPACT_WARN_THRESHOLD && existing && !existing.compactWarned) {
      if (threadId) {
        await markThreadCompactWarned(source, threadId);
      } else {
        await markCompactWarned(cwd);
      }
      emitCompactEvent({ type: "warn", turnCount });
    }
  }

  return result;
}

export async function run(
  name: string,
  prompt: string,
  threadId?: string,
  sink?: StatusSink,
  source: ThreadSource = "cli",
  cwd: string = process.cwd(),
  discordCtx?: DiscordRunContext,
): Promise<RunResult> {
  // Serial-lane key must match the lane the work actually runs on. On the broker
  // path, a Discord message with no threadId maps to workspaceKey(cwd) — a
  // distinct lane per cwd — so it must NOT share the single global queue with
  // every other cwd's channel (one cwd's slow/wedged turn would head-of-line-
  // block another cwd, breaking per-session isolation). Derive a synthetic
  // queue threadId from the broker sessionKey in that case. execClaude still
  // receives the real (undefined) threadId so its own sessionKey math is intact.
  let queueThreadId = threadId;
  if (!threadId && source === "discord") {
    const settings = getSettings();
    if (settings.discord?.useBrokerSessions && getBrokerIpc()) {
      queueThreadId = `broker:${workspaceKey(cwd)}`;
    }
  }
  return enqueue(() => execClaude(name, prompt, threadId, sink, source, cwd, discordCtx), queueThreadId, source);
}

function prefixUserMessageWithClock(prompt: string): string {
  try {
    const settings = getSettings();
    const prefix = buildClockPromptPrefix(new Date(), settings.timezoneOffsetMinutes);
    return `${prefix}\n${prompt}`;
  } catch {
    const prefix = buildClockPromptPrefix(new Date(), 0);
    return `${prefix}\n${prompt}`;
  }
}

export async function runUserMessage(
  name: string,
  prompt: string,
  threadId?: string,
  sink?: StatusSink,
  source: ThreadSource = "cli",
  cwd: string = process.cwd(),
  discordCtx?: DiscordRunContext,
): Promise<RunResult> {
  return run(name, prefixUserMessageWithClock(prompt), threadId, sink, source, cwd, discordCtx);
}

/**
 * Bootstrap the session: fires Claude with the system prompt so the
 * session is created immediately. No-op if a session already exists.
 */
export async function bootstrap(): Promise<void> {
  const existing = await getSession();
  if (existing) return;

  console.log(`[${new Date().toLocaleTimeString()}] Bootstrapping new session...`);
  await execClaude("bootstrap", "Wakeup, my friend!");
  console.log(`[${new Date().toLocaleTimeString()}] Bootstrap complete — session is live.`);
}
