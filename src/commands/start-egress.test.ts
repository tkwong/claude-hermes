import { describe, expect, test } from "bun:test";
import { REPLY_DEDUPE_MS, duplicateOutbound, egressTarget, replyEgressPlan, sha256Hex } from "./start-egress";
import { brokerTelegramSendTyping, brokerTelegramProgress, clearTelegramStatus } from "./telegram-egress";
import {
  brokerMattermostSendTyping,
  brokerMattermostProgress,
  clearMattermostStatus,
} from "./mattermost-egress";
import { brokerSendTyping, brokerProgress, clearBrokerStatus } from "./discord";
import type { MessageSource } from "../broker/inbox";

// The broker's IPC onReply/onProgress/onInbound callbacks carry no `source`. start.ts
// resolves the row's source via latestChatSource(...) and routes egress with
// egressTarget(): telegram → the Telegram Bot API path, mattermost → the
// Mattermost REST path, anything else → the (unchanged) Discord path. Keeping
// this a pure 1:1 mapping makes the routing decision unit-testable in isolation
// from the live broker.

describe("egressTarget", () => {
  test("routes by source", () => {
    expect(egressTarget("telegram")).toBe("telegram");
    expect(egressTarget("discord")).toBe("discord");
    expect(egressTarget("mattermost")).toBe("mattermost");
  });

  // The pre-2026/09 shape was `source === "telegram" ? "telegram" : "discord"`,
  // so a third platform would have inherited the Discord path in silence — a
  // 26-char Mattermost channel id POSTed at discord.com, 404, reply swallowed.
  test("a non-telegram source is NOT automatically discord", () => {
    expect(egressTarget("mattermost")).not.toBe("discord");
  });
});

// Source-routing for the cross-task fixes (typing / status-line / workflow-watch
// progress). Every fixed call-site in start.ts makes the SAME decision: pick the
// platform helper from `egressTarget(source)`. These tests pin that selection so a
// Telegram inbound can never fire a Discord typing/status/progress POST at a TG
// chat id (wrong API) — and prove the previously-dead Telegram helpers are live.

// Mirror of the per-site selection start.ts performs for each fixed branch. Kept
// here (not imported) because the selection is a one-liner the call-sites inline;
// the contract under test is "egressTarget chooses the right function reference".
function selectTypingSend(source: MessageSource) {
  const t = egressTarget(source);
  return t === "telegram"
    ? brokerTelegramSendTyping
    : t === "mattermost"
      ? brokerMattermostSendTyping
      : brokerSendTyping;
}
function selectProgress(source: MessageSource) {
  const t = egressTarget(source);
  return t === "telegram"
    ? brokerTelegramProgress
    : t === "mattermost"
      ? brokerMattermostProgress
      : brokerProgress;
}
function selectStatusClear(source: MessageSource) {
  const t = egressTarget(source);
  return t === "telegram"
    ? clearTelegramStatus
    : t === "mattermost"
      ? clearMattermostStatus
      : clearBrokerStatus;
}

describe("source-aware egress selection", () => {
  test("typing indicator: telegram → TG sendChatAction, discord → Discord typing (FIX 1)", () => {
    expect(selectTypingSend("telegram")).toBe(brokerTelegramSendTyping);
    expect(selectTypingSend("discord")).toBe(brokerSendTyping);
  });

  test("status-line clear: telegram → clearTelegramStatus, discord → clearBrokerStatus (FIX 2 / #34)", () => {
    expect(selectStatusClear("telegram")).toBe(clearTelegramStatus);
    expect(selectStatusClear("discord")).toBe(clearBrokerStatus);
  });

  test("workflow-watch progress: telegram → TG progress, discord → Discord progress (FIX 3)", () => {
    expect(selectProgress("telegram")).toBe(brokerTelegramProgress);
    expect(selectProgress("discord")).toBe(brokerProgress);
  });

  test("mattermost picks its own helpers, never Discord's (2026/09)", () => {
    expect(selectTypingSend("mattermost")).toBe(brokerMattermostSendTyping);
    expect(selectProgress("mattermost")).toBe(brokerMattermostProgress);
    expect(selectStatusClear("mattermost")).toBe(clearMattermostStatus);
  });

  test("the once-dead Telegram helpers are importable (now live)", () => {
    expect(typeof brokerTelegramSendTyping).toBe("function");
    expect(typeof clearTelegramStatus).toBe("function");
  });
});

// `silent` (2026/08/31) — a scheduled duty with nothing to report needs a way to
// close its inbox row WITHOUT posting. Getting this half-right is the trap: skip
// only the send and the turn's teardown still has to run, otherwise the lane
// leaves a stuck "typing…" indicator and a stale progress status line behind —
// louder than the bare ✅ the flag exists to remove. The plan below is what
// start.ts's onReply follows, so the three columns can't drift apart.

describe("replyEgressPlan", () => {
  test("progress reply: no teardown, posts, logged", () => {
    expect(replyEgressPlan({ final: false })).toEqual({ teardown: false, send: true, log: true });
  });

  test("ordinary final reply: teardown, posts, logged", () => {
    expect(replyEgressPlan({ final: true })).toEqual({ teardown: true, send: true, log: true });
  });

  test("silent final reply: teardown still runs, but nothing is sent", () => {
    expect(replyEgressPlan({ final: true, silent: true })).toEqual({
      teardown: true,
      send: false,
      log: false,
    });
  });

  test("silent final reply is NOT logged — the message log records sent replies only", () => {
    expect(replyEgressPlan({ final: true, silent: true }).log).toBe(false);
  });

  test("silent on a non-final reply is ignored, matching the broker (ipc.ts)", () => {
    expect(replyEgressPlan({ final: false, silent: true })).toEqual({
      teardown: false,
      send: true,
      log: true,
    });
  });
});

describe("duplicateOutbound", () => {
  const last = (content: string, ts: number) => ({ content, ts });

  test("verbatim repost inside the window is suppressed", () => {
    // 2026-09-08: nudged at 11:41:00, byte-identical repost at 11:41:15.
    const dup = duplicateOutbound({
      text: "個 build 好咗，測試全綠。",
      last: last("個 build 好咗，測試全綠。", 1_000_000),
      now: 1_000_000 + 15_000,
    });
    expect(dup).not.toBeNull();
    expect(dup?.ageMs).toBe(15_000);
    expect(dup?.sha).toBe(sha256Hex("個 build 好咗，測試全綠。"));
  });

  test("the same answer OUTSIDE the window still posts", () => {
    // "what's the status?" an hour later deserves the same status again.
    expect(
      duplicateOutbound({
        text: "仲行緊。",
        last: last("仲行緊。", 1_000_000),
        now: 1_000_000 + REPLY_DEDUPE_MS + 1,
      })
    ).toBeNull();
  });

  test("different text posts", () => {
    expect(
      duplicateOutbound({
        text: "做完喇。",
        last: last("仲行緊。", 1_000_000),
        now: 1_000_000 + 5_000,
      })
    ).toBeNull();
  });

  test("a reply carrying attachments is never suppressed", () => {
    // Same caption, different file — the file is the payload, not the text.
    expect(
      duplicateOutbound({
        text: "個 report:",
        files: ["/tmp/b.pdf"],
        last: last("個 report:", 1_000_000),
        now: 1_000_000 + 5_000,
      })
    ).toBeNull();
  });

  test("empty text is not compared", () => {
    expect(duplicateOutbound({ text: "   ", last: last("   ", 1_000_000), now: 1_000_010 })).toBeNull();
  });

  test("no prior outbound in this chat → nothing to dedupe against", () => {
    expect(duplicateOutbound({ text: "hi", last: null, now: 1_000_000 })).toBeNull();
  });

  test("a future-stamped previous row is not evidence", () => {
    // Clock jump / cross-machine skew: a negative age proves nothing.
    expect(duplicateOutbound({ text: "hi", last: last("hi", 2_000_000), now: 1_000_000 })).toBeNull();
  });
});
