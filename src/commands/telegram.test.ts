import { describe, expect, test } from "bun:test";
import { telegramMessageToInbound, isTelegramAllowed } from "./telegram";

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
