import { afterEach, describe, expect, test } from "bun:test";
import {
  callApi,
  configureTelegramWatchdog,
  pollBackoffMs,
  rearmTelegramWatchdog,
  resetTelegramWatchdog,
  telegramWatchdogFailures,
} from "./telegram";

/**
 * Regression tests for the 2026-08-30 outage (Fix C).
 *
 * The getUpdates loop had NO watchdog: it logged 3660 consecutive
 * "operation timed out" lines in a single day and escalated ZERO times, while
 * the Discord REST pool has had self-recovery since 2026-06-10. #68's
 * "exponential backoff" was declared but never armed either.
 */

const okBody = () =>
  new Response(JSON.stringify({ ok: true, result: [] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

/** callApi with an injected fetch, swallowing the throw the test doesn't care about. */
async function call(f: typeof fetch): Promise<void> {
  await callApi("tok", "getUpdates", undefined, 1000, f).catch(() => {});
}

const throwing = (msg = "The operation timed out.") =>
  (async () => {
    throw new Error(msg);
  }) as unknown as typeof fetch;

const responding = (res: () => Response) => (async () => res()) as unknown as typeof fetch;

describe("telegram — poll watchdog (persistent-failure self-recovery)", () => {
  afterEach(() => resetTelegramWatchdog()); // neutral defaults so other files aren't affected

  test("fires onPersistentFailure once after threshold consecutive network failures", async () => {
    let fired = 0;
    let firedCount = 0;
    resetTelegramWatchdog();
    configureTelegramWatchdog({
      threshold: 3,
      onPersistentFailure: (c) => {
        fired++;
        firedCount = c;
      },
    });

    for (let i = 0; i < 5; i++) await call(throwing());

    expect(fired).toBe(1); // once, not per-failure
    expect(firedCount).toBe(3);
  });

  test("a received response of ANY status resets the counter — the connection works", async () => {
    let fired = 0;
    resetTelegramWatchdog();
    configureTelegramWatchdog({ threshold: 3, onPersistentFailure: () => fired++ });

    await call(throwing());
    await call(throwing());
    // A 500 is Telegram TALKING to us. It is an API error, not a dead transport,
    // so it must clear the wedge counter exactly like a 200 does.
    await call(responding(() => new Response("boom", { status: 500 })));
    expect(telegramWatchdogFailures()).toBe(0);

    await call(throwing());
    await call(throwing());
    expect(fired).toBe(0); // never reached 3 consecutively
  });

  test("a gap longer than the reset window does not chain failures into one wedge", async () => {
    let fired = 0;
    let t = 1_000_000;
    resetTelegramWatchdog();
    configureTelegramWatchdog({
      threshold: 3,
      onPersistentFailure: () => fired++,
      now: () => t,
    });

    await call(throwing());
    await call(throwing());
    expect(telegramWatchdogFailures()).toBe(2);

    // A sleep window: no attempts were possible, so these are NOT consecutive.
    t += 300_001;
    await call(throwing());
    expect(telegramWatchdogFailures()).toBe(1);
    expect(fired).toBe(0);
  });

  test("rearm lets the watchdog fire again after a brake-suppressed trip", async () => {
    let fired = 0;
    resetTelegramWatchdog();
    configureTelegramWatchdog({ threshold: 3, onPersistentFailure: () => fired++ });

    for (let i = 0; i < 3; i++) await call(throwing());
    expect(fired).toBe(1);

    // Latched: without a re-arm a still-wedged gateway stays mute forever — the
    // exact root cause of the 7 h silent outage on the Discord side.
    for (let i = 0; i < 10; i++) await call(throwing());
    expect(fired).toBe(1);

    rearmTelegramWatchdog();
    expect(telegramWatchdogFailures()).toBe(0);
    for (let i = 0; i < 3; i++) await call(throwing());
    expect(fired).toBe(2);
  });

  test("a throwing hook does not mask the original network error", async () => {
    resetTelegramWatchdog();
    configureTelegramWatchdog({
      threshold: 1,
      onPersistentFailure: () => {
        throw new Error("hook exploded");
      },
    });
    await expect(callApi("tok", "getUpdates", undefined, 1000, throwing("connect refused"))).rejects.toThrow(
      "connect refused",
    );
  });

  test("a successful call still returns its parsed body", async () => {
    resetTelegramWatchdog();
    const out = await callApi<{ ok: boolean; result: unknown[] }>(
      "tok",
      "getUpdates",
      undefined,
      1000,
      responding(okBody),
    );
    expect(out.ok).toBe(true);
    expect(telegramWatchdogFailures()).toBe(0);
  });
});

describe("telegram — pollBackoffMs (#68, finally armed)", () => {
  test("doubles from 5s and caps at 60s", () => {
    expect(pollBackoffMs(1)).toBe(5_000);
    expect(pollBackoffMs(2)).toBe(10_000);
    expect(pollBackoffMs(3)).toBe(20_000);
    expect(pollBackoffMs(4)).toBe(40_000);
    expect(pollBackoffMs(5)).toBe(60_000);
    expect(pollBackoffMs(50)).toBe(60_000);
  });

  test("worst-case failure spacing stays inside the watchdog's gap-reset window", () => {
    // One failure costs up to the 45s long-poll abort deadline plus the backoff.
    // If that total ever exceeded TELEGRAM_FAILURE_GAP_RESET_MS (300s), a genuinely
    // wedged gateway would keep resetting its own counter and could NEVER trip.
    expect(pollBackoffMs(999) + 45_000).toBeLessThan(300_000);
  });
});
