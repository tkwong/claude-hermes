/**
 * Live mirror of broker traffic into the lane's own `messages` table.
 *
 * The backfill (backfill-messages.ts) is a one-shot catch-up; this is what
 * stops the gap from reopening the moment it finishes. Same row shape, same
 * insert path, same (origin, origin_id) provenance — so a message written live
 * and the same message replayed by a later backfill collapse to one row
 * instead of doubling up.
 *
 * Best-effort by construction: recall is a convenience, egress is not. A mirror
 * failure is logged and swallowed, never surfaced into the send path.
 */

import type { MessageRole } from "./repos/messages";
import { type BackfillStats, backfillInto, scopeForSessionKey } from "./backfill-messages";
import type { Database } from "./db";
import { getSharedDb } from "./shared-db";

export interface MirrorInput {
  /**
   * Lane cwd — picks WHICH state.db this lands in. Undefined when the caller
   * could not resolve the lane (e.g. it is no longer supervised); the message
   * is then dropped, never redirected. See mirrorMessage.
   */
  cwd: string | undefined;
  sessionKey: string;
  source: string;
  chatId: string;
  threadId?: string | null;
  role: MessageRole;
  content: string;
  /** Which broker table this came from, plus its rowid there. */
  origin: "inbox" | "message_log";
  originId: string;
  /** Epoch ms, as the broker tables store it. Defaults to now. */
  tsMs?: number;
}

export function writeMirror(db: Database, input: MirrorInput & { cwd: string }): BackfillStats {
  return backfillInto(db, [
    {
      origin: input.origin,
      originId: input.originId,
      sessionKey: input.sessionKey,
      scope: scopeForSessionKey(input.sessionKey),
      source: input.source,
      chatId: input.chatId,
      threadId: input.threadId ?? null,
      cwd: input.cwd,
      role: input.role,
      content: input.content,
      ts: new Date(input.tsMs ?? Date.now()).toISOString(),
    },
  ]);
}

export type MirrorOutcome = "mirrored" | "skipped" | "failed";

/**
 * Mirror one message into its lane's state.db.
 *
 * Returns rather than throws, and reports which of the three things happened so
 * a caller (or a log) can tell "nowhere to put it" apart from "tried and
 * broke". Both are non-events for egress: the message has already been sent.
 *
 * A message with no resolvable cwd is DROPPED, not redirected to process.cwd().
 * The daemon's own state.db is readable by any lane that runs there — a DM lane
 * with no cwd mapping among them — so defaulting would turn a missing recall
 * row into a cross-channel leak.
 */
export async function mirrorMessage(input: MirrorInput): Promise<MirrorOutcome> {
  const { cwd } = input;
  if (!cwd) return "skipped";
  try {
    writeMirror(await getSharedDb(cwd), { ...input, cwd });
    return "mirrored";
  } catch (err) {
    console.error(`Failed to mirror message into ${cwd}:`, err);
    return "failed";
  }
}
