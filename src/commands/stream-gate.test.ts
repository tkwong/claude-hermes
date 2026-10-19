import { describe, expect, test } from "bun:test";
import { streamEnabledFor } from "./stream-gate";

const none = { discord: {}, telegram: {} };

describe("streamEnabledFor", () => {
  test("Discord and Telegram chats stream by default with zero config", () => {
    expect(streamEnabledFor(none, "111", undefined, "discord")).toBe(true);
    expect(streamEnabledFor(none, "-100", undefined, "telegram")).toBe(true);
  });

  test("streamOptOut switches a chat off on its own platform only", () => {
    const s = { discord: { streamOptOut: ["111"] }, telegram: { streamOptOut: ["-100"] } };
    expect(streamEnabledFor(s, "111", undefined, "discord")).toBe(false);
    expect(streamEnabledFor(s, "-100", undefined, "telegram")).toBe(false);
    expect(streamEnabledFor(s, "222", undefined, "discord")).toBe(true);
    expect(
      streamEnabledFor({ discord: {}, telegram: { streamOptOut: ["111"] } }, "111", undefined, "discord")
    ).toBe(true);
  });

  test("a thread follows its parent's opt-out", () => {
    const s = { discord: { streamOptOut: ["222"] }, telegram: {} };
    expect(streamEnabledFor(s, "333", "222", "discord")).toBe(false);
    expect(streamEnabledFor(s, "333", "444", "discord")).toBe(true);
  });

  test("Mattermost never streams", () => {
    expect(streamEnabledFor(none, "mm1", undefined, "mattermost")).toBe(false);
  });
});
