import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLaneAllowedForUser } from "./user-lanes";

// config.ts now resolves its filesystem paths lazily via `src/paths.ts` helpers,
// so we only need to chdir before the first call (not before module load). We
// still do the chdir in beforeAll for clarity, and reloadSettings() is used to
// bypass the in-memory `cached` Settings object between tests whenever the
// on-disk settings.json changes.

const ORIG_CWD = process.cwd();
const TEMP_DIR = join(tmpdir(), `hermes-config-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const HERMES_DIR = join(TEMP_DIR, ".claude", "hermes");
const SETTINGS_FILE = join(HERMES_DIR, "settings.json");

let config: typeof import("./config");

beforeAll(async () => {
  await mkdir(HERMES_DIR, { recursive: true });
  process.chdir(TEMP_DIR);
  config = await import("./config");
});

afterAll(async () => {
  process.chdir(ORIG_CWD);
  await rm(TEMP_DIR, { recursive: true, force: true });
});

afterEach(async () => {
  // Remove the settings file between tests so each test starts clean. The
  // module-level `cached` Settings object is refreshed by calling
  // reloadSettings() (or a fresh loadSettings after a deletion + rewrite).
  await rm(SETTINGS_FILE, { force: true });
});

describe("central model mapping", () => {
  test("normalizes logical keys and trims backend ids", async () => {
    await writeSettings(
      JSON.stringify({ modelMapping: { " OPUS ": " gpt-6.1-sol ", fable: "gpt-6-astra" } })
    );
    const settings = await config.reloadSettings();
    expect(settings.modelMapping).toEqual({ opus: "gpt-6.1-sol", fable: "gpt-6-astra" });
  });

  test("mapping is absent by default", async () => {
    await writeSettings("{}");
    expect((await config.reloadSettings()).modelMapping).toBeUndefined();
  });

  test("malformed explicit mapping fails configuration loading", async () => {
    for (const modelMapping of [[], "opus", { opus: "" }, { opus: 7 }, { " ": "gpt-6.1-sol" }]) {
      await writeSettings(JSON.stringify({ modelMapping }));
      await expect(config.reloadSettings()).rejects.toThrow("modelMapping");
    }
  });
});

async function writeSettings(raw: string): Promise<void> {
  await writeFile(SETTINGS_FILE, raw);
}

describe("resolvePrompt", () => {
  test("returns literal string when prompt is plain text", async () => {
    expect(await config.resolvePrompt("hello world")).toBe("hello world");
  });

  test("does NOT treat plain prose ending in '.md' as a file path", async () => {
    // Old implementation would silently try to read "some-file.md" from cwd.
    // New contract: only the explicit @file: prefix triggers a read.
    expect(await config.resolvePrompt("see some-file.md for details")).toBe("see some-file.md for details");
  });

  test("does NOT treat a bare 'some.md' string as a file path", async () => {
    // Without the @file: prefix this is a literal, even if it happens to look
    // like a path.
    expect(await config.resolvePrompt("  some.md  ")).toBe("some.md");
  });

  test("reads prompt file contents only when the @file: prefix is used", async () => {
    const fixtureRel = "fixture.md";
    const fixtureAbs = join(TEMP_DIR, fixtureRel);
    await writeFile(fixtureAbs, "prompt body");
    try {
      expect(await config.resolvePrompt(`@file:${fixtureRel}`)).toBe("prompt body");
    } finally {
      await rm(fixtureAbs, { force: true });
    }
  });

  test("rejects absolute paths under @file: — refuses to read outside cwd", async () => {
    const fixtureAbs = join(TEMP_DIR, "abs-fixture.md");
    await writeFile(fixtureAbs, "should not be read");
    try {
      // Absolute paths (even ones that happen to resolve inside cwd) are not
      // accepted — the caller cannot bypass directory scoping with an absolute.
      const result = await config.resolvePrompt(`@file:${fixtureAbs}`);
      expect(result).not.toBe("should not be read");
      expect(result).toContain("@file:");
    } finally {
      await rm(fixtureAbs, { force: true });
    }
  });

  test("rejects paths containing `..` segments", async () => {
    const result = await config.resolvePrompt("@file:../escape.md");
    expect(result).toContain("@file:");
  });

  test("rejects paths that resolve outside cwd even without a literal '..'", async () => {
    // Construct a path that tries to escape via trailing ../ after a segment.
    const sneaky = "@file:legit/../../escape.md";
    const result = await config.resolvePrompt(sneaky);
    expect(result).toContain("@file:");
  });

  test("missing file under @file: falls back to the trimmed literal", async () => {
    expect(await config.resolvePrompt("@file:does-not-exist.md")).toBe("@file:does-not-exist.md");
  });
});

describe("loadSettings / reloadSettings", () => {
  test("returns defaults after initConfig on a fresh cwd", async () => {
    await config.initConfig();
    const settings = await config.reloadSettings();

    expect(settings.heartbeat.enabled).toBe(false);
    expect(settings.security.level).toBe("moderate");
    expect(settings.telegram.token).toBe("");
    expect(settings.telegram.allowedUserIds).toEqual([]);
    expect(settings.discord.token).toBe("");
    expect(settings.discord.allowedUserIds).toEqual([]);
  });

  test("invalid security.level falls back to 'moderate'", async () => {
    await writeSettings(
      JSON.stringify({
        security: { level: "bogus", allowedTools: [], disallowedTools: [] },
      })
    );
    const settings = await config.reloadSettings();
    expect(settings.security.level).toBe("moderate");
  });

  test("preserves Discord snowflake precision for values above Number.MAX_SAFE_INTEGER", async () => {
    // Both IDs exceed Number.MAX_SAFE_INTEGER (9007199254740992) and would be
    // mangled by a naive JSON.parse. The extractDiscordUserIds regex reads
    // them as strings directly from the raw JSON text.
    const rawText = `{
  "discord": {
    "token": "",
    "allowedUserIds": [1234567890123456789, 9999999999999999999],
    "listenChannels": []
  }
}
`;
    await writeSettings(rawText);
    const settings = await config.reloadSettings();

    expect(settings.discord.allowedUserIds).toContain("1234567890123456789");
    expect(settings.discord.allowedUserIds).toContain("9999999999999999999");
    // Guard against float-mangled variants sneaking in.
    for (const id of settings.discord.allowedUserIds) {
      expect(typeof id).toBe("string");
    }
  });

  test("parses discord.channelDirectories, dropping non-string values, defaulting to {}", async () => {
    await writeSettings(`{
  "discord": {
    "token": "",
    "channelDirectories": {
      "111": "/tmp/projectA",
      "222": "/tmp/projectB",
      "333": 12345
    }
  }
}
`);
    const settings = await config.reloadSettings();
    expect(settings.discord.channelDirectories).toEqual({
      "111": "/tmp/projectA",
      "222": "/tmp/projectB",
    });

    await writeSettings(`{ "discord": { "token": "" } }`);
    const defaults = await config.reloadSettings();
    expect(defaults.discord.channelDirectories).toEqual({});
  });

  test("parses discord.listenChannels and streamChannels as string arrays, defaulting to []", async () => {
    await writeSettings(
      JSON.stringify({
        discord: {
          token: "",
          listenChannels: ["111222333444555666", "777888999000111222"],
          streamChannels: ["aaa111bbb222ccc333", "ddd444eee555fff666"],
        },
      })
    );
    const settings = await config.reloadSettings();
    expect(settings.discord.listenChannels).toEqual(["111222333444555666", "777888999000111222"]);
    expect(settings.discord.streamChannels).toEqual(["aaa111bbb222ccc333", "ddd444eee555fff666"]);

    await writeSettings(`{ "discord": { "token": "" } }`);
    const defaults = await config.reloadSettings();
    expect(defaults.discord.listenChannels).toEqual([]);
    expect(defaults.discord.streamChannels).toEqual([]);
  });

  test("streamOptOut parses for discord and telegram, defaults to [], and keeps unquoted 64-bit ids exact", async () => {
    await writeSettings(
      `{ "discord": { "token": "", "streamOptOut": [9876543210987654321, "111"] }, "telegram": { "streamOptOut": [-1001234567890] } }`
    );
    const s = await config.reloadSettings();
    expect(s.discord.streamOptOut).toEqual(["9876543210987654321", "111"]);
    expect(s.telegram.streamOptOut).toEqual(["-1001234567890"]);
    await writeSettings(`{ "discord": { "token": "" } }`);
    const d = await config.reloadSettings();
    expect(d.discord.streamOptOut).toEqual([]);
    expect(d.telegram.streamOptOut).toEqual([]);
  });

  test("preserves discord/telegram streamChannels + listenChannels snowflake precision for unquoted 19-digit ids (#81)", async () => {
    // 19-digit channel ids exceed Number.MAX_SAFE_INTEGER (2^53 ≈ 9.0e15).
    // Unquoted in settings.json, JSON.parse float-mangles them; a plain
    // map(String) then stringifies the WRONG number → the feed never arms /
    // the channel never listens, with zero diagnostics (#81). Raw-source
    // extraction reads the digits verbatim from the JSON text instead.
    // channelDirectories is placed FIRST to exercise brace-balanced block
    // scoping (a naive non-greedy regex truncates at its nested `}`).
    const rawText = `{
  "discord": {
    "token": "",
    "channelDirectories": { "111": "/tmp/a" },
    "listenChannels": [1234567890123456789],
    "streamChannels": [9876543210987654321]
  },
  "telegram": {
    "token": "",
    "allowedUserIds": [42],
    "streamChannels": [1122334455667788990]
  }
}
`;
    await writeSettings(rawText);
    const settings = await config.reloadSettings();

    expect(settings.discord.listenChannels).toContain("1234567890123456789");
    expect(settings.discord.streamChannels).toContain("9876543210987654321");
    expect(settings.telegram.streamChannels).toContain("1122334455667788990");
    // No float-mangled variant snuck through.
    expect(settings.discord.listenChannels).not.toContain("1234567890123456800");
  });

  test("parses top-level effort only for valid levels, else undefined", async () => {
    await writeSettings(`{ "effort": "max" }`);
    expect((await config.reloadSettings()).effort).toBe("max");
    await writeSettings(`{ "effort": "xhigh" }`);
    expect((await config.reloadSettings()).effort).toBe("xhigh");
    await writeSettings(`{ "effort": "turbo" }`);
    expect((await config.reloadSettings()).effort).toBeUndefined();
    await writeSettings(`{}`);
    expect((await config.reloadSettings()).effort).toBeUndefined();
  });

  test("plugins.preflightOnStart defaults to false (off unless explicitly enabled)", async () => {
    await config.initConfig();
    const settings = await config.reloadSettings();
    expect(settings.plugins.preflightOnStart).toBe(false);
  });

  test("fresh init defaults learning.captureCandidateSkills to true", async () => {
    await config.initConfig();
    const settings = await config.reloadSettings();
    const raw = JSON.parse(await Bun.file(SETTINGS_FILE).text());

    expect(raw.learning?.captureCandidateSkills).toBe(true);
    expect(settings.learning?.captureCandidateSkills).toBe(true);
  });

  test("plugins.preflightOnStart=true is honored from settings.json", async () => {
    await writeSettings(JSON.stringify({ plugins: { preflightOnStart: true } }));
    const settings = await config.reloadSettings();
    expect(settings.plugins.preflightOnStart).toBe(true);
  });

  test("plugins.preflightOnStart falls back to false on a non-boolean value", async () => {
    await writeSettings(JSON.stringify({ plugins: { preflightOnStart: "yes" } }));
    const settings = await config.reloadSettings();
    expect(settings.plugins.preflightOnStart).toBe(false);
  });

  test("telegram config parses groupDirectories + useBrokerSessions", async () => {
    await writeSettings(
      JSON.stringify({
        telegram: {
          token: "t",
          allowedUserIds: [1],
          groupDirectories: { "-100": "/p/proj" },
          useBrokerSessions: true,
        },
      })
    );
    await config.reloadSettings();
    const cfg = config.getSettings().telegram;
    expect(cfg.groupDirectories).toEqual({ "-100": "/p/proj" });
    expect(cfg.useBrokerSessions).toBe(true);
  });

  test("telegram config parses respondToAllGroupMessages (default false)", async () => {
    await writeSettings(
      JSON.stringify({
        telegram: { token: "t", allowedUserIds: [1], respondToAllGroupMessages: true },
      })
    );
    await config.reloadSettings();
    expect(config.getSettings().telegram.respondToAllGroupMessages).toBe(true);

    // Absent / non-boolean → false (fail-safe to the conservative mention gate)
    await writeSettings(JSON.stringify({ telegram: { token: "t", allowedUserIds: [1] } }));
    await config.reloadSettings();
    expect(config.getSettings().telegram.respondToAllGroupMessages).toBe(false);
  });

  test("telegram.groupRespondToAll: per-group override parses in BOTH directions (default {})", async () => {
    // The whole point of the map: one group can be in same-brain mode while the
    // others keep the mention gate — and with the global flag ON, one group can
    // be pulled back OUT. Both directions live in the same map.
    await writeSettings(
      JSON.stringify({
        telegram: {
          token: "t",
          allowedUserIds: [1],
          respondToAllGroupMessages: true,
          groupRespondToAll: { "-100": false, "-200": true },
        },
      })
    );
    await config.reloadSettings();
    expect(config.getSettings().telegram.groupRespondToAll).toEqual({ "-100": false, "-200": true });

    // Absent → {} (nobody overridden; the global flag decides everyone)
    await writeSettings(JSON.stringify({ telegram: { token: "t", allowedUserIds: [1] } }));
    await config.reloadSettings();
    expect(config.getSettings().telegram.groupRespondToAll).toEqual({});
  });

  test('telegram.groupRespondToAll drops non-boolean values (a typo\'d "true" must NOT flip a group)', async () => {
    await writeSettings(
      JSON.stringify({
        telegram: {
          token: "t",
          allowedUserIds: [1],
          groupRespondToAll: { "-100": "true", "-200": 1, "-300": null, "-400": true },
        },
      })
    );
    await config.reloadSettings();
    // Only the real boolean survives; the rest fall through to the global flag.
    expect(config.getSettings().telegram.groupRespondToAll).toEqual({ "-400": true });

    // Wrong shape entirely → {} rather than a crash.
    await writeSettings(
      JSON.stringify({ telegram: { token: "t", allowedUserIds: [1], groupRespondToAll: ["-100"] } })
    );
    await config.reloadSettings();
    expect(config.getSettings().telegram.groupRespondToAll).toEqual({});
  });

  test("scoped legacy groups parse fail closed including malformed policy", async () => {
    await writeSettings(
      JSON.stringify({
        telegram: {
          token: "fake",
          allowedUserIds: [999],
          legacyBots: [
            {
              token: "fake-a",
              cwd: "/a",
              allowedUserIds: [],
              groupAllowedUserIds: {
                "-100": [101, "103"],
                "-200": "invalid",
                "-300": [null, true, 0, -1, 1.5, "bad"],
                "101": [101],
              },
            },
            { token: "fake-b", cwd: "/b", groupAllowedUserIds: null },
          ],
        },
      })
    );
    await config.reloadSettings();
    expect(config.getSettings().telegram.legacyBots).toEqual([
      {
        token: "fake-a",
        cwd: "/a",
        allowedUserIds: [],
        groupAllowedUserIds: { "-100": [101, 103], "-200": [], "-300": [] },
      },
      { token: "fake-b", cwd: "/b", groupAllowedUserIds: {} },
    ]);
  });

  test("scoped legacy DM ids reject coercions and group ids", async () => {
    await writeSettings(
      JSON.stringify({
        telegram: {
          token: "fake",
          allowedUserIds: [999],
          legacyBots: [
            {
              token: "fake-scoped",
              cwd: "/a",
              groupAllowedUserIds: {},
              allowedUserIds: [101, "102", true, null, 0, -100, 1.5, "bad"],
            },
          ],
        },
      })
    );
    await config.reloadSettings();
    expect(config.getSettings().telegram.legacyBots?.[0]?.allowedUserIds).toEqual([101, 102]);
  });

  test("telegram.legacyBots parses valid entries (token+cwd required, label/allowedUserIds optional)", async () => {
    await writeSettings(
      JSON.stringify({
        telegram: {
          token: "main-token",
          allowedUserIds: [1],
          legacyBots: [
            { token: " tok-a ", cwd: "/p/projA", label: "teamA", allowedUserIds: [11, "22"] },
            { token: "tok-b", cwd: "/p/projB" },
          ],
        },
      })
    );
    await config.reloadSettings();
    const bots = config.getSettings().telegram.legacyBots;
    expect(bots).toEqual([
      { token: "tok-a", cwd: "/p/projA", label: "teamA", allowedUserIds: [11, 22] },
      { token: "tok-b", cwd: "/p/projB" },
    ]);
  });

  test("telegram.legacyBots drops invalid entries silently (missing/empty token or cwd, non-objects)", async () => {
    await writeSettings(
      JSON.stringify({
        telegram: {
          token: "main-token",
          allowedUserIds: [1],
          legacyBots: [
            { token: "", cwd: "/p/projA" }, // empty token
            { token: "tok-b" }, // missing cwd
            { cwd: "/p/projC" }, // missing token
            { token: 42, cwd: "/p/projD" }, // non-string token
            "not-an-object",
            null,
            { token: "tok-ok", cwd: "/p/projOk", allowedUserIds: "nope", label: 7 },
          ],
        },
      })
    );
    await config.reloadSettings();
    // Only the last entry survives; its invalid label/allowedUserIds are dropped.
    expect(config.getSettings().telegram.legacyBots).toEqual([{ token: "tok-ok", cwd: "/p/projOk" }]);
  });

  test("telegram.legacyBots dedupes by cwd — first entry wins (cwd is the routing identity)", async () => {
    // Two bots on one cwd would make egress token resolution ambiguous
    // (resolveEgressBot matches on workspaceKey(cwd) === sessionKey).
    await writeSettings(
      JSON.stringify({
        telegram: {
          token: "main-token",
          allowedUserIds: [1],
          legacyBots: [
            { token: "tok-first", cwd: "/p/shared" },
            { token: "tok-dup", cwd: "/p/shared" },
            { token: "tok-other", cwd: "/p/other" },
          ],
        },
      })
    );
    await config.reloadSettings();
    expect(config.getSettings().telegram.legacyBots).toEqual([
      { token: "tok-first", cwd: "/p/shared" },
      { token: "tok-other", cwd: "/p/other" },
    ]);
  });

  test("telegram.legacyBots defaults to [] when absent or non-array", async () => {
    await writeSettings(JSON.stringify({ telegram: { token: "t", allowedUserIds: [1] } }));
    await config.reloadSettings();
    expect(config.getSettings().telegram.legacyBots).toEqual([]);

    await writeSettings(
      JSON.stringify({ telegram: { token: "t", allowedUserIds: [1], legacyBots: "bogus" } })
    );
    await config.reloadSettings();
    expect(config.getSettings().telegram.legacyBots).toEqual([]);
  });

  test("workingIndicator parses on both platforms (default true, explicit false honored)", async () => {
    // Default-on: the post-final ⏳ must work with zero config (spec 2026-07-19).
    await writeSettings(JSON.stringify({ telegram: { token: "t", allowedUserIds: [1] } }));
    await config.reloadSettings();
    expect(config.getSettings().telegram.workingIndicator).toBe(true);
    expect(config.getSettings().discord.workingIndicator).toBe(true);

    await writeSettings(
      JSON.stringify({
        telegram: { token: "t", allowedUserIds: [1], workingIndicator: false },
        discord: { token: "d", workingIndicator: false },
      })
    );
    await config.reloadSettings();
    expect(config.getSettings().telegram.workingIndicator).toBe(false);
    expect(config.getSettings().discord.workingIndicator).toBe(false);
  });

  test("laneApi parses when complete and drops when partial or absent", async () => {
    // cliproxy flip (2026-07-20): both fields required; trailing slash trimmed.
    await writeSettings(
      JSON.stringify({ laneApi: { baseUrl: " https://cp.example/ ", keychainService: "svc" } })
    );
    await config.reloadSettings();
    expect(config.getSettings().laneApi).toEqual({
      baseUrl: "https://cp.example",
      keychainService: "svc",
    });

    await writeSettings(JSON.stringify({ laneApi: { baseUrl: "https://cp.example" } }));
    await config.reloadSettings();
    expect(config.getSettings().laneApi).toBeUndefined();

    await writeSettings(JSON.stringify({ telegram: { token: "t", allowedUserIds: [] } }));
    await config.reloadSettings();
    expect(config.getSettings().laneApi).toBeUndefined();
  });

  test("laneProviders round-trips and rejects invalid profiles", async () => {
    const profile = {
      baseUrl: " https://api.kimi.ai/coding/ ",
      keychainService: " hermes-kimi-code ",
      models: { "k3.1-pro": " kimi-k3.1-pro " },
    };
    await writeSettings(JSON.stringify({ laneProviders: { kimi: profile } }));
    await config.reloadSettings();
    expect(config.getSettings().laneProviders).toEqual({
      kimi: {
        baseUrl: "https://api.kimi.ai/coding",
        keychainService: "hermes-kimi-code",
        models: { "k3.1-pro": "kimi-k3.1-pro" },
      },
    });

    await writeSettings(JSON.stringify({}));
    await config.reloadSettings();
    expect(config.getSettings().laneProviders).toBeUndefined();

    await writeSettings(JSON.stringify({ laneProviders: { claude: profile } }));
    await expect(config.reloadSettings()).rejects.toThrow(/reserved/i);
  });

  test("reloadSettings bypasses cache and picks up on-disk changes", async () => {
    // Seed an initial settings file and prime the cache via reloadSettings
    // (loadSettings would return whatever a previous test left cached).
    await writeSettings(JSON.stringify({ telegram: { token: "first-token", allowedUserIds: [] } }));
    const first = await config.reloadSettings();
    expect(first.telegram.token).toBe("first-token");

    // Overwrite on disk; a plain loadSettings() should still return the cache.
    await writeSettings(JSON.stringify({ telegram: { token: "second-token", allowedUserIds: [] } }));
    const stillCached = await config.loadSettings();
    expect(stillCached.telegram.token).toBe("first-token");

    const refreshed = await config.reloadSettings();
    expect(refreshed.telegram.token).toBe("second-token");
  });
});

describe("contextRelief config (spec 2026-08-05)", () => {
  test("defaults: enabled, 3h idle, 65%, 24h min-gap, thrash alert on + 10min auto-reset when absent", async () => {
    await writeSettings(`{}`);
    const s = await config.reloadSettings();
    expect(s.contextRelief).toEqual({
      enabled: true,
      idleMs: 3 * 60 * 60_000,
      contextPct: 65,
      minGapMs: 24 * 60 * 60_000,
      thrashAlert: true,
      thrashResetMs: 10 * 60_000,
    });
  });

  test("off-switch: enabled:false honored, other fields keep defaults", async () => {
    await writeSettings(`{"contextRelief": {"enabled": false}}`);
    const s = await config.reloadSettings();
    expect(s.contextRelief?.enabled).toBe(false);
    expect(s.contextRelief?.idleMs).toBe(3 * 60 * 60_000);
    expect(s.contextRelief?.contextPct).toBe(65);
    expect(s.contextRelief?.minGapMs).toBe(24 * 60 * 60_000);
    expect(s.contextRelief?.thrashAlert).toBe(true);
    expect(s.contextRelief?.thrashResetMs).toBe(10 * 60_000);
  });

  test("thrashAlert:false honored on its own (relief itself stays on)", async () => {
    await writeSettings(`{"contextRelief": {"thrashAlert": false}}`);
    const s = await config.reloadSettings();
    expect(s.contextRelief?.thrashAlert).toBe(false);
    expect(s.contextRelief?.enabled).toBe(true);
  });

  test("explicit values honored", async () => {
    await writeSettings(`{"contextRelief": {"idleMs": 600000, "contextPct": 80, "minGapMs": 3600000}}`);
    const s = await config.reloadSettings();
    expect(s.contextRelief).toEqual({
      enabled: true,
      idleMs: 600_000,
      contextPct: 80,
      minGapMs: 3_600_000,
      thrashAlert: true,
      thrashResetMs: 10 * 60_000,
    });
  });

  test("garbage values fall back to defaults (fail-safe)", async () => {
    await writeSettings(
      `{"contextRelief": {"enabled": "yes", "idleMs": "soon", "contextPct": 150, "minGapMs": -5, "thrashAlert": "nope", "thrashResetMs": "eventually"}}`
    );
    const s = await config.reloadSettings();
    expect(s.contextRelief).toEqual({
      enabled: true,
      idleMs: 3 * 60 * 60_000,
      contextPct: 65,
      minGapMs: 24 * 60 * 60_000,
      thrashAlert: true,
      thrashResetMs: 10 * 60_000,
    });
  });

  test("thrashResetMs honored, and 0 means alert-only (not coerced back to the default)", async () => {
    await writeSettings(`{"contextRelief": {"thrashResetMs": 300000}}`);
    expect((await config.reloadSettings()).contextRelief?.thrashResetMs).toBe(300_000);

    // 0 is a REAL setting here ("never auto-reset"), unlike idleMs/minGapMs where
    // 0 is always a mistake — so it must survive the parse.
    await writeSettings(`{"contextRelief": {"thrashResetMs": 0}}`);
    const off = await config.reloadSettings();
    expect(off.contextRelief?.thrashResetMs).toBe(0);
    expect(off.contextRelief?.thrashAlert).toBe(true); // still alerts, just never rescues
  });

  test("a negative thrashResetMs is nonsense and falls back to the default", async () => {
    await writeSettings(`{"contextRelief": {"thrashResetMs": -1}}`);
    const s = await config.reloadSettings();
    expect(s.contextRelief?.thrashResetMs).toBe(10 * 60_000);
  });
});

describe("strictMcpConfig (context-floor item 1)", () => {
  test("defaults to {} — nobody is on the MCP diet unless named", async () => {
    await writeSettings(`{}`);
    expect((await config.reloadSettings()).strictMcpConfig).toEqual({});
  });

  test("opt-in is per-cwd, and false is preserved (an explicit 'not this one')", async () => {
    await writeSettings(
      `{"strictMcpConfig": {"/Users/b/Projects/slim": true, "/Users/b/Projects/fat": false}}`
    );
    const s = await config.reloadSettings();
    expect(s.strictMcpConfig).toEqual({
      "/Users/b/Projects/slim": true,
      "/Users/b/Projects/fat": false,
    });
  });

  test("non-boolean values are dropped, not coerced", async () => {
    // Losing MCP tools is silent (the lane still prints its Channels banner), so a
    // typo'd "true"/1 must never opt a lane in. Drop the entry and leave it fat.
    await writeSettings(
      `{"strictMcpConfig": {"/a": "true", "/b": 1, "/c": null, "/d": {"on": true}, "/e": true}}`
    );
    expect((await config.reloadSettings()).strictMcpConfig).toEqual({ "/e": true });
  });

  test("a non-object strictMcpConfig falls back to {} rather than throwing", async () => {
    await writeSettings(`{"strictMcpConfig": "all"}`);
    expect((await config.reloadSettings()).strictMcpConfig).toEqual({});
  });
});

describe("userLanes (per-user lane ACL)", () => {
  test("absent → undefined, which the predicate reads as 'nobody is scoped'", async () => {
    await writeSettings(`{}`);
    const s = await config.reloadSettings();
    expect(s.telegram.userLanes).toBeUndefined();
    expect(s.discord.userLanes).toBeUndefined();
  });

  test("parses on both surfaces, keyed by user id as a string", async () => {
    await writeSettings(
      `{"telegram": {"userLanes": {"777": ["/Users/b/Projects/kt-fund-2026"]}},
        "discord": {"userLanes": {"1234567890123456789": ["/Users/b/Projects/shfh", "/Users/b/Projects/kt-fund-2026"]}}}`
    );
    const s = await config.reloadSettings();
    expect(s.telegram.userLanes).toEqual({ "777": ["/Users/b/Projects/kt-fund-2026"] });
    expect(s.discord.userLanes).toEqual({
      "1234567890123456789": ["/Users/b/Projects/shfh", "/Users/b/Projects/kt-fund-2026"],
    });
  });

  test("a 64-bit Discord snowflake key keeps every digit", async () => {
    // The allowedUserIds raw-source rescue exists because unquoted array numbers
    // lose precision past 2^53. Object KEYS never do — JSON.parse hands them back
    // as strings — so this must survive without any rescue.
    await writeSettings(`{"discord": {"userLanes": {"1539832651886895105": ["/a"]}}}`);
    const s = await config.reloadSettings();
    expect(Object.keys(s.discord.userLanes ?? {})).toEqual(["1539832651886895105"]);
  });

  for (const surface of ["discord", "telegram", "mattermost"] as const) {
    describe(surface, () => {
      test.each([
        ["null", null],
        ["false", false],
        ["number", 0],
        ["string", "everyone"],
        ["empty string", ""],
        ["array", ["/a"]],
        ["empty array", []],
      ])("rejects an explicit invalid map: %s", async (_label, userLanes) => {
        await writeSettings(JSON.stringify({ [surface]: { userLanes } }));
        await expect(config.reloadSettings()).rejects.toThrow(`${surface}.userLanes`);
      });

      test.each([
        ["non-array", "/a"],
        ["null entry", null],
        ["object entry", { path: "/a" }],
        ["mixed number", ["/a", 1]],
        ["mixed null", ["/a", null]],
        ["mixed object", ["/a", { path: "/b" }]],
        ["blank path", [""]],
        ["whitespace path", ["/a", " \t "]],
      ])("rejects an invalid scope without dropping the user: %s", async (_label, paths) => {
        await writeSettings(JSON.stringify({ [surface]: { userLanes: { "777": paths, "888": ["/ok"] } } }));
        await expect(config.reloadSettings()).rejects.toThrow(`${surface}.userLanes`);
      });

      test("absent and empty maps preserve genuinely unscoped users", async () => {
        for (const raw of [{}, { userLanes: {} }]) {
          await writeSettings(JSON.stringify({ [surface]: raw }));
          const acl = (await config.reloadSettings())[surface]?.userLanes;
          expect(isLaneAllowedForUser("777", "/anywhere", acl)).toBe(true);
        }
      });

      test("valid scopes, explicit lockout and unaffected users keep their permissions", async () => {
        await writeSettings(
          JSON.stringify({
            [surface]: {
              userLanes: { "777": [" /a/ ", "/c"], "888": [], "999": ["/ok"] },
            },
          })
        );
        const acl = (await config.reloadSettings())[surface]?.userLanes;
        expect(acl).toEqual({ "777": ["/a/", "/c"], "888": [], "999": ["/ok"] });
        expect(isLaneAllowedForUser("777", "/a", acl)).toBe(true);
        expect(isLaneAllowedForUser("777", "/private", acl)).toBe(false);
        expect(isLaneAllowedForUser("888", "/a", acl)).toBe(false);
        expect(isLaneAllowedForUser("999", "/ok", acl)).toBe(true);
        expect(isLaneAllowedForUser("999", "/private", acl)).toBe(false);
        expect(isLaneAllowedForUser("1000", "/anywhere", acl)).toBe(true);
      });

      test("a rejected reload leaves the entire last-known-good settings in force", async () => {
        await writeSettings(
          JSON.stringify({
            model: "original",
            [surface]: {
              userLanes: { "777": ["/a"], "888": ["/ok"] },
            },
          })
        );
        const before = await config.reloadSettings();
        await writeSettings(
          JSON.stringify({
            model: "not-applied",
            [surface]: {
              userLanes: { "777": "invalid", "888": ["/private"] },
            },
          })
        );
        await expect(config.reloadSettings()).rejects.toThrow(`${surface}.userLanes`);
        expect(config.getSettings()).toBe(before);
        expect(await config.loadSettings()).toBe(before);
        expect(isLaneAllowedForUser("777", "/private", config.getSettings()[surface]?.userLanes)).toBe(false);
        expect(isLaneAllowedForUser("888", "/ok", config.getSettings()[surface]?.userLanes)).toBe(true);
        expect(isLaneAllowedForUser("888", "/private", config.getSettings()[surface]?.userLanes)).toBe(false);
        await writeSettings(JSON.stringify({ [surface]: { userLanes: { "777": [] } } }));
        const repaired = await config.reloadSettings();
        expect(isLaneAllowedForUser("777", "/a", repaired[surface]?.userLanes)).toBe(false);
      });

      test("cold loading invalid ACLs does not install permissive defaults", async () => {
        config.resetSettingsCacheForTest();
        await writeSettings(JSON.stringify({ [surface]: { userLanes: null } }));
        await expect(config.loadSettings()).rejects.toThrow(`${surface}.userLanes`);
        expect(() => config.getSettings()).toThrow("Settings not loaded");
      });
    });
  }

  test("explicit prototype-named entries survive as own entries instead of becoming absent", async () => {
    await writeSettings('{"telegram":{"userLanes":{"__proto__":["/only"]}}}');
    const acl = (await config.reloadSettings()).telegram.userLanes;
    expect(Object.hasOwn(acl ?? {}, "__proto__")).toBe(true);
    expect(isLaneAllowedForUser("__proto__", "/private", acl)).toBe(false);
  });
});

describe("fallback.chain (lane model fallback)", () => {
  test("absent chain stays undefined — an unset chain must not become []", async () => {
    // planLaneFallback() treats [] and undefined alike, but `undefined` is what
    // says "never configured" when this is read back for a config dump.
    await writeSettings(`{"fallback": {"model": "claude-sonnet-5", "api": ""}}`);
    const s = await config.reloadSettings();
    expect(s.fallback.chain).toBeUndefined();
    expect(s.fallback.model).toBe("claude-sonnet-5");
  });

  test("real model ids survive in order, including non-Anthropic ones", async () => {
    await writeSettings(`{"fallback": {"chain": ["claude-sonnet-5", "gpt-5.6-sol"]}}`);
    expect((await config.reloadSettings()).fallback.chain).toEqual(["claude-sonnet-5", "gpt-5.6-sol"]);
  });

  test("non-strings and blanks are dropped, and entries are trimmed", async () => {
    // This reaches the lane's --settings verbatim; a number in there makes claude
    // refuse to start, muting the lane far from the typo that caused it.
    await writeSettings(`{"fallback": {"chain": ["  claude-sonnet-5 ", 5, null, "", "  ", {}]}}`);
    expect((await config.reloadSettings()).fallback.chain).toEqual(["claude-sonnet-5"]);
  });

  test("a non-array chain falls back to undefined rather than throwing", async () => {
    await writeSettings(`{"fallback": {"chain": "claude-sonnet-5"}}`);
    expect((await config.reloadSettings()).fallback.chain).toBeUndefined();
  });
});

describe("acp runtime settings (opencode opt-in)", () => {
  test("parses opencodeBin, opencodeMode, and opencodeModels without affecting unconfigured hosts", async () => {
    await writeSettings(`{}`);
    expect((await config.reloadSettings()).acp).toBeUndefined();

    await writeSettings(
      JSON.stringify({
        acp: {
          opencodeBin: " /home/hermes/.npm-global/bin/opencode ",
          opencodeMode: "build",
          opencodeModels: {
            " Huihui ": " cpa/huihui-qwen3.8-27b ",
          },
        },
      })
    );
    expect((await config.reloadSettings()).acp).toEqual({
      opencodeBin: "/home/hermes/.npm-global/bin/opencode",
      opencodeMode: "build",
      opencodeModels: {
        huihui: "cpa/huihui-qwen3.8-27b",
      },
    });
  });
});
