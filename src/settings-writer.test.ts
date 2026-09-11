import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approveUser, integerLiterals, lossyIntegerLiterals, SettingsWriteError } from "./settings-writer";
import { settingsFile } from "./paths";

// Temp workspaces only. `approveUser` takes an explicit `cwd`, so no test can
// reach a real settings.json even by accident.
let ROOT: string;
let SETTINGS: string;
let HERMES: string;

const BASE = {
  model: "opus",
  telegram: {
    token: "tg-token-placeholder",
    allowedUserIds: [111, 222],
    userLanes: { "111": ["/tmp/lane-a"] },
    groupDirectories: { "-100999": "/tmp/lane-a" },
  },
  discord: {
    token: "dc-token-placeholder",
    allowedUserIds: ["1234567890123456789"],
    listenChannels: [],
  },
  security: { level: "moderate" },
};

beforeEach(async () => {
  ROOT = join(tmpdir(), `hermes-writer-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  HERMES = join(ROOT, ".claude", "hermes");
  await mkdir(HERMES, { recursive: true });
  SETTINGS = settingsFile(ROOT);
  await writeFile(SETTINGS, `${JSON.stringify(BASE, null, 2)}\n`, "utf8");
});

afterEach(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

async function readSettings(): Promise<any> {
  return JSON.parse(await readFile(SETTINGS, "utf8"));
}

describe("approveUser — the unscoped-by-absence rule", () => {
  test("an empty lane list is REFUSED, and nothing is written", async () => {
    // This is the rule the whole writer exists for: user-lanes.ts reads an
    // absent entry as "allowed everywhere", so allowlisting without scoping
    // hands an outsider every mapped project.
    const before = await readFile(SETTINGS, "utf8");
    await expect(approveUser({ platform: "telegram", userId: "333", lanes: [], cwd: ROOT })).rejects.toThrow(
      SettingsWriteError
    );
    expect(await readFile(SETTINGS, "utf8")).toBe(before);
    expect((await readdir(HERMES)).filter((f) => f.includes(".bak-"))).toEqual([]);
  });

  test("lanes of only whitespace count as empty", async () => {
    await expect(
      approveUser({ platform: "telegram", userId: "333", lanes: ["  ", ""], cwd: ROOT })
    ).rejects.toThrow(/at least one lane/);
  });

  test("a successful approve ALWAYS writes a userLanes entry alongside the allowlist", async () => {
    await approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/lane-b"], cwd: ROOT });
    const s = await readSettings();
    expect(s.telegram.allowedUserIds).toContain(333);
    expect(s.telegram.userLanes["333"]).toEqual(["/tmp/lane-b"]);
  });

  test("it creates the userLanes block when the platform has none yet", async () => {
    // discord.userLanes is absent in BASE — the exact shape of the live file.
    await approveUser({
      platform: "discord",
      userId: "999888777666555444",
      lanes: ["/tmp/lane-b"],
      cwd: ROOT,
    });
    const s = await readSettings();
    expect(s.discord.userLanes["999888777666555444"]).toEqual(["/tmp/lane-b"]);
  });
});

describe("approveUser — idempotence", () => {
  test("re-approving an already-allowlisted id does not duplicate it", async () => {
    const first = await approveUser({
      platform: "telegram",
      userId: "333",
      lanes: ["/tmp/lane-b"],
      cwd: ROOT,
    });
    expect(first.addedToAllowlist).toBe(true);

    const second = await approveUser({
      platform: "telegram",
      userId: "333",
      lanes: ["/tmp/lane-c"],
      cwd: ROOT,
    });
    expect(second.addedToAllowlist).toBe(false);
    expect(second.previousLanes).toEqual(["/tmp/lane-b"]);

    const s = await readSettings();
    expect(s.telegram.allowedUserIds.filter((v: number) => v === 333).length).toBe(1);
    expect(s.telegram.userLanes["333"]).toEqual(["/tmp/lane-c"]);
  });

  test("an id already present as the other JSON type is not re-added", async () => {
    // A hand-edited file may hold a Telegram id as a string; config.ts coerces
    // with Number(), so it is already allowed and must not gain a twin.
    await writeFile(
      SETTINGS,
      `${JSON.stringify({ ...BASE, telegram: { ...BASE.telegram, allowedUserIds: ["444"] } }, null, 2)}\n`,
      "utf8"
    );
    const res = await approveUser({ platform: "telegram", userId: "444", lanes: ["/tmp/lane-b"], cwd: ROOT });
    expect(res.addedToAllowlist).toBe(false);
    expect((await readSettings()).telegram.allowedUserIds).toEqual(["444"]);
  });

  test("repeated --lane values collapse to one entry, order kept", async () => {
    const res = await approveUser({
      platform: "telegram",
      userId: "333",
      lanes: ["/tmp/lane-b", "/tmp/lane-a", "/tmp/lane-b/"],
      cwd: ROOT,
    });
    expect(res.lanes).toEqual(["/tmp/lane-b", "/tmp/lane-a"]);
  });
});

describe("approveUser — on-disk id form", () => {
  test("matches the array's existing element type (telegram: numbers)", async () => {
    const res = await approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/l"], cwd: ROOT });
    expect(res.storedAs).toBe("number");
    expect(
      (await readFile(SETTINGS, "utf8")).includes("333,") ||
        (await readFile(SETTINGS, "utf8")).includes("333\n")
    ).toBe(true);
  });

  test("matches the array's existing element type (discord: strings)", async () => {
    const res = await approveUser({
      platform: "discord",
      userId: "999888777666555444",
      lanes: ["/tmp/l"],
      cwd: ROOT,
    });
    expect(res.storedAs).toBe("string");
    expect(await readFile(SETTINGS, "utf8")).toContain('"999888777666555444"');
  });

  test("an id beyond 2^53 is always quoted, whatever the array holds", async () => {
    // Writing it as a number would corrupt it on the very next JSON.parse.
    await writeFile(
      SETTINGS,
      `${JSON.stringify({ ...BASE, discord: { ...BASE.discord, allowedUserIds: [] } }, null, 2)}\n`,
      "utf8"
    );
    const huge = "9007199254740993"; // 2^53 + 1
    const res = await approveUser({ platform: "discord", userId: huge, lanes: ["/tmp/l"], cwd: ROOT });
    expect(res.storedAs).toBe("string");
    expect(await readFile(SETTINGS, "utf8")).toContain(`"${huge}"`);
  });
});

describe("approveUser — atomicity and file safety", () => {
  test("a timestamped .bak of the original is written before the swap", async () => {
    const original = await readFile(SETTINGS, "utf8");
    const res = await approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/l"], cwd: ROOT });
    expect(res.backupPath).toContain(".bak-");
    expect(await readFile(res.backupPath, "utf8")).toBe(original);
  });

  test("unrelated keys, blocks and TOKEN VALUES survive untouched", async () => {
    await approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/l"], cwd: ROOT });
    const s = await readSettings();
    expect(Object.keys(s)).toEqual(["model", "telegram", "discord", "security"]);
    expect(s.telegram.token).toBe(BASE.telegram.token);
    expect(s.discord.token).toBe(BASE.discord.token);
    expect(s.telegram.groupDirectories).toEqual(BASE.telegram.groupDirectories);
    expect(s.security).toEqual(BASE.security);
  });

  test("output keeps a 2-space indent and a trailing newline", async () => {
    await approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/l"], cwd: ROOT });
    const text = await readFile(SETTINGS, "utf8");
    expect(text.split("\n")[1].startsWith('  "')).toBe(true);
    expect(text.endsWith("}\n")).toBe(true);
  });

  test("an existing unquoted 64-bit id makes the write REFUSE, leaving the file intact", async () => {
    // #81: JSON.parse float-mangles this literal, so a parse/stringify rewrite
    // would silently change an id someone's access depends on.
    const raw = `{
  "discord": {
    "token": "dc",
    "allowedUserIds": [
      1234567890123456789
    ]
  }
}
`;
    await writeFile(SETTINGS, raw, "utf8");
    await expect(
      approveUser({ platform: "discord", userId: "555", lanes: ["/tmp/l"], cwd: ROOT })
    ).rejects.toThrow(/MAX_SAFE_INTEGER/);
    expect(await readFile(SETTINGS, "utf8")).toBe(raw);
  });

  test("a settings file that is not valid JSON is refused, not truncated", async () => {
    await writeFile(SETTINGS, "{ not json", "utf8");
    await expect(
      approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/l"], cwd: ROOT })
    ).rejects.toThrow(/not valid JSON/);
    expect(await readFile(SETTINGS, "utf8")).toBe("{ not json");
  });

  test("a missing settings file is refused with a clear error", async () => {
    await rm(SETTINGS);
    await expect(
      approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/l"], cwd: ROOT })
    ).rejects.toThrow(/cannot read/);
  });

  test("no .tmp leftovers after a successful write", async () => {
    await approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/l"], cwd: ROOT });
    expect((await readdir(HERMES)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("no .tmp leftovers after a refused write", async () => {
    await writeFile(SETTINGS, "{ not json", "utf8");
    await approveUser({ platform: "telegram", userId: "333", lanes: ["/tmp/l"], cwd: ROOT }).catch(() => {});
    expect((await readdir(HERMES)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("integerLiterals / lossyIntegerLiterals", () => {
  test("finds unquoted integers and ignores quoted ones", () => {
    expect(integerLiterals('{"a": 123, "b": "456", "c": -789}')).toEqual(["123", "-789"]);
  });

  test("a digit inside a string literal is never mistaken for a number", () => {
    expect(integerLiterals('{"token": "12345:AAHabc123"}')).toEqual([]);
  });

  test("fractional and exponent values are not judged", () => {
    expect(lossyIntegerLiterals('{"a": 1.50, "b": 1e3}')).toEqual([]);
  });

  test("flags exactly the ids JSON.parse cannot round-trip", () => {
    expect(lossyIntegerLiterals('{"ok": 9007199254740991}')).toEqual([]);
    expect(lossyIntegerLiterals('{"bad": 1234567890123456789}')).toEqual(["1234567890123456789"]);
  });

  test("an escaped quote inside a string does not desync the scanner", () => {
    expect(integerLiterals('{"a": "he said \\"7\\"", "b": 8}')).toEqual(["8"]);
  });
});
