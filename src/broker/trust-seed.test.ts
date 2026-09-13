/**
 * Fix 2 for the 2026-08-23 boot wedge: pre-record Claude Code's per-project trust
 * flag for cwds the operator already mapped into hermes settings, so a lane never
 * cold-spawns into the "Do you trust the files in this folder?" menu it has no TTY
 * to answer.
 *
 * The interesting risk is NOT the flag, it is the file. `~/.claude.json` is one
 * document that every running Claude rewrites wholesale, and this machine keeps
 * 5–8 lanes live: a careless read-modify-write would silently erase another
 * instance's state. These tests pin the safety properties — Claude Code's own
 * `<config>.lock` is honoured, a live lock makes us decline rather than clobber, a
 * stale one (crashed writer) is broken exactly as proper-lockfile does, nothing
 * outside the mapped set is touched, and a no-op does not rewrite the file at all.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { seedTrustedProjects } from "./trust-seed";

describe("seedTrustedProjects", () => {
  let dir: string;
  let cfg: string;

  const write = (obj: unknown): void => writeFileSync(cfg, JSON.stringify(obj, null, 2) + "\n");
  const read = (): { numStartups?: number; projects?: Record<string, Record<string, unknown>> } =>
    JSON.parse(readFileSync(cfg, "utf8")) as {
      numStartups?: number;
      projects?: Record<string, Record<string, unknown>>;
    };
  const projects = (): Record<string, Record<string, unknown>> => read().projects ?? {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hermes-trustseed-"));
    cfg = join(dir, ".claude.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("creates a full default project entry for a mapped cwd Claude has never seen", async () => {
    write({ numStartups: 7, projects: {} });
    const res = await seedTrustedProjects(["/tmp/mapped-a"], { configPath: cfg });
    expect(res.seeded).toEqual(["/tmp/mapped-a"]);
    expect(res.unchanged).toBe(false);

    const entry = projects()["/tmp/mapped-a"];
    expect(entry.hasTrustDialogAccepted).toBe(true);
    // The shape Claude Code writes — a partial entry risks it re-onboarding.
    expect(Object.keys(entry).sort()).toEqual([
      "allowedTools",
      "disabledMcpjsonServers",
      "enabledMcpjsonServers",
      "hasClaudeMdExternalIncludesApproved",
      "hasClaudeMdExternalIncludesWarningShown",
      "hasTrustDialogAccepted",
      "mcpContextUris",
      "mcpServers",
      "projectOnboardingSeenCount",
    ]);
    // Untouched top-level state survives.
    expect(read().numStartups).toBe(7);
  });

  test("flips an existing false without disturbing that entry's other keys", async () => {
    write({
      projects: {
        "/tmp/mapped-b": {
          hasTrustDialogAccepted: false,
          allowedTools: ["Bash"],
          history: [{ display: "hi" }],
        },
        "/tmp/someone-else": { hasTrustDialogAccepted: false, allowedTools: ["Read"] },
      },
    });
    const res = await seedTrustedProjects(["/tmp/mapped-b"], { configPath: cfg });
    expect(res.seeded).toEqual(["/tmp/mapped-b"]);

    const p = projects();
    expect(p["/tmp/mapped-b"].hasTrustDialogAccepted).toBe(true);
    expect(p["/tmp/mapped-b"].allowedTools).toEqual(["Bash"]);
    expect(p["/tmp/mapped-b"].history).toEqual([{ display: "hi" }]);
    // Only mapped cwds — an unmapped project is never opened up.
    expect(p["/tmp/someone-else"].hasTrustDialogAccepted).toBe(false);
  });

  test("already trusted → the file is not rewritten at all", async () => {
    write({ projects: { "/tmp/mapped-c": { hasTrustDialogAccepted: true } } });
    const before = readFileSync(cfg, "utf8");
    const mtimeBefore = statSync(cfg).mtimeMs;

    const res = await seedTrustedProjects(["/tmp/mapped-c"], { configPath: cfg });
    expect(res.seeded).toEqual([]);
    expect(res.alreadyTrusted).toEqual(["/tmp/mapped-c"]);
    expect(res.unchanged).toBe(true);
    expect(readFileSync(cfg, "utf8")).toBe(before);
    expect(statSync(cfg).mtimeMs).toBe(mtimeBefore); // no touch, no rename
  });

  test("a LIVE lock makes us decline — the config is left exactly as found", async () => {
    write({ projects: {} });
    const before = readFileSync(cfg, "utf8");
    mkdirSync(`${cfg}.lock`); // another Claude is mid-write

    const res = await seedTrustedProjects(["/tmp/mapped-d"], {
      configPath: cfg,
      attempts: 3,
      retryMs: 1,
      staleMs: 10_000,
    });
    expect(res.seeded).toEqual([]);
    expect(res.unchanged).toBe(true);
    expect(res.reason).toContain("could not acquire");
    expect(readFileSync(cfg, "utf8")).toBe(before);
    expect(existsSync(`${cfg}.lock`)).toBe(true); // never steal a live lock
  });

  test("a STALE lock (crashed writer) is broken, then the seed proceeds", async () => {
    write({ projects: {} });
    const lock = `${cfg}.lock`;
    mkdirSync(lock);
    const old = Math.floor(Date.now() / 1000) - 3600; // an hour old, way past stale
    utimesSync(lock, old, old);

    const res = await seedTrustedProjects(["/tmp/mapped-e"], {
      configPath: cfg,
      attempts: 3,
      retryMs: 1,
      staleMs: 10_000,
    });
    expect(res.seeded).toEqual(["/tmp/mapped-e"]);
    expect(projects()["/tmp/mapped-e"].hasTrustDialogAccepted).toBe(true);
  });

  test("the lock is always released, including on the no-op path", async () => {
    write({ projects: { "/tmp/mapped-f": { hasTrustDialogAccepted: true } } });
    await seedTrustedProjects(["/tmp/mapped-f"], { configPath: cfg });
    expect(existsSync(`${cfg}.lock`)).toBe(false);
    await seedTrustedProjects(["/tmp/mapped-g"], { configPath: cfg });
    expect(existsSync(`${cfg}.lock`)).toBe(false);
  });

  test("an unparseable config is left alone (Claude Code owns its own repair)", async () => {
    writeFileSync(cfg, "{ this is not json");
    const res = await seedTrustedProjects(["/tmp/mapped-h"], { configPath: cfg });
    expect(res.unchanged).toBe(true);
    expect(res.reason).toContain("unparseable");
    expect(readFileSync(cfg, "utf8")).toBe("{ this is not json");
  });

  test("a missing config is never created", async () => {
    const res = await seedTrustedProjects(["/tmp/mapped-i"], { configPath: cfg });
    expect(res.unchanged).toBe(true);
    expect(res.reason).toContain("unreadable");
    expect(existsSync(cfg)).toBe(false);
    expect(existsSync(`${cfg}.lock`)).toBe(false);
  });

  test("blank and relative mappings are ignored; an empty set never takes the lock", async () => {
    write({ projects: {} });
    const res = await seedTrustedProjects(["", "  ", "relative/path"], { configPath: cfg });
    expect(res.unchanged).toBe(true);
    expect(res.reason).toBeUndefined(); // nothing to do, not a failure
    expect(Object.keys(projects())).toEqual([]);
  });

  test("a symlinked cwd is seeded under BOTH spellings (claude keys by the resolved path)", async () => {
    write({ projects: {} });
    const real = join(dir, "real-project");
    const link = join(dir, "linked-project");
    mkdirSync(real);
    symlinkSync(real, link);

    const res = await seedTrustedProjects([link], { configPath: cfg });
    const p = projects();
    // /var vs /private/var on macOS means the realpath differs from `link` here.
    expect(res.seeded).toContain(link);
    expect(p[link].hasTrustDialogAccepted).toBe(true);
    const resolved = res.seeded.find((s) => s !== link);
    expect(resolved).toBeDefined();
    expect(p[resolved!].hasTrustDialogAccepted).toBe(true);
  });

  test("duplicate mappings (several channels → one cwd) are seeded once", async () => {
    write({ projects: {} });
    const res = await seedTrustedProjects(["/tmp/shared", "/tmp/shared", "/tmp/shared"], { configPath: cfg });
    expect(res.seeded).toEqual(["/tmp/shared"]);
  });

  test("a config with no projects key at all is still seedable", async () => {
    write({ numStartups: 1 });
    const res = await seedTrustedProjects(["/tmp/mapped-j"], { configPath: cfg });
    expect(res.seeded).toEqual(["/tmp/mapped-j"]);
    expect(projects()["/tmp/mapped-j"].hasTrustDialogAccepted).toBe(true);
  });
});
