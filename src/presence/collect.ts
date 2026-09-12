/**
 * Passive presence collector — starts the clock on "is HID-active actually a
 * predictor of a fast reply?".
 *
 * That question is UNVERIFIED and cannot be answered from history: nothing has
 * ever recorded HID idle, and `inbox` rows are pruned at 14 days
 * (start.ts RETENTION_MS). So this writes to its OWN db, `presence.db`, which
 * no prune and no daemon ever touches — the evidence has to outlive the window
 * it is measuring.
 *
 * Deliberately NOT part of the daemon: it runs from launchd every 5 minutes, so
 * landing it needs no restart and it cannot wedge a lane. It only ever reads
 * `inbox.db`; the broker stays the sole writer there (see broker/inbox.ts).
 *
 * PRIVACY: message CONTENT is never copied — only timestamps, chat identity and
 * a character count. The question is about timing, not about what was said.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { hermesDir } from "../paths";

export function presenceDbFile(cwd: string = process.cwd()): string {
  return join(hermesDir(cwd), "presence.db");
}

/**
 * Nanoseconds since the last human input, per `ioreg -c IOHIDSystem`.
 *
 * Several HID devices can each report their own idle time; the MINIMUM is the
 * answer, because input on any one of them means the machine was touched.
 * Returns undefined when the key is absent (no window server, ssh-only boot),
 * which the caller must treat as "unknown", never as "idle forever".
 */
export function parseHidIdleNs(ioregOutput: string): number | undefined {
  const found = [...ioregOutput.matchAll(/"HIDIdleTime"\s*=\s*(\d+)/g)].map((m) => Number(m[1]));
  const valid = found.filter((n) => Number.isFinite(n));
  return valid.length > 0 ? Math.min(...valid) : undefined;
}

export interface HidSample {
  host: string;
  /** When we sampled, ms since epoch. */
  ts: number;
  /** Idle at sample time, ms. */
  idleMs: number;
  /** ts - idleMs: when the machine was last touched. The field queries use. */
  lastInputAt: number;
}

export function hidSampleFrom(
  ioregOutput: string,
  host: string,
  now: number,
): HidSample | undefined {
  const ns = parseHidIdleNs(ioregOutput);
  if (ns === undefined) return undefined;
  const idleMs = Math.round(ns / 1e6);
  return { host, ts: now, idleMs, lastInputAt: now - idleMs };
}

export function openPresence(file: string): Database {
  mkdirSync(dirname(file), { recursive: true });
  const db = new Database(file, { create: true });
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS hid_samples (
      id            INTEGER PRIMARY KEY AUTOINCREMENT,
      host          TEXT    NOT NULL,
      ts            INTEGER NOT NULL,
      idle_ms       INTEGER NOT NULL,
      last_input_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_hid_last_input ON hid_samples (last_input_at);
    CREATE INDEX IF NOT EXISTS idx_hid_host_ts ON hid_samples (host, ts);

    CREATE TABLE IF NOT EXISTS inbound_snapshot (
      host       TEXT    NOT NULL,
      seq        INTEGER NOT NULL,
      chat_id    TEXT    NOT NULL,
      thread_id  TEXT,
      user       TEXT,
      chars      INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (host, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_inbound_created ON inbound_snapshot (created_at);

    CREATE TABLE IF NOT EXISTS outbound_snapshot (
      host        TEXT    NOT NULL,
      id          INTEGER NOT NULL,
      source      TEXT    NOT NULL,
      chat_id     TEXT    NOT NULL,
      session_key TEXT    NOT NULL,
      chars       INTEGER NOT NULL,
      ts          INTEGER NOT NULL,
      PRIMARY KEY (host, id)
    );
    CREATE INDEX IF NOT EXISTS idx_outbound_ts ON outbound_snapshot (ts);
  `);
  return db;
}

export function insertHidSample(db: Database, s: HidSample): void {
  db.query(
    "INSERT INTO hid_samples (host, ts, idle_ms, last_input_at) VALUES (?, ?, ?, ?)",
  ).run(s.host, s.ts, s.idleMs, s.lastInputAt);
}

/**
 * Highest already-copied row id for this host, or 0.
 *
 * The watermark keeps a 5-minute pass cheap; the INSERT is still OR IGNORE, so
 * a reset watermark (restored db, clock skew) re-copies instead of duplicating.
 */
export function watermark(db: Database, table: "inbound_snapshot" | "outbound_snapshot", host: string): number {
  const col = table === "inbound_snapshot" ? "seq" : "id";
  const row = db.query(`SELECT max(${col}) AS m FROM ${table} WHERE host = ?`).get(host) as
    | { m: number | null }
    | undefined;
  return row?.m ?? 0;
}

export function snapshotInbound(presence: Database, inbox: Database, host: string): number {
  const from = watermark(presence, "inbound_snapshot", host);
  const rows = inbox
    .query(
      `SELECT seq, chat_id, thread_id, content, meta_json, created_at
         FROM inbox WHERE seq > ? ORDER BY seq`,
    )
    .all(from) as Array<{
    seq: number;
    chat_id: string;
    thread_id: string | null;
    content: string;
    meta_json: string;
    created_at: number;
  }>;
  const stmt = presence.query(
    `INSERT OR IGNORE INTO inbound_snapshot
       (host, seq, chat_id, thread_id, user, chars, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let n = 0;
  for (const r of rows) {
    let user: string | null = null;
    try {
      user = (JSON.parse(r.meta_json) as { user?: string }).user ?? null;
    } catch {
      user = null;
    }
    stmt.run(host, r.seq, r.chat_id, r.thread_id, user, r.content.length, r.created_at);
    n++;
  }
  return n;
}

export function snapshotOutbound(presence: Database, inbox: Database, host: string): number {
  const from = watermark(presence, "outbound_snapshot", host);
  const rows = inbox
    .query(
      `SELECT id, source, chat_id, session_key, content, ts
         FROM message_log WHERE direction = 'out' AND id > ? ORDER BY id`,
    )
    .all(from) as Array<{
    id: number;
    source: string;
    chat_id: string;
    session_key: string;
    content: string;
    ts: number;
  }>;
  const stmt = presence.query(
    `INSERT OR IGNORE INTO outbound_snapshot
       (host, id, source, chat_id, session_key, chars, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  let n = 0;
  for (const r of rows) {
    stmt.run(host, r.id, r.source, r.chat_id, r.session_key, r.content.length, r.ts);
    n++;
  }
  return n;
}
