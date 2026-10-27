/**
 * Lane-level model fallback (2026-08-27).
 *
 * WHY THIS EXISTS
 * ---------------
 * A hermes lane is an INTERACTIVE `claude` session. Until now a lane that hit an
 * upstream block (Anthropic 529 / quota) could only HOLD — `src/broker/sessions.ts`
 * printed a 🚦 banner and waited. If Anthropic is down org-wide, every lane on
 * every machine is down with it, which is exactly the single-point dependency
 * this module removes.
 *
 * Claude Code already ships a native fallback chain (`fallbackModel` in settings:
 * "tried in order when the primary model is overloaded or unavailable"). Two
 * things had to be verified before we could lean on it, and both were, live,
 * against a local logging proxy that force-529'd the primary:
 *
 *   1. The `fallbackModel` SETTINGS key works for interactive sessions. The
 *      "(only works with --print)" caveat in `claude --help` applies to the
 *      `--fallback-model` CLI FLAG only. Verified: an interactive lane whose
 *      primary was 529'd printed "Switched to … due to high demand for …" and
 *      completed the turn on the next model in the chain.
 *
 *   2. Reaching a NON-Anthropic model needs a decoy. Claude Code builds a
 *      different request shape for a model it does not carry in its built-in
 *      registry: the system-reminders go out as a separate `{role:"system"}`
 *      entry inside `messages[]` instead of being folded into the single user
 *      message. cliproxy's Anthropic path tolerates that; its OpenAI converter
 *      does not — `fallbackModel: ["gpt-5.6-sol"]` fell back and then died on
 *      `400 {"detail":"System messages are not allowed"}`.
 *
 *      So we ask for a model Claude Code DOES know (the "decoy") and use its
 *      `modelOverrides` map ("Override mapping from Anthropic model ID to
 *      provider-specific model ID") to rewrite the id on the wire. Verified:
 *      requesting `claude-sonnet-4-6` with
 *      `modelOverrides: {"claude-sonnet-4-6": "gpt-5.6-sol"}` puts `gpt-5.6-sol`
 *      on the wire WITH the registry request shape, and the OpenAI model answers.
 *
 * The decoy is a real model id that we hijack, so a lane whose OWN model is that
 * id would silently run the foreign model instead. planLaneFallback() therefore
 * never allocates a decoy that collides with the lane's primary or with another
 * chain entry, and reports what it had to drop instead of guessing.
 */

/**
 * Ids Claude Code carries in its built-in registry, safe to hijack as decoys.
 * Deliberately NOT the ids hermes actually runs lanes on (opus-5 / sonnet-5):
 * those are outside the 2.1.235 registry anyway, so they cannot serve as decoys.
 * Ordered cheapest-to-lose first.
 */
export const DEFAULT_DECOY_POOL: readonly string[] = [
  "claude-sonnet-4-6",
  "claude-haiku-4-5-20251001",
  "claude-opus-4-6",
];

/** Bare aliases Claude Code resolves itself; treated as native, never decoyed. */
const NATIVE_ALIASES = new Set(["default", "opus", "sonnet", "haiku"]);

export type ModelMapping = Readonly<Record<string, string>>;

// CC 嘅 compact 門檻，唔係 backend 容量。2026/10/14 Kevin VM 實測：gpt-6.1-sol 收過
// 928,669 input，下一個 request 就 "exceeds the context window"，而 1M 門檻下條 lane
// 由頭到尾冇 compact 過 ⇒ 留 20% 位畀 tokenizer 差異同一次過嘅大 tool result。
const BACKEND_COMPACT_WINDOWS = new Map([
  ["gpt-6.1-sol", 800000],
  ["gpt-6-astra", 800000],
  ["kimi-k3.1-pro", 1000000],
]);

function bareModelId(model: string): string {
  return model.trim().replace(/\[1m\]$/i, "");
}

export function resolvePlanModel(model: string, plan?: LaneFallbackPlan): string {
  return plan?.modelOverrides?.[model] ?? plan?.modelOverrides?.[bareModelId(model)] ?? model;
}

/** Resolve exactly once; prototype properties are never model routes. */
export function resolveMappedModel(model: string, mapping?: ModelMapping): string {
  const id = model.trim();
  const key = id.toLowerCase();
  return mapping && Object.hasOwn(mapping, key) ? mapping[key]!.trim() : id;
}

export interface LaneFallbackPlan {
  /** Primary decoy, when the requested backend is not native. */
  primaryModel?: string;
  /** `fallbackModel` for the lane's --settings; undefined when nothing to add. */
  fallbackModel?: string[];
  /** `modelOverrides` for the lane's --settings; undefined when no decoy needed. */
  modelOverrides?: Record<string, string>;
  autoCompactWindow?: number;
  /** Chain entries dropped because no decoy was available. Caller should log. */
  skipped: string[];
}

/** An id Claude Code resolves natively (so it emits the registry request shape). */
export function isNativeModelId(id: string): boolean {
  const t = id.trim().toLowerCase();
  return t.startsWith("claude-") || NATIVE_ALIASES.has(t);
}

/**
 * Translate a human-written fallback chain into the `fallbackModel` /
 * `modelOverrides` pair that Claude Code actually understands.
 *
 * `chain` is written with REAL model ids — `["claude-sonnet-5", "gpt-5.6-sol"]`.
 * Non-native entries are swapped for a decoy plus an override, so the config
 * stays readable and the decoy mechanism stays an implementation detail.
 */
export function planLaneFallback(
  chain: readonly string[] | undefined,
  spawnModel: string,
  decoyPool: readonly string[] = DEFAULT_DECOY_POOL,
  modelMapping?: ModelMapping,
): LaneFallbackPlan {
  const backend = resolveMappedModel(spawnModel, modelMapping);
  const mappedChain = chain?.map((id) => resolveMappedModel(id, modelMapping));
  if (backend && !isNativeModelId(backend)) {
    const plan = planLaneFallback([backend, ...(mappedChain ?? [])], "", decoyPool);
    const primaryModel = plan.fallbackModel?.[0];
    if (!primaryModel || resolvePlanModel(primaryModel, plan) !== backend) {
      throw new Error(`No decoy available for primary model: ${backend}`);
    }
    return {
      ...plan,
      primaryModel,
      fallbackModel: plan.fallbackModel!.length > 1 ? plan.fallbackModel!.slice(1) : undefined,
    };
  }
  chain = mappedChain;
  spawnModel = backend;
  const skipped: string[] = [];
  if (!chain || chain.length === 0) return { skipped };

  const primary = bareModelId(spawnModel).toLowerCase();
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const raw of chain) {
    if (typeof raw !== "string") continue;
    const id = raw.trim();
    if (!id) continue;
    const key = bareModelId(id).toLowerCase();
    // Falling back to the model that just failed is a no-op, not an error.
    if (key === primary || seen.has(key)) continue;
    seen.add(key);
    entries.push(id);
  }
  if (entries.length === 0) return { skipped };

  // A decoy must not shadow the lane's own model, nor a model already named in
  // the chain — hijacking either would silently reroute a turn we meant to keep.
  const reserved = new Set<string>([primary, ...seen]);
  const usedDecoys = new Set<string>();
  const fallbackModel: string[] = [];
  const modelOverrides: Record<string, string> = {};
  const foreignWindows: number[] = [];
  let wideContext = false;

  for (const id of entries) {
    if (isNativeModelId(id)) {
      fallbackModel.push(id);
      continue;
    }
    const decoy = decoyPool.find(
      (d) => !reserved.has(bareModelId(d).toLowerCase()) && !usedDecoys.has(bareModelId(d).toLowerCase()),
    );
    if (!decoy) {
      skipped.push(id);
      continue;
    }
    const bareDecoy = bareModelId(decoy);
    const contextWindow = BACKEND_COMPACT_WINDOWS.get(id.toLowerCase());
    usedDecoys.add(bareDecoy.toLowerCase());
    fallbackModel.push(contextWindow ? `${bareDecoy}[1m]` : decoy);
    modelOverrides[bareDecoy] = id;
    foreignWindows.push(contextWindow ?? 200000);
    wideContext ||= contextWindow !== undefined;
  }

  return {
    fallbackModel: fallbackModel.length > 0 ? fallbackModel : undefined,
    modelOverrides: Object.keys(modelOverrides).length > 0 ? modelOverrides : undefined,
    ...(wideContext ? { autoCompactWindow: Math.min(...foreignWindows) } : {}),
    skipped,
  };
}

/**
 * argv for running a single `claude -p` on `model`.
 *
 * The metered path (heartbeat, scheduled jobs, `send`) spawns claude directly
 * instead of through a lane, so it has no `--settings` of its own and therefore
 * no way to reach a model outside Claude Code's registry. A foreign id here gets
 * the same decoy treatment a lane's fallback chain gets: `--model` names a
 * registry model so the request keeps the shape cliproxy's OpenAI converter
 * accepts, and a one-key `--settings` rewrites it on the wire.
 *
 * A native id returns exactly what the callers built by hand before, so the
 * metered path is byte-identical unless someone actually configures a foreign
 * model — the case where the alternative is "does not run at all".
 */
export function modelSpawnArgs(
  model: string,
  decoyPool: readonly string[] = DEFAULT_DECOY_POOL,
  modelMapping?: ModelMapping,
): string[] {
  const id = resolveMappedModel(model, modelMapping);
  if (!id) return [];
  if (isNativeModelId(id)) return ["--model", id];
  const decoy = decoyPool[0];
  // No pool means no way to reach it; ask for it straight and let the provider
  // answer, rather than silently downgrading to a model the caller never named.
  if (!decoy) return ["--model", id];
  const plan = planLaneFallback(undefined, id, decoyPool);
  return [
    "--model", plan.primaryModel!, "--settings", JSON.stringify({
      modelOverrides: plan.modelOverrides,
      ...(plan.autoCompactWindow ? { autoCompactWindow: plan.autoCompactWindow } : {}),
    }),
  ];
}
