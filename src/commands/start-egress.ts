/**
 * Source-aware egress routing for the broker (start.ts onReply/onProgress).
 *
 * The IPC reply/progress callbacks carry no platform discriminator — start.ts
 * resolves the inbound row's source via `latestChatSource(inboxDb, sessionKey,
 * chatId)` and then asks this pure helper which egress path to take. Telegram
 * goes to the Bot API egress (telegram-egress.ts); everything else takes the
 * existing, unchanged Discord path.
 *
 * Kept as a tiny pure function (no I/O, no config) so the routing decision is
 * unit-testable in isolation from the live broker.
 */

import type { MessageSource } from "../broker/inbox";

export function egressTarget(source: MessageSource): "discord" | "telegram" {
  return source === "telegram" ? "telegram" : "discord";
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
