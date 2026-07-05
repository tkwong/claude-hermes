import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reloadSettings, resetSettingsCacheForTest } from "../config";
import { workspaceKey } from "../router/session-key";
import {
  assertTelegramEgressAllowed,
  brokerTelegramReply,
  chunkTelegramText,
  resolveGroupCwd,
  telegramFeedTransport,
  TELEGRAM_MAX_LEN,
} from "./telegram-egress";

// The broker→Telegram egress mirrors the Discord one (assertBrokerEgressAllowed):
// a lane is an interactive Claude session fed untrusted content, so an ungated
// egress is an exfiltration primitive. The gate is groupDirectories keys ∪
// allowedUserIds-as-DM-ids, then per-session ownership
// (workspaceKey(resolveGroupCwd(chatId)) === sessionKey).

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
      }),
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
    expect(resolveGroupCwd("-1001234567890", { "-1001234567890": projectA, "-1009999999999": join(tempDir, "does-not-exist") })).toBe(projectA);
  });

  test("falls back to daemon cwd when the mapped directory does not exist", () => {
    // existsSync guard, mirroring discord's resolveChannelCwd.
    expect(resolveGroupCwd("-1009999999999", { "-1001234567890": projectA, "-1009999999999": join(tempDir, "does-not-exist") })).toBe(process.cwd());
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
    expect(() =>
      assertTelegramEgressAllowed("test", "workspace:abc123", "999", cfg),
    ).toThrow(/allowlist/i);
  });

  test("listed allowedUserId accepts the matching chatId", () => {
    // workspaceKey(process.cwd()) is the ownership key when there's no group mapping
    const sessionKey = workspaceKey(process.cwd());
    const cfg = { groupDirectories: {} as Record<string, string>, allowedUserIds: [111222333] };
    // Should not throw — DM chat id matches the allowedUserId
    expect(() =>
      assertTelegramEgressAllowed("test", sessionKey, "111222333", cfg),
    ).not.toThrow();
  });

  test("unlisted userId is rejected even with a valid sessionKey", () => {
    const sessionKey = workspaceKey(process.cwd());
    const cfg = { groupDirectories: {} as Record<string, string>, allowedUserIds: [111222333] };
    expect(() =>
      assertTelegramEgressAllowed("test", sessionKey, "999999", cfg),
    ).toThrow(/allowlist/i);
  });
});

describe("telegramFeedTransport — live token hot-reload (#81)", () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  let tempDir: string;

  async function writeToken(token: string): Promise<void> {
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({ telegram: { token, allowedUserIds: [1], useBrokerSessions: true } }),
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
      }),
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
      const body =
        typeof init?.body === "string" ? JSON.parse(init.body) : (init?.body ?? null);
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
    await expect(brokerTelegramReply(dmSessionKey, "999888", "leak")).rejects.toThrow(
      /allowlist/i,
    );
  });

  test("rejects an ownership mismatch (group chat, but DM lane key)", async () => {
    // The group IS allowlisted, but the replying sessionKey is the DM lane's —
    // ownership must reject so lane A can't reply into lane B's chat.
    captureSends();
    await expect(
      brokerTelegramReply(dmSessionKey, GROUP_ID, "wrong lane"),
    ).rejects.toThrow(/allowlist/i);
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

    await expect(
      brokerTelegramReply(groupSessionKey, GROUP_ID, "test no-retry"),
    ).rejects.toThrow("network error");

    // Exactly one attempt — no retries.
    expect(postCount).toBe(1);
  });
});
