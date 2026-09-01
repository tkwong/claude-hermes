/**
 * The runner half of the 2026-08-23 boot-wedge fix.
 *
 * `awaitDelivered timeout` is the ONLY signal a boot wedge emits: the lane is
 * sitting at Claude Code's trust dialog, so the shim never says hello, the row
 * stays `pending`, and the reply-SLA sweep (which needs a LIVE lane with an OWED
 * row) can never see it. So this is where we ask the broker to look at the pane.
 *
 * Two outcomes, both pinned here: a prompt was found and posted as buttons → stay
 * quiet (the operator already has something clickable; a "Message saved" line on
 * top is noise), or no prompt → the pre-existing saved-ack, byte for byte.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmWithRetry } from "../tests/helpers/rm-with-retry";

const ORIG_CWD = process.cwd();

/** Broker mode on, everything else inert — the runner must take the lane path. */
const SETTINGS = {
  model: "",
  api: "",
  fallback: { model: "", api: "" },
  agentic: { enabled: false, defaultMode: "implementation", modes: [] },
  timezone: "UTC",
  timezoneOffsetMinutes: 0,
  heartbeat: { enabled: false, interval: 15, prompt: "", excludeWindows: [], forwardToTelegram: false },
  telegram: { token: "", allowedUserIds: [] },
  discord: { token: "", allowedUserIds: [], listenChannels: [], useBrokerSessions: true },
  security: { level: "moderate", allowedTools: [], disallowedTools: [] },
  stt: { baseUrl: "", model: "" },
};

let tmpProj: string;
let runner: typeof import("./runner");

describe("awaitDelivered timeout surfaces a boot-time TUI prompt (2026-08-23)", () => {
  beforeAll(async () => {
    tmpProj = mkdtempSync(join(tmpdir(), "hermes-bootprompt-runner-"));
    process.chdir(tmpProj);
    mkdirSync(join(tmpProj, ".claude", "hermes", "logs"), { recursive: true });
    writeFileSync(join(tmpProj, ".claude", "hermes", "settings.json"), JSON.stringify(SETTINGS, null, 2));
    const config = await import("./config");
    await config.loadSettings();
    runner = await import("./runner");
  });

  afterAll(async () => {
    runner.setBrokerIpc(null);
    const { resetSharedDbCache } = await import("./state/shared-db");
    await resetSharedDbCache();
    process.chdir(ORIG_CWD);
    await rmWithRetry(tmpProj);
  });

  afterEach(() => runner.setBrokerIpc(null));

  function mockIpc(surfacePrompt: (sk: string) => boolean, seen: string[]) {
    return {
      sendInbound: async () => ({ seq: 1, inserted: true }),
      awaitDelivered: async () => {
        throw new Error("awaitDelivered timeout after 20000ms");
      },
      surfacePrompt: (sk: string) => {
        seen.push(sk);
        return surfacePrompt(sk);
      },
      close: async () => {},
      sockPath: "/tmp/fake.sock",
    };
  }

  test("prompt surfaced → ack-only sentinel, no second 'Message saved' line", async () => {
    const seen: string[] = [];
    runner.setBrokerIpc(mockIpc(() => true, seen) as never);

    const r = await runner.runUserMessage("bp-surfaced", "hello", undefined, undefined, "discord");
    expect(seen).toHaveLength(1); // the broker WAS asked to look at the pane
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe(""); // sentinel: discord.ts skips sendMessage
  });

  test("no prompt on the pane → the saved-ack is preserved exactly", async () => {
    const seen: string[] = [];
    runner.setBrokerIpc(mockIpc(() => false, seen) as never);

    const r = await runner.runUserMessage("bp-plain", "hello", undefined, undefined, "discord");
    expect(seen).toHaveLength(1);
    expect(r.stdout).toBe("⚠️ Message saved — will answer when the session recovers.");
  });

  test("a throwing surfacePrompt must not lose the saved-ack", async () => {
    const seen: string[] = [];
    runner.setBrokerIpc(
      mockIpc(() => {
        throw new Error("broker went away");
      }, seen) as never,
    );

    const r = await runner.runUserMessage("bp-throws", "hello", undefined, undefined, "discord");
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("session recovers");
  });

  test("an ipc with no surfacePrompt at all still degrades to the saved-ack", async () => {
    // Guards the older shape: the field is optional on the wire.
    runner.setBrokerIpc({
      sendInbound: async () => ({ seq: 1, inserted: true }),
      awaitDelivered: async () => {
        throw new Error("awaitDelivered timeout after 20000ms");
      },
      close: async () => {},
      sockPath: "/tmp/fake.sock",
    } as never);

    const r = await runner.runUserMessage("bp-legacy", "hello", undefined, undefined, "discord");
    expect(r.stdout).toContain("session recovers");
  });

  test("a non-timeout broker error never consults the pane (unchanged path)", async () => {
    const seen: string[] = [];
    runner.setBrokerIpc({
      sendInbound: async () => {
        throw new Error("DB exploded");
      },
      awaitDelivered: async () => {},
      surfacePrompt: (sk: string) => {
        seen.push(sk);
        return true;
      },
      close: async () => {},
      sockPath: "/tmp/fake.sock",
    } as never);

    const r = await runner.runUserMessage("bp-other", "hello", undefined, undefined, "discord");
    expect(seen).toHaveLength(0);
    expect(r.stdout).toContain("session recovers");
  });
});
