#!/usr/bin/env bun
/**
 * One-shot driver: replay the broker's inbox.db into every lane's own
 * state.db `messages` table, so recall_memory can finally find things.
 *
 * Dry run by default — it prints exactly what it would write and touches
 * nothing. Pass --apply to commit. Re-running with --apply is safe: rows carry
 * (origin, origin_id) provenance and a partial unique index makes a repeat a
 * no-op at the storage layer (see migration 007).
 *
 *   bun run scripts/backfill-messages.ts --runtime ~/Projects/claude-hermes/runtime
 *   bun run scripts/backfill-messages.ts --runtime <dir> --apply
 *
 * All the decisions live in src/state/backfill-messages.ts and are tested
 * there; this file is argument parsing, file handles and printing.
 */

import { readFileSync } from "node:fs";
import { openInbox, inboxDbFile } from "../src/broker/inbox";
import { settingsFile, stateDbFile } from "../src/paths";
import { applyMigrations, closeDb, openDb } from "../src/state";
import {
  backfillInto,
  candidateWorkspaceDirs,
  planBackfill,
} from "../src/state/backfill-messages";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/**
 * The directories the daemon maps channels to. They are a second source of
 * cwd evidence: a `workspace:<hash>` key with no surviving inbox row can still
 * be placed by re-hashing each of these.
 */
function configuredDirs(runtime: string): string[] {
  try {
    const s = JSON.parse(readFileSync(settingsFile(runtime), "utf8"));
    const dirs = [
      ...Object.values(s?.discord?.channelDirectories ?? {}),
      ...Object.values(s?.telegram?.groupDirectories ?? {}),
    ];
    return candidateWorkspaceDirs([
      ...new Set(dirs.filter((d): d is string => typeof d === "string")),
    ]);
  } catch (err) {
    console.error(`could not read settings in ${runtime}: ${String(err)}`);
    return [];
  }
}

async function main(): Promise<void> {
  const runtime = arg("runtime") ?? process.cwd();
  const apply = process.argv.includes("--apply");

  const inboxDb = openInbox(inboxDbFile(runtime));
  const plan = planBackfill(inboxDb, configuredDirs(runtime));
  inboxDb.close();

  console.log(`${apply ? "APPLY" : "DRY RUN"}  ${inboxDbFile(runtime)}`);
  console.log(`${plan.total} rows across ${plan.groups.size} lanes\n`);

  let inserted = 0;
  let skipped = 0;
  for (const [cwd, rows] of [...plan.groups].sort()) {
    if (!apply) {
      console.log(`  ${String(rows.length).padStart(5)}  ${cwd}`);
      continue;
    }
    const db = openDb({ path: stateDbFile(cwd) });
    try {
      await applyMigrations(db);
      const stats = backfillInto(db, rows);
      inserted += stats.inserted;
      skipped += stats.skipped;
      console.log(`  +${String(stats.inserted).padStart(4)} ~${stats.skipped}  ${cwd}`);
    } finally {
      closeDb(db);
    }
  }

  const lost = [...plan.unresolved.values()].reduce((a, b) => a + b, 0);
  if (lost > 0) {
    // Never a silent shortfall: an unplaced row is a conversation we chose not
    // to guess a home for, and the operator has to be able to see which.
    console.log(`\n${lost} rows had no resolvable cwd and were left behind:`);
    for (const [key, n] of [...plan.unresolved].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(n).padStart(5)}  ${key}`);
    }
  }
  if (apply) console.log(`\ninserted ${inserted}, already present ${skipped}`);
}

await main();
