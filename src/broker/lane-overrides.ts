/**
 * Per-cwd model / effort overrides for broker lanes.
 *
 * `settings.model` and `settings.effort` are GLOBAL: every lane the daemon
 * spawns runs at the same tier. That is wrong when one channel wants a cheap
 * fast lane and another wants opus/max — flipping the global setting drags
 * every lane along with it. This file is the per-cwd escape hatch, written by
 * the `/model` and `/effort` slash commands and read back at spawn time.
 *
 * Keyed by the lane's **cwd**, the same key space as
 * `discord.channelDirectories` / `telegram.groupDirectories` /
 * `strictMcpConfig` — so a channel that is not mapped to a project directory
 * shares the daemon-cwd lane, and overriding it moves every other unmapped
 * channel too. That is the existing isolation model, not a new wrinkle.
 *
 * Storage: `<daemon cwd>/.claude/hermes/lane-overrides.json`, deliberately a
 * separate file from settings.json — the daemon owns settings.json's shape,
 * and a slash command should not be rewriting the operator's config file.
 *
 * Both fields are SPAWN-TIME flags (`claude --model` / `--effort`), so writing
 * an override does nothing until the lane respawns; the slash command recycles
 * the lane for exactly that reason.
 *
 * Every read is fail-soft: a missing or corrupt file yields `{}` and the lane
 * spawns on the global default. A lane that cannot start is far worse than a
 * lane running at the wrong tier.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { hermesDir } from "../paths";

/** `claude --effort <level>` (v2.1.235). */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type LaneEffort = (typeof EFFORT_LEVELS)[number];

/**
 * Model values offered by `/model`. Aliases, not pinned ids: `claude --model`
 * documents 'fable' / 'opus' / 'sonnet' as "the latest model" aliases, so an
 * alias keeps tracking the current generation instead of rotting into a
 * hardcoded date-stamped id the next time a model ships.
 */
export const MODEL_CHOICES = [
  { name: "Opus — strongest (default)", value: "opus" },
  { name: "Sonnet — faster, cheaper", value: "sonnet" },
  { name: "Haiku — fastest, cheapest", value: "haiku" },
  { name: "Fable", value: "fable" },
] as const;

/** Sentinel choice meaning "drop the override, fall back to the global setting". */
export const CLEAR_VALUE = "default";

export interface LaneOverride {
  model?: string;
  effort?: LaneEffort;
}

export type LaneOverrides = Record<string, LaneOverride>;

/** `<cwd>/.claude/hermes/lane-overrides.json` — the daemon's own cwd by default. */
export function laneOverridesFile(cwd: string = process.cwd()): string {
  return join(hermesDir(cwd), "lane-overrides.json");
}

export function isEffortLevel(value: unknown): value is LaneEffort {
  return typeof value === "string" && (EFFORT_LEVELS as readonly string[]).includes(value);
}

export function isModelChoice(value: unknown): boolean {
  return typeof value === "string" && MODEL_CHOICES.some((c) => c.value === value);
}

/**
 * Read the whole override map. Never throws: a missing file (the common case —
 * nobody has run /model yet), unreadable file, or malformed JSON all return
 * `{}`. Unknown keys and bad value types are dropped per-entry rather than
 * poisoning the whole map.
 */
export function readLaneOverrides(file: string = laneOverridesFile()): LaneOverrides {
  let parsed: unknown;
  try {
    if (!existsSync(file)) return {};
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};

  const out: LaneOverrides = {};
  for (const [cwd, raw] of Object.entries(parsed as Record<string, unknown>)) {
    if (!cwd || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const entry = raw as Record<string, unknown>;
    const next: LaneOverride = {};
    if (typeof entry.model === "string" && entry.model.trim()) next.model = entry.model.trim();
    if (isEffortLevel(entry.effort)) next.effort = entry.effort;
    if (next.model || next.effort) out[cwd] = next;
  }
  return out;
}

/** The override in effect for one lane, or undefined when it has none. */
export function readLaneOverride(
  cwd: string,
  file: string = laneOverridesFile(),
): LaneOverride | undefined {
  return readLaneOverrides(file)[cwd];
}

/**
 * Merge `patch` into the override for `cwd` and persist.
 *
 * `null` clears that one field (the `/model default` path); `undefined` leaves
 * it untouched, so `/effort` never disturbs a model override and vice versa.
 * A cwd left with no fields is removed entirely rather than kept as `{}`.
 *
 * Returns the resulting override (`{}` when the cwd now has none). Throws on a
 * write failure — the caller is a slash command that must not report success
 * for a write that never landed.
 */
export function setLaneOverride(
  cwd: string,
  patch: { model?: string | null; effort?: LaneEffort | null },
  file: string = laneOverridesFile(),
): LaneOverride {
  const all = readLaneOverrides(file);
  const next: LaneOverride = { ...(all[cwd] ?? {}) };

  if (patch.model === null) delete next.model;
  else if (typeof patch.model === "string" && patch.model.trim()) next.model = patch.model.trim();

  if (patch.effort === null) delete next.effort;
  else if (isEffortLevel(patch.effort)) next.effort = patch.effort;

  if (next.model || next.effort) all[cwd] = next;
  else delete all[cwd];

  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(all, null, 2)}\n`, "utf8");
  return next;
}
