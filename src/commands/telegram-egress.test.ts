import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reloadSettings, resetSettingsCacheForTest } from "../config";
import { workspaceKey } from "../router/session-key";
import {
  assertTelegramEgressAllowed,
  brokerTelegramProgress,
  brokerTelegramReply,
  chunkTelegramText,
  clearTelegramStatus,
  resolveEgressBot,
  resolveGroupCwd,
  telegramFeedTransport,
  TELEGRAM_MAX_LEN,
} from "./telegram-egress";

// The broker→Telegram egress mirrors the Discord one (assertBrokerEgressAllowed):
// a lane is an interactive Claude session fed untrusted content, so an ungated
// egress is an exfiltration primitive. The gate is groupDirectories keys ∪
// allowedUserIds-as-DM-ids, then per-session ownership
// (workspaceKey(resolveGroupCwd(chatId)) === sessionKey).

describe("scoped legacy egress", () => {
  const cwd = tmpdir();
  const config = {
    token: "fake-main",
    allowedUserIds: [103],
    groupDirectories: {},
    legacyBots: [
      {
        token: "fake-scoped",
        cwd,
        allowedUserIds: [101],
        groupAllowedUserIds: { "-100": [103], "-300": [] },
      },
    ],
  };
  test("only the exact nonempty groups and DM users are reachable", () => {
    expect(() => assertTelegramEgressAllowed("test", workspaceKey(cwd), "-100", config)).not.toThrow();
    expect(() => assertTelegramEgressAllowed("test", workspaceKey(cwd), "101", config)).not.toThrow();
    for (const chat of ["-200", "-300", "103"]) {
      expect(() => assertTelegramEgressAllowed("test", workspaceKey(cwd), chat, config)).toThrow(
        /allowlist/i
      );
    }
  });
  test("main group mapping cannot override scoped legacy denies", () => {
    expect(() =>
      assertTelegramEgressAllowed("test", workspaceKey(cwd), "-200", {
        ...config,
        groupDirectories: { "-200": cwd },
      })
    ).toThrow(/allowlist/i);
    expect(() =>
      assertTelegramEgressAllowed("test", workspaceKey(cwd), "-100", {
        ...config,
        groupDirectories: { "-100": "/other" },
      })
    ).toThrow(/allowlist/i);
  });
});

describe("resolveGroupCwd", () => {
  const originalCwd = process.cwd();
  let tempDir: string;
  let projectA: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-egress-cwd-"));
    projectA = join(tempDir, "projectA");
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    await mkdir(projectA, { recursive: true });
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        telegram: {
          token: "fake-token",
          allowedUserIds: [111222333],
          useBrokerSessions: true,
          groupDirectories: {
            "-1001234567890": projectA,
            "-1009999999999": join(tempDir, "does-not-exist"),
          },
        },
      })
    );
    process.chdir(tempDir);
    await reloadSettings();
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  test("maps a configured group id to its directory", () => {
    expect(
      resolveGroupCwd("-1001234567890", {
        "-1001234567890": projectA,
        "-1009999999999": join(tempDir, "does-not-exist"),
      })
    ).toBe(projectA);
  });

  test("falls back to daemon cwd when the mapped directory does not exist", () => {
    // existsSync guard, mirroring discord's resolveChannelCwd.
    expect(
      resolveGroupCwd("-1009999999999", {
        "-1001234567890": projectA,
        "-1009999999999": join(tempDir, "does-not-exist"),
      })
    ).toBe(process.cwd());
  });

  test("falls back to daemon cwd for an unmapped group / DM chat id", () => {
    expect(resolveGroupCwd("555", {})).toBe(process.cwd());
    expect(resolveGroupCwd("111222333", {})).toBe(process.cwd());
  });
});

describe("chunkTelegramText — 4096 surrogate-safe chunking", () => {
  test("short message returns a single chunk", () => {
    expect(chunkTelegramText("hello world")).toEqual(["hello world"]);
  });

  test("splits over the 4096 limit and rejoins to the original", () => {
    const big = "x".repeat(TELEGRAM_MAX_LEN + 100);
    const chunks = chunkTelegramText(big);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= TELEGRAM_MAX_LEN)).toBe(true);
    expect(chunks.join("")).toBe(big);
  });

  test("does not split a surrogate pair at the 4096 boundary", () => {
    const padding = "a".repeat(TELEGRAM_MAX_LEN - 1); // indices 0..4094
    const emoji = "\u{1F600}"; // 😀 — high surrogate at 4095, low at 4096
    const trailer = "b".repeat(10);
    const text = padding + emoji + trailer;
    const chunks = chunkTelegramText(text);

    expect(chunks.length).toBeGreaterThanOrEqual(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(TELEGRAM_MAX_LEN);
      for (let i = 0; i < chunk.length; i++) {
        const code = chunk.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          const next = chunk.charCodeAt(i + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        }
      }
    }
    // No data loss.
    expect(chunks.join("")).toBe(text);
  });
});

describe("assertTelegramEgressAllowed — fail-closed pure function", () => {
  // assertTelegramEgressAllowed is a pure function: it takes the allow-config
  // as a parameter so it can be unit-tested without touching getSettings().
  // An empty allowlist must reject everyone (fail-closed).

  test("empty allowlist rejects any chatId", () => {
    const cfg = { groupDirectories: {}, allowedUserIds: [] as number[] };
    expect(() => assertTelegramEgressAllowed("test", "workspace:abc123", "999", cfg)).toThrow(/allowlist/i);
  });

  test("listed allowedUserId accepts the matching chatId", () => {
    // workspaceKey(process.cwd()) is the ownership key when there's no group mapping
    const sessionKey = workspaceKey(process.cwd());
    const cfg = { groupDirectories: {} as Record<string, string>, allowedUserIds: [111222333] };
    // Should not throw — DM chat id matches the allowedUserId
    expect(() => assertTelegramEgressAllowed("test", sessionKey, "111222333", cfg)).not.toThrow();
  });

  test("unlisted userId is rejected even with a valid sessionKey", () => {
    const sessionKey = workspaceKey(process.cwd());
    const cfg = { groupDirectories: {} as Record<string, string>, allowedUserIds: [111222333] };
    expect(() => assertTelegramEgressAllowed("test", sessionKey, "999999", cfg)).toThrow(/allowlist/i);
  });
});

// ---------------------------------------------------------------------------
// legacyBots egress: token resolution + the legacy branch of the ownership gate
// ---------------------------------------------------------------------------

describe("resolveEgressBot — legacy lane → its own token, everything else → main", () => {
  const cfg = {
    token: "main-token",
    legacyBots: [
      { token: "tok-a", cwd: "/p/projA" },
      { token: "tok-b", cwd: "/p/projB" },
    ],
  };

  test("a legacy project's lane resolves that bot's token", () => {
    expect(resolveEgressBot(workspaceKey("/p/projA"), cfg)).toEqual({ token: "tok-a" });
    expect(resolveEgressBot(workspaceKey("/p/projB"), cfg)).toEqual({ token: "tok-b" });
  });

  test("a non-legacy lane resolves the main token", () => {
    expect(resolveEgressBot(workspaceKey("/somewhere/else"), cfg)).toEqual({ token: "main-token" });
  });

  test("without legacyBots every lane resolves the main token (strangler: deleting the block removes the path)", () => {
    expect(resolveEgressBot(workspaceKey("/p/projA"), { token: "main-token" })).toEqual({
      token: "main-token",
    });
    expect(resolveEgressBot(workspaceKey("/p/projA"), { token: "main-token", legacyBots: [] })).toEqual({
      token: "main-token",
    });
  });
});

describe("assertTelegramEgressAllowed — legacy branch", () => {
  // Real dirs: the fall-through ownership check resolves mapped chats via
  // resolveGroupCwd, whose existsSync fallback would otherwise mask rejections.
  let fixtureDir: string;
  let LEGACY_CWD: string;
  let OTHER_CWD: string;
  let legacyKey: string;
  let baseCfg: {
    groupDirectories: Record<string, string>;
    allowedUserIds: number[];
    legacyBots: Array<{ token: string; cwd: string; allowedUserIds?: number[] }>;
  };

  beforeAll(async () => {
    fixtureDir = await mkdtemp(join(tmpdir(), "hermes-tg-legacy-gate-"));
    LEGACY_CWD = join(fixtureDir, "legacyProj");
    OTHER_CWD = join(fixtureDir, "otherProj");
    await mkdir(LEGACY_CWD, { recursive: true });
    await mkdir(OTHER_CWD, { recursive: true });
    legacyKey = workspaceKey(LEGACY_CWD);
    baseCfg = {
      groupDirectories: {},
      allowedUserIds: [111222333],
      legacyBots: [{ token: "tok-a", cwd: LEGACY_CWD }],
    };
  });

  afterAll(async () => {
    await rm(fixtureDir, { recursive: true, force: true });
  });

  test("legacy lane may write its own UNMAPPED team group (bot membership is the trust boundary)", () => {
    // Intake accepted this group into the legacy lane via defaultCwd; refusing
    // here would recreate #87(b) (accepted at intake, refused at egress → lane
    // burn + replay). Reachability is bounded by the legacy bot's OWN token —
    // the Bot API refuses sends to groups the bot is not a member of.
    expect(() => assertTelegramEgressAllowed("test", legacyKey, "-500", baseCfg)).not.toThrow();
  });

  test("legacy lane may write a group mapped to its OWN cwd", () => {
    const cfg = { ...baseCfg, groupDirectories: { "-600": LEGACY_CWD } };
    expect(() => assertTelegramEgressAllowed("test", legacyKey, "-600", cfg)).not.toThrow();
  });

  test("legacy lane may NOT write a group mapped to ANOTHER project's cwd", () => {
    const cfg = { ...baseCfg, groupDirectories: { "-700": OTHER_CWD } };
    expect(() => assertTelegramEgressAllowed("test", legacyKey, "-700", cfg)).toThrow(/allowlist/i);
  });

  test("legacy lane may DM a user on its per-bot allowlist", () => {
    const cfg = {
      ...baseCfg,
      legacyBots: [{ token: "tok-a", cwd: LEGACY_CWD, allowedUserIds: [777] }],
    };
    expect(() => assertTelegramEgressAllowed("test", legacyKey, "777", cfg)).not.toThrow();
    // The per-bot list REPLACES the main list for this bot's DM gate.
    expect(() => assertTelegramEgressAllowed("test", legacyKey, "111222333", cfg)).toThrow(/allowlist/i);
  });

  test("legacy lane without a per-bot allowlist falls back to the main allowedUserIds for DMs", () => {
    expect(() => assertTelegramEgressAllowed("test", legacyKey, "111222333", baseCfg)).not.toThrow();
  });

  test("legacy lane may NOT DM a stranger (positive chat id not on any allowlist)", () => {
    expect(() => assertTelegramEgressAllowed("test", legacyKey, "999999", baseCfg)).toThrow(/allowlist/i);
  });

  test("non-legacy sessions are unaffected by the presence of legacyBots", () => {
    // The daemon-cwd DM lane behaves exactly as without legacyBots.
    const dmKey = workspaceKey(process.cwd());
    expect(() => assertTelegramEgressAllowed("test", dmKey, "111222333", baseCfg)).not.toThrow();
    expect(() => assertTelegramEgressAllowed("test", dmKey, "999999", baseCfg)).toThrow(/allowlist/i);
    // And another lane still cannot write into a legacy bot's mapped group.
    const cfg = { ...baseCfg, groupDirectories: { "-600": LEGACY_CWD } };
    expect(() => assertTelegramEgressAllowed("test", dmKey, "-600", cfg)).toThrow(/allowlist/i);
  });
});

describe("telegramFeedTransport — live token hot-reload (#81)", () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  let tempDir: string;

  async function writeToken(token: string): Promise<void> {
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({ telegram: { token, allowedUserIds: [1], useBrokerSessions: true } })
    );
    await reloadSettings();
  }

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-feed-token-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    process.chdir(tempDir);
    await writeToken("boot-token");
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("post() uses the CURRENT settings token, not the bring-up snapshot", async () => {
    // start.ts builds the feed transport ONCE at boot with the then-current
    // token. If the operator rotates the token (settings reload), the feed must
    // pick it up like every other egress path — not keep hitting the Bot API
    // with a stale/revoked token (silent feed death). #81.
    const urls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      urls.push(typeof input === "string" ? input : input.toString());
      return new Response(JSON.stringify({ ok: true, result: { message_id: 5 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    // Transport captured at "boot-token" (mirrors start.ts snapshot).
    const tx = telegramFeedTransport("boot-token");
    // Operator rotates the token on disk + reload.
    await writeToken("rotated-token");

    await tx.post("123", "hello");
    expect(urls.some((u) => u.includes("/botrotated-token/"))).toBe(true);
    expect(urls.some((u) => u.includes("/botboot-token/"))).toBe(false);
  });
});

describe("brokerTelegramReply — egress gate + no-retry POST (#44)", () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  let tempDir: string;
  let projectA: string;
  let groupSessionKey: string;
  let dmSessionKey: string;

  const GROUP_ID = "-1001234567890";
  const DM_USER_ID = 111222333;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-egress-gate-"));
    projectA = join(tempDir, "projectA");
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    await mkdir(projectA, { recursive: true });
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        telegram: {
          token: "fake-token",
          allowedUserIds: [DM_USER_ID],
          useBrokerSessions: true,
          groupDirectories: { [GROUP_ID]: projectA },
        },
      })
    );
    process.chdir(tempDir);
    await reloadSettings();
    // Ownership keys computed AFTER chdir (macOS /var symlink resolution).
    groupSessionKey = workspaceKey(projectA);
    dmSessionKey = workspaceKey(process.cwd());
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function captureSends() {
    const sends: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? null);
      sends.push({ url, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    return sends;
  }

  test("group lane may reply into its own group chat", async () => {
    const sends = captureSends();
    await brokerTelegramReply(groupSessionKey, GROUP_ID, "hi group");
    const sent = sends.filter((s) => s.url.includes("/sendMessage"));
    expect(sent.length).toBe(1);
    expect((sent[0].body as { text: string }).text).toBe("hi group");
  });

  test("DM lane may reply into an allowlisted user's private chat (chat_id === user id)", async () => {
    const sends = captureSends();
    await brokerTelegramReply(dmSessionKey, String(DM_USER_ID), "hi dm");
    const sent = sends.filter((s) => s.url.includes("/sendMessage"));
    expect(sent.length).toBe(1);
  });

  test("rejects a foreign chat id not in groupDirectories nor allowlist", async () => {
    captureSends();
    await expect(brokerTelegramReply(dmSessionKey, "999888", "leak")).rejects.toThrow(/allowlist/i);
  });

  test("rejects an ownership mismatch (group chat, but DM lane key)", async () => {
    // The group IS allowlisted, but the replying sessionKey is the DM lane's —
    // ownership must reject so lane A can't reply into lane B's chat.
    captureSends();
    await expect(brokerTelegramReply(dmSessionKey, GROUP_ID, "wrong lane")).rejects.toThrow(/allowlist/i);
  });

  // #44: a sendMessage POST that throws a network error must NOT be retried.
  // The message may have already landed; duplicate sends are worse than a rare
  // drop, and the inbox at-least-once replay recovers a genuinely-dropped send.
  test("#44 no-retry: network error on sendMessage throws after exactly ONE POST", async () => {
    let postCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/sendMessage") && (init?.method ?? "POST") === "POST") {
        postCount++;
        throw new Error("network error");
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    await expect(brokerTelegramReply(groupSessionKey, GROUP_ID, "test no-retry")).rejects.toThrow(
      "network error"
    );

    // Exactly one attempt — no retries.
    expect(postCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// legacyBots token routing through the REAL broker egress paths: a legacy
// project's lane must send via ITS bot's token; every other lane keeps the
// main token. Also covers the sendDocumentToChat latent bug — it took a token
// param but the fetch inside read getSettings().telegram.token.
// ---------------------------------------------------------------------------

describe("brokerTelegramReply/Progress — legacy token routing", () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  let tempDir: string;
  let legacyProj: string;
  let legacySessionKey: string;
  let dmSessionKey: string;

  const LEGACY_GROUP = "-100555"; // the legacy bot's team group — deliberately UNMAPPED
  const DM_USER_ID = 111222333;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-legacy-egress-"));
    legacyProj = join(tempDir, "legacyProj");
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    await mkdir(legacyProj, { recursive: true });
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        telegram: {
          token: "main-token",
          allowedUserIds: [DM_USER_ID],
          useBrokerSessions: true,
          legacyBots: [{ token: "legacy-token-a", cwd: legacyProj, label: "teamA" }],
        },
      })
    );
    process.chdir(tempDir);
    await reloadSettings();
    legacySessionKey = workspaceKey(legacyProj);
    dmSessionKey = workspaceKey(process.cwd());
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function captureSends() {
    const sends: Array<{ url: string; body: unknown }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? null);
      sends.push({ url, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    return sends;
  }

  test("legacy lane replies into its team group via the LEGACY token", async () => {
    const sends = captureSends();
    await brokerTelegramReply(legacySessionKey, LEGACY_GROUP, "hi team");
    const sent = sends.filter((s) => s.url.includes("/sendMessage"));
    expect(sent.length).toBe(1);
    expect(sent[0].url).toContain("/botlegacy-token-a/");
    expect(sent[0].url).not.toContain("/botmain-token/");
  });

  test("main DM lane still replies via the MAIN token (legacyBots presence must not reroute it)", async () => {
    const sends = captureSends();
    await brokerTelegramReply(dmSessionKey, String(DM_USER_ID), "hi dm");
    const sent = sends.filter((s) => s.url.includes("/sendMessage"));
    expect(sent.length).toBe(1);
    expect(sent[0].url).toContain("/botmain-token/");
  });

  test("legacy lane progress edits and clearTelegramStatus deleteMessage ride the LEGACY token", async () => {
    const sends = captureSends();
    await brokerTelegramProgress(legacySessionKey, LEGACY_GROUP, "💭 thinking…");
    const sent = sends.filter((s) => s.url.includes("/sendMessage"));
    expect(sent.length).toBe(1);
    expect(sent[0].url).toContain("/botlegacy-token-a/");

    clearTelegramStatus(LEGACY_GROUP, legacySessionKey);
    await Bun.sleep(20);
    const deleted = sends.filter((s) => s.url.includes("/deleteMessage"));
    expect(deleted.length).toBe(1);
    expect(deleted[0].url).toContain("/botlegacy-token-a/");
    expect(deleted[0].body).toEqual({ chat_id: LEGACY_GROUP, message_id: 1 });
  });

  test("file attachments (sendDocument) use the resolved token, not getSettings().telegram.token", async () => {
    // The latent bug: sendDocumentToChat took a token param but its fetch read
    // the settings token — a legacy lane's attachment would have gone out via
    // the MAIN bot (wrong bot, and not even a member of the team group).
    const filePath = join(tempDir, "report.txt");
    await Bun.write(filePath, "attachment body");
    const sends = captureSends();
    await brokerTelegramReply(legacySessionKey, LEGACY_GROUP, "with file", undefined, [filePath]);
    const doc = sends.filter((s) => s.url.includes("/sendDocument"));
    expect(doc.length).toBe(1);
    expect(doc[0].url).toContain("/botlegacy-token-a/");
    expect(doc[0].url).not.toContain("/botmain-token/");
  });

  test("legacy lane may NOT reply into another lane's chat (gate still fail-closed)", async () => {
    captureSends();
    await expect(brokerTelegramReply(legacySessionKey, "999888", "leak attempt")).rejects.toThrow(
      /allowlist/i
    );
  });
});
