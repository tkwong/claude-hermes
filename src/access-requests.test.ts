import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildOwnerNotification,
  describeRequester,
  findAccessRequest,
  listAccessRequests,
  loadAccessRequests,
  MAX_ACCESS_REQUESTS,
  recordAccessRequest,
  removeAccessRequest,
  type AccessRequestSighting,
} from "./access-requests";
import { accessRequestsFile } from "./paths";

// Every test drives the store through an explicit `cwd` argument (the same
// injection idiom as paths.ts) so no real `.claude/hermes/` is ever touched.
let ROOT: string;

beforeEach(async () => {
  ROOT = join(tmpdir(), `hermes-access-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  await mkdir(join(ROOT, ".claude", "hermes"), { recursive: true });
});

afterEach(async () => {
  await rm(ROOT, { recursive: true, force: true });
});

function sighting(over: Partial<AccessRequestSighting> = {}): AccessRequestSighting {
  return {
    platform: "telegram",
    userId: "777000",
    username: "stranger",
    displayName: "A Stranger",
    chatId: "777000",
    ...over,
  };
}

describe("recordAccessRequest — upsert by platform + userId", () => {
  test("first sighting creates the entry and reports isNew", async () => {
    const { entry, isNew } = await recordAccessRequest(sighting(), ROOT);
    expect(isNew).toBe(true);
    expect(entry.userId).toBe("777000");
    expect(entry.count).toBe(1);
    expect(entry.firstSeen).toBe(entry.lastSeen);
  });

  test("a second message bumps count WITHOUT duplicating or re-notifying", async () => {
    await recordAccessRequest(sighting(), ROOT);
    const second = await recordAccessRequest(sighting(), ROOT);
    // isNew:false is the entire notify-once mechanism — a stranger sending 200
    // messages must produce one owner DM, not 200.
    expect(second.isNew).toBe(false);
    expect(second.entry.count).toBe(2);
    expect((await loadAccessRequests(ROOT)).length).toBe(1);
  });

  test("firstSeen is preserved while lastSeen advances", async () => {
    const first = await recordAccessRequest(sighting(), ROOT);
    await new Promise((r) => setTimeout(r, 5));
    const second = await recordAccessRequest(sighting(), ROOT);
    expect(second.entry.firstSeen).toBe(first.entry.firstSeen);
    expect(second.entry.lastSeen >= first.entry.lastSeen).toBe(true);
  });

  test("the SAME id on the other platform is a different requester", async () => {
    // Telegram ids and Discord snowflakes are unrelated id spaces; collapsing
    // them would let a Discord approval silently vouch for a Telegram user.
    const a = await recordAccessRequest(sighting({ platform: "telegram" }), ROOT);
    const b = await recordAccessRequest(sighting({ platform: "discord" }), ROOT);
    expect(a.isNew).toBe(true);
    expect(b.isNew).toBe(true);
    expect((await loadAccessRequests(ROOT)).length).toBe(2);
  });

  test("a renamed requester refreshes username/displayName but never blanks them", async () => {
    await recordAccessRequest(sighting(), ROOT);
    const renamed = await recordAccessRequest(sighting({ username: "newhandle" }), ROOT);
    expect(renamed.entry.username).toBe("newhandle");
    const stripped = await recordAccessRequest(
      { platform: "telegram", userId: "777000", chatId: "777000" },
      ROOT
    );
    expect(stripped.entry.username).toBe("newhandle");
    expect(stripped.entry.displayName).toBe("A Stranger");
  });

  test("a 64-bit Discord snowflake survives the disk round-trip exactly", async () => {
    const snowflake = "1234567890123456789"; // > 2^53
    await recordAccessRequest(sighting({ platform: "discord", userId: snowflake }), ROOT);
    const found = await findAccessRequest("discord", snowflake, ROOT);
    expect(found?.userId).toBe(snowflake);
  });

  test("concurrent sightings of the same requester do not lose a write", async () => {
    // Both gateways live in one process; an unserialised read-modify-write
    // would let the second store clobber the first.
    await Promise.all([
      recordAccessRequest(sighting(), ROOT),
      recordAccessRequest(sighting(), ROOT),
      recordAccessRequest(sighting(), ROOT),
    ]);
    const entries = await loadAccessRequests(ROOT);
    expect(entries.length).toBe(1);
    expect(entries[0].count).toBe(3);
  });
});

describe("recordAccessRequest — disk round-trip", () => {
  test("writes to .claude/hermes/access-requests.json and reads back identically", async () => {
    const { entry } = await recordAccessRequest(sighting({ chatTitle: "Some Group" }), ROOT);
    const path = accessRequestsFile(ROOT);
    expect(path).toBe(join(ROOT, ".claude", "hermes", "access-requests.json"));

    const onDisk = JSON.parse(await readFile(path, "utf8"));
    expect(Array.isArray(onDisk)).toBe(true);
    expect(onDisk[0].userId).toBe(entry.userId);
    expect(onDisk[0].chatTitle).toBe("Some Group");

    const reloaded = await loadAccessRequests(ROOT);
    expect(reloaded).toEqual([entry]);
  });

  test("a missing store reads as empty rather than throwing", async () => {
    expect(await loadAccessRequests(ROOT)).toEqual([]);
  });

  test("a corrupt store degrades to empty — intake must never break on it", async () => {
    await writeFile(accessRequestsFile(ROOT), "{ this is not json", "utf8");
    expect(await loadAccessRequests(ROOT)).toEqual([]);
    // ...and the next sighting rebuilds a valid file.
    const { isNew } = await recordAccessRequest(sighting(), ROOT);
    expect(isNew).toBe(true);
    expect((await loadAccessRequests(ROOT)).length).toBe(1);
  });

  test("malformed entries are dropped individually, valid siblings survive", async () => {
    await writeFile(
      accessRequestsFile(ROOT),
      JSON.stringify([
        { platform: "martian", userId: "1", chatId: "1" },
        { platform: "telegram", chatId: "1" },
        { platform: "telegram", userId: "42", chatId: "42", firstSeen: "x", lastSeen: "x", count: 2 },
      ]),
      "utf8"
    );
    const entries = await loadAccessRequests(ROOT);
    expect(entries.length).toBe(1);
    expect(entries[0].userId).toBe("42");
  });
});

describe("recordAccessRequest — cap and eviction", () => {
  test("the store never exceeds the cap and evicts the oldest by lastSeen", async () => {
    // Seed a full store whose lastSeen values are strictly ordered, oldest
    // first, so we know exactly which entry eviction must pick.
    const seeded = Array.from({ length: MAX_ACCESS_REQUESTS }, (_, i) => ({
      platform: "telegram" as const,
      userId: `seed-${i}`,
      chatId: "1",
      firstSeen: `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`,
      lastSeen: `2026-01-01T00:${String(i).padStart(2, "0")}:00.000Z`,
      count: 1,
    }));
    await writeFile(accessRequestsFile(ROOT), JSON.stringify(seeded), "utf8");

    const { isNew } = await recordAccessRequest(sighting({ userId: "fresh" }), ROOT);
    expect(isNew).toBe(true);

    const entries = await loadAccessRequests(ROOT);
    expect(entries.length).toBe(MAX_ACCESS_REQUESTS);
    // The new arrival survives (its lastSeen is "now")...
    expect(entries.some((e) => e.userId === "fresh")).toBe(true);
    // ...and the single oldest seed is the one that went.
    expect(entries.some((e) => e.userId === "seed-0")).toBe(false);
    expect(entries.some((e) => e.userId === `seed-${MAX_ACCESS_REQUESTS - 1}`)).toBe(true);
  });

  test("a flood of distinct strangers cannot grow the file unbounded", async () => {
    for (let i = 0; i < MAX_ACCESS_REQUESTS + 25; i++) {
      await recordAccessRequest(sighting({ userId: `flood-${i}` }), ROOT);
    }
    expect((await loadAccessRequests(ROOT)).length).toBe(MAX_ACCESS_REQUESTS);
  });
});

describe("removeAccessRequest / listAccessRequests", () => {
  test("remove returns the entry and takes it off the store", async () => {
    await recordAccessRequest(sighting(), ROOT);
    const removed = await removeAccessRequest("telegram", "777000", ROOT);
    expect(removed?.userId).toBe("777000");
    expect(await loadAccessRequests(ROOT)).toEqual([]);
  });

  test("removing something that was never there returns null", async () => {
    expect(await removeAccessRequest("telegram", "does-not-exist", ROOT)).toBeNull();
  });

  test("remove is platform-scoped", async () => {
    await recordAccessRequest(sighting({ platform: "telegram" }), ROOT);
    await recordAccessRequest(sighting({ platform: "discord" }), ROOT);
    await removeAccessRequest("discord", "777000", ROOT);
    const left = await loadAccessRequests(ROOT);
    expect(left.length).toBe(1);
    expect(left[0].platform).toBe("telegram");
  });

  test("list is newest-activity first", async () => {
    await recordAccessRequest(sighting({ userId: "old" }), ROOT);
    await new Promise((r) => setTimeout(r, 5));
    await recordAccessRequest(sighting({ userId: "new" }), ROOT);
    const entries = await listAccessRequests(ROOT);
    expect(entries[0].userId).toBe("new");
  });
});

describe("describeRequester / buildOwnerNotification", () => {
  test("the notification carries id, handle, display name and the approve command", async () => {
    const { entry } = await recordAccessRequest(sighting(), ROOT);
    const text = buildOwnerNotification(entry);
    expect(text).toContain("777000");
    expect(text).toContain("@stranger");
    expect(text).toContain("A Stranger");
    expect(text).toContain("hermes access approve 777000 --platform telegram");
    expect(text).toContain("--lane");
    // It must be unmistakable that nothing was granted by the message itself.
    expect(text).toContain("nothing has been granted");
  });

  test("a requester with no username still produces a usable label", async () => {
    expect(describeRequester({ displayName: "Nameless" })).toBe("Nameless");
    expect(describeRequester({})).toContain("no username");
  });
});
