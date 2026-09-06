import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Regression guard for the 2026-09-06 incident.
 *
 * `f05e1e0` (PR #95) added `meta.inbound_seq = seq` to the shim's inbound path
 * with `seq` typed `number`. Claude Code validates the `meta` of a
 * `notifications/claude/channel` notification as string-valued, so the number
 * failed validation and the WHOLE notification was discarded:
 *
 *   ProtocolError: Invalid params for notification notifications/claude/channel:
 *   meta.inbound_seq: Invalid input: expected string, received number
 *
 * The lane therefore never saw the inbound, never replied, and the row sat
 * `delivered` forever — which the reply-SLA watchdog turned into an endless
 * recycle (65 daemon respawns on the iMac).
 *
 * TypeScript could not catch it: `meta` is `Record<string, unknown>`.
 * The existing shim suite could not catch it either: it only inspects frames
 * carrying a request id, i.e. the *reply* direction, never the emitted
 * notification. Hence a source-level contract.
 *
 * See docs/INCIDENT-20260906-stuck-obligations-root-cause.md
 */

/** Claude Code's rule for channel-notification meta, as observed on the wire. */
function channelMetaViolations(meta: Record<string, unknown>): string[] {
  return Object.entries(meta)
    .filter(([, v]) => typeof v !== "string")
    .map(([k, v]) => `meta.${k}: expected string, received ${typeof v}`);
}

describe("channel notification meta is string-valued", () => {
  // --- the validator itself, with a negative control -----------------------
  // Without this pair, a red source scan below proves nothing: it could be a
  // checker that rejects everything.

  test("accepts the meta shape the shim emits when seq is stringified", () => {
    expect(
      channelMetaViolations({
        chat_id: "1545970842893029467",
        message_id: "1545972638650728559",
        user: "drfalcon5514",
        ts: "2026-09-06T01:43:20.341Z",
        inbound_seq: "1731",
      })
    ).toEqual([]);
  });

  test("rejects the exact payload that stalled seq 1731 on 2026-09-06", () => {
    // Byte-for-byte the pre-fix shape: every field a string except inbound_seq.
    expect(
      channelMetaViolations({
        chat_id: "1545970842893029467",
        inbound_seq: 1731,
      })
    ).toEqual(["meta.inbound_seq: expected string, received number"]);
  });

  // --- the guard that would have blocked f05e1e0 ---------------------------

  test("every meta assignment in the shim's inbound path stringifies", () => {
    const shim = readFileSync(join(import.meta.dir, "..", "shim", "channel-shim.ts"), "utf8");

    // `meta.<key> = <rhs>;` — the only way a value enters the outbound payload.
    const assignments = [...shim.matchAll(/\bmeta\.(\w+)\s*=(?!=)\s*([^;\n]+)/g)].map(([, key, rhs]) => ({
      key,
      rhs: rhs.trim(),
    }));

    // Guard the guard: if the shim is refactored so this pattern no longer
    // matches, the test must fail loudly rather than silently pass on zero rows.
    expect(assignments.length).toBeGreaterThan(0);

    const stringified = (rhs: string) => rhs.startsWith("String(") || /^[`'"]/.test(rhs);

    expect(assignments.filter((a) => !stringified(a.rhs)).map((a) => `meta.${a.key} = ${a.rhs}`)).toEqual([]);
  });
});
