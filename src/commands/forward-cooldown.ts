/**
 * Error-forward dedup gate.
 *
 * The heartbeat and scheduled-job forwarders push every non-zero exit straight
 * to Discord and Telegram. A *persistent* failure therefore reproduces one alert
 * per heartbeat interval, forever — and because each machine runs its own daemon
 * against its own server, one bug floods every server at once and reads like a
 * fleet-wide outage. (2026-08-19: three servers flooded with
 * `error (exit 1): No conversation found with session ID: …`; one bug ×3.)
 *
 * The fix is a cooldown, NOT a mute. This alert channel is how we find out the
 * fleet is down, so it has to keep working:
 *
 *   - exit 0              → always forwarded, untouched. No state, no dedup.
 *   - first failure       → forwarded immediately; a new breakage never waits.
 *   - repeat, in window   → suppressed and counted.
 *   - repeat, past window → forwarded once more, annotated with how many were
 *                           swallowed and how long the streak has run.
 *   - exit 0 for a label  → clears that label's streaks, so the next failure is
 *                           "first" again and alerts at once (flap recovery).
 *
 * Keyed per channel, so Discord and Telegram rate-limit independently, and per
 * (label + first stderr line), so two different breakages never mask each other.
 */

export interface ForwardGateResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface ForwardDecision {
  /** Whether the caller should actually deliver this result. */
  send: boolean;
  /** Suffix to append to the forwarded error text (streak summary, or ""). */
  note: string;
  /** How many identical results this signature has swallowed so far. */
  suppressed: number;
}

export interface ForwardGate {
  evaluate(
    channel: string,
    label: string,
    result: ForwardGateResult,
    now?: number,
  ): ForwardDecision;
  /** Drop all streak state (tests, and settings reloads that change the window). */
  reset(): void;
}

/** Key separator — a NUL can never appear in a label or a stderr line. */
const SEP = "\u0000";
const MAX_SIGNATURE_LEN = 200;

function pass(): ForwardDecision {
  return { send: true, note: "", suppressed: 0 };
}

/**
 * Stable identity for "the same error again": the label plus the first
 * non-empty stderr line, whitespace-collapsed and capped. The first line is
 * what carries the cause (`No conversation found with session ID: <uuid>`);
 * later lines are noise like `Shell cwd was reset to …`. An empty stderr
 * collapses to "Unknown", matching what the forwarder renders in that case.
 */
export function errorSignature(label: string, stderr: string): string {
  const firstLine =
    stderr
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "Unknown";
  return `${label}${SEP}${firstLine.replace(/\s+/g, " ").slice(0, MAX_SIGNATURE_LEN)}`;
}

/** Compact human duration for the streak note: "45s", "12m", "2h14m", "3d1h". */
export function formatStreak(ms: number): string {
  const totalMinutes = Math.floor(ms / 60_000);
  if (totalMinutes < 1) return `${Math.max(0, Math.floor(ms / 1000))}s`;
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return minutes > 0 ? `${hours}h${minutes}m` : `${hours}h`;
  return `${minutes}m`;
}

interface Streak {
  startedAt: number;
  lastSentAt: number;
  suppressed: number;
}

/**
 * @param cooldownMs window during which an identical failure is suppressed.
 *   `0` (or negative) disables the gate entirely — every result passes through,
 *   i.e. the pre-2026-08-19 behaviour, kept as a one-setting rollback lever.
 */
export function createForwardGate(cooldownMs: number): ForwardGate {
  const streaks = new Map<string, Streak>();

  return {
    reset() {
      streaks.clear();
    },
    evaluate(channel, label, result, now = Date.now()) {
      if (result.exitCode === 0) {
        // Recovery clears the streak, so a later relapse alerts at once instead
        // of being swallowed by a cooldown started before the thing recovered.
        const prefix = `${channel}${SEP}${label}${SEP}`;
        for (const key of [...streaks.keys()]) {
          if (key.startsWith(prefix)) streaks.delete(key);
        }
        return pass();
      }
      if (cooldownMs <= 0) return pass();

      const key = `${channel}${SEP}${errorSignature(label, result.stderr)}`;
      const prev = streaks.get(key);
      if (!prev) {
        streaks.set(key, { startedAt: now, lastSentAt: now, suppressed: 0 });
        return pass();
      }
      if (now - prev.lastSentAt < cooldownMs) {
        prev.suppressed += 1;
        return { send: false, note: "", suppressed: prev.suppressed };
      }

      const { suppressed } = prev;
      const age = formatStreak(now - prev.startedAt);
      const note =
        suppressed > 0
          ? `\n(still failing after ${age}; ${suppressed} identical alert${suppressed === 1 ? "" : "s"} suppressed)`
          : `\n(still failing after ${age})`;
      prev.lastSentAt = now;
      prev.suppressed = 0;
      return { send: true, note, suppressed };
    },
  };
}
