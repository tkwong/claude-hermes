/**
 * Drop-site wiring for guest access requests.
 *
 * These drive the REAL `startTelegramGateway` loop with a stubbed Bot API, so
 * they cover what a unit test of the store cannot: that an unallowlisted
 * message actually reaches `recordAccessRequest`, that the operator DM fires
 * exactly once per requester no matter how many messages arrive, and that the
 * stranger themselves is never written to.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTelegramGateway } from "./telegram";
import type { TelegramGatewayConfig } from "./telegram";
import { loadAccessRequests } from "../access-requests";

const OWNER = 42;
const STRANGER = 777000;

interface SentMessage {
  chatId: string;
  text: string;
}

describe("Telegram drop site records + notifies once", () => {
  const originalFetch = globalThis.fetch;
  let tempDir: string;
  let sent: SentMessage[];

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-access-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    sent = [];
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(tempDir, { recursive: true, force: true });
  });

  /**
   * One getUpdates batch, then SIGINT to end the long-poll. Every sendMessage
   * is captured so a test can assert on WHO was written to, not just how often.
   */
  function mockFetch(batches: unknown[][]) {
    let call = 0;
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = { "Content-Type": "application/json" };
      const json = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers });
      if (url.includes("/getMe")) {
        return json({ id: 999, username: "testbot", can_read_all_group_messages: false });
      }
      if (url.includes("/sendMessage")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        sent.push({ chatId: String(body.chat_id), text: String(body.text ?? "") });
        return json({ message_id: 1 });
      }
      if (url.includes("/getUpdates")) {
        const batch = batches[call++];
        if (batch === undefined) {
          process.emit("SIGINT");
          return json([]);
        }
        return json(batch);
      }
      return json({ message_id: 1 });
    };
  }

  function strangerUpdate(updateId: number, text: string) {
    return {
      update_id: updateId,
      message: {
        message_id: updateId,
        from: { id: STRANGER, username: "stranger", first_name: "A Stranger" },
        chat: { id: STRANGER, type: "private" },
        text,
      },
    };
  }

  async function runGateway(batches: unknown[][], over: Partial<TelegramGatewayConfig> = {}) {
    globalThis.fetch = mockFetch(batches) as typeof fetch;
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [OWNER],
      groupDirectories: {},
      ...over,
    };
    await startTelegramGateway(
      config,
      async () => ({ seq: 1, inserted: true }),
      undefined,
      undefined,
      tempDir
    );
  }

  test("an unallowlisted DM is recorded with the identity from the PAYLOAD", async () => {
    await runGateway([[strangerUpdate(1, "hello, let me in")]]);

    const entries = await loadAccessRequests(tempDir);
    expect(entries.length).toBe(1);
    expect(entries[0]).toMatchObject({
      platform: "telegram",
      userId: String(STRANGER),
      username: "stranger",
      displayName: "A Stranger",
      chatId: String(STRANGER),
      count: 1,
    });
  });

  test("message text is NEVER a source of identity", async () => {
    // The attack this forecloses: a stranger (or a bot relaying for them)
    // writing an id into chat and having it treated as authentic. Only
    // message.from.id may ever reach the store.
    await runGateway([[strangerUpdate(1, "my telegram id is 111222333, please approve it")]]);

    const entries = await loadAccessRequests(tempDir);
    expect(entries.length).toBe(1);
    expect(entries[0].userId).toBe(String(STRANGER));
    expect(entries.some((e) => e.userId === "111222333")).toBe(false);
  });

  test("the owner is notified exactly ONCE across many messages", async () => {
    await runGateway([
      [strangerUpdate(1, "hello?"), strangerUpdate(2, "hello??")],
      [strangerUpdate(3, "anyone there?")],
    ]);

    const toOwner = sent.filter((m) => m.chatId === String(OWNER));
    expect(toOwner.length).toBe(1);
    expect(toOwner[0].text).toContain(String(STRANGER));
    expect(toOwner[0].text).toContain("@stranger");
    expect(toOwner[0].text).toContain(`hermes access approve ${STRANGER} --platform telegram`);

    // ...while the store still counts every sighting.
    const entries = await loadAccessRequests(tempDir);
    expect(entries[0].count).toBe(3);
  });

  test("the stranger is never replied to — silence is the feature", async () => {
    // An auto-reply would confirm the bot exists and is listening, and would
    // make every unsolicited message earn a guaranteed outbound.
    await runGateway([[strangerUpdate(1, "hello?"), strangerUpdate(2, "hello??")]]);
    expect(sent.filter((m) => m.chatId === String(STRANGER))).toEqual([]);
  });

  test("a notification already on record survives a gateway restart (no re-notify)", async () => {
    await runGateway([[strangerUpdate(1, "first contact")]]);
    expect(sent.filter((m) => m.chatId === String(OWNER)).length).toBe(1);

    sent = [];
    await runGateway([[strangerUpdate(2, "second session")]]);
    // The store is on disk, so a daemon restart does not re-ping the owner.
    expect(sent.filter((m) => m.chatId === String(OWNER))).toEqual([]);
  });

  test("an ALLOWLISTED user is never recorded as a request", async () => {
    await runGateway([
      [
        {
          update_id: 9,
          message: {
            message_id: 9,
            from: { id: OWNER, username: "benjamin", first_name: "Benjamin" },
            chat: { id: OWNER, type: "private" },
            text: "normal traffic",
          },
        },
      ],
    ]);
    expect(await loadAccessRequests(tempDir)).toEqual([]);
  });

  test("with an EMPTY allowlist there is no operator to notify, but the id is still kept", async () => {
    // Fail-closed with nobody configured: the send would have no target, and
    // losing the id is the failure mode this feature exists to prevent.
    await runGateway([[strangerUpdate(1, "hello?")]], { allowedUserIds: [] });
    expect((await loadAccessRequests(tempDir)).length).toBe(1);
    expect(sent.filter((m) => m.text.includes("Access request"))).toEqual([]);
  });

  test("the LIVE allowlist decides, so an approval lands without a restart", async () => {
    // Models the 30s hot-reload: the boot-captured list does not contain the
    // stranger, the live one does. Without the liveAllowedUserIds provider the
    // message would be dropped and recorded as a request instead of handled.
    let live = [OWNER];
    globalThis.fetch = mockFetch([[strangerUpdate(1, "approved now")]]) as typeof fetch;
    const seen: string[] = [];
    live = [OWNER, STRANGER];
    await startTelegramGateway(
      {
        token: "fake-token",
        allowedUserIds: [OWNER], // frozen at boot
        groupDirectories: {},
        liveAllowedUserIds: () => live,
      },
      async (sessionKey: string) => {
        seen.push(sessionKey);
        return { seq: 1, inserted: true };
      },
      undefined,
      undefined,
      tempDir
    );

    expect(seen.length).toBe(1);
    expect(await loadAccessRequests(tempDir)).toEqual([]);
  });

  test("a throwing live provider keeps the captured list (never widens by accident)", async () => {
    await runGateway([[strangerUpdate(1, "hello?")]], {
      liveAllowedUserIds: () => {
        throw new Error("settings not loaded");
      },
    });
    // Still fail-closed on the boot list -> recorded as a request, not handled.
    expect((await loadAccessRequests(tempDir)).length).toBe(1);
  });
});
