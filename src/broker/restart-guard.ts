// Persistent self-exit circuit breaker (restart-storm brake).
//
// The fleet-IPC watchdog and the REST watchdog both recover by `process.exit(1)`
// so launchd respawns a clean daemon. That is the right move for a TRANSIENT wedge.
// But if the root cause is NOT cleared by a fresh process (Discord outage, corrupt
// state, a persistent network block, a systemic bug), the daemon exits → launchd
// respawns after ThrottleInterval (15s) → it hits the same condition → exits again,
// forever — each cycle killing every lane and paying full cold-start. launchd has no
// give-up-after-N. This guard is that missing brake.
//
// It must PERSIST across restarts: each exit wipes process memory, so an in-memory
// counter would always read zero. We record exit timestamps to a small JSON file and,
// on each new watchdog trigger, count how many we've done in a rolling window. Past
// the cap, the next trigger does NOT exit — the caller alerts the operator and stays
// up (degraded). Better a known-degraded daemon the human is told about than an
// infinite fleet-killing restart loop.

import { readFileSync, writeFileSync } from "node:fs";

const DEFAULT_WINDOW_MS = 10 * 60_000;
const DEFAULT_MAX_EXITS = 3;

export interface RestartGuardOptions {
  /** Disk path for the persisted exit-timestamp log. */
  path: string;
  /** Rolling window; exits older than this are pruned. Default 10 min. */
  windowMs?: number;
  /** Max self-exits allowed within the window before suppression. Default 3. */
  maxExits?: number;
  /** Clock injection for tests. Defaults to Date.now. */
  now?: () => number;
}

export interface RestartGuard {
  /**
   * Call at a watchdog self-exit decision point. Returns true if the caller should
   * proceed to `process.exit` (and records it); false if the storm cap is hit and
   * the caller must NOT exit (alert + stay up instead).
   */
  requestSelfExit(): boolean;
}

export function createRestartGuard(opts: RestartGuardOptions): RestartGuard {
  const windowMs = opts.windowMs ?? DEFAULT_WINDOW_MS;
  const maxExits = opts.maxExits ?? DEFAULT_MAX_EXITS;
  const now = opts.now ?? (() => Date.now());

  // Prior exit timestamps within the window. A missing or corrupt file means no
  // prior exits — fail OPEN (allow the recovery exit) rather than wedging the brake.
  function recentExits(t: number): number[] {
    try {
      const parsed: unknown = JSON.parse(readFileSync(opts.path, "utf8"));
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (n): n is number => typeof n === "number" && Number.isFinite(n) && n > t - windowMs && n <= t,
      );
    } catch {
      return [];
    }
  }

  return {
    requestSelfExit(): boolean {
      const t = now();
      const recent = recentExits(t);
      if (recent.length >= maxExits) {
        // Storm cap hit — do NOT record (we're not exiting) so the count can decay
        // out of the window and self-recovery resumes once the storm passes.
        return false;
      }
      try {
        writeFileSync(opts.path, JSON.stringify([...recent, t]));
      } catch {
        // Can't persist → still allow the exit (recovery beats a stuck brake).
      }
      return true;
    },
  };
}
