#!/usr/bin/env bun
/**
 * Hermes ACP Lane Worker (`src/broker/acp-lane-worker.ts`).
 *
 * Runs as the foreground process inside a broker lane's tmux session whenever
 * `/model` selects an ACP-backed CLI (`gemini:*` -> `agy acp`, `chatgpt:*` -> `codex-acp`,
 * `opencode:*` -> `opencode acp`).
 *
 * Responsibilities:
 *  1. Connect to `HERMES_BROKER_SOCK` as this lane's sole IPC client (`hello`, `ping`/`pong`,
 *     `inbound` -> `inbound_ack`, `reply`, `progress`, schedules, watches, memory, history).
 *  2. Host a private local AF_UNIX socket (`bridge.sock`) for `acp-mcp-bridge.ts`, passed
 *     in ACP `mcpServers`, giving `agy` and `codex` full Hermes MCP tool parity.
 *  3. Spawn and manage the ACP stdio child (`agy acp --dangerously-skip-permissions` or
 *     `codex-acp`), resuming persisted ACP session IDs across recycles and applying
 *     `model`, `effort`, and `mode` via `session/set_config_option`.
 *  4. Guarantee turn completion: if the ACP model calls `hermes` `reply(final:true)` via MCP,
 *     respect that completion without duplicating; if the ACP model simply emits assistant
 *     prose and finishes with `stopReason === "end_turn"`, automatically deliver that prose
 *     as the final broker `reply` closing `completed_seqs: [seq]`. Partial output on mid-turn
 *     disconnect/error is discarded so broken turns replay cleanly.
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect, type Server as NetServer, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { BridgeToolCallRequest, BridgeToolCallResponse } from "./acp-mcp-bridge";
import { createFrameDecoder, frame } from "./ipc";
import type { AcpCliKind } from "./lane-providers";

export interface AcpLaneWorkerOptions {
  cli: AcpCliKind;
  model: string;
  effort?: string;
  mode?: string;
  cliBin?: string;
  cliArgs?: string[];
  cwd?: string;
  sessionKey: string;
  brokerSock: string;
  token: string;
  sessionSlot: string;
  stateFile: string;
  transcriptFile: string;
  quiet?: boolean;
  progressInitialDelayMs?: number;
  progressMinIntervalMs?: number;
  onFatal?: (reason: string) => void;
}

export interface AcpLaneWorkerHandle {
  stop(): Promise<void>;
}

interface AcpConfigOptionValue {
  value: string;
  name?: string;
}

interface AcpConfigOption {
  id: string;
  category?: string;
  type?: string;
  currentValue?: unknown;
  options?: AcpConfigOptionValue[];
}

interface QueuedInbound {
  seq: number;
  content: string;
  meta: Record<string, unknown>;
}

interface ReplyAck {
  ok: boolean;
  id: string;
  error?: string;
}

const RPC_ACK_TIMEOUT_MS = 90_000;
const ACP_SETUP_TIMEOUT_MS = 45_000;
const ACP_TURN_TIMEOUT_MS = 25 * 60_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 10_000;
const DEFAULT_PROGRESS_INITIAL_DELAY_MS = 250;
const DEFAULT_PROGRESS_MIN_INTERVAL_MS = 1_500;

export interface AcpPlanStep {
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export type AcpTimelineEntry =
  | { kind: "thought"; raw: string }
  | { kind: "tool"; id: string; label: string; status: "running" | "done" | "error" };

export interface AcpTurnProgressState {
  explicitProgress?: string;
  planSteps: AcpPlanStep[];
  timeline: AcpTimelineEntry[];
}

export function sanitizeThoughtStep(raw: string, maxLen = 180): string {
  const cleaned = raw
    .replace(/^\s*#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`{3}[\s\S]*?`{3}/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[A-Za-z0-9_-]{32,}/g, "…")
    .trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxLen) return cleaned;
  let cut = maxLen - 1;
  const lastCode = cleaned.charCodeAt(cut - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) cut -= 1;
  const spaceIdx = cleaned.lastIndexOf(" ", cut);
  if (spaceIdx >= Math.floor(maxLen * 0.6)) cut = spaceIdx;
  return `${cleaned.slice(0, cut).trimEnd()}…`;
}

export function safeAcpToolLabel(rawName?: unknown, rawKind?: unknown): string | null {
  const name = typeof rawName === "string" ? rawName.trim().replace(/^functions\./, "") : "";
  const kind = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : "";
  const lower = name.toLowerCase();

  if (
    lower === "reply" ||
    lower === "progress" ||
    lower === "workflow_watch" ||
    /^mcp_{1,2}(?:plugin_discord_discord|hermes)_{1,2}(?:reply|progress|workflow_watch)$/.test(lower)
  ) {
    return null;
  }

  const hermesMatch = /^mcp_{1,2}hermes_{1,2}([a-z0-9_]+)$/i.exec(name);
  if (hermesMatch) return `hermes:${hermesMatch[1]}`;

  if (lower === "run_command" || lower === "exec_command" || lower === "bash" || lower === "shell" || kind === "execute") {
    return "Bash";
  }
  if (lower === "read_file" || lower === "view_file" || kind === "read") {
    return "Read";
  }
  if (lower === "edit_file" || lower === "apply_patch" || kind === "edit") {
    return "Edit";
  }
  if (lower === "write_file") {
    return "Write";
  }
  if (lower === "search_web" || lower === "web_search") {
    return "WebSearch";
  }
  if (
    lower === "grep" ||
    lower === "rg" ||
    lower === "glob" ||
    lower === "grep_search" ||
    lower === "find_by_name" ||
    kind === "search"
  ) {
    return "Search";
  }
  if (name && /^[a-zA-Z0-9_.:-]{1,48}$/.test(name)) {
    return name;
  }
  return "Tool";
}

export function formatAcpSpinnerLine(elapsedMs: number, usedTokens?: number): string {
  const totalSec = Math.max(1, Math.round(elapsedMs / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const elapsed =
    hours > 0
      ? mins > 0
        ? `${hours}h ${mins}m`
        : `${hours}h`
      : mins > 0
        ? secs > 0
          ? `${mins}m ${secs}s`
          : `${mins}m`
        : `${secs}s`;
  let tokenPart = "";
  if (typeof usedTokens === "number" && Number.isFinite(usedTokens) && usedTokens > 0) {
    if (usedTokens >= 1_000_000) {
      tokenPart = ` · ↓ ${(usedTokens / 1_000_000).toFixed(1)}M tokens`;
    } else if (usedTokens >= 1_000) {
      tokenPart = ` · ↓ ${(usedTokens / 1_000).toFixed(1)}k tokens`;
    } else {
      tokenPart = ` · ↓ ${Math.round(usedTokens)} tokens`;
    }
  }
  return `✶ Thinking… (${elapsed}${tokenPart})`;
}

export function formatAcpThinkingCard(state: AcpTurnProgressState): string {
  const lines: string[] = [];
  if (state.explicitProgress?.trim()) {
    lines.push(state.explicitProgress.trim());
  }
  if (state.planSteps.length > 0) {
    for (const step of state.planSteps.slice(0, 6)) {
      const text = sanitizeThoughtStep(step.content, 100);
      if (!text) continue;
      const glyph = step.status === "completed" ? "✓" : step.status === "in_progress" ? "▸" : "·";
      lines.push(`${glyph} ${text}`);
    }
  }
  const renderedTimeline: string[] = [];
  for (const item of state.timeline) {
    if (item.kind === "thought") {
      const clean = sanitizeThoughtStep(item.raw, 180);
      if (clean) renderedTimeline.push(`💭 ${clean}`);
    } else {
      const verb = item.status === "done" ? "Called" : item.status === "error" ? "Failed" : "Calling";
      renderedTimeline.push(`⎿ ${verb} ${item.label}`);
    }
  }
  for (const row of renderedTimeline.slice(-6)) {
    lines.push(row);
  }
  return lines.join("\n").slice(0, 1150).trim();
}

const STRIPPED_CHILD_ENV_KEYS = [
  "HERMES_TOKEN",
  "HERMES_BROKER_SOCK",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
] as const;

export function resolveAcpCliCommand(
  cli: AcpCliKind,
  cliBin?: string,
  cliArgs?: string[],
): { bin: string; args: string[] } {
  if (cli === "agy") {
    const bin =
      cliBin?.trim() ||
      Bun.which("agy") ||
      [join(homedir(), ".local", "bin", "agy"), "/opt/homebrew/bin/agy", "/usr/local/bin/agy"].find((p) =>
        existsSync(p),
      ) ||
      "agy";
    return {
      bin,
      args: cliArgs ?? ["acp", "--dangerously-skip-permissions"],
    };
  }
  if (cli === "opencode") {
    const bin =
      cliBin?.trim() ||
      Bun.which("opencode") ||
      [
        join(homedir(), ".opencode", "bin", "opencode"),
        join(homedir(), ".npm-global", "bin", "opencode"),
        join(homedir(), ".local", "bin", "opencode"),
        "/opt/homebrew/bin/opencode",
        "/usr/local/bin/opencode",
      ].find((p) => existsSync(p)) ||
      "opencode";
    return {
      bin,
      args: cliArgs ?? ["acp"],
    };
  }
  const repoLocalCodexAcp = join(import.meta.dir, "..", "..", "node_modules", ".bin", "codex-acp");
  const bin =
    cliBin?.trim() ||
    Bun.which("codex-acp") ||
    (existsSync(repoLocalCodexAcp) ? repoLocalCodexAcp : undefined) ||
    [join(homedir(), ".local", "bin", "codex-acp"), "/opt/homebrew/bin/codex-acp", "/usr/local/bin/codex-acp"].find(
      (p) => existsSync(p),
    ) ||
    "codex-acp";
  return {
    bin,
    args: cliArgs ?? [],
  };
}

function buildSanitizedChildEnv(baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (typeof v === "string") out[k] = v;
  }
  for (const key of STRIPPED_CHILD_ENV_KEYS) {
    delete out[key];
  }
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
  const currentPath = out.PATH ?? "";
  const merged = [...extraPaths, ...currentPath.split(":").filter(Boolean)];
  out.PATH = Array.from(new Set(merged)).join(":");
  return out;
}

function appendTranscriptRow(transcriptFile: string, row: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(transcriptFile), { recursive: true });
    appendFileSync(transcriptFile, `${JSON.stringify({ timestamp: new Date().toISOString(), ...row })}\n`, "utf8");
  } catch {
    /* non-fatal telemetry write */
  }
}

function readPersistedSessionState(
  stateFile: string,
  cli: AcpCliKind,
  sessionSlot: string,
): { sessionId: string; model?: string } | undefined {
  try {
    if (!existsSync(stateFile)) return undefined;
    const parsed = JSON.parse(readFileSync(stateFile, "utf8")) as Record<string, unknown>;
    if (parsed.cli === cli && parsed.sessionSlot === sessionSlot && typeof parsed.sessionId === "string") {
      const sid = parsed.sessionId.trim();
      if (!sid) return undefined;
      return {
        sessionId: sid,
        model: typeof parsed.model === "string" ? parsed.model.trim() || undefined : undefined,
      };
    }
  } catch {
    /* ignore corrupt state file */
  }
  return undefined;
}

function writePersistedSessionId(
  stateFile: string,
  data: { cli: AcpCliKind; sessionSlot: string; sessionId: string; model: string },
): void {
  try {
    mkdirSync(dirname(stateFile), { recursive: true });
    writeFileSync(
      stateFile,
      `${JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    chmodSync(stateFile, 0o600);
  } catch {
    /* best-effort persistence */
  }
}

function pickEffortValue(requested: string, available?: AcpConfigOptionValue[]): string | undefined {
  const norm = requested.trim().toLowerCase();
  if (!norm) return undefined;
  if (!available || available.length === 0) return norm;
  const values = new Set(available.map((o) => o.value));
  if (values.has(norm)) return norm;
  if (norm === "max") {
    for (const fallback of ["xhigh", "high", "medium"]) {
      if (values.has(fallback)) return fallback;
    }
  }
  if (norm === "xhigh" && values.has("high")) return "high";
  return undefined;
}

function pickPermissionOptionId(params: Record<string, unknown>): string | undefined {
  const options = Array.isArray(params.options)
    ? (params.options as Array<Record<string, unknown>>)
    : [];
  for (const preferredKind of ["allow_always", "allow_once"]) {
    const hit = options.find((o) => o.kind === preferredKind && typeof o.optionId === "string");
    if (hit) return hit.optionId as string;
  }
  const allowLike = options.find(
    (o) => typeof o.optionId === "string" && /allow|approve|accept/i.test(o.optionId),
  );
  if (allowLike) return allowLike.optionId as string;
  const first = options.find((o) => typeof o.optionId === "string");
  return first ? (first.optionId as string) : undefined;
}

function formatInboundPrompt(
  inbound: QueuedInbound,
  opts: {
    includeBootstrapInstructions: boolean;
    modelChangedNotice?: boolean;
    cli: AcpCliKind;
    model: string;
    effort?: string;
  },
): string {
  const meta = inbound.meta;
  const source = typeof meta.source === "string" ? meta.source : "discord";
  const chatId = typeof meta.chat_id === "string" ? meta.chat_id : "";
  const msgId = typeof meta.message_id === "string" ? meta.message_id : "";
  const user = typeof meta.user === "string" ? meta.user : "user";
  const header = `<channel source="${source}" chat_id="${chatId}" message_id="${msgId}" inbound_seq="${inbound.seq}" user="${user}">`;
  const runtimeSpec = `ACP CLI \`${opts.cli}\`, model \`${opts.model}\`${opts.effort ? `, effort \`${opts.effort}\`` : ""}`;
  const instructions = opts.includeBootstrapInstructions
    ? [
        "[Hermes ACP Headless Lane Instructions]",
        `- Active lane runtime: ${runtimeSpec}.`,
        "- You are running inside a headless Hermes chat lane (no human at a local TUI).",
        "- Never block waiting for interactive TUI confirmation; ask any clarifying question in your chat response.",
        "- You have `hermes` MCP tools (`progress`, `recall_memory`, `fetch_history`, `schedule_task`, `list_schedules`, `cancel_schedule`, `watch_task`, `list_watches`, `cancel_watch`, `create_thread`, `list_lanes`, `reply`).",
        "- Hermes automatically streams your thinking steps and tool calls to the chat status card; you may also call `progress` with `chat_id` for custom milestone notes.",
        "- You may either write your final response directly as normal assistant text (Hermes automatically delivers it when your turn ends) OR call `reply` explicitly (for example to attach `files` or send `silent:true`). Do NOT send the same final answer twice.",
        "",
      ].join("\n")
    : opts.modelChangedNotice
      ? `[System note: active lane runtime switched to ${runtimeSpec}]\n`
      : "";
  return `${instructions}${header}\n${inbound.content}\n</channel>`;
}

export async function startAcpLaneWorker(opts: AcpLaneWorkerOptions): Promise<AcpLaneWorkerHandle> {
  const cwd = opts.cwd ?? process.cwd();
  const progressInitialDelayMs = opts.progressInitialDelayMs ?? DEFAULT_PROGRESS_INITIAL_DELAY_MS;
  const progressMinIntervalMs = opts.progressMinIntervalMs ?? DEFAULT_PROGRESS_MIN_INTERVAL_MS;
  let liveSpinnerLine: string | null = null;

  const setLiveSpinner = (next: string | null) => {
    if (opts.quiet) return;
    if (next === null) {
      if (liveSpinnerLine !== null) {
        liveSpinnerLine = null;
        process.stdout.write("\r\x1b[2K");
      }
      return;
    }
    const clipped = next.slice(0, 72);
    liveSpinnerLine = clipped;
    process.stdout.write(`\r\x1b[2K${clipped}`);
  };

  const log = (msg: string) => {
    if (opts.quiet) return;
    if (liveSpinnerLine !== null) {
      process.stdout.write(`\r\x1b[2K[acp:${opts.cli}] ${msg}\n${liveSpinnerLine}`);
    } else {
      process.stdout.write(`[acp:${opts.cli}] ${msg}\n`);
    }
  };
  const logErr = (msg: string) => {
    if (opts.quiet) return;
    if (liveSpinnerLine !== null) {
      process.stdout.write("\r\x1b[2K");
      process.stderr.write(`[acp:${opts.cli}] ${msg}\n`);
      process.stdout.write(liveSpinnerLine);
    } else {
      process.stderr.write(`[acp:${opts.cli}] ${msg}\n`);
    }
  };
  const fatal = (reason: string) => {
    setLiveSpinner(null);
    logErr(`fatal: ${reason}`);
    if (opts.onFatal) {
      opts.onFatal(reason);
    } else {
      process.exit(1);
    }
  };

  let stopping = false;
  let brokerSock: Socket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let backoffMs = BACKOFF_BASE_MS;
  let exactCompletionSupported = false;

  // Per-chat FIFO of unanswered inbound seqs + dedup high-water mark.
  const unansweredSeqsByChat = new Map<string, number[]>();
  const closedSeqsGlobal = new Set<number>();
  let maxEmittedSeq = 0;
  let acpReady = false;
  const bufferedBeforeReady: QueuedInbound[] = [];

  // Broker RPC pending maps.
  const pendingBrokerRpc = new Map<string, (msg: Record<string, unknown>) => void>();

  function writeBrokerFrame(obj: object): boolean {
    if (!brokerSock || brokerSock.destroyed) return false;
    brokerSock.write(frame(obj));
    return true;
  }

  function callBrokerRpc(type: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rpcId = `${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
    return new Promise((resolve) => {
      if (!brokerSock || brokerSock.destroyed) {
        resolve({ ok: false, error: "broker socket not connected" });
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        pendingBrokerRpc.delete(rpcId);
        resolve({ ok: false, error: "broker ack timeout" });
      }, RPC_ACK_TIMEOUT_MS);
      timer.unref?.();
      pendingBrokerRpc.set(rpcId, (ack) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ack);
      });
      writeBrokerFrame({
        ...payload,
        type,
        sessionKey: opts.sessionKey,
        rpcId,
      });
    });
  }

  function trackInboundSeq(chatId: string, seq: number): void {
    const q = unansweredSeqsByChat.get(chatId);
    if (q) q.push(seq);
    else unansweredSeqsByChat.set(chatId, [seq]);
  }

  function peekInboundSeq(chatId: string): number | undefined {
    return unansweredSeqsByChat.get(chatId)?.[0];
  }

  function markSeqsCompleted(seqs: readonly number[]): void {
    for (const s of seqs) closedSeqsGlobal.add(s);
    for (const [chat, queue] of unansweredSeqsByChat) {
      const remaining = queue.filter((s) => !seqs.includes(s));
      if (remaining.length > 0) unansweredSeqsByChat.set(chat, remaining);
      else unansweredSeqsByChat.delete(chat);
    }
  }

  // ---- Local MCP Bridge Socket (`HERMES_ACP_BRIDGE_SOCK`) ----
  const bridgeDir = mkdtempSync(join(tmpdir(), "hermes-acp-bridge-"));
  chmodSync(bridgeDir, 0o700);
  const bridgeSockPath = join(bridgeDir, "bridge.sock");

  async function executeBridgeTool(req: BridgeToolCallRequest): Promise<BridgeToolCallResponse> {
    const a = req.arguments ?? {};
    switch (req.name) {
      case "progress": {
        const chatId = String(a.chat_id ?? "").trim();
        const text = String(a.text ?? "").trim();
        if (!chatId || !text) return { id: req.id, isError: true, text: "chat_id and text are required" };
        if (activeTurnCollector && activeTurnCollector.chatId === chatId && !activeTurnCollector.progressClosed) {
          const ack = await activeTurnCollector.setExplicitProgress(text);
          return ack.ok === true
            ? { id: req.id, text: "status updated" }
            : { id: req.id, isError: true, text: String(ack.error ?? "progress failed") };
        }
        const ack = await callBrokerRpc("progress", { chat_id: chatId, text });
        return ack.ok === true
          ? { id: req.id, text: "status updated" }
          : { id: req.id, isError: true, text: String(ack.error ?? "progress failed") };
      }
      case "recall_memory": {
        const query = String(a.query ?? "").trim();
        if (!query) return { id: req.id, isError: true, text: "query is required" };
        const rawLimit = Number(a.limit);
        const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(20, Math.trunc(rawLimit))) : 8;
        const ack = await callBrokerRpc("recall_memory", { query, limit });
        if (ack.ok !== true) return { id: req.id, isError: true, text: String(ack.error ?? "recall failed") };
        const hits = Array.isArray(ack.results) ? (ack.results as Array<Record<string, unknown>>) : [];
        const rendered =
          hits.length === 0
            ? "no matches in memory or past conversation for that query"
            : hits.map((h) => `[${String(h.ts ?? "")}] (${String(h.role ?? "")}) ${String(h.text ?? "")}`).join("\n");
        return { id: req.id, text: rendered };
      }
      case "fetch_history": {
        const chatId = String(a.chat_id ?? "").trim();
        if (!chatId) return { id: req.id, isError: true, text: "chat_id is required" };
        const limit = typeof a.limit === "number" && Number.isFinite(a.limit) ? a.limit : undefined;
        const ack = await callBrokerRpc("fetch_history", { chat_id: chatId, limit });
        if (ack.ok !== true) return { id: req.id, isError: true, text: String(ack.error ?? "fetch_history failed") };
        const messages = Array.isArray(ack.messages) ? (ack.messages as Array<Record<string, unknown>>) : [];
        const rendered =
          messages.length === 0
            ? "no messages in history for that chat"
            : messages
                .map((m) => `[${new Date(Number(m.ts ?? 0)).toISOString()}] (${String(m.direction ?? "")}) ${String(m.content ?? "")}`)
                .join("\n");
        return { id: req.id, text: rendered };
      }
      case "list_lanes": {
        const ack = await callBrokerRpc("list_lanes", {});
        if (ack.ok !== true) return { id: req.id, isError: true, text: String(ack.error ?? "list_lanes failed") };
        const lanes = Array.isArray(ack.lanes) ? (ack.lanes as Array<Record<string, unknown>>) : [];
        const rendered =
          lanes.length === 0
            ? "no lanes found for this channel"
            : lanes
                .map((l) => {
                  const label = typeof l.threadName === "string" && l.threadName ? `"${l.threadName}"` : "main";
                  const owed = typeof l.oldestOwedAgo === "number" ? `owed ${l.oldestOwedAgo}s` : "nothing owed";
                  return `- ${label} [${String(l.state ?? "")}] chat=${String(l.chatId ?? "")} · active ${Number(l.lastActivityAgo ?? 0)}s ago · ${owed}`;
                })
                .join("\n");
        return { id: req.id, text: rendered };
      }
      case "create_thread": {
        const chatId = String(a.chat_id ?? "").trim();
        const name = String(a.name ?? "").trim();
        if (!chatId || !name) return { id: req.id, isError: true, text: "chat_id and name are required" };
        const parentSeq = peekInboundSeq(chatId);
        const seedText = typeof a.seed_text === "string" ? a.seed_text : undefined;
        const task = typeof a.task === "string" && a.task.trim() ? a.task.trim() : undefined;
        const ack = await callBrokerRpc("create_thread", {
          parent_chat_id: chatId,
          name,
          seed_text: seedText,
          task,
          seq: parentSeq,
        });
        if (ack.ok !== true || typeof ack.threadId !== "string") {
          return { id: req.id, isError: true, text: String(ack.error ?? "create_thread failed") };
        }
        if (parentSeq !== undefined) markSeqsCompleted([parentSeq]);
        const msg = task
          ? ack.delegated === true
            ? `thread created: ${ack.threadId} — task delegated to <#${ack.threadId}>`
            : `thread created: ${ack.threadId} — task was NOT delegated; post into chat_id=${ack.threadId} yourself`
          : `thread created: ${ack.threadId} — reply with chat_id=${ack.threadId} to post in it`;
        return { id: req.id, text: msg };
      }
      case "schedule_task": {
        const spec = String(a.spec ?? "").trim();
        const prompt = String(a.prompt ?? "").trim();
        if (!spec || !prompt) return { id: req.id, isError: true, text: "spec and prompt are required" };
        const ack = await callBrokerRpc("schedule_task", {
          spec,
          prompt,
          expires_at: a.expires_at,
          creation_key: typeof a.creation_key === "string" ? a.creation_key.trim() : undefined,
        });
        if (ack.ok !== true) return { id: req.id, isError: true, text: String(ack.error ?? "schedule_task failed") };
        return {
          id: req.id,
          text: `schedule #${String(ack.id ?? "?")} registered (${spec}), next fire ${ack.nextFireAt ? new Date(Number(ack.nextFireAt)).toISOString() : "scheduled"}`,
        };
      }
      case "list_schedules": {
        const ack = await callBrokerRpc("list_schedules", {});
        if (ack.ok !== true) return { id: req.id, isError: true, text: String(ack.error ?? "list_schedules failed") };
        const schedules = Array.isArray(ack.schedules) ? (ack.schedules as Array<Record<string, unknown>>) : [];
        if (schedules.length === 0) return { id: req.id, text: "no schedules registered for this session" };
        return {
          id: req.id,
          text: schedules
            .map((s) => `- #${String(s.id)} ${String(s.spec)} [${s.enabled ? "on" : "off"}] · next ${new Date(Number(s.nextFireAt ?? 0)).toISOString()} · "${String(s.prompt ?? "").slice(0, 80)}"`)
            .join("\n"),
        };
      }
      case "cancel_schedule": {
        const id = Number(a.id);
        if (!Number.isFinite(id)) return { id: req.id, isError: true, text: "numeric id is required" };
        const ack = await callBrokerRpc("cancel_schedule", { id });
        return ack.ok === true
          ? { id: req.id, text: `schedule #${id} cancelled` }
          : { id: req.id, isError: true, text: String(ack.error ?? "cancel_schedule failed") };
      }
      case "watch_task": {
        const kind = String(a.kind ?? "").trim();
        const prompt = String(a.prompt ?? "").trim();
        if (!kind || !prompt || !a.match || typeof a.match !== "object") {
          return { id: req.id, isError: true, text: "kind, match, and prompt are required" };
        }
        const ack = await callBrokerRpc("watch_task", {
          kind,
          match: a.match,
          prompt,
          standing: a.standing === true,
          deadline: a.deadline,
          note: a.note,
          creation_key: typeof a.creation_key === "string" ? a.creation_key.trim() : undefined,
        });
        if (ack.ok !== true) return { id: req.id, isError: true, text: String(ack.error ?? "watch_task failed") };
        return {
          id: req.id,
          text: `watch #${String(ack.id ?? "?")} armed (${kind}: ${String(ack.match ?? "?")})`,
        };
      }
      case "list_watches": {
        const ack = await callBrokerRpc("list_watches", {});
        if (ack.ok !== true) return { id: req.id, isError: true, text: String(ack.error ?? "list_watches failed") };
        const watches = Array.isArray(ack.watches) ? (ack.watches as Array<Record<string, unknown>>) : [];
        if (watches.length === 0) return { id: req.id, text: "no open watches for this session" };
        return {
          id: req.id,
          text: watches
            .map((w) => `- #${String(w.id)} ${String(w.kind)} ${String(w.match)} · "${String(w.prompt ?? "").slice(0, 80)}"`)
            .join("\n"),
        };
      }
      case "cancel_watch": {
        const id = Number(a.id);
        if (!Number.isFinite(id)) return { id: req.id, isError: true, text: "numeric id is required" };
        const ack = await callBrokerRpc("cancel_watch", { id });
        return ack.ok === true
          ? { id: req.id, text: `watch #${id} cancelled` }
          : { id: req.id, isError: true, text: String(ack.error ?? "cancel_watch failed") };
      }
      case "workflow_watch": {
        const runDir = String(a.run_dir ?? "").trim();
        const chatId = String(a.chat_id ?? "").trim();
        if (!runDir || !chatId) return { id: req.id, isError: true, text: "run_dir and chat_id are required" };
        const ack = await callBrokerRpc("workflow_watch", {
          run_dir: runDir,
          chat_id: chatId,
          label: typeof a.label === "string" ? a.label.trim() || undefined : undefined,
        });
        return ack.ok === true
          ? { id: req.id, text: "watching workflow progress" }
          : { id: req.id, isError: true, text: String(ack.error ?? "workflow_watch failed") };
      }
      case "reply": {
        const chatId = String(a.chat_id ?? "").trim();
        const text = typeof a.text === "string" ? a.text : "";
        const silent = a.silent === true;
        const isFinal = silent || a.final !== false;
        const files = Array.isArray(a.files)
          ? a.files.filter((f): f is string => typeof f === "string" && f.trim().length > 0)
          : undefined;
        if (!chatId) return { id: req.id, isError: true, text: "chat_id is required" };
        if (!silent && !text.trim() && (!files || files.length === 0)) {
          return { id: req.id, isError: true, text: "reply requires non-empty text or files" };
        }
        const explicitSeqs = Array.isArray(a.completed_seqs)
          ? a.completed_seqs.filter((s): s is number => typeof s === "number" && Number.isSafeInteger(s) && s > 0)
          : undefined;
        const oldestSeq = isFinal ? peekInboundSeq(chatId) : undefined;
        const completedSeqs = explicitSeqs ?? (oldestSeq !== undefined ? [oldestSeq] : undefined);
        if (silent && (!completedSeqs || completedSeqs.length === 0)) {
          return { id: req.id, isError: true, text: "silent reply requires an active inbound seq" };
        }
        if (isFinal && activeTurnCollector && activeTurnCollector.chatId === chatId) {
          await activeTurnCollector.closeProgress();
        }
        const ack = (await callBrokerRpc("reply", {
          chat_id: chatId,
          text,
          reply_to: typeof a.reply_to === "string" ? a.reply_to : undefined,
          files,
          completed_seqs: exactCompletionSupported ? completedSeqs : undefined,
          seq: !exactCompletionSupported ? completedSeqs?.[0] : undefined,
          final: isFinal,
          silent,
          // Commitment ledger: forward verbatim; broker validates/downgrades.
          commitments: Array.isArray(a.commitments) ? a.commitments : undefined,
        })) as unknown as ReplyAck;
        if (!ack.ok) {
          return { id: req.id, isError: true, text: ack.error ?? "reply failed" };
        }
        if (isFinal && completedSeqs && completedSeqs.length > 0) {
          markSeqsCompleted(completedSeqs);
        }
        // ok:true + error = egress sent but commitment gate rejected an update.
        const ackNote = ack.error ? `\n\n${ack.error}` : "";
        return { id: req.id, text: (silent ? "silent-ack (nothing posted)" : ack.id || "sent") + ackNote };
      }
      default:
        return { id: req.id, isError: true, text: `unknown tool: ${req.name}` };
    }
  }

  const bridgeServer: NetServer = createServer((client) => {
    const decode = createFrameDecoder(
      (raw) => {
        const req = raw as unknown as BridgeToolCallRequest;
        if (!req || typeof req.id !== "string" || typeof req.name !== "string") return;
        void executeBridgeTool(req)
          .then((res) => {
            if (!client.destroyed) client.write(frame(res));
          })
          .catch((err) => {
            if (!client.destroyed) {
              client.write(
                frame({
                  id: req.id,
                  isError: true,
                  text: err instanceof Error ? err.message : String(err),
                }),
              );
            }
          });
      },
      () => client.destroy(),
    );
    client.on("data", decode);
    client.on("error", () => client.destroy());
  });

  await new Promise<void>((resolve, reject) => {
    bridgeServer.once("error", reject);
    bridgeServer.listen(bridgeSockPath, () => {
      try {
        chmodSync(bridgeSockPath, 0o600);
      } catch {
        /* ignore */
      }
      resolve();
    });
  });

  // ---- ACP Child Subprocess (`agy acp` / `codex-acp`) ----
  const resolvedCmd = resolveAcpCliCommand(opts.cli, opts.cliBin, opts.cliArgs);
  log(`spawning ${resolvedCmd.bin} ${resolvedCmd.args.join(" ")} (model=${opts.model})`);

  const acpChild = Bun.spawn([resolvedCmd.bin, ...resolvedCmd.args], {
    cwd,
    env: buildSanitizedChildEnv(process.env),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  // Forward ACP stderr diagnostics for /peek without crashing.
  void (async () => {
    try {
      const errReader = acpChild.stderr.pipeThrough(new TextDecoderStream()).getReader();
      let errBuf = "";
      for (;;) {
        const { value, done } = await errReader.read();
        if (done) break;
        errBuf += value;
        let idx: number;
        while ((idx = errBuf.indexOf("\n")) >= 0) {
          const line = errBuf.slice(0, idx).trim();
          errBuf = errBuf.slice(idx + 1);
          if (line && !opts.quiet) {
            if (liveSpinnerLine !== null) {
              process.stdout.write("\r\x1b[2K");
              process.stderr.write(`[${opts.cli}-stderr] ${line}\n`);
              process.stdout.write(liveSpinnerLine);
            } else {
              process.stderr.write(`[${opts.cli}-stderr] ${line}\n`);
            }
          }
        }
      }
    } catch {
      /* ignore stderr EOF */
    }
  })();

  let nextRpcId = 1;
  const pendingAcpRpc = new Map<
    number,
    {
      resolve: (result: Record<string, unknown>) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  interface TurnCollector {
    sessionId: string;
    chatId: string;
    startedAt: number;
    text: string;
    lastWorkLoggedAt: number;
    usedTokens?: number;
    progressState: AcpTurnProgressState;
    thoughtOpen: boolean;
    currentThoughtMessageId?: string;
    progressClosed: boolean;
    appendThoughtChunk: (chunk: string, messageId?: string) => void;
    recordPlan: (entries: unknown[]) => void;
    recordToolUpdate: (update: Record<string, unknown>) => string | null;
    setExplicitProgress: (text: string) => Promise<Record<string, unknown>>;
    closeProgress: () => Promise<void>;
  }

  let activeSessionId: string | undefined;
  let activeTurnCollector: TurnCollector | undefined;

  function writeAcpJson(payload: Record<string, unknown>): void {
    acpChild.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...payload })}\n`);
    acpChild.stdin.flush();
  }

  function callAcpRpc(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = ACP_SETUP_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    const id = nextRpcId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingAcpRpc.delete(id);
        reject(new Error(`ACP ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      pendingAcpRpc.set(id, { resolve, reject, timer });
      try {
        writeAcpJson({ id, method, params });
      } catch (err) {
        clearTimeout(timer);
        pendingAcpRpc.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  function rejectAllAcpRpc(reason: string): void {
    for (const [id, waiter] of pendingAcpRpc) {
      pendingAcpRpc.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
  }

  function handleAcpMessage(msg: Record<string, unknown>): void {
    // 1. Server -> Client Request (has both `id` and `method`)
    if (msg.id !== undefined && typeof msg.method === "string") {
      if (msg.method === "session/request_permission") {
        const params = (msg.params && typeof msg.params === "object" ? msg.params : {}) as Record<string, unknown>;
        const optionId = pickPermissionOptionId(params);
        if (optionId) {
          writeAcpJson({
            id: msg.id,
            result: { outcome: { outcome: "selected", optionId } },
          });
        } else {
          writeAcpJson({
            id: msg.id,
            result: { outcome: { outcome: "cancelled" } },
          });
        }
        return;
      }
      writeAcpJson({
        id: msg.id,
        error: { code: -32601, message: `Unsupported client method: ${msg.method}` },
      });
      return;
    }

    // 2. Notification (`method` only)
    if (typeof msg.method === "string") {
      if (msg.method === "session/update" && msg.params && typeof msg.params === "object") {
        const params = msg.params as Record<string, unknown>;
        const sid = typeof params.sessionId === "string" ? params.sessionId : "";
        const update = (params.update && typeof params.update === "object" ? params.update : {}) as Record<
          string,
          unknown
        >;
        if (activeTurnCollector && sid === activeTurnCollector.sessionId) {
          const kind = update.sessionUpdate;
          const now = Date.now();
          if (kind === "agent_message_chunk") {
            const content = update.content as Record<string, unknown> | undefined;
            if (content?.type === "text" && typeof content.text === "string") {
              activeTurnCollector.text += content.text;
              if (now - activeTurnCollector.lastWorkLoggedAt >= 2000) {
                activeTurnCollector.lastWorkLoggedAt = now;
                appendTranscriptRow(opts.transcriptFile, {
                  type: "assistant",
                  message: { model: opts.model, content: [{ type: "thinking", thinking: "streaming response" }] },
                });
              }
            }
          } else if (kind === "agent_thought_chunk") {
            const content = update.content as Record<string, unknown> | undefined;
            const thoughtText = content?.type === "text" && typeof content.text === "string" ? content.text : "";
            const messageId = typeof update.messageId === "string" ? update.messageId : undefined;
            if (thoughtText) {
              activeTurnCollector.appendThoughtChunk(thoughtText, messageId);
            }
            if (now - activeTurnCollector.lastWorkLoggedAt >= 2000) {
              activeTurnCollector.lastWorkLoggedAt = now;
              appendTranscriptRow(opts.transcriptFile, {
                type: "assistant",
                message: {
                  model: opts.model,
                  content: [{ type: "thinking", thinking: sanitizeThoughtStep(thoughtText, 160) || "reasoning" }],
                },
              });
            }
          } else if (kind === "plan") {
            if (Array.isArray(update.entries)) {
              activeTurnCollector.recordPlan(update.entries);
            }
          } else if (kind === "tool_call" || kind === "tool_call_update") {
            const safeLabel = activeTurnCollector.recordToolUpdate(update);
            const status = typeof update.status === "string" ? update.status : kind;
            if (safeLabel) {
              log(`tool: ${safeLabel} (${status})`);
            }
            activeTurnCollector.lastWorkLoggedAt = now;
            appendTranscriptRow(opts.transcriptFile, {
              type: "assistant",
              message: {
                model: opts.model,
                content: [{ type: "tool_use", name: safeLabel ?? "hermes_internal" }],
              },
            });
          } else if (kind === "usage_update") {
            if (typeof update.used === "number" && Number.isFinite(update.used) && update.used >= 0) {
              activeTurnCollector.usedTokens = update.used;
              setLiveSpinner(formatAcpSpinnerLine(now - activeTurnCollector.startedAt, activeTurnCollector.usedTokens));
            }
          }
        }
      }
      return;
    }

    // 3. RPC Response (`id` with `result` or `error`)
    if (typeof msg.id === "number") {
      const waiter = pendingAcpRpc.get(msg.id);
      if (!waiter) return;
      pendingAcpRpc.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error && typeof msg.error === "object") {
        const errObj = msg.error as Record<string, unknown>;
        waiter.reject(new Error(`ACP error ${String(errObj.code ?? "")}: ${String(errObj.message ?? "unknown")}`));
      } else {
        const res = (msg.result && typeof msg.result === "object" ? msg.result : {}) as Record<string, unknown>;
        waiter.resolve(res);
      }
    }
  }

  // Start ACP stdout reader loop.
  const stdoutDone = (async () => {
    try {
      const reader = acpChild.stdout.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          try {
            handleAcpMessage(JSON.parse(line) as Record<string, unknown>);
          } catch {
            /* ignore non-JSON stdout line */
          }
        }
      }
    } catch {
      /* stream closed */
    } finally {
      rejectAllAcpRpc("ACP child stdout closed");
      if (!stopping) {
        fatal("ACP child process exited unexpectedly");
      }
    }
  })();
  void stdoutDone;

  // ---- Serial Turn Runner ----
  let turnChain: Promise<void> = Promise.resolve();
  let bootstrapPromptSent = false;
  let resumedModelChanged = false;

  function createTurnCollector(sessionId: string, chatId: string, startedAt: number): TurnCollector {
    const progressState: AcpTurnProgressState = {
      planSteps: [],
      timeline: [],
    };
    let lastSentCard = "";
    let lastFlushAt = 0;
    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    let inFlightFlush: Promise<Record<string, unknown>> | null = null;
    let dirtyWhileInFlight = false;

    const sendProgressNow = async (force = false): Promise<Record<string, unknown>> => {
      if (collector.progressClosed || stopping || !chatId) {
        return { ok: true };
      }
      const nextCard = formatAcpThinkingCard(progressState);
      if (!nextCard) return { ok: true };
      if (!force && nextCard === lastSentCard) return { ok: true };

      if (inFlightFlush) {
        dirtyWhileInFlight = true;
        return inFlightFlush;
      }

      lastSentCard = nextCard;
      lastFlushAt = Date.now();
      const p = callBrokerRpc("progress", { chat_id: chatId, text: nextCard }).finally(() => {
        inFlightFlush = null;
        if (dirtyWhileInFlight && !collector.progressClosed && !stopping) {
          dirtyWhileInFlight = false;
          scheduleFlush();
        }
      });
      inFlightFlush = p;
      return p;
    };

    const scheduleFlush = () => {
      if (collector.progressClosed || stopping || !chatId) return;
      if (flushTimer) return;
      const delay =
        lastFlushAt === 0
          ? progressInitialDelayMs
          : Math.max(25, progressMinIntervalMs - (Date.now() - lastFlushAt));
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void sendProgressNow();
      }, delay);
      flushTimer.unref?.();
    };

    const collector: TurnCollector = {
      sessionId,
      chatId,
      startedAt,
      text: "",
      lastWorkLoggedAt: startedAt,
      progressState,
      thoughtOpen: false,
      progressClosed: false,
      appendThoughtChunk(chunk: string, messageId?: string) {
        if (messageId && messageId !== collector.currentThoughtMessageId) {
          collector.thoughtOpen = false;
          collector.currentThoughtMessageId = messageId;
        }
        const paragraphs = chunk.split(/\n{2,}/);
        for (let i = 0; i < paragraphs.length; i++) {
          const part = paragraphs[i] ?? "";
          if (i > 0) {
            const last = progressState.timeline.at(-1);
            if (last?.kind === "thought" && sanitizeThoughtStep(last.raw).length > 0) {
              collector.thoughtOpen = false;
            }
          }
          if (!part) continue;
          const last = progressState.timeline.at(-1);
          if (collector.thoughtOpen && last?.kind === "thought") {
            last.raw += part;
          } else {
            if (!part.trim()) continue;
            progressState.timeline.push({ kind: "thought", raw: part });
            collector.thoughtOpen = true;
          }
        }
        scheduleFlush();
      },
      recordPlan(entries: unknown[]) {
        const parsed: AcpPlanStep[] = [];
        for (const raw of entries) {
          if (!raw || typeof raw !== "object") continue;
          const obj = raw as Record<string, unknown>;
          const content = typeof obj.content === "string" ? obj.content.trim() : "";
          if (!content) continue;
          const rawStatus = typeof obj.status === "string" ? obj.status : "pending";
          const status: AcpPlanStep["status"] =
            rawStatus === "completed" ? "completed" : rawStatus === "in_progress" ? "in_progress" : "pending";
          parsed.push({ content, status });
        }
        progressState.planSteps = parsed;
        scheduleFlush();
      },
      recordToolUpdate(update: Record<string, unknown>): string | null {
        collector.thoughtOpen = false;
        const toolId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : `tool-${Date.now()}`;
        const rawStatus = typeof update.status === "string" ? update.status.toLowerCase() : "in_progress";
        const mappedStatus: "running" | "done" | "error" =
          rawStatus === "completed"
            ? "done"
            : rawStatus === "failed" || rawStatus === "error"
              ? "error"
              : "running";

        const existing = progressState.timeline.find(
          (entry): entry is Extract<AcpTimelineEntry, { kind: "tool" }> => entry.kind === "tool" && entry.id === toolId,
        );
        if (existing) {
          existing.status = mappedStatus;
          if (typeof update.name === "string" || typeof update.kind === "string") {
            const nextLabel = safeAcpToolLabel(update.name, update.kind);
            if (nextLabel) existing.label = nextLabel;
          }
          scheduleFlush();
          return existing.label;
        }

        const label = safeAcpToolLabel(update.name, update.kind);
        if (!label) return null;
        progressState.timeline.push({ kind: "tool", id: toolId, label, status: mappedStatus });
        scheduleFlush();
        return label;
      },
      async setExplicitProgress(text: string): Promise<Record<string, unknown>> {
        progressState.explicitProgress = text;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        return sendProgressNow(true);
      },
      async closeProgress(): Promise<void> {
        collector.progressClosed = true;
        dirtyWhileInFlight = false;
        if (flushTimer) {
          clearTimeout(flushTimer);
          flushTimer = null;
        }
        if (inFlightFlush) {
          await inFlightFlush.catch(() => {});
        }
      },
    };
    return collector;
  }

  function enqueueInboundTurn(inbound: QueuedInbound): void {
    const chatId = typeof inbound.meta.chat_id === "string" ? inbound.meta.chat_id : "";
    if (chatId) trackInboundSeq(chatId, inbound.seq);

    turnChain = turnChain
      .then(async () => {
        if (stopping || !activeSessionId) return;
        if (closedSeqsGlobal.has(inbound.seq)) return;

        const startedAt = Date.now();
        appendTranscriptRow(opts.transcriptFile, {
          type: "user",
          message: { content: [{ type: "tool_result", content: inbound.content.slice(0, 500) }] },
        });

        const collector = createTurnCollector(activeSessionId, chatId, startedAt);
        activeTurnCollector = collector;

        setLiveSpinner(formatAcpSpinnerLine(1000));
        const spinnerTimer = setInterval(() => {
          setLiveSpinner(formatAcpSpinnerLine(Date.now() - startedAt, collector.usedTokens));
        }, 2000);
        spinnerTimer.unref?.();

        const promptText = formatInboundPrompt(inbound, {
          includeBootstrapInstructions: !bootstrapPromptSent,
          modelChangedNotice: bootstrapPromptSent && resumedModelChanged,
          cli: opts.cli,
          model: opts.model,
          effort: opts.effort,
        });
        bootstrapPromptSent = true;
        resumedModelChanged = false;

        try {
          const res = await callAcpRpc(
            "session/prompt",
            {
              sessionId: activeSessionId,
              prompt: [{ type: "text", text: promptText }],
            },
            ACP_TURN_TIMEOUT_MS,
          );
          clearInterval(spinnerTimer);
          setLiveSpinner(null);
          await collector.closeProgress();
          activeTurnCollector = undefined;

          if (res.stopReason !== "end_turn") {
            fatal(`ACP turn ended with non-final stopReason=${String(res.stopReason)}`);
            return;
          }

          const finalProse = collector.text.trim();
          appendTranscriptRow(opts.transcriptFile, {
            type: "assistant",
            message: {
              model: opts.model,
              content: [{ type: "text", text: finalProse || "(completed via tool)" }],
            },
          });

          if (!closedSeqsGlobal.has(inbound.seq) && chatId) {
            const replyTo = typeof inbound.meta.message_id === "string" ? inbound.meta.message_id : undefined;
            const outboundText = finalProse || "(已完成 / completed)";
            const ack = (await callBrokerRpc("reply", {
              chat_id: chatId,
              text: outboundText,
              reply_to: replyTo,
              completed_seqs: exactCompletionSupported ? [inbound.seq] : undefined,
              seq: !exactCompletionSupported ? inbound.seq : undefined,
              final: true,
            })) as unknown as ReplyAck;
            if (!ack.ok) {
              fatal(`failed to deliver ACP final reply for seq ${inbound.seq}: ${ack.error ?? "unknown"}`);
              return;
            }
            markSeqsCompleted([inbound.seq]);
          }
          log(`turn seq=${inbound.seq} completed (${Math.round((Date.now() - startedAt) / 1000)}s)`);
        } catch (err) {
          clearInterval(spinnerTimer);
          setLiveSpinner(null);
          await collector.closeProgress();
          activeTurnCollector = undefined;
          if (!stopping) {
            fatal(`ACP prompt turn failed for seq ${inbound.seq}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }
      })
      .catch((err) => {
        setLiveSpinner(null);
        if (!stopping) fatal(`unexpected turn queue error: ${err instanceof Error ? err.message : String(err)}`);
      });
  }

  // ---- Broker Socket Connection (`HERMES_BROKER_SOCK`) ----
  function scheduleBrokerReconnect(): void {
    if (stopping || reconnectTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, BACKOFF_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectToBroker();
    }, delay);
    reconnectTimer.unref?.();
  }

  function failAllBrokerRpc(reason: string): void {
    for (const [rpcId, resolve] of pendingBrokerRpc) {
      pendingBrokerRpc.delete(rpcId);
      resolve({ ok: false, error: reason });
    }
  }

  function handleBrokerFrame(msg: Record<string, unknown>): void {
    switch (msg.type) {
      case "hello_ack": {
        exactCompletionSupported = msg.completionScope === "exact-v1";
        backoffMs = BACKOFF_BASE_MS;
        log(`connected to broker (session=${opts.sessionKey})`);
        break;
      }
      case "ping": {
        const ts = typeof msg.ts === "number" ? msg.ts : Date.now();
        writeBrokerFrame({ type: "pong", sessionKey: opts.sessionKey, ts });
        break;
      }
      case "inbound": {
        const seq = typeof msg.seq === "number" ? msg.seq : undefined;
        if (seq === undefined) break;
        const content = typeof msg.content === "string" ? msg.content : "";
        const meta = (msg.meta && typeof msg.meta === "object" ? msg.meta : {}) as Record<string, unknown>;
        const alreadySeen = seq <= maxEmittedSeq;
        if (!alreadySeen) {
          maxEmittedSeq = seq;
          const item: QueuedInbound = { seq, content, meta };
          if (!acpReady) {
            bufferedBeforeReady.push(item);
            break;
          }
          enqueueInboundTurn(item);
        }
        writeBrokerFrame({ type: "inbound_ack", sessionKey: opts.sessionKey, seq });
        break;
      }
      default: {
        if (typeof msg.type === "string" && msg.type.endsWith("_ack") && typeof msg.rpcId === "string") {
          const resolve = pendingBrokerRpc.get(msg.rpcId);
          if (resolve) {
            pendingBrokerRpc.delete(msg.rpcId);
            resolve(msg);
          }
        }
        break;
      }
    }
  }

  function connectToBroker(): void {
    if (stopping) return;
    exactCompletionSupported = false;
    const s = connect(opts.brokerSock);
    brokerSock = s;
    const decode = createFrameDecoder(handleBrokerFrame, () => {
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    });
    s.on("connect", () => {
      writeBrokerFrame({
        type: "hello",
        sessionKey: opts.sessionKey,
        token: opts.token,
        shimPid: process.pid,
      });
    });
    s.on("data", decode);
    s.on("error", () => {
      /* close follows */
    });
    s.on("close", () => {
      brokerSock = null;
      exactCompletionSupported = false;
      failAllBrokerRpc("broker socket closed");
      scheduleBrokerReconnect();
    });
  }

  // Connect to broker immediately so supervisor sees `hello` + `pong` while ACP warms up,
  // while deferring `inbound_ack` until ACP session setup finishes (`acpReady = true`).
  connectToBroker();

  // ---- Initialize & Configure ACP Session ----
  try {
    await callAcpRpc("initialize", { protocolVersion: 1, clientCapabilities: {} });
    const mcpServers = [
      {
        name: "hermes",
        command: process.execPath,
        args: [join(import.meta.dir, "acp-mcp-bridge.ts")],
        env: [{ name: "HERMES_ACP_BRIDGE_SOCK", value: bridgeSockPath }],
      },
    ];

    const savedState = readPersistedSessionState(opts.stateFile, opts.cli, opts.sessionSlot);
    let sessionRes: Record<string, unknown> | undefined;
    if (savedState?.sessionId) {
      try {
        sessionRes = await callAcpRpc("session/resume", {
          sessionId: savedState.sessionId,
          cwd,
          mcpServers,
        });
        activeSessionId = typeof sessionRes.sessionId === "string" ? sessionRes.sessionId : savedState.sessionId;
        bootstrapPromptSent = true;
        resumedModelChanged = Boolean(savedState.model && savedState.model !== opts.model);
        log(`resumed ACP session ${activeSessionId}`);
      } catch (resumeErr) {
        log(`resume ${savedState.sessionId} unavailable (${resumeErr instanceof Error ? resumeErr.message : String(resumeErr)}); creating new session`);
        sessionRes = undefined;
      }
    }

    if (!sessionRes) {
      sessionRes = await callAcpRpc("session/new", { cwd, mcpServers });
      if (typeof sessionRes.sessionId !== "string" || !sessionRes.sessionId) {
        throw new Error("ACP session/new returned no sessionId");
      }
      activeSessionId = sessionRes.sessionId;
      log(`created ACP session ${activeSessionId}`);
    }

    writePersistedSessionId(opts.stateFile, {
      cli: opts.cli,
      sessionSlot: opts.sessionSlot,
      sessionId: activeSessionId!,
      model: opts.model,
    });

    // Apply model, effort, and execution mode via ACP configOptions.
    let configOptions: AcpConfigOption[] = Array.isArray(sessionRes.configOptions)
      ? (sessionRes.configOptions as AcpConfigOption[])
      : [];

    const applyConfig = async (predicate: (opt: AcpConfigOption) => boolean, desiredValue: string | undefined) => {
      if (!desiredValue) return;
      const opt = configOptions.find(predicate);
      if (!opt) return;
      if (Array.isArray(opt.options) && opt.options.length > 0 && !opt.options.some((o) => o.value === desiredValue)) {
        return;
      }
      if (opt.currentValue === desiredValue) return;
      const updated = await callAcpRpc("session/set_config_option", {
        sessionId: activeSessionId,
        configId: opt.id,
        value: desiredValue,
      });
      if (Array.isArray(updated.configOptions)) {
        configOptions = updated.configOptions as AcpConfigOption[];
      }
    };

    await applyConfig((o) => o.category === "model" || o.id === "model", opts.model);

    if (opts.effort) {
      const effortOpt = configOptions.find(
        (o) => o.category === "thought_level" || o.id === "thought_level" || o.id === "reasoning_effort",
      );
      const mappedEffort = pickEffortValue(opts.effort, effortOpt?.options);
      if (effortOpt && mappedEffort) {
        await applyConfig((o) => o.id === effortOpt.id, mappedEffort);
      }
    }

    const desiredMode =
      opts.mode ?? (opts.cli === "agy" ? "auto" : opts.cli === "opencode" ? "build" : "agent-full-access");
    await applyConfig((o) => o.category === "mode" || o.id === "mode", desiredMode);

    acpReady = true;
    if (bufferedBeforeReady.length > 0) {
      const drained = bufferedBeforeReady.splice(0, bufferedBeforeReady.length);
      for (const item of drained) {
        enqueueInboundTurn(item);
        writeBrokerFrame({ type: "inbound_ack", sessionKey: opts.sessionKey, seq: item.seq });
      }
    }
    log(`ready (session=${activeSessionId}, model=${opts.model}, effort=${opts.effort ?? "default"}, mode=${desiredMode})`);
  } catch (err) {
    await stop();
    throw err;
  }

  async function stop(): Promise<void> {
    if (stopping) return;
    stopping = true;
    setLiveSpinner(null);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    rejectAllAcpRpc("worker stopping");
    failAllBrokerRpc("worker stopping");
    try {
      brokerSock?.destroy();
    } catch {
      /* ignore */
    }
    try {
      acpChild.kill();
    } catch {
      /* ignore */
    }
    await Promise.allSettled([
      acpChild.exited,
      new Promise<void>((resolve) => bridgeServer.close(() => resolve())),
    ]);
    try {
      rmSync(bridgeDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  return { stop };
}

function parseCliFlags(argv: string[]): {
  cli: AcpCliKind;
  model: string;
  effort?: string;
  mode?: string;
  cliBin?: string;
  cliArgs?: string[];
  sessionSlot: string;
  stateFile: string;
  transcriptFile: string;
} {
  let cli: AcpCliKind | undefined;
  let model = "";
  let effort: string | undefined;
  let mode: string | undefined;
  let cliBin: string | undefined;
  const cliArgs: string[] = [];
  let sessionSlot = "";
  let stateFile = "";
  let transcriptFile = "";

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => argv[++i] ?? "";
    switch (arg) {
      case "--cli": {
        const v = next();
        if (v === "agy" || v === "codex" || v === "opencode") cli = v;
        break;
      }
      case "--model":
        model = next();
        break;
      case "--effort":
        effort = next() || undefined;
        break;
      case "--mode":
        mode = next() || undefined;
        break;
      case "--cli-bin":
        cliBin = next() || undefined;
        break;
      case "--cli-arg":
        cliArgs.push(next());
        break;
      case "--session-slot":
        sessionSlot = next();
        break;
      case "--state-file":
        stateFile = next();
        break;
      case "--transcript-file":
        transcriptFile = next();
        break;
    }
  }

  if (!cli || !model || !sessionSlot || !stateFile || !transcriptFile) {
    throw new Error("Missing required flags for acp-lane-worker (--cli, --model, --session-slot, --state-file, --transcript-file)");
  }

  return {
    cli,
    model,
    effort,
    mode,
    cliBin,
    cliArgs: cliArgs.length > 0 ? cliArgs : undefined,
    sessionSlot,
    stateFile,
    transcriptFile,
  };
}

if (import.meta.main) {
  const brokerSock = process.env.HERMES_BROKER_SOCK ?? "";
  const sessionKey = process.env.HERMES_SESSION_KEY ?? "";
  const token = process.env.HERMES_TOKEN ?? "";
  delete process.env.HERMES_TOKEN;

  if (!brokerSock || !sessionKey || !token) {
    process.stderr.write("[acp-lane-worker] Missing HERMES_BROKER_SOCK, HERMES_SESSION_KEY, or HERMES_TOKEN\n");
    process.exit(1);
  }

  const parsed = parseCliFlags(process.argv.slice(2));
  const handle = await startAcpLaneWorker({
    ...parsed,
    brokerSock,
    sessionKey,
    token,
  });

  const shutdown = () => {
    void handle.stop().finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}
