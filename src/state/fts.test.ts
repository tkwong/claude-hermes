/**
 * Pins the shared fts5 query helpers.
 *
 * These started life private to `messages.ts`. They moved here when a second
 * caller (`searchSkills`) turned out to have the same two defects: fts5 joins
 * bare terms with an implicit AND, and an unquoted `-` / `:` parses as an
 * operator instead of as text. The `minTermChars` knob exists because the two
 * indexes are tokenised differently — trigram cannot answer a term shorter
 * than 3 characters, unicode61 can.
 */

import { describe, expect, test } from "bun:test";
import { asPhrase, orRetryQuery, unquote } from "./fts";

describe("asPhrase", () => {
  test("wraps a term so fts5 operator characters are read as text", () => {
    expect(asPhrase("broker-poc")).toBe('"broker-poc"');
  });

  test("doubles an embedded quote so the phrase stays closed", () => {
    expect(asPhrase('say "hi"')).toBe('"say ""hi"""');
  });
});

describe("orRetryQuery", () => {
  test("joins multiple terms with OR, each one phrase-quoted", () => {
    expect(orRetryQuery("peek picker")).toBe('"peek" OR "picker"');
  });

  test("returns null for a single term — there is nothing to widen", () => {
    expect(orRetryQuery("picker")).toBeNull();
  });

  test("returns null for an empty query", () => {
    expect(orRetryQuery("   ")).toBeNull();
  });

  test("keeps short terms by default — unicode61 indexes them", () => {
    expect(orRetryQuery("ai helper")).toBe('"ai" OR "helper"');
  });

  test("drops terms below minTermChars — trigram cannot answer them", () => {
    expect(orRetryQuery("ai helper", 3)).toBeNull();
    expect(orRetryQuery("ai helper daemon", 3)).toBe('"helper" OR "daemon"');
  });

  test("counts code points, so an emoji term is not overcounted", () => {
    // "🙂" is 1 code point but 2 UTF-16 units; at minTermChars 2 it must drop.
    expect(orRetryQuery("🙂 daemon", 2)).toBeNull();
  });
});

describe("unquote", () => {
  test("strips the phrase quoting an escaper added, recovering the user's terms", () => {
    expect(unquote('"peek picker"')).toBe("peek picker");
  });

  test("leaves an unquoted query alone", () => {
    expect(unquote("peek picker")).toBe("peek picker");
  });

  test("trims surrounding whitespace", () => {
    expect(unquote("  picker  ")).toBe("picker");
  });

  test("leaves a lone quote character alone rather than eating it", () => {
    expect(unquote('"')).toBe('"');
  });
});
