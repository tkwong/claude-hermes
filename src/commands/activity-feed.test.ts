import { expect, test } from "bun:test";
import { createActivityFeed, type ActivityFeedTransport } from "./activity-feed";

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
