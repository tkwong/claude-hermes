/**
 * Mattermost gateway — the third hermes transport, alongside Discord and
 * Telegram.
 *
 * Contract (mirrors `telegram.ts`, deliberately):
 *   - `mattermostPostToInbound` and `isMattermostAllowed` are PURE functions
 *     that take config as a PARAMETER so they are unit-testable without any
 *     live config. Do NOT call `getSettings().mattermost` inside them.
 *   - The websocket loop (`startMattermostGateway`) also takes config + a
 *     `sendInbound`-style push callback as parameters.
 *   - The resume cursor is persisted to `<hermesDir>/mattermost-since.json`.
 *
 * Where this differs from Telegram, and why:
 *   - Telegram's getUpdates REPLAYS anything you have not acked (the offset).
 *     A Mattermost websocket does not: it is a live tap, and every event that
 *     fired while the socket was down is simply gone. So the resume cursor is
 *     a per-channel `create_at` watermark, and after each (re)connect we
 *     back-fill through `GET /channels/{id}/posts?since=<ms>` before trusting
 *     the socket again. Dropping this makes every daemon restart lose mail.
 *   - Auth is an `authentication_challenge` frame rather than a header, which
 *     is the transport Mattermost's own web client uses and therefore the one
 *     that does not depend on the runtime letting us set websocket headers.
 *   - Cloudflare sits in front of the server and 403s some default runtime
 *     User-Agents, so every request here sets its own.
 */

import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hermesDir } from "../paths";
import { type InboxMeta, logMessage } from "../broker/inbox";
import { threadKey, workspaceKey } from "../router/session-key";
import { isLaneAllowedForUser, laneDenialReason, type UserLanes } from "../user-lanes";

const USER_AGENT = "hermes-mattermost/1.0";
const API_TIMEOUT_MS = 25_000;
/** No frame for this long — two missed pongs plus margin — and we treat the socket as dead. */
export const WS_IDLE_TIMEOUT_MS = 75_000;
/**
 * Application-level ping cadence, as Mattermost's own web client does. The
 * server's protocol-level pings are answered by the runtime and never reach
 * onmessage, so without these a quiet-but-healthy socket looked dead every 75s.
 */
export const WS_PING_INTERVAL_MS = 30_000;
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 60_000;
/** How far back a cold start (no cursor file) is willing to look. */
const COLD_START_LOOKBACK_MS = 5 * 60_000;

// ---------------------------------------------------------------------------
// Wire types (only the fields we actually read)
// ---------------------------------------------------------------------------

export interface MattermostFileMeta {
  id: string;
  name?: string;
  extension?: string;
  size?: number;
  mime_type?: string;
}

export interface MattermostPost {
  id: string;
  create_at: number;
  user_id: string;
  channel_id: string;
  /** "" on a root post; the thread root's post id on a reply. */
  root_id?: string;
  message: string;
  /** "" for a normal post; "system_*" for join/leave/header noise. */
  type?: string;
  file_ids?: string[];
  metadata?: { files?: MattermostFileMeta[] };
}

/**
 * A `posted` event. Mattermost sends `post` as a JSON *string*, not an object
 * — decoding it is `parsePostedEvent`'s job, not the caller's.
 */
export interface MattermostPostedEvent {
  event: string;
  data: {
    post: string;
    channel_type?: string;
    channel_name?: string;
    channel_display_name?: string;
    sender_name?: string;
    team_id?: string;
    mentions?: string;
  };
  broadcast?: { channel_id?: string; user_id?: string };
  seq?: number;
}

/** A decoded `posted` event: the parsed post plus the envelope fields. */
export interface MattermostPosted {
  post: MattermostPost;
  /** O = public, P = private, D = direct message, G = group DM. */
  channelType: string;
  channelName: string;
  /** Team the channel belongs to; "" for a DM (Mattermost sends no team there). */
  teamId: string;
  /** "@benjamin" as sent by the server; the "@" is stripped for the label. */
  senderName: string;
  /** User ids the server resolved as @-mentioned by this post. */
  mentions: string[];
}

export interface MattermostBotIdentity {
  id: string | null;
  username: string | null;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface MattermostGatewayConfig {
  /** Site URL, no trailing slash — e.g. https://mm.inspiresynergy.app */
  baseUrl: string;
  /** Bot Personal Access Token. */
  token: string;
  /** Mattermost user ids allowed to send; empty = fail-closed (reject all). */
  allowedUserIds: string[];
  /**
   * Per-user lane ACL (see src/user-lanes.ts). Checked AFTER allowedUserIds and
   * against the RESOLVED cwd, so it narrows an already-allowed user rather than
   * replacing the allowlist. Absent map / absent entry = unchanged behaviour.
   */
  userLanes?: UserLanes;
  /** channel_id → cwd mapping for channel lanes (the groupDirectories twin). */
  channelDirectories: Record<string, string>;
  /**
   * team_id → cwd. A Mattermost TEAM is the natural twin of a hermes workspace
   * (one team mirrors one Discord guild-project), so one entry here covers every
   * channel in it — including ones created after the daemon booted, which a
   * per-channel map can never do. Checked after channelDirectories so a single
   * channel can still be pinned elsewhere.
   */
  teamDirectories?: Record<string, string>;
  /**
   * Full same-brain mode: when true, the bot handles EVERY channel message from
   * an allowlisted user, not just @-mentions and thread replies. The allowlist
   * still gates WHO. Default (false) = the conservative mention gate.
   */
  respondToAllChannelMessages?: boolean;
  /** Per-channel override of the flag above, keyed by channel_id. */
  channelRespondToAll?: Record<string, boolean>;
  /**
   * Fallback lane for an UNMAPPED channel and for DMs. Without it an unmapped
   * channel is skipped (the Telegram #87(b) rule), because a lane whose every
   * reply the egress gate refuses just burns tokens.
   */
  defaultCwd?: string;
  /**
   * channel_id → sessionKey, built at gateway start from each channel's
   * `purpose` (see buildMattermostLaneMap). This is what makes a Mattermost
   * channel the SAME lane as the Discord thread it mirrors: without it every
   * channel in a team collapses onto one workspaceKey(cwd) and they all share
   * a brain. Absent entry = workspaceKey(cwd), the standalone behaviour.
   */
  laneKeys?: Record<string, string>;
  /**
   * Teams whose channels are scanned at start-up to build `laneKeys`. Empty or
   * absent = no scan, every channel stays standalone.
   */
  laneTeamIds?: string[];
  /**
   * A copy of `settings.discord.channelDirectories`. Needed only as the
   * channel-vs-thread discriminator when decoding a mirrored lane: a Discord id
   * present here is a CHANNEL (keyed by workspace), absent is a THREAD (keyed by
   * thread id). discord.ts makes exactly this call.
   */
  discordChannelDirectories?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

export async function callMattermost<T>(
  config: Pick<MattermostGatewayConfig, "baseUrl" | "token">,
  path: string,
  init: RequestInit = {},
  timeoutMs = API_TIMEOUT_MS,
): Promise<T> {
  const res = await fetch(`${config.baseUrl}/api/v4${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
      "User-Agent": USER_AGENT,
      ...(init.headers ?? {}),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Mattermost ${init.method ?? "GET"} ${path} → ${res.status}: ${body.slice(0, 200)}`);
  }
  return (await res.json()) as T;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Fail-closed: an empty allowlist rejects everyone, exactly like Telegram's. */
export function isMattermostAllowed(
  userId: string,
  config: Pick<MattermostGatewayConfig, "allowedUserIds">,
): boolean {
  if (config.allowedUserIds.length === 0) return false;
  return config.allowedUserIds.includes(userId);
}

/** Decode the `posted` envelope. Returns null when the payload is unusable. */
export function parsePostedEvent(raw: MattermostPostedEvent): MattermostPosted | null {
  if (raw.event !== "posted") return null;
  let post: MattermostPost;
  try {
    post = JSON.parse(raw.data.post) as MattermostPost;
  } catch {
    return null;
  }
  if (!post?.id || !post.channel_id || !post.user_id) return null;

  let mentions: string[] = [];
  if (raw.data.mentions) {
    try {
      const parsed = JSON.parse(raw.data.mentions);
      if (Array.isArray(parsed)) mentions = parsed.map(String);
    } catch {
      // A malformed mentions array only costs us the mention gate, not the post.
    }
  }

  return {
    post,
    channelType: raw.data.channel_type ?? "",
    channelName: raw.data.channel_name ?? "",
    teamId: raw.data.team_id ?? "",
    senderName: (raw.data.sender_name ?? "").replace(/^@/, ""),
    mentions,
  };
}

/**
 * Why this channel post should wake the bot, or null to stay quiet.
 *
 * The Telegram twin gates on @-mention / command / reply-to-bot. Mattermost has
 * no bot commands on this path, so the three reasons are: the server resolved
 * us as mentioned, the text names us, or the post is a reply inside a thread we
 * are already in (`threadRootIsOurs`, which the caller resolves — it needs an
 * API lookup and this function stays pure).
 */
export function channelTriggerReason(
  posted: MattermostPosted,
  identity: MattermostBotIdentity,
  threadRootIsOurs: boolean,
): string | null {
  if (identity.id && posted.mentions.includes(identity.id)) return "mention";
  if (identity.username) {
    const at = `@${identity.username}`;
    // Word-boundary-ish: "@hermes" must not fire on "@hermes-staging".
    const re = new RegExp(`(^|\\s)${at.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9_.-]|$)`, "i");
    if (re.test(posted.post.message)) return "mention-text";
  }
  if (threadRootIsOurs) return "thread-reply";
  return null;
}

/** Per-channel override wins over the global flag; absent key = the flag. */
export function resolveRespondToAll(
  channelId: string,
  config: Pick<MattermostGatewayConfig, "respondToAllChannelMessages" | "channelRespondToAll">,
): boolean {
  const override = config.channelRespondToAll?.[channelId];
  if (typeof override === "boolean") return override;
  return config.respondToAllChannelMessages === true;
}

/**
 * Resolve the lane cwd — the SAME resolver intake and egress must share, or the
 * two sessionKeys diverge and every reply trips the ownership gate (the bug
 * `resolveGroupCwd` exists to prevent on the Telegram side).
 */
export function resolveMattermostCwd(
  channelId: string,
  config: Pick<MattermostGatewayConfig, "channelDirectories" | "teamDirectories" | "defaultCwd">,
  teamId?: string,
): string {
  const dir = config.channelDirectories[channelId];
  if (dir && existsSync(dir)) return dir;
  if (dir) {
    console.warn(
      `[Mattermost] channelDirectories maps ${channelId} → ${dir} but it does not exist; falling back`,
    );
  }
  const teamDir = teamId ? config.teamDirectories?.[teamId] : undefined;
  if (teamDir && existsSync(teamDir)) return teamDir;
  if (teamDir) {
    console.warn(
      `[Mattermost] teamDirectories maps ${teamId} → ${teamDir} but it does not exist; falling back`,
    );
  }
  return config.defaultCwd ?? process.cwd();
}

/**
 * The sessionKey a channel's posts belong to.
 *
 * Shared with the egress ownership gate — intake and egress MUST agree or every
 * reply is refused (the `resolveGroupCwd` lesson, one layer up).
 */
export function resolveMattermostSessionKey(
  channelId: string,
  cwd: string,
  config: Pick<MattermostGatewayConfig, "laneKeys">,
): string {
  return config.laneKeys?.[channelId] ?? workspaceKey(cwd);
}

export function describeMattermostAttachment(f: MattermostFileMeta): string {
  const mime = f.mime_type ?? "";
  if (mime.startsWith("image/")) {
    return "The user attached an image. Inspect this image file directly before answering.";
  }
  const name = f.name ? ` (${f.name})` : "";
  const kind = mime.split("/")[0] || "file";
  return `The user attached a ${kind}${name}.`;
}

/**
 * Map one decoded `posted` event to an inbox row, or null to drop it.
 *
 * PURE — config is a parameter. The bot's own id is a parameter too, because
 * without it the very first reply the bot posts comes straight back through the
 * socket and the lane answers itself forever.
 */
export function mattermostPostToInbound(
  posted: MattermostPosted,
  botUserId: string | null,
  config: Pick<
    MattermostGatewayConfig,
    | "allowedUserIds"
    | "channelDirectories"
    | "teamDirectories"
    | "defaultCwd"
    | "userLanes"
    | "laneKeys"
  >,
): { sessionKey: string; cwd: string; content: string; meta: InboxMeta } | null {
  const { post } = posted;

  // Never ingest our own posts: that is the self-reply loop.
  if (botUserId && post.user_id === botUserId) return null;

  // system_join_channel, system_header_change, … are channel furniture.
  if (post.type && post.type.startsWith("system_")) return null;

  if (!isMattermostAllowed(post.user_id, config)) return null;

  const isDm = posted.channelType === "D";
  const isChannel = posted.channelType === "O" || posted.channelType === "P" || posted.channelType === "G";
  if (!isDm && !isChannel) return null;

  // Telegram's #87(b) rule: an UNMAPPED channel with no defaultCwd is skipped,
  // because egress would refuse every reply from the lane it would start. A DM
  // is never a mapped channel, so this must not apply to DMs.
  const mapped =
    Boolean(config.channelDirectories[post.channel_id]) ||
    Boolean(posted.teamId && config.teamDirectories?.[posted.teamId]);
  if (isChannel && !mapped && !config.defaultCwd) return null;

  const files = post.metadata?.files ?? [];
  const text = post.message ?? "";
  // An attachment on its own IS a message — dropping a caption-less upload here
  // is what made the Telegram transport file-blind for months.
  if (!text.trim() && files.length === 0) return null;

  const cwd = resolveMattermostCwd(post.channel_id, config, posted.teamId);

  // Lane ACL runs on the RESOLVED cwd, not the channel id: the cwd is the thing
  // being protected, and the same channel can resolve differently per gateway.
  if (!isLaneAllowedForUser(post.user_id, cwd, config.userLanes)) {
    console.error(`[Mattermost] dropped message: ${laneDenialReason(post.user_id, cwd)}`);
    return null;
  }

  const sessionKey = resolveMattermostSessionKey(post.channel_id, cwd, config);
  const label = posted.senderName || post.user_id;
  const rootId = post.root_id && post.root_id !== post.id ? post.root_id : undefined;

  const promptParts = [`[Mattermost from ${label}]`];
  if (rootId) promptParts.push(`[thread:${rootId}]`);
  if (text.trim()) promptParts.push(`Message: ${text}`);
  for (const f of files) promptParts.push(describeMattermostAttachment(f));

  const meta: InboxMeta = {
    chat_id: post.channel_id,
    // De-dup key: the post id is globally unique and stable, so a websocket
    // re-delivery or a `since` back-fill overlapping the socket is a no-op.
    message_id: `mm:${post.channel_id}:${post.id}`,
    user: label,
    user_id: post.user_id,
    ts: new Date(post.create_at || Date.now()).toISOString(),
    ...(rootId ? { thread_id: rootId } : {}),
    cwd,
    source: "mattermost",
    raw: text.trim() || undefined,
  };

  return { sessionKey, cwd, content: promptParts.join("\n"), meta };
}

// ---------------------------------------------------------------------------
// Resume cursor
// ---------------------------------------------------------------------------

type SinceCursor = Record<string, number>;

function sinceFile(cwd: string): string {
  return join(hermesDir(cwd), "mattermost-since.json");
}

export async function readSince(cwd: string): Promise<SinceCursor> {
  try {
    const parsed = JSON.parse(await readFile(sinceFile(cwd), "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object") return {};
    const out: SinceCursor = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export async function writeSince(cwd: string, cursor: SinceCursor): Promise<void> {
  const dir = hermesDir(cwd);
  await mkdir(dir, { recursive: true });
  await writeFile(sinceFile(cwd), JSON.stringify(cursor, null, 2), "utf8");
}

// ---------------------------------------------------------------------------
// Gateway
// ---------------------------------------------------------------------------

export interface MattermostInboundRecord {
  seq: number;
  inserted: boolean;
}

export type MattermostSendInbound = (
  sessionKey: string,
  content: string,
  meta: InboxMeta,
) => Promise<MattermostInboundRecord>;

const gatewayStops = new Set<() => void>();
let gatewaySignalHandlersInstalled = false;

function installGatewaySignalHandlers(): void {
  if (gatewaySignalHandlersInstalled) return;
  gatewaySignalHandlersInstalled = true;
  const stopAll = (): void => {
    for (const stop of gatewayStops) stop();
  };
  process.on("SIGTERM", stopAll);
  process.on("SIGINT", stopAll);
}

/** Post a message as the bot. `rootId` threads the reply under an existing post. */
export async function sendMattermostPost(
  config: Pick<MattermostGatewayConfig, "baseUrl" | "token">,
  channelId: string,
  message: string,
  rootId?: string,
): Promise<MattermostPost> {
  return callMattermost<MattermostPost>(config, "/posts", {
    method: "POST",
    body: JSON.stringify({
      channel_id: channelId,
      message,
      ...(rootId ? { root_id: rootId } : {}),
    }),
  });
}

/** Open (or reuse) the DM channel between the bot and one user. */
export async function openDirectChannel(
  config: Pick<MattermostGatewayConfig, "baseUrl" | "token">,
  botUserId: string,
  otherUserId: string,
): Promise<string> {
  const ch = await callMattermost<{ id: string }>(config, "/channels/direct", {
    method: "POST",
    body: JSON.stringify([botUserId, otherUserId]),
  });
  return ch.id;
}

/**
 * The marker mm-tail writes into each mirrored channel's `purpose`, e.g.
 * `hermes lane · discord 1544200495017627810`. That one field is the whole
 * pairing table — it lives on the server, so a channel renamed or recreated
 * there still resolves without touching any local config.
 */
const LANE_PURPOSE_RE = /hermes lane\s*[·.]\s*discord\s+(\d+)/i;

/**
 * Translate a mirrored Discord id into the sessionKey that Discord lane uses.
 *
 * Must stay identical to discord.ts's own choice: a listed CHANNEL is keyed by
 * its workspace, anything else is a thread keyed by id. Diverge and a Mattermost
 * post opens a second, empty brain beside the real one.
 */
export function discordLaneKey(
  discordChatId: string,
  discordChannelDirectories: Record<string, string> | undefined,
): string {
  const channelCwd = discordChannelDirectories?.[discordChatId];
  return channelCwd ? workspaceKey(channelCwd) : threadKey("discord", discordChatId);
}

/**
 * The lane map of the RUNNING gateway.
 *
 * Egress must resolve a channel to the same sessionKey intake did, or every
 * reply is refused by its own ownership gate. The map is built from the server
 * at start-up, so it cannot live in settings.json — this module-level cache is
 * how the two halves share it.
 */
let activeLaneKeys: Record<string, string> = {};

export function setActiveMattermostLaneKeys(keys: Record<string, string>): void {
  activeLaneKeys = keys;
}

export function getActiveMattermostLaneKeys(): Record<string, string> {
  return activeLaneKeys;
}

/**
 * Read every channel of the given teams and map channel_id → sessionKey for the
 * ones carrying a lane marker. Built once at start-up; a channel created later
 * simply falls back to workspaceKey(cwd) until the next restart.
 */
export async function buildMattermostLaneMap(
  config: Pick<
    MattermostGatewayConfig,
    "baseUrl" | "token" | "laneTeamIds" | "discordChannelDirectories"
  >,
): Promise<Record<string, string>> {
  const laneKeys: Record<string, string> = {};
  for (const teamId of config.laneTeamIds ?? []) {
    let page = 0;
    // 200 is Mattermost's per_page ceiling; loop until a short page ends it.
    for (;;) {
      const channels = await callMattermost<Array<{ id: string; purpose?: string }>>(
        config,
        `/teams/${teamId}/channels?page=${page}&per_page=200`,
      );
      for (const ch of channels) {
        const m = LANE_PURPOSE_RE.exec(ch.purpose ?? "");
        if (m?.[1]) laneKeys[ch.id] = discordLaneKey(m[1], config.discordChannelDirectories);
      }
      if (channels.length < 200) break;
      page += 1;
    }
  }
  return laneKeys;
}

/**
 * Back-fill posts a downed socket missed, oldest first.
 *
 * `since` is exclusive-ish on the server side and the inbox de-dups on
 * message_id anyway, so a small overlap with the live socket is harmless and
 * strictly safer than a gap.
 */
async function backfillChannel(
  config: MattermostGatewayConfig,
  channelId: string,
  since: number,
): Promise<MattermostPost[]> {
  const res = await callMattermost<{ order: string[]; posts: Record<string, MattermostPost> }>(
    config,
    `/channels/${channelId}/posts?since=${since}`,
  );
  return res.order
    .map((id) => res.posts[id])
    .filter((p): p is MattermostPost => Boolean(p))
    .sort((a, b) => a.create_at - b.create_at);
}

/**
 * Start the Mattermost websocket gateway.
 *
 * @param config       Bot config (baseUrl, token, allowlist, channel map)
 * @param sendInbound  Broker push callback — called for each accepted post
 * @param db           Optional: open inbox DB for logMessage; skipped if absent
 * @param cwd          Workspace root for cursor persistence (default cwd)
 */
export async function startMattermostGateway(
  config: MattermostGatewayConfig,
  sendInbound: MattermostSendInbound,
  db?: Database,
  cwd?: string,
): Promise<void> {
  const workCwd = cwd ?? process.cwd();

  const identity: MattermostBotIdentity = { id: null, username: null };
  try {
    const me = await callMattermost<{ id: string; username: string }>(config, "/users/me");
    identity.id = me.id;
    identity.username = me.username;
    console.log(`  Mattermost bot: @${me.username} (${me.id})`);
  } catch (err) {
    // Without an identity we cannot tell our own posts apart from a user's, and
    // ingesting our own posts is an infinite self-reply loop. Refuse to start.
    console.error(`[Mattermost] /users/me failed: ${err instanceof Error ? err.message : err}`);
    throw err;
  }

  if ((config.laneTeamIds ?? []).length > 0) {
    try {
      const laneKeys = await buildMattermostLaneMap(config);
      config.laneKeys = { ...laneKeys, ...(config.laneKeys ?? {}) };
      setActiveMattermostLaneKeys(config.laneKeys);
      console.log(`  Mattermost mirrored lanes: ${Object.keys(laneKeys).length}`);
    } catch (err) {
      // Non-fatal: without the map every channel is its own workspace lane,
      // which is wrong but not broken. Losing inbound entirely would be worse.
      console.error(
        `[Mattermost] lane map build failed: ${err instanceof Error ? err.message : err}; channels fall back to workspace lanes`,
      );
    }
  }

  console.log("Mattermost bot started (websocket)");
  console.log(
    `  Allowed users: ${config.allowedUserIds.length === 0 ? "none (fail-closed)" : config.allowedUserIds.join(", ")}`,
  );

  const since = await readSince(workCwd);
  let running = true;
  const stopThisGateway = (): void => {
    running = false;
  };
  gatewayStops.add(stopThisGateway);
  installGatewaySignalHandlers();

  /** Shared by the live socket and the back-fill: one post → inbox. */
  const ingest = async (posted: MattermostPosted): Promise<void> => {
    const inbound = mattermostPostToInbound(posted, identity.id, config);
    if (!inbound) return;

    if (posted.channelType !== "D" && !resolveRespondToAll(posted.post.channel_id, config)) {
      const threadRootIsOurs = await isOurThread(config, posted, identity.id);
      if (!channelTriggerReason(posted, identity, threadRootIsOurs)) return;
    }

    const record = await sendInbound(inbound.sessionKey, inbound.content, inbound.meta);
    if (db && record.inserted) {
      logMessage(db, {
        source: "mattermost",
        chatId: inbound.meta.chat_id,
        sessionKey: inbound.sessionKey,
        direction: "in",
        content: inbound.content,
        ts: Date.now(),
      });
    }
    // Only advance the watermark AFTER the row is durably in the inbox: a crash
    // between the two must replay the post, not skip it.
    const prev = since[posted.post.channel_id] ?? 0;
    if (posted.post.create_at > prev) {
      since[posted.post.channel_id] = posted.post.create_at;
      await writeSince(workCwd, since);
    }
  };

  let attempt = 0;
  while (running) {
    try {
      await runSocket(config, identity, since, workCwd, ingest, () => running);
      attempt = 0;
    } catch (err) {
      if (!running) break;
      attempt += 1;
      const wait = Math.min(RECONNECT_BASE_MS * 2 ** (attempt - 1), RECONNECT_MAX_MS);
      console.error(
        `[Mattermost] socket died (attempt ${attempt}): ${err instanceof Error ? err.message : err}; reconnecting in ${Math.round(wait / 1000)}s`,
      );
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  gatewayStops.delete(stopThisGateway);
}

/**
 * Is this post a reply inside a thread the bot itself started or spoke in?
 * Needs an API call, which is why `channelTriggerReason` takes the answer
 * rather than computing it.
 */
async function isOurThread(
  config: MattermostGatewayConfig,
  posted: MattermostPosted,
  botUserId: string | null,
): Promise<boolean> {
  const root = posted.post.root_id;
  if (!root || !botUserId) return false;
  try {
    const thread = await callMattermost<{ posts: Record<string, MattermostPost> }>(
      config,
      `/posts/${root}/thread`,
    );
    return Object.values(thread.posts).some((p) => p.user_id === botUserId);
  } catch {
    return false;
  }
}

/**
 * The keepalive frame, as Mattermost's own web client sends it. The server
 * answers `{status: "OK", seq_reply, data: {text: "pong"}}` — a frame with no
 * `event`, so it re-arms the idle timer and is otherwise ignored.
 */
export function mattermostPingFrame(seq: number): string {
  return JSON.stringify({ seq, action: "ping" });
}

/**
 * One socket lifetime: connect, authenticate, back-fill the gap, then stream
 * until the socket closes or goes silent. Resolves on a clean stop; throws so
 * the caller's backoff handles anything else.
 */
function runSocket(
  config: MattermostGatewayConfig,
  identity: MattermostBotIdentity,
  since: SinceCursor,
  workCwd: string,
  ingest: (posted: MattermostPosted) => Promise<void>,
  isRunning: () => boolean,
): Promise<void> {
  const wsUrl = `${config.baseUrl.replace(/^http/, "ws")}/api/v4/websocket`;

  return new Promise<void>((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let pingTimer: ReturnType<typeof setInterval> | undefined;
    // Client→server frame numbering, shared by the auth challenge and the pings.
    let nextSeq = 1;
    // Serialise ingest: two overlapping handlers would interleave writeSince.
    let queue: Promise<void> = Promise.resolve();

    const finish = (err?: Error): void => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      if (pingTimer) clearInterval(pingTimer);
      try {
        ws.close();
      } catch {
        // Already closing; nothing to salvage.
      }
      err ? reject(err) : resolve();
    };

    const armIdle = (): void => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () => finish(new Error("no traffic for 75s — assuming dead socket")),
        WS_IDLE_TIMEOUT_MS,
      );
    };

    ws.onopen = () => {
      // Header-free auth: the frame the Mattermost web client itself sends.
      ws.send(
        JSON.stringify({
          seq: nextSeq++,
          action: "authentication_challenge",
          data: { token: config.token },
        }),
      );
      armIdle();
    };

    ws.onmessage = (ev: MessageEvent) => {
      armIdle();
      if (!isRunning()) return finish();

      let raw: MattermostPostedEvent;
      try {
        raw = JSON.parse(String(ev.data)) as MattermostPostedEvent;
      } catch {
        return;
      }

      if (raw.event === "hello") {
        console.log("  Mattermost websocket authenticated");
        // Pings only once authenticated — the server rejects anything else
        // before that. Each pong is a frame, which is the whole point.
        if (!pingTimer) {
          pingTimer = setInterval(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            try {
              ws.send(mattermostPingFrame(nextSeq++));
            } catch {
              // A socket that cannot carry a ping will not carry a pong either;
              // the idle timer notices.
            }
          }, WS_PING_INTERVAL_MS);
        }
        // The gap: everything posted while we were disconnected. Do it here,
        // not at connect, so we only back-fill on a socket the server accepted.
        queue = queue.then(async () => {
          for (const [channelId, watermark] of Object.entries(since)) {
            const from = watermark || Date.now() - COLD_START_LOOKBACK_MS;
            try {
              for (const post of await backfillChannel(config, channelId, from)) {
                await ingest({
                  post,
                  // A back-filled post has no envelope, so re-derive what the
                  // gates need. Mentions come back empty: the text gate in
                  // channelTriggerReason still catches an @-mention.
                  channelType: config.channelDirectories[channelId] ? "O" : "D",
                  channelName: "",
                  // No envelope on a back-fill, so no team_id. Harmless: the
                  // lane key comes from laneKeys, which is keyed by channel.
                  teamId: "",
                  senderName: "",
                  mentions: [],
                });
              }
            } catch (err) {
              console.error(
                `[Mattermost] backfill ${channelId} failed: ${err instanceof Error ? err.message : err}`,
              );
            }
          }
        });
        return;
      }

      const posted = parsePostedEvent(raw);
      if (!posted) return;
      queue = queue.then(() =>
        ingest(posted).catch((err) => {
          // A failed ingest must NOT advance the watermark — it never got that
          // far — so the post replays on the next back-fill.
          console.error(
            `[Mattermost] ingest failed: ${err instanceof Error ? err.message : err}`,
          );
        }),
      );
    };

    ws.onerror = () => finish(new Error("websocket error"));
    ws.onclose = (ev: CloseEvent) =>
      isRunning()
        ? finish(new Error(`websocket closed (${ev.code} ${ev.reason || "no reason"})`))
        : finish();

    void identity;
    void workCwd;
  });
}
