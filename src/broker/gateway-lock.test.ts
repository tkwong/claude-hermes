import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { claimGatewayLock, releaseGatewayLock } from "./gateway-lock";

describe("gateway lock (token-scoped global single-flight)", () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gwlock-"));
    path = join(dir, "gateway-abc123.lock");
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("refuses to claim when a live FOREIGN pid holds the token lock", () => {
    writeFileSync(path, "4242\n"); // another live daemon already owns the gateway
    const result = claimGatewayLock({
      path,
      selfPid: 9999,
      isAlive: (pid) => pid === 4242, // 4242 is alive
    });
    expect(result.ok).toBe(false);
    expect(result.heldBy).toBe(4242);
    // Must NOT steal the incumbent's lock.
    expect(readFileSync(path, "utf8").trim()).toBe("4242");
  });

  test("claims when the lock is absent, stale (dead pid), or already ours", () => {
    // Absent → claim, writing our pid.
    expect(claimGatewayLock({ path, selfPid: 100, isAlive: () => false }).ok).toBe(true);
    expect(readFileSync(path, "utf8").trim()).toBe("100");

    // Stale lock left by a dead foreign pid (kill -9 skipped the release) → reclaim.
    writeFileSync(path, "4242\n");
    const stale = claimGatewayLock({ path, selfPid: 100, isAlive: () => false });
    expect(stale.ok).toBe(true);
    expect(readFileSync(path, "utf8").trim()).toBe("100");

    // Already held by our own pid → idempotent re-claim even if we read "alive".
    const ours = claimGatewayLock({ path, selfPid: 100, isAlive: () => true });
    expect(ours.ok).toBe(true);
    expect(readFileSync(path, "utf8").trim()).toBe("100");
  });

  test("release unlinks only when the lock holds our own pid", () => {
    // Held by a live incumbent — a refusing daemon must NOT delete it.
    writeFileSync(path, "4242\n");
    releaseGatewayLock({ path, selfPid: 9999 });
    expect(existsSync(path)).toBe(true);

    // Now the lock is ours → release unlinks it.
    writeFileSync(path, "9999\n");
    releaseGatewayLock({ path, selfPid: 9999 });
    expect(existsSync(path)).toBe(false);
  });
});
