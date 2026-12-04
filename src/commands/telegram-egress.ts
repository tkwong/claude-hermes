/**
 * Broker → Telegram egress (spec §4). The broker's IPC server hands every shim
 * `reply` / `progress` frame for a TELEGRAM chat here (start.ts routes by
 * `ipc.resolveChatSource(chatId)`); this is the Telegram analogue of discord.ts's
 * `brokerReply` / `brokerProgress` / `brokerSendTyping`.
 *
 * Like the Discord path, every text egress runs the SAME fail-closed gate before
 * touching the Bot API (`assertTelegramEgressAllowed`): a lane is an interactive
 * Claude session fed untrusted content, so an ungated `chat_id` is an
 * exfiltration primitive. The gate is:
 *
 *   1. Allowlist: `chat_id` ∈ groupDirectories keys ∪ allowedUserIds
 *      (a TG private-chat id IS the user id — no API probe needed, unlike
 *      Discord's verifyDmChannel).
 *   2. Ownership: `workspaceKey(resolveGroupCwd(chatId, groupDirectories))`
 *      must equal the replying `sessionKey`, so lane A can't reply into lane
 *      B's chat even when both are allowlisted.
 *
 * A gate failure throws an `allowlist`-tagged Error so ipc.ts's reply path maps
 * it to the `chat_id not allowlisted` ack (it regex-matches /allowlist/i).
 *
 * `assertTelegramEgressAllowed` is a pure function that takes the allow-config
 * as a parameter. Callers (brokerTelegramReply / brokerTelegramProgress) read
 * `getSettings().telegram` and pass the relevant sub-shape in; this keeps the
 * gate unit-testable and self-contained.
 *
 * This module owns its own tiny fetch wrapper (`callApi`) with
 * AbortSignal.timeout, deliberately NOT importing discord-api (different
 * platform, different base URL + error shapes, and the Discord global-429
 * circuit breaker / REST watchdog must not bleed into Telegram egress).
 *
 * RATE-LIMIT DISCIPLINE:
 *   - 429: honor `parameters.retry_after` (seconds) from the response body.
 *   - sendMessage POST network error: NOT retried (#44) — the message may have
 *     already landed; a duplicate send is worse than a rare drop, and the
 *     inbox at-least-once replay recovers a genuine drop.
 *   - 5xx / timeout on non-mutating calls: exponential backoff up to MAX_RETRIES.
 */

import { basename } from "node:path";
import { existsSync } from "node:fs";
import { getSettings } from "../config";
import type { TelegramLegacyBot } from "../config";
import { workspaceKey } from "../router/session-key";

const API_BASE = "https://api.telegram.org/bot";

/** Telegram's hard per-message text limit. */
export const TELEGRAM_MAX_LEN = 4096;

/** Per-attempt timeout for a Bot API call (matches discord-api's 30s). */
const ATTEMPT_TIMEOUT_MS = 30_000;

/** Max retries for 429 / 5xx on non-sendMessage calls. */
const MAX_RETRIES = 4;
const BASE_BACKOFF_MS = 500;
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Config shape for the egress gate. Defined locally so the gate is
 * self-contained and unit-testable without the full Settings type.
 * Callers read `getSettings().telegram` and pass the relevant sub-shape in,
 * keeping the gate pure and unit-testable.
 */
export interface TelegramEgressConfig {
  groupDirectories: Record<string, string>;
  allowedUserIds: number[];
  /**
   * legacyBots (TEMPORARY, strangler): per-project bots hard-bound to one cwd.
   * A lane whose sessionKey matches workspaceKey(entry.cwd) egresses via that
   * bot's token and gets the legacy ownership branch of the gate. Absent/empty
   * = the gate and token resolution behave exactly as before.
   */
  legacyBots?: TelegramLegacyBot[];
}

/**
 * Resolve which bot token a lane's egress rides (pure). The legacyBots entry
 * whose workspaceKey(cwd) === sessionKey owns that lane — its messages must go
 * out via ITS bot (the one the team sees); every other lane keeps the main
 * token. Deleting legacyBots from settings makes this a constant main-token
 * pass-through (strangler removal).
 */
export function resolveEgressBot(
  sessionKey: string,
  cfg: { token: string; legacyBots?: Array<{ token: string; cwd: string }> },
): { token: string } {
  for (const bot of cfg.legacyBots ?? []) {
    if (workspaceKey(bot.cwd) === sessionKey) return { token: bot.token };
  }
  return { token: cfg.token };
}

/**
 * One Bot API JSON call. Retry discipline:
 *   - 429: honor `parameters.retry_after` (seconds) from the body; up to MAX_RETRIES.
 *   - 5xx / per-attempt timeout: exponential backoff with jitter; up to MAX_RETRIES.
 *   - NETWORK ERROR: behavior controlled by `noRetryOnNetworkError` flag:
 *       true  → throw immediately (sendMessage path, #44 — the POST may have landed).
 *       false → exponential backoff, up to MAX_RETRIES.
 *   - other non-2xx (4xx, etc.): throw immediately (caller bug — bad token / chat).
 * Each attempt is bounded by AbortSignal.timeout so a wedged socket can't pin
 * the per-lane egress chain forever.
 *
 * Does NOT route through discordApi / the Discord circuit breaker — Telegram
 * egress hits api.telegram.org, not discord.com, and must not inherit that guard.
 */
async function callApi<T>(
  token: string,
  method: string,
  body?: Record<string, unknown>,
  opts?: { noRetryOnNetworkError?: boolean },
): Promise<T> {
  const noRetryNet = opts?.noRetryOnNetworkError ?? false;
  let attempt = 0;
  const backoff = (a: number): number => {
    const raw = BASE_BACKOFF_MS * 2 ** a;
    return Math.floor(raw * (1 + Math.random() * 0.5));
  };
  for (;;) {
    let res: Response;
    try {
      res = await fetch(`${API_BASE}${token}/${method}`, {
        method: "POST",
        // Connection: close — never pool (mirrors the gateway). Matters MOST
        // here: after sleep/wake a dead pooled conn makes the first sendMessage
        // throw a network error, and #44 deliberately does NOT retry those →
        // the reply is silently lost. A fresh socket per call removes that mode.
        headers: { "Content-Type": "application/json", Connection: "close" },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
    } catch (err) {
      // #44: sendMessage POST that throws a network error is NOT retried.
      // The message may have already landed; a duplicate send is worse than a
      // rare drop, and the inbox at-least-once replay recovers a genuine drop.
      if (noRetryNet) throw err;
      if (attempt >= MAX_RETRIES) throw err;
      await sleep(backoff(attempt));
      attempt++;
      continue;
    }
    if (res.status === 429) {
      const data = (await res.json().catch(() => ({}))) as {
        parameters?: { retry_after?: number };
      };
      if (attempt >= MAX_RETRIES) {
        throw new Error(`Telegram API ${method}: 429 (gave up after ${MAX_RETRIES} retries)`);
      }
      // Honor Telegram's retry_after (seconds) from the response body — never blindly hammer.
      await sleep(Math.max(1, Math.ceil((data.parameters?.retry_after ?? 1) * 1000)));
      attempt++;
      continue;
    }
    if (RETRYABLE_STATUS.has(res.status)) {
      if (attempt >= MAX_RETRIES) {
        throw new Error(`Telegram API ${method}: ${res.status} ${res.statusText}`);
      }
      await sleep(backoff(attempt));
      attempt++;
      continue;
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Telegram API ${method}: ${res.status} ${res.statusText} ${text}`);
    }
    return (await res.json()) as T;
  }
}

/**
 * Resolve the project working directory (cwd) for a Telegram chat. Maps the
 * chat via the supplied `groupDirectories` map, falling back to the daemon's
 * own cwd when the chat is unmapped or the mapped directory does not exist —
 * mirroring discord.ts's resolveChannelCwd (existsSync guard). A DM chat id
 * (== the user id) is never in groupDirectories, so it resolves to the daemon
 * cwd, which is exactly the shared DM lane's workspace — ownership unifies for
 * free.
 *
 * Takes `groupDirectories` as a parameter (not via `getSettings()`) so it is
 * pure and unit-testable without a live config.
 */
export function resolveGroupCwd(
  chatId: string,
  groupDirectories: Record<string, string>,
): string {
  const dir = groupDirectories[chatId];
  if (dir && existsSync(dir)) return dir;
  if (dir) {
    console.warn(
      `[Telegram] groupDirectories maps ${chatId} → ${dir} but it does not exist; falling back to daemon cwd`,
    );
  }
  return process.cwd();
}

/**
 * Split `text` into ≤ TELEGRAM_MAX_LEN-code-unit chunks WITHOUT ever splitting a
 * UTF-16 surrogate pair (a lone surrogate is invalid UTF-8 and Telegram rejects
 * it). Mirrors discord.ts's safeSplitPos approach: back off one code unit when
 * the boundary lands between a high+low surrogate. Plain-text v1 — no
 * MarkdownV2 escaping pass (spec §4).
 */
export function chunkTelegramText(text: string): string[] {
  const chunks: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + TELEGRAM_MAX_LEN, text.length);
    if (end < text.length) {
      const prev = text.charCodeAt(end - 1);
      // High surrogate at end-1 → the pair's low half is at `end`; back off one
      // code unit so the pair stays whole in this chunk.
      if (prev >= 0xd800 && prev <= 0xdbff) end -= 1;
    }
    chunks.push(text.slice(i, end));
    i = end;
  }
  return chunks;
}

/** Strip `[react:emoji]` directives, returning the first emoji (if any) + cleaned text. */
function extractReactionDirective(text: string): {
  cleanedText: string;
  reactionEmoji: string | null;
} {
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

/**
 * Shared egress gate for every broker→Telegram path. Throws an `allowlist`-tagged
 * Error (ipc.ts regex-matches /allowlist/i for the ack) unless `chatId` is a
 * destination this lane may write to.
 *
 * Pure function — takes the allow-config as a parameter so it is unit-testable
 * now and self-contained without Task 7's `groupDirectories` field in config.
 * Fail-closed: an empty allowlist rejects everyone.
 *
 * Gate logic:
 *   1. Allowlist: groupDirectories keys ∪ allowedUserIds (TG private-chat id ==
 *      user id, so an allowlisted user's DM is reachable with no API probe).
 *   2. Ownership: workspaceKey(resolveGroupCwd(chatId, cfg.groupDirectories))
 *      === sessionKey.
 */
export function assertTelegramEgressAllowed(
  caller: string,
  sessionKey: string,
  chatId: string,
  cfg: TelegramEgressConfig,
): void {
  // legacyBots branch (TEMPORARY, strangler): a lane owned by a legacy bot
  // (workspaceKey(entry.cwd) === sessionKey) may write to
  //   (a) a group mapped to its OWN cwd in groupDirectories,
  //   (b) an UNMAPPED group — its team group. Intake's defaultCwd path accepts
  //       any group the legacy bot is a member of (bot membership is the trust
  //       boundary, and the team group is deliberately NOT in config: zero
  //       per-group setup is the point of legacyBots). Refusing it here would
  //       recreate #87(b) — accepted at intake, refused at egress → the lane
  //       burns tokens and the row replays to the 48h cap. The reachable
  //       surface stays bounded: this lane's sends ride the legacy bot's OWN
  //       token (resolveEgressBot), and the Bot API refuses sends to chats
  //       that bot is not in — i.e. exactly its own team group. A group mapped
  //       to ANOTHER cwd is NOT allowed (falls through to the ownership check
  //       below, which rejects it).
  //   (c) a DM to a user on the bot's allowlist (falling back to the main
  //       allowedUserIds when the per-bot list is empty/absent — the same
  //       fallback rule the ingress gateway uses, or a DM accepted at intake
  //       via the main list could never be answered).
  // Everything else falls through UNCHANGED to the existing gate (which stays
  // byte-identical for non-legacy sessions).
  const legacy = (cfg.legacyBots ?? []).find((b) => workspaceKey(b.cwd) === sessionKey);
  if (legacy) {
    if (legacy.groupAllowedUserIds !== undefined) {
      const mapped = cfg.groupDirectories[chatId];
      const groupUsers = Object.hasOwn(legacy.groupAllowedUserIds, chatId)
        ? legacy.groupAllowedUserIds[chatId] : undefined;
      const allowedGroup = chatId.startsWith("-") && Boolean(groupUsers?.length) &&
        (mapped === undefined || mapped === legacy.cwd);
      const allowedDm = (legacy.allowedUserIds ?? []).map(String).includes(chatId);
      if (allowedGroup || allowedDm) return;
      throw new Error(`${caller}: chat_id ${chatId} not allowlisted for scoped legacy session`);
    }
    const mapped = cfg.groupDirectories[chatId];
    const ownMappedGroup = mapped !== undefined && mapped === legacy.cwd;
    const unmappedGroup = mapped === undefined && chatId.startsWith("-");
    const dmUserIds = legacy.allowedUserIds?.length ? legacy.allowedUserIds : cfg.allowedUserIds;
    const allowedDm = dmUserIds.map(String).includes(chatId);
    if (ownMappedGroup || unmappedGroup || allowedDm) return;
  }
  const allowed =
    Boolean(cfg.groupDirectories[chatId]) ||
    cfg.allowedUserIds.map(String).includes(chatId);
  if (!allowed) {
    throw new Error(
      `${caller}: chat_id ${chatId} not allowlisted (no groupDirectories/allowedUserIds match)`,
    );
  }
  const ownerKey = workspaceKey(resolveGroupCwd(chatId, cfg.groupDirectories));
  if (ownerKey !== sessionKey) {
    throw new Error(
      `${caller}: chat_id ${chatId} not allowlisted for session ${sessionKey} (owner ${ownerKey})`,
    );
  }
}

/**
 * Build the egress config from current typed settings. Now that Task 7 added
 * `groupDirectories` and `useBrokerSessions` to `TelegramConfig`, we read
 * them directly from `getSettings().telegram` — no raw file read needed.
 */
function buildEgressCfg(): TelegramEgressConfig {
  const { groupDirectories, allowedUserIds, legacyBots } = getSettings().telegram;
  return { groupDirectories: groupDirectories ?? {}, allowedUserIds, legacyBots };
}

async function sendDocumentToChat(token: string, chatId: string, filePath: string): Promise<void> {
  const file = Bun.file(filePath);
  if (!(await file.exists())) {
    console.error(`[Telegram] broker sendDocument: file not found: ${filePath}`);
    return;
  }
  const form = new FormData();
  form.append("chat_id", chatId);
  form.append("document", file, basename(filePath));
  // Uses the token PARAM (latent bug fix: this fetch read
  // getSettings().telegram.token, silently ignoring the caller's token — a
  // legacy lane's attachment would have gone out via the main bot).
  const res = await fetch(`${API_BASE}${token}/sendDocument`, {
    method: "POST",
    body: form,
    // multipart can't route through callApi (JSON-only); it needs its own
    // timeout so a wedged upload can't hang the lane's egress forever.
    signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Telegram sendDocument failed: ${res.status} ${text}`);
  }
}

/**
 * Resolve a Telegram reply-target message id from either a bare numeric id or
 * the inbox composite form `tg:<chat_id>:<message_id>`. #88: meta.message_id is
 * stamped composite, so `Number(replyTo)` was NaN for every broker reply —
 * quote-replies and `[react:]` reactions were silently dropped.
 */
export function parseTelegramMsgId(replyTo: string | undefined): number | undefined {
  if (replyTo === undefined) return undefined;
  const raw = replyTo.startsWith("tg:") ? replyTo.split(":")[2] : replyTo;
  const n = Number(raw);
  return Number.isFinite(n) && raw !== "" ? n : undefined;
}

/** Post `text` in surrogate-safe ≤4096 chunks; `replyTo` rides only the first chunk. */
async function sendTelegramText(
  token: string,
  chatId: string,
  text: string,
  replyTo?: string,
): Promise<void> {
  const replyMsgId = parseTelegramMsgId(replyTo);
  const chunks = chunkTelegramText(text);
  for (let i = 0; i < chunks.length; i++) {
    const body: Record<string, unknown> = { chat_id: chatId, text: chunks[i] };
    if (i === 0 && replyMsgId !== undefined) body.reply_to_message_id = replyMsgId;
    // #44: sendMessage POST is not retried on network error — the message may have
    // already landed; duplicate sends are worse than a rare drop.
    await callApi(token, "sendMessage", body, { noRetryOnNetworkError: true });
  }
}

/**
 * Broker egress callback for the shim's `reply` frame, Telegram side. Runs the
 * fail-closed gate, then: applies a `[react:]` directive (setMessageReaction on
 * the message being replied to), sends each file via sendDocument, and posts the
 * cleaned text in ≤4096-char surrogate-safe chunks. `replyTo` becomes
 * `reply_to_message_id` on the first chunk.
 */
export async function brokerTelegramReply(
  sessionKey: string,
  chatId: string,
  text: string,
  replyTo?: string,
  files?: string[],
): Promise<void> {
  const tg = getSettings().telegram;
  // A legacy lane's reply rides ITS bot's token (the one the team sees);
  // everyone else keeps the main token.
  const { token } = resolveEgressBot(sessionKey, { token: tg.token, legacyBots: tg.legacyBots });
  if (!token) throw new Error("brokerTelegramReply: Telegram token not configured");
  const cfg = buildEgressCfg();
  assertTelegramEgressAllowed("brokerTelegramReply", sessionKey, chatId, cfg);

  const { cleanedText, reactionEmoji } = extractReactionDirective(text);

  // React to the replied-to message (best-effort — TG only allows reactions on
  // an existing message, and only a subset of emoji; a failure just drops it).
  if (reactionEmoji && replyTo) {
    const replyMsgId = parseTelegramMsgId(replyTo); // #88: composite-aware
    if (replyMsgId !== undefined) {
      await callApi(token, "setMessageReaction", {
        chat_id: chatId,
        message_id: replyMsgId,
        reaction: [{ type: "emoji", emoji: reactionEmoji }],
      }).catch((err) =>
        console.error(
          `[Telegram] broker reaction failed: ${err instanceof Error ? err.message : err}`,
        ),
      );
    }
  }

  if (files && files.length > 0) {
    for (const fp of files) {
      try {
        await sendDocumentToChat(token, chatId, fp);
      } catch (err) {
        console.error(
          `[Telegram] broker file send failed for ${fp}: ${err instanceof Error ? err.message : err}`,
        );
        await sendTelegramText(token, chatId, `⚠️ Couldn't attach: ${basename(fp)}`);
      }
    }
  }

  if (cleanedText) {
    await sendTelegramText(token, chatId, cleanedText, replyTo);
  }
}

// brokerTelegramProgress: chatId → the message id of the current turn's editable
// status line. The first call sends it; each subsequent call edits it in place
// (editMessageText), so the user watches the agent's intent update without spam.
const tgStatusMsg = new Map<string, number>();

/**
 * Broker egress for the shim's `progress` tool, Telegram side. Same fail-closed
 * gate as brokerTelegramReply. First call sends a status message; later calls
 * edit it in place. A lost message (edit fails — deleted) is forgotten so the
 * next progress call posts a fresh one. Best-effort beyond the gate.
 */
export async function brokerTelegramProgress(
  sessionKey: string,
  chatId: string,
  text: string,
): Promise<void> {
  const tg = getSettings().telegram;
  // Same per-lane token routing as brokerTelegramReply.
  const { token } = resolveEgressBot(sessionKey, { token: tg.token, legacyBots: tg.legacyBots });
  if (!token) return;
  const cfg = buildEgressCfg();
  assertTelegramEgressAllowed("brokerTelegramProgress", sessionKey, chatId, cfg);
  const clean =
    text.replace(/\[react:[^\]\r\n]+\]/gi, "").trim().slice(0, TELEGRAM_MAX_LEN) || "⏳ …";
  const existing = tgStatusMsg.get(chatId);
  try {
    if (existing !== undefined) {
      await callApi(token, "editMessageText", {
        chat_id: chatId,
        message_id: existing,
        text: clean,
      });
    } else {
      const res = await callApi<{ ok: boolean; result: { message_id: number } }>(
        token,
        "sendMessage",
        { chat_id: chatId, text: clean },
      );
      tgStatusMsg.set(chatId, res.result.message_id);
    }
  } catch (err) {
    tgStatusMsg.delete(chatId);
    console.error(
      `[Telegram] broker progress failed for ${chatId}: ${err instanceof Error ? err.message : err}`,
    );
  }
}

/** Delete + forget the live status message for a chat (called on the turn-final reply). */
export function clearTelegramStatus(chatId: string, sessionKey?: string): void {
  const id = tgStatusMsg.get(chatId);
  tgStatusMsg.delete(chatId);
  if (id === undefined) return;
  try {
    const tg = getSettings().telegram;
    const token = sessionKey
      ? resolveEgressBot(sessionKey, { token: tg.token, legacyBots: tg.legacyBots }).token
      : tg.token;
    if (token) {
      void callApi(token, "deleteMessage", { chat_id: chatId, message_id: id }).catch(() => {});
    }
  } catch {
    /* settings unavailable in unit tests — in-memory map cleared above */
  }
}

/**
 * Raw Telegram transport for the opt-in activity feed — a SEPARATE editable
 * message from brokerTelegramProgress's status line (the feed keeps its own
 * message id map in start.ts). Mirrors discordStatusTransport's {post,edit,del}
 * shape so feedStatus can pick a transport by source.
 *
 * #81: the token is resolved LIVE from `getSettings().telegram.token` on every
 * call (the `fallbackToken` is only used before settings are loaded / when a
 * caller passes an explicit override). start.ts builds this transport ONCE at
 * boot, so closing over a snapshot meant a rotated token silently killed the
 * feed while every other egress path — which already reads the token live —
 * kept working. Resolving per-call hot-reloads it for free.
 */
export function telegramFeedTransport(fallbackToken?: string): {
  post: (chatId: string, text: string) => Promise<string>;
  edit: (chatId: string, msgId: string, text: string) => Promise<unknown>;
  del: (chatId: string, msgId: string) => Promise<unknown>;
} {
  const clip = (t: string): string => t.slice(0, TELEGRAM_MAX_LEN) || "⏳ …";
  const liveToken = (): string => {
    try {
      return getSettings().telegram.token || fallbackToken || "";
    } catch {
      return fallbackToken || "";
    }
  };
  return {
    post: async (chatId, text) => {
      const res = await callApi<{ ok: boolean; result: { message_id: number } }>(liveToken(), "sendMessage", {
        chat_id: chatId,
        text: clip(text),
      });
      return String(res.result.message_id);
    },
    edit: (chatId, msgId, text) =>
      callApi(liveToken(), "editMessageText", { chat_id: chatId, message_id: Number(msgId), text: clip(text) }),
    del: (chatId, msgId) => callApi(liveToken(), "deleteMessage", { chat_id: chatId, message_id: Number(msgId) }),
  };
}

/**
 * Read-access gate for the `fetch_history` tool, Telegram side: resolves if
 * `sessionKey` may read `chatId`'s message_log, rejects otherwise. Wired by
 * start.ts to onCanAccessChat — the SAME gate as the reply egress (a lane may
 * only read back chats it may write to). Throws an `allowlist`-tagged Error.
 */
export async function assertTelegramCanAccessChat(
  sessionKey: string,
  chatId: string,
): Promise<void> {
  assertTelegramEgressAllowed("fetch_history", sessionKey, chatId, buildEgressCfg());
}

/**
 * Broker "typing…" indicator, Telegram side. Sends a sendChatAction("typing")
 * for the chat — TG typing auto-expires after ~5s, so the daemon refreshes it
 * on an interval (start.ts's typing loop) until the turn-final reply. Fully
 * best-effort (no gate: chat action is harmless and the caller may have no
 * sessionKey ownership context to check — same shape as discord's
 * brokerSendTyping). When the caller DOES have the lane's sessionKey (start.ts
 * onInbound), pass it so a legacy lane's typing rides its own bot's token —
 * the main bot isn't in a legacy team group and its chat action would 400.
 */
export async function brokerTelegramSendTyping(chatId: string, sessionKey?: string): Promise<void> {
  const tg = getSettings().telegram;
  const token = sessionKey
    ? resolveEgressBot(sessionKey, { token: tg.token, legacyBots: tg.legacyBots }).token
    : tg.token;
  if (!token) return;
  await callApi(token, "sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
}
