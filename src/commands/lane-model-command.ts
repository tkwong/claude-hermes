import type { LaneFallbackPlan, ModelMapping } from "../broker/lane-fallback";
import { CLEAR_VALUE, readLaneOverride, setLaneOverride } from "../broker/lane-overrides";
import type { LaneApi, LaneProviderMap } from "../broker/lane-providers";
import {
  getModelChoices,
  presentConfiguredModel,
  presentLaunchedModel,
  resolveModelChoice,
} from "../model-catalog";

export interface LaneModelCommandInput {
  cwd: string;
  arg: string | null;
  globalModel: string;
  modelMapping?: ModelMapping;
  laneApi?: LaneApi;
  laneProviders?: LaneProviderMap;
  opencodeModels?: Readonly<Record<string, string>>;
  onlyOpencodeModels?: boolean;
  lane?: {
    state: string;
    launchModel?: string;
    launchProvider?: string;
    fallbackPlan?: LaneFallbackPlan;
  } | null;
  effort?: string;
  includeChoices?: boolean;
  overrideFile?: string;
  recycleLane?: () => Promise<void>;
}

export interface LaneModelCommandResult {
  kind: "report" | "set" | "cleared" | "invalid" | "writeFailed" | "recycleFailed";
  message: string;
}

export async function executeLaneModelCommand(
  input: LaneModelCommandInput,
): Promise<LaneModelCommandResult> {
  const arg = input.arg?.trim() ?? "";
  if (!arg) return report(input);

  const clearing = arg.toLowerCase() === CLEAR_VALUE;
  const value = clearing
    ? null
    : resolveModelChoice(
        arg,
        input.modelMapping,
        input.laneProviders,
        input.laneApi,
        input.opencodeModels,
        input.onlyOpencodeModels,
      );
  if (!clearing && !value) {
    return {
      kind: "invalid",
      message: `⚠️ \`${arg}\` 唔係合法嘅 model / not a valid model value`,
    };
  }

  try {
    setLaneOverride(input.cwd, { model: value }, input.overrideFile);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      kind: "writeFailed",
      message: `⚠️ 寫唔到 model override (${reason}),乜都冇改 / failed to persist the model override — nothing changed`,
    };
  }

  const requested = clearing ? input.globalModel : value!;
  const presentation = presentConfiguredModel(requested, input.modelMapping, input);
  const action = clearing ? "cleared" : "set";
  try {
    await input.recycleLane?.();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      kind: "recycleFailed",
      message: `🎛️ Model 已保存做 **${presentation.name}**，但 recycle 失敗 (${reason})，下次開 lane 生效 / model saved — recycle failed; applies on next lane spawn`,
    };
  }

  const recycled = input.recycleLane !== undefined;
  if (clearing) {
    return {
      kind: action,
      message: recycled
        ? `🎛️ model override 清咗,跌返落 **${presentation.name}**,條 lane recycle 緊 / model override cleared → ${presentation.name} — lane recycling`
        : `🎛️ model override 清咗,跌返落 **${presentation.name}**,下次開 lane 生效 / model override cleared → ${presentation.name} — applies on next lane spawn`,
    };
  }
  return {
    kind: action,
    message: recycled
      ? `🎛️ model 改咗做 **${presentation.name}**,條 lane recycle 緊 / model set to ${presentation.name} — lane recycling`
      : `🎛️ model 改咗做 **${presentation.name}**,下次開 lane 生效 / model set to ${presentation.name} — applies on next lane spawn`,
  };
}

function report(input: LaneModelCommandInput): LaneModelCommandResult {
  const current = readLaneOverride(input.cwd, input.overrideFile);
  let configuredName = "unavailable (invalid route)";
  let configuredProvider: string | undefined;
  try {
    const configured = presentConfiguredModel(current?.model ?? input.globalModel, input.modelMapping, input);
    configuredName = configured.name;
    configuredProvider = configured.provider;
  } catch {
    // A removed provider must not hide the last-known live route.
  }
  const source = current?.model ? "channel override" : "daemon default";
  const active = input.lane?.state === "live"
    ? presentLaunchedModel(input.lane.launchModel, input.lane.fallbackPlan, input.lane.launchProvider)
    : undefined;
  const unavailable = `unavailable${input.lane ? ` (${input.lane.state})` : " (no active lane)"}`;
  const lines = [
    `🎛️ 呢個 channel 條 lane \`${input.cwd}\` / this channel's lane`,
    `• configured: ${configuredName} (next lane spawn; ${source})`,
    ...(configuredProvider ? [`• configured provider: ${configuredProvider} (next lane spawn)`] : []),
  ];
  if (input.lane !== undefined) {
    lines.push(
      `• active: ${active ? `${active.name} (last spawn)` : unavailable}`,
      `• active provider: ${active?.provider ? `${active.provider} (last spawn)` : unavailable}`,
    );
  }
  if (input.lane?.fallbackPlan?.fallbackModel?.length) {
    lines.push("CC 內部 fallback 未追蹤 / CC-internal fallback not tracked");
  }
  if (input.effort) lines.push(`• effort: ${input.effort}`);
  if (input.includeChoices) {
    lines.push("", "Available models / 可用 model:");
    getModelChoices(
      input.modelMapping,
      input.laneProviders,
      input.laneApi,
      input.opencodeModels,
      input.onlyOpencodeModels,
    ).forEach((choice, index) => {
        lines.push(`${index + 1}. ${choice.name}`);
      },
    );
    lines.push("用 `/model <編號或名>` 轉，`/model default` 清除 override / use a number or name; default clears");
  } else {
    lines.push("用 `/model` 改,改完自動 recycle / set with /model (auto-recycles)");
  }
  return { kind: "report", message: lines.join("\n") };
}
