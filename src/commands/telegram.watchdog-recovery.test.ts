import { afterEach, describe, expect, test } from "bun:test";
import {
  configureTelegramWatchdog,
  notifyTelegramRecovered,
  resetTelegramWatchdog,
} from "./telegram";

afterEach(() => resetTelegramWatchdog());

describe("telegram watchdog recovery edge", () => {
  test("fires the onRecovered hook", () => {
    // The poll loop calls this the moment a getUpdates succeeds after a failure
    // run. Without it, a suppressed trip leaves its degraded sentinel behind for
    // the whole life of the process (mini, 2026-08-31: ~6 h stale).
    let fired = 0;
    configureTelegramWatchdog({ onRecovered: () => fired++ });
    notifyTelegramRecovered();
    expect(fired).toBe(1);
  });

  test("is a no-op when no hook is registered", () => {
    expect(() => notifyTelegramRecovered()).not.toThrow();
  });

  test("a throwing hook cannot kill the poll loop", () => {
    // It runs inline in the getUpdates loop: an escaping error would stop
    // Telegram intake to tidy up a status file. Never worth it.
    configureTelegramWatchdog({
      onRecovered: () => {
        throw new Error("sentinel unlink blew up");
      },
    });
    expect(() => notifyTelegramRecovered()).not.toThrow();
  });

  test("resetTelegramWatchdog drops the hook", () => {
    let fired = 0;
    configureTelegramWatchdog({ onRecovered: () => fired++ });
    resetTelegramWatchdog();
    notifyTelegramRecovered();
    expect(fired).toBe(0);
  });
});
