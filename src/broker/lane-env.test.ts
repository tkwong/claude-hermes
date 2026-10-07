import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupStaleLaneEnvs, createLaneEnvHandoff } from "./lane-env";

let dir: string;
let root: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hermes-env-unit-"));
  root = join(dir, "lane-env");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("NUL values are rejected without writing or echoing the supplied value", () => {
  let message = "";
  try {
    createLaneEnvHandoff(root, { HERMES_TOKEN: "fake-sensitive\0marker" });
  } catch (error) {
    message = String(error);
  }
  expect(message).toContain("invalid NUL");
  expect(message.includes("fake-sensitive")).toBe(false);
  expect(existsSync(root)).toBe(false);
});

test("symlink roots and writable parents fail closed without altering their targets", () => {
  const target = join(dir, "target");
  mkdirSync(target, { mode: 0o700 });
  symlinkSync(target, root, "dir");
  expect(() => createLaneEnvHandoff(root, { HERMES_TOKEN: "fake" })).toThrow();
  expect(existsSync(target)).toBe(true);
  rmSync(root);
  chmodSync(dir, 0o777);
  expect(() => createLaneEnvHandoff(root, { HERMES_TOKEN: "fake" })).toThrow("parent");
  expect(existsSync(root)).toBe(false);
});

test("cleanup is idempotent and affects only that handoff", () => {
  const first = createLaneEnvHandoff(root, { HERMES_TOKEN: "fake-first" });
  const second = createLaneEnvHandoff(root, { HERMES_TOKEN: "fake-second" });
  expect(first.path).not.toBe(second.path);
  first.dispose();
  first.dispose();
  expect(existsSync(first.path)).toBe(false);
  expect(existsSync(second.path)).toBe(true);
  second.dispose();
});

test("dead-owner cleanup does not follow directory or file symlinks", async () => {
  const child = Bun.spawn(["/bin/sh", "-c", "exit 0"], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  mkdirSync(root, { mode: 0o700 });
  const target = join(dir, "target");
  mkdirSync(target, { mode: 0o700 });
  writeFileSync(join(target, "env"), "not-owned-by-the-cleaner", { mode: 0o600 });
  const linkedDir = join(root, `handoff-${child.pid}-link01`);
  symlinkSync(target, linkedDir, "dir");
  const linkedFileDir = join(root, `handoff-${child.pid}-link02`);
  mkdirSync(linkedFileDir, { mode: 0o700 });
  symlinkSync(join(target, "env"), join(linkedFileDir, "env"));
  cleanupStaleLaneEnvs(root);
  expect(existsSync(linkedDir)).toBe(true);
  expect(existsSync(join(linkedFileDir, "env"))).toBe(true);
  expect(readFileSync(join(target, "env"), "utf8")).toBe("not-owned-by-the-cleaner");
});

test("missing handoff never executes the requested child", () => {
  const marker = join(dir, "executed");
  const result = Bun.spawnSync([
    "/bin/sh",
    join(import.meta.dir, "lane-env.sh"),
    join(root, "missing", "env"),
    "/usr/bin/touch",
    marker,
  ]);
  expect(result.exitCode).not.toBe(0);
  expect(existsSync(marker)).toBe(false);
});

test("an exec failure happens after the handoff has been deleted", () => {
  const handoff = createLaneEnvHandoff(root, { HERMES_TOKEN: "fake-exec" });
  const result = Bun.spawnSync([
    "/bin/sh",
    join(import.meta.dir, "lane-env.sh"),
    handoff.path,
    join(dir, "not-a-program"),
  ]);
  expect(result.exitCode).not.toBe(0);
  expect(existsSync(handoff.path)).toBe(false);
  handoff.dispose();
});

test("a malformed handoff fails without echoing its contents or executing the child", () => {
  const handoff = createLaneEnvHandoff(root, { HERMES_TOKEN: "fake-original" });
  writeFileSync(handoff.path, "export HERMES_TOKEN='fake-sensitive-unterminated");
  const marker = join(dir, "executed");
  const result = Bun.spawnSync([
    "/bin/sh",
    join(import.meta.dir, "lane-env.sh"),
    handoff.path,
    "/usr/bin/touch",
    marker,
  ]);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr.toString().includes("fake-sensitive")).toBe(false);
  expect(existsSync(marker)).toBe(false);
  expect(existsSync(handoff.path)).toBe(false);
});
