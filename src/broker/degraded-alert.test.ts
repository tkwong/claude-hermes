import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearDegradedSentinel,
  clearDegradedSentinelIfReason,
  degradedSentinelPath,
  emitDegradedAlert,
} from "./degraded-alert";

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "hermes-degraded-"));
  dirs.push(d);
  return d;
}

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("degraded alert", () => {
  test("writes the sentinel even when EVERY network channel is dead", async () => {
    // The 2026-08-30 case: the alert transport is the wedged subsystem. The
    // sentinel must still land — it is the only channel the fault cannot silence.
    const sentinelPath = join(tmp(), "nested", "degraded.json");
    const lines: string[] = [];
    const res = await emitDegradedAlert({
      reason: "rest-watchdog",
      text: "wedged",
      sentinelPath,
      log: (l) => lines.push(l),
      now: () => 1_700_000_000_000,
      channels: {
        telegram: () => Promise.reject(new Error("tg down")),
        discord: () => Promise.reject(new Error("Unable to connect")),
      },
    });

    expect(res.sentinel).toBe(true);
    expect(res.telegram).toBe("failed");
    expect(res.discord).toBe("failed");
    expect(existsSync(sentinelPath)).toBe(true);
    const saved = JSON.parse(readFileSync(sentinelPath, "utf8")) as Record<string, unknown>;
    expect(saved.reason).toBe("rest-watchdog");
    expect(saved.text).toBe("wedged");
    expect(saved.at).toBe("2023-11-14T22:13:20.000Z");
  });

  test("logs every channel failure instead of swallowing it", async () => {
    // The old code was `.catch(() => {})` — a failed alert left NO trace at all.
    const lines: string[] = [];
    await emitDegradedAlert({
      reason: "fleet-ipc",
      text: "silent fleet",
      sentinelPath: join(tmp(), "degraded.json"),
      log: (l) => lines.push(l),
      channels: { discord: () => Promise.reject(new Error("Unable to connect")) },
    });
    expect(lines.some((l) => l.includes("discord alert FAILED") && l.includes("Unable to connect"))).toBe(
      true
    );
    expect(lines.some((l) => l.includes("[degraded] fleet-ipc:"))).toBe(true);
  });

  test("tries Telegram BEFORE Discord (independent transport first)", async () => {
    const order: string[] = [];
    const res = await emitDegradedAlert({
      reason: "rest-watchdog",
      text: "hi",
      sentinelPath: join(tmp(), "degraded.json"),
      log: () => {},
      channels: {
        telegram: async () => {
          order.push("telegram");
        },
        discord: async () => {
          order.push("discord");
        },
      },
    });
    expect(order).toEqual(["telegram", "discord"]);
    expect(res.telegram).toBe("ok");
    expect(res.discord).toBe("ok");
  });

  test("an unconfigured channel reports unavailable, not failed", async () => {
    const res = await emitDegradedAlert({
      reason: "rest-watchdog",
      text: "hi",
      sentinelPath: join(tmp(), "degraded.json"),
      log: () => {},
      channels: { telegram: null, discord: undefined },
    });
    expect(res.telegram).toBe("unavailable");
    expect(res.discord).toBe("unavailable");
  });

  test("a sentinel write failure does not throw and is reported", async () => {
    // Path collides with a FILE used as a directory → mkdirSync throws.
    const base = tmp();
    const blocker = join(base, "blocker");
    writeFileSync(blocker, "x", "utf8");
    const lines: string[] = [];
    const res = await emitDegradedAlert({
      reason: "rest-watchdog",
      text: "hi",
      sentinelPath: join(blocker, "degraded.json"),
      log: (l) => lines.push(l),
      channels: {},
    });
    expect(res.sentinel).toBe(false);
    expect(lines.some((l) => l.includes("sentinel write FAILED"))).toBe(true);
  });

  test("clearDegradedSentinel removes a stale sentinel and is idempotent", () => {
    const p = join(tmp(), "degraded.json");
    writeFileSync(p, "{}", "utf8");
    expect(clearDegradedSentinel(undefined, p)).toBe(true);
    expect(existsSync(p)).toBe(false);
    expect(clearDegradedSentinel(undefined, p)).toBe(true);
  });

  test("degradedSentinelPath lands under the workspace hermes dir", () => {
    expect(degradedSentinelPath("/tmp/ws")).toBe("/tmp/ws/.claude/hermes/degraded.json");
  });
  test("clearDegradedSentinelIfReason drops a sentinel this watchdog itself wrote", () => {
    const p = join(tmp(), "degraded.json");
    writeFileSync(p, JSON.stringify({ reason: "telegram-watchdog", at: "x" }), "utf8");
    expect(clearDegradedSentinelIfReason("telegram-watchdog", undefined, p)).toBe(true);
    expect(existsSync(p)).toBe(false);
  });

  test("clearDegradedSentinelIfReason leaves ANOTHER watchdog's sentinel alone", () => {
    // 2026-09-01: the sentinel is one file shared by every watchdog. Telegram
    // coming back is no evidence the REST pool did, so a blanket clear on
    // recovery would post a false all-clear for an outage still in progress.
    const p = join(tmp(), "degraded.json");
    writeFileSync(p, JSON.stringify({ reason: "rest-watchdog", at: "x" }), "utf8");
    expect(clearDegradedSentinelIfReason("telegram-watchdog", undefined, p)).toBe(false);
    expect(existsSync(p)).toBe(true);
  });

  test("clearDegradedSentinelIfReason is a no-op when there is no sentinel", () => {
    const p = join(tmp(), "degraded.json");
    expect(clearDegradedSentinelIfReason("telegram-watchdog", undefined, p)).toBe(false);
  });

  test("clearDegradedSentinelIfReason keeps an unreadable sentinel for the operator", () => {
    // Cannot prove it is ours, so cannot prove the outage is over: leave it.
    const p = join(tmp(), "degraded.json");
    writeFileSync(p, "not json{", "utf8");
    expect(clearDegradedSentinelIfReason("telegram-watchdog", undefined, p)).toBe(false);
    expect(existsSync(p)).toBe(true);
  });
});
