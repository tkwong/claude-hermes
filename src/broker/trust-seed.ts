/**
 * Pre-seed Claude Code's per-project trust flag for cwds the operator has ALREADY
 * mapped into hermes settings.
 *
 * Why this exists (2026-08-23, #browser-pool): a cold-spawned lane whose cwd Claude
 * Code has never seen lands on the interactive "Is this a project you trust?" menu.
 * A hermes lane has no TTY and no human at it, so nobody presses a key: the shim
 * never says hello, the inbox row sits `pending`, and the connect-timeout watchdogs
 * respawn straight back into the same dialog. `--dangerously-skip-permissions` does
 * NOT cover this (verified: a lane already running in bypass mode still got the
 * dialog) — the trust decision is stored per project in `~/.claude.json`, not in the
 * permission mode.
 *
 * Mapping a cwd into `discord.channelDirectories` / `telegram.groupDirectories` IS
 * the operator's trust decision for that directory: they typed the path into their
 * own settings file. So recording it where Claude Code looks removes an interactive
 * step that can only ever wedge us. We seed ONLY those mapped cwds plus the
 * daemon's own cwd (the fallback every unmapped lane runs in — start.ts passes it)
 * — never a blanket "trust everything", and never a directory hermes has not been
 * pointed at.
 *
 * Concurrency: `~/.claude.json` is one file rewritten wholesale by every running
 * Claude, and this machine typically has 5–8 lanes live. A naive read-modify-write
 * would lose whichever instance wrote last. Claude Code guards it with a
 * proper-lockfile at `<config>.lock` — a DIRECTORY created with mkdir(2) as the
 * atomic primitive, mtime-refreshed while held, considered stale after ~10s — and
 * re-reads the file under that lock before writing. This module takes the SAME lock
 * with the same semantics, so the two interleave safely rather than clobbering.
 *
 * Everything here is best-effort: a lock we cannot get, a file we cannot parse, a
 * rename that fails — all of it degrades to "leave the config alone", which is
 * exactly the pre-existing behaviour. It must never take down daemon boot.
 */

import { chmod, mkdir, readFile, realpath, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** Claude Code's proper-lockfile default (`stale: 1e4`). Match it exactly. */
const DEFAULT_STALE_MS = 10_000;
const DEFAULT_ATTEMPTS = 12;
const DEFAULT_RETRY_MS = 120;

/** The 9 keys every project entry in ~/.claude.json carries (Claude Code 2.1.x). */
function defaultProjectEntry(): Record<string, unknown> {
  return {
    allowedTools: [],
    mcpContextUris: [],
    mcpServers: {},
    enabledMcpjsonServers: [],
    disabledMcpjsonServers: [],
    hasTrustDialogAccepted: true,
    projectOnboardingSeenCount: 0,
    hasClaudeMdExternalIncludesApproved: false,
    hasClaudeMdExternalIncludesWarningShown: false,
  };
}

export interface SeedTrustOptions {
  /** Defaults to `$CLAUDE_CONFIG_DIR/.claude.json` or `~/.claude.json`. */
  configPath?: string;
  /** Lock staleness threshold; must match Claude Code's (10s) in production. */
  staleMs?: number;
  /** Lock acquisition attempts before giving up. */
  attempts?: number;
  /** Delay between attempts. */
  retryMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
}

export interface SeedTrustResult {
  /** Paths whose trust flag this call flipped to true. */
  seeded: string[];
  /** Paths that were already trusted (no write needed for them). */
  alreadyTrusted: string[];
  /** True when the config was left exactly as found (nothing to do, or we bailed). */
  unchanged: boolean;
  /** Set when the seed could not run; the config is untouched. */
  reason?: string;
}

function configPathDefault(): string {
  const dir = process.env.CLAUDE_CONFIG_DIR;
  return dir ? join(dir, ".claude.json") : join(homedir(), ".claude.json");
}

const sleepDefault = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Acquire the proper-lockfile-compatible lock for `configPath`. Returns true when
 * held (caller MUST release), false when it could not be taken.
 *
 * Stale-breaking mirrors proper-lockfile: a lock directory whose mtime is older than
 * `staleMs` belonged to a process that died mid-write, so remove it and retry. The
 * live holder refreshes its mtime every `staleMs/2`, so a healthy Claude never looks
 * stale. Two breakers can in principle race here — proper-lockfile has the same
 * window, and the only way to reach it is a crashed writer, so we accept it rather
 * than invent an incompatible protocol.
 */
async function acquireLock(
  lockPath: string,
  o: Required<Pick<SeedTrustOptions, "staleMs" | "attempts" | "retryMs" | "sleep" | "now" | "log">>,
): Promise<boolean> {
  for (let i = 0; i < o.attempts; i++) {
    try {
      await mkdir(lockPath);
      return true;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        o.log(`trust-seed: cannot create lock ${lockPath}: ${String(e)}`);
        return false;
      }
      try {
        const st = await stat(lockPath);
        if (st.mtimeMs < o.now() - o.staleMs) {
          o.log(`trust-seed: breaking stale config lock (age ${Math.round((o.now() - st.mtimeMs) / 1000)}s)`);
          await rmdir(lockPath).catch(() => undefined);
          continue; // retry immediately after breaking
        }
      } catch {
        // The holder released between mkdir and stat — just retry.
      }
      await o.sleep(o.retryMs);
    }
  }
  return false;
}

/**
 * Record `hasTrustDialogAccepted: true` for each of `cwds` in Claude Code's global
 * config, under Claude Code's own lock. Idempotent: a path already trusted costs
 * nothing, and when every path is already trusted the file is not rewritten at all.
 *
 * Each cwd is seeded under both the path as configured and its realpath when they
 * differ — Claude Code keys `projects` by the resolved cwd it was launched in, and
 * on macOS a mapped path under a symlinked parent (`/tmp`, an external volume)
 * resolves to something else entirely.
 */
export async function seedTrustedProjects(
  cwds: Iterable<string>,
  opts: SeedTrustOptions = {},
): Promise<SeedTrustResult> {
  const configPath = opts.configPath ?? configPathDefault();
  const o = {
    staleMs: opts.staleMs ?? DEFAULT_STALE_MS,
    attempts: opts.attempts ?? DEFAULT_ATTEMPTS,
    retryMs: opts.retryMs ?? DEFAULT_RETRY_MS,
    sleep: opts.sleep ?? sleepDefault,
    now: opts.now ?? Date.now,
    log: opts.log ?? (() => undefined),
  };

  // Resolve + de-dup the target set BEFORE taking the lock, so the critical
  // section is as short as possible.
  const targets = new Set<string>();
  for (const raw of cwds) {
    const cwd = typeof raw === "string" ? raw.trim() : "";
    if (!cwd || !cwd.startsWith("/")) continue; // relative/blank mappings are not real cwds
    targets.add(cwd);
    try {
      const real = await realpath(cwd);
      if (real && real !== cwd) targets.add(real);
    } catch {
      // Not on disk (yet) — still seed the configured spelling.
    }
  }
  if (targets.size === 0) return { seeded: [], alreadyTrusted: [], unchanged: true };

  const lockPath = `${configPath}.lock`;
  if (!(await acquireLock(lockPath, o))) {
    const reason = `could not acquire ${lockPath} after ${o.attempts} attempts`;
    o.log(`trust-seed: skipped — ${reason}`);
    return { seeded: [], alreadyTrusted: [], unchanged: true, reason };
  }

  try {
    let text: string;
    try {
      text = await readFile(configPath, "utf8");
    } catch (e) {
      const reason = `config unreadable (${(e as NodeJS.ErrnoException).code ?? String(e)})`;
      o.log(`trust-seed: skipped — ${reason}`);
      return { seeded: [], alreadyTrusted: [], unchanged: true, reason };
    }
    let cfg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
      cfg = parsed as Record<string, unknown>;
    } catch (e) {
      // Claude Code has its own parse-error repair path — do NOT fight it by
      // writing over a file we could not read.
      const reason = `config unparseable: ${String(e)}`;
      o.log(`trust-seed: skipped — ${reason}`);
      return { seeded: [], alreadyTrusted: [], unchanged: true, reason };
    }

    const projects = (cfg.projects && typeof cfg.projects === "object" && !Array.isArray(cfg.projects)
      ? (cfg.projects as Record<string, Record<string, unknown>>)
      : {});
    const seeded: string[] = [];
    const alreadyTrusted: string[] = [];
    for (const cwd of targets) {
      const entry = projects[cwd];
      if (entry && typeof entry === "object" && entry.hasTrustDialogAccepted === true) {
        alreadyTrusted.push(cwd);
        continue;
      }
      if (entry && typeof entry === "object") entry.hasTrustDialogAccepted = true;
      else projects[cwd] = defaultProjectEntry();
      seeded.push(cwd);
    }
    if (seeded.length === 0) return { seeded: [], alreadyTrusted, unchanged: true };
    cfg.projects = projects;

    // Atomic replace, same shape Claude Code writes (2-space JSON) so a diff of the
    // file after our write shows only the flags we touched.
    const tmp = `${configPath}.hermes-trust.${process.pid}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
      try {
        const st = await stat(configPath);
        await chmod(tmp, st.mode & 0o777);
      } catch {
        // keep 0600 — strictly no wider than the original
      }
      await rename(tmp, configPath);
    } catch (e) {
      await rm(tmp, { force: true }).catch(() => undefined);
      const reason = `write failed: ${String(e)}`;
      o.log(`trust-seed: ${reason}`);
      return { seeded: [], alreadyTrusted, unchanged: true, reason };
    }
    o.log(`trust-seed: recorded trust for ${seeded.length} mapped cwd(s): ${seeded.join(", ")}`);
    return { seeded, alreadyTrusted, unchanged: false };
  } finally {
    await rmdir(lockPath).catch(() => undefined);
  }
}
