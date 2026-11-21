import { expect, test } from "bun:test";
import { createActivityFeed, type ActivityFeedTransport } from "./activity-feed";
import * as activityFeed from "./activity-feed";
import { parsePaneStatus } from "../broker/transcript-activity";

test("display recognizes the no-elapsed screenshot caption without changing the watchdog parser", () => {
  const pane = "* 令現存 mini/iMac lanes 載入新 MCP… (deep in thought with high effort)\n❯ ";
  expect(parsePaneStatus(pane)).toBeNull();
  expect(activityFeed.activityFeedText?.(pane)).toContain("令現存 mini/iMac lanes 載入新 MCP");
});

for (const pane of [
  "· 令現存 mini／iMac lanes 載入新 MCP… (still thinking with high effort)",
  "· 令現存 mini/iMac lanes 載入新 MCP… (still thinking with high effort)",
  "· 令現存 mini／iMac lanes 載入新 MCP… (deep in thought with high effort)",
  "· 令現存 mini／iMac lanes 載入新 MCP… (3s)",
]) {
  test(`display-only caption support: ${pane}`, () => {
    expect(parsePaneStatus(pane)).toBeNull();
    const displayed = activityFeed.activityFeedText(pane);
    expect(displayed).toContain("令現存 mini/iMac lanes 載入新 MCP");
    expect(displayed).not.toContain("Idle, reply pending");
    expect(parsePaneStatus(pane)).toBeNull();
  });
}

test("still-thinking display keeps anchor, privacy and explicit-wait guards", () => {
  expect(activityFeed.activityFeedText("Output says Working… (still thinking with high effort)")).toContain(
    "Idle, reply pending"
  );
  expect(activityFeed.activityFeedText("· Working… (some arbitrary description)")).toContain(
    "Idle, reply pending"
  );
  const pane = `· Checking ${"A1".repeat(20)}… (still thinking with high effort)`;
  expect(activityFeed.activityFeedText(pane)).not.toContain("A1".repeat(20));
  expect(activityFeed.activityFeedText(pane)).toContain("Working");
  expect(activityFeed.activityFeedText(pane, true)).toContain("Waiting for you");
});

test("confirmed interactive wait is visible without exposing the prompt", () => {
  expect(activityFeed.activityFeedText?.("private prompt content", true)).toContain("Waiting for you");
  expect(activityFeed.activityFeedText?.("private prompt content", true)).not.toContain("private prompt");
});

test("display keeps a normal native status and compaction visible", () => {
  expect(activityFeed.activityFeedText?.("✶ Working… (4s · ↓ 2k tokens)")).toContain("Working");
  expect(activityFeed.activityFeedText?.("✳ Compacting conversation… (12s)")).toContain("Compacting");
});

test("display exposes a blocker category but not its credential-bearing error line", () => {
  const pane = "API Error: 503 auth_unavailable: no auth available (providers=example) private-value\n❯ ";
  expect(activityFeed.activityFeedText?.(pane)).toContain("Blocked");
  expect(activityFeed.activityFeedText?.(pane)).not.toContain("private-value");
});

test("an OpenAI stream drop shows as a retrying blocker, not a generic error", () => {
  const pane =
    "⏺ API Error: stream error: stream disconnected before completion: stream\n  closed before response.completed\n❯ ";
  expect(activityFeed.activityFeedText?.(pane)).toContain("connection dropped, retrying");
  expect(activityFeed.activityFeedText?.(pane)).not.toContain("service or tool error");
});

test("a safety refusal is displayed as non-retryable without exposing error details", () => {
  const pane = "API Error: 400 This content was flagged for possible cybersecurity risk. private-value\n❯ ";
  const text = activityFeed.activityFeedText(pane);
  expect(text).toContain("safety refusal");
  expect(text).toContain("no automatic retry");
  expect(text).not.toContain("private-value");
  expect(text).not.toContain("retrying");
});

test("an idle pane is awaiting an update, never declared complete or working", () => {
  expect(activityFeed.activityFeedText?.("Last result\n❯ ")).toContain("Idle, reply pending");
  expect(
    activityFeed.activityFeedText?.("Output says Working… (deep in thought with high effort)\n❯ ")
  ).toContain("Idle, reply pending");
});

test("after the final reply an idle pane is plain idle, with no reply owed", () => {
  expect(activityFeed.activityFeedText("Last result\n❯ ", false, true)).toBe("閒置 / Idle");
  expect(activityFeed.activityFeedText("Last result\n❯ ", false, true)).not.toContain("reply pending");
});

test("automatic captions do not broadcast token-shaped strings", () => {
  const pane = `* Checking ${"A1".repeat(20)}… (deep in thought with high effort)\n❯ `;
  expect(activityFeed.activityFeedText?.(pane)).not.toContain("A1".repeat(20));
  expect(activityFeed.activityFeedText?.(pane)).toContain("Working");
});

function fixture() {
  const visible = new Map<string, string>();
  const calls: string[] = [];
  let next = 0;
  const transport: ActivityFeedTransport = {
    async post(_chat, text) {
      const id = String(++next);
      calls.push(`post:${id}`);
      visible.set(id, text);
      return id;
    },
    async edit(_chat, id, text) {
      calls.push(`edit:${id}`);
      if (!visible.has(id)) throw new Error("message missing");
      visible.set(id, text);
    },
    async del(_chat, id) {
      calls.push(`delete:${id}`);
      visible.delete(id);
    },
  };
  return { visible, calls, transport, feed: createActivityFeed(() => transport) };
}

test("redirect migrates the existing progress without needing another agent update", async () => {
  const visible = new Map<string, { chat: string; text: string }>();
  let next = 0;
  const feed = createActivityFeed(() => ({
    async post(chat, text) {
      const id = String(++next);
      visible.set(id, { chat, text });
      return id;
    },
    async edit(chat, id, text) {
      visible.set(id, { chat, text });
    },
    async del(_chat, id) {
      visible.delete(id);
    },
  }));
  const routing = activityFeed.createProgressRouting?.(feed, async (_sk, chat, text, publish) =>
    publish(chat, text)
  );
  expect(routing).toBeDefined();
  if (!routing) return;
  await routing.progress("lane", "parent", "核對設定");
  await routing.redirect("parent", "thread");
  expect([...visible.values()]).toEqual([{ chat: "thread", text: "⏺ 核對設定" }]);
  expect(routing.target("parent")).toBe("thread");
});

test("follow-up returns progress routing to the parent and invalidates an older gated redirect", async () => {
  const visible = new Map<string, { chat: string; text: string }>();
  let next = 0;
  const feed = createActivityFeed(() => ({
    post: async (chat, text) => {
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
  let release!: () => void;
  let delayed = false;
  const routing = activityFeed.createProgressRouting(feed, async (_sk, chat, text, publish) => {
    if (delayed) {
      await new Promise<void>((done) => {
        release = done;
      });
      await publish("thread", text);
    } else await publish(chat, text);
  });
  await routing.progress("lane", "parent", "核對設定");
  await routing.redirect("parent", "thread");
  delayed = true;
  const old = routing.progress("lane", "parent", "舊的未送出回報");
  expect(routing.resetTarget).toBeDefined();
  await routing.resetTarget?.("parent");
  release();
  await old;
  expect(routing.target("parent")).toBe("parent");
  expect([...visible.values()]).toEqual([{ chat: "parent", text: "⏺ 核對設定" }]);
});

test("final teardown during redirect DELETE cannot resurrect progress in the thread", async () => {
  const f = fixture();
  let resolve!: () => void;
  const routing = activityFeed.createProgressRouting?.(f.feed, async (_sk, chat, text, publish) =>
    publish(chat, text)
  );
  expect(routing).toBeDefined();
  if (!routing) return;
  await routing.progress("lane", "parent", "核對設定");
  const del = f.transport.del;
  f.transport.del = async (chat, id) => {
    await new Promise<void>((done) => {
      resolve = done;
    });
    await del(chat, id);
  };
  const redirecting = routing.redirect("parent", "thread");
  const clearing = routing.clear("parent");
  f.transport.del = del;
  resolve();
  await Promise.all([redirecting, clearing]);
  expect(f.visible.size).toBe(0);
});

test("a final reply invalidates progress still awaiting the egress gate", async () => {
  const f = fixture();
  let release!: () => void;
  const routing = activityFeed.createProgressRouting?.(f.feed, async (_sk, chat, text, publish) => {
    await new Promise<void>((done) => {
      release = done;
    });
    await publish(chat, text);
  });
  expect(routing).toBeDefined();
  if (!routing) return;
  const progress = routing.progress("lane", "chat", "核對設定");
  await routing.clear("chat");
  release();
  await progress;
  expect(f.visible.size).toBe(0);
});

test("shutdown invalidates pending progress authorization", async () => {
  const f = fixture();
  let release!: () => void;
  const routing = activityFeed.createProgressRouting(f.feed, async (_sk, chat, text, publish) => {
    await new Promise<void>((done) => {
      release = done;
    });
    await publish(chat, text);
  });
  const progress = routing.progress("lane", "chat", "核對設定");
  expect(routing.stop).toBeDefined();
  await routing.stop?.();
  release();
  await progress;
  expect(f.visible.size).toBe(0);
});

test("delivery status reports failure and only acknowledges successful delivery for retries", async () => {
  const f = fixture();
  const original = f.transport.post;
  f.transport.post = async () => {
    throw new Error("temporary failure");
  };
  expect(await f.feed.status("chat", "active", "discord", "automatic")).toBe(false);
  f.transport.post = original;
  expect(await f.feed.status("chat", "active", "discord", "automatic")).toBe(true);
  expect(await f.feed.status("chat", "active", "discord", "automatic")).toBe(true);
  expect(f.calls).toEqual(["post:1"]);
});

test("manual and native progress share a compact card with one line per update", async () => {
  const f = fixture();
  await f.feed.status("chat", "核對最新配額", "discord", "progress");
  expect(f.visible.get("1")).toBe("⏺ 核對最新配額");
  await f.feed.status("chat", "✽ Whirlpooling… (1s)", "discord", "automatic");
  expect(f.visible.get("1")).toBe("⏺ 核對最新配額\n✽ Whirlpooling… (1s)");
  expect(f.calls.filter((call) => call.startsWith("post:"))).toHaveLength(1);
});

test("agent progress and native activity share one message without erasing the task", async () => {
  const f = fixture();
  await f.feed.status("chat", "核對部署設定", "discord", "progress");
  await f.feed.status("chat", "Working (15s)", "discord", "native");
  expect(f.visible.size).toBe(1);
  expect(f.visible.get("1")).toContain("核對部署設定");
  expect(f.visible.get("1")).toContain("Working (15s)");
  await f.feed.status("chat", "執行測試", "discord", "progress");
  expect(f.visible.get("1")).toContain("執行測試");
  expect(f.visible.get("1")).not.toContain("核對部署設定");
  expect(f.calls.filter((c) => c.startsWith("post:"))).toHaveLength(1);
});

test("owner cleanup removes only automatic status, final cleanup also forgets agent progress", async () => {
  const f = fixture();
  await f.feed.status("chat", "核對部署設定", "discord", "progress");
  await f.feed.status("chat", "waiting", "discord", "pending");
  await f.feed.clear("chat", "pending");
  expect(f.visible.size).toBe(1);
  expect(f.visible.get("1")).toContain("核對部署設定");
  expect(f.visible.get("1")).not.toContain("waiting");
  await f.feed.clear("chat");
  expect(f.visible.size).toBe(0);
  await f.feed.status("chat", "new turn", "discord", "native");
  expect([...f.visible.values()]).toEqual(["new turn"]);
});

test("a one-shot progress update arriving during an automatic post is delivered without another call", async () => {
  const f = fixture();
  let resolve!: (id: string) => void;
  f.transport.post = () =>
    new Promise<string>((done) => {
      resolve = done;
    });
  const posting = f.feed.status("chat", "Working (15s)", "discord", "native");
  await f.feed.status("chat", "執行測試", "discord", "progress");
  await f.feed.status("chat", "Working (18s)", "discord", "native");
  f.visible.set("late", "Working (15s)");
  resolve("late");
  await posting;
  expect(f.visible.size).toBe(1);
  expect(f.visible.get("late")).toContain("執行測試");
  expect(f.visible.get("late")).toContain("Working (18s)");
});

test("final clear discards an update queued behind an in-flight post", async () => {
  const f = fixture();
  let resolve!: (id: string) => void;
  f.transport.post = () =>
    new Promise<string>((done) => {
      resolve = done;
    });
  const posting = f.feed.status("chat", "Working", "discord");
  await f.feed.status("chat", "執行測試", "discord", "progress");
  await f.feed.clear("chat");
  f.visible.set("late", "Working");
  resolve("late");
  await posting;
  expect(f.visible.size).toBe(0);
});

test("composed progress fits Discord's limit without splitting a surrogate pair", async () => {
  const f = fixture();
  await f.feed.status("chat", "𠮷".repeat(1000), "discord", "progress");
  await f.feed.status("chat", "x".repeat(600), "discord", "native");
  const text = [...f.visible.values()][0];
  expect(text.length).toBeLessThanOrEqual(2000);
  expect(text).toContain("xxx");
  expect(text.isWellFormed()).toBe(true);
});

test("dedup applies to a successfully delivered message, not every status attempt", async () => {
  const f = fixture();
  await f.feed.status("chat", "active", "telegram", "pending");
  await f.feed.status("chat", "active", "telegram", "pending");
  expect(f.calls).toEqual(["post:1"]);
  expect([...f.visible.values()]).toEqual(["active"]);
  await f.feed.status("chat", "waiting", "telegram", "pending");
  expect(f.calls).toEqual(["post:1", "edit:1"]);
  expect([...f.visible.values()]).toEqual(["waiting"]);
});

test("inbound/final clear removes dedup state so identical progress can reappear", async () => {
  const f = fixture();
  await f.feed.status("chat", "active", "discord", "pending");
  await f.feed.clear("chat");
  expect(f.visible.size).toBe(0);
  await f.feed.status("chat", "active", "discord", "pending");
  expect(f.calls).toEqual(["post:1", "delete:1", "post:2"]);
  expect([...f.visible.values()]).toEqual(["active"]);
});

test("a failed post does not suppress a later identical update", async () => {
  const f = fixture();
  const post = f.transport.post;
  f.transport.post = async () => {
    throw new Error("network failure");
  };
  await f.feed.status("chat", "active", "discord", "pending");
  expect(f.visible.size).toBe(0);
  f.transport.post = post;
  await f.feed.status("chat", "active", "discord", "pending");
  expect([...f.visible.values()]).toEqual(["active"]);
});

test("a lost message is recreated after an edit failure", async () => {
  const f = fixture();
  await f.feed.status("chat", "active", "telegram", "pending");
  f.visible.clear();
  await f.feed.status("chat", "waiting", "telegram", "pending");
  await f.feed.status("chat", "waiting", "telegram", "pending");
  expect(f.calls).toEqual(["post:1", "edit:1", "post:2"]);
  expect([...f.visible.values()]).toEqual(["waiting"]);
});

test("pending cleanup cannot delete a richer native feed it never owned", async () => {
  const f = fixture();
  await f.feed.status("chat", "native progress", "discord");
  await f.feed.clear("chat", "pending");
  expect(f.calls).toEqual(["post:1"]);
  expect([...f.visible.values()]).toEqual(["native progress"]);
  await f.feed.clear("chat");
  expect(f.visible.size).toBe(0);
});

test("ownership transfers even when the new owner shows identical text", async () => {
  const f = fixture();
  await f.feed.status("chat", "active", "discord", "pending");
  await f.feed.status("chat", "active", "discord", "working");
  await f.feed.clear("chat", "pending");
  expect(f.calls).toEqual(["post:1"]);
  expect(f.visible.size).toBe(1);
  await f.feed.clear("chat", "working");
  expect(f.visible.size).toBe(0);
});

test("clearing a pending owner leaves an in-flight native post valid", async () => {
  const f = fixture();
  let resolve!: (id: string) => void;
  f.transport.post = () =>
    new Promise<string>((done) => {
      resolve = done;
    });
  const posting = f.feed.status("chat", "native", "discord");
  await f.feed.clear("chat", "pending");
  f.visible.set("late", "native");
  resolve("late");
  await posting;
  expect([...f.visible.values()]).toEqual(["native"]);
  expect(f.calls).toEqual([]);
  await f.feed.status("chat", "native", "discord");
  expect(f.calls).toEqual([]);
});

test("a cleared in-flight post is deleted instead of resurrecting its surface", async () => {
  const f = fixture();
  let resolve!: (id: string) => void;
  f.transport.post = () =>
    new Promise<string>((done) => {
      resolve = done;
    });
  const posting = f.feed.status("chat", "active", "discord", "pending");
  await f.feed.clear("chat", "pending");
  f.visible.set("late", "active");
  resolve("late");
  await posting;
  expect(f.visible.size).toBe(0);
  expect(f.calls).toEqual(["delete:late"]);
});

test("shutdown clears visible feeds and invalidates posts that have not returned", async () => {
  const f = fixture();
  await f.feed.status("first", "active", "discord", "pending");
  let resolve!: (id: string) => void;
  f.transport.post = () =>
    new Promise<string>((done) => {
      resolve = done;
    });
  const posting = f.feed.status("second", "native", "discord");
  await f.feed.clearAll();
  f.visible.set("late", "native");
  resolve("late");
  await posting;
  expect(f.visible.size).toBe(0);
  expect(f.calls).toEqual(["post:1", "delete:1", "delete:late"]);
});

test("overlapping attempts do not create duplicate posts and may retry afterwards", async () => {
  const f = fixture();
  const post = f.transport.post;
  let resolve!: (id: string) => void;
  let attempts = 0;
  f.transport.post = () => {
    attempts++;
    return new Promise<string>((done) => {
      resolve = done;
    });
  };
  const first = f.feed.status("chat", "active", "discord", "pending");
  await f.feed.status("chat", "newer", "discord", "pending");
  expect(attempts).toBe(1);
  f.visible.set("late", "active");
  resolve("late");
  await first;
  f.transport.post = post;
  await f.feed.status("chat", "newer", "discord", "pending");
  expect([...f.visible.values()]).toEqual(["newer"]);
});

test("bump reposts a buried card at the bottom: new one first, then the old one is deleted", async () => {
  const f = fixture();
  await f.feed.status("chat", "✶ Working… (5s)", "discord");
  expect(f.calls).toEqual(["post:1"]);
  expect(await f.feed.bump("chat")).toBe(true);
  expect(f.calls).toEqual(["post:1", "post:2", "delete:1"]);
  expect([...f.visible.entries()]).toEqual([["2", "✶ Working… (5s)"]]);
  // Later updates edit the reposted card, not the deleted one.
  await f.feed.status("chat", "✶ Working… (9s)", "discord");
  expect(f.calls.at(-1)).toBe("edit:2");
});

test("bump with no live card is a no-op", async () => {
  const f = fixture();
  expect(await f.feed.bump("chat")).toBe(false);
  expect(f.calls).toEqual([]);
});

test("a failed repost keeps the old card and retries on the next update", async () => {
  const f = fixture();
  await f.feed.status("chat", "a", "discord");
  const post = f.transport.post;
  f.transport.post = async () => {
    throw new Error("rate limited");
  };
  expect(await f.feed.bump("chat")).toBe(false);
  expect([...f.visible.keys()]).toEqual(["1"]);
  f.transport.post = post;
  await f.feed.status("chat", "b", "discord");
  expect([...f.visible.entries()]).toEqual([["2", "b"]]);
  expect(f.calls.slice(-2)).toEqual(["post:2", "delete:1"]);
});

test("a bump that lands during an in-flight edit still reposts once the edit returns", async () => {
  const f = fixture();
  await f.feed.status("chat", "a", "discord");
  let release!: () => void;
  const edit = f.transport.edit;
  f.transport.edit = async (chat, id, text) => {
    await new Promise<void>((done) => {
      release = done;
    });
    return edit(chat, id, text);
  };
  const pending = f.feed.status("chat", "b", "discord");
  await Promise.resolve();
  const bumped = f.feed.bump("chat"); // in flight → returns false, flag stays set
  release();
  await pending;
  await bumped;
  expect([...f.visible.entries()]).toEqual([["2", "b"]]);
});

test("resetTarget on the same chat (new inbound mid-turn) reposts the card at the bottom", async () => {
  const f = fixture();
  const routing = activityFeed.createProgressRouting(f.feed, async (_sk, chat, text, publish) =>
    publish(chat, text)
  );
  await routing.progress("lane", "chat", "核對設定");
  await routing.resetTarget("chat");
  expect(f.calls).toEqual(["post:1", "post:2", "delete:1"]);
  await routing.bump("chat");
  expect(f.calls.slice(-2)).toEqual(["post:3", "delete:2"]);
  expect([...f.visible.values()]).toEqual(["⏺ 核對設定"]);
});
