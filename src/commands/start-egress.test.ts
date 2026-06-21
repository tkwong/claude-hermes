import { describe, expect, test } from "bun:test";
import { egressTarget } from "./start-egress";

// The broker's IPC onReply/onProgress callbacks carry no `source`. start.ts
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
