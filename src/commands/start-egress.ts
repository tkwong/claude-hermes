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
