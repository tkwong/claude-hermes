import { describe, expect, test } from "bun:test";
import {
  createForwardGate,
  errorSignature,
  formatStreak,
  type ForwardGateResult,
} from "./forward-cooldown";

const MIN = 60_000;
const COOLDOWN = 30 * MIN;

function fail(stderr: string, exitCode = 1): ForwardGateResult {
  return { exitCode, stdout: "", stderr };
}

function ok(stdout = "HEARTBEAT_OK"): ForwardGateResult {
  return { exitCode: 0, stdout, stderr: "" };
}

/** The exact stderr the 2026-08-19 flood repeated, verified against the CLI. */
const STALE_SESSION =
  "No conversation found with session ID: 19fc14fb-9a6d-4af7-a5c6-a20e2cb29da1\n" +
  "Shell cwd was reset to /Users/benjaminwong/Projects/claude-hermes";

describe("errorSignature", () => {
  test("keys on the first non-empty stderr line, ignoring trailing noise", () => {
    const a = errorSignature("heartbeat", STALE_SESSION);
    const b = errorSignature(
      "heartbeat",
      "No conversation found with session ID: 19fc14fb-9a6d-4af7-a5c6-a20e2cb29da1\n" +
        "Shell cwd was reset to /somewhere/else",
    );
    expect(a).toBe(b);
  });

  test("different session ids are different problems, not one repeat", () => {
    expect(errorSignature("heartbeat", "No conversation found with session ID: aaa")).not.toBe(
      errorSignature("heartbeat", "No conversation found with session ID: bbb"),
    );
  });

  test("same stderr under different labels stays distinct", () => {
    expect(errorSignature("heartbeat", "boom")).not.toBe(errorSignature("job/dream", "boom"));
  });

  test("empty stderr collapses to the rendered fallback", () => {
    expect(errorSignature("heartbeat", "   \n  ")).toBe(errorSignature("heartbeat", "Unknown"));
  });
});

describe("formatStreak", () => {
  test("renders compact durations", () => {
    expect(formatStreak(45_000)).toBe("45s");
    expect(formatStreak(12 * MIN)).toBe("12m");
    expect(formatStreak(2 * 60 * MIN + 14 * MIN)).toBe("2h14m");
    expect(formatStreak(3 * 60 * MIN)).toBe("3h");
    expect(formatStreak(25 * 60 * MIN)).toBe("1d1h");
  });
});

describe("createForwardGate", () => {
  test("exit 0 always forwards, untouched — existing behaviour is unchanged", () => {
    const gate = createForwardGate(COOLDOWN);
    for (let i = 0; i < 50; i++) {
      const d = gate.evaluate("discord", "heartbeat", ok(), i * MIN);
      expect(d).toEqual({ send: true, note: "", suppressed: 0 });
    }
  });

  test("the first failure forwards immediately", () => {
    const gate = createForwardGate(COOLDOWN);
    expect(gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0).send).toBe(true);
  });

  test("the second identical failure is suppressed", () => {
    const gate = createForwardGate(COOLDOWN);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0);
    const second = gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 15 * MIN);
    expect(second.send).toBe(false);
    expect(second.suppressed).toBe(1);
  });

  test("a 15-minute heartbeat floods once, not 96 times a day", () => {
    const gate = createForwardGate(COOLDOWN);
    let sent = 0;
    // 24h of a 15-minute heartbeat, permanently broken.
    for (let i = 0; i < 96; i++) {
      if (gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), i * 15 * MIN).send) sent++;
    }
    expect(sent).toBe(1 + Math.floor((95 * 15) / 30));
    expect(sent).toBeLessThan(96);
  });

  test("once the cooldown lapses it forwards again, annotated with the streak", () => {
    const gate = createForwardGate(COOLDOWN);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 15 * MIN);
    const third = gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 31 * MIN);
    expect(third.send).toBe(true);
    expect(third.note).toContain("still failing after 31m");
    expect(third.note).toContain("1 identical alert suppressed");
  });

  test("the suppressed counter resets after each report", () => {
    const gate = createForwardGate(COOLDOWN);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 10 * MIN);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 20 * MIN);
    const report = gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 31 * MIN);
    expect(report.note).toContain("2 identical alerts suppressed");

    const next = gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 62 * MIN);
    expect(next.send).toBe(true);
    expect(next.note).toContain("still failing after 1h2m");
    expect(next.note).not.toContain("suppressed");
  });

  test("a different error forwards immediately even inside another's cooldown", () => {
    const gate = createForwardGate(COOLDOWN);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0);
    const other = gate.evaluate("discord", "heartbeat", fail("Claude API 529 overloaded"), MIN);
    expect(other.send).toBe(true);
  });

  test("channels rate-limit independently", () => {
    const gate = createForwardGate(COOLDOWN);
    expect(gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0).send).toBe(true);
    expect(gate.evaluate("telegram", "heartbeat", fail(STALE_SESSION), 0).send).toBe(true);
    expect(gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), MIN).send).toBe(false);
  });

  test("a recovery clears the streak so the next failure alerts at once", () => {
    const gate = createForwardGate(COOLDOWN);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0);
    expect(gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 5 * MIN).send).toBe(false);

    gate.evaluate("discord", "heartbeat", ok(), 10 * MIN);

    const relapse = gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 12 * MIN);
    expect(relapse.send).toBe(true);
    expect(relapse.note).toBe("");
  });

  test("a recovery on one label does not clear another label's streak", () => {
    const gate = createForwardGate(COOLDOWN);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0);
    gate.evaluate("discord", "job/dream", fail(STALE_SESSION), 0);

    gate.evaluate("discord", "job/dream", ok("done"), MIN);

    expect(gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 2 * MIN).send).toBe(false);
    expect(gate.evaluate("discord", "job/dream", fail(STALE_SESSION), 2 * MIN).send).toBe(true);
  });

  test("cooldown 0 disables the gate — every failure forwards (rollback lever)", () => {
    const gate = createForwardGate(0);
    for (let i = 0; i < 10; i++) {
      expect(gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), i * MIN).send).toBe(true);
    }
  });

  test("reset() drops all streaks", () => {
    const gate = createForwardGate(COOLDOWN);
    gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 0);
    expect(gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), MIN).send).toBe(false);
    gate.reset();
    expect(gate.evaluate("discord", "heartbeat", fail(STALE_SESSION), 2 * MIN).send).toBe(true);
  });

  test("an empty-stderr exit 1 ('Unknown') is deduped like any other error", () => {
    const gate = createForwardGate(COOLDOWN);
    expect(gate.evaluate("discord", "", fail(""), 0).send).toBe(true);
    expect(gate.evaluate("discord", "", fail(""), MIN).send).toBe(false);
  });
});
