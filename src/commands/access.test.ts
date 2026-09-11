/**
 * `hermes access` end-to-end, spawned the way an operator runs it (same idiom
 * as new.test.ts). Subprocess rather than a direct call because the command
 * uses process.exit for its refusals, and the exit code IS part of the
 * contract — a refused approve must not look like a success to a script.
 *
 * Every run happens inside a fresh temp project, so no real settings.json or
 * access-requests.json is ever in reach.
 */

import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO_ROOT = process.cwd();

interface SpawnResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function runAccess(cwd: string, args: string[]): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn("bun", ["run", join(REPO_ROOT, "src/index.ts"), "access", ...args], {
      cwd,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (d) => stdout.push(Buffer.from(d)));
    child.stderr.on("data", (d) => stderr.push(Buffer.from(d)));
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("access subprocess timed out after 20s"));
    }, 20_000);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode: code ?? 1,
      });
    });
  });
}

const SETTINGS = {
  model: "opus",
  telegram: { token: "tg-placeholder", allowedUserIds: [42], userLanes: { "42": [] } },
  discord: { token: "dc-placeholder", allowedUserIds: ["100"], listenChannels: [] },
};

const PENDING = [
  {
    platform: "telegram",
    userId: "777000",
    username: "stranger",
    displayName: "A Stranger",
    chatId: "777000",
    firstSeen: "2026-09-11T00:00:00.000Z",
    lastSeen: "2026-09-11T01:00:00.000Z",
    count: 3,
  },
  {
    platform: "discord",
    userId: "999888777666555444",
    username: "dcstranger",
    displayName: "DC Stranger",
    chatId: "555",
    firstSeen: "2026-09-11T02:00:00.000Z",
    lastSeen: "2026-09-11T03:00:00.000Z",
    count: 1,
  },
];

/** A temp project with settings.json, a pending store and one real lane dir. */
async function makeProject(): Promise<{ root: string; lane: string; hermes: string }> {
  const root = await mkdtemp(join(tmpdir(), "hermes-access-cli-"));
  const hermes = join(root, ".claude", "hermes");
  await mkdir(hermes, { recursive: true });
  await writeFile(join(hermes, "settings.json"), `${JSON.stringify(SETTINGS, null, 2)}\n`, "utf8");
  await writeFile(join(hermes, "access-requests.json"), `${JSON.stringify(PENDING, null, 2)}\n`, "utf8");
  const lane = join(root, "a-project");
  await mkdir(lane, { recursive: true });
  return { root, lane, hermes };
}

async function readSettings(root: string): Promise<any> {
  return JSON.parse(await readFile(join(root, ".claude", "hermes", "settings.json"), "utf8"));
}

describe("hermes access list", () => {
  test("prints pending requests newest first, with ids", async () => {
    const { root } = await makeProject();
    try {
      const res = await runAccess(root, ["list"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("2 pending access requests");
      expect(res.stdout).toContain("777000");
      expect(res.stdout).toContain("999888777666555444");
      expect(res.stdout).toContain("@stranger");
      // Newest lastSeen (the Discord one) must come first.
      expect(res.stdout.indexOf("999888777666555444")).toBeLessThan(res.stdout.indexOf("777000"));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("says so plainly when nothing is pending", async () => {
    const { root, hermes } = await makeProject();
    try {
      await rm(join(hermes, "access-requests.json"));
      const res = await runAccess(root, ["list"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("No pending access requests");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("hermes access approve", () => {
  test("REFUSES without --lane and cites the unscoped-by-absence rule", async () => {
    const { root } = await makeProject();
    try {
      const before = await readFile(join(root, ".claude", "hermes", "settings.json"), "utf8");
      const res = await runAccess(root, ["approve", "777000", "--platform", "telegram"]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("--lane");
      expect(res.stderr).toContain("allowed everywhere");
      // Nothing written, and the request is still pending for a second attempt.
      expect(await readFile(join(root, ".claude", "hermes", "settings.json"), "utf8")).toBe(before);
      expect((await runAccess(root, ["list"])).stdout).toContain("777000");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("REFUSES without --platform (the two id spaces are unrelated)", async () => {
    const { root, lane } = await makeProject();
    try {
      const res = await runAccess(root, ["approve", "777000", "--lane", lane]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("--platform");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("REFUSES a lane that does not exist on this machine", async () => {
    const { root } = await makeProject();
    try {
      const res = await runAccess(root, [
        "approve",
        "777000",
        "--platform",
        "telegram",
        "--lane",
        "/tmp/definitely-not-here-93812",
      ]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("does not exist");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("REFUSES a relative lane", async () => {
    const { root } = await makeProject();
    try {
      const res = await runAccess(root, [
        "approve",
        "777000",
        "--platform",
        "telegram",
        "--lane",
        "a-project",
      ]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("absolute");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("writes BOTH the allowlist entry and the userLanes entry, then clears the request", async () => {
    const { root, lane, hermes } = await makeProject();
    try {
      const res = await runAccess(root, ["approve", "777000", "--platform", "telegram", "--lane", lane]);
      expect(res.exitCode).toBe(0);

      const s = await readSettings(root);
      expect(s.telegram.allowedUserIds).toContain(777000);
      expect(s.telegram.userLanes["777000"]).toEqual([lane]);
      // Untouched neighbours.
      expect(s.telegram.token).toBe(SETTINGS.telegram.token);
      expect(s.discord.allowedUserIds).toEqual(["100"]);

      // Pending entry gone, the other platform's request untouched.
      const left = JSON.parse(await readFile(join(hermes, "access-requests.json"), "utf8"));
      expect(left.map((e: { userId: string }) => e.userId)).toEqual(["999888777666555444"]);

      expect(res.stdout).toContain("Effective within 30s, no restart");
      expect(res.stdout).toContain("backup");
      // A backup of the pre-approval file must exist.
      expect((await readdir(hermes)).some((f) => f.startsWith("settings.json.bak-"))).toBe(true);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("accepts --lane more than once", async () => {
    const { root, lane } = await makeProject();
    const second = join(root, "second-project");
    try {
      await mkdir(second, { recursive: true });
      const res = await runAccess(root, [
        "approve",
        "777000",
        "--platform",
        "telegram",
        "--lane",
        lane,
        "--lane",
        second,
      ]);
      expect(res.exitCode).toBe(0);
      expect((await readSettings(root)).telegram.userLanes["777000"]).toEqual([lane, second]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a Discord snowflake is stored as a string and scoped", async () => {
    const { root, lane } = await makeProject();
    try {
      const res = await runAccess(root, [
        "approve",
        "999888777666555444",
        "--platform",
        "discord",
        "--lane",
        lane,
      ]);
      expect(res.exitCode).toBe(0);
      const s = await readSettings(root);
      expect(s.discord.allowedUserIds).toEqual(["100", "999888777666555444"]);
      expect(s.discord.userLanes["999888777666555444"]).toEqual([lane]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("is idempotent — a second approve re-scopes without duplicating the id", async () => {
    const { root, lane } = await makeProject();
    const second = join(root, "second-project");
    try {
      await mkdir(second, { recursive: true });
      await runAccess(root, ["approve", "777000", "--platform", "telegram", "--lane", lane]);
      const res = await runAccess(root, ["approve", "777000", "--platform", "telegram", "--lane", second]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("already in telegram.allowedUserIds");

      const s = await readSettings(root);
      expect(s.telegram.allowedUserIds.filter((v: number) => v === 777000).length).toBe(1);
      expect(s.telegram.userLanes["777000"]).toEqual([second]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("hermes access deny", () => {
  test("drops the request and leaves settings.json byte-identical", async () => {
    const { root, hermes } = await makeProject();
    try {
      const before = await readFile(join(hermes, "settings.json"), "utf8");
      const res = await runAccess(root, ["deny", "777000", "--platform", "telegram"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("Denied 777000");

      expect(await readFile(join(hermes, "settings.json"), "utf8")).toBe(before);
      const left = JSON.parse(await readFile(join(hermes, "access-requests.json"), "utf8"));
      expect(left.map((e: { userId: string }) => e.userId)).toEqual(["999888777666555444"]);
      // No backup either — deny must not even open the settings writer.
      expect((await readdir(hermes)).some((f) => f.startsWith("settings.json.bak-"))).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("denying an unknown id is a no-op, not an error", async () => {
    const { root } = await makeProject();
    try {
      const res = await runAccess(root, ["deny", "123", "--platform", "telegram"]);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain("nothing to deny");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("hermes access — argument handling", () => {
  test("an unknown subcommand exits non-zero with the usage block", async () => {
    const { root } = await makeProject();
    try {
      const res = await runAccess(root, ["revoke", "777000"]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("unknown subcommand");
      expect(res.stderr).toContain("hermes access approve");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an unknown platform value is rejected", async () => {
    const { root, lane } = await makeProject();
    try {
      const res = await runAccess(root, ["approve", "777000", "--platform", "slack", "--lane", lane]);
      expect(res.exitCode).toBe(1);
      expect(res.stderr).toContain("--platform");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
