/**
 * Transport-independent escalation for a DEGRADED daemon (staying up, broken).
 *
 * The 2026-08-30 outage: the restart-storm brake suppressed the REST watchdog's
 * self-exit, and the ONLY user-visible alert on that path was a
 * `sendMessageToUser(...)` — a Discord REST call, i.e. the exact subsystem that
 * was wedged — wrapped in `.catch(() => {})`. So the alert could not possibly
 * arrive, and its failure was not even logged. The operator found out ~7 h later
 * from a third party.
 *
 * Rules this module enforces:
 *  1. The SENTINEL FILE is written FIRST and always. It needs no network, so it
 *     is the one channel that cannot be taken out by the failure it reports.
 *     An external watcher (launchd job, monitoring, a human) can see it.
 *  2. Telegram is tried BEFORE Discord. A poisoned Bun keep-alive pool for
 *     discord.com does not stop api.telegram.org — a different host, and
 *     telegram.ts sends `Connection: close`, so it never shares a pooled socket.
 *  3. NOTHING is swallowed. Every channel's outcome is logged, including the
 *     sentinel write. A silent alert path is what caused the outage.
 */

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { hermesDir } from "../paths";

export type ChannelOutcome = "ok" | "failed" | "unavailable";

export interface DegradedAlertChannels {
  /** Preferred: a transport independent of whatever failed. */
  telegram?: ((text: string) => Promise<unknown>) | null;
  /** Last resort — on a REST wedge this IS the broken subsystem. */
  discord?: ((text: string) => Promise<unknown>) | null;
}

export interface DegradedAlertResult {
  /** Sentinel file written (the channel that cannot be silenced by the fault). */
  sentinel: boolean;
  telegram: ChannelOutcome;
  discord: ChannelOutcome;
}

export interface DegradedAlertOptions {
  /** Short slug identifying the watchdog, e.g. "rest-watchdog". */
  reason: string;
  /** Operator-facing message, sent verbatim on every live channel. */
  text: string;
  channels?: DegradedAlertChannels;
  /** Workspace root; defaults to process.cwd(). Ignored when sentinelPath is set. */
  cwd?: string;
  /** Explicit sentinel path (tests). */
  sentinelPath?: string;
  /** Log sink; defaults to console.error. */
  log?: (line: string) => void;
  /** Clock injection for deterministic tests. */
  now?: () => number;
}

/** Path of the degraded sentinel for a workspace. */
export function degradedSentinelPath(cwd?: string): string {
  return join(hermesDir(cwd ?? process.cwd()), "degraded.json");
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Record + broadcast a degraded state. Never throws: an escalation path that can
 * itself fail loudly is no better than one that fails silently.
 */
export async function emitDegradedAlert(opts: DegradedAlertOptions): Promise<DegradedAlertResult> {
  const log = opts.log ?? ((line: string) => console.error(line));
  const now = opts.now ?? (() => Date.now());
  const path = opts.sentinelPath ?? degradedSentinelPath(opts.cwd);
  const result: DegradedAlertResult = {
    sentinel: false,
    telegram: "unavailable",
    discord: "unavailable",
  };

  // 1. Sentinel first — no network, so the fault being reported cannot suppress it.
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(
      path,
      `${JSON.stringify(
        {
          reason: opts.reason,
          text: opts.text,
          at: new Date(now()).toISOString(),
          pid: process.pid,
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    result.sentinel = true;
  } catch (err) {
    log(`[degraded] sentinel write FAILED (${path}): ${errText(err)}`);
  }

  // 2. Telegram before Discord — see rule 2 above. Sequential so a wedged Discord
  //    send hanging to its deadline cannot delay the independent transport.
  const order: Array<"telegram" | "discord"> = ["telegram", "discord"];
  for (const name of order) {
    const send = opts.channels?.[name];
    if (!send) continue;
    try {
      await send(opts.text);
      result[name] = "ok";
    } catch (err) {
      result[name] = "failed";
      log(`[degraded] ${name} alert FAILED: ${errText(err)}`);
    }
  }

  log(
    `[degraded] ${opts.reason}: sentinel=${result.sentinel ? path : "FAILED"} ` +
      `telegram=${result.telegram} discord=${result.discord}`,
  );
  return result;
}

/**
 * Drop a stale sentinel. Called at a successful boot: launchd respawning us means
 * the self-exit path worked, so any previous degraded state is over. A sentinel
 * that outlives its outage would train the operator to ignore it.
 */
export function clearDegradedSentinel(cwd?: string, sentinelPath?: string): boolean {
  const path = sentinelPath ?? degradedSentinelPath(cwd);
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Drop the sentinel only if THIS watchdog is the one that wrote it.
 *
 * 2026-09-01: the boot clear above already handles "the process died and came
 * back". It does nothing for the other half — a watchdog that escalated, stayed
 * up, and then recovered in place. mini carried a telegram-watchdog sentinel
 * for ~6 h after Telegram had resumed polling, which is the same
 * train-the-operator-to-ignore-it failure the boot clear exists to prevent.
 *
 * The reason check is load-bearing: one file is shared by every watchdog, so an
 * unconditional clear on Telegram recovery would post a false all-clear for a
 * REST outage still in progress. Anything we cannot positively identify as ours
 * — absent, unreadable, someone else's — is left exactly where it is.
 */
export function clearDegradedSentinelIfReason(
  reason: string,
  cwd?: string,
  sentinelPath?: string,
): boolean {
  const path = sentinelPath ?? degradedSentinelPath(cwd);
  try {
    const saved = JSON.parse(readFileSync(path, "utf8")) as { reason?: unknown };
    if (saved.reason !== reason) return false;
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}
