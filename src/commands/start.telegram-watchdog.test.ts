import { describe, expect, spyOn, test } from "bun:test";
import { handleTelegramPersistentFailure } from "./start";

describe("Telegram persistent-failure handling", () => {
  test("enters degraded mode without exiting the daemon, then re-arms recovery", () => {
    const exit = spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const logs: string[] = [];
    const alerts: Array<{ reason: string; text: string }> = [];
    let scheduledMs = 0;
    let rearmed = 0;

    handleTelegramPersistentFailure({
      consecutive: 12,
      log: (message) => logs.push(message),
      alertDegraded: (reason, text) => alerts.push({ reason, text }),
      rearm: () => rearmed++,
      schedule: (callback, delayMs) => {
        scheduledMs = delayMs;
        callback();
        return {};
      },
    });

    expect(exit).not.toHaveBeenCalled();
    expect(logs.join("\n")).toContain("[DEGRADED]");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.reason).toBe("telegram-watchdog");
    expect(alerts[0]?.text).toContain("daemon, Discord, and broker lanes remain running");
    expect(scheduledMs).toBe(11 * 60_000);
    expect(rearmed).toBe(1);
    exit.mockRestore();
  });
});
