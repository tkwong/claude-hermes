import { describe, expect, test } from "bun:test";
import { isLaneAllowedForUser, laneDenialReason, type UserLanes } from "./user-lanes";

const A = "/Users/x/Projects/kt-fund-2026";
const B = "/Users/x/Projects/shfh";
const SECRET = "/Users/x/Projects/huskydata-investor-dataroom";

describe("isLaneAllowedForUser — the two semantics", () => {
  test("no ACL map at all → everyone unchanged", () => {
    expect(isLaneAllowedForUser("42", SECRET, undefined)).toBe(true);
  });

  test("(spec 1) a user with NO entry is unscoped and reaches everything", () => {
    // The point of fail-open-by-absence: Benjamin and the four legacy-bot users
    // keep working with zero config change when the first outsider is scoped.
    const lanes: UserLanes = { "999": [A] };
    expect(isLaneAllowedForUser("42", SECRET, lanes)).toBe(true);
    expect(isLaneAllowedForUser("42", A, lanes)).toBe(true);
  });

  test("(spec 2) a scoped user reaches a cwd on their list", () => {
    expect(isLaneAllowedForUser("999", A, { "999": [A, B] })).toBe(true);
    expect(isLaneAllowedForUser("999", B, { "999": [A, B] })).toBe(true);
  });

  test("(spec 3) a scoped user is refused any cwd off their list", () => {
    expect(isLaneAllowedForUser("999", SECRET, { "999": [A] })).toBe(false);
  });

  test("(spec 4) an entry naming a cwd nothing resolves to allows nothing", () => {
    const lanes: UserLanes = { "999": ["/Users/x/Projects/typo-never-resolves"] };
    expect(isLaneAllowedForUser("999", A, lanes)).toBe(false);
    expect(isLaneAllowedForUser("999", SECRET, lanes)).toBe(false);
  });

  test("(spec 6) an EMPTY array is a deliberate lockout, not 'unscoped'", () => {
    // The dangerous bug this guards: treating [] as falsy and collapsing back to
    // the absent-entry branch would silently turn a total lockout into total
    // access — the exact opposite of what was written.
    expect(isLaneAllowedForUser("999", A, { "999": [] })).toBe(false);
    expect(isLaneAllowedForUser("999", SECRET, { "999": [] })).toBe(false);
  });

  test("numeric user ids are matched as strings (Telegram passes numbers)", () => {
    expect(isLaneAllowedForUser(String(999), A, { "999": [A] })).toBe(true);
  });

  test("a 64-bit Discord snowflake key survives exactly (object keys are strings)", () => {
    const snowflake = "1234567890123456789"; // > 2^53
    expect(isLaneAllowedForUser(snowflake, A, { [snowflake]: [A] })).toBe(true);
    expect(isLaneAllowedForUser(snowflake, SECRET, { [snowflake]: [A] })).toBe(false);
  });
});

describe("isLaneAllowedForUser — path normalization", () => {
  test("a trailing slash on either side still matches", () => {
    expect(isLaneAllowedForUser("999", A, { "999": [`${A}/`] })).toBe(true);
    expect(isLaneAllowedForUser("999", `${A}/`, { "999": [A] })).toBe(true);
    expect(isLaneAllowedForUser("999", `${A}///`, { "999": [`${A}//`] })).toBe(true);
  });

  test("surrounding whitespace in a config entry is forgiven", () => {
    expect(isLaneAllowedForUser("999", A, { "999": [`  ${A}  `] })).toBe(true);
  });

  test("a bare / is not mangled into the empty string", () => {
    expect(isLaneAllowedForUser("999", "/", { "999": ["/"] })).toBe(true);
    expect(isLaneAllowedForUser("999", "/", { "999": [""] })).toBe(false);
  });

  test("a PREFIX of an allowed cwd is not allowed (no accidental subtree grant)", () => {
    // "/Users/x/Projects" must not open "/Users/x/Projects/anything", and an
    // allowed lane must not open a sibling that merely shares a prefix.
    expect(isLaneAllowedForUser("999", A, { "999": ["/Users/x/Projects"] })).toBe(false);
    expect(isLaneAllowedForUser("999", `${A}-old`, { "999": [A] })).toBe(false);
  });

  test("case must match — stricter than the macOS filesystem, deliberately", () => {
    expect(isLaneAllowedForUser("999", A, { "999": [A.toUpperCase()] })).toBe(false);
  });
});

describe("laneDenialReason", () => {
  test("names both the user and the refused cwd for the ops log", () => {
    const reason = laneDenialReason("999", SECRET);
    expect(reason).toContain("999");
    expect(reason).toContain(SECRET);
  });
});
