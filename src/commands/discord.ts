import { ensureProjectClaudeMd, run, runUserMessage, compactCurrentSession, getBrokerIpc, type DiscordRunContext } from "../runner";
import { mockAcpPilot, mockAcpThreadId, MOCK_ACP_FAULT, MOCK_ACP_READ } from "../broker/mock-acp-config";
import { getSettings, loadSettings, type Settings } from "../config";
import { resetSession, peekSession } from "../sessions";
import { listThreadSessions, removeThreadSession, peekThreadSession } from "../sessionManager";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir, hostname } from "node:os";
import { transcribeAudioToText } from "../whisper";
import { resolveSkillPrompt } from "../skills";
import { discoverSkills } from "../skills/discovery";
import { mkdir, readdir, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { discordInboxDir, hermesDir } from "../paths";
import { projectSlugFromCwd } from "../runtime/claude-paths";
import { extractSessionAndResultFromText } from "../runtime/claude-output";
import { createDiscordStatusSink, type DiscordTransport } from "../status/sinks/discord";
import { DISCORD_API, discordApi, gatewayBackoffMs, normalizeGatewayUrl, watchdogFetch } from "./discord-api";
import { buildSlashCommandList } from "./slash-commands";
import { isLaneAllowedForUser, laneDenialReason, type UserLanes } from "../user-lanes";
import {
  buildOwnerNotification,
  describeRequester,
  recordAccessRequest,
} from "../access-requests";
import {
  CLEAR_VALUE,
  isEffortLevel,
  type LaneEffort,
  readLaneOverride,
  setLaneOverride,
} from "../broker/lane-overrides";
import { classifyThreadIntent } from "./discord-intent";
import { threadKey, workspaceKey } from "../router/session-key";
import { resolveMappedModel } from "../broker/lane-fallback";
import { isLaneModelChoice } from "../broker/lane-providers";
import { getModelChoices, modelDisplayName, presentConfiguredModel, presentLaunchedModel, resolveModelChoice } from "../model-catalog";
import type { SessionEntry, SessionSupervisor } from "../broker/sessions";

// --- Discord API constants ---

const GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";

const GatewayOp = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;

// Intents bitfield
const INTENTS =
  (1 << 0) |   // GUILDS
  (1 << 9) |   // GUILD_MESSAGES
  (1 << 10) |  // GUILD_MESSAGE_REACTIONS
  (1 << 12) |  // DIRECT_MESSAGES
  (1 << 15);   // MESSAGE_CONTENT (privileged)

// --- Type interfaces ---

interface DiscordUser {
  id: string;
  username: string;
  discriminator: string;
  /**
   * The post-discriminator display name. Discord sends `null` (not absent) for
   * accounts that never set one, so the type has to admit null — `global_name
   * ?? username` is the canonical fallback (see adapters/discord/message-router).
   */
  global_name?: string | null;
  bot?: boolean;
}

interface DiscordAttachment {
  id: string;
  filename: string;
  content_type?: string;
  url: string;
  proxy_url: string;
  size: number;
  flags?: number;
}

interface DiscordPoll {
  question?: { text?: string };
  answers?: Array<{ answer_id?: number; poll_media?: { text?: string } }>;
}

interface DiscordMessageSnapshot {
  message?: {
    content?: string;
    attachments?: DiscordAttachment[];
    author?: DiscordUser;
    poll?: DiscordPoll;
  };
}

interface DiscordMessage {
  id: string;
  channel_id: string;
  guild_id?: string;
  author: DiscordUser;
  content: string;
  attachments: DiscordAttachment[];
  mentions: DiscordUser[];
  referenced_message?: DiscordMessage | null;
  /** Set when the message was posted by a webhook rather than a live bot session. */
  webhook_id?: string;
  // Forwarded messages: message_reference.type === 1 (FORWARD) + a snapshot of
  // the original (the visible `content` is empty for a pure forward).
  message_reference?: { type?: number; message_id?: string; channel_id?: string };
  message_snapshots?: DiscordMessageSnapshot[];
  poll?: DiscordPoll;
  sticker_items?: Array<{ id: string; name: string }>;
  flags?: number;
  type: number;
  /** Action-row components attached to the message (present for button messages). */
  components?: unknown[];
}

interface DiscordInteraction {
  id: string;
  type: number; // 2=APPLICATION_COMMAND, 3=MESSAGE_COMPONENT
  data?: {
    name?: string;
    custom_id?: string;
    /** Slash-command arguments; present only for commands registered with options. */
    options?: Array<{ name: string; type?: number; value?: string | number | boolean }>;
  };
  channel_id?: string;
  guild_id?: string;
  member?: { user: DiscordUser };
  user?: DiscordUser;
  token: string;
  message?: DiscordMessage;
}

interface DiscordGuild {
  id: string;
  name: string;
  system_channel_id?: string | null;
  joined_at?: string;
}

interface GatewayPayload {
  op: number;
  d: any;
  s: number | null;
  t: string | null;
}

// --- Gateway state ---

let ws: WebSocket | null = null;
let heartbeatIntervalMs = 0;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let heartbeatJitterTimer: ReturnType<typeof setTimeout> | null = null;
let lastSequence: number | null = null;
let gatewaySessionId: string | null = null;
let resumeGatewayUrl: string | null = null;
let heartbeatAcked = true;
let running = true;
let discordDebug = false;

// Pending reconnect / INVALID_SESSION retry timers. Tracked (not fire-and-forget)
// so stopGateway can cancel them — otherwise a timer scheduled by ws.onclose
// fires connectGateway(oldToken) AFTER stopGateway() nulled `ws`, reviving a
// zombie connection with a stale token (hot reload / token rotation). See #23.
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let invalidSessionTimer: ReturnType<typeof setTimeout> | null = null;
// One-shot deadline armed at connect; closes a socket that opens but never
// delivers HELLO (half-open TCP after NAT/sleep-wake) so the bot can't sit
// deaf on an ESTABLISHED-but-dead socket. Cleared in the HELLO case. See #17.
let helloDeadlineTimer: ReturnType<typeof setTimeout> | null = null;
// Consecutive failed gateway connections (reset on READY/RESUMED). Drives the
// exponential reconnect backoff so a sustained outage can't burn the daily
// IDENTIFY budget and get the token invalidated. See #21.
let reconnectAttempts = 0;
// A socket that never delivers HELLO is recycled after this long.
const HELLO_DEADLINE_MS = 20_000;

// Bot identity (populated from READY)
let botUserId: string | null = null;
let botUsername: string | null = null;
let applicationId: string | null = null;

// Track guilds we were already in before this session to avoid duplicate welcome messages
let readyGuildIds: Set<string> | null = null;

// Track known thread channel IDs → parent channel id + current thread NAME for
// multi-session support. The name is the thread's TASK GOAL (threads-as-tasks,
// spec 2026-07-18): the prompt builder stamps it on every thread inbound so the
// lane knows its goal without the user restating it. In-memory only (rebuilt
// from GUILD_CREATE / reconcile each gateway session — same volatility as before).
const knownThreads = new Map<string, { parentId: string; name?: string }>();

/**
 * Single write path for the thread registry. `name` refreshes the stored task
 * goal (THREAD_CREATE / THREAD_UPDATE rename / GUILD_CREATE + reconcile
 * enumeration all carry it); a caller WITHOUT a name (e.g. the rejoin parent
 * backfill) must NOT clobber a name learned earlier, so an absent/blank name
 * preserves the existing one. Exported for the prompt-frame tests.
 */
export function trackKnownThread(threadId: string, parentId: string, name?: string | null): void {
  const clean = typeof name === "string" ? name.trim() : "";
  knownThreads.set(threadId, { parentId, name: clean || knownThreads.get(threadId)?.name });
}

/**
 * The `[Thread task: <name>]` prompt-frame line for a thread chat, or null when
 * `chatId` is not a known thread / has no stored name. Injected before
 * `Message:` on every thread inbound (threads-as-tasks B): the thread TITLE is
 * the lane's task goal, so the lane self-knows what it's for.
 */
export function threadTaskFrameLine(chatId: string): string | null {
  const name = knownThreads.get(chatId)?.name;
  return name ? `[Thread task: ${name}]` : null;
}

/**
 * Read-only thread-topology lookup for the broker's `list_lanes` family
 * resolution (threads-as-tasks C): a thread chat id → its parent channel +
 * current name (the task goal); undefined for non-thread chats. Returns a copy
 * so the caller can't mutate the registry.
 */
export function getKnownThreadInfo(
  chatId: string,
): { parentId: string; name?: string } | undefined {
  const info = knownThreads.get(chatId);
  return info ? { parentId: info.parentId, name: info.name } : undefined;
}

// The turn a watched channel's workspace lane is currently answering: the message
// id, plus (once that exact message becomes a thread root mid-turn) the thread the
// egress should follow the user into. One entry per channel, replaced wholesale at
// each new turn — so a stale redirect can't leak across turns BY CONSTRUCTION, and
// on a concurrent same-channel burst the later message simply wins (the redirect is
// best-effort: it falls back to plain channel egress, never misroutes into a wrong
// thread). Why redirect at all: Discord makes a thread's id === its root message
// id; when the message being answered spawns a thread, the user has moved there,
// so the in-flight progress/reply should land in the thread, not the channel.
const channelTurn = new Map<string, { msgId: string; thread?: string }>();
let brokerProgressRedirect: ((from: string, to: string) => void) | null = null;

export function setBrokerProgressRedirect(handler: typeof brokerProgressRedirect): void {
  brokerProgressRedirect = handler;
}

/**
 * Drop the per-boot authorization caches (verified DMs, triggered channels).
 * Called by the settings hot-reload when `discord.allowedUserIds` changes —
 * without this, a revoked user's DM channel and every channel they triggered
 * stay writable by lanes until the daemon restarts (#26). Entries rebuild
 * naturally on the next authorized inbound / channel lookup.
 */
export function clearDiscordAuthCaches(): void {
  knownDMs.clear();
  rejectedDMs.clear();
  triggeredChannels.clear();
}

/** Record the message a channel's workspace lane is now answering (for redirect). */
export function noteChannelTurn(channelId: string, messageId: string): void {
  channelTurn.set(channelId, { msgId: messageId });
}

/**
 * On THREAD_CREATE: if the new thread's id (=== its root message id) is the exact
 * message the parent channel's lane is mid-answering, redirect that lane's egress
 * into the thread and clear the stray channel status. The exact-id guard is what
 * keeps threading an OLD message from hijacking an unrelated in-flight turn.
 * Returns true iff a redirect was installed.
 */
export function maybeRedirectThreadedTurn(parentId: string, threadId: string): boolean {
  if (threadId === mockAcpThreadId) return false;
  const turn = channelTurn.get(parentId);
  if (turn?.msgId !== threadId) return false;
  // Clear the stray PARENT-channel status FIRST (before the redirect is installed,
  // so clearBrokerStatus resolves to the parent, not the thread), then redirect.
  clearBrokerStatus(parentId);
  turn.thread = threadId;
  brokerProgressRedirect?.(parentId, threadId);
  return true;
}

/** Drop a channel's turn marker + any redirect (turn-final reply). */
export function clearChatRedirect(chatId: string): void {
  channelTurn.delete(chatId);
}

/** Resolve where egress for `chatId` should actually go (thread, if redirected). */
function redirectTarget(chatId: string): string {
  return channelTurn.get(chatId)?.thread ?? chatId;
}

// Threads whose MESSAGE_CREATE we've subscribed THIS gateway connection to via
// PUT /thread-members/@me. A bot gets NO THREAD_CREATE gateway event for threads
// it creates itself (the REST POST returns the thread but is not echoed), so a
// self-created thread is never auto-subscribed — the bot can POST into it but
// goes deaf to replies until a reconnect's GUILD_CREATE re-enumerates. We track
// joins so the periodic reconcile only PUTs threads it hasn't joined this
// connection. Cleared on gateway reset (a new connection has no subscriptions).
const joinedThreads = new Set<string>();

// Periodic thread-reconcile timer (catches threads created by any path).
let threadReconcileTimer: ReturnType<typeof setInterval> | null = null;
const THREAD_RECONCILE_INTERVAL_MS = 120_000;
// NOTE: a GLOBAL 429 during reconcile is now handled centrally by the discordApi
// circuit breaker (one mechanism for the whole fleet), so reconcile no longer needs
// its own per-path back-off — a global block makes the next discordApi call fast-fail.

// --- Gateway-gap backfill (#18) ---
//
// Messages sent while the daemon is DOWN (deploy restart, crash) or during a
// non-resumable gateway gap never reach MESSAGE_CREATE — without a REST sweep
// they are lost forever. The recovery is deliberately simple: a "last alive"
// timestamp on disk, written on every HEARTBEAT_ACK (a heartbeat merely SENT on a
// dead socket proves nothing), and on the first GUILD_CREATE of a FRESH IDENTIFY
// (a resume replays missed events by itself) one GET
// /channels/{id}/messages?after=<snowflake(lastAlive)> per watched channel/thread,
// feeding any allowlisted-author messages through the normal handleMessageCreate
// path. The inbox's discord_msg_id dedup makes boundary overlaps a no-op.
// lastAlive is snapshotted when a socket says HELLO, before its heartbeat starts:
// that socket's own first (jittered, possibly sub-second) ACK can land before
// GUILD_CREATE — or before a failed RESUME falls back to IDENTIFY — and reading
// it then would start the window AFTER the gap it is meant to cover. The
// snapshot survives failed attempts and is dropped once a RESUMED replay or the
// backfill itself has accounted for the gap.
// DM channels aren't discoverable via REST, but a DM channel id we have already
// verified IS queryable — so verified DM ids are persisted (sweepDmChannels) and
// swept like any other channel.
let needsGatewayBackfill = false;
const BACKFILL_MAX_WINDOW_MS = 2 * 60 * 60_000; // don't reply to ancient messages
const BACKFILL_SKEW_MS = 60_000; // heartbeat granularity overlap

// --- Gateway deaf-sweep (#40) ---
//
// 2026-09-01: the gateway went ONE-WAY DEAF for ~5h — heartbeats ACKed, egress
// posted fine, zero errors logged, but no MESSAGE_CREATE ever arrived again and
// four user messages were dropped silently. Every local health signal read green,
// so the only detector is asking Discord "do you hold a message this socket never
// handed me?". A hit both recovers the message and PROVES the socket is dead,
// which a plain silence timer can't — a quiet channel looks identical.
const GATEWAY_SWEEP_DEFAULT_MINUTES = 10;
// A message must be this old before its absence counts as proof, otherwise the
// sweep races a MESSAGE_CREATE that is merely in flight.
const GATEWAY_DEAF_MIN_AGE_MS = 60_000;
let gatewaySweepTimer: ReturnType<typeof setInterval> | null = null;
// Sweeps that still found undelivered messages after a forced re-IDENTIFY.
let consecutiveDeafSweeps = 0;
// When the current socket became usable (READY/RESUMED). A sweep never looks
// further back than this: messages older than the socket were never its to
// deliver, and the boot backfill already covers that stretch.
let gatewayReadyAt = 0;

// Message ids this socket actually delivered (bounded, insertion-ordered).
// Swept ids are added too, but only once handleMessageCreate ACCEPTED them — a
// recovered message is accounted for and must not re-trigger on the next,
// overlapping, window, whereas one the handler declined stays unmarked so that
// window retries it instead of dropping it for good.
const gatewayDeliveredIds = new Set<string>();
const GATEWAY_DELIVERED_MAX = 500;

/** Insert into an insertion-ordered set, evicting the oldest entries past `max`. */
function addBounded(set: Set<string>, id: string, max: number): void {
  set.add(id);
  while (set.size > max) {
    const oldest = set.values().next().value as string | undefined;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

/** Record a message id as accounted for (gateway-delivered or swept + accepted). */
function noteGatewayDelivered(id: string): void {
  addBounded(gatewayDeliveredIds, id, GATEWAY_DELIVERED_MAX);
}

// Ids a sweep has already counted. A declined message stays out of
// gatewayDeliveredIds so the next window retries it; this keeps that retry from
// counting a second time as proof of a deaf socket.
const sweptIds = new Set<string>();

// DM channel ids already verified as real allowlisted DMs, persisted so a restart
// can still sweep them. Deliberately SEPARATE from knownDMs: that set authorizes
// lane egress and must never be seeded from disk, whereas reading a channel's
// history grants nothing — every swept message still goes through the full
// authorization path in handleMessageCreate.
const sweepDmChannels = new Set<string>();

function sweepDmPath(): string {
  return join(hermesDir(), "sweep-dm-channels.json");
}

/** Remember a verified DM channel id for future sweeps (best-effort). */
function rememberSweepDm(chatId: string): void {
  if (sweepDmChannels.has(chatId)) return;
  sweepDmChannels.add(chatId);
  void writeFile(sweepDmPath(), JSON.stringify([...sweepDmChannels]), "utf8").catch(() => {});
}

async function loadSweepDmChannels(): Promise<void> {
  try {
    const ids = JSON.parse(await readFile(sweepDmPath(), "utf8")) as unknown;
    if (Array.isArray(ids)) {
      for (const id of ids) if (typeof id === "string") sweepDmChannels.add(id);
    }
  } catch {
    // no file yet / unreadable — sweeps just start DM-less
  }
}

function gatewayAlivePath(): string {
  return join(hermesDir(), "gateway-last-alive.json");
}

// Last HEARTBEAT_ACK (seeded from disk at boot), and the start of the gap not yet
// accounted for: snapshotted at HELLO, cleared by RESUMED, consumed by the
// IDENTIFY backfill.
let lastGatewayAlive: number | null = null;
let backfillFromAlive: number | null = null;

/** Best-effort ACK-cadence record of "the gateway was alive at ts". */
function recordGatewayAlive(): void {
  lastGatewayAlive = Date.now();
  void writeFile(gatewayAlivePath(), JSON.stringify({ ts: lastGatewayAlive }), "utf8").catch(() => {});
}

async function readGatewayAlive(): Promise<number | null> {
  try {
    const { ts } = JSON.parse(await readFile(gatewayAlivePath(), "utf8")) as { ts?: number };
    return typeof ts === "number" ? ts : null;
  } catch {
    return null;
  }
}

/** Seed lastGatewayAlive from the previous run, before the first IDENTIFY. */
async function loadGatewayAlive(): Promise<void> {
  lastGatewayAlive = await readGatewayAlive();
}

/** Discord snowflake whose timestamp is `epochMs` — for `after=` queries. */
export function snowflakeAt(epochMs: number): string {
  const DISCORD_EPOCH = 1420070400000n;
  const ms = BigInt(Math.max(epochMs, 1420070400000));
  return ((ms - DISCORD_EPOCH) << 22n).toString();
}

/** Epoch ms encoded in a Discord snowflake (inverse of `snowflakeAt`). */
export function snowflakeTime(id: string): number {
  const DISCORD_EPOCH = 1420070400000n;
  return Number((BigInt(id) >> 22n) + DISCORD_EPOCH);
}

/**
 * Channels a REST sweep should query: watched channels, threads under a watched
 * parent (populated by GUILD_CREATE), and DM channels verified at some point.
 * Pure so the set-building is unit-testable.
 */
export function sweepChannelIds(
  cfg: { listenChannels: string[]; channelDirectories?: Record<string, string> },
  threads: Iterable<readonly [string, { parentId: string }]>,
  dmChannelIds: Iterable<string> = [],
): Set<string> {
  const channels = new Set<string>([
    ...cfg.listenChannels,
    ...Object.keys(cfg.channelDirectories ?? {}),
  ]);
  for (const [id, info] of threads) {
    if (channels.has(info.parentId)) channels.add(id);
  }
  for (const id of dmChannelIds) channels.add(id);
  return channels;
}

/**
 * Messages in a REST page the gateway still owes us: an allowlisted human's, not
 * already accounted for, and old enough that "not delivered yet" can't just mean
 * "in flight". Oldest first. Pure — this is the deaf-gateway predicate.
 */
export function selectMissedMessages(
  msgs: DiscordMessage[],
  opts: {
    allowedUserIds: string[];
    delivered?: ReadonlySet<string>;
    now?: number;
    minAgeMs?: number;
  },
): DiscordMessage[] {
  const now = opts.now ?? Date.now();
  const minAgeMs = opts.minAgeMs ?? 0;
  return msgs
    .filter((m) => !m.author?.bot && opts.allowedUserIds.includes(m.author?.id ?? ""))
    .filter((m) => !opts.delivered?.has(m.id))
    .filter((m) => now - snowflakeTime(m.id) >= minAgeMs)
    .sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

// Channel/thread id → guild id (null = a guildless channel, i.e. a DM). A channel
// never changes guild, so this outlives a reconnect (NOT cleared in
// resetGatewayState). Seeded from GUILD_CREATE; anything else costs one lookup.
const channelGuildIds = new Map<string, string | null>();

/**
 * Guild of a swept channel from what the gateway already told us: null for a
 * verified DM, the guild of a known channel or of a thread's parent, undefined
 * when unknown. REST message payloads carry no guild_id, so without this every
 * swept guild message read as a DM, failed verifyDmChannel and was dropped.
 * Pure so the lookup order is unit-testable.
 */
export function sweptGuildId(
  channelId: string,
  known: {
    dmChannelIds: ReadonlySet<string>;
    channelGuilds: ReadonlyMap<string, string | null>;
    threads: ReadonlyMap<string, { parentId: string }>;
  },
): string | null | undefined {
  if (known.dmChannelIds.has(channelId)) return null;
  if (known.channelGuilds.has(channelId)) return known.channelGuilds.get(channelId) ?? null;
  const parentId = known.threads.get(channelId)?.parentId;
  if (parentId !== undefined && known.channelGuilds.has(parentId)) {
    return known.channelGuilds.get(parentId) ?? null;
  }
  return undefined;
}

/** sweptGuildId, falling back to one GET /channels/{id} (cached) when unknown. */
async function resolveSweptGuildId(token: string, channelId: string): Promise<string | null> {
  const known = sweptGuildId(channelId, {
    dmChannelIds: sweepDmChannels,
    channelGuilds: channelGuildIds,
    threads: knownThreads,
  });
  if (known !== undefined) return known;
  const channel = await discordApi<{ guild_id?: string }>(token, "GET", `/channels/${channelId}`);
  const guildId = channel.guild_id ?? null;
  channelGuildIds.set(channelId, guildId);
  return guildId;
}

/**
 * REST sweep for messages the gateway never delivered. Two callers:
 *  - boot / fresh IDENTIFY (#18): window starts at the "alive" timestamp that
 *    HELLO snapshotted (the last HEARTBEAT_ACK before the gap), no age floor —
 *    recover everything from the gap. Consumes that snapshot.
 *  - the periodic deaf-sweep (#40): its own window (the sweep interval) plus an
 *    age floor, so an in-flight message isn't mistaken for a dead socket.
 * A swept message is marked delivered only once handleMessageCreate accepts it;
 * one it declines (or that throws) is logged and left for the next window.
 * Returns how many undelivered messages were newly found.
 */
async function backfillMissedMessages(
  token: string,
  opts: { from?: number; minAgeMs?: number; label?: string } = {},
): Promise<number> {
  let from = opts.from;
  if (from === undefined) {
    const gapFrom = backfillFromAlive;
    backfillFromAlive = null; // consumed — the next gap is snapshotted at its own HELLO
    if (gapFrom === null) return 0; // first boot — nothing to recover
    from = gapFrom - BACKFILL_SKEW_MS;
  }
  from = Math.max(from, Date.now() - BACKFILL_MAX_WINDOW_MS);
  const after = snowflakeAt(from);
  const cfg = getSettings().discord;
  const channels = sweepChannelIds(cfg, knownThreads, sweepDmChannels);

  let found = 0;
  let declined = 0;
  for (const channelId of channels) {
    let msgs: DiscordMessage[];
    try {
      msgs = await discordApi<DiscordMessage[]>(
        token,
        "GET",
        `/channels/${channelId}/messages?after=${after}&limit=50`,
      );
    } catch {
      continue; // channel gone / no permission — skip quietly
    }
    const missed = selectMissedMessages(msgs, {
      allowedUserIds: cfg.allowedUserIds,
      delivered: gatewayDeliveredIds,
      minAgeMs: opts.minAgeMs,
    });
    if (missed.length === 0) continue;
    for (const m of missed) {
      if (sweptIds.has(m.id)) continue; // a retry — already counted once
      addBounded(sweptIds, m.id, GATEWAY_DELIVERED_MAX);
      found++;
    }

    // Never guess DM from a missing guild_id: REST payloads never carry one.
    let guildId: string | null;
    try {
      guildId = await resolveSweptGuildId(token, channelId);
    } catch (err) {
      declined += missed.length;
      console.warn(
        `[Discord] backfill: can't resolve the guild of ${channelId} (${err instanceof Error ? err.message : err}) — ${missed.length} message(s) left for a retry`,
      );
      continue;
    }

    for (const m of missed) {
      let accepted = false;
      try {
        // The normal inbound path; the inbox dedup makes already-seen ids a no-op.
        accepted = await handleMessageCreate(
          token,
          guildId ? { ...m, guild_id: m.guild_id ?? guildId } : m,
        );
      } catch (err) {
        console.error(
          `[Discord] backfill handle failed for ${m.id}: ${err instanceof Error ? err.message : err}`,
        );
      }
      if (accepted) {
        noteGatewayDelivered(m.id); // accounted for — don't re-count next window
        continue;
      }
      declined++;
      console.warn(
        `[Discord] backfill: message ${m.id} in ${channelId} not handled — left unmarked for a retry`,
      );
    }
  }
  if (found > 0) {
    console.log(
      `[Discord] ${opts.label ?? "gateway-gap backfill"}: recovered ${found} missed message(s)` +
        (declined > 0 ? ` (${declined} not handled — left for a retry)` : ""),
    );
  }
  return found;
}

/**
 * Drop the session so ws.onclose takes the full-IDENTIFY path (which re-arms the
 * gap backfill) instead of resuming onto the same dead session.
 */
function forceGatewayReidentify(reason: string): void {
  gatewaySessionId = null;
  lastSequence = null;
  try {
    ws?.close(4000, reason);
  } catch {
    // best-effort — onclose arms the reconnect either way
  }
}

/** One deaf-sweep tick: recover what the socket missed, then act on the proof. */
async function runGatewaySweep(token: string, everyMs: number): Promise<void> {
  if (!running || !ws) return;
  let found = 0;
  try {
    found = await backfillMissedMessages(token, {
      from: Math.max(Date.now() - (everyMs + BACKFILL_SKEW_MS), gatewayReadyAt),
      minAgeMs: GATEWAY_DEAF_MIN_AGE_MS,
      label: "gateway deaf-sweep",
    });
  } catch (err) {
    console.error(`[Discord] deaf-sweep failed: ${err instanceof Error ? err.message : err}`);
    return;
  }
  if (found === 0) {
    consecutiveDeafSweeps = 0;
    return;
  }
  consecutiveDeafSweeps += 1;
  if (consecutiveDeafSweeps === 1) {
    console.warn(
      `[Discord] gateway is deaf — ${found} message(s) Discord had were never dispatched; forcing a fresh IDENTIFY`,
    );
    forceGatewayReidentify("Gateway deaf - forcing re-identify");
    return;
  }
  // A re-IDENTIFY already failed to restore ingress, so the process itself is the
  // problem. launchd KeepAlive restarts us clean — the same lever the FATAL close
  // codes (#22) already use.
  console.error(
    `[Discord] gateway STILL deaf after a forced re-IDENTIFY (${found} more missed) — exiting for a supervisor restart`,
  );
  process.exit(1);
}

function startGatewaySweep(token: string): void {
  stopGatewaySweep();
  const minutes = getSettings().discord.gatewaySweepMinutes ?? GATEWAY_SWEEP_DEFAULT_MINUTES;
  if (minutes <= 0) return;
  const everyMs = minutes * 60_000;
  gatewaySweepTimer = setInterval(() => {
    void runGatewaySweep(token, everyMs);
  }, everyMs);
  if (typeof gatewaySweepTimer.unref === "function") gatewaySweepTimer.unref();
}

function stopGatewaySweep(): void {
  if (gatewaySweepTimer) clearInterval(gatewaySweepTimer);
  gatewaySweepTimer = null;
  consecutiveDeafSweeps = 0;
}

// DM channels VERIFIED this boot. A DM channel id never appears in
// channelDirectories / listenChannels, so broker egress needs its own record of
// which chat_ids are DMs we may reply to. Populated only by verifyDmChannel
// (pre-warmed on authorized inbound DMs, backfilled on egress when a durable
// inbox row outlives a daemon restart) — never by a blind insert, because a
// MESSAGE_CREATE payload carries no channel type and a group DM (type 3, other
// humans present) must not become an egress destination.
const knownDMs = new Set<string>();

// Negative DM cache: channel ids that returned type!=1 or non-allowlisted
// recipient. Maps chatId → boot-relative expiry ms (Date.now() + TTL). Avoids
// paying a full GET /channels + retry budget on every rejected egress frame from
// a bad chat_id. API errors are NOT cached so transient failures stay retryable.
const rejectedDMs = new Map<string, number>();
const REJECTED_DM_TTL_MS = 5 * 60 * 1000; // 5 minutes

// Guild channels where the allowlisted user has triggered the bot this boot
// (mention / listen channel / thread). A lane spawned by such a trigger may reply
// here even if the channel isn't in channelDirectories/listenChannels — otherwise
// a mention in an unmapped channel runs a lane whose reply is silently dropped.
// Only an authorized inbound populates it, so a lane can't reach a channel the
// user never engaged it in.
const triggeredChannels = new Set<string>();

/** Record a guild channel the allowlisted user triggered the bot in (egress target). */
export function registerTriggeredChannel(channelId: string): void {
  triggeredChannels.add(channelId);
}

/**
 * Broker session supervisor singleton. Injected by start.ts after
 * createSessionSupervisor() — mirrors the setBrokerIpc pattern in runner.ts.
 * Null on the metered-only path (useBrokerSessions=false).
 * Used by `/reset` (resetLane), `/recycle` (recycleSession manual), and
 * `/status` (list lane states). Never imported from broker at module scope to
 * keep the runner↔broker cycle broken; start.ts wires it in at bring-up.
 */
let brokerSupervisor: SessionSupervisor | null = null;

export function setBrokerSupervisor(s: SessionSupervisor | null): void {
  brokerSupervisor = s;
}

// --- Button-based prompt relay state ---

interface RelayButtonSpec {
  sessionKey: string;
  keys: string;
  enter: boolean;
  label: string;
  armedAt: number;
}

export const pendingRelayButtons = new Map<string, RelayButtonSpec>();
let relayButtonCounter = 0;
// #73: button custom_ids must be unique ACROSS daemon restarts. Button messages
// persist in channel history, but the counter restarts at 0 every boot — a click
// on yesterday's still-visible `relay:0` resolved to whatever spec the CURRENT
// process registered under `relay:0` (a different lane/prompt), and the armed-id
// guard passed by construction because it validated the wrong spec. A per-boot
// random nonce makes stale ids miss the map → the normal "expired" reply.
const relayButtonBootNonce = randomBytes(4).toString("hex");

/**
 * Build Discord message component rows for a selector prompt. Pure — no I/O,
 * no side-effects. Returns the `components` array (for the message body) and a
 * `register` array of [token, spec] pairs the caller must insert into
 * `pendingRelayButtons`.
 *
 * Layout: rows of ≤5 buttons; capped at 9 options total (Discord allows 5 rows
 * of 5 components = 25, but 9 is enough for numbered menus and keeps the UI compact).
 */
export function buildSelectorButtons(
  sessionKey: string,
  options: Array<{ label: string; keys: string; enter: boolean }>,
  armedAt: number,
): { components: unknown[]; register: Array<[string, RelayButtonSpec]> } {
  const capped = options.slice(0, 9);
  const register: Array<[string, RelayButtonSpec]> = [];
  const rows: unknown[] = [];
  let rowButtons: unknown[] = [];

  for (const opt of capped) {
    const token = `relay:${relayButtonBootNonce}:${relayButtonCounter++}`;
    register.push([
      token,
      { sessionKey, keys: opt.keys, enter: opt.enter, label: opt.label, armedAt },
    ]);
    rowButtons.push({
      type: 2,
      style: 1, // PRIMARY (blurple)
      label: opt.label.slice(0, 80),
      custom_id: token,
    });
    if (rowButtons.length === 5) {
      rows.push({ type: 1, components: rowButtons });
      rowButtons = [];
    }
  }
  if (rowButtons.length > 0) {
    rows.push({ type: 1, components: rowButtons });
  }

  return { components: rows, register };
}

/**
 * Post a selector prompt to a Discord channel as buttons and register the specs
 * so the click handler can relay the chosen keystroke.
 */
export async function postSelectorButtons(
  token: string,
  channelId: string,
  promptText: string,
  sessionKey: string,
  options: Array<{ label: string; keys: string; enter: boolean }>,
  armedAt: number,
): Promise<void> {
  // Purge any prior buttons for this session so stale armings can't mis-fire.
  for (const [t, s] of pendingRelayButtons) {
    if (s.sessionKey === sessionKey) pendingRelayButtons.delete(t);
  }
  const { components, register } = buildSelectorButtons(sessionKey, options, armedAt);
  for (const [t, spec] of register) {
    pendingRelayButtons.set(t, spec);
  }
  const hint = "\n（或者直接 reply 文字答都得 / or just reply with text）";
  await sendMessage(token, channelId, (promptText + hint).slice(0, 1900), components);
}

/**
 * Return a deep-ish copy of a component row array with every button marked
 * `disabled: true`. Used to update the button message after a click so the user
 * can't click the same prompt twice (the lane's relay is already cleared).
 */
export function disableButtonRows(components: unknown[]): unknown[] {
  return (components as Array<{ type: number; components?: unknown[] }>).map((row) => ({
    ...row,
    components: (row.components ?? []).map((btn) => ({ ...(btn as object), disabled: true })),
  }));
}

/**
 * Pure decision function for a relay button click: looks up the spec, calls
 * relaySelectorKeys, purges all tokens for the session, and returns the
 * interaction response payload. Extracted from the handler so it is testable
 * without a live Discord interaction.
 */
export function routeRelayButtonClick(
  customId: string,
  messageComponents: unknown[],
  supervisor: { relaySelectorKeys(sk: string, keys: string, enter: boolean, armedAt?: number): boolean } | null,
  originalContent?: string,
): { type: number; data: { content: string; flags?: number; components?: unknown[] } } {
  const spec = pendingRelayButtons.get(customId);
  if (!spec) return { type: 4, data: { content: "⌛ These buttons expired (the lane was recycled).", flags: 64 } };
  const ok = supervisor?.relaySelectorKeys(spec.sessionKey, spec.keys, spec.enter, spec.armedAt) ?? false;
  for (const [t, s] of pendingRelayButtons) if (s.sessionKey === spec.sessionKey) pendingRelayButtons.delete(t);
  const statusLine = ok ? `✅ Sent: ${spec.label}` : "⚠️ The lane is no longer waiting for this answer.";
  const content = [originalContent, statusLine].filter(Boolean).join("\n");
  return {
    type: 7,
    data: {
      content,
      components: disableButtonRows(messageComponents),
    },
  };
}

// Broker live-progress: chatId -> the message id of the current turn's editable
// "status" message (e.g. "🔍 睇緊 memory…"). brokerProgress posts it once then
// edits it in place; the turn-final reply deletes it via clearBrokerStatus.
const brokerStatusMsg = new Map<string, string>();

/** Persist path for broker status message ids (swept on gateway boot). */
function brokerStatusPersistPath(): string {
  return join(hermesDir(), "broker-status-msgs.json");
}

/**
 * Atomically persist the current `brokerStatusMsg` map so a non-graceful daemon
 * exit (SIGKILL, OOM) doesn't strand "⏳ …" messages in Discord forever (#30).
 * Called whenever the map changes; best-effort (errors are logged, not thrown).
 */
function persistBrokerStatusMap(): void {
  const path = brokerStatusPersistPath();
  const entries = Object.fromEntries(brokerStatusMsg.entries());
  const body = JSON.stringify(entries);
  const tmp = `${path}.tmp.${process.pid}`;
  writeFile(tmp, body, "utf8")
    .then(() => rename(tmp, path))
    .catch((err) => {
      debugLog(`brokerStatus persist failed: ${err instanceof Error ? err.message : err}`);
      unlink(tmp).catch(() => {});
    });
}

/**
 * Resolve the project working directory (cwd) for a Discord channel.
 * Maps the channel — or, for a thread, its parent channel — via
 * `discord.channelDirectories`. Falls back to the daemon's own cwd when the
 * channel is unmapped or the mapped directory does not exist, so unconfigured
 * channels keep their current behaviour.
 */
function resolveChannelCwd(channelId: string): string {
  const map = getSettings().discord.channelDirectories ?? {};
  const lookupId = knownThreads.get(channelId)?.parentId ?? channelId;
  const dir = map[lookupId];
  if (dir && existsSync(dir)) return dir;
  if (dir) {
    console.warn(`[Discord] channelDirectories maps ${lookupId} → ${dir} but it does not exist; falling back to daemon cwd`);
  }
  return process.cwd();
}

/**
 * Per-user lane ACL decision for Discord (spec: SPEC-per-user-lane-acl.md).
 *
 * Exported as one function — rather than two inline checks — so that the design
 * decision it encodes is testable: the gate runs on the RESOLVED channel cwd,
 * never on the channel id. A channel-id gate would be wrong the moment a thread
 * inherits its parent's mapping, or a mapped directory is missing and resolution
 * falls back to the daemon cwd; in both cases the id says one lane and the run
 * happens in another.
 *
 * Returns the resolved cwd alongside the verdict so callers can reuse it and
 * never resolve twice — a second resolution could land on the other side of a
 * 30s settings hot-reload and execute in a cwd that was never checked (#87).
 *
 * `channelId` is optional because an interaction can arrive without one; that
 * falls back to the daemon cwd, exactly as the handlers do.
 */
export function discordLaneAcl(
  channelId: string | undefined,
  userId: string,
  userLanes: UserLanes | undefined,
): { allowed: boolean; cwd: string } {
  const cwd = channelId ? resolveChannelCwd(channelId) : process.cwd();
  return { allowed: isLaneAllowedForUser(userId, cwd, userLanes), cwd };
}

/**
 * Does THIS daemon own the guild channel a slash command came from?
 *
 * Two daemons (Air + mini) live in the same guild and both register the SAME
 * global slash commands — Discord has no per-channel command scoping, so its
 * picker offers both and the operator can invoke the wrong one. Ordinary
 * messages are safe: the guild trigger gate drops anything not addressed to
 * this bot. Interactions skip that gate entirely and land in
 * resolveChannelCwd, whose unmapped-channel fallback to the daemon cwd is
 * right for a DM and wrong here — it silently retargets the command at THIS
 * machine's own lane, so /peek reports on the wrong lane and /reset,
 * /recycle, /model would mutate one that has nothing to do with the channel.
 *
 * Gated on the same channelDirectories map resolveChannelCwd consults, so the
 * check and the action never disagree about which lane is meant.
 */
export function daemonOwnsGuildChannel(
  guildId: string | undefined,
  lookupId: string | undefined,
  channelDirectories: Record<string, string> | undefined,
): boolean {
  // No guild (a DM) or no channel at all: the daemon cwd IS the right lane.
  if (!guildId || !lookupId) return true;
  return Boolean((channelDirectories ?? {})[lookupId]);
}

/**
 * Should a reply to THIS bot be turned away instead of answered?
 *
 * Only for `reply_to_bot` in a guild channel this machine neither maps nor
 * listens in. Without a mapping the lane falls back to the daemon cwd — a lane
 * with none of the channel's context, possibly racing the owning machine — and
 * on 2026/10/02 that fallback wedged mini outright (reply to its patrol alert
 * in the Air's infra thread). A one-line pointer beats a context-free answer.
 *
 * An explicit @-mention is NOT deflected: naming the bot is a deliberate pick,
 * and the shared daemon-cwd lane for unmapped channels is documented behaviour.
 */
export function deflectsReplyToBot(
  reason: string | null,
  guildId: string | undefined,
  lookupId: string | undefined,
  config: { channelDirectories?: Record<string, string>; listenChannels: string[] },
): boolean {
  if (reason !== "reply_to_bot" || !guildId || !lookupId) return false;
  if (daemonOwnsGuildChannel(guildId, lookupId, config.channelDirectories)) return false;
  return !config.listenChannels.includes(lookupId);
}

// --- Debug ---

function debugLog(message: string): void {
  if (!discordDebug) return;
  console.log(`[Discord][debug] ${message}`);
}

// --- Message sending ---

export function brokerStatusTransport() {
  const transport = () => {
    const token = getSettings().discord.token;
    if (!token) throw new Error("Discord is not configured");
    return discordStatusTransport(token);
  };
  return {
    async post(chatId: string, text: string): Promise<string> {
      const { id } = await transport().postMessage(chatId, text);
      brokerStatusMsg.set(chatId, id);
      persistBrokerStatusMap();
      return id;
    },
    async edit(chatId: string, id: string, text: string): Promise<void> {
      await transport().patchMessage(chatId, id, text);
    },
    async del(chatId: string, id: string): Promise<void> {
      if (brokerStatusMsg.get(chatId) === id) {
        brokerStatusMsg.delete(chatId);
        persistBrokerStatusMap();
      }
      await transport().deleteMessage(chatId, id);
    },
  };
}

export function discordStatusTransport(token: string): DiscordTransport {
  return {
    async postMessage(channelId, content) {
      const trimmed = content.slice(0, 2000);
      const res = await discordApi<{ id: string }>(
        token,
        "POST",
        `/channels/${channelId}/messages`,
        { content: trimmed },
      );
      return { id: res.id };
    },
    async patchMessage(channelId, messageId, content) {
      const trimmed = content.slice(0, 2000);
      await discordApi(
        token,
        "PATCH",
        `/channels/${channelId}/messages/${messageId}`,
        { content: trimmed },
      );
    },
    async deleteMessage(channelId, messageId) {
      await discordApi(token, "DELETE", `/channels/${channelId}/messages/${messageId}`);
    },
  };
}

/**
 * Advance `pos` up to `maxLen` code units forward in `str`, then scan back to
 * avoid splitting a UTF-16 surrogate pair (which would produce lone surrogates
 * that Discord rejects with 400) or, preferably, a word/newline boundary. The
 * returned value is the exclusive end index for the next chunk.
 *
 * When the remaining text fits within `maxLen`, returns `str.length` (no scan
 * needed — we're at the last chunk anyway).
 */
function safeSplitPos(str: string, start: number, maxLen: number): number {
  // Remaining text fits — no split needed.
  if (start + maxLen >= str.length) return str.length;

  const end = start + maxLen;
  // Guard: if the character at `end-1` is a high surrogate and `end` is inside
  // the string, the next char is the low surrogate — we'd split the pair.
  let pos = end;
  {
    const prev = str.charCodeAt(pos - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) {
      pos -= 1; // back off one code unit to keep the pair together
    }
  }
  // Try to find a nicer split point (newline or space) within a 100-char window
  // so we don't chop mid-word every time.
  const SCAN_WINDOW = 100;
  const scanFrom = Math.max(start + 1, pos - SCAN_WINDOW);
  let nice = -1;
  for (let i = pos - 1; i >= scanFrom; i--) {
    const c = str[i];
    if (c === "\n" || c === " ") {
      nice = i + 1; // split AFTER the whitespace
      break;
    }
  }
  // Only use the nicer split if it's actually further into the text
  // (i.e. it makes progress) to avoid infinite loops on a run of spaces.
  if (nice > start) pos = nice;
  return pos;
}

/**
 * A Discord `message_reference.message_id` must be a snowflake (decimal, 17-20
 * digits). Synthetic ids never are — a scheduled fire is delivered under
 * `sched:<id>:<slot>` (see SCHED_MSG_PREFIX), and passing that through 400s the
 * whole POST with code 50035 / NUMBER_TYPE_COERCE, so the reply is LOST rather
 * than merely un-quoted (live 2026/09/02: `sched:44:1788295440000`). Drop the
 * reference instead: the text still lands, just not as a native quote-reply.
 */
export function authenticatedReplyReference(message: {
  channel_id: string;
  content?: string;
  message_reference?: { type?: number; message_id?: string; channel_id?: string };
  referenced_message?: { id?: string; author?: { id?: string; bot?: boolean } } | null;
}, selfId: string | null): string | undefined {
  const ref = message.message_reference;
  const target = message.referenced_message;
  if (!ref || ref.type === 1 || !isSnowflake(ref.message_id)) return undefined;
  if (ref.channel_id && ref.channel_id !== message.channel_id) return undefined;
  if (!target || target.id !== ref.message_id || !target.author?.id) return undefined;
  if (target.author.bot && target.author.id !== selfId) return undefined;
  return ref.message_id;
}

function isSnowflake(id: string | undefined): id is string {
  return typeof id === "string" && /^\d{17,20}$/.test(id);
}

/**
 * Discord rejects a reply `message_reference` that points at a SYSTEM message
 * (e.g. the "X started a thread" notice) with 400 / code 50035 /
 * REPLIES_CANNOT_REPLY_TO_SYSTEM_MESSAGE. Unlike a DELETED target (handled by
 * `fail_if_not_exists: false`), the message is real, so the only recovery is to
 * resend WITHOUT the reference. Without this, the lane's reply 400s forever — the
 * inbox row never gets answered and replays on every reconnect (the wedge the
 * live monitor caught for a thread-root / thread-create reply).
 */
function isSystemMessageReplyError(err: unknown): boolean {
  const m = err instanceof Error ? err.message : String(err);
  return m.includes("REPLIES_CANNOT_REPLY_TO_SYSTEM_MESSAGE");
}

async function sendMessage(
  token: string,
  channelId: string,
  text: string,
  components?: unknown[],
  replyToMessageId?: string,
): Promise<string[]> {
  const normalized = text.replace(/\[react:[^\]\r\n]+\]/gi, "").trim();
  const messageIds: string[] = [];
  let allIdsKnown = true;
  if (!normalized) return messageIds;
  const MAX_LEN = 2000;
  let i = 0;
  while (i < normalized.length) {
    const splitAt = safeSplitPos(normalized, i, MAX_LEN);
    const chunk = normalized.slice(i, splitAt);
    const isLast = splitAt >= normalized.length;
    const body: Record<string, unknown> = { content: chunk };
    // Attach components only to the last chunk
    if (components && isLast) {
      body.components = components;
    }
    // A native reply reference belongs only on the FIRST chunk. fail_if_not_exists
    // false → if the referenced message was deleted, send a normal message rather
    // than erroring.
    if (isSnowflake(replyToMessageId) && i === 0) {
      body.message_reference = { message_id: replyToMessageId, fail_if_not_exists: false };
    }
    let sent: { id?: string };
    try {
      sent = await discordApi(token, "POST", `/channels/${channelId}/messages`, body);
    } catch (err) {
      // Reply reference to a system message → drop it and resend so the text
      // still lands (just not as a native quote-reply). See isSystemMessageReplyError.
      if (body.message_reference && isSystemMessageReplyError(err)) {
        delete body.message_reference;
        sent = await discordApi(token, "POST", `/channels/${channelId}/messages`, body);
      } else {
        throw err;
      }
    }
    if (typeof sent?.id === "string" && sent.id) messageIds.push(sent.id);
    else allIdsKnown = false;
    i = splitAt;
  }
  return allIdsKnown ? messageIds : [];
}

/**
 * Outbound file attachments (multipart/form-data — discordApi is JSON-only). Used
 * by brokerReply when Claude's `reply` carries `files`. Skips any path that is
 * missing or over Discord's 25 MiB non-Nitro cap, returning the skipped names so
 * the caller can tell the user instead of silently dropping them.
 */
async function sendFilesToChannel(
  token: string,
  channelId: string,
  text: string,
  filePaths: string[],
  replyToMessageId?: string,
): Promise<{ skipped: string[] }> {
  const skipped: string[] = [];
  // Collect attachable paths (existence + size checks).
  const attachable: string[] = [];
  for (const p of filePaths) {
    const file = Bun.file(p);
    if (!(await file.exists())) {
      skipped.push(`${basename(p)} (not found)`);
      continue;
    }
    if (file.size > MAX_INBOUND_FILE_BYTES) {
      skipped.push(`${basename(p)} (>25MB)`);
      continue;
    }
    attachable.push(p);
  }

  const content = text.replace(/\[react:[^\]\r\n]+\]/gi, "").trim();

  // Nothing attachable and no text → nothing to send.
  if (attachable.length === 0 && !content) return { skipped };
  if (attachable.length === 0) {
    // All files skipped but there's text — fall back to a plain message with chunking.
    await sendMessage(token, channelId, content, undefined, replyToMessageId);
    return { skipped };
  }

  // Discord limits 10 attachments per message (#36). Chunk into batches of ≤10.
  // The caption goes with the first batch only; follow-up batches are bare file
  // messages.  Caption over 2000 chars: first 2000 chars go in the attachment
  // caption, the rest are sent as plain text chunks after the upload (#29).
  const MAX_ATTACHMENTS = 10;
  const MAX_LEN = 2000;
  let firstBatch = true;
  for (let batchStart = 0; batchStart < attachable.length; batchStart += MAX_ATTACHMENTS) {
    const batch = attachable.slice(batchStart, batchStart + MAX_ATTACHMENTS);
    const form = new FormData();
    let n = 0;
    for (const p of batch) {
      const file = Bun.file(p);
      form.append(`files[${n}]`, new Blob([await file.arrayBuffer()]), basename(p));
      n++;
    }
    const payload: Record<string, unknown> = {};
    if (firstBatch) {
      // Only the first 2000 chars go in the multipart caption.
      if (content) payload.content = content.slice(0, MAX_LEN);
      if (isSnowflake(replyToMessageId)) {
        payload.message_reference = { message_id: replyToMessageId, fail_if_not_exists: false };
      }
    }
    form.append("payload_json", JSON.stringify(payload));
    const res = await watchdogFetch(`${DISCORD_API}/channels/${channelId}/messages`, {
      method: "POST",
      headers: { Authorization: `Bot ${token}` },
      body: form,
      // multipart can't route through discordApi (JSON-only), so it needs its own
      // timeout — without one a wedged connection hangs the lane's egress forever.
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Discord file upload failed: ${res.status} ${errText}`);
    }
    // After the first batch, send any caption overflow as chunked plain messages (#29).
    if (firstBatch && content.length > MAX_LEN) {
      await sendMessage(token, channelId, content.slice(MAX_LEN));
    }
    firstBatch = false;
  }
  return { skipped };
}

async function sendMessageToUser(
  token: string,
  userId: string,
  text: string,
): Promise<void> {
  // Discord requires creating a DM channel before sending
  const channel = await discordApi<{ id: string }>(
    token,
    "POST",
    "/users/@me/channels",
    { recipient_id: userId },
  );
  await sendMessage(token, channel.id, text);
}

async function sendTyping(token: string, channelId: string): Promise<void> {
  await discordApi(token, "POST", `/channels/${channelId}/typing`).catch(() => {});
}

/**
 * Broker typing indicator. The broker calls this (via onInbound) while a lane
 * works a turn, so a slow high-effort reply shows "claude_hermes is typing…"
 * instead of dead silence. Reads the token from settings (like brokerReply) and
 * is fully best-effort (swallows errors). Discord typing auto-expires after ~10s,
 * so the daemon refreshes it on an interval until the final reply.
 */
export async function brokerSendTyping(chatId: string): Promise<void> {
  const token = getSettings().discord.token;
  if (!token) return;
  await sendTyping(token, chatId);
}

export async function sendReaction(
  token: string,
  channelId: string,
  messageId: string,
  emoji: string,
): Promise<void> {
  await discordApi(
    token,
    "PUT",
    `/channels/${channelId}/messages/${messageId}/reactions/${encodeURIComponent(emoji)}/@me`,
  );
}

/**
 * Broker egress callback (Phase-1). The broker's IPC server hands every shim
 * `reply` frame here; this is the SAME egress as the metered path
 * (`sendMessage` with chunking + `[react:]` stripping), so the broker never
 * re-implements that logic.
 *
 * Re-validates `chatId` against the bot's own routing allowlist before sending
 * via `assertBrokerEgressAllowed` (see its doc for the allowlist union and the
 * ownership rule): a session may only reply to a channel it is actually wired
 * to. An unrecognised `chatId` throws an `allowlist`-tagged error so ipc.ts
 * maps it to the `chat_id not allowlisted` reply_ack — the session never
 * exfiltrates to an arbitrary channel by minting a foreign chat_id.
 *
 * ALSO enforces per-session ownership: the replying `sessionKey` must be the one
 * that owns `chatId` (the same sessionKey execClaude derives for that channel /
 * thread). This stops lane A from replying into lane B's channel even when both
 * are globally allowlisted (the contract's "a session may only reply to its own
 * allowlisted channels"). For a thread, ownership = `threadKey('discord',chatId)`;
 * for a plain channel, ownership = `workspaceKey(resolveChannelCwd(chatId))`.
 *
 * `reply_to` is accepted for the schema but threaded replies are Phase-2; for
 * now it is logged and the message goes to the channel directly.
 */
/**
 * Last-resort DM check for broker egress: a tmux lane can outlive a daemon
 * restart, so its reply may arrive before the user DMs again (knownDMs is
 * empty after boot). Look the channel up and allow only a real DM (type 1)
 * whose recipient is an allowlisted user, caching a hit so the lookup happens
 * at most once per channel per boot. Fails closed on any API error.
 */
async function verifyDmChannel(
  token: string,
  chatId: string,
  allowedUserIds: string[],
): Promise<boolean> {
  if (knownDMs.has(chatId)) return true;
  // Negative cache: avoid a full GET /channels + retry budget for every
  // rejected egress frame from a bad chat_id (#39). API errors are NOT cached.
  const rejectedExpiry = rejectedDMs.get(chatId);
  if (rejectedExpiry !== undefined && Date.now() < rejectedExpiry) return false;
  try {
    const ch = await discordApi<{ type?: number; recipients?: Array<{ id?: string }> }>(
      token,
      "GET",
      `/channels/${chatId}`,
    );
    const ok =
      ch.type === 1 &&
      (ch.recipients ?? []).some((r) => r.id !== undefined && allowedUserIds.includes(r.id));
    if (ok) {
      knownDMs.add(chatId);
      rememberSweepDm(chatId); // sweep-only record; survives a restart (#40)
      rejectedDMs.delete(chatId);
    } else {
      rejectedDMs.set(chatId, Date.now() + REJECTED_DM_TTL_MS);
    }
    return ok;
  } catch {
    // Do not cache API errors — transient failures must stay retryable.
    return false;
  }
}

/**
 * Pure allowlist + ownership decision for broker egress (the async DM check is
 * layered on separately by assertBrokerEgressAllowed). Extracted so the
 * security-critical logic is unit-testable.
 *
 * #28 hardening vs the old gate:
 *  - allowlist no longer accepts a BARE "any known thread" — knownThreads is
 *    populated for EVERY guild thread, so that let a lane egress into threads
 *    under parents it never watched. A thread now qualifies only if its PARENT is
 *    mapped, or the lane was triggered in it, or the chat itself is mapped.
 *  - ownership: a thread's parent-channel workspace lane is an owner ONLY when the
 *    parent is actually mapped — otherwise the daemon-cwd lane (which serves all
 *    DMs/unmapped channels) could claim ANY thread under an unmapped parent via
 *    the resolveChannelCwd → process.cwd() fallback. Unmapped-parent threads are
 *    owned solely by their own lane (threadKey).
 */
export function egressDecision(args: {
  chatId: string;
  mapped: Set<string>;
  isThread: boolean;
  parentId: string | undefined;
  triggered: boolean;
  channelOwner: string;
}): { allowedNonDm: boolean; ownerKeys: string[] } {
  const { chatId, mapped, isThread, parentId, triggered, channelOwner } = args;
  const parentMapped = parentId !== undefined && mapped.has(parentId);
  const allowedNonDm = mapped.has(chatId) || parentMapped || triggered;
  const ownerKeys = isThread
    ? parentMapped
      ? [threadKey("discord", chatId), channelOwner]
      : [threadKey("discord", chatId)]
    : [channelOwner];
  return { allowedNonDm, ownerKeys };
}

/**
 * Shared egress gate for every broker→Discord text path (`reply`, `progress`):
 * egressDecision's allowlist+ownership, plus the async verified-DM check. Throws
 * an `allowlist`-tagged error (ipc.ts regex-matches /allowlist/i for the ack).
 * Every broker egress callback MUST run this before touching the Discord API —
 * a lane is an interactive Claude session fed untrusted content, so an ungated
 * path is an exfiltration primitive.
 */
async function assertBrokerEgressAllowed(
  caller: string,
  sessionKey: string,
  chatId: string,
  config: { token: string; channelDirectories?: Record<string, string>; listenChannels: string[]; allowedUserIds: string[] },
): Promise<void> {
  if (mockAcpThreadId && (chatId === mockAcpThreadId || sessionKey === threadKey("discord", mockAcpThreadId))) {
    if (!mockAcpPilot || chatId !== mockAcpThreadId || sessionKey !== threadKey("discord", mockAcpThreadId) || !(await verifyMockAcpThread(config.token, mockAcpPilot))) {
      throw new Error(`${caller}: mock ACP destination not allowlisted`);
    }
  }
  const mapped = new Set<string>(Object.keys(config.channelDirectories ?? {}));
  for (const ch of config.listenChannels) mapped.add(ch);
  const { allowedNonDm, ownerKeys } = egressDecision({
    chatId,
    mapped,
    isThread: knownThreads.has(chatId),
    parentId: knownThreads.get(chatId)?.parentId,
    triggered: triggeredChannels.has(chatId),
    channelOwner: workspaceKey(resolveChannelCwd(chatId)),
  });
  const allowed =
    allowedNonDm || (await verifyDmChannel(config.token, chatId, config.allowedUserIds));
  if (!allowed) {
    throw new Error(`${caller}: chat_id ${chatId} not allowlisted (no channelDirectories/listenChannels/thread-parent/DM/trigger match)`);
  }
  if (!ownerKeys.includes(sessionKey)) {
    throw new Error(
      `${caller}: chat_id ${chatId} not allowlisted for session ${sessionKey} (owners ${ownerKeys.join("/")})`,
    );
  }
}

export async function brokerReply(
  sessionKey: string,
  chatId: string,
  text: string,
  replyTo?: string,
  files?: string[],
): Promise<import("../broker/inbox").DeliveryReceipt | void> {
  const config = getSettings().discord;
  if (!config.token) {
    throw new Error("brokerReply: Discord token not configured");
  }
  await assertBrokerEgressAllowed("brokerReply", sessionKey, chatId, config);
  if (mockAcpThreadId === chatId) {
    if (!isSnowflake(replyTo) || files?.length || !text.trim() || text.length > 2000) {
      throw new Error("Mock ACP requires one native text reply");
    }
    const posted = await discordApi<{
      id?: string;
      channel_id?: string;
      content?: string;
      message_reference?: { message_id?: string };
    }>(config.token, "POST", `/channels/${chatId}/messages`, {
      content: text,
      message_reference: { message_id: replyTo, fail_if_not_exists: true },
    }, { maxRetries: 0 });
    if (!isSnowflake(posted?.id) || posted.channel_id !== chatId || posted.content !== text ||
      posted.message_reference?.message_id !== replyTo) {
      throw new Error("Mock ACP reply requires Discord read-back");
    }
    return { kind: "posted", messageIds: [posted.id] };
  }
  // A `[react:emoji]` directive in the reply text → add a reaction. It targets the
  // message Claude is replying to (reply_to). Without a target we can't react, so
  // we skip it (the text/files still go out). This mirrors the metered path, which
  // reacts to the triggering message.
  const { cleanedText, reactionEmoji } = extractReactionDirective(text);
  // Reactions stay on the TRIGGERING message in its original channel (chatId).
  if (reactionEmoji && replyTo) {
    await sendReaction(config.token, chatId, replyTo, reactionEmoji).catch((err) =>
      console.error(`[Discord] broker reaction failed: ${err instanceof Error ? err.message : err}`),
    );
  }
  // If the answered message spawned a thread mid-turn, the answer lands in the
  // thread, not the parent channel. The native reply reference points at a
  // parent-channel message, which is invalid inside the thread → drop it.
  const target = redirectTarget(chatId);
  const replyRef = target === chatId ? replyTo : undefined;
  const send = (text2: string) => sendMessage(config.token, target, text2, undefined, replyRef);
  // Outbound files (multipart). On partial failure, tell the user which were dropped.
  if (files && files.length > 0) {
    try {
      const { skipped } = await sendFilesToChannel(config.token, target, cleanedText, files, replyRef);
      if (skipped.length > 0) {
        await send(`⚠️ Couldn't attach: ${skipped.join(", ")}`);
      }
      return;
    } catch (err) {
      // The multipart upload threw (e.g. CDN/network/permission). Don't lose the
      // text reply with it — send the answer as plain text + a note so the user
      // still gets it. (If this also throws, egress fails and the row replays.)
      console.error(
        `[Discord] broker file upload failed, falling back to text reply: ${err instanceof Error ? err.message : err}`,
      );
      if (cleanedText.trim()) await send(cleanedText);
      await send("⚠️ Couldn't attach the file(s).");
      return;
    }
  }
  // `reply_to` → native Discord reply reference (a quote of that message).
  const messageIds = await send(cleanedText);
  if (messageIds.length && target === chatId) return { kind: "posted", messageIds };
}

/**
 * Broker egress for the shim's `progress` tool: a LIVE status line for a slow
 * turn. The first call posts a message ("🔍 睇緊 memory…"); each subsequent call
 * EDITS that same message in place, so the user watches the agent's intent update
 * without message spam. The turn-final reply removes it via clearBrokerStatus.
 *
 * Runs the SAME `assertBrokerEgressAllowed` gate as brokerReply — `chat_id` is
 * lane-supplied free text, so an ungated progress post would let a lane write
 * arbitrary text into any channel the bot can see, trivially bypassing the
 * reply gate. Gate failures propagate (ipc.ts acks them as allowlist errors);
 * only the post/edit itself is best-effort (a failed edit — e.g. message
 * deleted — just forgets the tracked id).
 */
export async function brokerProgress(
  sessionKey: string,
  chatId: string,
  text: string,
  publish?: (target: string, clean: string) => Promise<void>,
): Promise<void> {
  const config = getSettings().discord;
  const token = config.token;
  if (!token) return;
  await assertBrokerEgressAllowed("brokerProgress", sessionKey, chatId, config);
  // If the answered message spawned a thread mid-turn, the status line follows the
  // conversation into the thread (tracked under the thread id, not the channel).
  const target = redirectTarget(chatId);
  const clean = text.replace(/\[react:[^\]\r\n]+\]/gi, "").trim().slice(0, 2000) || "⏳ …";
  if (publish) return publish(target, clean);
  const existing = brokerStatusMsg.get(target);
  try {
    if (existing) {
      await discordApi(token, "PATCH", `/channels/${target}/messages/${existing}`, {
        content: clean,
      });
    } else {
      const res = await discordApi<{ id: string }>(token, "POST", `/channels/${target}/messages`, {
        content: clean,
      });
      brokerStatusMsg.set(target, res.id);
      // Persist so a non-graceful exit can sweep these on next boot (#30).
      persistBrokerStatusMap();
    }
  } catch (err) {
    // Lost the status message (deleted / perms) — forget it so the next progress
    // call posts a fresh one instead of looping on a dead edit.
    brokerStatusMsg.delete(target);
    persistBrokerStatusMap();
    debugLog(`brokerProgress edit failed for ${target}: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Delete + forget the live status message for a chat (called on the turn-final
 * reply, and at the start of a new turn so a stranded status from an
 * un-finalized prior turn can't linger). Best-effort.
 */
export function clearBrokerStatus(chatId: string): void {
  // Follow an active redirect: a mid-turn-threaded conversation's status line was
  // posted into the thread (target), so that's where it must be cleared.
  const target = redirectTarget(chatId);
  const id = brokerStatusMsg.get(target);
  brokerStatusMsg.delete(target);
  if (id) persistBrokerStatusMap();
  if (!id) return;
  const token = getSettings().discord.token;
  if (token) {
    void discordApi(token, "DELETE", `/channels/${target}/messages/${id}`).catch(() => {});
  }
}

/**
 * Delete + forget ALL live status messages. Called on broker shutdown so a daemon
 * restart that kills lanes mid-turn doesn't strand orphaned "⏳ …" messages (the
 * killed lane never sends its final reply to clear them). Awaits the deletes
 * best-effort so they actually go out before the process exits.
 */
export async function clearAllBrokerStatus(): Promise<void> {
  const entries = [...brokerStatusMsg.entries()];
  brokerStatusMsg.clear();
  persistBrokerStatusMap(); // clear the file too
  const token = getSettings().discord.token;
  if (!token || entries.length === 0) return;
  await Promise.all(
    entries.map(([chatId, id]) =>
      discordApi(token, "DELETE", `/channels/${chatId}/messages/${id}`).catch(() => {}),
    ),
  );
}

/**
 * Language-neutral SYMBOL status endpoint — edit-in-place + debounce.
 *
 * Returns { status(chatId, text), clearFor(chatId) }:
 *  - status(): first call within the debounce window starts the timer (no post);
 *    once the window expires the NEXT call posts a message; subsequent calls on
 *    the same channel EDIT that message in place (one message, never a flood).
 *  - clearFor(): deletes the live status message when the real answer lands.
 *
 * All I/O is injected so this is unit-testable without Discord.
 */
export function makeStatusPoster(io: {
  now: () => number;
  debounceMs: number;
  post: (chatId: string, text: string) => Promise<string>;
  edit: (chatId: string, msgId: string, text: string) => Promise<void>;
  del: (chatId: string, msgId: string) => Promise<void>;
}): {
  status: (chatId: string, text: string) => Promise<void>;
  clearFor: (chatId: string) => Promise<void>;
} {
  const firstSeen = new Map<string, number>(); // chatId → when debounce started
  const msgId = new Map<string, string>();      // chatId → live status message id
  return {
    async status(chatId, text) {
      const seen = firstSeen.get(chatId);
      if (seen === undefined) { firstSeen.set(chatId, io.now()); return; } // debounce start
      if (io.now() - seen < io.debounceMs) return;                          // still debouncing
      const live = msgId.get(chatId);
      if (live) { await io.edit(chatId, live, text); return; }              // edit in place
      msgId.set(chatId, await io.post(chatId, text));                       // first post
    },
    async clearFor(chatId) {
      const live = msgId.get(chatId);
      if (live) await io.del(chatId, live);
      msgId.delete(chatId); firstSeen.delete(chatId);
    },
  };
}

/**
 * On gateway READY: sweep any status messages persisted from the prior daemon
 * instance that exited non-gracefully (SIGKILL / OOM) before clearing them (#30).
 * Runs best-effort (errors are swallowed). Called from handleDispatch READY.
 */
async function sweepStrandedBrokerStatus(token: string): Promise<void> {
  const path = brokerStatusPersistPath();
  let persisted: Record<string, string>;
  try {
    const raw = await readFile(path, "utf8");
    persisted = JSON.parse(raw);
  } catch {
    return; // no file or parse error — nothing to sweep
  }
  // Merge with in-memory map (current instance may have already posted some).
  // Delete entries that are NOT in the in-memory map (those are from the prior
  // dead instance). Entries already in-memory are live — leave them alone.
  const toDelete: [string, string][] = [];
  for (const [chatId, msgId] of Object.entries(persisted)) {
    if (!brokerStatusMsg.has(chatId)) {
      toDelete.push([chatId, msgId]);
    }
  }
  if (toDelete.length === 0) return;
  console.log(`[Discord] sweeping ${toDelete.length} stranded broker status message(s) from prior daemon`);
  await Promise.all(
    toDelete.map(([chatId, msgId]) =>
      discordApi(token, "DELETE", `/channels/${chatId}/messages/${msgId}`).catch(() => {}),
    ),
  );
  // Rewrite the persist file with only the current in-memory entries.
  persistBrokerStatusMap();
}

/**
 * Broker egress for the shim's `create_thread` tool. Creates a real Discord
 * thread under an allowlisted parent channel and registers it in knownThreads so
 * the user's subsequent messages in it route to (and the bot can reply into) that
 * thread's OWN lane — the "threads => session" model. Mirrors brokerReply's
 * fail-closed allowlist + per-session ownership guard: only the session that owns
 * the parent CHANNEL lane may open threads under it. Returns the new thread id so
 * Claude can `reply` into it (chat_id = threadId).
 */
export async function brokerCreateThread(
  sessionKey: string,
  parentChatId: string,
  name: string,
  seedText?: string,
): Promise<{
  threadId: string;
  parentId: string;
  threadSessionKey: string;
  threadCwd: string;
  threadName: string;
}> {
  const config = getSettings().discord;
  if (!config.token) {
    throw new Error("brokerCreateThread: Discord token not configured");
  }
  const mapped = new Set<string>(Object.keys(config.channelDirectories ?? {}));
  for (const ch of config.listenChannels) mapped.add(ch);
  // Also accept triggeredChannels: a lane spawned by a mention in an unmapped
  // channel can reply there (assertBrokerEgressAllowed allows it), so
  // create_thread must accept the same parents to avoid a confusing capability
  // split (#40). Only an allowlisted inbound populates triggeredChannels, so
  // this does not widen the attack surface.
  for (const ch of triggeredChannels) mapped.add(ch);
  // Sibling threads: Discord forbids threads-in-threads, so a thread lane that
  // passes its own chat_id gets a new thread under the SAME parent channel
  // instead of an error (the lane would otherwise have to ask the user to go
  // back to the main channel).
  const ownThread = sessionKey === threadKey("discord", parentChatId);
  const sourceThread = knownThreads.get(parentChatId) ??
    (ownThread || !mapped.has(parentChatId) ? await fetchThreadParent(config.token, parentChatId) : null);
  if (ownThread && !sourceThread) throw new Error(`brokerCreateThread: could not verify parent of thread ${parentChatId}`);
  const parentId = sourceThread?.parentId ?? parentChatId;
  if (!mapped.has(parentId)) {
    throw new Error(`brokerCreateThread: parent ${parentChatId} not allowlisted (no channelDirectories/listenChannels/triggeredChannels match)`);
  }
  // The creating session must own the parent channel's workspace lane, or be
  // the lane of a thread that already lives under that parent.
  const ownerKey = workspaceKey(resolveChannelCwd(parentId));
  if (ownerKey !== sessionKey && !ownsThreadUnder(sessionKey, parentId)) {
    throw new Error(
      `brokerCreateThread: parent ${parentId} not owned by session ${sessionKey} (owner ${ownerKey})`,
    );
  }
  const cleanName = name.replace(/\s+/g, " ").trim().slice(0, 100) || "thread";
  const thread = await discordApi<{ id: string; name: string }>(
    config.token,
    "POST",
    `/channels/${parentId}/threads`,
    { name: cleanName, type: 11 /* PUBLIC_THREAD */, auto_archive_duration: 4320 },
  );
  // Registered WITH its name: the name is the thread lane's task goal (B).
  trackKnownThread(thread.id, parentId, thread.name ?? cleanName);
  // Self-created threads get no THREAD_CREATE echo, so the live gateway connection
  // is never subscribed to this thread's MESSAGE_CREATE — explicitly join now, or
  // the user's replies into it would be silently dropped (the "no response in a
  // new thread" bug) until the next reconnect.
  await joinThreadForGateway(config.token, thread.id);
  if (seedText && seedText.trim()) {
    await sendMessage(config.token, thread.id, seedText);
  }
  console.log(
    `[Discord] broker thread created: ${thread.id} name="${cleanName}" parent=${parentId} (session ${sessionKey})`,
  );
  return {
    threadId: thread.id,
    parentId,
    // Delegate-to-thread (threads-as-tasks A): the NEW thread lane's identity,
    // so the broker can inject a `task` as its first inbound through the normal
    // sendInbound path. Derivations match the live inbound path exactly —
    // sessionKey as runner.ts execClaude derives it (threadKey(source, threadId)),
    // cwd as handleMessageCreate resolves it (thread → parent channel →
    // channelDirectories; trackKnownThread above makes the parent resolvable).
    threadSessionKey: threadKey("discord", thread.id),
    threadCwd: resolveChannelCwd(thread.id),
    threadName: thread.name ?? cleanName,
  };
}

/** True when `sessionKey` is the lane of a known thread whose parent is `parentId`. */
function ownsThreadUnder(sessionKey: string, parentId: string): boolean {
  for (const [threadId, info] of knownThreads) {
    if (info.parentId === parentId && threadKey("discord", threadId) === sessionKey) return true;
  }
  return false;
}

/**
 * Parent channel of a thread this daemon has not seen yet (e.g. right after a
 * restart, before the reconcile sweep). Returns null for a non-thread or on any
 * API error, so the caller's allowlist check fails closed.
 */
async function fetchThreadParent(token: string, channelId: string): Promise<{ parentId: string } | null> {
  try {
    const ch = await discordApi<{ type?: number; parent_id?: string | null; name?: string }>(
      token,
      "GET",
      `/channels/${channelId}`,
    );
    // 10/11/12 = announcement / public / private thread.
    if (!ch.parent_id || ![10, 11, 12].includes(ch.type ?? -1)) return null;
    trackKnownThread(channelId, ch.parent_id, ch.name);
    return { parentId: ch.parent_id };
  } catch {
    return null;
  }
}

// --- Reaction directive extraction (same as telegram.ts) ---

function extractReactionDirective(text: string): { cleanedText: string; reactionEmoji: string | null } {
  let reactionEmoji: string | null = null;
  const cleanedText = text
    .replace(/\[react:([^\]\r\n]+)\]/gi, (_match, raw) => {
      const candidate = String(raw).trim();
      if (!reactionEmoji && candidate) reactionEmoji = candidate;
      return "";
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { cleanedText, reactionEmoji };
}

// --- Thread subscription helpers ---

/**
 * Subscribe the LIVE gateway connection to a thread's MESSAGE_CREATE by joining
 * it (PUT /thread-members/@me) — the same call the THREAD_CREATE handler makes
 * for user-opened threads. Mere membership (auto-join on create) does NOT
 * subscribe the connection; the explicit join is what wires it up. Because the
 * bot receives no THREAD_CREATE for its OWN creations, any code that creates a
 * thread must call this itself, or the thread stays write-only until reconnect.
 * Idempotent (skips if already joined this connection) + best-effort.
 */
async function joinThreadForGateway(token: string, threadId: string): Promise<void> {
  if (joinedThreads.has(threadId)) return;
  if (mockAcpThreadId === threadId && (!mockAcpPilot || !(await verifyMockAcpThread(token, mockAcpPilot)))) return;
  try {
    // maxRetries:0 — the /thread-members route is tightly rate-limited; a workspace
    // with dozens of threads will 429 some joins. Retrying amplifies the storm
    // (4x per join) and floods the logs. A 429 is NOT an error here: the 120s
    // reconcile retries it once the bucket clears. Only log the unexpected.
    await discordApi(token, "PUT", `/channels/${threadId}/thread-members/@me`, undefined, {
      maxRetries: 0,
    });
    joinedThreads.add(threadId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("429")) console.error(`[Discord] Failed to self-join thread ${threadId}: ${msg}`);
  }
}

/**
 * Periodic reconcile: enumerate each guild's active threads and join any watched
 * thread not yet subscribed on this connection. Catches threads created by ANY
 * path — including a lane bulk-creating session→thread migrations via the Discord
 * REST API directly, which never go through brokerCreateThread and never surface
 * a THREAD_CREATE the bot can see. Without this they stay deaf until reconnect.
 */
async function reconcileGuildThreads(token: string): Promise<void> {
  const guildIds = readyGuildIds ? Array.from(readyGuildIds) : [];
  if (guildIds.length === 0) return;
  const cfg = getSettings().discord;
  const isWatched = (parentId?: string): boolean =>
    !!parentId &&
    (cfg.listenChannels.includes(parentId) || Boolean(cfg.channelDirectories?.[parentId]));
  let joined = 0;
  for (const guildId of guildIds) {
    let threads: Array<{ id: string; parent_id?: string; name?: string }> = [];
    try {
      const res = await discordApi<{ threads?: Array<{ id: string; parent_id?: string; name?: string }> }>(
        token,
        "GET",
        `/guilds/${guildId}/threads/active`,
      );
      threads = res.threads ?? [];
    } catch (err) {
      console.error(`[Discord] thread reconcile: list active threads failed for guild ${guildId}: ${err}`);
      // A global 429 already tripped the discordApi breaker; the next reconcile cycle
      // fast-fails on its own. Per-guild errors just skip to the next guild.
      continue;
    }
    for (const t of threads) {
      if (joinedThreads.has(t.id) || !t.parent_id || !isWatched(t.parent_id)) continue;
      trackKnownThread(t.id, t.parent_id, t.name);
      // Pace the join PUTs (same per-route 429 risk as rejoinThreads).
      if (joined > 0) await new Promise((r) => setTimeout(r, 200));
      await joinThreadForGateway(token, t.id);
      if (joinedThreads.has(t.id)) joined++;
    }
  }
  if (joined > 0) console.log(`[Discord] thread reconcile: subscribed ${joined} new watched thread(s)`);
}

// --- Thread rejoin helper ---
async function rejoinThreads(token: string): Promise<void> {
  // Union of persisted (metered sessionManager) threads + in-memory knownThreads.
  // CRITICAL: broker-created threads live ONLY in knownThreads (not sessions.json),
  // so a resume that rejoined only the persisted set would silently stop the bot
  // receiving their MESSAGE_CREATE events — the "no response in a new thread" bug.
  const persisted = await listThreadSessions();
  const cfg = getSettings().discord;
  const isWatched = (parentId?: string): boolean =>
    !!parentId &&
    (cfg.listenChannels.includes(parentId) || Boolean(cfg.channelDirectories?.[parentId]));
  const ids = new Set<string>();
  // Persisted sessions represent real conversations — always rejoin regardless of
  // whether the parent is still configured as a watched channel.
  for (const ts of persisted) ids.add(ts.threadId);
  // knownThreads is populated from GUILD_CREATE for ALL active threads with no
  // watched-parent filter (#25). Only add threads whose parent is watched so we
  // don't self-join (and subscribe to MESSAGE_CREATE for) dozens of unrelated
  // threads. The periodic reconcile (reconcileGuildThreads) already does this
  // filtering correctly; rejoinThreads must match it.
  for (const [id, info] of knownThreads.entries()) {
    if (isWatched(info.parentId)) ids.add(id);
  }
  let n = 0;
  let first = true;
  for (const threadId of ids) {
    if (joinedThreads.has(threadId)) continue;
    // Pace the burst so the whole rejoin stays under Discord's tight per-route
    // bucket; joinThreadForGateway itself skips (no retry, no log) on a 429, and
    // the 120s reconcile mops up any that still fail. ~5/s.
    if (!first) await new Promise((r) => setTimeout(r, 200));
    first = false;
    await joinThreadForGateway(token, threadId);
    if (!joinedThreads.has(threadId)) continue; // 429'd — reconcile retries later
    n++;
    if (!knownThreads.has(threadId)) {
      try {
        const ch = await discordApi<{ parent_id?: string; name?: string }>(
          token,
          "GET",
          `/channels/${threadId}`,
          undefined,
          { maxRetries: 0 },
        );
        if (ch.parent_id) trackKnownThread(threadId, ch.parent_id, ch.name);
      } catch {
        /* best-effort parent backfill */
      }
    }
  }
  if (n > 0) console.log(`[Discord] Rejoined ${n} thread(s) (persisted + knownThreads)`);
}

// --- Guild trigger logic ---

/**
 * True when the message explicitly addresses some OTHER bot — a reply to another
 * bot's message, or an @-mention of one — and never us.
 *
 * The trigger rules below are independent, so a message that names one machine's
 * bot still matches `listen_channel*` on whichever machine owns the channel and
 * both answer (2026-09-12, the `cliproxy quota patrol` thread: a reply to the
 * mini's bot in a channel mapped to the Air). Naming a bot should pick one, not
 * add one — so a channel-mapping-only match stays quiet when someone else is named.
 *
 * Webhook posts are excluded: they carry `author.bot` with no lane behind them, so
 * a reply to one must still reach the channel's own lane.
 */
export function addressesAnotherBot(message: DiscordMessage, selfId: string | null): boolean {
  const ref = message.referenced_message;
  if (ref?.author?.bot && !ref.webhook_id && ref.author.id !== selfId) return true;
  return (message.mentions ?? []).some((m) => m.bot && m.id !== selfId);
}

function guildTriggerReason(message: DiscordMessage): string | null {
  // Reply to bot
  if (botUserId && message.referenced_message?.author?.id === botUserId) return "reply_to_bot";

  // Mention via mentions array
  if (botUserId && message.mentions.some((m) => m.id === botUserId)) return "mention";

  // Mention in content (fallback)
  if (botUserId && message.content.includes(`<@${botUserId}>`)) return "mention_in_content";

  // Named someone else: mapping alone must not make us pile on a second answer.
  if (addressesAnotherBot(message, botUserId)) return null;

  // Listen channel or channelDirectories-mapped channel (respond to all messages, no mention needed).
  // Use the same union as the thread-join/egress paths so a channel mapped ONLY in
  // channelDirectories is not deaf to plain messages (#15).
  const config = getSettings().discord;
  const isWatched = (chId: string): boolean =>
    config.listenChannels.includes(chId) || Boolean(config.channelDirectories?.[chId]);
  if (isWatched(message.channel_id)) return "listen_channel";

  // Thread whose parent channel is watched
  const threadInfo = knownThreads.get(message.channel_id);
  if (threadInfo && isWatched(threadInfo.parentId)) return "listen_channel_thread";

  return null;
}

// --- Attachment handling ---

/**
 * Every attachment to process for a message: its own, PLUS a forwarded message's
 * attachments (carried under `message_snapshots[0].message`, same DiscordAttachment
 * shape). Folding the forwarded ones in routes them through the same download
 * pipeline so Claude can actually see a forwarded image/file (#41).
 */
export function allInboundAttachments(message: {
  attachments: DiscordAttachment[];
  message_snapshots?: DiscordMessageSnapshot[];
}): DiscordAttachment[] {
  const forwarded = message.message_snapshots?.[0]?.message?.attachments ?? [];
  return [...message.attachments, ...forwarded];
}

/**
 * Every cwd that can hold a Discord inbox: the daemon's own, plus every mapped
 * lane dir. Downloads land in the RECEIVING lane's cwd (see
 * `downloadDiscordAttachment`), so a sweep that only looked at `process.cwd()`
 * would leave every mapped lane's media on disk forever.
 */
function attachmentCwds(): string[] {
  let mapped: string[] = [];
  try {
    mapped = Object.values(getSettings().discord.channelDirectories ?? {});
  } catch {
    // settings not loaded (unit tests) — daemon cwd only
  }
  return [...new Set([process.cwd(), ...mapped.filter((d) => d && existsSync(d))])];
}

/**
 * Delete downloaded inbound attachments older than `maxAgeMs`. Images/voice/files
 * fetched from Discord pile up in the inbox dir forever otherwise (#13). Best-
 * effort: a missing dir or a racing unlink is ignored. Returns the count removed.
 *
 * `cwd` prunes exactly one lane (tests, targeted sweeps); omitted, it sweeps the
 * daemon cwd AND every mapped lane dir.
 */
export async function pruneOldAttachments(maxAgeMs: number, cwd?: string): Promise<number> {
  const roots = cwd ? [cwd] : attachmentCwds();
  let removed = 0;
  for (const root of roots) removed += await pruneAttachmentDir(discordInboxDir(root), maxAgeMs);
  return removed;
}

async function pruneAttachmentDir(dir: string, maxAgeMs: number): Promise<number> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0; // dir not created yet
  }
  const now = Date.now();
  let removed = 0;
  for (const name of entries) {
    const p = join(dir, name);
    try {
      const st = await stat(p);
      if (st.isFile() && now - st.mtimeMs > maxAgeMs) {
        await unlink(p);
        removed++;
      }
    } catch {
      // racing unlink / permission / vanished — skip
    }
  }
  return removed;
}

function isImageAttachment(a: DiscordAttachment): boolean {
  return Boolean(a.content_type?.startsWith("image/"));
}

function isVoiceAttachment(a: DiscordAttachment): boolean {
  // IS_VOICE_MESSAGE flag
  if ((a.flags ?? 0) & (1 << 13)) return true;
  return Boolean(a.content_type?.startsWith("audio/"));
}

// Don't pull huge files into the box; Claude can't usefully read them and it
// risks filling disk. Discord's own non-Nitro upload cap is 25 MiB anyway.
const MAX_INBOUND_FILE_BYTES = 25 * 1024 * 1024;

/**
 * `targetCwd` is the RECEIVING lane's cwd, not the daemon's. A lane can only
 * open paths its own permission settings allow, and a locked-down project can
 * (and did) deny the daemon's directory outright — every image then arrived as
 * an unreadable path. Writing into the lane's own `.claude/hermes/inbox/` keeps
 * media inside the project that asked for it and never crosses a lane boundary.
 * Omitted (tests, non-routed callers) it falls back to the daemon cwd.
 */
async function downloadDiscordAttachment(
  attachment: DiscordAttachment,
  type: "image" | "voice" | "file",
  targetCwd?: string,
): Promise<string | null> {
  if (attachment.size > MAX_INBOUND_FILE_BYTES) {
    debugLog(`Attachment ${attachment.filename} too large (${attachment.size}B); skipping download`);
    return null;
  }
  const dir = discordInboxDir(targetCwd);
  await mkdir(dir, { recursive: true });

  // CDN download is on the hot inbound path (handleMessageCreate awaits it); a
  // stalled socket without a timeout would hang the whole turn (typing spins,
  // no reply ever). Bound it so a slow download degrades to a skip, not a hang.
  const response = await fetch(attachment.url, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Discord attachment download failed: ${response.status}`);

  const ext = extname(attachment.filename) || (type === "voice" ? ".ogg" : type === "image" ? ".jpg" : "");
  const filename = `${attachment.id}-${Date.now()}${ext}`;
  const localPath = join(dir, filename);

  const bytes = new Uint8Array(await response.arrayBuffer());
  await Bun.write(localPath, bytes);
  debugLog(`Attachment downloaded: ${localPath} (${bytes.length} bytes)`);
  return localPath;
}

// --- Slash command registration ---

async function registerSlashCommands(token: string): Promise<void> {
  if (!applicationId) return;

  // Discovery failures must never block boot — fall back to the hardcoded
  // baseline by passing an empty skill list.
  const skills = await discoverSkills().catch(() => [] as never[]);
  const s = getSettings();
  const commands = buildSlashCommandList(
    skills,
    getModelChoices(
      s.modelMapping,
      s.laneProviders,
      s.laneApi,
      s.acp?.opencodeModels,
      s.acp?.onlyOpencodeModels,
    ),
  );

  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await discordApi(
        token,
        "PUT",
        `/applications/${applicationId}/commands`,
        commands,
      );
      debugLog(`Slash commands registered (${commands.length} total)`);
      return;
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
    }
  }
}

// --- Interaction response helper ---

async function respondToInteraction(
  interaction: DiscordInteraction,
  data: { content: string; flags?: number; components?: unknown[] },
  type = 4, // 4=CHANNEL_MESSAGE_WITH_SOURCE, 7=UPDATE_MESSAGE
): Promise<void> {
  const res = await watchdogFetch(
    `${DISCORD_API}/interactions/${interaction.id}/${interaction.token}/callback`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type,
        data,
      }),
      // A hung callback = Discord shows a permanent "application did not respond".
      signal: AbortSignal.timeout(30_000),
    },
  );
  // Check res.ok so failed callbacks (expired 3s window, unknown interaction,
  // missing perms) surface a log instead of vanishing silently (#42).
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    console.error(`[Discord] respondToInteraction failed: ${res.status} ${body}`);
  }
}

// --- Guest access requests (see src/access-requests.ts) ---

/**
 * A message from a snowflake that is not on the allowlist just got dropped.
 * Park the identity so `hermes access approve` can find it, and DM the operator
 * ONCE per requester.
 *
 * Self-guarding: it re-checks the allowlist itself, so both drop sites can call
 * it unconditionally and an allowlisted user never lands in the pending store.
 * With an EMPTY allowlist we record nothing — that is the "not configured yet"
 * state, there is no operator to notify (the notification target is
 * `allowedUserIds[0]`), and the right fix is onboarding the owner, not queuing
 * strangers.
 *
 * Identity comes from the gateway payload only — `message.author.id`,
 * `.username`, `.global_name`. Message CONTENT is never parsed for an id: text
 * is attacker-controlled, and an id pasted into chat reaching this store would
 * make the allowlist self-service.
 *
 * WE DO NOT REPLY TO THE STRANGER BEYOND WHAT ALREADY HAPPENS, AND THAT IS
 * DELIBERATE — DO NOT "FIX" IT. A "request received" auto-reply would turn the
 * bot into an oracle confirming it exists and is listening, and into a spam
 * amplifier (one guaranteed outbound per unsolicited inbound). The pre-existing
 * flat "Unauthorized." on a verified DM is left exactly as it was; nothing new
 * is sent to the requester, on any surface.
 *
 * Best-effort throughout: a store or REST failure must not break handling of
 * the next message.
 */
async function noteDiscordAccessRequest(
  message: DiscordMessage,
  config: { token: string; allowedUserIds: string[] },
): Promise<void> {
  const userId = message.author.id;
  if (config.allowedUserIds.length === 0) return;
  if (config.allowedUserIds.includes(userId)) return;
  try {
    const displayName = message.author.global_name ?? message.author.username;
    // Channel title only when it is already in memory. A dropped message must
    // not buy a GET /channels — that is exactly the request a flood would
    // amplify, and the id is what the operator actually needs.
    const chatTitle = knownThreads.get(message.channel_id)?.name;
    const { entry, isNew } = await recordAccessRequest({
      platform: "discord",
      userId,
      ...(message.author.username ? { username: message.author.username } : {}),
      ...(displayName ? { displayName } : {}),
      chatId: message.channel_id,
      ...(chatTitle ? { chatTitle } : {}),
    });
    if (!isNew) return;

    console.error(
      `[Discord] new access request from ${entry.userId} ${describeRequester(entry)} — ` +
        "run 'hermes access list' to review",
    );

    // Same operator notion the fatal-close watchdog and the broker alert path
    // already use: the first allowlisted id. (`adminIds` exists only as a
    // parameter of the router adapter and is not wired to settings, so it is
    // not a usable owner source here.)
    const operator = config.allowedUserIds[0];
    if (!operator) return;
    await sendMessageToUser(config.token, operator, buildOwnerNotification(entry));
  } catch (err) {
    console.error(
      `[Discord] failed to record access request from ${userId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// --- Message handler ---

/**
 * Returns false only when the message was dropped as a guildless non-DM
 * (not_real_dm) — the one outcome a REST sweep must leave for a retry, since a
 * transient channel lookup failure lands there too. Every other path (handled,
 * or deliberately ignored) returns true.
 */
async function verifyMockAcpThread(token: string, pilot: NonNullable<typeof mockAcpPilot>): Promise<boolean> {
  if (!botUserId) return false;
  const endpoint = `/channels/${pilot.threadId}`;
  try {
    const channel = await discordApi<{
      id: string; type: number; guild_id: string; parent_id: string; name: string;
      thread_metadata?: { archived: boolean; locked: boolean; invitable: boolean };
    }>(token, "GET", endpoint, undefined, { maxRetries: 0 });
    const meta = channel.thread_metadata;
    if (channel.id !== pilot.threadId || channel.type !== 12 || channel.guild_id !== pilot.guildId || channel.parent_id !== pilot.parentId ||
      meta?.archived !== false || meta.locked !== false || meta.invitable !== false) return false;
    await Promise.all([botUserId, pilot.ownerId].map((id) =>
      discordApi(token, "GET", `${endpoint}/thread-members/${id}`, undefined, { maxRetries: 0 })));
    trackKnownThread(pilot.threadId, pilot.parentId, channel.name);
    return true;
  } catch {
    return false;
  }
}

async function handleMessageCreate(token: string, message: DiscordMessage): Promise<boolean> {
  const config = getSettings().discord;

  // Ignore bot messages
  if (message.author.bot) return true;

  // #62: only DEFAULT (0) and REPLY (19) messages are user content. System
  // messages — THREAD_CREATED (18) in the parent channel, THREAD_STARTER_MESSAGE
  // (21) inside a new thread — re-carry a message the channel lane is already
  // answering: on 2026-07-03 one user message spawned TWO lanes (workspace +
  // thread) that each ran the same expensive turn and both replied.
  // maybeRedirectThreadedTurn already routes the channel lane's answer into the
  // new thread; the system-message copy must not start a second turn.
  const msgType = (message as { type?: number }).type;
  if (typeof msgType === "number" && msgType !== 0 && msgType !== 19) {
    debugLog(`Skip system message type=${msgType} channel=${message.channel_id} id=${message.id}`);
    return true;
  }

  const userId = message.author.id;
  const channelId = message.channel_id;
  const isDM = !message.guild_id;
  const isGuild = !!message.guild_id;
  const content = message.content;
  if (mockAcpThreadId === channelId) {
    const pilot = mockAcpPilot;
    if (!pilot || message.guild_id !== pilot.guildId || userId !== pilot.ownerId || !config.allowedUserIds.includes(userId) ||
      !config.channelDirectories?.[pilot.parentId] || !isLaneAllowedForUser(userId, pilot.cwd, config.userLanes)) return true;
    const ipc = getBrokerIpc();
    if (!config.useBrokerSessions || !ipc || !botUserId || !message.mentions.some((mention) => mention.id === botUserId)) return false;
    const mention = [`<@${botUserId}> `, `<@!${botUserId}> `].find((prefix) => content.startsWith(prefix));
    const raw = mention && content.slice(mention.length).trim();
    if (raw !== MOCK_ACP_READ && raw !== MOCK_ACP_FAULT) return true;
    if (!(await verifyMockAcpThread(token, pilot))) return false;
    registerTriggeredChannel(channelId);
    await ipc.sendInbound(threadKey("discord", channelId), raw, {
      chat_id: channelId, message_id: message.id, user: message.author.username, user_id: userId,
      ts: new Date().toISOString(), thread_id: channelId, cwd: pilot.cwd, source: "discord", raw,
    });
    return true;
  }

  // Group DMs (channel type 3) must be silently ignored: the bot is not DM-only
  // with the user, 'Unauthorized.' in a group chat is a bad UX leak, and the
  // metered path would reply into a multi-human channel (#31). We can't know the
  // channel type from the gateway MESSAGE_CREATE payload alone (no type field),
  // but we can detect *all* group DMs as follows: a message has no guild_id AND
  // is not yet a verifiedDM. When that's the case AND the message has no @bot
  // mention we should defer silently. However, the simplest safe approach is to
  // check rejectedDMs (populated by verifyDmChannel for type-3 channels) or to
  // check message.type: Discord sets message.type=0 for normal messages in all
  // channel types, so we can't use that. Instead, use a proactive type check:
  // treat a guildless message as a *potential* group DM if the channel is NOT
  // already in knownDMs — verify first; if type-3 or non-allowlisted, skip.
  // For already-knownDM channels this adds zero overhead (Set.has is O(1)).
  if (isDM && !knownDMs.has(channelId)) {
    // Quick type-check before we do anything visible (send typing / "Unauthorized.").
    // verifyDmChannel will populate rejectedDMs on type-3/non-allowlisted results.
    const isRealDM = await verifyDmChannel(config.token, channelId, config.allowedUserIds);
    if (!isRealDM) {
      debugLog(`Skip guildless message channel=${channelId} from=${userId} reason=not_real_dm (group DM or non-allowlisted)`);
      // THIS is where a stranger's DM actually dies — not the allowlist check
      // further down. verifyDmChannel resolves the channel's recipients and
      // fails closed when none of them is allowlisted, so an outsider DMing the
      // bot returns here and never reaches line ~2030. Recording only at the
      // later check would therefore have captured guild messages and nothing
      // else, which is precisely the onboarding case that hurts.
      // noteDiscordAccessRequest re-checks the allowlist, so the group-DM
      // (type 3) arm of this same branch cannot record an allowed user.
      await noteDiscordAccessRequest(message, config);
      return false;
    }
    // It IS a real DM — fall through to the normal DM processing path below.
  }

  // Recover lost thread from sessions.json (fallback for knownThreads volatility)
  if (isGuild && !knownThreads.has(channelId)) {
    const persisted = await peekThreadSession("discord", channelId);
    if (persisted) {
      try {
        const ch = await discordApi<{ parent_id?: string; name?: string }>(config.token, "GET", `/channels/${channelId}`);
        if (ch.parent_id) {
          trackKnownThread(channelId, ch.parent_id, ch.name);
          debugLog(`Thread recovered from sessions.json: ${channelId} (parent: ${ch.parent_id})`);
        }
      } catch (err) {
        debugLog(`Thread recovery failed for ${channelId}: ${err}`);
      }
    }
  }

  // Guild trigger check
  const triggerReason = isGuild ? guildTriggerReason(message) : "direct_message";
  if (isGuild && !triggerReason) {
    const threadInfo = knownThreads.get(channelId);
    debugLog(`DIAG SKIP channel=${channelId} guild=${message.guild_id} inKnown=${knownThreads.has(channelId)} threadInfo=${JSON.stringify(threadInfo)} knownSize=${knownThreads.size} listenCh=${JSON.stringify(config.listenChannels)} text="${content.slice(0, 40)}"`);
    return true;
  }
  debugLog(
    `Handle message channel=${channelId} from=${userId} reason=${triggerReason} text="${content.slice(0, 80)}"`,
  );

  // Authorization check (fail-closed — empty allowlist rejects everyone).
  if (config.allowedUserIds.length === 0) {
    if (isDM) {
      await sendMessage(config.token, channelId, "Unauthorized: no allowlist configured.");
    } else {
      debugLog(`Skip guild message channel=${channelId} reason=no_allowlist_configured`);
    }
    return true;
  }
  if (!config.allowedUserIds.includes(userId)) {
    if (isDM) {
      await sendMessage(config.token, channelId, "Unauthorized.");
    } else {
      debugLog(`Skip guild message channel=${channelId} from=${userId} reason=unauthorized_user`);
    }
    // The guild path: a stranger who @-mentioned the bot in a channel it
    // watches. (A stranger's DM was already caught at the verifyDmChannel gate
    // above; the upsert makes a double-record harmless either way.)
    await noteDiscordAccessRequest(message, config);
    return true;
  }

  // A reply to this bot in a channel this machine does not own: point at the
  // thread instead of spawning a context-free lane in the daemon cwd. A thread
  // whose parent we have not seen is resolved first, so a thread under one of
  // OUR channels is never turned away. After the allowlist check on purpose —
  // a stranger gets nothing, not a hint.
  if (isGuild && triggerReason === "reply_to_bot") {
    if (!knownThreads.has(channelId)) {
      try {
        const ch = await discordApi<{ parent_id?: string; name?: string; type?: number }>(
          config.token,
          "GET",
          `/channels/${channelId}`,
        );
        // Thread types 10/11/12 only — a category's parent_id is not a thread parent.
        if (ch.parent_id && (ch.type === 10 || ch.type === 11 || ch.type === 12)) {
          trackKnownThread(channelId, ch.parent_id, ch.name);
        }
      } catch (err) {
        debugLog(`Parent lookup failed for ${channelId}: ${err}`);
      }
    }
    const lookupId = knownThreads.get(channelId)?.parentId ?? channelId;
    if (deflectsReplyToBot(triggerReason, message.guild_id, lookupId, config)) {
      const host = hostname().replace(/\.local$/i, "");
      await sendMessage(config.token, channelId, COMMAND_NOTICES.replyNotMine(host));
      debugLog(`Deflected reply_to_bot channel=${channelId} lookup=${lookupId}: not mapped on ${host}`);
      return true;
    }
  }

  // Per-user lane ACL (src/user-lanes.ts) — the Discord twin of the Telegram
  // gate. Narrows an already-allowlisted user to specific project cwds; absent
  // entry = unchanged. Gated on the RESOLVED channel cwd, and resolved here
  // rather than reusing `laneCwd` further down because that is computed after
  // the attachment work — an out-of-scope user must be turned away BEFORE
  // anything downloads into a lane they cannot reach.
  const { allowed: laneAllowed, cwd: aclCwd } = discordLaneAcl(channelId, userId, config.userLanes);
  if (!laneAllowed) {
    // A DM gets the same flat "Unauthorized." as above, on purpose: a distinct
    // message would tell a scoped user which lanes exist to probe for.
    if (isDM) {
      await sendMessage(config.token, channelId, "Unauthorized.");
    } else {
      debugLog(`Skip guild message channel=${channelId} reason=lane_scope from=${userId}`);
    }
    console.error(`[Discord] dropped message: ${laneDenialReason(userId, aclCwd)}`);
    return true;
  }

  // Authorized inbound DM — pre-warm the verified-DM cache so broker egress
  // (brokerReply/brokerProgress) can pass its allowlist gate without paying the
  // channel lookup on the reply path; DM channel ids never appear in
  // channelDirectories or listenChannels. Verification (not a blind insert):
  // `!guild_id` is also true for group DMs (type 3), which must stay barred.
  if (isDM) void verifyDmChannel(config.token, channelId, config.allowedUserIds);

  // Authorized guild message that triggered the bot (mention / listen channel /
  // thread): record the channel as a valid broker egress target. Without this, a
  // mention in a channel that isn't in channelDirectories/listenChannels spawns a
  // lane but its reply is rejected by assertBrokerEgressAllowed ("not allowlisted")
  // — the user gets total silence. A lane can only reply where the allowlisted
  // user actually engaged it, so this stays safe against the exfiltration vector.
  if (isGuild) registerTriggeredChannel(channelId);

  // Detect attachments — image / voice get special handling (vision /
  // transcribe); everything else is a generic file we download + hand Claude the
  // path. A forward / poll / sticker carries no `content` but is still a real
  // inbound, so each keeps the message alive past the empty-content guard.
  // Forwarded messages carry their attachments under message_snapshots[0].message;
  // fold them in so a forwarded image/voice/file flows through the SAME download
  // pipeline as a direct one — otherwise Claude only sees the filename (#41).
  const allAttachments = allInboundAttachments(message);
  const imageAttachments = allAttachments.filter(isImageAttachment);
  const voiceAttachments = allAttachments.filter(isVoiceAttachment);
  const fileAttachments = allAttachments.filter(
    (a) => !isImageAttachment(a) && !isVoiceAttachment(a),
  );
  const hasImage = imageAttachments.length > 0;
  const hasVoice = voiceAttachments.length > 0;
  const hasFile = fileAttachments.length > 0;
  const isForward =
    message.message_reference?.type === 1 || (message.message_snapshots?.length ?? 0) > 0;
  const hasPoll = Boolean(message.poll);
  const hasSticker = (message.sticker_items?.length ?? 0) > 0;

  if (
    !content.trim() &&
    !hasImage &&
    !hasVoice &&
    !hasFile &&
    !isForward &&
    !hasPoll &&
    !hasSticker
  ) {
    return true;
  }

  // Strip bot mention from content for cleaner prompt
  let cleanContent = content;
  if (botUserId) {
    cleanContent = cleanContent.replace(new RegExp(`<@!?${botUserId}>`, "g"), "").trim();
  }

  const label = message.author.username;
  const mediaParts = [
    hasImage ? "image" : "",
    hasVoice ? "voice" : "",
    hasFile ? "file" : "",
    isForward ? "forward" : "",
    hasPoll ? "poll" : "",
    hasSticker ? "sticker" : "",
  ].filter(Boolean);
  const mediaSuffix = mediaParts.length > 0 ? ` [${mediaParts.join("+")}]` : "";
  console.log(
    `[${new Date().toLocaleTimeString()}] Discord ${label}${mediaSuffix}: "${cleanContent.slice(0, 60)}${cleanContent.length > 60 ? "..." : ""}"`,
  );

  // Typing indicator loop (Discord typing lasts 10s, fire every 8s)
  const typingInterval = setInterval(() => sendTyping(config.token, channelId), 8000);

  // Resolved ONCE and reused for both the attachment downloads and the run, so
  // the media provably lands in the same lane that is about to be asked to read
  // it (two independent resolutions could drift — the #87 lesson). Since the
  // lane ACL above already had to resolve it, reuse that value rather than
  // resolving a second time: the ACL must be checked against the very cwd the
  // run uses, or a hot-reload landing between the two would let a message in
  // against one cwd and then execute it in another.
  const laneCwd = aclCwd;

  try {
    await sendTyping(config.token, channelId);

    // Multiple images: ALL are downloaded and handed to Claude as separate prompt
    // lines (#35). Previously only imageAttachments[0] was processed; extras were
    // silently dropped with no unsupportedNotes entry.
    const imagePaths: string[] = [];
    // Multiple voice clips: first is transcribed; any beyond the first get an
    // unsupportedNotes entry so Claude can tell the user (#35).
    let voiceTranscript: string | null = null;
    const filePaths: string[] = [];
    // Things we saw but can't fully process — surfaced to Claude so it can tell
    // the user instead of silently dropping (no "why did nothing happen?").
    const unsupportedNotes: string[] = [];

    if (hasFile) {
      for (const att of fileAttachments) {
        try {
          const p = await downloadDiscordAttachment(att, "file", laneCwd);
          if (p) filePaths.push(p);
          else
            unsupportedNotes.push(
              `a file "${att.filename}" (${Math.round(att.size / 1024)}KB) too large to download (>25MB)`,
            );
        } catch (err) {
          unsupportedNotes.push(`a file "${att.filename}" that failed to download`);
          console.error(
            `[Discord] Failed to download file ${att.filename} for ${label}: ${err instanceof Error ? err.message : err}`,
          );
        }
      }
    }

    if (hasImage) {
      // Download ALL image attachments so Claude can inspect each one (#35).
      for (const att of imageAttachments) {
        try {
          const p = await downloadDiscordAttachment(att, "image", laneCwd);
          if (p) imagePaths.push(p);
        } catch (err) {
          console.error(`[Discord] Failed to download image ${att.filename} for ${label}: ${err instanceof Error ? err.message : err}`);
        }
      }
    }

    if (hasVoice) {
      // Transcribe the first voice clip; note any extras so the user isn't left
      // wondering why nothing happened for the second/third clip (#35).
      try {
        const voicePath = await downloadDiscordAttachment(voiceAttachments[0], "voice", laneCwd);
        if (voicePath) {
          debugLog(`Voice file saved: path=${voicePath}`);
          try {
            voiceTranscript = await transcribeAudioToText(voicePath, {
              debug: discordDebug,
              log: (msg) => debugLog(msg),
            });
          } catch (err) {
            console.error(`[Discord] Failed to transcribe voice for ${label}: ${err instanceof Error ? err.message : err}`);
          }
        }
      } catch (err) {
        console.error(`[Discord] Failed to download voice for ${label}: ${err instanceof Error ? err.message : err}`);
      }
      // Note any additional voice clips beyond the first.
      for (let vi = 1; vi < voiceAttachments.length; vi++) {
        unsupportedNotes.push(`an additional voice clip "${voiceAttachments[vi].filename}" (only the first clip was transcribed)`);
      }
    }

    // --- Thread management: pattern-based intent classification ---
    // DISABLED by user (tszkan): keyword classifier (spawn/hire/deploy/開/派...)
    // false-fires on normal sentences and splits them into garbage thread names.
    // Flip ENABLE_THREAD_INTENT back to true to restore the feature.
    const ENABLE_THREAD_INTENT = false;
    if (ENABLE_THREAD_INTENT && isGuild && cleanContent.length < 200) {
      const intent = classifyThreadIntent(cleanContent);
      if (intent && intent.action === "hire" && intent.names.length > 0) {
        const results: string[] = [];
        for (const threadName of intent.names) {
          try {
            const thread = await discordApi<{ id: string; name: string }>(
              config.token,
              "POST",
              `/channels/${channelId}/threads`,
              {
                name: threadName,
                type: 11, // PUBLIC_THREAD
                auto_archive_duration: 4320, // 3 days
              },
            );
            trackKnownThread(thread.id, channelId, thread.name ?? threadName);
            // Don't pre-create session — let Claude CLI create it on first message
            // The real UUID will be captured and saved by runner.ts
            await sendMessage(config.token, thread.id, `🧵 Thread **${threadName}** created with independent session. Start chatting!`);
            results.push(`✅ **${threadName}** → <#${thread.id}>`);
            console.log(`[Discord] Thread created: ${thread.id} name="${threadName}" parent=${channelId} knownSize=${knownThreads.size}`);
          } catch (err) {
            results.push(`❌ **${threadName}** — ${err instanceof Error ? err.message : err}`);
          }
        }
        await sendMessage(config.token, channelId, results.join("\n"));
        return true;
      }

      if (intent && intent.action === "fire" && intent.names.length > 0) {
        const results: string[] = [];
        for (const targetName of intent.names) {
          const targetLower = targetName.toLowerCase();
          let foundId: string | null = null;
          for (const [tid, info] of knownThreads.entries()) {
            if (info.parentId === channelId) {
              try {
                const ch = await discordApi<{ id: string; name: string }>(config.token, "GET", `/channels/${tid}`);
                if (ch.name.toLowerCase() === targetLower) {
                  foundId = tid;
                  break;
                }
              } catch { /* thread might be gone */ }
            }
          }
          if (foundId) {
            try {
              await removeThreadSession("discord", foundId);
              await discordApi(config.token, "DELETE", `/channels/${foundId}`);
              knownThreads.delete(foundId);
              results.push(`🗑️ **${targetName}** — deleted`);
            } catch (err) {
              results.push(`❌ **${targetName}** — ${err instanceof Error ? err.message : err}`);
            }
          } else {
            results.push(`❌ **${targetName}** — not found`);
          }
        }
        await sendMessage(config.token, channelId, results.join("\n"));
        return true;
      }
    }

    // Skill routing: detect slash commands and resolve to SKILL.md prompts
    const command = cleanContent.startsWith("/") ? cleanContent.trim().split(/\s+/, 1)[0].toLowerCase() : null;
    let skillContext: string | null = null;
    if (command) {
      try {
        skillContext = await resolveSkillPrompt(command);
        if (skillContext) {
          debugLog(`Skill resolved for ${command}: ${skillContext.length} chars`);
        }
      } catch (err) {
        debugLog(`Skill resolution failed for ${command}: ${err instanceof Error ? err.message : err}`);
      }
    }

    // Build prompt (same pattern as Telegram)
    const promptParts = [`[Discord from ${label}]`];
    // Threads-as-tasks (B): a thread's TITLE is its lane's task goal — stamp it
    // on every thread inbound (before `Message:`) so the lane self-knows what
    // this thread is for, and a THREAD_UPDATE rename refreshes it. Main-channel
    // messages get no line (threadTaskFrameLine is null for non-threads).
    const taskLine = threadTaskFrameLine(channelId);
    if (taskLine) promptParts.push(taskLine);
    // If this message is a native reply to ANOTHER message, surface what it
    // replied to PROMINENTLY and as a directive — not a quiet parenthetical. A
    // resumed lane carries its whole transcript's momentum, which otherwise
    // overrides a buried "(in reply to…)" hint: the user quote-replies an old
    // message and the lane answers the wrong (most-recent) topic instead.
    const ref = message.referenced_message;
    if (ref && (ref.content ?? "").trim()) {
      const refAuthor = ref.author?.username ?? "someone";
      promptParts.push(
        `↪ IMPORTANT: this is a native Discord REPLY to an earlier message from ${refAuthor}:\n` +
          `   «${ref.content.trim().slice(0, 1500)}»\n` +
          `   The user's message below responds to THAT specific message — answer in that context, ` +
          `NOT whatever the conversation was most recently about.`,
      );
    }
    if (skillContext) {
      const args = cleanContent.trim().slice(command!.length).trim();
      promptParts.push(`<command-name>${command}</command-name>`);
      promptParts.push(skillContext);
      if (args) promptParts.push(`User arguments: ${args}`);
    } else if (cleanContent.trim()) {
      promptParts.push(`Message: ${cleanContent}`);
    }
    if (imagePaths.length > 0) {
      for (const ip of imagePaths) promptParts.push(`Image path: ${ip}`);
      promptParts.push(
        imagePaths.length === 1
          ? "The user attached an image. Inspect this image file directly before answering."
          : `The user attached ${imagePaths.length} images. Inspect each image file above before answering.`,
      );
    } else if (hasImage) {
      promptParts.push("The user attached an image, but downloading it failed. Respond and ask them to resend.");
    }
    if (voiceTranscript) {
      promptParts.push(`Voice transcript: ${voiceTranscript}`);
      promptParts.push("The user attached voice audio. Use the transcript as their spoken message.");
    } else if (hasVoice) {
      promptParts.push(
        "The user attached voice audio, but it could not be transcribed. Respond and ask them to resend a clearer clip.",
      );
    }
    if (filePaths.length > 0) {
      for (const fp of filePaths) promptParts.push(`Attached file path: ${fp}`);
      promptParts.push(
        "The user attached the file(s) above (saved locally). Read them if relevant before answering.",
      );
    }
    if (isForward) {
      const snap = message.message_snapshots?.[0]?.message;
      const fwd: string[] = [];
      if (snap?.content?.trim()) fwd.push(snap.content.trim());
      if (snap?.poll?.question?.text) fwd.push(`[forwarded poll: ${snap.poll.question.text}]`);
      // Forwarded attachments are downloaded + handed to Claude via the image/file
      // path lines above (#41), so we don't re-list them by name here.
      const hasForwardedAttachments = (snap?.attachments?.length ?? 0) > 0;
      promptParts.push(
        fwd.length > 0
          ? `Forwarded message:\n${fwd.join("\n")}`
          : hasForwardedAttachments
            ? "The user forwarded a message whose attachment(s) are provided above."
            : "The user forwarded a message, but Hermes couldn't read its contents — tell them you see a forward but can't read it.",
      );
    }
    if (hasPoll) {
      const q = message.poll?.question?.text ?? "(no question text)";
      const opts = (message.poll?.answers ?? [])
        .map((a) => a.poll_media?.text)
        .filter((t): t is string => Boolean(t))
        .join(" | ");
      promptParts.push(
        `The user sent a POLL — question: "${q}"; options: ${opts || "(none)"}. ` +
          "You can see the question and options but NOT live vote counts. Acknowledge it and, if relevant, " +
          "tell the user you can't tally poll votes yet.",
      );
    }
    if (hasSticker) {
      const names = (message.sticker_items ?? []).map((s) => s.name).join(", ");
      promptParts.push(
        `The user sent sticker(s): ${names}. You see the sticker name(s) but not the image — respond to the intent.`,
      );
    }
    for (const note of unsupportedNotes) {
      promptParts.push(
        `NOTE: the user's message included ${note}. Tell the user you received it but can't process that part yet, so they're not left wondering why nothing happened.`,
      );
    }

    const prefixedPrompt = promptParts.join("\n");
    // Use thread-specific session if message is in a known thread
    const threadId = knownThreads.has(channelId) ? channelId : undefined;
    // Non-thread guild message → a workspace lane answers it in this channel.
    // Remember which message that lane is mid-answering, so if it spawns a thread
    // (Discord: thread id === root message id) we can redirect the lane's egress
    // into the thread instead of the channel. Cleared on this turn's final reply.
    if (threadId === undefined && isGuild) {
      noteChannelTurn(channelId, message.id);
    }
    const statusSink = createDiscordStatusSink({
      transport: discordStatusTransport(config.token),
      channelId,
    });
    const result = await runUserMessage("discord", prefixedPrompt, threadId, statusSink, "discord", laneCwd, {
      channelId,
      messageId: message.id,
      userId,
      user: message.author.username,
      // #69: the bare text (no decoration) — what the prompt-relay may type.
      rawText: cleanContent.trim() || undefined,
      discordAuthenticated: true,
      replyReferenceId: authenticatedReplyReference(message, botUserId),
    });

    if (result.exitCode !== 0) {
      await sendMessage(config.token, channelId, `Error (exit ${result.exitCode}): ${result.stderr || result.stdout || "Unknown error"}`);
    } else if (result.stdout === "" && config.useBrokerSessions) {
      // Broker lane ack-only sentinel: egress already happened via
      // shim->broker->brokerReply. Sending here would double-deliver. The flag
      // guard keeps this from swallowing a genuinely empty metered response.
    } else {
      const visibleText = extractSessionAndResultFromText(result.stdout || "").result ?? result.stdout ?? "";
      const { cleanedText, reactionEmoji } = extractReactionDirective(visibleText);
      if (reactionEmoji) {
        await sendReaction(config.token, channelId, message.id, reactionEmoji).catch((err) => {
          console.error(`[Discord] Failed to send reaction for ${label}: ${err instanceof Error ? err.message : err}`);
        });
      }
      await sendMessage(config.token, channelId, cleanedText || "(empty response)");
    }
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error(`[Discord] Error for ${label}: ${errMsg}`);
    await sendMessage(config.token, channelId, `Error: ${errMsg}`);
  } finally {
    clearInterval(typingInterval);
  }
  return true;
}

// --- Interaction handler (slash commands + button acks) ---

/**
 * Operator-facing slash-command replies. Lifted out of the (unexported)
 * interaction handler so tests can pin the wording. House style matches the
 * broker's in-channel notices in src/broker/sessions.ts: emoji + Cantonese,
 * then " / " and a short English tail.
 */
export const COMMAND_NOTICES = {
  foreignChannel: (host: string) =>
    `🙅 呢個 channel 唔屬 **${host}** 呢部機,揀返另一隻 bot 個 command / this channel isn't mapped on ${host} — use the other daemon's copy of the command`,
  replyNotMine: (host: string) =>
    `🙅 呢個 channel 唔係 **${host}** 呢部機負責，我唔喺度答 —— 要問就喺度直接講，唔好 reply 我條 message / this channel isn't mapped on ${host}, so I won't answer here — say it directly instead of replying to me`,
  resetBroker: "🔄 條 lane reset 咗,下一個 turn 開新對話 / broker lane reset (fresh conversation next turn)",
  resetGlobal: "🔄 成個 session reset 咗,下一條 message 由頭開始 / global session reset",
  recycleNoLane: (sessionKey: string) =>
    `♻️ 呢個 channel 冇 active lane (session key \`${sessionKey.slice(0, 12)}\`) / no active lane`,
  recycled: "♻️ 條 lane recycle 咗,breaker 清咗,開緊新 session / lane recycled (breaker cleared)",
  recycleNonBroker: "ℹ️ /recycle 淨係喺 broker mode 先有用 (useBrokerSessions=true) / broker mode only",
  compacting: "⏳ Compacting 緊個 session… / compacting",
  /** `/model` / `/effort` 分開列設定值同 supervisor 記錄嘅 spawn backend。 */
  laneTierReport: (
    cwd: string,
    model: string,
    effort: string,
    backend?: string,
    lane?: Pick<SessionEntry, "state" | "launchModel" | "launchProvider" | "fallbackPlan"> | null,
    configuredProvider?: string,
  ) => {
    const active = lane?.state === "live"
      ? presentLaunchedModel(lane.launchModel, lane.fallbackPlan, lane.launchProvider)
      : undefined;
    const activeProvider = lane?.state === "live" && lane.launchProvider
      ? `${lane.launchProvider} (last spawn)`
      : `unavailable${lane ? ` (${lane.state})` : " (no active lane)"}`;
    return [
      `🎛️ 呢個 channel 條 lane \`${cwd}\` / this channel's lane`,
      `• model: ${model}`,
      ...(configuredProvider ? [`• configured provider: ${configuredProvider} (next lane spawn)`] : []),
      ...(backend ? [`• configured backend: ${modelDisplayName(backend)} (next lane spawn)`] : []),
      ...(lane !== undefined && (configuredProvider || lane?.launchProvider) ? [`• active provider: ${activeProvider}`] : []),
      ...(lane !== undefined ? [
        `• active backend: ${active ? `${active.name} (last spawn)` : `unavailable${lane ? ` (${lane.state})` : " (no active lane)"}`}`,
      ] : []),
      ...(lane?.fallbackPlan?.fallbackModel?.length ? ["CC 內部 fallback 未追蹤 / CC-internal fallback not tracked"] : []),
      `• effort: ${effort}`,
      "用 `/model` / `/effort` 改,改完自動 recycle / set with /model or /effort (auto-recycles)",
    ].join("\n");
  },
  laneTierSet: (field: string, value: string, recycled: boolean, backend?: string) => {
    const label = backend && backend !== value ? `${value} → ${modelDisplayName(backend)}` : value;
    return recycled
      ? `🎛️ ${field} 改咗做 **${label}**,條 lane recycle 緊 / ${field} set to ${label} — lane recycling`
      : `🎛️ ${field} 改咗做 **${label}**,下次開 lane 生效 / ${field} set to ${label} — applies on next lane spawn`;
  },
  laneTierCleared: (field: string, fallback: string, recycled: boolean) =>
    recycled
      ? `🎛️ ${field} override 清咗,跌返落 ${fallback},條 lane recycle 緊 / ${field} override cleared → ${fallback} — lane recycling`
      : `🎛️ ${field} override 清咗,跌返落 ${fallback} / ${field} override cleared → ${fallback}`,
  laneTierBadValue: (field: string, value: string) =>
    `⚠️ \`${value}\` 唔係合法嘅 ${field} / not a valid ${field} value`,
  laneTierWriteFailed: (field: string, reason: string) =>
    `⚠️ 寫唔到 ${field} override (${reason}),乜都冇改 / failed to persist the ${field} override — nothing changed`,
} as const;

/** Render one tier field for `laneTierReport`, naming where the value came from. */
function describeLaneTier(override: string | undefined, global: string | undefined): string {
  if (override) return `\`${override}\` (channel override)`;
  if (global) return `\`${global}\` (daemon default)`;
  return "_claude default_";
}

export function describeLaneModelRoute(
  value: string,
  settings: Pick<Settings, "laneApi" | "laneProviders" | "modelMapping"> & { acp?: Settings["acp"] },
): { provider?: string; backend: string } {
  try {
    const presentation = presentConfiguredModel(value, settings.modelMapping, settings);
    return { provider: presentation.provider, backend: presentation.name };
  } catch {
    return { backend: "unavailable (invalid route)" };
  }
}

export function formatBrokerLaneStatus(
  lane: Pick<SessionEntry, "sessionKey" | "state" | "lastPongAt" | "failures" | "requestedModel" | "launchModel" | "requestedProvider" | "launchProvider" | "fallbackPlan">,
  now = Date.now(),
): string {
  const age = Math.round((now - lane.lastPongAt) / 1000);
  const backend = presentLaunchedModel(lane.launchModel, lane.fallbackPlan, lane.launchProvider);
  const model = backend ? `; model: ${lane.requestedModel || "default"} → ${backend.name}` : "";
  const configuredProvider = lane.requestedProvider ? `; configured provider: ${lane.requestedProvider}` : "";
  const activeProvider = lane.launchProvider
    ? `; active provider: ${lane.state === "live" ? lane.launchProvider : `unavailable (${lane.state})`}`
    : "";
  return `  \`${lane.sessionKey.slice(0, 20)}\` → **${lane.state}** (pong ${age}s ago, failures: ${lane.failures}${configuredProvider}${activeProvider}${model})`;
}

async function handleInteractionCreate(token: string, interaction: DiscordInteraction): Promise<void> {
  if (mockAcpThreadId && interaction.channel_id === mockAcpThreadId) {
    const actor = interaction.member?.user?.id ?? interaction.user?.id;
    if (mockAcpPilot?.ownerId === actor && actor) {
      await respondToInteraction(interaction, { content: "Use the mock ACP test prompts in this thread.", flags: 64 });
    }
    return;
  }
  const config = getSettings().discord;
  const actorId = interaction.member?.user?.id ?? interaction.user?.id;

  // Fail-closed: empty allowlist rejects every slash-command interaction.
  if (config.allowedUserIds.length === 0 || !actorId || !config.allowedUserIds.includes(actorId)) {
    await respondToInteraction(interaction, { content: "Unauthorized.", flags: 64 });
    return;
  }

  // Per-user lane ACL — every slash command below ACTS ON a lane (/reset wipes
  // its transcript, /recycle restarts it, /peek dumps its tmux pane), so gating
  // only ordinary messages would leave the ACL trivially bypassable. Same
  // resolution the handlers use, so the check and the action agree on the lane.
  // Interactions outside a channel fall back to the daemon cwd, exactly as the
  // handlers do.
  const { allowed: actionAllowed, cwd: actionCwd } = discordLaneAcl(
    interaction.channel_id,
    actorId,
    config.userLanes,
  );
  if (!actionAllowed) {
    await respondToInteraction(interaction, { content: "Unauthorized.", flags: 64 });
    console.error(`[Discord] dropped interaction: ${laneDenialReason(actorId, actionCwd)}`);
    return;
  }

  // Slash-command routing across two daemons: refuse a channel this machine
  // does not own instead of falling back to its own lane (see
  // daemonOwnsGuildChannel). Ephemeral, so a mis-pick costs one private line.
  const interactionLookupId = interaction.channel_id
    ? (knownThreads.get(interaction.channel_id)?.parentId ?? interaction.channel_id)
    : undefined;
  if (!daemonOwnsGuildChannel(interaction.guild_id, interactionLookupId, config.channelDirectories)) {
    const host = hostname().replace(/\.local$/i, "");
    await respondToInteraction(interaction, { content: COMMAND_NOTICES.foreignChannel(host), flags: 64 });
    debugLog(`Interaction declined: channel ${interactionLookupId} not mapped on ${host}`);
    return;
  }

  // Slash commands (type 2)
  if (interaction.type === 2 && interaction.data?.name) {
    if (interaction.data.name === "start") {
      await respondToInteraction(interaction, {
        content: "Hello! Send me a message and I'll respond using Claude.\nUse `/reset` to start a fresh session.",
      });
      return;
    }

    if (interaction.data.name === "reset") {
      const resetCwd = interaction.channel_id ? resolveChannelCwd(interaction.channel_id) : process.cwd();
      // Broker mode: reset the lane transcript so the next turn starts a clean
      // conversation. Also reset the metered session store in case both paths
      // have accumulated state.
      if (brokerSupervisor && config.useBrokerSessions) {
        const channelId = interaction.channel_id;
        const sessionKey = channelId && knownThreads.has(channelId)
          ? threadKey("discord", channelId)
          : workspaceKey(resetCwd);
        await brokerSupervisor.resetLane(sessionKey);
        await respondToInteraction(interaction, {
          content: COMMAND_NOTICES.resetBroker,
        });
      } else {
        await resetSession(resetCwd);
        await respondToInteraction(interaction, {
          content: COMMAND_NOTICES.resetGlobal,
        });
      }
      return;
    }

    if (interaction.data.name === "recycle") {
      // Manual recycle: clear the circuit breaker and respawn the lane. Only
      // meaningful in broker mode; no-op on the metered path with a note.
      if (brokerSupervisor && config.useBrokerSessions) {
        const channelId = interaction.channel_id;
        const recycleCwd = channelId ? resolveChannelCwd(channelId) : process.cwd();
        const sessionKey = channelId && knownThreads.has(channelId)
          ? threadKey("discord", channelId)
          : workspaceKey(recycleCwd);
        const entry = brokerSupervisor.get(sessionKey);
        if (!entry) {
          await respondToInteraction(interaction, {
            content: COMMAND_NOTICES.recycleNoLane(sessionKey),
          });
          return;
        }
        await brokerSupervisor.recycleSession(sessionKey, "operator /recycle", true);
        await respondToInteraction(interaction, {
          content: COMMAND_NOTICES.recycled,
        });
      } else {
        await respondToInteraction(interaction, {
          content: COMMAND_NOTICES.recycleNonBroker,
        });
      }
      return;
    }

    if (interaction.data.name === "model" || interaction.data.name === "effort") {
      // Per-CWD tier override. Both `claude --model` and `--effort` are
      // spawn-time flags, so a write is inert until the lane respawns — hence
      // the recycle below. Keyed by cwd (the strictMcpConfig key space), which
      // means sibling channels/threads mapped to the SAME directory inherit the
      // change on their next spawn; only the invoking channel's lane is
      // recycled here. That is the existing per-cwd isolation model, not a new
      // one — a channel with no channelDirectories mapping shares the daemon cwd.
      const field = interaction.data.name;
      const channelId = interaction.channel_id;
      const tierCwd = channelId ? resolveChannelCwd(channelId) : process.cwd();
      const rawValue = interaction.data.options?.find((o) => o.name === "value")?.value;
      const value = typeof rawValue === "string" ? rawValue.trim() : "";
      const globalSettings = getSettings();

      // Bare invocation: report, don't mutate (mirrors /status).
      if (!value) {
        const current = readLaneOverride(tierCwd);
        const sessionKey = channelId && knownThreads.has(channelId)
          ? threadKey("discord", channelId)
          : workspaceKey(tierCwd);
        const lane = brokerSupervisor && config.useBrokerSessions
          ? brokerSupervisor.get(sessionKey) ?? null
          : undefined;
        const configuredRoute = describeLaneModelRoute(current?.model ?? globalSettings.model, globalSettings);
        await respondToInteraction(interaction, {
          content: COMMAND_NOTICES.laneTierReport(
            tierCwd,
            describeLaneTier(current?.model, globalSettings.model),
            describeLaneTier(current?.effort, globalSettings.effort),
            configuredRoute.backend,
            lane,
            configuredRoute.provider,
          ),
        });
        return;
      }

      // Validate against the same closed list the registration offers. Discord
      // enforces choices client-side, but an interaction can be forged/replayed,
      // and a junk value here would spawn a lane `claude` rejects outright.
      const clearing = value === CLEAR_VALUE;
      const resolvedModel =
        field === "model" && !clearing
          ? (isLaneModelChoice(
              value,
              globalSettings.laneProviders,
              globalSettings.acp?.opencodeModels,
              globalSettings.acp?.onlyOpencodeModels,
            )
              ? value
              : resolveModelChoice(
                  value,
                  globalSettings.modelMapping,
                  globalSettings.laneProviders,
                  globalSettings.laneApi,
                  globalSettings.acp?.opencodeModels,
                  globalSettings.acp?.onlyOpencodeModels,
                ))
          : undefined;
      const valid = field === "model" ? resolvedModel !== undefined : isEffortLevel(value);
      if (!clearing && !valid) {
        await respondToInteraction(interaction, {
          content: COMMAND_NOTICES.laneTierBadValue(field, value),
          flags: 64,
        });
        return;
      }

      const persistedModel = resolvedModel ?? value;
      try {
        setLaneOverride(
          tierCwd,
          field === "model"
            ? { model: clearing ? null : persistedModel }
            : { effort: clearing ? null : (value as LaneEffort) },
        );
      } catch (err) {
        await respondToInteraction(interaction, {
          content: COMMAND_NOTICES.laneTierWriteFailed(field, err instanceof Error ? err.message : String(err)),
          flags: 64,
        });
        return;
      }

      // Apply it: recycle this channel's lane so the respawn picks the flag up.
      // No live lane (or metered mode) is not an error — the next spawn reads
      // the file anyway; the reply just says "next spawn" instead of "recycling".
      let recycled = false;
      if (brokerSupervisor && config.useBrokerSessions && channelId) {
        const sessionKey = knownThreads.has(channelId)
          ? threadKey("discord", channelId)
          : workspaceKey(tierCwd);
        if (brokerSupervisor.get(sessionKey)) {
          await brokerSupervisor.recycleSession(sessionKey, `operator /${field}`, true);
          recycled = true;
        }
      }

      await respondToInteraction(interaction, {
        content: clearing
          ? COMMAND_NOTICES.laneTierCleared(
              field,
              describeLaneTier(undefined, field === "model" ? globalSettings.model : globalSettings.effort) +
                (field === "model" && globalSettings.modelMapping ? ` → ${modelDisplayName(resolveMappedModel(globalSettings.model, globalSettings.modelMapping))}` : ""),
              recycled,
            )
          : COMMAND_NOTICES.laneTierSet(field, field === "model" ? persistedModel : value, recycled,
              field === "model" ? presentConfiguredModel(persistedModel, globalSettings.modelMapping, globalSettings).name : undefined),
      });
      return;
    }

    if (interaction.data.name === "compact") {
      await respondToInteraction(interaction, { content: COMMAND_NOTICES.compacting });
      const channelId = interaction.channel_id;
      const sink = channelId
        ? createDiscordStatusSink({
            transport: discordStatusTransport(config.token),
            channelId,
          })
        : undefined;
      const result = await compactCurrentSession(sink ? { sink } : undefined);
      {
        const patchRes = await watchdogFetch(
          `${DISCORD_API}/webhooks/${applicationId}/${interaction.token}/messages/@original`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content: result.message }),
            signal: AbortSignal.timeout(30_000),
          },
        );
        // Log non-ok webhook PATCH so failed interaction callbacks don't vanish silently (#42).
        if (!patchRes.ok) {
          const errBody = await patchRes.text().catch(() => "");
          console.error(`[Discord] compact webhook PATCH failed: ${patchRes.status} ${errBody}`);
        }
      }
      return;
    }

    if (interaction.data.name === "status") {
      const statusCwd = interaction.channel_id ? resolveChannelCwd(interaction.channel_id) : process.cwd();
      const session = await peekSession(statusCwd);
      const settings = getSettings();
      const lines = ["📊 **Session Status**"];

      if (session) {
        lines.push(
          `Session: \`${session.sessionId.slice(0, 8)}\``,
          `Turns: ${(session as any).turnCount ?? 0}`,
          `Model: ${settings.model || "default"}` +
            (settings.modelMapping ? ` → ${modelDisplayName(resolveMappedModel(settings.model, settings.modelMapping))}` : ""),
          `Security: ${settings.security.level}`,
          `Created: ${session.createdAt}`,
          `Last used: ${session.lastUsedAt}`,
          `Compact warned: ${(session as any).compactWarned ? "yes" : "no"}`,
        );
        const threadSessions = await listThreadSessions();
        if (threadSessions.length > 0) {
          lines.push("", `**Thread Sessions:** ${threadSessions.length}`);
          for (const ts of threadSessions.slice(0, 5)) {
            lines.push(`  Thread \`${ts.threadId.slice(0, 8)}\` → Session \`${ts.sessionId.slice(0, 8)}\` (${ts.turnCount} turns)`);
          }
          if (threadSessions.length > 5) {
            lines.push(`  ... and ${threadSessions.length - 5} more`);
          }
        }
      } else {
        lines.push("No active metered session.");
      }

      // Broker lane states (#33).
      if (brokerSupervisor && config.useBrokerSessions) {
        const lanes = brokerSupervisor.list();
        if (lanes.length > 0) {
          lines.push("", `**Broker Lanes:** ${lanes.length}`);
          for (const lane of lanes.slice(0, 8)) {
            lines.push(formatBrokerLaneStatus(lane));
          }
          if (lanes.length > 8) {
            lines.push(`  ... and ${lanes.length - 8} more`);
          }
        } else {
          lines.push("", "**Broker Lanes:** none active");
        }
      }

      await respondToInteraction(interaction, { content: lines.join("\n") });
      return;
    }

    if (interaction.data.name === "context") {
      const contextCwd = interaction.channel_id ? resolveChannelCwd(interaction.channel_id) : process.cwd();
      const session = await peekSession(contextCwd);
      if (!session) {
        await respondToInteraction(interaction, { content: "No active session." });
        return;
      }
      const home = homedir();
      const projectSlug = projectSlugFromCwd(contextCwd);
      const jsonlPath = `${home}/.claude/projects/${projectSlug}/${session.sessionId}.jsonl`;
      if (!existsSync(jsonlPath)) {
        await respondToInteraction(interaction, { content: "Conversation file not found." });
        return;
      }
      try {
        const raw = await readFile(jsonlPath, "utf8");
        const fileLines = raw.trim().split("\n");
        let lastUsage: any = null;
        let totalOutput = 0;
        for (const line of fileLines) {
          try {
            const obj = JSON.parse(line);
            if (obj.message?.usage) lastUsage = obj.message.usage;
            if (obj.message?.usage?.output_tokens) totalOutput += obj.message.usage.output_tokens;
          } catch {}
        }
        if (!lastUsage) {
          await respondToInteraction(interaction, { content: "No usage data found." });
          return;
        }
        const input = lastUsage.input_tokens ?? 0;
        const cacheCreation = lastUsage.cache_creation_input_tokens ?? 0;
        const cacheRead = lastUsage.cache_read_input_tokens ?? 0;
        const totalContext = input + cacheCreation + cacheRead;
        const maxContext = 200000;
        const pct = ((totalContext / maxContext) * 100).toFixed(1);
        const filled = Math.round((Math.min(totalContext / maxContext, 1)) * 20);
        const bar = "█".repeat(filled) + "░".repeat(20 - filled);
        const msg = [
          `📐 **Context Window**`,
          `${bar} ${pct}%`,
          ``,
          `Total: \`${totalContext.toLocaleString()}\` / \`${maxContext.toLocaleString()}\` tokens`,
          `├ Input: \`${input.toLocaleString()}\``,
          `├ Cache creation: \`${cacheCreation.toLocaleString()}\``,
          `├ Cache read: \`${cacheRead.toLocaleString()}\``,
          `└ Output (cumulative): \`${totalOutput.toLocaleString()}\``,
          ``,
          `Turns: ${(session as any).turnCount ?? 0}`,
        ];
        await respondToInteraction(interaction, { content: msg.join("\n") });
      } catch (err) {
        await respondToInteraction(interaction, {
          content: `Failed to read context: ${err instanceof Error ? err.message : err}`,
        });
      }
      return;
    }

    if (interaction.data.name === "peek" || interaction.data.name === "watch") {
      const channelId = interaction.channel_id;
      if (!brokerSupervisor || !config.useBrokerSessions || !channelId) {
        await respondToInteraction(interaction, { content: "ℹ️ /peek only works in broker mode.", flags: 64 });
        return;
      }
      const cwd = resolveChannelCwd(channelId);
      const sessionKey = knownThreads.has(channelId) ? threadKey("discord", channelId) : workspaceKey(cwd);
      const pane = brokerSupervisor.capturePane(sessionKey);
      if (!pane || !pane.trim()) {
        await respondToInteraction(interaction, { content: "👀 No live lane / empty pane for this channel.", flags: 64 });
        return;
      }
      // Discord content cap is 2000; reserve room for the code fence. Show the TAIL (most recent).
      // #89: EPHEMERAL (flags 64) — a raw pane can echo env vars/secrets, and an
      // unmapped channel resolves to the shared default lane, so a public post
      // would dump another context's terminal into this channel.
      const body = pane.slice(-1900);
      await respondToInteraction(interaction, { content: "```\n" + body + "\n```", flags: 64 });
      return;
    }

    // Skill fallthrough: names registered from discovered SKILL.md files are
    // resolved here. Anything that neither matches a hardcoded handler nor
    // resolves to a skill body gets the legacy "Unknown command" reply so
    // autocomplete-surfaced but now-missing names still get a response.
    const commandName = interaction.data.name;
    try {
      // Plugin skills are registered with discovery's `${plugin}_${skill}`
      // name but resolveSkillPrompt expects `${plugin}:${skill}`. If the
      // literal slug misses, retry with the first underscore rewritten.
      let skillContext = await resolveSkillPrompt(`/${commandName}`).catch(
        () => null,
      );
      if (!skillContext) {
        const firstUnderscore = commandName.indexOf("_");
        if (firstUnderscore > 0) {
          const pluginForm = `${commandName.slice(0, firstUnderscore)}:${commandName.slice(firstUnderscore + 1)}`;
          skillContext = await resolveSkillPrompt(`/${pluginForm}`).catch(
            () => null,
          );
        }
      }
      if (skillContext) {
        await respondToInteraction(interaction, {
          content: `⏳ Running /${commandName}…`,
        });

        const channelId = interaction.channel_id;
        const threadId =
          channelId && knownThreads.has(channelId) ? channelId : undefined;

        const promptParts = [
          `[Discord slash command /${commandName}]`,
          `<command-name>${commandName}</command-name>`,
          skillContext,
        ];
        const prefixedPrompt = promptParts.join("\n");

        const statusSink = channelId
          ? createDiscordStatusSink({
              transport: discordStatusTransport(config.token),
              channelId,
            })
          : undefined;

        // Provide discordCtx so the broker lane uses channelId as chat_id
        // instead of falling back to the cwd path (#32).
        const slashCtx: DiscordRunContext | undefined = channelId
          ? { channelId, messageId: `slash:${interaction.id}` }
          : undefined;

        const result = await runUserMessage(
          "discord-slash",
          prefixedPrompt,
          threadId,
          statusSink,
          "discord",
          channelId ? resolveChannelCwd(channelId) : process.cwd(),
          slashCtx,
        );

        // In broker mode the lane sends the reply via shim→broker→brokerReply,
        // so we just silently delete the "⏳ Running…" acknowledgement. On error
        // (non-empty stdout from the failure sentinel) or metered mode, patch it.
        if (result.exitCode === 0 && result.stdout === "" && config.useBrokerSessions) {
          // Broker lane ack-only: delete the "⏳…" deferred reply so the channel
          // isn't cluttered with a stale acknowledgement after the real reply lands.
          await watchdogFetch(
            `${DISCORD_API}/webhooks/${applicationId}/${interaction.token}/messages/@original`,
            {
              method: "DELETE",
              signal: AbortSignal.timeout(30_000),
            },
          ).catch(() => {});
          return;
        }

        const body =
          result.exitCode === 0
            ? extractReactionDirective(result.stdout || "").cleanedText ||
              "(empty response)"
            : `Error (exit ${result.exitCode}): ${result.stderr || result.stdout || "Unknown error"}`;

        await watchdogFetch(
          `${DISCORD_API}/webhooks/${applicationId}/${interaction.token}/messages/@original`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ content: body.slice(0, 2000) }),
            signal: AbortSignal.timeout(30_000),
          },
        ).then(async (patchRes) => {
          // Log non-ok webhook PATCH so failed callbacks don't vanish silently (#42).
          if (!patchRes.ok) {
            const errBody = await patchRes.text().catch(() => "");
            console.error(`[Discord] slash-command webhook PATCH failed: ${patchRes.status} ${errBody}`);
          }
        }).catch((err) => {
          console.error(
            `[Discord] Failed to patch slash-command response: ${err}`,
          );
        });
        return;
      }
    } catch (err) {
      console.error(
        `[Discord] Slash-command /${commandName} failed: ${err instanceof Error ? err.message : err}`,
      );
      await respondToInteraction(interaction, {
        content: `Error running /${commandName}: ${err instanceof Error ? err.message : String(err)}`,
      }).catch(() => {});
      return;
    }

    // Unknown command
    await respondToInteraction(interaction, { content: "Unknown command." });
    return;
  }

  // Button interactions (type 3): route relay buttons; ack unknown ones.
  if (interaction.type === 3 && interaction.data?.custom_id) {
    const cid = interaction.data.custom_id;
    if (cid.startsWith("relay:")) {
      const result = routeRelayButtonClick(
        cid,
        (interaction.message?.components as unknown[]) ?? [],
        brokerSupervisor,
        interaction.message?.content,
      );
      await respondToInteraction(interaction, result.data, result.type);
      return;
    }
    await respondToInteraction(interaction, { content: "OK", flags: 64 });
    return;
  }

  // Default ack for any other interaction type
  await respondToInteraction(interaction, { content: "OK", flags: 64 });
}

// --- Guild join handler ---

async function handleGuildCreate(token: string, guild: DiscordGuild): Promise<void> {
  const config = getSettings().discord;

  // Skip guilds we were already in at READY time
  if (readyGuildIds?.has(guild.id)) return;

  const channelId = guild.system_channel_id;
  if (!channelId) return;

  console.log(`[Discord] Joined guild: ${guild.name} (${guild.id})`);

  const eventPrompt =
    `[Discord system event] I was added to a guild.\n` +
    `Guild name: ${guild.name}\n` +
    `Guild id: ${guild.id}\n` +
    "Write a short first message for the server. Confirm I was added and explain how to trigger me (mention or reply).";

  try {
    const result = await run("discord", eventPrompt, undefined, undefined, "cli", resolveChannelCwd(channelId));
    if (result.exitCode !== 0) {
      await sendMessage(config.token, channelId, "I was added to this server. Mention me to start.");
      return;
    }
    await sendMessage(config.token, channelId, result.stdout || "I was added to this server.");
  } catch {
    await sendMessage(config.token, channelId, "I was added to this server. Mention me to start.");
  }
}

// --- Gateway WebSocket ---

function sendWs(data: unknown): void {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(data));
  }
}

function sendHeartbeat(): void {
  sendWs({ op: GatewayOp.HEARTBEAT, d: lastSequence });
  heartbeatAcked = false;
}

function startHeartbeat(): void {
  stopHeartbeat();
  // Reset the ack flag for the new connection. Without this, a heartbeat-
  // timeout-triggered close leaves `heartbeatAcked = false` from the dead
  // session, so the very first interval tick on the new socket sees a
  // missing ack and immediately self-closes — flap loop. `resetGatewayState`
  // does this too but only fires from `stopGateway`, not the auto-reconnect
  // path that goes through `ws.onclose → connectGateway → HELLO`.
  heartbeatAcked = true;
  // First heartbeat with jitter per Discord spec
  heartbeatJitterTimer = setTimeout(() => {
    heartbeatJitterTimer = null;
    sendHeartbeat();
  }, Math.random() * heartbeatIntervalMs);
  heartbeatTimer = setInterval(() => {
    if (!heartbeatAcked) {
      debugLog("Heartbeat not acked, reconnecting");
      ws?.close(4000, "Heartbeat timeout");
      return;
    }
    sendHeartbeat();
  }, heartbeatIntervalMs);
}

function stopHeartbeat(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
  if (heartbeatJitterTimer) clearTimeout(heartbeatJitterTimer);
  heartbeatJitterTimer = null;
}

/** Disarm the pre-HELLO zombie-socket deadline (#17). */
function clearHelloDeadline(): void {
  if (helloDeadlineTimer) clearTimeout(helloDeadlineTimer);
  helloDeadlineTimer = null;
}

/**
 * Cancel any pending reconnect / INVALID_SESSION retry. Called from stopGateway
 * and at the top of connectGateway so a timer scheduled by a dying socket can't
 * resurrect the gateway after teardown or stack a second connection on top of a
 * fresh one (#23).
 */
function clearReconnectTimers(): void {
  if (reconnectTimer) clearTimeout(reconnectTimer);
  reconnectTimer = null;
  if (invalidSessionTimer) clearTimeout(invalidSessionTimer);
  invalidSessionTimer = null;
}

/**
 * Best-effort operator alert + self-heal for a fatal gateway close (4004 bad
 * token, 4014 disallowed intents, …). The gateway can't reconnect on these, but
 * the rest of the daemon keeps running — without this the bot goes silently and
 * permanently deaf until someone reads the log. DM the allowlisted operator (REST
 * may still work for intent errors), then exit non-zero so launchd respawns; if
 * the cause is config the respawn loop is at least visible. Mirrors the REST
 * watchdog's [FATAL] format (start.ts). See #22.
 */
function handleFatalGatewayClose(token: string, code: number, reason: string): void {
  const msg = `Discord gateway fatal close ${code}: ${reason || "(no reason)"} — gateway cannot reconnect.`;
  console.error(`[Discord] [FATAL] ${msg} Exiting so launchd respawns.`);
  const operator = getSettings().discord.allowedUserIds[0];
  const notify = operator
    ? sendMessageToUser(token, operator, `⚠️ ${msg} The daemon is restarting.`).catch(() => {})
    : Promise.resolve();
  // Give the DM + log a moment to flush, then exit non-zero (launchd KeepAlive
  // respawns a clean daemon). Don't block the close handler on the network.
  void notify;
  setTimeout(() => process.exit(1), 250);
}

function resetGatewayState(): void {
  heartbeatIntervalMs = 0;
  heartbeatAcked = true;
  lastSequence = null;
  gatewaySessionId = null;
  resumeGatewayUrl = null;
  readyGuildIds = null;
  botUserId = null;
  botUsername = null;
  applicationId = null;
  knownThreads.clear();
  // A new gateway connection carries over no thread subscriptions; force the
  // reconcile/rejoin paths to re-PUT every watched thread.
  joinedThreads.clear();
  if (threadReconcileTimer) {
    clearInterval(threadReconcileTimer);
    threadReconcileTimer = null;
  }
}

function sendIdentify(token: string): void {
  // A fresh IDENTIFY = a brand-new gateway connection with NO carried-over thread
  // subscriptions. Clear the per-connection joinedThreads cache so rejoinThreads
  // (on GUILD_CREATE) and reconcileGuildThreads (the 120s sweep) actually re-PUT
  // /thread-members/@me instead of skipping every thread as "already joined" —
  // otherwise threads go deaf after a full reconnect. (RESUME keeps subscriptions
  // and goes through sendResume, not here, so it's not cleared on resume.)
  joinedThreads.clear();
  // Fresh IDENTIFY = the gateway did NOT replay missed events (a resume would) —
  // sweep for messages sent during the gap once GUILD_CREATE fills knownThreads.
  needsGatewayBackfill = true;
  // HELLO normally snapshotted the gap start already; a mid-session
  // INVALID_SESSION re-IDENTIFYs on the same socket without a new HELLO.
  if (backfillFromAlive === null) backfillFromAlive = lastGatewayAlive;
  sendWs({
    op: GatewayOp.IDENTIFY,
    d: {
      token,
      intents: INTENTS,
      properties: {
        os: process.platform,
        browser: "claude-hermes",
        device: "claude-hermes",
      },
    },
  });
}

function sendResume(token: string): void {
  sendWs({
    op: GatewayOp.RESUME,
    d: {
      token,
      session_id: gatewaySessionId,
      seq: lastSequence,
    },
  });
}

// Non-recoverable close codes that should not trigger reconnection
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

function handleDispatch(token: string, eventName: string, data: any): void {
  debugLog(`Dispatch: ${eventName}`);

  switch (eventName) {
    case "READY":
      // A completed handshake clears the reconnect backoff so the next outage
      // starts from the base delay, not wherever the last storm left off (#21).
      reconnectAttempts = 0;
      // This socket is only answerable for messages from here on (#40).
      gatewayReadyAt = Date.now();
      gatewaySessionId = data.session_id;
      resumeGatewayUrl = data.resume_gateway_url;
      botUserId = data.user.id;
      botUsername = data.user.username;
      applicationId = data.application.id;
      // Track existing guilds so we don't send welcome messages on reconnect
      readyGuildIds = new Set((data.guilds ?? []).map((g: { id: string }) => g.id));
      console.log(`[Discord] Ready as ${data.user.username} (${data.user.id})`);
      registerSlashCommands(token).catch((err) =>
        console.error(`[Discord] Failed to register slash commands: ${err}`),
      );
      // Sweep status messages stranded by a prior non-graceful daemon exit (#30).
      sweepStrandedBrokerStatus(token).catch((err) =>
        debugLog(`sweep stranded broker status failed: ${err instanceof Error ? err.message : err}`),
      );
      // Periodically catch threads created mid-session by any path (incl. a lane
      // bulk-creating them via REST) and subscribe this connection to them.
      if (threadReconcileTimer) clearInterval(threadReconcileTimer);
      threadReconcileTimer = setInterval(() => {
        reconcileGuildThreads(token).catch((err) =>
          console.error(`[Discord] thread reconcile failed: ${err}`),
        );
      }, THREAD_RECONCILE_INTERVAL_MS);
      if (typeof threadReconcileTimer.unref === "function") threadReconcileTimer.unref();
      break;

    case "RESUMED":
      reconnectAttempts = 0;
      gatewayReadyAt = Date.now();
      // Discord replayed everything since lastSequence, so this gap is covered —
      // unless an earlier IDENTIFY's backfill is still pending (#18).
      if (!needsGatewayBackfill) backfillFromAlive = null;
      console.log("[Discord] Session resumed — rejoining threads");
      rejoinThreads(token).catch((err) =>
        console.error(`[Discord] Failed to rejoin threads on RESUMED: ${err}`),
      );
      break;

    case "MESSAGE_CREATE":
      debugLog(`MESSAGE_CREATE ch=${data.channel_id} author=${data.author?.username} guild=${data.guild_id || 'DM'}`);
      // Proof the socket delivered this one, so the deaf-sweep (#40) doesn't
      // count it as missed. Recorded for EVERY message, including ones we ignore.
      if (data.id) noteGatewayDelivered(data.id);
      handleMessageCreate(token, data).catch((err) =>
        console.error(`[Discord] MESSAGE_CREATE unhandled:`, err),
      );
      break;

    case "INTERACTION_CREATE":
      handleInteractionCreate(token, data).catch((err) =>
        console.error(`[Discord] INTERACTION_CREATE unhandled: ${err}`),
      );
      break;

    case "GUILD_CREATE":
      // Which guild each channel/thread belongs to — the sweep's REST payloads
      // don't say, so it has to know. Seeded before the backfill below runs.
      if (data.id) {
        for (const list of [data.channels, data.threads]) {
          if (!Array.isArray(list)) continue;
          for (const ch of list) if (ch?.id) channelGuildIds.set(ch.id, data.id);
        }
      }
      // Cache active threads for multi-session support
      if (data.threads) {
        debugLog(`GUILD_CREATE: ${data.threads.length} active threads in guild ${data.id}`);
        for (const thread of data.threads) {
          trackKnownThread(thread.id, thread.parent_id, thread.name);
          debugLog(`  thread: ${thread.id} name="${thread.name}" parent=${thread.parent_id}`);
        }
      } else {
        debugLog(`GUILD_CREATE: no active threads in guild ${data.id}`);
      }
      // Rejoin all known threads from sessions.json so gateway sends MESSAGE_CREATE
      rejoinThreads(token).catch((err) =>
        console.error(`[Discord] Failed to rejoin threads: ${err}`),
      );
      handleGuildCreate(token, data).catch((err) =>
        console.error(`[Discord] GUILD_CREATE unhandled: ${err}`),
      );
      // Recover messages sent during the gateway gap (#18) — once per fresh
      // IDENTIFY, after knownThreads has this guild's active threads.
      if (needsGatewayBackfill) {
        needsGatewayBackfill = false;
        backfillMissedMessages(token).catch((err) =>
          console.error(`[Discord] gateway-gap backfill failed: ${err instanceof Error ? err.message : err}`),
        );
      }
      break;

    case "THREAD_CREATE":
      if (data.id && data.parent_id) {
        trackKnownThread(data.id, data.parent_id, data.name);
        if (data.guild_id) channelGuildIds.set(data.id, data.guild_id);
        debugLog(`Thread tracked: ${data.id} (parent: ${data.parent_id})`);
        // A bot only receives a thread's MESSAGE_CREATE once it's a MEMBER. Join
        // any thread under a channel we watch (listenChannels / channelDirectories)
        // so user-opened threads work too — not just bot-created ones (which
        // auto-join). Gated on watched parents so we don't join every guild thread.
        const cfg = getSettings().discord;
        const watched =
          cfg.listenChannels.includes(data.parent_id) ||
          Boolean(cfg.channelDirectories?.[data.parent_id]);
        if (watched) {
          void joinThreadForGateway(token, data.id);
          // The thread id === the root message id. If that message is the one the
          // parent channel's lane is CURRENTLY answering, the user moved the
          // conversation into the thread — redirect the lane's in-flight egress
          // there (exact-id guarded so threading an OLD message can't hijack an
          // unrelated turn).
          if (maybeRedirectThreadedTurn(data.parent_id, data.id)) {
            debugLog(`Redirect ${data.parent_id} → thread ${data.id} (root message threaded mid-turn)`);
          }
        }
      }
      break;

    case "THREAD_DELETE":
      if (data.id) {
        knownThreads.delete(data.id);
        // Clear the gateway subscription record so the id doesn't grow stale
        // in joinedThreads and fool reconcileGuildThreads / rejoinThreads into
        // skipping a re-join if the thread is ever recreated (#16).
        joinedThreads.delete(data.id);
        removeThreadSession("discord", data.id).catch((err) =>
          console.error(`[Discord] Failed to cleanup thread session: ${err}`),
        );
        debugLog(`Thread removed: ${data.id}`);
      }
      break;

    case "THREAD_UPDATE":
      if (data.id && data.parent_id) {
        if (data.thread_metadata?.archived) {
          knownThreads.delete(data.id);
          // Remove from joinedThreads too: the stale entry would prevent
          // reconcileGuildThreads / rejoinThreads from re-subscribing when the
          // thread is later unarchived (#16).
          joinedThreads.delete(data.id);
          removeThreadSession("discord", data.id).catch((err) =>
            console.error(`[Discord] Failed to cleanup archived thread session: ${err}`),
          );
          debugLog(`Thread archived and cleaned up: ${data.id}`);
        } else {
          // Carries the current name → a THREAD_UPDATE rename refreshes the
          // stored task goal (threads-as-tasks B).
          trackKnownThread(data.id, data.parent_id, data.name);
          // Unarchive: if the parent is still watched, immediately re-subscribe
          // so the thread is live without waiting for the next 120s reconcile (#16).
          const cfg = getSettings().discord;
          const parentWatched =
            cfg.listenChannels.includes(data.parent_id) ||
            Boolean(cfg.channelDirectories?.[data.parent_id]);
          if (parentWatched) {
            void joinThreadForGateway(token, data.id);
          }
        }
      }
      break;

    case "THREAD_LIST_SYNC":
      if (data.threads) {
        for (const thread of data.threads) {
          trackKnownThread(thread.id, thread.parent_id, thread.name);
          if (data.guild_id) channelGuildIds.set(thread.id, data.guild_id);
        }
      }
      break;
  }
}

function handleGatewayPayload(token: string, payload: GatewayPayload): void {
  if (payload.s !== null) lastSequence = payload.s;

  switch (payload.op) {
    case GatewayOp.HELLO:
      // HELLO arrived — the socket is alive, so disarm the pre-HELLO zombie
      // deadline (#17).
      clearHelloDeadline();
      heartbeatIntervalMs = payload.d.heartbeat_interval;
      // Where this connection's gap began (#18): the last ACK before it. Taken
      // before startHeartbeat — this socket's own first (jittered, possibly
      // sub-second) ACK would otherwise move it — and kept across failed attempts
      // until a RESUMED replay or the IDENTIFY backfill accounts for the gap.
      if (backfillFromAlive === null) backfillFromAlive = lastGatewayAlive;
      startHeartbeat();
      if (gatewaySessionId && lastSequence !== null) {
        sendResume(token);
      } else {
        sendIdentify(token);
      }
      break;

    case GatewayOp.HEARTBEAT_ACK:
      heartbeatAcked = true;
      // "Gateway alive" marker (#18): an ACK, not a heartbeat merely sent — a
      // dead socket still sends heartbeats, only a live one gets them ACKed.
      recordGatewayAlive();
      break;

    case GatewayOp.HEARTBEAT:
      // Server-requested heartbeat. Respond immediately, but DON'T flip
      // `heartbeatAcked = false` (as `sendHeartbeat` would): a server request
      // landing just before the local interval tick would then make the tick
      // observe `!heartbeatAcked` while the ACK is still in flight and self-
      // close a healthy socket with 4000 'Heartbeat timeout'. The next
      // HEARTBEAT_ACK still arrives and is handled normally. See #24.
      sendWs({ op: GatewayOp.HEARTBEAT, d: lastSequence });
      break;

    case GatewayOp.RECONNECT:
      debugLog("Gateway requested reconnect");
      ws?.close(4000, "Reconnect requested");
      break;

    case GatewayOp.INVALID_SESSION: {
      const resumable = payload.d;
      debugLog(`Invalid session, resumable=${resumable}`);
      if (!resumable) {
        gatewaySessionId = null;
        lastSequence = null;
      }
      // Bind the retry to THIS socket. Without the capture, a delayed timer can
      // fire after onclose already replaced `ws` with a successor that's past
      // HELLO and authenticated — a second IDENTIFY/RESUME on it draws a 4005
      // close and an extra reconnect cycle. Also guard `running` so a stopGateway
      // between schedule and fire doesn't re-IDENTIFY a torn-down gateway. See #23.
      const socketAtSchedule = ws;
      if (invalidSessionTimer) clearTimeout(invalidSessionTimer);
      invalidSessionTimer = setTimeout(() => {
        invalidSessionTimer = null;
        if (!running || ws !== socketAtSchedule) return;
        if (resumable && gatewaySessionId) {
          sendResume(token);
        } else {
          sendIdentify(token);
        }
      }, 1000 + Math.random() * 4000);
      break;
    }

    case GatewayOp.DISPATCH:
      handleDispatch(token, payload.t!, payload.d);
      break;
  }
}

function connectGateway(token: string, url?: string): void {
  // A new attempt supersedes any pending retry timer — clear it so we don't end
  // up with two in-flight connectGateway calls / sockets (#23).
  clearReconnectTimers();
  clearHelloDeadline();

  // resume_gateway_url arrives without ?v=&encoding= (e.g.
  // wss://gateway-us-east1-b.discord.gg); reconnecting verbatim risks a fatal
  // 4012. Always re-attach the version/encoding the main GATEWAY_URL carries (#20).
  const gatewayUrl = url ? normalizeGatewayUrl(url) : GATEWAY_URL;
  debugLog(`Connecting to gateway: ${gatewayUrl}`);

  ws = new WebSocket(gatewayUrl);
  const socket = ws;

  ws.onopen = () => {
    debugLog("Gateway WebSocket opened");
    // Arm the pre-HELLO zombie deadline: a half-open socket (TCP up, path
    // silently dropped) never fires onclose and the heartbeat watchdog only
    // starts on HELLO, so without this the bot can sit ESTABLISHED-but-deaf for
    // hours. HELLO clears it; if it doesn't arrive, recycle the socket (#17).
    helloDeadlineTimer = setTimeout(() => {
      helloDeadlineTimer = null;
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
        debugLog("No HELLO within deadline — recycling socket");
        socket.close(4000, "No HELLO");
      }
    }, HELLO_DEADLINE_MS);
  };

  ws.onmessage = (event) => {
    try {
      const payload = JSON.parse(String(event.data)) as GatewayPayload;
      handleGatewayPayload(token, payload);
    } catch (err) {
      console.error(`[Discord] Failed to parse gateway payload: ${err}`);
    }
  };

  ws.onclose = (event) => {
    debugLog(`Gateway closed: code=${event.code} reason=${event.reason}`);
    stopHeartbeat();
    clearHelloDeadline();
    if (!running) return;

    // Fatal close codes — gateway can't reconnect. Alert the operator + exit so
    // the daemon doesn't run on silently deaf (#22).
    if (FATAL_CLOSE_CODES.has(event.code)) {
      handleFatalGatewayClose(token, event.code, event.reason);
      return;
    }

    // Exponential backoff keyed on consecutive failed attempts (reset on
    // READY/RESUMED). A fixed 3-7s loop during a sustained outage can exceed the
    // ~1000/day IDENTIFY budget and get the token invalidated (#21). 4008 (rate
    // limited) gets an extra step so we back further off when Discord says so.
    reconnectAttempts += 1;
    const extra = event.code === 4008 ? 1 : 0;
    const delay = gatewayBackoffMs(reconnectAttempts - 1 + extra);

    // Attempt resume if we have session state
    const canResume = gatewaySessionId && lastSequence !== null;
    if (canResume) {
      debugLog(`Attempting resume in ${delay}ms (attempt ${reconnectAttempts})`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!running) return;
        connectGateway(token, resumeGatewayUrl || undefined);
      }, delay);
    } else {
      // Full reconnect
      gatewaySessionId = null;
      lastSequence = null;
      resumeGatewayUrl = null;
      debugLog(`Reconnecting in ${delay}ms (attempt ${reconnectAttempts})`);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!running) return;
        connectGateway(token);
      }, delay);
    }
  };

  ws.onerror = () => {
    // onclose will fire after onerror, reconnection handled there
  };
}

// --- Exports ---

/** Send a message to a specific channel (used by heartbeat forwarding) */
export { sendMessage, sendMessageToUser };

/** Stop gateway connection and clear runtime state (used for token rotation/hot reload). */
export function stopGateway(): void {
  running = false;
  stopHeartbeat();
  stopGatewaySweep();
  // Cancel any pending reconnect / INVALID_SESSION / HELLO-deadline timer BEFORE
  // nulling ws, so a timer scheduled by a dying socket can't fire connectGateway
  // (with a now-stale token) after teardown — the zombie-revival bug (#23).
  clearReconnectTimers();
  clearHelloDeadline();
  reconnectAttempts = 0;
  if (ws) {
    try {
      ws.close(1000, "Gateway stop requested");
    } catch {
      // best-effort
    }
    ws = null;
  }
  resetGatewayState();
}

process.on("SIGTERM", () => {
  stopGateway();
});
process.on("SIGINT", () => {
  stopGateway();
});

/** Start gateway connection in-process (called by start.ts when token is configured) */
export function startGateway(debug = false): void {
  discordDebug = debug;
  const config = getSettings().discord;
  if (ws) stopGateway();
  running = true;
  console.log("Discord bot started (gateway)");
  console.log(`  Allowed users: ${config.allowedUserIds.length === 0 ? "none (fail-closed)" : config.allowedUserIds.join(", ")}`);
  if (config.listenChannels.length > 0) {
    console.log(`  Listen channels: ${config.listenChannels.join(", ")}`);
  }
  if (discordDebug) console.log("  Debug: enabled");

  (async () => {
    await ensureProjectClaudeMd();
    await loadSweepDmChannels();
    await loadGatewayAlive();
    connectGateway(config.token);
    startGatewaySweep(config.token);
  })().catch((err) => {
    console.error(`[Discord] Fatal: ${err}`);
  });
}

/** Standalone entry point (bun run src/index.ts discord) */
export async function discord() {
  await loadSettings();
  await ensureProjectClaudeMd();
  const config = getSettings().discord;

  if (!config.token) {
    console.error("Discord token not configured. Set discord.token in .claude/hermes/settings.json");
    process.exit(1);
  }

  console.log("Discord bot started (gateway, standalone)");
  console.log(`  Allowed users: ${config.allowedUserIds.length === 0 ? "none (fail-closed)" : config.allowedUserIds.join(", ")}`);
  if (discordDebug) console.log("  Debug: enabled");

  await loadSweepDmChannels();
  await loadGatewayAlive();
  connectGateway(config.token);
  startGatewaySweep(config.token);
  // Keep process alive
  await new Promise(() => {});
}
