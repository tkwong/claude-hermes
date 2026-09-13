/**
 * Backfill: replay the broker's inbox.db (inbox + message_log) into the
 * per-lane state.db `messages` table that recall_memory actually searches.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { applyMigrations, closeDb, type Database, openDb } from "./index";
import {
  backfillInto,
  collectBackfillRows,
  cwdBySessionKey,
  candidateWorkspaceDirs,
  planBackfill,
  scopeForSessionKey,
} from "./backfill-messages";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceKey } from "../router/session-key";
import { search } from "./repos/messages";

const INBOX_SCHEMA = `
CREATE TABLE inbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_key TEXT NOT NULL, discord_msg_id TEXT NOT NULL UNIQUE,
  chat_id TEXT NOT NULL, thread_id TEXT, content TEXT NOT NULL,
  meta_json TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL, delivered_at INTEGER, answered_at INTEGER);
CREATE TABLE message_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, chat_id TEXT NOT NULL,
  session_key TEXT NOT NULL, direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  content TEXT NOT NULL, ts INTEGER NOT NULL);
`;

let inboxDb: Database;
let stateDb: Database;

const HERMES = "/Users/x/Projects/claude-hermes";
const INFRA = "/Users/x/Projects/infra";

beforeEach(async () => {
  inboxDb = openDb({ path: ":memory:" });
  inboxDb.exec(INBOX_SCHEMA);
  stateDb = openDb({ path: ":memory:" });
  await applyMigrations(stateDb);
});

afterEach(() => {
  closeDb(inboxDb);
  closeDb(stateDb);
});

function addInbox(o: {
  key: string;
  msgId: string;
  chatId: string;
  content: string;
  cwd?: string;
  ts?: number;
}) {
  inboxDb.run(
    `INSERT INTO inbox (session_key, discord_msg_id, chat_id, thread_id, content, meta_json, state, created_at)
     VALUES (?,?,?,NULL,?,?,'answered',?)`,
    [
      o.key,
      o.msgId,
      o.chatId,
      o.content,
      JSON.stringify({ chat_id: o.chatId, source: "discord", ...(o.cwd ? { cwd: o.cwd } : {}) }),
      o.ts ?? 1_700_000_000_000,
    ]
  );
}

function addLog(o: {
  key: string;
  chatId: string;
  direction: "in" | "out";
  content: string;
  ts?: number;
}) {
  inboxDb.run(
    `INSERT INTO message_log (source, chat_id, session_key, direction, content, ts) VALUES ('discord',?,?,?,?,?)`,
    [o.chatId, o.key, o.direction, o.content, o.ts ?? 1_700_000_000_000]
  );
}

describe("scopeForSessionKey", () => {
  test("maps every live session-key prefix to its router scope", () => {
    expect(scopeForSessionKey("workspace:b80ec3c80947")).toBe("workspace");
    expect(scopeForSessionKey("thread:discord:123")).toBe("per-thread");
    expect(scopeForSessionKey("dm:discord:99")).toBe("dm");
    expect(scopeForSessionKey("user:discord:99")).toBe("per-user");
    expect(scopeForSessionKey("channel-user:discord:g:c:99")).toBe("per-channel-user");
    expect(scopeForSessionKey("shared:discord:g:c")).toBe("shared");
  });

  test("falls back to workspace for an unrecognised key", () => {
    expect(scopeForSessionKey("something-else")).toBe("workspace");
  });
});

describe("cwdBySessionKey", () => {
  test("reads the authoritative cwd out of inbox meta_json", () => {
    addInbox({ key: "thread:discord:1", msgId: "m1", chatId: "1", content: "hi", cwd: INFRA });
    expect(cwdBySessionKey(inboxDb, []).get("thread:discord:1")).toBe(INFRA);
  });

  test("reverse-hashes a workspace: key against the known project dirs", () => {
    // No inbox row at all — the only signal is the key itself.
    addLog({ key: "workspace:b80ec3c80947", chatId: "c", direction: "out", content: "x" });
    const map = cwdBySessionKey(inboxDb, [HERMES, INFRA]);
    // workspaceKey(HERMES) is what the router would have minted.
    const { workspaceKey } = require("../router/session-key");
    expect(map.get(workspaceKey(HERMES))).toBe(HERMES);
  });

  test("prefers inbox meta_json over the reverse-hash guess", () => {
    const { workspaceKey } = require("../router/session-key");
    addInbox({ key: workspaceKey(HERMES), msgId: "m1", chatId: "1", content: "hi", cwd: INFRA });
    expect(cwdBySessionKey(inboxDb, [HERMES, INFRA]).get(workspaceKey(HERMES))).toBe(INFRA);
  });

  test("leaves an unmappable key out of the map entirely", () => {
    addLog({ key: "thread:discord:999", chatId: "999", direction: "out", content: "x" });
    expect(cwdBySessionKey(inboxDb, [HERMES]).has("thread:discord:999")).toBe(false);
  });
});

describe("collectBackfillRows", () => {
  test("takes the user side from inbox and the assistant side from message_log", () => {
    addInbox({ key: "thread:discord:1", msgId: "m1", chatId: "1", content: "點解死咗", cwd: INFRA });
    addLog({ key: "thread:discord:1", chatId: "1", direction: "out", content: "因為 orphan lane" });
    const { rows } = collectBackfillRows(inboxDb, cwdBySessionKey(inboxDb, []));
    expect(rows.map((r) => r.role).sort()).toEqual(["assistant", "user"]);
    expect(rows.every((r) => r.cwd === INFRA)).toBe(true);
  });

  test("maps message_log direction 'in' to a user turn", () => {
    addInbox({ key: "k", msgId: "m1", chatId: "1", content: "seed", cwd: INFRA });
    addLog({ key: "k", chatId: "1", direction: "in", content: "telegram inbound" });
    const { rows } = collectBackfillRows(inboxDb, cwdBySessionKey(inboxDb, []));
    const hit = rows.find((r) => r.content === "telegram inbound");
    expect(hit?.role).toBe("user");
  });

  test("reports unresolved rows instead of dumping them into a default cwd", () => {
    addLog({ key: "thread:discord:404", chatId: "404", direction: "out", content: "orphaned" });
    const { rows, unresolved } = collectBackfillRows(inboxDb, cwdBySessionKey(inboxDb, []));
    expect(rows.length).toBe(0);
    expect(unresolved.get("thread:discord:404")).toBe(1);
  });

  test("prefers the undecorated text over the [Discord from ...] wrapper", () => {
    inboxDb.run(
      `INSERT INTO inbox (session_key, discord_msg_id, chat_id, thread_id, content, meta_json, state, created_at)
       VALUES (?,?,?,NULL,?,?,'answered',?)`,
      [
        "k",
        "m1",
        "1",
        "[Discord from Benjamin] Message: deploy 咗未",
        JSON.stringify({ chat_id: "1", source: "discord", cwd: INFRA, raw: "deploy 咗未" }),
        1,
      ]
    );
    const { rows } = collectBackfillRows(inboxDb, cwdBySessionKey(inboxDb, []));
    expect(rows[0].content).toBe("deploy 咗未");
  });

  test("stamps a distinct origin id per source table", () => {
    addInbox({ key: "k", msgId: "m1", chatId: "1", content: "a", cwd: INFRA });
    addLog({ key: "k", chatId: "1", direction: "out", content: "b" });
    const { rows } = collectBackfillRows(inboxDb, cwdBySessionKey(inboxDb, []));
    expect(new Set(rows.map((r) => `${r.origin}:${r.originId}`)).size).toBe(2);
  });

  test("converts epoch-ms to the ISO format the messages table stores", () => {
    addInbox({ key: "k", msgId: "m1", chatId: "1", content: "a", cwd: INFRA, ts: 1_700_000_000_000 });
    const { rows } = collectBackfillRows(inboxDb, cwdBySessionKey(inboxDb, []));
    expect(rows[0].ts).toBe(new Date(1_700_000_000_000).toISOString());
  });
});

describe("backfillInto", () => {
  function rowsFor(cwd = INFRA) {
    addInbox({
      key: "thread:discord:1",
      msgId: "m1",
      chatId: "1",
      content: "點解 reap 咗一隻 orphan lane",
      cwd,
    });
    addLog({ key: "thread:discord:1", chatId: "1", direction: "out", content: "因為 kill-session 殺唔死" });
    return collectBackfillRows(inboxDb, cwdBySessionKey(inboxDb, [])).rows;
  }

  test("inserts the rows and makes them searchable", () => {
    const stats = backfillInto(stateDb, rowsFor());
    expect(stats.inserted).toBe(2);
    expect(search(stateDb, "orphan").length).toBe(1);
    expect(search(stateDb, "殺唔死").length).toBe(1);
  });

  test("creates one sessions row per session key", () => {
    backfillInto(stateDb, rowsFor());
    const n = stateDb.query("SELECT COUNT(*) c FROM sessions").get() as { c: number };
    expect(n.c).toBe(1);
  });

  test("is idempotent — a second run inserts nothing", () => {
    const rows = rowsFor();
    backfillInto(stateDb, rows);
    const second = backfillInto(stateDb, rows);
    expect(second.inserted).toBe(0);
    expect(second.skipped).toBe(2);
    const n = stateDb.query("SELECT COUNT(*) c FROM messages").get() as { c: number };
    expect(n.c).toBe(2);
  });

  test("the unique origin index is enforced at the DB level", () => {
    const rows = rowsFor();
    backfillInto(stateDb, rows);
    const dup = () =>
      stateDb.run(
        `INSERT INTO messages (session_id, ts, role, content, importance, origin, origin_id)
         SELECT session_id, ts, role, content, importance, origin, origin_id FROM messages LIMIT 1`
      );
    expect(dup).toThrow();
  });

  test("live-path rows (no origin) are not blocked by the origin index", () => {
    const sid = stateDb.query("SELECT id FROM sessions LIMIT 1").get() as { id: number } | null;
    backfillInto(stateDb, rowsFor());
    const s = stateDb.query("SELECT id FROM sessions LIMIT 1").get() as { id: number };
    stateDb.run(`INSERT INTO messages (session_id, ts, role, content, importance) VALUES (?,?,?,?,?)`, [
      s.id,
      new Date().toISOString(),
      "user",
      "live one",
      5,
    ]);
    stateDb.run(`INSERT INTO messages (session_id, ts, role, content, importance) VALUES (?,?,?,?,?)`, [
      s.id,
      new Date().toISOString(),
      "user",
      "live two",
      5,
    ]);
    const n = stateDb.query("SELECT COUNT(*) c FROM messages WHERE origin IS NULL").get() as { c: number };
    expect(n.c).toBe(2);
    expect(sid).toBeNull();
  });
});

describe("planBackfill", () => {
  test("splits rows into one batch per lane cwd", () => {
    addInbox({ key: "thread:discord:1", msgId: "a", chatId: "c1", content: "hermes 嘢", cwd: HERMES });
    addInbox({ key: "thread:discord:2", msgId: "b", chatId: "c2", content: "infra 嘢", cwd: INFRA });

    const plan = planBackfill(inboxDb, []);

    expect([...plan.groups.keys()].sort()).toEqual([HERMES, INFRA].sort());
    expect(plan.groups.get(HERMES)?.map((r) => r.content)).toEqual(["hermes 嘢"]);
    expect(plan.total).toBe(2);
  });

  test("keeps each lane's batch in chronological order", () => {
    addInbox({
      key: "thread:discord:1",
      msgId: "late",
      chatId: "c1",
      content: "second",
      cwd: HERMES,
      ts: 2_000,
    });
    addLog({ key: "thread:discord:1", chatId: "c1", direction: "out", content: "first", ts: 1_000 });

    const plan = planBackfill(inboxDb, []);

    expect(plan.groups.get(HERMES)?.map((r) => r.content)).toEqual(["first", "second"]);
  });

  test("counts rows it cannot place instead of dropping them silently", () => {
    addLog({ key: "thread:discord:ghost", chatId: "c9", direction: "out", content: "orphan" });

    const plan = planBackfill(inboxDb, []);

    expect(plan.groups.size).toBe(0);
    expect(plan.unresolved.get("thread:discord:ghost")).toBe(1);
    expect(plan.total).toBe(0);
  });

  test("recovers a workspace lane from the configured directories alone", () => {
    // No inbox row carries a cwd for this key, but workspace:<hash> is a pure
    // function of the path, so a configured dir is enough to place it.
    addLog({ key: workspaceKey(INFRA), chatId: "c3", direction: "out", content: "hi", ts: 1 });

    const plan = planBackfill(inboxDb, [INFRA]);

    expect(plan.groups.get(INFRA)?.map((r) => r.content)).toEqual(["hi"]);
  });
});

describe("candidateWorkspaceDirs", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function projectTree(...names: string[]): string {
    const root = mkdtempSync(join(tmpdir(), "hermes-cands-"));
    dirs.push(root);
    for (const n of names) mkdirSync(join(root, n), { recursive: true });
    return root;
  }

  test("adds the configured dir's siblings, because a hash match is proof", () => {
    // Only one channel is mapped, but a workspace:<hash> key from any sibling
    // can be placed exactly by re-hashing it — no guessing involved.
    const root = projectTree("infra", "finance");
    const found = candidateWorkspaceDirs([join(root, "infra")]);
    expect(found).toContain(join(root, "finance"));
  });

  test("keeps the configured dirs themselves", () => {
    const root = projectTree("infra");
    expect(candidateWorkspaceDirs([join(root, "infra")])).toContain(join(root, "infra"));
  });

  test("returns no duplicates when two configured dirs share a parent", () => {
    const root = projectTree("infra", "kol");
    const found = candidateWorkspaceDirs([join(root, "infra"), join(root, "kol")]);
    expect(found.length).toBe(new Set(found).size);
  });

  test("ignores files sitting next to the project dirs", () => {
    const root = projectTree("infra");
    writeFileSync(join(root, "notes.md"), "x");
    expect(candidateWorkspaceDirs([join(root, "infra")])).not.toContain(join(root, "notes.md"));
  });

  test("survives a configured dir whose parent is unreadable", () => {
    const root = projectTree("infra");
    const gone = join(root, "does-not-exist", "lane");
    expect(candidateWorkspaceDirs([join(root, "infra"), gone])).toContain(gone);
  });
});
