import { describe, expect, test } from "bun:test";
import { hostname } from "node:os";
import { createForwardGate } from "./forward-cooldown";

interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface ForwardDiscordResultOptions {
  allowedUserIds: string[];
  label: string;
  result: CommandResult;
  sendToChannel?: (channelId: string, text: string) => Promise<void>;
  sendToUser?: (userId: string, text: string) => Promise<void>;
  statusChannelId?: string;
  gate?: ReturnType<typeof createForwardGate> | null;
}

interface StartModule {
  forwardDiscordResult?: (
    options: ForwardDiscordResultOptions
  ) => Promise<"channel" | "dm" | "skip" | "suppressed">;
  machineTag?: (label: string) => string;
}

async function loadForwardDiscordResult() {
  const mod = (await import("./start")) as unknown as StartModule;
  expect(typeof mod.forwardDiscordResult).toBe("function");
  if (typeof mod.forwardDiscordResult !== "function") {
    throw new Error("src/commands/start.ts must export forwardDiscordResult()");
  }
  return mod.forwardDiscordResult;
}

function failure(stderr: string): CommandResult {
  return { exitCode: 1, stdout: "", stderr };
}

function success(stdout: string): CommandResult {
  return { exitCode: 0, stdout, stderr: "" };
}

describe("start discord forwarding regression", () => {
  test("statusChannelId forwards to the configured channel exactly once", async () => {
    const forwardDiscordResult = await loadForwardDiscordResult();
    const channelCalls: Array<{ channelId: string; text: string }> = [];
    const dmCalls: Array<{ userId: string; text: string }> = [];

    await forwardDiscordResult({
      allowedUserIds: ["user-1", "user-2"],
      label: "heartbeat",
      result: success("all green"),
      sendToChannel: async (channelId, text) => {
        channelCalls.push({ channelId, text });
      },
      sendToUser: async (userId, text) => {
        dmCalls.push({ userId, text });
      },
      statusChannelId: "channel-123",
    });

    expect(channelCalls).toEqual([{ channelId: "channel-123", text: "[heartbeat]\nall green" }]);
    expect(dmCalls).toEqual([]);
  });

  test("missing statusChannelId falls back to DMing every allowed user", async () => {
    const forwardDiscordResult = await loadForwardDiscordResult();
    const channelCalls: Array<{ channelId: string; text: string }> = [];
    const dmCalls: Array<{ userId: string; text: string }> = [];

    await forwardDiscordResult({
      allowedUserIds: ["user-1", "user-2"],
      label: "job/demo",
      result: success("done"),
      sendToChannel: async (channelId, text) => {
        channelCalls.push({ channelId, text });
      },
      sendToUser: async (userId, text) => {
        dmCalls.push({ userId, text });
      },
    });

    expect(channelCalls).toEqual([]);
    expect(dmCalls).toEqual([
      { userId: "user-1", text: "[job/demo]\ndone" },
      { userId: "user-2", text: "[job/demo]\ndone" },
    ]);
  });

  test("unavailable Discord delivery paths skip forwarding", async () => {
    const forwardDiscordResult = await loadForwardDiscordResult();
    const channelCalls: Array<{ channelId: string; text: string }> = [];
    const dmCalls: Array<{ userId: string; text: string }> = [];

    await Promise.resolve(
      forwardDiscordResult({
        allowedUserIds: [],
        label: "status",
        result: success("idle"),
        sendToChannel: async (channelId, text) => {
          channelCalls.push({ channelId, text });
        },
        sendToUser: async (userId, text) => {
          dmCalls.push({ userId, text });
        },
      })
    );

    expect(channelCalls).toEqual([]);
    expect(dmCalls).toEqual([]);
  });
});

/**
 * Regression for the 2026-08-19 alert flood: a permanently-failing heartbeat
 * forwarded one `error (exit 1): …` per interval to every server, forever.
 */
describe("forwardDiscordResult error cooldown", () => {
  const STALE = "No conversation found with session ID: 19fc14fb-9a6d-4af7-a5c6-a20e2cb29da1";

  function collector() {
    const sent: string[] = [];
    return {
      sent,
      sendToChannel: async (_channelId: string, text: string) => {
        sent.push(text);
      },
    };
  }

  test("the first failure is delivered, the second identical one is suppressed", async () => {
    const forwardDiscordResult = await loadForwardDiscordResult();
    const { sent, sendToChannel } = collector();
    const gate = createForwardGate(30 * 60_000);

    const first = await forwardDiscordResult({
      allowedUserIds: [],
      label: "heartbeat",
      result: failure(STALE),
      sendToChannel,
      statusChannelId: "channel-123",
      gate,
    });
    const second = await forwardDiscordResult({
      allowedUserIds: [],
      label: "heartbeat",
      result: failure(STALE),
      sendToChannel,
      statusChannelId: "channel-123",
      gate,
    });

    expect(first).toBe("channel");
    expect(second).toBe("suppressed");
    expect(sent).toEqual([`[heartbeat] error (exit 1): ${STALE}`]);
  });

  test("a suppressed result is not sent to DMs either", async () => {
    const forwardDiscordResult = await loadForwardDiscordResult();
    const dmCalls: string[] = [];
    const sendToUser = async (_userId: string, text: string) => {
      dmCalls.push(text);
    };
    const gate = createForwardGate(30 * 60_000);

    await forwardDiscordResult({
      allowedUserIds: ["user-1"],
      label: "heartbeat",
      result: failure(STALE),
      sendToUser,
      gate,
    });
    const second = await forwardDiscordResult({
      allowedUserIds: ["user-1"],
      label: "heartbeat",
      result: failure(STALE),
      sendToUser,
      gate,
    });

    expect(second).toBe("suppressed");
    expect(dmCalls.length).toBe(1);
  });

  test("exit 0 is never gated — success forwarding is byte-identical", async () => {
    const forwardDiscordResult = await loadForwardDiscordResult();
    const { sent, sendToChannel } = collector();
    const gate = createForwardGate(30 * 60_000);

    for (let i = 0; i < 5; i++) {
      const outcome = await forwardDiscordResult({
        allowedUserIds: [],
        label: "heartbeat",
        result: success("HEARTBEAT_OK"),
        sendToChannel,
        statusChannelId: "channel-123",
        gate,
      });
      expect(outcome).toBe("channel");
    }
    expect(sent).toEqual(Array(5).fill("[heartbeat]\nHEARTBEAT_OK"));
  });

  test("no gate means no gating — behaviour is unchanged for callers that omit it", async () => {
    const forwardDiscordResult = await loadForwardDiscordResult();
    const { sent, sendToChannel } = collector();

    for (let i = 0; i < 3; i++) {
      await forwardDiscordResult({
        allowedUserIds: [],
        label: "heartbeat",
        result: failure(STALE),
        sendToChannel,
        statusChannelId: "channel-123",
      });
    }
    expect(sent.length).toBe(3);
  });

  test("an undeliverable result does not burn the cooldown", async () => {
    const forwardDiscordResult = await loadForwardDiscordResult();
    const gate = createForwardGate(30 * 60_000);

    // No channel, no allowed users -> "skip". This must NOT open a streak,
    // otherwise the first alert after the channel is configured is swallowed.
    const skipped = await forwardDiscordResult({
      allowedUserIds: [],
      label: "heartbeat",
      result: failure(STALE),
      gate,
    });
    expect(skipped).toBe("skip");

    const { sent, sendToChannel } = collector();
    const outcome = await forwardDiscordResult({
      allowedUserIds: [],
      label: "heartbeat",
      result: failure(STALE),
      sendToChannel,
      statusChannelId: "channel-123",
      gate,
    });
    expect(outcome).toBe("channel");
    expect(sent.length).toBe(1);
  });
});

describe("machineTag", () => {
  async function loadMachineTag() {
    const mod = (await import("./start")) as unknown as StartModule;
    if (typeof mod.machineTag !== "function") {
      throw new Error("src/commands/start.ts must export machineTag()");
    }
    return mod.machineTag;
  }

  const expectedHost = hostname().replace(/\.local$/i, "");

  test("suffixes a label with the machine name", async () => {
    const machineTag = await loadMachineTag();
    expect(machineTag("heartbeat")).toBe(`heartbeat @ ${expectedHost}`);
  });

  test("falls back to the bare machine name for an empty label", async () => {
    // The heartbeat used to forward with label "", which made
    // formatForwardedResult drop the bracket entirely — a wall of identical
    // `error (exit 1)` lines with nothing identifying the host. Never again.
    const machineTag = await loadMachineTag();
    expect(machineTag("")).toBe(expectedHost);
    expect(machineTag("")).not.toBe("");
  });

  test("strips the macOS .local suffix", async () => {
    const machineTag = await loadMachineTag();
    expect(machineTag("job")).not.toMatch(/\.local$/i);
  });

  test("is stable across calls so the cooldown dedup key holds", async () => {
    const machineTag = await loadMachineTag();
    expect(machineTag("heartbeat")).toBe(machineTag("heartbeat"));
  });
});
