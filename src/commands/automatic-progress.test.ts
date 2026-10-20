import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionUuidFor, transcriptPathFor } from "../broker/sessions";
import { createAutomaticProgress } from "./automatic-progress";
import { createActivityFeed, createProgressRouting } from "./activity-feed";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "hermes-auto-progress-"));
  dirs.push(home);
  const entry = {
    sessionKey: "workspace:testing",
    cwd: "/fixture/project",
    freshSessionId: undefined as string | undefined,
    relayPending: undefined as { since: number; promptTail: string } | undefined,
    lastActivityAt: 123,
    lastEgressAt: 456,
    bootAt: Date.parse("2026-10-07T11:00:00Z"),
  };
  let pane: string | null = "· OLD_PRIVATE_TASK_TITLE… (still thinking with high effort)";
  let clock = Date.parse("2026-10-07T11:00:00Z");
  let mutations = 0;
  const visible: string[] = [];
  const get = () => entry;
  const supervisor = {
    get,
    capturePane: () => pane,
    markActivity: () => {
      mutations++;
    },
    markPong: () => {
      mutations++;
    },
  };
  const path = () =>
    transcriptPathFor(entry.cwd, entry.freshSessionId ?? sessionUuidFor(entry.sessionKey), home);
  mkdirSync(join(home, ".claude", "projects", "-fixture-project"), { recursive: true });
  writeFileSync(path(), "");
  const feed = createActivityFeed(() => ({
    post: async (_chat, text) => {
      visible.push(text);
      return "id";
    },
    edit: async (_chat, _id, text) => {
      visible.push(text);
    },
    del: async () => {},
  }));
  const automatic = createAutomaticProgress({
    supervisor,
    post: (chat, text) => feed.status(chat, text, "discord", "automatic"),
    clear: (chat) => feed.clear(chat, "automatic"),
    pollMs: 5,
    now: () => clock,
    home,
  });
  let sequence = 0;
  const append = (data: object) =>
    appendFileSync(
      path(),
      `${JSON.stringify({ uuid: `u${++sequence}`, timestamp: new Date(++clock).toISOString(), ...data })}\n`
    );
  const tool = (id: string, name: string) =>
    append({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name, input: { file: "PRIVATE_PATH" } }] },
    });
  const result = (id: string) =>
    append({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: "PRIVATE_OUTPUT" }] },
    });
  const tick = async () => {
    await Bun.sleep(18);
  };
  return {
    automatic,
    entry,
    visible,
    path,
    tool,
    result,
    append,
    tick,
    pane: (next: string | null) => {
      pane = next;
    },
    mutations: () => mutations,
    advance: () => {
      clock += 60_000;
    },
  };
}

test("native spinner keeps its verb, elapsed time and tokens alongside tool progress", async () => {
  const f = fixture();
  f.pane("✽ Whirlpooling… (1m 1s · ↓ 174 tokens)");
  f.automatic.arm(f.entry.sessionKey, "chat");
  try {
    f.tool("r", "Read");
    await f.tick();
    expect(f.visible.at(-1)).toBe("✽ Whirlpooling… (1m 1s · ↓ 174 tokens)\n  ⎿ Read · 已開始 (19:00:00 HKT)");
    f.pane("✻ Whirlpooling… (1m 2s · ↓ 200 tokens)");
    await f.tick();
    expect(f.visible.at(-1)).toContain("Whirlpooling… (1m 2s · ↓ 200 tokens)");
    expect(f.mutations()).toBe(0);
  } finally {
    f.automatic.stop();
  }
});

test("native display never forwards custom titles, subagent descriptions or arbitrary footer details", async () => {
  const f = fixture();
  f.pane(
    "✽ Whirlpooling… (1m 1s · PRIVATE_DETAIL · ↓ 174 tokens)\n○ general-purpose PRIVATE_CHILD 4s · ↓ 50 tokens"
  );
  f.automatic.arm(f.entry.sessionKey, "chat");
  try {
    await f.tick();
    expect(f.visible.at(-1)).toContain("Whirlpooling");
    expect(f.visible.at(-1)).toContain("174 tokens");
    expect(f.visible.at(-1)).not.toContain("PRIVATE");
    f.pane("✽ CustomerSecret… (1m 2s · ↓ 180 tokens)");
    await f.tick();
    expect(f.visible.at(-1)).not.toContain("CustomerSecret");
    expect(f.visible.at(-1)).toContain("1m 2s");
    expect(f.visible.at(-1)).toBe("· Working… (1m 2s · ↓ 180 tokens)");
  } finally {
    f.automatic.stop();
  }
});

test("an unrecognized pane says the lane is idle with a reply pending, not that it errored or waits for you", async () => {
  const f = fixture();
  f.pane("unrecognized render\n❯ ");
  f.automatic.arm(f.entry.sessionKey, "chat");
  try {
    await f.tick();
    expect(f.visible.at(-1)).toBe("· 閒置，未覆 / Idle, reply pending");
    expect(f.visible.at(-1)).not.toContain("Awaiting next update");
    f.entry.relayPending = { since: 1, promptTail: "PRIVATE_PROMPT" };
    await f.tick();
    expect(f.visible.at(-1)).toContain("Waiting for you");
  } finally {
    f.automatic.stop();
  }
});

test("automatic UI posts safe Read metadata without calling liveness mutation callbacks", async () => {
  const f = fixture();
  f.automatic.arm(f.entry.sessionKey, "chat");
  try {
    f.tool("r", "Read");
    await f.tick();
    expect(f.visible.at(-1)).toContain("Read");
    expect(f.visible.at(-1)).toContain("已開始");
    expect(f.visible.join("\n")).not.toContain("PRIVATE");
    expect(f.entry.lastActivityAt).toBe(123);
    expect(f.entry.lastEgressAt).toBe(456);
    expect(f.mutations()).toBe(0);
    const count = f.visible.length;
    f.advance();
    await f.tick();
    expect(f.visible.length).toBe(count);
    expect(f.mutations()).toBe(0);
  } finally {
    f.automatic.stop();
  }
});

test("unchanged automatic status retries a failed delivery without refreshing liveness", async () => {
  const f = fixture();
  let attempts = 0;
  const feed = createActivityFeed(() => ({
    post: async (_chat, text) => {
      attempts++;
      if (attempts === 1) throw new Error("temporary failure");
      f.visible.push(text);
      return "id";
    },
    edit: async (_chat, _id, text) => {
      f.visible.push(text);
    },
    del: async () => {},
  }));
  const automatic = createAutomaticProgress({
    supervisor: { get: () => f.entry, capturePane: () => "✶ Working… (1s)" },
    post: (chat, text) => feed.status(chat, text, "discord", "automatic"),
    clear: (chat) => feed.clear(chat, "automatic"),
    pollMs: 5,
  });
  automatic.arm(f.entry.sessionKey, "chat");
  try {
    await f.tick();
    await f.tick();
    expect(f.visible.length).toBe(1);
    expect(attempts).toBe(2);
    expect(f.entry.lastActivityAt).toBe(123);
    expect(f.entry.lastEgressAt).toBe(456);
  } finally {
    automatic.stop();
  }
});

test("a failed follow-up card migration retries unchanged automatic content", async () => {
  const f = fixture();
  const visible = new Map<string, { chat: string; text: string }>();
  let next = 0;
  let fail = false;
  const feed = createActivityFeed(() => ({
    post: async (chat, text) => {
      if (fail) throw new Error("temporary POST failure");
      const id = String(++next);
      visible.set(id, { chat, text });
      return id;
    },
    edit: async (chat, id, text) => {
      visible.set(id, { chat, text });
    },
    del: async (_chat, id) => {
      visible.delete(id);
    },
  }));
  const routing = createProgressRouting(feed, async (_sk, chat, text, publish) => publish(chat, text));
  const automatic = createAutomaticProgress({
    supervisor: { get: () => f.entry, capturePane: () => "✶ Working… (1s)" },
    post: (chat, text) => feed.status(routing.target(chat), text, "discord", "automatic"),
    clear: (chat) => feed.clear(routing.target(chat), "automatic"),
    pollMs: 5,
  });
  automatic.arm(f.entry.sessionKey, "parent");
  try {
    await f.tick();
    await routing.redirect("parent", "thread");
    fail = true;
    expect(
      automatic.retainInbound(f.entry.sessionKey, "parent", true, () => routing.resetTarget("parent"))
    ).toBe(true);
    await f.tick();
    expect(visible.size).toBe(0);
    fail = false;
    await f.tick();
    expect([...visible.values()]).toEqual([{ chat: "parent", text: "✶ Working… (1s)" }]);
  } finally {
    automatic.stop();
  }
});

test("ending automatic post-final activity preserves manual and pending gated progress", async () => {
  const f = fixture();
  const visible = new Map<string, string>();
  const feed = createActivityFeed(() => ({
    post: async (_chat, text) => {
      visible.set("id", text);
      return "id";
    },
    edit: async (_chat, id, text) => {
      visible.set(id, text);
    },
    del: async (_chat, id) => {
      visible.delete(id);
    },
  }));
  let release!: () => void;
  const routing = createProgressRouting(feed, async (_sk, chat, text, publish) => {
    await new Promise<void>((done) => {
      release = done;
    });
    await publish(chat, text);
  });
  const automatic = createAutomaticProgress({
    supervisor: { get: () => f.entry, capturePane: () => "✶ Working… (1s)" },
    post: (chat, text) => feed.status(chat, text, "discord", "automatic"),
    clear: (chat) => feed.clear(chat, "automatic"),
    pollMs: 5,
  });
  automatic.arm(f.entry.sessionKey, "chat", "working");
  await f.tick();
  await feed.status("chat", "人工進度", "discord", "progress");
  const pending = routing.progress(f.entry.sessionKey, "chat", "較新人工進度");
  expect(automatic.endWorking("chat")).toBe(true);
  await f.tick();
  expect([...visible.values()]).toEqual(["⏺ 人工進度"]);
  release();
  await pending;
  expect([...visible.values()]).toEqual(["⏺ 較新人工進度"]);
});

test("follow-up arm preserves in-flight correlation and the same observer", async () => {
  const f = fixture();
  f.automatic.arm(f.entry.sessionKey, "chat");
  try {
    f.tool("slow", "Bash");
    await f.tick();
    f.automatic.arm(f.entry.sessionKey, "chat");
    f.append({ type: "user", message: { content: "PRIVATE_FOLLOWUP" } });
    f.result("slow");
    await f.tick();
    expect(f.visible.at(-1)).toContain("Bash");
    expect(f.visible.at(-1)).toContain("已返回");
  } finally {
    f.automatic.stop();
  }
});

test("follow-up reconciles routing while retaining observed tool correlation", async () => {
  const f = fixture();
  f.automatic.arm(f.entry.sessionKey, "parent");
  f.tool("slow", "Bash");
  await f.tick();
  let resets = 0;
  expect(
    f.automatic.retainInbound?.(f.entry.sessionKey, "parent", true, async () => {
      resets++;
    })
  ).toBe(true);
  f.result("slow");
  await f.tick();
  expect(resets).toBe(1);
  expect(f.visible.at(-1)).toContain("Bash");
  expect(f.visible.at(-1)).toContain("已返回");
  f.automatic.stop();
});

test("follow-up obeys a removed live stream opt-in", async () => {
  const f = fixture();
  f.automatic.arm(f.entry.sessionKey, "chat");
  await f.tick();
  expect(f.automatic.retainInbound?.(f.entry.sessionKey, "chat", false, async () => {})).toBe(false);
  expect(f.automatic.has("chat")).toBe(false);
  const count = f.visible.length;
  f.tool("later", "Read");
  await f.tick();
  expect(f.visible.length).toBe(count);
  f.automatic.stop();
});

test("final disarm removes observer and prevents a late result becoming new-episode progress", async () => {
  const f = fixture();
  f.automatic.arm(f.entry.sessionKey, "chat");
  f.tool("slow", "Bash");
  await f.tick();
  f.automatic.disarm("chat");
  const count = f.visible.length;
  f.result("slow");
  await f.tick();
  expect(f.visible.length).toBe(count);
  f.automatic.arm(f.entry.sessionKey, "chat");
  try {
    await f.tick();
    expect(f.visible.at(-1)).not.toContain("Bash");
    expect(f.visible.at(-1)).not.toContain("PRIVATE");
  } finally {
    f.automatic.stop();
  }
});

test("waiting, blocker and compaction remain distinct from recent tool metadata", async () => {
  const f = fixture();
  f.automatic.arm(f.entry.sessionKey, "chat");
  try {
    f.tool("r", "Read");
    await f.tick();
    f.entry.relayPending = { since: 1, promptTail: "PRIVATE_USER_PROMPT" };
    await f.tick();
    expect(f.visible.at(-1)).toContain("Waiting for you");
    f.entry.relayPending = undefined;
    f.pane("API Error: 503 auth_unavailable: no auth available PRIVATE_SECRET");
    await f.tick();
    expect(f.visible.at(-1)).toContain("Blocked");
    f.pane("✳ Compacting conversation… (12s)");
    await f.tick();
    expect(f.visible.at(-1)).toContain("Compacting");
    expect(f.visible.join("\n")).not.toContain("PRIVATE");
  } finally {
    f.automatic.stop();
  }
});

test("post-final working observer ends without stopping an active inbound observer", async () => {
  const f = fixture();
  f.automatic.arm(f.entry.sessionKey, "chat", "working");
  await f.tick();
  expect(f.automatic.endWorking?.("chat")).toBe(true);
  expect(f.automatic.has("chat")).toBe(false);
  f.automatic.arm(f.entry.sessionKey, "chat", "working");
  f.automatic.arm(f.entry.sessionKey, "chat", "turn");
  try {
    expect(f.automatic.endWorking?.("chat")).toBe(false);
    expect(f.automatic.has("chat")).toBe(true);
  } finally {
    f.automatic.stop();
  }
});

test("freshSessionId switches reader to the new lane transcript", async () => {
  const f = fixture();
  f.automatic.arm(f.entry.sessionKey, "chat");
  try {
    f.tool("r", "Read");
    await f.tick();
    f.entry.freshSessionId = "new-session";
    writeFileSync(f.path(), "");
    await f.tick();
    expect(f.visible.at(-1)).not.toContain("Read");
    f.tool("s", "Skill");
    await f.tick();
    expect(f.visible.at(-1)).toContain("Skill");
  } finally {
    f.automatic.stop();
  }
});

test("a post-reply (working) card on an idle pane says plain idle", async () => {
  const f = fixture();
  f.pane("unrecognized render\n❯ ");
  f.automatic.arm(f.entry.sessionKey, "chat", "working");
  try {
    await f.tick();
    expect(f.visible.at(-1)).toBe("· 閒置 / Idle");
  } finally {
    f.automatic.stop();
  }
});
