import { resolveMappedModel } from "./lane-fallback";

export const MODEL_CHOICES = [
  { name: "Claude Opus (latest alias)", value: "opus" },
  { name: "Claude Sonnet (latest alias)", value: "sonnet" },
  { name: "Claude Haiku (latest alias)", value: "haiku" },
  { name: "Claude Fable (latest alias)", value: "fable" },
] as const;

const BACKEND_NAMES: Readonly<Record<string, string>> = {
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-fable-5-1": "Claude Fable 5.1",
  "claude-sonnet-4-6": "Claude Sonnet 4.6",
  "claude-sonnet-4-6[1m]": "Claude Sonnet 4.6 (1M)",
  "claude-haiku-4-5-20251001": "Claude Haiku 4.5",
  "claude-haiku-4-5-20251001[1m]": "Claude Haiku 4.5 (1M)",
  "claude-opus-4-6": "Claude Opus 4.6",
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
}

const RESERVED_PROVIDERS = new Set(["claude", "default", "laneapi"]);
const PROFILE_FIELDS = new Set(["baseUrl", "keychainService", "models"]);
const MAX_NAMED_MODELS = 16;
const MAX_SETTABLE_CHOICES = 24;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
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
  if (namedModels > MAX_NAMED_MODELS) throw new Error("laneProviders allows at most 16 named-provider model aliases");
  laneModelChoices(out);
  return out;
}

export function laneModelChoices(providers?: LaneProviderMap): { name: string; value: string }[] {
  const choices = [
    ...MODEL_CHOICES.map((choice) => ({ name: choice.name, value: choice.value })),
    ...MODEL_CHOICES.map((choice) => ({ name: `Claude direct: ${choice.name}`, value: `claude:${choice.value}` })),
  ];
  for (const [provider, profile] of Object.entries(providers ?? {})) {
    for (const [alias, wire] of Object.entries(profile.models)) {
      choices.push({ name: `${provider}: ${modelDisplayName(wire)} (${wire})`, value: `${provider}:${alias}` });
    }
  }
  if (choices.length > MAX_SETTABLE_CHOICES) throw new Error("lane model choices exceed the 24 settable-choice limit");
  if (choices.some((choice) => choice.name.length > 100 || choice.value.length > 100)) {
    throw new Error("lane model choice labels and values must be at most 100 characters");
  }
  return choices;
}

export function isLaneModelChoice(value: unknown, providers?: LaneProviderMap): value is string {
  return typeof value === "string" && laneModelChoices(providers).some((choice) => choice.value === value);
}

export function resolveLaneRoute(
  rawValue: string,
  options: {
    laneApi?: LaneApi;
    laneProviders?: LaneProviderMap;
    modelMapping?: Readonly<Record<string, string>>;
  },
): LaneRoute {
  const value = rawValue.trim();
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
