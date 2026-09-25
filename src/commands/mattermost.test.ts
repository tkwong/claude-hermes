import { describe, expect, it } from "bun:test";
import {
  channelTriggerReason,
  isMattermostAllowed,
  mattermostPingFrame,
  type MattermostPost,
  type MattermostPosted,
  type MattermostPostedEvent,
  mattermostPostToInbound,
  parsePostedEvent,
  resolveRespondToAll,
  WS_IDLE_TIMEOUT_MS,
  WS_PING_INTERVAL_MS,
} from "./mattermost";

const BOT = "botuserid00000000000000000";
const ME = "benjaminuserid0000000000000";
const CH = "channelid00000000000000000";

const config = {
  allowedUserIds: [ME],
  channelDirectories: { [CH]: "/tmp" },
  defaultCwd: "/tmp",
};

function post(over: Partial<MattermostPost> = {}): MattermostPost {
  return {
    id: "postid0000000000000000000",
    create_at: 1_788_000_000_000,
    user_id: ME,
    channel_id: CH,
    message: "hello",
    ...over,
  };
}

function posted(over: Partial<MattermostPosted> = {}): MattermostPosted {
  return {
    post: post(),
    channelType: "O",
    channelName: "town-square",
    teamId: "",
    senderName: "benjamin",
    mentions: [],
    ...over,
  };
}

describe("isMattermostAllowed", () => {
  it("fails closed on an empty allowlist", () => {
    expect(isMattermostAllowed(ME, { allowedUserIds: [] })).toBe(false);
  });
  it("admits a listed user and rejects an unlisted one", () => {
    expect(isMattermostAllowed(ME, { allowedUserIds: [ME] })).toBe(true);
    expect(isMattermostAllowed("someone-else", { allowedUserIds: [ME] })).toBe(false);
  });
});

describe("parsePostedEvent", () => {
  const raw = (over: Partial<MattermostPostedEvent["data"]> = {}): MattermostPostedEvent => ({
    event: "posted",
    data: { post: JSON.stringify(post()), channel_type: "O", sender_name: "@benjamin", ...over },
  });

  it("decodes the post, which arrives as a JSON string", () => {
    const p = parsePostedEvent(raw());
    expect(p?.post.message).toBe("hello");
    expect(p?.senderName).toBe("benjamin"); // leading @ stripped
  });
  it("ignores non-posted events", () => {
    expect(parsePostedEvent({ ...raw(), event: "typing" })).toBeNull();
  });
  it("survives an unparseable post payload", () => {
    expect(parsePostedEvent({ ...raw(), data: { post: "{not json" } })).toBeNull();
  });
  it("keeps the post when only the mentions array is malformed", () => {
    const p = parsePostedEvent(raw({ mentions: "[broken" }));
    expect(p?.post.message).toBe("hello");
    expect(p?.mentions).toEqual([]);
  });
});

describe("mattermostPostToInbound", () => {
  it("drops the bot's own posts (the self-reply loop)", () => {
    expect(mattermostPostToInbound(posted({ post: post({ user_id: BOT }) }), BOT, config)).toBeNull();
  });
  it("drops system messages", () => {
    expect(
      mattermostPostToInbound(posted({ post: post({ type: "system_join_channel" }) }), BOT, config)
    ).toBeNull();
  });
  it("drops a user who is not on the allowlist", () => {
    expect(mattermostPostToInbound(posted({ post: post({ user_id: "nope" }) }), BOT, config)).toBeNull();
  });
  it("skips an unmapped channel when there is no defaultCwd", () => {
    const cfg = { ...config, channelDirectories: {}, defaultCwd: undefined };
    expect(mattermostPostToInbound(posted(), BOT, cfg)).toBeNull();
  });
  it("still accepts a DM when there is no defaultCwd and no mapping", () => {
    const cfg = { ...config, channelDirectories: {}, defaultCwd: undefined };
    expect(mattermostPostToInbound(posted({ channelType: "D" }), BOT, cfg)).not.toBeNull();
  });
  it("drops an empty post with no attachment", () => {
    expect(mattermostPostToInbound(posted({ post: post({ message: "   " }) }), BOT, config)).toBeNull();
  });
  it("accepts a caption-less attachment", () => {
    const r = mattermostPostToInbound(
      posted({
        post: post({
          message: "",
          metadata: { files: [{ id: "f1", name: "a.png", mime_type: "image/png" }] },
        }),
      }),
      BOT,
      config
    );
    expect(r?.content).toContain("attached an image");
  });
  it("builds a stable de-dup key and carries the raw text", () => {
    const r = mattermostPostToInbound(posted(), BOT, config);
    expect(r?.meta.message_id).toBe(`mm:${CH}:postid0000000000000000000`);
    expect(r?.meta.source).toBe("mattermost");
    expect(r?.meta.raw).toBe("hello");
    expect(r?.content).toBe("[Mattermost from benjamin]\nMessage: hello");
  });
  it("threads a reply on root_id", () => {
    const r = mattermostPostToInbound(posted({ post: post({ root_id: "rootid" }) }), BOT, config);
    expect(r?.meta.thread_id).toBe("rootid");
    expect(r?.content).toContain("[thread:rootid]");
  });
  it("does not treat a post as its own thread root", () => {
    const p = post();
    const r = mattermostPostToInbound(posted({ post: { ...p, root_id: p.id } }), BOT, config);
    expect(r?.meta.thread_id).toBeUndefined();
  });
  it("honours the lane ACL on the resolved cwd", () => {
    const cfg = { ...config, userLanes: { [ME]: ["/somewhere/else"] } };
    expect(mattermostPostToInbound(posted(), BOT, cfg)).toBeNull();
  });
});

describe("channelTriggerReason", () => {
  const identity = { id: BOT, username: "hermes" };

  it("fires on a server-resolved mention", () => {
    expect(channelTriggerReason(posted({ mentions: [BOT] }), identity, false)).toBe("mention");
  });
  it("fires on the @name in the text", () => {
    expect(
      channelTriggerReason(posted({ post: post({ message: "hey @hermes look" }) }), identity, false)
    ).toBe("mention-text");
  });
  it("does not fire on a longer name that merely starts the same", () => {
    expect(
      channelTriggerReason(posted({ post: post({ message: "@hermes-staging ping" }) }), identity, false)
    ).toBeNull();
  });
  it("fires on a reply inside a thread the bot is in", () => {
    expect(channelTriggerReason(posted(), identity, true)).toBe("thread-reply");
  });
  it("stays quiet on unrelated chatter", () => {
    expect(channelTriggerReason(posted({ post: post({ message: "lunch?" }) }), identity, false)).toBeNull();
  });
});

describe("resolveRespondToAll", () => {
  it("lets a per-channel override win over the global flag", () => {
    expect(
      resolveRespondToAll(CH, { respondToAllChannelMessages: true, channelRespondToAll: { [CH]: false } })
    ).toBe(false);
    expect(
      resolveRespondToAll(CH, { respondToAllChannelMessages: false, channelRespondToAll: { [CH]: true } })
    ).toBe(true);
  });
  it("falls back to the global flag", () => {
    expect(resolveRespondToAll(CH, { respondToAllChannelMessages: true })).toBe(true);
    expect(resolveRespondToAll(CH, {})).toBe(false);
  });
});

// The runtime answers the server's protocol-level pings itself, so onmessage never
// saw them: 316 of 317 reconnects on 2026-09-17 were a healthy socket that had
// merely been quiet for 75s. Our own pings make the server send a frame.
describe("websocket keepalive", () => {
  it("pings often enough that one lost pong never trips the idle timeout", () => {
    expect(WS_PING_INTERVAL_MS * 2).toBeLessThan(WS_IDLE_TIMEOUT_MS);
  });
  it("sends the web client's ping frame", () => {
    expect(JSON.parse(mattermostPingFrame(7))).toEqual({ seq: 7, action: "ping" });
  });
  it("ignores the pong that comes back", () => {
    const pong = { status: "OK", seq_reply: 7, data: { text: "pong" } } as unknown as MattermostPostedEvent;
    expect(parsePostedEvent(pong)).toBeNull();
  });
});
