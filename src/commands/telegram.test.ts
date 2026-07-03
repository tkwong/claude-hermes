import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { telegramMessageToInbound, isTelegramAllowed, startTelegramGateway } from "./telegram";
import type { TelegramGatewayConfig } from "./telegram";

describe("telegram gateway mapping", () => {
  test("a group message maps to its groupDirectories cwd + workspace lane", () => {
    const inbound = telegramMessageToInbound(
      {
        message_id: 7,
        chat: { id: -100, type: "supergroup" },
        from: { id: 42, username: "u", first_name: "u" },
        text: "hi",
      },
      { groupDirectories: { "-100": "/p/proj" }, allowedUserIds: [42] },
    );
    expect(inbound?.meta.source).toBe("telegram");
    expect(inbound?.meta.chat_id).toBe("-100");
    expect(inbound?.cwd).toBe("/p/proj");
    expect(inbound?.sessionKey).toContain("workspace:");
  });

  test("isTelegramAllowed fail-closed: empty allowlist rejects everyone", () => {
    expect(isTelegramAllowed(42, { groupDirectories: {}, allowedUserIds: [] })).toBe(false);
    expect(isTelegramAllowed(42, { groupDirectories: {}, allowedUserIds: [42] })).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Durability invariant: offset must NOT advance past a failed sendInbound
// ---------------------------------------------------------------------------

describe("getUpdates offset durability", () => {
  const originalFetch = globalThis.fetch;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-offset-"));
    // Create the hermes dir so writeOffset can succeed (if we let it)
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(tempDir, { recursive: true, force: true });
  });

  /**
   * Build a mock fetch that:
   *   1. Answers getMe once with a minimal bot identity.
   *   2. Answers the first getUpdates with `updates`.
   *   3. On the SECOND getUpdates call, emits SIGINT so the loop exits cleanly
   *      (the loop reads running=false and breaks out of while).
   *   4. Falls back to an empty result for any other call (sendMessage warning).
   */
  function makeMockFetch(updates: unknown[]) {
    let getMeDone = false;
    let getUpdatesCalls = 0;

    return async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
      const url = String(input);

      if (url.includes("/getMe")) {
        getMeDone = true;
        return new Response(
          JSON.stringify({ ok: true, result: { id: 999, username: "testbot", can_read_all_group_messages: false } }),
          { headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("/getUpdates")) {
        getUpdatesCalls++;
        if (getUpdatesCalls === 1) {
          return new Response(JSON.stringify({ ok: true, result: updates }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        // On second call: stop the loop and return empty (loop checks running after await)
        process.emit("SIGINT");
        return new Response(JSON.stringify({ ok: true, result: [] }), {
          headers: { "Content-Type": "application/json" },
        });
      }

      // sendMessage warning reply (best-effort, ignored by gateway)
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        headers: { "Content-Type": "application/json" },
      });
    };
  }

  test("offset is NOT advanced when sendInbound throws (genuine insert failure)", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
    };

    // A DM from allowed user 42 — maps cleanly to an inbound push
    const updates = [
      {
        update_id: 1000,
        message: {
          message_id: 55,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "hello",
        },
      },
    ];

    globalThis.fetch = makeMockFetch(updates) as typeof fetch;

    // sendInbound always throws — simulates a genuine DB insert failure
    const sendInbound = async () => {
      throw new Error("DB insert failed: disk full");
    };

    // Run the gateway; it exits after SIGINT fires on the second getUpdates call
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);

    // The offset file must NOT have been written (or if it exists, offset = 0)
    const offsetPath = join(tempDir, ".claude", "hermes", "telegram-offset.json");
    let persistedOffset: number = 0;
    try {
      const raw = await readFile(offsetPath, "utf8");
      const parsed = JSON.parse(raw) as { offset?: unknown };
      persistedOffset = typeof parsed.offset === "number" ? parsed.offset : 0;
    } catch {
      // File doesn't exist — offset was never written, which is correct
      persistedOffset = 0;
    }

    // update_id 1000 → candidateOffset = 1001; must NOT have been persisted
    expect(persistedOffset).toBe(0);
  });

  // B2 regression: a batch [U1000 (fails to persist), U1001 (succeeds)] must NOT
  // let U1001's success advance the offset past the failed U1000. Telegram never
  // re-delivers an update_id below the offset, so advancing past U1000 loses it
  // forever (and the user was told "⚠️ saved"). The existing tests only cover
  // single-update batches, which is why this slipped.
  test("offset does NOT advance past a failed update when a LATER update in the same batch succeeds", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
    };

    const updates = [
      {
        update_id: 1000,
        message: {
          message_id: 55,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "first (will fail to persist)",
        },
      },
      {
        update_id: 1001,
        message: {
          message_id: 56,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "second (would persist)",
        },
      },
    ];

    globalThis.fetch = makeMockFetch(updates) as typeof fetch;

    // First update's push throws; a LATER update in the SAME batch would succeed.
    let calls = 0;
    const sendInbound = async () => {
      calls++;
      if (calls === 1) throw new Error("DB insert failed: disk full");
      return { seq: 7, inserted: true };
    };

    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);

    const offsetPath = join(tempDir, ".claude", "hermes", "telegram-offset.json");
    let persistedOffset = 0;
    try {
      const raw = await readFile(offsetPath, "utf8");
      const parsed = JSON.parse(raw) as { offset?: unknown };
      persistedOffset = typeof parsed.offset === "number" ? parsed.offset : 0;
    } catch {
      persistedOffset = 0;
    }

    // Must NOT have advanced to 1002 (U1001 + 1). Breaking the batch loop on the
    // first failure leaves the offset un-advanced so the next poll re-delivers.
    expect(persistedOffset).toBe(0);
  });

  test("offset IS advanced when sendInbound returns inserted:false (dedup — durably handled)", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
    };

    const updates = [
      {
        update_id: 2000,
        message: {
          message_id: 66,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "duplicate",
        },
      },
    ];

    globalThis.fetch = makeMockFetch(updates) as typeof fetch;

    // sendInbound returns inserted:false (dedup — row already existed, safe to advance)
    const sendInbound = async () => ({ seq: 7, inserted: false });

    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);

    const offsetPath = join(tempDir, ".claude", "hermes", "telegram-offset.json");
    let persistedOffset: number = 0;
    try {
      const raw = await readFile(offsetPath, "utf8");
      const parsed = JSON.parse(raw) as { offset?: unknown };
      persistedOffset = typeof parsed.offset === "number" ? parsed.offset : 0;
    } catch {
      persistedOffset = 0;
    }

    // update_id 2000 → candidateOffset = 2001; MUST have been persisted
    expect(persistedOffset).toBe(2001);
  });

  test("offset IS advanced when sendInbound succeeds (inserted:true)", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
    };

    const updates = [
      {
        update_id: 3000,
        message: {
          message_id: 77,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "new message",
        },
      },
    ];

    globalThis.fetch = makeMockFetch(updates) as typeof fetch;

    // sendInbound succeeds — no awaitDelivered injected so it resolves immediately
    const sendInbound = async () => ({ seq: 8, inserted: true });

    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);

    const offsetPath = join(tempDir, ".claude", "hermes", "telegram-offset.json");
    let persistedOffset: number = 0;
    try {
      const raw = await readFile(offsetPath, "utf8");
      const parsed = JSON.parse(raw) as { offset?: unknown };
      persistedOffset = typeof parsed.offset === "number" ? parsed.offset : 0;
    } catch {
      persistedOffset = 0;
    }

    // update_id 3000 → candidateOffset = 3001; MUST have been persisted
    expect(persistedOffset).toBe(3001);
  });

  // respondToAllGroupMessages gate: with the flag ON every allowlisted-user group
  // message is handled (no @mention needed); with it OFF the conservative
  // mention/command/reply gate applies. The allowlist still gates WHO either way.
  const nonTriggerGroupUpdate = [
    {
      update_id: 4000,
      message: {
        message_id: 88,
        from: { id: 42, username: "alice", first_name: "Alice" },
        chat: { id: -100, type: "supergroup" },
        text: "just chatting, nothing addressed to the bot",
      },
    },
  ];

  test("respondToAllGroupMessages=true: a non-trigger group message is handled", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: { "-100": "/p/proj" },
      respondToAllGroupMessages: true,
    };
    globalThis.fetch = makeMockFetch(nonTriggerGroupUpdate) as typeof fetch;
    let handled = 0;
    const sendInbound = async () => {
      handled++;
      return { seq: 1, inserted: true };
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);
    expect(handled).toBe(1);
  });

  test("respondToAllGroupMessages=false (default): a non-trigger group message is skipped", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: { "-100": "/p/proj" },
      // respondToAllGroupMessages omitted → conservative mention/command/reply gate
    };
    globalThis.fetch = makeMockFetch(nonTriggerGroupUpdate) as typeof fetch;
    let handled = 0;
    const sendInbound = async () => {
      handled++;
      return { seq: 1, inserted: true };
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);
    expect(handled).toBe(0);
  });
});
