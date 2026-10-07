import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const LANE_ENV_NAMES = [
  "HERMES_TOKEN",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
] as const;

export interface LaneEnvHandoff {
  path: string;
  dispose(): void;
}

function ensureRoot(root: string): void {
  const parent = dirname(root);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const parentStat = lstatSync(parent);
  if (!parentStat.isDirectory() || parentStat.uid !== process.getuid!() || (parentStat.mode & 0o022) !== 0) {
    throw new Error("lane handoff parent must be owned and not writable by others");
  }
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700) {
    throw new Error("lane handoff directory must be owned with mode 0700");
  }
}

function remove(path: string): void {
  try { unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  try { rmdirSync(dirname(path)); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

export function cleanupStaleLaneEnvs(root: string): void {
  if (!existsSync(root)) return;
  ensureRoot(root);
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const match = /^handoff-([1-9]\d*)-[A-Za-z0-9]{6}$/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    try { process.kill(Number(match[1]), 0); continue; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
    }
    const dir = join(root, entry.name);
    try {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || stat.uid !== process.getuid!() || (stat.mode & 0o777) !== 0o700) continue;
      const files = readdirSync(dir);
      if (files.some((name) => name !== "env")) continue;
      const path = join(dir, "env");
      if (files.length) {
        const file = lstatSync(path);
        if (!file.isFile() || file.uid !== process.getuid!() || (file.mode & 0o777) !== 0o600) continue;
      }
      remove(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export function createLaneEnvHandoff(root: string, env: Record<string, string>): LaneEnvHandoff {
  const lines: string[] = [];
  for (const name of LANE_ENV_NAMES) {
    const value = env[name];
    if (value === undefined) continue;
    if (value.includes("\0")) throw new Error("lane handoff value contains an invalid NUL byte");
    lines.push(`export ${name}='${value.replaceAll("'", "'\\''")}'`);
  }
  ensureRoot(root);
  const dir = mkdtempSync(join(root, `handoff-${process.pid}-`));
  chmodSync(dir, 0o700);
  const path = join(dir, "env");
  try {
    writeFileSync(path, `${lines.join("\n")}\n`, { flag: "wx", mode: 0o600 });
  } catch (error) {
    remove(path);
    throw error;
  }
  return { path, dispose: () => remove(path) };
}
