/**
 * Email watcher — the half of event-driven watches that actually notices mail.
 *
 * `subscriptions.ts` stores "wake me when X arrives" rows and fires them; until
 * this module existed nothing ever matched an arrival, so every watch could only
 * fire on its deadline. This runs IN the broker process, on its own tick, on
 * every machine: subscriptions live in each daemon's own inbox.db, so a single
 * watcher on one box would never see the watches registered on the other two.
 *
 * Transport: Gmail `messages.list?q=after:<epoch>` over plain HTTPS. No IMAP
 * (the tokens lack the full-mail scope), no Pub/Sub (needs GCP + a public
 * endpoint + 7-day renewals that fail silently). Readonly scope is enough.
 *
 * Three properties carry the design:
 *
 *   1. IDLE COSTS NOTHING. An account is polled only while at least one open
 *      email watch could match it. No open watches ⇒ zero API calls.
 *
 *   2. A WATERMARK, NOT A CURSOR. Each account keeps `last_ok_at` (the start of
 *      the last poll that fully succeeded) in inbox.db. The next poll asks for
 *      mail after `max(watermark, oldest relevant watch) - OVERLAP`, so a
 *      daemon restart, a sleeping laptop or a failed poll is caught up on the
 *      next good one instead of being skipped. The overlap re-reads a little
 *      mail; deterministic hit ids (`watch:<id>:<gmail id>`) + markFired make
 *      that harmless.
 *
 *   3. NEVER FIRE ON OLD MAIL. A message only matches a watch if Gmail received
 *      it after the watch was created (minus OVERLAP). Otherwise registering a
 *      watch on a thread would instantly "deliver" the message the lane was
 *      replying to.
 *
 * A watch the watcher never fires still has its deadline (subscriptions.ts), so
 * an outage here degrades a lane to one late check — never to silence.
 */

import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { InboxMeta } from "./inbox";
import { type EmailMatch, type SubscriptionRow, fireSubscriptionHit, hasPredicate, openSubscriptions } from "./subscriptions";

/** Re-read window behind the watermark — covers clock skew and Gmail's own
 *  indexing lag between receipt and searchability. */
export const OVERLAP_MS = 5 * 60_000;

/** Default poll period when settings give none. */
export const DEFAULT_EMAIL_WATCH_INTERVAL_MS = 45_000;

/** Hard cap on messages examined per account per poll — a runaway lookback
 *  (watch created 80 days ago, watermark lost) must not fetch a mailbox. */
export const MAX_MESSAGES_PER_POLL = 200;

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const SCOPE = "https://www.googleapis.com/auth/gmail.readonly";

/** One mailbox the watcher can read. Paths only — never a secret inline. */
export type EmailWatchAccount =
  | { email: string; serviceAccountKeyFile: string }
  | { email: string; oauthCredentialsFile: string };

export interface EmailWatcherConfig {
  accounts: EmailWatchAccount[];
  intervalMs: number;
}

/** What the watcher learned about one arrival — enough to match and to tell the
 *  lane what landed without it re-fetching. */
export interface ArrivedEmail {
  account: string;
  id: string;
  threadId: string;
  from: string;
  subject: string;
  receivedAt: number;
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

type SendInbound = (
  sessionKey: string,
  content: string,
  meta: InboxMeta,
) => Promise<{ seq: number; inserted: boolean }>;

// ---------------------------------------------------------------------------
// Matching (pure)
// ---------------------------------------------------------------------------

/** Does this watch apply to this mailbox at all? */
export function watchCoversAccount(m: EmailMatch, account: string): boolean {
  return m.account === undefined || m.account === account.toLowerCase();
}

/**
 * Every present field must match. from / subject are already lowercased at
 * store time (normaliseEmailMatch), so a plain `includes` on the lowercased
 * header is the whole compare.
 */
export function emailMatches(s: SubscriptionRow, e: ArrivedEmail): boolean {
  const m = s.match;
  if (!watchCoversAccount(m, e.account)) return false;
  if (m.from !== undefined && !e.from.toLowerCase().includes(m.from)) return false;
  if (m.subject !== undefined && !e.subject.toLowerCase().includes(m.subject)) return false;
  if (m.threadId !== undefined && e.threadId !== m.threadId) return false;
  if (m.fromRegex !== undefined && !regexTest(m.fromRegex, e.from)) return false;
  if (m.subjectRegex !== undefined && !regexTest(m.subjectRegex, e.subject)) return false;
  // Property 3: mail that was already there when the watch was registered is
  // what the lane was looking at, not what it is waiting for.
  if (e.receivedAt < s.createdAt - OVERLAP_MS) return false;
  // At least one real predicate — normaliseEmailMatch already guarantees this,
  // but a hand-edited / unparseable row ({}) must never match every message.
  return hasPredicate(m);
}

/** Case-insensitive regex test. A pattern that no longer compiles (hand-edited
 *  row) matches nothing — the same rule as an unparseable match. */
function regexTest(pattern: string, text: string): boolean {
  try {
    return new RegExp(pattern, "i").test(text);
  } catch {
    return false;
  }
}

/** One line for the hit frame: who, what, where. */
export function arrivalSummary(e: ArrivedEmail): string {
  return `From: ${e.from || "(unknown)"} · Subject: ${e.subject || "(none)"} · mailbox ${e.account} · thread ${e.threadId}`;
}

// ---------------------------------------------------------------------------
// Watermark state
// ---------------------------------------------------------------------------

function ensureStateTable(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS email_watch_state (
    account    TEXT PRIMARY KEY,
    last_ok_at INTEGER NOT NULL
  )`);
}

export function getWatermark(db: Database, account: string): number | null {
  ensureStateTable(db);
  const r = db.query(`SELECT last_ok_at FROM email_watch_state WHERE account = ?`).get(account) as {
    last_ok_at: number;
  } | null;
  return r ? r.last_ok_at : null;
}

export function setWatermark(db: Database, account: string, at: number): void {
  ensureStateTable(db);
  db.run(
    `INSERT INTO email_watch_state (account, last_ok_at) VALUES (?, ?)
     ON CONFLICT(account) DO UPDATE SET last_ok_at = excluded.last_ok_at`,
    [account, at],
  );
}

/** Where the next poll of `account` starts, in epoch ms. */
export function lookbackStart(watermark: number | null, watches: SubscriptionRow[]): number {
  const oldest = Math.min(...watches.map((w) => w.createdAt));
  const from = watermark === null ? oldest : Math.max(watermark, oldest);
  return from - OVERLAP_MS;
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------

function b64url(s: string | Buffer): string {
  return Buffer.from(s).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
}

interface CachedToken {
  token: string;
  expiresAt: number;
}

/**
 * Access tokens, cached per account until a minute before expiry. Credentials
 * are read from disk on every refresh (not at boot) so a rotated key file is
 * picked up without a restart, and nothing secret is held longer than needed.
 */
export class GmailAuth {
  private cache = new Map<string, CachedToken>();

  constructor(
    private fetchFn: FetchFn = fetch,
    private readFile: (p: string) => string = (p) => readFileSync(p, "utf8"),
  ) {}

  async token(a: EmailWatchAccount, now = Date.now()): Promise<string> {
    const hit = this.cache.get(a.email);
    if (hit && hit.expiresAt - 60_000 > now) return hit.token;
    const body = "serviceAccountKeyFile" in a ? this.jwtGrant(a, now) : this.refreshGrant(a);
    const res = await this.fetchFn("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    if (!res.ok) {
      // The body of a token error can echo the client id; keep only the status
      // and Google's short error code.
      let code = "";
      try {
        code = String(((await res.json()) as { error?: unknown }).error ?? "");
      } catch {}
      throw new Error(`token exchange for ${a.email} failed: HTTP ${res.status}${code ? ` ${code}` : ""}`);
    }
    const j = (await res.json()) as { access_token: string; expires_in?: number };
    this.cache.set(a.email, { token: j.access_token, expiresAt: now + (j.expires_in ?? 3600) * 1000 });
    return j.access_token;
  }

  /** Service account with domain-wide delegation, impersonating `email`. */
  private jwtGrant(a: { email: string; serviceAccountKeyFile: string }, now: number): string {
    const key = JSON.parse(this.readFile(a.serviceAccountKeyFile)) as {
      client_email: string;
      private_key: string;
      token_uri?: string;
    };
    const iat = Math.floor(now / 1000);
    const header = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claims = b64url(
      JSON.stringify({
        iss: key.client_email,
        sub: a.email,
        scope: SCOPE,
        aud: key.token_uri ?? "https://oauth2.googleapis.com/token",
        iat,
        exp: iat + 3600,
      }),
    );
    const signer = createSign("RSA-SHA256");
    signer.update(`${header}.${claims}`);
    const sig = b64url(signer.sign(key.private_key));
    return new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${header}.${claims}.${sig}`,
    }).toString();
  }

  /** Installed-app OAuth credentials file (workspace-mcp's format). */
  private refreshGrant(a: { email: string; oauthCredentialsFile: string }): string {
    const c = JSON.parse(this.readFile(a.oauthCredentialsFile)) as {
      client_id: string;
      client_secret: string;
      refresh_token: string;
    };
    return new URLSearchParams({
      grant_type: "refresh_token",
      client_id: c.client_id,
      client_secret: c.client_secret,
      refresh_token: c.refresh_token,
    }).toString();
  }
}

// ---------------------------------------------------------------------------
// Gmail
// ---------------------------------------------------------------------------

function header(headers: { name: string; value: string }[] | undefined, name: string): string {
  const h = headers?.find((x) => x.name.toLowerCase() === name);
  return h ? h.value : "";
}

/**
 * Mail received after `sinceMs` in one mailbox, newest first, own sent mail and
 * drafts excluded (a lane's own outbound must never wake it). `seen` skips
 * metadata fetches for ids an earlier overlapping poll already looked at.
 */
export async function fetchArrivals(
  fetchFn: FetchFn,
  token: string,
  account: string,
  sinceMs: number,
  seen: Set<string>,
): Promise<ArrivedEmail[]> {
  const auth = { authorization: `Bearer ${token}` };
  const q = `after:${Math.floor(sinceMs / 1000)} -in:sent -in:drafts`;
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const u = new URL(`${GMAIL}/messages`);
    u.searchParams.set("q", q);
    u.searchParams.set("maxResults", "100");
    if (pageToken) u.searchParams.set("pageToken", pageToken);
    const res = await fetchFn(u.toString(), { headers: auth });
    if (!res.ok) throw new Error(`messages.list for ${account} failed: HTTP ${res.status}`);
    const j = (await res.json()) as { messages?: { id: string }[]; nextPageToken?: string };
    for (const m of j.messages ?? []) ids.push(m.id);
    pageToken = j.nextPageToken;
  } while (pageToken && ids.length < MAX_MESSAGES_PER_POLL);

  const out: ArrivedEmail[] = [];
  for (const id of ids.slice(0, MAX_MESSAGES_PER_POLL)) {
    if (seen.has(id)) continue;
    const u = new URL(`${GMAIL}/messages/${encodeURIComponent(id)}`);
    u.searchParams.set("format", "metadata");
    u.searchParams.append("metadataHeaders", "From");
    u.searchParams.append("metadataHeaders", "Subject");
    const res = await fetchFn(u.toString(), { headers: auth });
    if (res.status === 404) continue; // deleted between list and get
    if (!res.ok) throw new Error(`messages.get for ${account} failed: HTTP ${res.status}`);
    const m = (await res.json()) as {
      id: string;
      threadId: string;
      internalDate?: string;
      payload?: { headers?: { name: string; value: string }[] };
    };
    out.push({
      account,
      id: m.id,
      threadId: m.threadId,
      from: header(m.payload?.headers, "from"),
      subject: header(m.payload?.headers, "subject"),
      receivedAt: Number(m.internalDate ?? 0),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The tick
// ---------------------------------------------------------------------------

export interface EmailWatcherDeps {
  fetchFn?: FetchFn;
  auth?: GmailAuth;
  log?: (m: string) => void;
  now?: () => number;
}

/**
 * Build the watcher. Returns the tick so the caller owns the clock (start.ts
 * puts it on an interval; tests call it directly). Ticks never overlap: a slow
 * Gmail round-trip makes the next tick a no-op rather than a second poller.
 */
export function createEmailWatcher(
  db: Database,
  sendInbound: SendInbound,
  cfg: EmailWatcherConfig,
  deps: EmailWatcherDeps = {},
): () => Promise<void> {
  const fetchFn = deps.fetchFn ?? fetch;
  const auth = deps.auth ?? new GmailAuth(fetchFn);
  const log = deps.log ?? (() => {});
  const now = deps.now ?? Date.now;
  const seen = new Map<string, Set<string>>();
  // Log an account's failure once per distinct message, not once per tick — a
  // revoked token would otherwise write a line every 45s forever.
  const lastError = new Map<string, string>();
  let running = false;

  return async () => {
    if (running) return;
    running = true;
    try {
      const open = openSubscriptions(db, "email");
      if (open.length === 0) return;
      for (const a of cfg.accounts) {
        const account = a.email.toLowerCase();
        const watches = open.filter((s) => watchCoversAccount(s.match, account));
        if (watches.length === 0) continue;
        const startedAt = now();
        try {
          const since = lookbackStart(getWatermark(db, account), watches);
          const token = await auth.token(a, startedAt);
          let seenIds = seen.get(account);
          if (!seenIds) {
            seenIds = new Set();
            seen.set(account, seenIds);
          }
          const arrivals = await fetchArrivals(fetchFn, token, account, since, seenIds);
          // Oldest first, so if two messages match one watch the lane hears
          // about the first one that arrived.
          arrivals.sort((x, y) => x.receivedAt - y.receivedAt);
          for (const e of arrivals) {
            for (const s of watches) {
              if (s.firedAt !== null || !emailMatches(s, e)) continue;
              const fired = await fireSubscriptionHit(db, sendInbound, s.id, e.id, arrivalSummary(e), now(), log);
              if (fired && !s.standing) s.firedAt = now();
            }
            seenIds.add(e.id);
          }
          // Bound memory: the overlap window never needs more than a poll's worth.
          if (seenIds.size > MAX_MESSAGES_PER_POLL * 4) seen.set(account, new Set(arrivals.map((e) => e.id)));
          setWatermark(db, account, startedAt);
          if (lastError.has(account)) {
            lastError.delete(account);
            log(`[broker] email watcher: ${account} recovered`);
          }
        } catch (e) {
          // Watermark NOT advanced: the next good poll re-covers this window.
          const msg = e instanceof Error ? e.message : String(e);
          if (lastError.get(account) !== msg) {
            lastError.set(account, msg);
            log(`[broker] email watcher: ${account} poll failed (watches fall back to their deadlines): ${msg}`);
          }
        }
      }
    } finally {
      running = false;
    }
  };
}
