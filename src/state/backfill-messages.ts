/**
 * One-shot import: the broker's inbox.db -> the per-lane state.db `messages`
 * table that recall_memory actually searches.
 *
 * Two logs exist and only one of them was ever searchable. The broker writes
 * `inbox` (every prompt a lane received) and `message_log` (every reply it
 * sent) into a single daemon-wide inbox.db; `messages` + `messages_fts` live in
 * each lane's own state.db and are written only by runner.ts, which broker
 * lanes never touch. Hence: full history on disk, empty search index.
 *
 * Note both tables are needed, not just message_log — Discord inbound was never
 * logged there (only telegram.ts writes direction='in'), so message_log alone
 * would backfill our own replies and none of the user's messages.
 *
 * Rows are routed to a lane by cwd, NOT pooled into the daemon DB: recall
 * resolves the calling lane's cwd and opens that state.db, so a pooled index
 * would help no mapped lane while handing the daemon/DM lane a searchable copy
 * of every channel. Rows whose cwd cannot be established are skipped and
 * counted, never defaulted.
 */

import { type Dirent, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SessionScope } from "../router/envelope";
import { workspaceKey } from "../router/session-key";
import type { Database } from "./db";
import { appendMessage, type MessageRole } from "./repos/messages";
import { upsertSession } from "./repos/sessions";

export interface BackfillRow {
  origin: "inbox" | "message_log";
  originId: string;
  sessionKey: string;
  scope: SessionScope;
  source: string;
  chatId: string;
  threadId: string | null;
  cwd: string;
  role: MessageRole;
  content: string;
  ts: string;
}

export interface BackfillStats {
  inserted: number;
  skipped: number;
}

/**
 * Recover the router scope from a session key. The key format is the router's
 * public contract (see session-key.ts) and is stable, so the prefix is a
 * reliable inverse — we cannot rebuild the original Envelope offline.
 */
export function scopeForSessionKey(key: string): SessionScope {
  if (key.startsWith("thread:")) return "per-thread";
  if (key.startsWith("channel-user:")) return "per-channel-user";
  if (key.startsWith("dm:")) return "dm";
  if (key.startsWith("user:")) return "per-user";
  if (key.startsWith("shared:")) return "shared";
  return "workspace";
}

interface MetaShape {
  cwd?: unknown;
  source?: unknown;
  /** The user's message without the `[Discord from …]` scaffolding. */
  raw?: unknown;
}

function parseMeta(json: string): MetaShape {
  try {
    const v = JSON.parse(json);
    return v && typeof v === "object" ? (v as MetaShape) : {};
  } catch {
    return {};
  }
}

/**
 * Map session key -> cwd, best evidence first.
 *
 * `inbox.meta_json.cwd` is authoritative: the broker recorded the directory it
 * actually spawned the lane in. For keys with no surviving inbox row we can
 * still recover `workspace:<hash>` keys by re-hashing the configured project
 * directories, since workspaceKey is a pure function of the path.
 *
 * A key with neither is deliberately absent from the map.
 */
export function cwdBySessionKey(inboxDb: Database, workspaceDirs: string[]): Map<string, string> {
  const map = new Map<string, string>();

  // Weaker signal first, so meta_json overwrites it.
  for (const dir of workspaceDirs) map.set(workspaceKey(dir), dir);

  const rows = inboxDb
    .query<{ session_key: string; meta_json: string }, []>(
      "SELECT session_key, meta_json FROM inbox ORDER BY seq ASC"
    )
    .all();
  for (const row of rows) {
    const cwd = parseMeta(row.meta_json).cwd;
    if (typeof cwd === "string" && cwd.length > 0) map.set(row.session_key, cwd);
  }
  return map;
}

/**
 * Flatten both broker tables into one chronologically ordered row list.
 * Unmappable rows are tallied per session key so the operator can see exactly
 * what was left behind instead of discovering a silent shortfall later.
 */
export function collectBackfillRows(
  inboxDb: Database,
  cwdByKey: Map<string, string>
): { rows: BackfillRow[]; unresolved: Map<string, number> } {
  const rows: BackfillRow[] = [];
  const unresolved = new Map<string, number>();

  const miss = (key: string) => unresolved.set(key, (unresolved.get(key) ?? 0) + 1);

  const inbound = inboxDb
    .query<
      {
        seq: number;
        session_key: string;
        chat_id: string;
        thread_id: string | null;
        content: string;
        meta_json: string;
        created_at: number;
      },
      []
    >(
      `SELECT seq, session_key, chat_id, thread_id, content, meta_json, created_at
       FROM inbox ORDER BY seq ASC`
    )
    .all();

  for (const row of inbound) {
    const cwd = cwdByKey.get(row.session_key);
    if (!cwd) {
      miss(row.session_key);
      continue;
    }
    const meta = parseMeta(row.meta_json);
    rows.push({
      origin: "inbox",
      originId: String(row.seq),
      sessionKey: row.session_key,
      scope: scopeForSessionKey(row.session_key),
      source: typeof meta.source === "string" ? meta.source : "discord",
      chatId: row.chat_id,
      threadId: row.thread_id,
      cwd,
      // Everything in `inbox` is a prompt the lane received.
      role: "user",
      // Prefer the undecorated text: `content` carries the `[Discord from …]`
      // header the lane was fed, which is noise in a recall snippet. Rows
      // persisted before `raw` existed fall back to the decorated form.
      content: typeof meta.raw === "string" && meta.raw.length > 0 ? meta.raw : row.content,
      ts: new Date(row.created_at).toISOString(),
    });
  }

  const logged = inboxDb
    .query<
      {
        id: number;
        source: string;
        chat_id: string;
        session_key: string;
        direction: "in" | "out";
        content: string;
        ts: number;
      },
      []
    >(
      `SELECT id, source, chat_id, session_key, direction, content, ts
       FROM message_log ORDER BY id ASC`
    )
    .all();

  for (const row of logged) {
    const cwd = cwdByKey.get(row.session_key);
    if (!cwd) {
      miss(row.session_key);
      continue;
    }
    rows.push({
      origin: "message_log",
      originId: String(row.id),
      sessionKey: row.session_key,
      scope: scopeForSessionKey(row.session_key),
      source: row.source,
      chatId: row.chat_id,
      threadId: null,
      cwd,
      role: row.direction === "in" ? "user" : "assistant",
      content: row.content,
      ts: new Date(row.ts).toISOString(),
    });
  }

  rows.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  return { rows, unresolved };
}

/**
 * Insert rows into one lane's state.db. Idempotent: a row whose
 * (origin, origin_id) is already present is counted as skipped and not
 * re-inserted, so re-running after a partial import is safe.
 */
export function backfillInto(db: Database, rows: BackfillRow[]): BackfillStats {
  const stats: BackfillStats = { inserted: 0, skipped: 0 };
  const sessionIds = new Map<string, number>();

  const seen = db.prepare<{ n: number }, [string, string]>(
    "SELECT COUNT(*) AS n FROM messages WHERE origin = ? AND origin_id = ?"
  );
  const stamp = db.prepare<unknown, [string, string, number]>(
    "UPDATE messages SET origin = ?, origin_id = ? WHERE id = ?"
  );

  const run = db.transaction((batch: BackfillRow[]) => {
    for (const row of batch) {
      if ((seen.get(row.origin, row.originId)?.n ?? 0) > 0) {
        stats.skipped++;
        continue;
      }
      let sessionId = sessionIds.get(row.sessionKey);
      if (sessionId === undefined) {
        sessionId = upsertSession(db, {
          key: row.sessionKey,
          scope: row.scope,
          source: row.source,
          workspace: row.cwd,
          channel: row.chatId,
          thread: row.threadId ?? undefined,
        }).id;
        sessionIds.set(row.sessionKey, sessionId);
      }
      const id = appendMessage(db, {
        sessionId,
        ts: row.ts,
        role: row.role,
        content: row.content,
      });
      stamp.run(row.origin, row.originId, id);
      stats.inserted++;
    }
  });

  run(rows);
  return stats;
}

export interface BackfillPlan {
  /** cwd -> the rows destined for that lane's state.db, oldest first. */
  groups: Map<string, BackfillRow[]>;
  /** session key -> how many of its rows had no resolvable cwd. */
  unresolved: Map<string, number>;
  /** Rows that WILL be offered to a lane. Excludes the unresolved ones. */
  total: number;
}

/**
 * Everything the driver needs to decide before it opens a single state.db:
 * which lanes are involved, what each one gets, and what is being left behind.
 * Separated from the writing so a dry run is the same code path minus the
 * write.
 */
export function planBackfill(inboxDb: Database, workspaceDirs: string[]): BackfillPlan {
  const { rows, unresolved } = collectBackfillRows(
    inboxDb,
    cwdBySessionKey(inboxDb, workspaceDirs)
  );
  const groups = new Map<string, BackfillRow[]>();
  for (const row of rows) {
    const batch = groups.get(row.cwd);
    if (batch) batch.push(row);
    else groups.set(row.cwd, [row]);
  }
  return { groups, unresolved, total: rows.length };
}

/**
 * Widen the pool of paths worth re-hashing.
 *
 * `workspace:<hash>` is sha256 of the cwd, so testing a directory against a key
 * either matches or does not — a hit is proof of identity, not a guess. That
 * makes it safe to offer up every sibling of a configured project dir: lanes
 * get created for directories that were never written into channelDirectories,
 * and without this their history stays unplaceable.
 *
 * A parent we cannot read contributes nothing; the configured dir itself is
 * always kept.
 */
export function candidateWorkspaceDirs(configured: string[]): string[] {
  const out = new Set<string>(configured);
  for (const parent of new Set(configured.map((d) => dirname(d)))) {
    let entries: Dirent[];
    try {
      entries = readdirSync(parent, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) if (e.isDirectory()) out.add(join(parent, e.name));
  }
  return [...out];
}
