/**
 * Did the MODEL actually see the frames we marked `delivered`?
 *
 * `delivered_at` records the moment the channel notification was handed to the
 * MCP client — not the moment the model read it. The client acks a
 * notification it then discards, so the two can disagree, and when they do the
 * broker is flying blind: the row is delivered, unanswerable, and the reply-SLA
 * has no way to tell a transport failure from a model that simply went quiet.
 *
 * The client's own MCP log closes that gap. Every accepted channel frame is
 * written there as `notifications/claude/channel: <payload>`, where the payload
 * is the frame text truncated to 80 characters — enough to prefix-match the
 * inbox row that produced it.
 *
 * Measured on the Air, 2026-09-07, against the live inbox: 396 of the most
 * recent 400 non-pending rows matched a logged payload. All four misses fell
 * INSIDE their log's coverage window (so not rotation), and all four were short
 * "are you still there?" pokes at a lane that had already gone mute. The 1%
 * that never arrives is real, and it clusters exactly where you would expect.
 *
 * IMPORTANT — this is a positive record only. A row with no match may have been
 * dropped, or the evidence may simply not exist on this machine: logs rotate,
 * and a lane that ran on the mini leaves nothing here. `droppedFrames` is the
 * only honest reader, because it checks the coverage window first.
 *
 * A respawn DOES re-deliver an unobserved row (`replayFor` replays `delivered`
 * rows), so unlike a schema rejection this class is CURED by a recycle. That is
 * why nothing here feeds `UpstreamBlock`: it explains a recycle, never suppresses
 * one.
 */

import type { Database } from "bun:sqlite";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type InboxRow, markObserved } from "./inbox";
import { mcpLogDirFor } from "./lane-protocol-error";

/** The shim ships as the `discord` plugin's MCP server; this is its log dir. */
const SHIM_LOG_DIR = "mcp-logs-plugin-discord-discord";

/** Every accepted channel frame is logged behind this literal prefix. */
const PAYLOAD_PREFIX = "notifications/claude/channel: ";

/** A connection log is a few KB. Anything past this is not one of ours. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;

/** A busy cwd had 161 connection files after a month. Cap the sweep well above. */
const MAX_FILES = 400;

/** What one cwd's client logs can testify to. */
export interface ObservedScan {
  /** Logged frame payload → the EARLIEST time it was seen. */
  payloads: Map<string, number>;
  /** Oldest and newest moment these logs cover; outside it they say nothing. */
  windowFromMs: number;
  windowToMs: number;
}

function logDir(cwd: string, logRoot?: string): string {
  return logRoot === undefined
    ? mcpLogDirFor(cwd)
    : join(logRoot, cwd.replace(/\/+$/, "").replace(/[/.]/g, "-"), SHIM_LOG_DIR);
}

/**
 * Harvest every channel frame this machine's client logged for `cwd`, plus the
 * window those logs cover. Returns null when there is no log directory at all —
 * this machine has never run that lane, so it cannot testify either way.
 *
 * Never throws: consulted from the SLA path, where a throw would take down
 * every lane's watchdog.
 *
 * `logRoot` is a test seam only.
 */
export function scanObservedFrames(cwd: string, logRoot?: string): ObservedScan | null {
  try {
    const dir = logDir(cwd, logRoot);

    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return null; // never connected here — absence of evidence, not evidence
    }

    const files = names
      .filter((n) => n.endsWith(".jsonl"))
      .map((n) => {
        const path = join(dir, n);
        try {
          return { path, mtimeMs: statSync(path).mtimeMs, size: statSync(path).size };
        } catch {
          return null;
        }
      })
      .filter((f): f is { path: string; mtimeMs: number; size: number } => f !== null)
      .filter((f) => f.size <= MAX_FILE_BYTES)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, MAX_FILES);

    if (files.length === 0) return null;

    const payloads = new Map<string, number>();
    let from = Number.POSITIVE_INFINITY;
    let to = Number.NEGATIVE_INFINITY;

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

        let row: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(trimmed);
          if (parsed === null || typeof parsed !== "object") continue;
          row = parsed as Record<string, unknown>;
        } catch {
          continue;
        }

        const at = Date.parse(String(row.timestamp ?? ""));
        if (!Number.isFinite(at)) continue;

        // The client was alive and logging at `at`, whatever the line said —
        // that, not the channel traffic, is what defines coverage.
        if (at < from) from = at;
        if (at > to) to = at;

        if (typeof row.cwd === "string" && row.cwd.replace(/\/+$/, "") !== cwd.replace(/\/+$/, "")) {
          continue;
        }

        const debug = typeof row.debug === "string" ? row.debug : "";
        if (!debug.startsWith(PAYLOAD_PREFIX)) continue;
        const payload = debug.slice(PAYLOAD_PREFIX.length);
        if (payload === "") continue;

        // First sighting wins: the same payload is logged again on a replay,
        // and the earlier one is when the model actually read it.
        const prev = payloads.get(payload);
        if (prev === undefined || at < prev) payloads.set(payload, at);
      }
    }

    if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
    return { payloads, windowFromMs: from, windowToMs: to };
  } catch {
    return null;
  }
}

/** The rows this lane is still waiting on — delivered, never answered. */
function owedRows(db: Database, cwd: string): InboxRow[] {
  const raw = db
    .query(`SELECT * FROM inbox WHERE state = 'delivered' ORDER BY seq`)
    .all() as Array<Record<string, unknown>>;
  const want = cwd.replace(/\/+$/, "");
  const out: InboxRow[] = [];
  for (const r of raw) {
    let rowCwd = "";
    try {
      rowCwd = String((JSON.parse(String(r.meta_json)) as { cwd?: string }).cwd ?? "");
    } catch {
      continue;
    }
    if (rowCwd.replace(/\/+$/, "") !== want) continue;
    out.push({
      seq: Number(r.seq),
      sessionKey: String(r.session_key),
      discordMsgId: String(r.discord_msg_id),
      chatId: String(r.chat_id),
      threadId: r.thread_id === null ? null : String(r.thread_id),
      content: String(r.content),
      metaJson: String(r.meta_json),
      state: String(r.state) as InboxRow["state"],
      createdAt: Number(r.created_at),
      deliveredAt: r.delivered_at === null ? null : Number(r.delivered_at),
      observedAt: r.observed_at === null || r.observed_at === undefined ? null : Number(r.observed_at),
      answeredAt: r.answered_at === null ? null : Number(r.answered_at),
    });
  }
  return out;
}

/**
 * Stamp `observed_at` on every owed row of `cwd` whose frame the client logged.
 * Returns how many rows were examined and how many gained an observation.
 *
 * Matching is a prefix test, because the logged payload is the frame truncated
 * to 80 characters. Two rows could in principle share those 80 characters, but
 * the frame header carries a to-the-second timestamp, so a collision needs two
 * messages in the same second from the same sender — and the failure direction
 * is safe: a false match says "seen", which only ever suppresses a drop verdict.
 */
export function reconcileObserved(
  db: Database,
  cwd: string,
  logRoot?: string,
): { scanned: number; observed: number } {
  const rows = owedRows(db, cwd);
  if (rows.length === 0) return { scanned: 0, observed: 0 };

  const scan = scanObservedFrames(cwd, logRoot);
  if (scan === null) return { scanned: rows.length, observed: 0 };

  let observed = 0;
  for (const row of rows) {
    if (row.observedAt !== null) continue;
    for (const [payload, at] of scan.payloads) {
      if (!row.content.startsWith(payload)) continue;
      markObserved(db, row.seq, at);
      observed += 1;
      break;
    }
  }
  return { scanned: rows.length, observed };
}

/**
 * Owed rows this machine can PROVE the model never saw: unobserved, and
 * delivered while the client was demonstrably logging. A row delivered outside
 * the coverage window is unknown, not dropped, and is never returned.
 *
 * Call `reconcileObserved` first — this only reads what that wrote.
 */
export function droppedFrames(db: Database, cwd: string, logRoot?: string): InboxRow[] {
  const scan = scanObservedFrames(cwd, logRoot);
  if (scan === null) return [];
  return owedRows(db, cwd).filter(
    (r) =>
      r.observedAt === null &&
      r.deliveredAt !== null &&
      r.deliveredAt >= scan.windowFromMs &&
      r.deliveredAt <= scan.windowToMs,
  );
}
