/**
 * Messages repo — append-only per-session transcript plus FTS5 index.
 * Search is scope-aware: the session → scope/source join happens here so
 * callers pass plain filter objects instead of doing JOINs themselves.
 */

import { heuristicImportance } from "../../memory/scoring";
import type { Database } from "../db";
import {
  asPhrase,
  codePointLength,
  orRetryQuery,
  unquote,
} from "../fts";

export type MessageRole = "user" | "assistant" | "tool" | "system";

export interface MessageRow {
  id: number;
  session_id: number;
  ts: string;
  role: MessageRole;
  content: string;
  tool_calls_json: string | null;
  attachments_json: string | null;
}

export interface NewMessage {
  sessionId: number;
  ts?: string;
  role: MessageRole;
  content: string;
  toolCalls?: unknown;
  attachments?: unknown;
  importance?: number;
}

export function appendMessage(db: Database, input: NewMessage): number {
  const ts = input.ts ?? new Date().toISOString();
  const importance = input.importance ?? heuristicImportance(input.role, input.content);
  const result = db
    .prepare(
      `INSERT INTO messages (session_id, ts, role, content, tool_calls_json, attachments_json, importance)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.sessionId,
      ts,
      input.role,
      input.content,
      input.toolCalls === undefined ? null : JSON.stringify(input.toolCalls),
      input.attachments === undefined ? null : JSON.stringify(input.attachments),
      importance
    );
  return Number(result.lastInsertRowid);
}

export function listForSession(db: Database, sessionId: number, limit = 200): MessageRow[] {
  return db
    .query<MessageRow, [number, number]>(
      "SELECT * FROM messages WHERE session_id = ? ORDER BY ts ASC LIMIT ?"
    )
    .all(sessionId, limit);
}

export interface SearchFilter {
  scope?: string;
  source?: string;
  limit?: number;
}

export interface SearchHit {
  messageId: number;
  sessionId: number;
  sessionKey: string;
  ts: string;
  role: MessageRole;
  snippet: string;
}

/**
 * Smallest query the trigram tokenizer can answer. fts5's trigram tokenizer
 * indexes 3-character windows, so a 1- or 2-character MATCH returns nothing at
 * all — not "no hits", but structurally unanswerable. Cantonese lands here
 * constantly (重啟 / 記憶 / 死機 are all 2 characters), so those queries take a
 * LIKE scan instead. See `006_messages_trigram.sql`.
 */
export const TRIGRAM_MIN_CHARS = 3;

// `codePointLength` / `unquote` / `asPhrase` / `orRetryQuery` live in
// `../fts.ts` — shared with `searchSkills`, which hits the same fts5 edges.

/** Escape LIKE wildcards so a query containing `%` or `_` matches literally. */
function toLikePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * Mimic fts5 `snippet(..., '[', ']', '…', 16)` for the LIKE path: a window
 * around the first occurrence, with the match bracketed. Keeps the two paths
 * visually identical to the caller so recall output does not change shape
 * depending on how long the query happened to be.
 */
function likeSnippet(content: string, term: string, context = 24): string {
  const at = content.toLowerCase().indexOf(term.toLowerCase());
  if (at < 0) return content.slice(0, context * 2);
  const chars = [...content];
  // Re-locate in code-point space so a surrogate pair never gets sliced apart.
  const cpAt = [...content.slice(0, at)].length;
  const cpEnd = cpAt + [...term].length;
  const start = Math.max(0, cpAt - context);
  const end = Math.min(chars.length, cpEnd + context);
  const head = start > 0 ? "…" : "";
  const tail = end < chars.length ? "…" : "";
  return (
    head +
    chars.slice(start, cpAt).join("") +
    "[" +
    chars.slice(cpAt, cpEnd).join("") +
    "]" +
    chars.slice(cpEnd, end).join("") +
    tail
  );
}

function buildFilterClauses(filter: SearchFilter): { clauses: string[]; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.scope) {
    clauses.push("sessions.scope = ?");
    params.push(filter.scope);
  }
  if (filter.source) {
    clauses.push("sessions.source = ?");
    params.push(filter.source);
  }
  return { clauses, params };
}

/**
 * Full-text search over the messages index.
 *
 * Two paths, one contract. Queries of >= TRIGRAM_MIN_CHARS go through the fts5
 * index; shorter ones fall back to a LIKE scan, because trigram physically
 * cannot answer them (see TRIGRAM_MIN_CHARS). The fallback is a table scan, but
 * it is bounded by LIMIT and this corpus is per-lane and small — correctness
 * beats an index that returns nothing.
 */
export function search(db: Database, query: string, filter: SearchFilter = {}): SearchHit[] {
  const limit = filter.limit ?? 20;
  const term = unquote(query);
  if (term.length === 0) return [];
  const { clauses: filterClauses, params: filterParams } = buildFilterClauses(filter);

  if (codePointLength(term) < TRIGRAM_MIN_CHARS) {
    const clauses = ["messages.content LIKE ? ESCAPE '\\'", ...filterClauses];
    const params: (string | number)[] = [toLikePattern(term), ...filterParams, limit];
    const rows = db
      .query<Omit<SearchHit, "snippet"> & { content: string }, typeof params>(
        `SELECT messages.id AS messageId,
                messages.session_id AS sessionId,
                sessions.key AS sessionKey,
                messages.ts AS ts,
                messages.role AS role,
                messages.content AS content
         FROM messages
         JOIN sessions ON sessions.id = messages.session_id
         WHERE ${clauses.join(" AND ")}
         ORDER BY messages.ts DESC
         LIMIT ?`
      )
      .all(...params);
    return rows.map(({ content, ...rest }) => ({ ...rest, snippet: likeSnippet(content, term) }));
  }

  const clauses = ["messages_fts MATCH ?", ...filterClauses];
  const sql = `
    SELECT messages.id AS messageId,
           messages.session_id AS sessionId,
           sessions.key AS sessionKey,
           messages.ts AS ts,
           messages.role AS role,
           snippet(messages_fts, 0, '[', ']', '…', 16) AS snippet
    FROM messages_fts
    JOIN messages ON messages.id = messages_fts.rowid
    JOIN sessions ON sessions.id = messages.session_id
    WHERE ${clauses.join(" AND ")}
    ORDER BY messages.ts DESC
    LIMIT ?`;
  const runFts = (match: string): SearchHit[] =>
    db.query<SearchHit, (string | number)[]>(sql).all(match, ...filterParams, limit);

  let rows: SearchHit[];
  try {
    rows = runFts(query);
  } catch {
    // Raw fts5 syntax in the query (a hyphen, a colon, a path) parses as a
    // `column:` filter and throws "no such column". Retry it as literal text
    // rather than surfacing a SQLiteError to the lane.
    rows = runFts(asPhrase(term));
  }
  if (rows.length > 0) return rows;

  // Precise (AND) found nothing — widen to OR before giving up.
  const retry = orRetryQuery(term, TRIGRAM_MIN_CHARS);
  return retry ? runFts(retry) : rows;
}
