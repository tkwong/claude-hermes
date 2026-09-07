/**
 * Did this lane's MCP client REJECT a channel notification?
 *
 * The channel shim is fire-and-forget: it emits `notifications/claude/channel`
 * and acks the broker immediately, because a JSON-RPC notification has no
 * response. If the Claude Code client's zod schema rejects the payload the
 * notification is discarded inside the client and nothing travels back — the
 * broker marks the row `delivered`, the model never saw it, the row can never
 * be answered, and the reply-SLA watchdog recycles the lane forever.
 *
 * That is not hypothetical. On 2026-09-06 `meta.inbound_seq` went out as a
 * number against a string-valued schema and the iMac lane respawned 65 times
 * in silence. A recycle cannot fix it: the next spawn re-sends the same shape
 * and is rejected the same way. Only a patched shim can.
 *
 * The ONLY record of the rejection is the client's own MCP log, and it is
 * written under the key `debug` — never `error`. A detector that tailed the
 * error stream would have missed exactly the line that mattered, which is why
 * this reads the raw jsonl instead.
 *
 * Log layout (verified 2026-09-07 on the Air):
 *   ~/Library/Caches/claude-cli-nodejs/<cwd with / and . as ->/
 *     mcp-logs-plugin-discord-discord/<connection ISO>.jsonl
 *   one JSON object per line: { debug, timestamp, sessionId, cwd }
 */

import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { UpstreamBlock } from "./transcript-activity";

/** Where the Claude Code CLI keeps its per-connection MCP client logs. */
const MCP_LOG_ROOT = join(homedir(), "Library", "Caches", "claude-cli-nodejs");

/** The shim ships as the `discord` plugin's MCP server; this is its log dir. */
const SHIM_LOG_DIR = "mcp-logs-plugin-discord-discord";

/** A connection log is a few KB. Anything past this is not one of ours. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** Newest-first cap, so a lane with a long history stays cheap to scan. */
const MAX_FILES = 40;

/** Same 200-char budget paneUpstreamBlock uses for a channel-facing line. */
const MAX_LINE_CHARS = 200;

/**
 * Sentinels, in the two-tier spirit of BLOCK_SENTENCES: the first is the exact
 * shape seen in the wild, the second catches a rename of the error class while
 * still meaning "the client threw while handling a notification".
 *
 * Scoped to OUR shim's own log directory, so any hit here is our protocol
 * failing — no need to also match the method name, and not matching it means a
 * differently-worded future break is still caught. A false positive costs one
 * hold plus one alert that says "a restart won't help"; a false negative costs
 * another silent-mute incident. Bias to recall.
 */
const PROTOCOL_SENTENCES = ["protocolerror", "uncaught error in notification handler"];

/**
 * Claude Code's cwd → cache-directory encoding: every `/` and `.` becomes `-`.
 * Verified against a real entry — `/Applications/ShotTracerPro.app/Contents`
 * is stored as `-Applications-ShotTracerPro-app-Contents`.
 */
export function mcpLogDirFor(cwd: string): string {
  const encoded = cwd.replace(/\/+$/, "").replace(/[/.]/g, "-");
  return join(MCP_LOG_ROOT, encoded, SHIM_LOG_DIR);
}

function truncate(line: string): string {
  const t = line.trim();
  return t.length <= MAX_LINE_CHARS ? t : `${t.slice(0, MAX_LINE_CHARS - 1)}…`;
}

/**
 * The newest notification-handler rejection logged for `cwd` at or after
 * `sinceMs`, or null. Never throws: a missing directory, an unreadable file or
 * a malformed line all read as "no evidence", because this is consulted from
 * inside the SLA sweep and a throw there would take down every lane's watchdog.
 *
 * `logRoot` is a test seam only.
 */
export function laneProtocolError(
  cwd: string,
  sinceMs: number,
  logRoot?: string,
): UpstreamBlock | null {
  try {
    const dir =
      logRoot === undefined
        ? mcpLogDirFor(cwd)
        : join(logRoot, cwd.replace(/\/+$/, "").replace(/[/.]/g, "-"), SHIM_LOG_DIR);

    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return null; // lane never connected, or a cwd we cannot map — not evidence
    }

    const files = names
      .filter((n) => n.endsWith(".jsonl"))
      .map((n) => {
        const path = join(dir, n);
        try {
          const s = statSync(path);
          return { path, mtimeMs: s.mtimeMs, size: s.size };
        } catch {
          return null;
        }
      })
      .filter((f): f is { path: string; mtimeMs: number; size: number } => f !== null)
      // A connection log is only appended to, so a file last written before the
      // window opened cannot hold a line inside it.
      .filter((f) => f.mtimeMs >= sinceMs && f.size <= MAX_FILE_BYTES)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_FILES);

    let best: { at: number; line: string } | null = null;

    for (const f of files) {
      let text: string;
      try {
        text = readFileSync(f.path, "utf8");
      } catch {
        continue;
      }
      for (const raw of text.split("\n")) {
        const trimmed = raw.trim();
        if (trimmed === "") continue;
        // Cheap prefilter before the JSON parse — most lines are tool traffic.
        const lowered = trimmed.toLowerCase();
        if (!PROTOCOL_SENTENCES.some((s) => lowered.includes(s))) continue;

        let row: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed === null || typeof parsed !== "object") continue;
          row = parsed as Record<string, unknown>;
        } catch {
          continue;
        }

        const debug = typeof row.debug === "string" ? row.debug : "";
        const loweredDebug = debug.toLowerCase();
        if (!PROTOCOL_SENTENCES.some((s) => loweredDebug.includes(s))) continue;

        // The row carries the cwd the client actually ran in. When it is there
        // it settles the encoding question outright; when it is absent we fall
        // back to trusting the directory we resolved.
        if (typeof row.cwd === "string" && row.cwd.replace(/\/+$/, "") !== cwd.replace(/\/+$/, "")) {
          continue;
        }

        const at = Date.parse(String(row.timestamp ?? ""));
        if (!Number.isFinite(at) || at < sinceMs) continue;

        if (best === null || at > best.at) best = { at, line: debug };
      }
    }

    return best === null ? null : { kind: "protocol", line: truncate(best.line) };
  } catch {
    return null;
  }
}
