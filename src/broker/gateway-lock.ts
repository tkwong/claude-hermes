// Token-scoped GLOBAL single-flight for the messaging gateway (#79).
//
// The broker's socket-probe single-flight (ipc.ts) is CWD-scoped: the socket
// path AND the daemon registry are keyed by cwd, so it only stops a second
// broker in the SAME cwd. But a dev daemon (cwd = the repo `~/Projects/
// claude-hermes`) and the deployed daemon (cwd = `~/Projects/claudehermes`)
// each open a Discord gateway with the SAME bot token → duplicate replies,
// gateway session fights, stale-registry mute (the live "two-daemon wedge"). A
// cwd-scoped guard cannot see across cwds.
//
// This guard is keyed by the TOKEN (hashed) in a cwd-INDEPENDENT location, so
// both daemons resolve the SAME lock file (see paths.gatewayLockFile). At
// gateway start the daemon CLAIMS the lock (writes its pid); if a DIFFERENT,
// still-LIVE pid already holds it the claim is REFUSED and the caller must not
// start the gateway. A stale lock left by a dead pid (a `kill -9` skips the
// shutdown unlink) is reclaimed.
//
// Liveness is injectable (defaults to `process.kill(pid, 0)`) and the path is
// injected, so the decision is a pure-ish function testable without touching
// real processes or files outside a tmp dir — the same seam idiom as
// restart-guard.ts (`now`) and daemon-registry.ts (`kill`). Like the
// socket-probe this is read-then-act: a genuine SIMULTANEOUS double-boot can
// still race, but the real case (two daemons started at different times) is
// fully covered.

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface GatewayLockOptions {
  /** Absolute path to the token-scoped lock file (resolve via paths.gatewayLockFile). */
  path: string;
  /** This daemon's pid — injected for tests; production passes process.pid. */
  selfPid: number;
  /**
   * Liveness probe: true if `pid` is a live process. Defaults to
   * `process.kill(pid, 0)` semantics (ESRCH ⇒ dead ⇒ false; EPERM ⇒ exists but
   * not signalable ⇒ alive). Injected so tests never signal a real process.
   */
  isAlive?: (pid: number) => boolean;
}

export interface GatewayClaimResult {
  /** True if this daemon now owns the lock (freshly claimed or already ours). */
  ok: boolean;
  /** When ok=false, the live foreign pid currently holding the lock. */
  heldBy?: number;
}

/** Mirrors daemon-registry.ts liveness: ESRCH ⇒ dead; EPERM ⇒ alive. */
function defaultIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** The pid recorded in the lock file, or null if the file is missing/corrupt. */
function readHolder(path: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null; // no lock file
  }
  const pid = Number.parseInt(raw.trim(), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Write our pid to the lock file atomically (write-tmp + rename). */
function writeHolder(path: string, pid: number): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp.${pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    writeFileSync(tmp, `${pid}\n`, "utf8");
    renameSync(tmp, path);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}

/**
 * Claim the token-scoped gateway lock for this daemon. Refuses (ok:false) ONLY
 * when a DIFFERENT, still-LIVE pid already holds it; a missing file, a corrupt
 * file, a stale dead-pid lock, or our own pid all claim successfully (write our
 * pid, ok:true).
 */
export function claimGatewayLock(opts: GatewayLockOptions): GatewayClaimResult {
  const isAlive = opts.isAlive ?? defaultIsAlive;
  const holder = readHolder(opts.path);
  if (holder !== null && holder !== opts.selfPid && isAlive(holder)) {
    return { ok: false, heldBy: holder };
  }
  writeHolder(opts.path, opts.selfPid);
  return { ok: true };
}

/**
 * Release the lock on shutdown — but ONLY if we still own it (the file holds our
 * pid). A daemon that REFUSED the claim must never unlink the live incumbent's
 * lock; nor may a token-rotated daemon delete its successor's. Best-effort.
 */
export function releaseGatewayLock(opts: Omit<GatewayLockOptions, "isAlive">): void {
  if (readHolder(opts.path) !== opts.selfPid) return; // not ours (or gone) — leave it
  try {
    unlinkSync(opts.path);
  } catch {
    // best-effort — a missing file is already released
  }
}
