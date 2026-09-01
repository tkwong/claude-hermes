/**
 * Pins `searchSkills` against the two fts5 defects `search()` already handles.
 *
 * Before this, `searchSkills` passed the caller's raw string straight to
 * MATCH. That meant a multi-word query was AND-ed (so it matched a skill only
 * if its description held EVERY word — usually none), and a hyphenated term
 * threw `no such column` instead of matching. The existing library.test.ts
 * even documents the workaround, telling callers to quote hyphens themselves;
 * these tests say the repo should not need callers to know that.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmWithRetry } from "../../tests/helpers/rm-with-retry";

const ORIG_CWD = process.cwd();
afterAll(() => {
  process.chdir(ORIG_CWD);
});

interface Workspace {
  dir: string;
  library: any;
  shared: typeof import("../state/shared-db");
}

async function makeWorkspace(prefix: string): Promise<Workspace> {
  const dir = mkdtempSync(join(tmpdir(), `hermes-skillsearch-${prefix}-`));
  mkdirSync(join(dir, ".claude", "hermes"), { recursive: true });
  process.chdir(dir);
  const shared = await import("../state/shared-db");
  await shared.resetSharedDbCache();
  const library = (await import("./library")) as any;
  return { dir, library, shared };
}

async function teardown(ws: Workspace): Promise<void> {
  await ws.shared.resetSharedDbCache();
  process.chdir(ORIG_CWD);
  await rmWithRetry(ws.dir);
}

/** Run `body` against a workspace seeded with `skills`, then clean up. */
async function withSkills(
  prefix: string,
  skills: Array<{ name: string; description: string }>,
  body: (ws: Workspace, db: any) => void | Promise<void>,
): Promise<void> {
  const ws = await makeWorkspace(prefix);
  try {
    for (const s of skills) {
      await ws.library.writeSkill({ ...s, skillMd: `# ${s.name}\n` });
    }
    await body(ws, await ws.shared.getSharedDb());
  } finally {
    await teardown(ws);
  }
}

describe("searchSkills — multi-term queries", () => {
  test("finds a skill when only SOME of the query words are in its description", async () => {
    await withSkills(
      "or-fallback",
      [{ name: "peek-skill", description: "Show the message picker inline." }],
      (ws, db) => {
        expect(ws.library.searchSkills(db, "peek slash command picker").length).toBe(1);
      },
    );
  });

  test("AND wins when it matches: the both-terms skill is the only hit", async () => {
    await withSkills(
      "and-precision",
      [
        { name: "both-skill", description: "Run a picker driven by a command." },
        { name: "one-skill", description: "Run a command with nothing else." },
      ],
      (ws, db) => {
        const hits = ws.library.searchSkills(db, "picker command");
        expect(hits.length).toBe(1);
        expect(hits[0].name).toBe("both-skill");
      },
    );
  });

  test("a raw hyphenated term matches instead of throwing", async () => {
    await withSkills(
      "hyphen",
      [{ name: "branch-skill", description: "Deploy work on the broker-poc branch." }],
      (ws, db) => {
        const hits = ws.library.searchSkills(db, "broker-poc");
        expect(hits.length).toBe(1);
        expect(hits[0].name).toBe("branch-skill");
      },
    );
  });

  test("keeps short terms: this index is unicode61, not trigram", async () => {
    await withSkills(
      "short-terms",
      [{ name: "ai-skill", description: "Run an ai routine for triage." }],
      (ws, db) => {
        expect(ws.library.searchSkills(db, "ai nonexistentmarker").length).toBe(1);
      },
    );
  });

  test("respects the limit across the widened retry", async () => {
    await withSkills(
      "limit",
      [
        { name: "s-one", description: "Show the picker only" },
        { name: "s-two", description: "Run the command only" },
        { name: "s-three", description: "Parse the slash only" },
      ],
      (ws, db) => {
        const hits = ws.library.searchSkills(db, "peek picker command slash", { limit: 2 });
        expect(hits.length).toBe(2);
      },
    );
  });

  test("an empty query returns no hits instead of an fts5 syntax error", async () => {
    await withSkills(
      "empty",
      [{ name: "any-skill", description: "Use anything at all" }],
      (ws, db) => {
        expect(ws.library.searchSkills(db, "   ").length).toBe(0);
      },
    );
  });
});
