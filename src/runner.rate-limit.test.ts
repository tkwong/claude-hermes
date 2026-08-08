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
        "API Error: Request rejected (429) · All credentials for model claude-fable-5 are cooling down via provider claude",
      ),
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

  test("does NOT fire on ordinary output that merely mentions numbers or limits", () => {
    expect(detected("Processed 429 records in 3.2s")).toBe(false);
    expect(detected("The rate of change is limited by the disk")).toBe(false);
    expect(detected("git status: nothing to commit, working tree clean")).toBe(false);
    expect(detected("")).toBe(false);
  });
});
