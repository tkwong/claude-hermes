import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRestartGuard } from "./restart-guard";

describe("restart guard (persistent self-exit circuit breaker)", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "rg-"));
    path = join(dir, "restart-guard.json");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("allows the first maxExits self-exits in the window, then suppresses", () => {
    let clock = 1_000_000;
    const g = createRestartGuard({ path, windowMs: 600_000, maxExits: 3, now: () => clock });
    expect(g.requestSelfExit()).toBe(true);
    clock += 1000;
    expect(g.requestSelfExit()).toBe(true);
    clock += 1000;
    expect(g.requestSelfExit()).toBe(true);
    clock += 1000;
    // 4th within the window → suppressed (don't exit; alert instead)
    expect(g.requestSelfExit()).toBe(false);
    expect(g.requestSelfExit()).toBe(false);
  });

  test("persists across process restarts — a fresh guard reads prior exits", () => {
    let clock = 1_000_000;
    const mk = () => createRestartGuard({ path, windowMs: 600_000, maxExits: 3, now: () => clock });
    // Each requestSelfExit simulates a watchdog exit of a process that then respawns.
    expect(mk().requestSelfExit()).toBe(true);
    clock += 1000;
    expect(mk().requestSelfExit()).toBe(true);
    clock += 1000;
    expect(mk().requestSelfExit()).toBe(true);
    clock += 1000;
    // 4th respawn's watchdog: cumulative 3 exits already in the window → suppress.
    expect(mk().requestSelfExit()).toBe(false);
  });

  test("prunes exits older than the window (recovers after the storm passes)", () => {
    let clock = 1_000_000;
    const g = createRestartGuard({ path, windowMs: 600_000, maxExits: 3, now: () => clock });
    expect(g.requestSelfExit()).toBe(true);
    clock += 1000;
    expect(g.requestSelfExit()).toBe(true);
    clock += 1000;
    expect(g.requestSelfExit()).toBe(true);
    // jump past the window — the 3 old exits prune out, so exit is allowed again
    clock += 600_001;
    expect(g.requestSelfExit()).toBe(true);
  });

  test("a missing state file is treated as no prior exits", () => {
    const clock = 1_000_000;
    const g = createRestartGuard({ path, windowMs: 600_000, maxExits: 3, now: () => clock });
    expect(g.requestSelfExit()).toBe(true);
  });

  test("a corrupt state file is treated as no prior exits (fail open to recovery)", () => {
    const clock = 1_000_000;
    writeFileSync(path, "}{ not json");
    const g = createRestartGuard({ path, windowMs: 600_000, maxExits: 3, now: () => clock });
    expect(g.requestSelfExit()).toBe(true);
  });

  test("records the timestamp it allowed (persisted for the next process)", () => {
    const clock = 5_000_000;
    const g = createRestartGuard({ path, windowMs: 600_000, maxExits: 3, now: () => clock });
    g.requestSelfExit();
    const persisted = JSON.parse(readFileSync(path, "utf8"));
    expect(Array.isArray(persisted)).toBe(true);
    expect(persisted).toContain(5_000_000);
  });
});
