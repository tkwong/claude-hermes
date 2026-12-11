import { resolveMappedModel } from "./lane-fallback";

export const MODEL_CHOICES = [
  { name: "Claude Opus (latest alias)", value: "opus" },
  { name: "Claude Sonnet (latest alias)", value: "sonnet" },
  { name: "Claude Haiku (latest alias)", value: "haiku" },
  { name: "Claude Fable (latest alias)", value: "fable" },
] as const;

export type AcpCliKind = "agy" | "codex" | "opencode";

export interface AcpRouteSpec {
  cli: AcpCliKind;
  model: string;
}

export interface AcpModelChoice {
  name: string;
  value: string;
  cli: AcpCliKind;
  wireModel: string;
}

export const ACP_MODEL_CHOICES: readonly AcpModelChoice[] = [
  {
    name: "Gemini (agy): Gemini 4 Neon (gemini-4-neon)",
    value: "gemini:neon",
    cli: "agy",
    wireModel: "gemini-4-neon",
  },
  {
    name: "Gemini (agy): Gemini 4 Carbon (gemini-4-carbon)",
    value: "gemini:carbon",
    cli: "agy",
    wireModel: "gemini-4-carbon",
  },
  {
    name: "Gemini (agy): Gemini 4 Hydrogen (gemini-4-hydrogen)",
    value: "gemini:hydrogen",
    cli: "agy",
    wireModel: "gemini-4-hydrogen",
  },
  {
    name: "Gemini (agy): Gemini Pro Orchestrator (gemini-pro-orchestrator-neon)",
    value: "gemini:orchestrator",
    cli: "agy",
    wireModel: "gemini-pro-orchestrator-neon",
  },
  {
    name: "ChatGPT (codex): GPT 6.2 Sol (gpt-6.2-sol)",
    value: "chatgpt:sol",
    cli: "codex",
    wireModel: "gpt-6.2-sol",
  },
  {
    name: "ChatGPT (codex): GPT 6.3 Astra (gpt-6.3-astra)",
    value: "chatgpt:astra",
    cli: "codex",
    wireModel: "gpt-6.3-astra",
  },
  {
    name: "ChatGPT (codex): GPT 6.1 Terra (gpt-6.1-terra)",
    value: "chatgpt:terra",
    cli: "codex",
    wireModel: "gpt-6.1-terra",
  },
  {
    name: "ChatGPT (codex): GPT 6 Luna (gpt-6-luna)",
    value: "chatgpt:luna",
    cli: "codex",
    wireModel: "gpt-6-luna",
  },
] as const;

// Retired wire ids that should keep resolving to their successor choice, so
// lanes or configs still naming the old model upgrade instead of breaking.
const ACP_LEGACY_WIRE_MODELS: Readonly<Record<string, string>> = {
  "gpt-6.2-astra": "chatgpt:astra",
};

const ACP_SHORTHANDS: Readonly<Record<string, string>> = {
  gemini: "gemini:carbon",
  agy: "gemini:carbon",
  chatgpt: "chatgpt:sol",
  codex: "chatgpt:sol",
};

const BACKEND_NAMES: Readonly<Record<string, string>> = {
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-fable-5-1": "Claude Fable 5.1",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "claude-sonnet-4-6[1m]": "Claude Sonnet 4.6 (1M)",
  "claude-haiku-4-5-20251001": "Claude Haiku 4.5",
  "claude-haiku-4-5-20251001[1m]": "Claude Haiku 4.5 (1M)",
  "claude-opus-4-6": "Claude Opus 4.6",
  "gemini-4-neon": "Gemini 4 Neon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemini-4-hydrogen": "Gemini 4 Hydrogen",
  "gemini-pro-orchestrator-neon": "Gemini Pro Orchestrator",
  "gemini-pro-orchestrator": "Gemini Pro Orchestrator (Carbon)",
  "gemini-pro-orchestrator-argon": "Gemini Pro Orchestrator (Argon)",
  "gpt-6.2-sol": "GPT 6.2 Sol",
  "gpt-6.3-astra": "GPT 6.3 Astra",
  "gpt-6.2-astra": "GPT 6.2 Astra",
  "gpt-6.1-terra": "GPT 6.1 Terra",
  "gpt-6.1-sol": "GPT 6.1 Sol",
  "gpt-6-astra": "GPT 6 Astra",
  "gpt-6-luna": "GPT 6 Luna",
  "kimi-k3.1-pro": "Kimi 3.1 Pro",
  "kimi-k3.1-pro-highspeed": "Kimi 3.1 Pro Highspeed",
};

export function modelDisplayName(backendId: string): string {
  const id = backendId.trim();
  const normalized = id.toLowerCase();
  if (Object.hasOwn(BACKEND_NAMES, normalized)) return BACKEND_NAMES[normalized]!;
  return MODEL_CHOICES.find((choice) => choice.value === normalized)?.name ?? id;
}

export interface LaneApi {
  baseUrl: string;
  keychainService: string;
}

export interface LaneProviderProfile extends LaneApi {
  models: Record<string, string>;
}

export type LaneProviderMap = Readonly<Record<string, LaneProviderProfile>>;

export interface LaneRoute {
  value: string;
  provider: string;
  model: string;
  wireModel: string;
  explicit: boolean;
  api?: LaneApi;
  acp?: AcpRouteSpec;
}

const RESERVED_PROVIDERS = new Set(["claude", "default", "laneapi", "gemini", "chatgpt", "agy", "codex", "opencode"]);
const PROFILE_FIELDS = new Set(["baseUrl", "keychainService", "models"]);
const MAX_NAMED_MODELS = 16;
const MAX_OPENCODE_MODELS = 8;
const MAX_SETTABLE_CHOICES = 24;
const OPENCODE_ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const OPENCODE_WIRE_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._/-]{0,88}$/;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isValidOpencodeWireModel(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed.length <= 96 && OPENCODE_WIRE_MODEL_RE.test(trimmed);
}

export function parseOpencodeModels(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!object(raw)) throw new Error("acp.opencodeModels must be an object");
  const out: Record<string, string> = Object.create(null);
  let count = 0;
  for (const [rawAlias, rawWire] of Object.entries(raw)) {
    const alias = rawAlias.trim().toLowerCase();
    if (!OPENCODE_ALIAS_RE.test(alias)) {
      throw new Error(`invalid opencode model alias: ${rawAlias}`);
    }
    if (Object.hasOwn(out, alias)) {
      throw new Error(`duplicate opencode model alias: ${rawAlias}`);
    }
    const wire = typeof rawWire === "string" ? rawWire.trim() : "";
    if (!isValidOpencodeWireModel(wire)) {
      throw new Error(`invalid opencode wire model for ${alias} (expected provider/model): ${String(rawWire)}`);
    }
    count++;
    out[alias] = wire;
  }
  if (count > MAX_OPENCODE_MODELS) {
    throw new Error(`acp.opencodeModels allows at most ${MAX_OPENCODE_MODELS} model aliases`);
  }
  return count > 0 ? out : undefined;
}

export function buildOpencodeAcpChoices(
  opencodeModels?: Readonly<Record<string, string>>,
): AcpModelChoice[] {
  if (!opencodeModels) return [];
  const out: AcpModelChoice[] = [];
  for (const [rawAlias, rawWire] of Object.entries(opencodeModels)) {
    const alias = rawAlias.trim().toLowerCase();
    const wireModel = rawWire.trim();
    if (!alias || !wireModel) continue;
    const fullLabel = `OpenCode (opencode): ${alias} (${wireModel})`;
    const name = fullLabel.length <= 100 ? fullLabel : `OpenCode: ${alias} (${wireModel})`.slice(0, 100);
    out.push({
      name,
      value: `opencode:${alias}`,
      cli: "opencode",
      wireModel,
    });
  }
  return out;
}

export function resolveCanonicalAcpChoice(
  rawValue: string,
  opencodeModels?: Readonly<Record<string, string>>,
): AcpModelChoice | undefined {
  const trimmed = rawValue.trim().toLowerCase();
  if (!trimmed) return undefined;
  const opencodeChoices = buildOpencodeAcpChoices(opencodeModels);
  const allChoices = opencodeChoices.length > 0 ? [...ACP_MODEL_CHOICES, ...opencodeChoices] : ACP_MODEL_CHOICES;
  if (trimmed === "opencode") {
    return opencodeChoices[0];
  }
  const shorthand = Object.hasOwn(ACP_SHORTHANDS, trimmed) ? ACP_SHORTHANDS[trimmed]! : trimmed;
  const direct = allChoices.find((choice) => choice.value.toLowerCase() === shorthand);
  if (direct) return direct;

  const colon = shorthand.indexOf(":");
  if (colon < 0) return undefined;
  const prefix = shorthand.slice(0, colon).trim();
  const rest = shorthand.slice(colon + 1).trim();
  if (!prefix || !rest || rest.includes(":")) return undefined;

  const cli: AcpCliKind | undefined =
    prefix === "gemini" || prefix === "agy"
      ? "agy"
      : prefix === "chatgpt" || prefix === "codex"
        ? "codex"
        : prefix === "opencode"
          ? "opencode"
          : undefined;
  if (!cli) return undefined;

  return allChoices.find((choice) => {
    if (choice.cli !== cli) return false;
    const alias = choice.value.slice(choice.value.indexOf(":") + 1).toLowerCase();
    return alias === rest || choice.wireModel.toLowerCase() === rest || ACP_LEGACY_WIRE_MODELS[rest] === choice.value;
  });
}

export function parseLaneProviders(raw: unknown): LaneProviderMap | undefined {
  if (raw === undefined) return undefined;
  if (!object(raw)) throw new Error("laneProviders must be an object");
  const out: Record<string, LaneProviderProfile> = Object.create(null);
  let namedModels = 0;
  for (const [rawId, rawProfile] of Object.entries(raw)) {
    const id = rawId.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(id)) throw new Error(`invalid lane provider id: ${rawId}`);
    if (RESERVED_PROVIDERS.has(id)) throw new Error(`reserved lane provider id: ${id}`);
    if (Object.hasOwn(out, id)) throw new Error(`duplicate lane provider id: ${id}`);
    if (!object(rawProfile) || Object.keys(rawProfile).some((key) => !PROFILE_FIELDS.has(key))) {
      throw new Error(`invalid profile for lane provider: ${id}`);
    }
    const baseUrl = typeof rawProfile.baseUrl === "string" ? rawProfile.baseUrl.trim().replace(/\/+$/, "") : "";
    const keychainService = typeof rawProfile.keychainService === "string" ? rawProfile.keychainService.trim() : "";
    if (!baseUrl || !keychainService || !object(rawProfile.models)) {
      throw new Error(`lane provider ${id} requires baseUrl, keychainService and models`);
    }
    const models: Record<string, string> = Object.create(null);
    for (const [rawAlias, rawWire] of Object.entries(rawProfile.models)) {
      const alias = rawAlias.trim();
      if (!alias || alias.includes(":") || /\s/.test(alias) || alias.length > 64) {
        throw new Error(`invalid model alias for lane provider ${id}: ${rawAlias}`);
      }
      if (Object.hasOwn(models, alias)) throw new Error(`duplicate model alias for lane provider ${id}: ${alias}`);
      if (typeof rawWire !== "string" || !rawWire.trim()) throw new Error(`invalid wire model for ${id}:${alias}`);
      models[alias] = rawWire.trim();
    }
    const profileModelCount = Object.keys(models).length;
    if (profileModelCount === 0) throw new Error(`lane provider ${id} requires at least one model`);
    namedModels += profileModelCount;
    out[id] = { baseUrl, keychainService, models };
  }
  if (namedModels > MAX_NAMED_MODELS) {
    throw new Error(`laneProviders allows at most ${MAX_NAMED_MODELS} named-provider model aliases`);
  }
  laneModelChoices(out);
  return out;
}

export function laneModelChoices(
  _providers?: LaneProviderMap,
  opencodeModels?: Readonly<Record<string, string>>,
  onlyOpencodeModels?: boolean,
): { name: string; value: string }[] {
  const opencodeChoices = buildOpencodeAcpChoices(opencodeModels);
  const sourceChoices =
    onlyOpencodeModels && opencodeChoices.length > 0 ? opencodeChoices : [...ACP_MODEL_CHOICES, ...opencodeChoices];
  const choices: { name: string; value: string }[] = sourceChoices.map((acp) => ({
    name: acp.name,
    value: acp.value,
  }));
  if (choices.length > MAX_SETTABLE_CHOICES) throw new Error("lane model choices exceed the 24 settable-choice limit");
  if (choices.some((choice) => choice.name.length > 100 || choice.value.length > 100)) {
    throw new Error("lane model choice labels and values must be at most 100 characters");
  }
  return choices;
}

export function isLaneModelChoice(
  value: unknown,
  providers?: LaneProviderMap,
  opencodeModels?: Readonly<Record<string, string>>,
  onlyOpencodeModels?: boolean,
): value is string {
  return (
    typeof value === "string" &&
    laneModelChoices(providers, opencodeModels, onlyOpencodeModels).some((choice) => choice.value === value)
  );
}

export function resolveLaneRoute(
  rawValue: string,
  options: {
    laneApi?: LaneApi;
    laneProviders?: LaneProviderMap;
    modelMapping?: Readonly<Record<string, string>>;
    opencodeModels?: Readonly<Record<string, string>>;
    acp?: { opencodeModels?: Readonly<Record<string, string>> };
  },
): LaneRoute {
  const value = rawValue.trim();
  const opencodeModels = options.opencodeModels ?? options.acp?.opencodeModels;
  const acpChoice = resolveCanonicalAcpChoice(value, opencodeModels);
  if (acpChoice) {
    return {
      value: acpChoice.value,
      provider: acpChoice.cli,
      model: acpChoice.value,
      wireModel: acpChoice.wireModel,
      explicit: true,
      acp: { cli: acpChoice.cli, model: acpChoice.wireModel },
    };
  }
  const colon = value.indexOf(":");
  if (colon < 0) {
    return {
      value,
      provider: options.laneApi ? "laneApi" : "claude",
      model: value,
      wireModel: resolveMappedModel(value, options.modelMapping),
      explicit: false,
      ...(options.laneApi ? { api: options.laneApi } : {}),
    };
  }
  const provider = value.slice(0, colon).trim().toLowerCase();
  const model = value.slice(colon + 1).trim();
  if (!provider || !model || model.includes(":")) throw new Error(`invalid lane model route: ${value}`);
  if (provider === "claude") {
    if (!MODEL_CHOICES.some((choice) => choice.value === model)) throw new Error(`invalid direct Claude model: ${model}`);
    return { value: `claude:${model}`, provider, model, wireModel: model, explicit: true };
  }
  if (provider === "opencode") {
    if (!isValidOpencodeWireModel(model)) {
      throw new Error(`unknown model for ACP provider ${provider}: ${model}`);
    }
    return {
      value: `opencode:${model}`,
      provider: "opencode",
      model: `opencode:${model}`,
      wireModel: model,
      explicit: true,
      acp: { cli: "opencode", model },
    };
  }
  if (provider === "gemini" || provider === "agy" || provider === "chatgpt" || provider === "codex") {
    throw new Error(`unknown model for ACP provider ${provider}: ${model}`);
  }
  const profile = options.laneProviders && Object.hasOwn(options.laneProviders, provider)
    ? options.laneProviders[provider]
    : undefined;
  if (!profile) throw new Error(`unknown lane provider: ${provider}`);
  if (!Object.hasOwn(profile.models, model)) throw new Error(`unknown model for lane provider ${provider}: ${model}`);
  return {
    value: `${provider}:${model}`,
    provider,
    model,
    wireModel: profile.models[model],
    explicit: true,
    api: { baseUrl: profile.baseUrl, keychainService: profile.keychainService },
  };
}
