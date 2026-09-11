/**
 * The ONLY writer of settings.json.
 *
 * `src/config.ts` is read-only by design — it is loaded on every boot and by
 * every lane, and giving it a mutation path would make an accidental write easy
 * from anywhere in the daemon. This module is kept separate so "who can rewrite
 * the file the whole fleet reads" has exactly one answer, and so config.ts stays
 * a pure parser.
 *
 * TWO INVARIANTS, BOTH LEARNED THE HARD WAY
 * -----------------------------------------
 * 1. NEVER ALLOWLIST WITHOUT SCOPING. `src/user-lanes.ts` reads an ABSENT
 *    `userLanes` entry as "allowed everywhere" — deliberately, so Benjamin and
 *    the legacy-bot users keep working unscoped. The consequence is that adding
 *    an id to `allowedUserIds` alone hands that person every lane on the
 *    machine, including `huskydata-investor-dataroom`. `approveUser` therefore
 *    REFUSES an empty lane list; there is no "approve them for now, scope them
 *    later" path, because "later" is how an outsider ends up unscoped.
 *
 * 2. NEVER LET JSON.parse TOUCH AN ID IT CANNOT ROUND-TRIP. A 64-bit Discord
 *    snowflake written unquoted is silently float-mangled by JSON.parse (#81),
 *    and a parse -> mutate -> stringify cycle would write the mangled value
 *    BACK to disk, corrupting a working allowlist. We refuse to rewrite a file
 *    that contains any such literal rather than quietly damaging it.
 *
 * Nothing in here logs, echoes or returns a token value; the only strings this
 * module surfaces are ids, lane paths and file paths.
 */

import { existsSync } from "node:fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { settingsFile } from "./paths";

export type ApprovePlatform = "telegram" | "discord";

export interface ApproveUserInput {
  platform: ApprovePlatform;
  /** Numeric id / snowflake as a string; the writer picks the on-disk form. */
  userId: string;
  /** Absolute cwds this user may reach. MUST be non-empty (invariant 1). */
  lanes: string[];
  cwd?: string;
}

export interface ApproveUserResult {
  settingsPath: string;
  backupPath: string;
  /** False when the id was already in `allowedUserIds` (approve is idempotent). */
  addedToAllowlist: boolean;
  /** The normalized lane list actually written. */
  lanes: string[];
  /** The `userLanes` entry that was replaced, when there was one. */
  previousLanes?: string[];
  /** How the id was stored, so the caller can explain a number-vs-string choice. */
  storedAs: "number" | "string";
}

export class SettingsWriteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SettingsWriteError";
  }
}

/**
 * Every unquoted integer literal in a JSON document, in source order.
 *
 * String-literal aware (so an id inside quotes is skipped — those are safe) and
 * deliberately blind to anything with a `.`/`e`/`E`: a fractional value is never
 * an id, and judging float round-tripping would produce false alarms on a
 * perfectly ordinary `1.50`.
 *
 * Exported for tests — this is the guard that stands between an approve and a
 * corrupted allowlist.
 */
export function integerLiterals(rawText: string): string[] {
  const out: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch !== "-" && (ch < "0" || ch > "9")) continue;
    let j = i;
    if (rawText[j] === "-") j++;
    const digitsStart = j;
    while (j < rawText.length && rawText[j] >= "0" && rawText[j] <= "9") j++;
    if (j === digitsStart) continue; // a lone "-" (can't happen in valid JSON)
    const next = rawText[j];
    if (next === "." || next === "e" || next === "E") {
      // Skip the rest of the fractional/exponent token without judging it.
      while (j < rawText.length && /[0-9.eE+-]/.test(rawText[j])) j++;
      i = j - 1;
      continue;
    }
    out.push(rawText.slice(i, j));
    i = j - 1;
  }
  return out;
}

/**
 * Integer literals that JSON.parse would not give back unchanged — i.e. ids
 * above 2^53 stored unquoted. Empty list = safe to parse/stringify this file.
 */
export function lossyIntegerLiterals(rawText: string): string[] {
  return integerLiterals(rawText).filter((lit) => String(Number(lit)) !== lit);
}

/** Trim, drop trailing slashes (keeping a bare "/"), matching user-lanes.ts. */
function normalizeLane(p: string): string {
  const trimmed = p.trim();
  if (trimmed === "/") return trimmed;
  return trimmed.replace(/\/+$/, "");
}

/**
 * Decide the on-disk element form for a new allowlist entry.
 *
 * We MATCH whatever that platform's array already uses rather than imposing a
 * form: config.ts parses telegram ids with `Number(v)` and discord ids as raw
 * text out of the source, so both forms already work — but mixing them inside
 * one array is the kind of diff that makes the next reader distrust the file.
 * On an empty array we fall back to the platform's conventional form (Telegram
 * ids are written unquoted, Discord snowflakes quoted).
 *
 * An id that JSON.parse cannot represent exactly is ALWAYS quoted regardless:
 * writing it as a number would corrupt it on the very next read.
 */
function chooseIdForm(existing: unknown[], platform: ApprovePlatform, userId: string): "number" | "string" {
  if (!Number.isSafeInteger(Number(userId))) return "string";
  const firstTyped = existing.find((v) => typeof v === "number" || typeof v === "string");
  if (typeof firstTyped === "number") return "number";
  if (typeof firstTyped === "string") return "string";
  return platform === "telegram" ? "number" : "string";
}

function ensureObject(parent: Record<string, unknown>, key: string): Record<string, unknown> {
  const current = parent[key];
  if (current && typeof current === "object" && !Array.isArray(current)) {
    return current as Record<string, unknown>;
  }
  const fresh: Record<string, unknown> = {};
  parent[key] = fresh;
  return fresh;
}

/**
 * Add `userId` to `<platform>.allowedUserIds` AND set
 * `<platform>.userLanes[userId] = lanes`, atomically.
 *
 * Both halves or neither: the allowlist entry without the lane entry is the
 * unscoped-by-absence hole (invariant 1), so they are written in one file
 * replacement rather than two.
 *
 * Idempotent — re-approving someone already on the allowlist rewrites their
 * lane list and reports `addedToAllowlist: false`.
 */
export async function approveUser(input: ApproveUserInput): Promise<ApproveUserResult> {
  const cwd = input.cwd ?? process.cwd();
  const path = settingsFile(cwd);
  const userId = String(input.userId).trim();

  if (!userId) throw new SettingsWriteError("approveUser: userId is required");

  const lanes = input.lanes.map(normalizeLane).filter(Boolean);
  if (lanes.length === 0) {
    throw new SettingsWriteError(
      "approveUser: at least one lane is required. src/user-lanes.ts treats an ABSENT userLanes " +
        "entry as 'allowed everywhere', so allowlisting someone without lanes would grant them " +
        "every mapped project on this machine.",
    );
  }
  // De-duplicate while keeping the operator's order — a repeated --lane is a
  // typo, not a request for a duplicated entry.
  const uniqueLanes = [...new Set(lanes)];

  let rawText: string;
  try {
    rawText = await readFile(path, "utf8");
  } catch {
    throw new SettingsWriteError(`approveUser: cannot read ${path}`);
  }

  // Invariant 2 — refuse rather than corrupt. This is a hard stop on purpose:
  // the fix (quote the id in settings.json) is a one-line manual edit, and
  // guessing on the operator's behalf risks rewriting an id they rely on.
  const lossy = lossyIntegerLiterals(rawText);
  if (lossy.length > 0) {
    throw new SettingsWriteError(
      `approveUser: refusing to rewrite ${path} — it contains unquoted id(s) larger than ` +
        `Number.MAX_SAFE_INTEGER (${lossy.join(", ")}). JSON.parse cannot round-trip those, so a ` +
        "rewrite would silently change them. Quote them in settings.json first, then re-run.",
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(rawText) as Record<string, unknown>;
  } catch (err) {
    throw new SettingsWriteError(`approveUser: ${path} is not valid JSON (${String(err)})`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SettingsWriteError(`approveUser: ${path} does not contain a JSON object`);
  }

  const originalKeys = Object.keys(parsed);
  const block = ensureObject(parsed, input.platform);

  const existingIds = Array.isArray(block.allowedUserIds) ? [...(block.allowedUserIds as unknown[])] : [];
  const alreadyAllowed = existingIds.some((v) => String(v) === userId);
  const storedAs = chooseIdForm(existingIds, input.platform, userId);
  if (!alreadyAllowed) {
    existingIds.push(storedAs === "number" ? Number(userId) : userId);
  }
  block.allowedUserIds = existingIds;

  const userLanes = ensureObject(block, "userLanes");
  const previousLanes = Array.isArray(userLanes[userId])
    ? (userLanes[userId] as unknown[]).filter((v): v is string => typeof v === "string")
    : undefined;
  userLanes[userId] = uniqueLanes;

  // JSON.stringify preserves the insertion order JSON.parse produced, so every
  // ordinary key keeps its position in the file. The one exception is a map
  // whose keys are array-index-like integers (a short Telegram id, e.g.
  // "123456789"): the JS object model hoists those to the front in ascending
  // order, so `userLanes` may come back re-sorted. Cosmetic — it is a map, and
  // the .bak alongside preserves the original layout either way.
  const nextText = `${JSON.stringify(parsed, null, 2)}\n`;

  // 1) Timestamped backup of the ORIGINAL bytes, before anything else touches
  //    disk. `.bak-*` is gitignored, so this never lands in a commit.
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${path}.bak-${stamp}`;
  await writeFile(backupPath, rawText, "utf8");

  // 2) Temp file in the SAME directory (rename is only atomic within a
  //    filesystem), then read it back and re-parse. Validating the bytes that
  //    are actually on disk — not the in-memory object — is what makes "a
  //    would-be-invalid write leaves the original intact" true.
  const tmpPath = join(dirname(path), `.settings.${process.pid}.${Date.now()}.tmp`);
  try {
    await writeFile(tmpPath, nextText, "utf8");
    const verifyText = await readFile(tmpPath, "utf8");
    const verify = JSON.parse(verifyText) as Record<string, unknown>;

    for (const key of originalKeys) {
      if (!(key in verify)) {
        throw new SettingsWriteError(`approveUser: refusing to write — top-level key "${key}" was lost`);
      }
    }
    const verifyBlock = verify[input.platform] as Record<string, unknown> | undefined;
    const verifyIds = Array.isArray(verifyBlock?.allowedUserIds)
      ? (verifyBlock.allowedUserIds as unknown[]).map(String)
      : [];
    if (!verifyIds.includes(userId)) {
      throw new SettingsWriteError(`approveUser: refusing to write — ${userId} missing from allowedUserIds`);
    }
    const verifyLanes = (verifyBlock?.userLanes as Record<string, unknown> | undefined)?.[userId];
    if (!Array.isArray(verifyLanes) || verifyLanes.length !== uniqueLanes.length) {
      throw new SettingsWriteError(`approveUser: refusing to write — userLanes entry for ${userId} missing`);
    }
    if (lossyIntegerLiterals(verifyText).length > 0) {
      throw new SettingsWriteError("approveUser: refusing to write — serialized output would mangle a 64-bit id");
    }

    // 3) Rename over the original. Nothing before this point modified it.
    await rename(tmpPath, path);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err instanceof SettingsWriteError ? err : new SettingsWriteError(String(err));
  }

  return {
    settingsPath: path,
    backupPath,
    addedToAllowlist: !alreadyAllowed,
    lanes: uniqueLanes,
    ...(previousLanes !== undefined ? { previousLanes } : {}),
    storedAs,
  };
}

/** True when the settings file this writer would edit exists. */
export function settingsFileExists(cwd: string = process.cwd()): boolean {
  return existsSync(settingsFile(cwd));
}
