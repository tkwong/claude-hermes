/**
 * Session supervisor tests. The tmux spawn is STUBBED (injected via
 * SessionSupervisorOptions.spawn) so no real interactive `claude` is launched —
 * its --dangerously-load-development-channels confirmation prompt is interactive
 * and would block. We assert the spawn argv, the spawning->live promotion via
 * markPong, automatic-recycle backoff/breaker accounting, manual-recycle breaker
 * clearing, read-only mintToken for a live lane, and injective tmux naming.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  argv0Summary,
  buildChannelOnlyMcpConfig,
  channelPluginDir,
  claudeCommandTreeRoots,
  compareVersionDirs,
  composerText,
  createSessionSupervisor,
  descendantPids,
  distillFrame,
  hasInteractiveSelector,
  installChannelShim,
  installedShimSha,
  parsePsTable,
  parseSelectorOptions,
  parseTopMem,
  recycleReasonCategory,
  sanitizeTmuxName,
  sessionUuidFor,
  transcriptMtimeMs,
  transcriptAssistantTextMs,
  transcriptWorkMs,
  transcriptPathFor,
  type ProcRow,
  type SessionSupervisor,
  type TmuxResult,
} from "./sessions";
import { lastActualWorkMs, paneUpstreamBlock } from "./transcript-activity";
import { createActivityFeed } from "../commands/activity-feed";

test("transcriptPathFor uses the [^a-zA-Z0-9]→- encoder; transcriptMtimeMs reads mtime or null", () => {
  const home = mkdtempSync(join(tmpdir(), "hermes-tx-"));
  const cwd = "/Users/x/Projects/my-repo";
  const uuid = "abc123";
  const p = transcriptPathFor(cwd, uuid, home);
  expect(p).toBe(join(home, ".claude", "projects", "-Users-x-Projects-my-repo", "abc123.jsonl"));
  expect(transcriptMtimeMs(cwd, uuid, home)).toBeNull(); // no file yet
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, "{}\n");
  const t = Math.floor(Date.UTC(2026, 0, 1) / 1000);
  utimesSync(p, t, t);
  expect(transcriptMtimeMs(cwd, uuid, home)).toBe(t * 1000);
  rmSync(home, { recursive: true, force: true });
});

test("transcriptWorkMs uses a bounded 512KiB tail, ignores queue writes, and keeps prose semantics separate", () => {
  const home = mkdtempSync(join(tmpdir(), "hermes-work-tail-"));
  const cwd = "/tmp/work-tail";
  const uuid = "test-work";
  const p = transcriptPathFor(cwd, uuid, home);
  const row = (type: string, timestamp: string, content: unknown) =>
    JSON.stringify({ type, timestamp, message: { content } });
  try {
    expect(transcriptWorkMs(cwd, uuid, home)).toBeNull();
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, "");
    expect(transcriptWorkMs(cwd, uuid, home)).toBeNull();
    const old = row("assistant", "2026-10-06T00:00:00.000Z", [{ type: "text", text: "old answer" }]);
    const queue = JSON.stringify({
      type: "queue-operation",
      timestamp: "2026-10-06T02:00:00.000Z",
      content: "x".repeat(600 * 1024),
    });
    writeFileSync(p, `${old}\n${queue}\n`);
    expect(transcriptWorkMs(cwd, uuid, home)).toBeNull(); // old answer is OUTSIDE the tail
    const returned = row("user", "2026-10-06T01:00:00.000Z", [
      { type: "tool_result", tool_use_id: "tool-1", content: "" },
    ]);
    const prompt = row("user", "2026-10-06T02:00:00.000Z", [{ type: "text", text: "new follow-up" }]);
    writeFileSync(p, `${old}\n${queue}\n${returned}\n${prompt}\n{"type":"queue-operation"`);
    expect(transcriptWorkMs(cwd, uuid, home)).toBe(Date.parse("2026-10-06T01:00:00.000Z"));
    expect(transcriptAssistantTextMs(cwd, uuid, home)).toBeNull(); // tool result is not a written answer
    const prose = row("assistant", "2026-10-06T01:30:00.000Z", [{ type: "text", text: "answer" }]);
    writeFileSync(p, `${prose}\n${prompt}\n`);
    expect(transcriptWorkMs(cwd, uuid, home)).toBe(Date.parse("2026-10-06T01:30:00.000Z"));
    expect(transcriptAssistantTextMs(cwd, uuid, home)).toBe(Date.parse("2026-10-06T01:30:00.000Z"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

describe("buildChannelOnlyMcpConfig (the escape hatch --strict-mcp-config needs)", () => {
  /** A fake ~ holding one cached plugin version. Returns [home, pluginDir]. */
  function fakeHome(version: string, mcpJson: string | null): [string, string] {
    const home = mkdtempSync(join(tmpdir(), "hermes-plug-"));
    const dir = join(home, ".claude", "plugins", "cache", "claude-plugins-official", "discord", version);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "server.ts"), "// shim\n"); // what marks a dir as usable
    if (mcpJson !== null) writeFileSync(join(dir, ".mcp.json"), mcpJson);
    return [home, dir];
  }

  test("copies the plugin's own server spec with ${CLAUDE_PLUGIN_ROOT} resolved", () => {
    const [home, dir] = fakeHome(
      "0.0.4",
      '{"mcpServers":{"discord":{"command":"bun","args":["run","--cwd","${CLAUDE_PLUGIN_ROOT}","--silent","start"]}}}'
    );
    const json = buildChannelOnlyMcpConfig("discord@claude-plugins-official", home);
    expect(json).toBeTruthy();
    const parsed = JSON.parse(json!) as { mcpServers: Record<string, { command: string; args: string[] }> };
    // Exactly one server: that is the whole point — everything else stays suppressed.
    expect(Object.keys(parsed.mcpServers)).toEqual(["discord"]);
    expect(parsed.mcpServers.discord.command).toBe("bun");
    // claude only expands ${CLAUDE_PLUGIN_ROOT} for plugin-loaded servers, so an
    // unresolved token here would mean a --cwd that does not exist.
    expect(json).not.toContain("${CLAUDE_PLUGIN_ROOT}");
    expect(parsed.mcpServers.discord.args).toContain(dir);
    rmSync(home, { recursive: true, force: true });
  });

  test("picks the highest version numerically, matching the dir the shim is installed into", () => {
    const [home] = fakeHome(
      "9.0.0",
      '{"mcpServers":{"discord":{"command":"bun","args":["${CLAUDE_PLUGIN_ROOT}"]}}}'
    );
    const newer = join(home, ".claude", "plugins", "cache", "claude-plugins-official", "discord", "10.0.0");
    mkdirSync(newer, { recursive: true });
    writeFileSync(join(newer, "server.ts"), "// shim\n");
    writeFileSync(
      join(newer, ".mcp.json"),
      '{"mcpServers":{"discord":{"command":"bun","args":["${CLAUDE_PLUGIN_ROOT}"]}}}'
    );
    // A plain string sort would call "10.0.0" < "9.0.0" and point the lane at the
    // stale copy while claude loads the new one.
    expect(channelPluginDir("discord@claude-plugins-official", home)).toBe(newer);
    expect(buildChannelOnlyMcpConfig("discord@claude-plugins-official", home)).toContain(newer);
    rmSync(home, { recursive: true, force: true });
  });

  test("returns null when the plugin is absent, unreadable, unparseable, or has no servers", () => {
    const missing = mkdtempSync(join(tmpdir(), "hermes-plug-"));
    expect(channelPluginDir("discord@claude-plugins-official", missing)).toBeNull();
    expect(buildChannelOnlyMcpConfig("discord@claude-plugins-official", missing)).toBeNull();
    rmSync(missing, { recursive: true, force: true });

    for (const bad of [null, "{ not json", "{}", '{"mcpServers":{}}']) {
      const [home] = fakeHome("0.0.4", bad);
      expect(buildChannelOnlyMcpConfig("discord@claude-plugins-official", home)).toBeNull();
      rmSync(home, { recursive: true, force: true });
    }

    // A malformed plugin id can't name a cache dir either.
    const [ok] = fakeHome("0.0.4", '{"mcpServers":{"discord":{"command":"bun"}}}');
    expect(channelPluginDir("discord", ok)).toBeNull();
    rmSync(ok, { recursive: true, force: true });
  });

  test("installs all shim modules byte-identically and preserves the vendor backup", () => {
    const [home, dir] = fakeHome("0.0.4", null);
    const shimPath = join(import.meta.dir, "..", "shim", "channel-shim.ts");
    const moduleNames = [
      "channel-shim.ts",
      "completion-verifier.ts",
      "transcript-evidence.ts",
      "task-stop-policy.ts",
    ];

    expect(installChannelShim(shimPath, "discord@claude-plugins-official", home)).toBe(
      join(dir, "server.ts")
    );
    const firstHash = installedShimSha(home);
    expect(readFileSync(join(dir, "server.ts.orig-backup"), "utf8")).toBe("// shim\n");
    for (const name of moduleNames) {
      const installedName = name === "channel-shim.ts" ? "server.ts" : name;
      expect(readFileSync(join(dir, installedName))).toEqual(
        readFileSync(join(import.meta.dir, "..", "shim", name))
      );
    }

    installChannelShim(shimPath, "discord@claude-plugins-official", home);
    expect(installedShimSha(home)).toBe(firstHash);
    expect(readFileSync(join(dir, "server.ts.orig-backup"), "utf8")).toBe("// shim\n");
    rmSync(home, { recursive: true, force: true });
  });

  test("changing only one installed verifier module changes the shim fingerprint", () => {
    const [home, dir] = fakeHome("0.0.4", null);
    const shimPath = join(import.meta.dir, "..", "shim", "channel-shim.ts");
    installChannelShim(shimPath, "discord@claude-plugins-official", home);
    const before = installedShimSha(home);

    writeFileSync(join(dir, "completion-verifier.ts"), "// changed module\n");
    expect(installedShimSha(home)).not.toBe(before);
    rmSync(home, { recursive: true, force: true });
  });
});

interface SpawnCall {
  bin: string;
  args: string[];
  env?: Record<string, string>;
}

function makeSpawn(opts?: {
  failNewSession?: () => boolean;
  liveSessions?: Set<string>;
  /** pids `tmux list-panes -F '#{pane_pid}'` reports for any session. */
  panePids?: number[];
}): {
  spawn: (bin: string, args: string[], o: { env?: Record<string, string> }) => TmuxResult;
  calls: SpawnCall[];
} {
  const calls: SpawnCall[] = [];
  const live = opts?.liveSessions ?? new Set<string>();
  const spawn = (bin: string, args: string[], o: { env?: Record<string, string> }): TmuxResult => {
    calls.push({ bin, args, env: o.env });
    const sub = args[0];
    if (sub === "has-session") {
      const name = args[args.indexOf("-t") + 1];
      return { status: live.has(name) ? 0 : 1, stdout: "", stderr: "" };
    }
    if (sub === "kill-session") {
      const name = args[args.indexOf("-t") + 1];
      live.delete(name);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (sub === "list-panes") {
      const name = args[args.indexOf("-t") + 1];
      if (!live.has(name)) return { status: 1, stdout: "", stderr: "no such session" };
      return { status: 0, stdout: (opts?.panePids ?? []).join("\n"), stderr: "" };
    }
    if (sub === "new-session") {
      if (opts?.failNewSession?.()) {
        return { status: 1, stdout: "", stderr: "boom" };
      }
      const name = args[args.indexOf("-s") + 1];
      live.add(name);
      return { status: 0, stdout: "", stderr: "" };
    }
    if (sub === "display-message") {
      return { status: 0, stdout: "4242\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  return { spawn, calls };
}

/** A Claude Code Bash-tool shell as ps shows it (see CLAUDE_SNAPSHOT_SHELL). */
function snapshotShell(cmd: string): string {
  return `/bin/zsh -c source /Users/x/.claude/shell-snapshots/snapshot-zsh-1.sh && eval '${cmd}'`;
}

describe("session supervisor (stubbed spawn)", () => {
  let dir: string;
  let registryPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hermes-sessions-test-"));
    registryPath = join(dir, "broker-sessions.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeSup(
    extra?: Partial<Parameters<typeof createSessionSupervisor>[0]> & {
      // Test-only spawn knob (consumed by makeSpawn, not a supervisor option):
      // when it returns true the stubbed `tmux new-session` fails, driving a lane
      // into `backoff` so the sweep's backoff-retry path can be exercised.
      failNewSession?: () => boolean;
      // Test-only spawn knob: what `tmux list-panes -F '#{pane_pid}'` reports.
      panePids?: number[];
    }
  ): {
    sup: SessionSupervisor;
    calls: SpawnCall[];
    live: Set<string>;
  } {
    const live = new Set<string>();
    const { failNewSession, panePids, ...supExtra } = extra ?? {};
    const { spawn, calls } = makeSpawn({ liveSessions: live, failNewSession, panePids });
    const sup = createSessionSupervisor({
      sockPath: join(dir, "broker.sock"),
      registryPath,
      spawn,
      sweepIntervalMs: 0, // no background sweep during tests
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      breakerThreshold: 3,
      connectTimeoutMs: 10_000,
      nudgeBootGraceMs: 0, // most tests exercise the nudge right after ensureSession
      relayVerifyDelayMs: 0, // no real sleeps in tests
      // Never read the host's real process table / memory from a test.
      listProcesses: () => [],
      readProcessMemory: () => new Map(),
      // Legacy fixtures used mtime to stand for actual model work. Keep that
      // meaning in TESTS only; queue regressions inject an independent work clock.
      transcriptWorkMs: supExtra.transcriptMtimeMs ?? (() => null),
      transcriptAssistantTextMs: () => null,
      ...supExtra,
    });
    return { sup, calls, live };
  }

  test("lane spawns with the configured --model and --effort (not claude's default)", async () => {
    const { sup, calls } = makeSup({ model: "opus", effort: "max" });
    await sup.ensureSession("workspace:m", "/tmp/p");
    const joined = (calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    expect(joined).toContain("--model opus");
    expect(joined).toContain("--effort max");
    await sup.shutdown();
  });

  /**
   * Per-cwd override (/model, /effort). These are SPAWN-time flags, so the whole
   * feature is "the next spawn reads the override" — if the resolver is not
   * consulted here, the slash command silently does nothing.
   */
  test("a per-cwd override beats the global model/effort at spawn", async () => {
    const { sup, calls } = makeSup({
      model: "opus",
      effort: "max",
      laneOverrides: (cwd) => (cwd === "/tmp/tuned" ? { model: "sonnet", effort: "low" } : undefined),
    });
    await sup.ensureSession("workspace:tuned", "/tmp/tuned");
    await sup.ensureSession("workspace:plain", "/tmp/plain");
    const joined = (key: string) =>
      (calls.find((c) => c.args[0] === "new-session" && c.args.join(" ").includes(key))?.args ?? []).join(
        " "
      );
    const tuned = joined("workspace:tuned");
    expect(tuned).toContain("--model sonnet");
    expect(tuned).toContain("--effort low");
    // A cwd with no override is untouched — the blast radius is exactly one lane.
    const plain = joined("workspace:plain");
    expect(plain).toContain("--model opus");
    expect(plain).toContain("--effort max");
    await sup.shutdown();
  });

  test("an override sets one field without dropping the other's global value", async () => {
    const { sup, calls } = makeSup({
      model: "opus",
      effort: "max",
      laneOverrides: () => ({ effort: "low" }),
    });
    await sup.ensureSession("workspace:half", "/tmp/p");
    const joined = (calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    expect(joined).toContain("--effort low");
    expect(joined).toContain("--model opus");
    await sup.shutdown();
  });

  test("an override of glm is skipped like the global one, and a throwing resolver falls back", async () => {
    const glm = makeSup({ model: "opus", effort: "max", laneOverrides: () => ({ model: "glm" }) });
    await glm.sup.ensureSession("workspace:og", "/tmp/p");
    const gj = (glm.calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    expect(gj).not.toContain("--model");
    await glm.sup.shutdown();

    // A corrupt overrides file must never block a spawn — the lane just runs
    // on the global tier.
    const boom = makeSup({
      model: "opus",
      effort: "max",
      laneOverrides: () => {
        throw new Error("unreadable");
      },
    });
    await boom.sup.ensureSession("workspace:boom", "/tmp/p");
    const bj = (boom.calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    expect(bj).toContain("--model opus");
    expect(bj).toContain("--effort max");
    await boom.sup.shutdown();
  });

  test("lane omits --model for glm (routes via a separate API) and when unset", async () => {
    const glm = makeSup({ model: "glm", effort: "high" });
    await glm.sup.ensureSession("workspace:g", "/tmp/p");
    const gj = (glm.calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    expect(gj).not.toContain("--model");
    expect(gj).toContain("--effort high");
    await glm.sup.shutdown();

    const none = makeSup(); // no model/effort configured
    await none.sup.ensureSession("workspace:n", "/tmp/p");
    const nj = (none.calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    expect(nj).not.toContain("--model");
    expect(nj).not.toContain("--effort");
    await none.sup.shutdown();
  });

  /**
   * Stand up a fake $HOME holding a cached channel plugin, run `fn`, restore HOME.
   * Both flags of the MCP diet are derived from that cache, so without this the
   * assertion would silently depend on whether the real machine has the plugin.
   */
  async function withFakePluginHome(
    fn: () => Promise<void>,
    opts?: { plugin?: boolean; mcpJson?: string }
  ): Promise<void> {
    const home = mkdtempSync(join(tmpdir(), "hermes-plughome-"));
    if (opts?.plugin !== false) {
      const plug = join(home, ".claude", "plugins", "cache", "claude-plugins-official", "discord", "0.0.4");
      mkdirSync(plug, { recursive: true });
      writeFileSync(join(plug, "server.ts"), "// shim\n");
      writeFileSync(
        join(plug, ".mcp.json"),
        opts?.mcpJson ??
          '{"mcpServers":{"discord":{"command":"bun","args":["run","--cwd","${CLAUDE_PLUGIN_ROOT}","start"]}}}'
      );
    }
    const prev = process.env.HOME;
    process.env.HOME = home;
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.HOME;
      else process.env.HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  }

  function argvOf(calls: SpawnCall[], cwd: string): string {
    const c = calls.find((x) => x.args[0] === "new-session" && x.args.includes(cwd));
    return (c?.args ?? []).join(" ");
  }

  test("strictMcpConfig is per-cwd opt-in: only the listed lane gets --strict-mcp-config", async () => {
    await withFakePluginHome(async () => {
      const { sup, calls } = makeSup({ strictMcpConfig: { "/tmp/slim": true, "/tmp/off": false } });
      await sup.ensureSession("workspace:slim", "/tmp/slim");
      await sup.ensureSession("workspace:fat", "/tmp/fat");
      await sup.ensureSession("workspace:off", "/tmp/off");

      // The opted-in lane gets BOTH flags — strict alone would also suppress the
      // channel shim, i.e. a lane with no `reply` tool.
      const slim = argvOf(calls, "/tmp/slim");
      expect(slim).toContain("--strict-mcp-config");
      const cfg = slim.match(/--mcp-config (\S+)/)?.[1];
      expect(cfg).toBeTruthy();
      // ...and that file names the channel server with the plugin root resolved.
      const written = JSON.parse(readFileSync(cfg!, "utf8")) as {
        mcpServers: Record<string, { args: string[] }>;
      };
      expect(Object.keys(written.mcpServers)).toEqual(["discord"]);
      expect(written.mcpServers.discord.args.join(" ")).not.toContain("${CLAUDE_PLUGIN_ROOT}");
      expect(written.mcpServers.discord.args).toContain(
        join(process.env.HOME!, ".claude", "plugins", "cache", "claude-plugins-official", "discord", "0.0.4")
      );

      // Unlisted and explicitly-false lanes keep every tool they have today.
      for (const cwd of ["/tmp/fat", "/tmp/off"]) {
        const argv = argvOf(calls, cwd);
        expect(argv).not.toContain("--strict-mcp-config");
        expect(argv).not.toContain("--mcp-config");
      }
      await sup.shutdown();
    });
  });

  test("strictMcpConfig fails OPEN: no readable plugin .mcp.json => neither flag", async () => {
    await withFakePluginHome(
      async () => {
        const { sup, calls } = makeSup({ strictMcpConfig: { "/tmp/slim": true } });
        await sup.ensureSession("workspace:slim", "/tmp/slim");
        const argv = argvOf(calls, "/tmp/slim");
        // A lane keeping 50 tools it doesn't need is a nuisance; a lane stripped of
        // `reply` is mute. So an unbuildable config must degrade to a normal lane.
        expect(argv).not.toContain("--strict-mcp-config");
        expect(argv).not.toContain("--mcp-config");
        expect(argv).toContain("--channels plugin:discord@claude-plugins-official");
        await sup.shutdown();
      },
      { plugin: false }
    );
  });

  test("fallbackChain reaches the lane settings file, decoying non-Anthropic ids", async () => {
    // The ONE recovery path that still works when Anthropic is down org-wide:
    // Claude Code's native fallbackModel chain. A foreign id can't be named
    // directly (claude builds a `{role:"system"}` message shape for models
    // outside its registry, which the proxy's OpenAI converter 400s on), so it
    // goes out as a decoy id plus a modelOverrides rewrite.
    const { sup } = makeSup({
      model: "claude-opus-5",
      fallbackChain: ["claude-sonnet-5", "gpt-5.6-sol"],
    });
    await sup.ensureSession("workspace:fb", "/tmp/fb");
    const settingsFile = JSON.parse(readFileSync(join(dir, "lane-settings.json"), "utf8"));
    expect(settingsFile.fallbackModel).toEqual(["claude-sonnet-5", "claude-sonnet-4-6"]);
    expect(settingsFile.modelOverrides).toEqual({ "claude-sonnet-4-6": "gpt-5.6-sol" });
    // The keys the lane already depended on must survive the merge.
    expect(settingsFile.tui).toBe("default");
    expect(settingsFile.enabledPlugins["discord@claude-plugins-official"]).toBe(true);
    await sup.shutdown();
  });

  test("mapped primary reaches attached argv and backend-deduplicated fallback settings", async () => {
    const { sup, calls } = makeSup({
      model: "claude-opus-5-5",
      modelMapping: { "claude-opus-5-5": "gpt-6.1-sol", fable: "gpt-6-astra" },
      fallbackChain: ["gpt-6.1-sol", "fable"],
    });
    await sup.ensureSession("workspace:mapped", "/tmp/mapped");
    const argv = (calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    const settings = JSON.parse(readFileSync(join(dir, "lane-settings.json"), "utf8"));
    expect(argv).toContain("--model 'claude-sonnet-4-6[1m]'");
    expect(settings.autoCompactWindow).toBe(800000);
    expect(argv).not.toContain("--model claude-opus-5-5");
    expect(settings.fallbackModel).toEqual(["claude-haiku-4-5-20251001[1m]"]);
    expect(settings.modelOverrides).toEqual({
      "claude-sonnet-4-6": "gpt-6.1-sol",
      "claude-haiku-4-5-20251001": "gpt-6-astra",
    });
    expect(sup.get("workspace:mapped")?.launchModel).toBe("claude-sonnet-4-6[1m]");
    expect(sup.get("workspace:mapped")?.requestedModel).toBe("claude-opus-5-5");
    await sup.shutdown();
  });

  test("mapping reload applies to new and recycled lanes without rewriting a live lane", async () => {
    let mapping: Record<string, string> | undefined = { opus: "gpt-6.1-sol" };
    const { sup, calls } = makeSup({ model: "opus", modelMapping: () => mapping });
    const backend = (key: string) => {
      const lane = sup.get(key)!;
      return (
        lane.fallbackPlan?.modelOverrides?.[lane.launchModel!.replace(/\[1m\]$/, "")] ?? lane.launchModel
      );
    };
    const latestSettings = () => {
      const spawn = calls.filter((c) => c.args[0] === "new-session").at(-1)!;
      const path = spawn.args.at(-1)!.match(/--settings (\S+)/)![1]!;
      return { path, settings: JSON.parse(readFileSync(path, "utf8")) };
    };
    try {
      await sup.ensureSession("workspace:old", "/tmp/old");
      sup.markPong("workspace:old");
      expect(backend("workspace:old")).toBe("gpt-6.1-sol");
      const original = latestSettings();
      expect(original.settings.modelOverrides).toEqual({ "claude-sonnet-4-6": "gpt-6.1-sol" });
      expect(original.settings.autoCompactWindow).toBe(800000);
      mapping = { opus: "gpt-6-astra" };
      expect(backend("workspace:old")).toBe("gpt-6.1-sol");
      await sup.ensureSession("workspace:new", "/tmp/new");
      expect(backend("workspace:new")).toBe("gpt-6-astra");
      const updated = latestSettings();
      expect(updated.settings.modelOverrides).toEqual({ "claude-sonnet-4-6": "gpt-6-astra" });
      expect(updated.path).not.toBe(original.path);
      expect(JSON.parse(readFileSync(original.path, "utf8")).modelOverrides).toEqual({
        "claude-sonnet-4-6": "gpt-6.1-sol",
      });
      await sup.recycleSession("workspace:old", "mapping reload", true);
      expect(backend("workspace:old")).toBe("gpt-6-astra");
      expect(calls.filter((c) => c.args[0] === "new-session")).toHaveLength(3);
      expect(latestSettings().path).toBe(updated.path);
      expect(latestSettings().settings.modelOverrides).toEqual({ "claude-sonnet-4-6": "gpt-6-astra" });
      mapping = undefined;
      await sup.recycleSession("workspace:old", "mapping cleared", true);
      expect(backend("workspace:old")).toBe("opus");
      expect(latestSettings().settings.modelOverrides).toBeUndefined();
      expect(latestSettings().settings.autoCompactWindow).toBeUndefined();
      expect(JSON.parse(readFileSync(original.path, "utf8")).autoCompactWindow).toBe(800000);
    } finally {
      await sup.shutdown();
    }
  });

  test("named providers keep model, endpoint and credentials isolated per lane", async () => {
    const reads: string[] = [];
    const { sup, calls } = makeSup({
      model: "opus",
      modelMapping: { opus: "gpt-global", "k3.1-pro": "global-wrong" },
      fallbackChain: ["gpt-fallback"],
      laneApi: { baseUrl: "https://default.test", keychainService: "svc-default" },
      laneProviders: {
        kimi: {
          baseUrl: "https://kimi.test",
          keychainService: "svc-kimi",
          models: { "k3.1-pro": "kimi-k3.1-pro" },
        },
        openai: {
          baseUrl: "https://openai.test",
          keychainService: "svc-openai",
          models: { gpt: "gpt-custom" },
        },
      },
      laneOverrides: (cwd) => ({ model: cwd === "/tmp/kimi" ? "kimi:k3.1-pro" : "openai:gpt" }),
      readKeychainSecret: (service) => {
        reads.push(service);
        return service === "svc-kimi"
          ? "fake-kimi-token"
          : service === "svc-openai"
            ? "fake-openai-token"
            : null;
      },
    });
    try {
      await sup.ensureSession("workspace:kimi", "/tmp/kimi");
      await sup.ensureSession("workspace:openai", "/tmp/openai");
      expect(reads).toEqual(["svc-kimi", "svc-openai"]);

      const settingsFor = (cwd: string) => {
        const path = argvOf(calls, cwd).match(/--settings (\S+)/)?.[1];
        return JSON.parse(readFileSync(path!, "utf8"));
      };
      const kimiSettings = settingsFor("/tmp/kimi");
      const openaiSettings = settingsFor("/tmp/openai");
      expect(kimiSettings.modelOverrides).toEqual({ "claude-sonnet-4-6": "kimi-k3.1-pro" });
      expect(openaiSettings.modelOverrides).toEqual({ "claude-sonnet-4-6": "gpt-custom" });
      for (const settings of [kimiSettings, openaiSettings]) {
        expect(settings.fallbackModel).toBeUndefined();
        expect(JSON.stringify(settings)).not.toContain("gpt-global");
        expect(JSON.stringify(settings)).not.toContain("gpt-fallback");
      }
      expect(argvOf(calls, "/tmp/kimi")).toContain("--model 'claude-sonnet-4-6[1m]'");
      expect(argvOf(calls, "/tmp/openai")).toContain("--model claude-sonnet-4-6");

      const root = join(dir, "lane-env");
      const handoffFor = (key: string) => {
        const token = sup.get(key)!.token;
        return readdirSync(root)
          .map((folder) => readFileSync(join(root, folder, "env"), "utf8"))
          .find((text) => text.includes(token))!;
      };
      const kimiEnv = handoffFor("workspace:kimi");
      const openaiEnv = handoffFor("workspace:openai");
      expect(kimiEnv).toContain("https://kimi.test");
      expect(kimiEnv).toContain("fake-kimi-token");
      expect(kimiEnv).not.toContain("https://openai.test");
      expect(kimiEnv).not.toContain("fake-openai-token");
      expect(openaiEnv).toContain("https://openai.test");
      expect(openaiEnv).toContain("fake-openai-token");
      expect(openaiEnv).not.toContain("https://kimi.test");
      expect(openaiEnv).not.toContain("fake-kimi-token");

      expect(sup.get("workspace:kimi")).toMatchObject({
        requestedProvider: "kimi",
        launchProvider: "kimi",
        requestedModel: "k3.1-pro",
      });
      expect(sup.get("workspace:openai")).toMatchObject({
        requestedProvider: "openai",
        launchProvider: "openai",
        requestedModel: "gpt",
      });
    } finally {
      await sup.shutdown();
    }
  });

  test("explicit Claude bypasses proxy mapping and strips ambient provider env", async () => {
    const previous = new Map<string, string | undefined>();
    for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
      previous.set(name, process.env[name]);
      process.env[name] = `fake-inherited-${name}`;
    }
    const reads: string[] = [];
    const { sup, calls } = makeSup({
      model: "opus",
      modelMapping: { opus: "gpt-global" },
      fallbackChain: ["gpt-fallback"],
      laneApi: { baseUrl: "https://default.test", keychainService: "svc-default" },
      laneOverrides: () => ({ model: "claude:opus" }),
      readKeychainSecret: (service) => {
        reads.push(service);
        return "fake-default-token";
      },
    });
    try {
      await sup.ensureSession("workspace:direct", "/tmp/direct");
      expect(reads).toEqual([]);
      const argv = argvOf(calls, "/tmp/direct");
      expect(argv).toContain("--model opus");
      expect(argv).not.toContain("claude-sonnet-4-6");
      const settingsPath = argv.match(/--settings (\S+)/)?.[1];
      const settings = JSON.parse(readFileSync(settingsPath!, "utf8"));
      expect(settings.fallbackModel).toBeUndefined();
      expect(settings.modelOverrides).toBeUndefined();
      const ns = calls.find((call) => call.args[0] === "new-session")!;
      for (const name of ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"]) {
        expect(Object.hasOwn(ns.env ?? {}, name)).toBe(false);
      }
      const root = join(dir, "lane-env");
      const env = readFileSync(join(root, readdirSync(root)[0], "env"), "utf8");
      expect(env).not.toContain("ANTHROPIC_BASE_URL");
      expect(env).not.toContain("ANTHROPIC_AUTH_TOKEN");
      expect(env).not.toContain("ANTHROPIC_API_KEY");
      expect(sup.get("workspace:direct")).toMatchObject({
        requestedProvider: "claude",
        launchProvider: "claude",
        requestedModel: "opus",
      });
    } finally {
      await sup.shutdown();
      for (const [name, value] of previous) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  test("unknown explicit routes refuse spawn before reading credentials", async () => {
    const reads: string[] = [];
    const { sup, calls } = makeSup({
      laneApi: { baseUrl: "https://default.test", keychainService: "svc-default" },
      laneOverrides: () => ({ model: "missing:gpt" }),
      readKeychainSecret: (service) => {
        reads.push(service);
        return "fake-default-token";
      },
    });
    await sup.ensureSession("workspace:unknown-provider", "/tmp/p");
    expect(reads).toEqual([]);
    expect(calls.filter((call) => call.args[0] === "new-session")).toHaveLength(0);
    expect(sup.get("workspace:unknown-provider")?.state).toBe("backoff");
    await sup.shutdown();
  });

  test("missing named credentials refuse OAuth fallback and alert once per provider", async () => {
    const alerts: string[] = [];
    const reads: string[] = [];
    const { sup, calls } = makeSup({
      laneApi: { baseUrl: "https://default.test", keychainService: "svc-default" },
      laneProviders: {
        kimi: {
          baseUrl: "https://kimi.test",
          keychainService: "svc-kimi",
          models: { "k3.1-pro": "kimi-k3.1-pro" },
        },
      },
      laneOverrides: () => ({ model: "kimi:k3.1-pro" }),
      readKeychainSecret: (service) => {
        reads.push(service);
        return null;
      },
      onAlert: (_key, message) => alerts.push(message),
    });
    await sup.ensureSession("workspace:missing-credential", "/tmp/p");
    await sup.recycleSession("workspace:missing-credential", "test retry", true);
    expect(reads).toEqual(["svc-kimi", "svc-kimi"]);
    expect(calls.filter((call) => call.args[0] === "new-session")).toHaveLength(0);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("kimi");
    expect(sup.get("workspace:missing-credential")?.state).toBe("backoff");
    await sup.shutdown();
  });

  test("a failed provider switch updates requested route but preserves the last launch route", async () => {
    let model = "opus";
    const { sup } = makeSup({
      model: "opus",
      laneApi: { baseUrl: "https://default.test", keychainService: "svc-default" },
      laneProviders: {
        kimi: {
          baseUrl: "https://kimi.test",
          keychainService: "svc-kimi",
          models: { "k3.1-pro": "kimi-k3.1-pro" },
        },
      },
      laneOverrides: () => ({ model }),
      readKeychainSecret: (service) => (service === "svc-default" ? "fake-default-token" : null),
    });
    await sup.ensureSession("workspace:failed-switch", "/tmp/p");
    const launchModel = sup.get("workspace:failed-switch")?.launchModel;
    model = "kimi:k3.1-pro";
    await sup.recycleSession("workspace:failed-switch", "test provider switch", true);
    expect(sup.get("workspace:failed-switch")).toMatchObject({
      state: "backoff",
      requestedProvider: "kimi",
      requestedModel: "k3.1-pro",
      launchProvider: "laneApi",
      launchModel,
    });
    await sup.shutdown();
  });

  test("no fallbackChain leaves the lane settings byte-identical to before", async () => {
    // Unconfigured lanes must keep holding on an upstream block exactly as they
    // did — no stray keys that could change how claude resolves a model.
    const { sup } = makeSup({ model: "claude-opus-5" });
    await sup.ensureSession("workspace:nofb", "/tmp/nofb");
    const settingsFile = JSON.parse(readFileSync(join(dir, "lane-settings.json"), "utf8"));
    expect(settingsFile.fallbackModel).toBeUndefined();
    expect(settingsFile.modelOverrides).toBeUndefined();
    await sup.shutdown();
  });

  test("a missing cached settings file is recreated beside the durable registry", async () => {
    const { sup, calls } = makeSup({ sockPath: join(dir, "transient", "broker.sock") });
    await sup.ensureSession("workspace:argfiles", "/tmp/p");
    const args = (calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    const settings = args.match(/--settings ([^ ]+)/)?.[1] ?? "";
    const prompt = args.match(/--append-system-prompt-file ([^ ]+)/)?.[1] ?? "";
    expect(dirname(settings)).toBe(dir);
    expect(dirname(settings)).not.toBe(dirname(join(dir, "transient", "broker.sock")));
    const expected = JSON.parse(readFileSync(settings, "utf8"));
    rmSync(settings);
    rmSync(prompt);
    await sup.recycleSession("workspace:argfiles", "test cached file cleanup", true);
    const after =
      calls
        .filter((c) => c.args[0] === "new-session")
        .at(-1)
        ?.args.join(" ") ?? "";
    const recreated = after.match(/--settings ([^ ]+)/)?.[1] ?? "";
    expect(dirname(recreated)).toBe(dir);
    expect(JSON.parse(readFileSync(recreated, "utf8"))).toEqual(expected);
    expect(existsSync(prompt)).toBe(true);
    await sup.shutdown();
  });

  test("a decoy never shadows the lane's own /model override", async () => {
    // laneOverrides is read at spawn time, so the decoy choice must be made
    // AFTER it resolves — otherwise a lane /model'd onto the first-choice decoy
    // would silently run the foreign model for its PRIMARY turns too.
    const { sup } = makeSup({
      model: "claude-opus-5",
      fallbackChain: ["gpt-5.6-sol"],
      laneOverrides: (cwd) => (cwd === "/tmp/ov" ? { model: "claude-sonnet-4-6" } : undefined),
    });
    await sup.ensureSession("workspace:ov", "/tmp/ov");
    const settingsFile = JSON.parse(readFileSync(join(dir, "lane-settings.json"), "utf8"));
    expect(settingsFile.modelOverrides["claude-sonnet-4-6"]).toBeUndefined();
    expect(settingsFile.modelOverrides).toEqual({ "claude-haiku-4-5-20251001": "gpt-5.6-sol" });
    await sup.shutdown();
  });

  test("ensureSession spawns the interactive claude --channels argv with broker env", async () => {
    const { sup, calls } = makeSup();
    await sup.ensureSession("workspace:abc123", "/tmp/projA");
    const newSession = calls.find((c) => c.args[0] === "new-session");
    expect(newSession).toBeDefined();
    const args = newSession?.args ?? [];
    const joined = args.join(" ");
    expect(joined).toContain("--channels");
    expect(joined).toContain("plugin:discord@claude-plugins-official");
    expect(joined).toContain("--dangerously-skip-permissions");
    // #59: the settings JSON + no-TTY doctrine go as FILE PATHS (argv previously
    // exposed the full multi-KB prompt in `ps` for every lane). The argv carries
    // the paths; the CONTENT lives in the files next to the broker sock.
    expect(joined).toContain("--settings");
    expect(joined).toContain("lane-settings.json");
    expect(joined).toContain("--append-system-prompt-file");
    expect(joined).toContain("lane-append-prompt.txt");
    expect(joined).not.toContain("enabledPlugins"); // content must NOT be inline argv
    const settingsFile = JSON.parse(readFileSync(join(dir, "lane-settings.json"), "utf8"));
    // The channel only spawns if the plugin is enabled in the lane scope, so the
    // launch must enable it per-lane via the settings file (not user/project settings).
    expect(settingsFile.enabledPlugins["discord@claude-plugins-official"]).toBe(true);
    // The lane MUST pin the line-based renderer ("tui":"default"). A no-TTY lane
    // that falls through to Claude Code's fullscreen-renderer upsell prompt
    // ("Try the new fullscreen renderer? 1.Yes 2.Not now") wedges forever — nobody
    // can answer it. "default" is also scrape-safe (no alternate-screen buffer),
    // so capture-pane keeps working. Regression guard for the 2026-06-24 wedge.
    expect(settingsFile.tui).toBe("default");
    // #60: lanes must never auto-update at spawn (the 2026-07-03 boot stall) —
    // the pane env gets DISABLE_AUTOUPDATER via tmux -e.
    expect(args).toContain("DISABLE_AUTOUPDATER=1");
    // Routing metadata stays on the session; secrets use the private handoff.
    expect(args).toContain("-e");
    expect(args.some((a) => a.startsWith("HERMES_BROKER_SOCK=") && a.includes("broker.sock"))).toBe(true);
    expect(args).toContain("HERMES_SESSION_KEY=workspace:abc123");
    expect(args.some((a) => a.startsWith("HERMES_TOKEN="))).toBe(false);
    const transcriptPath = transcriptPathFor("/tmp/projA", sessionUuidFor("workspace:abc123"));
    expect(args).toContain(`HERMES_TRANSCRIPT_PATH=${transcriptPath}`);
    expect(newSession?.env?.HERMES_TRANSCRIPT_PATH).toBe(transcriptPath);
    // First spawn (no transcript on disk for /tmp/projA) → --session-id with the
    // lane's deterministic uuid, so a later respawn can --resume it.
    expect(joined).toContain("--session-id");
    expect(joined).toContain(sessionUuidFor("workspace:abc123"));
    // A newly created tmux server must not retain a lane's secret environment.
    expect(newSession?.env?.HERMES_SESSION_KEY).toBe("workspace:abc123");
    expect(newSession?.env?.HERMES_BROKER_SOCK).toContain("broker.sock");
    expect(Object.hasOwn(newSession?.env ?? {}, "HERMES_TOKEN")).toBe(false);
    await sup.shutdown();
  });

  test("lane stays 'spawning' until markPong promotes it to 'live'", async () => {
    const { sup } = makeSup();
    await sup.ensureSession("workspace:k1", "/tmp/p");
    expect(sup.get("workspace:k1")?.state).toBe("spawning");
    sup.markPong("workspace:k1");
    expect(sup.get("workspace:k1")?.state).toBe("live");
    await sup.shutdown();
  });

  test("ensureSession is warm: a still-spawning lane with live tmux is not respawned", async () => {
    const { sup, calls } = makeSup();
    await sup.ensureSession("workspace:k2", "/tmp/p");
    const firstNew = calls.filter((c) => c.args[0] === "new-session").length;
    await sup.ensureSession("workspace:k2", "/tmp/p");
    const secondNew = calls.filter((c) => c.args[0] === "new-session").length;
    expect(secondNew).toBe(firstNew); // no double-spawn
    await sup.shutdown();
  });

  test("automatic recycle accounts as failure; repeated wedge trips the breaker", async () => {
    const { sup } = makeSup({ breakerThreshold: 3 });
    await sup.ensureSession("workspace:k3", "/tmp/p");
    sup.markPong("workspace:k3");
    expect(sup.get("workspace:k3")?.state).toBe("live");

    // Three automatic recycles → failures hit breakerThreshold → breaker-open.
    await sup.recycleSession("workspace:k3", "wedged 1");
    await sup.recycleSession("workspace:k3", "wedged 2");
    await sup.recycleSession("workspace:k3", "wedged 3");
    const entry = sup.get("workspace:k3");
    expect(entry?.failures).toBeGreaterThanOrEqual(3);
    expect(entry?.state).toBe("breaker-open");
    await sup.shutdown();
  });

  test("breaker-open lane is NOT auto-respawned by ensureSession", async () => {
    const { sup, calls } = makeSup({ breakerThreshold: 1 });
    await sup.ensureSession("workspace:k4", "/tmp/p");
    sup.markPong("workspace:k4");
    await sup.recycleSession("workspace:k4", "wedged"); // breakerThreshold=1 → opens
    expect(sup.get("workspace:k4")?.state).toBe("breaker-open");
    const before = calls.filter((c) => c.args[0] === "new-session").length;
    await sup.ensureSession("workspace:k4", "/tmp/p");
    const after = calls.filter((c) => c.args[0] === "new-session").length;
    expect(after).toBe(before); // held lane, no respawn
    await sup.shutdown();
  });

  test("manual recycle clears the breaker and respawns immediately", async () => {
    const { sup, calls } = makeSup({ breakerThreshold: 1 });
    await sup.ensureSession("workspace:k5", "/tmp/p");
    sup.markPong("workspace:k5");
    await sup.recycleSession("workspace:k5", "wedged"); // opens breaker
    expect(sup.get("workspace:k5")?.state).toBe("breaker-open");
    const before = calls.filter((c) => c.args[0] === "new-session").length;
    await sup.recycleSession("workspace:k5", "operator", true); // manual
    const after = calls.filter((c) => c.args[0] === "new-session").length;
    expect(after).toBeGreaterThan(before); // respawned
    expect(sup.get("workspace:k5")?.failures).toBe(0);
    await sup.shutdown();
  });

  // A breaker-open lane used to require a MANUAL /discord recycle — so a transient
  // failure storm (e.g. the network wedge) muted a channel permanently. The
  // breaker now auto-retries (half-open) once the cooldown elapses, on the next
  // inbound: continued traffic recovers the channel without operator action.
  test("breaker-open lane auto-retries (half-open) after the cooldown on the next inbound", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      breakerThreshold: 1,
      breakerCooldownMs: 60_000,
    });
    await sup.ensureSession("workspace:hb", "/tmp/p");
    sup.markPong("workspace:hb");
    await sup.recycleSession("workspace:hb", "wedged"); // threshold=1 → breaker-open
    expect(sup.get("workspace:hb")?.state).toBe("breaker-open");
    const spawnsBefore = calls.filter((c) => c.args[0] === "new-session").length;

    // Within the cooldown: an inbound does NOT respawn (still held).
    await sup.ensureSession("workspace:hb", "/tmp/p");
    expect(calls.filter((c) => c.args[0] === "new-session").length).toBe(spawnsBefore);
    expect(sup.get("workspace:hb")?.state).toBe("breaker-open");

    // After the cooldown: the next inbound triggers a half-open auto-retry.
    clock += 61_000;
    await sup.ensureSession("workspace:hb", "/tmp/p");
    expect(calls.filter((c) => c.args[0] === "new-session").length).toBeGreaterThan(spawnsBefore);
    expect(sup.get("workspace:hb")?.state).toBe("spawning");
    await sup.shutdown();
  });

  test("breaker alerts identify the project and rate-limit repeated failures", async () => {
    let clock = 1_000_000;
    const alerts: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      breakerThreshold: 1,
      breakerCooldownMs: 60_000,
      onAlert: (_key, message) => alerts.push(message),
    });
    const key = "workspace:breaker-alert";
    const cwd = "/tmp/broker-alert-project";
    await sup.ensureSession(key, cwd);
    sup.markPong(key);
    await sup.recycleSession(key, "worker exited");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toContain("/broker-alert-project]: worker exited");

    clock += 61_000;
    await sup.ensureSession(key, cwd);
    sup.markPong(key);
    await sup.recycleSession(key, "worker exited again");
    expect(alerts).toHaveLength(1);

    clock += 60 * 60_000;
    await sup.ensureSession(key, cwd);
    sup.markPong(key);
    await sup.recycleSession(key, "worker still exiting");
    expect(alerts).toHaveLength(2);
    expect(alerts[1]).toContain("worker still exiting");
    await sup.shutdown();
  });

  // Resume-crash brick: if a lane's transcript crashes claude on --resume, every
  // respawn re-resumes the same poison and the lane can never start (breaker opens
  // forever). The breaker half-open retry must start a FRESH session (drop the
  // poisoned --resume) so the lane recovers, even though history is lost.
  test("breaker half-open starts a FRESH session, not a (poisoned) --resume", async () => {
    let clock = 1_000_000;
    const deterministicId = sessionUuidFor("workspace:rc");
    const { sup, calls } = makeSup({
      now: () => clock,
      breakerThreshold: 1,
      breakerCooldownMs: 60_000,
      // The deterministic transcript "exists" (and is poisoned); fresh ids don't.
      claudeSessionExists: (_cwd, uuid) => uuid === deterministicId,
    });
    await sup.ensureSession("workspace:rc", "/tmp/p");
    const firstSpawn = calls.find((c) => c.args[0] === "new-session");
    expect(firstSpawn?.args.join(" ")).toContain("--resume"); // normally resumes
    const resumedPath = transcriptPathFor("/tmp/p", deterministicId);
    expect(firstSpawn?.args).toContain(`HERMES_TRANSCRIPT_PATH=${resumedPath}`);
    expect(firstSpawn?.env?.HERMES_TRANSCRIPT_PATH).toBe(resumedPath);
    sup.markPong("workspace:rc");
    // A BOOT failure (claude crashed before hello — the resume-crash signature).
    await sup.recycleSession("workspace:rc", "connect timeout (no hello)"); // threshold=1 → breaker-open

    clock += 61_000;
    const before = calls.filter((c) => c.args[0] === "new-session").length;
    await sup.ensureSession("workspace:rc", "/tmp/p"); // half-open auto-retry
    const halfOpen = calls.filter((c) => c.args[0] === "new-session").slice(before)[0];
    const joined = halfOpen?.args.join(" ") ?? "";
    expect(joined).toContain("--session-id"); // fresh session
    expect(joined).not.toContain("--resume"); // NOT the poisoned transcript
    expect(joined).not.toContain(deterministicId); // a brand-new id
    const freshId = sup.get("workspace:rc")?.freshSessionId;
    expect(freshId).toBeDefined();
    const freshPath = transcriptPathFor("/tmp/p", freshId!);
    expect(halfOpen?.args).toContain(`HERMES_TRANSCRIPT_PATH=${freshPath}`);
    expect(halfOpen?.env?.HERMES_TRANSCRIPT_PATH).toBe(freshPath);
    await sup.shutdown();
  });

  // 2026-06-12 live incident: laptop sleep/wake froze pong timestamps → every lane
  // was judged wedged at once → mass recycles stacked failures → ALL lanes hit
  // breaker-open, and the half-open retry minted fresh sessions, ABANDONING healthy
  // transcripts. Two guards: (1) half-open only abandons the transcript after a
  // BOOT failure (transcript suspected poisoned); a runtime wedge resumes it.
  // (2) the sweep detects a suspend gap and grants pong grace instead of recycling.
  test("breaker half-open after RUNTIME wedge failures RESUMES the deterministic transcript", async () => {
    let clock = 1_000_000;
    const deterministicId = sessionUuidFor("workspace:rw");
    const { sup, calls } = makeSup({
      now: () => clock,
      breakerThreshold: 1,
      breakerCooldownMs: 60_000,
      claudeSessionExists: (_cwd, uuid) => uuid === deterministicId, // healthy transcript on disk
    });
    await sup.ensureSession("workspace:rw", "/tmp/p");
    sup.markPong("workspace:rw");
    // Runtime wedge (the sleep/wake mass-recycle signature) — NOT a boot failure.
    await sup.recycleSession("workspace:rw", "silent 283s (>= 3 missed pongs)"); // → breaker-open
    expect(sup.get("workspace:rw")?.state).toBe("breaker-open");

    clock += 61_000;
    const before = calls.filter((c) => c.args[0] === "new-session").length;
    await sup.ensureSession("workspace:rw", "/tmp/p"); // half-open auto-retry
    const halfOpen = calls.filter((c) => c.args[0] === "new-session").slice(before)[0];
    const joined = halfOpen?.args.join(" ") ?? "";
    expect(joined).toContain("--resume"); // transcript is healthy — keep it
    expect(joined).toContain(deterministicId);
    expect(sup.get("workspace:rw")?.freshSessionId).toBeUndefined();
    await sup.shutdown();
  });

  test("sweep grants pong grace after a suspend gap instead of mass-recycling", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000, // gap detection threshold = 3x this
      staleLanePongMs: 90_000,
    });
    await sup.ensureSession("workspace:zz", "/tmp/p");
    sup.markPong("workspace:zz"); // live, pong at t=1,000,000
    await sup.sweep(); // baseline sweep at t=1,000,000

    // Laptop sleeps 20 minutes: the clock jumps far past staleLanePongMs in one go.
    clock += 1_200_000;
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    await sup.sweep();
    // Suspend gap detected → pong grace, NOT a wedge recycle.
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);
    expect(sup.get("workspace:zz")?.state).toBe("live");

    // A REAL wedge afterwards (silence accumulating across NORMAL sweep cadence)
    // is still caught: advance in sweep-sized steps with no pong.
    for (let i = 0; i < 5; i++) {
      clock += 30_000; // 5 × 30s = 150s silent, each gap ≈ the sweep interval
      await sup.sweep();
    }
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  // T1a: a NOTEBOOK that repeatedly sleeps/wakes fires a suspend gap on every wake. The
  // old fix bumped EVERY lane's lastPongAt to now() on each gap, which re-armed the wedge
  // countdown — so a lane whose shim had actually died (never re-pongs) was masked forever:
  // each gap reset its silence to 0 before it could reach staleLanePongMs. Grace is now a
  // separate post-wake reconnect WINDOW (suspendGraceMs) that gates the wedge check without
  // corrupting the real pong age, so a genuinely wedged lane is still caught once the window
  // passes — even across repeated gaps.
  test("repeated suspend gaps don't mask a genuinely wedged lane forever (T1a)", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000, // gap threshold = 3x = 90s
      staleLanePongMs: 90_000,
      suspendGraceMs: 30_000, // post-wake reconnect window
    });
    await sup.ensureSession("workspace:wedge", "/tmp/p");
    sup.markPong("workspace:wedge"); // last REAL pong at t=1,000,000; shim then dies, never pongs again
    await sup.sweep(); // baseline
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    // The laptop repeatedly sleeps (~10 min each) with only brief awake windows between —
    // and this lane's shim is dead, so it NEVER re-pongs across any of the cycles.
    for (let cycle = 0; cycle < 4; cycle++) {
      clock += 600_000; // sleep → suspend gap on wake
      await sup.sweep();
      clock += 30_000; // brief awake sweep
      await sup.sweep();
      clock += 30_000; // brief awake sweep
      await sup.sweep();
    }

    // The wedged lane (real pong is now far past staleLanePongMs) must have been recycled —
    // not perpetually masked by the per-gap grace.
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  // B (conn-count watchdog): the live `general`-lane incident — the shim's socket to
  // the broker dropped (it fell out of ipc's `conns` Map, conn=0) but lastPongAt was
  // still FRESH (< staleLanePongMs), so the pong-age wedge, the fleet-IPC watchdog,
  // and the REST watchdog ALL missed it → the lane stayed live but mute. conn=0 is
  // harder evidence than a pong clock (a frozen/slow pong can look fresh; a dropped
  // socket cannot), so markDisconnect + the sweep's conn-check recycles it.
  test("sweep recycles a live lane that lost its conn even while its pong is fresh (B)", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000, // suspend-gap threshold = 90s
      staleLanePongMs: 90_000,
      suspendGraceMs: 30_000,
      connLostGraceMs: 30_000,
    });
    await sup.ensureSession("workspace:cc", "/tmp/p");
    sup.markPong("workspace:cc"); // live + connected; pong at t=1,000,000
    await sup.sweep(); // baseline (no suspend gap)
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    // The shim's socket drops — ipc removes it from `conns` → markDisconnect.
    // The pong stays fresh (no suspend gap, < staleLanePongMs).
    sup.markDisconnect("workspace:cc");
    clock += 31_000; // past connLostGraceMs (30s) but pong age 31s << staleLanePongMs (90s)
    await sup.sweep();

    // The pong-age wedge can't see this (fresh pong) — conn=0 caught it.
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  test("conn-count: a connected live lane with a fresh pong is NOT recycled (B guard)", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      connLostGraceMs: 30_000,
    });
    await sup.ensureSession("workspace:ok", "/tmp/p");
    sup.markPong("workspace:ok"); // connected
    await sup.sweep();
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    clock += 31_000; // past connLostGraceMs, but still connected + fresh pong → leave it alone
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);
    expect(sup.get("workspace:ok")?.state).toBe("live");
    await sup.shutdown();
  });

  test("conn-count: not recycled WITHIN the conn-lost grace, recycled AFTER it (B guard)", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      connLostGraceMs: 30_000,
    });
    await sup.ensureSession("workspace:grace", "/tmp/p");
    sup.markPong("workspace:grace");
    await sup.sweep();
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    sup.markDisconnect("workspace:grace");
    clock += 15_000; // within connLostGraceMs (30s)
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore); // not yet
    clock += 20_000; // total 35s disconnected → past grace
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  test("conn-count: the post-wake suspend-grace window holds off the conn-recycle (B guard)", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000, // suspend-gap threshold = 90s
      staleLanePongMs: 90_000,
      suspendGraceMs: 30_000,
      connLostGraceMs: 10_000,
    });
    await sup.ensureSession("workspace:sg", "/tmp/p");
    sup.markPong("workspace:sg");
    await sup.sweep(); // baseline
    sup.markDisconnect("workspace:sg");
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    // 20-min sleep → suspend gap → opens the reconnect window. Even though the lane
    // is disconnected past connLostGraceMs, the conn-check must hold during the window
    // (the shim may just be mid-reconnect after the wake).
    clock += 1_200_000;
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);
    await sup.shutdown();
  });

  // #4 monitoring: a wedged lane (live, tmux alive, but shim gone silent) self-heals
  // via the sweep — but silently. The operator must be ALERTED so a "the bot stopped
  // answering" wedge is visible without the user probing ("又唔理我").
  test("sweep alerts the operator when it recycles a wedged (silent-pong) lane", async () => {
    let clock = 1_000_000;
    const alerts: Array<{ key: string; msg: string }> = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000, // gap detection threshold = 3x this
      staleLanePongMs: 90_000,
      onAlert: (key, msg) => alerts.push({ key, msg }),
    });
    await sup.ensureSession("workspace:wedge", "/tmp/p");
    sup.markPong("workspace:wedge"); // live, pong at t=1,000,000
    await sup.sweep(); // baseline

    // Accumulate silence across NORMAL sweep-sized steps (no suspend gap) past staleLanePongMs.
    for (let i = 0; i < 5; i++) {
      clock += 30_000;
      await sup.sweep();
    }

    expect(alerts.some((a) => a.key === "workspace:wedge" && /wedg|silent|pong/i.test(a.msg))).toBe(true);
    await sup.shutdown();
  });

  // Tier-1 fleet-IPC watchdog: when the WHOLE fleet goes silent (no pong from ANY
  // lane) past a threshold — the sleep/wake / dead-IPC-server signature that the
  // per-lane wedge-recycle can't fix (respawns just re-fail) — exit so launchd
  // respawns a clean daemon. Mirrors the REST watchdog.
  test("sweep fires onFleetSilence when the whole fleet is silent past the threshold", async () => {
    let clock = 1_000_000;
    let fired = 0;
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      fleetSilenceMs: 150_000,
      onFleetSilence: () => {
        fired++;
      },
    });
    await sup.ensureSession("workspace:a", "/tmp/p");
    await sup.ensureSession("workspace:b", "/tmp/p");
    sup.markPong("workspace:a"); // fleet was healthy at least once
    sup.markPong("workspace:b");
    await sup.sweep(); // baseline

    // Accumulate real fleet-wide silence in sweep-sized steps (NOT a suspend jump), no pongs.
    for (let i = 0; i < 6; i++) {
      clock += 30_000;
      await sup.sweep();
    }
    expect(fired).toBeGreaterThanOrEqual(1);
    await sup.shutdown();
  });

  test("a single live lane's pong keeps the fleet alive (no false fleet-silence exit)", async () => {
    let clock = 1_000_000;
    let fired = 0;
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      fleetSilenceMs: 150_000,
      onFleetSilence: () => {
        fired++;
      },
    });
    await sup.ensureSession("workspace:a", "/tmp/p");
    sup.markPong("workspace:a");
    await sup.sweep();

    // One lane keeps ponging every step → the fleet is never fully silent.
    for (let i = 0; i < 8; i++) {
      clock += 30_000;
      sup.markPong("workspace:a");
      await sup.sweep();
    }
    expect(fired).toBe(0);
    await sup.shutdown();
  });

  test("a suspend gap resets the fleet-silence window instead of exiting on wake", async () => {
    let clock = 1_000_000;
    let fired = 0;
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      fleetSilenceMs: 150_000,
      onFleetSilence: () => {
        fired++;
      },
    });
    await sup.ensureSession("workspace:a", "/tmp/p");
    sup.markPong("workspace:a");
    await sup.sweep();

    // Laptop sleeps 20 min: one big clock jump = suspend gap → grace, NOT a fleet-silence exit.
    clock += 1_200_000;
    await sup.sweep();
    expect(fired).toBe(0);
    await sup.shutdown();
  });

  test("mintToken is read-only for a live lane (does not rotate the running shim's token)", async () => {
    const { sup } = makeSup();
    await sup.ensureSession("workspace:k6", "/tmp/p");
    sup.markPong("workspace:k6");
    const t1 = sup.get("workspace:k6")?.token;
    const t2 = sup.mintToken("workspace:k6");
    expect(t2).toBe(t1 ?? "");
    expect(sup.verifyToken("workspace:k6", t1 ?? "")).toBe(true);
    await sup.shutdown();
  });

  test("sanitizeTmuxName is injective and tmux-legal (no ':')", () => {
    const a = sanitizeTmuxName("workspace:abc123abc123");
    const b = sanitizeTmuxName("thread:discord:123456789");
    const c = sanitizeTmuxName("thread:discord:123456789"); // same input → same name
    expect(a).not.toContain(":");
    expect(b).not.toContain(":");
    expect(a).not.toBe(b);
    expect(b).toBe(c);
    expect(a.startsWith("hermes-")).toBe(true);
  });

  test("verifyToken rejects an unknown lane and a wrong token", async () => {
    const { sup } = makeSup();
    expect(sup.verifyToken("nope", "x")).toBe(false);
    await sup.ensureSession("workspace:k7", "/tmp/p");
    const t = sup.get("workspace:k7")?.token ?? "";
    expect(sup.verifyToken("workspace:k7", t)).toBe(true);
    expect(sup.verifyToken("workspace:k7", `${t}x`)).toBe(false);
    await sup.shutdown();
  });

  test("sessionUuidFor is deterministic, distinct per key, and v4-shaped", () => {
    const a = sessionUuidFor("workspace:abc");
    const b = sessionUuidFor("workspace:abc");
    const c = sessionUuidFor("thread:discord:999");
    expect(a).toBe(b); // stable across calls → same lane resumes the same session
    expect(a).not.toBe(c);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("idle-reap kills an inactive lane (tmux + registry); next inbound cold-starts it", async () => {
    let clock = 1_000_000;
    const { sup, live } = makeSup({
      now: () => clock,
      idleReapMs: 1000,
      sweepIntervalMs: 15, // enable the sweep (default in makeSup is 0)
    });
    await sup.ensureSession("workspace:idle", "/tmp/p");
    sup.markPong("workspace:idle");
    const tmuxName = sup.get("workspace:idle")?.tmuxName ?? "";
    expect(sup.get("workspace:idle")?.state).toBe("live");
    expect(live.has(tmuxName)).toBe(true);

    // A heartbeat pong must NOT count as activity (else idle never trips).
    clock += 2000;
    sup.markPong("workspace:idle");
    // Let a sweep tick run with the clock past idleReapMs.
    await new Promise((r) => setTimeout(r, 60));
    expect(sup.get("workspace:idle")).toBeUndefined(); // reaped from registry
    expect(live.has(tmuxName)).toBe(false); // tmux killed

    // Next inbound cold-starts a fresh lane (reap is invisible to the user).
    await sup.ensureSession("workspace:idle", "/tmp/p");
    expect(sup.get("workspace:idle")?.state).toBe("spawning");
    await sup.shutdown();
  });

  test("idle-reap: egress activity (markActivity) defers the reap — a long turn isn't killed (#1)", async () => {
    let clock = 1_000_000;
    const { sup, live } = makeSup({
      now: () => clock,
      idleReapMs: 1000,
      sweepIntervalMs: 15,
    });
    await sup.ensureSession("workspace:busy", "/tmp/p");
    sup.markPong("workspace:busy");
    const tmuxName = sup.get("workspace:busy")?.tmuxName ?? "";

    // The lane is mid-turn: no new inbound, but it keeps posting progress/replies.
    clock += 900;
    sup.markActivity("workspace:busy"); // egress bump
    clock += 900; // total 1800 > idleReapMs since INBOUND, but only 900 since egress
    await new Promise((r) => setTimeout(r, 60));
    expect(sup.get("workspace:busy")?.state).toBe("live"); // NOT reaped
    expect(live.has(tmuxName)).toBe(true);

    // Once egress stops too, the reap proceeds.
    clock += 1100;
    await new Promise((r) => setTimeout(r, 60));
    expect(sup.get("workspace:busy")).toBeUndefined();
    await sup.shutdown();
  });

  test("idle-reap does NOT reap a lane whose transcript is still being written (Q5 long-job)", async () => {
    let clock = 5_000_000;
    let txMtime = clock; // transcript fresh
    const { sup, live } = makeSup({
      now: () => clock,
      idleReapMs: 1000,
      sweepIntervalMs: 0,
      transcriptMtimeMs: () => txMtime,
    });
    await sup.ensureSession("workspace:longjob", "/tmp/p");
    sup.markPong("workspace:longjob");
    const tmuxName = sup.get("workspace:longjob")?.tmuxName ?? "";

    // No user activity for well past idleReapMs, but the transcript keeps advancing.
    clock += 5000;
    txMtime = clock; // job wrote the transcript just now
    await sup.sweep();
    expect(sup.get("workspace:longjob")?.state).toBe("live"); // NOT reaped
    expect(live.has(tmuxName)).toBe(true);

    // Now the job truly stops: transcript goes stale too → reap proceeds.
    clock += 5000; // txMtime stays at the old value → stale
    await sup.sweep();
    expect(sup.get("workspace:longjob")).toBeUndefined();
    await sup.shutdown();
  });

  test("idle-reap: a non-live lane (spawning/backoff/breaker) is never reaped — bookkeeping survives (#1)", async () => {
    let clock = 1_000_000;
    const { sup } = makeSup({
      now: () => clock,
      idleReapMs: 1000,
      sweepIntervalMs: 15,
    });
    await sup.ensureSession("workspace:cold", "/tmp/p");
    // Never markPong → stays `spawning` (any non-live state must be exempt: a
    // reap would registry.delete the entry and erase failure/breaker bookkeeping).
    expect(sup.get("workspace:cold")?.state).toBe("spawning");
    clock += 5000; // way past idleReapMs
    await new Promise((r) => setTimeout(r, 60));
    expect(sup.get("workspace:cold")).toBeDefined(); // still tracked, not erased
    await sup.shutdown();
  });

  // Layer B (wedge self-heal): a lane whose shim lost the broker socket
  // reconnect-loops with a token the broker can't verify, so it never re-enters
  // the IPC heartbeat's `conns` set and is never pinged/recycled there. Its tmux
  // is still ALIVE, so the existing `live && !tmuxHasSession` sweep branch misses
  // it. It sits `state:"live"` with a frozen lastPongAt. The sweep must detect a
  // live-but-silent lane (stale lastPongAt while tmux is alive) and recycle it.
  test("sweep recycles a live lane whose shim is wedged (stale pong, tmux alive)", async () => {
    let clock = 1_000_000;
    const { sup, calls, live } = makeSup({
      now: () => clock,
      staleLanePongMs: 90_000,
    });
    await sup.ensureSession("workspace:wedged", "/tmp/p");
    sup.markPong("workspace:wedged"); // → live, lastPongAt = clock
    const tmuxName = sup.get("workspace:wedged")?.tmuxName ?? "";
    expect(sup.get("workspace:wedged")?.state).toBe("live");
    expect(live.has(tmuxName)).toBe(true); // tmux is alive

    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    const spawnsBefore = calls.filter((c) => c.args[0] === "new-session").length;

    clock += 100_000; // 100s of silence (> 90s threshold), tmux still alive
    await sup.sweep();

    // Recycled: the wedged lane's tmux was killed and a fresh one respawned.
    const killsAfter = calls.filter((c) => c.args[0] === "kill-session").length;
    const spawnsAfter = calls.filter((c) => c.args[0] === "new-session").length;
    expect(killsAfter).toBeGreaterThan(killsBefore);
    expect(spawnsAfter).toBeGreaterThan(spawnsBefore);
    await sup.shutdown();
  });

  test("sweep leaves a live lane alone while it is still ponging (fresh lastPongAt)", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({ now: () => clock, staleLanePongMs: 90_000 });
    await sup.ensureSession("workspace:healthy", "/tmp/p");
    sup.markPong("workspace:healthy");
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    clock += 30_000; // 30s < 90s threshold
    sup.markPong("workspace:healthy"); // still ponging
    await sup.sweep();

    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);
    expect(sup.get("workspace:healthy")?.state).toBe("live");
    await sup.shutdown();
  });

  // Layer C (boot reconcile robustness): at boot the in-memory registry is empty,
  // so every persisted lane is from a prior broker and unadoptable (its token can
  // never verify). reconcileOnBoot must kill each one's tmux UNCONDITIONALLY —
  // gating on a `tmuxHasSession` probe that can transiently false-negative (tmux
  // server momentarily down) would leak a live orphan past the restart.
  test("reconcileOnBoot kills every persisted lane's tmux, even when has-session reads false", async () => {
    const live = new Set<string>(["hermes-alive-1"]); // an alive lane from a prior broker
    writeFileSync(
      registryPath,
      JSON.stringify({
        sessions: [
          { sessionKey: "workspace:a", tmuxName: "hermes-alive-1" },
          { sessionKey: "workspace:b", tmuxName: "hermes-ghost-2" }, // has-session reads false
        ],
      })
    );
    const { spawn, calls } = makeSpawn({ liveSessions: live });
    const sup = createSessionSupervisor({
      sockPath: join(dir, "broker.sock"),
      registryPath,
      spawn,
      sweepIntervalMs: 0,
    });
    const killed = calls
      .filter((c) => c.args[0] === "kill-session")
      .map((c) => c.args[c.args.indexOf("-t") + 1]);
    expect(killed).toContain("hermes-alive-1");
    expect(killed).toContain("hermes-ghost-2"); // killed despite has-session=false
    await sup.shutdown();
  });

  // T2a: the sweep is the BACKUP for a lost/raced connect watchdog. A lane stuck
  // "spawning" past connectTimeout is recycled even with a LIVE tmux (the 64-min
  // hang: heavy-MCP cold-start wedged claude before it said hello). The old gate
  // (`!tmuxHasSession`) left that case stuck "spawning" forever.
  test("sweep recycles a spawning lane past connectTimeout even with a live tmux (64-min-hang backup)", async () => {
    let clock = 1_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      staleLanePongMs: 90_000,
      connectTimeoutMs: 10_000,
    });
    await sup.ensureSession("workspace:booting", "/tmp/p"); // spawning, never pongs
    expect(sup.get("workspace:booting")?.state).toBe("spawning");
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    clock += 100_000; // well past connectTimeoutMs; tmux still alive
    await sup.sweep();

    // Recycled (kill + respawn) despite the live tmux — no longer stuck spawning.
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  // Issue #2: the failure counter must reset on a TIME basis (stable uptime), not
  // only when a fresh inbound arrives while live+stable. A lane that wedges once
  // per quiet period (auto-recycle → recordFailure) otherwise accumulates isolated
  // failures across days of healthy uptime and the Nth wedge falsely trips the
  // breaker. The sweep, which runs on its own cadence with no inbound, must clear
  // failures once the lane has been live for stableResetMs.
  test("sweep time-resets the failure counter for a long-stable live lane (no inbound needed)", async () => {
    let clock = 1_000_000;
    const { sup } = makeSup({
      now: () => clock,
      breakerThreshold: 3,
      stableResetMs: 60_000,
      // Keep the wedge-self-heal branch out of this test: we re-pong on the same
      // mocked clock, so a low stale-pong window would recycle the lane (and re-add
      // a failure) before we can assert the time-based reset alone.
      staleLanePongMs: 10_000_000,
    });
    await sup.ensureSession("workspace:s2", "/tmp/p");
    sup.markPong("workspace:s2"); // → live, bootAt = clock
    // Two isolated auto-recycles leave failures=2 (below threshold=3). Each recycle
    // respawns, so re-pong it back to live and let stable uptime accrue.
    await sup.recycleSession("workspace:s2", "wedge 1");
    sup.markPong("workspace:s2");
    clock += 120_000; // stable for > stableResetMs
    await sup.recycleSession("workspace:s2", "wedge 2");
    sup.markPong("workspace:s2");
    expect(sup.get("workspace:s2")?.failures).toBeGreaterThan(0);

    // Sweep with the lane stable for > stableResetMs since its last (re)boot, and
    // pong still fresh so only the time-based failure reset fires.
    clock += 120_000;
    sup.markPong("workspace:s2");
    await sup.sweep();
    expect(sup.get("workspace:s2")?.state).toBe("live");
    expect(sup.get("workspace:s2")?.failures).toBe(0);
    await sup.shutdown();
  });

  // Issue #7: a tmux-layer spawn failure leaves the lane in `backoff` with NO
  // retry scheduled, so the triggering inbox row black-holes until the next user
  // inbound. The sweep must respawn a backoff lane once its backoff window has
  // elapsed — WITHOUT accounting a fresh failure.
  test("sweep respawns a backoff lane after its window elapses (failed spawn self-heals)", async () => {
    let clock = 1_000_000;
    let failSpawn = true;
    const { sup, calls } = makeSup({
      now: () => clock,
      breakerThreshold: 5,
      backoffBaseMs: 1000,
      failNewSession: () => failSpawn,
    });
    // Cold-start: the tmux new-session fails → recordFailure → state 'backoff'.
    await sup.ensureSession("workspace:bo", "/tmp/p");
    expect(sup.get("workspace:bo")?.state).toBe("backoff");
    const failuresAfterSpawn = sup.get("workspace:bo")?.failures ?? 0;
    const spawnsBefore = calls.filter((c) => c.args[0] === "new-session").length;

    // Before the backoff window elapses the sweep must NOT respawn.
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "new-session").length).toBe(spawnsBefore);

    // Window elapsed and tmux now spawns cleanly → sweep respawns it, no extra failure.
    failSpawn = false;
    clock += 5000;
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "new-session").length).toBeGreaterThan(spawnsBefore);
    expect(sup.get("workspace:bo")?.state).toBe("spawning");
    // The backoff retry is NOT a new failure: the count is unchanged (a successful
    // spawn leaves failures as-is; markPong/stable-uptime later resets it).
    expect(sup.get("workspace:bo")?.failures).toBe(failuresAfterSpawn);
    await sup.shutdown();
  });

  // Issue #45: freshSessionId (the breaker half-open poison-abandon decision) is
  // persisted but reconcileOnBoot did not repopulate it, so after a daemon restart
  // newEntry() left it undefined and the lane --resume'd the SAME crashing
  // transcript — replaying the breaker storm every boot. reconcileOnBoot must carry
  // a persisted freshSessionId so the first cold-start spawns on the fresh id.
  test("reconcileOnBoot carries a persisted freshSessionId so the restart does not resume the poisoned transcript", async () => {
    const freshId = "11111111-2222-4333-8444-555555555555";
    const deterministicId = sessionUuidFor("workspace:poison");
    writeFileSync(
      registryPath,
      JSON.stringify({
        sessions: [
          {
            sessionKey: "workspace:poison",
            tmuxName: sanitizeTmuxName("workspace:poison"),
            freshSessionId: freshId,
          },
        ],
      })
    );
    // The deterministic transcript "exists" (and is the poison); the fresh id does not.
    const { spawn, calls } = makeSpawn({ liveSessions: new Set<string>() });
    const sup = createSessionSupervisor({
      sockPath: join(dir, "broker.sock"),
      registryPath,
      spawn,
      sweepIntervalMs: 0,
      claudeSessionExists: (_cwd, uuid) => uuid === deterministicId,
    });
    await sup.ensureSession("workspace:poison", "/tmp/p");
    const newSession = calls.find((c) => c.args[0] === "new-session");
    const joined = newSession?.args.join(" ") ?? "";
    // Cold-start must spawn on the carried fresh id, NOT --resume the poison.
    expect(joined).toContain("--session-id");
    expect(joined).toContain(freshId);
    expect(joined).not.toContain("--resume");
    expect(joined).not.toContain(deterministicId);
    expect(sup.get("workspace:poison")?.freshSessionId).toBe(freshId);
    await sup.shutdown();
  });

  // Extra: resetLane mints a fresh random session uuid (abandon the transcript)
  // and manually recycles (clears breaker + backoff, respawns immediately).
  test("resetLane mints a fresh session id and manual-recycles the lane", async () => {
    const deterministicId = sessionUuidFor("workspace:reset");
    const { sup, calls } = makeSup({
      breakerThreshold: 1,
      // The deterministic transcript exists — a normal spawn would --resume it.
      claudeSessionExists: (_cwd, uuid) => uuid === deterministicId,
    });
    await sup.ensureSession("workspace:reset", "/tmp/p");
    sup.markPong("workspace:reset");
    // Drive the lane into breaker-open so we can prove reset clears it too.
    await sup.recycleSession("workspace:reset", "wedged"); // threshold=1 → breaker-open
    expect(sup.get("workspace:reset")?.state).toBe("breaker-open");

    const spawnsBefore = calls.filter((c) => c.args[0] === "new-session").length;
    await sup.resetLane("workspace:reset");

    const entry = sup.get("workspace:reset");
    expect(entry?.failures).toBe(0); // manual recycle cleared the breaker accounting
    expect(entry?.state).toBe("spawning"); // respawned immediately
    expect(entry?.freshSessionId).toBeDefined();
    expect(entry?.freshSessionId).not.toBe(deterministicId);
    // The respawn uses the fresh id with --session-id, not the poisoned --resume.
    const resetSpawn = calls.filter((c) => c.args[0] === "new-session").slice(spawnsBefore)[0];
    const joined = resetSpawn?.args.join(" ") ?? "";
    expect(joined).toContain("--session-id");
    expect(joined).toContain(entry?.freshSessionId ?? "");
    expect(joined).not.toContain("--resume");
    await sup.shutdown();
  });

  test("resetLane is a no-op for an unknown lane", async () => {
    const { sup, calls } = makeSup();
    const before = calls.length;
    await sup.resetLane("workspace:nope");
    expect(calls.length).toBe(before); // nothing spawned/killed
    await sup.shutdown();
  });

  // Issue #86: idle-reap does registry.delete + persist, which (before the fix)
  // erased the persisted freshSessionId — the ONLY record of the breaker's
  // poison-abandon decision. Chain: breaker half-open abandons a resume-crashing
  // transcript onto a fresh id → lane runs fine → idles → reaped → daemon restart
  // → newEntry() finds no carry-over → --resume of the KNOWN-POISONED deterministic
  // transcript → replays the boot-failure storm AND discards the good conversation.
  // A durable identity tombstone (written at the decision, kept across the reap)
  // must restore the fresh id at newEntry() after the restart.
  test("#86: a reaped breaker poison-abandon is restored (fresh id, not the poisoned --resume) after a daemon restart", async () => {
    let clock = 1_000_000;
    const key = "workspace:poison86";
    const deterministicId = sessionUuidFor(key);
    // The deterministic transcript "exists" (the poison); fresh ids never do.
    const claudeSessionExists = (_cwd: string, uuid: string) => uuid === deterministicId;

    // --- Daemon 1: drive the breaker poison-abandon, then let idle-reap fire. ---
    const live1 = new Set<string>();
    const { spawn: spawn1 } = makeSpawn({ liveSessions: live1 });
    const sup1 = createSessionSupervisor({
      sockPath: join(dir, "broker.sock"),
      registryPath,
      spawn: spawn1,
      sweepIntervalMs: 0,
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      breakerThreshold: 1,
      breakerCooldownMs: 60_000,
      idleReapMs: 1000,
      now: () => clock,
      claudeSessionExists,
    });
    await sup1.ensureSession(key, "/tmp/p");
    sup1.markPong(key);
    // A BOOT failure (resume-crash signature) → breaker-open at threshold=1.
    await sup1.recycleSession(key, "connect timeout (no hello)");
    clock += 61_000;
    await sup1.ensureSession(key, "/tmp/p"); // half-open → mints the poison-abandon fresh id
    const fresh = sup1.get(key)?.freshSessionId;
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(deterministicId);
    sup1.markPong(key); // lane runs fine on the fresh id → promoted to live

    clock += 2000; // no user activity → idle-reap deletes the registry row (+persist)
    await sup1.sweep();
    expect(sup1.get(key)).toBeUndefined(); // reaped
    await sup1.shutdown();

    // --- Daemon 2: restart on the same registry, cold-start the lane. ---
    const { spawn: spawn2, calls: calls2 } = makeSpawn({ liveSessions: new Set<string>() });
    const sup2 = createSessionSupervisor({
      sockPath: join(dir, "broker.sock"),
      registryPath,
      spawn: spawn2,
      sweepIntervalMs: 0,
      claudeSessionExists,
    });
    await sup2.ensureSession(key, "/tmp/p");
    const joined = calls2.find((c) => c.args[0] === "new-session")?.args.join(" ") ?? "";
    // Must restore the fresh (non-poisoned) id — NOT --resume the known-poisoned transcript.
    expect(joined).toContain("--session-id");
    expect(joined).toContain(fresh ?? "");
    expect(joined).not.toContain("--resume");
    expect(joined).not.toContain(deterministicId);
    expect(sup2.get(key)?.freshSessionId).toBe(fresh);
    await sup2.shutdown();
  });

  // Issue #86 (same chain): a user's /reset abandons the transcript onto a fresh id;
  // if the lane is reaped and the daemon restarts, the /reset must survive — the lane
  // must NOT cold-start the discarded (pre-reset) deterministic transcript.
  test("#86: a user's /reset survives a reap + daemon restart (does not resume the discarded transcript)", async () => {
    let clock = 2_000_000;
    const key = "workspace:reset86";
    const deterministicId = sessionUuidFor(key);
    const claudeSessionExists = (_cwd: string, uuid: string) => uuid === deterministicId;

    const { spawn: spawn1 } = makeSpawn({ liveSessions: new Set<string>() });
    const sup1 = createSessionSupervisor({
      sockPath: join(dir, "broker.sock"),
      registryPath,
      spawn: spawn1,
      sweepIntervalMs: 0,
      backoffBaseMs: 5,
      idleReapMs: 1000,
      now: () => clock,
      claudeSessionExists,
    });
    await sup1.ensureSession(key, "/tmp/p");
    sup1.markPong(key);
    await sup1.resetLane(key); // mint fresh + manual recycle
    const fresh = sup1.get(key)?.freshSessionId;
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(deterministicId);
    sup1.markPong(key); // live on the fresh id

    clock += 2000;
    await sup1.sweep(); // idle-reap deletes the row (+persist)
    expect(sup1.get(key)).toBeUndefined();
    await sup1.shutdown();

    const { spawn: spawn2, calls: calls2 } = makeSpawn({ liveSessions: new Set<string>() });
    const sup2 = createSessionSupervisor({
      sockPath: join(dir, "broker.sock"),
      registryPath,
      spawn: spawn2,
      sweepIntervalMs: 0,
      claudeSessionExists,
    });
    await sup2.ensureSession(key, "/tmp/p");
    const joined = calls2.find((c) => c.args[0] === "new-session")?.args.join(" ") ?? "";
    expect(joined).toContain("--session-id");
    expect(joined).toContain(fresh ?? "");
    expect(joined).not.toContain("--resume");
    expect(joined).not.toContain(deterministicId);
    expect(sup2.get(key)?.freshSessionId).toBe(fresh);
    await sup2.shutdown();
  });

  test("lane prompt carries the reply-SLA cadence belt (in the prompt FILE, not argv)", async () => {
    const { sup, calls } = makeSup();
    await sup.ensureSession("workspace:cad", "/tmp/projA");
    const joined = (calls.find((c) => c.args[0] === "new-session")?.args ?? []).join(" ");
    expect(joined).toContain("--append-system-prompt-file"); // #59: path, not content
    expect(joined).not.toContain("every ~4 min"); // content must NOT be in ps
    expect(readFileSync(join(dir, "lane-append-prompt.txt"), "utf8")).toContain("every ~4 min");
  });

  test("compareVersionDirs sorts numerically (10.0.0 > 9.0.0), ascending for Array.sort", () => {
    // Plain lexicographic sort gets this wrong: '10.0.0' < '9.0.0' as strings.
    const dirs = ["9.0.0", "10.0.0", "1.2.0", "1.10.0", "1.9.0"];
    const sorted = [...dirs].sort(compareVersionDirs);
    expect(sorted[sorted.length - 1]).toBe("10.0.0"); // highest is last
    expect(sorted).toEqual(["1.2.0", "1.9.0", "1.10.0", "9.0.0", "10.0.0"]);
    // Equal versions compare to 0; a shorter version is treated as trailing zeros.
    expect(compareVersionDirs("1.2.0", "1.2.0")).toBe(0);
    expect(compareVersionDirs("1.2", "1.2.1")).toBeLessThan(0);
    // Non-numeric (pre-release) components fall back to a string compare, not NaN.
    expect(compareVersionDirs("1.0.0-beta", "1.0.0-alpha")).toBeGreaterThan(0);
  });

  describe("reply-SLA actual activity (2026/10/06)", () => {
    function activityLane(extra: Parameters<typeof makeSup>[0] = {}) {
      let clock = 9_000_000;
      let owed: number | null = clock;
      let work: number | null = null;
      let pane = "";
      const statuses: Array<{ at: number; text: string }> = [];
      const made = makeSup({
        now: () => clock,
        idleReapMs: 0,
        staleLanePongMs: 90_000,
        nudgeMaxCount: 0,
        transcriptMtimeMs: () => clock,
        transcriptWorkMs: () => work,
        transcriptAssistantTextMs: () => null,
        oldestUnansweredAt: () => owed,
        capturePaneText: () => pane,
        onStatus: (_sk, text) => statuses.push({ at: clock, text }),
        onWorking: (_sk, text) => {
          if (text !== null) statuses.push({ at: clock, text });
        },
        workingGraceMs: Number.MAX_SAFE_INTEGER,
        ...extra,
      });
      const key = "workspace:actual-work";
      const reconciledKills = made.calls.filter((c) => c.args[0] === "kill-session").length;
      return {
        ...made,
        key,
        statuses,
        get clock() {
          return clock;
        },
        get owed() {
          return owed;
        },
        set owed(value: number | null) {
          owed = value;
        },
        get work() {
          return work;
        },
        set work(value: number | null) {
          work = value;
        },
        get pane() {
          return pane;
        },
        set pane(value: string) {
          pane = value;
        },
        async start() {
          await made.sup.ensureSession(key, "/tmp/p");
          made.sup.markPong(key);
          await made.sup.sweep();
        },
        async tick(ms = 30_000) {
          clock += ms;
          made.sup.markPong(key);
          await made.sup.sweep();
        },
        kills() {
          return made.calls.filter((c) => c.args[0] === "kill-session").length - reconciledKills;
        },
      };
    }

    test("routine pending activity uses a deduplicated editable indicator, not channel notices", async () => {
      const indicators: Array<string | null> = [];
      const notices: string[] = [];
      const feed = createActivityFeed(() => ({
        async post(_chat, text) {
          indicators.push(text);
          return "status";
        },
        async edit(_chat, _id, text) {
          indicators.push(text);
        },
        async del() {
          indicators.push(null);
        },
      }));
      const lane = activityLane({
        onWorking: (_sk, text, owner) => {
          void (text === null ? feed.clear("chat", owner) : feed.status("chat", text, "telegram", owner));
        },
        onStatus: (_sk, text) => notices.push(text),
      });
      await lane.start();
      for (let i = 0; i < 20; i++) {
        lane.work = lane.clock;
        await lane.tick();
      }
      expect(notices).toHaveLength(0);
      expect(indicators).toEqual(["仲有活動，等緊回覆 / still active; reply pending"]);
      expect(lane.sup.get(lane.key)?.lastEgressAt).toBeUndefined();
      expect(lane.kills()).toBe(0);
      lane.owed = null;
      await lane.tick();
      expect(indicators.at(-1)).toBeNull();
      await lane.sup.shutdown();
    });

    for (const boundary of ["follow-up", "final then new turn"]) {
      test(`pending status is offered again after ${boundary} removes its surface`, async () => {
        let visible = "";
        const lane = activityLane({
          onWorking: (_sk, text) => {
            visible = text ?? "";
          },
        });
        await lane.start();
        for (let i = 0; i < 4; i++) {
          lane.work = lane.clock;
          await lane.tick();
        }
        expect(visible).toContain("still active");
        visible = "";
        if (boundary === "final then new turn") lane.owed = lane.clock;
        for (let i = 0; i < 4; i++) {
          lane.work = lane.clock;
          await lane.tick();
        }
        expect(visible).toContain("still active");
        await lane.sup.shutdown();
      });
    }

    test("failed pending delivery can retry without manufacturing fresh activity", async () => {
      let attempts = 0;
      let visible = "";
      const lane = activityLane({
        onWorking: (_sk, text) => {
          if (++attempts === 1) throw new Error("transport failed");
          visible = text ?? "";
        },
      });
      await lane.start();
      for (let i = 0; i < 8; i++) {
        lane.work = lane.clock;
        await lane.tick();
      }
      expect(attempts).toBe(2);
      expect(visible).toContain("still active");
      expect(lane.sup.get(lane.key)?.lastEgressAt).toBeUndefined();
      await lane.sup.shutdown();
    });

    test("pending indicator clears on recycle but recovery still emits its channel notice", async () => {
      const indicators: Array<string | null> = [];
      const notices: string[] = [];
      const lane = activityLane({
        onWorking: (_sk, text) => indicators.push(text),
        onStatus: (_sk, text) => notices.push(text),
      });
      await lane.start();
      await lane.tick(120_000);
      expect(indicators[0]).toContain("no new activity for 2m");
      expect(notices).toHaveLength(0);
      await lane.tick(480_001);
      expect(lane.kills()).toBe(1);
      expect(indicators.at(-1)).toBeNull();
      expect(notices).toHaveLength(1);
      expect(lane.sup.get(lane.key)?.lastEgressAt).toBeUndefined();
      await lane.sup.shutdown();
    });

    test("a pending turn does not reuse the channel-notice fallback when the indicator is unwired", async () => {
      const notices: string[] = [];
      const lane = activityLane({ onStatus: (_sk, text) => notices.push(text), onWorking: undefined });
      await lane.start();
      lane.work = lane.clock;
      await lane.tick(120_000);
      expect(notices).toHaveLength(0);
      await lane.sup.shutdown();
    });

    test("fresh queue mtime and new follow-ups cannot hold a lane with no work past ten minutes", async () => {
      const lane = activityLane();
      await lane.start();
      for (let i = 0; i < 20; i++) {
        await lane.sup.ensureSession(lane.key, "/tmp/p"); // inbound touches lastActivityAt
        await lane.tick();
      }
      expect(lane.kills()).toBe(0); // full initial allowance
      await lane.tick();
      expect(lane.kills()).toBe(1); // mtime stays fresh throughout
      expect(lane.sup.get(lane.key)?.slaRecycles).toBe(1);
      await lane.sup.shutdown();
    });

    test("parent and subagent token growth protect work beyond ten minutes", async () => {
      for (const subagent of [false, true]) {
        const lane = activityLane({ transcriptMtimeMs: () => 1 });
        lane.pane = subagent
          ? "○ general-purpose Private task 1s · ↓ 1k tokens"
          : "✶ Thinking… (1s · ↓ 1k tokens)";
        await lane.start();
        for (let i = 1; i <= 30; i++) {
          lane.pane = subagent
            ? `○ general-purpose Private task ${i * 30}s · ↓ ${i + 1}k tokens`
            : `✶ Thinking… (${i * 30}s · ↓ ${i + 1}k tokens)`;
          await lane.tick();
        }
        expect(lane.kills()).toBe(0);
        expect(lane.statuses.some((s) => s.text.includes("still active"))).toBe(true);
        expect(
          lane.statuses.every((s) => !s.text.includes("Private task") && !s.text.includes("Thinking"))
        ).toBe(true);
        await lane.sup.shutdown();
      }
    });

    test("Gum mixed-CJK native token growth protects the lane without leaking its caption", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      lane.pane = "· 核對 cutover gate… (26m 18s · ↓ 43.8k tokens)";
      await lane.start();
      for (let i = 1; i <= 30; i++) {
        lane.pane = `· 核對 cutover gate… (${1578 + i * 30}s · ↓ ${43.8 + i}k tokens)`;
        await lane.tick();
      }
      expect(lane.kills()).toBe(0);
      expect(lane.statuses.some((s) => s.text.includes("still active"))).toBe(true);
      expect(lane.statuses.every((s) => !s.text.includes("cutover gate"))).toBe(true);
      await lane.sup.shutdown();
    });

    test("elapsed-only spinner and description changes cannot defer recovery indefinitely", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      lane.pane = "✶ Thinking… (1s · ↓ 4k tokens)";
      await lane.start();
      for (let i = 1; i <= 21; i++) {
        lane.pane = `${i % 2 ? "✶ Working" : "✶ Thinking"}… (${i * 30}s · ↓ 4k tokens)\n○ general-purpose Task ${i} ${i * 30}s · ↓ 9k tokens`;
        await lane.tick();
      }
      expect(lane.kills()).toBe(1);
      await lane.sup.shutdown();
    });

    test("counter disappearance, decreases and redisplayed old footer are baselines, not fresh output", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      lane.pane = "✶ Thinking… (1s · ↓ 100k tokens)";
      await lane.start();
      for (let i = 0; i < 21; i++) {
        lane.pane = i % 3 === 0 ? "" : `✶ Thinking… (${i * 30}s · ↓ ${i % 3 === 1 ? 1 : 100}k tokens)`;
        await lane.tick();
      }
      expect(lane.kills()).toBe(1);
      await lane.sup.shutdown();
    });

    test("real work before a latest follow-up is remembered even after queue-tail eviction", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      lane.owed = null;
      lane.work = lane.clock;
      await lane.start();
      await lane.tick(500_000);
      lane.work = lane.clock;
      await lane.tick(1);
      lane.owed = lane.clock; // follow-up arrived AFTER the real work
      lane.work = null; // queue-heavy bounded tail no longer contains it
      await lane.tick(500_000);
      expect(lane.kills()).toBe(0);
      await lane.tick(100_001);
      expect(lane.kills()).toBe(1);
      await lane.sup.shutdown();
    });

    test("an observed work timestamp survives queue-tail eviction while the original row remains owed", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      await lane.start();
      await lane.tick(500_000);
      lane.work = lane.clock;
      await lane.tick(1);
      lane.work = null;
      await lane.tick(500_000);
      expect(lane.kills()).toBe(0); // oldest row is 1000s old; known work is only 500s old
      await lane.tick(100_001);
      expect(lane.kills()).toBe(1);
      await lane.sup.shutdown();
    });

    test("fresh main-chain Agent work permits a new child token epoch below an old high-water", async () => {
      let transcript = "";
      const lane = activityLane({
        transcriptMtimeMs: () => 1,
        transcriptWorkMs: () => lastActualWorkMs(transcript),
      });
      lane.pane = "○ general-purpose Previous task 1s · ↓ 900k tokens";
      await lane.start();
      lane.pane = "○ general-purpose Previous task 2s · ↓ 901k tokens";
      await lane.tick(100_000); // observed token activity newer than the next transcript timestamp
      transcript = JSON.stringify({
        type: "assistant",
        isSidechain: false,
        timestamp: new Date(lane.clock - 60_000).toISOString(),
        message: { content: [{ type: "tool_use", name: "Agent", input: {} }] },
      });
      lane.pane = "○ general-purpose New task 1s · ↓ 1k tokens";
      await lane.tick(1); // a newly flushed Agent event still establishes a new child epoch
      transcript = JSON.stringify({ type: "queue-operation", operation: "enqueue" });
      for (let i = 0; i < 30; i++) {
        lane.pane = `○ general-purpose New task ${i * 30}s · ↓ ${i + 2}k tokens`;
        await lane.tick();
      }
      expect(lane.kills()).toBe(0);
      await lane.sup.shutdown();
    });

    test("child-only counter reset below the old peak is conservatively unproven without main-chain work", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      lane.pane = "○ general-purpose Previous task 1s · ↓ 900k tokens";
      await lane.start();
      for (let i = 0; i < 21; i++) {
        lane.pane = `○ general-purpose New task ${i * 30}s · ↓ ${i + 1}k tokens`;
        await lane.tick();
      }
      expect(lane.kills()).toBe(1); // no reliable new-child identity in native pane output
      await lane.sup.shutdown();
    });

    test("an elapsed-only spinner cannot mask a known 529 after real activity expires", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      await lane.start();
      for (let i = 0; i < 21; i++) {
        lane.pane = `⏺ API Error: Repeated 529 Overloaded errors. The API is at capacity\n✶ Thinking… (${i * 30}s · ↓ 4k tokens)\n❯ `;
        await lane.tick();
      }
      expect(lane.kills()).toBe(0); // known upstream failure holds; no generic recycle
      expect(lane.sup.get(lane.key)?.upstreamHold).toBeDefined();
      expect(lane.statuses.some((s) => s.text.includes("upstream overloaded"))).toBe(true);
      expect(lane.sup.get(lane.key)?.lastEgressAt).toBeUndefined();
      await lane.sup.shutdown();
    });

    test("an elapsed-only spinner cannot mask a usage-policy refusal's quarantine-before-reset", async () => {
      let quarantines = 0;
      const lane = activityLane({
        transcriptMtimeMs: () => 1,
        quarantineOwed: () => {
          quarantines++;
          lane.owed = null;
          return 1;
        },
      });
      await lane.start();
      for (let i = 0; i < 21; i++) {
        lane.pane = `⏺ API Error: Claude Code is unable to respond: violates our usage policy\n✶ Thinking… (${i * 30}s · ↓ 4k tokens)\n❯ `;
        await lane.tick();
      }
      expect(quarantines).toBe(1);
      expect(lane.sup.get(lane.key)?.freshSessionId).toBeDefined();
      expect(lane.sup.get(lane.key)?.slaRecycles).toBeUndefined();
      expect(lane.kills()).toBe(1); // the policy-specific fresh reset, not resume recycling
      await lane.sup.shutdown();
    });

    test("nonfinite or future transcript probe values never manufacture activity", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      await lane.start();
      for (let i = 0; i < 21; i++) {
        lane.work = i % 2 === 0 ? NaN : lane.clock + 10_000_000;
        await lane.tick();
      }
      expect(lane.kills()).toBe(1);
      await lane.sup.shutdown();
    });

    test("agent progress before a follow-up protects work, then genuinely expires", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      lane.owed = null;
      await lane.start();
      await lane.tick(100_000);
      lane.sup.markActivity(lane.key); // explicit agent progress, not broker status
      await lane.tick(1);
      lane.owed = lane.clock;
      await lane.tick(550_000);
      expect(lane.kills()).toBe(0);
      await lane.tick(50_001);
      expect(lane.kills()).toBe(1);
      await lane.sup.shutdown();
    });

    test("a fresh prompt on a long-idle healthy lane receives its own initial allowance", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      lane.owed = null;
      await lane.start();
      await lane.tick(1_000_000);
      lane.owed = lane.clock;
      await lane.tick(300_001);
      expect(lane.kills()).toBe(0);
      await lane.tick(300_000);
      expect(lane.kills()).toBe(1);
      await lane.sup.shutdown();
    });

    test("automatic status cadence is bounded at 120s, resets when clear, and never keeps a lane alive", async () => {
      const lane = activityLane();
      await lane.start();
      await lane.tick(119_999);
      expect(lane.statuses).toHaveLength(0);
      await lane.tick(1);
      expect(lane.statuses).toHaveLength(1);
      expect(lane.statuses[0].text).toContain("no new activity for 2m");
      expect(lane.sup.get(lane.key)?.lastEgressAt).toBeUndefined();
      for (let i = 0; i < 4; i++) await lane.tick();
      expect(lane.statuses).toHaveLength(2);
      lane.owed = null;
      await lane.tick();
      const before = lane.statuses.length;
      lane.owed = lane.clock;
      await lane.tick(119_999);
      expect(lane.statuses).toHaveLength(before);
      await lane.tick(1);
      expect(lane.statuses).toHaveLength(before + 1);
      await lane.tick(480_001);
      expect(lane.kills()).toBe(1);
      expect(lane.sup.get(lane.key)?.lastEgressAt).toBeUndefined();
      await lane.sup.shutdown();
    });

    test("fresh explicit agent progress shields an older owed row without a native spinner", async () => {
      const lane = activityLane({ transcriptMtimeMs: () => 1 });
      await lane.start();
      for (let i = 0; i < 30; i++) {
        if (i % 10 === 0) lane.sup.markActivity(lane.key);
        await lane.tick();
      }
      expect(lane.kills()).toBe(0);
      await lane.tick(600_001);
      expect(lane.kills()).toBe(1);
      await lane.sup.shutdown();
    });
  });

  test("reply-SLA: pong fresh but transcript silent past N while owing a reply → status + recycle; working lane → no trip", async () => {
    let clock = 9_000_000;
    let txMtime = clock;
    let unanswered: number | null = null;
    const statuses: Array<{ sk: string; text: string }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000, // advance in ~this-sized steps so no suspend-gap is detected
      replySlaMs: 300_000,
      staleLanePongMs: 90_000,
      suspendGraceMs: 30_000,
      transcriptMtimeMs: () => txMtime,
      oldestUnansweredAt: () => unanswered,
      onStatus: (sk, text) => statuses.push({ sk, text }),
    });
    await sup.ensureSession("workspace:sla", "/tmp/p");
    sup.markPong("workspace:sla");
    await sup.sweep(); // baseline
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    // Phase 1 — message arrives, lane WORKS: shim pongs + transcript advances → NO trip.
    unanswered = clock;
    for (let i = 0; i < 12; i++) {
      clock += 30_000;
      sup.markPong("workspace:sla"); // shim alive (pongs regardless of claude busyness)
      txMtime = clock; // claude is producing
      await sup.sweep();
    }
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);
    expect(statuses).toHaveLength(0); // No editable indicator callback is wired here.

    // Phase 2 — claude WEDGES: shim STILL pongs (connected-but-mute), transcript frozen,
    // reply still owed → SLA trips (pong-wedge can't see it, pong is fresh).
    // NOTE: the transcript DID advance after the owed message (phase 1), so the
    // reply-egress nudge gets first crack — 2 nudges (120s cooldown apart) hold the
    // recycle before the SLA recycle path takes over. The loop runs long enough to
    // exhaust that budget; the end state (status + recycle) is unchanged.
    const txFrozen = clock;
    for (let i = 0; i < 20; i++) {
      clock += 30_000;
      sup.markPong("workspace:sla"); // pong stays fresh → pong-wedge must NOT fire
      txMtime = txFrozen; // transcript frozen → stale
      await sup.sweep();
    }
    expect(statuses.some((s) => s.sk === "workspace:sla" && s.text.startsWith("🔄"))).toBe(true);
    // The status must carry TEXT, not a bare emoji. Discord jumbo-renders an
    // emoji-ONLY message (a giant blue 🔄) and it tells the operator nothing about
    // what happened — Benjamin: "第一好核突" (2026-07-17).
    const slaStatus = statuses.find((s) => s.text.startsWith("🔄"))!;
    expect(slaStatus.text.length).toBeGreaterThan(4);
    expect(/[a-z一-鿿]/i.test(slaStatus.text)).toBe(true); // has real words, not just symbols
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  test("reply-SLA: recent progress holds past the base timeout; stale progress releases to recycle (2026-08-31)", async () => {
    // Live incident: a long rebuild posted progress throughout the turn, but one
    // step took 5m20s between updates. The 5m reply-SLA ignored the explicit
    // progress clock and killed the lane 3s before the next monitor event landed.
    let clock = 9_000_000;
    const owedAt = clock;
    const txFrozen = clock;
    const { sup, calls } = makeSup({
      now: () => clock,
      replySlaMs: 300_000,
      staleLanePongMs: 90_000,
      nudgeMaxCount: 0,
      transcriptMtimeMs: () => txFrozen,
      transcriptAssistantTextMs: () => null,
      oldestUnansweredAt: () => owedAt,
      capturePaneText: () => "",
    });
    await sup.ensureSession("workspace:progress-sla", "/tmp/p");
    sup.markPong("workspace:progress-sla");
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    // A real progress egress happened after the inbound. Its age is already just
    // over the base 5m SLA, matching the live 5m20s monitor gap, but the turn is
    // demonstrably active and must stay alive.
    clock += 240_000;
    sup.markActivity("workspace:progress-sla");
    clock += 330_000;
    sup.markPong("workspace:progress-sla");
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);

    // Progress is a heartbeat, not a permanent exemption. Once it has also gone
    // stale, the same owed row returns to the normal reply-SLA recycle path.
    clock += 300_001;
    sup.markPong("workspace:progress-sla");
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  test("reply-SLA N-cap: a forever-owed row stops recycling after slaMaxRecycles + alerts once (2026-07-09 unbounded-loop incident)", async () => {
    // Live incident: a stuck relay answer left a row unanswerable, so the SLA
    // recycled the SAME owed row every 5.5 min for ~8 h (99×). The breaker never
    // caught it because each respawn's stable-reset cleared `failures`. The N-cap
    // is a SEPARATE counter immune to stable-reset: after slaMaxRecycles on the
    // same owedAt it gives up (alerts once + stops recycling), leaving the lane live.
    let clock = 9_000_000;
    const txFrozen = clock;
    const alerts: Array<{ sk: string; msg: string }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000, // fires between recycles → clears `failures` → defeats the breaker (the bug)
      breakerThreshold: 5, // production-like; proves the N-cap works even when the breaker can't
      slaMaxRecycles: 3,
      transcriptMtimeMs: () => txFrozen, // transcript never advances → always stale
      oldestUnansweredAt: () => 1, // an ancient, forever-owed row
      onAlert: (sk, msg) => alerts.push({ sk, msg }),
      capturePaneText: () => "", // no selector, no busy status → the recycle branch
    });
    await sup.ensureSession("workspace:stuck", "/tmp/p");
    sup.markPong("workspace:stuck");
    await sup.sweep(); // baseline
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    // The production loop: each SLA sweep recycles → shim reconnects (markPong) → live again.
    for (let i = 0; i < 8; i++) {
      clock += 80_000; // > replySlaMs + stableResetMs, < the 90s suspend-gap threshold
      await sup.sweep();
      sup.markPong("workspace:stuck");
    }
    const slaKills = calls.filter((c) => c.args[0] === "kill-session").length - killsBefore;
    // One plain recycle + one fresh session (recovery ladder rung 1, which since
    // 2026-10-14 needs no canary), then held — NOT 8 (unbounded).
    expect(slaKills).toBe(2);
    expect(alerts.filter((a) => a.sk === "workspace:stuck")).toHaveLength(1);
    expect(alerts.some((a) => a.sk === "workspace:stuck" && /gave up|stuck|SLA/i.test(a.msg))).toBe(true);
    await sup.shutdown();
  });

  test("reply-SLA give-up alert names the CAUSE: did the model ever see the frame? (2026-09-07)", async () => {
    // The give-up alert used to say only "a row is stuck unanswerable", which
    // reads identically whether the transport dropped the frame or the model
    // read it and went quiet — opposite problems with opposite fixes. The
    // verdict comes from observed_at, so the operator is told which one it is.
    let clock = 9_000_000;
    const txFrozen = clock;
    const alerts: string[] = [];
    const seen: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => 1,
      onAlert: (_sk, msg) => alerts.push(msg),
      capturePaneText: () => "",
      deliveryVerdict: (cwd) => {
        seen.push(cwd);
        return "2 frame(s) never reached the model (seq 2487, 2488)";
      },
    });
    await sup.ensureSession("workspace:stuck", "/tmp/p");
    sup.markPong("workspace:stuck");
    await sup.sweep();
    for (let i = 0; i < 8; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:stuck");
    }

    const giveUp = alerts.filter((m) => m.includes("gave up"));
    expect(giveUp.length).toBe(1); // still exactly once, not once per sweep
    expect(giveUp[0]).toContain("never reached the model");
    expect(seen).toEqual(["/tmp/p"]); // the lane's cwd, and consulted only once
    await sup.shutdown();
  });

  test("reply-SLA give-up alert survives a verdict that throws or has nothing to say", async () => {
    // No logs on this machine is the common case (a lane that ran on the mini).
    // A missing diagnosis must never cost the alert itself.
    let clock = 9_000_000;
    const txFrozen = clock;
    const alerts: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => 1,
      onAlert: (_sk, msg) => alerts.push(msg),
      capturePaneText: () => "",
      deliveryVerdict: () => {
        throw new Error("log dir vanished mid-scan");
      },
    });
    await sup.ensureSession("workspace:stuck", "/tmp/p");
    sup.markPong("workspace:stuck");
    await sup.sweep();
    for (let i = 0; i < 8; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:stuck");
    }
    expect(alerts.filter((m) => m.includes("gave up")).length).toBe(1);
    await sup.shutdown();
  });

  test("reply-SLA cold-lane grace: a lane with NO transcript yet is not judged infinitely silent (2026-09-06 iMac respawn loop)", async () => {
    // Live incident: `txStale = slaTx === null ? Infinity : …` made a lane that had
    // not yet written its first transcript row ALWAYS past the SLA. The sweep
    // recycled it; the respawn came back with no transcript either; 30s later it
    // breached again — 5 recycles → breaker OPEN → both lanes on the host held →
    // fleet-wide silence → daemon exit → 65 boots in one morning off a single
    // stuck row. Silence is now measured from the lane's own bootAt, so a fresh
    // spawn gets a full SLA to write something, and a boot-hung lane still trips.
    let clock = 5_000_000;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => null, // cold lane: nothing written yet
      oldestUnansweredAt: () => 1, // an ancient owed row (the scheduled prompt)
      capturePaneText: () => "", // no selector, no busy status → the recycle branch
    });
    await sup.ensureSession("workspace:cold", "/tmp/p");
    sup.markPong("workspace:cold");
    await sup.sweep(); // baseline
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    clock += 30_000; // younger than the SLA — still booting, must be left alone
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);

    clock += 40_000; // 70s since boot with nothing written — genuinely hung
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore + 1);
    await sup.shutdown();
  });

  test("fleet-wide silence is NOT declared when no lane is even running — exiting cannot clear a breaker (2026-09-06)", async () => {
    // Same incident, second half. A breaker-held (or backing-off) lane is
    // deliberately not running, so it cannot pong; counting it as fleet-wide IPC
    // death made the daemon exit, respawn, re-hold the same lane and exit again.
    // Only lanes that are supposed to be talking arm the watchdog.
    let clock = 6_000_000;
    let fleetSilence = 0;
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      fleetSilenceMs: 60_000,
      replySlaMs: 0, // keep the reply-SLA watchdog out of this test
      failNewSession: () => true, // every spawn fails → backoff, then breaker
      onFleetSilence: () => {
        fleetSilence += 1;
      },
    });
    await sup.ensureSession("workspace:held", "/tmp/p");
    sup.markPong("workspace:held"); // arms everPonged; a non-live entry stays non-live
    for (let i = 0; i < 4; i++) {
      clock += 40_000; // < 3× sweepIntervalMs, so no suspend-gap grace
      await sup.sweep();
    }
    expect(clock - 6_000_000).toBeGreaterThan(60_000); // well past fleetSilenceMs
    expect(fleetSilence).toBe(0);
    await sup.shutdown();
  });

  test("fleet-wide silence: recovering from all-held gets ONE bounded first-pong window (#104)", async () => {
    // Same incident, third act. #99 stopped the exit WHILE every lane is held, but
    // the fleet pong clock keeps ageing right through that outage — so the moment an
    // operator recycled one lane back, the very next sweep saw a running lane against
    // a minutes-stale clock and exited before the fresh lane could possibly hello.
    // The `no eligible lane` → `spawning` transition now opens one bounded window.
    let clock = 7_000_000;
    let fleetSilence = 0;
    let failSpawn = false;
    const key = "workspace:flap";
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      fleetSilenceMs: 60_000,
      replySlaMs: 0, // keep the reply-SLA watchdog out of this test
      staleLanePongMs: 10_000_000, // and the per-lane wedge
      connectTimeoutMs: 10_000_000, // the recovered lane must stay `spawning`
      breakerThreshold: 2,
      failNewSession: () => failSpawn,
      onFleetSilence: () => {
        fleetSilence += 1;
      },
    });
    await sup.ensureSession(key, "/tmp/p");
    sup.markPong(key); // a real pong: arms everPonged, fleet clock fresh at 7_000_000

    // Every spawn now fails → the lane backs off, then the breaker holds it.
    failSpawn = true;
    for (let i = 0; i < 3; i++) await sup.recycleSession(key, "wedged");
    expect(sup.get(key)?.state).toBe("breaker-open");

    // Steps stay under 3× sweepIntervalMs so no suspend-gap grace is involved.
    clock += 40_000;
    await sup.sweep();
    clock += 40_000;
    await sup.sweep(); // fleet clock 80s stale, past fleetSilenceMs
    expect(fleetSilence).toBe(0); // #99: nothing eligible → exiting cannot help

    // The operator recycles it back. The lane is `spawning`, has never ponged, and
    // the fleet clock is still 80s stale — this is the sweep that used to exit.
    failSpawn = false;
    await sup.recycleSession(key, "operator", true);
    expect(sup.get(key)?.state).toBe("spawning");
    clock += 40_000;
    await sup.sweep();
    expect(fleetSilence).toBe(0);
    clock += 40_000;
    await sup.sweep(); // still inside the window
    expect(fleetSilence).toBe(0);

    // But the window is BOUNDED: a lane that never pongs is still caught.
    clock += 40_000;
    await sup.sweep();
    expect(fleetSilence).toBe(1);
    await sup.shutdown();
  });

  test("fleet-wide silence: only a REAL pong rearms the first-pong window — flapping cannot defer the exit (#104)", async () => {
    // The mirror risk of the fix above. If every recovery opened a fresh window, a
    // lane crash-looping against a genuinely dead IPC would push the exit out
    // forever — 2026-09-06's unbreakable respawn loop with the sign flipped. The
    // window is one-shot: only markPong rearms it.
    let clock = 8_000_000;
    let fleetSilence = 0;
    let failSpawn = false;
    const key = "workspace:flap";
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      fleetSilenceMs: 60_000,
      replySlaMs: 0,
      staleLanePongMs: 10_000_000,
      connectTimeoutMs: 10_000_000,
      breakerThreshold: 2,
      failNewSession: () => failSpawn,
      onFleetSilence: () => {
        fleetSilence += 1;
      },
    });
    // One outage: hold every lane, sweep, then recycle one back and sweep again.
    const flap = async (): Promise<void> => {
      failSpawn = true;
      for (let i = 0; i < 3; i++) await sup.recycleSession(key, "wedged");
      expect(sup.get(key)?.state).toBe("breaker-open");
      clock += 40_000;
      await sup.sweep(); // nothing eligible: never exits
      failSpawn = false;
      await sup.recycleSession(key, "operator", true);
      clock += 40_000;
      await sup.sweep(); // the 0 → 1 transition
    };

    await sup.ensureSession(key, "/tmp/p");
    sup.markPong(key);

    await flap(); // consumes the one window (open until 8_140_000)
    expect(fleetSilence).toBe(0);

    // A REAL pong proves the IPC is alive: it closes the window and rearms it.
    sup.markPong(key);
    await flap(); // rearmed → a fresh window (open until 8_220_000)
    expect(fleetSilence).toBe(0);

    // Flap again with NO pong in between. The transition still happens, but the
    // window is spent — and the exit lands at 8_240_000, well inside where a
    // freshly-opened window (to 8_300_000) would still have been suppressing it.
    await flap();
    expect(fleetSilence).toBe(1);
    await sup.shutdown();
  });

  test("reply-SLA upstream-block hold: a rate-limited lane is NEVER recycled and alerts once (2026-08-09 lane-level failover)", async () => {
    // A lane blocked upstream renders no spinner, so before this branch it read
    // as wedged: the SLA recycled it, the respawn re-hit the same 429/expired
    // token, and the whole slaMaxRecycles budget burned out into a multi-hour
    // mute (2026-07-17 OAuth expiry). A recycle cannot fix upstream — so hold.
    let clock = 9_000_000;
    const txFrozen = clock;
    const alerts: Array<{ sk: string; msg: string }> = [];
    const statuses: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => 1,
      onAlert: (sk, msg) => alerts.push({ sk, msg }),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      // The exact cliproxy 429 from the 2026-08-07 outage: idle pane, no selector.
      capturePaneText: () =>
        "  ⏺ working\n  ⎿  API Error: Request rejected (429) · All credentials for model claude-fable-5 are cooling down via provider claude\n❯ ",
    });
    await sup.ensureSession("workspace:limited", "/tmp/p");
    sup.markPong("workspace:limited");
    await sup.sweep(); // baseline
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    for (let i = 0; i < 8; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:limited");
    }
    const slaKills = calls.filter((c) => c.args[0] === "kill-session").length - killsBefore;
    expect(slaKills).toBe(0); // held every sweep — the budget is untouched
    expect(alerts.filter((a) => /blocked upstream/i.test(a.msg)).length).toBe(1); // one per owed row, not one per sweep
    // One notice per owed ROW + one per POKE (2026-08-24). It used to be exactly
    // one, full stop — which meant a long outage went silent after the first
    // line and the user could not tell "still retrying" from "the lane is dead".
    // Still nowhere near one-per-sweep, which is what this test really guards.
    const holdNotices = statuses.filter((t) => t.includes("🚦")).length;
    expect(holdNotices).toBeGreaterThanOrEqual(1);
    expect(holdNotices).toBeLessThan(5); // 8 sweeps of hold, at most the row notice + a few pokes
    // and every poke notice must carry the retry number + when the next one lands
    for (const t of statuses.filter((t) => t.includes("仲係卡住"))) {
      expect(t).toMatch(/retry #\d+, next in \d+m/);
    }
    await sup.shutdown();
  });

  for (const previouslyUnknown of [false, true]) {
    test(`reply-SLA safety refusal holds without recovery actions or closing owed rows (previously unknown: ${previouslyUnknown})`, async () => {
      let clock = 9_000_000;
      const txFrozen = clock;
      let owedAt: number | null = 1;
      let pane = previouslyUnknown
        ? "API Error: 400 unclassified rejection\n❯ "
        : "API Error: 400 This content was flagged for possible cybersecurity risk.\n❯ ";
      let quarantines = 0;
      let canaries = 0;
      const sent: string[] = [];
      const statuses: string[] = [];
      const alerts: string[] = [];
      const { sup, calls } = makeSup({
        now: () => clock,
        model: "claude-opus-5",
        fallbackChain: ["claude-sonnet-5", "gpt-6-sol"],
        laneApi: { baseUrl: "https://cp.test", keychainService: "svc-cp" },
        readKeychainSecret: () => "fake-cp-token",
        canaryProbe: async () => {
          canaries += 1;
          return "ok";
        },
        sweepIntervalMs: 30_000,
        replySlaMs: 60_000,
        staleLanePongMs: 90_000,
        upstreamHoldRetryMs: 180_000,
        upstreamHoldRetryMaxMs: 600_000,
        unknownHoldMaxPokes: 3,
        transcriptMtimeMs: () => txFrozen,
        oldestUnansweredAt: () => owedAt,
        capturePaneText: () => pane,
        sendKeys: (_name, keys) => {
          sent.push(keys);
        },
        onStatus: (_key, text) => {
          statuses.push(text);
        },
        onAlert: (_key, text) => {
          alerts.push(text);
        },
        quarantineOwed: () => {
          quarantines += 1;
          owedAt = null;
          return 1;
        },
      });
      const key = "workspace:safety-refusal";
      await sup.ensureSession(key, "/tmp/p");
      const callsBefore = calls.length;
      sup.markPong(key);
      await sup.sweep();
      clock += 80_000;
      sup.markPong(key);
      await sup.sweep();
      if (previouslyUnknown) {
        expect(statuses.some((text) => text.includes("unknown error"))).toBe(true);
        pane = "API Error: 400 This content was flagged for possible cybersecurity risk.\n❯ ";
      }
      for (let i = 0; i < 36; i++) {
        clock += 80_000;
        sup.markPong(key);
        await sup.sweep();
      }
      expect(sent).toEqual([]);
      expect(
        calls.slice(callsBefore).filter((call) => ["kill-session", "new-session"].includes(call.args[0]))
      ).toEqual([]);
      expect(quarantines).toBe(0);
      expect(canaries).toBe(0);
      expect(owedAt).toBe(1);
      expect(sup.get(key)?.modelHop).toBeUndefined();
      expect(sup.get(key)?.launchModel).toBe("claude-opus-5");
      expect(statuses.filter((text) => text.includes("safety refusal"))).toHaveLength(1);
      expect(statuses.find((text) => text.includes("safety refusal"))).toContain("no automatic retry");
      expect(alerts.filter((text) => text.includes("safety refusal"))).toHaveLength(1);
      expect(statuses.some((text) => text.includes("still blocked — retry"))).toBe(false);
      await sup.shutdown();
    });
  }

  function safetyHarness(extra: Partial<Parameters<typeof createSessionSupervisor>[0]> = {}) {
    const state = {
      clock: 9_000_000,
      owedAt: 1 as number | null,
      pane: "⏺ API Error: 400 This content was flagged for possible cybersecurity concerns. private-suffix\n❯ ",
      tx: 9_000_000,
      quarantines: 0,
      canaries: 0,
      injections: 0,
    };
    const statuses: string[] = [];
    const alerts: string[] = [];
    const sent: string[] = [];
    const options = {
      now: () => state.clock,
      model: "claude-opus-5",
      fallbackChain: ["claude-sonnet-5", "gpt-6-sol"],
      laneApi: { baseUrl: "https://cp.test", keychainService: "svc-cp" },
      readKeychainSecret: () => "fake-cp-token",
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      connLostGraceMs: 10_000,
      idleReapMs: 120_000,
      contextRelief: { thrashResetMs: 60_000 },
      transcriptMtimeMs: () => state.tx,
      oldestUnansweredAt: () => state.owedAt,
      capturePaneText: () => state.pane,
      sendKeys: (_name: string, keys: string) => {
        sent.push(keys);
      },
      onStatus: (_key: string, text: string) => {
        statuses.push(text);
      },
      onAlert: (_key: string, text: string) => {
        alerts.push(text);
      },
      canaryProbe: async () => {
        state.canaries += 1;
        return "ok" as const;
      },
      quarantineOwed: () => {
        state.quarantines += 1;
        state.owedAt = null;
        return 1;
      },
      injectRelief: async () => {
        state.injections += 1;
        return { seq: 42, inserted: true };
      },
      reliefRowAnswered: () => true,
      ...extra,
    };
    return { ...makeSup(options), options, state, statuses, alerts, sent, key: "workspace:durable-safety" };
  }

  for (const disruption of [
    "pane-clear",
    "disconnect",
    "stale-pong",
    "thrash",
    "context-relief",
    "tmux-gone",
    "explicit-reset",
    "ensure-respawn",
  ] as const) {
    test(`durable safety hold survives ${disruption} without recovery or closing owed`, async () => {
      const h = safetyHarness();
      await h.sup.ensureSession(h.key, "/tmp/p");
      h.sup.markPong(h.key);
      h.state.clock += 80_000;
      h.sup.markPong(h.key);
      await h.sup.sweep();
      const before = h.calls.length;
      if (disruption === "pane-clear") h.state.pane = "❯ ";
      if (disruption === "disconnect") h.sup.markDisconnect(h.key);
      if (disruption === "thrash") h.state.pane = "autocompact is thrashing\n❯ ";
      if (disruption === "context-relief")
        h.sup.get(h.key)!.relief = { phase: "distill", seq: 42, startedAt: h.state.clock };
      if (disruption === "tmux-gone" || disruption === "ensure-respawn") h.live.clear();
      for (let i = 0; i < 4; i++) {
        h.state.clock += 80_000;
        if (disruption !== "disconnect" && disruption !== "stale-pong") h.sup.markPong(h.key);
        if (disruption === "pane-clear") h.state.tx = h.state.clock;
        if (disruption === "explicit-reset") {
          await h.sup.resetLane(h.key);
          await h.sup.recycleSession(h.key, "queued automatic recovery", true);
        }
        if (disruption === "ensure-respawn") await h.sup.ensureSession(h.key, "/tmp/p");
        await h.sup.sweep();
      }
      expect(
        h.calls.slice(before).filter((c) => ["kill-session", "new-session"].includes(c.args[0]))
      ).toEqual([]);
      expect(h.sent).toEqual([]);
      expect(h.state.owedAt).toBe(1);
      expect(h.sup.isSafetyRefusalHeld(h.key)).toBe(true);
      expect(h.sup.isSafetyRefusalHeld(h.key, 1)).toBe(true);
      expect(h.sup.isSafetyRefusalHeld(h.key, 2)).toBe(false);
      expect(h.sup.isSafetyRefusalHeld("another-lane", 1)).toBe(false);
      expect(h.state.quarantines + h.state.canaries + h.state.injections).toBe(0);
      expect(h.sup.get(h.key)?.freshSessionId).toBeUndefined();
      expect(h.sup.get(h.key)?.modelHop).toBeUndefined();
      expect(h.statuses.filter((t) => t.includes("safety refusal"))).toHaveLength(1);
      expect(h.alerts.filter((t) => t.includes("safety refusal"))).toHaveLength(1);
      await h.sup.shutdown();
    });
  }

  for (const condition of ["disconnect", "stale-pong", "thrash"] as const) {
    test(`durable safety refusal latches before ${condition} guard`, async () => {
      const h = safetyHarness();
      await h.sup.ensureSession(h.key, "/tmp/p");
      h.sup.markPong(h.key);
      if (condition === "disconnect") h.sup.markDisconnect(h.key);
      if (condition === "thrash") h.state.pane = `autocompact is thrashing\n${h.state.pane}`;
      const before = h.calls.length;
      h.state.clock += 100_000;
      if (condition === "thrash") h.sup.markPong(h.key);
      await h.sup.sweep();
      expect(h.statuses.filter((t) => t.includes("safety refusal"))).toHaveLength(1);
      expect(
        h.calls.slice(before).filter((c) => ["kill-session", "new-session"].includes(c.args[0]))
      ).toEqual([]);
      expect(h.sup.get(h.key)?.thrashSince).toBeUndefined();
      expect(h.state.injections).toBe(0);
      await h.sup.shutdown();
    });
  }

  test("durable safety hold survives broker restart and persists only safe metadata", async () => {
    const h = safetyHarness();
    await h.sup.ensureSession(h.key, "/tmp/p");
    h.sup.markPong(h.key);
    h.state.clock += 80_000;
    h.sup.markPong(h.key);
    await h.sup.sweep();
    await h.sup.shutdown();
    const persisted = JSON.parse(readFileSync(registryPath, "utf8"));
    expect(persisted.safetyHolds?.[h.key]?.owedAt).toBe(1);
    expect(JSON.stringify(persisted.safetyHolds)).not.toContain("private-suffix");
    h.state.pane = "";
    const next = makeSup(h.options);
    const before = next.calls.length;
    await next.sup.ensureSession(h.key, "/tmp/p");
    await next.sup.recycleSession(h.key, "recovery", true);
    await next.sup.resetLane(h.key);
    await next.sup.sweep();
    expect(
      next.calls.slice(before).filter((c) => ["kill-session", "new-session"].includes(c.args[0]))
    ).toEqual([]);
    expect(h.state.owedAt).toBe(1);
    expect(h.statuses.filter((t) => t.includes("safety refusal"))).toHaveLength(1);
    h.state.owedAt = null;
    await next.sup.ensureSession(h.key, "/tmp/p");
    expect(next.calls.slice(before).filter((c) => c.args[0] === "new-session")).toHaveLength(1);
    await next.sup.shutdown();
  });

  test("durable safety hold retires on a new owed row without rebinding unchanged stale refusal", async () => {
    const h = safetyHarness();
    await h.sup.ensureSession(h.key, "/tmp/p");
    h.sup.markPong(h.key);
    h.state.clock += 80_000;
    h.sup.markPong(h.key);
    await h.sup.sweep();
    h.state.owedAt = h.state.clock;
    h.state.tx = h.state.clock;
    await h.sup.sweep();
    expect(h.sup.isSafetyRefusalHeld(h.key)).toBe(false);
    expect(h.statuses.filter((t) => t.includes("safety refusal"))).toHaveLength(1);
    h.state.clock += 80_000;
    h.sup.markPong(h.key);
    await h.sup.sweep();
    expect(h.statuses.filter((t) => t.includes("safety refusal"))).toHaveLength(1);
    const refusal = h.state.pane;
    h.state.pane = `${refusal}\n⏺ Completed the next request successfully.\n❯ `;
    h.state.tx = h.state.clock;
    await h.sup.sweep();
    const newRefusal = `${h.state.pane}\n${refusal}`;
    h.state.pane = newRefusal;
    await h.sup.sweep();
    expect(h.statuses.filter((t) => t.includes("safety refusal"))).toHaveLength(2);
    expect(h.state.quarantines).toBe(0);
    expect(h.state.owedAt).not.toBeNull();
    await h.sup.shutdown();
  });

  for (const newTurn of ["different-prompt", "same-prompt", "same-prompt-two-errors"] as const) {
    test(`durable safety hold recognizes a new identical refusal between sweeps (${newTurn})`, async () => {
      const h = safetyHarness();
      const refusal = h.state.pane;
      h.state.pane = `❯ first request\n${refusal}`;
      await h.sup.ensureSession(h.key, "/tmp/p");
      h.sup.markPong(h.key);
      h.state.clock += 80_000;
      h.sup.markPong(h.key);
      await h.sup.sweep();
      expect(h.sup.isSafetyRefusalHeld(h.key, 1)).toBe(true);
      const before = h.calls.length;
      h.state.owedAt = h.state.clock;
      const prompt =
        newTurn === "different-prompt"
          ? "❯ second request\n"
          : newTurn === "same-prompt"
            ? "❯ first request\n"
            : "";
      h.state.pane += `\n${prompt}${refusal}`;
      h.state.clock += 80_000;
      h.sup.markPong(h.key);
      await h.sup.sweep();
      expect(h.sup.isSafetyRefusalHeld(h.key, h.state.owedAt)).toBe(true);
      expect(h.statuses.filter((t) => t.includes("safety refusal"))).toHaveLength(2);
      expect(
        h.calls.slice(before).filter((c) => ["kill-session", "new-session"].includes(c.args[0]))
      ).toEqual([]);
      expect(h.sent).toEqual([]);
      expect(h.state.quarantines + h.state.canaries).toBe(0);
      await h.sup.shutdown();
    });
  }

  test("durable safety hold invalidates an in-flight recovery canary before quarantine", async () => {
    let release!: (value: "ok") => void;
    let started!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const h = safetyHarness({
      canaryProbe: () => {
        started();
        return new Promise<"ok">((resolve) => {
          release = resolve;
        });
      },
    });
    const refusal = h.state.pane;
    h.state.pane = "❯ ";
    await h.sup.ensureSession(h.key, "/tmp/p");
    h.sup.markPong(h.key);
    const entry = h.sup.get(h.key)!;
    entry.slaOwedAt = 1;
    entry.slaRecycles = 1;
    entry.ladder = { owedAt: 1, step: "reset" };
    h.state.clock += 80_000;
    h.sup.markPong(h.key);
    const before = h.calls.length;
    const sweep = h.sup.sweep();
    await probeStarted;
    h.state.pane = refusal;
    release("ok");
    await sweep;
    expect(h.state.quarantines).toBe(0);
    expect(h.state.owedAt).toBe(1);
    expect(h.sup.isSafetyRefusalHeld(h.key)).toBe(true);
    expect(h.calls.slice(before).filter((c) => ["kill-session", "new-session"].includes(c.args[0]))).toEqual(
      []
    );
    await h.sup.shutdown();
  });

  test("durable safety hold validates persisted metadata and drops unknown fields", async () => {
    const line = "API Error: 400 This content was flagged for possible cybersecurity";
    const valid = { owedAt: 1, line, lastRefusal: "a".repeat(64) };
    writeFileSync(
      registryPath,
      JSON.stringify({
        safetyHolds: {
          valid: { ...valid, privateSuffix: "private-value" },
          wrongTime: { ...valid, owedAt: "1" },
          negativeTime: { ...valid, owedAt: -1 },
          wrongLine: { ...valid, line: "untrusted text" },
          wrongHash: { ...valid, lastRefusal: "raw-error-suffix" },
          missingTime: { line, lastRefusal: null },
          nullValue: null,
          arrayValue: [valid],
        },
      })
    );
    const h = makeSup({ oldestUnansweredAt: () => 1 });
    expect(h.sup.isSafetyRefusalHeld("valid", 1)).toBe(true);
    for (const key of [
      "wrongTime",
      "negativeTime",
      "wrongLine",
      "wrongHash",
      "missingTime",
      "nullValue",
      "arrayValue",
    ]) {
      expect(h.sup.isSafetyRefusalHeld(key)).toBe(false);
    }
    await h.sup.shutdown();
    const saved = JSON.parse(readFileSync(registryPath, "utf8"));
    expect(saved.safetyHolds).toEqual({ valid });
    expect(JSON.stringify(saved.safetyHolds)).not.toContain("private-value");
  });

  test("reply-SLA emitted retry prompt cannot become another unknown error when wrapped", async () => {
    let clock = 9_000_000;
    const txFrozen = clock;
    const sent: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      upstreamHoldRetryMs: 60_000,
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => 1,
      capturePaneText: () => "API Error: 503 gateway unavailable\n❯ ",
      sendKeys: (_name, keys) => {
        sent.push(keys);
      },
    });
    const key = "workspace:retry-prose";
    await sup.ensureSession(key, "/tmp/p");
    for (let i = 0; i < 3; i++) {
      clock += 80_000;
      sup.markPong(key);
      await sup.sweep();
    }
    const retry = sent.find((text) => text.startsWith("[hermes broker]"));
    expect(retry).toBeDefined();
    for (let width = 20; width <= 100; width++) {
      const chars = [...retry!];
      const lines: string[] = [];
      for (let offset = 0; offset < chars.length; offset += width) {
        lines.push(chars.slice(offset, offset + width).join(""));
      }
      expect(paneUpstreamBlock(lines.join("\n"))).toBeNull();
    }
    expect(paneUpstreamBlock(retry!.split(/(?=error,)/).join("\n"))).toBeNull();
    await sup.shutdown();
  });

  test("reply-SLA unknown-error hold: an error NO rule covers is held + poked, then falls back to recycling (2026-08-24)", async () => {
    // Benjamin, 2026/08/24: 「可能之後又有其他 error」. Detection used to be a pure
    // whitelist, so an error nobody had written a rule for read as "not blocked"
    // and the lane was recycled on sight — the exact thing that made the 529
    // outage destructive. Tier 3 gives an unrecognised error the benefit of the
    // doubt: hold + poke, same as a real block.
    //
    // But only for a WHILE. A lane that merely ended its turn on a failed tool
    // call renders the same shape and genuinely does want a recycle, so the
    // unknown hold is capped at unknownHoldMaxPokes and then hands the row back
    // to the normal path. Named kinds (529 / auth / rate-limit) stay unbounded —
    // those are proven, and recycling them is known to make things worse.
    let clock = 9_000_000;
    const txFrozen = clock;
    const statuses: string[] = [];
    const sent: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      upstreamHoldRetryMs: 60_000,
      upstreamHoldRetryMaxMs: 60_000, // flat cadence — keeps the arithmetic readable
      unknownHoldMaxPokes: 2,
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => 1,
      onStatus: (_sk: string, text: string) => statuses.push(text),
      // An error shape that matches NO rule in either tier.
      capturePaneText: () =>
        "  ⏺ working\n  ⎿  API Error: 503 upstream_connect_error · never seen before\n❯ ",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:unk", "/tmp/p");
    sup.markPong("workspace:unk");
    await sup.sweep(); // baseline: transcript is fresh, so the SLA does not trip
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    for (let i = 0; i < 8; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:unk");
    }

    // Poked exactly unknownHoldMaxPokes times — the guess is given two chances,
    // and each poke is itself a re-ask, so a lane that CAN answer does so here.
    expect(sent.filter((k) => k.includes("撞正一個 error")).length).toBe(2);
    // …then the hold gives up and the normal recycle path owns the row again.
    // This is the half that keeps a genuinely wedged lane recoverable.
    const slaKills = calls.filter((c) => c.args[0] === "kill-session").length - killsBefore;
    expect(slaKills).toBeGreaterThan(0);
    expect(slaKills).toBeLessThanOrEqual(3); // still bounded by slaMaxRecycles
    // The channel is told what actually broke — the raw line, not a guess at it,
    // because the whole point is that we do not know what this error is.
    const unknownNotices = statuses.filter((t) => t.includes("唔認得嘅 error"));
    expect(unknownNotices.length).toBe(1);
    expect(unknownNotices[0]).toContain("503 upstream_connect_error");
    await sup.shutdown();
  });

  test("reply-SLA upstream-block hold: a 529'd lane keeps getting POKED on the retry interval, and is still never recycled (2026-08-24)", async () => {
    // The hold is only "self-clearing" if something makes the block stop
    // RENDERING. Nothing does: paneUpstreamBlock reads the tail of an idle pane,
    // an idle lane writes nothing, and Claude Code does not retry the turn it
    // failed — it drops back to the prompt. So an upstream 529 that recovered
    // minutes ago used to hold the lane until the NEXT inbound shook it loose.
    // Poke it on a timer instead: recovery costs one send-keys, and a still-down
    // upstream just re-renders the same error and we hold again.
    let clock = 9_000_000;
    const txFrozen = clock;
    const alerts: string[] = [];
    const statuses: string[] = [];
    const sent: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      upstreamHoldRetryMs: 180_000,
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => 1,
      onAlert: (_sk, msg) => alerts.push(msg),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      // The real 2026-08-24 rendering, off the wedged pane (spinner dropped: a
      // spinner defers the sweep as active work long before the SLA arm).
      capturePaneText: () =>
        "● API Error: Repeated 529 Overloaded errors. The API is at\n  capacity —\n  this is usually temporary. Try again in a moment.\n❯ ",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:o529", "/tmp/p");
    sup.markPong("workspace:o529");
    await sup.sweep(); // baseline
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    const pokes = () => sent.filter((k) => k.includes("撞正上游封鎖")).length;

    // 12 sweeps × 80s = 960s of unbroken hold (80s keeps the pong fresh, so this
    // stays in the SLA arm and never detours through the stale-lane branch).
    const SWEEPS = 12;
    for (let i = 0; i < SWEEPS; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:o529");
    }

    // Poked repeatedly — but on the retry interval, NOT once per 80s sweep. The
    // interval also doubles after each failed poke (see the backoff test below),
    // so 960s of hold buys a couple of pokes, not a dozen.
    expect(pokes()).toBeGreaterThanOrEqual(2);
    expect(pokes()).toBeLessThan(SWEEPS);
    // …and still never recycled: that is the whole point of the hold.
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(0);
    // The channel is told once, and told the truth: overloaded upstream, not a dead lane.
    expect(statuses.filter((t) => t.includes("529")).length).toBe(1);
    expect(alerts.filter((m) => /blocked upstream \(overload\)/.test(m)).length).toBe(1);
    await sup.shutdown();
  });

  test("reply-SLA stream-drop hold: an OpenAI stream drop is retried at once and quietly, and only speaks if the retry fails too (2026-10-15)", async () => {
    // Benjamin, 2026/10/15: 「點解仲係有呢個stream error? 係唔係setting 問題？」.
    // The GPT backend behind cliproxy cut the SSE stream mid-answer; the line
    // matched no rule, so the lane got the "⚠️ 唔認得嘅 error" notice plus an
    // operator DM for what one retry fixes. Now: no notice, no DM, the first poke
    // lands on the FIRST held sweep (not one retry interval later), and the 🚦
    // status only appears once that first retry has failed as well.
    let clock = 9_000_000;
    const txFrozen = clock;
    const alerts: string[] = [];
    const statuses: string[] = [];
    const sent: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      upstreamHoldRetryMs: 180_000,
      upstreamHoldRetryMaxMs: 180_000, // flat cadence — keeps the arithmetic readable
      unknownHoldMaxPokes: 1, // a named kind must not be bounded by the unknown cap
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => 1,
      onAlert: (_sk, msg) => alerts.push(msg),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      // The live mini render (2026/10/15), wrapped at the pane width.
      capturePaneText: () =>
        "⏺ API Error: stream error: stream disconnected before completion: stream\n  closed before response.completed\n❯ ",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:sdrop", "/tmp/p");
    sup.markPong("workspace:sdrop");
    await sup.sweep(); // baseline: transcript is fresh, so the SLA does not trip
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    const pokes = () => sent.filter((k) => k.includes("OpenAI 斷線")).length;
    const holdStatuses = () => statuses.filter((t) => t.includes("🚦"));

    clock += 80_000; // first SLA breach
    await sup.sweep();
    sup.markPong("workspace:sdrop");
    expect(pokes()).toBe(1); // retried on the first held sweep
    expect(holdStatuses()).toHaveLength(0); // …and quietly
    expect(statuses.filter((t) => t.includes("唔認得嘅 error"))).toHaveLength(0);
    expect(alerts).toHaveLength(0);

    // The retry failed: the pane still renders the drop.
    for (let i = 0; i < 6; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:sdrop");
    }
    expect(pokes()).toBeGreaterThanOrEqual(2);
    expect(pokes()).toBeLessThan(7); // on the retry interval, not once per sweep
    expect(holdStatuses().length).toBe(pokes() - 1); // every retry but the first speaks
    for (const t of holdStatuses()) expect(t).toMatch(/stream-drop.*retry #\d+, next in \d+m/);
    expect(statuses.filter((t) => t.includes("唔認得嘅 error"))).toHaveLength(0);
    expect(alerts).toHaveLength(0);
    // Never recycled — a respawn cannot fix someone else's stream.
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(0);
    await sup.shutdown();
  });

  test("reply-SLA protocol hold: a lane MUTED by a schema rejection is held, never poked, never recycled (2026-09-06)", async () => {
    // The other block kinds are upstream weather: they clear on their own, so a
    // poke is how the lane gets back to work. A schema mismatch is not weather.
    // The client threw our notification away before the model ever saw it, so a
    // poke re-sends the same shape and is rejected identically, and a respawn
    // does the same thing 65 times in a row — which is exactly what the iMac did
    // on 2026-09-06. Hold, say a restart won't help, and wait for a patched shim.
    let clock = 9_000_000;
    const txFrozen = clock;
    const alerts: string[] = [];
    const statuses: string[] = [];
    const sent: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      upstreamHoldRetryMs: 180_000,
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => 1,
      onAlert: (_sk, msg) => alerts.push(msg),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      // An IDLE pane — and that is the point. The rejection happens inside the
      // MCP client, so it renders nowhere; paneUpstreamBlock is blind to it and
      // the evidence only exists in the client's own log.
      capturePaneText: () => "❯ ",
      laneProtocolError: () => ({
        kind: "protocol" as const,
        line:
          "Connection error: Uncaught error in notification handler: ProtocolError: " +
          "Invalid params for notification notifications/claude/channel",
      }),
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:mute", "/tmp/p");
    sup.markPong("workspace:mute");
    await sup.sweep(); // baseline
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    const SWEEPS = 12;
    for (let i = 0; i < SWEEPS; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:mute");
    }

    // Never recycled — same as every other hold.
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(0);
    // …and, unlike every other hold, never poked either. 960s of hold, zero pokes.
    expect(sent.filter((k) => k.includes("撞正上游封鎖")).length).toBe(0);
    // Told once, and told the actionable thing: this one needs a patch.
    expect(statuses.filter((t) => t.includes("schema")).length).toBe(1);
    expect(alerts.filter((m) => /MUTED by a channel-protocol/.test(m)).length).toBe(1);
    // The alert names the shim the machine actually loaded, so the operator can
    // tell "not patched yet" from "patched, and this is something else".
    expect(alerts[0]).toMatch(/installed sha \w+/);
    await sup.shutdown();
  });

  test("reply-SLA upstream-block hold: the poke BACKS OFF exponentially and caps (2026-08-24)", async () => {
    // Recovery is usually ~3 min, so the first poke is soon. A real capacity
    // outage runs far longer, and poking every 3 min for an hour is noise that
    // also burns a turn each time — so each failed poke doubles the wait, up to
    // a ceiling. Base 60s / cap 240s here: gaps should run 60 → 120 → 240 → 240.
    let clock = 9_000_000;
    const pokeAt: number[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      upstreamHoldRetryMs: 60_000,
      upstreamHoldRetryMaxMs: 240_000,
      transcriptMtimeMs: () => 9_000_000,
      oldestUnansweredAt: () => 1,
      capturePaneText: () => "● API Error: Repeated 529 Overloaded errors. The API is at capacity\n❯ ",
      sendKeys: (_n, keys) => {
        if (keys.includes("撞正上游封鎖")) pokeAt.push(clock);
      },
    });
    await sup.ensureSession("workspace:backoff", "/tmp/p");
    sup.markPong("workspace:backoff");
    await sup.sweep(); // baseline

    const SWEEPS = 40; // 40 × 30s = 1200s of unbroken hold
    for (let i = 0; i < SWEEPS; i++) {
      clock += 30_000;
      await sup.sweep();
      sup.markPong("workspace:backoff");
    }

    expect(pokeAt.length).toBeGreaterThanOrEqual(4);
    // A flat 60s interval would poke ~20 times over this window; backing off must not.
    expect(pokeAt.length).toBeLessThan(9);

    const gaps: number[] = [];
    for (let i = 1; i < pokeAt.length; i++) gaps.push(pokeAt[i]! - pokeAt[i - 1]!);
    // Monotonically widening until the cap, and never past it (+1 sweep of slack,
    // since the poke only fires on a sweep tick).
    for (let i = 1; i < gaps.length; i++) expect(gaps[i]!).toBeGreaterThanOrEqual(gaps[i - 1]!);
    for (const g of gaps) expect(g).toBeLessThanOrEqual(240_000 + 30_000);
    expect(gaps.at(-1)!).toBeGreaterThan(gaps[0]!); // it really did grow
    // Still never recycled.
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(0);
    await sup.shutdown();
  });

  test("reply-SLA upstream-block hold: upstreamHoldRetryMs=0 restores the silent pre-2026-08-24 hold", async () => {
    let clock = 9_000_000;
    const sent: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      upstreamHoldRetryMs: 0,
      transcriptMtimeMs: () => 9_000_000,
      oldestUnansweredAt: () => 1,
      capturePaneText: () => "  ⎿  API Error: Repeated 529 Overloaded errors. The API is at capacity\n❯ ",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:quiet", "/tmp/p");
    sup.markPong("workspace:quiet");
    for (let i = 0; i < 20; i++) {
      clock += 60_000;
      await sup.sweep();
      sup.markPong("workspace:quiet");
    }
    expect(sent.filter((k) => k.includes("撞正上游封鎖"))).toHaveLength(0);
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(0);
    await sup.shutdown();
  });

  test("reply-SLA upstream-block hold: once the block clears, the SAME owed row recycles as normal", async () => {
    // The hold must be self-clearing — otherwise a transient limit mutes the lane
    // permanently, which is the failure it exists to prevent.
    let clock = 9_000_000;
    let blocked = true;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      // Transcript last moved BEFORE the owed row arrived → the lane never even
      // started answering, so the reply-egress nudge doesn't apply and the
      // "normal path" here is a straight recycle.
      transcriptMtimeMs: () => 4_000_000,
      oldestUnansweredAt: () => 5_000_000,
      capturePaneText: () => (blocked ? "  ⎿  API Error: Request rejected (429) · cooling down\n❯ " : ""),
    });
    await sup.ensureSession("workspace:thaw", "/tmp/p");
    sup.markPong("workspace:thaw");
    await sup.sweep();
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    clock += 80_000;
    await sup.sweep(); // still blocked → held
    sup.markPong("workspace:thaw");
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(0);

    blocked = false; // limit lifts
    clock += 80_000;
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(1);
    await sup.shutdown();
  });

  // --- model_cooldown hop along fallbackChain (2026-09-23) ------------------
  // cliproxy latches every credential for ONE model ("All credentials for model
  // X are cooling down") for as long as its reset_seconds says — hours, days —
  // and Claude Code's own fallbackModel never switches on a rate-limit error. So
  // the SLA sweep respawns the lane on the next fallbackChain entry instead of
  // holding it. Same harness as the rate-limit hold test above, plus a chain.
  const HOP_KEY = "workspace:hop";
  // Without a provider the render can only say ONE model is latched, so the hop
  // walks the chain. "via provider claude" is the whole-pool case below.
  const coolingPane = (model: string, provider?: string) =>
    `  ⏺ working\n  ⎿  API Error: Request rejected (429) · All credentials for model ${model} are cooling down${provider ? ` via provider ${provider}` : ""}\n❯ `;

  function makeHopSup(
    pane: string,
    fallbackChain: string[] = ["claude-sonnet-5", "gpt-6-sol"],
    extra: Partial<Parameters<typeof createSessionSupervisor>[0]> = {}
  ) {
    const lane = { clock: 9_000_000, pane, owed: 1 as number | null };
    const txFrozen = lane.clock;
    const alerts: string[] = [];
    const statuses: string[] = [];
    const { sup, calls } = makeSup({
      now: () => lane.clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      transcriptMtimeMs: () => txFrozen,
      oldestUnansweredAt: () => lane.owed,
      onAlert: (_sk, msg) => alerts.push(msg),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      capturePaneText: () => lane.pane,
      sendKeys: () => true,
      claudeSessionExists: () => true, // a transcript on disk: every spawn --resume's it
      model: "claude-opus-5",
      fallbackChain,
      laneApi: { baseUrl: "https://cp.test", keychainService: "svc-cp" },
      readKeychainSecret: () => "fake-cp-token",
      ...extra,
    });
    const start = async () => {
      await sup.ensureSession(HOP_KEY, "/tmp/p");
      sup.markPong(HOP_KEY);
      await sup.sweep(); // baseline — the transcript was just touched
    };
    // One sweep past replySlaMs of silence, then the (respawned) lane's pong.
    const breach = async () => {
      lane.clock += 80_000;
      await sup.sweep();
      sup.markPong(HOP_KEY);
    };
    const spawns = () => calls.filter((c) => c.args[0] === "new-session").map((c) => c.args.join(" "));
    const kills = () => calls.filter((c) => c.args[0] === "kill-session").length;
    const hops = () => alerts.filter((a) => a.startsWith("lane hopped on model_cooldown")).length;
    const holds = () => alerts.filter((a) => /blocked upstream \(rate-limit\)/.test(a)).length;
    return { sup, lane, alerts, statuses, start, breach, spawns, kills, hops, holds };
  }

  test("model_cooldown hop: a lane whose own model is cooling respawns on the next chain entry, same session, one notice + one alert", async () => {
    const h = makeHopSup(coolingPane("claude-opus-5"));
    await h.start();
    expect(h.spawns()).toHaveLength(1);
    expect(h.spawns()[0]).toContain("--model claude-opus-5");
    const killsBefore = h.kills();

    await h.breach();
    expect(h.kills() - killsBefore).toBe(1);
    const [first, hopped] = h.spawns();
    expect(h.spawns()).toHaveLength(2);
    expect(hopped).toContain("--model claude-sonnet-5");
    expect(hopped).not.toContain("--model claude-opus-5");
    // The hop keeps the conversation: the same deterministic session, resumed.
    const resumeArg = `--resume ${sessionUuidFor(HOP_KEY)}`;
    expect(first).toContain(resumeArg);
    expect(hopped).toContain(resumeArg);
    expect(h.statuses.filter((t) => t.startsWith("🔀"))).toEqual([
      "🔀 claude-opus-5 上游 cooling down（429），轉用 claude-sonnet-5 再試 / claude-opus-5 cooling down upstream — retrying on claude-sonnet-5",
    ]);
    expect(h.hops()).toBe(1);
    expect(h.holds()).toBe(0); // hopped instead of holding
    expect(h.statuses.filter((t) => t.includes("🚦"))).toHaveLength(0);
    // Automated, like context-relief — its own bucket, never the operator's "manual".
    expect(h.sup.recycleTally()).toEqual({ "model-hop": 1 });
    expect(h.sup.get(HOP_KEY)?.modelHop).toEqual({
      owedAt: 1,
      model: "claude-sonnet-5",
      left: ["claude-opus-5"],
    });
    await h.sup.shutdown();
  });

  test("model_cooldown hop: walks the chain through the decoy id, then an exhausted chain holds exactly as before", async () => {
    const h = makeHopSup(coolingPane("claude-opus-5"));
    await h.start();
    const killsBefore = h.kills();
    await h.breach(); // opus-5 cooling → claude-sonnet-5
    h.lane.pane = coolingPane("claude-sonnet-5");
    await h.breach(); // sonnet-5 cooling too → the foreign entry, via its decoy id
    expect(h.kills() - killsBefore).toBe(2);
    expect(h.spawns()[2]).toContain("--model claude-sonnet-4-6"); // modelOverrides rewrites it to gpt-6-sol
    expect(h.statuses.filter((t) => t.startsWith("🔀"))[1]).toBe(
      "🔀 claude-sonnet-5 上游 cooling down（429），轉用 gpt-6-sol 再試 / claude-sonnet-5 cooling down upstream — retrying on gpt-6-sol"
    );
    expect(h.sup.get(HOP_KEY)?.modelHop).toEqual({
      owedAt: 1,
      model: "claude-sonnet-4-6",
      left: ["claude-opus-5", "claude-sonnet-5"],
    });

    // The proxy names the WIRE id once the override has rewritten it. Nothing is
    // left past it, so this row gets the rate-limit hold, one alert, no recycle.
    h.lane.pane = coolingPane("gpt-6-sol");
    for (let i = 0; i < 4; i++) await h.breach();
    expect(h.kills() - killsBefore).toBe(2);
    expect(h.spawns()).toHaveLength(3);
    expect(h.hops()).toBe(2);
    expect(h.holds()).toBe(1);
    expect(h.statuses.filter((t) => t.includes("🚦")).length).toBeGreaterThanOrEqual(1);
    await h.sup.shutdown();
  });

  test("model_cooldown hop: a stale render of the model already hopped away from never hops twice — it holds", async () => {
    const h = makeHopSup(coolingPane("claude-opus-5"));
    await h.start();
    const killsBefore = h.kills();
    await h.breach(); // → claude-sonnet-5
    // The respawned lane still shows the PRIMARY's cooldown (the resumed
    // transcript re-renders it) — an error about a model it is no longer on.
    for (let i = 0; i < 3; i++) await h.breach();
    expect(h.kills() - killsBefore).toBe(1);
    expect(h.spawns()).toHaveLength(2);
    expect(h.sup.get(HOP_KEY)?.launchModel).toBe("claude-sonnet-5");
    expect(h.hops()).toBe(1);
    expect(h.holds()).toBe(1);
    await h.sup.shutdown();
  });

  test("model_cooldown hop: sticky for its owed row only — the next row's spawn is back on the lane's own model", async () => {
    const h = makeHopSup(coolingPane("claude-opus-5"));
    await h.start();
    await h.breach(); // → claude-sonnet-5, for owed row 1
    // Any respawn while row 1 is still owed stays on the fallback…
    await h.sup.recycleSession(HOP_KEY, "operator /recycle", true);
    expect(h.spawns()[2]).toContain("--model claude-sonnet-5");
    // …but once a DIFFERENT row is owed, the next spawn launches on the primary.
    h.lane.owed = 2;
    await h.sup.recycleSession(HOP_KEY, "operator /recycle", true);
    expect(h.spawns()[3]).toContain("--model claude-opus-5");
    expect(h.sup.get(HOP_KEY)?.modelHop).toBeUndefined();
    expect(h.sup.get(HOP_KEY)?.launchModel).toBe("claude-opus-5");
    await h.sup.shutdown();
  });

  // --- "cooling down via provider claude": the whole Claude pool (2026/10/04) --
  // infra-37: 18:54–19:16 HKT every Claude credential on cliproxy was latched. The
  // chain walk hopped opus → sonnet, re-hit the same 429 one SLA breach later, and
  // only then reached gpt — lanes mute 5–10 min. With the provider named, the next
  // Claude entry is known to share the dead pool, so go straight to the foreign one.
  test("model_cooldown hop: 'via provider claude' skips every Claude entry and respawns straight on the gpt fallback", async () => {
    const h = makeHopSup(coolingPane("claude-opus-5", "claude"));
    await h.start();
    const killsBefore = h.kills();
    await h.breach();
    expect(h.kills() - killsBefore).toBe(1);
    expect(h.spawns()).toHaveLength(2);
    expect(h.spawns()[1]).toContain("--model claude-sonnet-4-6"); // decoy → gpt-6-sol
    expect(h.spawns()[1]).not.toContain("--model claude-sonnet-5");
    expect(h.spawns()[1]).toContain(`--resume ${sessionUuidFor(HOP_KEY)}`);
    expect(h.statuses.filter((t) => t.startsWith("🔀"))).toEqual([
      "🔀 claude-opus-5 上游 cooling down（429），轉用 gpt-6-sol 再試 / claude-opus-5 cooling down upstream — retrying on gpt-6-sol",
    ]);
    expect(h.hops()).toBe(1);
    expect(h.holds()).toBe(0);
    expect(h.sup.recycleTally()).toEqual({ "model-hop": 1 });
    expect(h.sup.get(HOP_KEY)?.modelHop).toEqual({
      owedAt: 1,
      model: "claude-sonnet-4-6",
      left: ["claude-opus-5"],
    });
    await h.sup.shutdown();
  });

  test("model_cooldown hop: after the pool hop, a stale 'via provider claude' render holds — never a second hop", async () => {
    const h = makeHopSup(coolingPane("claude-opus-5", "claude"));
    await h.start();
    const killsBefore = h.kills();
    await h.breach(); // → gpt via decoy
    for (let i = 0; i < 3; i++) await h.breach(); // resumed transcript still shows the opus 429
    expect(h.kills() - killsBefore).toBe(1);
    expect(h.spawns()).toHaveLength(2);
    expect(h.hops()).toBe(1);
    expect(h.holds()).toBe(1);
    await h.sup.shutdown();
  });

  test("model_cooldown hop: 'via provider claude' with no foreign chain entry falls back to the per-model walk", async () => {
    const h = makeHopSup(coolingPane("claude-opus-5", "claude"), ["claude-sonnet-5"]);
    await h.start();
    await h.breach();
    expect(h.spawns()[1]).toContain("--model claude-sonnet-5");
    expect(h.hops()).toBe(1);
    await h.sup.shutdown();
  });

  test("model_cooldown hop: a foreign provider's pool ('via provider codex') walks the chain as before", async () => {
    const h = makeHopSup(coolingPane("claude-opus-5", "codex"));
    await h.start();
    await h.breach();
    expect(h.spawns()[1]).toContain("--model claude-sonnet-5");
    await h.sup.shutdown();
  });

  // --- hop return (2026/10/04) ---------------------------------------------
  // A hop is sticky for its owed row and the way back is a respawn, but nothing
  // respawned an idle lane: on mini (idle-reap off) three lanes hopped to gpt in
  // the 18:54 outage were still on it 40 min after Claude recovered. Once nothing
  // is owed and the lane is quiet, the sweep canaries the lane's own model and
  // recycles back when it answers.
  function makeReturnSup(
    verdicts: ("ok" | "fail" | "unavailable")[],
    extra: Partial<Parameters<typeof createSessionSupervisor>[0]> = {}
  ) {
    const probed: (string | undefined)[] = [];
    const h = makeHopSup(coolingPane("claude-opus-5", "claude"), undefined, {
      canaryProbe: async (m) => {
        probed.push(m);
        return verdicts.shift() ?? "fail";
      },
      hopReturnProbeMs: 300_000,
      ...extra,
    });
    return { ...h, probed };
  }

  test("mapped primary cooldown hops once and hop-return probes the actual backend", async () => {
    const probed: (string | undefined)[] = [];
    const h = makeHopSup(coolingPane("gpt-6.1-sol", "codex"), ["gpt-6.1-sol", "fable"], {
      model: "claude-opus-5-5",
      modelMapping: { "claude-opus-5-5": "gpt-6.1-sol", fable: "gpt-6-astra" },
      canaryProbe: async (model) => {
        probed.push(model);
        return "ok";
      },
      hopReturnProbeMs: 300_000,
    });
    await h.start();
    await h.breach();
    expect(h.spawns()).toHaveLength(2);
    expect(h.spawns()[1]).toContain("--model 'claude-haiku-4-5-20251001[1m]'");
    h.lane.owed = null;
    h.lane.pane = "done\n❯ ";
    h.lane.clock += 80_000;
    await h.sup.sweep();
    expect(probed).toEqual(["gpt-6.1-sol"]);
    expect(h.spawns()[2]).toContain("--model 'claude-sonnet-4-6[1m]'");
    expect(h.statuses.join("\n")).not.toContain("claude-opus-5-5 好返");
    await h.sup.shutdown();
  });

  test("hop return probes the reloaded mapping and keeps the current lane's backend stamp", async () => {
    let mapping = { opus: "gpt-6.1-sol", fable: "gpt-6-astra" };
    const probed: (string | undefined)[] = [];
    const h = makeHopSup(coolingPane("gpt-6.1-sol", "codex"), ["fable"], {
      model: "opus",
      modelMapping: () => mapping,
      canaryProbe: async (model) => {
        probed.push(model);
        return "ok";
      },
      hopReturnProbeMs: 300_000,
    });
    try {
      await h.start();
      await h.breach();
      const lane = h.sup.get(HOP_KEY)!;
      expect(lane.fallbackPlan?.modelOverrides?.[lane.launchModel!.replace(/\[1m\]$/, "")]).toBe(
        "gpt-6-astra"
      );
      mapping = { opus: "gpt-6-sol", fable: "gpt-6-astra" };
      h.lane.owed = null;
      h.lane.pane = "done\n❯ ";
      h.lane.clock += 80_000;
      await h.sup.sweep();
      expect(probed).toEqual(["gpt-6-sol"]);
      expect(h.spawns()).toHaveLength(3);
      expect(lane.fallbackPlan?.modelOverrides?.[lane.launchModel!.replace(/\[1m\]$/, "")]).toBe("gpt-6-sol");
    } finally {
      await h.sup.shutdown();
    }
  });

  test("hop return does not probe when logical own model maps to the current backend", async () => {
    const probed: (string | undefined)[] = [];
    const h = makeHopSup("", ["gpt-6-astra"], {
      model: "opus",
      modelMapping: { opus: "gpt-6.1-sol" },
      canaryProbe: async (model) => {
        probed.push(model);
        return "ok";
      },
    });
    await h.start();
    const entry = h.sup.get(HOP_KEY)!;
    entry.modelHop = { owedAt: 1, model: "claude-sonnet-4-6", left: [] };
    h.lane.owed = null;
    h.lane.clock += 80_000;
    await h.sup.sweep();
    expect(probed).toEqual([]);
    expect(h.spawns()).toHaveLength(1);
    await h.sup.shutdown();
  });

  test("hop return: owed row answered + quiet → canary ok on the own model → recycled back onto it, same session", async () => {
    const h = makeReturnSup(["ok"]);
    await h.start();
    await h.breach(); // → gpt via decoy
    expect(h.spawns()[1]).toContain("--model claude-sonnet-4-6");
    h.lane.owed = null; // the row got its answer on gpt
    h.lane.pane = "  ⏺ done\n❯ ";
    h.lane.clock += 80_000; // under 3× the sweep cadence: not read as a machine sleep
    await h.sup.sweep();
    expect(h.probed).toEqual(["claude-opus-5"]);
    expect(h.spawns()).toHaveLength(3);
    expect(h.spawns()[2]).toContain("--model claude-opus-5");
    expect(h.spawns()[2]).toContain(`--resume ${sessionUuidFor(HOP_KEY)}`);
    expect(h.sup.get(HOP_KEY)?.modelHop).toBeUndefined();
    expect(h.sup.get(HOP_KEY)?.launchModel).toBe("claude-opus-5");
    expect(h.statuses).toContain(
      "🔀 claude-opus-5 好返，轉返用 claude-opus-5 / claude-opus-5 is answering again — back on it"
    );
    expect(h.sup.recycleTally()).toEqual({ "model-hop": 2 });
    await h.sup.shutdown();
  });

  test("hop return: a failed provider switch discards the in-flight verdict", async () => {
    let release: ((value: "ok") => void) | undefined;
    let model = "claude-opus-5";
    const probed: (string | undefined)[] = [];
    const h = makeReturnSup([], {
      laneProviders: {
        kimi: {
          baseUrl: "https://kimi.test",
          keychainService: "svc-kimi",
          models: { "k3.1-pro": "kimi-k3.1-pro" },
        },
      },
      laneOverrides: () => ({ model }),
      readKeychainSecret: (service) => (service === "svc-cp" ? "fake-cp-token" : null),
      canaryProbe: async (candidate) => {
        probed.push(candidate);
        return new Promise<"ok">((resolve) => {
          release = resolve;
        });
      },
    });
    await h.start();
    await h.breach();
    h.lane.owed = null;
    h.lane.pane = "  ⏺ done\n❯ ";
    h.lane.clock += 80_000;
    const slow = h.sup.sweep();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(probed).toEqual(["claude-opus-5"]);

    model = "kimi:k3.1-pro";
    await h.sup.recycleSession(HOP_KEY, "test provider switch", true);
    const recyclesAfterFailedSwitch = h.sup.recycleTally();
    const killsAfterFailedSwitch = h.kills();
    release?.("ok");
    await slow;

    expect(h.sup.recycleTally()).toEqual(recyclesAfterFailedSwitch);
    expect(h.kills()).toBe(killsAfterFailedSwitch);
    expect(h.statuses.join("\n")).not.toContain("好返");
    expect(h.spawns()).toHaveLength(2);
    await h.sup.shutdown();
  });

  test("hop return: a failing canary leaves the lane on the fallback and waits hopReturnProbeMs before asking again", async () => {
    const h = makeReturnSup(["fail", "fail"]);
    await h.start();
    await h.breach();
    h.lane.owed = null;
    h.lane.pane = "  ⏺ done\n❯ ";
    h.lane.clock += 80_000;
    await h.sup.sweep();
    expect(h.probed).toHaveLength(1);
    expect(h.spawns()).toHaveLength(2);
    for (let i = 0; i < 3; i++) {
      h.lane.clock += 80_000;
      h.sup.markPong(HOP_KEY); // a healthy idle lane keeps ponging
      await h.sup.sweep(); // 80–240s after the probe: inside the interval, no second canary
    }
    expect(h.probed).toHaveLength(1);
    h.lane.clock += 80_000; // 320s
    h.sup.markPong(HOP_KEY);
    await h.sup.sweep();
    expect(h.probed).toHaveLength(2);
    expect(h.spawns()).toHaveLength(2);
    expect(h.sup.get(HOP_KEY)?.launchModel).toBe("claude-sonnet-4-6");
    await h.sup.shutdown();
  });

  test("hop return: never while a row is owed — the lane is mid-conversation on the fallback", async () => {
    const h = makeReturnSup(["ok"]);
    await h.start();
    await h.breach();
    h.lane.owed = 7; // a NEW row arrived and is being answered on gpt
    h.lane.pane = "  ⏺ working\n❯ ";
    h.lane.clock += 80_000;
    await h.sup.sweep();
    expect(h.probed).toEqual([]);
    await h.sup.shutdown();
  });

  test("hop return: off when hopReturnProbeMs is 0", async () => {
    const probed: unknown[] = [];
    const h = makeHopSup(coolingPane("claude-opus-5", "claude"), undefined, {
      canaryProbe: async (m) => {
        probed.push(m);
        return "ok";
      },
      hopReturnProbeMs: 0,
    });
    await h.start();
    await h.breach();
    h.lane.owed = null;
    for (let i = 0; i < 6; i++) {
      h.lane.clock += 80_000;
      h.sup.markPong(HOP_KEY);
      await h.sup.sweep();
    }
    expect(probed).toEqual([]);
    await h.sup.shutdown();
  });

  // Only the model_cooldown sentence names a model; every other upstream block
  // keeps today's path (auth/overload hold, unknown bounded hold) with a chain set.
  for (const [label, pane, kind] of [
    ["401 auth", "  ⎿  API Error: 401 authentication_error · Please run /login\n❯ ", "auth"],
    [
      "403 auth",
      '  ⎿  API Error: 403 {"type":"error","error":{"type":"permission_error","message":"OAuth token has been revoked."}} · Please run /login\n❯ ',
      "auth",
    ],
    [
      "529 overload",
      "  ⎿  API Error: Repeated 529 Overloaded errors. The API is at capacity\n❯ ",
      "overload",
    ],
  ]) {
    test(`model_cooldown hop: ${label} never hops, even with a chain`, async () => {
      const h = makeHopSup(pane);
      await h.start();
      for (let i = 0; i < 3; i++) await h.breach();
      // The SLA arm did engage — on today's hold for this kind, not a hop.
      expect(h.alerts.some((a) => a.startsWith(`lane blocked upstream (${kind})`))).toBe(true);
      expect(h.hops()).toBe(0);
      expect(h.spawns().some((s) => s.includes("--model claude-sonnet-5"))).toBe(false);
      expect(h.sup.recycleTally()["model-hop"]).toBeUndefined();
      await h.sup.shutdown();
    });
  }

  // --- auth_unavailable hop off Claude (2026-09-26) -------------------------
  // cliproxy answers 503 "no auth available (providers=claude)" once it holds no
  // usable Claude credential at all (mini, 2026/09/26: every account banned or
  // disabled). No Claude chain entry can answer that, and the lane used to read it
  // as "unknown" — bounded hold, then recycled onto the same 503. It now jumps
  // straight to the first non-Claude chain entry. Live render, wrapped at 80 cols.
  const noAuthPane = (providers: string, model = "claude-opus-5") =>
    `  ⏺ API Error: 503 auth_unavailable: no auth available (providers=${providers},\n     model=${model})\n❯ `;
  const noAuthHops = (alerts: string[]) =>
    alerts.filter((a) => a.startsWith("lane hopped on auth_unavailable")).length;
  const noAuthHolds = (alerts: string[]) =>
    alerts.filter((a) => /blocked upstream \(no-auth\)/.test(a)).length;

  test("auth_unavailable hop: providers=claude skips every Claude entry and respawns on the gpt fallback, same session, one notice + one alert", async () => {
    const h = makeHopSup(noAuthPane("claude"));
    await h.start();
    const killsBefore = h.kills();

    await h.breach();
    expect(h.kills() - killsBefore).toBe(1);
    const [first, hopped] = h.spawns();
    expect(h.spawns()).toHaveLength(2);
    // Straight past claude-sonnet-5 to the decoy modelOverrides rewrites to gpt-6-sol.
    expect(hopped).toContain("--model claude-sonnet-4-6");
    expect(hopped).not.toContain("--model claude-sonnet-5");
    const resumeArg = `--resume ${sessionUuidFor(HOP_KEY)}`;
    expect(first).toContain(resumeArg);
    expect(hopped).toContain(resumeArg);
    expect(h.statuses.filter((t) => t.startsWith("🔀"))).toEqual([
      "🔀 Claude 所有 credential 都用唔到（503 auth_unavailable），轉用 gpt-6-sol 再試 / no usable Claude credential upstream (503 auth_unavailable) — retrying on gpt-6-sol",
    ]);
    expect(noAuthHops(h.alerts)).toBe(1);
    expect(h.hops()).toBe(0); // not a model_cooldown hop
    expect(noAuthHolds(h.alerts)).toBe(0);
    expect(h.sup.recycleTally()).toEqual({ "model-hop": 1 });
    expect(h.sup.get(HOP_KEY)?.modelHop).toEqual({
      owedAt: 1,
      model: "claude-sonnet-4-6",
      left: ["claude-opus-5"],
    });
    await h.sup.shutdown();
  });

  test("auth_unavailable hop: notices use friendly backend names", async () => {
    const h = makeHopSup(noAuthPane("claude"), ["gpt-6.1-sol"]);
    await h.start();
    await h.breach();
    expect(h.statuses.filter((t) => t.startsWith("🔀"))).toEqual([
      "🔀 Claude 所有 credential 都用唔到（503 auth_unavailable），轉用 GPT 6.1 Sol 再試 / no usable Claude credential upstream (503 auth_unavailable) — retrying on GPT 6.1 Sol",
    ]);
    await h.sup.shutdown();
  });

  test("auth_unavailable hop: a stale render after the hop holds as no-auth — never a second hop", async () => {
    const h = makeHopSup(noAuthPane("claude"));
    await h.start();
    const killsBefore = h.kills();
    await h.breach(); // → gpt-6-sol via its decoy
    // The respawned lane still shows the Claude 503 (the resumed transcript
    // re-renders it) — it is on the foreign model now, so there is nowhere to go.
    for (let i = 0; i < 3; i++) await h.breach();
    expect(h.kills() - killsBefore).toBe(1);
    expect(h.spawns()).toHaveLength(2);
    expect(h.sup.get(HOP_KEY)?.launchModel).toBe("claude-sonnet-4-6");
    expect(noAuthHops(h.alerts)).toBe(1);
    expect(noAuthHolds(h.alerts)).toBe(1);
    expect(
      h.statuses.some((t) =>
        t.startsWith("🪪 上游 cliproxy 冇 credential 用得（503 auth_unavailable, providers=claude）")
      )
    ).toBe(true);
    await h.sup.shutdown();
  });

  test("auth_unavailable hop: providers=codex (the gpt side itself has no credential) holds, no hop", async () => {
    const h = makeHopSup(noAuthPane("codex", "gpt-6-sol"));
    await h.start();
    const killsBefore = h.kills();
    for (let i = 0; i < 3; i++) await h.breach();
    expect(h.kills() - killsBefore).toBe(0);
    expect(noAuthHops(h.alerts)).toBe(0);
    expect(noAuthHolds(h.alerts)).toBe(1);
    expect(h.sup.recycleTally()["model-hop"]).toBeUndefined();
    await h.sup.shutdown();
  });

  test("auth_unavailable hop: a chain with no non-Claude entry holds as no-auth — nothing to hop to", async () => {
    const h = makeHopSup(noAuthPane("claude"), ["claude-sonnet-5"]);
    await h.start();
    const killsBefore = h.kills();
    for (let i = 0; i < 3; i++) await h.breach();
    expect(h.kills() - killsBefore).toBe(0);
    expect(h.spawns().some((s) => s.includes("--model claude-sonnet-5"))).toBe(false);
    expect(noAuthHops(h.alerts)).toBe(0);
    expect(noAuthHolds(h.alerts)).toBe(1);
    await h.sup.shutdown();
  });

  test("auth_unavailable hop: sticky for its owed row only — the next row's spawn is back on Claude", async () => {
    const h = makeHopSup(noAuthPane("claude"));
    await h.start();
    await h.breach(); // → gpt-6-sol, for owed row 1
    await h.sup.recycleSession(HOP_KEY, "operator /recycle", true);
    expect(h.spawns()[2]).toContain("--model claude-sonnet-4-6");
    h.lane.owed = 2;
    await h.sup.recycleSession(HOP_KEY, "operator /recycle", true);
    expect(h.spawns()[3]).toContain("--model claude-opus-5");
    expect(h.sup.get(HOP_KEY)?.modelHop).toBeUndefined();
    expect(h.sup.get(HOP_KEY)?.launchModel).toBe("claude-opus-5");
    await h.sup.shutdown();
  });

  // --- reply-SLA × autocompact thrashing (2026-08-14) -----------------------
  // A thrashing lane defeats every existing branch at once: the compacts keep
  // the transcript moving (so the mtime looks like "it answered"), and they
  // leave a "✳ Compacting conversation…" status up (so the busy-defer swallows
  // it). Live result was the WRONG story in-channel — either a silent ⏳ "still
  // working" forever, or a 💬 "你寫咗答案但未送出" nudge for an answer that was
  // never written. Hold, and say what it actually is.
  const SLA_THRASH_BANNER = [
    "  ⎿  Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous",
    "     compact, 3 times in a row. A file being read or a tool output is likely too large for the",
    "     context window. Try reading in smaller chunks, or use /clear to start fresh.",
  ];
  const SLA_THRASH_BUSY = [
    "✳ Compacting conversation… (2m 4s · esc to interrupt)",
    ...SLA_THRASH_BANNER,
    "❯ ",
  ].join("\n");
  const SLA_THRASH_QUIET = [...SLA_THRASH_BANNER, "❯ "].join("\n"); // between compacts: no status line

  test("reply-SLA thrash hold: a thrashing lane holds — no recycle, no nudge, one alert per owed row", async () => {
    let clock = 9_000_000;
    const alerts: Array<{ sk: string; msg: string }> = [];
    const statuses: string[] = [];
    const sent: Array<{ keys: string }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      nudgeCooldownMs: 1,
      nudgeMaxCount: 2,
      // The autocompact-bumped mtime: it moved AFTER the owed row arrived (so the
      // egress nudge would fire) but is stale enough to trip the SLA.
      transcriptMtimeMs: () => 9_030_000,
      oldestUnansweredAt: () => 9_000_000,
      onAlert: (sk, msg) => alerts.push({ sk, msg }),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      capturePaneText: () => SLA_THRASH_BUSY,
      sendKeys: (_n, keys) => {
        sent.push({ keys });
      },
    });
    await sup.ensureSession("workspace:thrash", "/tmp/p");
    sup.markPong("workspace:thrash");
    await sup.sweep(); // baseline
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    for (let i = 0; i < 8; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:thrash");
    }
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(0); // budget untouched
    expect(sent.filter((s) => s.keys.includes("reply tool"))).toHaveLength(0); // never nudged
    const thrashAlerts = alerts.filter((a) => /autocompact is thrashing/i.test(a.msg));
    expect(thrashAlerts).toHaveLength(1); // one per owed row, not one per sweep
    expect(thrashAlerts[0].msg).toContain("Autocompact is thrashing");
    expect(statuses.filter((t) => t.includes("🌀"))).toHaveLength(1);
    expect(statuses.filter((t) => t.includes("⏳"))).toHaveLength(0); // NOT the misleading busy-defer
    await sup.shutdown();
  });

  test("reply-SLA thrash hold: beats the reply-egress nudge (autocompact bumps the mtime — nobody wrote an answer)", async () => {
    // The 2026-08-14 misfire, exactly: pane between compacts (no status line) +
    // a transcript mtime freshened by the compact itself → answeredAfterOwed is
    // true and the lane got told to "resend an answer" it never wrote.
    let clock = 9_000_000;
    const sent: Array<{ keys: string }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      nudgeCooldownMs: 1, // cooldown is not what holds it here
      nudgeMaxCount: 2,
      transcriptMtimeMs: () => 9_030_000,
      oldestUnansweredAt: () => 9_000_000,
      owedChatId: () => "chan-42",
      capturePaneText: () => SLA_THRASH_QUIET,
      sendKeys: (_n, keys) => {
        sent.push({ keys });
      },
    });
    await sup.ensureSession("workspace:thrash2", "/tmp/p");
    sup.markPong("workspace:thrash2");
    await sup.sweep();
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    for (let i = 0; i < 4; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:thrash2");
    }
    expect(sent.filter((s) => s.keys.includes("reply tool"))).toHaveLength(0);
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(0);
    await sup.shutdown();
  });

  test("reply-SLA thrash hold: self-clearing — once the banner leaves, the SAME owed row recycles as normal", async () => {
    // Same contract as the upstream-block hold: a hold that cannot lift is a mute.
    let clock = 9_000_000;
    let thrashing = true;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      // Never advanced past the owed row → once the banner clears, the normal
      // path here is a straight recycle (no nudge in the way).
      transcriptMtimeMs: () => 4_000_000,
      oldestUnansweredAt: () => 5_000_000,
      capturePaneText: () => (thrashing ? SLA_THRASH_QUIET : ""),
    });
    await sup.ensureSession("workspace:thrash3", "/tmp/p");
    sup.markPong("workspace:thrash3");
    await sup.sweep();
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    clock += 80_000;
    await sup.sweep(); // still thrashing → held
    sup.markPong("workspace:thrash3");
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(0);

    thrashing = false; // the compact loop breaks
    clock += 80_000;
    await sup.sweep();
    expect(calls.filter((c) => c.args[0] === "kill-session").length - killsBefore).toBe(1);
    await sup.shutdown();
  });

  // --- reply-SLA × usage-policy refusal (2026-09-28) ------------------------
  // #alpha-capture: a third party posted credentials, Anthropic's classifier
  // refused the turn, and every generic remedy re-fed the same content — the
  // nudge typed into the poisoned transcript, the recycle --resumed it, and a
  // plain /reset replayed the owed row into the fresh session. The only exit is
  // quarantine the owed rows FIRST, then reset. The pane is the one captured that
  // day, refusal down; the inbound content above it is deliberately not kept.
  const SLA_POLICY_RULE = "─".repeat(80);
  const slaPolicyPane = (status: string) =>
    [
      "⏺ API Error: Claude Code is unable to respond to this request, which",
      "  appears to violate our Usage Policy",
      "  (https://www.anthropic.com/legal/aup). This request triggered",
      "  restrictions on violative cyber content and was blocked under",
      "  Anthropic's Usage Policy. To learn more, see https://platform.claude.c",
      "  om/docs/en/build-with-claude/refusals-and-fallback. Please double",
      "  press esc to edit your last message or start a new session for Claude",
      "  Code to assist with a different task.",
      "",
      status,
      "",
      SLA_POLICY_RULE,
      "❯ ",
      SLA_POLICY_RULE,
      "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
      `${" ".repeat(61)}100% context used`,
    ].join("\n");
  const SLA_POLICY_IDLE = slaPolicyPane("✻ Sautéed for 2s");
  const killCount = (calls: SpawnCall[]) => calls.filter((c) => c.args[0] === "kill-session").length;

  test("reply-SLA usage-policy: quarantines the owed rows BEFORE the reset, then respawns on a fresh session — one notice, one alert, no nudge", async () => {
    let clock = 9_000_000;
    let owed: number | null = 9_000_000;
    let killsAtQuarantine = -1;
    const quarantined: string[] = [];
    const alerts: Array<{ sk: string; msg: string }> = [];
    const statuses: string[] = [];
    const sent: Array<{ keys: string }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      nudgeCooldownMs: 1,
      nudgeMaxCount: 2,
      transcriptMtimeMs: () => 4_000_000,
      oldestUnansweredAt: () => owed,
      quarantineOwed: (sk) => {
        quarantined.push(sk);
        killsAtQuarantine = killCount(calls);
        owed = null; // the rows are answered now — nothing left to replay
        return 2;
      },
      onAlert: (sk, msg) => alerts.push({ sk, msg }),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      capturePaneText: () => SLA_POLICY_IDLE,
      sendKeys: (_n, keys) => {
        sent.push({ keys });
      },
    });
    await sup.ensureSession("workspace:aup", "/tmp/p");
    sup.markPong("workspace:aup");
    await sup.sweep(); // baseline
    const killsBefore = killCount(calls);
    const spawnsBefore = calls.filter((c) => c.args[0] === "new-session").length;

    for (let i = 0; i < 4; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:aup");
    }
    expect(quarantined).toEqual(["workspace:aup"]); // once, for this lane
    expect(killsAtQuarantine).toBe(killsBefore); // closed BEFORE the kill
    expect(killCount(calls) - killsBefore).toBe(1);
    // A reset, not a recycle: the respawn starts a fresh session instead of
    // --resuming the transcript that holds the refused content.
    const entry = sup.get("workspace:aup");
    expect(entry?.freshSessionId).toBeDefined();
    const respawn = (
      calls.filter((c) => c.args[0] === "new-session").slice(spawnsBefore)[0]?.args ?? []
    ).join(" ");
    expect(respawn).toContain(`--session-id ${entry?.freshSessionId}`);
    expect(respawn).not.toContain("--resume");
    expect(sent.filter((s) => s.keys.includes("reply tool"))).toHaveLength(0); // never nudged
    const notices = statuses.filter((t) => t.includes("🛑"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("已隔離 2 條");
    expect(notices[0]).toContain("rotate");
    const aupAlerts = alerts.filter((a) => /usage-policy refusal/.test(a.msg));
    expect(aupAlerts).toHaveLength(1);
    expect(aupAlerts[0].msg).toContain("⏺ API Error: Claude Code is unable");
    // Automated, so it keeps its own tally bucket instead of inflating "manual".
    expect(sup.recycleTally()["policy-refusal"]).toBe(1);
    expect(sup.recycleTally().manual).toBeUndefined();
    await sup.shutdown();
  });

  test("reply-SLA usage-policy: loop guard — two resets an hour, then it holds with one notice + one alert per owed row", async () => {
    // A refusal that survives two resets is coming from something a reset does
    // not clear (a memory file, CLAUDE.md, the same secret re-posted). A third
    // reset would only quarantine the next innocent message.
    let clock = 9_000_000;
    let owed: number | null = 9_000_000;
    const quarantinedAt: number[] = [];
    const alerts: Array<{ sk: string; msg: string }> = [];
    const statuses: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      idleReapMs: 0, // the hour below has no inbound to keep the lane from being reaped
      transcriptMtimeMs: () => 4_000_000,
      oldestUnansweredAt: () => owed,
      quarantineOwed: () => {
        quarantinedAt.push(clock);
        owed = clock; // someone resends straight away, and it is refused again
        return 1;
      },
      onAlert: (sk, msg) => alerts.push({ sk, msg }),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      capturePaneText: () => SLA_POLICY_IDLE,
    });
    await sup.ensureSession("workspace:aup-loop", "/tmp/p");
    sup.markPong("workspace:aup-loop");
    await sup.sweep();
    const killsBefore = killCount(calls);

    for (let i = 0; i < 10; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:aup-loop");
    }
    expect(quarantinedAt).toHaveLength(2);
    expect(killCount(calls) - killsBefore).toBe(2); // no third reset, and no generic recycle either
    const holds = statuses.filter((t) => t.includes("自動 reset 都救唔到"));
    expect(holds).toHaveLength(1); // one per owed row, not one per sweep
    expect(alerts.filter((a) => /stuck on a usage-policy refusal/.test(a.msg))).toHaveLength(1);

    // The guard is per hour, not forever: the first reset rolling out of the
    // window gives the lane its auto-reset back. Walk the clock sweep by sweep —
    // one hour-long jump would read as a laptop suspend instead.
    for (let i = 0; i < 50 && quarantinedAt.length < 3; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:aup-loop");
    }
    expect(quarantinedAt).toHaveLength(3);
    expect(quarantinedAt[2] - quarantinedAt[0]).toBeGreaterThanOrEqual(3_600_000);
    expect(quarantinedAt[2] - quarantinedAt[0]).toBeLessThan(3_600_000 + 80_000);
    expect(killCount(calls) - killsBefore).toBe(3);
    await sup.shutdown();
  });

  test("reply-SLA usage-policy: with no quarantine seam wired it holds — a plain recycle would replay the refused row", async () => {
    let clock = 9_000_000;
    const alerts: Array<{ sk: string; msg: string }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 4_000_000,
      oldestUnansweredAt: () => 9_000_000,
      onAlert: (sk, msg) => alerts.push({ sk, msg }),
      capturePaneText: () => SLA_POLICY_IDLE,
    });
    await sup.ensureSession("workspace:aup-noseam", "/tmp/p");
    sup.markPong("workspace:aup-noseam");
    await sup.sweep();
    const killsBefore = killCount(calls);

    for (let i = 0; i < 4; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:aup-noseam");
    }
    expect(killCount(calls) - killsBefore).toBe(0);
    const held = alerts.filter((a) => /stuck on a usage-policy refusal/.test(a.msg));
    expect(held).toHaveLength(1);
    expect(held[0].msg).toContain("quarantine seam not wired");
    await sup.shutdown();
  });

  test("reply-SLA usage-policy: a quarantine that throws skips the reset and announces nothing — the next sweep retries", async () => {
    let clock = 9_000_000;
    let failing = true;
    let attempts = 0;
    const statuses: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 4_000_000,
      oldestUnansweredAt: () => 9_000_000,
      quarantineOwed: () => {
        attempts++;
        if (failing) throw new Error("database is locked");
        return 1;
      },
      onStatus: (_sk: string, text: string) => statuses.push(text),
      capturePaneText: () => SLA_POLICY_IDLE,
    });
    await sup.ensureSession("workspace:aup-throw", "/tmp/p");
    sup.markPong("workspace:aup-throw");
    await sup.sweep();
    const killsBefore = killCount(calls);

    clock += 80_000;
    await sup.sweep();
    sup.markPong("workspace:aup-throw");
    expect(attempts).toBe(1);
    expect(killCount(calls) - killsBefore).toBe(0); // a reset without the quarantine replays the row
    expect(statuses.filter((t) => t.includes("🛑"))).toHaveLength(0); // not a spent guard — say nothing

    failing = false;
    clock += 30_000;
    await sup.sweep();
    expect(attempts).toBe(2);
    expect(killCount(calls) - killsBefore).toBe(1);
    expect(statuses.filter((t) => t.includes("已隔離 1 條"))).toHaveLength(1);
    await sup.shutdown();
  });

  test("reply-SLA usage-policy: growing tokens below an old refusal prove later work — no quarantine", async () => {
    // 真 token output 證明已經繼續工作；elapsed-only 嘅負 control 另有測試。
    let clock = 9_000_000;
    let quarantines = 0;
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 4_000_000,
      oldestUnansweredAt: () => 9_000_000,
      quarantineOwed: () => {
        quarantines++;
        return 1;
      },
      capturePaneText: () =>
        slaPolicyPane(
          `✶ Germinating… (${Math.round((clock - 9_000_000) / 1000)}s · ↓ ${(clock - 9_000_000) / 1000} tokens)`
        ),
    });
    await sup.ensureSession("workspace:aup-busy", "/tmp/p");
    sup.markPong("workspace:aup-busy");
    await sup.sweep();

    for (let i = 0; i < 4; i++) {
      clock += 80_000;
      await sup.sweep();
      sup.markPong("workspace:aup-busy");
    }
    expect(quarantines).toBe(0);
    await sup.shutdown();
  });

  test("hop return does not probe after the last-spawn route becomes explicit", async () => {
    const h = makeReturnSup(["ok"]);
    await h.start();
    await h.breach();
    h.sup.get(HOP_KEY)!.launchProvider = "kimi";
    h.lane.owed = null;
    h.lane.pane = "done\n❯ ";
    h.lane.clock += 80_000;
    await h.sup.sweep();
    expect(h.probed).toEqual([]);
    expect(h.spawns()).toHaveLength(2);
    await h.sup.shutdown();
  });

  test("hop return does not probe a newly requested named route through laneApi", async () => {
    let model = "claude-opus-5";
    const h = makeReturnSup(["ok"], {
      laneProviders: {
        kimi: {
          baseUrl: "https://kimi.test",
          keychainService: "svc-kimi",
          models: { "k3.1-pro": "kimi-k3.1-pro" },
        },
      },
      laneOverrides: () => ({ model }),
      readKeychainSecret: () => "fake-provider-token",
    });
    await h.start();
    await h.breach();
    model = "kimi:k3.1-pro";
    h.lane.owed = null;
    h.lane.pane = "done\n❯ ";
    h.lane.clock += 80_000;
    await h.sup.sweep();
    expect(h.probed).toEqual([]);
    expect(h.spawns()).toHaveLength(2);
    await h.sup.shutdown();
  });

  // --- reply-SLA × unknown-error recovery ladder (2026-09-28) ---------------
  // An owed row stuck behind an error nothing earlier in the breach chain can
  // name: a blank pane — no usage-policy text, no cooldown, no auth, no rate
  // limit. One plain recycle first; then a fresh session; then a benign canary
  // tells "this row" from "upstream" and the ladder acts once on the verdict.
  // Same harness as the model_cooldown hop, plus a canary probe.
  const LADDER_KEY = "workspace:ladder";
  type LadderVerdict = "ok" | "fail" | "unavailable";

  function makeLadderSup(
    o: {
      verdict?: (model: string | undefined) => LadderVerdict | Promise<LadderVerdict>;
      probe?: false;
      nextOwed?: () => number | null;
      extra?: Partial<Parameters<typeof createSessionSupervisor>[0]>;
    } = {}
  ) {
    const lane = {
      clock: 9_000_000,
      owed: 1 as number | null,
      textMs: null as number | null,
      killsAtQuarantine: -1,
    };
    const txFrozen = lane.clock;
    const alerts: string[] = [];
    const statuses: string[] = [];
    const probed: Array<string | undefined> = [];
    const quarantined: number[] = [];
    const verdict = o.verdict ?? (() => "ok" as const);
    const { sup, calls } = makeSup({
      now: () => lane.clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      stableResetMs: 10_000,
      breakerThreshold: 5,
      slaMaxRecycles: 3,
      transcriptMtimeMs: () => txFrozen,
      transcriptAssistantTextMs: () => lane.textMs,
      oldestUnansweredAt: () => lane.owed,
      onAlert: (_sk, msg) => alerts.push(msg),
      onStatus: (_sk: string, text: string) => statuses.push(text),
      capturePaneText: () => "",
      sendKeys: () => true,
      // Only the lane's own deterministic transcript is on disk: a fresh id is new.
      claudeSessionExists: (_cwd: string, uuid: string) => uuid === sessionUuidFor(LADDER_KEY),
      model: "claude-opus-5",
      fallbackChain: ["claude-sonnet-5", "gpt-6-sol"],
      quarantineOwed: () => {
        quarantined.push(lane.owed ?? -1);
        lane.killsAtQuarantine = kills();
        lane.owed = o.nextOwed ? o.nextOwed() : null; // closed — nothing left to replay
        return 1;
      },
      canaryProbe:
        o.probe === false
          ? undefined
          : async (m: string | undefined) => {
              probed.push(m);
              return verdict(m);
            },
      laneApi: { baseUrl: "https://cp.test", keychainService: "svc-cp" },
      readKeychainSecret: () => "fake-cp-token",
      ...o.extra,
    });
    const start = async () => {
      await sup.ensureSession(LADDER_KEY, "/tmp/p");
      sup.markPong(LADDER_KEY);
      await sup.sweep(); // baseline — the transcript was just touched
    };
    const breach = async () => {
      lane.clock += 80_000;
      await sup.sweep();
      sup.markPong(LADDER_KEY);
    };
    const spawns = () => calls.filter((c) => c.args[0] === "new-session").map((c) => c.args.join(" "));
    const kills = () => calls.filter((c) => c.args[0] === "kill-session").length;
    const withPrefix = (list: string[], p: string) => list.filter((t) => t.startsWith(p));
    return { sup, lane, alerts, statuses, probed, quarantined, start, breach, spawns, kills, withPrefix };
  }

  test("recovery ladder: a plain recycle first, then a fresh session — no probe yet, no alert", async () => {
    const h = makeLadderSup();
    await h.start();
    const k0 = h.kills();

    await h.breach(); // 1st breach: the ordinary recycle, same conversation
    expect(h.kills() - k0).toBe(1);
    expect(h.withPrefix(h.statuses, "🔄")).toHaveLength(1);
    expect(h.spawns()[1]).toContain(`--resume ${sessionUuidFor(LADDER_KEY)}`);
    expect(h.probed).toEqual([]);

    await h.breach(); // 2nd breach on the same row: rung 1 — a fresh session
    expect(h.kills() - k0).toBe(2);
    const fresh = h.sup.get(LADDER_KEY)?.freshSessionId;
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(sessionUuidFor(LADDER_KEY));
    expect(h.spawns()[2]).toContain(`--session-id ${fresh}`);
    expect(h.spawns()[2]).not.toContain("--resume");
    expect(h.withPrefix(h.statuses, "🔁")).toEqual([
      "🔁 153 分鐘冇回應，重啟都唔掂，開緊新 session 再試 / no reply 153m after a restart — retrying in a fresh session",
    ]);
    expect(h.probed).toEqual([]); // the canary waits for the fresh session to fail too
    expect(h.alerts).toEqual([]);
    expect(h.sup.get(LADDER_KEY)?.ladder).toEqual({ owedAt: 1, step: "reset" });
    // Automated like the usage-policy reset — its own bucket, never "manual".
    expect(h.sup.recycleTally()).toEqual({ "reply-sla": 1, "recovery-ladder": 1 });
    await h.sup.shutdown();
  });

  test("recovery ladder: canary ok on the lane's own model → quarantine the row BEFORE the reset, one notice + one alert, no hop", async () => {
    const h = makeLadderSup({ verdict: () => "ok" });
    await h.start();
    await h.breach();
    await h.breach();
    const freshBefore = h.sup.get(LADDER_KEY)?.freshSessionId;
    const k2 = h.kills();

    await h.breach(); // 3rd breach: the fresh session could not answer either → canary
    expect(h.probed).toEqual(["claude-opus-5"]);
    expect(h.quarantined).toEqual([1]);
    expect(h.lane.killsAtQuarantine).toBe(k2); // closed while the lane was still up
    expect(h.kills() - k2).toBe(1); // then reset
    const freshAfter = h.sup.get(LADDER_KEY)?.freshSessionId;
    expect(freshAfter).toBeDefined();
    expect(freshAfter).not.toBe(freshBefore);
    expect(h.spawns().at(-1)).toContain(`--session-id ${freshAfter}`);
    expect(h.spawns().at(-1)).toContain("--model claude-opus-5"); // stays on its own model
    expect(h.withPrefix(h.statuses, "🧯")).toEqual([
      "🧯 呢條 message 處理唔到，已隔離 1 條未覆嘅 message 同開新 session，請重新 send / couldn't process this message — quarantined 1 owed message(s) and reset, please resend",
    ]);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toStartWith(
      "recovery ladder quarantined 1 owed row(s) — upstream answers a canary on claude-opus-5"
    );
    expect(h.withPrefix(h.statuses, "🔀")).toHaveLength(0);
    expect(h.sup.get(LADDER_KEY)?.modelHop).toBeUndefined();
    expect(h.sup.recycleTally()).toEqual({ "reply-sla": 1, "recovery-ladder": 2 });

    // The row is closed: nothing is owed, so nothing more happens.
    const k3 = h.kills();
    await h.breach();
    await h.breach();
    expect(h.kills()).toBe(k3);
    expect(h.probed).toHaveLength(1);
    await h.sup.shutdown();
  });

  test("recovery ladder: canary fails on the lane's model (retried once) and passes on the next chain model → hop, row kept; still stuck after the hop → one give-up", async () => {
    const h = makeLadderSup({ verdict: (m) => (m === "claude-opus-5" ? "fail" : "ok") });
    await h.start();
    await h.breach();
    await h.breach();
    const fresh = h.sup.get(LADDER_KEY)?.freshSessionId;
    const k2 = h.kills();

    await h.breach();
    // One retry on the lane's own model (a single 429 / 5xx is noise), then the chain.
    expect(h.probed).toEqual(["claude-opus-5", "claude-opus-5", "claude-sonnet-5"]);
    expect(h.quarantined).toEqual([]); // upstream is the problem, never the row
    expect(h.kills() - k2).toBe(1);
    expect(h.spawns().at(-1)).toContain("--model claude-sonnet-5");
    expect(h.spawns().at(-1)).toContain(fresh); // the hop keeps the fresh conversation
    expect(h.sup.get(LADDER_KEY)?.modelHop).toEqual({
      owedAt: 1,
      model: "claude-sonnet-5",
      left: ["claude-opus-5"],
    });
    expect(h.withPrefix(h.statuses, "🔀")).toEqual([
      "🔀 claude-opus-5 上游連簡單 request 都覆唔到，轉用 claude-sonnet-5 再試 / claude-opus-5 failed a trivial request upstream — retrying on claude-sonnet-5",
    ]);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toStartWith(
      "lane hopped by the recovery ladder — canary failed on claude-opus-5, passed on claude-sonnet-5"
    );
    expect(h.sup.recycleTally()).toEqual({ "reply-sla": 1, "recovery-ladder": 2 });

    // Still stuck on the new model: the ladder has no rung left → hold, once.
    const k3 = h.kills();
    await h.breach();
    await h.breach();
    await h.breach();
    expect(h.kills()).toBe(k3);
    expect(h.probed).toHaveLength(3);
    const gaveUp = h.alerts.filter((a) => a.startsWith("reply-SLA recovery ladder gave up"));
    expect(gaveUp).toHaveLength(1);
    expect(gaveUp[0]).toContain("still stuck after a model hop");
    expect(h.withPrefix(h.statuses, "⚠️ 重啟同開新 session")).toHaveLength(1);
    await h.sup.shutdown();
  });

  test("recovery ladder: every Claude model fails the canary, the gpt entry passes → hop spawns on its decoy id, notices name the real model", async () => {
    const h = makeLadderSup({ verdict: (m) => (m === "gpt-6-sol" ? "ok" : "fail") });
    await h.start();
    await h.breach();
    await h.breach();
    await h.breach();
    expect(h.probed).toEqual(["claude-opus-5", "claude-opus-5", "claude-sonnet-5", "gpt-6-sol"]);
    expect(h.quarantined).toEqual([]);
    expect(h.sup.get(LADDER_KEY)?.modelHop).toEqual({
      owedAt: 1,
      model: "claude-sonnet-4-6",
      left: ["claude-opus-5"],
    });
    expect(h.spawns().at(-1)).toContain("--model claude-sonnet-4-6"); // modelOverrides rewrites it to gpt-6-sol
    expect(h.withPrefix(h.statuses, "🔀")).toEqual([
      "🔀 claude-opus-5 上游連簡單 request 都覆唔到，轉用 gpt-6-sol 再試 / claude-opus-5 failed a trivial request upstream — retrying on gpt-6-sol",
    ]);
    expect(h.sup.recycleTally()).toEqual({ "reply-sla": 1, "recovery-ladder": 2 });
    await h.sup.shutdown();
  });

  test("recovery ladder: canary fails everywhere → upstream outage: hold, row kept, one alert", async () => {
    const h = makeLadderSup({ verdict: () => "fail" });
    await h.start();
    await h.breach();
    await h.breach();
    const k2 = h.kills();

    await h.breach();
    // gpt-6-sol sits in the chain as a native decoy id; the probe asks cliproxy for
    // what modelOverrides puts on the wire, not for the decoy.
    expect(h.probed).toEqual(["claude-opus-5", "claude-opus-5", "claude-sonnet-5", "gpt-6-sol"]);
    expect(h.kills()).toBe(k2);
    expect(h.quarantined).toEqual([]);
    expect(h.sup.get(LADDER_KEY)?.modelHop).toBeUndefined();
    expect(h.withPrefix(h.statuses, "⚠️ 上游")).toEqual([
      "⚠️ 上游連最簡單嘅 request 都覆唔到，等緊上游恢復 — 你條 message 冇刪 / upstream is not answering even a trivial request — holding, your message is kept",
    ]);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toStartWith(
      "upstream outage suspected — recovery ladder canary failed on claude-opus-5 and on 2 chain model(s)"
    );

    for (let i = 0; i < 3; i++) await h.breach();
    expect(h.kills()).toBe(k2);
    expect(h.probed).toHaveLength(4);
    expect(h.alerts).toHaveLength(1);
    expect(h.sup.get(LADDER_KEY)?.slaRecycles).toBe(3); // a held rung does not burn the counter
    await h.sup.shutdown();
  });

  test("recovery ladder: a canary that cannot run → one give-up, no retry, no hop, no quarantine", async () => {
    const h = makeLadderSup({ verdict: () => "unavailable" });
    await h.start();
    await h.breach();
    await h.breach();
    const k2 = h.kills();
    await h.breach();
    for (let i = 0; i < 3; i++) await h.breach();
    expect(h.probed).toEqual(["claude-opus-5"]);
    expect(h.kills()).toBe(k2);
    expect(h.quarantined).toEqual([]);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toStartWith(
      "reply-SLA recovery ladder gave up — canary could not run on claude-opus-5"
    );
    await h.sup.shutdown();
  });

  test("recovery ladder: a probe that throws reads as unavailable — hold, never a hop", async () => {
    const h = makeLadderSup({
      verdict: () => {
        throw new Error("boom");
      },
    });
    await h.start();
    for (let i = 0; i < 5; i++) await h.breach();
    expect(h.probed).toEqual(["claude-opus-5"]);
    expect(h.sup.get(LADDER_KEY)?.modelHop).toBeUndefined();
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toContain("canary could not run");
    await h.sup.shutdown();
  });

  test("recovery ladder: unwired (no canaryProbe) → a plain recycle, then a fresh session, then one give-up — never a `--resume` loop", async () => {
    // 2026-10-14 Kevin VM (no laneApi): an overfull context got 5 `--resume`
    // recycles of the same transcript and a give-up; rung 1 alone clears it.
    const h = makeLadderSup({ probe: false });
    await h.start();
    const k0 = h.kills();

    await h.breach(); // the ordinary recycle, same conversation
    expect(h.kills() - k0).toBe(1);
    expect(h.spawns()[1]).toContain(`--resume ${sessionUuidFor(LADDER_KEY)}`);

    await h.breach(); // rung 1: a fresh session, no probe needed
    expect(h.kills() - k0).toBe(2);
    const fresh = h.sup.get(LADDER_KEY)?.freshSessionId;
    expect(fresh).toBeDefined();
    expect(h.spawns()[2]).toContain(`--session-id ${fresh}`);
    expect(h.spawns()[2]).not.toContain("--resume");
    expect(h.withPrefix(h.statuses, "🔁")).toHaveLength(1);
    expect(h.alerts).toEqual([]);

    for (let i = 0; i < 4; i++) await h.breach(); // still stuck: no canary → hold, once
    expect(h.kills() - k0).toBe(2);
    expect(h.probed).toEqual([]);
    expect(h.quarantined).toEqual([]);
    expect(h.sup.get(LADDER_KEY)?.ladder).toEqual({ owedAt: 1, step: "held" });
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toStartWith(
      "reply-SLA recovery ladder gave up — a fresh session did not help either, and no canary is wired (laneApi unset)"
    );
    expect(h.sup.get(LADDER_KEY)?.slaRecycles).toBe(3); // a held rung does not burn the counter
    await h.sup.shutdown();
  });

  test("recovery ladder: loop guard — a third stuck row within the hour gives up instead of eating the next message", async () => {
    const rows = [2, 3];
    const h = makeLadderSup({ verdict: () => "ok", nextOwed: () => rows.shift() ?? null });
    await h.start();
    for (let i = 0; i < 3; i++) await h.breach(); // row 1: recycle → fresh → canary ok → quarantine
    for (let i = 0; i < 3; i++) await h.breach(); // row 2: the same again
    expect(h.quarantined).toEqual([1, 2]);
    expect(h.lane.owed).toBe(3);

    await h.breach(); // row 3: the plain recycle still runs
    const k = h.kills();
    await h.breach(); // …but the ladder has had its 2 runs this hour
    await h.breach();
    expect(h.kills()).toBe(k);
    expect(h.quarantined).toEqual([1, 2]); // row 3 is NOT quarantined
    expect(h.withPrefix(h.statuses, "🔁")).toHaveLength(2);
    const guard = h.alerts.filter((a) => a.includes("loop guard spent (2 ladder runs this hour)"));
    expect(guard).toHaveLength(1);
    await h.sup.shutdown();
  });

  test("recovery ladder: a sweep that overlaps a canary still out holds — no second probe, no recycle, no counter burn", async () => {
    let release: ((v: LadderVerdict) => void) | undefined;
    const h = makeLadderSup({
      verdict: () =>
        new Promise<LadderVerdict>((r) => {
          release = r;
        }),
    });
    await h.start();
    await h.breach();
    await h.breach();
    const k2 = h.kills();

    h.lane.clock += 80_000;
    const slow = h.sup.sweep(); // the canary goes out and stays out (probes take seconds)
    await new Promise((r) => setTimeout(r, 10));
    expect(h.probed).toEqual(["claude-opus-5"]);
    expect(h.sup.get(LADDER_KEY)?.ladder).toEqual({ owedAt: 1, step: "canary", inFlight: true });

    h.sup.markPong(LADDER_KEY);
    h.lane.clock += 80_000;
    await h.sup.sweep(); // setInterval does not wait for the slow sweep
    expect(h.probed).toHaveLength(1);
    expect(h.kills()).toBe(k2);
    expect(h.sup.get(LADDER_KEY)?.slaRecycles).toBe(3);

    release?.("ok");
    await slow;
    expect(h.quarantined).toEqual([1]);
    expect(h.kills() - k2).toBe(1);
    await h.sup.shutdown();
  });

  test("recovery ladder: canary ok but the lane DID write an answer after the row → egress fault: give up, never quarantine a good row", async () => {
    const h = makeLadderSup({
      verdict: () => {
        h.lane.textMs = h.lane.clock; // prose after the owed row, never sent via reply
        return "ok";
      },
    });
    await h.start();
    await h.breach();
    await h.breach();
    const k2 = h.kills();
    await h.breach();
    expect(h.quarantined).toEqual([]);
    expect(h.kills()).toBe(k2);
    expect(h.alerts).toHaveLength(1);
    expect(h.alerts[0]).toContain("egress fault, not the row");
    await h.sup.shutdown();
  });

  test("recovery ladder: the row is answered while the canary runs → stand down, no verdict acted on", async () => {
    const h = makeLadderSup({
      verdict: () => {
        h.lane.owed = null; // the fresh session finally replied mid-probe
        return "ok";
      },
    });
    await h.start();
    await h.breach();
    await h.breach();
    const k2 = h.kills();
    await h.breach();
    expect(h.probed).toEqual(["claude-opus-5"]);
    expect(h.quarantined).toEqual([]);
    expect(h.kills()).toBe(k2);
    expect(h.alerts).toEqual([]);
    expect(h.withPrefix(h.statuses, "🧯")).toHaveLength(0);
    expect(h.sup.get(LADDER_KEY)?.ladder).toBeUndefined();
    await h.sup.shutdown();
  });

  test("recovery ladder: explicit providers never run the legacy laneApi canary", async () => {
    const h = makeLadderSup({
      extra: {
        laneProviders: {
          kimi: {
            baseUrl: "https://kimi.test",
            keychainService: "svc-kimi",
            models: { "k3.1-pro": "kimi-k3.1-pro" },
          },
        },
        laneOverrides: () => ({ model: "kimi:k3.1-pro" }),
        readKeychainSecret: () => "fake-kimi-token",
      },
    });
    await h.start();
    await h.breach();
    await h.breach();
    const k2 = h.kills();
    await h.breach();
    expect(h.probed).toEqual([]);
    expect(h.quarantined).toEqual([]);
    expect(h.kills()).toBe(k2);
    expect(h.sup.get(LADDER_KEY)?.launchProvider).toBe("kimi");
    expect(h.alerts.join("\n")).toContain("explicit provider");
    await h.sup.shutdown();
  });

  test("recovery ladder: a provider change invalidates an in-flight canary verdict", async () => {
    let release: ((v: LadderVerdict) => void) | undefined;
    const h = makeLadderSup({
      verdict: () =>
        new Promise<LadderVerdict>((resolve) => {
          release = resolve;
        }),
    });
    await h.start();
    await h.breach();
    await h.breach();
    const k2 = h.kills();
    h.lane.clock += 80_000;
    const slow = h.sup.sweep();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.probed).toEqual(["claude-opus-5"]);
    h.sup.get(LADDER_KEY)!.launchProvider = "kimi";
    release?.("ok");
    await slow;
    expect(h.quarantined).toEqual([]);
    expect(h.kills()).toBe(k2);
    expect(h.alerts).toEqual([]);
    expect(h.sup.get(LADDER_KEY)?.ladder).toBeUndefined();
    await h.sup.shutdown();
  });

  test("recovery ladder: a failed provider switch invalidates an in-flight canary", async () => {
    let release: ((v: LadderVerdict) => void) | undefined;
    let model = "claude-opus-5";
    const h = makeLadderSup({
      verdict: () =>
        new Promise<LadderVerdict>((resolve) => {
          release = resolve;
        }),
      extra: {
        laneProviders: {
          kimi: {
            baseUrl: "https://kimi.test",
            keychainService: "svc-kimi",
            models: { "k3.1-pro": "kimi-k3.1-pro" },
          },
        },
        laneOverrides: () => ({ model }),
        readKeychainSecret: (service) => (service === "svc-cp" ? "fake-cp-token" : null),
      },
    });
    await h.start();
    await h.breach();
    await h.breach();
    h.lane.clock += 80_000;
    const slow = h.sup.sweep();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.probed).toEqual(["claude-opus-5"]);

    model = "kimi:k3.1-pro";
    await h.sup.recycleSession(LADDER_KEY, "test provider switch", true);
    const killsAfterFailedSwitch = h.kills();
    release?.("ok");
    await slow;

    expect(h.quarantined).toEqual([]);
    expect(h.kills()).toBe(killsAfterFailedSwitch);
    expect(h.withPrefix(h.statuses, "🧯")).toHaveLength(0);
    expect(h.sup.get(LADDER_KEY)?.ladder).toBeUndefined();
    await h.sup.shutdown();
  });

  test("composerText: extracts the input-box content between the last rule pair (stuck submit detector)", () => {
    const stuck = [
      "  some scrollback",
      "✻ Brewed for 51s",
      "────────────────────────────────────────",
      "❯ 就此打住，Xero 用真機",
      "────────────────────────────────────────",
      "  ⏵⏵ bypass permissions on (shift+tab to cycle)",
    ].join("\n");
    expect(composerText(stuck)).toBe("就此打住，Xero 用真機");
    const empty = stuck.replace("❯ 就此打住，Xero 用真機", "❯ ");
    expect(composerText(empty)).toBe("");
    // A SUBMITTED echo in scrollback must not read as stuck (composer itself empty).
    const echoed = [
      "❯ 就此打住，Xero 用真機",
      "⏺ working on it",
      "──────────────",
      "❯ ",
      "──────────────",
    ].join("\n");
    expect(composerText(echoed)).toBe("");
    expect(composerText("no rules here")).toBeNull();
  });

  test("relay verify-after-submit: a stuck composer is cleared + retried once; success clears relayPending (2026-07-18 swallow bug)", async () => {
    const stuckPane = [
      "────────────────────────────────────────",
      "❯ my answer text here",
      "────────────────────────────────────────",
      "  ⏵⏵ bypass permissions",
    ].join("\n");
    const cleanPane = stuckPane.replace("❯ my answer text here", "❯ ");
    let captures = 0;
    const { sup, calls } = makeSup({
      capturePaneText: () => (++captures === 1 ? stuckPane : cleanPane), // 1st verify: stuck; retry verify: clean
    });
    await sup.ensureSession("workspace:vf", "/tmp/p");
    sup.markPong("workspace:vf");
    const e = sup.get("workspace:vf")!;
    e.relayPending = { since: 1, promptTail: "Q?" };
    expect(sup.tryRelayInbound("workspace:vf", "my answer text here", 2)).toBe(true);
    const sk = calls.filter((c) => c.args[0] === "send-keys").map((c) => c.args.join(" "));
    expect(sk.some((a) => a.includes("C-u"))).toBe(true); // cleared the stuck composer
    expect(sk.filter((a) => a.includes("my answer text here")).length).toBe(2); // typed twice (retry)
    expect(sup.get("workspace:vf")?.relayPending).toBeUndefined();
    await sup.shutdown();
  });

  test("relay verify-after-submit: still stuck after the retry → clear relayPending + return false (fallback to frame delivery, row NOT closed)", async () => {
    const stuckPane = [
      "────────────────────────────────────────",
      "❯ my answer text here",
      "────────────────────────────────────────",
    ].join("\n");
    const { sup, calls } = makeSup({
      capturePaneText: () => stuckPane, // stuck forever (Enter dead in this pane)
    });
    await sup.ensureSession("workspace:vg", "/tmp/p");
    sup.markPong("workspace:vg");
    const e = sup.get("workspace:vg")!;
    e.relayPending = { since: 1, promptTail: "Q?" };
    expect(sup.tryRelayInbound("workspace:vg", "my answer text here", 2)).toBe(false);
    // UNLIKE #75 (send failed → keep armed), a dead-submit pane clears the relay so
    // ipc falls back to a normal inbound frame instead of re-typing forever.
    expect(sup.get("workspace:vg")?.relayPending).toBeUndefined();
    const cu = calls.filter((c) => c.args[0] === "send-keys" && c.args.join(" ").includes("C-u")).length;
    expect(cu).toBeGreaterThanOrEqual(2); // cleared before retry + final cleanup
    await sup.shutdown();
  });

  test("nudge boot-grace: a freshly (re)spawned lane is not nudged until the grace passes (replay markers already carry it)", async () => {
    let clock = 9_000_000;
    const owed = 8_000_000; // old row carried across the respawn
    const sent: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      nudgeBootGraceMs: 180_000,
      nudgeCooldownMs: 1,
      transcriptMtimeMs: () => 8_030_000, // advanced after owedAt, then idle → nudge-eligible
      transcriptAssistantTextMs: () => 8_030_000, // ...and what it wrote was PROSE
      oldestUnansweredAt: () => owed,
      capturePaneText: () => "",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:bg", "/tmp/p"); // bootAt = 9_000_000
    sup.markPong("workspace:bg");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:bg");
    await sup.sweep(); // within grace → hold, no nudge
    expect(sent).toHaveLength(0);
    clock += 80_000;
    sup.markPong("workspace:bg");
    await sup.sweep(); // 160s — still within grace
    expect(sent).toHaveLength(0);
    clock += 80_000;
    sup.markPong("workspace:bg");
    await sup.sweep(); // 240s — grace passed → nudge
    expect(sent.length).toBeGreaterThan(0);
    await sup.shutdown();
  });

  test("visibility: active-work status uses a lane-wide 120s cadence, not one post per follow-up", async () => {
    // Real token growth holds recovery, while metadata notices remain bounded
    // per lane even when the oldest owed row changes.
    let clock = 9_000_000;
    let owed = 9_000_000;
    const statuses: string[] = [];
    // Both elapsed time and token output move; only token growth proves work.
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 1, // ancient → txStale always > replySlaMs
      oldestUnansweredAt: () => owed,
      capturePaneText: () =>
        `✶ Cogitating… (${Math.round((clock - 9_000_000) / 1000)}s · ↓ ${4 + (clock - 9_000_000) / 1000}k tokens)`,
      onWorking: (_sk, text) => {
        if (text !== null) statuses.push(text);
      },
    });
    await sup.ensureSession("workspace:vis", "/tmp/p");
    sup.markPong("workspace:vis");
    await sup.sweep();
    // Three sweeps while busy → only one 120s update so far.
    clock += 80_000;
    sup.markPong("workspace:vis");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:vis");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:vis");
    await sup.sweep();
    expect(statuses.filter((t) => t.includes("reply pending")).length).toBe(1);
    // A NEW owed row does not restart the cadence or cause an immediate post.
    owed = clock + 5_000;
    clock += 80_000;
    sup.markPong("workspace:vis");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:vis");
    await sup.sweep();
    expect(statuses.filter((t) => t.includes("reply pending")).length).toBe(2); // The message owner deduplicates successful deliveries.
    await sup.shutdown();
  });

  test("tearing a lane down kills the pane's process TREE, not just the tmux session (2026-08-24 orphan-lane leak)", async () => {
    // Live on the iMac: after `tmux kill-session` the pane's `claude` was still
    // running — it survives the SIGHUP tmux sends, gets reparented to the tmux
    // server, keeps its OLD token and re-hello's every 10s ("hello token
    // mismatch", 4372 log lines in a day). Worse, the respawned lane --resume's
    // the SAME transcript, so two claudes bill the same conversation — exactly
    // what reconcileOnBoot's own comment says it exists to prevent. Measured
    // right after two kill-sessions: `list-panes -a` = 1, `pgrep claude` = 3.
    const killed: number[] = [];
    const { sup, calls } = makeSup({
      panePids: [4242],
      killPid: (pid: number) => {
        killed.push(pid);
      },
    });
    await sup.ensureSession("workspace:orphan", "/tmp/p");
    await sup.recycleSession("workspace:orphan", "test", true);
    // The pids must be read BEFORE the session dies — afterwards tmux can no
    // longer say what was inside it.
    const iList = calls.findIndex((c) => c.args[0] === "list-panes");
    const iKill = calls.findIndex((c) => c.args[0] === "kill-session");
    expect(iList).toBeGreaterThanOrEqual(0);
    expect(iKill).toBeGreaterThanOrEqual(0);
    expect(iList).toBeLessThan(iKill);
    // Negative pid = the pane's process GROUP. tmux setsid()s each pane, so
    // pane_pid is the group leader (verified: pane_pid 95231 -> PGID 95231),
    // which takes out claude and its MCP servers. Its Bash-tool commands run in
    // groups of their own — see the next test.
    expect(killed).toContain(-4242);
    await sup.shutdown();
  });

  test("tearing a lane down also kills the commands its claude spawned (2026-09-24 mini swap thrash)", async () => {
    // Live on the mini: every Bash-tool command runs in a zsh that setpgid()s
    // itself, so killpg(pane) never reaches it. A recycled lane left its
    // `ugrep -r` behind, reparented to launchd, and the orphans grew to 12 GB
    // each within minutes — twice in one evening. The pane tree is read BEFORE
    // kill-session (afterwards the pids are reparented and the tree is gone).
    const rows: ProcRow[] = [
      { pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
      { pid: 4242, ppid: 1, pgid: 4242, command: "claude --resume x" },
      { pid: 4243, ppid: 4242, pgid: 4242, command: "bun run server.ts" },
      { pid: 5000, ppid: 4242, pgid: 5000, command: snapshotShell("ugrep -r foo .") },
      { pid: 5001, ppid: 5000, pgid: 5000, command: "ugrep -r foo ." },
      { pid: 6000, ppid: 5000, pgid: 6000, command: "sleep 999" },
      { pid: 7000, ppid: 1, pgid: 7000, command: "/usr/sbin/sshd" },
    ];
    const killed: number[] = [];
    const psAt: number[] = [];
    let calls: SpawnCall[] = [];
    const made = makeSup({
      panePids: [4242],
      killPid: (pid: number) => {
        killed.push(pid);
      },
      listProcesses: () => {
        psAt.push(calls.length);
        return rows;
      },
    });
    calls = made.calls;
    const { sup } = made;
    await sup.ensureSession("workspace:tree", "/tmp/p");
    const before = calls.length;
    const k0 = killed.length;
    await sup.recycleSession("workspace:tree", "test", true);
    const iKill = calls.findIndex((c, i) => i >= before && c.args[0] === "kill-session");
    expect(iKill).toBeGreaterThanOrEqual(0);
    expect(psAt[0]).toBeGreaterThanOrEqual(before);
    expect(psAt[0]).toBeLessThanOrEqual(iKill);
    // Pane group + pane first (as before), then each group lying wholly inside
    // the tree (5000, 6000 — not 4242, which the tree shares with the pane), then
    // every pid in it.
    expect(killed.slice(k0)).toEqual([-4242, 4242, -5000, -6000, 4243, 5000, 5001, 6000]);
    for (const pid of [7000, -7000, 1, -1, 0, process.pid, -process.pid]) {
      expect(killed).not.toContain(pid);
    }
    await sup.shutdown();
  });

  test("a failing ps still kills the session and the pane group", async () => {
    const killed: number[] = [];
    const { sup, calls } = makeSup({
      panePids: [4242],
      killPid: (pid: number) => {
        killed.push(pid);
      },
      listProcesses: () => {
        throw new Error("ps: spawn EAGAIN");
      },
    });
    await sup.ensureSession("workspace:nops", "/tmp/p");
    const before = calls.length;
    await sup.recycleSession("workspace:nops", "test", true);
    expect(calls.slice(before).some((c) => c.args[0] === "kill-session")).toBe(true);
    expect(killed).toContain(-4242);
    expect(killed).toContain(4242);
    await sup.shutdown();
  });

  // Memory guard: a supervisor with the guard on (2 GiB), a fake clock, and
  // recorders for kills, alerts and how often ps / top were read.
  function makeGuardSup(
    rows: ProcRow[],
    mem: Array<[number, number]>,
    extra?: Parameters<typeof makeSup>[0]
  ) {
    let clock = 9_000_000;
    const killed: number[] = [];
    const alerts: Array<[string, string]> = [];
    const counts = { ps: 0, mem: 0 };
    const made = makeSup({
      now: () => clock,
      memGuardBytes: 2 * 1024 ** 3,
      onAlert: (key: string, msg: string) => {
        alerts.push([key, msg]);
      },
      killPid: (pid: number) => {
        killed.push(pid);
      },
      listProcesses: () => {
        counts.ps++;
        return rows;
      },
      readProcessMemory: () => {
        counts.mem++;
        return new Map(mem);
      },
      ...extra,
    });
    const tick = (ms: number) => {
      clock += ms;
    };
    return { ...made, killed, alerts, counts, tick };
  }

  test("memory guard: kills a command tree over the limit and alerts without its command line", async () => {
    const rows: ProcRow[] = [
      { pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
      { pid: 5000, ppid: 1, pgid: 5000, command: snapshotShell("API_KEY=FAKE-KEY-123 grep -r needle .") },
      { pid: 5001, ppid: 5000, pgid: 5000, command: "ugrep -r needle ." },
    ];
    const { sup, killed, alerts, tick } = makeGuardSup(rows, [
      [5000, 4 * 1024 ** 2],
      [5001, 3 * 1024 ** 3],
    ]);
    tick(60_000);
    await sup.sweep();
    // Root first (stops it forking more), then its group, then every pid.
    expect(killed).toEqual([5000, -5000, 5000, 5001]);
    expect(alerts).toHaveLength(1);
    const [owner, msg] = alerts[0];
    expect(owner).toBe("(orphan)");
    for (const s of ["3.0 GB", "2.0 GB", "root pid 5000", "2 個 process", "zsh, ugrep"]) {
      expect(msg).toContain(s);
    }
    // Only argv0 basenames reach the DM — a command line can carry a secret.
    expect(msg).not.toContain("FAKE-KEY-123");
    expect(msg).not.toContain("needle");
    await sup.shutdown();
  });

  test("memory guard: a tree under the limit is left alone", async () => {
    const rows: ProcRow[] = [
      { pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
      { pid: 5000, ppid: 1, pgid: 5000, command: snapshotShell("ugrep -r needle .") },
      { pid: 5001, ppid: 5000, pgid: 5000, command: "ugrep -r needle ." },
    ];
    const { sup, killed, alerts, counts, tick } = makeGuardSup(rows, [[5001, 1024 ** 3]]);
    tick(60_000);
    await sup.sweep();
    expect(counts.mem).toBe(1);
    expect(killed).toEqual([]);
    expect(alerts).toEqual([]);
    await sup.shutdown();
  });

  test("memory guard: without a Bash-tool shell it never reads memory", async () => {
    // claude and its MCP servers are not command trees — the guard only looks
    // below a shell-snapshot zsh.
    const rows: ProcRow[] = [
      { pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
      { pid: 4242, ppid: 1, pgid: 4242, command: "claude --resume x" },
      { pid: 4243, ppid: 4242, pgid: 4242, command: "bun run server.ts" },
    ];
    const { sup, killed, counts, tick } = makeGuardSup(rows, [[4243, 10 * 1024 ** 3]]);
    tick(60_000);
    await sup.sweep();
    expect(counts.ps).toBe(1);
    expect(counts.mem).toBe(0);
    expect(killed).toEqual([]);
    await sup.shutdown();
  });

  test("memory guard: runs at most once a minute", async () => {
    const { sup, counts, tick } = makeGuardSup([], []);
    await sup.sweep();
    expect(counts.ps).toBe(0);
    tick(60_000);
    await sup.sweep();
    expect(counts.ps).toBe(1);
    tick(30_000);
    await sup.sweep();
    expect(counts.ps).toBe(1);
    tick(30_000);
    await sup.sweep();
    expect(counts.ps).toBe(2);
    await sup.shutdown();
  });

  test("memory guard: off unless memGuardBytes is set", async () => {
    let clock = 9_000_000;
    let ps = 0;
    const { sup } = makeSup({
      now: () => clock,
      listProcesses: () => {
        ps++;
        return [];
      },
    });
    clock += 120_000;
    await sup.sweep();
    expect(ps).toBe(0);
    await sup.shutdown();
  });

  test("memory guard: stops at a nested claude — its own commands are a tree of their own", async () => {
    // A ralph loop: a Bash-tool shell running `claude -p` over and over. The
    // inner claude's commands are judged (and killed) on their own; the inner
    // claude itself, and the loop's group it shares, are never touched.
    const rows: ProcRow[] = [
      { pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
      { pid: 4242, ppid: 1, pgid: 4242, command: "claude --resume x" },
      { pid: 5000, ppid: 4242, pgid: 5000, command: snapshotShell("while true; do claude -p work; done") },
      { pid: 5001, ppid: 5000, pgid: 5000, command: "jq . big.json" },
      { pid: 5100, ppid: 5000, pgid: 5000, command: "claude -p work" },
      { pid: 5200, ppid: 5100, pgid: 5200, command: snapshotShell("ugrep -r x .") },
      { pid: 5201, ppid: 5200, pgid: 5200, command: "ugrep -r x ." },
    ];
    expect(claudeCommandTreeRoots(rows)).toEqual([5000, 5200]);
    expect(descendantPids(rows, [5000], { stopAtAgents: true })).toEqual([5000, 5001]);
    const { sup, killed, alerts, tick } = makeGuardSup(rows, [
      [5001, 3 * 1024 ** 3],
      [5100, 10 * 1024 ** 3],
      [5201, 3 * 1024 ** 3],
    ]);
    tick(60_000);
    await sup.sweep();
    // Group 5000 also holds the inner claude, so it is killed pid by pid.
    expect(killed).toEqual([5000, 5000, 5001, 5200, -5200, 5200, 5201]);
    for (const pid of [-5000, 5100, -5100, 4242, -4242]) {
      expect(killed).not.toContain(pid);
    }
    expect(alerts.map(([key]) => key)).toEqual(["(non-hermes claude)", "(non-hermes claude)"]);
    for (const s of ["root pid 5000", "2 個 process", "zsh, jq"]) {
      expect(alerts[0][1]).toContain(s);
    }
    await sup.shutdown();
  });

  test("memory guard: never kills the tree hermes itself runs in", async () => {
    // hermes started from a claude's Bash tool (a dev run) sits under a
    // shell-snapshot zsh too; that tree is skipped whatever it weighs.
    const rows: ProcRow[] = [
      { pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
      { pid: 4242, ppid: 1, pgid: 4242, command: "claude --resume x" },
      { pid: 5000, ppid: 4242, pgid: 5000, command: snapshotShell("bun run src/index.ts start") },
      { pid: process.pid, ppid: 5000, pgid: 5000, command: "bun run src/index.ts start" },
    ];
    const { sup, killed, alerts, counts, tick } = makeGuardSup(rows, [[process.pid, 10 * 1024 ** 3]]);
    tick(60_000);
    await sup.sweep();
    expect(counts.mem).toBe(0);
    expect(killed).toEqual([]);
    expect(alerts).toEqual([]);
    await sup.shutdown();
  });

  test("memory guard: names the hermes lane whose claude spawned the tree", async () => {
    const rows: ProcRow[] = [
      { pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
      { pid: 4242, ppid: 1, pgid: 4242, command: "claude --resume x" },
      { pid: 5000, ppid: 4242, pgid: 5000, command: snapshotShell("ugrep -r x .") },
      { pid: 5001, ppid: 5000, pgid: 5000, command: "ugrep -r x ." },
    ];
    const { sup, killed, alerts, tick } = makeGuardSup(rows, [[5001, 3 * 1024 ** 3]], { panePids: [4242] });
    await sup.ensureSession("workspace:hog", "/tmp/p");
    tick(60_000);
    sup.markPong("workspace:hog");
    await sup.sweep();
    expect(alerts.map(([key]) => key)).toEqual(["workspace:hog"]);
    // The lane's claude (the pane) is not part of the tree and survives.
    expect(killed).toEqual([5000, -5000, 5000, 5001]);
    await sup.shutdown();
  });

  test("reply-SLA: a FROZEN spinner recycles instead of deferring forever (2026-08-24 iMac lane stuck 6h)", async () => {
    // The #76 busy-defer trusted any non-null status line — including one that
    // had STOPPED moving. The iMac logged the byte-identical "✦ Germinating…
    // (4m 11s · ↓ 5.9k tokens · thought for 2s)" every sweep for six hours while
    // the lane sat on a dead Bash call, so it "deferred recycle" forever and the
    // channel saw ⏳ with nothing behind it. A static token count supplies no
    // activity even on first observation; elapsed rendering is not evidence.
    let clock = 9_000_000;
    const owed = 9_000_000;
    const frozen = "✦ Germinating… (4m 11s · ↓ 5.9k tokens · thought for 2s)";
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      slaMaxRecycles: 5,
      transcriptMtimeMs: () => 1, // ancient → txStale always > replySlaMs
      oldestUnansweredAt: () => owed,
      capturePaneText: () => frozen, // never changes: the wedge
    });
    await sup.ensureSession("workspace:frozen", "/tmp/p");
    clock += 50_000;
    sup.markPong("workspace:frozen");
    await sup.sweep(); // first sighting is a baseline, not new output
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(0);
    clock += 30_000;
    sup.markPong("workspace:frozen");
    await sup.sweep(); // 80s idle > explicitly tuned 60s allowance
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(1);
    await sup.shutdown();
  });

  test("reply-SLA: increasing native tokens protect a working lane (#76)", async () => {
    // The counterpart to the stalled-spinner tests: genuine token output, not
    // changing elapsed text, must keep a long-running lane alive.
    let clock = 9_000_000;
    const owed = 9_000_000;
    let secs = 61;
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 1,
      oldestUnansweredAt: () => owed,
      capturePaneText: () => `✦ Cogitating… (${(secs += 80)}s · ↓ ${secs} tokens)`,
    });
    await sup.ensureSession("workspace:busy", "/tmp/p");
    sup.markPong("workspace:busy");
    await sup.sweep(); // baseline the native counter before the tuned idle allowance
    for (let i = 0; i < 6; i++) {
      clock += 80_000;
      sup.markPong("workspace:busy");
      await sup.sweep();
    }
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(0);
    await sup.shutdown();
  });

  test("visibility: each nudge fire posts a 💬 status (bounded by the nudge budget)", async () => {
    let clock = 9_000_000;
    const owed = 9_000_000;
    const statuses: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      nudgeCooldownMs: 120_000,
      nudgeMaxCount: 2,
      transcriptMtimeMs: () => 9_030_000, // advanced after owedAt → nudge path
      transcriptAssistantTextMs: () => 9_030_000, // ...with actual assistant text
      oldestUnansweredAt: () => owed,
      capturePaneText: () => "", // idle pane
      sendKeys: () => {},
      onStatus: (_sk, text) => {
        statuses.push(text);
      },
    });
    await sup.ensureSession("workspace:vn", "/tmp/p");
    sup.markPong("workspace:vn");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:vn");
    await sup.sweep(); // owed 80s but txStale 50s → no trip yet
    clock += 80_000;
    sup.markPong("workspace:vn");
    await sup.sweep(); // trip → nudge #1
    clock += 80_000;
    sup.markPong("workspace:vn");
    await sup.sweep(); // cooldown → no new
    expect(statuses.filter((t) => t.includes("💬")).length).toBe(1);
    clock += 80_000;
    sup.markPong("workspace:vn");
    await sup.sweep(); // past cooldown → nudge #2
    expect(statuses.filter((t) => t.includes("💬")).length).toBe(2);
    await sup.shutdown();
  });

  test("active task recovery requests execution rather than resending an unfinished answer", async () => {
    let clock = 9_000_000;
    const sent: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      transcriptMtimeMs: () => 9_030_000,
      transcriptAssistantTextMs: () => 9_030_000,
      oldestUnansweredAt: () => 9_000_000,
      owedSeq: () => 7,
      taskRecoveryContext: (_sk, seq) =>
        seq === 7
          ? {
              taskId: "task",
              revision: 1,
              status: "active",
              nextStep: "run the approved check",
              continuationCount: 1,
            }
          : undefined,
      capturePaneText: () => "",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    try {
      await sup.ensureSession("workspace:task", "/tmp/p");
      sup.markPong("workspace:task");
      await sup.sweep();
      clock += 80_000;
      sup.markPong("workspace:task");
      await sup.sweep();
      clock += 80_000;
      sup.markPong("workspace:task");
      await sup.sweep();
      expect(sent).toHaveLength(1);
      expect(sent[0]).toContain("繼續執行");
      expect(sent[0]).toContain("run the approved check");
      expect(sent[0]).not.toContain("send 返");
    } finally {
      await sup.shutdown();
    }
  });

  test("reply-egress nudge: answered-but-no-egress → typed nudge (not recycle), cooldown holds, budget exhausted → recycle", async () => {
    // Spec 2026-07-18: claude produced a complete answer (transcript advanced AFTER
    // the owed message) but forgot the reply tool → the row stays owed. Recycling
    // loses the answer (the 567-min OpenViking loop); nudge the healthy lane instead.
    let clock = 9_000_000;
    const owed = 9_000_000; // the message arrives at baseline
    const txMtime = 9_030_000; // claude wrote its (undelivered) answer 30s later
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      nudgeCooldownMs: 120_000,
      nudgeMaxCount: 2,
      transcriptMtimeMs: () => txMtime,
      transcriptAssistantTextMs: () => txMtime, // and it was PROSE, not a bookkeeping row
      oldestUnansweredAt: () => owed,
      owedChatId: () => "chan-42",
      capturePaneText: () => "", // idle pane: no selector, no busy status
      sendKeys: (_n, keys, o) => {
        sent.push({ keys, enter: o.enter });
      },
    });
    await sup.ensureSession("workspace:ng", "/tmp/p");
    sup.markPong("workspace:ng");
    await sup.sweep(); // baseline
    const kills = () => calls.filter((c) => c.args[0] === "kill-session").length;
    const killsBefore = kills();

    // Trip point: owed 160s + transcript stale 130s (both > replySlaMs) BUT the
    // transcript advanced after owedAt → nudge #1, NO recycle.
    clock += 80_000;
    sup.markPong("workspace:ng");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:ng");
    await sup.sweep();
    expect(sent).toHaveLength(1);
    expect(sent[0].enter).toBe(true);
    expect(sent[0].keys).toContain("reply tool");
    expect(sent[0].keys).toContain("chan-42");
    expect(kills()).toBe(killsBefore);

    // Within the 120s cooldown → no second nudge, still no recycle.
    clock += 80_000;
    sup.markPong("workspace:ng");
    await sup.sweep();
    expect(sent).toHaveLength(1);
    expect(kills()).toBe(killsBefore);

    // Past the cooldown, row still owed → nudge #2 (budget = 2).
    clock += 80_000;
    sup.markPong("workspace:ng");
    await sup.sweep();
    expect(sent).toHaveLength(2);
    expect(kills()).toBe(killsBefore);

    // Budget exhausted, still owed → the existing SLA recycle path takes over.
    clock += 80_000;
    sup.markPong("workspace:ng");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:ng");
    await sup.sweep();
    expect(sent).toHaveLength(2); // no more nudges
    expect(kills()).toBeGreaterThan(killsBefore); // recycled
    await sup.shutdown();
  });

  test("reply-egress nudge: the answer DID go out (message_log) → nudge to close the seq, never to resend", async () => {
    // 2026-09-08, air. owedAt ~10:58:32, the lane really did post a 629-char
    // outbound at 11:30:43 (message_log dir=out), and the broker still nudged at
    // 11:41:00 with "your answer never went out — resend it now". The lane obeyed
    // at 11:41:15 with a byte-identical repost and the user read it twice. The
    // predicate only asked "did it write prose after owedAt", which is true of
    // BOTH illnesses; the missing question was whether any egress happened.
    let clock = 9_000_000;
    const owed = 9_000_000;
    const txMtime = 9_030_000;
    const sent: string[] = [];
    const status: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      nudgeCooldownMs: 120_000,
      nudgeMaxCount: 2,
      transcriptMtimeMs: () => txMtime,
      transcriptAssistantTextMs: () => txMtime,
      oldestUnansweredAt: () => owed,
      owedChatId: () => "chan-42",
      // The durable proof the nudge was missing: an outbound AFTER owedAt.
      lastOutboundAt: () => owed + 20_000,
      capturePaneText: () => "",
      onStatus: (_sk, text) => {
        status.push(text);
      },
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:ne", "/tmp/p");
    sup.markPong("workspace:ne");
    await sup.sweep();
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;

    clock += 80_000;
    sup.markPong("workspace:ne");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:ne");
    await sup.sweep();

    // Still nudged (the row IS open and something has to close it) but with the
    // other instruction — and above all NOT an order to send the answer again.
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("completed_seqs");
    expect(sent[0]).toContain("chan-42");
    expect(sent[0]).not.toContain("send");
    // No resend notice: the user already HAS the answer. The owed-row metadata
    // cadence is independent, but must never claim the answer failed to send.
    expect(status.filter((s) => !s.includes("reply pending"))).toHaveLength(0);
    // ...and it still holds the recycle, exactly like the resend branch.
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);
    await sup.shutdown();
  });

  test("reply-egress nudge: an outbound from BEFORE the owed row is not egress → the resend nudge survives", async () => {
    // The lifebuoy. 3 of the 5 nudges in that same window rescued an answer that
    // genuinely never went out, so "this lane has posted in this chat at some
    // point" must NOT disarm the nudge — only an outbound AFTER owedAt does.
    let clock = 9_000_000;
    const owed = 9_000_000;
    const sent: string[] = [];
    const status: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      nudgeCooldownMs: 120_000,
      nudgeMaxCount: 2,
      transcriptMtimeMs: () => 9_030_000,
      transcriptAssistantTextMs: () => 9_030_000,
      oldestUnansweredAt: () => owed,
      owedChatId: () => "chan-42",
      lastOutboundAt: () => owed - 1, // the previous turn's answer, not this one's
      capturePaneText: () => "",
      onStatus: (_sk, text) => {
        status.push(text);
      },
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:nl", "/tmp/p");
    sup.markPong("workspace:nl");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:nl");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:nl");
    await sup.sweep();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("send");
    expect(status.filter((s) => !s.includes("reply pending"))).toHaveLength(1);
    await sup.shutdown();
  });

  test("reply-egress nudge: transcript never advanced past the owed message → no nudge, straight to recycle", async () => {
    // The lane never worked on the message (delivery-side problem) — nudging an
    // untouched lane is noise; the existing recycle path is correct.
    let clock = 9_000_000;
    const sent: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 1, // ancient — never touched since long before the row
      oldestUnansweredAt: () => 9_000_000,
      capturePaneText: () => "",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:nn", "/tmp/p");
    sup.markPong("workspace:nn");
    await sup.sweep();
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    clock += 80_000;
    sup.markPong("workspace:nn");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:nn");
    await sup.sweep();
    expect(sent).toHaveLength(0); // never nudged
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  test("reply-egress nudge: the transcript advanced but claude wrote no PROSE (autocompact) → no nudge", async () => {
    // 2026-08-14. "answered?" used to be the transcript's FILE MTIME, which any
    // write forges. An autocompact appends `isCompactSummary` rows and bookkeeping
    // rows by the dozen while producing nothing a user could read — measured on one
    // real 2.6 MB lane transcript: 11 compact-summary + 162 bookkeeping rows against
    // 22 main-chain assistant-text rows. The lane was then told to "resend the answer
    // you already wrote" (there was none) and recycled once the budget ran out.
    let clock = 9_000_000;
    const sent: string[] = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 9_030_000, // file written 30s after the row arrived...
      transcriptAssistantTextMs: () => null, // ...but not one line of assistant text
      oldestUnansweredAt: () => 9_000_000,
      capturePaneText: () => "", // idle pane: neither busy nor thrashing
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:nx", "/tmp/p");
    sup.markPong("workspace:nx");
    await sup.sweep();
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    clock += 80_000;
    sup.markPong("workspace:nx");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:nx");
    await sup.sweep();
    expect(sent).toHaveLength(0); // never nudged to resend an answer nobody wrote
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(killsBefore);
    await sup.shutdown();
  });

  test("reply-egress nudge: the only assistant prose predates the owed row → no nudge", async () => {
    // The lane answered the PREVIOUS message and then went quiet on this one. Prose
    // exists in the transcript, but none of it postdates the row that is owed.
    let clock = 9_000_000;
    const sent: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 9_030_000,
      transcriptAssistantTextMs: () => 8_900_000, // prose, but from before owedAt
      oldestUnansweredAt: () => 9_000_000,
      capturePaneText: () => "",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:np", "/tmp/p");
    sup.markPong("workspace:np");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:np");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:np");
    await sup.sweep();
    expect(sent).toHaveLength(0);
    await sup.shutdown();
  });

  test("post-final working indicator: sustained busy with no owed row → ⏳ posts once, edits only on text change", async () => {
    // Spec 2026-07-19: the lane replied final (no owed row) and kept working —
    // from the channel that phase was invisible ("係唔係做緊野?"). The sweep posts
    // ONE edit-in-place ⏳ via onWorking once the work sustains past the grace.
    let clock = 9_000_000;
    let paneText = "✶ Cogitating… (12s)";
    const calls: Array<string | null> = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 1, // ancient — busy comes from the pane
      oldestUnansweredAt: () => null,
      capturePaneText: () => paneText,
      onWorking: (_sk, text) => {
        calls.push(text);
      },
    });
    await sup.ensureSession("workspace:wk", "/tmp/p");
    sup.markPong("workspace:wk");
    await sup.sweep(); // busy first seen — under the 45s grace, no post yet
    expect(calls).toHaveLength(0);
    clock += 80_000;
    sup.markPong("workspace:wk");
    await sup.sweep(); // sustained 80s ≥ grace → ⏳ posts
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("⏳");
    expect(calls[0]).toContain("✶ Cogitating");
    clock += 80_000;
    sup.markPong("workspace:wk");
    await sup.sweep(); // same pane text → NO duplicate emit (Telegram edit-identical 400s)
    expect(calls).toHaveLength(1);
    paneText = "✶ Reticulating… (1m 30s)";
    clock += 80_000;
    sup.markPong("workspace:wk");
    await sup.sweep(); // text changed → edit emitted
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("Reticulating");
    await sup.shutdown();
  });

  test("an open row uses pending status instead of post-final activity; SLA captures once per sweep", async () => {
    let clock = 9_000_000;
    let captures = 0;
    const calls: Array<string | null> = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 1,
      oldestUnansweredAt: () => 9_000_000, // an open row, still fresh vs the 300s SLA
      capturePaneText: () => {
        captures++;
        return "✶ Working… (9s)";
      },
      onWorking: (_sk, text) => {
        calls.push(text);
      },
    });
    await sup.ensureSession("workspace:wo", "/tmp/p");
    sup.markPong("workspace:wo");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:wo");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:wo");
    await sup.sweep();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("reply pending");
    expect(calls[0]).not.toContain("⏳");
    expect(captures).toBe(3); // only the actual-activity probe, not an extra feed capture
    await sup.shutdown();
  });

  test("post-final working indicator: a turn-end transcript tail alone never fires", async () => {
    // Every final reply leaves a fresh transcript mtime for a beat. The grace
    // (45s) outlives the mtime active-window (45s), so a lane that STOPPED after
    // its reply can never accrue enough sustained busy to post.
    let clock = 9_000_000;
    const calls: Array<string | null> = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 9_000_000, // the reply's own write, then nothing
      oldestUnansweredAt: () => null,
      capturePaneText: () => "", // idle pane (turn ended)
      onWorking: (_sk, text) => {
        calls.push(text);
      },
    });
    await sup.ensureSession("workspace:wt", "/tmp/p");
    sup.markPong("workspace:wt");
    await sup.sweep(); // mtime fresh (age 0) → burst opens, under grace
    clock += 80_000;
    sup.markPong("workspace:wt");
    await sup.sweep(); // mtime stale (80s ≥ 45s), pane idle → silent reset
    clock += 80_000;
    sup.markPong("workspace:wt");
    await sup.sweep();
    expect(calls).toHaveLength(0);
    await sup.shutdown();
  });

  test("post-final working indicator: quiet clears it (null) and the min-gap bounds the next burst's post", async () => {
    let clock = 9_000_000;
    let paneText = "✶ Cogitating… (12s)";
    const calls: Array<string | null> = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      workingMinGapMs: 300_000,
      transcriptMtimeMs: () => 1,
      oldestUnansweredAt: () => null,
      capturePaneText: () => paneText,
      onWorking: (_sk, text) => {
        calls.push(text);
      },
    });
    await sup.ensureSession("workspace:wq", "/tmp/p");
    sup.markPong("workspace:wq");
    await sup.sweep(); // burst opens
    clock += 80_000;
    sup.markPong("workspace:wq");
    await sup.sweep(); // ⏳ posts
    expect(calls).toHaveLength(1);
    paneText = ""; // work stops
    clock += 80_000;
    sup.markPong("workspace:wq");
    await sup.sweep(); // quiet countdown starts — no clear yet (0 < 60s)
    expect(calls).toHaveLength(1);
    clock += 80_000;
    sup.markPong("workspace:wq");
    await sup.sweep(); // quiet 80s ≥ 60s → cleared
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBeNull();
    const clearedAt = clock;
    paneText = "✶ Cogitating… (12s)"; // work resumes immediately
    clock += 80_000;
    sup.markPong("workspace:wq");
    await sup.sweep(); // new burst opens
    clock += 80_000;
    sup.markPong("workspace:wq");
    await sup.sweep(); // grace passed but min-gap (300s since clear) blocks the post
    expect(clock - clearedAt).toBeLessThan(300_000);
    expect(calls).toHaveLength(2);
    clock += 80_000;
    sup.markPong("workspace:wq");
    await sup.sweep(); // still inside the gap
    expect(calls).toHaveLength(2);
    clock += 80_000;
    sup.markPong("workspace:wq");
    await sup.sweep(); // gap elapsed → the new burst posts
    expect(clock - clearedAt).toBeGreaterThanOrEqual(300_000);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain("⏳");
    await sup.shutdown();
  });

  test("post-final working indicator: an inbound arriving mid-burst clears it once without stamping the min-gap", async () => {
    // The handoff to an open turn (typing takes over) is NOT a burst end: the
    // continue-after-final case — the feature's whole point — must not be
    // delayed by a min-gap stamped at handoff time.
    let clock = 9_000_000;
    let owed: number | null = null;
    const calls: Array<string | null> = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      workingMinGapMs: 600_000, // a handoff stamp would block the re-post for 10 min
      transcriptMtimeMs: () => 1,
      oldestUnansweredAt: () => owed,
      capturePaneText: () => "✶ Cogitating… (12s)",
      onWorking: (_sk, text) => {
        calls.push(text);
      },
    });
    await sup.ensureSession("workspace:wi", "/tmp/p");
    sup.markPong("workspace:wi");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:wi");
    await sup.sweep(); // ⏳ posts
    expect(calls).toHaveLength(1);
    owed = clock; // a new message arrives (fresh row — SLA quiet)
    clock += 80_000;
    sup.markPong("workspace:wi");
    await sup.sweep(); // handoff: cleared exactly once
    expect(calls).toHaveLength(2);
    expect(calls[1]).toBeNull();
    clock += 80_000;
    sup.markPong("workspace:wi");
    await sup.sweep(); // Pending activity now owns the same editable surface.
    expect(calls).toHaveLength(3);
    expect(calls[2]).toContain("reply pending");
    owed = null; // the lane replied final again and keeps working
    clock += 80_000;
    sup.markPong("workspace:wi");
    await sup.sweep(); // new burst opens
    clock += 80_000;
    sup.markPong("workspace:wi");
    await sup.sweep(); // grace passed → posts (no min-gap from the handoff)
    expect(calls).toHaveLength(5);
    expect(calls[3]).toBeNull();
    expect(calls[4]).toContain("⏳");
    await sup.shutdown();
  });

  test("post-final working indicator: transcript-only activity (unparseable pane) fires with the prefix-only text", async () => {
    let clock = 9_000_000;
    const calls: Array<string | null> = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => clock - 10_000, // always 10s old → active
      oldestUnansweredAt: () => null,
      capturePaneText: () => "", // pane shows nothing parseable
      onWorking: (_sk, text) => {
        calls.push(text);
      },
    });
    await sup.ensureSession("workspace:wm", "/tmp/p");
    sup.markPong("workspace:wm");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:wm");
    await sup.sweep();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("⏳");
    expect(calls[0]).not.toContain("\n"); // no pane status line to append
    clock += 80_000;
    sup.markPong("workspace:wm");
    await sup.sweep(); // unchanged text → no duplicate
    expect(calls).toHaveLength(1);
    await sup.shutdown();
  });

  test("post-final working indicator: a recycle mid-burst clears it", async () => {
    let clock = 9_000_000;
    const calls: Array<string | null> = [];
    const { sup, live } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      transcriptMtimeMs: () => 1,
      oldestUnansweredAt: () => null,
      capturePaneText: () => "✶ Cogitating… (12s)",
      onWorking: (_sk, text) => {
        calls.push(text);
      },
    });
    await sup.ensureSession("workspace:wr", "/tmp/p");
    sup.markPong("workspace:wr");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:wr");
    await sup.sweep(); // ⏳ posts
    expect(calls).toHaveLength(1);
    live.delete(sup.get("workspace:wr")!.tmuxName); // tmux dies under the burst
    clock += 80_000;
    sup.markPong("workspace:wr");
    await sup.sweep(); // recycle path → the stale ⏳ is cleared
    expect(calls[calls.length - 1]).toBeNull();
    expect(calls.filter((c) => c === null)).toHaveLength(1);
    await sup.shutdown();
  });

  test("post-final working indicator: not wired → the sweep never pays the pane capture", async () => {
    let clock = 9_000_000;
    let captures = 0;
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      staleLanePongMs: 90_000,
      replySlaMs: 0, // isolate the unwired working indicator from SLA activity sampling
      transcriptMtimeMs: () => 1,
      oldestUnansweredAt: () => null,
      capturePaneText: () => {
        captures++;
        return "✶ Working… (9s)";
      },
      // no onWorking wired
    });
    await sup.ensureSession("workspace:wn2", "/tmp/p");
    sup.markPong("workspace:wn2");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:wn2");
    await sup.sweep();
    expect(captures).toBe(0);
    await sup.shutdown();
  });

  test("laneApi: secrets never enter tmux argv or the shared server's inherited environment", async () => {
    const { sup, calls } = makeSup({
      laneApi: { baseUrl: "https://cp.test", keychainService: "svc-x" },
      readKeychainSecret: (svc) => (svc === "svc-x" ? "fake-api-token" : null),
    });
    await sup.ensureSession("workspace:la", "/tmp/p");
    const ns = calls.find((c) => c.args[0] === "new-session");
    expect(ns).toBeDefined();
    const joined = (ns?.args ?? []).join(" ");
    expect(joined.includes("fake-api-token")).toBe(false);
    expect(joined.includes(sup.get("workspace:la")!.token)).toBe(false);
    for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "HERMES_TOKEN"]) {
      expect(Object.hasOwn(ns?.env ?? {}, name)).toBe(false);
    }
    expect(joined).toContain("lane-env.sh");
    await sup.shutdown();
  });

  test("laneApi: handoff files are private and removed after a successful hello", async () => {
    const { sup } = makeSup({
      laneApi: { baseUrl: "https://cp.test", keychainService: "fake" },
      readKeychainSecret: () => "fake-api-token",
    });
    await sup.ensureSession("workspace:private-env", "/tmp/p");
    const root = join(dir, "lane-env");
    expect(existsSync(root)).toBe(true);
    const folders = readdirSync(root);
    expect(folders).toHaveLength(1);
    const folder = join(root, folders[0]);
    expect(statSync(root).mode & 0o777).toBe(0o700);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(statSync(join(folder, "env")).mode & 0o777).toBe(0o600);
    sup.markPong("workspace:private-env");
    expect(readdirSync(root)).toHaveLength(0);
    await sup.shutdown();
  });

  test("laneApi: the real launcher preserves literal secrets and unlinks before exec", async () => {
    const root = join(dir, "lane-env");
    const marker = join(dir, "must-not-exist");
    const token = `fake'\n$(touch ${marker}); \"quoted\"`;
    const cli = join(dir, "fake cli");
    writeFileSync(
      cli,
      `#!/usr/bin/env bun\nimport {createHash} from 'node:crypto';\nimport {readdirSync} from 'node:fs';\nconst names=['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','HERMES_TOKEN'];\nconst hashes=Object.fromEntries(names.map(n=>[n,createHash('sha256').update(process.env[n]??'').digest('hex')]));\nconsole.log(JSON.stringify({hashes,leftovers:readdirSync(${JSON.stringify(root)}).length}));\n`,
      { mode: 0o755 }
    );
    const { sup, calls } = makeSup({
      claudeBin: cli,
      laneApi: { baseUrl: "https://cp.test", keychainService: "fake" },
      readKeychainSecret: () => token,
    });
    await sup.ensureSession("workspace:literal-env", dir);
    expect(existsSync(root)).toBe(true);
    const ns = calls.find((call) => call.args[0] === "new-session")!;
    const result = Bun.spawnSync(["/bin/sh", "-c", ns.args.at(-1)!], { cwd: dir, env: ns.env });
    expect(result.exitCode).toBe(0);
    const output = JSON.parse(result.stdout.toString());
    const hash = (value: string) => createHash("sha256").update(value).digest("hex");
    expect(output.hashes.ANTHROPIC_API_KEY).toBe(hash(token));
    expect(output.hashes.ANTHROPIC_AUTH_TOKEN).toBe(hash(token));
    expect(output.hashes.HERMES_TOKEN).toBe(hash(sup.get("workspace:literal-env")!.token));
    expect(output.leftovers).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(ns.args.join(" ").includes(token)).toBe(false);
    await sup.shutdown();
  });

  test("laneApi: an insecure handoff directory refuses spawn instead of using inline secrets", async () => {
    const root = join(dir, "lane-env");
    mkdirSync(root);
    chmodSync(root, 0o755);
    const { sup, calls } = makeSup({
      laneApi: { baseUrl: "https://cp.test", keychainService: "fake" },
      readKeychainSecret: () => "fake-api-token",
    });
    await sup.ensureSession("workspace:bad-mode", "/tmp/p");
    expect(calls.filter((call) => call.args[0] === "new-session")).toHaveLength(0);
    expect(sup.get("workspace:bad-mode")?.state).toBe("backoff");
    expect(readdirSync(root)).toHaveLength(0);
    await sup.shutdown();
  });

  test("laneApi: an occupied handoff path is neither overwritten nor bypassed", async () => {
    const root = join(dir, "lane-env");
    writeFileSync(root, "occupied");
    const { sup, calls } = makeSup({
      laneApi: { baseUrl: "https://cp.test", keychainService: "fake" },
      readKeychainSecret: () => "fake-api-token",
    });
    await sup.ensureSession("workspace:blocked-env", "/tmp/p");
    expect(calls.filter((call) => call.args[0] === "new-session")).toHaveLength(0);
    expect(readFileSync(root, "utf8")).toBe("occupied");
    await sup.shutdown();
  });

  test("laneApi: tmux failure cleans its handoff before entering backoff", async () => {
    const { sup, calls } = makeSup({ failNewSession: () => true });
    await sup.ensureSession("workspace:launch-failed", "/tmp/p");
    expect(sup.get("workspace:launch-failed")?.state).toBe("backoff");
    expect(readdirSync(join(dir, "lane-env"))).toHaveLength(0);
    expect(calls.filter((call) => call.args[0] === "new-session")).toHaveLength(1);
    await sup.shutdown();
  });

  test("laneApi: a thrown tmux failure also cleans its handoff", async () => {
    const { sup } = makeSup({
      spawn: (_bin, args) => {
        if (args[0] === "new-session") throw new Error("fake spawn failure");
        return { status: 1, stdout: "", stderr: "no session" };
      },
    });
    await sup.ensureSession("workspace:launch-threw", "/tmp/p");
    expect(sup.get("workspace:launch-threw")?.state).toBe("backoff");
    expect(readdirSync(join(dir, "lane-env"))).toHaveLength(0);
    await sup.shutdown();
  });

  test.skipIf(process.getuid?.() === 0)(
    "laneApi: a recoverable cleanup failure remains retryable at shutdown",
    async () => {
      const root = join(dir, "lane-env");
      let folder = "";
      const { sup } = makeSup({
        spawn: (_bin, args) => {
          if (args[0] === "new-session") {
            folder = join(root, readdirSync(root)[0]);
            chmodSync(folder, 0o500);
          }
          return { status: 1, stdout: "", stderr: "fixture refused" };
        },
      });
      try {
        await sup.ensureSession("workspace:cleanup-retry", "/tmp/p");
        expect(existsSync(join(folder, "env"))).toBe(true);
        chmodSync(folder, 0o700);
        await sup.shutdown();
        expect(existsSync(join(folder, "env"))).toBe(false);
      } finally {
        if (folder && existsSync(folder)) chmodSync(folder, 0o700);
        await sup.shutdown();
      }
    }
  );

  test.skipIf(process.getuid?.() === 0)(
    "laneApi: failed cleanup blocks replacement rather than losing its old record",
    async () => {
      let clock = 9_000_000;
      let attempts = 0;
      let folder = "";
      const root = join(dir, "lane-env");
      const { sup } = makeSup({
        now: () => clock,
        spawn: (_bin, args) => {
          if (args[0] === "new-session") {
            attempts++;
            if (attempts === 1) {
              folder = join(root, readdirSync(root)[0]);
              chmodSync(folder, 0o500);
              return { status: 1, stdout: "", stderr: "fixture refused" };
            }
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 1, stdout: "", stderr: "no session" };
        },
      });
      try {
        await sup.ensureSession("workspace:cleanup-blocked", "/tmp/p");
        clock += 1000;
        await sup.ensureSession("workspace:cleanup-blocked", "/tmp/p");
        expect(attempts).toBe(1);
        expect(readdirSync(root)).toHaveLength(1);
        chmodSync(folder, 0o700);
        clock += 1000;
        await sup.ensureSession("workspace:cleanup-blocked", "/tmp/p");
        expect(attempts).toBe(2);
        expect(existsSync(folder)).toBe(false);
      } finally {
        if (folder && existsSync(folder)) chmodSync(folder, 0o700);
        await sup.shutdown();
      }
    }
  );

  test.skipIf(process.getuid?.() === 0)(
    "laneApi: shutdown drains failed handoffs even after their registry entry was reaped",
    async () => {
      let clock = 9_000_000;
      let folder = "";
      const root = join(dir, "lane-env");
      const { spawn } = makeSpawn();
      const { sup } = makeSup({
        now: () => clock,
        idleReapMs: 1000,
        transcriptMtimeMs: () => null,
        spawn: (bin, args, opts) => {
          const result = spawn(bin, args, opts);
          if (args[0] === "new-session") {
            folder = join(root, readdirSync(root)[0]);
            chmodSync(folder, 0o500);
          }
          return result;
        },
      });
      try {
        await sup.ensureSession("workspace:cleanup-reaped", "/tmp/p");
        sup.markPong("workspace:cleanup-reaped");
        clock += 2000;
        await sup.sweep();
        expect(sup.get("workspace:cleanup-reaped")).toBeUndefined();
        chmodSync(folder, 0o700);
        await sup.shutdown();
        expect(existsSync(join(folder, "env"))).toBe(false);
      } finally {
        if (folder && existsSync(folder)) chmodSync(folder, 0o700);
        await sup.shutdown();
      }
    }
  );

  test("laneApi: shutdown removes every unconsumed handoff owned by this supervisor", async () => {
    const { sup } = makeSup();
    await sup.ensureSession("workspace:pending-one", "/tmp/p1");
    await sup.ensureSession("workspace:pending-two", "/tmp/p2");
    const root = join(dir, "lane-env");
    expect(readdirSync(root)).toHaveLength(2);
    await sup.shutdown();
    expect(readdirSync(root)).toHaveLength(0);
  });

  test("laneApi: stale cleanup removes only private handoffs whose owner is dead", async () => {
    const child = Bun.spawn(["/bin/sh", "-c", "exit 0"], { stdout: "ignore", stderr: "ignore" });
    await child.exited;
    const root = join(dir, "lane-env");
    mkdirSync(root, { mode: 0o700 });
    const stale = join(root, `handoff-${child.pid}-stale1`);
    const live = join(root, `handoff-${process.pid}-alive1`);
    const unknown = join(root, `handoff-${child.pid}-extra1`);
    for (const folder of [stale, live, unknown]) {
      mkdirSync(folder, { mode: 0o700 });
      writeFileSync(join(folder, "env"), "export HERMES_TOKEN='fake-leftover'\n", { mode: 0o600 });
    }
    writeFileSync(join(unknown, "keep.txt"), "not our file");
    const { sup } = makeSup();
    await sup.ensureSession("workspace:stale-env", "/tmp/p");
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(live, "env"))).toBe(true);
    expect(existsSync(join(unknown, "env"))).toBe(true);
    expect(readFileSync(join(unknown, "keep.txt"), "utf8")).toBe("not our file");
    await sup.shutdown();
    expect(existsSync(join(live, "env"))).toBe(true);
  });

  test("laneApi absent → no ANTHROPIC vars in the tmux -e args", async () => {
    const { sup, calls } = makeSup();
    await sup.ensureSession("workspace:ln", "/tmp/p");
    const ns = calls.find((c) => c.args[0] === "new-session");
    expect((ns?.args ?? []).join(" ")).not.toContain("ANTHROPIC");
    await sup.shutdown();
  });

  test("laneApi absent preserves deliberately inherited credentials only inside the pane", async () => {
    const names = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"];
    for (const name of names) expect(Object.hasOwn(process.env, name)).toBe(false);
    const cli = join(dir, "fake inherited cli");
    writeFileSync(
      cli,
      `#!/usr/bin/env bun\nconsole.log(JSON.stringify(['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL'].map(name=>process.env[name]==='fake-parent-value')));\n`,
      { mode: 0o755 }
    );
    const { sup, calls } = makeSup({ claudeBin: cli });
    try {
      for (const name of names) process.env[name] = "fake-parent-value";
      await sup.ensureSession("workspace:parent-env", dir);
      const call = calls.find((entry) => entry.args[0] === "new-session")!;
      const child = Bun.spawnSync(["/bin/sh", "-c", call.args.at(-1)!], { cwd: dir, env: call.env });
      expect(child.exitCode).toBe(0);
      expect(JSON.parse(child.stdout.toString())).toEqual([true, true, true]);
      for (const name of names) expect(Object.hasOwn(call.env ?? {}, name)).toBe(false);
      expect(call.args.join(" ").includes("fake-parent-value")).toBe(false);
    } finally {
      for (const name of names) delete process.env[name];
      await sup.shutdown();
    }
  });

  test("laneApi: keychain read failure → OAuth fallback spawn + ONE alert total", async () => {
    const alerts: string[] = [];
    const { sup, calls } = makeSup({
      laneApi: { baseUrl: "https://cp.test", keychainService: "svc-miss" },
      readKeychainSecret: () => null,
      onAlert: (_sk, msg) => {
        alerts.push(msg);
      },
    });
    await sup.ensureSession("workspace:lf1", "/tmp/p");
    await sup.ensureSession("workspace:lf2", "/tmp/p2");
    const spawns = calls.filter((c) => c.args[0] === "new-session");
    expect(spawns).toHaveLength(2); // a broken keychain must not hold lanes hostage
    expect(spawns.every((s) => !s.args.join(" ").includes("ANTHROPIC"))).toBe(true);
    expect(alerts.filter((m) => /keychain/i.test(m))).toHaveLength(1); // once per daemon, not per spawn
    await sup.shutdown();
  });

  test("reply-egress nudge: a NEW owed row resets the nudge budget", async () => {
    let clock = 9_000_000;
    let owed = 9_000_000;
    let txMtime = 9_030_000;
    const sent: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 60_000,
      staleLanePongMs: 90_000,
      nudgeCooldownMs: 120_000,
      nudgeMaxCount: 1, // tiny budget so exhaustion is immediate
      transcriptMtimeMs: () => txMtime,
      transcriptAssistantTextMs: () => txMtime, // claude wrote prose each time
      oldestUnansweredAt: () => owed,
      capturePaneText: () => "",
      sendKeys: (_n, keys) => {
        sent.push(keys);
      },
    });
    await sup.ensureSession("workspace:nr", "/tmp/p");
    sup.markPong("workspace:nr");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:nr");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:nr");
    await sup.sweep();
    expect(sent).toHaveLength(1); // budget (1) spent on row A

    // Row A gets answered; a NEW row B arrives later and claude again answers
    // without egress → the budget must reset for the new row.
    owed = clock + 10_000;
    txMtime = owed + 20_000;
    clock = owed + 130_000;
    sup.markPong("workspace:nr");
    await sup.sweep();
    clock += 80_000;
    sup.markPong("workspace:nr");
    await sup.sweep();
    expect(sent).toHaveLength(2); // nudged again for row B
    await sup.shutdown();
  });

  test("tryRelayInbound types the answer + clears relayPending only when one is pending", async () => {
    const { sup, calls } = makeSup();
    await sup.ensureSession("workspace:rl", "/tmp/p");
    sup.markPong("workspace:rl");
    const e = sup.get("workspace:rl")!;

    // No relayPending yet → no-op, returns false, no send-keys.
    expect(sup.tryRelayInbound("workspace:rl", "hello")).toBe(false);
    expect(calls.some((c) => c.args[0] === "send-keys")).toBe(false);

    // Arm a relay, then the answer is typed into the pane + relayPending cleared.
    e.relayPending = { since: 1, promptTail: "Trust this folder? (y/n)" };
    expect(sup.tryRelayInbound("workspace:rl", "y")).toBe(true);
    const sk = calls.filter((c) => c.args[0] === "send-keys");
    expect(sk.some((c) => c.args.includes("-l") && c.args.includes("y"))).toBe(true);
    expect(sk.some((c) => c.args.includes("Enter"))).toBe(true);
    expect(sup.get("workspace:rl")?.relayPending).toBeUndefined();

    // Unknown lane → false.
    expect(sup.tryRelayInbound("workspace:nope", "x")).toBe(false);
    await sup.shutdown();
  });

  test("relaySelectorKeys: sends digit key without Enter, clears relayPending", async () => {
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup } = makeSup({
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });
    await sup.ensureSession("workspace:sk1", "/tmp/p");
    sup.markPong("workspace:sk1");
    const e = sup.get("workspace:sk1")!;

    e.relayPending = { since: 1, promptTail: "❯ 1. Yes\n  2. No" };
    expect(sup.relaySelectorKeys("workspace:sk1", "2", false)).toBe(true);
    expect(sup.get("workspace:sk1")?.relayPending).toBeUndefined();
    expect(sent).toEqual([{ keys: "2", enter: false }]);
    await sup.shutdown();
  });

  test("relaySelectorKeys: sends key with Enter when enter=true", async () => {
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup } = makeSup({
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });
    await sup.ensureSession("workspace:sk2", "/tmp/p");
    sup.markPong("workspace:sk2");
    const e = sup.get("workspace:sk2")!;

    e.relayPending = { since: 1, promptTail: "Trust? (y/n)" };
    expect(sup.relaySelectorKeys("workspace:sk2", "y", true)).toBe(true);
    expect(sent[sent.length - 1]).toEqual({ keys: "y", enter: true });
    await sup.shutdown();
  });

  test("relaySelectorKeys: empty keys + enter=true sends only Enter (no -l)", async () => {
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup } = makeSup({
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });
    await sup.ensureSession("workspace:sk3", "/tmp/p");
    sup.markPong("workspace:sk3");
    const e = sup.get("workspace:sk3")!;

    e.relayPending = { since: 1, promptTail: "Press Enter to continue" };
    expect(sup.relaySelectorKeys("workspace:sk3", "", true)).toBe(true);
    expect(sent[sent.length - 1]).toEqual({ keys: "", enter: true });
    await sup.shutdown();
  });

  test("relaySelectorKeys: returns false for unknown session, unrelayable lane, or no relayPending", async () => {
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup } = makeSup({
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });

    // Unknown session.
    expect(sup.relaySelectorKeys("workspace:nope", "1", false)).toBe(false);
    expect(sent).toHaveLength(0);

    // Spawning is relayable since 2026-08-23 (boot-prompt surfacing), but
    // nothing is armed yet — no relayPending means there is nothing to answer.
    await sup.ensureSession("workspace:sk4", "/tmp/p");
    expect(sup.relaySelectorKeys("workspace:sk4", "1", false)).toBe(false);
    expect(sent).toHaveLength(0);

    // Live but no relayPending.
    sup.markPong("workspace:sk4");
    expect(sup.relaySelectorKeys("workspace:sk4", "1", false)).toBe(false);
    expect(sent).toHaveLength(0);

    await sup.shutdown();
  });

  test("reply-SLA at a selector arms a relay (no recycle) then recycles past relayBoundMs", async () => {
    let clock = 9_000_000;
    let txMtime = clock;
    let unanswered: number | null = null;
    const statuses: Array<{ sk: string; text: string }> = [];
    const { sup, calls } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 300_000,
      relayBoundMs: 600_000,
      staleLanePongMs: 90_000,
      suspendGraceMs: 30_000,
      transcriptMtimeMs: () => txMtime,
      oldestUnansweredAt: () => unanswered,
      onStatus: (sk, text) => statuses.push({ sk, text }),
      capturePaneText: () => "❯ 1. Yes\n  2. Not now\nEnter to confirm · Esc to cancel", // selector
    });
    await sup.ensureSession("workspace:rs", "/tmp/p");
    sup.markPong("workspace:rs");
    await sup.sweep();
    const kills0 = calls.filter((c) => c.args[0] === "kill-session").length;
    unanswered = clock;
    // breach: pong fresh + transcript stale + owes a reply, selector on pane
    for (let i = 0; i < 12; i++) {
      clock += 30_000;
      sup.markPong("workspace:rs");
      txMtime = unanswered;
      await sup.sweep();
    }
    // relay armed, prompt surfaced, NOT recycled
    expect(sup.get("workspace:rs")?.relayPending).toBeDefined();
    expect(statuses.some((s) => s.text.startsWith("⚠️"))).toBe(true);
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(kills0);
    // human never answers → past relayBoundMs (10min) → recycle
    for (let i = 0; i < 24; i++) {
      clock += 30_000;
      sup.markPong("workspace:rs");
      await sup.sweep();
    }
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(kills0);
    await sup.shutdown();
  });

  test("reply-SLA at a selector calls onPrompt with armedAt (not onStatus)", async () => {
    let clock = 9_000_000;
    let txMtime = clock;
    let unanswered: number | null = null;
    const prompts: Array<{ sk: string; promptText: string; options: unknown[]; armedAt: number }> = [];
    const statuses: Array<{ sk: string; text: string }> = [];
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 30_000,
      replySlaMs: 300_000,
      relayBoundMs: 600_000,
      staleLanePongMs: 90_000,
      suspendGraceMs: 30_000,
      transcriptMtimeMs: () => txMtime,
      oldestUnansweredAt: () => unanswered,
      onPrompt: (sk, promptText, options, armedAt) => prompts.push({ sk, promptText, options, armedAt }),
      onStatus: (sk, text) => statuses.push({ sk, text }),
      capturePaneText: () => "❯ 1. Yes\n  2. Not now\nEnter to confirm · Esc to cancel",
    });
    await sup.ensureSession("workspace:prompt-test", "/tmp/p");
    sup.markPong("workspace:prompt-test");
    unanswered = clock;
    // breach: pong fresh + transcript stale + owes a reply, selector on pane
    for (let i = 0; i < 12; i++) {
      clock += 30_000;
      sup.markPong("workspace:prompt-test");
      txMtime = unanswered;
      await sup.sweep();
    }
    // onPrompt was called once with 2 options and a numeric armedAt
    expect(prompts).toHaveLength(1);
    expect(prompts[0].sk).toBe("workspace:prompt-test");
    expect(prompts[0].options).toHaveLength(2);
    expect(typeof prompts[0].armedAt).toBe("number");
    // onStatus must NOT have been called (buttons take over)
    expect(statuses.filter((s) => s.sk === "workspace:prompt-test")).toHaveLength(0);
    await sup.shutdown();
  });

  test("capturePane returns the pane for a relayable lane, null for an unknown one", async () => {
    const { sup } = makeSup();
    expect(sup.capturePane("workspace:nope")).toBeNull(); // unknown
    await sup.ensureSession("workspace:pk", "/tmp/p");
    sup.markPong("workspace:pk"); // → live
    expect(typeof sup.capturePane("workspace:pk")).toBe("string"); // live → string (fake spawn returns "")
    await sup.shutdown();
  });

  test("#70: tryRelayInbound refuses a row created BEFORE the relay was armed (hello-replay guard)", async () => {
    const { sup, calls } = makeSup();
    await sup.ensureSession("workspace:rg", "/tmp/p");
    sup.markPong("workspace:rg");
    const e = sup.get("workspace:rg")!;
    e.relayPending = { since: 1000, promptTail: "Trust? (y/n)" };
    // A replayed row (the lane's own owed question) predates the arming → refuse.
    expect(sup.tryRelayInbound("workspace:rg", "what is the plan?", 500)).toBe(false);
    expect(sup.get("workspace:rg")?.relayPending).toBeDefined(); // still armed
    expect(calls.some((c) => c.args[0] === "send-keys")).toBe(false);
    // A row created after arming IS the human's answer.
    expect(sup.tryRelayInbound("workspace:rg", "y", 2000)).toBe(true);
    expect(sup.get("workspace:rg")?.relayPending).toBeUndefined();
    await sup.shutdown();
  });

  test("#69: a single digit relayed into a NUMBERED menu is sent WITHOUT Enter", async () => {
    const sent: Array<{ keys: string; enter: boolean }> = [];
    const { sup } = makeSup({
      sendKeys: (_n, keys, opts) => {
        sent.push({ keys, enter: opts.enter });
      },
    });
    await sup.ensureSession("workspace:nm", "/tmp/p");
    sup.markPong("workspace:nm");
    const e = sup.get("workspace:nm")!;
    e.relayPending = { since: 1, promptTail: "❯ 1. Yes  2. No", numbered: true };
    expect(sup.tryRelayInbound("workspace:nm", "2", 999_999)).toBe(true);
    expect(sent).toEqual([{ keys: "2", enter: false }]); // digit self-confirms
    // Non-digit text into a numbered prompt still gets Enter (free-text answer).
    e.relayPending = { since: 1, promptTail: "❯ 1. Yes  2. No", numbered: true };
    expect(sup.tryRelayInbound("workspace:nm", "yes please", 999_999)).toBe(true);
    expect(sent[sent.length - 1]).toEqual({ keys: "yes please", enter: true });
    await sup.shutdown();
  });

  test("#75: a failed send-keys keeps the relay armed and returns false (row must not close)", async () => {
    const { sup } = makeSup({ sendKeys: () => false }); // tmux layer fails
    await sup.ensureSession("workspace:sf", "/tmp/p");
    sup.markPong("workspace:sf");
    const e = sup.get("workspace:sf")!;
    e.relayPending = { since: 1, promptTail: "Trust? (y/n)" };
    expect(sup.tryRelayInbound("workspace:sf", "y", 999_999)).toBe(false);
    expect(sup.get("workspace:sf")?.relayPending).toBeDefined(); // armed for retry
    e.relayPending = { since: 1, promptTail: "❯ 1. Yes" };
    expect(sup.relaySelectorKeys("workspace:sf", "1", false)).toBe(false);
    expect(sup.get("workspace:sf")?.relayPending).toBeDefined();
    await sup.shutdown();
  });

  test("#76: ongoing parent/subagent token output defers instead of recycling", async () => {
    let clock = 9_000_000;
    const txFrozen = clock;
    const { sup, calls } = makeSup({
      now: () => clock,
      replySlaMs: 300_000,
      staleLanePongMs: 90_000_000, // pong wedge out of the way
      transcriptMtimeMs: () => txFrozen, // transcript stale
      oldestUnansweredAt: () => 9_000_000, // owed since the start
      // Real output grows, not just the elapsed counter. Fixed parent tokens
      // also exercise protection from a growing background subagent alone.
      capturePaneText: () =>
        `✶ Cogitating… (${Math.round((clock - 9_000_000) / 1000)}s · ↓ 40k tokens)\n○ general-purpose Long build 6m 2s · ↓ ${300 + (clock - 9_000_000) / 1000}k tokens\n❯ `,
    });
    await sup.ensureSession("workspace:busy", "/tmp/p");
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    for (let i = 0; i < 14; i++) {
      clock += 30_000;
      sup.markPong("workspace:busy");
      await sup.sweep();
    }
    // 7 minutes past the SLA with a busy pane → NO recycle.
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore);
    await sup.shutdown();
  });

  test("#71: an expired relay on a lane that no longer owes a reply is disarmed WITHOUT recycle", async () => {
    let clock = 9_000_000;
    const owed: number | null = null; // breach already lapsed (claude answered late)
    const { sup, calls } = makeSup({
      now: () => clock,
      replySlaMs: 300_000,
      relayBoundMs: 600_000,
      staleLanePongMs: 90_000_000,
      transcriptMtimeMs: () => clock, // transcript fresh → no breach
      oldestUnansweredAt: () => owed,
      capturePaneText: () => "",
    });
    await sup.ensureSession("workspace:lapse", "/tmp/p");
    sup.markPong("workspace:lapse");
    const e = sup.get("workspace:lapse")!;
    e.relayPending = { since: clock, promptTail: "❯ 1. Yes" };
    const killsBefore = calls.filter((c) => c.args[0] === "kill-session").length;
    clock += 700_000; // past relayBoundMs
    sup.markPong("workspace:lapse");
    await sup.sweep();
    expect(sup.get("workspace:lapse")?.relayPending).toBeUndefined(); // disarmed (old code leaked it forever)
    expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(killsBefore); // no recycle
    await sup.shutdown();
  });

  test("#80: sweep kills an OUR-sock hermes-* tmux that is not in the registry; leaves peers alone", async () => {
    const sockPath = join(dir, "broker.sock");
    const kills: string[] = [];
    const orphanOurs = "hermes-workspace-ghost1-abcdef12";
    const orphanPeer = "hermes-workspace-peer99-deadbee1";
    const spawn = (bin: string, args: string[]): TmuxResult => {
      void bin;
      if (args[0] === "list-sessions") {
        return { status: 0, stdout: `${orphanOurs}\n${orphanPeer}\nnot-hermes\n`, stderr: "" };
      }
      if (args[0] === "show-environment") {
        const target = args[args.indexOf("-t") + 1];
        const sock = target === orphanOurs ? sockPath : "/tmp/other-daemon/broker.sock";
        return { status: 0, stdout: `HERMES_BROKER_SOCK=${sock}\n`, stderr: "" };
      }
      if (args[0] === "kill-session") {
        kills.push(args[args.indexOf("-t") + 1]);
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 0, stdout: "", stderr: "" };
    };
    const sup = createSessionSupervisor({
      sockPath,
      registryPath,
      spawn,
      sweepIntervalMs: 0,
    });
    await sup.sweep();
    expect(kills).toContain(orphanOurs); // ours + unlisted → killed
    expect(kills).not.toContain(orphanPeer); // another daemon's sock → untouched
    await sup.shutdown();
  });

  test("recycleSession clears a stale relayPending (no relay mis-fire after a competing recycle)", async () => {
    const { sup } = makeSup();
    await sup.ensureSession("workspace:rc", "/tmp/p");
    sup.markPong("workspace:rc");
    const e = sup.get("workspace:rc")!;
    e.relayPending = { since: 1, promptTail: "Trust? (y/n)" };
    await sup.recycleSession("workspace:rc", "competing watchdog", true); // manual=immediate respawn
    // after a recycle the lane must NOT still think it's awaiting a relayed answer
    expect(sup.get("workspace:rc")?.relayPending).toBeUndefined();
    expect(sup.tryRelayInbound("workspace:rc", "y")).toBe(false); // would have mis-typed otherwise
    await sup.shutdown();
  });

  // #84 (layer-rationalization evidence): the supervisor tallies COMMITTED
  // recycles by reason bucket so the daemon log can show how often each recycle
  // MECHANISM fires uniquely. Pure observability — never a recycle decision.
  test("#84: an automatic recycle increments the tally for its reason bucket; a manual recycle buckets as 'manual'", async () => {
    const { sup } = makeSup();
    await sup.ensureSession("workspace:tally", "/tmp/p");
    sup.markPong("workspace:tally");
    expect(sup.recycleTally()).toEqual({}); // nothing recycled yet

    // Two automatic recycles from DISTINCT mechanisms → two distinct buckets.
    await sup.recycleSession("workspace:tally", "reply-SLA breach (sweep)");
    await sup.recycleSession("workspace:tally", "shim wedged — no pong (sweep)");
    // A manual (operator) recycle → the "manual" bucket, so it never inflates
    // the automatic-watchdog evidence.
    await sup.recycleSession("workspace:tally", "operator /recycle", true);
    // A context-relief reset is manual=true (rides resetLane) but AUTOMATED —
    // it must land in its own bucket, not "manual".
    await sup.recycleSession("workspace:tally", "context-relief reset", true);
    // So is a model_cooldown hop (2026-09-23): manual=true, automated, own bucket.
    await sup.recycleSession("workspace:tally", "model_cooldown hop to claude-sonnet-5 (sweep)", true);
    // …and the usage-policy auto-reset (2026-09-28).
    await sup.recycleSession("workspace:tally", "usage-policy refusal auto-reset", true);

    expect(sup.recycleTally()).toEqual({
      "reply-sla": 1,
      "pong-wedge": 1,
      manual: 1,
      "context-relief": 1,
      "model-hop": 1,
      "policy-refusal": 1,
    });
    await sup.shutdown();
  });

  // The tally accrues to the durable daemon log via the sweep (no new timer),
  // throttled to ~1/hour via the injected clock, and only when non-empty.
  test("#84: the sweep emits a throttled recycle-tally summary to the log, only when non-empty", async () => {
    let clock = 1_000_000;
    const { sup } = makeSup({
      now: () => clock,
      sweepIntervalMs: 0,
      // Keep the sole lane 'spawning' forever so the sweep never re-recycles it
      // across the 1h clock jump — the tally stays exactly {reply-sla:1}.
      connectTimeoutMs: 999_999_999,
    });
    await sup.ensureSession("workspace:tl", "/tmp/p");
    sup.markPong("workspace:tl");
    await sup.recycleSession("workspace:tl", "reply-SLA breach (sweep)");

    const logs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => {
      logs.push(a.map(String).join(" "));
    };
    try {
      // A sweep within the throttle window emits nothing.
      await sup.sweep();
      expect(logs.some((l) => l.includes("recycle tally"))).toBe(false);
      // Past the ~1h cadence → the next sweep emits the summary once.
      clock += 60 * 60_000 + 1;
      await sup.sweep();
      expect(logs.some((l) => l.includes("recycle tally (since boot): reply-sla=1"))).toBe(true);
    } finally {
      console.error = orig;
    }
    await sup.shutdown();
  });

  // ── idle context-relief cycle (spec 2026-08-05): distill → reset → viking ──
  // Pane fixtures mirror LIVE captures (2026-08-05): the footer only renders
  // "NN% context used" when context is high; an idle pane has no spinner line.
  const RELIEF_IDLE_PANE_93 = [
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent   93% context used",
  ].join("\n");
  const RELIEF_IDLE_PANE_LOW = ["❯ ", "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent"].join(
    "\n"
  );

  interface ReliefHarness {
    sup: SessionSupervisor;
    calls: SpawnCall[];
    injects: Array<{ sessionKey: string; cwd: string; content: string; dedupId: string }>;
    statuses: string[];
    alerts: string[];
  }

  function makeReliefSup(
    o?: Partial<Parameters<typeof createSessionSupervisor>[0]> & {
      clock?: () => number;
      pane?: () => string;
      owed?: () => number | null;
      answered?: () => boolean;
      injectResult?: () => { seq: number; inserted: boolean } | null;
    }
  ): ReliefHarness {
    const injects: ReliefHarness["injects"] = [];
    const statuses: string[] = [];
    const alerts: string[] = [];
    const { clock, pane, owed, answered, injectResult, ...supExtra } = o ?? {};
    const { sup, calls } = makeSup({
      now: clock ?? (() => 1_000_000),
      transcriptMtimeMs: () => 1, // ancient transcript = idle
      oldestUnansweredAt: owed ?? (() => null),
      capturePaneText: pane ?? (() => RELIEF_IDLE_PANE_93),
      contextRelief: { idleMs: 1000, contextPct: 65, minGapMs: 100_000, distillTimeoutMs: 5_000 },
      injectRelief: async (sessionKey, cwd, content, dedupId) => {
        injects.push({ sessionKey, cwd, content, dedupId });
        return injectResult ? injectResult() : { seq: 42, inserted: true };
      },
      reliefRowAnswered: (seq: number) => (answered ? answered() : false) && seq === 42,
      onStatus: (_sk: string, text: string) => {
        statuses.push(text);
      },
      onAlert: (_sk: string, msg: string) => {
        alerts.push(msg);
      },
      ...supExtra,
    });
    return { sup, calls, injects, statuses, alerts };
  }

  // The distill reply is delivered through the reply tool, so it LANDS IN THE
  // CHANNEL — a group lane's third parties see it. On 2026-08-26 a group got a
  // full Cantonese maintenance report; the frame now pins the reply to one short
  // neutral English line, and this test is what keeps it that way.
  test("distillFrame: English only, carries the pct, pins the reply to one neutral line", () => {
    const frame = distillFrame(93);
    expect(frame).toContain("93%");
    expect(frame).toContain("[Context relief]");
    // No CJK anywhere — the channel-visible instruction must not ask for Chinese.
    expect(frame).not.toMatch(/[\u3400-\u9fff]/);
    // The reply-tool requirement survives (ghost-answer class, 2026-07-09) ...
    expect(frame).toContain("reply tool");
    // ... and so does the exact one-line shape the lane must emit.
    expect(frame).toContain("[context relief] flushed N notes to memory");
  });

  test("context-relief: full cycle — one distill inject (dedup id + pct), ♻️, answered → resetLane + ✅, min-gap stamps", async () => {
    let clock = 1_000_000;
    let answered = false;
    const h = makeReliefSup({ clock: () => clock, answered: () => answered });
    await h.sup.ensureSession("workspace:cr", "/tmp/p");
    h.sup.markPong("workspace:cr");

    clock += 2000; // past idleMs (1s)
    h.sup.markPong("workspace:cr");
    await h.sup.sweep();
    expect(h.injects).toHaveLength(1);
    expect(h.injects[0].sessionKey).toBe("workspace:cr");
    expect(h.injects[0].cwd).toBe("/tmp/p");
    expect(h.injects[0].dedupId).toBe(`relief:workspace:cr:${clock}`);
    expect(h.injects[0].content).toContain("[Context relief]");
    expect(h.injects[0].content).toContain("93%");
    expect(h.statuses.some((s) => s.includes("♻️") && s.includes("93%"))).toBe(true);
    // House style: Cantonese head, then " / " and a short English tail. This is
    // the BROKER's own notice, so it keeps the bilingual house style even though
    // the distill prompt itself is English-only (see distillFrame).
    expect(h.statuses.some((s) => s.includes("♻️") && s.includes(" / "))).toBe(true);
    expect(h.sup.get("workspace:cr")!.relief).toEqual({ phase: "distill", seq: 42, startedAt: clock });
    expect(h.sup.get("workspace:cr")!.reliefLastAt).toBe(clock);

    // In-flight phase: another sweep never re-injects.
    await h.sup.sweep();
    expect(h.injects).toHaveLength(1);

    // Distill answered → resetLane (fresh session id) + ✅ notice, state cleared.
    answered = true;
    clock += 500;
    h.sup.markPong("workspace:cr");
    await h.sup.sweep();
    const entry = h.sup.get("workspace:cr")!;
    expect(entry.relief).toBeUndefined();
    expect(entry.freshSessionId).toBeDefined();
    expect(entry.freshSessionId).not.toBe(sessionUuidFor("workspace:cr"));
    expect(h.statuses.some((s) => s.includes("✅"))).toBe(true);
    expect(h.statuses.some((s) => s.includes("✅") && s.includes(" / "))).toBe(true);

    // Min-gap: conditions all green again, but inside minGapMs → no new inject.
    answered = false;
    clock += 2000;
    h.sup.markPong("workspace:cr");
    await h.sup.sweep();
    expect(h.injects).toHaveLength(1);

    // Past the gap → a second cycle may start.
    clock += 100_000;
    h.sup.markPong("workspace:cr");
    await h.sup.sweep();
    expect(h.injects).toHaveLength(2);
    await h.sup.shutdown();
  });

  test("context-relief: distill timeout aborts — alert, NO reset, state cleared", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({ clock: () => clock });
    await h.sup.ensureSession("workspace:to", "/tmp/p");
    h.sup.markPong("workspace:to");
    clock += 2000;
    h.sup.markPong("workspace:to");
    await h.sup.sweep();
    expect(h.injects).toHaveLength(1);

    clock += 5_001; // past distillTimeoutMs, never answered
    h.sup.markPong("workspace:to");
    await h.sup.sweep();
    const entry = h.sup.get("workspace:to")!;
    expect(entry.relief).toBeUndefined();
    expect(entry.freshSessionId).toBeUndefined(); // NEVER reset without a completed distill
    expect(h.alerts.some((a) => a.includes("distill"))).toBe(true);
    // min-gap stamped at inject time → no immediate re-trigger after the abort.
    clock += 2000;
    h.sup.markPong("workspace:to");
    await h.sup.sweep();
    expect(h.injects).toHaveLength(1);
    await h.sup.shutdown();
  });

  test("context-relief: injection failure clears the phase and the next sweep retries", async () => {
    let clock = 1_000_000;
    let fail = true;
    const h = makeReliefSup({
      clock: () => clock,
      injectResult: () => (fail ? null : { seq: 42, inserted: true }),
    });
    await h.sup.ensureSession("workspace:if", "/tmp/p");
    h.sup.markPong("workspace:if");
    clock += 2000;
    h.sup.markPong("workspace:if");
    await h.sup.sweep();
    expect(h.injects).toHaveLength(1);
    expect(h.sup.get("workspace:if")!.relief).toBeUndefined(); // failed inject → no phantom phase
    expect(h.sup.get("workspace:if")!.reliefLastAt).toBeUndefined(); // gap NOT stamped on failure

    fail = false;
    clock += 1000;
    h.sup.markPong("workspace:if");
    await h.sup.sweep();
    expect(h.injects).toHaveLength(2);
    expect(h.sup.get("workspace:if")!.relief).toEqual({
      phase: "distill",
      seq: 42,
      startedAt: clock,
    });
    await h.sup.shutdown();
  });

  test("context-relief: each trigger guard individually blocks the inject", async () => {
    // owed row
    {
      let clock = 1_000_000;
      const h = makeReliefSup({ clock: () => clock, owed: () => clock - 100 });
      await h.sup.ensureSession("workspace:g1", "/tmp/p");
      h.sup.markPong("workspace:g1");
      clock += 2000;
      h.sup.markPong("workspace:g1");
      await h.sup.sweep();
      expect(h.injects).toHaveLength(0);
      await h.sup.shutdown();
    }
    // relayPending
    {
      let clock = 1_000_000;
      const h = makeReliefSup({ clock: () => clock });
      await h.sup.ensureSession("workspace:g2", "/tmp/p");
      h.sup.markPong("workspace:g2");
      h.sup.get("workspace:g2")!.relayPending = { since: clock, promptTail: "x" };
      clock += 2000;
      h.sup.markPong("workspace:g2");
      await h.sup.sweep();
      expect(h.injects).toHaveLength(0);
      await h.sup.shutdown();
    }
    // active post-final working burst
    {
      let clock = 1_000_000;
      const h = makeReliefSup({ clock: () => clock });
      await h.sup.ensureSession("workspace:g3", "/tmp/p");
      h.sup.markPong("workspace:g3");
      h.sup.get("workspace:g3")!.working = { busySince: clock, noted: true };
      clock += 2000;
      h.sup.markPong("workspace:g3");
      await h.sup.sweep();
      expect(h.injects).toHaveLength(0);
      await h.sup.shutdown();
    }
    // idle too short
    {
      let clock = 1_000_000;
      const h = makeReliefSup({ clock: () => clock });
      await h.sup.ensureSession("workspace:g4", "/tmp/p");
      h.sup.markPong("workspace:g4");
      clock += 500; // < idleMs (1s)
      h.sup.markPong("workspace:g4");
      await h.sup.sweep();
      expect(h.injects).toHaveLength(0);
      await h.sup.shutdown();
    }
    // context % below threshold / absent
    {
      let clock = 1_000_000;
      const h = makeReliefSup({ clock: () => clock, pane: () => RELIEF_IDLE_PANE_LOW });
      await h.sup.ensureSession("workspace:g5", "/tmp/p");
      h.sup.markPong("workspace:g5");
      clock += 2000;
      h.sup.markPong("workspace:g5");
      await h.sup.sweep();
      expect(h.injects).toHaveLength(0);
      await h.sup.shutdown();
    }
    // busy pane (live status line visible)
    {
      let clock = 1_000_000;
      const h = makeReliefSup({
        clock: () => clock,
        pane: () => `✶ Cogitating… (1m 17s)\n${RELIEF_IDLE_PANE_93}`,
      });
      await h.sup.ensureSession("workspace:g6", "/tmp/p");
      h.sup.markPong("workspace:g6");
      clock += 2000;
      h.sup.markPong("workspace:g6");
      await h.sup.sweep();
      expect(h.injects).toHaveLength(0);
      await h.sup.shutdown();
    }
    // unhealthy: shim socket dropped (connected === false)
    {
      let clock = 1_000_000;
      const h = makeReliefSup({ clock: () => clock });
      await h.sup.ensureSession("workspace:g7", "/tmp/p");
      h.sup.markPong("workspace:g7");
      clock += 2000;
      h.sup.markDisconnect("workspace:g7");
      await h.sup.sweep();
      expect(h.injects).toHaveLength(0);
      await h.sup.shutdown();
    }
    // config off-switch
    {
      let clock = 1_000_000;
      const h = makeReliefSup({
        clock: () => clock,
        contextRelief: {
          enabled: false,
          idleMs: 1000,
          contextPct: 65,
          minGapMs: 100_000,
          distillTimeoutMs: 5_000,
        },
      });
      await h.sup.ensureSession("workspace:g8", "/tmp/p");
      h.sup.markPong("workspace:g8");
      clock += 2000;
      h.sup.markPong("workspace:g8");
      await h.sup.sweep();
      expect(h.injects).toHaveLength(0);
      await h.sup.shutdown();
    }
  });

  test("context-relief: suspend-grace window blocks the trigger until it passes", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      sweepIntervalMs: 30_000,
      suspendGraceMs: 30_000,
      idleReapMs: 0, // the 3h sleep jump would otherwise idle-reap the lane first
    });
    await h.sup.ensureSession("workspace:sg", "/tmp/p");
    h.sup.markPong("workspace:sg");
    clock += 3 * 60 * 60_000; // machine slept 3h
    h.sup.markPong("workspace:sg");
    await h.sup.sweep(); // gap detected → grace window opens, sweep returns early
    expect(h.injects).toHaveLength(0);
    await h.sup.sweep(); // still inside the grace window
    expect(h.injects).toHaveLength(0);
    clock += 31_000; // grace passed
    h.sup.markPong("workspace:sg");
    await h.sup.sweep();
    expect(h.injects).toHaveLength(1);
    await h.sup.shutdown();
  });

  test("context-relief: not wired (no injectRelief) → the sweep never triggers anything", async () => {
    let clock = 1_000_000;
    const statuses: string[] = [];
    const { sup } = makeSup({
      now: () => clock,
      transcriptMtimeMs: () => 1,
      oldestUnansweredAt: () => null,
      capturePaneText: () => RELIEF_IDLE_PANE_93,
      contextRelief: { idleMs: 1000, contextPct: 65, minGapMs: 100_000 },
      onStatus: (_sk: string, text: string) => {
        statuses.push(text);
      },
    });
    await sup.ensureSession("workspace:nw", "/tmp/p");
    sup.markPong("workspace:nw");
    clock += 2000;
    sup.markPong("workspace:nw");
    await sup.sweep();
    expect(sup.get("workspace:nw")!.relief).toBeUndefined();
    expect(statuses).toHaveLength(0);
    await sup.shutdown();
  });

  test("context-relief: restart-resume — relief + reliefLastAt carried, answered distill resets without a double-inject", async () => {
    let clock = 1_000_000;
    const h1 = makeReliefSup({ clock: () => clock });
    await h1.sup.ensureSession("workspace:rr", "/tmp/p");
    h1.sup.markPong("workspace:rr");
    clock += 2000;
    h1.sup.markPong("workspace:rr");
    await h1.sup.sweep();
    expect(h1.injects).toHaveLength(1);
    const startedAt = clock;
    await h1.sup.shutdown(); // persists rows (daemon restart)

    // New daemon: same registry path. The persisted relief state carries over.
    clock += 1000;
    const h2 = makeReliefSup({ clock: () => clock, answered: () => true });
    await h2.sup.ensureSession("workspace:rr", "/tmp/p"); // cold-start restores relief
    const restored = h2.sup.get("workspace:rr")!;
    expect(restored.relief).toEqual({ phase: "distill", seq: 42, startedAt });
    expect(restored.reliefLastAt).toBe(startedAt);
    h2.sup.markPong("workspace:rr");
    await h2.sup.sweep();
    expect(h2.injects).toHaveLength(0); // the carried phase blocks a NEW inject
    const after = h2.sup.get("workspace:rr")!;
    expect(after.relief).toBeUndefined();
    expect(after.freshSessionId).toBeDefined(); // the answered distill still resets

    // The carried min-gap also survives: green conditions do not re-trigger.
    clock += 2000;
    h2.sup.markPong("workspace:rr");
    await h2.sup.sweep();
    expect(h2.injects).toHaveLength(0);
    await h2.sup.shutdown();
  });

  // ── autocompact-thrash alert (context-relief item 2b, 2026-08-13) ──────────
  // Claude Code trips its OWN autocompact circuit-breaker when the context
  // refills to the limit within 3 turns of a compact, 3 times running. Such a
  // lane defeats every cheap guard in the trigger ladder: it writes transcript
  // continuously (so `idleSince` never ages past the idle gate) and it renders
  // "✳ Compacting conversation…" (so parsePaneStatus reads it as busy). Relief
  // therefore never fired on exactly the lane that needed it most. Hence the
  // pane capture moved ABOVE the idle gate, and a thrash hit bypasses both that
  // gate and the busy gate. 2b is ALERT-ONLY — auto-relief is deliberately 2c.
  //
  // The banner is one flat ~250-char constant in the CLI with no box glyphs of
  // its own, so the TUI wraps it; this fixture models the wrapped rendering.
  const RELIEF_THRASH_PANE = [
    "✳ Compacting conversation… (2m 4s · esc to interrupt)",
    "  ⎿  Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous",
    "     compact, 3 times in a row. A file being read or a tool output is likely too large for the",
    "     context window. Try reading in smaller chunks, or use /clear to start fresh.",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent   93% context used",
  ].join("\n");
  const isThrash = (a: string) => /autocompact thrashing/i.test(a);

  test("context-relief: a thrashing lane alerts even though it is busy and never idle", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => RELIEF_THRASH_PANE,
      transcriptMtimeMs: () => clock, // still writing = never ages past the idle gate
    });
    await h.sup.ensureSession("workspace:th", "/tmp/p");
    h.sup.markPong("workspace:th");
    clock += 2000;
    h.sup.markPong("workspace:th");
    await h.sup.sweep();
    expect(h.alerts.filter(isThrash)).toHaveLength(1);
    expect(h.alerts.filter(isThrash)[0]).toContain("Autocompact is thrashing");
    expect(h.injects).toHaveLength(0); // alert-only: no distill, no reset
    await h.sup.shutdown();
  });

  test("context-relief: the thrash alert latches once per episode and re-arms when the banner clears", async () => {
    let clock = 1_000_000;
    let pane = RELIEF_THRASH_PANE;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => pane,
      transcriptMtimeMs: () => clock,
    });
    await h.sup.ensureSession("workspace:th2", "/tmp/p");
    h.sup.markPong("workspace:th2");
    clock += 2000;
    h.sup.markPong("workspace:th2");
    await h.sup.sweep();
    await h.sup.sweep();
    clock += 2000;
    h.sup.markPong("workspace:th2");
    await h.sup.sweep();
    expect(h.alerts.filter(isThrash)).toHaveLength(1); // latched — one per episode

    // Banner gone → the latch re-arms. The still-fresh transcript keeps the
    // ordinary relief trigger blocked, so nothing else fires meanwhile.
    pane = RELIEF_IDLE_PANE_93;
    clock += 2000;
    h.sup.markPong("workspace:th2");
    await h.sup.sweep();
    expect(h.alerts.filter(isThrash)).toHaveLength(1);
    expect(h.injects).toHaveLength(0);

    pane = RELIEF_THRASH_PANE;
    clock += 2000;
    h.sup.markPong("workspace:th2");
    await h.sup.sweep();
    expect(h.alerts.filter(isThrash)).toHaveLength(2);
    await h.sup.shutdown();
  });

  test("context-relief: an owed reply outranks the thrash alert — the SLA owns that lane", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => RELIEF_THRASH_PANE,
      transcriptMtimeMs: () => clock,
      owed: () => clock - 100,
    });
    await h.sup.ensureSession("workspace:th3", "/tmp/p");
    h.sup.markPong("workspace:th3");
    clock += 2000;
    h.sup.markPong("workspace:th3");
    await h.sup.sweep();
    expect(h.alerts.filter(isThrash)).toHaveLength(0);
    await h.sup.shutdown();
  });

  test("context-relief: thrashAlert:false switches the detector off", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => RELIEF_THRASH_PANE,
      transcriptMtimeMs: () => clock,
      contextRelief: {
        enabled: true,
        idleMs: 1000,
        contextPct: 65,
        minGapMs: 100_000,
        distillTimeoutMs: 5_000,
        thrashAlert: false,
      },
    });
    await h.sup.ensureSession("workspace:th4", "/tmp/p");
    h.sup.markPong("workspace:th4");
    clock += 2000;
    h.sup.markPong("workspace:th4");
    await h.sup.sweep();
    expect(h.alerts.filter(isThrash)).toHaveLength(0);
    await h.sup.shutdown();
  });

  // ── autocompact-thrash AUTO-RESET (item 2c, 2026-08-14) ────────────────────
  // 2b alerted and stopped there. Production then showed why that isn't enough:
  // the `main` lane thrashed while OWING a reply for ~47 minutes — the reply-SLA
  // correctly refused to recycle (a recycle --resumes the same oversized context
  // and thrashes again) and nothing else acted, so it took a hand /clear. 2c
  // closes the loop: the same block clocks the episode and resets the lane onto
  // a fresh session once it has thrashed UNBROKEN for thrashResetMs. The reset
  // respawns on a banner-free pane, so the clock re-arms — that is also the rate
  // limit, no separate cooldown field.
  const THRASH_RESET_MS = 10 * 60_000; // DEFAULT_THRASH_RESET_MS

  test("context-relief: a thrashing lane is not reset before the grace elapses", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => RELIEF_THRASH_PANE,
      transcriptMtimeMs: () => clock,
    });
    await h.sup.ensureSession("workspace:tr1", "/tmp/p");
    h.sup.markPong("workspace:tr1");
    clock += 2000;
    h.sup.markPong("workspace:tr1");
    await h.sup.sweep(); // episode starts here

    clock += THRASH_RESET_MS - 1; // one tick short of the grace
    h.sup.markPong("workspace:tr1");
    await h.sup.sweep();
    expect(h.sup.get("workspace:tr1")!.freshSessionId).toBeUndefined();
    expect(h.alerts.filter(isThrash)).toHaveLength(1); // alerted, not rescued
    await h.sup.shutdown();
  });

  test("context-relief: sustained thrashing auto-resets the lane onto a fresh session", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => RELIEF_THRASH_PANE,
      transcriptMtimeMs: () => clock,
    });
    await h.sup.ensureSession("workspace:tr2", "/tmp/p");
    h.sup.markPong("workspace:tr2");
    clock += 2000;
    h.sup.markPong("workspace:tr2");
    await h.sup.sweep();
    // The alert names the plan so the operator knows a rescue is coming.
    expect(h.alerts.filter(isThrash)[0]).toContain("10 分鐘");

    clock += THRASH_RESET_MS;
    h.sup.markPong("workspace:tr2");
    await h.sup.sweep();
    const entry = h.sup.get("workspace:tr2")!;
    expect(entry.freshSessionId).toBeDefined();
    expect(entry.freshSessionId).not.toBe(sessionUuidFor("workspace:tr2"));
    expect(h.statuses.some((s) => s.includes("🌀"))).toBe(true);
    expect(h.statuses.some((s) => s.includes("🌀") && s.includes(" / "))).toBe(true);
    expect(h.injects).toHaveLength(0); // never a distill — a thrashing lane can't answer one
    await h.sup.shutdown();
  });

  test("context-relief: the auto-reset re-arms its own clock — at most one per grace", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => RELIEF_THRASH_PANE,
      transcriptMtimeMs: () => clock,
    });
    await h.sup.ensureSession("workspace:tr3", "/tmp/p");
    h.sup.markPong("workspace:tr3");
    clock += 2000;
    h.sup.markPong("workspace:tr3");
    await h.sup.sweep();
    clock += THRASH_RESET_MS;
    h.sup.markPong("workspace:tr3");
    await h.sup.sweep();
    const first = h.sup.get("workspace:tr3")!.freshSessionId;
    expect(first).toBeDefined();

    // Pane still shows the banner (the respawned lane hasn't repainted yet in
    // this harness), but the clock restarted → no second reset next sweep.
    clock += 2000;
    h.sup.markPong("workspace:tr3");
    await h.sup.sweep();
    expect(h.sup.get("workspace:tr3")!.freshSessionId).toBe(first);
    expect(h.statuses.filter((s) => s.includes("🌀"))).toHaveLength(1);

    // Another FULL grace of unbroken thrashing → a second reset is allowed.
    clock += THRASH_RESET_MS;
    h.sup.markPong("workspace:tr3");
    await h.sup.sweep();
    expect(h.sup.get("workspace:tr3")!.freshSessionId).not.toBe(first);
    expect(h.statuses.filter((s) => s.includes("🌀"))).toHaveLength(2);
    await h.sup.shutdown();
  });

  test("context-relief: a break in the banner re-arms the auto-reset clock", async () => {
    let clock = 1_000_000;
    let pane = RELIEF_THRASH_PANE;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => pane,
      transcriptMtimeMs: () => clock,
    });
    await h.sup.ensureSession("workspace:tr4", "/tmp/p");
    h.sup.markPong("workspace:tr4");
    clock += 2000;
    h.sup.markPong("workspace:tr4");
    await h.sup.sweep();
    clock += THRASH_RESET_MS - 60_000; // 9 minutes into the episode
    h.sup.markPong("workspace:tr4");
    await h.sup.sweep();
    expect(h.sup.get("workspace:tr4")!.freshSessionId).toBeUndefined();

    // Banner clears for one sweep — the episode is over, whatever it accrued.
    pane = RELIEF_IDLE_PANE_93;
    clock += 2000;
    h.sup.markPong("workspace:tr4");
    await h.sup.sweep();

    // A new episode starts from zero: another 9 minutes still must not reset. If
    // the clock had carried the first episode's 9 minutes it would fire here.
    pane = RELIEF_THRASH_PANE;
    clock += 2000;
    h.sup.markPong("workspace:tr4");
    await h.sup.sweep();
    clock += THRASH_RESET_MS - 60_000;
    h.sup.markPong("workspace:tr4");
    await h.sup.sweep();
    expect(h.sup.get("workspace:tr4")!.freshSessionId).toBeUndefined();
    expect(h.injects).toHaveLength(0);
    await h.sup.shutdown();
  });

  test("context-relief: thrashResetMs:0 keeps the alert but never auto-resets", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => RELIEF_THRASH_PANE,
      transcriptMtimeMs: () => clock,
      contextRelief: {
        enabled: true,
        idleMs: 1000,
        contextPct: 65,
        minGapMs: 100_000,
        distillTimeoutMs: 5_000,
        thrashResetMs: 0,
      },
    });
    await h.sup.ensureSession("workspace:tr5", "/tmp/p");
    h.sup.markPong("workspace:tr5");
    clock += 2000;
    h.sup.markPong("workspace:tr5");
    await h.sup.sweep();
    expect(h.alerts.filter(isThrash)).toHaveLength(1);
    expect(h.alerts.filter(isThrash)[0]).toContain("/clear"); // asks for a hand instead

    clock += THRASH_RESET_MS * 2; // twice the default grace, still nothing
    h.sup.markPong("workspace:tr5");
    await h.sup.sweep();
    expect(h.sup.get("workspace:tr5")!.freshSessionId).toBeUndefined();
    expect(h.statuses.some((s) => s.includes("🌀"))).toBe(false);
    await h.sup.shutdown();
  });

  test("context-relief: an OWED thrashing lane still auto-resets (the SLA can only hold)", async () => {
    let clock = 1_000_000;
    const h = makeReliefSup({
      clock: () => clock,
      pane: () => RELIEF_THRASH_PANE,
      transcriptMtimeMs: () => clock,
      owed: () => clock - 100, // owing, but far too fresh to breach the SLA
    });
    await h.sup.ensureSession("workspace:tr6", "/tmp/p");
    h.sup.markPong("workspace:tr6");
    clock += 2000;
    h.sup.markPong("workspace:tr6");
    await h.sup.sweep();
    clock += THRASH_RESET_MS;
    h.sup.markPong("workspace:tr6");
    await h.sup.sweep();
    const entry = h.sup.get("workspace:tr6")!;
    expect(entry.freshSessionId).toBeDefined(); // the case that took a hand /clear
    expect(h.alerts.filter(isThrash)).toHaveLength(0); // narration stays the SLA's
    await h.sup.shutdown();
  });
});

// #84: recycleReasonCategory collapses the (timing/count-embedding, "(sweep)"-
// suffixed) raw recycle reasons to one stable bucket per MECHANISM — the unit
// the tally counts. Pure, so it is asserted directly.
test("#84: recycleReasonCategory buckets each known recycle reason to a stable category", () => {
  expect(recycleReasonCategory("reply-SLA breach (sweep)")).toBe("reply-sla");
  expect(recycleReasonCategory("connect timeout (no hello)")).toBe("connect-timeout");
  expect(recycleReasonCategory("cold-start hang (no hello) (sweep)")).toBe("connect-timeout");
  expect(recycleReasonCategory("spawn died (sweep)")).toBe("connect-timeout");
  expect(recycleReasonCategory("shim disconnected — conn lost (sweep)")).toBe("conn-count");
  expect(recycleReasonCategory("shim wedged — no pong (sweep)")).toBe("pong-wedge");
  expect(recycleReasonCategory("silent 283s (>= 3 missed pongs)")).toBe("heartbeat");
  expect(recycleReasonCategory("relay prompt unanswered (sweep)")).toBe("relay-timeout");
  expect(recycleReasonCategory("tmux session died (sweep)")).toBe("tmux-died");
  expect(recycleReasonCategory("user /reset")).toBe("manual");
  expect(recycleReasonCategory("operator /recycle")).toBe("manual");
  // A context-relief reset rides resetLane (manual machinery) but is AUTOMATED —
  // its own bucket keeps the operator-action evidence honest.
  expect(recycleReasonCategory("context-relief reset")).toBe("context-relief");
  // Same for the model_cooldown hop along fallbackChain (2026-09-23).
  expect(recycleReasonCategory("model_cooldown hop to gpt-6-sol (sweep)")).toBe("model-hop");
  // …and the auth_unavailable hop off Claude (2026-09-26).
  expect(recycleReasonCategory("auth_unavailable hop to gpt-6-sol (sweep)")).toBe("model-hop");
  // …and the usage-policy auto-reset (2026-09-28).
  expect(recycleReasonCategory("usage-policy refusal auto-reset")).toBe("policy-refusal");
  // …and every rung of the unknown-error recovery ladder (2026-09-28) — the hop
  // too, even though its target text reads like a model hop.
  expect(recycleReasonCategory("recovery-ladder fresh reset (sweep)")).toBe("recovery-ladder");
  expect(recycleReasonCategory("recovery-ladder quarantine reset (sweep)")).toBe("recovery-ladder");
  expect(recycleReasonCategory("recovery-ladder hop to claude-sonnet-5 (sweep)")).toBe("recovery-ladder");
  expect(recycleReasonCategory("some novel wedge nobody bucketed")).toBe("other");
});

test("hasInteractiveSelector matches known blocking prompts, not normal output", () => {
  expect(hasInteractiveSelector("❯ 1. Yes\n  2. Not now\nEnter to confirm · Esc to cancel")).toBe(true);
  expect(hasInteractiveSelector("Do you trust the files in this folder? (y/n)")).toBe(true);
  expect(hasInteractiveSelector("Press Enter to continue")).toBe(true);
  expect(hasInteractiveSelector("Reading file, recalled 1 memory\n⏺ done")).toBe(false);
  expect(hasInteractiveSelector("")).toBe(false);
  expect(hasInteractiveSelector("Options:\n1. Yes, do the thing\n2. No, skip it")).toBe(false);
  expect(
    hasInteractiveSelector("the installer printed (y/n) earlier in the log\nthen continued building")
  ).toBe(false);
});

// ── parseSelectorOptions ──────────────────────────────────────────────────────

test("parseSelectorOptions: real fixture with ❯ cursor yields 2 numbered options, enter:false", () => {
  const pane =
    "❯ 1. Yes, use my browser\n  2. No, keep browser tools off\nEnter to confirm · Esc to keep browser tools off";
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options).toHaveLength(2);
  expect(result!.options[0]).toEqual({ label: "Yes, use my browser", keys: "1", enter: false });
  expect(result!.options[1]).toEqual({ label: "No, keep browser tools off", keys: "2", enter: false });
});

test("parseSelectorOptions: plain numbered lines without ❯ cursor → 2 options, keys 1/2, enter:false", () => {
  const pane = "1. Yes\n2. No";
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options).toHaveLength(2);
  expect(result!.options[0]).toEqual({ label: "Yes", keys: "1", enter: false });
  expect(result!.options[1]).toEqual({ label: "No", keys: "2", enter: false });
});

test("parseSelectorOptions: blank lines between question and options keep the prompt (regression 2026-08-29)", () => {
  // Claude Code's custom-API-key dialog spaces its question away from the
  // options. Breaking the upward walk on the first blank produced a bare
  // "Choose an option", which a human cannot answer; the prompt sat unanswered
  // and the lane burned all 5 spawns into an open circuit breaker.
  const pane = [
    "",
    "  Detected a custom API key in your environment",
    "",
    "  ANTHROPIC_API_KEY: sk-ant-...EXAMPLENOTREALKEYTAIL",
    "",
    "  Do you want to use this API key?",
    "",
    "    1. Yes",
    "  \u276f 2. No (recommended)",
    "",
    "  Enter to confirm \u00b7 Esc to cancel",
    "",
  ].join("\n");
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.prompt).toContain("Detected a custom API key");
  expect(result!.prompt).toContain("Do you want to use this API key?");
  expect(result!.prompt).not.toBe("Choose an option");
  expect(result!.options.map((o) => o.label)).toEqual(["Yes", "No (recommended)"]);
});

test("parseSelectorOptions: a 2+ blank run stops the prompt walk (no unrelated pane text glued on)", () => {
  const pane = [
    "  UNRELATED CHAT OUTPUT",
    "",
    "",
    "  Do you want to proceed?",
    "",
    "    1. Yes",
    "  \u276f 2. No",
  ].join("\n");
  const result = parseSelectorOptions(pane);
  expect(result!.prompt).toBe("Do you want to proceed?");
});

test("parseSelectorOptions: a long command does not push the question out of the prompt (regression 2026-09-05)", () => {
  // A bash permission dialog puts the command ABOVE the question, so a
  // head-first cap spent the whole budget on the command and surfaced 300
  // chars of raw ffmpeg with no question attached — the user saw an
  // unanswerable wall of paths. The tail is what has to survive.
  const cmd =
    'ffmpeg -y -loglevel error -i /tmp/azure-tts/sinji_1.wav -b:a 96k "/tmp/ab2/1-sinji-now.mp3" ' +
    'ffmpeg -y -loglevel error -i /tmp/azure-tts/zh-HK-HiuMaanNeural_1.wav -b:a 96k "/tmp/ab2/2-azure-HiuMaan-female.mp3" ' +
    'ffmpeg -y -loglevel error -i /tmp/azure-tts/zh-HK-WanLungNeural_1.wav -b:a 96k "/tmp/ab2/3-azure-WanLung-male.mp3" ' +
    'ffmpeg -y -loglevel error -i /tmp/azure-tts/zh-HK-HiuGaaiNeural_1.wav -b:a 96k "/tmp/ab2/4-azure-HiuGaai-female.mp3"';
  const pane = [
    "  Bash command",
    "",
    `  ${cmd}`,
    "  Convert the Azure TTS samples to mp3 for A/B comparison",
    "",
    "  Do you want to proceed?",
    "",
    "  \u276f 1. Yes",
    "    2. Yes, and don't ask again for similar commands in /Users/x",
    "    3. No",
  ].join("\n");
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.prompt).toContain("Do you want to proceed?");
  expect(result!.prompt).toContain("Convert the Azure TTS samples");
  expect(result!.options.map((o) => o.keys)).toEqual(["1", "2", "3"]);
});

test("parseSelectorOptions: over-long prompt elides the HEAD and keeps the question", () => {
  const pane = [
    `  ${"x".repeat(1200)}`,
    "  Do you want to proceed?",
    "",
    "  \u276f 1. Yes",
    "    2. No",
  ].join("\n");
  const result = parseSelectorOptions(pane);
  expect(result!.prompt.startsWith("… ")).toBe(true);
  expect(result!.prompt).toContain("Do you want to proceed?");
  expect(result!.prompt.length).toBeLessThanOrEqual(702);
});

test("parseSelectorOptions: (y/n) line → Yes/No with enter:true", () => {
  const pane = "Are you sure you want to proceed with building the project (y/n)";
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options).toEqual([
    { label: "Yes", keys: "y", enter: true },
    { label: "No", keys: "n", enter: true },
  ]);
  expect(result!.prompt).toBe("Are you sure you want to proceed with building the project (y/n)");
});

test("parseSelectorOptions: Press Enter to continue → 1 option, keys '', enter:true", () => {
  const pane = "Press Enter to continue";
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options).toHaveLength(1);
  expect(result!.options[0]).toEqual({ label: "Continue ⏎", keys: "", enter: true });
  expect(result!.prompt).toBe("Press Enter to continue");
});

test("parseSelectorOptions: plain prose → null", () => {
  expect(parseSelectorOptions("Reading file, recalled 1 memory\n⏺ done")).toBeNull();
  expect(parseSelectorOptions("")).toBeNull();
  expect(parseSelectorOptions("Running tests... 3 passed")).toBeNull();
});

test("parseSelectorOptions: menu with 11 options → capped at 9 (keys 1..9)", () => {
  const lines = Array.from({ length: 11 }, (_, i) => `${i + 1}. Option ${i + 1}`).join("\n");
  const pane = `Pick one:\n${lines}`;
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options).toHaveLength(9);
  expect(result!.options[0].keys).toBe("1");
  expect(result!.options[8].keys).toBe("9");
});

test("parseSelectorOptions: invariant — every numbered option in fixture-1 has enter === false", () => {
  const pane =
    "❯ 1. Yes, use my browser\n  2. No, keep browser tools off\nEnter to confirm · Esc to keep browser tools off";
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  for (const opt of result!.options) {
    expect(opt.enter).toBe(false);
  }
});

test("#74: chat noise with its own numbered list above a real ❯ selector — buttons come from the cursor block", () => {
  const pane = [
    "Here are your options going forward:",
    "1. Refactor the parser",
    "2. Add a test harness",
    "3. Ship as-is",
    "",
    "Do you want to proceed?",
    "❯ 1. Yes",
    "  2. Not now",
    "Enter to confirm · Esc to cancel",
  ].join("\n");
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options).toHaveLength(2); // NOT the 3-item chat list
  expect(result!.options[0].label).toBe("Yes");
  expect(result!.options[1].label).toBe("Not now");
});

test("#74: stale 'press Enter to continue' in prose ABOVE the tail cannot hijack a bottom numbered selector", () => {
  const filler = Array.from({ length: 15 }, (_, i) => `log line ${i}`);
  const pane = [
    "the installer said press Enter to continue, which I did",
    ...filler,
    "Pick one:",
    "1. Alpha",
    "2. Beta",
  ].join("\n");
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options.map((o) => o.label)).toEqual(["Alpha", "Beta"]);
});

test("#74: without a cursor, the LAST numbered run wins (selector renders at the pane bottom)", () => {
  const pane = [
    "1. an old list in chat",
    "2. that scrolled past",
    "some prose in between breaking the run",
    "1. Yes",
    "2. Not now",
  ].join("\n");
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options.map((o) => o.label)).toEqual(["Yes", "Not now"]);
});

test("#74/#8: bordered dialog lines (│ ❯ 1. Yes │) parse as options", () => {
  const pane = [
    "╭──────────────────────────────╮",
    "│ Do you trust this folder?    │",
    "│ ❯ 1. Yes, proceed            │",
    "│   2. No, exit                │",
    "╰──────────────────────────────╯",
  ].join("\n");
  const result = parseSelectorOptions(pane);
  expect(result).not.toBeNull();
  expect(result!.options).toHaveLength(2);
  expect(result!.options[0]).toEqual({ label: "Yes, proceed", keys: "1", enter: false });
  expect(result!.options[1]).toEqual({ label: "No, exit", keys: "2", enter: false });
  expect(result!.prompt).toContain("Do you trust this folder?");
});

describe("process-tree helpers (memory guard + lane teardown)", () => {
  test("claudeCommandTreeRoots: outermost Bash-tool shells only, cycle- and gap-safe", () => {
    const rows: ProcRow[] = [
      { pid: 4242, ppid: 1, pgid: 4242, command: "/Users/x/.local/bin/claude --resume x" },
      { pid: 5000, ppid: 4242, pgid: 5000, command: snapshotShell("bash run.sh") },
      { pid: 5001, ppid: 5000, pgid: 5000, command: "bash run.sh" },
      // A snapshot shell under another one's command is part of that tree.
      { pid: 5002, ppid: 5001, pgid: 5000, command: snapshotShell("ls") },
      // Orphaned (claude gone): reparented to launchd, still a root.
      { pid: 6000, ppid: 1, pgid: 6000, command: snapshotShell("ugrep -r x .") },
      // Parent missing from the snapshot (exited between fork and ps).
      { pid: 7000, ppid: 6999, pgid: 7000, command: snapshotShell("sleep 9") },
      // A ppid cycle (pid reuse mid-ps) must not hang the walk.
      { pid: 8000, ppid: 8001, pgid: 8000, command: "bash a" },
      { pid: 8001, ppid: 8000, pgid: 8000, command: "bash b" },
      { pid: 8002, ppid: 8000, pgid: 8002, command: snapshotShell("true") },
    ];
    expect(claudeCommandTreeRoots(rows)).toEqual([5000, 6000, 7000, 8002]);
  });

  test("parsePsTable: pid/ppid/pgid + the full command, junk lines dropped", () => {
    const out = [
      "    1     0     1 /sbin/launchd",
      "",
      "  527     1   527 /usr/libexec/logd -x  --flag",
      "garbage line",
      "  900     1   900",
      "  901   900   900 ",
    ].join("\n");
    expect(parsePsTable(out)).toEqual([
      { pid: 1, ppid: 0, pgid: 1, command: "/sbin/launchd" },
      { pid: 527, ppid: 1, pgid: 527, command: "/usr/libexec/logd -x  --flag" },
      { pid: 900, ppid: 1, pgid: 900, command: "" },
      { pid: 901, ppid: 900, pgid: 900, command: "" },
    ]);
  });

  test("parseTopMem: macOS top's MEM column in bytes (K/M/G suffixes, +/- trend marks)", () => {
    const out = [
      "  100 5G", // before the header: top's summary lines, never a process row
      "PID    MEM",
      "527    9665K",
      "8123   12G+",
      "44     1.5M-",
      "7      512B",
      "9      2048",
      "x      1K",
    ].join("\n");
    const mem = parseTopMem(out);
    expect(mem.get(527)).toBe(9_896_960);
    expect(mem.get(8123)).toBe(12_884_901_888);
    expect(mem.get(44)).toBe(1_572_864);
    expect(mem.get(7)).toBe(512);
    expect(mem.get(9)).toBe(2048);
    expect(mem.has(100)).toBe(false);
    expect(mem.size).toBe(5);
  });

  test("argv0Summary: basenames only, counted, capped", () => {
    const rows: ProcRow[] = [
      { pid: 10, ppid: 1, pgid: 10, command: "/bin/zsh -c x" },
      { pid: 11, ppid: 10, pgid: 10, command: "ugrep -r a ." },
      { pid: 12, ppid: 10, pgid: 10, command: "/usr/bin/ugrep -r b ." },
      { pid: 13, ppid: 10, pgid: 10, command: "" },
    ];
    expect(argv0Summary(rows, [10, 11, 12, 13, 99])).toBe("zsh, ugrep×2, ?");

    const many: ProcRow[] = Array.from({ length: 10 }, (_, i) => ({
      pid: 20 + i,
      ppid: 1,
      pgid: 20,
      command: `/bin/cmd${i}`,
    }));
    expect(
      argv0Summary(
        many,
        many.map((r) => r.pid)
      )
    ).toBe("cmd0, cmd1, cmd2, cmd3, cmd4, cmd5, cmd6, cmd7, …");

    const long: ProcRow[] = [{ pid: 30, ppid: 1, pgid: 30, command: `/opt/${"a".repeat(40)} --x` }];
    expect(argv0Summary(long, [30])).toBe("a".repeat(32));
  });
});
