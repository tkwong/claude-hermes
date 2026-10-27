/**
 * Telegram inbound gateway: getUpdates long-poll → broker inbound.
 *
 * Text + file ingress. Attachments (document / photo / voice / video / audio /
 * video_note / animation / sticker) are downloaded via getFile into
 * `<hermesDir>/inbox/telegram/` and their local paths are handed to the lane,
 * mirroring the Discord attachment path.
 *
 * Design contract (Task 5):
 *   - `telegramMessageToInbound` and `isTelegramAllowed` are PURE functions
 *     that take config as a PARAMETER so they are unit-testable without any
 *     live config. Do NOT call `getSettings().telegram` inside them.
 *   - The getUpdates loop (`startTelegramGateway`) also takes config + a
 *     `sendInbound`-style push callback as parameters; Task 6 wires the real
 *     `getSettings().telegram` + the broker push into it.
 *   - Offset is persisted to `<hermesDir>/telegram-offset.json` (Task 3
 *     #18-equivalent gap recovery); resumed on boot.
 */

import { writeFile, readFile, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { join, extname } from "node:path";
import { existsSync } from "node:fs";
import { getSettings } from "../config";
import { hermesDir, telegramInboxDir } from "../paths";
import { transcribeAudioToText } from "../whisper";
import { workspaceKey } from "../router/session-key";
import { resolveGroupCwd } from "./telegram-egress";
import { isLaneAllowedForUser, laneDenialReason, type UserLanes } from "../user-lanes";
import {
  buildOwnerNotification,
  describeRequester,
  recordAccessRequest,
} from "../access-requests";
import type { InboxMeta } from "../broker/inbox";
import { logMessage } from "../broker/inbox";
import type { Database } from "bun:sqlite";

// ---------------------------------------------------------------------------
// Types (v1 subset — only the fields the text path reads)
// ---------------------------------------------------------------------------

export interface TelegramUser {
  id: number;
  first_name: string;
  username?: string;
}

/** A single size variant of a photo. Telegram sends an ascending-size array. */
export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  width?: number;
  height?: number;
}

/** Shared shape of every non-photo attachment (document/voice/video/audio/...). */
export interface TelegramFileObject {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  reply_to_message?: { message_id?: number; from?: TelegramUser };
  // `title` is only present for group / supergroup / channel chats. Captured
  // for access requests so an operator reading `hermes access list` sees WHERE
  // the stranger turned up, not just a bare negative chat id.
  chat: { id: number; type: string; title?: string };
  message_thread_id?: number;
  text?: string;
  caption?: string;
  entities?: Array<{
    type: "mention" | "bot_command" | string;
    offset: number;
    length: number;
  }>;
  caption_entities?: Array<{
    type: "mention" | "bot_command" | string;
    offset: number;
    length: number;
  }>;
  // Attachments. `photo` is an ascending-size array; everything else is single.
  document?: TelegramFileObject;
  photo?: TelegramPhotoSize[];
  voice?: TelegramFileObject;
  video?: TelegramFileObject;
  audio?: TelegramFileObject;
  video_note?: TelegramFileObject;
  animation?: TelegramFileObject;
  sticker?: TelegramFileObject;
}

interface TelegramMyChatMemberUpdate {
  chat: { id: number; type: string; title?: string };
  from: TelegramUser;
  old_chat_member: { status: string };
  new_chat_member: { user: TelegramUser; status: string };
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  edited_channel_post?: TelegramMessage;
  my_chat_member?: TelegramMyChatMemberUpdate;
  callback_query?: TelegramCallbackQuery;
}

interface TelegramMe {
  id: number;
  username?: string;
  can_read_all_group_messages?: boolean;
}

// ---------------------------------------------------------------------------
// Config shape (subset passed by Task 6 wiring; no getSettings() here)
// ---------------------------------------------------------------------------

export interface TelegramGatewayConfig {
  /** Bot API token */
  token: string;
  /** User ids allowed to send messages; empty = fail-closed (reject all) */
  allowedUserIds: number[];
  groupAllowedUserIds?: Record<string, number[]>;
  /**
   * Per-user lane ACL (see src/user-lanes.ts). Checked AFTER allowedUserIds and
   * against the RESOLVED cwd, so it narrows an already-allowed user rather than
   * replacing the allowlist. Absent map / absent entry = unchanged behaviour.
   * Inherited by every legacy gateway — that is what stops a scoped user from
   * reaching a mapped group through a legacy bot.
   */
  userLanes?: UserLanes;
  /** chatId (as string, may be negative) → cwd mapping for group lanes */
  groupDirectories: Record<string, string>;
  /**
   * Full same-brain mode: when true, the bot handles EVERY group message from
   * an allowlisted user, not just @-mentions / `/commands` / replies-to-bot.
   * The allowlist still gates WHO (only allowlisted users' messages are
   * processed). Default (false) = the conservative mention/command/reply gate.
   */
  respondToAllGroupMessages?: boolean;
  /**
   * Per-group override of `respondToAllGroupMessages`, keyed by chat_id string
   * (same key space as `groupDirectories`). An entry always wins over the
   * global flag — `true` opts ONE group into same-brain mode while the rest
   * keep the mention gate, `false` opts one group out of a global `true`.
   * Absent key = the global flag. See `resolveRespondToAll`.
   */
  groupRespondToAll?: Record<string, boolean>;
  /**
   * legacyBots (TEMPORARY): this gateway serves a legacy per-project bot
   * hard-bound to ONE project cwd. When set, DMs resolve to this cwd (instead
   * of the daemon-cwd fallback) and an UNMAPPED group also resolves here — a
   * legacy bot only lives in its own team group, so bot membership is the
   * trust boundary and the #87(b) unmapped-group skip is bypassed. Mapped
   * groups still win via groupDirectories. Absent = existing behavior.
   */
  defaultCwd?: string;
  /**
   * legacyBots (TEMPORARY): per-bot offset-file key — the gateway persists its
   * getUpdates offset to `telegram-offset-<key>.json` instead of the shared
   * fixed filename, so N gateways never clobber each other's resume position.
   */
  offsetKey?: string;
  /**
   * Live provider for `groupDirectories` — start.ts wires
   * `() => getSettings().telegram.groupDirectories`. When present, the poll
   * loop resolves the map through it on every inbound message instead of the
   * value captured when the gateway started, so a group ADDED to settings.json
   * takes effect on the next 30s hot-reload with no daemon restart.
   * Absent (tests, embedders) = the captured map, exactly as before.
   */
  liveGroupDirectories?: () => Record<string, string>;
  /**
   * Live provider for `groupRespondToAll` — start.ts wires
   * `() => getSettings().telegram.groupRespondToAll`. Same contract and same
   * reason as `liveGroupDirectories`: flipping one group into (or out of)
   * same-brain mode is a per-group setting edit, and must land on the next 30s
   * hot-reload rather than needing a daemon restart.
   */
  liveGroupRespondToAll?: () => Record<string, boolean>;
  /**
   * Live provider for `userLanes` — start.ts wires
   * `() => getSettings().telegram.userLanes`. Same contract as the two above,
   * and it matters more here than for either: revoking an outsider's access
   * must not require a daemon restart, because a restart kills every live lane.
   * Absent (tests, embedders) = the captured map.
   */
  liveUserLanes?: () => UserLanes | undefined;
  /**
   * Live provider for `allowedUserIds` — start.ts wires
   * `() => getSettings().telegram.allowedUserIds`. Same reason as
   * `liveUserLanes`, one level up: onboarding a new outside user (or cutting
   * one off) must not cost a daemon restart, because a restart kills every live
   * lane. Ingress was the last boot-frozen half of this — EGRESS has always
   * read `getSettings()` at call time and Discord re-reads its allowlist per
   * event, so a frozen ingress list meant the two sides could disagree about
   * who is allowed for as long as the daemon stayed up.
   * Absent (tests, embedders) = the captured list.
   */
  liveAllowedUserIds?: () => number[];
}

/**
 * Per-message config snapshot with the LIVE settings swapped in: the per-group
 * maps (`groupDirectories` + `groupRespondToAll`) and both access-control
 * fields (`userLanes` + `allowedUserIds`).
 *
 * Why: a gateway holds its config for its whole lifetime, so ingress saw a
 * boot-frozen map while EGRESS already read live (telegram-egress.ts
 * `buildEgressCfg`). Reading live on both sides is what keeps intake and reply
 * resolving a chat to the SAME cwd (#87(a) sessionKey parity) — a frozen
 * ingress map would diverge from egress the moment settings.json changed.
 *
 * Free: the daemon's hot-reload loop re-reads settings.json every 30s
 * regardless; this only adds an in-memory lookup per inbound message.
 *
 * `token` / `defaultCwd` / `offsetKey` stay as captured — those are per-gateway
 * identity (a legacy bot's own token, project and offset file), not settings a
 * hot-reload could mean anything by. A legacy bot's OWN allowlist also stays
 * captured, because `buildLegacyGatewayConfigs` hands the live provider only to
 * bots that inherit the main list. Every live field falls back to its captured
 * value if no provider is wired or the provider throws (e.g. settings not
 * loaded in a unit test).
 */
export function withLiveGroupSettings<
  T extends {
    allowedUserIds?: number[];
    groupDirectories: Record<string, string>;
    groupRespondToAll?: Record<string, boolean>;
    userLanes?: UserLanes;
    liveAllowedUserIds?: () => number[];
    liveGroupDirectories?: () => Record<string, string>;
    liveGroupRespondToAll?: () => Record<string, boolean>;
    liveUserLanes?: () => UserLanes | undefined;
  },
>(config: T): T {
  let out = config;
  if (config.liveAllowedUserIds) {
    try {
      const live = config.liveAllowedUserIds();
      // Array.isArray, not truthiness: `[]` is the meaningful fail-closed
      // "reject everyone" state and must be taken, while a provider returning
      // undefined/null is a broken provider and must not blank the allowlist.
      if (Array.isArray(live)) out = { ...out, allowedUserIds: live };
    } catch {
      /* keep the captured list */
    }
  }
  if (config.liveGroupDirectories) {
    try {
      const live = config.liveGroupDirectories();
      if (live) out = { ...out, groupDirectories: live };
    } catch {
      /* keep the captured map */
    }
  }
  if (config.liveGroupRespondToAll) {
    try {
      const live = config.liveGroupRespondToAll();
      if (live) out = { ...out, groupRespondToAll: live };
    } catch {
      /* keep the captured map */
    }
  }
  if (config.liveUserLanes) {
    try {
      // Unlike the two above, an `undefined` result is TAKEN, not skipped:
      // undefined is the real "no ACL configured" state, so deleting the
      // userLanes block from settings.json un-scopes on the next hot-reload
      // instead of silently needing a restart (a restart kills every lane).
      // A THROW still keeps the captured map — that is a broken provider, not
      // a deliberate removal, and must not widen access by accident.
      out = { ...out, userLanes: config.liveUserLanes() };
    } catch {
      /* keep the captured map */
    }
  }
  if (config.liveAllowedUserIds) {
    try {
      const live = config.liveAllowedUserIds();
      // An EMPTY array is taken deliberately: `isTelegramAllowed` is
      // fail-closed on empty, so emptying the list in settings.json revokes
      // everyone on the next hot-reload. Narrowing access is the safe
      // direction, and egress already behaves exactly this way.
      // Anything that is NOT an array (or a throw) keeps the captured list —
      // that is a broken read, not a deliberate revocation, so it must not
      // widen access, and `undefined` would make `isTelegramAllowed` throw on
      // `.length` and take the whole poll loop with it.
      if (Array.isArray(live)) out = { ...out, allowedUserIds: live };
    } catch {
      /* keep the captured allowlist */
    }
  }
  return out;
}

/**
 * Should this group chat be handled in full same-brain mode (every message from
 * an allowlisted user), or only on the mention/command/reply trigger?
 *
 * Precedence: a `groupRespondToAll` entry for this exact chat_id ALWAYS wins,
 * then the global `respondToAllGroupMessages`, then false. That single rule
 * gives both directions with one map — opt ONE group in while the rest stay
 * gated (global false + `{"-100123": true}`), or opt ONE group out of a global
 * true (`{"-100123": false}`) — so no second "exceptions" list is ever needed.
 *
 * Pure: callers pass the live-refreshed snapshot from `withLiveGroupSettings`.
 */
export function resolveRespondToAll(
  chatId: number | string,
  config: { respondToAllGroupMessages?: boolean; groupRespondToAll?: Record<string, boolean> },
): boolean {
  const override = config.groupRespondToAll?.[String(chatId)];
  if (typeof override === "boolean") return override;
  return config.respondToAllGroupMessages === true;
}

// ---------------------------------------------------------------------------
// legacyBots gateway derivation (pure — start.ts maps over this to spin one
// extra gateway per configured legacy bot)
// ---------------------------------------------------------------------------

/**
 * Derive one TelegramGatewayConfig per telegram.legacyBots entry. Each legacy
 * gateway is the bot's own token hard-bound to its project cwd (defaultCwd),
 * inheriting the main gateway's groupDirectories + respondToAllGroupMessages;
 * a bot's own non-empty allowedUserIds wins, otherwise the main allowlist
 * gates WHO. offsetKey = label, falling back to the positional `legacy<index>`
 * (stable across restarts as long as config order holds — give bots labels).
 *
 * `liveGroupDirectories` is passed straight through so a legacy gateway picks
 * up a newly-mapped group on the same 30s hot-reload as the main one — a
 * mapped group must win over defaultCwd identically on every gateway, else two
 * bots would disagree about which lane owns a chat.
 *
 * `liveAllowedUserIds` is the one provider NOT passed straight through: a bot
 * with its own non-empty allowedUserIds keeps that list frozen, because the
 * main gateway's provider would otherwise overwrite it on the first inbound
 * message. Bots that inherit the main allowlist get the live one.
 */
export function buildLegacyGatewayConfigs(
  tg: {
    allowedUserIds: number[];
    groupDirectories?: Record<string, string>;
    respondToAllGroupMessages?: boolean;
    groupRespondToAll?: Record<string, boolean>;
    userLanes?: UserLanes;
    legacyBots?: Array<{ token: string; cwd: string; label?: string; allowedUserIds?: number[]; groupAllowedUserIds?: Record<string, number[]> }>;
  },
  liveGroupDirectories?: () => Record<string, string>,
  liveGroupRespondToAll?: () => Record<string, boolean>,
  liveUserLanes?: () => UserLanes | undefined,
  liveAllowedUserIds?: () => number[],
): TelegramGatewayConfig[] {
  return (tg.legacyBots ?? []).map((bot, index) => ({
    token: bot.token,
    allowedUserIds: bot.groupAllowedUserIds !== undefined
      ? bot.allowedUserIds ?? [] : bot.allowedUserIds?.length ? bot.allowedUserIds : tg.allowedUserIds,
    groupAllowedUserIds: bot.groupAllowedUserIds,
    // The main map, deliberately NOT per-bot: a legacy gateway inherits
    // `groupDirectories` (below), so without inheriting the ACL too, a scoped
    // user could reach any mapped group simply by talking to a legacy bot —
    // the exact hole the ACL is meant to close.
    userLanes: tg.userLanes,
    groupDirectories: tg.groupDirectories ?? {},
    respondToAllGroupMessages: tg.respondToAllGroupMessages,
    groupRespondToAll: tg.groupRespondToAll ?? {},
    defaultCwd: bot.cwd,
    offsetKey: bot.label ?? `legacy${index}`,
    liveGroupDirectories,
    liveGroupRespondToAll,
    liveUserLanes,
    // Conditional, unlike every other provider: a bot with its OWN allowlist
    // (resolved above) must keep it, so it gets no live provider at all.
    // Wiring the main one unconditionally would silently replace that bot's
    // allowlist with the main list on its first inbound message.
    liveAllowedUserIds: bot.groupAllowedUserIds !== undefined || bot.allowedUserIds?.length
      ? undefined : liveAllowedUserIds,
  }));
}

// ---------------------------------------------------------------------------
// Offset persistence (gap recovery: #18-equivalent)
// ---------------------------------------------------------------------------

const OFFSET_FILE = "telegram-offset.json";

/**
 * Resolve the offset filename for a gateway. No key (the main bot) keeps the
 * historical fixed name so existing deployments resume seamlessly; a keyed
 * gateway (one per telegram.legacyBots entry) gets its own
 * `telegram-offset-<key>.json` so N gateways in one process never clobber each
 * other's resume position. The key is sanitized to [a-zA-Z0-9_-] (it comes from
 * operator config — the bot label — but a filename must never be able to
 * traverse out of the hermes dir); disallowed chars become "-" so a non-empty
 * key always yields a non-empty, distinct-from-main filename.
 */
function offsetFileName(key?: string): string {
  if (key === undefined) return OFFSET_FILE;
  const sanitized = key.replace(/[^a-zA-Z0-9_-]/g, "-");
  return `telegram-offset-${sanitized}.json`;
}

/** Read the persisted getUpdates offset; 0 on any error (safe restart). */
export async function readOffset(cwd?: string, key?: string): Promise<number> {
  try {
    const path = join(hermesDir(cwd ?? process.cwd()), offsetFileName(key));
    const raw = await readFile(path, "utf8");
    const { offset } = JSON.parse(raw) as { offset?: unknown };
    return typeof offset === "number" && Number.isFinite(offset) ? offset : 0;
  } catch {
    return 0;
  }
}

/** Persist the current getUpdates offset (best-effort; never throws). */
export async function writeOffset(offset: number, cwd?: string, key?: string): Promise<void> {
  try {
    const path = join(hermesDir(cwd ?? process.cwd()), offsetFileName(key));
    await writeFile(path, JSON.stringify({ offset }), "utf8");
  } catch {
    // best-effort — a lost offset means a gap on next restart, not a crash
  }
}

// ---------------------------------------------------------------------------
// Bot API (zero external deps, raw fetch)
// ---------------------------------------------------------------------------

const API_BASE = "https://api.telegram.org/bot";

// #68: every gateway call gets an abort deadline. A half-open socket after
// macOS sleep/wake left the bare fetch waiting on OS TCP timeouts indefinitely —
// Telegram intake went silently mute with zero log output (telegram-egress.ts
// already did this; the inbound gateway had no timeout at all). getUpdates
// long-polls with timeout:30, so its deadline gets a margin on top.
const CALL_TIMEOUT_MS = 15_000;
const LONG_POLL_TIMEOUT_MS = 45_000;

// --- Telegram poll watchdog: self-recovery for a persistently-dead gateway ---
//
// 2026-08-30: the getUpdates loop logged 3660 "operation timed out" lines in one
// day and escalated ZERO times. The Discord REST pool has had self-recovery since
// the 2026-06-10 outage (discord-api.ts); this loop had nothing — and #68's
// "exponential backoff on consecutive poll errors" was never armed either
// (`pollFailures` was reset on success but NEVER incremented, so every failure
// slept a flat 5s forever). Both are fixed here.
//
// Mirrors discord-api.ts exactly: count CONSECUTIVE network/timeout failures — a
// received HTTP response of ANY status resets the count, because it proves the
// connection works — and past a threshold fire `onPersistentFailure` once.
// start.ts wires that to the same restart-guard + self-exit path.
//
// NOTE: legacyBots runs N gateways in ONE process sharing this module state. That
// is deliberate: they share one network, so any bot's success is evidence the
// transport is alive, and N bots failing together trips the threshold sooner.
const DEFAULT_TELEGRAM_FAILURE_THRESHOLD = 12;
// Poll cadence is far slower than Discord REST traffic: one failure costs up to a
// 45s abort deadline plus up to 60s of backoff, so consecutive failures can land
// ~105s apart. The gap-reset must sit comfortably above that, or a genuine wedge
// would keep resetting its own counter and never trip. (Discord's is 120_000, but
// its calls are seconds apart.)
const TELEGRAM_FAILURE_GAP_RESET_MS = 300_000;
let tgNetFailures = 0;
let tgLastFailureAt = 0;
let tgWatchdogThreshold = DEFAULT_TELEGRAM_FAILURE_THRESHOLD;
let tgWatchdogHook: ((consecutive: number) => void) | null = null;
let tgRecoveredHook: (() => void) | null = null;
let tgWatchdogFired = false;
let tgWatchdogNow: () => number = Date.now;

/** Register the self-recovery hook + (optional) threshold. Called once at boot. */
export function configureTelegramWatchdog(opts: {
  threshold?: number;
  onPersistentFailure?: ((consecutive: number) => void) | null;
  /**
   * Fired when a poll succeeds after >=1 consecutive failure. onPersistentFailure
   * says "the gateway went down"; this is the other edge, and without it a
   * suppressed trip leaves its degraded sentinel behind for the process's life.
   */
  onRecovered?: (() => void) | null;
  /** Clock injection for deterministic gap-reset tests. */
  now?: () => number;
}): void {
  if (opts.threshold !== undefined) tgWatchdogThreshold = opts.threshold;
  if (opts.onPersistentFailure !== undefined) tgWatchdogHook = opts.onPersistentFailure;
  if (opts.onRecovered !== undefined) tgRecoveredHook = opts.onRecovered;
  if (opts.now !== undefined) tgWatchdogNow = opts.now;
}

/** Fire the recovery hook. Exported so the poll loop's edge is unit-testable. */
export function notifyTelegramRecovered(): void {
  const hook = tgRecoveredHook;
  if (!hook) return;
  try {
    hook();
  } catch (err) {
    console.error(`[Telegram] onRecovered hook threw: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Re-arm the one-shot latch after a SUPPRESSED trip (restart-storm brake), so the
 * self-exit path can fire again once the brake's rolling window has decayed.
 * Same rationale as rearmRestWatchdog() in discord-api.ts: the brake deliberately
 * does not record a suppressed trip so the count can decay, but that intent is
 * unreachable while the latch stays set for the process's life.
 */
export function rearmTelegramWatchdog(): void {
  tgWatchdogFired = false;
  tgNetFailures = 0;
  tgLastFailureAt = 0;
}

/** Reset to neutral (counter 0, default threshold, no hook). For tests. */
export function resetTelegramWatchdog(): void {
  tgNetFailures = 0;
  tgLastFailureAt = 0;
  tgWatchdogThreshold = DEFAULT_TELEGRAM_FAILURE_THRESHOLD;
  tgWatchdogHook = null;
  tgWatchdogFired = false;
  tgWatchdogNow = Date.now;
  tgRecoveredHook = null;
}

/** Consecutive network-failure count (tests / diagnostics). */
export function telegramWatchdogFailures(): number {
  return tgNetFailures;
}

function reportTelegramSuccess(): void {
  tgNetFailures = 0;
  // A received response ends the wedge EPISODE, so the one-shot latch drops too.
  tgWatchdogFired = false;
}

function reportTelegramNetworkFailure(): void {
  const t = tgWatchdogNow();
  // "Consecutive" means rapid succession. A sleep boundary between failures (no
  // attempts possible while suspended) must not chain them into one wedge.
  if (tgLastFailureAt > 0 && t - tgLastFailureAt > TELEGRAM_FAILURE_GAP_RESET_MS) {
    tgNetFailures = 0;
  }
  tgLastFailureAt = t;
  tgNetFailures += 1;
  if (tgNetFailures >= tgWatchdogThreshold && !tgWatchdogFired && tgWatchdogHook) {
    tgWatchdogFired = true;
    try {
      tgWatchdogHook(tgNetFailures);
    } catch {
      // a throwing hook must not mask the original network error
    }
  }
}

/**
 * #68's intended backoff, actually armed: 5s -> 10s -> 20s -> 40s -> 60s cap.
 *
 * The cap must stay below TELEGRAM_FAILURE_GAP_RESET_MS minus the poll deadline,
 * or a wedged gateway could never chain enough consecutive failures to trip the
 * watchdog (60s + 45s = 105s < 300s).
 */
export function pollBackoffMs(failures: number): number {
  const step = Math.min(Math.max(failures, 1) - 1, 4);
  return Math.min(60_000, 5000 * 2 ** step);
}

export async function callApi<T>(
  token: string,
  method: string,
  body?: Record<string, unknown>,
  timeoutMs: number = CALL_TIMEOUT_MS,
  // Test seam only — production always uses the global fetch. Mirrors
  // discord-api.ts's `watchdogFetch(f, ...)` so the watchdog can be driven
  // deterministically without touching the network.
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  let res: Response;
  try {
    res = await fetchImpl(`${API_BASE}${token}/${method}`, {
      method: "POST",
    // Connection: close — never pool. A pooled conn that dies during a held
    // long-poll (NAT idle-reap / sleep-wake) poisons every later call on it
    // ("socket closed unexpectedly" / instant "operation timed out"): the
    // 2026-07-18 outage where intake was 100% dead across boots while a fresh
    // process reached the API instantly. One TLS handshake per ≤15s poll is noise.
      headers: { "Content-Type": "application/json", Connection: "close" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    // fetch threw (connect refused / DNS / the abort deadline) — the wedge
    // signature. Count it; past the threshold the watchdog escalates.
    reportTelegramNetworkFailure();
    throw err;
  }
  // A received response of ANY status proves the connection works, so clear the
  // wedge counter. A 4xx/5xx is Telegram talking to us — not a dead transport.
  reportTelegramSuccess();
  if (!res.ok) {
    throw new Error(`Telegram API ${method}: ${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

/** Send a plain-text message (no HTML parse_mode for v1). */
export async function sendMessage(token: string, chatId: number, text: string, threadId?: number): Promise<void> {
  const MAX_LEN = 4096;
  for (let i = 0; i < text.length; i += MAX_LEN) {
    await callApi(token, "sendMessage", {
      chat_id: chatId,
      text: text.slice(i, i + MAX_LEN),
      ...(threadId !== undefined ? { message_thread_id: threadId } : {}),
    });
  }
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

function normalizeTelegramText(text: string): string {
  // Replace Unicode dashes with ASCII hyphen
  return text.replace(/[‐-―−]/g, "-");
}

function getMessageText(message: TelegramMessage): string {
  if (message.text) return normalizeTelegramText(message.text);
  if (message.caption) return normalizeTelegramText(message.caption);
  return "";
}

function getMessageEntities(message: TelegramMessage) {
  return message.entities ?? message.caption_entities ?? [];
}

function extractTelegramCommand(text: string): string | null {
  const firstToken = text.trim().split(/\s+/, 1)[0];
  if (!firstToken.startsWith("/")) return null;
  return firstToken.split("@", 1)[0].toLowerCase();
}

/**
 * Everything after the leading command token, trimmed — the `<lane>` selector of
 * `/peek <lane>`. Kept SEPARATE from extractTelegramCommand, which deliberately
 * throws the rest of the line away (first token only, @bot stripped, lowercased)
 * so that command matching stays exact.
 */
export function extractTelegramCommandArg(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const rest = trimmed.slice(trimmed.split(/\s+/, 1)[0].length).trim();
  return rest.length > 0 ? rest : null;
}

/**
 * Daemon-control slash-commands. On Discord these are native slash-command
 * INTERACTIONS handled daemon-side (resetLane / compactCurrentSession / lane
 * status / peek). Telegram delivers them as plain text, so they are intercepted
 * here and executed against the broker supervisor via the gateway's
 * onDaemonCommand hook rather than forwarded to the model as a <command-name>
 * prompt it can only pretend to satisfy (#90).
 */
const TELEGRAM_DAEMON_COMMANDS = new Set(["/reset", "/compact", "/status", "/peek", "/watch", "/model"]);

/** The reply sent when a daemon-control command is intercepted (#90). */
export const TELEGRAM_DAEMON_COMMAND_NOTICE =
  "The /reset, /compact and /status commands aren't supported on Telegram yet — use Discord for those for now.";

/** True if `text`'s leading token is a daemon-control command (/reset /compact /status /peek /watch). */
export function isTelegramDaemonCommand(text: string, botUsername?: string | null): boolean {
  const firstToken = text.trim().split(/\s+/, 1)[0] ?? "";
  const scopedBot = firstToken.includes("@") ? firstToken.split("@", 2)[1]?.toLowerCase() : undefined;
  if (scopedBot && botUsername && scopedBot !== botUsername.toLowerCase()) return false;
  const cmd = extractTelegramCommand(text);
  return cmd !== null && TELEGRAM_DAEMON_COMMANDS.has(cmd);
}

function isTelegramScopedCommand(text: string): boolean {
  const firstToken = text.trim().split(/\s+/, 1)[0] ?? "";
  return firstToken.startsWith("/") && firstToken.includes("@");
}

function isTelegramCommandForOtherBot(text: string, botUsername: string | null): boolean {
  if (!botUsername || !isTelegramScopedCommand(text)) return false;
  const firstToken = text.trim().split(/\s+/, 1)[0] ?? "";
  return firstToken.split("@", 2)[1]?.toLowerCase() !== botUsername.toLowerCase();
}

// ---------------------------------------------------------------------------
// /peek + /watch — a snapshot of a lane's tmux pane, Telegram edition.
//
// Discord hides the pane behind an EPHEMERAL interaction reply (flags 64) —
// only the invoker sees it, which is what makes #89 (a raw pane can echo env
// vars / secrets) tolerable. Telegram has no ephemeral: a pane posted in a group
// is a terminal dump shown to every member, permanently, in the chat log. So the
// gate here is hard — the pane is emitted ONLY in a private chat, for both the
// bare and the `<lane>` form (a cross-lane pane is the more sensitive of the two).
// ---------------------------------------------------------------------------

/** A lane the supervisor knows about, as far as /peek is concerned. */
export interface TelegramPeekLane {
  sessionKey: string;
  cwd: string;
}

export interface TelegramPeekInput {
  /** The lane this chat maps to — used by the no-argument form. */
  sessionKey: string;
  /** Telegram chat.type; only "private" may receive a pane. */
  chatType: string;
  /** The `<lane>` selector, or null for "this chat's lane". */
  arg: string | null;
  capturePane: (sessionKey: string) => string | null;
  listLanes: () => TelegramPeekLane[];
}

/**
 * Pane tail kept. Telegram caps a message at 4096 chars; this leaves room for
 * the code fence, the header line and a multi-byte-safe margin.
 */
export const TELEGRAM_PEEK_TAIL_CHARS = 3600;

/** Refusal sent when /peek is used anywhere other than a private chat. */
export const TELEGRAM_PEEK_GROUP_NOTICE =
  "🔒 /peek only works in a DM — a terminal pane can echo secrets, and Telegram groups have no ephemeral replies. Message me directly and run it there.";

/** Cap on lanes listed back, so an ambiguous /peek can't blow the 4096 limit. */
const TELEGRAM_PEEK_LANE_LIST_MAX = 20;

function formatLaneList(lanes: TelegramPeekLane[], header: string): string {
  const shown = lanes.slice(0, TELEGRAM_PEEK_LANE_LIST_MAX);
  const lines = shown.map((l) => `• ${l.cwd}  (${l.sessionKey.slice(0, 12)})`);
  const more = lanes.length > shown.length ? `\n…and ${lanes.length - shown.length} more` : "";
  return `${header}\n${lines.join("\n")}${more}`;
}

/**
 * Build the reply for /peek + /watch. Pure: the supervisor is injected, so the
 * privacy gate and the selector logic are testable without a broker or a tmux.
 */
export function buildTelegramPeekReply(input: TelegramPeekInput): string {
  // Privacy gate FIRST — before any capture, so a group can't even race a pane.
  if (input.chatType !== "private") return TELEGRAM_PEEK_GROUP_NOTICE;

  let target = input.sessionKey;
  if (input.arg) {
    const q = input.arg.toLowerCase();
    const lanes = input.listLanes();
    const matches = lanes.filter(
      (l) => l.cwd.toLowerCase().includes(q) || l.sessionKey.toLowerCase().startsWith(q),
    );
    if (matches.length === 0) {
      return lanes.length === 0
        ? `No lane matches "${input.arg}" — no lanes are running right now.`
        : formatLaneList(lanes, `No lane matches "${input.arg}". Available lanes:`);
    }
    if (matches.length > 1) {
      return formatLaneList(matches, `"${input.arg}" matches ${matches.length} lanes — be more specific:`);
    }
    target = matches[0].sessionKey;
  }

  const pane = input.capturePane(target);
  if (!pane || pane.trim().length === 0) {
    return input.arg
      ? `Lane \`${target.slice(0, 12)}\` has no live pane to show yet.`
      : "No live lane for this chat yet — send me something first and it'll spin one up.";
  }

  return "```\n" + pane.slice(-TELEGRAM_PEEK_TAIL_CHARS) + "\n```";
}

/** Supervisor capabilities the daemon-command dispatcher needs, injected. */
export interface TelegramDaemonDeps {
  resetLane: (sessionKey: string) => Promise<void>;
  /** Lane state string, or null when the chat has no lane yet. */
  getLaneState: (sessionKey: string) => string | null;
  capturePane: (sessionKey: string) => string | null;
  listLanes: () => TelegramPeekLane[];
  modelLane: (input: {
    cwd: string;
    sessionKey: string;
    arg: string | null;
    includeChoices: boolean;
  }) => Promise<string>;
}

/**
 * Route an intercepted daemon-control command to its reply (#90).
 *
 * Lives here rather than in start.ts so the routing is testable — start.ts only
 * binds the supervisor. Unknown commands fall through to the /compact notice,
 * matching the behaviour this replaced.
 */
export async function buildTelegramDaemonReply(
  sessionKey: string,
  command: string,
  ctx: { chatType: string; arg: string | null; cwd?: string },
  deps: TelegramDaemonDeps,
): Promise<string> {
  if (command === "/reset") {
    await deps.resetLane(sessionKey);
    return "🔄 Broker lane reset — next turn starts a fresh conversation.";
  }
  if (command === "/model") {
    if (!ctx.cwd) return "No project directory is available for this lane.";
    return deps.modelLane({ cwd: ctx.cwd, sessionKey, arg: ctx.arg, includeChoices: true });
  }
  if (command === "/status") {
    const state = deps.getLaneState(sessionKey);
    const status = state ? `Lane \`${sessionKey.slice(0, 12)}\`: ${state}` : "No active lane for this chat yet.";
    if (!ctx.cwd) return status;
    const model = await deps.modelLane({ cwd: ctx.cwd, sessionKey, arg: null, includeChoices: false });
    return `${status}\n\n${model}`;
  }
  if (command === "/peek" || command === "/watch") {
    return buildTelegramPeekReply({
      sessionKey,
      chatType: ctx.chatType,
      arg: ctx.arg,
      capturePane: deps.capturePane,
      listLanes: deps.listLanes,
    });
  }
  return "ℹ️ /compact isn't wired for Telegram broker lanes yet — use /reset to start fresh.";
}

// ---------------------------------------------------------------------------
// Bot identity (per-gateway; populated by each gateway's getMe on startup).
// Was a pair of MODULE-LEVEL vars — with N gateways in one process (legacyBots)
// the last getMe clobbered every other gateway's identity, so @-mention /
// reply-to-bot detection matched the wrong bot. Nothing outside this module
// read the old vars (grep 2026-07-27), so they are gone, not kept as fallback.
// ---------------------------------------------------------------------------

export interface TelegramBotIdentity {
  username: string | null;
  id: number | null;
}

// ---------------------------------------------------------------------------
// Allowlist (pure, fail-closed)
// ---------------------------------------------------------------------------

/**
 * Fail-closed allowlist check: returns false if allowedUserIds is empty
 * (treat as "not configured yet" — reject everyone) or if userId is not
 * in the list.
 *
 * Takes config as a parameter — does NOT read getSettings().telegram.
 */
export function isTelegramAllowed(
  userId: number,
  config: Pick<TelegramGatewayConfig, "allowedUserIds" | "groupDirectories" | "groupAllowedUserIds" | "defaultCwd">,
  chatId?: number,
): boolean {
  if (config.groupAllowedUserIds !== undefined && chatId !== undefined && chatId < 0) {
    const key = String(chatId);
    const mapped = config.groupDirectories[key];
    if (mapped !== undefined && mapped !== config.defaultCwd) return false;
    return Object.hasOwn(config.groupAllowedUserIds, key) &&
      config.groupAllowedUserIds[key]!.includes(userId);
  }
  if (config.allowedUserIds.length === 0) return false;
  return config.allowedUserIds.includes(userId);
}

// ---------------------------------------------------------------------------
// Guest access requests (see src/access-requests.ts)
// ---------------------------------------------------------------------------

/**
 * A message from someone not on the allowlist just got dropped. Park their
 * identity so `hermes access approve` can find it, and DM the operator ONCE.
 *
 * Everything recorded comes from the update payload — `message.from.id`,
 * `from.username`, `from.first_name`, `chat.id`, `chat.title`. The message TEXT
 * is never read here: an id pasted into chat by a human (or another bot) is
 * attacker-controlled, and letting one reach the approval flow would make the
 * allowlist self-service.
 *
 * WE DO NOT REPLY TO THE STRANGER, AND THAT IS DELIBERATE — DO NOT "FIX" IT.
 * A "your request has been sent" auto-reply turns the bot into an oracle that
 * confirms it exists and is listening (useful for anyone enumerating bots), and
 * makes it a spam amplifier: every unsolicited message earns a guaranteed
 * outbound. Silence toward unknown senders is the feature. The only outbound is
 * the operator DM below, and that fires once per requester, not once per
 * message.
 *
 * Fully best-effort: a store or network failure must never break intake of the
 * NEXT message, so everything is caught and logged.
 */
async function noteTelegramAccessRequest(
  message: TelegramMessage,
  config: Pick<TelegramGatewayConfig, "token" | "allowedUserIds">,
  cwd: string,
): Promise<void> {
  const from = message.from;
  if (!from) return;
  try {
    const { entry, isNew } = await recordAccessRequest(
      {
        platform: "telegram",
        userId: String(from.id),
        ...(from.username ? { username: from.username } : {}),
        ...(from.first_name ? { displayName: from.first_name } : {}),
        chatId: String(message.chat.id),
        ...(message.chat.title ? { chatTitle: message.chat.title } : {}),
      },
      // The gateway's own workspace, not process.cwd(): startTelegramGateway
      // already takes a cwd, and the store must live beside the settings.json
      // the approve command will edit.
      cwd,
    );
    if (!isNew) return;

    console.error(
      `[Telegram] new access request from ${entry.userId} ${describeRequester(entry)} — ` +
        "run 'hermes access list' to review",
    );

    // The operator is the first entry in this gateway's own allowlist — the
    // same "operator" notion start.ts and discord.ts already use. A legacy bot
    // carries its own list, so its owner (not the main account) gets the DM.
    const operator = config.allowedUserIds[0];
    if (operator === undefined) return;
    await sendMessage(config.token, operator, buildOwnerNotification(entry));
  } catch (err) {
    console.error(
      `[Telegram] failed to record access request from ${from.id}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// Group trigger detection
// ---------------------------------------------------------------------------

/**
 * Group trigger detection for ONE gateway's bot. `identity` is that gateway's
 * own getMe result (per-gateway — see TelegramBotIdentity above); the
 * single-bot behavior is unchanged from the old module-level form, including
 * the conservative pre-getMe fallbacks when identity fields are still null.
 * Exported for unit tests.
 */
export function groupTriggerReason(
  message: TelegramMessage,
  identity: TelegramBotIdentity,
): string | null {
  const { username: botUsername, id: botId } = identity;
  if (botId && message.reply_to_message?.from?.id === botId) return "reply_to_bot";
  const text = getMessageText(message);
  if (!text) return null;
  const entities = getMessageEntities(message);
  const lowerText = text.toLowerCase();
  if (botUsername && lowerText.includes(`@${botUsername.toLowerCase()}`)) return "text_contains_mention";

  for (const entity of entities) {
    const value = text.slice(entity.offset, entity.offset + entity.length);
    if (entity.type === "mention" && botUsername && value.toLowerCase() === `@${botUsername.toLowerCase()}`) {
      return "mention_entity_matches_bot";
    }
    if (entity.type === "mention" && !botUsername) return "mention_entity_before_botname_loaded";
    if (entity.type === "bot_command") {
      if (!value.includes("@")) return "bare_bot_command";
      if (!botUsername) return "scoped_command_before_botname_loaded";
      if (botUsername && value.toLowerCase().endsWith(`@${botUsername.toLowerCase()}`)) return "scoped_command_matches_bot";
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// Inbound mapping (pure — Task 7 wires groupDirectories from config)
// ---------------------------------------------------------------------------

/**
 * Map a raw TelegramMessage to the broker inbound shape.
 *
 * Returns null if:
 *   - message has no `from` (channel post without sender)
 *   - user is not in the allowlist (fail-closed)
 *   - message has no usable text (v1: commands + text only)
 *   - chat type is neither private nor group/supergroup
 *
 * NOTE: group trigger detection (mention/command/reply-to-bot) is done by
 * the caller (the getUpdates loop) BEFORE calling this function, because
 * trigger detection depends on the gateway's own bot identity (its getMe
 * result, passed to groupTriggerReason per-gateway). This function is a pure
 * mapper: given an accepted, trigger-checked message, emit the inbound shape.
 *
 * Takes config as a parameter so it is unit-testable without live settings.
 */
/**
 * Resolve the lane cwd for a chat on THIS gateway — the single resolver used by
 * both the inbound mapper and the daemon-command intercept (one resolver, or
 * the sessionKeys diverge — the #87 lesson). Without defaultCwd this is exactly
 * resolveGroupCwd (mapped dir, existsSync fallback to daemon cwd). With
 * defaultCwd (a legacy bot), any chat NOT in groupDirectories — DMs and the
 * bot's own unmapped team group — resolves to the bot's project cwd instead;
 * mapped groups still win via resolveGroupCwd.
 */
function resolveInboundCwd(
  chatIdStr: string,
  config: Pick<TelegramGatewayConfig, "groupDirectories" | "defaultCwd" | "groupAllowedUserIds">,
): string | null {
  if (config.groupAllowedUserIds !== undefined) {
    return config.defaultCwd && existsSync(config.defaultCwd) ? config.defaultCwd : null;
  }
  if (config.defaultCwd && !config.groupDirectories[chatIdStr]) return config.defaultCwd;
  return resolveGroupCwd(chatIdStr, config.groupDirectories);
}

// ---------------------------------------------------------------------------
// Attachment ingress (getFile → download → inbox/telegram/)
// ---------------------------------------------------------------------------

export type TelegramFileKind =
  | "document"
  | "photo"
  | "voice"
  | "video"
  | "audio"
  | "video_note"
  | "animation"
  | "sticker";

export interface TelegramFileDescriptor {
  fileId: string;
  kind: TelegramFileKind;
  fileName?: string;
  mimeType?: string;
  fileSize?: number;
}

/** Telegram's per-bot download ceiling (20 MB, NOT Discord's 25). */
const MAX_INBOUND_FILE_BYTES = 20 * 1024 * 1024;

const KIND_FALLBACK_EXT: Record<TelegramFileKind, string> = {
  document: "",
  photo: ".jpg",
  voice: ".ogg",
  video: ".mp4",
  audio: ".mp3",
  video_note: ".mp4",
  animation: ".mp4",
  sticker: ".webp",
};

/**
 * Pure: every downloadable attachment on a message, in a stable order.
 * `photo` arrives as an ascending-size array — we take the largest variant.
 */
export function telegramFileDescriptors(message: TelegramMessage): TelegramFileDescriptor[] {
  const out: TelegramFileDescriptor[] = [];

  const photo = message.photo;
  if (photo && photo.length > 0) {
    const largest = photo[photo.length - 1];
    if (largest?.file_id) {
      out.push({ fileId: largest.file_id, kind: "photo", fileSize: largest.file_size });
    }
  }

  const singles: Array<[TelegramFileKind, TelegramFileObject | undefined]> = [
    ["document", message.document],
    ["voice", message.voice],
    ["video", message.video],
    ["audio", message.audio],
    ["video_note", message.video_note],
    ["animation", message.animation],
    ["sticker", message.sticker],
  ];
  for (const [kind, file] of singles) {
    if (!file?.file_id) continue;
    out.push({
      fileId: file.file_id,
      kind,
      fileName: file.file_name,
      mimeType: file.mime_type,
      fileSize: file.file_size,
    });
  }

  return out;
}

/** The line the lane sees for an attachment (mirrors the Discord wording). */
export function describeTelegramAttachment(d: TelegramFileDescriptor): string {
  if (d.kind === "photo") {
    return "The user attached an image. Inspect this image file directly before answering.";
  }
  const name = d.fileName ? ` (${d.fileName})` : "";
  return `The user attached a ${d.kind.replace("_", " ")}${name}.`;
}

/** Extension preference: original filename → Telegram's file_path → per-kind default. */
export function telegramAttachmentExt(d: TelegramFileDescriptor, filePath: string): string {
  return extname(d.fileName ?? "") || extname(filePath) || KIND_FALLBACK_EXT[d.kind];
}

/**
 * getFile → download → `<hermesDir>/inbox/telegram/<messageId>-<epochms><ext>`.
 * Returns the local path, or null when the file is too large / unavailable.
 * NEVER log the download URL: it embeds the bot token.
 *
 * `targetCwd` is the RECEIVING lane's cwd (twin of discord.ts): a lane can only
 * open paths its own permission settings allow, so media must land inside the
 * project that will be asked to read it, not in the daemon's own directory.
 */
async function downloadTelegramFile(
  token: string,
  descriptor: TelegramFileDescriptor,
  messageId: number,
  targetCwd?: string,
): Promise<string | null> {
  if (descriptor.fileSize !== undefined && descriptor.fileSize > MAX_INBOUND_FILE_BYTES) {
    console.error(
      `[Telegram] attachment ${descriptor.kind} too large (${descriptor.fileSize}B > ${MAX_INBOUND_FILE_BYTES}B); skipping download`,
    );
    return null;
  }

  const info = await callApi<{ ok: boolean; result?: { file_path?: string; file_size?: number } }>(
    token,
    "getFile",
    { file_id: descriptor.fileId },
  );
  const filePath = info.result?.file_path;
  if (!filePath) {
    console.error(`[Telegram] getFile returned no file_path for ${descriptor.kind}`);
    return null;
  }

  // Downloads use a DIFFERENT base than the API (…/file/bot<TOKEN>/<file_path>),
  // so this is a raw fetch rather than callApi.
  const res = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    // Deliberately omits the URL — it contains the bot token.
    throw new Error(`Telegram file download failed: ${res.status} ${res.statusText}`);
  }

  const dir = telegramInboxDir(targetCwd);
  await mkdir(dir, { recursive: true });
  const ext = telegramAttachmentExt(descriptor, filePath);
  const localPath = join(dir, `${messageId}-${Date.now()}${ext}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  await Bun.write(localPath, bytes);
  console.error(`[Telegram] attachment downloaded: ${localPath} (${bytes.length} bytes)`);
  return localPath;
}

/**
 * Every cwd that can hold a Telegram inbox: the daemon's own, plus every mapped
 * group dir and every legacy bot's hard-bound cwd. Downloads land in the
 * RECEIVING lane's cwd (see `downloadTelegramFile`), so a sweep that only
 * looked at `process.cwd()` would leave every lane's media on disk forever.
 * Twin of discord.ts's `attachmentCwds`. Tolerates an unloaded config (tests
 * call the prune with an explicit cwd and never reach this).
 */
function telegramAttachmentCwds(): string[] {
  let mapped: string[] = [];
  try {
    const tg = getSettings().telegram;
    mapped = [
      ...Object.values(tg.groupDirectories ?? {}),
      ...(tg.legacyBots ?? []).map((b) => b.cwd),
    ];
  } catch {
    // settings not loaded (unit tests) — daemon cwd only
  }
  return [...new Set([process.cwd(), ...mapped.filter((d) => d && existsSync(d))])];
}

/**
 * Delete downloaded Telegram attachments older than `maxAgeMs`.
 * Twin of discord.ts's pruneOldAttachments — named differently because
 * start.ts destructures both into the same scope.
 *
 * `cwd` prunes exactly one lane; omitted, it sweeps the daemon cwd AND every
 * mapped group dir, because downloads now land in the receiving lane's cwd.
 */
export async function pruneOldTelegramAttachments(
  maxAgeMs: number,
  cwd?: string,
): Promise<number> {
  if (!cwd) {
    let total = 0;
    for (const root of telegramAttachmentCwds()) {
      total += await pruneOldTelegramAttachments(maxAgeMs, root);
    }
    return total;
  }
  const dir = telegramInboxDir(cwd);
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

/**
 * Build the inbound line(s) describing one attachment after its download attempt.
 * Voice clips are additionally transcribed: Telegram `voice` is always OGG/Opus,
 * which whisper's local-binary path accepts. `audio` (.mp3/.m4a) and `video_note`
 * (.mp4) would throw there ("unsupported audio format ... without ffmpeg"), so
 * they stay archive-only. A transcription failure degrades to the saved-path line.
 * `transcribe` is injectable so the branch is testable without touching whisper.
 */
export async function buildAttachmentLines(
  descriptor: TelegramFileDescriptor,
  localPath: string | null,
  transcribe: (path: string) => Promise<string> = transcribeAudioToText,
): Promise<string[]> {
  if (!localPath) {
    return [`Attachment (${descriptor.kind}) could not be downloaded (too large or unavailable).`];
  }
  const lines = [`Attachment (${descriptor.kind}) saved locally: ${localPath}`];
  if (descriptor.kind === "voice") {
    try {
      const transcript = (await transcribe(localPath)).trim();
      if (transcript) lines.push(`Voice transcript: ${transcript}`);
    } catch (sttErr) {
      console.error(
        `[Telegram] voice transcription failed: ${sttErr instanceof Error ? sttErr.message : sttErr}`,
      );
    }
  }
  return lines;
}

export function telegramMessageToInbound(
  message: TelegramMessage,
  config: Pick<
    TelegramGatewayConfig,
    "allowedUserIds" | "groupDirectories" | "defaultCwd" | "userLanes" | "groupAllowedUserIds"
  >,
): {
  sessionKey: string;
  cwd: string;
  content: string;
  meta: InboxMeta;
} | null {
  const userId = message.from?.id;
  if (userId === undefined) return null;

  // Fail-closed auth
  if (!isTelegramAllowed(userId, config, message.chat.id)) return null;

  const chatId = message.chat.id;
  const chatIdStr = String(chatId); // keep as string; negative for groups
  const threadId = message.message_thread_id;
  const chatType = message.chat.type;
  const isPrivate = chatType === "private";
  const isGroup = chatType === "group" || chatType === "supergroup";

  if (!isPrivate && !isGroup) return null;

  // #87(b): skip UNMAPPED group messages. Egress (assertTelegramEgressAllowed)
  // only accepts a group chat_id present in groupDirectories, so an unmapped
  // group accepted here would run a lane whose every reply is refused — burning
  // tokens and replaying the row to the 48h cap. A DM (chat_id == user id) is
  // never a group, so this never blocks DMs.
  // legacyBots exception: a gateway with defaultCwd set serves a legacy bot
  // that only lives in its own team group — bot membership is the trust
  // boundary, and the egress gate has a matching legacy branch, so an unmapped
  // group is accepted into the bot's own lane instead of skipped.
  if (isGroup && !config.groupDirectories[chatIdStr] && !config.defaultCwd) return null;

  const text = getMessageText(message);
  // A photo/voice/document sent with NO caption has empty text. Dropping it here
  // is what made Telegram file-blind — an attachment on its own IS a message.
  const descriptors = telegramFileDescriptors(message);
  if (!text.trim() && descriptors.length === 0) return null;

  // #87(a): resolve the lane cwd through the SAME resolver egress uses
  // (resolveGroupCwd — existsSync, falling back to the daemon cwd when a mapped
  // dir is missing). Keying intake on the raw mapped path while egress fell back
  // to the daemon cwd diverged the sessionKey, so every reply threw the
  // ownership gate forever. Sharing resolveGroupCwd makes the two keys equal by
  // construction (a DM's chat_id is never in groupDirectories → daemon cwd).
  // With defaultCwd (legacy bot), unmapped chats key on the bot's project cwd
  // — resolveInboundCwd is the one resolver for both cases.
  const cwd = resolveInboundCwd(chatIdStr, config);
  if (cwd === null) return null;

  // Per-user lane ACL. Runs HERE — after resolution, not on the chat id —
  // because the cwd is the thing being protected: the same chat resolves
  // differently on a legacy gateway (defaultCwd) than on the main one, and a
  // legacy gateway inherits the main groupDirectories, so a chat-id gate would
  // miss exactly the case this exists for. Absent entry = unscoped = unchanged.
  if (!isLaneAllowedForUser(String(userId), cwd, config.userLanes)) {
    console.error(`[Telegram] dropped message: ${laneDenialReason(String(userId), cwd)}`);
    return null;
  }

  const sessionKey = workspaceKey(cwd);

  const label = message.from?.username ?? String(userId);
  const command = extractTelegramCommand(text);

  const promptParts = [`[Telegram from ${label}]`];
  if (threadId !== undefined) promptParts.push(`[thread:${threadId}]`);
  if (command) {
    const args = text.trim().slice(command.length).trim();
    promptParts.push(`<command-name>${command}</command-name>`);
    if (args) promptParts.push(`User arguments: ${args}`);
  } else if (text.trim()) {
    promptParts.push(`Message: ${text}`);
  }
  for (const d of descriptors) {
    promptParts.push(describeTelegramAttachment(d));
  }
  const content = promptParts.join("\n");

  const meta: InboxMeta = {
    chat_id: chatIdStr,
    // De-dup key: (chat_id, message_id) is globally unique and stable.
    // A poll-resume re-delivery of the same update is the intended no-op.
    message_id: `tg:${chatId}:${message.message_id}`,
    user: label,
    user_id: String(userId),
    ts: new Date().toISOString(),
    ...(threadId !== undefined ? { thread_id: String(threadId) } : {}),
    cwd,
    source: "telegram",
    // #69: undecorated user text for the prompt-relay (mirrors DiscordRunContext.rawText).
    raw: text.trim() || undefined,
  };

  return { sessionKey, cwd, content, meta };
}

// ---------------------------------------------------------------------------
// Gateway loop (takes config + push callback so Task 6 can wire broker)
// ---------------------------------------------------------------------------

export interface TelegramInboundRecord {
  seq: number;
  inserted: boolean;
}

export type TelegramSendInbound = (
  sessionKey: string,
  content: string,
  meta: InboxMeta,
) => Promise<TelegramInboundRecord>;

export type TelegramAwaitDelivered = (
  sessionKey: string,
  messageId: string,
  timeoutMs?: number,
) => Promise<void>;

// ---------------------------------------------------------------------------
// Shared SIGTERM/SIGINT handling for ALL gateways in this process. Each
// startTelegramGateway call used to process.on() its own pair of listeners —
// with legacyBots running main + N legacy gateways that stacks toward the
// MaxListeners warning. One process-level handler per signal flips every
// registered gateway's stop flag; a gateway removes its stop callback when its
// loop exits so finished/test gateways don't linger.
// ---------------------------------------------------------------------------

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

/**
 * Start the getUpdates long-poll loop.
 *
 * @param config   Bot config (token, allowedUserIds, groupDirectories)
 * @param sendInbound  Broker push callback — called for each accepted message
 * @param awaitDelivered Optional: wait for the shim to ack delivery
 * @param db       Optional: open inbox DB for logMessage; skip if not provided
 * @param cwd      Workspace root for offset persistence (default process.cwd())
 */
export async function startTelegramGateway(
  config: TelegramGatewayConfig,
  sendInbound: TelegramSendInbound,
  awaitDelivered?: TelegramAwaitDelivered,
  db?: Database,
  cwd?: string,
  // #90: real daemon-command execution. Given the chat's lane sessionKey + the
  // command (e.g. "/reset"), returns the reply text. When omitted (tests / no
  // supervisor) the intercept falls back to the static "not supported" notice.
  // `ctx` carries what only this layer knows: the chat type (the /peek privacy
  // gate needs it — Telegram has no ephemeral reply) and the raw argument
  // (extractTelegramCommand deliberately throws it away).
  onDaemonCommand?: (
    sessionKey: string,
    command: string,
    ctx: { chatType: string; arg: string | null; cwd: string },
  ) => Promise<string>,
): Promise<void> {
  const workCwd = cwd ?? process.cwd();

  // Resolve bot identity — PER-GATEWAY local state (legacyBots runs N gateways
  // in one process; a module-level identity would be clobbered by the last getMe).
  const identity: TelegramBotIdentity = { username: null, id: null };
  try {
    const me = await callApi<{ ok: boolean; result: TelegramMe }>(config.token, "getMe");
    if (me.ok) {
      identity.username = me.result.username ?? null;
      identity.id = me.result.id;
      console.log(`  Telegram bot: ${identity.username ? `@${identity.username}` : identity.id}`);
      console.log(
        `  Group privacy: ${me.result.can_read_all_group_messages ? "disabled (reads all messages)" : "enabled (commands & mentions only)"}`,
      );
    }
  } catch (err) {
    console.error(`[Telegram] getMe failed: ${err instanceof Error ? err.message : err}`);
  }

  console.log("Telegram bot started (long polling)");
  console.log(
    `  Allowed users: ${config.allowedUserIds.length === 0 ? "none (fail-closed)" : config.allowedUserIds.join(", ")}`,
  );

  // Resume from persisted offset (gap recovery). A legacy gateway (offsetKey
  // set) reads/writes its own per-bot file so N gateways never clobber each
  // other's resume position.
  let offset = await readOffset(workCwd, config.offsetKey);
  if (offset > 0) {
    console.log(`  Resuming getUpdates from offset ${offset}`);
  }

  let running = true;
  const stopThisGateway = (): void => {
    running = false;
  };
  gatewayStops.add(stopThisGateway);
  installGatewaySignalHandlers();

  // #68: exponential backoff on consecutive poll errors (was a fixed 5s cadence
  // that spammed one identical error line every 5s for entire sleep windows).
  let pollFailures = 0;
  let lastPollError = "";
  while (running) {
    try {
      const data = await callApi<{ ok: boolean; result: TelegramUpdate[] }>(
        config.token,
        "getUpdates",
        {
          offset,
          // ≤15s hold: a ~30s held HTTPS response gets silently reaped by NAT/
          // middleboxes on some networks (2026-07-18: 100% of polls died with the
          // #68 abort's "operation timed out" on the home router — the 30s empty
          // response never arrived). 15s makes Telegram respond before any
          // plausible idle-reap window; the loop re-polls immediately, so the
          // only cost is slightly more frequent (still cheap) empty polls.
          timeout: 15,
          allowed_updates: ["message", "my_chat_member", "callback_query"],
        },
        LONG_POLL_TIMEOUT_MS,
      );
      if (pollFailures > 0) {
        console.log(`[Telegram] Poll recovered after ${pollFailures} failure(s)`);
        pollFailures = 0;
        lastPollError = "";
        notifyTelegramRecovered();
      }

      if (!data.ok || !data.result.length) continue;

      for (const update of data.result) {
        const candidateOffset = update.update_id + 1;

        // Track whether every inbound in this update was durably persisted to
        // the inbox. If any sendInbound call throws (genuine insert failure —
        // NOT a de-dup conflict, which returns inserted:false and is safe to
        // advance past), we must NOT advance the offset: doing so would lose
        // that message forever because getUpdates won't re-deliver it.
        // inbox message_id UNIQUE dedup makes re-delivery safe, so erring
        // toward replay (not advancing) is the correct conservative choice.
        let allPersisted = true;

        // Collect text-bearing messages from this update
        const incomingMessages = [
          update.message,
          update.edited_message,
          update.channel_post,
          update.edited_channel_post,
        ].filter((m): m is TelegramMessage => Boolean(m));

        for (const msg of incomingMessages) {
          const chatType = msg.chat.type;
          const isGroup = chatType === "group" || chatType === "supergroup";
          const text = getMessageText(msg);
          if (
            isTelegramCommandForOtherBot(text, identity.username) ||
            (isGroup && !identity.username && isTelegramScopedCommand(text))
          ) continue;

          // Re-resolve the per-group maps from live settings for THIS message:
          // the gateway config is captured once at boot, so without this a group
          // added to settings.json stays invisible to ingress until a restart
          // (while egress already reads live — see withLiveGroupSettings).
          const msgConfig = withLiveGroupSettings(config);

          // Group trigger check (requires bot identity; done here, not in the
          // pure mapping function, so tests can exercise telegramMessageToInbound
          // without needing botUsername/botId populated).
          if (isGroup) {
            const _r = groupTriggerReason(msg, identity);
            // Full same-brain mode bypasses the @-mention/command/reply gate:
            // every allowlisted-user group message is handled (allowlist still
            // gates WHO via telegramMessageToInbound's isTelegramAllowed).
            // Resolved per-chat off the LIVE snapshot, so one group can be in
            // same-brain mode while the others keep the gate.
            if (!_r && !resolveRespondToAll(msg.chat.id, msgConfig)) continue;
          }

          // #90: intercept daemon-control slash-commands (/reset /compact /status)
          // BEFORE they reach the model as a <command-name> prompt it can't honor.
          // Fail-closed: only reply to an allowlisted user (never a reply oracle
          // for a stranger). Non-daemon commands fall through and forward as usual.
          const fromId = msg.from?.id;
          if (
            fromId !== undefined &&
            isTelegramAllowed(fromId, msgConfig, msg.chat.id) &&
            isTelegramDaemonCommand(getMessageText(msg), identity.username)
          ) {
            // #90: route to the real daemon handler (reset/status the lane) when
            // wired; otherwise fall back to the static "not supported" notice.
            // Key on the SAME lane the chat maps to (resolveGroupCwd — matches
            // both intake and egress) so /reset resets the RIGHT lane.
            const cmdCwd = resolveInboundCwd(String(msg.chat.id), msgConfig);
            if (cmdCwd === null) continue;
            // Same ACL as the inbound path. /reset, /status and /peek all ACT ON
            // a lane — /peek literally dumps its tmux pane — so an ACL that only
            // gated ordinary messages would be a half-measure. Dropped silently,
            // exactly like an out-of-scope message: replying would confirm the
            // lane exists to someone not scoped to it.
            if (!isLaneAllowedForUser(String(fromId), cmdCwd, msgConfig.userLanes)) {
              console.error(
                `[Telegram] dropped daemon command: ${laneDenialReason(String(fromId), cmdCwd)}`,
              );
              continue;
            }
            const cmd = extractTelegramCommand(getMessageText(msg)) ?? "";
            const sessionKey = workspaceKey(cmdCwd);
            // chatType + arg only exist here: extractTelegramCommand drops the
            // argument, and chat type never reaches the supervisor otherwise.
            const ctx = { chatType, arg: extractTelegramCommandArg(getMessageText(msg)), cwd: cmdCwd };
            const reply = onDaemonCommand
              ? await onDaemonCommand(sessionKey, cmd, ctx).catch(() => TELEGRAM_DAEMON_COMMAND_NOTICE)
              : TELEGRAM_DAEMON_COMMAND_NOTICE;
            await sendMessage(config.token, msg.chat.id, reply, msg.message_thread_id).catch(() => {});
            continue;
          }

          const mapped = telegramMessageToInbound(msg, msgConfig);
          if (!mapped) {
            // Ops visibility: a fail-closed drop of a real sender is otherwise
            // silent, which makes onboarding a new allowlisted user blind.
            if (fromId !== undefined && !isTelegramAllowed(fromId, msgConfig, msg.chat.id)) {
              console.error(
                `[Telegram] dropped message from unallowlisted user ${fromId} in chat ${msg.chat.id}`,
              );
              // ...and park the (authentic) identity so approving them is one
              // command instead of an id hunt. Awaited so two updates in the
              // same batch cannot both see "no entry yet" and double-notify.
              if (msgConfig.groupAllowedUserIds === undefined) {
                await noteTelegramAccessRequest(msg, msgConfig, workCwd);
              }
            }
            continue;
          }

          const { sessionKey, content, meta } = mapped;
          const chatIdStr = meta.chat_id;

          // Attachments: getFile → download → inbox/telegram/. The mapper already
          // described them in `content`; here we add the local paths the lane
          // needs to actually open them. A failed download degrades to the
          // description alone rather than dropping the whole message — never mark
          // the update unpersisted, or getUpdates would re-deliver it forever.
          let finalContent = content;
          const descriptors = telegramFileDescriptors(msg);
          if (descriptors.length > 0) {
            const lines: string[] = [];
            for (const d of descriptors) {
              try {
                const localPath = await downloadTelegramFile(
                  config.token,
                  d,
                  msg.message_id,
                  mapped.cwd,
                );
                lines.push(...(await buildAttachmentLines(d, localPath)));
              } catch (dlErr) {
                console.error(
                  `[Telegram] attachment download failed: ${dlErr instanceof Error ? dlErr.message : dlErr}`,
                );
                lines.push(`Attachment (${d.kind}) download failed.`);
              }
            }
            finalContent = `${content}\n${lines.join("\n")}`;
          }

          // Log inbound (Task 2 seam)
          if (db) {
            try {
              logMessage(db, {
                source: "telegram",
                chatId: chatIdStr,
                sessionKey,
                direction: "in",
                content: finalContent,
                ts: Date.now(),
              });
            } catch (logErr) {
              console.error(`[Telegram] logMessage failed: ${logErr instanceof Error ? logErr.message : logErr}`);
            }
          }

          // Push to broker
          try {
            const rec = await sendInbound(sessionKey, finalContent, meta);
            // A de-dup (inserted:false, row already in inbox) is durably handled —
            // safe to advance the offset past this update.
            if (rec.inserted && awaitDelivered) {
              await awaitDelivered(sessionKey, meta.message_id);
            }
          } catch (err) {
            // sendInbound threw: the row was NOT durably written to the inbox.
            // Mark this update as not fully persisted so we withhold writeOffset
            // and let getUpdates re-deliver it on the next poll (safe: the inbox
            // UNIQUE dedup turns a re-delivery into a no-op once the DB recovers).
            allPersisted = false;
            console.error(
              `[Telegram] broker lane error for ${sessionKey}: ${err instanceof Error ? err.message : err}`,
            );
            // #66: the row was NOT saved in this branch — don't claim it was.
            await sendMessage(
              config.token,
              msg.chat.id,
              "⚠️ Temporary intake hiccup — I'll retry this message automatically.",
              msg.message_thread_id,
            ).catch(() => {});
          }
        }

        // Ack my_chat_member and callback_query silently (v1: no active handling)
        if (update.callback_query) {
          await callApi(config.token, "answerCallbackQuery", {
            callback_query_id: update.callback_query.id,
          }).catch(() => {});
        }

        // Persist offset ONLY when every inbound in this update was durably
        // written to the inbox (or was a safe de-dup). If any sendInbound
        // threw, skip writeOffset so getUpdates re-delivers the update on
        // restart. Re-delivery is safe because the inbox deduplicates on
        // message_id UNIQUE — a successful insert the next time turns the
        // re-delivered update into a no-op for already-persisted messages.
        if (allPersisted) {
          offset = candidateOffset;
          await writeOffset(offset, workCwd, config.offsetKey);
        } else {
          // B2: a message in THIS update failed to persist. STOP processing the
          // rest of the batch. If we continued and a LATER update succeeded, its
          // writeOffset would advance PAST this failed update — and Telegram never
          // re-delivers an update_id below the offset, so the message is lost
          // forever (while the user was told "⚠️ saved"). Breaking leaves the
          // offset un-advanced; the next poll re-delivers from here and the inbox
          // message_id UNIQUE dedup turns replayed already-persisted rows into
          // no-ops.
          break;
        }
      }
    } catch (err) {
      if (!running) break;
      const msg = err instanceof Error ? err.message : String(err);
      // #68's backoff was DECLARED but never armed: pollFailures was reset on
      // success and never incremented, so a dead gateway slept a flat 5s and
      // logged one identical line forever (2026-08-30: 3660 in a single day).
      // Count it, back off, and collapse the repeats. The watchdog inside
      // callApi escalates separately once the transport looks genuinely wedged.
      pollFailures += 1;
      if (msg !== lastPollError || pollFailures <= 3 || pollFailures % 20 === 0) {
        console.error(`[Telegram] Poll error (#${pollFailures}): ${msg}`);
        lastPollError = msg;
      }
      await Bun.sleep(pollBackoffMs(pollFailures));
    }
  }

  // Loop exited (signal / test shutdown): deregister this gateway's stop
  // callback so the shared signal handler doesn't hold dead closures. Nothing
  // in the loop can throw past its try/catch, so this is always reached.
  gatewayStops.delete(stopThisGateway);
}

// ---------------------------------------------------------------------------
// Exports used by start.ts (Task 6 wiring) and existing egress tests
// ---------------------------------------------------------------------------

export { sendMessage as sendTelegramMessage };

/**
 * Standalone entry point (`hermes telegram` → bun run src/index.ts telegram).
 *
 * Telegram inbound is now BROKER-COUPLED: the getUpdates gateway pushes through
 * `ipc.sendInbound` and persists to the broker-owned inbox db, both of which only
 * exist once the broker is up (start.ts → startBroker → startTelegramGateway,
 * gated on telegram.useBrokerSessions). There is no standalone metered Telegram
 * loop anymore (Task 5 removed it). So this entry delegates to the full daemon
 * boot — the real wiring that starts the gateway — rather than pretending to run
 * a half-broker here. It honestly does what `hermes start` does; the Telegram
 * path comes up inside it when configured.
 */
export async function telegram(): Promise<void> {
  const { start } = await import("./start");
  await start();
}
