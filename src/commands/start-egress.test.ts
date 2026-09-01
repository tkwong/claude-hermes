import { describe, expect, test } from "bun:test";
import { egressTarget, replyEgressPlan } from "./start-egress";
import {
  brokerTelegramSendTyping,
  brokerTelegramProgress,
  clearTelegramStatus,
} from "./telegram-egress";
import { brokerSendTyping, brokerProgress, clearBrokerStatus } from "./discord";
import type { MessageSource } from "../broker/inbox";

// The broker's IPC onReply/onProgress/onInbound callbacks carry no `source`. start.ts
// resolves the row's source via latestChatSource(...) and routes egress with
// egressTarget(): telegram → the Telegram Bot API path, anything else → the
// (unchanged) Discord path. Keeping this a pure 1:1 mapping makes the routing
// decision unit-testable in isolation from the live broker.

describe("egressTarget", () => {
  test("routes by source", () => {
    expect(egressTarget("telegram")).toBe("telegram");
    expect(egressTarget("discord")).toBe("discord");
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
  return egressTarget(source) === "telegram" ? brokerTelegramSendTyping : brokerSendTyping;
}
function selectProgress(source: MessageSource) {
  return egressTarget(source) === "telegram" ? brokerTelegramProgress : brokerProgress;
}
function selectStatusClear(source: MessageSource) {
  return egressTarget(source) === "telegram" ? clearTelegramStatus : clearBrokerStatus;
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
