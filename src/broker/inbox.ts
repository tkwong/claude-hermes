/**
 * Single broker-owned SQLite writer for the durable inbox.
 *
 * Opens its OWN dedicated bun:sqlite handle at `inboxDbFile()` (NOT `state.db`,
 * NOT `getSharedDb` — keeping the broker the sole writer is the stability-§4
 * fix for the telegram "PPID=1 orphan holds the WAL lock" failure). Shims NEVER
 * import this module: they only ever see frames over the AF_UNIX socket.
 *
 * Durability contract (broker-design.md §4):
 *   - De-dup by `discord_msg_id UNIQUE` → gateway-resume re-delivery is a no-op
 *     (exactly-once per session).
 *   - `pending | delivered | answered` state machine: persist BEFORE dispatch,
 *     `markDelivered` on the shim's `inbound_ack`, `markAnswered` on the reply
 *     that carries the seq.
 *   - Ordered replay on shim reconnect: `replayFor` returns pending +
 *     delivered-not-answered rows, by seq.
 *
 * Reuses the openDb() PRAGMA pattern (WAL + synchronous=NORMAL + foreign_keys).
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { hermesDir } from "../paths";

export interface InboxRow {
  seq: number;
  sessionKey: string;
  discordMsgId: string;
  chatId: string;
  threadId: string | null;
  content: string;
  metaJson: string;
  state: "pending" | "delivered" | "answered";
  createdAt: number;
  deliveredAt: number | null;
  /**
   * When the MODEL actually saw the frame — not when the shim acked it.
   *
   * `delivered_at` is written the moment the channel notification is handed to
   * the MCP client, and the client acks a notification it then discards (a
   * schema rejection, a dropped STDIO connection). On 2026-09-06 that gap made
   * a lane look fed while it was mute, and the reply-SLA recycled it 65 times.
   *
   * This is a POSITIVE record only: non-null means "definitely seen, at T".
   * NULL means UNKNOWN — the frame may have been dropped, or the evidence may
   * simply not exist on this machine. Proving a drop needs the log-window
   * guard in `delivery-observed.ts`, never the NULL on its own.
   */
  observedAt: number | null;
  answeredAt: number | null;
}

export type MessageSource = "discord" | "telegram" | "mattermost";

export type DeliveryReceipt =
  | { kind: "posted"; messageIds: string[] }
  | { kind: "silent" }
  | { kind: "suppressed" };

export interface InboxMeta {
  discordAuthenticated?: boolean;
  /** Delegation token Phase 0 shadow stamp (broker-verified only; producer-supplied values are stripped in ipc handleInbound). Lane rules unchanged in phase 0. */
  approvalVerified?: { sub: string; act: string; scope: string; jti: string };
  replyReferenceId?: string;
  chat_id: string;
  message_id: string;
  user: string;
  user_id: string;
  ts: string;
  thread_id?: string;
  cwd: string;
  /**
   * Which platform the inbound came from. A row persisted before telegram
   * existed has no `source` in its meta_json, so a reader MUST treat an absent
   * value as "discord" — use metaSource().
   */
  source?: MessageSource;
  /**
   * The user's UNDECORATED message text (no `[Discord from …]` header, no
   * `Message:` prefix, no reply-marker/attachment lines). The prompt-relay
   * types THIS into a wedged lane's pane — relaying the decorated `content`
   * would smash multi-line scaffolding into a TUI prompt as keystrokes (#69).
   * Absent on rows persisted before this field existed → relay is skipped.
   */
  raw?: string;
}

/** Read an InboxMeta's source, defaulting a legacy (sourceless) row to discord. */
export function metaSource(meta: { source?: MessageSource } | null | undefined): MessageSource {
  if (meta?.source === "telegram") return "telegram";
  if (meta?.source === "mattermost") return "mattermost";
  return "discord";
}

/**
 * On-disk path for the broker inbox DB. Deliberately distinct from `state.db`
 * (the shared session/messages store) so the broker keeps an exclusive writer
 * handle on the inbox without contending with `getSharedDb`.
 */
export function inboxDbFile(cwd?: string): string {
  return join(hermesDir(cwd ?? process.cwd()), "inbox.db");
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inbox (
  seq            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key    TEXT    NOT NULL,
  discord_msg_id TEXT    NOT NULL UNIQUE,
  chat_id        TEXT    NOT NULL,
  thread_id      TEXT,
  content        TEXT    NOT NULL,
  meta_json      TEXT    NOT NULL,
  state          TEXT    NOT NULL DEFAULT 'pending'
                 CHECK (state IN ('pending','delivered','answered')),
  created_at     INTEGER NOT NULL,
  delivered_at   INTEGER,
  observed_at    INTEGER,
  answered_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_inbox_replay ON inbox (session_key, state, seq);
CREATE TABLE IF NOT EXISTS workflow_watches (
  chat_id     TEXT    PRIMARY KEY,
  session_key TEXT    NOT NULL,
  run_dir     TEXT    NOT NULL,
  label       TEXT,
  lane_cwd    TEXT    NOT NULL,
  started_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS message_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source      TEXT    NOT NULL,
  chat_id     TEXT    NOT NULL,
  session_key TEXT    NOT NULL,
  direction   TEXT    NOT NULL CHECK (direction IN ('in','out')),
  content     TEXT    NOT NULL,
  ts          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_log_chat ON message_log (source, chat_id, session_key, id);
CREATE TABLE IF NOT EXISTS schedules (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key   TEXT    NOT NULL,
  chat_id       TEXT    NOT NULL,
  source        TEXT    NOT NULL DEFAULT 'discord',
  cwd           TEXT    NOT NULL,
  spec          TEXT    NOT NULL,
  prompt        TEXT    NOT NULL,
  enabled       INTEGER NOT NULL DEFAULT 1,
  created_at    INTEGER NOT NULL,
  last_fired_at INTEGER,
  next_fire_at  INTEGER NOT NULL,
  expires_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_schedules_due ON schedules (enabled, next_fire_at);
-- Durable creation receipts deliberately outlive cancellation/expiry. No FK:
-- replay must never resurrect a deleted schedule.
CREATE TABLE IF NOT EXISTS schedule_creations (
  session_key TEXT NOT NULL,
  creation_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (session_key, creation_key)
);
-- Event subscriptions: one-shot "wake me when X arrives" rows, matched by an
-- out-of-process watcher (see broker/subscriptions.ts). deadline_at is NOT NULL
-- on purpose — a watch whose push silently fails must still wake its lane, or
-- the lane that cancelled its daily poll in favour of one goes quiet forever.
-- fired_at NULL is the open set; a fired row is kept for a short forensic trail.
CREATE TABLE IF NOT EXISTS subscriptions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key TEXT    NOT NULL,
  chat_id     TEXT    NOT NULL,
  source      TEXT    NOT NULL DEFAULT 'discord',
  cwd         TEXT    NOT NULL,
  kind        TEXT    NOT NULL,
  match_json  TEXT    NOT NULL,
  prompt      TEXT    NOT NULL,
  note        TEXT,
  created_at  INTEGER NOT NULL,
  deadline_at INTEGER NOT NULL,
  fired_at    INTEGER
);
-- The two hot reads: the watcher's "every open row of this kind" and the
-- deadline sweep's "every open row past its deadline".
CREATE INDEX IF NOT EXISTS idx_subscriptions_open ON subscriptions (kind, fired_at);
CREATE INDEX IF NOT EXISTS idx_subscriptions_deadline ON subscriptions (fired_at, deadline_at);
-- Same receipt contract as schedule_creations, separate table: the two features
-- must not collide in the (session_key, creation_key) space.
CREATE TABLE IF NOT EXISTS subscription_creations (
  session_key TEXT NOT NULL,
  creation_key TEXT NOT NULL,
  payload TEXT NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (session_key, creation_key)
);
`;

/**
 * Open (or create) the broker inbox DB. Runs the standard openDb() PRAGMAs
 * (WAL, synchronous=NORMAL, foreign_keys=ON) then applies the inbox schema.
 */
export function openInbox(path?: string): Database {
  const dbPath = path ?? inboxDbFile();
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(SCHEMA);
  // SCHEMA is CREATE TABLE IF NOT EXISTS, so it is a no-op against a DB that
  // already has the table — a column added later never lands without this.
  addColumnIfMissing(db, "inbox", "observed_at", "INTEGER");
  // Standing watches (2026/10/19): fire on every match, never expire.
  addColumnIfMissing(db, "subscriptions", "standing", "INTEGER NOT NULL DEFAULT 0");
  return db;
}

/** Add a column to an existing table, once. Safe to run on every open. */
function addColumnIfMissing(db: Database, table: string, column: string, decl: string): void {
  const cols = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (cols.some((c) => c.name === column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
}

interface RawInboxRow {
  seq: number;
  session_key: string;
  discord_msg_id: string;
  chat_id: string;
  thread_id: string | null;
  content: string;
  meta_json: string;
  state: string;
  created_at: number;
  delivered_at: number | null;
  observed_at: number | null;
  answered_at: number | null;
}

function toRow(r: RawInboxRow): InboxRow {
  return {
    seq: r.seq,
    sessionKey: r.session_key,
    discordMsgId: r.discord_msg_id,
    chatId: r.chat_id,
    threadId: r.thread_id,
    content: r.content,
    metaJson: r.meta_json,
    state: r.state as InboxRow["state"],
    createdAt: r.created_at,
    deliveredAt: r.delivered_at,
    observedAt: r.observed_at,
    answeredAt: r.answered_at,
  };
}

/**
 * Persist an inbound message. De-dup by `discord_msg_id` (INSERT ... ON CONFLICT
 * DO NOTHING): a gateway-resume re-delivery returns the existing row's seq with
 * `inserted:false` so the caller skips re-dispatch.
 */
export function recordInbound(
  db: Database,
  row: {
    sessionKey: string;
    discordMsgId: string;
    chatId: string;
    threadId: string | null;
    content: string;
    meta: InboxMeta;
  },
): { seq: number; inserted: boolean } {
  const createdAt = Date.now();
  const metaJson = JSON.stringify(row.meta);
  const insert = db.query(
    `INSERT INTO inbox (session_key, discord_msg_id, chat_id, thread_id, content, meta_json, state, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
     ON CONFLICT(discord_msg_id) DO NOTHING
     RETURNING seq`,
  );
  const inserted = insert.get(
    row.sessionKey,
    row.discordMsgId,
    row.chatId,
    row.threadId,
    row.content,
    metaJson,
    createdAt,
  ) as { seq: number } | null;

  if (inserted) {
    return { seq: inserted.seq, inserted: true };
  }

  // Conflict: the row already exists. Look up its seq.
  const existing = db
    .query("SELECT seq FROM inbox WHERE discord_msg_id = ?")
    .get(row.discordMsgId) as { seq: number } | null;
  // Should always be present after a conflict; -1 is a defensive sentinel.
  return { seq: existing?.seq ?? -1, inserted: false };
}

/** Transition pending → delivered (idempotent; never downgrades answered). */
export function markDelivered(db: Database, seq: number): void {
  db.run(
    `UPDATE inbox
     SET state = 'delivered', delivered_at = ?
     WHERE seq = ? AND state = 'pending'`,
    [Date.now(), seq],
  );
}

/**
 * Record that the model actually saw a frame. First observation wins: the same
 * payload can be logged twice (a replay), and the earlier sighting is the true
 * one. Never clears an existing value.
 */
export function markObserved(db: Database, seq: number, atMs: number): void {
  db.run(`UPDATE inbox SET observed_at = ? WHERE seq = ? AND observed_at IS NULL`, [atMs, seq]);
}

/** Transition pending/delivered → answered (idempotent). */
export function markAnswered(db: Database, seq: number): void {
  db.run(
    `UPDATE inbox
     SET state = 'answered', answered_at = ?
     WHERE seq = ? AND state IN ('pending','delivered')`,
    [Date.now(), seq],
  );
}

/** Validate an exact completion scope before egress. Never infer a prefix/batch.
 * Answered rows with delivery evidence are accepted for retry after a lost ack.
 */
export function validateCompletionScope(db: Database, sessionKey: string, scope: unknown): number[] {
  if (!Array.isArray(scope) || scope.length === 0 || scope.length > 128 ||
      scope.some((seq) => !Number.isSafeInteger(seq) || seq <= 0) ||
      new Set(scope).size !== scope.length) {
    throw new Error("completed_seqs must contain 1..128 unique positive safe integers");
  }
  for (const seq of scope) {
    const row = getRow(db, seq);
    if (!row || row.sessionKey !== sessionKey || row.state === "pending" || row.deliveredAt === null) {
      throw new Error(`completion seq ${seq} is not delivered in this session`);
    }
  }
  return [...scope];
}

/** Atomically close only validated delivered rows; no implicit workflow/prefix widening. */
export function markCompleted(db: Database, sessionKey: string, seqs: number[]): void {
  db.transaction(() => {
    validateCompletionScope(db, sessionKey, seqs);
    for (const seq of seqs) {
      db.run("UPDATE inbox SET state = 'answered', answered_at = ? WHERE session_key = ? AND seq = ? AND state = 'delivered'",
        [Date.now(), sessionKey, seq]);
    }
  })();
}

/**
 * Close EVERY pending/delivered row for `sessionKey` with seq ≤ `seq` (idempotent).
 *
 * The single-seq `markAnswered` assumed 1 inbound → 1 reply, but `replayFor`
 * re-delivers ALL delivered-not-answered rows on each spawn; a lane that reads a
 * replayed batch and emits ONE final reply closed only that one seq, leaving the
 * rest to replay forever — the #57 backlog jam that eventually wedges a lane.
 * Closing the whole batch ≤ seq (everything the lane had in context when it
 * replied) stops the leak at source.
 *
 * One-shot wf-complete nudges (#55) keep their own lifecycle: a nudge BELOW seq is
 * NOT bulk-closed (it must replay until the lane actually reports its workflow
 * result), but the EXACT triggering seq always closes even if it is a nudge (a
 * reply driven BY the nudge answers it).
 */
export function markAnsweredThrough(db: Database, sessionKey: string, seq: number): void {
  db.run(
    `UPDATE inbox
     SET state = 'answered', answered_at = ?
     WHERE session_key = ?
       AND state IN ('pending','delivered')
       AND seq <= ?
       AND (discord_msg_id NOT LIKE ? OR seq = ?)`,
    [Date.now(), sessionKey, seq, `${WORKFLOW_COMPLETE_MSG_PREFIX}%`, seq],
  );
}

/** What a quarantined message reads as in every copy a lane can read back. */
export const QUARANTINED_TEXT = "[已隔離 — usage-policy guard 收起咗呢條 message / quarantined by the usage-policy guard]";

export interface QuarantinedRow {
  seq: number;
  /** The lane cwd the row was mirrored under (its meta), for the recall copy. */
  cwd: string | undefined;
}

/**
 * Close EVERY pending/delivered row for `sessionKey`, unanswered, and return
 * them. For the usage-policy guard only (2026-09-28): one of those rows is what
 * the model refuses, and replayFor would hand it straight back to the fresh
 * session a reset spawns — so the rows go first, the reset second. The rows are
 * not deleted; `answered` here means "stop replaying", which the notice says.
 *
 * Replay is not the only way back in. A fresh session's `fetch_history` reads
 * `message_log`, which holds the same inbound text — on 2026-09-28 a manual
 * /reset came back up, read its history and was refused again. So the log copy
 * of each closed row is overwritten in the same transaction (matched on its
 * exact text: the log stores what the inbox stores, and has no seq). The inbox
 * row itself keeps its text — no lane reads an answered row. The third copy,
 * the lane's recall mirror, lives in another DB; the caller redacts it by the
 * returned seqs (message-mirror.ts `redactMirrored`).
 */
export function quarantineOwed(db: Database, sessionKey: string): QuarantinedRow[] {
  return db.transaction(() => {
    const owed = db
      .query(
        `SELECT seq, chat_id, content, meta_json FROM inbox
         WHERE session_key = ? AND state IN ('pending','delivered')`,
      )
      .all(sessionKey) as Array<{ seq: number; chat_id: string; content: string; meta_json: string }>;
    const now = Date.now();
    for (const r of owed) {
      db.run(`UPDATE inbox SET state = 'answered', answered_at = ? WHERE seq = ?`, [now, r.seq]);
      db.run(
        `UPDATE message_log SET content = ?
         WHERE session_key = ? AND chat_id = ? AND direction = 'in' AND content = ?`,
        [QUARANTINED_TEXT, sessionKey, r.chat_id, r.content],
      );
    }
    return owed.map((r) => {
      let cwd: string | undefined;
      try {
        cwd = (JSON.parse(r.meta_json) as InboxMeta).cwd || undefined;
      } catch {
        cwd = undefined;
      }
      return { seq: r.seq, cwd };
    });
  })();
}

// --- workflow-completion watches (#55) ---
//
// Active workflow watches live in the same broker DB as the inbox (one storage,
// one format): a row per chat, written through on arm and deleted on genuine
// completion, so a daemon restart mid-workflow can re-arm from here. started_at
// is the ORIGINAL launch time and survives re-arms — the load cutoff measures
// true workflow age, not per-boot age.

export interface WorkflowWatchRow {
  sessionKey: string;
  chatId: string;
  runDir: string;
  label?: string;
  laneCwd: string;
  startedAt: number;
}

export function saveWorkflowWatch(db: Database, w: WorkflowWatchRow): void {
  db.run(
    `INSERT OR REPLACE INTO workflow_watches (chat_id, session_key, run_dir, label, lane_cwd, started_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [w.chatId, w.sessionKey, w.runDir, w.label ?? null, w.laneCwd, w.startedAt],
  );
}

export function deleteWorkflowWatch(db: Database, chatId: string): void {
  db.run(`DELETE FROM workflow_watches WHERE chat_id = ?`, [chatId]);
}

/** Watches younger than the cutoff (true launch age). Older rows are dropped (dead). */
export function loadWorkflowWatches(db: Database, sinceMs: number): WorkflowWatchRow[] {
  db.run(`DELETE FROM workflow_watches WHERE started_at < ?`, [sinceMs]);
  const rows = db.query(`SELECT * FROM workflow_watches`).all() as Array<{
    chat_id: string;
    session_key: string;
    run_dir: string;
    label: string | null;
    lane_cwd: string;
    started_at: number;
  }>;
  return rows.map((r) => ({
    sessionKey: r.session_key,
    chatId: r.chat_id,
    runDir: r.run_dir,
    label: r.label ?? undefined,
    laneCwd: r.lane_cwd,
    startedAt: r.started_at,
  }));
}

/**
 * Delete ANSWERED rows older than `cutoffMs` (epoch ms). The inbox is otherwise
 * append-only — on a long-lived daemon it grows without bound, and each row's
 * meta_json holds full message content (#13). Only fully-answered rows are
 * removed; pending/delivered rows (still replayable) are never touched, so this
 * cannot drop an undelivered message. Returns the number of rows deleted.
 */
export function pruneAnsweredRows(db: Database, cutoffMs: number): number {
  const r = db.run(`DELETE FROM inbox WHERE state = 'answered' AND answered_at < ?`, [cutoffMs]);
  return r.changes;
}

/** Per-(source,chat) row cap — message_log is bounded by COUNT, not age. */
export const MESSAGE_LOG_CHAT_CAP = 2000;

export interface MessageLogRow {
  source: MessageSource;
  chatId: string;
  sessionKey: string;
  direction: "in" | "out";
  content: string;
  ts: number;
}

/** Returns the new row's id — callers stamp it as provenance when mirroring the
 * same message into a lane's searchable `messages` table (message-mirror.ts),
 * so a live write and a later backfill of the same row collapse into one. */
export function logMessage(db: Database, m: MessageLogRow): number {
  const res = db.run(
    `INSERT INTO message_log (source, chat_id, session_key, direction, content, ts) VALUES (?, ?, ?, ?, ?, ?)`,
    [m.source, m.chatId, m.sessionKey, m.direction, m.content, m.ts],
  );
  // Trim oldest beyond the cap for this (source, chat).
  db.run(
    `DELETE FROM message_log WHERE source = ? AND chat_id = ? AND id NOT IN (
       SELECT id FROM message_log WHERE source = ? AND chat_id = ? ORDER BY id DESC LIMIT ?
     )`,
    [m.source, m.chatId, m.source, m.chatId, MESSAGE_LOG_CHAT_CAP],
  );
  return Number(res.lastInsertRowid);
}

/**
 * Newest `limit` rows for a (source, chat, sessionKey), returned oldest-first
 * (chronological). The `sessionKey` parameter enforces the invariant that a
 * lane can only read its OWN history: a spoofed chat_id belonging to another
 * session simply returns no rows, preventing cross-lane history exfiltration.
 */
export function readMessageLog(db: Database, source: MessageSource, chatId: string, limit: number, sessionKey: string): MessageLogRow[] {
  const rows = db
    .query(`SELECT * FROM message_log WHERE source = ? AND chat_id = ? AND session_key = ? ORDER BY id DESC LIMIT ?`)
    .all(source, chatId, sessionKey, limit) as Array<{ source: string; chat_id: string; session_key: string; direction: string; content: string; ts: number }>;
  return rows
    .reverse()
    .map((r) => ({ source: r.source as MessageSource, chatId: r.chat_id, sessionKey: r.session_key, direction: r.direction as "in" | "out", content: r.content, ts: r.ts }));
}

/**
 * Resolve the source (discord | telegram) most recently used by a lane for a
 * given chatId. Scans the message_log for the latest row with this session_key
 * and chat_id; if none exists, falls back to the latest inbox row's meta_json.
 * Defaults to "discord" for legacy rows with no source field.
 * Used by `onFetchHistory` in start.ts to pick the right (source, chatId) log.
 */
export function latestChatSource(
  db: Database,
  sessionKey: string,
  chatId: string,
): MessageSource {
  // Prefer the message_log source (reflects the actual logged source).
  const logRow = db
    .query(
      `SELECT source FROM message_log WHERE session_key = ? AND chat_id = ? ORDER BY id DESC LIMIT 1`,
    )
    .get(sessionKey, chatId) as { source: string } | null;
  if (logRow?.source === "telegram") return "telegram";
  if (logRow?.source === "discord") return "discord";
  // Fall back to the inbox meta_json for this lane + chat.
  const inboxRow = db
    .query(
      `SELECT meta_json FROM inbox WHERE session_key = ? AND chat_id = ? ORDER BY seq DESC LIMIT 1`,
    )
    .get(sessionKey, chatId) as { meta_json: string } | null;
  if (inboxRow) {
    try {
      const meta = JSON.parse(inboxRow.meta_json) as InboxMeta;
      return metaSource(meta);
    } catch {
      // fall through
    }
  }
  return "discord";
}

/**
 * The most recent OUTBOUND message this lane actually sent in a chat, or null.
 *
 * Durable counterpart to the in-memory `entry.lastEgressAt`: a daemon restart
 * wipes that field while the owed inbox row survives, which is exactly the
 * bookkeeping hole the reply-egress nudge fell into (2026-09-08 — a real 629-char
 * outbound at 11:30:43 was followed by a "your answer never went out, resend it"
 * nudge at 11:41:00 and a byte-identical repost 15s later). Reading it back from
 * message_log answers "did anything actually reach the user after owedAt?" across
 * restarts.
 *
 * `source` is optional because the nudge path only knows the chat_id; passing it
 * (the reply path does) lets the query use idx_message_log_chat.
 */
export function lastOutbound(
  db: Database,
  sessionKey: string,
  chatId: string,
  source?: MessageSource,
): { content: string; ts: number } | null {
  const row = source
    ? (db
        .query(
          `SELECT content, ts FROM message_log WHERE source = ? AND chat_id = ? AND session_key = ? AND direction = 'out' ORDER BY id DESC LIMIT 1`,
        )
        .get(source, chatId, sessionKey) as { content: string; ts: number } | null)
    : (db
        .query(
          `SELECT content, ts FROM message_log WHERE session_key = ? AND chat_id = ? AND direction = 'out' ORDER BY id DESC LIMIT 1`,
        )
        .get(sessionKey, chatId) as { content: string; ts: number } | null);
  return row ? { content: row.content, ts: row.ts } : null;
}

/**
 * discord_msg_id prefix for broker-injected workflow-completion nudges (the
 * "your background Workflow finished — synthesize + reply" inbound the broker
 * injects when a lane's Workflow completes). Shared with start.ts so the dedup
 * key and the replay exclusion below can't drift apart.
 */
export const WORKFLOW_COMPLETE_MSG_PREFIX = "wf-complete:";

/**
 * A delivered-but-unanswered row older than this is treated as stale and is NOT
 * re-served on spawn — the backstop half of the #57 fix. `markAnsweredThrough`
 * stops the leak at source; this bounds the blast radius if any other path ever
 * leaves a row open, so a multi-day backlog can never pile up and jam a cold
 * start. Generous (48h) on purpose: a genuinely-recent unanswered message (lane
 * reaped, user returns hours later) must still replay; only long-abandoned rows
 * are cut. PENDING rows (never delivered, never seen) are never age-capped.
 */
export const REPLAY_MAX_DELIVERED_AGE_MS = 48 * 60 * 60_000;

/**
 * Ordered replay set for a reconnecting shim: every pending OR
 * delivered-not-answered row for the session, by seq ascending.
 *
 * `deliveredFloorMs` (created_at floor, epoch ms) drops `delivered` rows older
 * than the floor — the #57 age-cap backstop. Default 0 = replay all (the unit
 * tests rely on this; the live caller passes `Date.now() - REPLAY_MAX_DELIVERED_AGE_MS`).
 * Only `delivered` rows are age-gated; `pending` rows (never seen by a lane) always
 * replay regardless of age.
 *
 * EXCEPTION — workflow-completion nudges are ONE-SHOT: a `wf-complete:` row that
 * has already been DELIVERED is excluded, so it is never re-served on a later
 * hello/recycle/restart. A normal user message is at-least-once (replayed until
 * answered) so a lane that recycles mid-turn doesn't drop it; but a completion
 * nudge that was delivered yet never answered (the lane chose not to reply, errored
 * mid-turn, or replied into a different chat so no seq closed the row) must NOT
 * keep re-nagging the channel on every reconnect — that is the forever-replay bug.
 * A still-PENDING nudge (the lane was dead at injection) DOES replay once so a
 * cold-started replacement lane still gets it. The result file is durable, so a
 * lost nudge is recoverable by a re-armed watcher rather than replayed forever.
 */
export function replayFor(db: Database, sessionKey: string, deliveredFloorMs = 0): InboxRow[] {
  const rows = db
    .query(
      `SELECT * FROM inbox
       WHERE session_key = ? AND state IN ('pending','delivered')
         AND NOT (state = 'delivered' AND discord_msg_id LIKE ?)
         AND NOT (state = 'delivered' AND created_at < ?)
       ORDER BY seq ASC`,
    )
    .all(sessionKey, `${WORKFLOW_COMPLETE_MSG_PREFIX}%`, deliveredFloorMs) as RawInboxRow[];
  return rows.map(toRow);
}

/** Oldest still-open (pending/delivered) row for a session, or null if all answered.
 *  The reply-SLA measures the age of this row. Index idx_inbox_replay covers it. */
/**
 * Highest seq the lane has SEEN (state='delivered'), or null. The final-reply
 * widen-close (2026-07-18 又答兩次) closes through this — never past it, so a
 * pending (undelivered) row can never be closed unseen.
 */
export function maxDeliveredSeq(db: Database, sessionKey: string): number | null {
  const r = db
    .query(`SELECT MAX(seq) AS m FROM inbox WHERE session_key = ? AND state = 'delivered'`)
    .get(sessionKey) as { m: number | null } | null;
  return r?.m ?? null;
}

/**
 * Close ONLY delivered rows ≤ seq. Unlike markAnsweredThrough this never
 * touches pending rows — a row the lane hasn't seen stays replayable
 * (at-least-once), while everything the lane HAS seen is covered by its
 * final reply (that is what `final` means).
 */
export function markDeliveredAnsweredThrough(db: Database, sessionKey: string, seq: number): void {
  db.run(
    `UPDATE inbox SET state = 'answered', answered_at = ? WHERE session_key = ? AND state = 'delivered' AND seq <= ?`,
    [Date.now(), sessionKey, seq],
  );
}

export function unansweredSince(
  db: Database,
  sessionKey: string,
): { seq: number; createdAt: number; chatId: string } | null {
  const r = db
    .query(
      `SELECT seq, created_at, chat_id FROM inbox
       WHERE session_key = ? AND state IN ('pending','delivered')
       ORDER BY seq ASC LIMIT 1`,
    )
    .get(sessionKey) as { seq: number; created_at: number; chat_id: string } | null;
  return r ? { seq: r.seq, createdAt: r.created_at, chatId: r.chat_id } : null;
}

/**
 * The caller's current routing identity for schedule creation: chat_id + cwd +
 * source recovered from its LATEST inbox row (the same chat-ownership data that
 * scopes fetch_history/list_lanes). Fail-closed: null when the lane owns no
 * rows, or when the latest row's meta can't yield a cwd — a schedule persisted
 * with a broken route would mis-spawn its lane at every future fire, so refusing
 * at creation (the lane sees a clear error) beats storing bad durable state.
 */
export function latestRouteFor(
  db: Database,
  sessionKey: string,
): { chatId: string; cwd: string; source: MessageSource } | null {
  const r = db
    .query(`SELECT chat_id, meta_json FROM inbox WHERE session_key = ? ORDER BY seq DESC LIMIT 1`)
    .get(sessionKey) as { chat_id: string; meta_json: string } | null;
  if (!r) return null;
  let cwd = "";
  try {
    cwd = (JSON.parse(r.meta_json) as InboxMeta).cwd ?? "";
  } catch {
    return null;
  }
  if (!cwd) return null;
  return { chatId: r.chat_id, cwd, source: latestChatSource(db, sessionKey, r.chat_id) };
}

/** Most-recent chat_id for a session (status endpoint targets the channel by
 *  sessionKey; the column is the durable source — neither ipc maps nor the
 *  supervisor registry hold a chat_id). */
export function latestChatFor(db: Database, sessionKey: string): string | null {
  const r = db
    .query(`SELECT chat_id FROM inbox WHERE session_key = ? ORDER BY seq DESC LIMIT 1`)
    .get(sessionKey) as { chat_id: string } | null;
  return r ? r.chat_id : null;
}

/**
 * Distinct sessions that still have replay-eligible backlog (pending OR
 * delivered-not-answered real messages), each with a cwd recovered from its
 * latest such row's meta. On boot the broker spawns these so a message that
 * arrived just before a restart — and was acked (delivered) but never answered
 * because the lane was killed mid-turn — gets drained + replied without waiting
 * for the user to send another message. One-shot wf-complete nudges are excluded
 * (same rule as replayFor) so a stale nudge can't resurrect a dead lane.
 */
export function backlogSessions(
  db: Database,
  sinceMs = 0,
): Array<{ sessionKey: string; cwd: string }> {
  // A restart-stranded message is always recent (received seconds–minutes before
  // the restart). `sinceMs` (created_at floor) keeps the boot drain from
  // resurrecting ancient delivered-not-answered rows and belatedly replying to
  // messages the user has long moved past.
  const rows = db
    .query(
      `SELECT session_key, meta_json, MAX(seq) AS max_seq FROM inbox
       WHERE state IN ('pending','delivered')
         AND created_at >= ?
         AND NOT (state = 'delivered' AND discord_msg_id LIKE ?)
       GROUP BY session_key`,
    )
    .all(sinceMs, `${WORKFLOW_COMPLETE_MSG_PREFIX}%`) as Array<{
    session_key: string;
    meta_json: string;
  }>;
  return rows.map((r) => {
    let cwd = "";
    try {
      cwd = (JSON.parse(r.meta_json) as InboxMeta).cwd ?? "";
    } catch {
      cwd = "";
    }
    return { sessionKey: r.session_key, cwd };
  });
}

export function getRow(db: Database, seq: number): InboxRow | null {
  const r = db.query("SELECT * FROM inbox WHERE seq = ?").get(seq) as RawInboxRow | null;
  return r ? toRow(r) : null;
}

/**
 * Look up a row by its `discord_msg_id` (the UNIQUE de-dup key). Used by
 * `awaitDelivered` to fast-resolve when a warm shim acked before the waiter was
 * registered (the row is already `delivered`/`answered`), avoiding a spurious
 * 30s timeout on every warm-fast turn.
 */
export function getRowByMsgId(db: Database, discordMsgId: string): InboxRow | null {
  const r = db
    .query("SELECT * FROM inbox WHERE discord_msg_id = ?")
    .get(discordMsgId) as RawInboxRow | null;
  return r ? toRow(r) : null;
}

export function closeInbox(db: Database): void {
  db.close();
}
