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
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";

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
  sessionKey: string;
  chatId: string;
  /** The Workflow "Transcript dir" — MUST be under ~/.claude/projects. */
  runDir: string;
  /** Workflow name for the status line (best-effort label). */
  label?: string;
  /** Post/edit the chat's live status line (the broker's editable egress). */
  postProgress: (chatId: string, text: string) => void | Promise<void>;
  /** Clear the chat's status line (unused on normal completion — see below). */
  clearStatus: (chatId: string) => void;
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
const DEFAULT_GRACE_MS = 30_000;
const DEFAULT_HARD_CAP_MS = 30 * 60_000;

/**
 * Tail `<runDir>/journal.jsonl` and relay "N/K agents done · elapsed" to the
 * chat's live status line. De-dupes (only posts when the numbers change). Stops
 * — leaving a final ✅ line — when the workflow completes (done===launched>0,
 * stable for one extra poll), the hard cap elapses, or the file disappears.
 *
 * It does NOT clearStatus on completion: the lane's own final `reply` clears the
 * status via the existing egress path, and the ✅ line is a useful last frame
 * until then. Returns a stop() handle (e.g. for broker shutdown / supersede).
 */
export function watchWorkflow(opts: WatchWorkflowOptions): WorkflowWatcher {
  const {
    sessionKey,
    chatId,
    runDir,
    label,
    postProgress,
    clearStatus,
    now = () => Date.now(),
    pollMs = DEFAULT_POLL_MS,
    graceMs = DEFAULT_GRACE_MS,
    hardCapMs = DEFAULT_HARD_CAP_MS,
  } = opts;
  void clearStatus; // intentionally not called on completion (see doc above)
  void sessionKey; // carried for log context / future platform routing

  const name = (label ?? "Workflow").trim() || "Workflow";
  const startedAt = now();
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

  const journalPath = join(resolve(runDir), "journal.jsonl");

  // De-dupe state: only post when (done, launched) changes.
  let lastDone = -1;
  let lastLaunched = -1;
  // Completion needs one EXTRA poll with no change after done===launched>0, so a
  // brief lull mid-run (all current agents done, next wave not yet started) isn't
  // mistaken for the end.
  let sawComplete = false;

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

  function finish(done: number): void {
    if (stopped) return;
    void Promise.resolve(postProgress(chatId, `✅ ${name} · ${done} agents done · ${elapsed()}`)).catch(
      () => {},
    );
    stop();
  }

  function tick(): void {
    if (stopped) return;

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
    if (now() - startedAt >= hardCapMs) {
      const counts = readCounts(journalPath);
      finish(counts?.done ?? (lastDone >= 0 ? lastDone : 0));
      return;
    }

    const counts = readCounts(journalPath);
    if (!counts) {
      // File vanished between existsSync and read: treat as done if we had progress.
      if (lastLaunched > 0) finish(Math.max(lastDone, 0));
      else stop();
      return;
    }

    const { done, launched } = counts;
    const changed = done !== lastDone || launched !== lastLaunched;
    if (changed) {
      lastDone = done;
      lastLaunched = launched;
      sawComplete = false; // any change resets the stability counter
      void Promise.resolve(
        postProgress(chatId, `🔬 ${name} · ${done}/${launched} agents done · ${elapsed()}`),
      ).catch(() => {});
      arm();
      return;
    }

    // No change this poll. If everything launched is done (and at least one
    // launched), require ONE stable poll before declaring completion.
    if (launched > 0 && done === launched) {
      if (sawComplete) {
        finish(done);
        return;
      }
      sawComplete = true;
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
