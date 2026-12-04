/**
 * Builds the Discord slash-command registration payload by combining the
 * small set of hardcoded session-management commands with every discovered
 * skill. Splitting this out of `discord.ts` lets us unit-test slug/
 * description normalization without spinning up a gateway.
 *
 * Discord's own constraints drive the rules here:
 *   - command names match `^[a-z0-9_-]{1,32}$`
 *   - descriptions are 1..100 chars
 *   - a single app may register at most 100 global commands
 *   - an option may carry at most 25 choices
 *
 * The hardcoded commands always win collisions, and when two skills slug to
 * the same value we keep the first one seen (stable order from discovery).
 */
import { CLEAR_VALUE, EFFORT_LEVELS } from "../broker/lane-overrides";
import { ACP_MODEL_CHOICES } from "../broker/lane-providers";
import type { SkillInfo } from "../skills/discovery";

export interface SlashCommandOptionChoice {
  name: string;
  value: string;
}

export interface SlashCommandOption {
  /** Discord APPLICATION_COMMAND_OPTION_TYPE.STRING */
  type: 3;
  name: string;
  description: string;
  required?: boolean;
  choices?: SlashCommandOptionChoice[];
}

export interface SlashCommandSpec {
  name: string;
  description: string;
  /** Discord APPLICATION_COMMAND_TYPE.CHAT_INPUT */
  type: 1;
  /** Omitted for the bare commands; registration PUTs the spec as-is. */
  options?: SlashCommandOption[];
}

const DISCORD_COMMAND_LIMIT = 100;
const DISCORD_NAME_MAX = 32;
const DISCORD_DESCRIPTION_MAX = 100;
export const DISCORD_CHOICE_LIMIT = 25;

/**
 * `/model` and `/effort` share one option shape: optional, single string, a
 * closed choice list plus a "default" sentinel that clears the override. Making
 * it optional is what gives us the `/status`-style read-only mode — invoked
 * bare, the command reports the value in effect instead of setting one.
 */
const MODEL_OPTION: SlashCommandOption = {
  type: 3,
  name: "value",
  description: "Model for this channel's lane; omit to show the current one",
  required: false,
  choices: [
    ...ACP_MODEL_CHOICES.map((c) => ({ name: c.name, value: c.value })),
    { name: "Default — clear the override (use the daemon setting)", value: CLEAR_VALUE },
  ],
};

const EFFORT_OPTION: SlashCommandOption = {
  type: 3,
  name: "value",
  description: "Reasoning effort for this channel's lane; omit to show the current one",
  required: false,
  choices: [
    ...EFFORT_LEVELS.map((level) => ({ name: level, value: level })),
    { name: "default — clear the override (use the daemon setting)", value: CLEAR_VALUE },
  ],
};

export const HARDCODED_COMMANDS: SlashCommandSpec[] = [
  {
    name: "start",
    description: "Show welcome message and usage instructions",
    type: 1,
  },
  {
    name: "reset",
    description: "Reset the global session for a fresh start",
    type: 1,
  },
  {
    name: "compact",
    description: "Compact session to reduce context size",
    type: 1,
  },
  {
    name: "status",
    description: "Show current session status",
    type: 1,
  },
  {
    name: "context",
    description: "Show context window usage",
    type: 1,
  },
  {
    name: "recycle",
    description: "Manually recycle the broker lane for this channel (clears circuit breaker)",
    type: 1,
  },
  {
    name: "peek",
    description: "Show a snapshot of this channel's Claude lane terminal (full pane).",
    type: 1,
  },
  {
    name: "watch",
    description: "Show a snapshot of this channel's Claude lane terminal (alias of /peek).",
    type: 1,
  },
  {
    name: "model",
    description: "Show or set the ACP model (agy / codex) for this channel's lane",
    type: 1,
    options: [MODEL_OPTION],
  },
  {
    name: "effort",
    description: "Show or set the reasoning effort for this channel's lane (recycles it)",
    type: 1,
    options: [EFFORT_OPTION],
  },
];

function slugifyCommandName(raw: string): string {
  const lower = raw.toLowerCase();
  const replaced = lower.replace(/[^a-z0-9_-]/g, "_");
  // Trim leading/trailing underscores that came from non-alphanumeric
  // characters at the edges (e.g. "🔥" -> "__" -> "").
  const trimmed = replaced.replace(/^_+|_+$/g, "");
  return trimmed.slice(0, DISCORD_NAME_MAX);
}

function normalizeDescription(raw: string, fallbackName: string): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length > 0) {
    return trimmed.slice(0, DISCORD_DESCRIPTION_MAX);
  }
  return `Custom skill: ${fallbackName}`.slice(0, DISCORD_DESCRIPTION_MAX);
}

export function buildSlashCommandList(
  skills: SkillInfo[],
  modelChoices: readonly SlashCommandOptionChoice[] = ACP_MODEL_CHOICES,
): SlashCommandSpec[] {
  const out: SlashCommandSpec[] = HARDCODED_COMMANDS.map((command) =>
    command.name === "model"
      ? {
          ...command,
          options: [{
            ...MODEL_OPTION,
            choices: [
              ...modelChoices.map((choice) => ({ name: choice.name, value: choice.value })),
              { name: "Default — clear the override (use the daemon setting)", value: CLEAR_VALUE },
            ],
          }],
        }
      : command,
  );
  const used = new Set<string>(HARDCODED_COMMANDS.map((c) => c.name));

  for (const skill of skills) {
    if (out.length >= DISCORD_COMMAND_LIMIT) break;

    const slug = slugifyCommandName(skill.name);
    if (!slug) continue;
    if (used.has(slug)) continue;

    const description = normalizeDescription(skill.description, skill.name);
    out.push({ name: slug, description, type: 1 });
    used.add(slug);
  }

  return out;
}
