import { describe, expect, test } from "bun:test";

import { extractRateLimitMessage } from "./runner";

/**
 * Regression cover for the 2026-08-07 outage: every lane ran claude-fable-5,
 * the shared quota emptied, and the upstream 429 arrived in cliproxy's wording.
 * RATE_LIMIT_PATTERN only knew Anthropic's direct-OAuth phrasing, so
 * extractRateLimitMessage returned null and the configured fallback model never
 * fired on the one failure it exists for.
 */
describe("extractRateLimitMessage", () => {
  const detected = (text: string) => extractRateLimitMessage(text, "") !== null;

  test("detects the cliproxy 429 that broke the fleet", () => {
    expect(
      detected(
        "API Error: Request rejected (429) · All credentials for model claude-fable-5 are cooling down via provider claude"
      )
    ).toBe(true);
  });

  test("still detects Anthropic's direct-OAuth wording", () => {
    expect(detected("Claude AI usage limit reached — you've hit your limit")).toBe(true);
    expect(detected("You are out of extra usage credits")).toBe(true);
  });

  test("detects the other upstream shapes we can plausibly see", () => {
    expect(detected('{"type":"error","error":{"type":"rate_limit_error"}}')).toBe(true);
    expect(detected('{"type":"error","error":{"type":"overloaded_error"}}')).toBe(true);
    expect(detected("HTTP 429 Too Many Requests")).toBe(true);
    expect(detected("quota exceeded for this organisation")).toBe(true);
  });

  test("reads stderr as well as stdout", () => {
    expect(extractRateLimitMessage("", "Request rejected (429)")).not.toBeNull();
  });

  /**
   * 2026-09-18: the same hole, one wording later. A drained/expired credential
   * makes cliproxy answer 503 `auth_unavailable` instead of the 429 above, so
   * the metered path retried the dead primary instead of using fallback.model.
   */
  test("detects the cliproxy 503 raised by a drained credential", () => {
    expect(
      detected("API Error: 503 auth_unavailable: no auth available (providers=claude,codex)")
    ).toBe(true);
  });

  test("detects that 503 when it arrives embedded in the JSON envelope", () => {
    expect(
      detected(
        '{"type":"result","is_error":true,"result":"API Error: 503 auth_unavailable: no auth available (providers=claude)"}'
      )
    ).toBe(true);
    expect(
      extractRateLimitMessage("", "API Error: 503 auth_unavailable: no auth available")
    ).not.toBeNull();
  });

  /**
   * The reason this is anchored on cliproxy's tokens and not a bare /503/:
   * discord-api.ts / telegram-egress.ts / mattermost-egress.ts all treat 503 as
   * a retryable transport status, and Envoy's generic wording shows up verbatim
   * in daemon.log. Matching it would move a lane onto the fallback model over a
   * chat-transport hiccup.
   */
  test("does NOT fire on a transport-level 503", () => {
    expect(
      detected(
        "Discord API GET /guilds/123/threads/active: 503 Service Unavailable upstream connect error or disconnect/reset before headers"
      )
    ).toBe(false);
    expect(detected("503 Service Unavailable no healthy upstream")).toBe(false);
  });

  test("does NOT fire on prose that merely discusses a 503", () => {
    expect(detected("Earlier today cliproxy returned a 503 and we alerted on it")).toBe(false);
    expect(detected("The run took 503 ms and the auth check passed")).toBe(false);
  });

  test("does NOT fire on ordinary output that merely mentions numbers or limits", () => {
    expect(detected("Processed 429 records in 3.2s")).toBe(false);
    expect(detected("The rate of change is limited by the disk")).toBe(false);
    expect(detected("git status: nothing to commit, working tree clean")).toBe(false);
    expect(detected("")).toBe(false);
  });
});
