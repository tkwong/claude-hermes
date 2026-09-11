/**
 * Pending guest access requests — the intake half of "someone the bot does not
 * know just messaged it".
 *
 * WHY THIS EXISTS
 * ---------------
 * Both gateways are fail-closed: a message from a user who is not in
 * `allowedUserIds` is dropped with nothing but a log line. That is correct as
 * security and terrible as onboarding — the operator has to notice the log,
 * and the ONLY reliable way to learn someone's numeric id is to read it out of
 * the update payload, because the Bot API cannot resolve `@username` -> id and
 * Discord will not hand you a snowflake from a display name. Onboarding one
 * outsider that way cost ~25 minutes of hand-editing on 2026-09-11.
 *
 * So we capture the identity AT THE DROP SITE, where the platform's own payload
 * is in hand, and park it here for `hermes access approve`.
 *
 * THE AUTHENTICITY INVARIANT (the whole point — do not weaken it)
 * ---------------------------------------------------------------
 * Every field in a record must come from the platform update payload. NOTHING
 * here may ever be populated from message *text* — not from a human pasting
 * "my id is 12345", not from a bot echoing one. Text is attacker-controlled;
 * `message.from.id` / `message.author.id` are not. A writer that accepted an id
 * from chat content would turn this store into a self-service allowlist.
 *
 * WHAT THIS IS NOT
 * ----------------
 * A record here grants NOTHING. It is an inbox entry. Access only happens when
 * an operator runs `hermes access approve`, which writes settings.json (see
 * src/settings-writer.ts) — and that writer always writes a `userLanes` entry
 * too, because src/user-lanes.ts treats an ABSENT entry as "allowed everywhere".
 */

import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { accessRequestsFile } from "./paths";

export type AccessRequestPlatform = "telegram" | "discord";

export interface AccessRequest {
  platform: AccessRequestPlatform;
  /**
   * Numeric id as a STRING, always. Telegram hands us a JS number and Discord a
   * 64-bit snowflake; keeping one string form here means the store never has to
   * care which, and the id can never be float-mangled on its way to disk (#81).
   */
  userId: string;
  /** `@handle` without the `@`. Absent when the platform has none set. */
  username?: string;
  /** Telegram `first_name`, Discord `global_name ?? username`. */
  displayName?: string;
  /** Where they messaged from — DM chat id, group chat id, or channel id. */
  chatId: string;
  chatTitle?: string;
  firstSeen: string;
  lastSeen: string;
  count: number;
}

/** The subset a drop site supplies; the store owns the timestamps and counter. */
export interface AccessRequestSighting {
  platform: AccessRequestPlatform;
  userId: string;
  username?: string;
  displayName?: string;
  chatId: string;
  chatTitle?: string;
}

export interface RecordedAccessRequest {
  entry: AccessRequest;
  /**
   * True only on the FIRST sighting of this platform+userId. The drop sites key
   * owner notification on this, so a stranger sending 200 messages produces one
   * DM, not 200 — this flag is the entire anti-amplification mechanism.
   */
  isNew: boolean;
}

/**
 * Hard cap on stored requests. A stranger flood must not be able to grow a file
 * the daemon rewrites on every dropped message; past the cap the oldest entries
 * BY `lastSeen` are evicted, so an active requester survives and a one-off
 * probe from three weeks ago does not.
 */
export const MAX_ACCESS_REQUESTS = 200;

/**
 * Serialise every mutation through one promise chain. Telegram and Discord run
 * as separate gateways in the SAME process, and a read-modify-write with awaits
 * in the middle is otherwise interleavable: two strangers arriving together
 * would each read the same base state and the second write would erase the
 * first. Cheap (a dropped message is rare) and removes the whole class.
 */
let writeQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(op: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(op, op);
  // Keep the chain alive on failure — a rejected link must not poison the next
  // caller, so park the rejection here and let `run` carry it to the caller.
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function sameRequester(entry: AccessRequest, platform: AccessRequestPlatform, userId: string): boolean {
  return entry.platform === platform && entry.userId === String(userId);
}

/** Drop anything that is not a well-formed record. A hand-edited or truncated
 * file must degrade to "no pending requests", never crash the gateway that is
 * merely trying to log a dropped message. */
function coerceEntry(raw: unknown): AccessRequest | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const platform = r.platform;
  if (platform !== "telegram" && platform !== "discord") return null;
  const userId = typeof r.userId === "string" ? r.userId.trim() : "";
  if (!userId) return null;
  const chatId = typeof r.chatId === "string" ? r.chatId.trim() : "";
  const firstSeen = typeof r.firstSeen === "string" ? r.firstSeen : new Date(0).toISOString();
  const lastSeen = typeof r.lastSeen === "string" ? r.lastSeen : firstSeen;
  const count = typeof r.count === "number" && Number.isFinite(r.count) && r.count > 0 ? Math.floor(r.count) : 1;
  const username = typeof r.username === "string" && r.username.trim() ? r.username.trim() : undefined;
  const displayName =
    typeof r.displayName === "string" && r.displayName.trim() ? r.displayName.trim() : undefined;
  const chatTitle = typeof r.chatTitle === "string" && r.chatTitle.trim() ? r.chatTitle.trim() : undefined;
  return {
    platform,
    userId,
    ...(username !== undefined ? { username } : {}),
    ...(displayName !== undefined ? { displayName } : {}),
    chatId,
    ...(chatTitle !== undefined ? { chatTitle } : {}),
    firstSeen,
    lastSeen,
    count,
  };
}

/**
 * Read the store. Missing file, unreadable file and malformed JSON all return
 * `[]`: this is an ops convenience, not a source of truth, and it must never be
 * the reason an inbound message path throws.
 */
export async function loadAccessRequests(cwd: string = process.cwd()): Promise<AccessRequest[]> {
  let text: string;
  try {
    text = await readFile(accessRequestsFile(cwd), "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    console.error(
      `[access] ${accessRequestsFile(cwd)} is not valid JSON — treating as empty (delete it to reset)`,
    );
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as { requests?: unknown })?.requests)
      ? (parsed as { requests: unknown[] }).requests
      : [];
  const out: AccessRequest[] = [];
  for (const raw of list) {
    const entry = coerceEntry(raw);
    if (entry) out.push(entry);
  }
  return out;
}

/**
 * Write the store atomically: temp file in the SAME directory, then rename. A
 * crash or a full disk mid-write would otherwise leave truncated JSON, and the
 * next boot would silently forget every pending request.
 */
async function saveAccessRequests(entries: AccessRequest[], cwd: string): Promise<void> {
  const path = accessRequestsFile(cwd);
  await mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.access-requests.${process.pid}.${Date.now()}.tmp`);
  await writeFile(tmp, `${JSON.stringify(entries, null, 2)}\n`, "utf8");
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

/**
 * Upsert a sighting, keyed by `platform + userId`.
 *
 * First sighting  -> create, `isNew: true`  (the caller notifies the owner).
 * Later sightings -> bump `lastSeen` + `count`, refresh the identity fields
 *                    (people rename themselves), `isNew: false` — NO re-notify.
 */
export async function recordAccessRequest(
  sighting: AccessRequestSighting,
  cwd: string = process.cwd(),
): Promise<RecordedAccessRequest> {
  return enqueue(async () => {
    const now = new Date().toISOString();
    const userId = String(sighting.userId);
    const entries = await loadAccessRequests(cwd);
    const existing = entries.find((e) => sameRequester(e, sighting.platform, userId));

    if (existing) {
      existing.lastSeen = now;
      existing.count += 1;
      // Refresh the mutable identity fields but never blank a known one: a
      // payload that happens to omit `username` must not erase the handle the
      // operator is about to read out of `hermes access list`.
      if (sighting.username) existing.username = sighting.username;
      if (sighting.displayName) existing.displayName = sighting.displayName;
      if (sighting.chatId) existing.chatId = String(sighting.chatId);
      if (sighting.chatTitle) existing.chatTitle = sighting.chatTitle;
      await saveAccessRequests(entries, cwd);
      return { entry: { ...existing }, isNew: false };
    }

    const entry: AccessRequest = {
      platform: sighting.platform,
      userId,
      ...(sighting.username ? { username: sighting.username } : {}),
      ...(sighting.displayName ? { displayName: sighting.displayName } : {}),
      chatId: String(sighting.chatId),
      ...(sighting.chatTitle ? { chatTitle: sighting.chatTitle } : {}),
      firstSeen: now,
      lastSeen: now,
      count: 1,
    };
    entries.push(entry);

    // Evict oldest-by-lastSeen down to the cap. Sorting newest-first and
    // truncating keeps the entry we just created even in the pathological case
    // where the store is already full of fresher-looking junk.
    if (entries.length > MAX_ACCESS_REQUESTS) {
      entries.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
      entries.length = MAX_ACCESS_REQUESTS;
    }

    await saveAccessRequests(entries, cwd);
    return { entry: { ...entry }, isNew: true };
  });
}

/** Look one up without mutating anything. */
export async function findAccessRequest(
  platform: AccessRequestPlatform,
  userId: string,
  cwd: string = process.cwd(),
): Promise<AccessRequest | null> {
  const entries = await loadAccessRequests(cwd);
  return entries.find((e) => sameRequester(e, platform, String(userId))) ?? null;
}

/**
 * Remove a pending request. Returns the removed entry, or null if it was not
 * there — callers distinguish "denied someone real" from "nothing to deny".
 *
 * Removing is NOT a block: the requester is simply forgotten, so a later
 * message from them creates a fresh entry and re-notifies the owner. That is
 * deliberate (a denial is not a permanent ban, and this store is not an ACL),
 * but it does mean `deny` is not a way to silence a persistent spammer —
 * platform-level blocking is.
 */
export async function removeAccessRequest(
  platform: AccessRequestPlatform,
  userId: string,
  cwd: string = process.cwd(),
): Promise<AccessRequest | null> {
  return enqueue(async () => {
    const entries = await loadAccessRequests(cwd);
    const idx = entries.findIndex((e) => sameRequester(e, platform, String(userId)));
    if (idx === -1) return null;
    const [removed] = entries.splice(idx, 1);
    await saveAccessRequests(entries, cwd);
    return removed;
  });
}

/** Pending requests, newest activity first — the order `hermes access list` prints. */
export async function listAccessRequests(cwd: string = process.cwd()): Promise<AccessRequest[]> {
  const entries = await loadAccessRequests(cwd);
  return entries.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen));
}

/** Human label for logs and the owner notification: `@handle (Display Name)`. */
export function describeRequester(entry: Pick<AccessRequest, "username" | "displayName">): string {
  const handle = entry.username ? `@${entry.username}` : null;
  if (handle && entry.displayName && entry.displayName !== entry.username) {
    return `${handle} (${entry.displayName})`;
  }
  return handle ?? entry.displayName ?? "(no username or display name)";
}

/**
 * The one-and-only owner notification, phrased identically on both platforms.
 *
 * It carries the numeric id, the @username and the display name because those
 * three together are what the operator cannot otherwise obtain: the Bot API
 * will not resolve a handle to an id, so without this message the id has to be
 * dug out of a log. The exact approve command is spelled out — including the
 * mandatory `--lane` — so approving is a copy-paste, not a recall exercise.
 *
 * `--lane` is left as a placeholder on purpose: only the operator knows which
 * project this person should reach, and a default here would be the unscoped
 * hole wearing a different hat.
 */
export function buildOwnerNotification(entry: AccessRequest): string {
  const lines = [
    `🔑 Access request (${entry.platform}) — nothing has been granted.`,
    "",
    `id           : ${entry.userId}`,
    `username     : ${entry.username ? `@${entry.username}` : "(none set)"}`,
    `display name : ${entry.displayName ?? "(none)"}`,
    `chat         : ${entry.chatId}${entry.chatTitle ? ` (${entry.chatTitle})` : ""}`,
    "",
    "Approve on the daemon host:",
    `  hermes access approve ${entry.userId} --platform ${entry.platform} --lane /abs/path/to/project`,
    "",
    "--lane is required (repeat it for more than one) — an approval without it would",
    "grant this person every mapped lane on the machine.",
    `Ignore instead:  hermes access deny ${entry.userId} --platform ${entry.platform}`,
  ];
  return lines.join("\n");
}
