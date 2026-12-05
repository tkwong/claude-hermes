import {
  DEFAULT_EMAIL_WATCH_INTERVAL_MS,
  type EmailWatchAccount,
  type EmailWatcherConfig,
} from "./broker/email-watcher";
import { parseLaneProviders, parseOpencodeModels, type LaneProviderMap } from "./broker/lane-providers";
import { isAbsolute, relative, resolve } from "path";
import { mkdir } from "fs/promises";
import { existsSync } from "fs";
import { normalizeTimezoneName, resolveTimezoneOffsetMinutes } from "./timezone";
import { hermesDir, settingsFile, jobsDir, logsDir } from "./paths";

const DEFAULT_SETTINGS: Settings = {
  model: "",
  api: "",
  fallback: {
    model: "",
    api: "",
  },
  agentic: {
    enabled: false,
    defaultMode: "implementation",
    modes: [
      {
        name: "planning",
        model: "opus",
        keywords: [
          "plan", "design", "architect", "strategy", "approach",
          "research", "investigate", "analyze", "explore", "understand",
          "think", "consider", "evaluate", "assess", "review",
          "system design", "trade-off", "decision", "choose", "compare",
          "brainstorm", "ideate", "concept", "proposal",
        ],
        phrases: [
          "how to implement", "how should i", "what's the best way to",
          "should i", "which approach", "help me decide", "help me understand",
        ],
      },
      {
        name: "implementation",
        model: "sonnet",
        keywords: [
          "implement", "code", "write", "create", "build", "add",
          "fix", "debug", "refactor", "update", "modify", "change",
          "deploy", "run", "execute", "install", "configure",
          "test", "commit", "push", "merge", "release",
          "generate", "scaffold", "setup", "initialize",
        ],
      },
    ],
  },
  timezone: "UTC",
  timezoneOffsetMinutes: 0,
  heartbeat: {
    enabled: false,
    interval: 15,
    prompt: "",
    excludeWindows: [],
    forwardToTelegram: false,
    forwardToDiscord: false,
  },
  telegram: { token: "", allowedUserIds: [], groupDirectories: {}, useBrokerSessions: false, respondToAllGroupMessages: false, groupRespondToAll: {}, streamChannels: [], streamOptOut: [], workingIndicator: true },
  discord: { token: "", allowedUserIds: [], listenChannels: [], streamChannels: [], streamOptOut: [], statusChannelId: "", channelDirectories: {}, useBrokerSessions: false, workingIndicator: true },
  mattermost: { baseUrl: "", token: "", allowedUserIds: [], channelDirectories: {}, teamDirectories: {}, laneTeamIds: [], respondToAllChannelMessages: false, channelRespondToAll: {}, workingIndicator: true },
  security: { level: "moderate", allowedTools: [], disallowedTools: [], bypassPermissions: false },
  stt: { baseUrl: "", model: "", language: "", prompt: "" },
  plugins: { preflightOnStart: false },
  logging: { includeBodies: false },
  memory: { dreamCron: false, dreamIntervalHours: 24, dreamAgeDays: 7 },
  learning: { captureCandidateSkills: true },
  contextRelief: { enabled: true, idleMs: 3 * 60 * 60_000, contextPct: 65, minGapMs: 24 * 60 * 60_000, thrashAlert: true, thrashResetMs: 10 * 60_000 },
  forwarding: { errorCooldownMs: 30 * 60_000 },
  strictMcpConfig: {},
};

export interface HeartbeatExcludeWindow {
  days?: number[];
  start: string;
  end: string;
}

export interface HeartbeatConfig {
  enabled: boolean;
  interval: number;
  prompt: string;
  excludeWindows: HeartbeatExcludeWindow[];
  forwardToTelegram: boolean;
  forwardToDiscord: boolean;
}

export interface TelegramConfig {
  token: string;
  allowedUserIds: number[];
  /**
   * Per-user lane ACL: user id (as a string) → the cwds that user may reach.
   * Absent entry = unchanged behaviour (the `allowedUserIds` gate alone);
   * present entry = fail-closed to exactly that list, on any gateway, DM or
   * group. Lets ONE outsider be scoped to ONE project without spending a whole
   * `legacyBots` token on them. See src/user-lanes.ts for the full rationale.
   */
  userLanes?: Record<string, string[]>;
  /**
   * chat_id (as string, may be negative) → project working directory (cwd)
   * for that group chat's Claude runs. Mirrors discord's `channelDirectories`.
   * Default {}. A DM chat_id (== the user id) is never in this map, so DMs
   * always resolve to the daemon cwd.
   */
  groupDirectories?: Record<string, string>;
  /**
   * Route Telegram runs to long-running interactive `claude --channels` sessions
   * via the broker+shim instead of the metered `claude -p --resume` path.
   * Default false = broker off; flipping on requires a daemon restart (or is
   * detected by the hot-reload loop). Mirrors discord's `useBrokerSessions`.
   */
  useBrokerSessions?: boolean;
  /**
   * Full same-brain group mode: when true, the bot handles EVERY group message
   * from an allowlisted user, not just @-mentions / `/commands` / replies-to-bot.
   * The allowlist still gates WHO. Default false = the conservative mention gate.
   */
  respondToAllGroupMessages?: boolean;
  /**
   * Per-group override of `respondToAllGroupMessages`, keyed by chat_id string
   * (same key space as `groupDirectories`). An entry always wins over the
   * global flag, so this works in both directions: `true` opts ONE group into
   * same-brain mode while every other group keeps the mention gate, and
   * `false` opts one group out when the global flag is on. Absent key = fall
   * back to the global flag. Default {}.
   */
  groupRespondToAll?: Record<string, boolean>;
  /** Legacy opt-in list — ignored since the live activity card became default-on; see streamOptOut. */
  streamChannels?: string[];
  /** Chat IDs (as strings) that do NOT get the live activity card (native status line + subagent tree). */
  streamOptOut?: string[];
  /**
   * Post-final ⏳ working indicator (spec 2026-07-19): when a broker lane replies
   * final and keeps working autonomously, post ONE edit-in-place ⏳ status to the
   * chat (cleared when the work stops or the next turn starts). Default true —
   * set false to opt a platform out.
   */
  workingIndicator?: boolean;
  /**
   * TEMPORARY (strangler, 2026-07-27 macmini fleet migration): extra bot
   * tokens, each hard-bound to ONE project cwd, so existing per-project team
   * bots can be served by this broker with zero team-visible change. DMs AND
   * group messages to a legacy bot all land in its project's lane. Deleting
   * this block fully removes the legacy path — nothing else references it.
   * Entries whose cwd duplicates an earlier entry are dropped (cwd is the
   * routing identity; a duplicate would make egress token resolution ambiguous).
   */
  legacyBots?: TelegramLegacyBot[];
}

/** One temporary legacy per-project bot (see TelegramConfig.legacyBots). */
export interface TelegramLegacyBot {
  token: string;
  cwd: string;
  /** Human-readable name; also the per-bot offset-file key (default `legacy<index>`). */
  label?: string;
  /** Per-bot allowlist; empty/absent falls back to the main telegram.allowedUserIds. */
  allowedUserIds?: number[];
  groupAllowedUserIds?: Record<string, number[]>;
}

export interface DiscordConfig {
  token: string;
  allowedUserIds: string[]; // Discord snowflake IDs exceed Number.MAX_SAFE_INTEGER
  /**
   * Per-user lane ACL — the Discord twin of `telegram.userLanes`, keyed by
   * snowflake. Same semantics (absent = unscoped, present = fail-closed to that
   * list), same predicate (src/user-lanes.ts), enforced against the resolved
   * channel cwd. Kept as a separate map rather than one shared top-level block
   * because the two id spaces are unrelated.
   */
  userLanes?: Record<string, string[]>;
  listenChannels: string[]; // Channel IDs where bot responds to all messages (no mention needed)
  streamChannels?: string[]; // Legacy opt-in list — ignored since the card became default-on; see streamOptOut
  streamOptOut?: string[]; // Channel IDs (a thread follows its parent) that do NOT get the live activity card
  statusChannelId?: string; // Channel ID where live job/heartbeat status messages are posted
  channelDirectories?: Record<string, string>; // Channel ID → project working directory (cwd) for that channel's Claude runs
  /**
   * Phase-1 broker: route Discord runs to long-running interactive
   * `claude --channels` sessions (subscription-billed) via the broker+shim
   * instead of the metered `claude -p --resume` path. Default false =
   * existing metered path = instant rollback lever.
   */
  useBrokerSessions?: boolean;
  /**
   * Broker idle-reap: kill a lane's interactive claude session after this many
   * minutes with no user activity (no inbound), reclaiming idle processes. A
   * reaped lane cold-starts on the next message. Default 60; 0 disables.
   */
  idleReapMinutes?: number;
  /**
   * Broker connect watchdog: how long to wait for a freshly-spawned lane's shim
   * to say hello before treating the boot as failed (recycle + backoff). Must be
   * generous enough to cover resuming a large session under load — a multi-MB
   * transcript resumed while a compact runs can take well past the old 30s,
   * which got legitimately-booting lanes killed mid-resume. Default 120; min 30.
   */
  connectTimeoutSeconds?: number;
  /**
   * Gateway deaf-sweep (#40): every N minutes, ask the REST API whether a
   * watched channel/DM holds an allowlisted message the gateway never
   * dispatched. A one-way-deaf socket — heartbeating, ACKing, still able to
   * POST — looks perfectly healthy to every local signal, so REST-vs-delivered
   * is the only proof. A hit is recovered AND forces a fresh IDENTIFY.
   * Default 10; 0 disables.
   */
  gatewaySweepMinutes?: number;
  /**
   * Post-final ⏳ working indicator (spec 2026-07-19): when a broker lane replies
   * final and keeps working autonomously, post ONE edit-in-place ⏳ status to the
   * channel (cleared when the work stops or the next turn starts). Default true —
   * set false to opt a platform out.
   */
  workingIndicator?: boolean;
}

/**
 * Mattermost bridge (2026-09). A THIRD chat platform beside Telegram/Discord,
 * shaped after DiscordConfig because the unit is a channel, not a chat id.
 * Off unless `token` is non-empty.
 */
export interface MattermostConfig {
  /** e.g. https://mm.example.com — no trailing slash, no /api/v4. */
  baseUrl: string;
  /** Bot personal access token. Keep it out of git: keychain → settings at deploy. */
  token: string;
  /** Mattermost user ids allowed to drive the bot. Empty = nobody (fail-closed). */
  allowedUserIds: string[];
  /** channel_id → cwd. */
  channelDirectories: Record<string, string>;
  /**
   * team_id → cwd. One entry covers every channel in the team, including ones
   * created after boot, which a per-channel map cannot.
   */
  teamDirectories: Record<string, string>;
  /**
   * Teams scanned at start-up for mirrored-lane markers, so a Mattermost channel
   * answers in the SAME lane as the Discord thread it mirrors.
   */
  laneTeamIds: string[];
  /** Answer every message in these channels, not just @-mentions. */
  respondToAllChannelMessages: boolean;
  /** Per-channel override of the flag above; only real booleans are honoured. */
  channelRespondToAll: Record<string, boolean>;
  userLanes?: Record<string, string[]>;
  /** Post-final "⏳ working" indicator; same off-switch as the other platforms. */
  workingIndicator?: boolean;
}

export type SecurityLevel =
  | "locked"
  | "strict"
  | "moderate"
  | "unrestricted";

export interface SecurityConfig {
  level: SecurityLevel;
  allowedTools: string[];
  disallowedTools: string[];
  /**
   * Force `--dangerously-skip-permissions` on top of whatever the level
   * would derive. Acts as an OR override: `strict` / `moderate` /
   * `unrestricted` already auto-emit bypass (the daemon is headless — a
   * prompt means a hang), so this flag only changes behavior for `locked`,
   * where it lets the caller run unattended Edit/Write via a narrow
   * `allowedTools` list. Off by default.
   */
  bypassPermissions: boolean;
}

export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max";

export interface AcpRuntimeSettings {
  agyBin?: string;
  codexBin?: string;
  opencodeBin?: string;
  agyMode?: "default" | "accept-edits" | "auto" | "plan";
  codexSandboxMode?: "read-only" | "workspace-write" | "agent" | "agent-full-access";
  opencodeMode?: "build" | "plan";
  opencodeModels?: Record<string, string>;
  onlyOpencodeModels?: boolean;
}

export interface Settings {
  model: string;
  api: string;
  /**
   * Route BROKER LANES through an Anthropic-compatible proxy (2026-07-20
   * cliproxy flip). Both fields required; the token is read from the macOS
   * keychain at spawn time (`security find-generic-password -s
   * <keychainService>`) and never stored here. Absent = lanes run direct
   * subscription OAuth (pre-flip behavior). Flipping requires a daemon
   * restart (spawn-time config, like model/effort).
   */
  laneApi?: { baseUrl: string; keychainService: string };
  laneProviders?: LaneProviderMap;
  acp?: AcpRuntimeSettings;
  /**
   * Email watcher (broker/email-watcher.ts): the mailboxes event-driven
   * `watch_task` email watches are matched against. Credential FILE PATHS only
   * — never a key inline. Absent / no valid account = watcher off, and every
   * email watch fires on its deadline only (the pre-watcher behaviour).
   * Boot-time config: changing it needs a daemon restart.
   */
  emailWatcher?: EmailWatcherConfig;
  modelMapping?: Record<string, string>;
  effort?: EffortLevel; // Passed to `claude --effort`; unset = CLI default
  fallback: ModelConfig;
  agentic: AgenticConfig;
  timezone: string;
  timezoneOffsetMinutes: number;
  heartbeat: HeartbeatConfig;
  telegram: TelegramConfig;
  discord: DiscordConfig;
  /**
   * Optional in the type so existing fixtures stay typecheck-green; always
   * populated at runtime by `parseSettings`. An empty `token` means the bridge
   * is off, which is the default.
   */
  mattermost?: MattermostConfig;
  security: SecurityConfig;
  stt: SttConfig;
  plugins: PluginsConfig;
  logging: LoggingConfig;
  /**
   * Optional in the type so legacy fixtures stay typecheck-green; always
   * populated at runtime by `parseSettings` from `DEFAULT_SETTINGS.memory`.
   * Callers should use `settings.memory ?? DEFAULT_SETTINGS.memory` (or a
   * local fallback) when reading.
   */
  memory?: MemoryConfig;
  /**
   * Optional in the type so legacy fixtures stay typecheck-green; always
   * populated at runtime by `parseSettings` from `DEFAULT_SETTINGS.learning`.
   * Callers should null-check (`settings.learning?.captureCandidateSkills`)
   * before reading.
   */
  learning?: LearningConfig;
  /**
   * Idle context-relief cycle (spec 2026-08-05): a long-lived broker lane whose
   * context is nearly full and that has been idle for hours gets a distill
   * inbound (flush the important stuff to memory), then a session RESET (fresh
   * id — a recycle's --resume would keep the bloated context). Global, v1 —
   * no per-platform / per-lane override. Optional in the type so legacy
   * fixtures stay typecheck-green; always populated at runtime by
   * `parseSettings`.
   */
  contextRelief?: ContextReliefConfig;
  /**
   * Heartbeat / scheduled-job result forwarding to Discord + Telegram. Optional
   * in the type so legacy fixtures stay typecheck-green; always populated at
   * runtime by `parseSettings`.
   */
  forwarding?: ForwardingConfig;
  /**
   * Per-lane MCP diet (context-floor item 1). Key = the lane's cwd (absolute
   * path, exactly as it appears in `channelDirectories` / `groupDirectories`);
   * value = opt this lane into `--strict-mcp-config`. Default {} — NOBODY is
   * strict, and there is deliberately NO wildcard/global switch: a lane that
   * loses a server it depends on (gmail, browser-pool) dies silently, so the
   * blast radius stays one cwd at a time.
   *
   * Measured 2026-08-15 on this host (two tmux lanes, same flags apart from
   * this one): the control spawned ELEVEN MCP servers — including the channel
   * shim `bun run --cwd .../discord/0.0.4 … start` — while the
   * `--strict-mcp-config` lane spawned ZERO. No shim means no `reply` tool,
   * i.e. a permanently mute lane. So hermes never passes the flag bare: an
   * opted-in lane also gets `--mcp-config <generated>` naming the channel
   * plugin's own server, which is what keeps `reply`/`progress` alive while
   * the other ~50 tools stay out of the context floor.
   */
  strictMcpConfig?: Record<string, boolean>;
}

export interface ForwardingConfig {
  /**
   * Suppress an IDENTICAL forwarded failure (same label + first stderr line) for
   * this long. The first failure of a streak always goes out immediately, and
   * each time the window lapses one more alert goes out annotated with how many
   * were swallowed — so a permanently-broken heartbeat costs 2 messages an hour
   * instead of one per interval forever. Successful runs are never gated.
   * 0 disables the gate (pre-2026-08-19 behaviour). Default 30min.
   */
  errorCooldownMs: number;
}

export interface ContextReliefConfig {
  /** Master switch — default true. */
  enabled: boolean;
  /** How long a lane must be idle before relief may trigger. Default 3h. */
  idleMs: number;
  /** Pane-footer "NN% context used" threshold (1..100). Default 65. */
  contextPct: number;
  /** Minimum gap between two relief cycles on the SAME lane. Default 24h. */
  minGapMs: number;
  /**
   * Alert the operator when Claude Code's own "Autocompact is thrashing" banner
   * shows up in a lane's pane. The relief cycle itself is never triggered by it,
   * because a thrashing lane is busy compacting and cannot answer a distill.
   * Default true.
   */
  thrashAlert: boolean;
  /**
   * Auto-reset a lane whose autocompact has been thrashing CONTINUOUSLY for this
   * long — a fresh session with no --resume, which is the only thing that breaks
   * the loop (a recycle re-loads the same oversized context). Any owed reply is
   * replayed against the fresh context, so the lane answers instead of needing a
   * hand rescue. The reset re-arms the clock, so this doubles as the rate limit:
   * at most one auto-reset per window. 0 disables it (alert only). Default 10min.
   */
  thrashResetMs: number;
}

export interface LearningConfig {
  /**
   * When true, the runner fires the post-turn `captureCandidateSkill` hook
   * after every successful turn. Captured skills land at status=`candidate`
   * for human review — the hook never self-promotes to shadow/active. On
   * by default; set false to opt out for a workspace.
   */
  captureCandidateSkills: boolean;
}

export interface MemoryConfig {
  /**
   * When true, the daemon's 60s cron tick invokes `maybeRunDream` so the
   * Dream consolidation pass fires automatically (rate-limited by
   * `dreamIntervalHours`). Off by default — opt in once you trust the
   * digest output.
   */
  dreamCron: boolean;
  /** Minimum hours between auto-runs. Default 24. */
  dreamIntervalHours: number;
  /** Messages older than this many days are eligible for digestion. Default 7. */
  dreamAgeDays: number;
}

export interface LoggingConfig {
  /**
   * If true, runner logs include the full prompt, stdout, and stderr of every
   * Claude invocation. If false (default), only metadata is persisted: name,
   * timestamp, session id, model, exit code, and byte counts. This affects
   * only `.claude/hermes/logs/*.log`; on-disk state files are unaffected.
   *
   * Default false because those logs can contain third-party message content
   * (DMs, private channel text, STT transcripts) and long-lived credentials
   * passed through prompts.
   */
  includeBodies: boolean;
}

export interface PluginsConfig {
  /**
   * Whether to run preflight (clone third-party repos, `bun install`, enable
   * in project settings) during daemon startup. Off by default — preflight
   * fetches and executes code from the network, so it must be explicitly
   * opted into either here or via the `hermes preflight` CLI.
   */
  preflightOnStart: boolean;
}

export interface AgenticMode {
  name: string;
  model: string;
  keywords: string[];
  phrases?: string[];
}

export interface AgenticConfig {
  enabled: boolean;
  defaultMode: string;
  modes: AgenticMode[];
}

export interface ModelConfig {
  model: string;
  api: string;
  /**
   * Lane-level fallback chain, tried in order when the primary model is
   * overloaded or unavailable. Written with REAL model ids — including
   * non-Anthropic ones served by `laneApi` (e.g. `["claude-sonnet-5",
   * "gpt-5.6-sol"]`) — and translated at spawn time by `planLaneFallback()`
   * into the `fallbackModel` / `modelOverrides` pair Claude Code understands.
   * Only read from `settings.fallback`; unset = lanes hold on an upstream block
   * exactly as before. Spawn-time config, so a recycle applies it.
   */
  chain?: string[];
}

export interface SttConfig {
  /** Base URL of an OpenAI-compatible STT API, e.g. "http://127.0.0.1:8000".
   *  When set, the daemon routes voice transcription through this API instead
   *  of the bundled whisper.cpp binary. */
  baseUrl: string;
  /** Model name passed to the API (default: "Systran/faster-whisper-large-v3").
   *  With no baseUrl this names the local GGML model instead, e.g. "large-v3"
   *  loads models/ggml-large-v3.bin (default: "base.en"). */
  model: string;
  /** Spoken language hint for the local whisper.cpp binary, e.g. "yue" for
   *  Cantonese. Empty means auto-detect, which mis-detects Cantonese badly.
   *  Ignored by the English-only default model and by the remote API.
   *  Optional in the type so existing fixtures stay typecheck-green; always
   *  populated at runtime by `parseSettings`. */
  language?: string;
  /** Initial prompt for the local whisper.cpp binary. Whisper normalises spoken
   *  Cantonese into standard written Chinese ("你現在試一下行不行") unless it is
   *  primed with colloquial text, which flips the output to written Cantonese
   *  ("你而家試下得唔得"). Carried across audio windows so long clips keep the
   *  register. Optional for the same fixture reason as `language`. */
  prompt?: string;
}

let cached: Settings | null = null;
let cachedPath: string | null = null;

export async function initConfig(): Promise<void> {
  await mkdir(hermesDir(), { recursive: true });
  await mkdir(jobsDir(), { recursive: true });
  await mkdir(logsDir(), { recursive: true });

  if (!existsSync(settingsFile())) {
    await Bun.write(settingsFile(), JSON.stringify(DEFAULT_SETTINGS, null, 2) + "\n");
  }
}

const VALID_LEVELS = new Set<SecurityLevel>([
  "locked",
  "strict",
  "moderate",
  "unrestricted",
]);

function parseAgenticMode(raw: any): AgenticMode | null {
  if (!raw || typeof raw !== "object") return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const model = typeof raw.model === "string" ? raw.model.trim() : "";
  if (!name || !model) return null;
  const keywords = Array.isArray(raw.keywords)
    ? raw.keywords.filter((k: unknown) => typeof k === "string").map((k: string) => k.toLowerCase().trim())
    : [];
  const phrases = Array.isArray(raw.phrases)
    ? raw.phrases.filter((p: unknown) => typeof p === "string").map((p: string) => p.toLowerCase().trim())
    : undefined;
  return { name, model, keywords, ...(phrases && phrases.length > 0 ? { phrases } : {}) };
}

function parseAgenticConfig(raw: any): AgenticConfig {
  const defaults = DEFAULT_SETTINGS.agentic;
  if (!raw || typeof raw !== "object") return defaults;

  const enabled = raw.enabled ?? false;

  // Backward compat: old planningModel/implementationModel format
  if (!Array.isArray(raw.modes) && ("planningModel" in raw || "implementationModel" in raw)) {
    const planningModel = typeof raw.planningModel === "string" ? raw.planningModel.trim() : "opus";
    const implModel = typeof raw.implementationModel === "string" ? raw.implementationModel.trim() : "sonnet";
    return {
      enabled,
      defaultMode: "implementation",
      modes: [
        { ...defaults.modes[0], model: planningModel },
        { ...defaults.modes[1], model: implModel },
      ],
    };
  }

  // New modes format
  const modes: AgenticMode[] = [];
  if (Array.isArray(raw.modes)) {
    for (const m of raw.modes) {
      const parsed = parseAgenticMode(m);
      if (parsed) modes.push(parsed);
    }
  }

  return {
    enabled,
    defaultMode: typeof raw.defaultMode === "string" ? raw.defaultMode.trim() : "implementation",
    modes: modes.length > 0 ? modes : defaults.modes,
  };
}

/** id → path map, dropping any entry whose value is not a string. */
function parseStringMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== "object") return {};
  return Object.fromEntries(
    Object.entries(raw as Record<string, unknown>)
      .filter(([, v]) => typeof v === "string")
      .map(([k, v]) => [String(k), String(v)]),
  );
}

function parseUserLanes(raw: unknown, field: string): Record<string, string[]> | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${field}: expected an object mapping user IDs to path arrays`);
  }
  const entries = Object.entries(raw).map(([key, value], index) => {
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string" || !v.trim())) {
      throw new Error(`${field}: entry ${index + 1} must be an array of non-empty path strings`);
    }
    return [key, value.map((v: string) => v.trim())];
  });
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

/**
 * Parse telegram.legacyBots defensively (matching the rest of parseSettings):
 * accept only entries where token and cwd are non-empty strings; label optional
 * string; allowedUserIds optional (coerced like the main list — string ids in
 * settings.json otherwise fail === checks, #91). Invalid entries are dropped
 * silently. Entries whose cwd equals an earlier entry's cwd are duplicates —
 * keep the first, drop the rest (cwd is the routing identity: resolveEgressBot
 * matches workspaceKey(cwd) === sessionKey, so a duplicate cwd would make
 * egress token resolution ambiguous). Absent/non-array → [].
 */
function parseLegacyBots(rawList: unknown): TelegramLegacyBot[] {
  if (!Array.isArray(rawList)) return [];
  const seenCwds = new Set<string>();
  const out: TelegramLegacyBot[] = [];
  for (const entry of rawList) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const token = typeof e.token === "string" ? e.token.trim() : "";
    const cwd = typeof e.cwd === "string" ? e.cwd.trim() : "";
    if (!token || !cwd) continue;
    if (seenCwds.has(cwd)) continue;
    seenCwds.add(cwd);
    const label = typeof e.label === "string" && e.label.trim() ? e.label.trim() : undefined;
    const scoped = Object.hasOwn(e, "groupAllowedUserIds");
    const allowedUserIds = Array.isArray(e.allowedUserIds)
      ? scoped
        ? e.allowedUserIds.filter((v) => typeof v === "string" || typeof v === "number")
            .map(Number).filter((v) => Number.isSafeInteger(v) && v > 0)
        : e.allowedUserIds.map((v: unknown) => Number(v)).filter((n: number) => Number.isFinite(n))
      : undefined;
    const groupAllowedUserIds: Record<string, number[]> | undefined = scoped ? {} : undefined;
    if (groupAllowedUserIds && e.groupAllowedUserIds &&
        typeof e.groupAllowedUserIds === "object" && !Array.isArray(e.groupAllowedUserIds)) {
      for (const [chatId, users] of Object.entries(e.groupAllowedUserIds)) {
        if (!/^-[1-9]\d*$/.test(chatId)) continue;
        groupAllowedUserIds[chatId] = Array.isArray(users)
          ? users.filter((v) => typeof v === "string" || typeof v === "number")
              .map(Number).filter((v) => Number.isSafeInteger(v) && v > 0)
          : [];
      }
    }
    out.push({
      token,
      cwd,
      ...(label !== undefined ? { label } : {}),
      ...(allowedUserIds !== undefined ? { allowedUserIds } : {}),
      ...(groupAllowedUserIds !== undefined ? { groupAllowedUserIds } : {}),
    });
  }
  return out;
}

/**
 * `emailWatcher: { accounts: [{ email, serviceAccountKeyFile } | { email,
 * oauthCredentialsFile }], intervalMs? }`. Malformed accounts are dropped, not
 * fatal — one typo must not take the other mailboxes (or the daemon) down.
 */
export function parseEmailWatcher(raw: unknown): EmailWatcherConfig | undefined {
  if (raw === null || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const accounts: EmailWatchAccount[] = [];
  for (const a of Array.isArray(r.accounts) ? r.accounts : []) {
    if (a === null || typeof a !== "object") continue;
    const e = a as Record<string, unknown>;
    const email = typeof e.email === "string" ? e.email.trim().toLowerCase() : "";
    if (!email.includes("@")) continue;
    if (typeof e.serviceAccountKeyFile === "string" && e.serviceAccountKeyFile.trim()) {
      accounts.push({ email, serviceAccountKeyFile: e.serviceAccountKeyFile.trim() });
    } else if (typeof e.oauthCredentialsFile === "string" && e.oauthCredentialsFile.trim()) {
      accounts.push({ email, oauthCredentialsFile: e.oauthCredentialsFile.trim() });
    }
  }
  if (accounts.length === 0) return undefined;
  const iv = Number(r.intervalMs);
  // Floor at 15s: Gmail quota is generous, but a typo'd `45` (seconds meant as
  // ms) would otherwise hammer three mailboxes 22 times a second.
  const intervalMs = Number.isFinite(iv) && iv >= 15_000 ? Math.round(iv) : DEFAULT_EMAIL_WATCH_INTERVAL_MS;
  return { accounts, intervalMs };
}

function parseModelMapping(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("modelMapping must be an object of model ids");
  }
  const mapping: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(raw)) {
    const id = key.trim().toLowerCase();
    if (!id || typeof value !== "string" || !value.trim() || Object.hasOwn(mapping, id)) {
      throw new Error("modelMapping requires unique non-empty model ids and string backends");
    }
    mapping[id] = value.trim();
  }
  return mapping;
}

const VALID_AGY_MODES = new Set<NonNullable<AcpRuntimeSettings["agyMode"]>>([
  "default",
  "accept-edits",
  "auto",
  "plan",
]);
const VALID_CODEX_MODES = new Set<NonNullable<AcpRuntimeSettings["codexSandboxMode"]>>([
  "read-only",
  "workspace-write",
  "agent",
  "agent-full-access",
]);
const VALID_OPENCODE_MODES = new Set<NonNullable<AcpRuntimeSettings["opencodeMode"]>>([
  "build",
  "plan",
]);

function parseAcpSettings(raw: unknown): AcpRuntimeSettings | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: AcpRuntimeSettings = {};
  if (typeof obj.agyBin === "string" && obj.agyBin.trim()) out.agyBin = obj.agyBin.trim();
  if (typeof obj.codexBin === "string" && obj.codexBin.trim()) out.codexBin = obj.codexBin.trim();
  if (typeof obj.opencodeBin === "string" && obj.opencodeBin.trim()) out.opencodeBin = obj.opencodeBin.trim();
  if (typeof obj.agyMode === "string" && VALID_AGY_MODES.has(obj.agyMode as NonNullable<AcpRuntimeSettings["agyMode"]>)) {
    out.agyMode = obj.agyMode as NonNullable<AcpRuntimeSettings["agyMode"]>;
  }
  if (
    typeof obj.codexSandboxMode === "string" &&
    VALID_CODEX_MODES.has(obj.codexSandboxMode as NonNullable<AcpRuntimeSettings["codexSandboxMode"]>)
  ) {
    out.codexSandboxMode = obj.codexSandboxMode as NonNullable<AcpRuntimeSettings["codexSandboxMode"]>;
  }
  if (
    typeof obj.opencodeMode === "string" &&
    VALID_OPENCODE_MODES.has(obj.opencodeMode as NonNullable<AcpRuntimeSettings["opencodeMode"]>)
  ) {
    out.opencodeMode = obj.opencodeMode as NonNullable<AcpRuntimeSettings["opencodeMode"]>;
  }
  if (obj.opencodeModels !== undefined) {
    const parsedModels = parseOpencodeModels(obj.opencodeModels);
    if (parsedModels) out.opencodeModels = parsedModels;
  }
  if (obj.onlyOpencodeModels === true) {
    out.onlyOpencodeModels = true;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseSettings(raw: Record<string, any>, rawIds?: RawIdLists): Settings {
  // Precision-safe id lists regex'd straight from the raw JSON text (see
  // extractRawIdLists / #81). Empty when parseSettings is called with an
  // in-memory object (test injection) — then we fall back to map(String) on
  // the parsed array, which is precision-safe for the quoted/small ids tests use.
  const discordUserIdsRaw = rawIds?.discordUserIds ?? [];
  const rawLevel = raw.security?.level;
  const level: SecurityLevel =
    typeof rawLevel === "string" && VALID_LEVELS.has(rawLevel as SecurityLevel)
      ? (rawLevel as SecurityLevel)
      : "moderate";

  const parsedTimezone = parseTimezone(raw.timezone);

  return {
    model: typeof raw.model === "string" ? raw.model.trim() : "",
    modelMapping: parseModelMapping(raw.modelMapping),
    api: typeof raw.api === "string" ? raw.api.trim() : "",
    // cliproxy flip (2026-07-20): both fields required or the block is dropped;
    // trailing slashes trimmed (claude appends /v1/... itself).
    laneApi:
      typeof raw.laneApi?.baseUrl === "string" &&
      raw.laneApi.baseUrl.trim() &&
      typeof raw.laneApi?.keychainService === "string" &&
      raw.laneApi.keychainService.trim()
        ? {
            baseUrl: raw.laneApi.baseUrl.trim().replace(/\/+$/, ""),
            keychainService: raw.laneApi.keychainService.trim(),
          }
        : undefined,
    laneProviders: parseLaneProviders(raw.laneProviders),
    acp: parseAcpSettings(raw.acp),
    emailWatcher: parseEmailWatcher(raw.emailWatcher),
    effort:
      raw.effort === "low" || raw.effort === "medium" || raw.effort === "high" || raw.effort === "xhigh" || raw.effort === "max"
        ? raw.effort
        : undefined,
    fallback: {
      model: typeof raw.fallback?.model === "string" ? raw.fallback.model.trim() : "",
      api: typeof raw.fallback?.api === "string" ? raw.fallback.api.trim() : "",
      // Coerce non-strings away rather than trusting hand-edited JSON: a stray
      // number here would reach the lane's --settings and make claude refuse to
      // start, muting the lane far from the typo that caused it.
      chain: Array.isArray(raw.fallback?.chain)
        ? raw.fallback.chain
            .filter((m: unknown): m is string => typeof m === "string")
            .map((m: string) => m.trim())
            .filter(Boolean)
        : undefined,
    },
    agentic: parseAgenticConfig(raw.agentic),
    timezone: parsedTimezone,
    timezoneOffsetMinutes: parseTimezoneOffsetMinutes(raw.timezoneOffsetMinutes, parsedTimezone),
    heartbeat: {
      enabled: raw.heartbeat?.enabled ?? false,
      interval: raw.heartbeat?.interval ?? 15,
      prompt: raw.heartbeat?.prompt ?? "",
      excludeWindows: parseExcludeWindows(raw.heartbeat?.excludeWindows),
      forwardToTelegram: raw.heartbeat?.forwardToTelegram === true,
      forwardToDiscord: raw.heartbeat?.forwardToDiscord === true,
    },
    telegram: {
      // #91: trim (a trailing newline from a keychain copy-paste silently breaks
      // every Bot API URL) and coerce ids (string entries in settings.json
      // otherwise fail the === allowlist check → silent inbound mute).
      token: typeof raw.telegram?.token === "string" ? raw.telegram.token.trim() : "",
      allowedUserIds: Array.isArray(raw.telegram?.allowedUserIds)
        ? raw.telegram.allowedUserIds
            .map((v: unknown) => Number(v))
            .filter((n: number) => Number.isFinite(n))
        : [],
      userLanes: parseUserLanes(raw.telegram?.userLanes, "telegram.userLanes"),
      groupDirectories:
        raw.telegram?.groupDirectories && typeof raw.telegram.groupDirectories === "object"
          ? Object.fromEntries(
              Object.entries(raw.telegram.groupDirectories as Record<string, unknown>)
                .filter(([, v]) => typeof v === "string")
                .map(([k, v]) => [String(k), String(v)]),
            )
          : {},
      useBrokerSessions: raw.telegram?.useBrokerSessions === true,
      respondToAllGroupMessages: raw.telegram?.respondToAllGroupMessages === true,
      // Per-group override. Only real booleans are kept: a typo'd "true" string
      // must NOT silently flip a group into same-brain mode, it falls through
      // to the global flag instead.
      groupRespondToAll:
        raw.telegram?.groupRespondToAll && typeof raw.telegram.groupRespondToAll === "object"
          ? Object.fromEntries(
              Object.entries(raw.telegram.groupRespondToAll as Record<string, unknown>)
                .filter(([, v]) => typeof v === "boolean")
                .map(([k, v]) => [String(k), v as boolean]),
            )
          : {},
      // Raw-source extraction preserves unquoted 64-bit ids (#81); map(String)
      // fallback covers in-memory test injection where no rawIds were passed.
      streamChannels: (rawIds?.telegramStreamChannels.length ?? 0) > 0
        ? rawIds!.telegramStreamChannels
        : Array.isArray(raw.telegram?.streamChannels)
          ? raw.telegram.streamChannels.map(String)
          : [],
      streamOptOut: (rawIds?.telegramStreamOptOut.length ?? 0) > 0
        ? rawIds!.telegramStreamOptOut
        : Array.isArray(raw.telegram?.streamOptOut)
          ? raw.telegram.streamOptOut.map(String)
          : [],
      // Default-on (only an explicit false opts out): the post-final ⏳ must work
      // with zero config — the complaint case IS the unconfigured default.
      workingIndicator: raw.telegram?.workingIndicator !== false,
      // TEMPORARY strangler config (macmini fleet migration) — absent → [].
      legacyBots: parseLegacyBots(raw.telegram?.legacyBots),
    },
    mattermost: {
      // Same #91 hygiene as telegram: a trailing newline from a keychain paste
      // breaks every Authorization header, and a trailing slash doubles the
      // slash in every /api/v4 URL.
      baseUrl:
        typeof raw.mattermost?.baseUrl === "string"
          ? raw.mattermost.baseUrl.trim().replace(/\/+$/, "")
          : "",
      token: typeof raw.mattermost?.token === "string" ? raw.mattermost.token.trim() : "",
      // Mattermost ids are 26-char strings, so no Number() coercion here — but
      // still String()-map, since a YAML-ish edit can yield non-strings.
      allowedUserIds: Array.isArray(raw.mattermost?.allowedUserIds)
        ? raw.mattermost.allowedUserIds.map(String).filter((v: string) => v.length > 0)
        : [],
      channelDirectories: parseStringMap(raw.mattermost?.channelDirectories),
      teamDirectories: parseStringMap(raw.mattermost?.teamDirectories),
      laneTeamIds: Array.isArray(raw.mattermost?.laneTeamIds)
        ? raw.mattermost.laneTeamIds.map(String).filter((v: string) => v.length > 0)
        : [],
      respondToAllChannelMessages: raw.mattermost?.respondToAllChannelMessages === true,
      channelRespondToAll:
        raw.mattermost?.channelRespondToAll && typeof raw.mattermost.channelRespondToAll === "object"
          ? Object.fromEntries(
              Object.entries(raw.mattermost.channelRespondToAll as Record<string, unknown>)
                .filter(([, v]) => typeof v === "boolean")
                .map(([k, v]) => [String(k), v as boolean]),
            )
          : {},
      userLanes: parseUserLanes(raw.mattermost?.userLanes, "mattermost.userLanes"),
      workingIndicator: raw.mattermost?.workingIndicator !== false,
    },
    discord: {
      token: typeof raw.discord?.token === "string" ? raw.discord.token.trim() : "",
      // Snowflake IDs > 2^53 lose precision under JSON.parse. Prefer the raw
      // string list regex'd out of the source text when available; fall back
      // to the numeric array so tests that inject settings in-memory still work.
      allowedUserIds: discordUserIdsRaw.length > 0
        ? discordUserIdsRaw
        : Array.isArray(raw.discord?.allowedUserIds)
          ? raw.discord.allowedUserIds.map(String)
          : [],
      // No raw-source rescue needed here, unlike allowedUserIds above: these
      // snowflakes are JSON *object keys*, which JSON.parse always hands back
      // as strings — the 2^53 precision trap only bites unquoted array numbers.
      userLanes: parseUserLanes(raw.discord?.userLanes, "discord.userLanes"),
      // Raw-source extraction preserves unquoted 64-bit snowflakes (#81); the
      // map(String) fallback covers in-memory test injection (no rawIds passed).
      listenChannels: (rawIds?.discordListenChannels.length ?? 0) > 0
        ? rawIds!.discordListenChannels
        : Array.isArray(raw.discord?.listenChannels)
          ? raw.discord.listenChannels.map(String)
          : [],
      streamChannels: (rawIds?.discordStreamChannels.length ?? 0) > 0
        ? rawIds!.discordStreamChannels
        : Array.isArray(raw.discord?.streamChannels)
          ? raw.discord.streamChannels.map(String)
          : [],
      streamOptOut: (rawIds?.discordStreamOptOut.length ?? 0) > 0
        ? rawIds!.discordStreamOptOut
        : Array.isArray(raw.discord?.streamOptOut)
          ? raw.discord.streamOptOut.map(String)
          : [],
      statusChannelId: typeof raw.discord?.statusChannelId === "string"
        ? raw.discord.statusChannelId.trim()
        : "",
      channelDirectories:
        raw.discord?.channelDirectories && typeof raw.discord.channelDirectories === "object"
          ? Object.fromEntries(
              Object.entries(raw.discord.channelDirectories as Record<string, unknown>)
                .filter(([, v]) => typeof v === "string")
                .map(([k, v]) => [String(k), String(v)]),
            )
          : {},
      useBrokerSessions: raw.discord?.useBrokerSessions === true,
      idleReapMinutes:
        typeof raw.discord?.idleReapMinutes === "number" && raw.discord.idleReapMinutes >= 0
          ? raw.discord.idleReapMinutes
          : undefined,
      connectTimeoutSeconds:
        typeof raw.discord?.connectTimeoutSeconds === "number" && raw.discord.connectTimeoutSeconds >= 30
          ? raw.discord.connectTimeoutSeconds
          : undefined,
      gatewaySweepMinutes:
        typeof raw.discord?.gatewaySweepMinutes === "number" && raw.discord.gatewaySweepMinutes >= 0
          ? raw.discord.gatewaySweepMinutes
          : undefined,
      // Default-on (only an explicit false opts out) — see the telegram twin.
      workingIndicator: raw.discord?.workingIndicator !== false,
    },
    security: {
      level,
      allowedTools: Array.isArray(raw.security?.allowedTools)
        ? raw.security.allowedTools
        : [],
      disallowedTools: Array.isArray(raw.security?.disallowedTools)
        ? raw.security.disallowedTools
        : [],
      bypassPermissions: raw.security?.bypassPermissions === true,
    },
    stt: {
      baseUrl: typeof raw.stt?.baseUrl === "string" ? raw.stt.baseUrl.trim() : "",
      model: typeof raw.stt?.model === "string" ? raw.stt.model.trim() : "",
      language: typeof raw.stt?.language === "string" ? raw.stt.language.trim() : "",
      prompt: typeof raw.stt?.prompt === "string" ? raw.stt.prompt.trim() : "",
    },
    plugins: {
      preflightOnStart: raw.plugins?.preflightOnStart === true,
    },
    logging: {
      includeBodies: raw.logging?.includeBodies === true,
    },
    memory: parseMemoryConfig(raw.memory),
    learning: parseLearningConfig(raw.learning),
    contextRelief: parseContextReliefConfig(raw.contextRelief),
    forwarding: parseForwardingConfig(raw.forwarding),
    // Same shape as discord.channelDirectories, but boolean-valued: cwd -> strict.
    // Anything non-boolean is dropped rather than coerced — a typo'd value must
    // not silently opt a lane into losing its tools.
    strictMcpConfig:
      raw.strictMcpConfig && typeof raw.strictMcpConfig === "object"
        ? Object.fromEntries(
            Object.entries(raw.strictMcpConfig as Record<string, unknown>)
              .filter(([, v]) => typeof v === "boolean")
              .map(([k, v]) => [String(k), v as boolean]),
          )
        : {},
  };
}

function parseForwardingConfig(raw: any): ForwardingConfig {
  const defaults: ForwardingConfig = { errorCooldownMs: 30 * 60_000 };
  if (!raw || typeof raw !== "object") return { ...defaults };
  const errorCooldownMs = Number(raw.errorCooldownMs);
  return {
    // 0 is a real setting here ("forward every failure, like before 2026-08-19"),
    // so accept >= 0 rather than > 0.
    errorCooldownMs:
      Number.isFinite(errorCooldownMs) && errorCooldownMs >= 0
        ? errorCooldownMs
        : defaults.errorCooldownMs,
  };
}

function parseContextReliefConfig(raw: any): ContextReliefConfig {
  const defaults: ContextReliefConfig = {
    enabled: true,
    idleMs: 3 * 60 * 60_000,
    contextPct: 65,
    minGapMs: 24 * 60 * 60_000,
    thrashAlert: true,
    thrashResetMs: 10 * 60_000,
  };
  if (!raw || typeof raw !== "object") return { ...defaults };
  const idleMs = Number(raw.idleMs);
  const contextPct = Number(raw.contextPct);
  const minGapMs = Number(raw.minGapMs);
  const thrashResetMs = Number(raw.thrashResetMs);
  return {
    enabled: raw.enabled !== false,
    idleMs: Number.isFinite(idleMs) && idleMs > 0 ? idleMs : defaults.idleMs,
    // 1..100: a threshold of 0 (or a nonsense >100) would fire on every sweep /
    // never — both are config mistakes, not intents. Fall back to the default.
    contextPct:
      Number.isFinite(contextPct) && contextPct >= 1 && contextPct <= 100
        ? contextPct
        : defaults.contextPct,
    minGapMs: Number.isFinite(minGapMs) && minGapMs > 0 ? minGapMs : defaults.minGapMs,
    thrashAlert: raw.thrashAlert !== false,
    // 0 is a real setting here ("alert only, never auto-reset"), unlike the
    // gap/idle knobs above where 0 is always a mistake — so accept >= 0.
    thrashResetMs:
      Number.isFinite(thrashResetMs) && thrashResetMs >= 0 ? thrashResetMs : defaults.thrashResetMs,
  };
}

function parseLearningConfig(raw: any): LearningConfig {
  const defaults: LearningConfig = { captureCandidateSkills: true };
  if (!raw || typeof raw !== "object") return { ...defaults };
  return {
    captureCandidateSkills: raw.captureCandidateSkills !== false,
  };
}

function parseMemoryConfig(raw: any): MemoryConfig {
  const defaults: MemoryConfig = { dreamCron: false, dreamIntervalHours: 24, dreamAgeDays: 7 };
  if (!raw || typeof raw !== "object") return { ...defaults };
  const intervalHours = Number(raw.dreamIntervalHours);
  const ageDays = Number(raw.dreamAgeDays);
  return {
    dreamCron: raw.dreamCron === true,
    dreamIntervalHours:
      Number.isFinite(intervalHours) && intervalHours > 0
        ? intervalHours
        : defaults.dreamIntervalHours,
    dreamAgeDays:
      Number.isFinite(ageDays) && ageDays > 0 ? ageDays : defaults.dreamAgeDays,
  };
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

function parseTimezone(value: unknown): string {
  return normalizeTimezoneName(value);
}

function parseExcludeWindows(value: unknown): HeartbeatExcludeWindow[] {
  if (!Array.isArray(value)) return [];
  const out: HeartbeatExcludeWindow[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const start = typeof (entry as any).start === "string" ? (entry as any).start.trim() : "";
    const end = typeof (entry as any).end === "string" ? (entry as any).end.trim() : "";
    if (!TIME_RE.test(start) || !TIME_RE.test(end)) continue;

    const rawDays = Array.isArray((entry as any).days) ? (entry as any).days : [];
    const parsedDays = rawDays
      .map((d: unknown) => Number(d))
      .filter((d: number) => Number.isInteger(d) && d >= 0 && d <= 6);
    const uniqueDays = Array.from(new Set<number>(parsedDays)).sort((a: number, b: number) => a - b);

    out.push({
      start,
      end,
      days: uniqueDays.length > 0 ? uniqueDays : [...ALL_DAYS],
    });
  }
  return out;
}

function parseTimezoneOffsetMinutes(value: unknown, timezoneFallback?: string): number {
  return resolveTimezoneOffsetMinutes(value, timezoneFallback);
}

/**
 * Snowflake / channel-id lists (`discord.allowedUserIds`, `discord.listenChannels`,
 * `discord.streamChannels`, `telegram.streamChannels`) are 64-bit ids. JSON.parse
 * float-mangles any unquoted value above 2^53 (Number.MAX_SAFE_INTEGER), so a
 * plain `map(String)` on the parsed array stringifies the WRONG number and the
 * feed/listen match silently never fires (#81). We instead read the digits
 * verbatim out of the raw JSON text BEFORE JSON.parse can destroy them.
 */
export interface RawIdLists {
  discordUserIds: string[];
  discordListenChannels: string[];
  discordStreamChannels: string[];
  telegramStreamChannels: string[];
  discordStreamOptOut: string[];
  telegramStreamOptOut: string[];
}

/**
 * Return the substring of `rawText` for the top-level object value of `blockKey`
 * (`"discord": { … }`), brace-balanced and string-literal-aware so a nested
 * object (e.g. `channelDirectories`) or a value containing braces does not
 * truncate the match. Returns null if the block is absent.
 */
function extractJsonBlock(rawText: string, blockKey: string): string | null {
  const re = new RegExp(`"${blockKey}"\\s*:\\s*\\{`);
  const m = re.exec(rawText);
  if (!m) return null;
  const start = m.index + m[0].length - 1; // index of the opening `{`
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return rawText.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Extract the elements of `"<arrayKey>": [ … ]` from a JSON block as raw strings.
 * Quoted elements are taken verbatim (so non-numeric test ids survive); bare
 * numeric elements (optionally negative — Telegram supergroup ids) are taken as
 * their exact digit text, dodging the float rounding a JSON.parse would apply.
 */
function extractIdArrayFromBlock(block: string, arrayKey: string): string[] {
  const arrMatch = new RegExp(`"${arrayKey}"\\s*:\\s*\\[([\\s\\S]*?)\\]`).exec(block);
  if (!arrMatch) return [];
  const items: string[] = [];
  // Quoted string (content verbatim) OR a bare signed integer token.
  for (const m of arrMatch[1].matchAll(/"((?:[^"\\]|\\.)*)"|(-?\d+)/g)) {
    if (m[1] !== undefined) items.push(m[1]);
    else if (m[2] !== undefined) items.push(m[2]);
  }
  return items;
}

/** Read every precision-sensitive id list straight from the raw JSON text. */
function extractRawIdLists(rawText: string): RawIdLists {
  const discordBlock = extractJsonBlock(rawText, "discord");
  const telegramBlock = extractJsonBlock(rawText, "telegram");
  return {
    discordUserIds: discordBlock ? extractIdArrayFromBlock(discordBlock, "allowedUserIds") : [],
    discordListenChannels: discordBlock ? extractIdArrayFromBlock(discordBlock, "listenChannels") : [],
    discordStreamChannels: discordBlock ? extractIdArrayFromBlock(discordBlock, "streamChannels") : [],
    telegramStreamChannels: telegramBlock ? extractIdArrayFromBlock(telegramBlock, "streamChannels") : [],
    discordStreamOptOut: discordBlock ? extractIdArrayFromBlock(discordBlock, "streamOptOut") : [],
    telegramStreamOptOut: telegramBlock ? extractIdArrayFromBlock(telegramBlock, "streamOptOut") : [],
  };
}

export async function loadSettings(): Promise<Settings> {
  const path = settingsFile();
  if (cached && cachedPath === path) return cached;
  const rawText = await Bun.file(path).text();
  const raw = JSON.parse(rawText);
  cached = parseSettings(raw, extractRawIdLists(rawText));
  cachedPath = path;
  return cached;
}

/** Re-read settings from disk, bypassing cache. */
export async function reloadSettings(): Promise<Settings> {
  const path = settingsFile();
  const rawText = await Bun.file(path).text();
  const raw = JSON.parse(rawText);
  cached = parseSettings(raw, extractRawIdLists(rawText));
  cachedPath = path;
  return cached;
}

export function getSettings(): Settings {
  if (!cached) throw new Error("Settings not loaded. Call loadSettings() first.");
  return cached;
}

/**
 * Test-only: drop the settings cache so the next loadSettings() re-reads disk.
 * A test that chdirs into a fixture and calls reloadSettings() MUST call this
 * (after restoring cwd) or every later getSettings() in the same bun process
 * silently sees the fixture's settings.
 */
export function resetSettingsCacheForTest(): void {
  cached = null;
  cachedPath = null;
}

const PROMPT_FILE_PREFIX = "@file:";

/**
 * If the prompt string starts with the explicit `@file:` prefix, read the
 * referenced file (relative to cwd) and return its trimmed contents. Any
 * other string — including prose that incidentally ends in `.md`, `.txt`, or
 * `.prompt` — is returned literally.
 *
 * Guardrails: absolute paths are rejected, and resolved paths must remain
 * strictly under cwd (no `..` escapes). When the prefix is present but the
 * path is rejected or missing, the literal trimmed string is returned and a
 * warning is logged.
 */
export async function resolvePrompt(prompt: string): Promise<string> {
  const trimmed = prompt.trim();
  if (!trimmed) return trimmed;
  if (!trimmed.startsWith(PROMPT_FILE_PREFIX)) return trimmed;

  const spec = trimmed.slice(PROMPT_FILE_PREFIX.length).trim();
  if (!spec) {
    console.warn("[config] @file: prompt reference had no path, using as literal string");
    return trimmed;
  }
  if (isAbsolute(spec)) {
    console.warn(`[config] refusing absolute prompt path "${spec}", using as literal string`);
    return trimmed;
  }

  const cwd = process.cwd();
  const resolved = resolve(cwd, spec);
  const rel = relative(cwd, resolved);
  if (rel.startsWith("..") || isAbsolute(rel)) {
    console.warn(
      `[config] prompt path "${spec}" escapes project root, using as literal string`
    );
    return trimmed;
  }

  try {
    const content = await Bun.file(resolved).text();
    return content.trim();
  } catch {
    console.warn(`[config] Prompt path "${spec}" not found, using as literal string`);
    return trimmed;
  }
}
