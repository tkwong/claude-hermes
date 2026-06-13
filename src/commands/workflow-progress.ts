/**
 * Workflow-status relay (broker-side bridge).
 *
 * When a broker lane launches a multi-agent Workflow (ultracode), the channel
 * otherwise sees only a 'typing…' dot until the final reply — no live progress.
 * The Workflow tool returns a "Transcript dir" immediately (non-blocking); under
 * it the runtime writes `journal.jsonl`, one JSON object per line:
 *
 *   {"type":"started","key":"…","agentId":"…"}
 *   {"type":"result","key":"…","agentId":"…","result":…}
 *
 * Counting `started` vs `result` lines gives "K launched / N done". There is NO
 * phase or token field in the journal, so the relayed summary stays minimal:
 *   🔬 <label> · N/K agents done · <elapsed>
 *
 * WHY THE BROKER (not the lane's idle loop) does the relay: the lane is blocked
 * awaiting the Workflow's completion notification — it can't tail a file in the
 * meantime. The broker is a long-running daemon and already owns the editable
 * status-message egress (brokerProgress), so it tails the journal and edits one
 * status line in place. The lane just fires `workflow_watch` once and forgets.
 *
 * SECURITY: a lane supplies `runDir` as free text, so the broker must NOT read
 * arbitrary files. `watchWorkflow` refuses any runDir that doesn't resolve to an
 * absolute path UNDER ~/.claude/projects (a real Workflow transcript dir).
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

/** Root every legitimate Workflow transcript dir lives under. */
function projectsRoot(): string {
  return join(homedir(), ".claude", "projects");
}

/**
 * True iff `runDir` resolves to an absolute path strictly under
 * ~/.claude/projects. Rejects relative paths, the root itself, and any `..`
 * escape (resolve() normalizes `..`, then we require the projects-root prefix).
 */
export function isAllowedRunDir(runDir: string): boolean {
  if (typeof runDir !== "string" || runDir.length === 0) return false;
  const root = projectsRoot();
  const abs = resolve(runDir);
  return abs.startsWith(root + sep);
}

/**
 * Resolve the directory that actually contains `journal.jsonl`.
 *
 * A background `Workflow` FORKS the conversation into a SEPARATE claude session,
 * and the workflow executes (and writes its journal) under THAT fork's
 * `<projectsRoot>/<project>/<forkSessionId>/subagents/workflows/<wfId>` dir — not
 * under the lane session whose path the lane passed to `workflow_watch`. So the
 * lane-supplied runDir is frequently a "phantom" whose journal never appears.
 * When the passed dir has no journal, search the SIBLING session dirs of the same
 * project for the same `<wfId>` and return the one that has a journal. Falls back
 * to the passed dir unchanged. The search only ever looks inside the same project
 * dir (a child of projectsRoot), so it can't escape the sandbox; callers still
 * gate the PASSED dir via isAllowedRunDir before calling this.
 */
/** Split an absolute run dir `<sessionDir>/subagents/workflows/<wfId>` into its parts. */
function splitRunDir(abs: string): { sessionDir: string; wfId: string } | null {
  const marker = `${sep}subagents${sep}workflows${sep}`;
  const idx = abs.indexOf(marker);
  if (idx < 0) return null;
  const sessionDir = abs.slice(0, idx);
  const wfId = abs.slice(idx + marker.length).split(sep)[0];
  return wfId ? { sessionDir, wfId } : null;
}

export function resolveRunDir(runDir: string): string {
  const abs = resolve(runDir);
  if (existsSync(join(abs, "journal.jsonl"))) return abs;
  const parts = splitRunDir(abs);
  if (!parts) return abs;
  const projectDir = dirname(parts.sessionDir); // <projectsRoot>/<project>
  // Guard: projectDir must be a real project dir strictly under projectsRoot.
  if (!projectDir.startsWith(projectsRoot() + sep)) return abs;
  try {
    for (const entry of readdirSync(projectDir)) {
      const cand = join(projectDir, entry, "subagents", "workflows", parts.wfId);
      if (existsSync(join(cand, "journal.jsonl"))) return cand;
    }
  } catch {
    // projectDir unreadable — fall through to the passed dir.
  }
  return abs;
}

/**
 * The aggregated workflow-result file for a resolved run dir.
 *
 * The runtime writes `<sessionDir>/workflows/<wfId>.json` (a SIBLING of the
 * `subagents/` tree) ONLY when the workflow script returns — it carries
 * `status:"completed"`, the workflow's `.result` (the clean structured output),
 * `summary`, `agentCount`, etc. Its appearance is a DEFINITIVE terminal signal
 * (no false-positive between phases, unlike a journal `done===launched` lull),
 * and its `.result` is the synthesis source to hand the lane (far better than the
 * raw per-agent journal). Returns null if the run dir isn't a `…/subagents/
 * workflows/<wfId>` path. Given runDir `<sessionDir>/subagents/workflows/<wfId>`,
 * the result file is `<sessionDir>/workflows/<wfId>.json`.
 */
export function resultFileFor(resolvedRunDir: string): string | null {
  const parts = splitRunDir(resolve(resolvedRunDir));
  return parts ? join(parts.sessionDir, "workflows", `${parts.wfId}.json`) : null;
}

/**
 * True iff the aggregated result file is fully written and parseable — a poll can
 * catch it half-written (torn JSON). A successful JSON.parse with a
 * `status`/`result` key means the file is whole; a torn read returns false and we
 * re-poll, so the lane never gets pointed at garbage.
 */
function resultFileReady(path: string): boolean {
  try {
    const obj = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return !!obj && typeof obj === "object" && ("result" in obj || "status" in obj);
  } catch {
    return false; // missing / half-written — re-poll
  }
}

/** Counts parsed from a journal: done = result lines, launched = started lines. */
interface JournalCounts {
  done: number;
  launched: number;
}

/**
 * Parse `journal.jsonl` into started/result counts. Tolerant: a half-written
 * trailing line (the runtime appends live) or any non-JSON line is skipped, not
 * fatal — we re-read the whole file each poll, so a torn tail self-heals next
 * tick. Returns null only when the file can't be read at all.
 */
function readCounts(journalPath: string): JournalCounts | null {
  let raw: string;
  try {
    raw = readFileSync(journalPath, "utf8");
  } catch {
    return null;
  }
  let done = 0;
  let launched = 0;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue; // torn tail line; re-read next poll
    }
    const type = (obj as { type?: unknown })?.type;
    if (type === "result") done++;
    else if (type === "started") launched++;
  }
  return { done, launched };
}

/** Human elapsed: `2m51s` / `47s` / `1h3m`. */
export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m${s}s`;
  return `${s}s`;
}

export interface WatchWorkflowOptions {
  chatId: string;
  /** The Workflow "Transcript dir" — MUST be under ~/.claude/projects. */
  runDir: string;
  /** Workflow name for the status line (best-effort label). */
  label?: string;
  /** Post/edit the chat's live status line (the broker's editable egress). */
  postProgress: (chatId: string, text: string) => void | Promise<void>;
  /**
   * Fired EXACTLY ONCE on GENUINE completion — keyed on the runtime writing the
   * `<sessionDir>/workflows/<wfId>.json` result file (a definitive terminal
   * signal). NOT fired on the hard cap or a vanished journal: those are ambiguous
   * and firing would inject a premature "synthesize your result" prompt before
   * the result exists. `runDir` is the RESOLVED dir holding the journal;
   * `resultFile` is the aggregated result file (its `.result` is the synthesis source).
   */
  onComplete?: (info: { done: number; runDir: string; resultFile: string }) => void;
  /**
   * When the workflow was originally launched (epoch ms). A boot RE-ARM passes the
   * persisted original so the hard cap + elapsed display measure TRUE workflow age
   * across restarts, not per-boot age. Defaults to now.
   */
  startedAt?: number;
  /** Injectable clock (tests). */
  now?: () => number;
  /** Poll cadence; default ~4s. */
  pollMs?: number;
  /** How long to wait for journal.jsonl to appear before giving up. */
  graceMs?: number;
  /** Hard upper bound on a single watch. */
  hardCapMs?: number;
}

/** Handle returned by watchWorkflow; call stop() to cancel the watch. */
export interface WorkflowWatcher {
  stop: () => void;
}

const DEFAULT_POLL_MS = 4000;
const DEFAULT_GRACE_MS = 60_000;
// Generous backstop: ultracode research workflows routinely run 30–90 min, and a
// too-low cap would stop the watch (and forfeit the completion injection) before
// the workflow finishes. The watcher is a cheap unref'd 4s-poll timer, so a high
// cap costs nothing; genuine completion fires (on the result file) long before
// this in practice.
const DEFAULT_HARD_CAP_MS = 4 * 60 * 60_000;

/**
 * Tail `<runDir>/journal.jsonl` and relay "N/K agents done · elapsed" to the
 * chat's live status line. De-dupes (only posts when the numbers change). Stops
 * — leaving a final ✅ line — when the result file appears, or quietly on the
 * hard cap / a vanished journal.
 *
 * It does NOT clear the chat status line on completion: the lane's own final
 * `reply` clears it via the existing egress path, and the ✅ line is a useful
 * last frame until then. Returns a stop() handle (broker shutdown / supersede).
 */
export function watchWorkflow(opts: WatchWorkflowOptions): WorkflowWatcher {
  const {
    chatId,
    runDir,
    label,
    postProgress,
    onComplete,
    now = () => Date.now(),
    pollMs = DEFAULT_POLL_MS,
    graceMs = DEFAULT_GRACE_MS,
    hardCapMs = DEFAULT_HARD_CAP_MS,
  } = opts;

  const name = (label ?? "Workflow").trim() || "Workflow";
  const startedAt = opts.startedAt ?? now();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  // SECURITY: refuse a runDir outside ~/.claude/projects — a lane must not make
  // the broker read arbitrary files. No timer is ever armed.
  if (!isAllowedRunDir(runDir)) {
    void Promise.resolve(
      postProgress(chatId, `⚠️ ${name}: refused to watch (run dir not under ~/.claude/projects)`),
    ).catch(() => {});
    return { stop: () => {} };
  }

  // The journal may live under a FORK's session dir (see resolveRunDir). Re-resolve
  // each poll until we lock onto a real journal, then stay pinned to it. Once
  // locked, resultFile is the terminal-completion artifact for that same session.
  let resolvedRunDir = resolve(runDir);
  let journalPath = join(resolvedRunDir, "journal.jsonl");
  let journalLocked = existsSync(journalPath);
  let resultFile: string | null = journalLocked ? resultFileFor(resolvedRunDir) : null;

  // De-dupe state: only post when (done, launched) changes.
  let lastDone = -1;
  let lastLaunched = -1;

  function elapsed(): string {
    return formatElapsed(now() - startedAt);
  }

  function stop(): void {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  /**
   * GENUINE completion (the result file appeared): post the ✅ line, signal
   * onComplete EXACTLY once (stop() below blocks re-entry; the broker also dedups
   * on a deterministic id), stop.
   */
  function finishComplete(done: number, readyResultFile: string): void {
    if (stopped) return;
    void Promise.resolve(postProgress(chatId, `✅ ${name} · ${done} agents done · ${elapsed()}`)).catch(
      () => {},
    );
    try {
      onComplete?.({ done, runDir: resolvedRunDir, resultFile: readyResultFile });
    } catch {
      // A throwing completion callback must not tear down the watcher.
    }
    stop();
  }

  function tick(): void {
    if (stopped) return;

    // Re-resolve the journal location until we lock onto a real one (the workflow
    // often forks into a sibling session dir — see resolveRunDir). On lock, derive
    // the result file for that same session.
    if (!journalLocked) {
      resolvedRunDir = resolveRunDir(runDir);
      journalPath = join(resolvedRunDir, "journal.jsonl");
      if (existsSync(journalPath)) {
        journalLocked = true;
        resultFile = resultFileFor(resolvedRunDir);
      }
    }

    // COMPLETION: the runtime writes the aggregated result file ONLY when the
    // workflow script returns — a definitive terminal signal, immune to the
    // between-phases `done===launched` false-positive. Check it FIRST (even past
    // the hard cap) so a long-but-finished workflow still injects its result.
    if (resultFile !== null && resultFileReady(resultFile)) {
      finishComplete(readCounts(journalPath)?.done ?? Math.max(lastDone, 0), resultFile);
      return;
    }

    // Journal must appear within the grace window, else give up quietly (the
    // lane may have passed a bad dir, or the workflow never started).
    if (!existsSync(journalPath)) {
      if (now() - startedAt >= graceMs) {
        stop();
        return;
      }
      arm();
      return;
    }

    // Hard cap: a runaway / never-completing workflow can't pin a watcher forever.
    // Stop live updates but NEVER signal completion here — the workflow may still
    // be running, and a premature synthesis injection would dedup-block the real
    // completion. The result-file check above still wins if it finished.
    if (now() - startedAt >= hardCapMs) {
      void Promise.resolve(
        postProgress(chatId, `⌛ ${name} · still running after ${elapsed()} (stopped live updates)`),
      ).catch(() => {});
      stop();
      return;
    }

    // Live progress from the journal (the result file isn't there yet). Only post
    // when the (done, launched) counts change, so unchanged polls don't spam.
    const counts = readCounts(journalPath);
    if (counts && (counts.done !== lastDone || counts.launched !== lastLaunched)) {
      lastDone = counts.done;
      lastLaunched = counts.launched;
      void Promise.resolve(
        postProgress(chatId, `🔬 ${name} · ${counts.done}/${counts.launched} agents done · ${elapsed()}`),
      ).catch(() => {});
    }
    arm();
  }

  function arm(): void {
    if (stopped) return;
    timer = setTimeout(tick, pollMs);
    timer.unref?.();
  }

  // First poll on the next tick (gives the journal a moment to appear).
  arm();
  return { stop };
}
