import {
  isLaneModelChoice,
  laneModelChoices,
  modelDisplayName,
  resolveCanonicalAcpChoice,
  resolveLaneRoute,
  type LaneApi,
  type LaneProviderMap,
} from "./broker/lane-providers";
import { resolvePlanModel, type LaneFallbackPlan, type ModelMapping } from "./broker/lane-fallback";

export { modelDisplayName } from "./broker/lane-providers";

export interface ModelPresentation {
  requestedId: string;
  backendId: string;
  name: string;
  provider?: string;
}

export function getModelChoices(
  mapping?: ModelMapping,
  providers?: LaneProviderMap,
  laneApi?: LaneApi,
  opencodeModels?: Readonly<Record<string, string>>,
  onlyOpencodeModels?: boolean,
): Array<{ name: string; value: string }> {
  return laneModelChoices(providers, opencodeModels, onlyOpencodeModels).map((choice) => {
    if (
      choice.value.startsWith("gemini:") ||
      choice.value.startsWith("chatgpt:") ||
      choice.value.startsWith("opencode:")
    ) {
      return choice;
    }
    const presentation = presentConfiguredModel(choice.value, mapping, { laneApi, laneProviders: providers, opencodeModels });
    const canonical = choice.value.startsWith("claude:") ? `claude:${presentation.backendId}` : presentation.backendId;
    return canonical === choice.value
      ? choice
      : { value: choice.value, name: `${presentation.provider}: ${presentation.name} (${presentation.backendId})` };
  });
}

export function resolveModelChoice(
  input: string,
  mapping?: ModelMapping,
  providers?: LaneProviderMap,
  laneApi?: LaneApi,
  opencodeModels?: Readonly<Record<string, string>>,
  onlyOpencodeModels?: boolean,
): string | undefined {
  const value = input.trim();
  const choices = getModelChoices(mapping, providers, laneApi, opencodeModels, onlyOpencodeModels);
  if (/^\d+$/.test(value)) return choices[Number(value) - 1]?.value;
  const acpChoice = resolveCanonicalAcpChoice(value, opencodeModels);
  if (acpChoice && isLaneModelChoice(acpChoice.value, providers, opencodeModels, onlyOpencodeModels)) return acpChoice.value;
  const lower = value.toLowerCase();
  const matches = choices.filter((choice) => {
    if (choice.value.toLowerCase() === lower || choice.name.toLowerCase() === lower) return true;
    const presentation = presentConfiguredModel(choice.value, mapping, { laneApi, laneProviders: providers, opencodeModels });
    return presentation.name.toLowerCase() === lower;
  });
  return matches.length === 1 && isLaneModelChoice(matches[0]!.value, providers, opencodeModels, onlyOpencodeModels)
    ? matches[0]!.value
    : undefined;
}

export function presentConfiguredModel(
  value: string,
  mapping: ModelMapping | undefined,
  options: {
    laneApi?: LaneApi;
    laneProviders?: LaneProviderMap;
    opencodeModels?: Readonly<Record<string, string>>;
    acp?: { opencodeModels?: Readonly<Record<string, string>> };
  },
): ModelPresentation {
  const requested = value.trim();
  if (!requested) {
    return { requestedId: "default", backendId: "default", name: "default", provider: options.laneApi ? "laneApi" : "claude" };
  }
  const route = resolveLaneRoute(requested, { ...options, modelMapping: mapping });
  return {
    requestedId: route.value,
    backendId: route.wireModel || "default",
    name: modelDisplayName(route.wireModel || "default"),
    provider: route.provider,
  };
}

export function presentLaunchedModel(
  launchModel: string | undefined,
  plan?: LaneFallbackPlan,
  launchProvider?: string,
): ModelPresentation | undefined {
  if (!launchModel) return undefined;
  const requestedId = launchModel.trim();
  const backendId = resolvePlanModel(requestedId, plan);
  return { requestedId, backendId, name: modelDisplayName(backendId), provider: launchProvider };
}
