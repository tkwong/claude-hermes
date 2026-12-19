/**
 * Commitment ledger (blueprint phase 1): durable per-lane open commitments in
 * the broker-owned inbox SQLite DB, so "what this lane owes Benjamin" lives
 * outside the model context and survives compaction / recycle / broker restart.
 *
 * Write path: a lane's `reply` tool may carry an optional `commitments` array;
 * the broker (ipc.ts handleReply) applies it here after egress succeeds.
 * Read path: ipc.ts deliverRow appends `formatCommitmentInjection` output to
 * the inbound content, so every turn starts with the lane's open commitments.
 *
 * Rollback: HERMES_COMMITMENT_LEDGER=0 disables BOTH writes and injection
 * (one-flip, same spirit as discord.useBrokerSessions). The table itself is
 * created lazily on first use, so a flag-off broker never touches the DB.
 *
 * `done` requires evidence (file path / commit / URL / screenshot). A done
 * claim without evidence is downgraded to `waiting_user` — completion is
 * verified, not declared (blueprint component 4, minimal slice).
 */

import type { Database } from "bun:sqlite";

export type CommitmentStatus = "open" | "waiting_user" | "blocked" | "done" | "dropped";

const STATUSES: ReadonlySet<string> = new Set(["open", "waiting_user", "blocked", "done", "dropped"]);

/** Statuses injected back into the lane each turn (done/dropped are closed). */
const OPEN_STATUSES: readonly CommitmentStatus[] = ["open", "waiting_user", "blocked"];

/** Injection budget: at most this many commitments, each title truncated. */
export const COMMITMENT_INJECTION_MAX = 10;
export const COMMITMENT_TITLE_MAX = 200;
export const COMMITMENT_INJECTION_CHAR_BUDGET = 2000;
/** A single reply may carry at most this many commitment updates. */
export const COMMITMENT_UPDATES_MAX = 20;

export interface Commitment {
  id: string;
  title: string;
  ownerLane: string | null;
  status: CommitmentStatus;
  source: string | null;
  dueAt: number | null;
  nextCheckAt: number | null;
  lastUpdate: string | null;
  evidence: string | null;
  createdAt: number;
  updatedAt: number;
}

/** One entry of the reply tool's optional `commitments` array (post-validation). */
export interface CommitmentUpdate {
  /** Stable id chosen by the lane; omit to let the broker mint one. */
  id?: string;
  title: string;
  status: CommitmentStatus;
  /** Required for `done`; without it the update lands as `waiting_user`. */
  evidence?: string;
  dueAt?: number;
  nextCheckAt?: number;
  note?: string;
  /** Explicit "this has no deadline" — satisfies the runtime gate. */
  noDeadline?: boolean;
}

export interface CommitmentRejection {
  id?: string;
  title: string;
  reason: string;
}

export interface GateNotice {
  id: number;
  title: string;
  reason: string;
  createdAt: number;
}

/**
 * Runtime gate (2026/12/19): an open/waiting_user commitment whose title
 * carries a date/deadline signal must carry due_at (epoch ms) or an
 * explicit no_deadline:true, otherwise the broker rejects the update
 * (not stored) and tells the lane to resubmit. Trial data showed 72/72
 * rows with due_at empty, so overdue tracking could never fire.
 */
const DATE_SIGNAL =
  /(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\s*月\s*\d{1,2}\s*日|\d{1,2}\/\d{1,2}(?!\d)|deadline|截止|到期|死線|限期|\bdue\b|星期[一二三四五六日天]|聽日|明日|今日|今晚|tomorrow|\d+\s*(小時|日)內)/i;

export function titleHasDateSignal(title: string): boolean {
  return DATE_SIGNAL.test(title);
}

export const GATE_REASON =
  "commitment rejected by runtime gate: title contains a date/deadline but no due_at was given — resubmit with due_at (epoch ms) or no_deadline:true if it truly has no deadline";


/** Feature flag: on unless explicitly disabled. Read per call so tests can flip it. */
export function commitmentLedgerEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.HERMES_COMMITMENT_LEDGER !== "0";
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS commitments (
  id            TEXT PRIMARY KEY,
  title         TEXT NOT NULL,
  owner_lane    TEXT,
  status        TEXT NOT NULL DEFAULT 'open'
                CHECK (status IN ('open','waiting_user','blocked','done','dropped')),
  source        TEXT,
  due_at        INTEGER,
  next_check_at INTEGER,
  last_update   TEXT,
  evidence      TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_commitments_owner_status
  ON commitments (owner_lane, status, updated_at);
CREATE TABLE IF NOT EXISTS commitment_gate_notices (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_lane  TEXT NOT NULL,
  title       TEXT NOT NULL,
  reason      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  delivered_at INTEGER
);
CREATE TABLE IF NOT EXISTS commitment_due_reminders (
  commitment_id TEXT PRIMARY KEY,
  reminded_day  TEXT NOT NULL
);
`;

export function ensureCommitmentSchema(db: Database): void {
  db.exec(SCHEMA);
}

function asTrimmedString(v: unknown, max: number): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  if (!s) return undefined;
  return s.slice(0, max);
}

function asEpochMs(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : undefined;
}

/**
 * Validate an untrusted `commitments` value from a reply frame. Invalid
 * entries are dropped, never thrown — a malformed ledger update must not
 * break reply egress (the lane's only way to speak). Returns [] for
 * absent/non-array input, which is exactly the old-lane backward-compat path.
 */
export function parseCommitmentUpdates(raw: unknown): CommitmentUpdate[] {
  if (!Array.isArray(raw)) return [];
  const out: CommitmentUpdate[] = [];
  for (const entry of raw.slice(0, COMMITMENT_UPDATES_MAX)) {
    if (typeof entry !== "object" || entry === null) continue;
    const e = entry as Record<string, unknown>;
    const title = asTrimmedString(e.title, COMMITMENT_TITLE_MAX);
    const status = typeof e.status === "string" && STATUSES.has(e.status) ? (e.status as CommitmentStatus) : undefined;
    if (!title || !status) continue;
    out.push({
      id: asTrimmedString(e.id, 128),
      title,
      status,
      evidence: asTrimmedString(e.evidence, 500),
      dueAt: asEpochMs(e.due_at ?? e.dueAt),
      nextCheckAt: asEpochMs(e.next_check_at ?? e.nextCheckAt),
      note: asTrimmedString(e.note, 500),
      noDeadline: e.no_deadline === true || e.noDeadline === true,
    });
  }
  return out;
}

interface RawCommitmentRow {
  id: string;
  title: string;
  owner_lane: string | null;
  status: string;
  source: string | null;
  due_at: number | null;
  next_check_at: number | null;
  last_update: string | null;
  evidence: string | null;
  created_at: number;
  updated_at: number;
}

function toCommitment(r: RawCommitmentRow): Commitment {
  return {
    id: r.id,
    title: r.title,
    ownerLane: r.owner_lane,
    status: r.status as CommitmentStatus,
    source: r.source,
    dueAt: r.due_at,
    nextCheckAt: r.next_check_at,
    lastUpdate: r.last_update,
    evidence: r.evidence,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * Apply validated updates for one lane. Upsert by id: an update with an
 * existing id owned by the same lane transitions that row; a foreign id
 * (another lane's commitment) is ignored so lanes cannot close each
 * other's ledger entries. Returns the rows as stored (post-downgrade).
 */
export function applyCommitmentUpdates(
  db: Database,
  ownerLane: string,
  updates: CommitmentUpdate[],
  opts?: { source?: string; now?: number },
): Commitment[] {
  return applyCommitmentUpdatesGated(db, ownerLane, updates, opts).stored;
}

export function applyCommitmentUpdatesGated(
  db: Database,
  ownerLane: string,
  updates: CommitmentUpdate[],
  opts?: { source?: string; now?: number },
): { stored: Commitment[]; rejected: CommitmentRejection[] } {
  if (updates.length === 0) return { stored: [], rejected: [] };
  ensureCommitmentSchema(db);
  const now = opts?.now ?? Date.now();
  const stored: Commitment[] = [];
  const rejected: CommitmentRejection[] = [];
  const upsert = db.query(
    `INSERT INTO commitments
       (id, title, owner_lane, status, source, due_at, next_check_at, last_update, evidence, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       title = excluded.title,
       status = excluded.status,
       source = COALESCE(excluded.source, commitments.source),
       due_at = COALESCE(excluded.due_at, commitments.due_at),
       next_check_at = COALESCE(excluded.next_check_at, commitments.next_check_at),
       last_update = excluded.last_update,
       evidence = COALESCE(excluded.evidence, commitments.evidence),
       updated_at = excluded.updated_at
     WHERE commitments.owner_lane IS excluded.owner_lane
     RETURNING *`,
  );
  for (const u of updates) {
    // done without evidence is a declaration, not a delivery: downgrade.
    const downgraded = u.status === "done" && !u.evidence;
    const status: CommitmentStatus = downgraded ? "waiting_user" : u.status;
    const note = downgraded
      ? [u.note, "done claimed without evidence — downgraded to waiting_user"].filter(Boolean).join("; ")
      : (u.note ?? null);
    // Runtime gate: date-bearing open/waiting_user needs due_at or
    // no_deadline. An existing row that already has due_at satisfies it.
    if (
      (status === "open" || status === "waiting_user") &&
      titleHasDateSignal(u.title) &&
      !u.dueAt &&
      !u.noDeadline
    ) {
      const existing = u.id
        ? (db.query("SELECT due_at FROM commitments WHERE id = ? AND owner_lane = ?").get(u.id, ownerLane) as { due_at: number | null } | null)
        : null;
      if (!existing?.due_at) {
        rejected.push({ id: u.id, title: u.title, reason: GATE_REASON });
        db.query(
          "INSERT INTO commitment_gate_notices (owner_lane, title, reason, created_at) VALUES (?, ?, ?, ?)",
        ).run(ownerLane, u.title, GATE_REASON, now);
        continue;
      }
    }
    const id = u.id ?? `c-${now.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    const row = upsert.get(
      id,
      u.title,
      ownerLane,
      status,
      opts?.source ?? null,
      u.dueAt ?? null,
      u.nextCheckAt ?? null,
      note,
      u.evidence ?? null,
      now,
      now,
    ) as RawCommitmentRow | null;
    if (row) stored.push(toCommitment(row));
  }
  return { stored, rejected };
}

/** Undelivered gate-rejection notices for a lane (second channel). */
export function pendingGateNotices(db: Database, ownerLane: string): GateNotice[] {
  ensureCommitmentSchema(db);
  const rows = db
    .query(
      "SELECT id, title, reason, created_at FROM commitment_gate_notices WHERE owner_lane = ? AND delivered_at IS NULL ORDER BY id ASC LIMIT 5",
    )
    .all(ownerLane) as { id: number; title: string; reason: string; created_at: number }[];
  return rows.map((r) => ({ id: r.id, title: r.title, reason: r.reason, createdAt: r.created_at }));
}

export function markGateNoticesDelivered(db: Database, ids: number[], now = Date.now()): void {
  if (ids.length === 0) return;
  ensureCommitmentSchema(db);
  const q = db.query("UPDATE commitment_gate_notices SET delivered_at = ? WHERE id = ?");
  for (const id of ids) q.run(now, id);
}

export function formatGateNotices(notices: GateNotice[]): string {
  if (notices.length === 0) return "";
  const lines = notices.map((n) => `- REJECTED (not stored): "${n.title.slice(0, 120)}" — ${n.reason}`);
  return "\n\n[Commitment ledger gate — resubmit these with due_at or no_deadline:true]\n" + lines.join("\n");
}

/**
 * Due-soon scan: open commitments due within 24h (or overdue) that have
 * not been reminded today. Injection-time scan with per-day dedup —
 * a lane only receives injections on inbound anyway.
 */
export function dueSoonForReminder(db: Database, ownerLane: string, now = Date.now()): Commitment[] {
  ensureCommitmentSchema(db);
  const day = new Date(now).toISOString().slice(0, 10);
  const rows = db
    .query(
      `SELECT c.* FROM commitments c
       LEFT JOIN commitment_due_reminders r ON r.commitment_id = c.id
       WHERE c.owner_lane = ? AND c.status IN ('open','waiting_user','blocked')
         AND c.due_at IS NOT NULL AND c.due_at <= ?
         AND (r.reminded_day IS NULL OR r.reminded_day <> ?)
       ORDER BY c.due_at ASC LIMIT 10`,
    )
    .all(ownerLane, now + 24 * 3600 * 1000, day) as RawCommitmentRow[];
  return rows.map(toCommitment);
}

export function markDueReminded(db: Database, ids: string[], now = Date.now()): void {
  if (ids.length === 0) return;
  ensureCommitmentSchema(db);
  const day = new Date(now).toISOString().slice(0, 10);
  const q = db.query(
    "INSERT INTO commitment_due_reminders (commitment_id, reminded_day) VALUES (?, ?) ON CONFLICT(commitment_id) DO UPDATE SET reminded_day = excluded.reminded_day",
  );
  for (const id of ids) q.run(id, day);
}

export function formatDueSoonReminder(commitments: Commitment[], now = Date.now()): string {
  if (commitments.length === 0) return "";
  const lines = commitments.map((c) => {
    const when = c.dueAt && c.dueAt < now ? "OVERDUE" : "due within 24h";
    return `- [${c.id}] ${when} (${c.dueAt ? new Date(c.dueAt).toISOString().slice(0, 10) : "?"}) ${c.title.slice(0, 120)}`;
  });
  return "\n\n[Commitment ledger — due soon, act or update status/due_at]\n" + lines.join("\n");
}

/** Open commitments for one lane, oldest-updated first (stalest debt on top). */
export function openCommitmentsFor(db: Database, ownerLane: string, limit = COMMITMENT_INJECTION_MAX): Commitment[] {
  ensureCommitmentSchema(db);
  const rows = db
    .query(
      `SELECT * FROM commitments
       WHERE owner_lane = ? AND status IN (${OPEN_STATUSES.map(() => "?").join(",")})
       ORDER BY updated_at ASC LIMIT ?`,
    )
    .all(ownerLane, ...OPEN_STATUSES, limit) as RawCommitmentRow[];
  return rows.map(toCommitment);
}

export function getCommitment(db: Database, id: string): Commitment | null {
  ensureCommitmentSchema(db);
  const row = db.query("SELECT * FROM commitments WHERE id = ?").get(id) as RawCommitmentRow | null;
  return row ? toCommitment(row) : null;
}

/**
 * Render the per-turn injection block, or "" when the lane owes nothing.
 * Hard budget: max COMMITMENT_INJECTION_MAX entries and
 * COMMITMENT_INJECTION_CHAR_BUDGET chars total, so the ledger can never
 * blow up a lane's context no matter how many rows accumulate.
 */
export function formatCommitmentInjection(commitments: Commitment[], now = Date.now()): string {
  if (commitments.length === 0) return "";
  const lines = commitments.slice(0, COMMITMENT_INJECTION_MAX).map((c) => {
    const due = c.dueAt ? ` due ${new Date(c.dueAt).toISOString().slice(0, 10)}` : "";
    const overdue = c.nextCheckAt && c.nextCheckAt < now ? " OVERDUE-CHECK" : "";
    const dueSoon = c.dueAt && c.dueAt <= now + 24 * 3600 * 1000 ? (c.dueAt < now ? " OVERDUE" : " DUE-SOON") : "";
    return `- [${c.id}] (${c.status}${due}${overdue}${dueSoon}) ${c.title.slice(0, 120)}`;
  });
  let block =
    "\n\n[Commitment ledger — your open commitments. Update them via the reply tool's " +
    "`commitments` field (status open|waiting_user|blocked|done|dropped; done needs `evidence`; " +
    "titles with a date/deadline need `due_at` epoch ms or `no_deadline:true`). Declare new work as open, " +
    "waiting on Benjamin as waiting_user.]\n" +
    lines.join("\n");
  if (block.length > COMMITMENT_INJECTION_CHAR_BUDGET) {
    block = `${block.slice(0, COMMITMENT_INJECTION_CHAR_BUDGET - 1)}…`;
  }
  return block;
}
