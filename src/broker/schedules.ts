/**
 * Persistent schedules (spec 2026-07-20) — the broker remembers, not the lane.
 *
 * A schedule set INSIDE a lane (/loop, ScheduleWakeup, any in-session timer) is
 * bound to that claude process: lane recycle / daemon restart kills the timer
 * and `--resume` restores the conversation but re-arms nothing. These rows live
 * in the broker's inbox DB instead (the durable store the broker already owns)
 * and fire by injecting a synthetic inbound through the normal sendInbound path
 * — durable row, UNIQUE de-dup, lazy lane cold-start, ordered replay.
 *
 * v1 spec forms (deliberately trivial — no cron):
 *   - `every:<seconds>`  (interval; min MIN_EVERY_SECONDS so a typo'd `every:5`
 *                         can't turn the sweep into an injection hose)
 *   - `daily:HH:MM`      (host-local wall clock)
 *
 * Double-fire safety: each fire's message_id is DETERMINISTIC per slot —
 * `sched:<id>:<next_fire_at>` — so two sweeps racing the same slot (or a daemon
 * that fired then crashed before advancing) collapse onto one inbox row via the
 * UNIQUE(discord_msg_id) de-dup. Advance anchors on the SCHEDULED slot, never
 * the actual fire time (no drift), and a past-due row fires exactly ONCE before
 * re-aligning to the first future slot (missed-while-down = single catch-up).
 *
 * This module never opens its own DB handle: callers pass the broker's inbox
 * Database (openInbox applies the `schedules` table schema).
 */

import type { Database } from "bun:sqlite";
import type { InboxMeta, MessageSource } from "./inbox";

/** discord_msg_id prefix for schedule-fired synthetic inbounds. */
export const SCHED_MSG_PREFIX = "sched:";

/**
 * Floor for the `every:<seconds>` form. The fire sweep runs every ~30s; an
 * interval below roughly a minute would re-prompt the lane on virtually every
 * sweep, which is an injection hose, not a schedule. Enforced at parse time so
 * a bad spec is rejected at creation with a clear error, never stored.
 */
export const MIN_EVERY_SECONDS = 60;

/**
 * Per-session row cap. A runaway lane loop that keeps calling schedule_task
 * would otherwise accumulate unbounded rows, each firing forever — the same
 * intake-overload class as the replay-backlog jam. Generous: real use is a
 * handful of duties per channel. Enforced at creation (clear error to the lane).
 */
export const MAX_SCHEDULES_PER_SESSION = 20;

export type ParsedSpec =
  | { kind: "every"; seconds: number }
  | { kind: "daily"; hour: number; minute: number };

/**
 * Parse a v1 schedule spec. Returns null for anything that isn't EXACTLY an
 * `every:<seconds>` (integer ≥ MIN_EVERY_SECONDS) or `daily:HH:MM` (host-local,
 * single-digit hour tolerated) — fail-closed: no cron, no extra tokens.
 */
export function parseScheduleSpec(spec: string): ParsedSpec | null {
  const every = spec.match(/^every:(\d+)$/);
  if (every) {
    const seconds = Number(every[1]);
    if (!Number.isInteger(seconds) || seconds < MIN_EVERY_SECONDS) return null;
    return { kind: "every", seconds };
  }
  const daily = spec.match(/^daily:([01]?\d|2[0-3]):([0-5]\d)$/);
  if (daily) {
    return { kind: "daily", hour: Number(daily[1]), minute: Number(daily[2]) };
  }
  return null;
}

/** First occurrence of `hour:minute` (host-local) STRICTLY after `now`. Uses
 *  Date day-arithmetic (not +24h) so a DST boundary keeps the wall-clock time. */
function nextDailyAfter(hour: number, minute: number, now: number): number {
  const d = new Date(now);
  d.setHours(hour, minute, 0, 0);
  if (d.getTime() <= now) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** When a freshly-created schedule first fires (creation time = `now`). */
export function firstFireAt(spec: ParsedSpec, now: number): number {
  if (spec.kind === "every") return now + spec.seconds * 1000;
  return nextDailyAfter(spec.hour, spec.minute, now);
}

/**
 * The next fire STRICTLY after `now`, anchored on the scheduled `slot` that just
 * fired. For `every` the grid is slot + k·interval (no drift from late sweeps);
 * missed slots are skipped in one jump — the caller already fired the single
 * catch-up for `slot`, so bursting the backlog would violate the
 * missed-while-down contract. For `daily` the grid is every host-local HH:MM.
 */
export function nextFireAfter(spec: ParsedSpec, slot: number, now: number): number {
  if (spec.kind === "every") {
    const step = spec.seconds * 1000;
    const k = Math.max(1, Math.floor((now - slot) / step) + 1);
    return slot + k * step;
  }
  return nextDailyAfter(spec.hour, spec.minute, Math.max(slot, now));
}

export interface ScheduleRow {
  id: number;
  sessionKey: string;
  chatId: string;
  source: MessageSource;
  cwd: string;
  spec: string;
  prompt: string;
  enabled: boolean;
  createdAt: number;
  lastFiredAt: number | null;
  nextFireAt: number;
  expiresAt: number | null;
}

interface RawScheduleRow {
  id: number;
  session_key: string;
  chat_id: string;
  source: string;
  cwd: string;
  spec: string;
  prompt: string;
  enabled: number;
  created_at: number;
  last_fired_at: number | null;
  next_fire_at: number;
  expires_at: number | null;
}

function toRow(r: RawScheduleRow): ScheduleRow {
  return {
    id: r.id,
    sessionKey: r.session_key,
    chatId: r.chat_id,
    source: r.source === "telegram" ? "telegram" : "discord",
    cwd: r.cwd,
    spec: r.spec,
    prompt: r.prompt,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    lastFiredAt: r.last_fired_at,
    nextFireAt: r.next_fire_at,
    expiresAt: r.expires_at,
  };
}

/**
 * Create a schedule. Throws on an invalid spec (the caller acks the error to
 * the lane); never trusts the spec string past parseScheduleSpec.
 */
export function createSchedule(
  db: Database,
  s: {
    sessionKey: string;
    chatId: string;
    source: MessageSource;
    cwd: string;
    spec: string;
    prompt: string;
    expiresAt?: number | null;
    /** Stable operation identity, NOT a transport rpcId. Omitted for legacy callers. */
    creationKey?: string;
  },
  now = Date.now(),
): ScheduleRow {
  if (s.creationKey !== undefined) {
    const key = s.creationKey;
    if (typeof key !== "string" || !key.trim() || key.length > 256) {
      throw new Error("creation key must be a nonblank string of at most 256 characters");
    }
    const payload = JSON.stringify([s.chatId, s.source, s.cwd, s.spec, s.prompt, s.expiresAt ?? null]);
    // IMMEDIATE serializes lookup + insert across DB connections, including the
    // capacity check. Receipt and schedule commit together or neither does.
    return db.transaction(() => {
      const receipt = db.query(`SELECT payload, result FROM schedule_creations WHERE session_key = ? AND creation_key = ?`)
        .get(s.sessionKey, key) as { payload: string; result: string } | null;
      if (receipt) {
        if (receipt.payload !== payload) throw new Error("creation key already used with different payload");
        return JSON.parse(receipt.result) as ScheduleRow;
      }
      const row = createSchedule(db, { ...s, creationKey: undefined }, now);
      db.run(`INSERT INTO schedule_creations (session_key, creation_key, payload, result) VALUES (?, ?, ?, ?)`,
        [s.sessionKey, key, payload, JSON.stringify(row)]);
      return row;
    }).immediate();
  }
  const parsed = parseScheduleSpec(s.spec);
  if (!parsed) {
    throw new Error(
      `invalid schedule spec "${s.spec}" — v1 accepts only every:<seconds> (>= ${MIN_EVERY_SECONDS}) or daily:HH:MM`,
    );
  }
  const existing = db
    .query(`SELECT COUNT(*) AS n FROM schedules WHERE session_key = ?`)
    .get(s.sessionKey) as { n: number };
  if (existing.n >= MAX_SCHEDULES_PER_SESSION) {
    throw new Error(
      `schedule limit reached (${MAX_SCHEDULES_PER_SESSION} per session) — cancel one with cancel_schedule first`,
    );
  }
  const nextFireAt = firstFireAt(parsed, now);
  const r = db
    .query(
      `INSERT INTO schedules (session_key, chat_id, source, cwd, spec, prompt, enabled, created_at, next_fire_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
       RETURNING *`,
    )
    .get(
      s.sessionKey,
      s.chatId,
      s.source,
      s.cwd,
      s.spec,
      s.prompt,
      now,
      nextFireAt,
      s.expiresAt ?? null,
    ) as RawScheduleRow;
  return toRow(r);
}

/** The caller's OWN schedules (auth scoping is the sessionKey — fail-closed). */
export function listSchedules(db: Database, sessionKey: string): ScheduleRow[] {
  const rows = db
    .query(`SELECT * FROM schedules WHERE session_key = ? ORDER BY id ASC`)
    .all(sessionKey) as RawScheduleRow[];
  return rows.map(toRow);
}

/** Delete a schedule — only its owner sessionKey may. Returns false (and leaves
 *  the row) for a wrong owner or unknown id: fail-closed, no error oracle. */
export function cancelSchedule(db: Database, sessionKey: string, id: number): boolean {
  const r = db.run(`DELETE FROM schedules WHERE id = ? AND session_key = ?`, [id, sessionKey]);
  return r.changes > 0;
}

/** Enabled, unexpired rows whose next_fire_at has passed — the sweep's work list. */
export function dueSchedules(db: Database, now: number): ScheduleRow[] {
  const rows = db
    .query(
      `SELECT * FROM schedules
       WHERE enabled = 1 AND next_fire_at <= ?
         AND (expires_at IS NULL OR expires_at >= ?)
       ORDER BY id ASC`,
    )
    .all(now, now) as RawScheduleRow[];
  return rows.map(toRow);
}

/** Drop expired rows (self-cleaning — an expired schedule can never fire again). */
export function pruneExpiredSchedules(db: Database, now: number): number {
  const r = db.run(`DELETE FROM schedules WHERE expires_at IS NOT NULL AND expires_at < ?`, [now]);
  return r.changes;
}

/**
 * Record a fire of `slot` and move next_fire_at to the first future slot on the
 * schedule's grid. `firedAt` (wall time) stamps last_fired_at; the grid advance
 * anchors on `slot` so late sweeps never drift the schedule.
 */
export function advanceSchedule(db: Database, id: number, slot: number, firedAt: number): void {
  const raw = db.query(`SELECT * FROM schedules WHERE id = ?`).get(id) as RawScheduleRow | null;
  if (!raw) return;
  const parsed = parseScheduleSpec(raw.spec);
  // An unparseable stored spec should be impossible (createSchedule gates), but
  // fail SAFE if one appears: disable rather than refire it every sweep forever.
  if (!parsed) {
    db.run(`UPDATE schedules SET enabled = 0 WHERE id = ?`, [id]);
    return;
  }
  db.run(`UPDATE schedules SET last_fired_at = ?, next_fire_at = ? WHERE id = ?`, [
    firedAt,
    nextFireAfter(parsed, slot, firedAt),
    id,
  ]);
}

/** Enabled-row count across all lanes (boot log / operator visibility). */
export function countEnabledSchedules(db: Database): number {
  const r = db.query(`SELECT COUNT(*) AS n FROM schedules WHERE enabled = 1`).get() as {
    n: number;
  };
  return r.n;
}

/**
 * The content injected on each fire. The prefix line tells the lane this is a
 * scheduled task (and which one); the trailer exists because of the ghost-answer
 * class (2026-07-09): a lane that "answers" a fire with plain text never closes
 * the inbox row and the reply-SLA machinery starts chasing it.
 */
export function scheduleFrame(s: ScheduleRow): string {
  return [
    `[Scheduled task #${s.id} — ${s.spec}]`,
    s.prompt,
    "[Recurring schedule fire — do the duty now, then ALWAYS close with exactly ONE final reply via the reply tool (a short note is fine); plain text output never reaches the user.]",
  ].join("\n");
}

/**
 * One sweep pass: prune expired, then fire every due schedule by injecting its
 * synthetic inbound and advancing its grid. Injection failure leaves the row
 * un-advanced (retried next sweep; the deterministic slot id makes the retry a
 * de-dup no-op if the row actually landed). Returns the number fired.
 */
export async function fireDueSchedules(
  db: Database,
  sendInbound: (
    sessionKey: string,
    content: string,
    meta: InboxMeta,
  ) => Promise<{ seq: number; inserted: boolean }>,
  now = Date.now(),
  log: (msg: string) => void = () => {},
): Promise<number> {
  const pruned = pruneExpiredSchedules(db, now);
  if (pruned > 0) log(`[broker] schedules: pruned ${pruned} expired row(s)`);
  let fired = 0;
  for (const s of dueSchedules(db, now)) {
    const slot = s.nextFireAt;
    const meta: InboxMeta = {
      chat_id: s.chatId,
      message_id: `${SCHED_MSG_PREFIX}${s.id}:${slot}`,
      user: "schedule",
      user_id: "",
      ts: new Date(now).toISOString(),
      cwd: s.cwd,
      // Source-aware egress comes free via the normal injection path (the lane's
      // reply routes by latestChatSource, with this meta as the durable fallback).
      source: s.source,
      // NO `raw` on purpose: the prompt-relay must never type a schedule fire
      // into a wedged pane as if it were a human answer (#69).
    };
    try {
      await sendInbound(s.sessionKey, scheduleFrame(s), meta);
    } catch (e) {
      log(`[broker] schedule ${s.id} inject failed (will retry next sweep): ${String(e)}`);
      continue;
    }
    // Advance AFTER a successful (or de-dup'd) inject: a crash between inject
    // and advance re-fires the same slot next sweep, which the UNIQUE id
    // collapses — double-fire is impossible in every interleaving.
    advanceSchedule(db, s.id, slot, now);
    fired++;
    log(`[broker] schedule ${s.id} fired for ${s.sessionKey}`);
  }
  return fired;
}
