#!/usr/bin/env bun
/**
 * launchd driver for the presence collector. Every 5 minutes, per machine.
 *
 *   bun run scripts/presence-collect.ts --runtime ~/Projects/claude-hermes/runtime
 *
 * Two jobs, in this order on purpose:
 *   1. record the HID sample   — perishable, exists nowhere else, must not be
 *                                lost because step 2 failed
 *   2. snapshot inbox/outbound — recoverable from inbox.db for ~14 days, so a
 *                                failed pass is caught up by the next one
 *
 * Sampling every 5 minutes is enough for the 15-minute `at_keyboard` threshold
 * the design uses: HIDIdleTime reports time SINCE last input, so each sample
 * also describes the interval behind it.
 *
 * All the decisions live in src/presence/collect.ts and are tested there; this
 * file is argument parsing, file handles and printing.
 */

import { Database } from "bun:sqlite";
import { hostname } from "node:os";
import { inboxDbFile } from "../src/broker/inbox";
import {
  hidSampleFrom,
  insertHidSample,
  openPresence,
  presenceDbFile,
  snapshotInbound,
  snapshotOutbound,
} from "../src/presence/collect";

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const runtime = arg("runtime") ?? process.cwd();
const host = hostname().split(".")[0] ?? "unknown";
const now = Date.now();

const presence = openPresence(presenceDbFile(runtime));

let hid = "hid=unknown";
const ioreg = Bun.spawnSync(["ioreg", "-c", "IOHIDSystem"]);
const sample = hidSampleFrom(ioreg.stdout.toString(), host, now);
if (sample) {
  insertHidSample(presence, sample);
  hid = `hid=${Math.round(sample.idleMs / 1000)}s`;
}

let snap = "snapshot=skipped";
try {
  // read-only: the broker stays the sole writer of inbox.db
  const inbox = new Database(inboxDbFile(runtime), { readonly: true });
  const inb = snapshotInbound(presence, inbox, host);
  const outb = snapshotOutbound(presence, inbox, host);
  inbox.close();
  snap = `+${inb} in / +${outb} out`;
} catch (e) {
  snap = `snapshot=failed (${e instanceof Error ? e.message : String(e)})`;
}

presence.close();
console.log(`[${new Date(now).toISOString()}] ${host} ${hid} ${snap}`);
