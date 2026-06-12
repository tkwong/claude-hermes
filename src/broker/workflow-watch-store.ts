/**
 * Durable store for active workflow-completion watches (#55).
 *
 * `watchWorkflow` watchers are in-memory, so a daemon restart while a lane's
 * background Workflow is still running loses the watch and never injects the
 * completion — the orphan-result bug recurs. This persists the minimal handle a
 * watch needs ({sessionKey, chatId, runDir, label, laneCwd, startedAt}); on boot
 * the broker re-arms each unfinished entry. Because completion is signalled by the
 * durable `<sessionDir>/workflows/<wfId>.json` result file, a re-armed watcher
 * detects an already-finished workflow on its next poll and injects immediately.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { hermesDir } from "../paths";

export interface PersistedWatch {
  sessionKey: string;
  chatId: string;
  runDir: string;
  label?: string;
  laneCwd: string;
  /** epoch ms when the watch was first armed — boot drops entries older than the cap. */
  startedAt: number;
}

export function workflowWatchStorePath(cwd?: string): string {
  return join(hermesDir(cwd ?? process.cwd()), "workflow-watches.json");
}

/** Atomically persist the full active-watch set (tmp + rename). Best-effort. */
export function saveWatches(watches: PersistedWatch[], cwd?: string): void {
  const path = workflowWatchStorePath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(watches), "utf8");
  renameSync(tmp, path);
}

/**
 * Load persisted watches, dropping malformed entries and any older than
 * `maxAgeMs` (a workflow running longer than the cap is treated as dead — re-
 * arming it would just churn). Never throws: a missing/corrupt file → [].
 */
export function loadWatches(
  maxAgeMs: number,
  now: number = Date.now(),
  cwd?: string,
): PersistedWatch[] {
  const path = workflowWatchStorePath(cwd);
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (w): w is PersistedWatch =>
        !!w &&
        typeof w === "object" &&
        typeof (w as PersistedWatch).chatId === "string" &&
        typeof (w as PersistedWatch).sessionKey === "string" &&
        typeof (w as PersistedWatch).runDir === "string" &&
        now - ((w as PersistedWatch).startedAt ?? 0) < maxAgeMs,
    );
  } catch {
    return [];
  }
}
