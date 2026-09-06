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

/**
 * Comments are prose, not wire traffic: a doc comment that *describes* the bug
 * (`meta.inbound_seq = seq` as a number) must not read as a violation of it.
 * Strips block comments and whole-line `//` comments — never a trailing comment,
 * so a real assignment can never be hidden behind one.
 */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join("\n");
}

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
    const shim = codeOnly(readFileSync(join(import.meta.dir, "..", "shim", "channel-shim.ts"), "utf8"));

    // `meta.<key> = <rhs>;` — the only way a value enters the outbound payload.
    const assignments = [...shim.matchAll(/\bmeta\.(\w+)\s*=(?!=)\s*([^;\n]+)/g)].map(([, key, rhs]) => ({
      key,
      rhs: rhs.trim(),
    }));

    // Guard the guard: if the shim is refactored so this pattern no longer
    // matches, the test must fail loudly rather than silently pass on zero rows.
    expect(assignments.length).toBeGreaterThan(0);
    // ...and prove codeOnly() kept the code it was filtering around.
    expect(shim).toContain("function stringifyMeta(");

    const stringified = (rhs: string) => rhs.startsWith("String(") || /^[`'"]/.test(rhs);

    expect(assignments.filter((a) => !stringified(a.rhs)).map((a) => `meta.${a.key} = ${a.rhs}`)).toEqual([]);
  });
});

/**
 * The per-field fix above is correct but does not generalise: the next field
 * someone adds to the inbound meta reopens the exact same hole (a `source` field
 * was being added in a parallel branch the same week). So the shim now coerces
 * the WHOLE meta at its single emit choke point, and these tests pin that.
 *
 * The shim cannot simply be imported: it calls `server.connect(StdioServerTransport)`
 * at top level with no main guard, so an import boots an MCP server on the test's
 * stdio. It also cannot export the helper to a sibling module — `installChannelShim()`
 * publishes the shim with a single-file `copyFileSync`, so anything it imports would
 * be missing from the plugin cache. Hence: lift the real function body out of the
 * real file and exercise it.
 */
function loadStringifyMeta(): (m: Record<string, unknown>) => Record<string, string> {
  const shim = readFileSync(join(import.meta.dir, "..", "shim", "channel-shim.ts"), "utf8");
  const body = shim.match(/\nfunction stringifyMeta\([\s\S]*?\n\}\n/)?.[0];
  if (!body) throw new Error("stringifyMeta not found in channel-shim.ts");
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(body);
  return new Function(`${js}\nreturn stringifyMeta;`)();
}

describe("the shim coerces meta at the emit boundary", () => {
  test("doEmit is the only notification site, and it routes meta through stringifyMeta", () => {
    const shim = readFileSync(join(import.meta.dir, "..", "shim", "channel-shim.ts"), "utf8");

    // If a second emission path appears, coercing inside doEmit stops being enough.
    expect(shim.match(/server\s*\.notification\(/g) ?? []).toHaveLength(1);
    expect(shim).toContain("meta: stringifyMeta(meta)");
  });

  test("a number field can no longer stall a lane", () => {
    const stringifyMeta = loadStringifyMeta();

    // The literal 2026-09-06 payload, pre-fix.
    const out = stringifyMeta({ chat_id: "1545970842893029467", inbound_seq: 1731 });

    expect(out).toEqual({ chat_id: "1545970842893029467", inbound_seq: "1731" });
    expect(channelMetaViolations(out)).toEqual([]);
  });

  test("no value type survives as a non-string", () => {
    const stringifyMeta = loadStringifyMeta();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    const out = stringifyMeta({
      str: "kept",
      num: 0,
      bool: false,
      obj: { a: 1 },
      arr: [1, 2],
      fn: () => 1,
      circular,
    });

    expect(channelMetaViolations(out)).toEqual([]);
    // 0 and false must survive as text, not be dropped as falsy.
    expect(out.num).toBe("0");
    expect(out.bool).toBe("false");
    expect(out.obj).toBe('{"a":1}');
  });

  test('null and undefined are dropped rather than sent as "null"', () => {
    const stringifyMeta = loadStringifyMeta();

    const out = stringifyMeta({ chat_id: "c", reply_to: null, thread: undefined });

    expect(out).toEqual({ chat_id: "c" });
    expect("reply_to" in out).toBe(false);
  });
});
