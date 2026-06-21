/**
 * Regression tests for concrete bugs discovered in the Hermes codebase.
 * Each test describes correct behavior that the code does NOT yet exhibit, so
 * these are expected to FAIL on the current tree. A separate fixer pass is
 * expected to drive them green without touching the assertions.
 *
 *   Bug 1  stop.ts freezes paths from process.cwd() at import (tested in
 *          src/commands/stop.test.ts, driver-script style).
 *   Bug 2  telegram.ts:886 omits source="telegram" from runUserMessage, so
 *          thread sessions created from Telegram land under source='cli'.
 *   Bug 3  start.ts double-opens state.db by calling bootstrapState() after
 *          bootstrap(); shared-db.ts owns the single handle.
 *   Bug 5  "Allowed users: all" banner is a lie after the fail-closed
 *          commit — an empty allowlist means NOBODY, not everybody.
 *
 * Bug 4 (handleCallbackQuery secretary auth gate) was retired alongside the
 * removal of the 127.0.0.1:9999 secretary integration; no callback-button
 * patterns remain to gate.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REPO_ROOT = process.cwd();

// ---------------------------------------------------------------------------
// Bug 3: start.ts double-opens state.db (bootstrapState after bootstrap())
// ---------------------------------------------------------------------------

describe("Bug 3 — start.ts must not call bootstrapState() (shared-db is sole owner)", () => {
  test("start.ts source has zero calls to bootstrapState(", () => {
    // shared-db.ts is the only place allowed to open state.db during normal
    // daemon boot (see banner comment at src/state/shared-db.ts:5-12).
    // A second handle from bootstrapState() violates that contract and has
    // caused leaked WAL sidecars on Windows. The fix is to drop the call
    // entirely — getSharedDb() already runs migrations and the importer.
    const src = readFileSync(join(REPO_ROOT, "src", "commands", "start.ts"), "utf8");
    const hits = src.match(/bootstrapState\s*\(/g) ?? [];
    expect(hits.length).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Bug 4 retired alongside the secretary integration — see header comment.
// Guard: secretary endpoint must not creep back in.
// ---------------------------------------------------------------------------

describe("secretary integration removed", () => {
  test("no source file references 127.0.0.1:9999 anymore", () => {
    const files = [
      join(REPO_ROOT, "src", "commands", "telegram.ts"),
      join(REPO_ROOT, "src", "commands", "discord.ts"),
    ];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      expect(src).not.toContain("127.0.0.1:9999");
      expect(src).not.toMatch(/sec_(yes|no)_\[/);
    }
  });
});

// ---------------------------------------------------------------------------
// Bug 5: "Allowed users: all" banner lies after fail-closed
// ---------------------------------------------------------------------------

describe("Bug 5 — empty allowlist banner must not say 'all'", () => {
  test("no bridge banner renders 'all' for an empty allowedUserIds list", () => {
    // After the fail-closed commit (3138613), an empty allowlist means
    // NOBODY can use the bridge. The three banner lines in discord.ts and
    // telegram.ts currently print "all" in that case, which is misleading.
    // The fix should replace that branch with something like "none
    // (fail-closed)" or "0 (fail-closed)".
    const files = [
      join(REPO_ROOT, "src", "commands", "discord.ts"),
      join(REPO_ROOT, "src", "commands", "telegram.ts"),
    ];
    const offenders: string[] = [];
    for (const f of files) {
      const src = readFileSync(f, "utf8");
      // Look for the exact ternary pattern that fabricates the "all" label
      // from an empty allowlist.
      const lines = src.split(/\r?\n/);
      lines.forEach((line, i) => {
        if (/allowedUserIds\.length\s*===\s*0\s*\?\s*"all"/.test(line)) {
          offenders.push(`${f}:${i + 1} -> ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
