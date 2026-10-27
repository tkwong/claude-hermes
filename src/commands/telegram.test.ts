import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  telegramMessageToInbound,
  isTelegramAllowed,
  isTelegramDaemonCommand,
  startTelegramGateway,
  readOffset,
  writeOffset,
  groupTriggerReason,
  buildLegacyGatewayConfigs,
  withLiveGroupSettings,
  resolveRespondToAll,
  extractTelegramCommandArg,
  buildTelegramPeekReply,
  buildTelegramDaemonReply,
  telegramFileDescriptors,
  describeTelegramAttachment,
  telegramAttachmentExt,
  pruneOldTelegramAttachments,
  buildAttachmentLines,
  TELEGRAM_PEEK_TAIL_CHARS,
} from "./telegram";
import { reloadSettings, resetSettingsCacheForTest } from "../config";
import type {
  TelegramGatewayConfig,
  TelegramPeekLane,
  TelegramDaemonDeps,
  TelegramMessage,
  TelegramFileDescriptor,
} from "./telegram";
import { resolveGroupCwd } from "./telegram-egress";
import { workspaceKey } from "../router/session-key";
import { setLaneOverride } from "../broker/lane-overrides";
import { executeLaneModelCommand } from "./lane-model-command";

describe("scoped legacy chat ACL", () => {
  const config = {
    token: "fake-scoped",
    allowedUserIds: [101, 102],
    groupAllowedUserIds: { "-100": [101, 103] },
    groupDirectories: {},
    defaultCwd: tmpdir(),
  };

  test("a group-only sender can reach its group but not DM", () => {
    const message = { message_id: 1, from: { id: 103, first_name: "test" }, text: "hi" };
    expect(
      telegramMessageToInbound({ ...message, chat: { id: -100, type: "supergroup" } }, config)?.cwd
    ).toBe(tmpdir());
    expect(telegramMessageToInbound({ ...message, chat: { id: 103, type: "private" } }, config)).toBeNull();
  });

  test("an allowed DM sender cannot reach an unknown group", () => {
    expect(
      telegramMessageToInbound(
        {
          message_id: 1,
          from: { id: 101, first_name: "test" },
          text: "hi",
          chat: { id: -200, type: "group" },
        },
        config
      )
    ).toBeNull();
    expect(
      telegramMessageToInbound(
        {
          message_id: 1,
          from: { id: 101, first_name: "test" },
          text: "hi",
          chat: { id: 101, type: "private" },
        },
        config
      )?.cwd
    ).toBe(tmpdir());
  });

  for (const target of ["mapped group", "unmapped group", "DM"]) {
    test(`scoped legacy ${target} drops when its project folder is missing`, () => {
      const missingCwd = join(tmpdir(), `hermes-missing-${crypto.randomUUID()}`);
      const chat = target === "DM" ? { id: 101, type: "private" } : { id: -100, type: "supergroup" };
      expect(
        telegramMessageToInbound(
          { message_id: 1, from: { id: 101, first_name: "test" }, text: "hi", chat },
          {
            ...config,
            defaultCwd: missingCwd,
            groupDirectories: target === "mapped group" ? { "-100": missingCwd } : {},
          }
        )
      ).toBeNull();
    });
  }

  test("legacy construction preserves group policy and an explicitly empty DM list", () => {
    const [gateway] = buildLegacyGatewayConfigs(
      {
        allowedUserIds: [999],
        legacyBots: [
          { token: "fake-scoped", cwd: tmpdir(), allowedUserIds: [], groupAllowedUserIds: { "-100": [103] } },
        ],
      },
      undefined,
      undefined,
      undefined,
      () => [999]
    );
    expect(gateway!.allowedUserIds).toEqual([]);
    expect(gateway!.groupAllowedUserIds).toEqual({ "-100": [103] });
    expect(gateway!.liveAllowedUserIds).toBeUndefined();
    expect(isTelegramAllowed(103, gateway!, -100)).toBe(true);
    expect(isTelegramAllowed(999, gateway!, 999)).toBe(false);
  });

  test("the command authorization predicate rejects unknown groups and group strangers", () => {
    expect(isTelegramAllowed(101, config, -200)).toBe(false);
    expect(isTelegramAllowed(102, config, -100)).toBe(false);
    expect(isTelegramAllowed(103, config, -100)).toBe(true);
  });
});

describe("telegram gateway mapping", () => {
  test("a group message maps to its groupDirectories cwd + workspace lane", () => {
    // The mapped dir must EXIST (#87): egress falls back to the daemon cwd for a
    // missing dir, so intake honours a mapped path only when it is real (else the
    // sessionKey diverges from egress). tmpdir() is always present.
    const dir = tmpdir();
    const inbound = telegramMessageToInbound(
      {
        message_id: 7,
        chat: { id: -100, type: "supergroup" },
        from: { id: 42, username: "u", first_name: "u" },
        text: "hi",
      },
      { groupDirectories: { "-100": dir }, allowedUserIds: [42] }
    );
    expect(inbound?.meta.source).toBe("telegram");
    expect(inbound?.meta.chat_id).toBe("-100");
    expect(inbound?.cwd).toBe(dir);
    expect(inbound?.sessionKey).toContain("workspace:");
  });

  test("isTelegramAllowed fail-closed: empty allowlist rejects everyone", () => {
    expect(isTelegramAllowed(42, { groupDirectories: {}, allowedUserIds: [] })).toBe(false);
    expect(isTelegramAllowed(42, { groupDirectories: {}, allowedUserIds: [42] })).toBe(true);
  });

  test("isTelegramDaemonCommand matches daemon commands and only the intended bot", () => {
    expect(isTelegramDaemonCommand("/reset")).toBe(true);
    expect(isTelegramDaemonCommand("/compact now please")).toBe(true);
    expect(isTelegramDaemonCommand("/Status@testbot")).toBe(true);
    expect(isTelegramDaemonCommand("/Model@testbot Kimi 3.1 Pro")).toBe(true);
    expect(isTelegramDaemonCommand("/model@OtherBot 2", "testbot")).toBe(false);
    expect(isTelegramDaemonCommand("/model@testbot 2", "testbot")).toBe(true);
    expect(isTelegramDaemonCommand("/deploy")).toBe(false);
    expect(isTelegramDaemonCommand("reset")).toBe(false);
    expect(isTelegramDaemonCommand("hello /reset")).toBe(false);
  });
});

// #87: intake (telegramMessageToInbound) and egress (resolveGroupCwd) must
// resolve the SAME cwd for a chat, or the sessionKey diverges and every reply
// throws the ownership gate forever. And an unmapped group accepted at intake
// but refused at egress burns a lane + replays the row to the 48h cap.
describe("telegram intake/egress cwd symmetry (#87)", () => {
  let tempDir: string;
  let realDir: string;
  let missingDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-87-"));
    realDir = join(tempDir, "realProj");
    missingDir = join(tempDir, "nope-does-not-exist");
    await mkdir(realDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const groupMsg = (chatId: number) => ({
    message_id: 7,
    chat: { id: chatId, type: "supergroup" as const },
    from: { id: 42, username: "u", first_name: "u" },
    text: "hi",
  });

  test("(a) a mapped-but-MISSING group dir keys intake identically to egress (both fall back to daemon cwd)", () => {
    const groupDirectories = { "-100": missingDir };
    const inbound = telegramMessageToInbound(groupMsg(-100), { groupDirectories, allowedUserIds: [42] });
    expect(inbound).not.toBeNull();
    // Egress resolves via resolveGroupCwd (existsSync → daemon cwd fallback). If
    // intake keyed on the raw missing path instead, the two sessionKeys diverge.
    expect(inbound?.cwd).toBe(resolveGroupCwd("-100", groupDirectories));
    expect(inbound?.sessionKey).toBe(workspaceKey(resolveGroupCwd("-100", groupDirectories)));
  });

  test("(a) a mapped + EXISTING group dir keys on that dir (matches egress)", () => {
    const groupDirectories = { "-100": realDir };
    const inbound = telegramMessageToInbound(groupMsg(-100), { groupDirectories, allowedUserIds: [42] });
    expect(inbound?.cwd).toBe(realDir);
    expect(inbound?.sessionKey).toBe(workspaceKey(resolveGroupCwd("-100", groupDirectories)));
  });

  test("(b) an UNMAPPED group message is skipped at intake (would be refused at egress)", () => {
    const inbound = telegramMessageToInbound(groupMsg(-999), { groupDirectories: {}, allowedUserIds: [42] });
    expect(inbound).toBeNull();
  });

  test("(b) a DM is NOT treated as an unmapped group — always resolves to daemon cwd", () => {
    const dm = {
      message_id: 7,
      chat: { id: 42, type: "private" as const },
      from: { id: 42, username: "u", first_name: "u" },
      text: "hi",
    };
    const inbound = telegramMessageToInbound(dm, { groupDirectories: {}, allowedUserIds: [42] });
    expect(inbound).not.toBeNull();
    expect(inbound?.cwd).toBe(process.cwd());
  });
});

// ---------------------------------------------------------------------------
// Per-gateway bot identity: groupTriggerReason takes the bot identity as a
// PARAMETER. It used to read module-level botUsername/botId assigned by
// startTelegramGateway's getMe — with N gateways in one process (legacyBots)
// the last getMe clobbered every other gateway's identity, so @-mention /
// reply-to-bot detection matched the WRONG bot.
// ---------------------------------------------------------------------------

describe("groupTriggerReason — explicit per-gateway identity", () => {
  const identity = { username: "teambot", id: 999 };
  const groupChat = { id: -100, type: "supergroup" as const };
  const alice = { id: 42, username: "alice", first_name: "Alice" };

  test("reply to THIS bot triggers; reply to a DIFFERENT bot does not", () => {
    const replyToThis = {
      message_id: 1,
      chat: groupChat,
      from: alice,
      reply_to_message: { message_id: 5, from: { id: 999, first_name: "bot" } },
      text: "sounds good",
    };
    expect(groupTriggerReason(replyToThis, identity)).toBe("reply_to_bot");
    // Same message evaluated with ANOTHER gateway's identity must NOT trigger —
    // this is exactly the clobber bug: bot A's gateway must not claim a reply
    // addressed to bot B.
    expect(groupTriggerReason(replyToThis, { username: "otherbot", id: 111 })).toBeNull();
  });

  test("@username mention in text matches only THIS bot's identity", () => {
    const msg = {
      message_id: 2,
      chat: groupChat,
      from: alice,
      text: "hey @TeamBot can you check",
    };
    expect(groupTriggerReason(msg, identity)).toBe("text_contains_mention");
    expect(groupTriggerReason(msg, { username: "otherbot", id: 111 })).toBeNull();
  });

  test("scoped /command@bot matches only THIS bot; bare /command triggers for any identity", () => {
    const scoped = {
      message_id: 3,
      chat: groupChat,
      from: alice,
      text: "/deploy@teambot now",
      entities: [{ type: "bot_command", offset: 0, length: "/deploy@teambot".length }],
    };
    // The text-contains-@username check fires before the entity loop (existing
    // single-bot behavior, unchanged) — what matters is THIS bot triggers…
    expect(groupTriggerReason(scoped, identity)).not.toBeNull();
    // …and a different gateway's identity does not.
    expect(groupTriggerReason(scoped, { username: "otherbot", id: 111 })).toBeNull();

    const bare = {
      message_id: 4,
      chat: groupChat,
      from: alice,
      text: "/deploy now",
      entities: [{ type: "bot_command", offset: 0, length: "/deploy".length }],
    };
    expect(groupTriggerReason(bare, identity)).toBe("bare_bot_command");
    expect(groupTriggerReason(bare, { username: "otherbot", id: 111 })).toBe("bare_bot_command");
  });

  test("unloaded identity (getMe not yet answered) keeps the conservative pre-load fallbacks", () => {
    const unloaded = { username: null, id: null };
    const mention = {
      message_id: 5,
      chat: groupChat,
      from: alice,
      text: "@somebot hello",
      entities: [{ type: "mention", offset: 0, length: "@somebot".length }],
    };
    expect(groupTriggerReason(mention, unloaded)).toBe("mention_entity_before_botname_loaded");
  });

  test("plain group chatter is not a trigger", () => {
    const msg = { message_id: 6, chat: groupChat, from: alice, text: "just chatting" };
    expect(groupTriggerReason(msg, identity)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Per-bot offset files (legacyBots): a keyed gateway persists its getUpdates
// offset independently of the main gateway's telegram-offset.json, so N
// gateways in one process never clobber each other's resume position.
// ---------------------------------------------------------------------------

describe("per-bot offset persistence (key param)", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-offset-key-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  test("distinct keys persist independently (and independently of the no-key file)", async () => {
    await writeOffset(100, tempDir);
    await writeOffset(200, tempDir, "botA");
    await writeOffset(300, tempDir, "botB");

    expect(await readOffset(tempDir)).toBe(100);
    expect(await readOffset(tempDir, "botA")).toBe(200);
    expect(await readOffset(tempDir, "botB")).toBe(300);
  });

  test("no-key behavior unchanged: writes the fixed telegram-offset.json filename", async () => {
    await writeOffset(42, tempDir);
    const raw = await readFile(join(tempDir, ".claude", "hermes", "telegram-offset.json"), "utf8");
    expect(JSON.parse(raw)).toEqual({ offset: 42 });
  });

  test("keyed write lands in telegram-offset-<key>.json", async () => {
    await writeOffset(7, tempDir, "teamA");
    const raw = await readFile(join(tempDir, ".claude", "hermes", "telegram-offset-teamA.json"), "utf8");
    expect(JSON.parse(raw)).toEqual({ offset: 7 });
  });

  test("key is sanitized to [a-zA-Z0-9_-] (no path traversal / weird filenames)", async () => {
    // "../x y!" must not escape the hermes dir or emit disallowed filename chars.
    await writeOffset(9, tempDir, "../x y!");
    expect(await readOffset(tempDir, "../x y!")).toBe(9);
    const files = await readdir(join(tempDir, ".claude", "hermes"));
    const offsetFiles = files.filter((f) => f.startsWith("telegram-offset-"));
    expect(offsetFiles.length).toBe(1);
    expect(offsetFiles[0]).toMatch(/^telegram-offset-[a-zA-Z0-9_-]+\.json$/);
  });

  test("unknown key reads 0 (safe restart)", async () => {
    expect(await readOffset(tempDir, "never-written")).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// legacyBots ingress: a gateway with defaultCwd set (a legacy per-project bot)
// routes DMs AND its own (unmapped) team group to that project's lane. A
// mapped group still wins via groupDirectories. Without defaultCwd, behavior
// is byte-identical to today (the existing tests above must stay green).
// ---------------------------------------------------------------------------

describe("legacy gateway ingress (defaultCwd)", () => {
  let tempDir: string;
  let legacyCwd: string;
  let mappedDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-legacy-"));
    legacyCwd = join(tempDir, "legacyProj");
    mappedDir = join(tempDir, "mappedProj");
    await mkdir(legacyCwd, { recursive: true });
    await mkdir(mappedDir, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const alice = { id: 42, username: "alice", first_name: "Alice" };

  test("DM resolves to defaultCwd (not the daemon cwd)", () => {
    const dm = { message_id: 1, chat: { id: 42, type: "private" as const }, from: alice, text: "hi" };
    const inbound = telegramMessageToInbound(dm, {
      groupDirectories: {},
      allowedUserIds: [42],
      defaultCwd: legacyCwd,
    });
    expect(inbound).not.toBeNull();
    expect(inbound?.cwd).toBe(legacyCwd);
    expect(inbound?.sessionKey).toBe(workspaceKey(legacyCwd));
  });

  test("an UNMAPPED group resolves to defaultCwd (bot membership is the trust boundary)", () => {
    // The #87(b) unmapped-group skip is bypassed for a legacy bot: it only
    // lives in its own team group, so an unmapped group IS its team group.
    const groupMsg = {
      message_id: 2,
      chat: { id: -777, type: "supergroup" as const },
      from: alice,
      text: "hi team",
    };
    const inbound = telegramMessageToInbound(groupMsg, {
      groupDirectories: {},
      allowedUserIds: [42],
      defaultCwd: legacyCwd,
    });
    expect(inbound).not.toBeNull();
    expect(inbound?.cwd).toBe(legacyCwd);
    expect(inbound?.sessionKey).toBe(workspaceKey(legacyCwd));
  });

  test("a MAPPED group still wins over defaultCwd", () => {
    const groupMsg = {
      message_id: 3,
      chat: { id: -888, type: "supergroup" as const },
      from: alice,
      text: "hi mapped",
    };
    const inbound = telegramMessageToInbound(groupMsg, {
      groupDirectories: { "-888": mappedDir },
      allowedUserIds: [42],
      defaultCwd: legacyCwd,
    });
    expect(inbound?.cwd).toBe(mappedDir);
    expect(inbound?.sessionKey).toBe(workspaceKey(mappedDir));
  });

  test("without defaultCwd an unmapped group is still skipped (existing #87(b) behavior)", () => {
    const groupMsg = {
      message_id: 4,
      chat: { id: -777, type: "supergroup" as const },
      from: alice,
      text: "hi",
    };
    expect(telegramMessageToInbound(groupMsg, { groupDirectories: {}, allowedUserIds: [42] })).toBeNull();
  });

  test("the allowlist still gates WHO on a legacy gateway", () => {
    const dm = {
      message_id: 5,
      chat: { id: 99, type: "private" as const },
      from: { id: 99, first_name: "Eve" },
      text: "hi",
    };
    expect(
      telegramMessageToInbound(dm, { groupDirectories: {}, allowedUserIds: [42], defaultCwd: legacyCwd })
    ).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// buildLegacyGatewayConfigs: the pure derivation start.ts uses to spin one
// extra gateway per telegram.legacyBots entry. Tested here (start.ts's daemon
// body is subprocess/smoke-tested only).
// ---------------------------------------------------------------------------

describe("buildLegacyGatewayConfigs", () => {
  const main = {
    allowedUserIds: [42, 43],
    groupDirectories: { "-100": "/p/mapped" },
    respondToAllGroupMessages: true,
  };

  test("derives one gateway config per legacy bot (defaultCwd bound, main group map + flags inherited)", () => {
    const configs = buildLegacyGatewayConfigs({
      ...main,
      legacyBots: [
        { token: "tok-a", cwd: "/p/projA", label: "teamA" },
        { token: "tok-b", cwd: "/p/projB" },
      ],
    });
    expect(configs).toEqual([
      {
        token: "tok-a",
        allowedUserIds: [42, 43],
        groupDirectories: { "-100": "/p/mapped" },
        respondToAllGroupMessages: true,
        groupRespondToAll: {},
        defaultCwd: "/p/projA",
        offsetKey: "teamA",
      },
      {
        token: "tok-b",
        allowedUserIds: [42, 43],
        groupDirectories: { "-100": "/p/mapped" },
        respondToAllGroupMessages: true,
        groupRespondToAll: {},
        defaultCwd: "/p/projB",
        offsetKey: "legacy1", // no label → positional key (stable across restarts as long as order holds)
      },
    ]);
  });

  test("a bot's own allowedUserIds wins; empty/absent falls back to the main allowlist", () => {
    const configs = buildLegacyGatewayConfigs({
      ...main,
      legacyBots: [
        { token: "tok-a", cwd: "/p/a", allowedUserIds: [7] },
        { token: "tok-b", cwd: "/p/b", allowedUserIds: [] },
        { token: "tok-c", cwd: "/p/c" },
      ],
    });
    expect(configs.map((c) => c.allowedUserIds)).toEqual([[7], [42, 43], [42, 43]]);
  });

  test("absent/empty legacyBots derives nothing", () => {
    expect(buildLegacyGatewayConfigs({ allowedUserIds: [1] })).toEqual([]);
    expect(buildLegacyGatewayConfigs({ allowedUserIds: [1], legacyBots: [] })).toEqual([]);
  });

  test("the live-map provider is passed through to every legacy gateway", () => {
    // A mapped group must win over defaultCwd identically on EVERY gateway —
    // if only the main one read live, two bots would disagree about which lane
    // owns a chat the moment a group was mapped.
    const provider = () => ({ "-900": "/p/added-later" });
    const legacyBots = [
      { token: "tok-a", cwd: "/p/a" },
      { token: "tok-b", cwd: "/p/b" },
    ];
    const configs = buildLegacyGatewayConfigs({ ...main, legacyBots }, provider);
    expect(configs.map((c) => c.liveGroupDirectories)).toEqual([provider, provider]);
    expect(withLiveGroupSettings(configs[0]!).groupDirectories).toEqual({ "-900": "/p/added-later" });
  });
});

// ---------------------------------------------------------------------------
// Live groupDirectories: a gateway holds its config for its whole lifetime, so
// ingress used to see a boot-frozen map while egress (buildEgressCfg) already
// read live. These lock the swap in — and lock down what must NOT be swapped.
// ---------------------------------------------------------------------------

describe("withLiveGroupSettings", () => {
  const captured = { "-100": "/p/captured" };
  const base = {
    token: "tok",
    allowedUserIds: [42],
    groupDirectories: captured,
    defaultCwd: "/p/legacy",
    offsetKey: "main",
  };

  test("no provider wired → the captured config is returned as-is (tests/embedders unaffected)", () => {
    expect(withLiveGroupSettings(base)).toBe(base);
  });

  test("provider wired → its map replaces the captured one", () => {
    const live = { "-100": "/p/captured", "-900": "/p/added-later" };
    const out = withLiveGroupSettings({ ...base, liveGroupDirectories: () => live });
    expect(out.groupDirectories).toEqual(live);
  });

  test("token/defaultCwd/offsetKey are per-gateway identity and never go live", () => {
    const out = withLiveGroupSettings({ ...base, liveGroupDirectories: () => ({ "-900": "/p/x" }) });
    expect(out.token).toBe("tok");
    expect(out.defaultCwd).toBe("/p/legacy");
    expect(out.offsetKey).toBe("main");
    // allowedUserIds only moves when ITS provider is wired (see the
    // liveAllowedUserIds describe below) — another field's provider never
    // touches it.
    expect(out.allowedUserIds).toEqual([42]);
  });

  test("provider throws → falls back to the captured map (getSettings() throws when uncached)", () => {
    const out = withLiveGroupSettings({
      ...base,
      liveGroupDirectories: () => {
        throw new Error("Settings not loaded. Call loadSettings() first.");
      },
    });
    expect(out.groupDirectories).toBe(captured);
  });

  test("provider returns nothing → falls back to the captured map", () => {
    const out = withLiveGroupSettings({
      ...base,
      liveGroupDirectories: () => undefined as unknown as Record<string, string>,
    });
    expect(out.groupDirectories).toBe(captured);
  });

  test("the captured config is never mutated (the gateway keeps its own identity)", () => {
    withLiveGroupSettings({ ...base, liveGroupDirectories: () => ({ "-900": "/p/x" }) });
    expect(base.groupDirectories).toEqual({ "-100": "/p/captured" });
  });

  test("groupRespondToAll goes live too, and INDEPENDENTLY of groupDirectories", () => {
    const out = withLiveGroupSettings({
      ...base,
      groupRespondToAll: { "-100": false } as Record<string, boolean>,
      liveGroupRespondToAll: () => ({ "-100": true }),
    });
    expect(out.groupRespondToAll).toEqual({ "-100": true });
    // no liveGroupDirectories wired → that map must stay captured
    expect(out.groupDirectories).toBe(captured);
  });

  test("a throwing groupRespondToAll provider falls back to the captured map", () => {
    const capturedFlags = { "-100": true };
    const out = withLiveGroupSettings({
      ...base,
      groupRespondToAll: capturedFlags,
      liveGroupRespondToAll: () => {
        throw new Error("Settings not loaded. Call loadSettings() first.");
      },
    });
    expect(out.groupRespondToAll).toBe(capturedFlags);
  });
});

// ---------------------------------------------------------------------------
// resolveRespondToAll — the per-group override rule, isolated from the poll
// loop. An entry ALWAYS beats the global flag, in both directions; absent key
// falls through. This is the whole decision, so it is tested on its own.
// ---------------------------------------------------------------------------

describe("resolveRespondToAll", () => {
  test("no override → the global flag decides", () => {
    expect(resolveRespondToAll(-100, { respondToAllGroupMessages: true })).toBe(true);
    expect(resolveRespondToAll(-100, { respondToAllGroupMessages: false })).toBe(false);
    expect(resolveRespondToAll(-100, {})).toBe(false);
  });

  test("an override beats the global flag in BOTH directions", () => {
    expect(
      resolveRespondToAll(-100, {
        respondToAllGroupMessages: false,
        groupRespondToAll: { "-100": true },
      })
    ).toBe(true);
    expect(
      resolveRespondToAll(-100, {
        respondToAllGroupMessages: true,
        groupRespondToAll: { "-100": false },
      })
    ).toBe(false);
  });

  test("only the addressed chat is affected — siblings keep the global flag", () => {
    const cfg = { respondToAllGroupMessages: false, groupRespondToAll: { "-100": true } };
    expect(resolveRespondToAll(-100, cfg)).toBe(true);
    expect(resolveRespondToAll(-200, cfg)).toBe(false);
  });

  test("numeric chat ids match their string keys (Telegram gives numbers, JSON gives strings)", () => {
    expect(resolveRespondToAll(-100, { groupRespondToAll: { "-100": true } })).toBe(true);
    expect(resolveRespondToAll("-100", { groupRespondToAll: { "-100": true } })).toBe(true);
  });

  test("a non-boolean that slipped past config parsing falls through instead of flipping", () => {
    const cfg = {
      respondToAllGroupMessages: false,
      groupRespondToAll: { "-100": "true" } as unknown as Record<string, boolean>,
    };
    expect(resolveRespondToAll(-100, cfg)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// End-to-end: a group mapped AFTER the gateway started must route without a
// daemon restart (a restart kills every live lane — sessions.ts shutdown()).
// ---------------------------------------------------------------------------

describe("gateway ingress resolves groupDirectories live", () => {
  const originalFetch = globalThis.fetch;
  let tempDir: string;
  let mappedDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-live-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
    // Must EXIST on disk: resolveGroupCwd falls back to the daemon cwd for a
    // missing dir (#87), which would mask the very thing we're asserting.
    mappedDir = join(tempDir, "newly-mapped-project");
    await mkdir(mappedDir, { recursive: true });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(tempDir, { recursive: true, force: true });
  });

  const groupUpdate = [
    {
      update_id: 2000,
      message: {
        message_id: 77,
        from: { id: 42, username: "benjamin", first_name: "Benjamin" },
        chat: { id: -900, type: "supergroup", title: "Newly Mapped" },
        text: "hello from a group mapped after boot",
      },
    },
  ];

  function mockFetch(updates: unknown[]) {
    let getUpdatesCalls = 0;
    return async (input: string | URL | Request, _init?: RequestInit): Promise<Response> => {
      const url = String(input);
      const headers = { "Content-Type": "application/json" };
      const json = (result: unknown) => new Response(JSON.stringify({ ok: true, result }), { headers });
      if (url.includes("/getMe")) {
        return json({ id: 999, username: "testbot", can_read_all_group_messages: false });
      }
      if (url.includes("/getUpdates")) {
        getUpdatesCalls++;
        if (getUpdatesCalls === 1) return json(updates);
        process.emit("SIGINT");
        return json([]);
      }
      return json({ message_id: 1 });
    };
  }

  async function runGateway(config: TelegramGatewayConfig) {
    const seen: string[] = [];
    globalThis.fetch = mockFetch(groupUpdate) as typeof fetch;
    await startTelegramGateway(
      config,
      async (sessionKey: string) => {
        seen.push(sessionKey);
        return { seq: 1, inserted: true };
      },
      undefined,
      undefined,
      tempDir
    );
    return seen;
  }

  test("a group absent from the CAPTURED map but present in the LIVE map routes to its mapped lane", async () => {
    // Boot: nothing mapped. Then the operator edits settings.json and the 30s
    // hot-reload refreshes the cache — modelled by the provider's return value.
    let liveMap: Record<string, string> = {};
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {}, // frozen at boot
      respondToAllGroupMessages: true,
      liveGroupDirectories: () => liveMap,
    };
    liveMap = { "-900": mappedDir };

    const seen = await runGateway(config);

    expect(seen).toEqual([workspaceKey(mappedDir)]);
    // #87(a): ingress must land on the SAME cwd egress resolves, or every reply
    // fails the ownership gate forever.
    expect(seen[0]).toBe(workspaceKey(resolveGroupCwd("-900", liveMap)));
  });

  test("without the provider the same message is skipped (#87(b)) — proves the live read is what changed", async () => {
    const seen = await runGateway({
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
      respondToAllGroupMessages: true,
    });
    expect(seen).toEqual([]);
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
          JSON.stringify({
            ok: true,
            result: { id: 999, username: "testbot", can_read_all_group_messages: false },
          }),
          { headers: { "Content-Type": "application/json" } }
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

  test("getUpdates long-poll hold is ≤15s (a ~30s hold gets silently reaped by NAT/middleboxes)", async () => {
    // 2026-07-18 live outage: with `timeout: 30` every poll on the home network died
    // with the #68 AbortSignal's "The operation timed out" — the router silently
    // dropped the held HTTPS connection mid-hold (~20-30s idle reap), so Telegram's
    // 30s empty response never arrived and intake was 100% mute. A ≤15s hold makes
    // the server respond before any plausible reap window. Do NOT bump this back up.
    const bodies: Array<Record<string, unknown>> = [];
    const inner = makeMockFetch([]);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/getUpdates") && typeof init?.body === "string") {
        bodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return inner(input, init);
    }) as typeof fetch;

    const config: TelegramGatewayConfig = { token: "fake-token", allowedUserIds: [42], groupDirectories: {} };
    await startTelegramGateway(
      config,
      async () => ({ seq: 1, inserted: true }),
      undefined,
      undefined,
      tempDir
    );

    expect(bodies.length).toBeGreaterThan(0);
    for (const b of bodies) expect(b.timeout as number).toBeLessThanOrEqual(15);
  });

  test("every gateway call sends Connection: close (a pooled conn killed mid-long-poll poisons every later call)", async () => {
    // 2026-07-18: the daemon's TG intake was 100% dead across many boots (28k
    // errors on one) while a fresh process reached the API instantly — Bun's
    // fetch pool kept handing back a connection that died during a held
    // long-poll (NAT reap / sleep-wake), and every subsequent call failed on it
    // ("socket connection was closed unexpectedly" / "operation timed out").
    // Connection: close keeps the pool empty so every call gets a fresh socket.
    const headerSets: Array<Record<string, string>> = [];
    const inner = makeMockFetch([]);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      headerSets.push({ ...((init?.headers as Record<string, string>) ?? {}) });
      return inner(input, init);
    }) as typeof fetch;

    const config: TelegramGatewayConfig = { token: "fake-token", allowedUserIds: [42], groupDirectories: {} };
    await startTelegramGateway(
      config,
      async () => ({ seq: 1, inserted: true }),
      undefined,
      undefined,
      tempDir
    );

    expect(headerSets.length).toBeGreaterThan(0);
    for (const h of headerSets) expect(h.Connection ?? h.connection).toBe("close");
  });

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
    let persistedOffset = 0;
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
    let persistedOffset = 0;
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
    let persistedOffset = 0;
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

  // Per-group override. The point of the map is that same-brain mode stops being
  // an all-or-nothing global switch: ONE group opts in while every other group
  // keeps the conservative gate — proven in the SAME poll batch, so this cannot
  // pass by accident on a config that happens to be global.
  const twoGroupUpdates = [
    {
      update_id: 4100,
      message: {
        message_id: 91,
        from: { id: 42, username: "alice", first_name: "Alice" },
        chat: { id: -100, type: "supergroup" },
        text: "chatter in the opted-in group",
      },
    },
    {
      update_id: 4101,
      message: {
        message_id: 92,
        from: { id: 42, username: "alice", first_name: "Alice" },
        chat: { id: -200, type: "supergroup" },
        text: "chatter in the still-gated group",
      },
    },
  ];

  // resolveGroupCwd only honours a mapping that EXISTS on disk (otherwise it
  // warns and falls back to the daemon cwd), so both group dirs must be real
  // or every group would collapse onto the same session key.
  const twoGroupDirs = async () => {
    const a = join(tempDir, "a");
    const b = join(tempDir, "b");
    await mkdir(a, { recursive: true });
    await mkdir(b, { recursive: true });
    return { "-100": a, "-200": b };
  };

  test("groupRespondToAll opts ONE group in while every other group stays gated", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: await twoGroupDirs(),
      // global flag OFF — only the map opts -100 in
      groupRespondToAll: { "-100": true },
    };
    globalThis.fetch = makeMockFetch(twoGroupUpdates) as typeof fetch;
    const seen: string[] = [];
    const sendInbound = async (sessionKey: string) => {
      seen.push(sessionKey);
      return { seq: 1, inserted: true };
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);
    expect(seen).toEqual([workspaceKey(join(tempDir, "a"))]);
  });

  test("groupRespondToAll=false opts ONE group OUT while the global flag is on", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: await twoGroupDirs(),
      respondToAllGroupMessages: true,
      groupRespondToAll: { "-100": false },
    };
    globalThis.fetch = makeMockFetch(twoGroupUpdates) as typeof fetch;
    const seen: string[] = [];
    const sendInbound = async (sessionKey: string) => {
      seen.push(sessionKey);
      return { seq: 1, inserted: true };
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);
    // -100 muted by its own entry; -200 still rides the global flag.
    expect(seen).toEqual([workspaceKey(join(tempDir, "b"))]);
  });

  test("liveGroupRespondToAll: a group opted in AFTER boot needs no daemon restart", async () => {
    // The captured map says nothing; the live provider (settings hot-reload)
    // opts -100 in. A restart would kill every live lane, so ingress must read
    // this per message — same promise groupDirectories already makes.
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: await twoGroupDirs(),
      groupRespondToAll: {},
      liveGroupRespondToAll: () => ({ "-100": true }),
    };
    globalThis.fetch = makeMockFetch(twoGroupUpdates) as typeof fetch;
    const seen: string[] = [];
    const sendInbound = async (sessionKey: string) => {
      seen.push(sessionKey);
      return { seq: 1, inserted: true };
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);
    expect(seen).toEqual([workspaceKey(join(tempDir, "a"))]);
  });

  // #90: daemon slash-commands (/reset /compact /status) must NOT be forwarded to
  // the model as <command-name> prompts (the model can't reset a lane and would
  // improvise a fake confirmation). Intercept in the gateway + tell the user
  // they're Discord-only for now.
  function makeCapturingFetch(updates: unknown[], sent: Array<{ text?: string }>) {
    let getUpdatesCalls = 0;
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes("/getMe")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { id: 999, username: "testbot", can_read_all_group_messages: false },
          }),
          { headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/getUpdates")) {
        getUpdatesCalls++;
        if (getUpdatesCalls === 1) {
          return new Response(JSON.stringify({ ok: true, result: updates }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        process.emit("SIGINT");
        return new Response(JSON.stringify({ ok: true, result: [] }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/sendMessage")) {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
        sent.push({ text: body.text });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        headers: { "Content-Type": "application/json" },
      });
    };
  }

  for (const cmd of ["/reset", "/compact", "/status"]) {
    test(`#90 daemon command ${cmd} is intercepted (not forwarded) with a Discord-only notice`, async () => {
      const config: TelegramGatewayConfig = {
        token: "fake-token",
        allowedUserIds: [42],
        groupDirectories: {},
      };
      const updates = [
        {
          update_id: 5000,
          message: {
            message_id: 90,
            from: { id: 42, username: "alice", first_name: "Alice" },
            chat: { id: 42, type: "private" },
            text: cmd,
          },
        },
      ];
      const sent: Array<{ text?: string }> = [];
      globalThis.fetch = makeCapturingFetch(updates, sent) as typeof fetch;

      let forwarded = 0;
      const sendInbound = async () => {
        forwarded++;
        return { seq: 1, inserted: true };
      };
      await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);

      // NOT forwarded to the broker/model.
      expect(forwarded).toBe(0);
      // The user got a truthful "not supported on Telegram" notice mentioning Discord.
      expect(sent.some((s) => /telegram/i.test(s.text ?? "") && /discord/i.test(s.text ?? ""))).toBe(true);
    });
  }

  test("#90 a non-daemon slash command (e.g. /deploy) is STILL forwarded to the model", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
    };
    const updates = [
      {
        update_id: 5100,
        message: {
          message_id: 91,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "/deploy the thing",
        },
      },
    ];
    const sent: Array<{ text?: string }> = [];
    globalThis.fetch = makeCapturingFetch(updates, sent) as typeof fetch;
    let forwarded = 0;
    const sendInbound = async () => {
      forwarded++;
      return { seq: 1, inserted: true };
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);
    expect(forwarded).toBe(1);
  });

  test("legacy gateway: offsetKey routes offset persistence to telegram-offset-<key>.json", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
      defaultCwd: tempDir,
      offsetKey: "teamA",
    };
    const updates = [
      {
        update_id: 6000,
        message: {
          message_id: 95,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "hello legacy",
        },
      },
    ];
    globalThis.fetch = makeMockFetch(updates) as typeof fetch;

    const seen: string[] = [];
    const sendInbound = async (sessionKey: string) => {
      seen.push(sessionKey);
      return { seq: 1, inserted: true };
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir);

    // The DM landed in the defaultCwd lane…
    expect(seen).toEqual([workspaceKey(tempDir)]);
    // …and the offset went to the keyed file, NOT the main telegram-offset.json.
    const keyed = JSON.parse(
      await readFile(join(tempDir, ".claude", "hermes", "telegram-offset-teamA.json"), "utf8")
    ) as { offset?: number };
    expect(keyed.offset).toBe(6001);
    await expect(
      readFile(join(tempDir, ".claude", "hermes", "telegram-offset.json"), "utf8")
    ).rejects.toThrow();
  });

  test("legacy gateway: a daemon command keys onDaemonCommand on the defaultCwd lane", async () => {
    // /reset in a legacy bot's DM must reset the legacy project's lane, not the
    // daemon-cwd lane (same one-resolver rule as intake/egress, #87).
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
      defaultCwd: tempDir,
    };
    const updates = [
      {
        update_id: 6100,
        message: {
          message_id: 96,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "/reset",
        },
      },
    ];
    const sent: Array<{ text?: string }> = [];
    globalThis.fetch = makeCapturingFetch(updates, sent) as typeof fetch;
    const calls: Array<{ sessionKey: string; command: string }> = [];
    const onDaemonCommand = async (sessionKey: string, command: string) => {
      calls.push({ sessionKey, command });
      return "LEGACY-RESET-OK";
    };
    await startTelegramGateway(
      config,
      async () => ({ seq: 1, inserted: true }),
      undefined,
      undefined,
      tempDir,
      onDaemonCommand
    );
    expect(calls).toEqual([{ sessionKey: workspaceKey(tempDir), command: "/reset" }]);
  });

  test("N gateways do not stack per-call SIGTERM/SIGINT listeners (shared handlers)", async () => {
    // startTelegramGateway used to process.on() per call — 8 legacy bots + main
    // would pile up listeners toward the MaxListeners warning. The handlers are
    // hoisted: listener count must not grow with gateway count.
    globalThis.fetch = makeMockFetch([]) as typeof fetch;
    const config: TelegramGatewayConfig = { token: "fake-token", allowedUserIds: [42], groupDirectories: {} };
    const before = process.listenerCount("SIGTERM");
    await startTelegramGateway(
      config,
      async () => ({ seq: 1, inserted: true }),
      undefined,
      undefined,
      tempDir
    );
    globalThis.fetch = makeMockFetch([]) as typeof fetch;
    await startTelegramGateway(
      config,
      async () => ({ seq: 1, inserted: true }),
      undefined,
      undefined,
      tempDir
    );
    const after = process.listenerCount("SIGTERM");
    // At most the single shared handler was added across BOTH runs.
    expect(after - before).toBeLessThanOrEqual(1);
  });

  test("#90 real execution: a daemon command routes to onDaemonCommand and replies ITS result (not the static notice)", async () => {
    const config: TelegramGatewayConfig = { token: "fake-token", allowedUserIds: [42], groupDirectories: {} };
    const updates = [
      {
        update_id: 5300,
        message: {
          message_id: 93,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "/reset",
        },
      },
    ];
    const sent: Array<{ text?: string }> = [];
    globalThis.fetch = makeCapturingFetch(updates, sent) as typeof fetch;
    let forwarded = 0;
    const sendInbound = async () => {
      forwarded++;
      return { seq: 1, inserted: true };
    };
    const calls: Array<{ sessionKey: string; command: string }> = [];
    const onDaemonCommand = async (sessionKey: string, command: string) => {
      calls.push({ sessionKey, command });
      return "ROUTED-RESET-OK";
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir, onDaemonCommand);
    // Not forwarded to the model, AND routed to the daemon handler keyed on the
    // chat's lane (same resolver egress uses), with its OWN result replied.
    expect(forwarded).toBe(0);
    expect(calls).toEqual([{ sessionKey: workspaceKey(resolveGroupCwd("42", {})), command: "/reset" }]);
    expect(sent.some((s) => (s.text ?? "").includes("ROUTED-RESET-OK"))).toBe(true);
  });

  test("/model is intercepted with its cwd and friendly-name argument, then replies exactly once", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
    };
    const updates = [
      {
        update_id: 5350,
        message: {
          message_id: 94,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "/Model@testbot   Kimi 3.1 Pro ",
        },
      },
    ];
    const sent: Array<{ text?: string }> = [];
    globalThis.fetch = makeCapturingFetch(updates, sent) as typeof fetch;
    let forwarded = 0;
    const calls: Array<{ command: string; cwd?: string; arg?: string | null }> = [];
    await startTelegramGateway(
      config,
      async () => {
        forwarded++;
        return { seq: 1, inserted: true };
      },
      undefined,
      undefined,
      tempDir,
      async (_sessionKey, command, ctx) => {
        calls.push({ command, cwd: ctx.cwd, arg: ctx.arg });
        return "MODEL-OK";
      }
    );
    expect(forwarded).toBe(0);
    expect(calls).toEqual([
      {
        command: "/model",
        cwd: resolveGroupCwd("42", {}),
        arg: "Kimi 3.1 Pro",
      },
    ]);
    expect(sent.filter((message) => message.text === "MODEL-OK")).toHaveLength(1);
  });

  test("/model scoped to another bot is ignored in respondToAll same-brain groups", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
      respondToAllGroupMessages: true,
    };
    const updates = [
      {
        update_id: 5351,
        message: {
          message_id: 95,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: -100, type: "supergroup" },
          text: "/model@OtherBot 2",
        },
      },
    ];
    const sent: Array<{ text?: string }> = [];
    globalThis.fetch = makeCapturingFetch(updates, sent) as typeof fetch;
    let forwarded = 0;
    const calls: string[] = [];
    await startTelegramGateway(
      config,
      async () => {
        forwarded++;
        return { seq: 1, inserted: true };
      },
      undefined,
      undefined,
      tempDir,
      async (_sessionKey, command) => {
        calls.push(command);
        return "MODEL-OK";
      }
    );
    expect(forwarded).toBe(0);
    expect(calls).toEqual([]);
    expect(sent.filter((message) => message.text === "MODEL-OK")).toHaveLength(0);
  });

  test("scoped group /model is dropped when bot identity is unavailable", async () => {
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
      respondToAllGroupMessages: true,
    };
    const updates = [
      {
        update_id: 5352,
        message: {
          message_id: 96,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: -100, type: "supergroup" },
          text: "/model@OtherBot 2",
        },
      },
    ];
    const sent: Array<{ text?: string }> = [];
    const capture = makeCapturingFetch(updates, sent);
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("/getMe")) {
        return new Response(JSON.stringify({ ok: false, description: "identity unavailable" }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      return capture(input, init);
    }) as typeof fetch;
    let forwarded = 0;
    const calls: string[] = [];
    await startTelegramGateway(
      config,
      async () => {
        forwarded++;
        return { seq: 1, inserted: true };
      },
      undefined,
      undefined,
      tempDir,
      async (_sessionKey, command) => {
        calls.push(command);
        return "MODEL-OK";
      }
    );
    expect(forwarded).toBe(0);
    expect(calls).toEqual([]);
    expect(sent.filter((message) => message.text === "MODEL-OK")).toHaveLength(0);
  });

  test("/peek is intercepted (not forwarded) and routed to onDaemonCommand", async () => {
    const config: TelegramGatewayConfig = { token: "fake-token", allowedUserIds: [42], groupDirectories: {} };
    const updates = [
      {
        update_id: 5400,
        message: {
          message_id: 94,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: 42, type: "private" },
          text: "/peek",
        },
      },
    ];
    const sent: Array<{ text?: string }> = [];
    globalThis.fetch = makeCapturingFetch(updates, sent) as typeof fetch;
    let forwarded = 0;
    const sendInbound = async () => {
      forwarded++;
      return { seq: 1, inserted: true };
    };
    const calls: string[] = [];
    const onDaemonCommand = async (_sessionKey: string, command: string) => {
      calls.push(command);
      return "PANE-HERE";
    };
    await startTelegramGateway(config, sendInbound, undefined, undefined, tempDir, onDaemonCommand);
    expect(forwarded).toBe(0);
    expect(calls).toEqual(["/peek"]);
    expect(sent.some((s) => (s.text ?? "").includes("PANE-HERE"))).toBe(true);
  });

  test("/peek passes chat type + raw argument to onDaemonCommand (privacy gate + lane selector)", async () => {
    // The gateway is the only layer that knows chat.type and sees the raw text —
    // extractTelegramCommand throws the argument away, so both must be handed
    // down explicitly or the DM-only gate and `/peek <lane>` are impossible.
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [42],
      groupDirectories: {},
      respondToAllGroupMessages: true,
    };
    const updates = [
      {
        update_id: 5500,
        message: {
          message_id: 95,
          from: { id: 42, username: "alice", first_name: "Alice" },
          chat: { id: -100, type: "supergroup" },
          text: "/watch@testbot  worldquant ",
        },
      },
    ];
    const sent: Array<{ text?: string }> = [];
    globalThis.fetch = makeCapturingFetch(updates, sent) as typeof fetch;
    const ctxs: Array<{ command: string; chatType?: string; arg?: string | null }> = [];
    const onDaemonCommand = async (
      _sessionKey: string,
      command: string,
      ctx?: { chatType: string; arg: string | null }
    ) => {
      ctxs.push({ command, chatType: ctx?.chatType, arg: ctx?.arg });
      return "OK";
    };
    await startTelegramGateway(
      config,
      async () => ({ seq: 1, inserted: true }),
      undefined,
      undefined,
      tempDir,
      onDaemonCommand
    );
    expect(ctxs).toEqual([{ command: "/watch", chatType: "supergroup", arg: "worldquant" }]);
  });
});

describe("/peek + /watch on Telegram (Discord parity, DM-only)", () => {
  test("isTelegramDaemonCommand intercepts /peek and /watch (scoped + cased)", () => {
    expect(isTelegramDaemonCommand("/peek")).toBe(true);
    expect(isTelegramDaemonCommand("/watch")).toBe(true);
    expect(isTelegramDaemonCommand("/Peek@testbot")).toBe(true);
    expect(isTelegramDaemonCommand("/peek worldquant")).toBe(true);
    // Not a prefix match — a longer word starting with the command must not intercept.
    expect(isTelegramDaemonCommand("/peeking")).toBe(false);
    expect(isTelegramDaemonCommand("peek")).toBe(false);
    // Existing daemon commands keep working.
    expect(isTelegramDaemonCommand("/reset")).toBe(true);
    expect(isTelegramDaemonCommand("/status")).toBe(true);
  });

  test("extractTelegramCommandArg reads the lane selector without breaking command matching", () => {
    expect(extractTelegramCommandArg("/peek worldquant")).toBe("worldquant");
    expect(extractTelegramCommandArg("/peek@testbot worldquant")).toBe("worldquant");
    expect(extractTelegramCommandArg("/peek   spaced   out  ")).toBe("spaced   out");
    expect(extractTelegramCommandArg("/peek")).toBe(null);
    expect(extractTelegramCommandArg("/peek    ")).toBe(null);
    expect(extractTelegramCommandArg("")).toBe(null);
  });

  const lanes: TelegramPeekLane[] = [
    { sessionKey: "workspace:aaaa1111", cwd: "/Users/b/Projects/worldquant" },
    { sessionKey: "workspace:bbbb2222", cwd: "/Users/b/Projects/claude-hermes" },
    { sessionKey: "workspace:cccc3333", cwd: "/Users/b/Projects/worldquant-alpha" },
  ];
  const panes: Record<string, string> = {
    "workspace:aaaa1111": "WORLDQUANT-PANE",
    "workspace:bbbb2222": "HERMES-PANE",
    "workspace:cccc3333": "ALPHA-PANE",
  };
  const capturePane = (key: string) => panes[key] ?? null;
  const listLanes = () => lanes;

  test("a group chat never receives the pane — it is told to DM instead", () => {
    for (const chatType of ["group", "supergroup", "channel"]) {
      const reply = buildTelegramPeekReply({
        sessionKey: "workspace:bbbb2222",
        chatType,
        arg: null,
        capturePane,
        listLanes,
      });
      expect(reply).not.toContain("HERMES-PANE");
      expect(reply).not.toContain("```");
      expect(reply.toLowerCase()).toContain("dm");
    }
  });

  test("a group chat never receives a cross-lane pane either (parameterized form)", () => {
    const reply = buildTelegramPeekReply({
      sessionKey: "workspace:bbbb2222",
      chatType: "supergroup",
      arg: "worldquant",
      capturePane,
      listLanes,
    });
    expect(reply).not.toContain("WORLDQUANT-PANE");
    expect(reply).not.toContain("```");
  });

  test("a private chat gets its own lane's pane in a code fence", () => {
    const reply = buildTelegramPeekReply({
      sessionKey: "workspace:bbbb2222",
      chatType: "private",
      arg: null,
      capturePane,
      listLanes,
    });
    expect(reply).toContain("HERMES-PANE");
    expect(reply).toContain("```");
  });

  test("a long pane is tail-truncated to fit Telegram's 4096-char message limit", () => {
    const long = "x".repeat(9000) + "TAIL-MARKER";
    const reply = buildTelegramPeekReply({
      sessionKey: "workspace:bbbb2222",
      chatType: "private",
      arg: null,
      capturePane: () => long,
      listLanes,
    });
    // Keeps the END of the pane (what just happened), not the beginning.
    expect(reply).toContain("TAIL-MARKER");
    expect(reply).not.toContain("x".repeat(TELEGRAM_PEEK_TAIL_CHARS + 1));
    expect(reply.length).toBeLessThan(4096);
  });

  test("no live lane / empty pane gets a friendly reply, not an empty fence", () => {
    const missing = buildTelegramPeekReply({
      sessionKey: "workspace:nolane",
      chatType: "private",
      arg: null,
      capturePane: () => null,
      listLanes,
    });
    expect(missing).not.toContain("```");
    expect(missing.length).toBeGreaterThan(0);

    const blank = buildTelegramPeekReply({
      sessionKey: "workspace:bbbb2222",
      chatType: "private",
      arg: null,
      capturePane: () => "   \n  ",
      listLanes,
    });
    expect(blank).not.toContain("```");
  });

  test("an argument panes the MATCHED lane, not the chat's own lane", () => {
    const reply = buildTelegramPeekReply({
      sessionKey: "workspace:bbbb2222",
      chatType: "private",
      arg: "hermes",
      capturePane,
      listLanes,
    });
    expect(reply).toContain("HERMES-PANE");

    const other = buildTelegramPeekReply({
      sessionKey: "workspace:bbbb2222",
      chatType: "private",
      arg: "worldquant-alpha",
      capturePane,
      listLanes,
    });
    expect(other).toContain("ALPHA-PANE");
    expect(other).not.toContain("HERMES-PANE");
  });

  test("an argument matching nothing lists the available lanes instead of a pane", () => {
    const reply = buildTelegramPeekReply({
      sessionKey: "workspace:bbbb2222",
      chatType: "private",
      arg: "nosuchproject",
      capturePane,
      listLanes,
    });
    expect(reply).not.toContain("```");
    expect(reply).toContain("worldquant");
    expect(reply).toContain("claude-hermes");
  });

  test("an ambiguous argument lists the matches instead of guessing", () => {
    // "worldquant" is a substring of BOTH worldquant and worldquant-alpha.
    const reply = buildTelegramPeekReply({
      sessionKey: "workspace:bbbb2222",
      chatType: "private",
      arg: "worldquant",
      capturePane,
      listLanes,
    });
    expect(reply).not.toContain("WORLDQUANT-PANE");
    expect(reply).not.toContain("ALPHA-PANE");
    expect(reply).toContain("worldquant-alpha");
  });
});

// ---------------------------------------------------------------------------
// The daemon-command dispatcher. Lives here (not in start.ts, which is 86K and
// effectively untestable) so the routing — including the pre-existing /reset,
// /status and /compact behaviour — is covered. start.ts is a thin adapter that
// supplies the supervisor bindings.
// ---------------------------------------------------------------------------
describe("buildTelegramDaemonReply — command dispatch", () => {
  const lanes: TelegramPeekLane[] = [
    { sessionKey: "workspace:aaaa1111", cwd: "/Users/b/Projects/worldquant" },
  ];

  function makeDeps(overrides: Partial<TelegramDaemonDeps> = {}): TelegramDaemonDeps {
    return {
      resetLane: async () => {},
      getLaneState: () => null,
      capturePane: () => "PANE-TEXT",
      listLanes: () => lanes,
      modelLane: async () => "MODEL-REPORT",
      ...overrides,
    };
  }

  const dmCtx = { chatType: "private", arg: null };

  test("/reset resets the lane and confirms", async () => {
    const reset: string[] = [];
    const reply = await buildTelegramDaemonReply(
      "workspace:aaaa1111",
      "/reset",
      dmCtx,
      makeDeps({
        resetLane: async (k) => {
          reset.push(k);
        },
      })
    );
    expect(reset).toEqual(["workspace:aaaa1111"]);
    expect(reply).toContain("reset");
  });

  test("/status reports the lane state, or says there is no lane", async () => {
    const live = await buildTelegramDaemonReply(
      "workspace:aaaa1111",
      "/status",
      dmCtx,
      makeDeps({ getLaneState: () => "idle" })
    );
    expect(live).toContain("idle");
    expect(live).toContain("workspace:aa");

    const none = await buildTelegramDaemonReply("workspace:zzzz", "/status", dmCtx, makeDeps());
    expect(none).toContain("No active lane");
  });

  test("/model delegates to the shared operation with the gateway cwd", async () => {
    const calls: Array<{
      cwd: string;
      sessionKey: string;
      arg: string | null;
      includeChoices: boolean;
    }> = [];
    const reply = await buildTelegramDaemonReply(
      "workspace:aaaa1111",
      "/model",
      { chatType: "private", arg: "Kimi 3.1 Pro", cwd: "/project" },
      makeDeps({
        modelLane: async (input) => {
          calls.push(input);
          return "Kimi 3.1 Pro — lane recycling";
        },
      })
    );
    expect(calls).toEqual([
      {
        cwd: "/project",
        sessionKey: "workspace:aaaa1111",
        arg: "Kimi 3.1 Pro",
        includeChoices: true,
      },
    ]);
    expect(reply).toBe("Kimi 3.1 Pro — lane recycling");
  });

  test("/status appends the model report when cwd is available", async () => {
    const reply = await buildTelegramDaemonReply(
      "workspace:aaaa1111",
      "/status",
      { chatType: "private", arg: null, cwd: "/project" },
      makeDeps({
        getLaneState: () => "idle",
        modelLane: async () => "configured: Kimi 3.1 Pro",
      })
    );
    expect(reply).toContain("idle");
    expect(reply).toContain("configured: Kimi 3.1 Pro");
  });

  test("/status renders a stale configured route as invalid", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hermes-tg-model-status-"));
    try {
      const overrideFile = join(dir, "overrides.json");
      setLaneOverride("/project", { model: "removed:old-model" }, overrideFile);
      const reply = await buildTelegramDaemonReply(
        "workspace:aaaa1111",
        "/status",
        { chatType: "private", arg: null, cwd: "/project" },
        makeDeps({
          modelLane: async ({ cwd, arg, includeChoices }) => {
            const result = await executeLaneModelCommand({
              cwd,
              arg,
              includeChoices,
              globalModel: "sonnet",
              overrideFile,
              lane: null,
            });
            return result.message;
          },
        })
      );
      expect(reply).toContain("No active lane");
      expect(reply).toContain("configured: unavailable (invalid route)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("/compact still returns the not-wired notice", async () => {
    const reply = await buildTelegramDaemonReply("workspace:aaaa1111", "/compact", dmCtx, makeDeps());
    expect(reply).toContain("/compact");
    expect(reply).not.toContain("PANE-TEXT");
  });

  test("/peek and /watch both return the pane in a DM", async () => {
    for (const cmd of ["/peek", "/watch"]) {
      const reply = await buildTelegramDaemonReply("workspace:aaaa1111", cmd, dmCtx, makeDeps());
      expect(reply).toContain("PANE-TEXT");
      expect(reply).toContain("```");
    }
  });

  test("/peek in a group refuses instead of leaking the pane, and never captures", async () => {
    let captured = 0;
    const reply = await buildTelegramDaemonReply(
      "workspace:aaaa1111",
      "/peek",
      { chatType: "supergroup", arg: null },
      makeDeps({
        capturePane: () => {
          captured++;
          return "PANE-TEXT";
        },
      })
    );
    expect(reply).not.toContain("PANE-TEXT");
    expect(reply.toLowerCase()).toContain("dm");
    expect(captured).toBe(0);
  });

  test("/peek <lane> selects by argument", async () => {
    const reply = await buildTelegramDaemonReply(
      "workspace:other",
      "/peek",
      { chatType: "private", arg: "worldquant" },
      makeDeps({ capturePane: (k) => (k === "workspace:aaaa1111" ? "WQ-PANE" : null) })
    );
    expect(reply).toContain("WQ-PANE");
  });
});

describe("telegram attachment ingress — telegramFileDescriptors", () => {
  const base = (extra: Partial<TelegramMessage>): TelegramMessage => ({
    message_id: 7,
    chat: { id: 42, type: "private" },
    from: { id: 42, username: "u", first_name: "u" },
    ...extra,
  });

  test("a plain text message yields no descriptors", () => {
    expect(telegramFileDescriptors(base({ text: "hi" }))).toEqual([]);
  });

  test("an empty photo array yields no descriptors", () => {
    expect(telegramFileDescriptors(base({ photo: [] }))).toEqual([]);
  });

  test("photo picks the LAST (largest) size variant, not the first", () => {
    const descriptors = telegramFileDescriptors(
      base({
        photo: [
          { file_id: "small", file_size: 1_000, width: 90, height: 90 },
          { file_id: "medium", file_size: 20_000, width: 320, height: 320 },
          { file_id: "large", file_size: 90_000, width: 1280, height: 1280 },
        ],
      })
    );
    expect(descriptors).toHaveLength(1);
    expect(descriptors[0]?.fileId).toBe("large");
    expect(descriptors[0]?.kind).toBe("photo");
    expect(descriptors[0]?.fileSize).toBe(90_000);
  });

  test("a document carries file_name / mime_type / file_size through", () => {
    const [d] = telegramFileDescriptors(
      base({
        document: {
          file_id: "doc1",
          file_name: "report.pdf",
          mime_type: "application/pdf",
          file_size: 4_096,
        },
      })
    );
    expect(d).toEqual({
      fileId: "doc1",
      kind: "document",
      fileName: "report.pdf",
      mimeType: "application/pdf",
      fileSize: 4_096,
    });
  });

  test("every single-object attachment kind is recognised", () => {
    // Written out rather than looped: a computed key of union type infers an
    // index signature, which will not assign to Partial<TelegramMessage>.
    expect(telegramFileDescriptors(base({ voice: { file_id: "a" } }))[0]?.kind).toBe("voice");
    expect(telegramFileDescriptors(base({ video: { file_id: "a" } }))[0]?.kind).toBe("video");
    expect(telegramFileDescriptors(base({ audio: { file_id: "a" } }))[0]?.kind).toBe("audio");
    expect(telegramFileDescriptors(base({ video_note: { file_id: "a" } }))[0]?.kind).toBe("video_note");
    expect(telegramFileDescriptors(base({ animation: { file_id: "a" } }))[0]?.kind).toBe("animation");
    expect(telegramFileDescriptors(base({ sticker: { file_id: "a" } }))[0]?.kind).toBe("sticker");
  });

  test("multiple attachments come back in a stable order, photo first", () => {
    const descriptors = telegramFileDescriptors(
      base({
        photo: [{ file_id: "p1" }],
        document: { file_id: "d1" },
        voice: { file_id: "v1" },
      })
    );
    expect(descriptors.map((d) => d.kind)).toEqual(["photo", "document", "voice"]);
  });

  test("an attachment with no file_id is skipped rather than crashing", () => {
    expect(telegramFileDescriptors(base({ document: { file_id: "" }, photo: [{ file_id: "" }] }))).toEqual(
      []
    );
  });
});

describe("telegram attachment ingress — describeTelegramAttachment", () => {
  test("a photo tells the lane to actually look at the image", () => {
    expect(describeTelegramAttachment({ fileId: "p", kind: "photo" })).toBe(
      "The user attached an image. Inspect this image file directly before answering."
    );
  });

  test("a document names the original filename when Telegram sent one", () => {
    expect(describeTelegramAttachment({ fileId: "d", kind: "document", fileName: "report.pdf" })).toBe(
      "The user attached a document (report.pdf)."
    );
  });

  test("a filename-less attachment omits the parenthetical", () => {
    expect(describeTelegramAttachment({ fileId: "v", kind: "voice" })).toBe("The user attached a voice.");
  });

  test("video_note reads as words, not an identifier", () => {
    expect(describeTelegramAttachment({ fileId: "n", kind: "video_note" })).toBe(
      "The user attached a video note."
    );
  });
});

describe("telegram attachment ingress — telegramAttachmentExt", () => {
  test("the original filename's extension wins over Telegram's file_path", () => {
    expect(
      telegramAttachmentExt({ fileId: "d", kind: "document", fileName: "report.pdf" }, "documents/file_9.bin")
    ).toBe(".pdf");
  });

  test("with no filename it falls back to the file_path extension", () => {
    expect(telegramAttachmentExt({ fileId: "d", kind: "document" }, "documents/file_9.zip")).toBe(".zip");
  });

  test("with neither, each kind has a sane default", () => {
    expect(telegramAttachmentExt({ fileId: "p", kind: "photo" }, "photos/file_9")).toBe(".jpg");
    expect(telegramAttachmentExt({ fileId: "v", kind: "voice" }, "voice/file_9")).toBe(".ogg");
    expect(telegramAttachmentExt({ fileId: "s", kind: "sticker" }, "stickers/file_9")).toBe(".webp");
    expect(telegramAttachmentExt({ fileId: "m", kind: "video" }, "videos/file_9")).toBe(".mp4");
    // A document is the one kind with no meaningful default — better no extension
    // than a wrong one.
    expect(telegramAttachmentExt({ fileId: "d", kind: "document" }, "documents/file_9")).toBe("");
  });
});

describe("telegram attachment ingress — telegramMessageToInbound", () => {
  const allow = { groupDirectories: {}, allowedUserIds: [42] };

  test("a caption-less photo survives instead of being dropped as an empty message", () => {
    const inbound = telegramMessageToInbound(
      {
        message_id: 7,
        chat: { id: 42, type: "private" },
        from: { id: 42, username: "u", first_name: "u" },
        photo: [{ file_id: "p1" }],
      },
      allow
    );
    // This is the whole point: before file ingress, no text meant no message.
    expect(inbound).not.toBeNull();
    expect(inbound?.content).toContain("Inspect this image file directly");
  });

  test("a caption-less document survives and is described to the lane", () => {
    const inbound = telegramMessageToInbound(
      {
        message_id: 8,
        chat: { id: 42, type: "private" },
        from: { id: 42, username: "u", first_name: "u" },
        document: { file_id: "d1", file_name: "report.pdf" },
      },
      allow
    );
    expect(inbound?.content).toContain("The user attached a document (report.pdf).");
  });

  test("a captioned photo keeps BOTH the caption and the attachment line", () => {
    const inbound = telegramMessageToInbound(
      {
        message_id: 9,
        chat: { id: 42, type: "private" },
        from: { id: 42, username: "u", first_name: "u" },
        caption: "睇下呢張",
        photo: [{ file_id: "p1" }],
      },
      allow
    );
    expect(inbound?.content).toContain("睇下呢張");
    expect(inbound?.content).toContain("Inspect this image file directly");
    expect(inbound?.meta.raw).toBe("睇下呢張");
  });

  test("a message with neither text nor attachment is still dropped", () => {
    expect(
      telegramMessageToInbound(
        {
          message_id: 10,
          chat: { id: 42, type: "private" },
          from: { id: 42, username: "u", first_name: "u" },
        },
        allow
      )
    ).toBeNull();
  });

  test("attachments do NOT bypass the allowlist", () => {
    expect(
      telegramMessageToInbound(
        {
          message_id: 11,
          chat: { id: 99, type: "private" },
          from: { id: 99, username: "stranger", first_name: "s" },
          document: { file_id: "d1" },
        },
        allow
      )
    ).toBeNull();
  });

  test("an attachment in a mapped group lands in that group's cwd", () => {
    const dir = tmpdir();
    const inbound = telegramMessageToInbound(
      {
        message_id: 12,
        chat: { id: -100, type: "supergroup" },
        from: { id: 42, username: "u", first_name: "u" },
        voice: { file_id: "v1" },
      },
      { groupDirectories: { "-100": dir }, allowedUserIds: [42] }
    );
    expect(inbound?.cwd).toBe(dir);
    expect(inbound?.content).toContain("The user attached a voice.");
  });
});

describe("telegram attachment retention — pruneOldTelegramAttachments", () => {
  let root: string;
  let inbox: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "hermes-tg-prune-"));
    inbox = join(root, ".claude", "hermes", "inbox", "telegram");
    await mkdir(inbox, { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Write a file and backdate its mtime by `ageMs`. */
  async function seed(name: string, ageMs: number): Promise<string> {
    const p = join(inbox, name);
    await writeFile(p, "x");
    const when = new Date(Date.now() - ageMs);
    await utimes(p, when, when);
    return p;
  }

  test("deletes files older than maxAgeMs and keeps fresh ones", async () => {
    await seed("old-1.jpg", 20 * 24 * 60 * 60_000);
    await seed("old-2.pdf", 15 * 24 * 60 * 60_000);
    await seed("fresh.png", 60_000);

    const removed = await pruneOldTelegramAttachments(14 * 24 * 60 * 60_000, root);

    expect(removed).toBe(2);
    expect(await readdir(inbox)).toEqual(["fresh.png"]);
  });

  test("returns 0 and does not throw when the inbox dir does not exist yet", async () => {
    const empty = await mkdtemp(join(tmpdir(), "hermes-tg-noinbox-"));
    expect(await pruneOldTelegramAttachments(1000, empty)).toBe(0);
    await rm(empty, { recursive: true, force: true });
  });

  test("leaves subdirectories alone — only files are pruned", async () => {
    const sub = join(inbox, "keep-me");
    await mkdir(sub, { recursive: true });
    const when = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    await utimes(sub, when, when);

    expect(await pruneOldTelegramAttachments(1000, root)).toBe(0);
    expect(await readdir(inbox)).toEqual(["keep-me"]);
  });
});

describe("telegram attachment retention — every lane dir, not just the daemon's", () => {
  /**
   * Downloads land in the RECEIVING lane's cwd, so a sweep that only looked at
   * `process.cwd()` would leave every mapped group's and every legacy bot's
   * media on disk forever. Regression guard for that silent leak.
   */
  test("no-cwd prune also sweeps mapped group dirs and legacy bot cwds", async () => {
    const daemon = await mkdtemp(join(tmpdir(), "hermes-tg-daemon-"));
    const lane = await mkdtemp(join(tmpdir(), "hermes-tg-lane-"));
    const legacy = await mkdtemp(join(tmpdir(), "hermes-tg-legacy-"));
    const roots = [daemon, lane, legacy];
    const stale = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    const inboxOf = (root: string) => join(root, ".claude", "hermes", "inbox", "telegram");

    for (const root of roots) {
      await mkdir(inboxOf(root), { recursive: true });
      const f = join(inboxOf(root), "stale.jpg");
      await writeFile(f, "x");
      await utimes(f, stale, stale);
    }

    await writeFile(
      join(daemon, ".claude", "hermes", "settings.json"),
      JSON.stringify({
        telegram: {
          token: "t",
          allowedUserIds: [42],
          groupDirectories: { "-1009999": lane },
          legacyBots: [{ token: "l", cwd: legacy, label: "legacy-a" }],
        },
      })
    );

    const originalCwd = process.cwd();
    try {
      process.chdir(daemon);
      await reloadSettings();
      expect(await pruneOldTelegramAttachments(14 * 24 * 60 * 60_000)).toBe(3);
      for (const root of roots) expect(await readdir(inboxOf(root))).toEqual([]);
    } finally {
      process.chdir(originalCwd);
      resetSettingsCacheForTest();
      for (const root of roots) await rm(root, { recursive: true, force: true });
    }
  });
});

describe("telegram attachment lines — buildAttachmentLines", () => {
  const voice: TelegramFileDescriptor = { fileId: "v1", kind: "voice" };
  const doc: TelegramFileDescriptor = { fileId: "d1", kind: "document" };

  test("a failed download degrades to one explanatory line", async () => {
    const lines = await buildAttachmentLines(doc, null, async () => "never called");
    expect(lines).toEqual(["Attachment (document) could not be downloaded (too large or unavailable)."]);
  });

  test("a non-voice attachment is never sent to the transcriber", async () => {
    let called = false;
    const lines = await buildAttachmentLines(doc, "/tmp/report.pdf", async () => {
      called = true;
      return "nope";
    });
    expect(called).toBe(false);
    expect(lines).toEqual(["Attachment (document) saved locally: /tmp/report.pdf"]);
  });

  test("a voice clip adds a transcript line under the saved path", async () => {
    const lines = await buildAttachmentLines(voice, "/tmp/v.oga", async () => "  記得買牛奶  ");
    expect(lines).toEqual(["Attachment (voice) saved locally: /tmp/v.oga", "Voice transcript: 記得買牛奶"]);
  });

  test("an empty transcript adds no line rather than an empty one", async () => {
    const lines = await buildAttachmentLines(voice, "/tmp/v.oga", async () => "   ");
    expect(lines).toEqual(["Attachment (voice) saved locally: /tmp/v.oga"]);
  });

  test("a transcription failure degrades to the saved path — the file is never lost", async () => {
    const lines = await buildAttachmentLines(voice, "/tmp/v.oga", async () => {
      throw new Error("whisper binary missing");
    });
    expect(lines).toEqual(["Attachment (voice) saved locally: /tmp/v.oga"]);
  });
});

describe("per-user lane ACL — telegramMessageToInbound", () => {
  let tempDir: string;
  let projA: string;
  let projB: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-acl-"));
    projA = join(tempDir, "projA");
    projB = join(tempDir, "projB");
    await mkdir(projA, { recursive: true });
    await mkdir(projB, { recursive: true });
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const msgFrom = (userId: number, chatId: number, type: "private" | "supergroup") => ({
    message_id: 7,
    chat: { id: chatId, type },
    from: { id: userId, username: "u", first_name: "u" },
    text: "hi",
  });

  test("(spec 1) an unscoped user is untouched — every mapped chat still resolves", () => {
    // The whole point of fail-open-by-absence: naming ONE outsider must not
    // quietly re-gate Benjamin, who has no entry.
    const inbound = telegramMessageToInbound(msgFrom(42, -100, "supergroup"), {
      groupDirectories: { "-100": projA },
      allowedUserIds: [42, 777],
      userLanes: { "777": [projB] },
    });
    expect(inbound?.cwd).toBe(projA);
  });

  test("(spec 2) a scoped user reaches a group that resolves onto their list", () => {
    const inbound = telegramMessageToInbound(msgFrom(777, -100, "supergroup"), {
      groupDirectories: { "-100": projA },
      allowedUserIds: [777],
      userLanes: { "777": [projA] },
    });
    expect(inbound?.cwd).toBe(projA);
  });

  test("(spec 3) a scoped user in a mapped group resolving elsewhere is dropped", () => {
    // This is the hole the ACL closes: the user passes allowedUserIds, the group
    // IS mapped, and before this gate the message would have run in projB.
    const inbound = telegramMessageToInbound(msgFrom(777, -200, "supergroup"), {
      groupDirectories: { "-200": projB },
      allowedUserIds: [777],
      userLanes: { "777": [projA] },
    });
    expect(inbound).toBeNull();
  });

  test("(spec 6) an empty array locks a user out of their own DM", () => {
    const inbound = telegramMessageToInbound(msgFrom(777, 777, "private"), {
      groupDirectories: {},
      allowedUserIds: [777],
      defaultCwd: projA,
      userLanes: { "777": [] },
    });
    expect(inbound).toBeNull();
  });

  test("the gate runs on the RESOLVED cwd, so a legacy bot's defaultCwd is what is checked", () => {
    // Same chat id, two gateways: on a legacy bot the DM resolves to defaultCwd.
    // A chat-id-based ACL could not tell these apart.
    const base = { groupDirectories: {}, allowedUserIds: [777], userLanes: { "777": [projA] } };
    expect(telegramMessageToInbound(msgFrom(777, 777, "private"), { ...base, defaultCwd: projA })?.cwd).toBe(
      projA
    );
    expect(telegramMessageToInbound(msgFrom(777, 777, "private"), { ...base, defaultCwd: projB })).toBeNull();
  });

  test("a MISSING mapped dir is gated on the fallback cwd, matching what would actually run", () => {
    // #87 again: intake falls back to the daemon cwd for a missing dir. The ACL
    // must check that fallback, not the path on paper — otherwise scoping a user
    // to a typo'd dir would hand them the daemon lane.
    const missing = join(tempDir, "nope-does-not-exist");
    const inbound = telegramMessageToInbound(msgFrom(777, -300, "supergroup"), {
      groupDirectories: { "-300": missing },
      allowedUserIds: [777],
      userLanes: { "777": [missing] },
    });
    expect(inbound).toBeNull();
  });

  test("no userLanes key at all → the config behaves exactly as before the ACL existed", () => {
    const inbound = telegramMessageToInbound(msgFrom(777, -100, "supergroup"), {
      groupDirectories: { "-100": projA },
      allowedUserIds: [777],
    });
    expect(inbound?.cwd).toBe(projA);
  });
});

describe("per-user lane ACL — propagation to legacy gateways + hot reload", () => {
  test("legacy gateways inherit the MAIN userLanes map and its live provider", () => {
    // Not per-bot, deliberately: a legacy gateway inherits groupDirectories, so
    // without inheriting the ACL a scoped user could reach any mapped group just
    // by DMing a different bot — the exact hole this closes.
    const userLanes = { "777": ["/p/projA"] };
    const provider = () => ({ "777": ["/p/projB"] });
    const configs = buildLegacyGatewayConfigs(
      {
        allowedUserIds: [42],
        groupDirectories: { "-100": "/p/mapped" },
        userLanes,
        legacyBots: [
          { token: "tok-a", cwd: "/p/a" },
          { token: "tok-b", cwd: "/p/b" },
        ],
      },
      undefined,
      undefined,
      provider
    );
    expect(configs.map((c) => c.userLanes)).toEqual([userLanes, userLanes]);
    expect(configs.map((c) => c.liveUserLanes)).toEqual([provider, provider]);
    expect(withLiveGroupSettings(configs[0]!).userLanes).toEqual({ "777": ["/p/projB"] });
  });

  test("withLiveGroupSettings TAKES an undefined provider result — deleting the block un-scopes live", () => {
    // Unlike liveGroupDirectories, undefined is a real value here ("no ACL
    // configured"). If it were skipped, removing someone's scope would need a
    // daemon restart — which kills every live lane on the machine.
    const out = withLiveGroupSettings({
      token: "tok",
      allowedUserIds: [42],
      groupDirectories: {},
      userLanes: { "777": ["/p/a"] },
      liveUserLanes: () => undefined,
    });
    expect(out.userLanes).toBeUndefined();
  });

  test("a THROWING provider keeps the captured map — a broken read must not widen access", () => {
    const out = withLiveGroupSettings({
      token: "tok",
      allowedUserIds: [42],
      groupDirectories: {},
      userLanes: { "777": ["/p/a"] },
      liveUserLanes: () => {
        throw new Error("settings.json is mid-write");
      },
    });
    expect(out.userLanes).toEqual({ "777": ["/p/a"] });
  });

  test("no provider wired → the captured map is used (tests/embedders unaffected)", () => {
    const base = {
      token: "tok",
      allowedUserIds: [42],
      groupDirectories: {},
      userLanes: { "777": ["/p/a"] },
    };
    expect(withLiveGroupSettings(base)).toBe(base);
  });
});

// ---------------------------------------------------------------------------
// Live allowlist (liveAllowedUserIds). Telegram INGRESS used to read the list
// captured when the gateway booted, so onboarding or cutting off a user needed
// a daemon restart — which kills every live lane — while EGRESS and Discord
// both already read it live. These lock ingress to the same live read, and lock
// down the two directions that must NOT change: a broken provider must never
// widen access, and a legacy bot's own allowlist must never be overwritten.
// ---------------------------------------------------------------------------

describe("live Telegram allowlist — liveAllowedUserIds", () => {
  const base = {
    token: "tok",
    allowedUserIds: [42],
    groupDirectories: {},
  };

  test("provider wired → the live list replaces the captured one, and gates intake", () => {
    const out = withLiveGroupSettings({ ...base, liveAllowedUserIds: () => [42, 777] });
    expect(out.allowedUserIds).toEqual([42, 777]);
    // The point of the whole change: a user added to settings.json passes the
    // fail-closed gate on the next message, with no daemon restart.
    expect(isTelegramAllowed(777, out)).toBe(true);
    expect(isTelegramAllowed(999, out)).toBe(false);
  });

  test("an EMPTY live list is TAKEN — revoking everyone must not need a restart", () => {
    // Unlike liveGroupDirectories, [] is a real value here: isTelegramAllowed is
    // fail-closed on empty, so this narrows access to nobody. Narrowing is the
    // safe direction and matches egress.
    const out = withLiveGroupSettings({ ...base, liveAllowedUserIds: () => [] });
    expect(out.allowedUserIds).toEqual([]);
    expect(isTelegramAllowed(42, out)).toBe(false);
  });

  test("a non-array result keeps the captured list — it must never reach isTelegramAllowed", () => {
    // undefined would throw on `.length` inside the gate and take the poll loop
    // with it, so it is rejected rather than taken (the opposite of userLanes,
    // where undefined is the meaningful "no ACL" state).
    const out = withLiveGroupSettings({
      ...base,
      liveAllowedUserIds: () => undefined as unknown as number[],
    });
    expect(out.allowedUserIds).toEqual([42]);
    expect(isTelegramAllowed(42, out)).toBe(true);
  });

  test("a THROWING provider keeps the captured list — a broken read must not widen access", () => {
    const out = withLiveGroupSettings({
      ...base,
      liveAllowedUserIds: () => {
        throw new Error("settings.json is mid-write");
      },
    });
    expect(out.allowedUserIds).toEqual([42]);
  });

  test("no provider wired → the captured config is returned as-is (tests/embedders unaffected)", () => {
    expect(withLiveGroupSettings(base)).toBe(base);
  });

  test("a legacy bot INHERITING the main allowlist gets the live provider", () => {
    const provider = () => [42, 777];
    const configs = buildLegacyGatewayConfigs(
      {
        allowedUserIds: [42],
        groupDirectories: {},
        legacyBots: [{ token: "tok-a", cwd: "/p/a" }],
      },
      undefined,
      undefined,
      undefined,
      provider
    );
    expect(configs[0]!.allowedUserIds).toEqual([42]);
    expect(configs[0]!.liveAllowedUserIds).toBe(provider);
    expect(withLiveGroupSettings(configs[0]!).allowedUserIds).toEqual([42, 777]);
  });

  test("a legacy bot with its OWN allowlist gets NO provider and keeps its list", () => {
    // Its allowlist is per-gateway identity. Wiring the main provider here would
    // silently replace it with the main list on the bot's first inbound message.
    const provider = () => [42, 777];
    const configs = buildLegacyGatewayConfigs(
      {
        allowedUserIds: [42],
        groupDirectories: {},
        legacyBots: [{ token: "tok-b", cwd: "/p/b", allowedUserIds: [1234] }],
      },
      undefined,
      undefined,
      undefined,
      provider
    );
    expect(configs[0]!.allowedUserIds).toEqual([1234]);
    expect(configs[0]!.liveAllowedUserIds).toBeUndefined();
    expect(withLiveGroupSettings(configs[0]!).allowedUserIds).toEqual([1234]);
    expect(isTelegramAllowed(777, withLiveGroupSettings(configs[0]!))).toBe(false);
  });
});

describe("per-user lane ACL — daemon commands are gated too", () => {
  const originalFetch = globalThis.fetch;
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), "hermes-tg-aclcmd-"));
    await mkdir(join(tempDir, ".claude", "hermes"), { recursive: true });
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await rm(tempDir, { recursive: true, force: true });
  });

  function mockFetch(updates: unknown[], sent: Array<{ text?: string }>) {
    let calls = 0;
    return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.includes("/getMe")) {
        return new Response(
          JSON.stringify({
            ok: true,
            result: { id: 999, username: "testbot", can_read_all_group_messages: false },
          }),
          { headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/getUpdates")) {
        calls++;
        if (calls === 1) {
          return new Response(JSON.stringify({ ok: true, result: updates }), {
            headers: { "Content-Type": "application/json" },
          });
        }
        process.emit("SIGINT");
        return new Response(JSON.stringify({ ok: true, result: [] }), {
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/sendMessage")) {
        const body = typeof init?.body === "string" ? (JSON.parse(init.body) as { text?: string }) : {};
        sent.push({ text: body.text });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        headers: { "Content-Type": "application/json" },
      });
    };
  }

  const cmdUpdate = (cmd: string) => [
    {
      update_id: 7100,
      message: {
        message_id: 96,
        from: { id: 777, username: "outsider", first_name: "O" },
        chat: { id: 777, type: "private" },
        text: cmd,
      },
    },
  ];

  for (const cmd of ["/reset", "/status", "/peek"]) {
    test(`${cmd} from an out-of-scope user never reaches the lane, and answers nothing`, async () => {
      // /peek dumps the lane's tmux pane, /reset wipes its transcript — gating
      // ordinary messages only would make the ACL a formality. Silent on purpose:
      // any reply confirms the lane exists to someone not scoped to it.
      const sent: Array<{ text?: string }> = [];
      globalThis.fetch = mockFetch(cmdUpdate(cmd), sent) as typeof fetch;
      const calls: string[] = [];
      const config: TelegramGatewayConfig = {
        token: "fake-token",
        allowedUserIds: [777],
        groupDirectories: {},
        defaultCwd: tempDir,
        userLanes: { "777": ["/p/somewhere-else"] },
      };
      await startTelegramGateway(
        config,
        async () => ({ seq: 1, inserted: true }),
        undefined,
        undefined,
        tempDir,
        async (sessionKey, command) => {
          calls.push(`${sessionKey}:${command}`);
          return "SHOULD-NOT-HAPPEN";
        }
      );
      expect(calls).toEqual([]);
      expect(sent).toEqual([]);
    });
  }

  for (const command of ["/reset", "/status", "/peek"]) {
    test(`scoped legacy ${command} uses the exact chat policy`, async () => {
      const sent: Array<{ text?: string }> = [];
      const updates = [
        {
          update_id: 1,
          message: {
            message_id: 1,
            from: { id: 101, first_name: "test" },
            chat: { id: -200, type: "group" },
            text: command,
            entities: [{ type: "bot_command", offset: 0, length: command.length }],
          },
        },
        {
          update_id: 2,
          message: {
            message_id: 2,
            from: { id: 103, first_name: "test" },
            chat: { id: 103, type: "private" },
            text: command,
            entities: [{ type: "bot_command", offset: 0, length: command.length }],
          },
        },
        {
          update_id: 3,
          message: {
            message_id: 3,
            from: { id: 103, first_name: "test" },
            chat: { id: -100, type: "supergroup" },
            text: command,
            entities: [{ type: "bot_command", offset: 0, length: command.length }],
          },
        },
      ];
      globalThis.fetch = mockFetch(updates, sent) as typeof fetch;
      const calls: string[] = [];
      await startTelegramGateway(
        {
          token: "fake-scoped",
          allowedUserIds: [101],
          groupAllowedUserIds: { "-100": [103] },
          groupDirectories: {},
          defaultCwd: tempDir,
        },
        async () => {
          throw new Error("command reached ordinary intake");
        },
        undefined,
        undefined,
        tempDir,
        async (key, cmd) => {
          calls.push(`${key}:${cmd}`);
          return "AUTHORIZED";
        }
      );
      expect(calls).toEqual([`${workspaceKey(tempDir)}:${command}`]);
      expect(sent).toEqual([{ text: "AUTHORIZED" }]);
    });
  }

  for (const command of ["/reset", "/status", "/peek"]) {
    test(`scoped legacy ${command} drops when its project folder is missing`, async () => {
      const missingCwd = join(tempDir, "missing-project");
      const sent: Array<{ text?: string }> = [];
      const updates = [
        {
          update_id: 1,
          message: {
            message_id: 1,
            from: { id: 101, first_name: "test" },
            chat: { id: -100, type: "supergroup" },
            text: command,
            entities: [{ type: "bot_command", offset: 0, length: command.length }],
          },
        },
        {
          update_id: 2,
          message: {
            message_id: 2,
            from: { id: 101, first_name: "test" },
            chat: { id: -200, type: "supergroup" },
            text: command,
            entities: [{ type: "bot_command", offset: 0, length: command.length }],
          },
        },
        {
          update_id: 3,
          message: {
            message_id: 3,
            from: { id: 101, first_name: "test" },
            chat: { id: 101, type: "private" },
            text: command,
          },
        },
      ];
      globalThis.fetch = mockFetch(updates, sent) as typeof fetch;
      const calls: string[] = [];
      await startTelegramGateway(
        {
          token: "fake-scoped",
          allowedUserIds: [101],
          groupAllowedUserIds: { "-100": [101], "-200": [101] },
          groupDirectories: { "-100": missingCwd },
          defaultCwd: missingCwd,
        },
        async () => {
          throw new Error("command reached ordinary intake");
        },
        undefined,
        undefined,
        tempDir,
        async (key, cmd) => {
          calls.push(`${key}:${cmd}`);
          return "SHOULD-NOT-HAPPEN";
        }
      );
      expect(calls).toEqual([]);
      expect(sent).toEqual([]);
    });
  }

  test("the same command from an IN-scope user still works (the gate is not a blanket off-switch)", async () => {
    const sent: Array<{ text?: string }> = [];
    globalThis.fetch = mockFetch(cmdUpdate("/reset"), sent) as typeof fetch;
    const calls: string[] = [];
    const config: TelegramGatewayConfig = {
      token: "fake-token",
      allowedUserIds: [777],
      groupDirectories: {},
      defaultCwd: tempDir,
      userLanes: { "777": [tempDir] },
    };
    await startTelegramGateway(
      config,
      async () => ({ seq: 1, inserted: true }),
      undefined,
      undefined,
      tempDir,
      async (sessionKey, command) => {
        calls.push(`${sessionKey}:${command}`);
        return "RESET-OK";
      }
    );
    expect(calls).toEqual([`${workspaceKey(tempDir)}:/reset`]);
  });
});
