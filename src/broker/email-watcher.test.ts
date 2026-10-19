/**
 * Email watcher — the matcher that turns an open `watch_task` email watch into
 * a wake the moment the mail lands, instead of only at its deadline.
 *
 * Gmail is faked at the fetch boundary, so these pin the real request shapes
 * (q=after:<epoch>, metadata headers) as well as the decisions: poll only while
 * a watch is open, never fire on mail older than the watch, never advance the
 * watermark past a failed poll, and never wake a lane twice for one message.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEmailWatcher } from "../config";
import {
  type ArrivedEmail,
  type EmailWatchAccount,
  GmailAuth,
  OVERLAP_MS,
  arrivalSummary,
  createEmailWatcher,
  emailMatches,
  getWatermark,
  lookbackStart,
  setWatermark,
} from "./email-watcher";
import { type InboxMeta, openInbox } from "./inbox";
import { type SubscriptionRow, createSubscription, openSubscriptions } from "./subscriptions";

const MIN = 60_000;
const NOW = 1_790_000_000_000;

function row(over: Partial<SubscriptionRow> = {}): SubscriptionRow {
  return {
    id: 1,
    sessionKey: "lane-A",
    chatId: "chat-1",
    source: "discord",
    cwd: "/tmp/husky",
    kind: "email",
    match: { from: "corpsec@vodich.sg" },
    prompt: "AGM papers landed",
    note: null,
    createdAt: NOW - 60 * MIN,
    deadlineAt: NOW + 72 * 60 * MIN,
    firedAt: null,
    standing: false,
    ...over,
  };
}

function mail(over: Partial<ArrivedEmail> = {}): ArrivedEmail {
  return {
    account: "benjamin@huskydata.com",
    id: "m1",
    threadId: "t1",
    from: "Corp Sec <CorpSec@Vodich.SG>",
    subject: "AGM papers",
    receivedAt: NOW - 5 * MIN,
    ...over,
  };
}

describe("emailMatches", () => {
  test("from is a case-insensitive substring of the From header", () => {
    expect(emailMatches(row(), mail())).toBe(true);
    expect(emailMatches(row(), mail({ from: "someone@else.com" }))).toBe(false);
  });

  test("every present field must match", () => {
    const s = row({ match: { from: "vodich", subject: "agm", threadId: "t1" } });
    expect(emailMatches(s, mail())).toBe(true);
    expect(emailMatches(s, mail({ subject: "Invoice" }))).toBe(false);
    expect(emailMatches(s, mail({ threadId: "t2" }))).toBe(false);
  });

  test("account narrows to one mailbox; omitted means any", () => {
    expect(emailMatches(row({ match: { from: "vodich", account: "tszkan.wong@gmail.com" } }), mail())).toBe(
      false
    );
    expect(emailMatches(row({ match: { from: "vodich", account: "benjamin@huskydata.com" } }), mail())).toBe(
      true
    );
  });

  test("mail that predates the watch never fires it — the lane was replying to it", () => {
    const s = row({ createdAt: NOW });
    expect(emailMatches(s, mail({ receivedAt: NOW - OVERLAP_MS - 1 }))).toBe(false);
    // inside the overlap is fine: clock skew must not lose a real arrival
    expect(emailMatches(s, mail({ receivedAt: NOW - OVERLAP_MS + 1 }))).toBe(true);
  });

  test("a row with no real predicate (hand-edited / unparseable JSON) matches nothing", () => {
    expect(emailMatches(row({ match: {} }), mail())).toBe(false);
    expect(emailMatches(row({ match: { account: "benjamin@huskydata.com" } }), mail())).toBe(false);
  });

  test("summary names sender, subject, mailbox and thread", () => {
    expect(arrivalSummary(mail())).toContain("Corp Sec <CorpSec@Vodich.SG>");
    expect(arrivalSummary(mail())).toContain("AGM papers");
    expect(arrivalSummary(mail())).toContain("thread t1");
  });
});

describe("lookbackStart", () => {
  test("no watermark: from the oldest relevant watch, minus overlap", () => {
    expect(lookbackStart(null, [row({ createdAt: NOW }), row({ createdAt: NOW - 10 * MIN })])).toBe(
      NOW - 10 * MIN - OVERLAP_MS
    );
  });

  test("a watermark newer than the watches wins — downtime is re-covered, history is not", () => {
    expect(lookbackStart(NOW - MIN, [row({ createdAt: NOW - 600 * MIN })])).toBe(NOW - MIN - OVERLAP_MS);
  });

  test("a stale watermark never reaches back before the watch existed", () => {
    expect(lookbackStart(NOW - 900 * MIN, [row({ createdAt: NOW - 10 * MIN })])).toBe(
      NOW - 10 * MIN - OVERLAP_MS
    );
  });
});

// ---------------------------------------------------------------------------
// The tick, against a fake Gmail
// ---------------------------------------------------------------------------

interface FakeMsg {
  id: string;
  threadId: string;
  from: string;
  subject: string;
  receivedAt: number;
}

function fakeGmail(mailbox: FakeMsg[], opts: { failList?: () => boolean } = {}) {
  const calls: string[] = [];
  const fetchFn = async (url: string, _init?: RequestInit): Promise<Response> => {
    calls.push(url);
    if (url.startsWith("https://oauth2.googleapis.com/token")) {
      return Response.json({ access_token: "tok", expires_in: 3600 });
    }
    const u = new URL(url);
    if (u.pathname.endsWith("/messages")) {
      if (opts.failList?.()) return new Response("boom", { status: 503 });
      const after = Number(/after:(\d+)/.exec(u.searchParams.get("q") ?? "")?.[1] ?? 0) * 1000;
      const hits = mailbox.filter((m) => m.receivedAt > after).sort((a, b) => b.receivedAt - a.receivedAt);
      return Response.json({ messages: hits.map((m) => ({ id: m.id, threadId: m.threadId })) });
    }
    const id = decodeURIComponent(u.pathname.split("/").pop() ?? "");
    const m = mailbox.find((x) => x.id === id);
    if (!m) return new Response("gone", { status: 404 });
    return Response.json({
      id: m.id,
      threadId: m.threadId,
      internalDate: String(m.receivedAt),
      payload: {
        headers: [
          { name: "From", value: m.from },
          { name: "Subject", value: m.subject },
        ],
      },
    });
  };
  return { fetchFn, calls };
}

const ACCOUNT: EmailWatchAccount = { email: "benjamin@huskydata.com", oauthCredentialsFile: "/dev/null" };

describe("createEmailWatcher", () => {
  let dir: string;
  let db: Database;
  let sent: { sk: string; content: string; meta: InboxMeta }[];
  const send = async (sk: string, content: string, meta: InboxMeta) => {
    sent.push({ sk, content, meta });
    return { seq: sent.length, inserted: true };
  };
  let clock: number;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "email-watcher-"));
    db = openInbox(join(dir, "inbox.db"));
    sent = [];
    clock = NOW;
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function watch(match: Record<string, string>, createdAt = NOW - 30 * MIN) {
    return createSubscription(
      db,
      {
        sessionKey: "lane-A",
        chatId: "chat-1",
        source: "discord",
        cwd: "/tmp/husky",
        kind: "email",
        match,
        prompt: "AGM papers landed — answer the questions",
        deadlineAt: NOW + 72 * 60 * MIN,
      },
      createdAt
    );
  }

  function watcher(fetchFn: (u: string, i?: RequestInit) => Promise<Response>, log: string[] = []) {
    const auth = new GmailAuth(fetchFn, () =>
      JSON.stringify({ client_id: "c", client_secret: "s", refresh_token: "r" })
    );
    return createEmailWatcher(
      db,
      send,
      { accounts: [ACCOUNT], intervalMs: 45_000 },
      {
        fetchFn,
        auth,
        log: (m) => log.push(m),
        now: () => clock,
      }
    );
  }

  test("no open watch ⇒ zero API calls", async () => {
    const g = fakeGmail([]);
    await watcher(g.fetchFn)();
    expect(g.calls).toEqual([]);
  });

  test("a matching arrival wakes the lane once, with a deterministic id, and spends the watch", async () => {
    const w = watch({ from: "vodich.sg" });
    const g = fakeGmail([
      {
        id: "gm1",
        threadId: "th1",
        from: "CorpSec@Vodich.SG",
        subject: "AGM papers",
        receivedAt: NOW - 2 * MIN,
      },
      { id: "gm0", threadId: "th0", from: "spam@x.com", subject: "hi", receivedAt: NOW - 3 * MIN },
    ]);
    const tick = watcher(g.fetchFn);
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].sk).toBe("lane-A");
    expect(sent[0].meta.message_id).toBe(`watch:${w.id}:gm1`);
    expect(sent[0].content).toContain(`[Watch #${w.id} fired`);
    expect(sent[0].content).toContain("AGM papers");
    expect(openSubscriptions(db, "email")).toHaveLength(0);
    // a second tick over the same mail is a no-op (and makes no calls: no open watch)
    await tick();
    expect(sent).toHaveLength(1);
  });

  test("a standing watch wakes the lane on every new matching mail and stays armed", async () => {
    const w = createSubscription(
      db,
      {
        sessionKey: "lane-A",
        chatId: "chat-1",
        source: "discord",
        cwd: "/tmp/sg",
        kind: "email",
        match: { from: "vodich.com.sg" },
        prompt: "Vodich wrote — act on it",
        deadlineAt: NOW + 72 * 60 * MIN,
        standing: true,
      },
      NOW - 30 * MIN
    );
    const mailbox: FakeMsg[] = [
      {
        id: "v1",
        threadId: "t",
        from: "jeanne_tan@vodich.com.sg",
        subject: "Accounts",
        receivedAt: NOW - 2 * MIN,
      },
    ];
    const g = fakeGmail(mailbox);
    const tick = watcher(g.fetchFn);
    await tick();
    clock = NOW + 10 * MIN;
    mailbox.push({
      id: "v2",
      threadId: "t",
      from: "vida@vodich.com.sg",
      subject: "Tax",
      receivedAt: NOW + 5 * MIN,
    });
    await tick();
    expect(sent.map((x) => x.meta.message_id)).toEqual([`watch:${w.id}:v1`, `watch:${w.id}:v2`]);
    expect(sent[1].content).toContain("still armed");
    expect(openSubscriptions(db, "email").map((s) => s.id)).toEqual([w.id]);
  });

  test("the list query asks Gmail for mail after the watch, excluding own sent mail and drafts", async () => {
    watch({ from: "vodich.sg" }, NOW - 30 * MIN);
    const g = fakeGmail([]);
    await watcher(g.fetchFn)();
    const list = g.calls.find((u) => new URL(u).pathname.endsWith("/messages"));
    expect(list).toBeDefined();
    const q = new URL(list as string).searchParams.get("q");
    expect(q).toBe(`after:${Math.floor((NOW - 30 * MIN - OVERLAP_MS) / 1000)} -in:sent -in:drafts`);
  });

  test("mail older than the watch does not fire it", async () => {
    watch({ from: "vodich.sg" }, NOW - 10 * MIN);
    const g = fakeGmail([
      {
        id: "old",
        threadId: "t",
        from: "corpsec@vodich.sg",
        subject: "x",
        receivedAt: NOW - 10 * MIN - OVERLAP_MS - MIN,
      },
    ]);
    await watcher(g.fetchFn)();
    expect(sent).toHaveLength(0);
  });

  test("a failed poll keeps the watermark, logs once, and the next good poll catches up", async () => {
    watch({ from: "vodich.sg" });
    let failing = true;
    const mailbox: FakeMsg[] = [];
    const g = fakeGmail(mailbox, { failList: () => failing });
    const log: string[] = [];
    const tick = watcher(g.fetchFn, log);
    await tick();
    clock += MIN;
    await tick();
    expect(getWatermark(db, "benjamin@huskydata.com")).toBeNull();
    expect(log.filter((l) => l.includes("poll failed"))).toHaveLength(1);
    // the mail lands while the watcher is broken
    mailbox.push({
      id: "late",
      threadId: "t",
      from: "corpsec@vodich.sg",
      subject: "AGM",
      receivedAt: clock - 30_000,
    });
    failing = false;
    clock += MIN;
    await tick();
    expect(sent).toHaveLength(1);
    expect(sent[0].meta.message_id).toContain(":late");
    expect(log.some((l) => l.includes("recovered"))).toBe(true);
  });

  test("a successful poll advances the watermark to when it started", async () => {
    watch({ from: "nobody@nowhere.com" });
    await watcher(fakeGmail([]).fetchFn)();
    expect(getWatermark(db, "benjamin@huskydata.com")).toBe(NOW);
  });

  test("a watch scoped to another mailbox does not poll this one", async () => {
    watch({ from: "vodich.sg", account: "tszkan.wong@gmail.com" });
    const g = fakeGmail([]);
    await watcher(g.fetchFn)();
    expect(g.calls).toEqual([]);
  });

  test("one arrival can satisfy two lanes' watches; each wakes once", async () => {
    watch({ from: "vodich.sg" });
    createSubscription(
      db,
      {
        sessionKey: "lane-B",
        chatId: "chat-2",
        source: "discord",
        cwd: "/tmp/other",
        kind: "email",
        match: { subject: "agm" },
        prompt: "B too",
        deadlineAt: NOW + 72 * 60 * MIN,
      },
      NOW - 30 * MIN
    );
    const g = fakeGmail([
      { id: "gm1", threadId: "t", from: "corpsec@vodich.sg", subject: "AGM", receivedAt: NOW - MIN },
    ]);
    await watcher(g.fetchFn)();
    expect(sent.map((s) => s.sk).sort()).toEqual(["lane-A", "lane-B"]);
  });

  test("watermark state round-trips", () => {
    expect(getWatermark(db, "a@b.c")).toBeNull();
    setWatermark(db, "a@b.c", 5);
    setWatermark(db, "a@b.c", 7);
    expect(getWatermark(db, "a@b.c")).toBe(7);
  });
});

describe("GmailAuth", () => {
  test("service account: signs an RS256 JWT impersonating the mailbox, readonly scope, caches the token", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const keyJson = JSON.stringify({
      client_email: "agent@proj.iam.gserviceaccount.com",
      private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      token_uri: "https://oauth2.googleapis.com/token",
    });
    const bodies: string[] = [];
    const auth = new GmailAuth(
      async (_u, init) => {
        bodies.push(String(init?.body));
        return Response.json({ access_token: "sa-tok", expires_in: 3600 });
      },
      () => keyJson
    );
    const a: EmailWatchAccount = { email: "benjamin@huskydata.com", serviceAccountKeyFile: "/k.json" };
    expect(await auth.token(a, NOW)).toBe("sa-tok");
    expect(await auth.token(a, NOW + 10 * MIN)).toBe("sa-tok");
    expect(bodies).toHaveLength(1);
    const params = new URLSearchParams(bodies[0]);
    expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [, claims] = (params.get("assertion") as string).split(".");
    const c = JSON.parse(Buffer.from(claims, "base64url").toString());
    expect(c.sub).toBe("benjamin@huskydata.com");
    expect(c.iss).toBe("agent@proj.iam.gserviceaccount.com");
    expect(c.scope).toBe("https://www.googleapis.com/auth/gmail.readonly");
  });

  test("a token error surfaces status + Google's code, never the request body", async () => {
    const auth = new GmailAuth(
      async () =>
        Response.json({ error: "invalid_grant", error_description: "client abc123 bad" }, { status: 400 }),
      () => JSON.stringify({ client_id: "c", client_secret: "SECRET", refresh_token: "r" })
    );
    const err = await auth
      .token({ email: "tszkan.wong@gmail.com", oauthCredentialsFile: "/c.json" }, NOW)
      .catch((e: Error) => e.message);
    expect(err).toBe("token exchange for tszkan.wong@gmail.com failed: HTTP 400 invalid_grant");
  });
});

describe("parseEmailWatcher", () => {
  test("absent or empty ⇒ off", () => {
    expect(parseEmailWatcher(undefined)).toBeUndefined();
    expect(parseEmailWatcher({ accounts: [] })).toBeUndefined();
  });

  test("keeps valid accounts, drops malformed ones, lowercases the email", () => {
    const c = parseEmailWatcher({
      accounts: [
        { email: "Benjamin@HuskyData.com", serviceAccountKeyFile: "/k.json" },
        { email: "tszkan.wong@gmail.com", oauthCredentialsFile: "/c.json" },
        { email: "no-at-sign", serviceAccountKeyFile: "/k.json" },
        { email: "x@y.z" },
      ],
    });
    expect(c?.accounts).toEqual([
      { email: "benjamin@huskydata.com", serviceAccountKeyFile: "/k.json" },
      { email: "tszkan.wong@gmail.com", oauthCredentialsFile: "/c.json" },
    ]);
  });

  test("interval: default 45s, floor 15s against a seconds-for-ms typo", () => {
    const acc = [{ email: "a@b.c", serviceAccountKeyFile: "/k" }];
    expect(parseEmailWatcher({ accounts: acc })?.intervalMs).toBe(45_000);
    expect(parseEmailWatcher({ accounts: acc, intervalMs: 45 })?.intervalMs).toBe(45_000);
    expect(parseEmailWatcher({ accounts: acc, intervalMs: 60_000 })?.intervalMs).toBe(60_000);
  });
});

describe("emailMatches — regex fields", () => {
  test("from_regex is a case-insensitive test against the raw From header", () => {
    expect(
      emailMatches(
        row({ match: { fromRegex: "@vodich\\.com\\.sg" } }),
        mail({ from: "Jeanne <JEANNE_TAN@VODICH.COM.SG>" })
      )
    ).toBe(true);
    expect(
      emailMatches(row({ match: { fromRegex: "@vodich\\.com\\.sg" } }), mail({ from: "x@vodich.sg" }))
    ).toBe(false);
  });

  test("subject_regex combines with the other fields (all must match)", () => {
    const m = { from: "vodich", subjectRegex: "tax|accounts" };
    expect(emailMatches(row({ match: m }), mail({ from: "a@vodich.sg", subject: "Tax YA2027" }))).toBe(true);
    expect(emailMatches(row({ match: m }), mail({ from: "a@vodich.sg", subject: "AGM papers" }))).toBe(false);
  });

  test("a corrupt stored regex matches nothing rather than throwing", () => {
    expect(emailMatches(row({ match: { fromRegex: "(" } }), mail())).toBe(false);
  });
});
