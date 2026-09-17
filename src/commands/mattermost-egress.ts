/**
 * Broker → Mattermost egress (the third platform beside telegram-egress.ts and
 * discord.ts's brokerReply). start.ts routes every shim `reply` / `progress`
 * frame for a MATTERMOST channel here via `ipc.resolveChatSource(chatId)`.
 *
 * Same fail-closed gate as the other two, and for the same reason: a lane is an
 * interactive Claude session fed untrusted content, so an ungated `chat_id` is
 * an exfiltration primitive. The gate is:
 *
 *   1. Allowlist: `chat_id` ∈ channelDirectories keys ∪ the mirrored-lane map
 *      ∪ any channel resolvable through teamDirectories. A channel the intake
 *      gateway would accept must be answerable here, or we recreate #87(b) —
 *      accepted at intake, refused at egress → the lane burns tokens and the
 *      row replays to the 48h cap.
 *   2. Ownership: the channel's sessionKey must equal the replying `sessionKey`,
 *      so lane A cannot reply into lane B's channel.
 *
 * The ownership half asks `mattermost.ts` for the key rather than recomputing
 * it: a mirrored channel's key comes from the server's own `purpose` field, and
 * a second implementation of that lookup is a divergence waiting to happen.
 *
 * A gate failure throws an `allowlist`-tagged Error so ipc.ts maps it to the
 * `chat_id not allowlisted` ack (it regex-matches /allowlist/i).
 *
 * Own fetch wrapper, deliberately not discord-api's: different base URL, error
 * shape, and rate-limit semantics, and Discord's global-429 circuit breaker
 * must not bleed across platforms.
 */

import { basename } from "node:path";
import { existsSync, statSync } from "node:fs";
import { getSettings } from "../config";
import type { MattermostConfig } from "../config";
import { workspaceKey } from "../router/session-key";
import { getActiveMattermostLaneKeys } from "./mattermost";

/** Mattermost's default MaxPostSize. Longer posts are rejected outright. */
export const MATTERMOST_MAX_LEN = 16_383;

const ATTEMPT_TIMEOUT_MS = 30_000;
const MAX_RETRIES = 4;
const BASE_BACKOFF_MS = 500;
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);

/** Cloudflare 403s a default runtime UA, so every request carries our own. */
const USER_AGENT = "hermes-mattermost/1.0";

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

type ApiConfig = { baseUrl: string; token: string };

/**
 * One Mattermost API call with backoff on 429/5xx.
 *
 * `retry: false` for mutating sends (#44, carried over from Telegram): the post
 * may already have landed, and a duplicate is worse than a rare drop — the
 * inbox's at-least-once replay recovers a genuine one.
 */
async function callApi<T>(
  cfg: ApiConfig,
  path: string,
  init: RequestInit = {},
  retry = true,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= (retry ? MAX_RETRIES : 0); attempt += 1) {
    try {
      const res = await fetch(`${cfg.baseUrl}/api/v4${path}`, {
        ...init,
        headers: {
          Authorization: `Bearer ${cfg.token}`,
          "User-Agent": USER_AGENT,
          ...(init.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        const err = new Error(
          `Mattermost ${init.method ?? "GET"} ${path} → ${res.status}: ${body.slice(0, 200)}`,
        );
        if (retry && RETRYABLE_STATUS.has(res.status) && attempt < MAX_RETRIES) {
          // Mattermost sends a plain Retry-After in seconds on 429.
          const ra = Number(res.headers.get("Retry-After"));
          await sleep(Number.isFinite(ra) && ra > 0 ? ra * 1000 : BASE_BACKOFF_MS * 2 ** attempt);
          lastErr = err;
          continue;
        }
        throw err;
      }
      return (await res.json()) as T;
    } catch (err) {
      lastErr = err;
      if (!retry || attempt >= MAX_RETRIES) throw err;
      await sleep(BASE_BACKOFF_MS * 2 ** attempt);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ---------------------------------------------------------------------------
// Gate
// ---------------------------------------------------------------------------

export type MattermostEgressConfig = Pick<
  MattermostConfig,
  "channelDirectories" | "teamDirectories" | "allowedUserIds"
> & { laneKeys: Record<string, string>; defaultCwd?: string };

/** Live read, so a settings reload takes effect without a daemon restart. */
function buildEgressCfg(): MattermostEgressConfig {
  const mm = getSettings().mattermost;
  return {
    channelDirectories: mm?.channelDirectories ?? {},
    teamDirectories: mm?.teamDirectories ?? {},
    allowedUserIds: mm?.allowedUserIds ?? [],
    laneKeys: getActiveMattermostLaneKeys(),
  };
}

/**
 * The sessionKey that owns `channelId`, or null when nothing maps it.
 *
 * Mirrors intake's `resolveMattermostSessionKey`: a mirrored channel is keyed by
 * the Discord lane it mirrors, everything else by its own workspace.
 */
export function mattermostChannelOwner(
  channelId: string,
  cfg: MattermostEgressConfig,
): string | null {
  const lane = cfg.laneKeys[channelId];
  if (lane) return lane;
  const cwd = cfg.channelDirectories[channelId] ?? cfg.defaultCwd;
  return cwd ? workspaceKey(cwd) : null;
}

/**
 * Fail-closed egress gate. Throws an `allowlist`-tagged Error on refusal.
 *
 * A DM channel is not in any map, so it is allowed only when the replying lane
 * already owns it by another route — i.e. never by default. That is deliberate:
 * teamDirectories widens intake to a whole team, and letting egress infer a DM
 * owner from the same map would let one lane answer any DM in it.
 */
export function assertMattermostEgressAllowed(
  caller: string,
  sessionKey: string,
  channelId: string,
  cfg: MattermostEgressConfig,
): void {
  const owner = mattermostChannelOwner(channelId, cfg);
  if (!owner) {
    throw new Error(
      `${caller}: channel ${channelId} not allowlisted (no channelDirectories/lane-map match)`,
    );
  }
  if (owner !== sessionKey) {
    throw new Error(
      `${caller}: channel ${channelId} not allowlisted for this lane (owned by ${owner}, caller ${sessionKey})`,
    );
  }
}

/**
 * Read-access gate for `fetch_history`, Mattermost side — the SAME gate as the
 * reply egress (a lane may only read back channels it may write to).
 */
export async function assertMattermostCanAccessChat(
  sessionKey: string,
  channelId: string,
): Promise<void> {
  assertMattermostEgressAllowed("fetch_history", sessionKey, channelId, buildEgressCfg());
}

// ---------------------------------------------------------------------------
// Send helpers
// ---------------------------------------------------------------------------

function apiConfig(): ApiConfig {
  // #81: resolve the token LIVE per call. start.ts builds the feed transport
  // once at boot, and a snapshot meant a rotated token silently killed the feed.
  const mm = getSettings().mattermost;
  return { baseUrl: mm?.baseUrl ?? "", token: mm?.token ?? "" };
}

/** Split on a newline boundary where possible, so a long reply stays readable. */
function chunkText(text: string): string[] {
  if (text.length <= MATTERMOST_MAX_LEN) return [text];
  const out: string[] = [];
  let rest = text;
  while (rest.length > MATTERMOST_MAX_LEN) {
    const window = rest.slice(0, MATTERMOST_MAX_LEN);
    const cut = window.lastIndexOf("\n");
    const at = cut > MATTERMOST_MAX_LEN / 2 ? cut : MATTERMOST_MAX_LEN;
    out.push(rest.slice(0, at));
    rest = rest.slice(at).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}

async function createPost(
  cfg: ApiConfig,
  channelId: string,
  message: string,
  rootId?: string,
  fileIds?: string[],
): Promise<{ id: string }> {
  return callApi<{ id: string }>(
    cfg,
    "/posts",
    {
      method: "POST",
      body: JSON.stringify({
        channel_id: channelId,
        message,
        ...(rootId ? { root_id: rootId } : {}),
        ...(fileIds?.length ? { file_ids: fileIds } : {}),
      }),
    },
    false,
  );
}

/** Two-step upload: POST /files gets an id, which /posts then references. */
async function uploadFile(cfg: ApiConfig, channelId: string, path: string): Promise<string> {
  if (!existsSync(path)) throw new Error(`file not found: ${path}`);
  const form = new FormData();
  form.append("channel_id", channelId);
  form.append("files", new Blob([await Bun.file(path).arrayBuffer()]), basename(path));
  const res = await callApi<{ file_infos: Array<{ id: string }> }>(
    cfg,
    "/files",
    { method: "POST", body: form },
    false,
  );
  const id = res.file_infos?.[0]?.id;
  if (!id) throw new Error(`upload returned no file id for ${basename(path)}`);
  return id;
}

/**
 * `[react:👍]` anywhere in the text means "react to the replied-to message".
 * Same directive the Discord and Telegram paths implement.
 */
function extractReactionDirective(text: string): {
  cleanedText: string;
  reactionEmoji: string | null;
} {
  const m = /\[react:([^\]\r\n]+)\]/i.exec(text);
  return {
    cleanedText: text.replace(/\[react:[^\]\r\n]+\]/gi, "").trim(),
    reactionEmoji: m?.[1]?.trim() ?? null,
  };
}

/**
 * Mattermost reactions are keyed by emoji NAME, not by the character, and there
 * is no endpoint to look one up from a codepoint. Covering the handful the
 * agents actually send beats shipping a 1,800-entry table; anything else is
 * dropped (best-effort, exactly like Telegram's reaction subset).
 */
const EMOJI_NAMES: Record<string, string> = {
  "👍": "+1",
  "👎": "-1",
  "✅": "white_check_mark",
  "❌": "x",
  "👀": "eyes",
  "🎉": "tada",
  "🔥": "fire",
  "🚀": "rocket",
  "⚠️": "warning",
  "❤️": "heart",
  "🙏": "pray",
  "😄": "smile",
  "🤔": "thinking_face",
  "⏳": "hourglass_flowing_sand",
};

/** Strip a `mm:<channel>:<post>` composite back to the bare post id. */
function parseMattermostPostId(raw: string): string | undefined {
  const id = raw.startsWith("mm:") ? raw.split(":").pop() : raw;
  return id && id.length > 0 ? id : undefined;
}

// ---------------------------------------------------------------------------
// Broker entry points
// ---------------------------------------------------------------------------

/**
 * Broker egress for the shim's `reply` tool. Gated, then: optional reaction,
 * then files (each failure degrades to a `⚠️ Couldn't attach:` note rather than
 * failing the whole reply), then the text.
 */
export async function brokerMattermostReply(
  sessionKey: string,
  channelId: string,
  text: string,
  replyTo?: string,
  files?: string[],
): Promise<void> {
  const cfg = apiConfig();
  if (!cfg.token || !cfg.baseUrl) {
    throw new Error("brokerMattermostReply: Mattermost baseUrl/token not configured");
  }
  assertMattermostEgressAllowed("brokerMattermostReply", sessionKey, channelId, buildEgressCfg());

  const { cleanedText, reactionEmoji } = extractReactionDirective(text);
  const rootId = replyTo ? parseMattermostPostId(replyTo) : undefined;

  if (reactionEmoji && rootId) {
    const name = EMOJI_NAMES[reactionEmoji];
    if (name) {
      const me = await callApi<{ id: string }>(cfg, "/users/me").catch(() => null);
      if (me) {
        await callApi(
          cfg,
          "/reactions",
          {
            method: "POST",
            body: JSON.stringify({ user_id: me.id, post_id: rootId, emoji_name: name }),
          },
          false,
        ).catch((err) =>
          console.error(
            `[Mattermost] broker reaction failed: ${err instanceof Error ? err.message : err}`,
          ),
        );
      }
    } else {
      console.warn(`[Mattermost] no emoji name for ${reactionEmoji}; reaction dropped`);
    }
  }

  for (const fp of files ?? []) {
    try {
      const fileId = await uploadFile(cfg, channelId, fp);
      await createPost(cfg, channelId, "", rootId, [fileId]);
    } catch (err) {
      console.error(
        `[Mattermost] broker file send failed for ${fp}: ${err instanceof Error ? err.message : err}`,
      );
      const size = existsSync(fp) ? ` (${statSync(fp).size} bytes)` : "";
      await createPost(cfg, channelId, `⚠️ Couldn't attach: ${basename(fp)}${size}`, rootId).catch(
        () => {},
      );
    }
  }

  for (const chunk of chunkText(cleanedText)) {
    if (chunk.trim()) await createPost(cfg, channelId, chunk, rootId);
  }
}

// channelId → the post id of the current turn's editable status line.
const mmStatusPost = new Map<string, string>();

/**
 * Broker egress for the shim's `progress` tool. First call posts the status
 * line; later calls edit it in place, so the user watches the agent's intent
 * update without spam. A lost post (edit fails — deleted) is forgotten so the
 * next call posts fresh. Best-effort beyond the gate.
 */
export async function brokerMattermostProgress(
  sessionKey: string,
  channelId: string,
  text: string,
): Promise<void> {
  const cfg = apiConfig();
  if (!cfg.token || !cfg.baseUrl) return;
  assertMattermostEgressAllowed("brokerMattermostProgress", sessionKey, channelId, buildEgressCfg());
  const clean =
    text.replace(/\[react:[^\]\r\n]+\]/gi, "").trim().slice(0, MATTERMOST_MAX_LEN) || "⏳ …";
  const existing = mmStatusPost.get(channelId);
  try {
    if (existing !== undefined) {
      await callApi(cfg, `/posts/${existing}`, {
        method: "PUT",
        body: JSON.stringify({ id: existing, message: clean }),
      });
    } else {
      const post = await createPost(cfg, channelId, clean);
      mmStatusPost.set(channelId, post.id);
    }
  } catch (err) {
    mmStatusPost.delete(channelId);
    console.error(
      `[Mattermost] broker progress failed for ${channelId}: ${err instanceof Error ? err.message : err}`,
    );
  }
}

/** Drop the status line's id so the next progress call posts a fresh one. */
export function clearMattermostStatus(channelId: string): void {
  mmStatusPost.delete(channelId);
}

/**
 * Live-feed transport for start.ts's streaming output. Token resolved per call
 * (#81) — a boot-time snapshot silently dies on a rotation.
 */
export function mattermostFeedTransport(): {
  post: (channelId: string, text: string) => Promise<string>;
  edit: (channelId: string, msgId: string, text: string) => Promise<unknown>;
  del: (channelId: string, msgId: string) => Promise<unknown>;
} {
  const clip = (t: string): string => t.slice(0, MATTERMOST_MAX_LEN) || "⏳ …";
  return {
    post: async (channelId, text) => (await createPost(apiConfig(), channelId, clip(text))).id,
    edit: (channelId, msgId, text) =>
      callApi(apiConfig(), `/posts/${msgId}`, {
        method: "PUT",
        body: JSON.stringify({ id: msgId, message: clip(text) }),
      }),
    del: (_channelId, msgId) => callApi(apiConfig(), `/posts/${msgId}`, { method: "DELETE" }),
  };
}

/**
 * Broker "typing…" indicator. Mattermost's typing event is websocket-only (the
 * REST API has no equivalent), and the gateway's socket is a client connection
 * we do not expose here — so this is a deliberate no-op rather than a fake.
 * Kept for signature parity with the other platforms' typing loop.
 */
export async function brokerMattermostSendTyping(
  _channelId: string,
  _sessionKey?: string,
): Promise<void> {
  // Intentionally empty — see the doc comment above.
}
