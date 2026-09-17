/**
 * Source-aware egress routing for the broker (start.ts onReply/onProgress).
 *
 * The IPC reply/progress callbacks carry no platform discriminator — start.ts
 * resolves the inbound row's source via `latestChatSource(inboxDb, sessionKey,
 * chatId)` and then asks this pure helper which egress path to take. Telegram
 * goes to the Bot API egress (telegram-egress.ts), Mattermost to its REST
 * egress (mattermost-egress.ts); everything else takes the existing,
 * unchanged Discord path.
 *
 * Deliberately an exhaustive match rather than `!== "telegram"`: the old
 * two-value shape made "not telegram" mean "discord", so adding a third
 * platform would have silently POSTed Mattermost channel ids at discord.com.
 *
 * Kept as a tiny pure function (no I/O, no config) so the routing decision is
 * unit-testable in isolation from the live broker.
 */

import { createHash } from "node:crypto";

import type { MessageSource } from "../broker/inbox";

export function egressTarget(source: MessageSource): "discord" | "telegram" | "mattermost" {
  if (source === "telegram") return "telegram";
  if (source === "mattermost") return "mattermost";
  return "discord";
}

/**
 * What a reply frame does at the platform layer.
 *
 * `silent` (2026/08/31) exists so a scheduled duty with nothing to report can
 * close its inbox row without posting — the alternative was a bare ✅ in the
 * channel or a mute lane that the reply-SLA watchdog recycles for owing an
 * answer. The subtlety is that suppressing the send is NOT the whole story: the
 * turn is over, so its teardown (stop the typing indicator, clear the progress
 * status line, disarm the feed) must still run, or the lane leaves visible
 * artifacts behind — louder than the ✅ the flag removes.
 *
 * `log` covers the message log + recall mirror, whose contract is "only after a
 * successful send" — a silent ack sent nothing, so it records nothing.
 *
 * silent on a non-final reply is ignored, matching the broker (see ipc.ts).
 */
export function replyEgressPlan(r: { final?: boolean; silent?: boolean }): {
  teardown: boolean;
  send: boolean;
  log: boolean;
} {
  const final = r.final === true;
  const silent = final && r.silent === true;
  return { teardown: final, send: !silent, log: !silent };
}

/**
 * How long an identical outbound is treated as a repost of the previous one.
 * 15 minutes: long enough to cover a nudge (cooldown 120s, budget 2) plus a
 * recycle-and-replay round trip, short enough that a genuinely repeated answer
 * ("what's the status?" → same status an hour later) still posts.
 */
export const REPLY_DEDUPE_MS = 15 * 60_000;

/** How long after a nudge an outbound is attributed to it (spec 2026-09-08). */
export const NUDGE_ATTRIBUTION_MS = 30_000;

export function sha256Hex(v: string): string {
  return createHash("sha256").update(v, "utf8").digest("hex");
}

/**
 * Is this reply a verbatim repost of the last thing the lane said in this chat?
 *
 * The reply-egress nudge can tell a lane "your answer never went out" when it
 * did (2026-09-08: a 629-char outbound at 11:30:43, nudged at 11:41:00,
 * byte-identical repost at 11:41:15). The nudge itself now checks for egress
 * first, but that check reads the daemon's own bookkeeping — this is the
 * backstop at the last possible moment, and it also covers the recycle-then-
 * replay path, where a fresh lane re-answers a row it cannot know was answered.
 *
 * Returns null to post normally, or the digest + age of the original to
 * suppress. Suppressing only skips the POST: the caller still tears the turn
 * down and still lets the row close, so a swallowed duplicate never turns into
 * a mute lane the watchdog recycles.
 *
 * Never suppresses a reply carrying attachments (the files may differ even when
 * the caption doesn't) or an empty body.
 */
export function duplicateOutbound(r: {
  text: string;
  files?: string[] | null;
  last: { content: string; ts: number } | null;
  now: number;
  windowMs?: number;
}): { sha: string; ageMs: number } | null {
  if (!r.last) return null;
  if ((r.files?.length ?? 0) > 0) return null;
  if (r.text.trim().length === 0) return null;
  const ageMs = r.now - r.last.ts;
  // A negative age means a clock jump or a future-stamped row: not evidence.
  if (ageMs < 0 || ageMs > (r.windowMs ?? REPLY_DEDUPE_MS)) return null;
  const sha = sha256Hex(r.text);
  if (sha !== sha256Hex(r.last.content)) return null;
  return { sha, ageMs };
}
