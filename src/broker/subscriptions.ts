/**
 * Event subscriptions (spec 2026-09-23) — wake a lane when something ARRIVES,
 * instead of making it poll.
 *
 * The failure this exists for: a lane waiting on an external reply (an email, a
 * WhatsApp message) has no way to be told it landed, so it arms a daily
 * `schedule_task` and re-checks the mailbox every morning until the thing shows
 * up. That is N lanes each polling the same mailbox, each burning a full turn to
 * discover nothing changed, and each learning the news up to 24h late.
 *
 * A subscription is the other half: ONE watcher process per source matches
 * arrivals against these rows and injects a synthetic inbound the moment one
 * hits — the same durable sendInbound path schedules already use.
 *
 * Two properties carry the whole design:
 *
 *   1. ONE-SHOT by default. A subscription is "wake me when X arrives": it
 *      fires exactly once and is gone. The exception is a STANDING watch
 *      (2026/10/19): a counterparty filter registered once per sender / domain /
 *      regex that fires on every matching arrival and never expires. It exists
 *      because a one-shot watch is only registered when a lane EXPECTS a reply,
 *      so unprompted mail with a deadline (accounts from the accountant) woke
 *      nobody.
 *
 *   2. EVERY one-shot subscription carries a DEADLINE, and it is mandatory. Push
 *      delivery can silently fail — watcher down, connection dropped, filter
 *      too narrow, mail from an address nobody predicted. Without a deadline a
 *      lane that cancelled its daily check in favour of a watch would simply go
 *      quiet forever, which is strictly worse than the polling it replaced. On
 *      the deadline the row fires anyway, with a frame that says the watch
 *      expired unseen and to go look manually. Worst case the lane is back to a
 *      single scheduled check; it can never be back to silence. A standing
 *      watch has no deadline (it is a filter, not a wait): its row stores
 *      STANDING_DEADLINE_AT and the deadline sweep skips it.
 *
 * Double-fire safety mirrors schedules: the fired message_id is DETERMINISTIC —
 * `watch:<id>:<hitKey>` for a match (hitKey = the source's own event id) and
 * `watch:<id>:deadline` for the fallback — so a watcher that injects twice for
 * one arrival, or races the deadline sweep, collapses onto one inbox row via
 * UNIQUE(discord_msg_id).
 *
 * This module never opens its own DB handle: callers pass the broker's inbox
 * Database (openInbox applies the `subscriptions` table schema).
 */

import type { Database } from "bun:sqlite";
import type { InboxMeta, MessageSource } from "./inbox";

/** deadline_at stored on a standing watch — the column is NOT NULL, and the
 *  sweep excludes standing rows anyway. 9999-12-31, so renderers still get a
 *  valid date. */
export const STANDING_DEADLINE_AT = 253_402_300_799_000;

/** discord_msg_id prefix for subscription-fired synthetic inbounds. */
export const WATCH_MSG_PREFIX = "watch:";

/**
 * Sources a subscription may watch. Deliberately ONLY the kinds that have a
 * live watcher: accepting `whatsapp` before its watcher exists would hand a
 * lane a row that can never fire on a match, only on its deadline — a silent
 * downgrade to polling dressed up as a push. Add a kind here in the same change
 * that lands its watcher.
 */
export const SUBSCRIPTION_KINDS = ["email"] as const;
export type SubscriptionKind = (typeof SUBSCRIPTION_KINDS)[number];

/**
 * Per-session row cap — same rationale as MAX_SCHEDULES_PER_SESSION: a runaway
 * lane loop must not be able to accumulate unbounded rows, each of which is a
 * future injection. Enforced at creation with a clear error to the lane.
 */
export const MAX_SUBSCRIPTIONS_PER_SESSION = 20;

/** Deadline floor. Below this the deadline sweep (~30s) is the only thing that
 *  would ever fire, which is a scheduled prompt wearing a watch's clothes. */
export const MIN_DEADLINE_MS = 60_000;

/** Deadline ceiling. A watch is a wait, not a filing cabinet. */
export const MAX_DEADLINE_MS = 90 * 24 * 3600_000;

/** Applied when the caller supplies no deadline. Three days ≈ the rhythm the
 *  daily-recheck lanes had settled on anyway, so the fallback is never worse
 *  than the behaviour this replaces. */
export const DEFAULT_DEADLINE_MS = 72 * 3600_000;

/**
 * What an email subscription matches on. Every field is optional individually
 * but at least ONE must be present — an all-empty match is every message in the
 * mailbox, i.e. a firehose pointed at a lane, so it is rejected at creation.
 *
 * `from` and `subject` are case-insensitive substrings (normalised to lowercase
 * at store time so the watcher's compare is a plain `includes`). `threadId` is
 * an exact provider thread id. `account` narrows to one mailbox; omitted means
 * every mailbox the watcher is configured for.
 */
export interface EmailMatch {
  account?: string;
  from?: string;
  subject?: string;
  threadId?: string;
  /** Case-insensitive regex tested against the raw From / Subject header. */
  fromRegex?: string;
  subjectRegex?: string;
}

export interface SubscriptionRow {
  id: number;
  sessionKey: string;
  chatId: string;
  source: MessageSource;
  cwd: string;
  kind: SubscriptionKind;
  match: EmailMatch;
  prompt: string;
  note: string | null;
  createdAt: number;
  deadlineAt: number;
  firedAt: number | null;
  standing: boolean;
}

interface RawSubscriptionRow {
  id: number;
  session_key: string;
  chat_id: string;
  source: string;
  cwd: string;
  kind: string;
  match_json: string;
  prompt: string;
  note: string | null;
  created_at: number;
  deadline_at: number;
  fired_at: number | null;
  standing?: number | null;
}

function toRow(r: RawSubscriptionRow): SubscriptionRow {
  let match: EmailMatch = {};
  try {
    match = JSON.parse(r.match_json) as EmailMatch;
  } catch {
    // A row whose match JSON is unparseable can never match anything; it still
    // has a deadline, so the lane is woken rather than stranded.
  }
  return {
    id: r.id,
    sessionKey: r.session_key,
    chatId: r.chat_id,
    source: r.source === "telegram" ? "telegram" : r.source === "mattermost" ? "mattermost" : "discord",
    cwd: r.cwd,
    kind: "email",
    match,
    prompt: r.prompt,
    note: r.note,
    createdAt: r.created_at,
    deadlineAt: r.deadline_at,
    firedAt: r.fired_at,
    standing: r.standing === 1,
  };
}

export function isSubscriptionKind(v: unknown): v is SubscriptionKind {
  return typeof v === "string" && (SUBSCRIPTION_KINDS as readonly string[]).includes(v);
}

/**
 * Validate + normalise an email match predicate. Returns an error string rather
 * than throwing so the caller can ack it back to the lane verbatim.
 *
 * Fail-closed on both ends: an empty predicate is a firehose, and an unknown
 * key is almost always a typo for one of the four that work — accepting it
 * silently would produce a watch that quietly matches nothing.
 */
export function normaliseEmailMatch(raw: unknown): { match: EmailMatch } | { error: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "match must be an object" };
  }
  const known = new Set(["account", "from", "subject", "thread_id", "threadId", "from_regex", "subject_regex"]);
  const out: EmailMatch = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!known.has(k)) {
      return {
        error: `unknown match field "${k}" (expected: account, from, subject, thread_id, from_regex, subject_regex)`,
      };
    }
    if (v === undefined || v === null) continue;
    if (typeof v !== "string" || !v.trim()) {
      return { error: `match field "${k}" must be a nonblank string` };
    }
    if (v.length > 512) return { error: `match field "${k}" is too long (max 512 characters)` };
    const val = v.trim();
    if (k === "from_regex" || k === "subject_regex") {
      try {
        new RegExp(val, "i");
      } catch (e) {
        return { error: `match field "${k}" is not a valid regex: ${e instanceof Error ? e.message : String(e)}` };
      }
      if (k === "from_regex") out.fromRegex = val;
      else out.subjectRegex = val;
    } else if (k === "account") out.account = val.toLowerCase();
    else if (k === "from") out.from = val.toLowerCase();
    else if (k === "subject") out.subject = val.toLowerCase();
    else out.threadId = val;
  }
  if (!hasPredicate(out)) {
    return {
      error:
        "match needs at least one of: from, subject, thread_id, from_regex, subject_regex (account alone matches every message)",
    };
  }
  return { match: out };
}

/** At least one field that narrows the match — account alone is a firehose. */
export function hasPredicate(m: EmailMatch): boolean {
  return (
    m.from !== undefined ||
    m.subject !== undefined ||
    m.threadId !== undefined ||
    m.fromRegex !== undefined ||
    m.subjectRegex !== undefined
  );
}

/**
 * Clamp a requested deadline to the supported window. Returns an error string
 * for a deadline already in the past — that is a caller bug (a stale computed
 * timestamp), and silently firing it on the next sweep would hide it.
 */
export function resolveDeadline(requested: number | null | undefined, now: number): { at: number } | { error: string } {
  if (requested === null || requested === undefined) return { at: now + DEFAULT_DEADLINE_MS };
  if (!Number.isFinite(requested)) return { error: "deadline must be a timestamp in epoch milliseconds" };
  const delta = requested - now;
  if (delta < MIN_DEADLINE_MS) {
    return { error: `deadline must be at least ${MIN_DEADLINE_MS / 1000}s in the future` };
  }
  if (delta > MAX_DEADLINE_MS) {
    return { error: `deadline must be within ${MAX_DEADLINE_MS / 86_400_000} days` };
  }
  return { at: Math.round(requested) };
}

export interface NewSubscription {
  sessionKey: string;
  chatId: string;
  source: MessageSource;
  cwd: string;
  kind: SubscriptionKind;
  match: EmailMatch;
  prompt: string;
  note?: string | null;
  deadlineAt: number;
  /** Optional idempotency key — see createSubscription. */
  creationKey?: string;
  /** Fire on every match, never expire (deadlineAt is ignored). */
  standing?: boolean;
}

/**
 * Create a subscription. Mirrors createSchedule, including the durable creation
 * receipt: a lane that retries after an rpc timeout, or replays its inbound
 * after a recycle, must end up with ONE watch, not two. Same key + same payload
 * returns the original row; same key + different payload is a bug and throws.
 */
export function createSubscription(db: Database, s: NewSubscription, now = Date.now()): SubscriptionRow {
  if (s.creationKey !== undefined) {
    const key = s.creationKey;
    if (typeof key !== "string" || !key.trim() || key.length > 256) {
      throw new Error("creation key must be a nonblank string of at most 256 characters");
    }
    const payload = JSON.stringify([
      s.chatId,
      s.source,
      s.cwd,
      s.kind,
      s.match,
      s.prompt,
      s.note ?? null,
      s.standing ? STANDING_DEADLINE_AT : s.deadlineAt,
      ...(s.standing ? ["standing"] : []),
    ]);
    return db
      .transaction(() => {
        const receipt = db
          .query(`SELECT payload, result FROM subscription_creations WHERE session_key = ? AND creation_key = ?`)
          .get(s.sessionKey, key) as { payload: string; result: string } | null;
        if (receipt) {
          if (receipt.payload !== payload) throw new Error("creation key already used with different payload");
          return JSON.parse(receipt.result) as SubscriptionRow;
        }
        const row = createSubscription(db, { ...s, creationKey: undefined }, now);
        db.run(
          `INSERT INTO subscription_creations (session_key, creation_key, payload, result) VALUES (?, ?, ?, ?)`,
          [s.sessionKey, key, payload, JSON.stringify(row)],
        );
        return row;
      })
      .immediate();
  }

  if (!isSubscriptionKind(s.kind)) throw new Error(`unsupported watch kind: ${String(s.kind)}`);
  if (!s.prompt.trim()) throw new Error("prompt must be a nonblank string");

  const open = countOpenSubscriptions(db, s.sessionKey);
  if (open >= MAX_SUBSCRIPTIONS_PER_SESSION) {
    throw new Error(`session already has ${open} open watches (max ${MAX_SUBSCRIPTIONS_PER_SESSION})`);
  }

  const r = db
    .query(
      `INSERT INTO subscriptions (session_key, chat_id, source, cwd, kind, match_json, prompt, note, created_at, deadline_at, standing)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
    )
    .get(
      s.sessionKey,
      s.chatId,
      s.source,
      s.cwd,
      s.kind,
      JSON.stringify(s.match),
      s.prompt,
      s.note ?? null,
      now,
      s.standing ? STANDING_DEADLINE_AT : s.deadlineAt,
      s.standing ? 1 : 0,
    ) as RawSubscriptionRow;
  return toRow(r);
}

/** Open (not yet fired) watches owned by this session, oldest first. */
export function listSubscriptions(db: Database, sessionKey: string): SubscriptionRow[] {
  const rows = db
    .query(`SELECT * FROM subscriptions WHERE session_key = ? AND fired_at IS NULL ORDER BY id ASC`)
    .all(sessionKey) as RawSubscriptionRow[];
  return rows.map(toRow);
}

export function countOpenSubscriptions(db: Database, sessionKey: string): number {
  const r = db
    .query(`SELECT COUNT(*) AS n FROM subscriptions WHERE session_key = ? AND fired_at IS NULL`)
    .get(sessionKey) as { n: number };
  return r.n;
}

/**
 * Cancel a watch. Owner-scoped in the WHERE clause, so a wrong-owner id and an
 * unknown id are indistinguishable to the caller — no existence oracle.
 */
export function cancelSubscription(db: Database, sessionKey: string, id: number): boolean {
  const r = db.run(`DELETE FROM subscriptions WHERE id = ? AND session_key = ? AND fired_at IS NULL`, [id, sessionKey]);
  return r.changes > 0;
}

/**
 * Every open watch of a kind, across all sessions — the watcher's view. Not
 * owner-scoped on purpose: the watcher is the broker-side process that matches
 * arrivals for everyone. (Whether it reads this over the producer socket or in
 *-process is the watcher's design problem, not this module's.)
 */
export function openSubscriptions(db: Database, kind: SubscriptionKind): SubscriptionRow[] {
  const rows = db
    .query(`SELECT * FROM subscriptions WHERE kind = ? AND fired_at IS NULL ORDER BY id ASC`)
    .all(kind) as RawSubscriptionRow[];
  return rows.map(toRow);
}

/** Open watches whose deadline has passed — the fallback sweep's input. */
export function dueDeadlines(db: Database, now: number): SubscriptionRow[] {
  const rows = db
    .query(`SELECT * FROM subscriptions WHERE fired_at IS NULL AND standing = 0 AND deadline_at <= ? ORDER BY id ASC`)
    .all(now) as RawSubscriptionRow[];
  return rows.map(toRow);
}

/**
 * Mark a watch fired. Conditional on it still being open, so the return value
 * is the race winner: two callers (a watcher hit and the deadline sweep landing
 * in the same tick) both attempt it and exactly one gets true.
 */
export function markFired(db: Database, id: number, now: number): boolean {
  const r = db.run(`UPDATE subscriptions SET fired_at = ? WHERE id = ? AND fired_at IS NULL`, [now, id]);
  return r.changes > 0;
}

/** Describe a match predicate for a human reading /watch output. */
export function describeMatch(m: EmailMatch): string {
  const parts: string[] = [];
  if (m.account) parts.push(`account=${m.account}`);
  if (m.from) parts.push(`from~${m.from}`);
  if (m.subject) parts.push(`subject~${m.subject}`);
  if (m.threadId) parts.push(`thread=${m.threadId}`);
  if (m.fromRegex) parts.push(`from=/${m.fromRegex}/i`);
  if (m.subjectRegex) parts.push(`subject=/${m.subjectRegex}/i`);
  return parts.join(" ");
}

/**
 * The frame injected when an arrival matches. `summary` is the watcher's
 * one-line description of what landed (sender / subject) so the lane does not
 * have to re-fetch just to know whether this is the thing it was waiting for.
 */
export function hitFrame(s: SubscriptionRow, summary: string): string {
  return [
    `[Watch #${s.id} fired — ${s.kind} arrived]`,
    summary,
    "",
    s.prompt,
    "",
    s.standing
      ? "[Standing-watch wake — new mail from a counterparty this lane watches has ARRIVED. Read it, act on anything it asks (deadlines especially), then ALWAYS close with exactly ONE final reply via the reply tool; a turn with no reply is never marked answered. This watch is still armed and will fire again on the next match.]"
      : "[Event-triggered wake — the thing this lane was waiting for has ARRIVED. Do the work now, then ALWAYS close with exactly ONE final reply via the reply tool; a turn with no reply is never marked answered. This watch is now spent: if you need to keep waiting, register a new one.]",
  ].join("\n");
}

/**
 * The frame injected when the deadline passes with no match. Deliberately says
 * the watch expired UNSEEN rather than dressing it up as an arrival — the lane
 * must not report "the email came" off the back of a timeout.
 */
export function deadlineFrame(s: SubscriptionRow): string {
  return [
    `[Watch #${s.id} expired — no matching ${s.kind} arrived before the deadline]`,
    `Was waiting for: ${describeMatch(s.match)}`,
    "",
    s.prompt,
    "",
    "[NOTHING arrived — this is the safety net firing, not a delivery. Check the source manually before concluding anything, and do not report the awaited item as received. Then close with exactly ONE final reply via the reply tool.]",
  ].join("\n");
}

function metaFor(s: SubscriptionRow, messageId: string, now: number): InboxMeta {
  return {
    chat_id: s.chatId,
    message_id: messageId,
    user: "watch",
    user_id: "",
    ts: new Date(now).toISOString(),
    cwd: s.cwd,
    source: s.source,
    // NO `raw` on purpose, same reason as a schedule fire (#69): the
    // prompt-relay must never type a multi-line watch frame into a wedged
    // pane as if it were a human answer.
  };
}

/**
 * Deliver a matched arrival to the watching lane. `hitKey` is the SOURCE's own
 * event id (a Gmail message id, say) — it makes the synthetic message_id
 * deterministic, so a watcher that re-delivers the same arrival after a restart
 * de-dups against the existing inbox row instead of waking the lane twice.
 *
 * Marks fired BEFORE injecting, and un-marks if the injection throws: a row
 * left marked with nothing delivered is a silently dropped wake, which is the
 * one outcome this whole feature exists to prevent.
 */
export async function fireSubscriptionHit(
  db: Database,
  sendInbound: (
    sessionKey: string,
    content: string,
    meta: InboxMeta,
  ) => Promise<{ seq: number; inserted: boolean }>,
  id: number,
  hitKey: string,
  summary: string,
  now = Date.now(),
  log: (m: string) => void = () => {},
): Promise<boolean> {
  const raw = db.query(`SELECT * FROM subscriptions WHERE id = ?`).get(id) as RawSubscriptionRow | null;
  if (!raw) return false;
  const s = toRow(raw);
  if (s.firedAt !== null) return false;
  if (s.standing) {
    // Never marked fired: the row stays open for the next match. The
    // deterministic message_id is the whole de-dup — a re-delivered arrival
    // lands on the existing inbox row and wakes nobody.
    const r = await sendInbound(s.sessionKey, hitFrame(s, summary), metaFor(s, `${WATCH_MSG_PREFIX}${id}:${hitKey}`, now));
    if (r.inserted) log(`[broker] standing watch #${id} fired on ${s.kind} hit for ${s.sessionKey}`);
    return r.inserted;
  }
  if (!markFired(db, id, now)) return false;
  try {
    await sendInbound(s.sessionKey, hitFrame(s, summary), metaFor(s, `${WATCH_MSG_PREFIX}${id}:${hitKey}`, now));
    log(`[broker] watch #${id} fired on ${s.kind} hit for ${s.sessionKey}`);
    return true;
  } catch (e) {
    db.run(`UPDATE subscriptions SET fired_at = NULL WHERE id = ?`, [id]);
    log(`[broker] watch #${id} injection failed, left open: ${String(e)}`);
    throw e;
  }
}

/**
 * The safety net. Runs on the schedule sweep's tick rather than a timer of its
 * own — one clock, and a deadline that is at worst one sweep late.
 */
export async function fireDueDeadlines(
  db: Database,
  sendInbound: (
    sessionKey: string,
    content: string,
    meta: InboxMeta,
  ) => Promise<{ seq: number; inserted: boolean }>,
  now = Date.now(),
  log: (m: string) => void = () => {},
): Promise<void> {
  for (const s of dueDeadlines(db, now)) {
    if (!markFired(db, s.id, now)) continue; // lost the race to a watcher hit
    try {
      await sendInbound(s.sessionKey, deadlineFrame(s), metaFor(s, `${WATCH_MSG_PREFIX}${s.id}:deadline`, now));
      log(`[broker] watch #${s.id} expired unseen, woke ${s.sessionKey}`);
    } catch (e) {
      db.run(`UPDATE subscriptions SET fired_at = NULL WHERE id = ?`, [s.id]);
      log(`[broker] watch #${s.id} deadline injection failed, retrying next sweep: ${String(e)}`);
    }
  }
}
