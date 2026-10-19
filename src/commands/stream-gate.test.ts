import { describe, expect, test } from "bun:test";
import { streamEnabledFor } from "./stream-gate";

const base = {
  discord: { streamChannels: [] as string[], streamByDefault: true },
  telegram: { streamChannels: [] as string[] },
};

describe("streamEnabledFor", () => {
  test("Discord chats stream by default without being listed", () => {
    expect(streamEnabledFor(base, "111", undefined, "discord")).toBe(true);
  });

  test("Discord default can be switched off, falling back to the opt-in list", () => {
    const off = { ...base, discord: { streamChannels: ["222"], streamByDefault: false } };
    expect(streamEnabledFor(off, "111", undefined, "discord")).toBe(false);
    expect(streamEnabledFor(off, "222", undefined, "discord")).toBe(true);
    // A thread inherits its parent's opt-in.
    expect(streamEnabledFor(off, "333", "222", "discord")).toBe(true);
  });

  test("Telegram stays opt-in even when the Discord default is on", () => {
    expect(streamEnabledFor(base, "-100", undefined, "telegram")).toBe(false);
    const listed = { ...base, telegram: { streamChannels: ["-100"] } };
    expect(streamEnabledFor(listed, "-100", undefined, "telegram")).toBe(true);
  });

  test("Mattermost never streams by default", () => {
    expect(streamEnabledFor(base, "mm1", undefined, "mattermost")).toBe(false);
  });
});
