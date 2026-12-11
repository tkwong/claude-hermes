import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reloadSettings, resetSettingsCacheForTest } from "../config";
import { threadKey, workspaceKey } from "../router/session-key";
import * as discord from "./discord";
import { createActivityFeed, createProgressRouting } from "./activity-feed";
import {
  addressesAnotherBot,
  authenticatedReplyReference,
  allInboundAttachments,
  egressDecision,
  brokerCreateThread,
  brokerProgress,
  brokerReply,
  buildSelectorButtons,
  clearChatRedirect,
  COMMAND_NOTICES,
  daemonOwnsGuildChannel,
  deflectsReplyToBot,
  disableButtonRows,
  makeStatusPoster,
  maybeRedirectThreadedTurn,
  noteChannelTurn,
  pendingRelayButtons,
  registerTriggeredChannel,
  routeRelayButtonClick,
  sendMessage,
  selectMissedMessages,
  sendReaction,
  snowflakeAt,
  snowflakeTime,
  sweepChannelIds,
  sweptGuildId,
  threadTaskFrameLine,
  trackKnownThread,
  discordLaneAcl,
  describeLaneModelRoute,
  formatBrokerLaneStatus,
} from "./discord";

// Task 8: makeStatusPoster — edit-in-place, debounced, clears on reply
test("status poster debounces, edits in place, and clears on reply", async () => {
  let clock = 0;
  const posts: string[] = [];
  const edits: string[] = [];
  const dels: string[] = [];
  const poster = makeStatusPoster({
    now: () => clock,
    debounceMs: 2500,
    post: async (_chat, text) => {
      posts.push(text);
      return "msg-1";
    },
    edit: async (_chat, _id, text) => {
      edits.push(text);
    },
    del: async (_chat, _id) => {
      dels.push("d");
    },
  });

  await poster.status("chanA", "⏳"); // within debounce → not posted yet
  expect(posts).toHaveLength(0);
  clock += 3000;
  await poster.status("chanA", "⏳"); // debounce elapsed → first post
  expect(posts).toEqual(["⏳"]);
  await poster.status("chanA", "🔄"); // same channel → edit in place, no new post
  expect(posts).toHaveLength(1);
  expect(edits).toEqual(["🔄"]);
  await poster.clearFor("chanA"); // real reply landed → delete the status
  expect(dels).toEqual(["d"]);
});

// PL-2: sendReaction should route through discordApi() so that a Discord 429
// rate-limit is retried (honoring `retry_after`) instead of silently dropping
// the reaction. Today the function calls raw fetch(...).catch(() => {}), so a
// 429 is swallowed on the first hit and `fetch` is invoked exactly once. Once
// the body is swapped to `await discordApi(...)`, the helper will re-fetch and
// the call count becomes 2.

describe("discord sendReaction — PL-2", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("retries on 429 rate-limit via discordApi", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];

    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push({ url, init });
      if (calls.length === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ retry_after: 0.01 }), {
            status: 429,
            headers: { "Content-Type": "application/json" },
          })
        );
      }
      return Promise.resolve(new Response(null, { status: 204 }));
    }) as unknown as typeof globalThis.fetch;

    await sendReaction("fake-token", "fake-channel", "fake-message", "\u{1F44D}");

    // Two fetches: first 429, then the retry issued by discordApi().
    expect(calls.length).toBe(2);

    const finalUrl = calls[calls.length - 1]?.url ?? "";
    expect(finalUrl).toContain("/channels/fake-channel/messages/fake-message/reactions/");
    expect(finalUrl.endsWith("/@me")).toBe(true);
    // Thumbs-up (U+1F44D) URL-encodes to %F0%9F%91%8D.
    expect(finalUrl).toContain("/reactions/%F0%9F%91%8D/");
  });
});

// Regression (2026-06-12): a reply whose message_reference points at a SYSTEM
// message (e.g. the "X started a thread" notice for a thread-root) 400s forever
// (code 50035 / REPLIES_CANNOT_REPLY_TO_SYSTEM_MESSAGE) — the live monitor caught
// it wedging a lane's egress. sendMessage must drop the reference and resend.
describe("sendMessage — reply to a system message (50035)", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const SYSTEM_MSG_400 = JSON.stringify({
    message: "Invalid Form Body",
    code: 50035,
    errors: {
      message_reference: {
        _errors: [
          { code: "REPLIES_CANNOT_REPLY_TO_SYSTEM_MESSAGE", message: "Cannot reply to a system message" },
        ],
      },
    },
  });

  test("drops the reply reference and resends when rejected as a system message", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      bodies.push(body);
      if ("message_reference" in body) {
        return Promise.resolve(
          new Response(SYSTEM_MSG_400, { status: 400, headers: { "Content-Type": "application/json" } })
        );
      }
      return Promise.resolve(
        new Response(JSON.stringify({ id: "m1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    await sendMessage("tok", "chan1", "hello", undefined, "1500000000000000002");

    expect(bodies.length).toBe(2); // first quotes, retry drops the reference
    expect("message_reference" in bodies[0]).toBe(true);
    expect("message_reference" in bodies[1]).toBe(false);
    expect(bodies[1].content).toBe("hello");
  });

  // Regression (2026/09/02): a scheduled fire is delivered under the synthetic id
  // `sched:<id>:<slot>`. Passing it as message_reference.message_id 400s the whole
  // POST (50035 / NUMBER_TYPE_COERCE "is not snowflake") and the reply is LOST.
  test("drops a non-snowflake reply id (sched:<id>:<slot>) instead of 400ing", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      bodies.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
      return Promise.resolve(
        new Response(JSON.stringify({ id: "m1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      );
    }) as unknown as typeof globalThis.fetch;

    await sendMessage("tok", "chan1", "scheduled answer", undefined, "sched:44:1788295440000");

    expect(bodies.length).toBe(1); // sent once, no 400, no retry
    expect("message_reference" in bodies[0]).toBe(false);
    expect(bodies[0].content).toBe("scheduled answer");
  });

  test("does NOT retry on an unrelated 400 (re-throws once)", async () => {
    let calls = 0;
    globalThis.fetch = (() => {
      calls++;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            message: "Invalid Form Body",
            code: 50035,
            errors: { content: { _errors: [{ code: "BASE_TYPE_MAX_LENGTH" }] } },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } }
        )
      );
    }) as unknown as typeof globalThis.fetch;

    await expect(sendMessage("tok", "chan1", "hello", undefined, "msg-id")).rejects.toThrow();
    expect(calls).toBe(1); // a non-reference 400 must not trigger the drop-and-resend
  });
});

// Regression (2026-06-10): broker egress dropped every DM reply. The lane
// answered ("而家上番綫未？" → lane workspace:cd582b66cbda replied in 20s) but
// brokerReply threw `chat_id not allowlisted` because the allowlist union was
// only channelDirectories ∪ listenChannels ∪ knownThreads — a DM channel id is
// never in any of those. Fix: verifyDmChannel — GET /channels/{id}, allow only
// type-1 channels whose recipient is an allowlisted user, cached per boot
// (pre-warmed on authorized inbound DMs). Group DMs (type 3) stay barred, and
// brokerProgress runs the same gate (an ungated lane-supplied chat_id would
// bypass the reply gate entirely).
describe("brokerReply — DM egress", () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  let tempDir: string;
  let sessionKey: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-broker-dm-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        discord: {
          token: "fake-token",
          allowedUserIds: [111222333],
          listenChannels: ["555"],
          channelDirectories: {},
        },
      })
    );
    process.chdir(tempDir);
    await reloadSettings();
    // Ownership key for a DM lane = workspace key of the daemon cwd fallback.
    // Must be computed AFTER chdir (macOS tmpdir is a /var → /private/var symlink
    // and process.cwd() returns the resolved form).
    sessionKey = workspaceKey(process.cwd());
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function mockDiscord(channelInfo: Record<string, unknown> | null) {
    const calls: Array<{ method: string; url: string; body?: string }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      calls.push({ method, url, body: typeof init?.body === "string" ? init.body : undefined });
      if (method === "GET" && /\/channels\/\d+$/.test(url)) {
        if (channelInfo === null) return new Response("{}", { status: 404 });
        return new Response(JSON.stringify(channelInfo), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (method === "POST" && url.includes("/messages")) {
        return new Response(JSON.stringify({ id: "m1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;
    return calls;
  }

  test("unverified DM channel is allowed via channel-lookup fallback", async () => {
    const calls = mockDiscord({ type: 1, recipients: [{ id: "111222333" }] });

    await brokerReply(sessionKey, "900001", "pong");

    const lookup = calls.find((c) => c.method === "GET" && c.url.endsWith("/channels/900001"));
    expect(lookup).toBeDefined();
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/channels/900001/messages"));
    expect(post).toBeDefined();
    expect(post!.body).toContain("pong");
  });

  test("verified DM channel is cached — second reply skips the lookup", async () => {
    // channelInfo=null → a GET would 404 and fail closed, so a successful POST
    // proves the verdict came from the cache populated by the previous test.
    const calls = mockDiscord(null);

    await brokerReply(sessionKey, "900001", "pong2");

    expect(calls.find((c) => c.method === "GET" && c.url.endsWith("/channels/900001"))).toBeUndefined();
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/channels/900001/messages"));
    expect(post).toBeDefined();
  });

  test("group DM (type 3) is rejected even with an allowlisted recipient", async () => {
    const calls = mockDiscord({ type: 3, recipients: [{ id: "111222333" }, { id: "424242" }] });

    await expect(brokerReply(sessionKey, "900003", "nope")).rejects.toThrow(/not allowlisted/);
    expect(calls.find((c) => c.method === "POST")).toBeUndefined();
  });

  test("unknown guild channel is still rejected", async () => {
    const calls = mockDiscord({ type: 0 });

    await expect(brokerReply(sessionKey, "900004", "nope")).rejects.toThrow(/not allowlisted/);
    expect(calls.find((c) => c.method === "POST")).toBeUndefined();
  });

  test("DM whose recipient is not allowlisted is rejected", async () => {
    const calls = mockDiscord({ type: 1, recipients: [{ id: "999999" }] });

    await expect(brokerReply(sessionKey, "900005", "nope")).rejects.toThrow(/not allowlisted/);
    expect(calls.find((c) => c.method === "POST")).toBeUndefined();
  });

  test("brokerProgress runs the same egress gate", async () => {
    // Foreign guild channel: rejected before any message POST.
    const denied = mockDiscord({ type: 0 });
    await expect(brokerProgress(sessionKey, "900006", "🔍 …")).rejects.toThrow(/not allowlisted/);
    expect(denied.find((c) => c.method === "POST")).toBeUndefined();

    // Verified DM (cached by the fallback test above): status message posts.
    const ok = mockDiscord(null);
    await brokerProgress(sessionKey, "900001", "🔍 reading memory");
    const post = ok.find((c) => c.method === "POST" && c.url.includes("/channels/900001/messages"));
    expect(post).toBeDefined();
    expect(post!.body).toContain("reading memory");
  });

  test("unified progress sink still rejects a foreign channel before publishing", async () => {
    mockDiscord({ type: 0 });
    const published: string[] = [];
    await expect(
      brokerProgress(sessionKey, "900008", "核對設定", async (_chat, text) => {
        published.push(text);
      })
    ).rejects.toThrow(/not allowlisted/);
    expect(published).toEqual([]);
  });

  test("unified progress sink receives cleaned text without a second legacy status POST", async () => {
    const calls = mockDiscord(null);
    const published: Array<[string, string]> = [];
    await brokerProgress(sessionKey, "900001", "  [react:ok]核對設定  ", async (chat, text) => {
      published.push([chat, text]);
    });
    expect(published).toEqual([["900001", "核對設定"]]);
    expect(calls.filter((c) => c.method === "POST" || c.method === "PATCH")).toEqual([]);
  });

  test("unified Discord transport keeps progress registered for crash cleanup", async () => {
    mockDiscord(null);
    const transport = discord.brokerStatusTransport?.();
    expect(transport).toBeDefined();
    if (!transport) return;
    await transport.post("900009", "核對設定");
    const file = Bun.file(join(tempDir, ".claude", "hermes", "broker-status-msgs.json"));
    let persisted: Record<string, string> = {};
    for (let i = 0; i < 100; i++) {
      try {
        persisted = await file.json();
      } catch {}
      if (persisted["900009"] === "m1") break;
      await Bun.sleep(5);
    }
    expect(persisted["900009"]).toBe("m1");
    await transport.del("900009", "m1");
  });

  test("unified Discord transport resolves a rotated token for every operation", async () => {
    const transport = discord.brokerStatusTransport?.();
    expect(transport).toBeDefined();
    if (!transport) return;
    const auth: string[] = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      auth.push(new Headers(init?.headers).get("Authorization") ?? "");
      return new Response(JSON.stringify({ id: "rotation-id" }), { status: 200 });
    }) as unknown as typeof fetch;
    const path = join(tempDir, ".claude", "hermes", "settings.json");
    const original = await Bun.file(path).text();
    try {
      await transport.post("900010", "before rotation");
      const changed = JSON.parse(original);
      changed.discord.token = "rotated-test-token";
      await Bun.write(path, JSON.stringify(changed));
      await reloadSettings();
      await transport.edit("900010", "rotation-id", "after rotation");
      await transport.del("900010", "rotation-id");
      expect(auth).toEqual(["Bot fake-token", "Bot rotated-test-token", "Bot rotated-test-token"]);
    } finally {
      await Bun.write(path, original);
      await reloadSettings();
    }
  });

  // #39: negative cache — a type-3 channel should NOT pay a fresh GET every time
  test("#39 negative DM cache: type-3 rejection is cached, avoids repeated GET", async () => {
    // First call should hit the API and discover type=3 → rejected.
    let getCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method === "GET" && url.includes("/channels/910001")) {
        getCount++;
        return new Response(
          JSON.stringify({ type: 3, recipients: [{ id: "111222333" }, { id: "424242" }] }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }
        );
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;

    await expect(brokerReply(sessionKey, "910001", "nope")).rejects.toThrow(/not allowlisted/);
    expect(getCount).toBe(1);

    // Second call: should use the negative cache, not hit GET again.
    await expect(brokerReply(sessionKey, "910001", "nope2")).rejects.toThrow(/not allowlisted/);
    expect(getCount).toBe(1); // still 1
  });
});

test("task anchor uses authenticated Discord metadata, never quoted prose", () => {
  const ref = {
    channel_id: "channel",
    message_reference: { message_id: "1500000000000000001", channel_id: "channel" },
    referenced_message: { id: "1500000000000000001", author: { id: "self", bot: true } },
  };
  expect(authenticatedReplyReference(ref, "self")).toBe("1500000000000000001");
  expect(
    authenticatedReplyReference(
      { ...ref, content: "reply to 1500000000000000002", message_reference: undefined },
      "self"
    )
  ).toBeUndefined();
  expect(authenticatedReplyReference(ref, "another")).toBeUndefined();
  expect(
    authenticatedReplyReference(
      { ...ref, message_reference: { ...ref.message_reference, channel_id: "other" } },
      "self"
    )
  ).toBeUndefined();
  expect(
    authenticatedReplyReference({ ...ref, message_reference: { ...ref.message_reference, type: 1 } }, "self")
  ).toBeUndefined();
});

describe("task delivery anchors", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("multi-chunk send returns every successful message id", async () => {
    let n = 0;
    globalThis.fetch = (async () =>
      Response.json({ id: String(1500000000000000000n + BigInt(++n)) })) as unknown as typeof fetch;
    expect(await sendMessage("fake", "channel", "a".repeat(2500))).toEqual([
      "1500000000000000001",
      "1500000000000000002",
    ]);
  });

  test("partial delivery cannot return a success receipt", async () => {
    let n = 0;
    globalThis.fetch = (async () => {
      if (++n === 1) return Response.json({ id: "1500000000000000001" });
      return Response.json({ message: "forbidden" }, { status: 403 });
    }) as unknown as typeof fetch;
    await expect(sendMessage("fake", "channel", "a".repeat(2500))).rejects.toThrow();
  });

  test("missing final-chunk ID does not leave a misleading partial receipt", async () => {
    let n = 0;
    globalThis.fetch = (async () =>
      Response.json(++n === 1 ? { id: "1500000000000000001" } : {})) as unknown as typeof fetch;
    expect(await sendMessage("fake", "channel", "a".repeat(2500))).toEqual([]);
  });

  test("reaction-only text has no posted anchor", async () => {
    expect(await sendMessage("fake", "channel", "")).toEqual([]);
  });
});

// #37: sendMessage must never split a UTF-16 surrogate pair across chunks.
// Naive `.slice(i, i + 2000)` can land the split inside a surrogate pair
// (high surrogate at 1999, low at 2000) → Discord 400.
describe("sendMessage — #37 safe surrogate-aware chunking", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("does not split a surrogate pair at the 2000-char boundary", async () => {
    // Build a string whose 2000th char is a high surrogate. U+1F600 (😀) encodes
    // as a surrogate pair: 😀. Place it so \uD83D falls at index 1999
    // and \uDE00 falls at index 2000 — a naive slice(0,2000) would yield a lone
    // high surrogate.
    const padding = "a".repeat(1999); // indices 0-1998
    const emoji = "\u{1F600}"; // 😀 — indices 1999-2000
    const trailer = "b".repeat(10); // more text after
    const text = padding + emoji + trailer;
    // text.length = 1999 + 2 + 10 = 2011 code units — forces a split.

    const chunks: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/messages") && init?.method === "POST") {
        const parsed = JSON.parse(typeof init.body === "string" ? init.body : "{}");
        if (parsed.content) chunks.push(parsed.content);
      }
      return new Response(JSON.stringify({ id: "m1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    await sendMessage("fake-token", "ch1", text);

    // Should produce exactly 2 chunks (no empty/orphan chunk).
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    // No chunk should contain a lone high surrogate (0xD800-0xDBFF followed by
    // a non-low-surrogate, or at the very end).
    for (const chunk of chunks) {
      for (let i = 0; i < chunk.length; i++) {
        const code = chunk.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
          // Must be followed by a low surrogate
          const next = chunk.charCodeAt(i + 1);
          expect(next >= 0xdc00 && next <= 0xdfff).toBe(true);
        }
      }
    }
    // Reconstructed text must equal input (no data loss).
    expect(chunks.join("")).toBe(text.replace(/\[react:[^\]\r\n]+\]/gi, "").trim());
  });

  test("short message below 2000 chars sends in one chunk", async () => {
    const chunks: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/messages") && init?.method === "POST") {
        const parsed = JSON.parse(typeof init.body === "string" ? init.body : "{}");
        if (parsed.content) chunks.push(parsed.content);
      }
      return new Response(JSON.stringify({ id: "m1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    await sendMessage("fake-token", "ch2", "hello world");

    expect(chunks.length).toBe(1);
    expect(chunks[0]).toBe("hello world");
  });
});

// #40: brokerCreateThread must accept triggeredChannels as valid parents,
// not just channelDirectories and listenChannels.
describe("brokerCreateThread — #40 triggeredChannels allowlist", () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  let tempDir: string;
  let sessionKey: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-broker-createthread-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        discord: {
          token: "fake-token",
          allowedUserIds: ["111222333"],
          listenChannels: [],
          channelDirectories: {},
        },
      })
    );
    process.chdir(tempDir);
    await reloadSettings();
    sessionKey = workspaceKey(process.cwd());
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("triggered channel is accepted as a parent", async () => {
    const parentId = "77700";
    registerTriggeredChannel(parentId);

    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.includes("/threads") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "t999", name: "my-thread" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // PUT /thread-members/@me
      if (url.includes("/thread-members/@me")) {
        return new Response(null, { status: 204 });
      }
      return new Response(JSON.stringify({ id: "m1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;

    const result = await brokerCreateThread(sessionKey, parentId, "my-thread");
    expect(result.threadId).toBe("t999");
    expect(result.parentId).toBe(parentId);
  });

  test("unmapped channel that was never triggered is still rejected", async () => {
    await expect(brokerCreateThread(sessionKey, "99999", "bad-thread")).rejects.toThrow(/not allowlisted/);
  });

  // Sibling threads: a thread lane passing its own chat_id opens the new thread
  // under the same parent channel instead of hitting Discord's no-nesting rule.
  function stubThreadApi(posts: string[], getChannel?: Record<string, unknown>) {
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (url.includes("/threads") && method === "POST") {
        posts.push(url);
        return new Response(JSON.stringify({ id: "t-sib", name: "sibling" }), { status: 200 });
      }
      if (url.includes("/thread-members/@me")) return new Response(null, { status: 204 });
      if (method === "GET" && getChannel) return new Response(JSON.stringify(getChannel), { status: 200 });
      if (method === "GET") return new Response("{}", { status: 404 });
      return new Response(JSON.stringify({ id: "m1" }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
  }

  test("triggered thread lane passing its own id gets a sibling under the parent", async () => {
    registerTriggeredChannel("88800");
    registerTriggeredChannel("88801");
    trackKnownThread("88801", "88800", "first task");
    const posts: string[] = [];
    stubThreadApi(posts);
    const result = await brokerCreateThread(threadKey("discord", "88801"), "88801", "sibling");
    expect(result.parentId).toBe("88800");
    expect(posts).toEqual([expect.stringContaining("/channels/88800/threads")]);
    expect(discord.getKnownThreadInfo("t-sib")?.parentId).toBe("88800");
  });

  test("thread lane may also pass the parent channel id directly", async () => {
    registerTriggeredChannel("88800");
    trackKnownThread("88801", "88800", "first task");
    const posts: string[] = [];
    stubThreadApi(posts);
    const result = await brokerCreateThread(threadKey("discord", "88801"), "88800", "sibling");
    expect(result.parentId).toBe("88800");
  });

  test("a thread lane cannot open threads under a different parent", async () => {
    registerTriggeredChannel("88800");
    registerTriggeredChannel("99900");
    trackKnownThread("88801", "88800", "first task");
    trackKnownThread("99901", "99900", "other task");
    stubThreadApi([]);
    await expect(brokerCreateThread(threadKey("discord", "88801"), "99901", "x")).rejects.toThrow(
      /not owned/
    );
  });

  test("uncached triggered thread resolves its parent through the API", async () => {
    registerTriggeredChannel("77800");
    registerTriggeredChannel("77801");
    const posts: string[] = [];
    stubThreadApi(posts, { id: "77801", type: 11, parent_id: "77800", name: "fresh" });
    const result = await brokerCreateThread(threadKey("discord", "77801"), "77801", "sibling");
    expect(result.parentId).toBe("77800");
    expect(posts).toEqual([expect.stringContaining("/channels/77800/threads")]);
  });

  test("a non-thread unmapped channel still fails closed", async () => {
    stubThreadApi([], { id: "66600", type: 0, parent_id: "cat-1" });
    await expect(brokerCreateThread(sessionKey, "66600", "x")).rejects.toThrow(/not allowlisted/);
  });
});

// #29: brokerReply with files + long caption — overflow text sent as follow-up.
// #36: sendFilesToChannel batches >10 attachments into separate messages.
describe("brokerReply files — #29 caption overflow / #36 10-file batching", () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  let tempDir: string;
  let sessionKey: string;
  let filePaths: string[];

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-broker-files-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        discord: {
          token: "fake-token",
          allowedUserIds: ["111222333"],
          listenChannels: ["555"],
          channelDirectories: {},
        },
      })
    );
    process.chdir(tempDir);
    await reloadSettings();
    sessionKey = workspaceKey(process.cwd());

    // Create 12 small dummy files for the 10-file batch test.
    filePaths = [];
    for (let i = 0; i < 12; i++) {
      const p = join(tempDir, `test-file-${i}.txt`);
      await writeFile(p, `content ${i}`);
      filePaths.push(p);
    }
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("#36: 12 files → 2 multipart messages (batches of ≤10)", async () => {
    const multipartPosts: number[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      // multipart upload (FormData body)
      if (url.includes("/channels/555/messages") && init?.body instanceof FormData) {
        multipartPosts.push(1);
        return new Response(JSON.stringify({ id: "m1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      // plain text fallback
      if (url.includes("/channels/555/messages") && init?.method === "POST") {
        return new Response(JSON.stringify({ id: "m2" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;

    await brokerReply(sessionKey, "555", "caption", undefined, filePaths);

    // Should have sent 2 multipart batches (10 + 2 files).
    expect(multipartPosts.length).toBe(2);
  });

  test("#29: caption > 2000 chars sends overflow as follow-up text message", async () => {
    const longCaption = "x".repeat(2500);
    const multipartPosts: string[] = [];
    const textPosts: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/channels/555/messages") && init?.body instanceof FormData) {
        const fd = init.body as FormData;
        const pj = fd.get("payload_json");
        multipartPosts.push(typeof pj === "string" ? pj : "");
        return new Response(JSON.stringify({ id: "m1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/channels/555/messages") && init?.method === "POST") {
        const body = typeof init.body === "string" ? init.body : "{}";
        textPosts.push(body);
        return new Response(JSON.stringify({ id: "m2" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof globalThis.fetch;

    // Use only 1 file to keep batching simple.
    await brokerReply(sessionKey, "555", longCaption, undefined, [filePaths[0]]);

    // The multipart post should have caption truncated to 2000.
    expect(multipartPosts.length).toBe(1);
    const pl = JSON.parse(multipartPosts[0] ?? "{}");
    expect(pl.content?.length).toBe(2000);

    // At least one follow-up text message for the remaining 500 chars.
    expect(textPosts.length).toBeGreaterThanOrEqual(1);
    const allText = textPosts
      .map((s) => {
        try {
          return JSON.parse(s).content ?? "";
        } catch {
          return "";
        }
      })
      .join("");
    expect(allText).toContain("x".repeat(500));
  });
});

// #2 (2026-06-12): a message posted in a watched channel that then becomes a
// thread ROOT (Discord makes thread id === root message id) triggered the parent
// channel's workspace lane, so its progress/reply landed in the channel while the
// user was looking at the thread. Fix: when the message being answered spawns a
// thread mid-turn, redirect the lane's egress into the thread.
describe("thread redirect — channel message threaded mid-turn", () => {
  const originalFetch = globalThis.fetch;
  const originalCwd = process.cwd();
  let tempDir: string;
  let sessionKey: string;
  const PARENT = "555"; // a listenChannel → passes the egress allowlist

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-redirect-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    await Bun.write(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        discord: {
          token: "fake-token",
          allowedUserIds: [111222333],
          listenChannels: [PARENT],
          channelDirectories: {},
        },
      })
    );
    process.chdir(tempDir);
    await reloadSettings();
    sessionKey = workspaceKey(process.cwd());
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    clearChatRedirect(PARENT);
  });

  function captureFetch() {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({
        method: init?.method ?? "GET",
        url: input.toString(),
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return new Response(JSON.stringify({ id: "m1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as unknown as typeof globalThis.fetch;
    return calls;
  }

  test("maybeRedirectThreadedTurn redirects ONLY on the exact in-flight message", () => {
    noteChannelTurn(PARENT, "1500000000000000001");
    // Threading a DIFFERENT (old) message must not hijack the current turn.
    expect(maybeRedirectThreadedTurn(PARENT, "SOME-OTHER-ID")).toBe(false);
    // The message the lane is actually answering → redirect installed.
    expect(maybeRedirectThreadedTurn(PARENT, "1500000000000000001")).toBe(true);
  });

  test("thread creation migrates unified progress through the actual redirect hook", async () => {
    const calls = captureFetch();
    const transport = discord.brokerStatusTransport?.();
    expect(transport).toBeDefined();
    if (!transport) return;
    const feed = createActivityFeed(() => transport);
    const routing = createProgressRouting(feed, brokerProgress);
    let migrated: Promise<void> | undefined;
    discord.setBrokerProgressRedirect?.((from, to) => {
      migrated = routing.redirect(from, to);
    });
    try {
      noteChannelTurn(PARENT, "1500000000000000001");
      await routing.progress(sessionKey, PARENT, "核對設定");
      expect(maybeRedirectThreadedTurn(PARENT, "1500000000000000001")).toBe(true);
      await migrated;
      expect(calls.filter((c) => c.method === "POST").map((c) => c.url.split("/channels/")[1])).toEqual([
        "555/messages",
        "1500000000000000001/messages",
      ]);
      await routing.clear(PARENT);
    } finally {
      discord.setBrokerProgressRedirect?.(null);
    }
  });

  test("brokerReply redirects the answer into the thread and drops the reply reference", async () => {
    noteChannelTurn(PARENT, "1500000000000000001");
    maybeRedirectThreadedTurn(PARENT, "1500000000000000001"); // thread id === 1500000000000000001
    const calls = captureFetch();
    await brokerReply(sessionKey, PARENT, "the answer", "1500000000000000001");
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/messages"));
    expect(post).toBeDefined();
    expect(post!.url).toContain("/channels/1500000000000000001/messages"); // the thread, not PARENT
    expect("message_reference" in post!.body).toBe(false); // cross-channel ref dropped
    expect(String(post!.body.content)).toContain("the answer");
  });

  test("without a redirect, brokerReply posts to the channel and keeps the reply reference", async () => {
    clearChatRedirect(PARENT);
    const calls = captureFetch();
    await brokerReply(sessionKey, PARENT, "channel answer", "1500000000000000001");
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/messages"));
    expect(post!.url).toContain(`/channels/${PARENT}/messages`);
    expect((post!.body.message_reference as { message_id?: string })?.message_id).toBe("1500000000000000001");
  });

  test("clearChatRedirect restores normal channel routing for the next turn", async () => {
    noteChannelTurn(PARENT, "1500000000000000001");
    maybeRedirectThreadedTurn(PARENT, "1500000000000000001");
    clearChatRedirect(PARENT);
    const calls = captureFetch();
    await brokerReply(sessionKey, PARENT, "after clear", "1500000000000000001");
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/messages"));
    expect(post!.url).toContain(`/channels/${PARENT}/messages`);
  });

  test("a new turn retires a stale redirect left by a prior turn that never replied", async () => {
    // Turn 1 set a redirect but (lane errored) never sent its final reply → stale.
    noteChannelTurn(PARENT, "OLD-MSG");
    maybeRedirectThreadedTurn(PARENT, "OLD-MSG");
    // Turn 2 begins for a different message — must NOT inherit the old thread.
    noteChannelTurn(PARENT, "NEW-MSG");
    const calls = captureFetch();
    await brokerReply(sessionKey, PARENT, "fresh turn", "NEW-MSG");
    const post = calls.find((c) => c.method === "POST" && c.url.includes("/messages"));
    expect(post!.url).toContain(`/channels/${PARENT}/messages`); // channel, not OLD-MSG thread
  });
});

// #41 (2026-06-12): forwarded-message attachments (under message_snapshots) were
// only listed by filename, never downloaded — Claude couldn't see a forwarded
// image/file. allInboundAttachments folds them in for the download pipeline.
describe("allInboundAttachments — #41 forwarded attachments", () => {
  const att = (id: string, ct: string) =>
    ({ id, filename: `${id}.bin`, url: `https://cdn/${id}`, content_type: ct, size: 10 }) as never;

  test("merges direct attachments with a forwarded snapshot's attachments", () => {
    const message = {
      attachments: [att("direct1", "image/png")],
      message_snapshots: [
        { message: { attachments: [att("fwd1", "image/jpeg"), att("fwd2", "application/pdf")] } },
      ],
    } as never;
    const all = allInboundAttachments(message);
    expect(all.map((a) => a.id)).toEqual(["direct1", "fwd1", "fwd2"]);
  });

  test("no forward → just the direct attachments", () => {
    const all = allInboundAttachments({ attachments: [att("d", "image/png")] } as never);
    expect(all.map((a) => a.id)).toEqual(["d"]);
  });

  test("forward with no attachments → empty merge tail", () => {
    const all = allInboundAttachments({
      attachments: [],
      message_snapshots: [{ message: { content: "just text" } }],
    } as never);
    expect(all).toEqual([]);
  });
});

// #28 (2026-06-12): the egress gate accepted ANY known thread (knownThreads is
// populated for every guild thread) and let the daemon-cwd lane own threads under
// unmapped parents via the resolveChannelCwd→process.cwd() ownership fallback —
// an exfiltration primitive. egressDecision tightens both.
describe("egressDecision — #28 thread ownership", () => {
  const mapped = new Set(["PARENT-MAPPED"]);
  const daemonOwner = "workspace:daemon"; // the channelOwner a process.cwd() fallback yields

  test("thread under a MAPPED parent: allowed; owned by its lane AND the parent workspace lane", () => {
    const d = egressDecision({
      chatId: "T1",
      mapped,
      isThread: true,
      parentId: "PARENT-MAPPED",
      triggered: false,
      channelOwner: "workspace:mapped",
    });
    expect(d.allowedNonDm).toBe(true);
    expect(d.ownerKeys).toEqual([threadKey("discord", "T1"), "workspace:mapped"]);
  });

  test("thread under an UNMAPPED parent, not triggered: NOT allowed, owned only by its own lane", () => {
    const d = egressDecision({
      chatId: "T2",
      mapped,
      isThread: true,
      parentId: "PARENT-UNMAPPED",
      triggered: false,
      channelOwner: daemonOwner, // the process.cwd() fallback
    });
    expect(d.allowedNonDm).toBe(false); // closed: bare known-thread match removed
    expect(d.ownerKeys).toEqual([threadKey("discord", "T2")]); // daemon-cwd lane NOT an owner
    expect(d.ownerKeys).not.toContain(daemonOwner);
  });

  test("thread under an UNMAPPED parent the lane WAS triggered in: allowed, still owned only by its own lane", () => {
    const d = egressDecision({
      chatId: "T3",
      mapped,
      isThread: true,
      parentId: "PARENT-UNMAPPED",
      triggered: true,
      channelOwner: daemonOwner,
    });
    expect(d.allowedNonDm).toBe(true); // triggered → reachable
    expect(d.ownerKeys).toEqual([threadKey("discord", "T3")]); // but daemon lane can't OWN it
  });

  test("plain mapped channel: allowed, owned by its workspace lane", () => {
    const d = egressDecision({
      chatId: "PARENT-MAPPED",
      mapped,
      isThread: false,
      parentId: undefined,
      triggered: false,
      channelOwner: "workspace:mapped",
    });
    expect(d.allowedNonDm).toBe(true);
    expect(d.ownerKeys).toEqual(["workspace:mapped"]);
  });
});

// #18: snowflakeAt builds an `after=` cursor whose embedded timestamp is epochMs.
describe("snowflakeAt — #18 backfill cursor", () => {
  const DISCORD_EPOCH = 1420070400000n;
  const tsOf = (snowflake: string) => Number((BigInt(snowflake) >> 22n) + DISCORD_EPOCH);

  test("round-trips a timestamp through the snowflake encoding", () => {
    const ms = 1781245321161; // an arbitrary real epoch-ms
    expect(tsOf(snowflakeAt(ms))).toBe(ms);
  });

  test("clamps pre-Discord-epoch timestamps to zero (never negative)", () => {
    expect(snowflakeAt(0)).toBe("0");
    expect(BigInt(snowflakeAt(1)) >= 0n).toBe(true);
  });

  test("orders correctly: a later timestamp yields a larger snowflake", () => {
    expect(BigInt(snowflakeAt(2_000_000_000_000)) > BigInt(snowflakeAt(1_999_999_999_999))).toBe(true);
  });
});

// #40 gateway deaf-sweep: the two pure halves of "does Discord hold a message
// this socket never delivered?" — the channel set to ask about, and the predicate
// that turns a REST page into proof.
describe("sweepChannelIds — #40 sweep coverage", () => {
  const cfg = {
    listenChannels: ["chan-a"],
    channelDirectories: { "chan-b": "/tmp/b" },
  };
  const threads = [
    ["thread-in-a", { parentId: "chan-a" }],
    ["thread-elsewhere", { parentId: "chan-zzz" }],
  ] as ReadonlyArray<readonly [string, { parentId: string }]>;

  test("covers listen channels, directory channels and threads under watched parents", () => {
    const ids = sweepChannelIds(cfg, threads);
    expect([...ids].sort()).toEqual(["chan-a", "chan-b", "thread-in-a"]);
  });

  test("ignores threads whose parent isn't watched", () => {
    expect(sweepChannelIds(cfg, threads).has("thread-elsewhere")).toBe(false);
  });

  test("includes verified DM channels — the gap that lost 2 DMs on 2026-09-01", () => {
    expect(sweepChannelIds(cfg, threads, ["dm-1"]).has("dm-1")).toBe(true);
  });

  test("no config, no threads, no DMs → empty set (never sweeps blind)", () => {
    expect(sweepChannelIds({ listenChannels: [] }, []).size).toBe(0);
  });
});

describe("selectMissedMessages — #40 deaf-gateway predicate", () => {
  type SweepMsg = Parameters<typeof selectMissedMessages>[0][number];
  const NOW = 1781245321161;
  const msg = (ageMs: number, authorId: string, bot = false): SweepMsg =>
    ({
      id: snowflakeAt(NOW - ageMs),
      channel_id: "c",
      author: { id: authorId, username: "u", discriminator: "0", bot },
      content: "hi",
      attachments: [],
      mentions: [],
      type: 0,
    }) as SweepMsg;
  const opts = { allowedUserIds: ["me"], now: NOW, minAgeMs: 60_000 };

  test("keeps an old, undelivered, allowlisted message", () => {
    expect(selectMissedMessages([msg(120_000, "me")], opts)).toHaveLength(1);
  });

  test("drops bots and non-allowlisted authors", () => {
    const msgs = [msg(120_000, "me", true), msg(130_000, "someone-else")];
    expect(selectMissedMessages(msgs, opts)).toHaveLength(0);
  });

  test("drops ids the gateway already delivered — no false 'deaf' verdict", () => {
    const m = msg(120_000, "me");
    expect(selectMissedMessages([m], { ...opts, delivered: new Set([m.id]) })).toHaveLength(0);
  });

  test("drops messages younger than minAgeMs — doesn't race a MESSAGE_CREATE in flight", () => {
    expect(selectMissedMessages([msg(5_000, "me")], opts)).toHaveLength(0);
  });

  test("with no age floor (boot backfill) a fresh message still counts", () => {
    expect(selectMissedMessages([msg(5_000, "me")], { ...opts, minAgeMs: 0 })).toHaveLength(1);
  });

  test("returns oldest first so replies keep the user's order", () => {
    const [a, b, c] = [msg(300_000, "me"), msg(120_000, "me"), msg(200_000, "me")];
    expect(selectMissedMessages([a, b, c], opts).map((m) => m.id)).toEqual([a.id, c.id, b.id]);
  });
});

// REST message payloads carry no guild_id, so a swept message's guild has to come
// from what the gateway told us — without it every swept guild message read as a
// DM, failed verifyDmChannel and was dropped for good.
describe("sweptGuildId — guild of a swept channel", () => {
  const known = {
    dmChannelIds: new Set(["dm-1"]),
    channelGuilds: new Map<string, string | null>([
      ["chan-a", "guild-1"],
      ["dm-looked-up", null],
    ]),
    threads: new Map([
      ["thread-in-a", { parentId: "chan-a" }],
      ["thread-orphan", { parentId: "chan-unknown" }],
    ]),
  };

  test("a verified DM is guildless", () => {
    expect(sweptGuildId("dm-1", known)).toBeNull();
  });

  test("a known channel carries its guild", () => {
    expect(sweptGuildId("chan-a", known)).toBe("guild-1");
  });

  test("a cached guildless lookup stays null — known, not unknown", () => {
    expect(sweptGuildId("dm-looked-up", known)).toBeNull();
  });

  test("a thread inherits its parent's guild", () => {
    expect(sweptGuildId("thread-in-a", known)).toBe("guild-1");
  });

  test("unknown → undefined, so the caller looks it up instead of assuming a DM", () => {
    expect(sweptGuildId("chan-zzz", known)).toBeUndefined();
    expect(sweptGuildId("thread-orphan", known)).toBeUndefined();
  });

  test("the DM set wins over a stale guild entry", () => {
    const channelGuilds = new Map([["dm-1", "guild-1"]]);
    expect(sweptGuildId("dm-1", { ...known, channelGuilds })).toBeNull();
  });
});

describe("snowflakeTime", () => {
  test("inverts snowflakeAt", () => {
    const ms = 1781245321161;
    expect(snowflakeTime(snowflakeAt(ms))).toBe(ms);
  });
});

// Task 3: buildSelectorButtons + disableButtonRows — pure helpers for the
// button-based prompt relay (Discord component builder + disabler).
describe("buildSelectorButtons", () => {
  test("2 options → 1 action row with 2 buttons, correct structure", () => {
    const { components, register } = buildSelectorButtons(
      "workspace:x",
      [
        { label: "Yes", keys: "y", enter: true },
        { label: "No", keys: "n", enter: true },
      ],
      0
    );
    expect(components).toHaveLength(1);
    const row = components[0] as { type: number; components: unknown[] };
    expect(row.type).toBe(1);
    expect(row.components).toHaveLength(2);
    const [b1, b2] = row.components as Array<{
      type: number;
      style: number;
      label: string;
      custom_id: string;
    }>;
    expect(b1.type).toBe(2);
    expect(b1.style).toBe(1);
    expect(b1.label).toBe("Yes");
    expect(b2.label).toBe("No");
    // custom_ids must be distinct and start with "relay:"
    expect(b1.custom_id.startsWith("relay:")).toBe(true);
    expect(b2.custom_id.startsWith("relay:")).toBe(true);
    expect(b1.custom_id).not.toBe(b2.custom_id);
    // register carries correct specs
    expect(register).toHaveLength(2);
    expect(register[0][1]).toMatchObject({ sessionKey: "workspace:x", keys: "y", enter: true, label: "Yes" });
    expect(register[1][1]).toMatchObject({ sessionKey: "workspace:x", keys: "n", enter: true, label: "No" });
    expect(register[0][0]).toBe(b1.custom_id);
    expect(register[1][0]).toBe(b2.custom_id);
  });

  test("7 options → 2 action rows (5 + 2)", () => {
    const opts = Array.from({ length: 7 }, (_, i) => ({
      label: `Option ${i + 1}`,
      keys: String(i + 1),
      enter: false,
    }));
    const { components } = buildSelectorButtons("workspace:y", opts, 0);
    expect(components).toHaveLength(2);
    const r1 = components[0] as { type: number; components: unknown[] };
    const r2 = components[1] as { type: number; components: unknown[] };
    expect(r1.components).toHaveLength(5);
    expect(r2.components).toHaveLength(2);
  });

  test("label > 80 chars is truncated to 80", () => {
    const longLabel = "A".repeat(100);
    const { components } = buildSelectorButtons(
      "workspace:z",
      [{ label: longLabel, keys: "1", enter: false }],
      0
    );
    const row = components[0] as { type: number; components: Array<{ label: string }> };
    expect(row.components[0].label.length).toBe(80);
  });

  test("caps at 9 options", () => {
    const opts = Array.from({ length: 12 }, (_, i) => ({
      label: `Opt ${i + 1}`,
      keys: String(i + 1),
      enter: false,
    }));
    const { components, register } = buildSelectorButtons("workspace:cap", opts, 0);
    const total = (components as Array<{ components: unknown[] }>).reduce(
      (s, r) => s + r.components.length,
      0
    );
    expect(total).toBe(9);
    expect(register).toHaveLength(9);
  });
});

describe("disableButtonRows", () => {
  test("sets disabled:true on all buttons, preserves labels and custom_ids", () => {
    const { components } = buildSelectorButtons(
      "workspace:d",
      [
        { label: "Alpha", keys: "1", enter: false },
        { label: "Beta", keys: "2", enter: false },
      ],
      0
    );
    const disabled = disableButtonRows(components);
    const row = disabled[0] as {
      type: number;
      components: Array<{ disabled: boolean; label: string; custom_id: string }>;
    };
    expect(row.components[0].disabled).toBe(true);
    expect(row.components[1].disabled).toBe(true);
    // labels and custom_ids must be unchanged
    const orig = (components[0] as { components: Array<{ label: string; custom_id: string }> }).components;
    expect(row.components[0].label).toBe(orig[0].label);
    expect(row.components[0].custom_id).toBe(orig[0].custom_id);
    expect(row.components[1].label).toBe(orig[1].label);
  });

  test("does not mutate the original components array", () => {
    const { components } = buildSelectorButtons("workspace:e", [{ label: "X", keys: "x", enter: true }], 0);
    disableButtonRows(components);
    const orig = (components[0] as { components: Array<{ disabled?: boolean }> }).components;
    expect(orig[0].disabled).toBeUndefined();
  });
});

describe("routeRelayButtonClick", () => {
  afterEach(() => {
    // Clean up any pending relay buttons from the module-level map.
    for (const [t] of pendingRelayButtons) {
      if (t.startsWith("relay:")) pendingRelayButtons.delete(t);
    }
  });

  test("registered token → relaySelectorKeys called with armedAt, returns type 7, buttons disabled, all tokens purged", () => {
    const ARMED_AT = 12_345_678;
    const { components, register } = buildSelectorButtons(
      "workspace:rbc",
      [
        { label: "Yes", keys: "y", enter: true },
        { label: "No", keys: "n", enter: true },
      ],
      ARMED_AT
    );
    for (const [t, spec] of register) pendingRelayButtons.set(t, spec);
    const [[firstToken]] = register;

    const calls: Array<{ sk: string; keys: string; enter: boolean; armedAt?: number }> = [];
    const fakeSupervisor = {
      relaySelectorKeys(sk: string, keys: string, enter: boolean, armedAt?: number) {
        calls.push({ sk, keys, enter, armedAt });
        return true;
      },
    };

    const result = routeRelayButtonClick(firstToken, components, fakeSupervisor);

    // relaySelectorKeys received the correct args including armedAt
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ sk: "workspace:rbc", keys: "y", enter: true, armedAt: ARMED_AT });

    // type 7 = UPDATE_MESSAGE
    expect(result.type).toBe(7);

    // content includes the success label
    expect(result.data.content).toContain("✅ Sent: Yes");

    // buttons are disabled
    const row = (result.data.components as Array<{ components: Array<{ disabled: boolean }> }>)?.[0];
    expect(row?.components[0].disabled).toBe(true);
    expect(row?.components[1].disabled).toBe(true);

    // ALL tokens for that sessionKey are purged from the map
    for (const [, s] of pendingRelayButtons) {
      expect(s.sessionKey).not.toBe("workspace:rbc");
    }
  });

  test("unknown token → type 4 ephemeral expired message, supervisor not called", () => {
    const calls: string[] = [];
    const fakeSupervisor = {
      relaySelectorKeys(sk: string) {
        calls.push(sk);
        return false;
      },
    };

    const result = routeRelayButtonClick("relay:99999_nonexistent", [], fakeSupervisor);

    expect(result.type).toBe(4);
    expect(result.data.flags).toBe(64);
    expect(result.data.content).toContain("expired");
    expect(calls).toHaveLength(0);
  });

  test("originalContent is prepended to the status line in type 7 response", () => {
    const ARMED_AT = 42;
    const { register } = buildSelectorButtons(
      "workspace:oc-test",
      [{ label: "Ok", keys: "o", enter: false }],
      ARMED_AT
    );
    for (const [t, spec] of register) pendingRelayButtons.set(t, spec);
    const [[tok]] = register;

    const result = routeRelayButtonClick(tok, [], { relaySelectorKeys: () => true }, "Original prompt text");
    expect(result.data.content).toContain("Original prompt text");
    expect(result.data.content).toContain("✅ Sent: Ok");
  });
});

// Threads-as-tasks (spec 2026-07-18, B): a thread's TITLE is its lane's task
// goal. The prompt builder stamps `[Thread task: <name>]` on every inbound in a
// named thread — before `Message:` — so the lane knows its goal without the
// user restating it. threadTaskFrameLine reads the thread-name store;
// trackKnownThread is the single write path (THREAD_CREATE, GUILD_CREATE /
// rejoin enumeration, and THREAD_UPDATE rename all route through it).
describe("threadTaskFrameLine — threads-as-tasks prompt frame", () => {
  test("named thread → [Thread task: <name>] line", () => {
    trackKnownThread("TT-1", "TT-PARENT", "ship the exporter");
    expect(threadTaskFrameLine("TT-1")).toBe("[Thread task: ship the exporter]");
  });

  test("main channel (not a thread) → no frame line", () => {
    expect(threadTaskFrameLine("TT-PARENT")).toBeNull();
  });

  test("known thread with no stored name → no half-empty frame", () => {
    trackKnownThread("TT-2", "TT-PARENT");
    expect(threadTaskFrameLine("TT-2")).toBeNull();
  });

  test("THREAD_UPDATE rename refreshes the frame line", () => {
    trackKnownThread("TT-3", "TT-PARENT", "old goal");
    expect(threadTaskFrameLine("TT-3")).toBe("[Thread task: old goal]");
    // The rename event carries the new name — the stored goal must follow it.
    trackKnownThread("TT-3", "TT-PARENT", "new goal");
    expect(threadTaskFrameLine("TT-3")).toBe("[Thread task: new goal]");
  });

  test("a nameless re-track (e.g. rejoin parent backfill) must NOT clobber a stored name", () => {
    trackKnownThread("TT-4", "TT-PARENT", "keep me");
    trackKnownThread("TT-4", "TT-PARENT");
    expect(threadTaskFrameLine("TT-4")).toBe("[Thread task: keep me]");
  });
});

// Language: the operator-facing slash-command replies follow the broker's
// bilingual house style — a Cantonese head, then " / " and a short English tail
// — the same shape as the in-channel notices in src/broker/sessions.ts. Before
// this, /reset, /recycle and /compact answered in bare English while the
// context-relief notices right beside them spoke Cantonese.
describe("COMMAND_NOTICES — bilingual house style", () => {
  // One sample argument list per parameterised notice. Keyed by notice name so
  // adding a notice without a sample fails the "every notice is covered" check
  // below instead of silently escaping the house-style assertions.
  const SAMPLE_ARGS: Record<string, unknown[]> = {
    foreignChannel: ["mini"],
    replyNotMine: ["mini"],
    recycleNoLane: ["workspace:abcdef123456"],
    laneTierReport: ["/tmp/proj", "`opus` (channel override)", "`max` (daemon default)"],
    laneTierSet: ["model", "sonnet", true],
    laneTierCleared: ["effort", "`max` (daemon default)", false],
    laneTierBadValue: ["model", "gpt-9"],
    laneTierWriteFailed: ["effort", "EACCES"],
  };
  const rendered = (): string[] =>
    Object.entries(COMMAND_NOTICES).map(([name, v]) =>
      typeof v === "function" ? (v as (...a: any[]) => string)(...(SAMPLE_ARGS[name] ?? [])) : v
    );

  test("every parameterised notice has a sample arg list", () => {
    for (const [name, v] of Object.entries(COMMAND_NOTICES)) {
      if (typeof v === "function") expect(SAMPLE_ARGS[name]).toBeDefined();
    }
  });

  test("every notice carries a Cantonese head and an English tail", () => {
    const notices = rendered();
    expect(notices).toHaveLength(13);
    for (const notice of notices) {
      const sep = notice.indexOf(" / ");
      expect(sep).toBeGreaterThan(0);
      expect(notice.slice(0, sep)).toMatch(/[一-鿿]/);
      expect(notice.slice(sep + 3).trim().length).toBeGreaterThan(0);
    }
  });

  test("each notice keeps its leading status emoji", () => {
    expect(COMMAND_NOTICES.resetBroker.startsWith("🔄")).toBe(true);
    expect(COMMAND_NOTICES.resetGlobal.startsWith("🔄")).toBe(true);
    expect(COMMAND_NOTICES.recycleNoLane("workspace:abcdef123456").startsWith("♻️")).toBe(true);
    expect(COMMAND_NOTICES.recycled.startsWith("♻️")).toBe(true);
    expect(COMMAND_NOTICES.recycleNonBroker.startsWith("ℹ️")).toBe(true);
    expect(COMMAND_NOTICES.compacting.startsWith("⏳")).toBe(true);
    expect(COMMAND_NOTICES.laneTierReport("/tmp/p", "a", "b").startsWith("🎛️")).toBe(true);
    expect(COMMAND_NOTICES.laneTierSet("model", "opus", true).startsWith("🎛️")).toBe(true);
    expect(COMMAND_NOTICES.laneTierCleared("model", "x", true).startsWith("🎛️")).toBe(true);
    expect(COMMAND_NOTICES.laneTierBadValue("model", "x").startsWith("⚠️")).toBe(true);
    expect(COMMAND_NOTICES.laneTierWriteFailed("model", "x").startsWith("⚠️")).toBe(true);
    expect(COMMAND_NOTICES.foreignChannel("mini").startsWith("🙅")).toBe(true);
    expect(COMMAND_NOTICES.replyNotMine("mini").startsWith("🙅")).toBe(true);
  });

  // /model and /effort must say WHETHER the lane was recycled: the flags are
  // spawn-time, so "set" without a recycle means nothing changed yet, and an
  // operator who reads it as live would keep talking to the old-tier lane.
  test("laneTierSet distinguishes recycled from applies-next-spawn", () => {
    expect(COMMAND_NOTICES.laneTierSet("model", "opus", true)).toContain("recycle");
    expect(COMMAND_NOTICES.laneTierSet("model", "opus", false)).toContain("next lane spawn");
  });

  test("model notices distinguish logical choice from mapped backend", () => {
    expect(COMMAND_NOTICES.laneTierReport("/tmp/p", "opus", "max", "gpt-6.1-sol")).toContain(
      "backend: GPT 6.1 Sol"
    );
    expect(COMMAND_NOTICES.laneTierSet("model", "fable", true, "gpt-6-astra")).toContain(
      "fable → GPT 6 Astra"
    );
    expect(COMMAND_NOTICES.laneTierSet("effort", "max", true)).not.toContain("backend");
  });

  test("model report distinguishes configured Sol from a live lane hopped to Astra", () => {
    const report = COMMAND_NOTICES.laneTierReport("/tmp/p", "opus", "max", "gpt-6.1-sol", {
      state: "live",
      launchModel: "claude-haiku-4-5-20251001[1m]",
      fallbackPlan: {
        modelOverrides: { "claude-haiku-4-5-20251001": "gpt-6-astra" },
        skipped: [],
      },
    });
    expect(report).toContain("configured backend: GPT 6.1 Sol");
    expect(report).toContain("active backend: GPT 6 Astra (last spawn)");
    expect(report).not.toContain("active backend: GPT 6.1 Sol");
  });

  test("model report does not claim a configured backend is active when no lane is running", () => {
    const absent = COMMAND_NOTICES.laneTierReport("/tmp/p", "opus", "max", "gpt-6.1-sol", null);
    expect(absent).toContain("configured backend: GPT 6.1 Sol");
    expect(absent).toContain("active backend: unavailable");
    const held = COMMAND_NOTICES.laneTierReport("/tmp/p", "opus", "max", "gpt-6.1-sol", {
      state: "backoff",
      launchModel: "claude-sonnet-4-6",
      fallbackPlan: { modelOverrides: { "claude-sonnet-4-6": "gpt-6.1-sol" }, skipped: [] },
    });
    expect(held).toContain("active backend: unavailable (backoff)");
    expect(held).not.toContain("active backend: GPT 6.1 Sol");
  });

  test("model report retains the live backend when the configured mapping has changed", () => {
    const report = COMMAND_NOTICES.laneTierReport("/tmp/p", "opus", "max", "gpt-6-astra", {
      state: "live",
      launchModel: "claude-sonnet-4-6",
      fallbackPlan: { modelOverrides: { "claude-sonnet-4-6": "gpt-6.1-sol" }, skipped: [] },
    });
    expect(report).toContain("configured backend: GPT 6 Astra");
    expect(report).toContain("active backend: GPT 6.1 Sol (last spawn)");
    expect(report).toContain("next lane spawn");
  });

  test("model report separates configured provider from the last-spawn provider", () => {
    const report = COMMAND_NOTICES.laneTierReport(
      "/tmp/p",
      "`kimi:k3.1-pro`",
      "`high`",
      "kimi-k3.1-pro",
      {
        state: "live",
        launchModel: "claude-sonnet-4-6[1m]",
        launchProvider: "laneApi",
        fallbackPlan: { modelOverrides: { "claude-sonnet-4-6": "gpt-6.1-sol" }, skipped: [] },
      },
      "kimi"
    );
    expect(report).toContain("configured provider: kimi (next lane spawn)");
    expect(report).toContain("active provider: laneApi (last spawn)");
    expect(report).toContain("configured backend: Kimi 3.1 Pro");
    expect(report).toContain("active backend: GPT 6.1 Sol (last spawn)");
  });

  test("model report marks active provider unavailable without a live lane", () => {
    const report = COMMAND_NOTICES.laneTierReport(
      "/tmp/p",
      "`kimi:k3.1-pro`",
      "`high`",
      "kimi-k3.1-pro",
      null,
      "kimi"
    );
    expect(report).toContain("active provider: unavailable (no active lane)");
    expect(report).not.toContain("active provider: kimi");
  });

  test("invalid persisted routes render unavailable instead of throwing", () => {
    const settings = {
      laneProviders: {
        kimi: {
          baseUrl: "https://kimi.example.test",
          keychainService: "kimi-keychain",
          models: { "k3.1-pro": "kimi-k3.1-pro" },
        },
      },
    };
    expect(describeLaneModelRoute("kimi:k3.1-pro", settings)).toEqual({
      provider: "kimi",
      backend: "Kimi 3.1 Pro",
    });
    expect(() => describeLaneModelRoute("removed:old-model", settings)).not.toThrow();
    expect(describeLaneModelRoute("removed:old-model", settings)).toEqual({
      backend: "unavailable (invalid route)",
    });
  });

  test("broker status includes provider metadata only when the lane has it", () => {
    const lane = {
      sessionKey: "workspace:abcdef1234567890",
      state: "live" as const,
      lastPongAt: 1_000,
      failures: 0,
      requestedModel: "k3.1-pro",
      launchModel: "claude-sonnet-4-6[1m]",
      requestedProvider: "kimi",
      launchProvider: "kimi",
      fallbackPlan: { modelOverrides: { "claude-sonnet-4-6": "kimi-k3.1-pro" }, skipped: [] },
    };
    const line = formatBrokerLaneStatus(lane, 4_000);
    expect(line).toContain("pong 3s ago");
    expect(line).toContain("configured provider: kimi");
    expect(line).toContain("active provider: kimi");
    expect(line).toContain("model: k3.1-pro → Kimi 3.1 Pro");

    const backingOff = formatBrokerLaneStatus(
      { ...lane, state: "backoff", requestedProvider: "kimi", launchProvider: "laneApi" },
      4_000
    );
    expect(backingOff).toContain("configured provider: kimi");
    expect(backingOff).toContain("active provider: unavailable (backoff)");
    expect(backingOff).not.toContain("active provider: laneApi");

    const legacy = formatBrokerLaneStatus(
      { ...lane, requestedProvider: undefined, launchProvider: undefined },
      4_000
    );
    expect(legacy).not.toContain("provider:");
  });

  test("recycleNoLane still surfaces the truncated session key", () => {
    expect(COMMAND_NOTICES.recycleNoLane("workspace:abcdef123456")).toContain("`workspace:ab`");
  });
});

describe("discordLaneAcl — per-user lane ACL, gated on the resolved cwd", () => {
  const originalCwd = process.cwd();
  let tempDir: string;
  let projA: string;
  let projB: string;
  let daemonCwd: string;

  beforeAll(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-discord-acl-"));
    projA = join(tempDir, "projA");
    projB = join(tempDir, "projB");
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    await mkdir(projA, { recursive: true });
    await mkdir(projB, { recursive: true });
    await writeFile(
      join(tempDir, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        discord: {
          token: "fake-token",
          allowedUserIds: [111222333],
          channelDirectories: {
            chanA: projA,
            chanB: projB,
            chanGhost: join(tempDir, "nope-does-not-exist"),
          },
        },
      })
    );
    process.chdir(tempDir);
    await reloadSettings();
    // AFTER chdir: macOS tmpdir is a /var → /private/var symlink, so the daemon
    // cwd fallback that resolveChannelCwd returns is the resolved form.
    daemonCwd = process.cwd();
  });

  afterAll(async () => {
    process.chdir(originalCwd);
    resetSettingsCacheForTest();
    await rm(tempDir, { recursive: true, force: true });
  });

  const OUTSIDER = "999888777";

  test("(spec 1) a user with no entry is unscoped — every mapped channel stays open", () => {
    const lanes = { [OUTSIDER]: [projA] };
    expect(discordLaneAcl("chanA", "111222333", lanes).allowed).toBe(true);
    expect(discordLaneAcl("chanB", "111222333", lanes).allowed).toBe(true);
  });

  test("no ACL configured at all → allowed, unchanged behaviour", () => {
    expect(discordLaneAcl("chanB", OUTSIDER, undefined).allowed).toBe(true);
  });

  test("(spec 2) a scoped user reaches the channel that resolves onto their list", () => {
    const out = discordLaneAcl("chanA", OUTSIDER, { [OUTSIDER]: [projA] });
    expect(out.allowed).toBe(true);
    expect(out.cwd).toBe(projA);
  });

  test("(spec 3) a scoped user is refused a channel that resolves elsewhere", () => {
    const out = discordLaneAcl("chanB", OUTSIDER, { [OUTSIDER]: [projA] });
    expect(out.allowed).toBe(false);
    expect(out.cwd).toBe(projB);
  });

  test("(spec 6) an empty array is a total lockout, including unmapped channels", () => {
    expect(discordLaneAcl("chanA", OUTSIDER, { [OUTSIDER]: [] }).allowed).toBe(false);
    expect(discordLaneAcl("chanUnmapped", OUTSIDER, { [OUTSIDER]: [] }).allowed).toBe(false);
  });

  test("an UNMAPPED channel is gated on the daemon cwd — the lane that would actually run", () => {
    // Scoping someone to projA must not hand them the daemon lane just because
    // the channel they posted in has no mapping.
    const out = discordLaneAcl("chanUnmapped", OUTSIDER, { [OUTSIDER]: [projA] });
    expect(out.cwd).toBe(daemonCwd);
    expect(out.allowed).toBe(false);
  });

  test("a mapped-but-MISSING dir is gated on the fallback, not the path on paper", () => {
    // resolveChannelCwd falls back to the daemon cwd when the mapped dir does not
    // exist. Checking the configured string instead would let a typo'd mapping
    // authorise the daemon lane.
    const ghost = join(tempDir, "nope-does-not-exist");
    const out = discordLaneAcl("chanGhost", OUTSIDER, { [OUTSIDER]: [ghost] });
    expect(out.cwd).toBe(daemonCwd);
    expect(out.allowed).toBe(false);
  });

  test("an interaction with no channel_id falls back to the daemon cwd", () => {
    // Slash commands can arrive without a channel. They must be gated, not waved
    // through — and gated on the same cwd the handlers would act in.
    expect(discordLaneAcl(undefined, OUTSIDER, { [OUTSIDER]: [projA] })).toEqual({
      allowed: false,
      cwd: daemonCwd,
    });
    expect(discordLaneAcl(undefined, OUTSIDER, { [OUTSIDER]: [daemonCwd] }).allowed).toBe(true);
  });

  test("returns the resolved cwd so the caller never resolves a second time", () => {
    // #87: check and execute must agree. If the caller re-resolved, a settings
    // hot-reload landing between the two could run in a cwd that was never checked.
    const out = discordLaneAcl("chanA", OUTSIDER, { [OUTSIDER]: [projA] });
    expect(out.cwd).toBe(projA);
  });

  test("a full 64-bit snowflake is matched exactly", () => {
    const snowflake = "1539832651886895105";
    expect(discordLaneAcl("chanA", snowflake, { [snowflake]: [projA] }).allowed).toBe(true);
    expect(discordLaneAcl("chanB", snowflake, { [snowflake]: [projA] }).allowed).toBe(false);
  });
});

// Two hermes daemons (Air + mini) share one guild and both register the SAME
// global slash commands — Discord cannot scope a command to a channel, so the
// picker shows both and the operator can invoke the wrong machine's copy.
// Ordinary messages are gated by guildTriggerReason; interactions are not, and
// resolveChannelCwd's unmapped fallback would quietly point the command at THIS
// daemon's own lane. /peek then reports the wrong lane, and /reset, /recycle,
// /model would MUTATE a lane unrelated to the channel the operator typed in.
describe("daemonOwnsGuildChannel — refuse another machine's channel", () => {
  const MAP = { "111": "/Users/b/Projects/a", "222": "/Users/b/Projects/b" };

  test("owns a channel present in channelDirectories", () => {
    expect(daemonOwnsGuildChannel("guild", "111", MAP)).toBe(true);
  });

  test("disowns a guild channel this daemon has no mapping for", () => {
    expect(daemonOwnsGuildChannel("guild", "999", MAP)).toBe(false);
  });

  // A DM has no guild and legitimately runs in the daemon cwd, so the same
  // "no mapping" state must NOT be read as someone else's channel.
  test("a DM is always owned", () => {
    expect(daemonOwnsGuildChannel(undefined, "999", MAP)).toBe(true);
  });

  test("an interaction with no channel is always owned", () => {
    expect(daemonOwnsGuildChannel("guild", undefined, MAP)).toBe(true);
  });

  // A daemon booted without channelDirectories owns nothing in a guild; it can
  // still serve DMs. Silently claiming every channel is the failure this guard
  // exists to stop.
  test("no channelDirectories at all disowns every guild channel", () => {
    expect(daemonOwnsGuildChannel("guild", "111", undefined)).toBe(false);
    expect(daemonOwnsGuildChannel("guild", "111", {})).toBe(false);
    expect(daemonOwnsGuildChannel(undefined, "111", undefined)).toBe(true);
  });

  // The caller passes the PARENT id for a known thread, matching how
  // resolveChannelCwd resolves it — a thread inherits its parent's mapping.
  test("a thread resolved to its mapped parent is owned", () => {
    expect(daemonOwnsGuildChannel("guild", "222", MAP)).toBe(true);
  });

  test("the notice names the machine so the operator can pick the other bot", () => {
    const notice = COMMAND_NOTICES.foreignChannel("Benjamins-Mac-mini");
    expect(notice).toContain("Benjamins-Mac-mini");
    expect(notice).toContain("/");
  });
});

// Two machines' bots both answered one message in the `cliproxy quota patrol` thread
// (2026-09-12): the mini's fired on reply_to_bot, the Air's on listen_channel_thread,
// because the trigger rules never excluded each other. Naming a bot picks one.
describe("addressesAnotherBot", () => {
  const SELF = "1512599576207691836";
  const OTHER = "1535097359556673616";
  const msg = (over: Record<string, unknown> = {}) => ({ mentions: [], ...over }) as never;
  const bot = (id: string) => ({ id, username: "b", discriminator: "0", bot: true });
  const human = (id: string) => ({ id, username: "h", discriminator: "0" });

  test("a reply to another bot's message is addressed elsewhere", () => {
    expect(addressesAnotherBot(msg({ referenced_message: { author: bot(OTHER) } }), SELF)).toBe(true);
  });

  test("a reply to our own message is not", () => {
    expect(addressesAnotherBot(msg({ referenced_message: { author: bot(SELF) } }), SELF)).toBe(false);
  });

  test("a reply to a human is not", () => {
    expect(addressesAnotherBot(msg({ referenced_message: { author: human("42") } }), SELF)).toBe(false);
  });

  test("a reply to a webhook post is not — no lane is listening behind it", () => {
    expect(
      addressesAnotherBot(msg({ referenced_message: { author: bot(OTHER), webhook_id: "99" } }), SELF)
    ).toBe(false);
  });

  test("an @-mention of another bot is addressed elsewhere", () => {
    expect(addressesAnotherBot(msg({ mentions: [bot(OTHER)] }), SELF)).toBe(true);
  });

  test("mentioning only humans is not", () => {
    expect(addressesAnotherBot(msg({ mentions: [human("42")] }), SELF)).toBe(false);
  });

  test("a plain message is not", () => {
    expect(addressesAnotherBot(msg({ content: "點呀" }), SELF)).toBe(false);
  });

  test("with no identity yet, a bot reply still counts as someone else's", () => {
    expect(addressesAnotherBot(msg({ referenced_message: { author: bot(OTHER) } }), null)).toBe(true);
  });
});

// 2026/10/02: Benjamin replied to mini's patrol alert inside the Air's infra
// thread. Mini owns neither the thread nor its parent, so the reply spawned a
// lane in the daemon cwd — no context for that channel, and on mini it wedged on
// the trust dialog. A reply to this bot where this machine owns nothing gets a
// one-line pointer instead; everything else is untouched.
describe("deflectsReplyToBot — reply to this bot in a channel this machine does not own", () => {
  const CFG = { channelDirectories: { "111": "/Users/b/Projects/a" }, listenChannels: ["333"] };

  test("deflects a reply in a channel neither mapped nor listened", () => {
    expect(deflectsReplyToBot("reply_to_bot", "guild", "999", CFG)).toBe(true);
  });

  test("answers a reply in a mapped channel (lookupId is the thread parent when known)", () => {
    expect(deflectsReplyToBot("reply_to_bot", "guild", "111", CFG)).toBe(false);
  });

  test("answers a reply in a listen-only channel — that is the documented shared daemon-cwd lane", () => {
    expect(deflectsReplyToBot("reply_to_bot", "guild", "333", CFG)).toBe(false);
  });

  test("an explicit @-mention is a deliberate pick and is never deflected", () => {
    expect(deflectsReplyToBot("mention", "guild", "999", CFG)).toBe(false);
    expect(deflectsReplyToBot("mention_in_content", "guild", "999", CFG)).toBe(false);
  });

  test("a DM (no guild) is never deflected", () => {
    expect(deflectsReplyToBot("reply_to_bot", undefined, "999", CFG)).toBe(false);
  });

  test("no channelDirectories at all still deflects an unlistened channel", () => {
    expect(deflectsReplyToBot("reply_to_bot", "guild", "999", { listenChannels: [] })).toBe(true);
  });
});
