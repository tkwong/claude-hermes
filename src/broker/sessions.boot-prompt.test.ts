/**
 * Boot-time interactive-prompt surfacing (2026-08-23, the #browser-pool wedge).
 *
 * A cold-spawned lane landed on Claude Code's "Do you trust the files in this
 * folder?" menu. No TTY, no human at the pane → nobody pressed a key, the shim
 * never said hello, the inbox row stayed `pending`, and the channel showed only
 * "⚠️ Message saved". The selector→buttons relay already existed but its ONLY
 * trigger lived in the reply-SLA sweep, which needs a `live` lane that OWES a
 * reply past the SLA — a boot wedge is none of those. Meanwhile the connect
 * watchdogs recycled, and the respawn hit the same dialog: an infinite loop.
 *
 * These tests pin the fix: a second trigger (`surfaceInteractivePrompt`, called
 * from the runner's awaitDelivered-timeout fallback) reusing the SAME arming and
 * posting machinery, relay/pane reads that accept `spawning`, and both
 * connect-timeout recyclers HOLDING while a surfaced answer is outstanding.
 *
 * The tmux spawn is stubbed exactly as in sessions.test.ts — no real `claude`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSessionSupervisor,
  hasInteractiveSelector,
  parseSelectorOptions,
  type SessionSupervisor,
  type TmuxResult,
} from "./sessions";

/** What Claude Code actually renders on a first-ever cwd (bordered dialog). */
const TRUST_DIALOG = [
  "╭──────────────────────────────────────────────────────╮",
  "│ Do you trust the files in this folder?               │",
  "│                                                      │",
  "│ /Users/benjaminwong/Projects/browser-pool            │",
  "│                                                      │",
  "│ ❯ 1. Yes, proceed                                    │",
  "│   2. No, exit                                        │",
  "╰──────────────────────────────────────────────────────╯",
].join("\n");

/** A perfectly ordinary booting pane — no prompt, nothing to surface. */
const BUSY_PANE = "* Thinking… (12s · ↑ 1.2k tokens)\n\n> ";

interface SpawnCall {
  bin: string;
  args: string[];
}

function makeSpawn(paneText: () => string): {
  spawn: (bin: string, args: string[], o: { env?: Record<string, string> }) => TmuxResult;
  calls: SpawnCall[];
  live: Set<string>;
} {
  const calls: SpawnCall[] = [];
  const live = new Set<string>();
  const spawn = (bin: string, args: string[]): TmuxResult => {
    calls.push({ bin, args });
    const sub = args[0];
    if (sub === "has-session") {
      return { status: live.has(args[args.indexOf("-t") + 1]) ? 0 : 1, stdout: "", stderr: "" };
    }
    if (sub === "kill-session") {
      live.delete(args[args.indexOf("-t") + 1]);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (sub === "new-session") {
      live.add(args[args.indexOf("-s") + 1]);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (sub === "display-message") return { status: 0, stdout: "4242\n", stderr: "" };
    if (sub === "capture-pane") return { status: 0, stdout: paneText(), stderr: "" };
    return { status: 0, stdout: "", stderr: "" };
  };
  return { spawn, calls, live };
}

describe("boot-time interactive prompt surfacing", () => {
  let dir: string;
  let registryPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hermes-bootprompt-test-"));
    registryPath = join(dir, "broker-sessions.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function makeSup(
    extra?: Partial<Parameters<typeof createSessionSupervisor>[0]> & { pane?: () => string }
  ): {
    sup: SessionSupervisor;
    calls: SpawnCall[];
    live: Set<string>;
    prompts: Array<{ sk: string; promptText: string; options: unknown[]; armedAt: number }>;
    statuses: Array<{ sk: string; text: string }>;
  } {
    const { pane, ...supExtra } = extra ?? {};
    const { spawn, calls, live } = makeSpawn(pane ?? (() => TRUST_DIALOG));
    const prompts: Array<{ sk: string; promptText: string; options: unknown[]; armedAt: number }> = [];
    const statuses: Array<{ sk: string; text: string }> = [];
    const sup = createSessionSupervisor({
      sockPath: join(dir, "broker.sock"),
      registryPath,
      spawn,
      sweepIntervalMs: 0,
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      breakerThreshold: 3,
      connectTimeoutMs: 10_000,
      nudgeBootGraceMs: 0,
      relayVerifyDelayMs: 0,
      capturePaneText: pane ?? (() => TRUST_DIALOG),
      onPrompt: (sk, promptText, options, armedAt) => prompts.push({ sk, promptText, options, armedAt }),
      onStatus: (sk, text) => statuses.push({ sk, text }),
      ...supExtra,
    });
    return { sup, calls, live, prompts, statuses };
  }

  // --- the parsers already handle the real dialog (guards the fixture) -------

  test("the real trust dialog is a recognised selector with 2 options", () => {
    expect(hasInteractiveSelector(TRUST_DIALOG)).toBe(true);
    const parsed = parseSelectorOptions(TRUST_DIALOG);
    expect(parsed?.options.map((o) => o.keys)).toEqual(["1", "2"]);
    // #69: a numbered menu self-confirms — none of its options may carry Enter.
    expect(parsed?.options.every((o) => !o.enter)).toBe(true);
    expect(hasInteractiveSelector(BUSY_PANE)).toBe(false);
  });

  // --- surfaceInteractivePrompt ---------------------------------------------

  test("surfaces a SPAWNING lane's trust dialog as buttons and arms the relay", async () => {
    const { sup, prompts } = makeSup();
    await sup.ensureSession("workspace:boot", "/tmp/p");
    // The whole point: never promoted to live — no hello ever arrived.
    expect(sup.get("workspace:boot")?.state).toBe("spawning");

    expect(sup.surfaceInteractivePrompt("workspace:boot")).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0].sk).toBe("workspace:boot");
    expect(prompts[0].options).toHaveLength(2);
    const armed = sup.get("workspace:boot")?.relayPending;
    expect(armed).toBeDefined();
    expect(armed?.numbered).toBe(true); // #69
    expect(prompts[0].armedAt).toBe(armed!.since); // buttons carry the arming stamp (#70)
    await sup.shutdown();
  });

  test("no selector on the pane → returns false, arms nothing, posts nothing (saved-ack path)", async () => {
    const { sup, prompts, statuses } = makeSup({ pane: () => BUSY_PANE });
    await sup.ensureSession("workspace:busy", "/tmp/p");
    expect(sup.surfaceInteractivePrompt("workspace:busy")).toBe(false);
    expect(sup.get("workspace:busy")?.relayPending).toBeUndefined();
    expect(prompts).toHaveLength(0);
    expect(statuses).toHaveLength(0);
    await sup.shutdown();
  });

  test("unknown lane, and a lane whose tmux is gone, both return false", async () => {
    const { sup, live } = makeSup();
    expect(sup.surfaceInteractivePrompt("workspace:nope")).toBe(false);
    await sup.ensureSession("workspace:vanish", "/tmp/p");
    live.clear(); // tmux died between spawn and the timeout
    expect(sup.surfaceInteractivePrompt("workspace:vanish")).toBe(false);
    await sup.shutdown();
  });

  test("a second call is idempotent — true, but no duplicate buttons for the same prompt", async () => {
    const { sup, prompts } = makeSup();
    await sup.ensureSession("workspace:twice", "/tmp/p");
    expect(sup.surfaceInteractivePrompt("workspace:twice")).toBe(true);
    expect(sup.surfaceInteractivePrompt("workspace:twice")).toBe(true);
    expect(prompts).toHaveLength(1);
    await sup.shutdown();
  });

  test("#72: an unparseable prompt still surfaces — as text, never silently armed", async () => {
    // Matches a selector signature but yields no structured options.
    const { sup, prompts, statuses } = makeSup({ pane: () => "Overwrite the file? (y/n)" });
    await sup.ensureSession("workspace:yn", "/tmp/p");
    expect(sup.surfaceInteractivePrompt("workspace:yn")).toBe(true);
    // (y/n) parses into Yes/No buttons, so this one goes through onPrompt...
    expect(prompts).toHaveLength(1);
    expect(sup.get("workspace:yn")?.relayPending?.numbered).toBe(false); // y/n needs Enter

    // ...and a signature with genuinely no options falls back to onStatus.
    const b = makeSup({ pane: () => "Enter to confirm \u00b7 Esc to cancel" });
    await b.sup.ensureSession("workspace:esc", "/tmp/p");
    expect(b.sup.surfaceInteractivePrompt("workspace:esc")).toBe(true);
    expect(b.prompts).toHaveLength(0);
    expect(b.statuses.some((s) => s.text.startsWith("⚠️"))).toBe(true);
    expect(b.sup.get("workspace:esc")?.relayPending).toBeDefined();
    await b.sup.shutdown();
    await sup.shutdown();
    void statuses;
  });

  // --- the relay must actually reach a spawning lane's pane -----------------

  test("relaySelectorKeys drives a SPAWNING lane (button click reaches the dialog)", async () => {
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup } = makeSup({
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });
    await sup.ensureSession("workspace:click", "/tmp/p");
    expect(sup.surfaceInteractivePrompt("workspace:click")).toBe(true);

    expect(sup.relaySelectorKeys("workspace:click", "1", false)).toBe(true);
    // #69: a numbered menu self-confirms — no trailing Enter, or "1" then Enter
    // would answer the dialog AND submit an empty prompt behind it.
    expect(sent).toEqual([{ keys: "1", enter: false }]);
    expect(sup.get("workspace:click")?.relayPending).toBeUndefined(); // disarmed
    await sup.shutdown();
  });

  test("tryRelayInbound: a typed answer reaches a SPAWNING lane, without Enter for a digit", async () => {
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup } = makeSup({
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });
    await sup.ensureSession("workspace:typed", "/tmp/p");
    expect(sup.surfaceInteractivePrompt("workspace:typed")).toBe(true);
    const armedAt = sup.get("workspace:typed")!.relayPending!.since;

    // #70: the row that TRIGGERED the boot (it predates arming) is not the answer.
    expect(sup.tryRelayInbound("workspace:typed", "hey, are you there?", armedAt - 1)).toBe(false);
    expect(sent).toHaveLength(0);
    expect(sup.get("workspace:typed")?.relayPending).toBeDefined();

    // A message typed AFTER the buttons went out is.
    expect(sup.tryRelayInbound("workspace:typed", "1", armedAt + 1)).toBe(true);
    expect(sent).toEqual([{ keys: "1", enter: false }]);
    await sup.shutdown();
  });

  test("capturePane reads a SPAWNING lane, so /peek is not blind during a boot wedge", async () => {
    const { sup, live } = makeSup();
    await sup.ensureSession("workspace:peek", "/tmp/p");
    expect(sup.get("workspace:peek")?.state).toBe("spawning");
    expect(sup.capturePane("workspace:peek")).toContain("Do you trust the files");
    // Still null when there is genuinely no pane to read.
    live.clear();
    expect(sup.capturePane("workspace:peek")).toBeNull();
    expect(sup.capturePane("workspace:unknown")).toBeNull();
    await sup.shutdown();
  });

  test("a backoff lane stays excluded from the relay and the pane read", async () => {
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup } = makeSup({
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });
    await sup.ensureSession("workspace:bo", "/tmp/p");
    const e = sup.get("workspace:bo")!;
    e.relayPending = { since: 1, promptTail: "❯ 1. Yes", numbered: true };
    e.state = "backoff"; // no pane behind it — sending keys would go nowhere
    expect(sup.relaySelectorKeys("workspace:bo", "1", false)).toBe(false);
    expect(sup.tryRelayInbound("workspace:bo", "1", 999_999)).toBe(false);
    expect(sup.capturePane("workspace:bo")).toBeNull();
    expect(sent).toHaveLength(0);
    expect(sup.surfaceInteractivePrompt("workspace:bo")).toBe(false);
    await sup.shutdown();
  });

  // --- the recyclers must not respawn into the same dialog -------------------

  test("the sweep HOLDS a spawning lane at a surfaced prompt, then recycles past relayBoundMs", async () => {
    let clock = 5_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      connectTimeoutMs: 10_000,
      relayBoundMs: 600_000,
      staleLanePongMs: 90_000,
    });
    await sup.ensureSession("workspace:hold", "/tmp/p");
    const kills0 = calls.filter((c) => c.args[0] === "kill-session").length;
    expect(sup.surfaceInteractivePrompt("workspace:hold")).toBe(true);

    // Well past connectTimeoutMs: without the hold this recycles (and the respawn
    // lands on the same dialog — the 2026-08-23 loop).
    clock += 100_000;
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(kills0);
    expect(sup.get("workspace:hold")?.state).toBe("spawning");
    expect(sup.get("workspace:hold")?.relayPending).toBeDefined();

    // Nobody ever clicks → past relayBoundMs the hold releases and the normal
    // connect-timeout recycle proceeds. The wedge is held open, not forever.
    clock += 600_001;
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(kills0);
    expect(sup.get("workspace:hold")?.relayPending).toBeUndefined();
    await sup.shutdown();
  });

  test("answering the prompt lets the lane recycle normally again (hold is not sticky)", async () => {
    let clock = 5_000_000;
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      connectTimeoutMs: 10_000,
      relayBoundMs: 600_000,
      staleLanePongMs: 90_000,
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });
    await sup.ensureSession("workspace:answered", "/tmp/p");
    const kills0 = calls.filter((c) => c.args[0] === "kill-session").length;
    sup.surfaceInteractivePrompt("workspace:answered");
    sup.relaySelectorKeys("workspace:answered", "1", false); // human clicks Yes
    expect(sup.get("workspace:answered")?.relayPending).toBeUndefined();

    // If claude STILL never says hello after the answer, the ordinary watchdog
    // has to take over — otherwise a genuinely dead boot would sit forever.
    clock += 100_000;
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(kills0);
    await sup.shutdown();
  });

  test("the one-shot connect watchdog also holds instead of respawning into the dialog", async () => {
    // Real timers here: this path is a setTimeout(connectTimeoutMs), not the sweep.
    const { sup, calls } = makeSup({ connectTimeoutMs: 25, relayBoundMs: 600_000 });
    await sup.ensureSession("workspace:oneshot", "/tmp/p");
    const kills0 = calls.filter((c) => c.args[0] === "kill-session").length;
    expect(sup.surfaceInteractivePrompt("workspace:oneshot")).toBe(true);
    await new Promise((r) => setTimeout(r, 120)); // let the watchdog fire
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(kills0);
    expect(sup.get("workspace:oneshot")?.state).toBe("spawning");
    await sup.shutdown();
  });

  test("without a surfaced prompt the one-shot watchdog recycles exactly as before", async () => {
    const { sup, calls } = makeSup({ connectTimeoutMs: 25, pane: () => BUSY_PANE });
    await sup.ensureSession("workspace:norm", "/tmp/p");
    const kills0 = calls.filter((c) => c.args[0] === "kill-session").length;
    await new Promise((r) => setTimeout(r, 120));
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(kills0);
    await sup.shutdown();
  });
});
