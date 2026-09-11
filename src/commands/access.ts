/**
 * `hermes access` — review and act on guest access requests.
 *
 *   hermes access list
 *   hermes access approve <userId> --platform <telegram|discord> --lane <abs path> [--lane ...]
 *   hermes access deny    <userId> --platform <telegram|discord>
 *
 * The store this reads is filled by the two gateways at their drop sites (see
 * src/access-requests.ts): a message from an unknown sender is still dropped in
 * silence, but the sender's platform-supplied identity is parked here instead of
 * evaporating into a log line.
 *
 * `approve` is the ONLY path that grants anything, and it is deliberately
 * awkward in one specific way: `--lane` is mandatory. src/user-lanes.ts treats
 * an ABSENT `userLanes` entry as "allowed everywhere", so an approve that only
 * touched `allowedUserIds` would hand an outsider every mapped project on the
 * machine. There is no flag to skip it.
 */

import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  type AccessRequest,
  type AccessRequestPlatform,
  describeRequester,
  findAccessRequest,
  listAccessRequests,
  removeAccessRequest,
} from "../access-requests";
import { accessRequestsFile } from "../paths";
import { approveUser, SettingsWriteError, settingsFileExists } from "../settings-writer";

const USAGE = [
  "usage:",
  "  hermes access list",
  "  hermes access approve <userId> --platform <telegram|discord> --lane <abs path> [--lane <abs path> ...]",
  "  hermes access deny <userId> --platform <telegram|discord>",
].join("\n");

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

interface ParsedFlags {
  platform?: AccessRequestPlatform;
  lanes: string[];
}

function parseFlags(rest: string[]): ParsedFlags {
  const flags: ParsedFlags = { lanes: [] };
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (token === "--platform") {
      const value = rest[++i];
      if (value !== "telegram" && value !== "discord") {
        fail(`access: --platform must be "telegram" or "discord" (got ${value ?? "nothing"})`);
      }
      flags.platform = value;
    } else if (token === "--lane") {
      const value = rest[++i];
      if (!value) fail("access: --lane requires a path");
      flags.lanes.push(value);
    } else {
      fail(`access: unknown flag "${token}"\n${USAGE}`);
    }
  }
  return flags;
}

function requirePlatform(flags: ParsedFlags): AccessRequestPlatform {
  if (!flags.platform) {
    fail(
      "access: --platform <telegram|discord> is required. The two id spaces are unrelated — a " +
        "Telegram user id and a Discord snowflake can collide, so there is no safe way to guess.",
    );
  }
  return flags.platform;
}

function formatAge(iso: string): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return iso;
  const mins = Math.max(0, Math.round((Date.now() - then) / 60_000));
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

function printRequest(entry: AccessRequest): void {
  console.log(`  ${entry.platform.padEnd(8)} ${entry.userId}  ${describeRequester(entry)}`);
  console.log(
    `           chat ${entry.chatId}${entry.chatTitle ? ` (${entry.chatTitle})` : ""}` +
      ` · ${entry.count} message${entry.count === 1 ? "" : "s"} · last ${formatAge(entry.lastSeen)}`,
  );
}

async function listCmd(): Promise<void> {
  const entries = await listAccessRequests();
  if (entries.length === 0) {
    console.log(`No pending access requests (${accessRequestsFile()}).`);
    return;
  }
  console.log(`${entries.length} pending access request${entries.length === 1 ? "" : "s"}, newest first:`);
  console.log("");
  for (const entry of entries) printRequest(entry);
  console.log("");
  console.log("Approve:  hermes access approve <userId> --platform <platform> --lane <abs path>");
  console.log("Ignore :  hermes access deny <userId> --platform <platform>");
}

async function approveCmd(userId: string, flags: ParsedFlags): Promise<void> {
  const platform = requirePlatform(flags);

  // The mandatory-lane rule, enforced before anything is read or written so the
  // error is about the decision, not about a missing file.
  if (flags.lanes.length === 0) {
    fail(
      "access approve: --lane <abs path> is required (repeat it for more than one lane).\n" +
        "src/user-lanes.ts treats an ABSENT userLanes entry as \"allowed everywhere\", so adding\n" +
        "someone to allowedUserIds without lanes would grant them every mapped project on this\n" +
        "machine — including the private ones. Name the lane(s) explicitly.",
    );
  }

  for (const lane of flags.lanes) {
    if (!isAbsolute(lane)) {
      fail(`access approve: --lane must be an absolute path (got "${lane}")`);
    }
    // Validated here, not in the writer: a typo'd lane is a silent total
    // lockout for that user (an entry that matches no resolved cwd allows
    // nothing), and they have no way to tell you.
    if (!existsSync(lane)) {
      fail(`access approve: lane "${lane}" does not exist on this machine — check the path.`);
    }
  }

  if (!settingsFileExists()) {
    fail(
      "access approve: no settings.json for this workspace. Run this from the daemon's working " +
        "directory (the one holding .claude/hermes/settings.json).",
    );
  }

  const pending = await findAccessRequest(platform, userId);

  let result: Awaited<ReturnType<typeof approveUser>>;
  try {
    result = await approveUser({ platform, userId, lanes: flags.lanes });
  } catch (err) {
    if (err instanceof SettingsWriteError) fail(`access approve: ${err.message}`);
    throw err;
  }

  // Only drop the pending entry once settings.json is committed. If the write
  // had thrown we would still have the request — losing the id is the one
  // failure mode this whole feature exists to prevent.
  const removed = await removeAccessRequest(platform, userId);

  console.log(`Approved ${userId} on ${platform}${pending ? ` — ${describeRequester(pending)}` : ""}.`);
  console.log(
    `  allowlist : ${result.addedToAllowlist ? `added to ${platform}.allowedUserIds (as a ${result.storedAs})` : `already in ${platform}.allowedUserIds (unchanged)`}`,
  );
  console.log(`  lanes     : ${result.lanes[0]}`);
  for (const lane of result.lanes.slice(1)) console.log(`              ${lane}`);
  if (result.previousLanes) {
    console.log(`  replaced  : ${result.previousLanes.join(", ") || "(empty list)"}`);
  }
  console.log(`  scoped    : ${platform}.userLanes["${userId}"] — they reach these lanes and nothing else`);
  console.log(`  settings  : ${result.settingsPath}`);
  console.log(`  backup    : ${result.backupPath}`);
  console.log(`  pending   : ${removed ? "cleared" : "no pending entry (approved pre-emptively)"}`);
  console.log("");
  console.log("Effective within 30s, no restart — the daemon re-reads settings.json on a 30s loop.");
}

async function denyCmd(userId: string, flags: ParsedFlags): Promise<void> {
  const platform = requirePlatform(flags);
  if (flags.lanes.length > 0) {
    fail("access deny: --lane makes no sense here — deny never touches settings.json.");
  }
  const removed = await removeAccessRequest(platform, userId);
  if (!removed) {
    console.log(`No pending ${platform} request for ${userId} — nothing to deny.`);
    return;
  }
  console.log(`Denied ${userId} on ${platform} — ${describeRequester(removed)}.`);
  console.log("  settings.json was not touched; they were never granted anything.");
  console.log(
    "  Note: this forgets them rather than blocking them. If they message again they reappear in\n" +
      "  'hermes access list' and the owner is notified once more — block at the platform for that.",
  );
}

export async function access(args: string[]): Promise<void> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    console.log(USAGE);
    process.exit(sub ? 0 : 1);
  }

  if (sub === "list") {
    if (args.length > 1) fail(`access list takes no arguments\n${USAGE}`);
    await listCmd();
    return;
  }

  if (sub === "approve" || sub === "deny") {
    const userId = args[1];
    if (!userId || userId.startsWith("--")) {
      fail(`access ${sub}: a user id is required\n${USAGE}`);
    }
    const flags = parseFlags(args.slice(2));
    if (sub === "approve") await approveCmd(userId, flags);
    else await denyCmd(userId, flags);
    return;
  }

  fail(`access: unknown subcommand "${sub}"\n${USAGE}`);
}
