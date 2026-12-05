import { mkdir, unlink, writeFile } from "fs/promises";
import { readFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "url";
import { matchesBetween, nextCronMatch } from "../cron";
import { claudeDir, gatewayLockFile, projectClaudeSettingsFile, restartGuardFile, statuslineFile } from "../paths";
import { createRestartGuard } from "../broker/restart-guard";
import {
  clearDegradedSentinel,
  clearDegradedSentinelIfReason,
  emitDegradedAlert,
} from "../broker/degraded-alert";
import { claimGatewayLock, releaseGatewayLock } from "../broker/gateway-lock";
import { readLaneOverride } from "../broker/lane-overrides";
import { mockAcpThreadId } from "../broker/mock-acp-config";
import { executeLaneModelCommand } from "./lane-model-command";
import { createForwardGate, type ForwardGate } from "./forward-cooldown";
import {
  getSettings,
  type HeartbeatConfig,
  initConfig,
  loadSettings,
  reloadSettings,
  resolvePrompt,
  type Settings,
} from "../config";
import { type Job, clearJobSchedule, loadJobs } from "../jobs";
import { executeScheduledJob } from "../scheduler";
import { migrateIfNeeded } from "../migrate/legacy";
import { migrateLegacyMemory } from "../memory/files";
import { checkExistingDaemon, cleanupPidFile, writePidFile } from "../pid";
import { migrateGlobalRegistry, pruneDeadDaemons, registerDaemon, unregisterDaemon } from "../runtime/daemon-registry";
import {
  bootstrap,
  ensureProjectClaudeMd,
  loadHeartbeatPromptTemplate,
  run,
  runUserMessage,
  setBrokerIpc,
} from "../runner";
import type { BrokerIpc } from "../broker/ipc";
import type { InboxMeta, MessageSource } from "../broker/inbox";
import { QUARANTINED_TEXT, WORKFLOW_COMPLETE_MSG_PREFIX, readMessageLog, latestChatSource, lastOutbound, logMessage } from "../broker/inbox";
import { droppedFrames, reconcileObserved } from "../broker/delivery-observed";
import { getKnownThreadInfo } from "./discord";
import { NUDGE_ATTRIBUTION_MS, duplicateOutbound, egressTarget, replyEgressPlan } from "./start-egress";
import { streamEnabledFor } from "./stream-gate";
import { type StateData, writeState } from "../statusline";
import { createJobStatusSink } from "../status/job-sink";
import { maybeRunDream } from "../memory/dream-scheduler";
import { syncActiveSkills } from "../skills/bridge";
import { getSharedDb } from "../state/shared-db";
import { mirrorMessage, redactMirrored } from "../state/message-mirror";
import { search as searchMessages } from "../state/repos/messages";
import { buildRuntimeMemoryDigest } from "../memory/runtime-digest";
import { toFtsMatchQuery } from "../memory/scoring";
import { watchWorkflow, type WorkflowWatcher } from "./workflow-progress";
import { createActivityFeed, createProgressRouting } from "./activity-feed";
import { createAutomaticProgress } from "./automatic-progress";
import type { ActivityWatcher } from "../broker/transcript-activity";
import { getDayAndMinuteAtOffset } from "../timezone";
import {
  detectFirstRun,
  renderFirstRunGuide,
  renderWelcomeBanner,
  runPreflightChecks,
  seedExampleArtifacts,
} from "../onboarding";

const PREFLIGHT_SCRIPT = fileURLToPath(new URL("../preflight.ts", import.meta.url));

/**
 * Preflight sequence run before any user-visible action (one-shot prompt OR
 * daemon boot). Ordering is load-bearing:
 *
 *  1. PID check — if a daemon is already live in this cwd, bail. We MUST NOT
 *     invoke the migrator before this check: `migrateIfNeeded` does
 *     `cp(...)` then `rename(source, archivedAs)`, so running it against a
 *     workspace that has a live daemon would move `.claude/claudeclaw` out
 *     from under the running process.
 *  2. Core migrator — refuse to proceed on `conflict` (both legacy and new
 *     dirs exist with no MIGRATED.json marker). Partial migration state is
 *     fail-closed: the user needs to intervene.
 *
 * Memory + global-registry migrators (lines below) are best-effort and
 * never cause a non-"ok" preflight status — they ran to completion in the
 * pre-refactor code path and continue to do so here.
 */
export interface StartupPrecondition {
  status: "ok" | "daemon-running" | "migration-conflict" | "migration-failed";
  pid?: number;
  message?: string;
}

export async function checkStartupPreconditions(_cwd?: string): Promise<StartupPrecondition> {
  const existingPid = await checkExistingDaemon();
  if (existingPid) {
    return {
      status: "daemon-running",
      pid: existingPid,
      message: `daemon already running in this directory (PID ${existingPid})`,
    };
  }

  try {
    const result = await migrateIfNeeded();
    if (result.status === "conflict") {
      return {
        status: "migration-conflict",
        message:
          "Legacy .claude/claudeclaw still exists alongside .claude/hermes without a MIGRATED.json marker. Refusing to boot — resolve the conflict manually (rename or delete the legacy dir) and try again.",
      };
    }
    if (result.status === "migrated") {
      console.log(
        `[${new Date().toLocaleTimeString()}] Migrated legacy .claude/claudeclaw → .claude/hermes (${result.filesCopied ?? 0} file(s)). Archived source: ${result.archivedAs}`,
      );
    }
  } catch (err) {
    return {
      status: "migration-failed",
      message: `Migration failed — aborting startup: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  // Best-effort sidecar migrators — their failures never flip preflight
  // non-ok, matching the pre-refactor behaviour.
  try {
    const result = await migrateLegacyMemory(undefined, { home: homedir() });
    if (result.moved.length > 0 || result.skipped.length > 0) {
      console.log(
        `[${new Date().toLocaleTimeString()}] Migrated stale memory into <cwd>/memory/ (${result.moved.length} moved${result.skipped.length > 0 ? `, ${result.skipped.length} skipped` : ""}).`,
      );
    }
  } catch (err) {
    console.error(
      `[${new Date().toLocaleTimeString()}] Memory migration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    const result = await migrateGlobalRegistry({ home: homedir() });
    if (result.migrated > 0) {
      console.log(
        `[${new Date().toLocaleTimeString()}] Migrated global daemon registry (${result.migrated} entry/entries for this cwd; ${result.remainingGlobal} remain globally).`,
      );
    }
  } catch (err) {
    console.error(
      `[${new Date().toLocaleTimeString()}] Registry migration failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // Prune dead daemon rows AFTER migration (so freshly-migrated dead rows are
  // pruned too). A kill -9 leaves a ghost pid in daemons.json; clearing it keeps
  // `status`/`stop-all` honest and stops a stale row from misleading diagnostics.
  // Best-effort — a prune failure never blocks boot.
  try {
    await pruneDeadDaemons();
  } catch (err) {
    console.error(
      `[${new Date().toLocaleTimeString()}] Daemon registry prune failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  return { status: "ok" };
}

/**
 * Exit-code map for non-ok preflight results. Keep these stable — tests +
 * shell wrappers pin on them.
 */
function preflightExitCode(status: StartupPrecondition["status"]): number {
  switch (status) {
    case "daemon-running":
      return 1;
    case "migration-conflict":
      return 2;
    case "migration-failed":
      return 3;
    default:
      return 0;
  }
}

type CommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

type DiscordForwardSender = (targetId: string, text: string) => Promise<void>;

interface ForwardDiscordResultOptions {
  allowedUserIds: string[];
  label: string;
  result: CommandResult;
  sendToChannel?: DiscordForwardSender | null;
  sendToUser?: DiscordForwardSender | null;
  statusChannelId?: string;
  onError?: (message: string) => void;
  /**
   * Dedup gate for repeated failures. Omitted = no gating (every result is
   * delivered), which is what the direct unit tests and the trigger path want.
   */
  gate?: ForwardGate | null;
}

/**
 * Keep a Telegram transport outage isolated to that adapter. This deliberately
 * has no process-exit path: restarting the daemon tears down otherwise healthy
 * broker lanes and Discord service just to recover Telegram.
 */
export function handleTelegramPersistentFailure(opts: {
  consecutive: number;
  alertDegraded: (reason: string, text: string) => void;
  rearm: () => void;
  log?: (message: string) => void;
  schedule?: (callback: () => void, delayMs: number) => { unref?: () => unknown };
}): void {
  const log = opts.log ?? console.error;
  log(
    `[DEGRADED] Telegram gateway wedged (${opts.consecutive} consecutive failures) — keeping the daemon and healthy broker lanes running; Telegram intake is backing off.`,
  );
  opts.alertDegraded(
    "telegram-watchdog",
    `🛑 Hermes Telegram watchdog: the getUpdates gateway has failed ${opts.consecutive} consecutive times with no response. Telegram intake is DOWN and backing off; the daemon, Discord, and broker lanes remain running. Please check Telegram network access.`,
  );
  const schedule = opts.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
  schedule(() => opts.rearm(), 11 * 60_000).unref?.();
}

/**
 * Short machine name for forwarded-result labels. Each machine runs its own
 * daemon and its own bot, and a heartbeat belongs to no channel or lane — so
 * without this a failing heartbeat arrives as a bare `error (exit 1): Unknown`
 * with nothing at all saying which host produced it. `.local` is macOS noise.
 */
const MACHINE_LABEL = hostname().replace(/\.local$/i, "");

/**
 * Suffix a forwarder label with the machine it ran on. Applied inside the
 * daemon's forward helpers rather than at each call site so every caller —
 * heartbeat, startup trigger, and scheduled jobs — is covered by construction.
 * The suffix is constant per host, so it does not disturb the cooldown gate's
 * label-based dedup key.
 */
export function machineTag(label: string): string {
  return label ? `${label} @ ${MACHINE_LABEL}` : MACHINE_LABEL;
}

function formatForwardedResult(label: string, result: CommandResult, note = ""): string {
  return result.exitCode === 0
    ? `${label ? `[${label}]\n` : ""}${result.stdout || "(empty)"}`
    : `${label ? `[${label}] ` : ""}error (exit ${result.exitCode}): ${result.stderr || "Unknown"}${note}`;
}

export async function forwardDiscordResult({
  allowedUserIds,
  label,
  result,
  sendToChannel,
  sendToUser,
  statusChannelId,
  onError,
  gate,
}: ForwardDiscordResultOptions): Promise<"channel" | "dm" | "skip" | "suppressed"> {
  const trimmedChannelId = statusChannelId?.trim();
  const hasChannel = Boolean(trimmedChannelId && sendToChannel);
  const hasDm = Boolean(sendToUser) && allowedUserIds.length > 0;
  // Resolve deliverability BEFORE consulting the gate: a result we were never
  // going to send must not start (or extend) a cooldown streak, or the first
  // alert after the channel comes back would be silently swallowed.
  if (!hasChannel && !hasDm) return "skip";

  const decision = gate?.evaluate("discord", label, result);
  if (decision && !decision.send) return "suppressed";

  const text = formatForwardedResult(label, result, decision?.note ?? "");
  if (hasChannel) {
    try {
      await sendToChannel!(trimmedChannelId!, text);
    } catch (err) {
      onError?.(`[Discord] Failed to forward to channel ${trimmedChannelId}: ${err}`);
    }
    return "channel";
  }
  if (!sendToUser) return "skip";
  await Promise.all(
    allowedUserIds.map(async (userId) => {
      try {
        await sendToUser(userId, text);
      } catch (err) {
        onError?.(`[Discord] Failed to forward to ${userId}: ${err}`);
      }
    }),
  );
  return "dm";
}

// --- Statusline setup/teardown ---

const STATUSLINE_SCRIPT = `#!/usr/bin/env node
const { readFileSync } = require("fs");
const { join } = require("path");

const DIR = join(__dirname, "hermes");
const STATE_FILE = join(DIR, "state.json");
const PID_FILE = join(DIR, "daemon.pid");

const R = "\\x1b[0m";
const DIM = "\\x1b[2m";
const RED = "\\x1b[31m";
const GREEN = "\\x1b[32m";

function fmt(ms) {
  if (ms <= 0) return GREEN + "now!" + R;
  var s = Math.floor(ms / 1000);
  var h = Math.floor(s / 3600);
  var m = Math.floor((s % 3600) / 60);
  if (h > 0) return h + "h " + m + "m";
  if (m > 0) return m + "m";
  return (s % 60) + "s";
}

function alive() {
  try {
    var pid = readFileSync(PID_FILE, "utf-8").trim();
    process.kill(Number(pid), 0);
    return true;
  } catch { return false; }
}

var B = DIM + "\\u2502" + R;
var TL = DIM + "\\u256d" + R;
var TR = DIM + "\\u256e" + R;
var BL = DIM + "\\u2570" + R;
var BR = DIM + "\\u256f" + R;
var H = DIM + "\\u2500" + R;
// Fixed 32-cell layout: header, footer, and middle lines all align. The
// "\\u26a1" bolt is one terminal cell; " \\u26a1 Claude Hermes \\u26a1 " is
// 19 cells. 32 - 19 - 2 corners = 11 dashes, split 5/6.
var HEADER = TL + H.repeat(5) + " \\u26a1 Claude Hermes \\u26a1 " + H.repeat(6) + TR;
var FOOTER = BL + H.repeat(30) + BR;

if (!alive()) {
  process.stdout.write(
    HEADER + "\\n" +
    B + "          " + RED + "\\u25cb offline" + R + "           " + B + "\\n" +
    FOOTER
  );
  process.exit(0);
}

try {
  var state = JSON.parse(readFileSync(STATE_FILE, "utf-8"));
  var now = Date.now();
  var info = [];

  if (state.heartbeat) {
    info.push("\\ud83d\\udc93 " + fmt(state.heartbeat.nextAt - now));
  }

  var jc = (state.jobs || []).length;
  info.push("\\ud83d\\udccb " + jc + " job" + (jc !== 1 ? "s" : ""));
  info.push(GREEN + "\\u25cf live" + R);

  if (state.telegram) {
    info.push(GREEN + "\\ud83d\\udce1" + R);
  }

  if (state.discord) {
    info.push(GREEN + "\\ud83c\\udfae" + R);
  }

  var mid = " " + info.join(" " + B + " ") + " ";

  process.stdout.write(HEADER + "\\n" + B + mid + B + "\\n" + FOOTER);
} catch {
  process.stdout.write(
    HEADER + "\\n" +
    B + DIM + "          waiting...          " + R + B + "\\n" +
    FOOTER
  );
}
`;

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];

function parseClockMinutes(value: string): number | null {
  const match = value.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

function isHeartbeatExcludedNow(config: HeartbeatConfig, timezoneOffsetMinutes: number): boolean {
  return isHeartbeatExcludedAt(config, timezoneOffsetMinutes, new Date());
}

function isHeartbeatExcludedAt(
  config: HeartbeatConfig,
  timezoneOffsetMinutes: number,
  at: Date,
): boolean {
  if (!Array.isArray(config.excludeWindows) || config.excludeWindows.length === 0) return false;
  const local = getDayAndMinuteAtOffset(at, timezoneOffsetMinutes);

  for (const window of config.excludeWindows) {
    const start = parseClockMinutes(window.start);
    const end = parseClockMinutes(window.end);
    if (start == null || end == null) continue;
    const days = Array.isArray(window.days) && window.days.length > 0 ? window.days : ALL_DAYS;
    const sameDay = start < end;

    if (sameDay) {
      if (days.includes(local.day) && local.minute >= start && local.minute < end) return true;
      continue;
    }

    if (start === end) {
      if (days.includes(local.day)) return true;
      continue;
    }

    if (local.minute >= start && days.includes(local.day)) return true;
    const previousDay = (local.day + 6) % 7;
    if (local.minute < end && days.includes(previousDay)) return true;
  }

  return false;
}

function nextAllowedHeartbeatAt(
  config: HeartbeatConfig,
  timezoneOffsetMinutes: number,
  intervalMs: number,
  fromMs: number,
): number {
  const interval = Math.max(60_000, Math.round(intervalMs));
  let candidate = fromMs + interval;
  let guard = 0;

  while (isHeartbeatExcludedAt(config, timezoneOffsetMinutes, new Date(candidate)) && guard < 20_000) {
    candidate += interval;
    guard++;
  }

  return candidate;
}

async function setupStatusline() {
  await mkdir(claudeDir(), { recursive: true });
  await writeFile(statuslineFile(), STATUSLINE_SCRIPT);

  let settings: Record<string, unknown> = {};
  try {
    settings = await Bun.file(projectClaudeSettingsFile()).json();
  } catch {
    // file doesn't exist or isn't valid JSON
  }
  settings.statusLine = {
    type: "command",
    command: "node .claude/statusline.cjs",
  };
  await writeFile(projectClaudeSettingsFile(), JSON.stringify(settings, null, 2) + "\n");
}

async function teardownStatusline() {
  try {
    const settings = await Bun.file(projectClaudeSettingsFile()).json();
    delete settings.statusLine;
    await writeFile(projectClaudeSettingsFile(), JSON.stringify(settings, null, 2) + "\n");
  } catch {
    // file doesn't exist, nothing to clean up
  }

  try {
    await unlink(statuslineFile());
  } catch {
    // already gone
  }
}

// --- Main ---

export async function start(args: string[] = []) {
  let hasPromptFlag = false;
  let hasTriggerFlag = false;
  let telegramFlag = false;
  let discordFlag = false;
  let debugFlag = false;
  let replaceExistingFlag = false;
  const payloadParts: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--prompt") {
      hasPromptFlag = true;
    } else if (arg === "--trigger") {
      hasTriggerFlag = true;
    } else if (arg === "--telegram") {
      telegramFlag = true;
    } else if (arg === "--discord") {
      discordFlag = true;
    } else if (arg === "--debug") {
      debugFlag = true;
    } else if (arg === "--replace-existing") {
      replaceExistingFlag = true;
    } else {
      payloadParts.push(arg);
    }
  }
  const payload = payloadParts.join(" ").trim();
  if (hasPromptFlag && !payload) {
    console.error(
      "Usage: claude-hermes start --prompt <prompt> [--trigger] [--telegram] [--discord] [--debug] [--replace-existing]",
    );
    process.exit(1);
  }
  if (!hasPromptFlag && payload) {
    console.error("Prompt text requires `--prompt`.");
    process.exit(1);
  }
  if (telegramFlag && !hasTriggerFlag) {
    console.error("`--telegram` with `start` requires `--trigger`.");
    process.exit(1);
  }
  if (discordFlag && !hasTriggerFlag) {
    console.error("`--discord` with `start` requires `--trigger`.");
    process.exit(1);
  }

  // One-shot mode: explicit prompt without trigger.
  if (hasPromptFlag && !hasTriggerFlag) {
    const pre = await checkStartupPreconditions();
    if (pre.status !== "ok") {
      console.error(`\x1b[31mAborted: ${pre.message}\x1b[0m`);
      if (pre.status === "daemon-running") {
        console.error(
          "Use `claude-hermes send <message> [--telegram] [--discord]` while daemon is running.",
        );
      }
      process.exit(preflightExitCode(pre.status));
    }

    await initConfig();
    await loadSettings();
    await ensureProjectClaudeMd();
    const result = await runUserMessage("prompt", payload);
    console.log(result.stdout);
    if (result.exitCode !== 0) process.exit(result.exitCode);
    return;
  }

  // Daemon boot path: PID check runs first (inside checkStartupPreconditions);
  // if `--replace-existing` is set and a daemon is live, we take over the
  // slot after terminating the incumbent, then re-run the preflight so the
  // migration step can proceed.
  let pre = await checkStartupPreconditions();
  if (pre.status === "daemon-running" && replaceExistingFlag && pre.pid) {
    const existingPid = pre.pid;
    console.log(`Replacing existing daemon (PID ${existingPid})...`);
    try {
      process.kill(existingPid, "SIGTERM");
    } catch {
      // ignore if process is already dead
    }

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      try {
        process.kill(existingPid, 0);
        await Bun.sleep(100);
      } catch {
        break;
      }
    }

    await cleanupPidFile();
    pre = await checkStartupPreconditions();
  }
  if (pre.status !== "ok") {
    console.error(`\x1b[31mAborted: ${pre.message}\x1b[0m`);
    if (pre.status === "daemon-running") {
      console.error(`Use --stop first, or kill PID ${pre.pid} manually.`);
    }
    process.exit(preflightExitCode(pre.status));
  }

  await initConfig();
  const settings = await loadSettings();
  await ensureProjectClaudeMd();

  // First-run onboarding: show banner + preflight + guide, and seed example
  // heartbeat/job files so the user has something to look at. Preflight is
  // advisory — failures log a warning but do not block startup (the daemon is
  // still usable with a missing node or outside a git repo).
  const isFirstRun = detectFirstRun(settings);
  const preflight = await runPreflightChecks().catch(() => null);
  if (isFirstRun) {
    console.log(renderWelcomeBanner());
    console.log("");
    if (preflight) {
      console.log(renderFirstRunGuide({ settings, preflight }));
      console.log("");
    }
    try {
      const seeded = await seedExampleArtifacts();
      if (seeded.createdHeartbeatPrompt || seeded.createdExampleJob) {
        console.log("Seeded example files:");
        if (seeded.createdHeartbeatPrompt)
          console.log("  - .claude/hermes/prompts/heartbeat.md");
        if (seeded.createdExampleJob) console.log("  - .claude/hermes/jobs/example.md");
        console.log("");
      }
    } catch (err) {
      console.warn(
        `Could not seed example files: ${err instanceof Error ? err.message : err}`,
      );
    }
  } else if (preflight && preflight.problems.length > 0) {
    console.warn("Preflight warnings:");
    for (const p of preflight.problems) console.warn(`  - ${p}`);
  }

  const jobs = await loadJobs();

  // One-shot skill-bridge sync on startup so any `active` Voyager skills are
  // mirrored into `.claude/skills/hermes_*` before the daemon enters the hot
  // loop. `syncActiveSkills` is no-throw by contract; the try/catch is
  // belt-and-suspenders.
  try {
    const db = await getSharedDb();
    const result = await syncActiveSkills(db, process.cwd());
    if (result.mirrored.length || result.removed.length || result.errors.length) {
      console.log(
        `[${ts()}] skill-bridge: mirrored=${result.mirrored.length} removed=${result.removed.length} errors=${result.errors.length}`,
      );
    }
  } catch (err) {
    console.error(`[${ts()}] skill-bridge error: ${String(err)}`);
  }

  await setupStatusline();
  await writePidFile();
  // Append to the cross-project registry so `hermes --stop-all` can find us
  // by pid + cwd instead of trying to reverse Claude's project-slug encoding.
  // Best-effort — a registry write failure must not block daemon startup.
  await registerDaemon({ pid: process.pid, cwd: process.cwd() }).catch((err) => {
    console.warn(`[${ts()}] Failed to register daemon: ${err instanceof Error ? err.message : err}`);
  });
  let discordStopGateway: (() => void) | null = null;
  // Path of the token-scoped global gateway lock this daemon owns (#79), or null
  // when we never claimed it (Discord disabled, or the claim was refused because
  // a live foreign daemon already served the token). Released on shutdown.
  let discordGatewayLockPath: string | null = null;
  // Same token-scoped global lock (#79) for the Telegram inbound gateway — two
  // daemons long-polling getUpdates on one bot token collide (409 / stolen
  // updates). Released on shutdown.
  let telegramGatewayLockPath: string | null = null;
  // legacyBots (TEMPORARY): one lock per legacy bot token, same #79 hazard —
  // a second same-machine daemon must not double-poll a legacy token either.
  // Released on shutdown alongside the main Telegram lock.
  const legacyTelegramGatewayLockPaths: string[] = [];
  // Same #79 hazard on Mattermost: a websocket does not 409 like getUpdates, so
  // two daemons on one PAT would BOTH receive every post and BOTH answer it.
  // The token-scoped lock is the only thing stopping a double-serve.
  let mattermostGatewayLockPath: string | null = null;
  // Phase-1 broker handle + supervisor shutdown. Null unless
  // discord.useBrokerSessions is true (default off = metered path only).
  let brokerIpc: BrokerIpc | null = null;
  let brokerShutdown: (() => Promise<void>) | null = null;

  async function shutdown() {
    if (discordStopGateway) discordStopGateway();
    // Release the token-scoped gateway lock so a clean restart can reclaim it
    // (release only unlinks when the file still holds OUR pid — safe no-op if we
    // never claimed or a successor already took over).
    if (discordGatewayLockPath) releaseGatewayLock({ path: discordGatewayLockPath, selfPid: process.pid });
    if (telegramGatewayLockPath) releaseGatewayLock({ path: telegramGatewayLockPath, selfPid: process.pid });
    for (const p of legacyTelegramGatewayLockPaths) releaseGatewayLock({ path: p, selfPid: process.pid });
    if (mattermostGatewayLockPath) releaseGatewayLock({ path: mattermostGatewayLockPath, selfPid: process.pid });
    if (brokerShutdown) await brokerShutdown().catch(() => {});
    await teardownStatusline();
    await unregisterDaemon(process.pid).catch(() => {});
    await cleanupPidFile();
    process.exit(0);
  }
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  console.log("Claude Hermes daemon started");
  console.log(`  PID: ${process.pid}`);
  console.log(`  Security: ${settings.security.level}`);
  if (settings.security.allowedTools.length > 0) {
    console.log(`    + allowed: ${settings.security.allowedTools.join(", ")}`);
  }
  if (settings.security.disallowedTools.length > 0) {
    console.log(`    - blocked: ${settings.security.disallowedTools.join(", ")}`);
  }
  console.log(
    `  Heartbeat: ${settings.heartbeat.enabled ? `every ${settings.heartbeat.interval}m` : "disabled"}`,
  );
  if (debugFlag) console.log("  Debug: enabled");
  console.log(`  Jobs loaded: ${jobs.length}`);
  jobs.forEach((j) => console.log(`    - ${j.name} [${j.schedule}]`));

  // --- Mutable state ---
  let currentSettings: Settings = settings;
  let currentJobs: Job[] = jobs;
  // Dedup gate shared by both forwarders. Streak state lives for the life of the
  // daemon; a cooldown change in settings.json rebuilds it (below), which also
  // clears the streaks so the next failure alerts immediately under the new window.
  let forwardCooldownMs = currentSettings.forwarding?.errorCooldownMs ?? 30 * 60_000;
  let forwardGate: ForwardGate = createForwardGate(forwardCooldownMs);
  let nextHeartbeatAt = 0;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  const daemonStartedAt = Date.now();

  // Restart-storm brake shared by BOTH self-exit watchdogs (REST + fleet-IPC). Each
  // records its exit to disk (persists across the respawn); past the cap in the window
  // the next watchdog trigger alerts the operator and stays up instead of looping. See
  // docs/superpowers/plans/2026-06-22-watchdog-misjudgment-review.md.
  const restartGuard = createRestartGuard({ path: restartGuardFile() });
  // A fresh process means the previous degraded episode is over (launchd
  // respawned us, or the operator restarted). Drop a stale sentinel so its
  // presence always means "degraded RIGHT NOW", never "was degraded once".
  clearDegradedSentinel();

  // --- Telegram ---
  // Outbound-only handle for the metered/forward path (heartbeat + job result
  // forwards). INBOUND is broker-only now: Task 5 removed the legacy metered
  // `startPolling` loop, so the getUpdates gateway is started from inside
  // startBroker() (where brokerIpc.sendInbound + the inbox db are in scope),
  // gated on settings.telegram.useBrokerSessions. initTelegram therefore only
  // wires the direct `sendTelegramMessage` sender — it must NOT reference the
  // removed startPolling (that was the Task-5 reviewer's daemon-breaking bug).
  let telegramSend: ((chatId: number, text: string) => Promise<void>) | null = null;
  let telegramToken = "";

  async function initTelegram(token: string) {
    if (token && token !== telegramToken) {
      const { sendTelegramMessage } = await import("./telegram");
      telegramSend = (chatId, text) => sendTelegramMessage(token, chatId, text);
      telegramToken = token;
      console.log(`[${ts()}] Telegram: enabled`);
    } else if (!token && telegramToken) {
      telegramSend = null;
      telegramToken = "";
      console.log(`[${ts()}] Telegram: disabled`);
    }
  }

  await initTelegram(currentSettings.telegram.token);
  if (!telegramToken) console.log("  Telegram: not configured");

  // --- Degraded-state escalation (transport-independent) ---
  // A watchdog that decides to stay up DEGRADED must reach the operator over a
  // channel the failure itself cannot silence. Before 2026-08-30 both suppressed
  // branches alerted via Discord REST — the very pool that was wedged — inside a
  // `.catch(() => {})`, so the alert vanished without a trace and the daemon sat
  // mute for ~7 h until a third party complained. emitDegradedAlert always writes
  // a sentinel file first (no network), then tries Telegram (a different host)
  // before Discord, and logs every outcome instead of swallowing it.
  function alertDegraded(reason: string, text: string): void {
    const tgSend = telegramSend;
    const tgUser = currentSettings.telegram.allowedUserIds[0];
    const dcToken = currentSettings.discord.token;
    const dcUser = currentSettings.discord.allowedUserIds[0];
    void emitDegradedAlert({
      reason,
      text,
      log: (line) => console.error(`[${ts()}] ${line}`),
      channels: {
        telegram: tgSend && tgUser ? (t: string) => tgSend(tgUser, t) : null,
        discord:
          dcToken && dcUser
            ? async (t: string) => {
                const { sendMessageToUser } = await import("./discord");
                await sendMessageToUser(dcToken, dcUser, t);
              }
            : null,
      },
    });
  }

  // Persistent getUpdates failures degrade Telegram only. Do not restart this
  // process: a daemon restart makes broker reconciliation kill healthy lanes.
  if (telegramToken) {
    const { configureTelegramWatchdog, rearmTelegramWatchdog } = await import("./telegram");
    configureTelegramWatchdog({
      // The suppressed branch below stays up degraded and leaves a sentinel. The
      // boot clear only covers a daemon that actually died, so recovery in place
      // needs its own edge: mini sat on a stale telegram-watchdog sentinel for
      // ~6 h on 2026-08-31 while the gateway had long since resumed polling.
      onRecovered: () => {
        if (clearDegradedSentinelIfReason("telegram-watchdog")) {
          console.log(`[${ts()}] [degraded] telegram-watchdog sentinel cleared: gateway polling again`);
        }
      },
      onPersistentFailure: (n) => {
        handleTelegramPersistentFailure({
          consecutive: n,
          alertDegraded,
          rearm: rearmTelegramWatchdog,
        });
      },
    });
  }

  // --- Discord ---
  let discordSendToChannel: ((channelId: string, text: string) => Promise<void>) | null = null;
  let discordSendToUser: ((userId: string, text: string) => Promise<void>) | null = null;
  let discordPostButtons: (
    (channelId: string, sessionKey: string, text: string, options: Array<{ label: string; keys: string; enter: boolean }>, armedAt: number) => Promise<void>
  ) | null = null;
  let discordToken = "";

  async function initDiscord(token: string) {
    if (token && token !== discordToken) {
      const { startGateway, sendMessage, sendMessageToUser, postSelectorButtons, stopGateway } = await import("./discord");
      // #79 token-scoped GLOBAL single-flight. The broker's socket-probe
      // single-flight (ipc.ts) is CWD-scoped (socket path + daemon registry are
      // keyed by cwd), so it can't stop a SECOND daemon in a DIFFERENT cwd (the
      // dev repo vs the deployed `~/Projects/claudehermes`) from opening a
      // Discord gateway with the SAME bot token → duplicate replies + gateway
      // session fights + stale-registry mute (the live "two-daemon wedge").
      // Claim a lock keyed by the token hash in a cwd-independent location; if a
      // live foreign daemon already holds it, refuse to start THIS gateway and
      // stay up degraded (still runs jobs etc.) rather than double-serve.
      const lockPath = gatewayLockFile(token);
      const claim = claimGatewayLock({ path: lockPath, selfPid: process.pid });
      if (!claim.ok) {
        console.error(
          `[${ts()}] [FATAL-SUPPRESSED] Discord gateway already served by live daemon pid ${claim.heldBy} (token lock ${lockPath}) — NOT starting a second gateway (would double-serve). Staying up without Discord.`,
        );
        const op = currentSettings.discord.allowedUserIds[0];
        if (op) {
          void sendMessageToUser(
            token,
            op,
            `🛑 Hermes refused to start the Discord gateway: another live daemon (pid ${claim.heldBy}) already holds it for this bot token. This daemon is up but NOT serving Discord (avoids duplicate replies). Stop the other daemon if this one should serve.`,
          ).catch(() => {});
        }
        return;
      }
      // Re-init for a NEW token: drop the OLD token's lock now that the new one
      // is secured (release is a no-op unless the file still holds our pid).
      if (discordGatewayLockPath && discordGatewayLockPath !== lockPath) {
        releaseGatewayLock({ path: discordGatewayLockPath, selfPid: process.pid });
      }
      discordGatewayLockPath = lockPath;
      // Self-recovery for a wedged Discord REST connection pool (the proven
      // 2026-06-10 outage): once discordApi has thrown connect/timeout errors on
      // ~12 consecutive calls with no successful response in between, the pool is
      // poisoned and no retry clears it — only a fresh process does. Exit so
      // launchd's KeepAlive respawns a clean daemon; boot reconcile re-joins
      // threads + re-verifies DMs. Guarded against a brief blip by the
      // reset-on-any-response counter.
      const { configureRestWatchdog, rearmRestWatchdog } = await import("./discord-api");
      configureRestWatchdog({
        onPersistentFailure: (n) => {
          if (!restartGuard.requestSelfExit()) {
            console.error(
              `[${ts()}] [FATAL-SUPPRESSED] Discord REST wedged (${n} consecutive failures) but the restart-storm brake tripped — NOT exiting; staying up degraded. Manual intervention needed.`,
            );
            // NOT over Discord REST — that is the wedged subsystem. Sentinel file
            // first (no network), then Telegram, then Discord as a long shot.
            alertDegraded(
              "rest-watchdog",
              `🛑 Hermes restart-storm brake tripped (REST watchdog): Discord REST has been wedged for ${n} consecutive calls and the daemon has self-restarted too many times recently, so it stopped auto-restarting and is staying up degraded. Please check.`,
            );
            // The brake's rolling window (10 min) decays on its own, but the watchdog
            // latch does not — re-arm just past the window so a STILL-wedged daemon
            // gets another clean self-exit instead of staying degraded forever.
            setTimeout(() => rearmRestWatchdog(), 11 * 60_000).unref();
            return;
          }
          console.error(
            `[${ts()}] [FATAL] Discord REST wedged: ${n} consecutive connect/timeout failures with no response — exiting so launchd respawns a clean daemon.`,
          );
          // Give the log a tick to flush, then exit non-zero (launchd KeepAlive respawns).
          setTimeout(() => process.exit(1), 250);
        },
      });
      if (discordToken) stopGateway();
      startGateway(debugFlag);
      discordStopGateway = stopGateway;
      discordSendToChannel = async (channelId, text) => { await sendMessage(token, channelId, text); };
      discordSendToUser = (userId, text) => sendMessageToUser(token, userId, text);
      discordPostButtons = (channelId, sessionKey, text, options, armedAt) =>
        postSelectorButtons(token, channelId, text, sessionKey, options, armedAt);
      discordToken = token;
      console.log(`[${ts()}] Discord: enabled`);
    } else if (!token && discordToken) {
      if (discordStopGateway) discordStopGateway();
      discordStopGateway = null;
      discordSendToChannel = null;
      discordSendToUser = null;
      discordPostButtons = null;
      discordToken = "";
      // Give up the token-scoped gateway lock so another daemon may serve it.
      if (discordGatewayLockPath) {
        releaseGatewayLock({ path: discordGatewayLockPath, selfPid: process.pid });
        discordGatewayLockPath = null;
      }
      console.log(`[${ts()}] Discord: disabled`);
    }
  }

  await initDiscord(currentSettings.discord.token);
  if (!discordToken) console.log("  Discord: not configured");

  // --- Phase-1 broker (subscription-billed `claude --channels` sessions) ---
  // Only spun up when discord.useBrokerSessions is true (default off). Bring-up
  // order breaks the runner<->broker cycle: openInbox -> createSessionSupervisor
  // -> startBrokerIpc({..., onReply: brokerReply}) -> setBrokerIpc(ipc). The
  // runner reaches the broker via getBrokerIpc() only. Egress reuses Hermes's
  // own sendMessage (via brokerReply) — the broker never re-implements it.
  async function startBroker(): Promise<void> {
    if (brokerIpc) return; // idempotent (hot-reload may re-enter)
    const {
      openInbox,
      inboxDbFile,
      closeInbox,
      pruneAnsweredRows,
      backlogSessions,
      saveWorkflowWatch,
      deleteWorkflowWatch,
      loadWorkflowWatches,
      unansweredSince,
      quarantineOwed,
      latestChatFor,
      getRow,
    } = await import("../broker/inbox");
    const { createSessionSupervisor, installChannelShim, transcriptPathFor, sessionUuidFor } = await import("../broker/sessions");
    const { createTaskStopRuntime } = await import("../broker/task-stop-runtime");
    const { makeCanaryProbe } = await import("../broker/canary-probe");
    const { watchTranscriptActivity, parsePaneStatus } = await import("../broker/transcript-activity");
    const { startBrokerIpc, brokerSockPath } = await import("../broker/ipc");
    const { countEnabledSchedules, fireDueSchedules } = await import("../broker/schedules");
    const { fireDueDeadlines } = await import("../broker/subscriptions");
    const {
      brokerReply,
      brokerCreateThread,
      brokerSendTyping,
      brokerProgress,
      brokerStatusTransport,
      setBrokerProgressRedirect,
      clearBrokerStatus,
      clearChatRedirect,
      clearAllBrokerStatus,
      getKnownThreadInfo,
      sendMessageToUser,
      setBrokerSupervisor,
      pruneOldAttachments,
      makeStatusPoster,
      discordStatusTransport,
    } = await import("./discord");
    // Telegram egress (Task 4) + inbound gateway (Task 5). The source router
    // below picks the Telegram path when latestChatSource() says "telegram";
    // the gateway is started further down (behind the telegram broker flag).
    const {
      brokerTelegramReply,
      brokerTelegramProgress,
      brokerTelegramSendTyping,
      clearTelegramStatus,
      telegramFeedTransport,
    } = await import("./telegram-egress");
    // Mattermost egress (2026/09). Same source-router shape as Telegram: every
    // branch below is a three-way match, never "not telegram ⇒ discord" — that
    // shortcut would POST a 26-char Mattermost channel id at discord.com.
    const {
      brokerMattermostReply,
      brokerMattermostProgress,
      brokerMattermostSendTyping,
      clearMattermostStatus,
      mattermostFeedTransport,
    } = await import("./mattermost-egress");
    const {
      startTelegramGateway,
      buildLegacyGatewayConfigs,
      buildTelegramDaemonReply,
      pruneOldTelegramAttachments,
    } = await import("./telegram");

    // "typing…" indicator per chat while a lane works a (possibly multi-minute,
    // high-effort) turn. Started on inbound delivery, refreshed every 8s (Discord
    // typing auto-expires ~10s; TG typing ~5s), stopped on the turn-final reply or
    // a safety deadline so a turn that never finals can't pin the indicator forever.
    // SOURCE-AWARE: a Telegram inbound must NOT fire Discord typing POSTs at a
    // Telegram chat id (wrong API). startTyping resolves the per-chat send fn from
    // the inbound's source; the 8s refresh reuses it. stopTyping is platform-agnostic
    // (just clears the timer map entry) so it can run on the final reply for BOTH.
    const typingTimers = new Map<string, ReturnType<typeof setInterval>>();
    const typingDeadline = new Map<string, number>();
    const TYPING_MAX_MS = 5 * 60_000;

    // Live Workflow-status relays, keyed by chatId. A lane calls `workflow_watch`
    // right after launching a multi-agent Workflow; the broker tails its journal
    // and edits the chat's status line with "N/M agents done". One relay per chat
    // — a new watch supersedes the old one (stops it first) so a second workflow
    // in the same channel doesn't fight over the status message. All stopped on
    // broker shutdown. postProgress is source-aware (Telegram-origin workflows edit
    // their TG status line; Discord keeps brokerProgress) — see armWorkflowWatch.
    const workflowWatchers = new Map<string, WorkflowWatcher>();
    function startTyping(chatId: string, source: MessageSource = "discord", sessionKey?: string): void {
      // Pick the platform typing-send ONCE from the inbound's source; the Discord
      // path stays exactly `brokerSendTyping(chatId)` as before. The Telegram
      // path threads the lane's sessionKey through so a legacyBots lane's
      // typing rides its own bot's token (the main bot isn't in a legacy team
      // group — its chat action would 400 and the indicator silently vanish).
      const target = egressTarget(source);
      const sendTypingFor =
        target === "telegram"
          ? (id: string) => brokerTelegramSendTyping(id, sessionKey)
          : target === "mattermost"
            ? (id: string) => brokerMattermostSendTyping(id, sessionKey)
            : brokerSendTyping;
      typingDeadline.set(chatId, Date.now() + TYPING_MAX_MS);
      void sendTypingFor(chatId);
      if (typingTimers.has(chatId)) return;
      const t = setInterval(() => {
        if (Date.now() > (typingDeadline.get(chatId) ?? 0)) {
          stopTyping(chatId);
          return;
        }
        void sendTypingFor(chatId);
      }, 8000);
      t.unref?.();
      typingTimers.set(chatId, t);
    }
    function stopTyping(chatId: string): void {
      const t = typingTimers.get(chatId);
      if (t) clearInterval(t);
      typingTimers.delete(chatId);
      typingDeadline.delete(chatId);
    }

    // Masquerade-install our channel shim into the allowlisted discord plugin so
    // lanes can launch via `--channels plugin:discord@claude-plugins-official`
    // with NO interactive dev-channels confirmation prompt. Idempotent; re-runs
    // each bring-up so the masqueraded copy tracks the repo shim.
    const installed = installChannelShim();
    console.log(
      `[${ts()}] [broker] channel shim ${installed ? `installed → ${installed}` : "NOT installed (discord plugin not cached — lanes will fail)"}`,
    );

    const inboxDb = openInbox(inboxDbFile());
    const taskStop = createTaskStopRuntime(
      inboxDb,
      join(process.env.HOME ?? homedir(), ".claude", "hermes-task-stop", "profile.json"),
      (task) => {
        const entry = supervisor.get(task.sessionKey);
        return transcriptPathFor(task.cwd, entry?.freshSessionId ?? sessionUuidFor(task.sessionKey));
      },
    );
    taskStop.controller.recover();
    // Retention sweep (#13): the inbox is append-only and downloaded attachments
    // accumulate forever on a long-lived daemon. Every 6h, drop answered inbox
    // rows + downloaded attachments older than 14 days. Unref'd so it never holds
    // the process open; runs once shortly after boot too.
    const RETENTION_MS = 14 * 24 * 60 * 60_000;
    const runRetentionSweep = () => {
      try {
        const rows = pruneAnsweredRows(inboxDb, Date.now() - RETENTION_MS);
        if (rows > 0) console.log(`[${ts()}] [broker] retention: pruned ${rows} answered inbox row(s)`);
      } catch (e) {
        console.error(`[${ts()}] [broker] inbox prune failed: ${String(e)}`);
      }
      void pruneOldAttachments(RETENTION_MS)
        .then((n) => {
          if (n > 0) console.log(`[${ts()}] [broker] retention: pruned ${n} old attachment(s)`);
        })
        .catch((e) => console.error(`[${ts()}] [broker] attachment prune failed: ${String(e)}`));
      // Telegram ingress writes to its own inbox dir, so it needs its own sweep —
      // otherwise every photo/document ever sent stays on disk forever.
      void pruneOldTelegramAttachments(RETENTION_MS)
        .then((n) => {
          if (n > 0)
            console.log(`[${ts()}] [broker] retention: pruned ${n} old Telegram attachment(s)`);
        })
        .catch((e) =>
          console.error(`[${ts()}] [broker] Telegram attachment prune failed: ${String(e)}`),
        );
    };
    const retentionTimer = setInterval(runRetentionSweep, 6 * 60 * 60_000);
    retentionTimer.unref?.();
    setTimeout(runRetentionSweep, 60_000).unref?.(); // first pass ~1min after boot
    const sockPath = brokerSockPath();
    // Status poster: one edit-in-place Discord message per active channel,
    // debounced 2.5s, deleted when the real reply lands (onStatus + clearFor).
    // Uses the same REST primitives as brokerProgress (POST/PATCH/DELETE via the
    // discordStatusTransport helper) so no new Discord surface is introduced.
    const statusTransport = discordStatusTransport(currentSettings.discord.token ?? "");
    const tgFeedTx = telegramFeedTransport(currentSettings.telegram.token ?? "");
    // No fallback arg: the Mattermost transport resolves baseUrl+token live per
    // call from settings, so a rotated PAT can't strand the feed (#81).
    const mmFeedTx = mattermostFeedTransport();
    const statusPoster = makeStatusPoster({
      now: () => Date.now(),
      debounceMs: 2500,
      post: (chatId, text) => statusTransport.postMessage(chatId, text).then((r) => r.id),
      edit: (chatId, msgId, text) => statusTransport.patchMessage(chatId, msgId, text),
      del: (chatId, msgId) => statusTransport.deleteMessage(chatId, msgId),
    });
    // Discord 共用已持久化嘅 status id，避免 crash 後留低進度訊息。
    const feedTx = {
      discord: brokerStatusTransport(),
      telegram: { post: tgFeedTx.post, edit: tgFeedTx.edit, del: tgFeedTx.del },
      mattermost: { post: mmFeedTx.post, edit: mmFeedTx.edit, del: mmFeedTx.del },
    };
    const feedFor = (source: MessageSource) => {
      const t = egressTarget(source);
      return t === "telegram" ? feedTx.telegram : t === "mattermost" ? feedTx.mattermost : feedTx.discord;
    };
    const feed = createActivityFeed(feedFor);
    const { status: feedStatus, clear: feedClear } = feed;
    const progressRouting = createProgressRouting(feed, brokerProgress);
    setBrokerProgressRedirect((from, to) => {
      void progressRouting.redirect(from, to).catch(() => {});
    });
    const automaticProgress = createAutomaticProgress({
      supervisor: {
        get: (sessionKey) => supervisor.get(sessionKey),
        capturePane: (sessionKey) => supervisor.capturePane(sessionKey),
      },
      post: (chatId, text) => feedStatus(progressRouting.target(chatId), text, "discord", "automatic"),
      clear: (chatId) => feedClear(progressRouting.target(chatId), "automatic"),
    });
    const streamWatchers = new Map<string, ActivityWatcher>();
    // #81: read the stream settings LIVE from currentSettings (which reloadSettings
    // keeps updated) so a settings change hot-reloads without a daemon restart —
    // the old `new Set([...])` was snapshotted once at bring-up and went stale.
    // On by default; <platform>.streamOptOut switches a chat off.
    // A THREAD's chatId is the thread id, which can never be pre-listed in
    // settings because it does not exist until the thread is created. Without a
    // parent fallback the feed is armed for top-level channels ONLY, so every
    // thread went dark for its whole turn — including the "Compacting
    // conversation…" status parsePaneStatus already knows how to read.
    const streamKeyFor = (chatId: string, target: "discord" | "telegram" | "mattermost"): boolean =>
      streamEnabledFor(currentSettings, chatId, getKnownThreadInfo(chatId)?.parentId, target);
    function disarmFeed(chatId: string): void {
      automaticProgress.disarm(chatId);
      streamWatchers.get(chatId)?.stop();
      streamWatchers.delete(chatId);
      void progressRouting.clear(chatId).catch(() => {});
    }
    function armFeed(sessionKey: string, chatId: string): void {
      const source = latestChatSource(inboxDb, sessionKey, chatId);
      if (!streamKeyFor(chatId, egressTarget(source))) return;
      if (!supervisor.get(sessionKey)) return;
      if (egressTarget(source) === "discord") {
        automaticProgress.arm(sessionKey, chatId);
        return;
      }
      if (supervisor.get(sessionKey)?.launchRuntime === "acp") return;
      streamWatchers.set(chatId, watchTranscriptActivity({
        readActivity: () => {
          const pane = supervisor.capturePane(sessionKey);
          return pane ? parsePaneStatus(pane) : null;
        },
        postActivity: (t) => void feedStatus(progressRouting.target(chatId), t, source),
        // Telegram editMessageText is flood-limited tighter than Discord → poll
        // slower. Mattermost's PUT /posts is self-hosted but every edit
        // broadcasts to every websocket client in the channel, so keep it slow too.
        pollMs: egressTarget(source) === "discord" ? 3000 : 5000,
      }));
    }
    // 2026-08-23 (#browser-pool): Claude Code asks "Is this a project you
    // trust?" the first time it opens a cwd, and a no-TTY lane has nobody to
    // answer it — the lane freezes at the menu and the connect-timeout
    // watchdogs respawn straight back into the same dialog. Bypass-permissions
    // does NOT cover it (verified). Mapping a cwd into channelDirectories /
    // groupDirectories IS the operator's trust decision for that directory, so
    // record it where Claude Code looks, BEFORE the first lane can spawn. Only
    // mapped cwds plus the daemon cwd unmapped lanes fall back to — never a
    // blanket open. Bounded + best-effort (it declines
    // the lock and does nothing rather than clobber a concurrent writer), so it
    // can never take down boot.
    try {
      const { seedTrustedProjects } = await import("../broker/trust-seed");
      const res = await seedTrustedProjects(
        [
          // The daemon's own cwd is where every UNMAPPED lane runs (DMs, a
          // reply to this bot in a channel this machine does not map). It is
          // just as operator-chosen as a mapped cwd, and leaving it out wedged
          // mini on 2026/10/02: reply to the patrol alert in Air's infra
          // thread → lane in runtime/ → trust dialog → breaker OPEN.
          process.cwd(),
          ...Object.values(currentSettings.discord.channelDirectories ?? {}),
          ...Object.values(currentSettings.telegram.groupDirectories ?? {}),
        ],
        { log: (m) => console.log(`[${ts()}] ${m}`) },
      );
      if (res.reason) console.log(`[${ts()}] trust-seed: no-op (${res.reason})`);
    } catch (err) {
      console.error(`[${ts()}] trust-seed failed (non-fatal): ${String(err)}`);
    }

    const supervisor = createSessionSupervisor({
      sockPath,
      // Run lanes at the daemon's configured model/effort (e.g. opus / max). Without
      // these the lane silently ran claude's DEFAULT model+effort while the metered
      // path got opus/max — broker lanes were quietly weaker.
      model: currentSettings.model,
      effort: currentSettings.effort,
      fallbackChain: currentSettings.fallback?.chain,
      modelMapping: () => getSettings().modelMapping,
      // cliproxy flip (2026-07-20): route lanes through the Anthropic-compatible
      // proxy when settings.laneApi is present (token keychain-read at spawn).
      // Spawn-time config — flipping needs a daemon restart, like model/effort.
      laneApi: currentSettings.laneApi,
      laneProviders: () => getSettings().laneProviders,
      acpSettings: () => getSettings().acp,
      // Context-floor item 1: cwd -> "spawn this lane with --strict-mcp-config".
      // Opt-in one cwd at a time; default {} leaves every lane exactly as it is.
      strictMcpConfig: currentSettings.strictMcpConfig,
      // Per-cwd /model + /effort overrides (lane-overrides.json). Read on every
      // spawn rather than snapshotted at boot, so the recycle that /model fires
      // is enough to apply the change — no daemon restart.
      laneOverrides: (cwd) => readLaneOverride(cwd),
      // Reap a lane after N min idle (config: discord.idleReapMinutes; 0 = off).
      // Safe to enable since #1: egress (reply/progress) bumps the activity clock
      // so a long-running turn isn't killed, only live lanes are reaped (breaker
      // bookkeeping survives), and the reap serializes through the lane queue.
      // Default 4h — a reaped lane cold-starts (slow resume) on its next message,
      // so enabling is a RAM-vs-latency tradeoff the operator picks.
      idleReapMs: (currentSettings.discord.idleReapMinutes ?? 240) * 60_000,
      // Memory guard: SIGKILL + DM for any command tree a claude spawned that
      // grows past 2 GB (2026-09-24: orphaned greps swapped the mini into
      // wedging every lane). macOS only — it reads memory through top's flags.
      memGuardBytes: process.platform === "darwin" ? 2 * 1024 ** 3 : 0,
      // Wait this long for a fresh lane's hello before recycling it as a failed
      // boot (config: discord.connectTimeoutSeconds, default 120). Large-session
      // resumes under load need well over the old 30s.
      connectTimeoutMs: (currentSettings.discord.connectTimeoutSeconds ?? 120) * 1000,
      // Turn "a row is stuck unanswerable" into a cause. Reads the MCP client's
      // own log to decide whether the model ever saw the frame; runs only on the
      // give-up alert, so the directory scan is once per stuck row.
      deliveryVerdict: (cwd: string) => {
        try {
          reconcileObserved(inboxDb, cwd);
          const dropped = droppedFrames(inboxDb, cwd);
          if (dropped.length > 0) {
            const seqs = dropped.slice(0, 5).map((r) => r.seq).join(", ");
            return `${dropped.length} frame(s) never reached the model (seq ${seqs}); the transport dropped them, a respawn re-delivers`;
          }
          return "the model DID receive the frame and stayed silent — a recycle will not fix this";
        } catch {
          return null; // no evidence on this machine; say nothing rather than guess
        }
      },
      onAlert: (sessionKey, msg) => {
        console.error(`[${ts()}] [broker] ALERT ${sessionKey}: ${msg}`);
        // Best-effort operator DM so a breaker-open lane is visible off-box.
        // Falls back to the Telegram operator when Discord isn't wired (#72:
        // a TG-only deployment previously got NO alerts at all).
        const token = currentSettings.discord.token;
        const operator = currentSettings.discord.allowedUserIds[0];
        if (token && operator) {
          void sendMessageToUser(token, operator, `⚠️ Hermes broker lane ${sessionKey}: ${msg}`).catch(
            () => {},
          );
        } else if (telegramSend && currentSettings.telegram.allowedUserIds[0]) {
          void telegramSend(
            currentSettings.telegram.allowedUserIds[0],
            `⚠️ Hermes broker lane ${sessionKey}: ${msg}`,
          ).catch(() => {});
        }
      },
      // Fleet-IPC watchdog: the whole fleet went silent (sleep/wake or a dead IPC
      // server) and per-lane recycle can't recover it — exit so launchd respawns a
      // clean daemon, whose boot reconcile re-joins threads + drains the inbox
      // backlog. Mirrors the REST watchdog's self-recovery.
      onFleetSilence: () => {
        if (!restartGuard.requestSelfExit()) {
          console.error(
            `[${ts()}] [FATAL-SUPPRESSED] broker fleet-wide silence but the restart-storm brake tripped — NOT exiting; staying up degraded. Manual intervention needed.`,
          );
          // NOT over Discord REST — a fleet-wide silence usually means the whole
          // box is sick, so the alert must not ride the subsystem under suspicion.
          alertDegraded(
            "fleet-ipc-watchdog",
            `🛑 Hermes restart-storm brake tripped (fleet-IPC watchdog): no lane has ponged in minutes and the daemon has self-restarted too many times recently, so it stopped auto-restarting and is staying up degraded. Please check.`,
          );
          return;
        }
        console.error(
          `[${ts()}] [FATAL] broker fleet-wide silence: no lane has ponged in minutes — exiting so launchd respawns a clean daemon.`,
        );
        setTimeout(() => process.exit(1), 250);
      },
      // Reply-SLA: resolve the oldest open inbox row for a session so the supervisor
      // can detect a lane that is live but has gone silent (Task 8 wiring).
      oldestUnansweredAt: (sk) => unansweredSince(inboxDb, sk)?.createdAt ?? null,
      owedSeq: (sk) => unansweredSince(inboxDb, sk)?.seq,
      taskRecoveryContext: (sk, seq) => taskStop.controller.recoveryContext(sk, seq),
      // Reply-egress nudge: the owed row's chat_id, named in the nudge text so a
      // compacted lane still knows where to send the recovered answer.
      owedChatId: (sk) => unansweredSince(inboxDb, sk)?.chatId ?? null,
      // Usage-policy guard (2026-09-28): close the refused rows before the reset
      // so the fresh session has nothing poisoned to replay — and blank their
      // message_log copies (same call) and recall copies (here), the two places
      // a fresh session reads its history back from. Recall is best-effort.
      quarantineOwed: (sk) => {
        const rows = quarantineOwed(inboxDb, sk);
        void redactMirrored(rows, QUARANTINED_TEXT);
        return rows.length;
      },
      // Unknown-error recovery ladder (2026-09-28): one benign request on the
      // lane's own transport decides "the row" (quarantine) vs "upstream" (hop /
      // hold). Only lanes on laneApi can be probed; without it the N-cap keeps
      // its old give-up behaviour. Spawn-time config, like laneApi itself.
      canaryProbe: currentSettings.laneApi ? makeCanaryProbe({ laneApi: currentSettings.laneApi }) : undefined,
      lastOutboundAt: (sk, chatId) => lastOutbound(inboxDb, sk, chatId)?.ts ?? null,
      // Idle context-relief cycle (spec 2026-08-05): distill → reset → viking.
      // Thresholds from settings (fail-safe defaults in config.ts); the OpenViking
      // 15-min sync picks up the distilled memory on its own — nothing extra here.
      contextRelief: currentSettings.contextRelief,
      // Inject the distill through the normal durable sendInbound path (UNIQUE
      // de-dup on the `relief:` id, ordered replay — the schedules precedent).
      // brokerIpc is late-bound (the supervisor is constructed before the ipc);
      // until it's up, injection returns null and the sweep retries. NO meta.raw
      // on purpose: the prompt-relay must never type a distill frame into a
      // wedged pane as if it were a human answer (#69).
      injectRelief: async (sk, laneCwd, content, dedupId) => {
        if (!brokerIpc) return null;
        const chatId = latestChatFor(inboxDb, sk);
        if (!chatId) return null; // no chat route (lane never had an inbound)
        const src = latestChatSource(inboxDb, sk, chatId);
        try {
          return await brokerIpc.sendInbound(sk, content, {
            chat_id: chatId,
            message_id: dedupId,
            user: "context-relief",
            user_id: "",
            ts: new Date().toISOString(),
            cwd: laneCwd,
            // Source-aware egress comes free via the normal injection path (the
            // lane's reply routes by latestChatSource, meta as durable fallback).
            source: src,
          });
        } catch (e) {
          console.error(`[${ts()}] [broker] context-relief inject failed for ${sk}: ${String(e)}`);
          return null;
        }
      },
      // Whether the injected distill row closed (the lane replied final on it).
      reliefRowAnswered: (seq) => getRow(inboxDb, seq)?.state === "answered",
      // Status egress: the supervisor's wedge/SLA notices are RARE ONE-SHOTS, so
      // they are sent as plain messages, source-routed by the chat's platform:
      //  - #85: the old statusPoster path swallowed them — its first call per chat
      //    only ARMS the 2.5s debounce, so a one-shot "⚠️ … reply to answer" or
      //    "🔄" never posted and the user was never told a prompt was armed.
      //  - #72: the old path was Discord-hardwired — a Telegram lane's notice
      //    404'd against discord.com and was swallowed.
      onStatus: (sk, text) => {
        const chatId = latestChatFor(inboxDb, sk);
        if (!chatId) return;
        const src = latestChatSource(inboxDb, sk, chatId);
        const t = egressTarget(src);
        if (t === "telegram") {
          if (telegramSend) void telegramSend(Number(chatId), text).catch(() => {});
        } else if (t === "mattermost") {
          void brokerMattermostReply(sk, chatId, text).catch(() => {});
        } else if (discordSendToChannel) {
          void discordSendToChannel(chatId, text).catch(() => {});
        }
      },
      // Post-final ⏳ working indicator (spec 2026-07-19): a lane that replied
      // final:true and kept working autonomously was invisible from the channel
      // (typing follows open inbounds → "係唔係做緊野?"). The supervisor detects
      // the burst; the FEED machinery surfaces it — one edit-in-place message
      // (post/edit/delete, source-aware, #67 guards), deleted on burst-end
      // (text=null) and by the existing disarmFeed calls when a new turn starts
      // or the final reply lands. Off-switch: <platform>.workingIndicator=false.
      onWorking: (sk, text, owner) => {
        const chatId = latestChatFor(inboxDb, sk);
        if (!chatId) return;
        if (text === null) {
          if (owner !== "working" || !automaticProgress.endWorking(chatId)) {
            void feedClear(progressRouting.target(chatId), owner).catch(() => {});
          }
          return;
        }
        const src = latestChatSource(inboxDb, sk, chatId);
        const wt = egressTarget(src);
        const enabled =
          wt === "telegram"
            ? currentSettings.telegram.workingIndicator !== false
            : wt === "mattermost"
              ? currentSettings.mattermost?.workingIndicator !== false
              : currentSettings.discord.workingIndicator !== false;
        if (!enabled) return;
        // A live activity feed (streamChannels) already shows richer status —
        // don't fight it for the same chat's feed message slot.
        if (automaticProgress.has(chatId) || streamWatchers.has(chatId)) return;
        if (wt === "discord" && owner === "working" && streamKeyFor(chatId, wt)) {
          automaticProgress.arm(sk, chatId, "working");
          return;
        }
        void feedStatus(progressRouting.target(chatId), text, src, owner);
      },
      // Prompt egress: post a structured selector as Discord buttons so the user
      // can click to answer instead of typing. #72: Telegram lanes (no buttons
      // wired) get the prompt as TEXT — the relay arms regardless of source, so
      // an unsurfaced prompt silently eats the user's next message. A failed
      // Discord button post falls back to the text form for the same reason.
      onPrompt: (sk, promptText, options, armedAt) => {
        const chatId = latestChatFor(inboxDb, sk);
        if (!chatId) return;
        const src = latestChatSource(inboxDb, sk, chatId);
        const textForm =
          `⚠️ ${promptText}\n` +
          options.map((o, i) => `${i + 1}. ${o.label}`).join("\n") +
          "\n— 答我會打返落去 / reply to answer";
        const pt = egressTarget(src);
        if (pt === "telegram") {
          if (telegramSend) void telegramSend(Number(chatId), textForm).catch(() => {});
        } else if (pt === "mattermost") {
          // No interactive buttons wired for Mattermost yet, so the text form is
          // the only surface — same reason the Telegram branch uses it (#72).
          void brokerMattermostReply(sk, chatId, textForm).catch(() => {});
        } else if (discordPostButtons) {
          void discordPostButtons(chatId, sk, promptText, options, armedAt).catch(() => {
            if (discordSendToChannel) void discordSendToChannel(chatId, textForm).catch(() => {});
          });
        } else if (discordSendToChannel) {
          void discordSendToChannel(chatId, textForm).catch(() => {});
        }
      },
    });

    // Arm (or re-arm) a workflow-completion watch for a chat. The watch row lives
    // in the broker DB (#55) so a daemon restart mid-workflow re-arms it on boot;
    // genuine completion injects the synthesis inbound and deletes the row.
    // `startedAt` is the ORIGINAL launch time — a boot re-arm passes the persisted
    // value so the load cutoff and the watcher's hard cap measure true age.
    function armWorkflowWatch(
      wfSessionKey: string,
      wfChatId: string,
      wfRunDir: string,
      wfLabel: string | undefined,
      laneCwdArg?: string,
      startedAt: number = Date.now(),
    ): void {
      // One relay per chat: supersede any prior watch for this channel.
      workflowWatchers.get(wfChatId)?.stop();
      // Capture the lane's cwd (the lane is alive at workflow_watch time; on a boot
      // re-arm it comes from the persisted row). Needed to (re)spawn the lane if
      // it was reaped/killed before the workflow finished.
      const laneCwd = laneCwdArg ?? supervisor.get(wfSessionKey)?.cwd ?? process.cwd();
      saveWorkflowWatch(inboxDb, {
        sessionKey: wfSessionKey,
        chatId: wfChatId,
        runDir: wfRunDir,
        label: wfLabel,
        laneCwd,
        startedAt,
      });
      const watcher = watchWorkflow({
        chatId: wfChatId,
        runDir: wfRunDir,
        label: wfLabel,
        startedAt,
        postProgress: (cid, text) => {
          // Route the workflow's live status to the platform the originating chat
          // came from — mirrors how onProgress branches. A Telegram-origin workflow
          // must edit its TG status line, not POST to discord.com with a TG chat id.
          const wfSource = latestChatSource(inboxDb, wfSessionKey, cid);
          const wfTarget = egressTarget(wfSource);
          if (wfTarget === "telegram") {
            void brokerTelegramProgress(wfSessionKey, cid, text).catch(() => {});
          } else if (wfTarget === "mattermost") {
            void brokerMattermostProgress(wfSessionKey, cid, text).catch(() => {});
          } else {
            void progressRouting.progress(wfSessionKey, cid, text).catch(() => {});
          }
        },
        // On GENUINE completion, inject a durable synthetic inbound so the LANE
        // (which has the `reply` tool — the forked background session that RAN the
        // workflow does NOT) wakes through its normal hello/replay path and posts
        // the final answer. Robust to the lane being reaped/dead. The deterministic
        // sessionKey-namespaced message_id makes any re-fire a no-op.
        onComplete: ({ done, resultFile }) => {
          // Completed → drop the watch row so boot won't re-arm a finished one.
          deleteWorkflowWatch(inboxDb, wfChatId);
          const prompt =
            `[automated · workflow complete] Your background Workflow "${wfLabel ?? "workflow"}" ` +
            `finished (${done} agents). Read its output from ${resultFile} (its top-level ".result" ` +
            `field holds the workflow's structured answer and ".summary" a one-line description), plus ` +
            `any files it wrote in your project (e.g. a PLAN.md), then send the user EXACTLY ONE final ` +
            `reply via the reply tool with the synthesized answer. If you have ALREADY delivered ` +
            `these results to the user, do NOT re-dump them — but still send ONE short closing reply ` +
            `(e.g. "(already shared above)") so this turn closes out. If ${resultFile} is missing or ` +
            `unreadable, reply that the workflow finished but its output couldn't be read. ` +
            `ALWAYS end with exactly one reply.`;
          const meta: InboxMeta = {
            chat_id: wfChatId,
            message_id: `${WORKFLOW_COMPLETE_MSG_PREFIX}${wfSessionKey}:${resultFile}`,
            user: "",
            user_id: "",
            ts: new Date().toISOString(),
            cwd: laneCwd,
            // Stamp the originating chat's source so the synthesized reply routes to
            // the right platform via latestChatSource→onReply even if message_log has
            // rotated by the time the lane replies (the inbox meta_json is the fallback).
            source: latestChatSource(inboxDb, wfSessionKey, wfChatId),
          };
          void brokerIpc?.sendInbound(wfSessionKey, prompt, meta).catch((e) => {
            console.error(
              `[${ts()}] workflow completion inject failed for ${wfSessionKey}: ${String(e)}`,
            );
          });
        },
      });
      workflowWatchers.set(wfChatId, watcher);
    }

    const ipc = await startBrokerIpc({
      inboxDb,
      taskController: taskStop.controller,
      taskJudgeProfile: taskStop.judgeProfile,
      onReply: async ({ sessionKey, chatId, text, replyTo, files, final, silent }) => {
        // Egress = the lane is mid-turn, not idle — keep the idle-reap away (#1).
        // Bump activity for BOTH platforms BEFORE routing so a Telegram turn is
        // protected from the reaper exactly like a Discord one. A SILENT ack
        // counts as egress too: the lane did work and answered its row, it just
        // had nothing to post.
        supervisor.markActivity(sessionKey);
        // Suppressing the send is only half of a silent ack — the turn is over,
        // so its teardown still runs or the lane strands a "typing…" indicator
        // and a stale status line, which is louder than the ✅ it replaces.
        const plan = replyEgressPlan({ final, silent });
        const source = latestChatSource(inboxDb, sessionKey, chatId);
        // Duplicate-post guard (2026-09-08). A lane told "your answer never went
        // out" re-types the SAME answer verbatim and the user reads it twice.
        // Compare against the last thing this lane actually posted in this chat:
        // identical inside the window → skip the POST only. The teardown below
        // still runs and ipc's handleReply still marks the seq completed after
        // this returns, so a swallowed duplicate closes the row like any reply.
        const dup = plan.send && chatId !== mockAcpThreadId
          ? duplicateOutbound({
              text,
              files,
              last: lastOutbound(inboxDb, sessionKey, chatId, source),
              now: Date.now(),
            })
          : null;
        const send = plan.send && dup === null;
        let receipt: import("../broker/inbox").DeliveryReceipt | void = undefined;
        // Attribution (spec step 3): an outbound close behind a nudge is the
        // nudge's doing — tag it either way so the log says how often the nudge
        // saves an answer vs how often it only produces a duplicate.
        const nudgedAt = supervisor.get(sessionKey)?.nudge?.lastAt;
        const afterNudge =
          nudgedAt !== undefined && Date.now() - nudgedAt <= NUDGE_ATTRIBUTION_MS;
        // #65: disarm the activity feed on the FINAL reply for BOTH platforms.
        // This was Discord-branch-only, so a Telegram stream chat's watcher kept
        // capture-pane-polling forever and its stale feed message never cleared.
        // disarmFeed/feedClear keep the source attached to the actual feed message.
        if (plan.teardown) disarmFeed(chatId);
        const replyTarget = egressTarget(source);
        if (replyTarget === "telegram") {
          if (plan.teardown) clearTelegramStatus(chatId, sessionKey);
          try {
            if (send) await brokerTelegramReply(sessionKey, chatId, text, replyTo, files);
          } finally {
            if (plan.teardown) stopTyping(chatId);
          }
        } else if (replyTarget === "mattermost") {
          if (plan.teardown) clearMattermostStatus(chatId);
          try {
            if (send) await brokerMattermostReply(sessionKey, chatId, text, replyTo, files);
          } finally {
            if (plan.teardown) stopTyping(chatId);
          }
        } else {
          // Turn done → remove the live status message BEFORE posting the answer.
          if (plan.teardown) {
            clearBrokerStatus(chatId);
            void statusPoster.clearFor(chatId).catch(() => {});
          }
          try {
            if (send) receipt = await brokerReply(sessionKey, chatId, text, replyTo, files);
          } finally {
            if (plan.teardown) {
              stopTyping(chatId);
              clearChatRedirect(chatId);
            }
          }
        }
        // A non-final reply just landed BELOW the live activity card; without a
        // bump the card keeps editing in place up-channel where nobody sees it.
        if (send && !plan.teardown) void progressRouting.bump(chatId).catch(() => {});
        if (dup !== null) {
          // Same contract as the silent ack: nothing was posted, so nothing goes
          // in the message log or the recall mirror. Leaving the anchor on the
          // ORIGINAL send is deliberate — the dedupe window has to be measured
          // from what the user actually read, not from each swallowed retry.
          console.log(
            `[${ts()}] [broker] [dedupe]${afterNudge ? " [nudge_duplicated]" : ""} ${sessionKey} chat=${chatId} suppressed a repost identical to one ${Math.round(dup.ageMs / 1000)}s ago (sha ${dup.sha.slice(0, 12)})`,
          );
          return { kind: "suppressed" as const };
        }
        if (afterNudge && plan.send) {
          console.log(
            `[${ts()}] [broker] [nudge_rescued] ${sessionKey} chat=${chatId} outbound ${Math.round((Date.now() - (nudgedAt as number)) / 1000)}s after a nudge`,
          );
        }
        if (!plan.log) {
          // Nothing was sent, so nothing goes in the message log / recall mirror
          // (their contract is "successful send only"). One daemon.log line keeps
          // the turn auditable — the row DID close here, silently and on purpose.
          console.log(
            `[${ts()}] [broker] [silent-ack] ${sessionKey} chat=${chatId} ${text.slice(0, 120)}`,
          );
          return { kind: "silent" as const };
        }
        // Outbound side of the recall log (mirrors the inbound logMessage). Only
        // reached after a SUCCESSFUL send — a throw above skips it so the log
        // never records a reply that didn't land. Best-effort: a log failure must
        // not turn a delivered reply into a failed egress (the lane already sent).
        try {
          const sentAt = Date.now();
          const logId = logMessage(inboxDb, {
            source,
            chatId,
            sessionKey,
            direction: "out",
            content: text,
            ts: sentAt,
          });
          // Mirror into the lane's own searchable transcript. recall_memory
          // reads state.db, not this log, so without this a lane cannot search
          // its own replies. A lane we can no longer resolve a cwd for is
          // skipped, NOT written to the daemon's DB (see mirrorMessage).
          void mirrorMessage({
            cwd: supervisor.get(sessionKey)?.cwd,
            sessionKey,
            source,
            chatId,
            role: "assistant",
            content: text,
            origin: "message_log",
            originId: String(logId),
            tsMs: sentAt,
          });
        } catch (err) {
          console.error(`[${ts()}] [broker] out-log failed for ${sessionKey}: ${String(err)}`);
        }
        return receipt;
      },
      onInbound: ({ sessionKey, chatId }) => {
        // A NEW turn is starting: delete any status message stranded by a prior
        // un-finalized turn, so this turn's first progress call posts a FRESH
        // message at the bottom instead of editing one far up-thread (#34).
        const source = latestChatSource(inboxDb, sessionKey, chatId);
        const inTarget = egressTarget(source);
        if (inTarget === "discord" && automaticProgress.retainInbound(
          sessionKey, chatId, streamKeyFor(chatId, inTarget), () => progressRouting.resetTarget(chatId),
        )) {
          startTyping(chatId, source, sessionKey);
          return;
        }
        if (inTarget === "telegram") {
          clearTelegramStatus(chatId, sessionKey);
        } else if (inTarget === "mattermost") {
          clearMattermostStatus(chatId);
        } else {
          clearBrokerStatus(chatId);
        }
        void statusPoster.clearFor(chatId).catch(() => {});
        disarmFeed(chatId);
        startTyping(chatId, source, sessionKey);
        armFeed(sessionKey, chatId);
      },
      onProgress: ({ sessionKey, chatId, text }) => {
        supervisor.markActivity(sessionKey); // mid-turn signal — see onReply (#1)
        // Same source split as onReply: a Telegram chat's status line is edited
        // in place by brokerTelegramProgress; Discord keeps its existing path.
        const source = latestChatSource(inboxDb, sessionKey, chatId);
        const pgTarget = egressTarget(source);
        if (pgTarget === "telegram") {
          return brokerTelegramProgress(sessionKey, chatId, text);
        }
        if (pgTarget === "mattermost") {
          return brokerMattermostProgress(sessionKey, chatId, text);
        }
        return progressRouting.progress(sessionKey, chatId, text);
      },
      onCreateThread: async ({ sessionKey, parentChatId, name, seedText }) => {
        // The lane's reply is going into the new thread, not the parent channel,
        // so the parent's "typing…" indicator should stop now (the thread itself
        // has no in-flight typing context to clear). Best-effort: a failed stop
        // just leaves an expiring 10s indicator, which is acceptable.
        stopTyping(parentChatId);
        return brokerCreateThread(sessionKey, parentChatId, name, seedText);
      },
      // recall_memory tool: search the lane's OWN durable memory + past
      // conversation. Broker lanes don't get the per-turn memory digest the
      // metered path injects, so without this a lane answers from a blank slate
      // (the resume-survival reason it's a TOOL, not a system prompt). Scoped to
      // the lane's cwd's state.db — resolved from the AUTHED sessionKey here, so a
      // lane can only ever search its own project history. Read-only, best-effort.
      onRecallMemory: async (sessionKey, query, limit) => {
        try {
          const cwd = supervisor.get(sessionKey)?.cwd ?? process.cwd();
          const memDb = await getSharedDb(cwd);
          const out: Array<{ ts: string; role: string; text: string }> = [];
          // Prepend the durable-memory digest the metered path injects per turn.
          const digest = buildRuntimeMemoryDigest(memDb).trim();
          if (digest) out.push({ ts: new Date().toISOString(), role: "memory", text: digest });
          // Escape the raw lane query for FTS5 — an unescaped hyphen/colon/path
          // token (e.g. the branch `broker-poc`) is read as a `column:` filter →
          // "no such column" → the search throws and recall silently returns [] (#58).
          for (const hit of searchMessages(memDb, toFtsMatchQuery(query), { limit })) {
            out.push({ ts: hit.ts, role: hit.role, text: hit.snippet });
          }
          return out;
        } catch (err) {
          console.error(`[${ts()}] recall_memory failed for ${sessionKey}: ${String(err)}`);
          return [];
        }
      },
      // workflow_watch tool: relay a lane's multi-agent Workflow status to its
      // chat as a live status line. The lane fires this once (right after the
      // Workflow launches, non-blocking) and keeps awaiting the workflow; the
      // BROKER does the relay — the lane can't tail a file while blocked on the
      // workflow notification, and the broker is the long-running daemon that
      // already owns the editable status egress. watchWorkflow validates the
      // runDir (must be a real transcript dir under ~/.claude/projects) and posts
      // through the same gated brokerProgress path the `progress` tool uses, so
      // the lane can't write arbitrary text into an arbitrary channel.
      onWorkflowWatch: (sessionKey, chatId, runDir, label) =>
        armWorkflowWatch(sessionKey, chatId, runDir, label),
      // fetch_history tool: read the lane's OWN message_log for a chat.
      // The broker passes the AUTHED sessionKey (c.sessionKey) — the lane can
      // only read its own chats. Scoped to the lane's source via the inbox DB;
      // v1 reads the (source, chatId) log where source is derived from the
      // latest message_log / inbox row for this lane. Read-only, best-effort.
      onFetchHistory: async (sessionKey, chatId, limit) => {
        try {
          const source = latestChatSource(inboxDb, sessionKey, chatId);
          const rows = readMessageLog(inboxDb, source, chatId, limit, sessionKey);
          return rows.map((r) => ({ direction: r.direction, content: r.content, ts: r.ts }));
        } catch (err) {
          console.error(`[${ts()}] fetch_history failed for ${sessionKey}: ${String(err)}`);
          return [];
        }
      },
      // list_lanes tool: fleet visibility over the caller's OWN channel family
      // (threads-as-tasks C). The broker scopes the family itself from the
      // AUTHED sessionKey's chat ownership (inbox-side); these callbacks only
      // report the supervisor registry + Discord thread topology (the thread
      // name = the lane's task goal, kept fresh by trackKnownThread/B).
      listLanes: () =>
        supervisor.list().map((e) => ({
          sessionKey: e.sessionKey,
          state: e.state,
          lastPongAt: e.lastPongAt,
          lastActivityAt: e.lastActivityAt,
        })),
      threadInfo: (chatId) => getKnownThreadInfo(chatId),
      isSafetyRefusalHeld: (sessionKey, rowCreatedAt) => supervisor.isSafetyRefusalHeld(sessionKey, rowCreatedAt),
      ensureSession: (sessionKey, cwd) => supervisor.ensureSession(sessionKey, cwd),
      recycleSession: (sessionKey, reason) => supervisor.recycleSession(sessionKey, reason),
      verifyToken: (sessionKey, token) => supervisor.verifyToken(sessionKey, token),
      markPong: (sessionKey) => supervisor.markPong(sessionKey),
      markDisconnect: (sessionKey) => supervisor.markDisconnect(sessionKey),
      laneState: (sessionKey) => supervisor.get(sessionKey)?.state,
      tryRelayInbound: (sessionKey, text) => supervisor.tryRelayInbound(sessionKey, text),
      surfacePrompt: (sessionKey) => supervisor.surfaceInteractivePrompt(sessionKey),
    });

    brokerIpc = ipc;
    setBrokerIpc(ipc);

    // --- Telegram inbound gateway (broker-only) ---
    // Task 5 removed the legacy metered `startPolling` loop, so Telegram inbound
    // now flows ONLY through the broker: start the getUpdates gateway here, where
    // ipc.sendInbound + the inbox db are in scope, behind the telegram broker
    // flag. Task 7 added `groupDirectories` + `useBrokerSessions` to TelegramConfig,
    // so we read them from the typed `currentSettings.telegram` — no raw file read
    // needed. The gateway is an infinite long-poll loop, so it's fired-and-forget
    // (NOT awaited — awaiting would block broker bring-up).
    {
      const tg = currentSettings.telegram;
      const tgToken = tg.token;
      const tgAllowed = tg.allowedUserIds;
      const tgUseBroker = tg.useBrokerSessions === true;
      const tgGroupDirs = tg.groupDirectories ?? {};
      // A gateway holds its config for its whole lifetime, so `tgGroupDirs`
      // above is frozen at boot — mapping a NEW group used to need a daemon
      // restart (which kills every live lane) even though EGRESS already read
      // it live. This provider closes that: the hot-reload loop below refreshes
      // the settings cache every 30s, and the gateway re-reads through this on
      // each inbound message, so ingress and egress agree on a chat's cwd
      // (#87(a) sessionKey parity) without a restart. Costs one in-memory
      // lookup — the settings re-read already happens regardless.
      const tgLiveGroupDirs = () => getSettings().telegram.groupDirectories ?? {};
      // Same deal for the per-group same-brain override: flipping ONE group to
      // "reply to every message" must not need a restart either (a restart
      // kills every live lane), so ingress reads this map live per message.
      const tgLiveGroupRespondToAll = () => getSettings().telegram.groupRespondToAll ?? {};
      // Per-user lane ACL, live for the same reason and then some: revoking an
      // outsider's access must land on the next 30s hot-reload, because the
      // alternative — a daemon restart — kills every live lane on the machine.
      // No `?? {}` here: undefined is the meaningful "no ACL configured" state
      // (see withLiveGroupSettings), and {} would read as an empty-but-present
      // map that still means "unscoped" but hides the distinction.
      const tgLiveUserLanes = () => getSettings().telegram.userLanes;
      // The allowlist itself, live for the same reason and then some: this is
      // the gate outsiders come through, so onboarding one (or cutting one off)
      // must land on the next 30s hot-reload rather than costing a restart that
      // kills every live lane. Ingress was the last boot-frozen half of it —
      // egress already read this live, and Discord re-reads its own allowlist
      // per event, so the two sides could previously disagree about who is
      // allowed for as long as the daemon stayed up.
      const tgLiveAllowedUserIds = () => getSettings().telegram.allowedUserIds;
      // #90: real daemon-command execution on Telegram — /reset resets the
      // lane (was only a "not supported" notice), /status reports lane state,
      // /compact stays a notice (broker lanes don't use the metered compact
      // path). Keyed on the chat's own lane sessionKey inside the gateway.
      // Shared by the main gateway and every legacy gateway (the gateway
      // resolves the RIGHT lane per chat, including a legacy bot's defaultCwd).
      // /peek + /watch mirror the Discord commands, minus the ephemeral reply
      // Telegram doesn't have — so buildTelegramDaemonReply refuses outside a DM
      // rather than dumping a terminal pane into a group (#89). Routing lives in
      // telegram.ts where it is testable; this only binds the supervisor.
      const tgDaemonCommand = async (
        sessionKey: string,
        command: string,
        ctx: { chatType: string; arg: string | null; cwd: string },
      ): Promise<string> =>
        buildTelegramDaemonReply(sessionKey, command, ctx, {
          resetLane: (key) => supervisor.resetLane(key),
          getLaneState: (key) => supervisor.get(key)?.state ?? null,
          capturePane: (key) => supervisor.capturePane(key),
          listLanes: () => supervisor.list().map((e) => ({ sessionKey: e.sessionKey, cwd: e.cwd })),
          modelLane: async ({ cwd, sessionKey: key, arg, includeChoices }) => {
            const settings = getSettings();
            const lane = supervisor.get(key) ?? null;
            const result = await executeLaneModelCommand({
              cwd,
              arg,
              globalModel: settings.model,
              modelMapping: settings.modelMapping,
              laneApi: settings.laneApi,
              laneProviders: settings.laneProviders,
              opencodeModels: settings.acp?.opencodeModels,
              onlyOpencodeModels: settings.acp?.onlyOpencodeModels,
              lane,
              effort: readLaneOverride(cwd)?.effort ?? settings.effort,
              includeChoices,
              recycleLane: lane
                ? () => supervisor.recycleSession(key, "operator /model", true)
                : undefined,
            });
            return result.message;
          },
        });
      if (tgToken && tgUseBroker) {
        // #79: refuse a second getUpdates long-poll on the same bot token from a
        // different-cwd daemon (Telegram 409s / the two daemons steal each
        // other's updates). Same token-scoped global lock as Discord.
        const tgLockPath = gatewayLockFile(tgToken);
        const tgClaim = claimGatewayLock({ path: tgLockPath, selfPid: process.pid });
        if (!tgClaim.ok) {
          console.error(
            `[${ts()}] [broker] [FATAL-SUPPRESSED] Telegram gateway already served by live daemon pid ${tgClaim.heldBy} (token lock ${tgLockPath}) — NOT starting a second getUpdates poll (would 409 / double-serve). Staying up without Telegram.`,
          );
        } else {
          telegramGatewayLockPath = tgLockPath;
          console.log(`[${ts()}] [broker] starting Telegram inbound gateway`);
          void startTelegramGateway(
            {
              token: tgToken,
              allowedUserIds: tgAllowed,
              groupDirectories: tgGroupDirs,
              liveGroupDirectories: tgLiveGroupDirs,
              respondToAllGroupMessages: tg.respondToAllGroupMessages,
              groupRespondToAll: tg.groupRespondToAll ?? {},
              liveGroupRespondToAll: tgLiveGroupRespondToAll,
              userLanes: tg.userLanes,
              liveUserLanes: tgLiveUserLanes,
              liveAllowedUserIds: tgLiveAllowedUserIds,
            },
            (sessionKey, content, meta) => ipc.sendInbound(sessionKey, content, meta),
            (sessionKey, messageId, timeoutMs) => ipc.awaitDelivered(sessionKey, messageId, timeoutMs),
            inboxDb,
            undefined,
            tgDaemonCommand,
          ).catch((err) => {
            console.error(`[${ts()}] [broker] Telegram gateway exited: ${String(err)}`);
          });

          // legacyBots (TEMPORARY, strangler — macmini fleet migration): one
          // extra gateway per configured legacy per-project bot, each hard-bound
          // to its project cwd so DMs AND its own team group land in that
          // project's lane with zero team-visible change. Only started when the
          // MAIN gateway's lock was claimed: a lock-losing daemon must not
          // start legacy polls either (the winning daemon serves the same
          // settings, so its legacy gateways are already up). Failure-isolated:
          // each gateway runs as its own fired-and-forgotten async task — a bad
          // token 401s inside that gateway's own poll loop and never blocks the
          // main or sibling gateways. Deleting telegram.legacyBots from
          // settings removes this whole path on the next restart.
          buildLegacyGatewayConfigs(
            tg,
            tgLiveGroupDirs,
            tgLiveGroupRespondToAll,
            tgLiveUserLanes,
            tgLiveAllowedUserIds,
          ).forEach((legacyCfg) => {
            const label = legacyCfg.offsetKey ?? "legacy";
            // Same #79 per-token lock as the main gateway — a second
            // same-machine daemon must not double-poll a legacy token.
            const legacyLockPath = gatewayLockFile(legacyCfg.token);
            const legacyClaim = claimGatewayLock({ path: legacyLockPath, selfPid: process.pid });
            if (!legacyClaim.ok) {
              console.error(
                `[${ts()}] [broker] [FATAL-SUPPRESSED] Telegram legacy gateway "${label}" already served by live daemon pid ${legacyClaim.heldBy} — skipping this bot.`,
              );
              return;
            }
            legacyTelegramGatewayLockPaths.push(legacyLockPath);
            console.log(
              `[${ts()}] [broker] starting Telegram legacy gateway "${label}" → ${legacyCfg.defaultCwd}`,
            );
            void startTelegramGateway(
              legacyCfg,
              (sessionKey, content, meta) => ipc.sendInbound(sessionKey, content, meta),
              (sessionKey, messageId, timeoutMs) => ipc.awaitDelivered(sessionKey, messageId, timeoutMs),
              inboxDb,
              undefined,
              tgDaemonCommand,
            ).catch((err) => {
              console.error(
                `[${ts()}] [broker] Telegram legacy gateway "${label}" exited: ${String(err)}`,
              );
            });
          });
        }
      }
    }

    // --- Mattermost inbound gateway (broker-only, 2026/09) ---
    // Same shape as Telegram above: fired-and-forget (the websocket loop never
    // returns), gated on a non-empty token, and holding a token-scoped lock so a
    // second daemon cannot double-serve the same bot. Unlike Telegram there is
    // no metered legacy path to strangle — Mattermost was broker-only from day
    // one. `discordChannelDirectories` is passed purely as the channel-vs-thread
    // discriminator when decoding a mirrored lane's `purpose` marker, so a
    // Mattermost channel answers in the SAME lane as its mirrored Discord thread.
    {
      const mm = currentSettings.mattermost;
      if (mm?.token && mm.baseUrl) {
        const mmLockPath = gatewayLockFile(mm.token);
        const mmClaim = claimGatewayLock({ path: mmLockPath, selfPid: process.pid });
        if (!mmClaim.ok) {
          console.error(
            `[${ts()}] [broker] [FATAL-SUPPRESSED] Mattermost gateway already served by live daemon pid ${mmClaim.heldBy} (token lock ${mmLockPath}) — NOT opening a second websocket (would double-answer every post). Staying up without Mattermost.`,
          );
        } else {
          mattermostGatewayLockPath = mmLockPath;
          const { startMattermostGateway } = await import("./mattermost");
          console.log(`[${ts()}] [broker] starting Mattermost inbound gateway`);
          void startMattermostGateway(
            {
              baseUrl: mm.baseUrl,
              token: mm.token,
              allowedUserIds: mm.allowedUserIds,
              userLanes: mm.userLanes,
              channelDirectories: mm.channelDirectories ?? {},
              teamDirectories: mm.teamDirectories ?? {},
              laneTeamIds: mm.laneTeamIds ?? [],
              respondToAllChannelMessages: mm.respondToAllChannelMessages === true,
              channelRespondToAll: mm.channelRespondToAll ?? {},
              discordChannelDirectories: currentSettings.discord.channelDirectories ?? {},
            },
            (sessionKey, content, meta) => ipc.sendInbound(sessionKey, content, meta),
            inboxDb,
          ).catch((err) => {
            console.error(`[${ts()}] [broker] Mattermost gateway exited: ${String(err)}`);
          });
        }
      } else {
        console.log("  Mattermost: not configured");
      }
    }

    // Re-arm any workflow-completion watches a prior daemon left unfinished (#55).
    // Completion is keyed on the durable result file, so a re-armed watcher injects
    // immediately if the workflow already finished while we were down; otherwise it
    // resumes tailing. Watches older than the cap (TRUE launch age — startedAt
    // survives re-arms) are treated as dead and dropped.
    const WORKFLOW_WATCH_MAX_AGE_MS = 6 * 60 * 60_000;
    for (const w of loadWorkflowWatches(inboxDb, Date.now() - WORKFLOW_WATCH_MAX_AGE_MS)) {
      console.log(`[${ts()}] [broker] re-arming workflow watch for chat ${w.chatId} (${w.label ?? "workflow"})`);
      armWorkflowWatch(w.sessionKey, w.chatId, w.runDir, w.label, w.laneCwd, w.startedAt);
    }
    // Persistent schedules (spec 2026-07-20): re-arm on boot like the workflow
    // watches above — except schedules are pure DB rows + a sweep, so "re-arm"
    // is just starting the sweep. Each due row injects a synthetic inbound
    // through the normal sendInbound path (durable, UNIQUE de-dup on the
    // deterministic `sched:<id>:<slot>` id, lazy lane spawn). A fire missed
    // while the daemon was down lands on the first boot pass as a SINGLE
    // catch-up (fireDueSchedules advances past all missed slots in one jump).
    const SCHEDULE_SWEEP_MS = 30_000;
    const runScheduleSweep = () => {
      void fireDueSchedules(
        inboxDb,
        (sk, content, meta) => ipc.sendInbound(sk, content, meta),
        Date.now(),
        (m) => console.log(`[${ts()}] ${m}`),
      ).catch((e) => console.error(`[${ts()}] [broker] schedule sweep failed: ${String(e)}`));
      // Watch deadlines ride the same tick (spec 2026-09-23). A watch is fired
      // by an out-of-process watcher, so its deadline is the ONLY thing that
      // guarantees a lane which dropped its daily poll still gets woken —
      // separate catch so a deadline failure can never take the sweep down with
      // it, and vice versa.
      void fireDueDeadlines(
        inboxDb,
        (sk, content, meta) => ipc.sendInbound(sk, content, meta),
        Date.now(),
        (m) => console.log(`[${ts()}] ${m}`),
      ).catch((e) => console.error(`[${ts()}] [broker] watch deadline sweep failed: ${String(e)}`));
    };
    const scheduleTimer = setInterval(runScheduleSweep, SCHEDULE_SWEEP_MS);
    scheduleTimer.unref?.();
    setTimeout(runScheduleSweep, 15_000).unref?.(); // boot catch-up pass
    // Email watcher: the matcher for `watch_task` email watches. In-process on
    // every machine because watches live in THIS daemon's inbox.db. Polls only
    // while an open email watch exists; failures are logged and the watch's
    // deadline (swept above) remains the safety net.
    const emailWatcherCfg = settings.emailWatcher;
    if (emailWatcherCfg) {
      const { createEmailWatcher } = await import("../broker/email-watcher");
      const emailTick = createEmailWatcher(
        inboxDb,
        (sk, content, meta) => ipc.sendInbound(sk, content, meta),
        emailWatcherCfg,
        { log: (m) => console.log(`[${ts()}] ${m}`) },
      );
      const runEmailTick = () => {
        void emailTick().catch((e) => console.error(`[${ts()}] [broker] email watcher tick failed: ${String(e)}`));
      };
      setInterval(runEmailTick, emailWatcherCfg.intervalMs).unref?.();
      setTimeout(runEmailTick, 20_000).unref?.(); // boot catch-up pass
      console.log(
        `[${ts()}] [broker] email watcher: ${emailWatcherCfg.accounts.length} mailbox(es), every ${emailWatcherCfg.intervalMs / 1000}s while a watch is open`,
      );
    }
    try {
      const enabledSchedules = countEnabledSchedules(inboxDb);
      if (enabledSchedules > 0) {
        console.log(
          `[${ts()}] [broker] schedules: re-armed ${enabledSchedules} enabled schedule(s) (sweep every ${SCHEDULE_SWEEP_MS / 1000}s)`,
        );
      }
    } catch (e) {
      console.error(`[${ts()}] [broker] schedule boot count failed: ${String(e)}`);
    }
    // Drain inbox backlog left by a restart: a message acked (delivered) but never
    // answered because its lane was killed mid-turn won't auto-respawn its lane
    // (lanes spawn lazily on new inbound). Spawn each backlogged session now so
    // its hello-driven replay re-emits the stranded message and the lane replies —
    // without the user having to send another message.
    const BACKLOG_DRAIN_WINDOW_MS = 2 * 60 * 60_000; // only recent restart-stranded messages
    // STAGGER the spawns: each backlog lane is a `claude --resume` of a (possibly
    // large) session at opus/max — firing them all at once is a thundering herd
    // that starves the machine and wedges every lane in `spawning`. Space them out.
    const BACKLOG_SPAWN_STAGGER_MS = 4000;
    backlogSessions(inboxDb, Date.now() - BACKLOG_DRAIN_WINDOW_MS).forEach(
      ({ sessionKey, cwd }, i) => {
        const timer = setTimeout(() => {
          console.log(`[${ts()}] [broker] draining inbox backlog: spawning ${sessionKey}`);
          void supervisor
            .ensureSession(sessionKey, cwd || process.cwd())
            .catch((e) =>
              console.error(`[${ts()}] [broker] backlog drain spawn failed for ${sessionKey}: ${String(e)}`),
            );
        }, i * BACKLOG_SPAWN_STAGGER_MS);
        timer.unref?.();
      },
    );
    // Inject the supervisor into discord.ts so /reset, /recycle, /status can
    // use it. Mirrors the setBrokerIpc pattern — breaks the cycle at bring-up.
    setBrokerSupervisor(supervisor);
    brokerShutdown = async () => {
      setBrokerIpc(null);
      setBrokerSupervisor(null);
      clearInterval(retentionTimer);
      clearInterval(scheduleTimer);
      for (const t of typingTimers.values()) clearInterval(t);
      typingTimers.clear();
      typingDeadline.clear();
      // Stop every live Workflow-status relay so a restart doesn't leave a
      // background journal-tail running against a killed lane.
      for (const w of workflowWatchers.values()) w.stop();
      workflowWatchers.clear();
      // Stop every live activity-feed watcher.
      automaticProgress.stop();
      for (const w of streamWatchers.values()) w.stop();
      streamWatchers.clear();
      setBrokerProgressRedirect(null);
      await progressRouting.stop();
      // Delete any live "⏳ …" status messages so a restart that kills in-flight
      // lanes doesn't leave them stranded (the killed lane can't clear its own).
      await clearAllBrokerStatus().catch(() => {});
      await ipc.close().catch(() => {});
      await supervisor.shutdown().catch(() => {});
      closeInbox(inboxDb);
      brokerIpc = null;
      brokerShutdown = null;
    };
    console.log(`[${ts()}] Broker: enabled (sessions, sock ${sockPath})`);
  }

  if (currentSettings.discord.useBrokerSessions) {
    await startBroker().catch((err) => {
      console.error(`[${ts()}] Broker bring-up failed (metered path stays active): ${String(err)}`);
    });
  } else {
    console.log("  Broker: disabled (metered claude -p path)");
  }

  // --- Helpers ---
  function ts() {
    return new Date().toLocaleTimeString();
  }

  function startPreflightInBackground(projectPath: string): void {
    try {
      const proc = Bun.spawn([process.execPath, "run", PREFLIGHT_SCRIPT, projectPath], {
        stdin: "ignore",
        stdout: "inherit",
        stderr: "inherit",
      });
      proc.unref();
      console.log(`[${ts()}] Plugin preflight started in background`);
    } catch (err) {
      console.error(`[${ts()}] Failed to start plugin preflight:`, err);
    }
  }

  function forwardToTelegram(
    label: string,
    result: { exitCode: number; stdout: string; stderr: string },
  ) {
    // Deliverability first, then the gate — see forwardDiscordResult.
    if (!telegramSend || currentSettings.telegram.allowedUserIds.length === 0) return;
    const tagged = machineTag(label);
    const decision = forwardGate.evaluate("telegram", tagged, result);
    if (!decision.send) return;
    const text =
      result.exitCode === 0
        ? `${tagged ? `[${tagged}]\n` : ""}${result.stdout || "(empty)"}`
        : `${tagged ? `[${tagged}] ` : ""}error (exit ${result.exitCode}): ${result.stderr || "Unknown"}${decision.note}`;
    for (const userId of currentSettings.telegram.allowedUserIds) {
      telegramSend(userId, text).catch((err) =>
        console.error(`[Telegram] Failed to forward to ${userId}: ${err}`),
      );
    }
  }

  function forwardToDiscord(
    label: string,
    result: CommandResult,
  ) {
    void forwardDiscordResult({
      allowedUserIds: currentSettings.discord.allowedUserIds,
      label: machineTag(label),
      result,
      sendToChannel: discordSendToChannel,
      sendToUser: discordSendToUser,
      statusChannelId: currentSettings.discord.statusChannelId,
      onError: (message) => console.error(message),
      gate: forwardGate,
    });
  }

  // --- Heartbeat scheduling ---
  function scheduleHeartbeat() {
    if (heartbeatTimer) clearTimeout(heartbeatTimer);
    heartbeatTimer = null;

    if (!currentSettings.heartbeat.enabled) {
      nextHeartbeatAt = 0;
      return;
    }

    const ms = currentSettings.heartbeat.interval * 60_000;
    nextHeartbeatAt = nextAllowedHeartbeatAt(
      currentSettings.heartbeat,
      currentSettings.timezoneOffsetMinutes,
      ms,
      Date.now(),
    );

    function tick() {
      if (isHeartbeatExcludedNow(currentSettings.heartbeat, currentSettings.timezoneOffsetMinutes)) {
        console.log(`[${ts()}] Heartbeat skipped (excluded window)`);
        nextHeartbeatAt = nextAllowedHeartbeatAt(
          currentSettings.heartbeat,
          currentSettings.timezoneOffsetMinutes,
          ms,
          Date.now(),
        );
        return;
      }
      Promise.all([
        resolvePrompt(currentSettings.heartbeat.prompt),
        loadHeartbeatPromptTemplate(),
      ])
        .then(([prompt, template]) => {
          const userPromptSection = prompt.trim()
            ? `User custom heartbeat prompt:\n${prompt.trim()}`
            : "";
          const mergedPrompt = [template.trim(), userPromptSection]
            .filter((part) => part.length > 0)
            .join("\n\n");
          if (!mergedPrompt) return null;
          const sink = createJobStatusSink("heartbeat", currentSettings);
          return run("heartbeat", mergedPrompt, undefined, sink);
        })
        .then((r) => {
          if (!r) return;
          // "Routine" heartbeats (the OK marker) only forward when the user
          // explicitly opted the channel into heartbeat traffic. Non-routine
          // updates always forward — they exist precisely to be seen.
          const isRoutine = r.stdout.trim().startsWith("HEARTBEAT_OK");
          if (!isRoutine || currentSettings.heartbeat.forwardToTelegram) {
            forwardToTelegram("heartbeat", r);
          }
          if (!isRoutine || currentSettings.heartbeat.forwardToDiscord) {
            forwardToDiscord("heartbeat", r);
          }
        });
      nextHeartbeatAt = nextAllowedHeartbeatAt(
        currentSettings.heartbeat,
        currentSettings.timezoneOffsetMinutes,
        ms,
        Date.now(),
      );
    }

    heartbeatTimer = setTimeout(function runAndReschedule() {
      tick();
      heartbeatTimer = setTimeout(runAndReschedule, ms);
    }, ms);
  }

  // Startup init:
  // - trigger mode: run exactly one trigger prompt (no separate bootstrap)
  // - normal mode: bootstrap to initialize session context
  if (hasTriggerFlag) {
    const triggerPrompt = hasPromptFlag ? payload : "Wake up, my friend!";
    const triggerResult = await run("trigger", triggerPrompt);
    console.log(triggerResult.stdout);
    if (telegramFlag) forwardToTelegram("trigger", triggerResult);
    if (discordFlag) forwardToDiscord("trigger", triggerResult);
    if (triggerResult.exitCode !== 0) {
      console.error(
        `[${ts()}] Startup trigger failed (exit ${triggerResult.exitCode}). Daemon will continue running.`,
      );
    }
  } else {
    // Bootstrap the session first so system prompt is initial context
    // and session.json is created immediately.
    await bootstrap();
  }

  // Plugin preflight is opt-in: it clones third-party repos and runs
  // `bun install` on their dependencies, so it must be explicitly enabled
  // via `plugins.preflightOnStart` in settings.json (or the one-shot
  // `hermes preflight` command). Off by default.
  if (currentSettings.plugins.preflightOnStart) {
    startPreflightInBackground(process.cwd());
  } else {
    console.log(
      `[${ts()}] Plugin preflight skipped (plugins.preflightOnStart=false); run 'hermes preflight' to install manually.`,
    );
  }

  if (currentSettings.heartbeat.enabled) scheduleHeartbeat();

  // --- Hot-reload loop (every 30s) ---
  setInterval(async () => {
    try {
      const newSettings = await reloadSettings();
      const newJobs = await loadJobs();

      const hbChanged =
        newSettings.heartbeat.enabled !== currentSettings.heartbeat.enabled ||
        newSettings.heartbeat.interval !== currentSettings.heartbeat.interval ||
        newSettings.heartbeat.prompt !== currentSettings.heartbeat.prompt ||
        newSettings.timezoneOffsetMinutes !== currentSettings.timezoneOffsetMinutes ||
        newSettings.timezone !== currentSettings.timezone ||
        JSON.stringify(newSettings.heartbeat.excludeWindows) !==
          JSON.stringify(currentSettings.heartbeat.excludeWindows);

      const secChanged =
        newSettings.security.level !== currentSettings.security.level ||
        newSettings.security.allowedTools.join(",") !==
          currentSettings.security.allowedTools.join(",") ||
        newSettings.security.disallowedTools.join(",") !==
          currentSettings.security.disallowedTools.join(",");

      // Discord allowlist changed → drop the per-boot auth caches so a revoked
      // user's DM / triggered channels stop being writable immediately (#26).
      if (
        newSettings.discord.allowedUserIds.join(",") !==
        currentSettings.discord.allowedUserIds.join(",")
      ) {
        console.log(`[${ts()}] Discord allowlist changed → clearing DM/trigger auth caches`);
        const { clearDiscordAuthCaches } = await import("./discord");
        clearDiscordAuthCaches();
      }

      // Telegram allowlist changed → log it. This is an access control edit, so
      // "did it take effect?" must be answerable from the log rather than by
      // testing with a real outsider. BOTH sides are live now: egress reads
      // `getSettings().telegram.allowedUserIds` at call time, and ingress reads
      // it per inbound message through the liveAllowedUserIds provider. No
      // restart — which matters most here, because a restart kills every live
      // lane and onboarding an outsider is exactly when that is unaffordable.
      if (
        newSettings.telegram.allowedUserIds.join(",") !==
        currentSettings.telegram.allowedUserIds.join(",")
      ) {
        const n = newSettings.telegram.allowedUserIds.length;
        console.log(
          `[${ts()}] Telegram allowlist changed → ${n} allowed user(s), effective immediately on ingress + egress (no restart)`,
        );
      }

      // Telegram group→cwd map changed → log it. No cache to flush and no
      // restart needed: both ingress (liveGroupDirectories provider) and egress
      // (buildEgressCfg) resolve the map from the settings cache this loop just
      // refreshed, so a newly-mapped group routes on the next message.
      if (
        JSON.stringify(newSettings.telegram.groupDirectories ?? {}) !==
        JSON.stringify(currentSettings.telegram.groupDirectories ?? {})
      ) {
        console.log(`[${ts()}] Telegram groupDirectories changed → effective immediately (no restart)`);
      }

      // A newly-mapped cwd is a newly-trusted cwd: re-seed so the first lane
      // launched there does not hit the trust dialog (see the boot seed). Gated
      // on an actual map change — this loop runs every 30s.
      if (
        JSON.stringify(newSettings.discord.channelDirectories ?? {}) !==
          JSON.stringify(currentSettings.discord.channelDirectories ?? {}) ||
        JSON.stringify(newSettings.telegram.groupDirectories ?? {}) !==
          JSON.stringify(currentSettings.telegram.groupDirectories ?? {})
      ) {
        try {
          const { seedTrustedProjects } = await import("../broker/trust-seed");
          await seedTrustedProjects(
            [
              process.cwd(),
              ...Object.values(newSettings.discord.channelDirectories ?? {}),
              ...Object.values(newSettings.telegram.groupDirectories ?? {}),
            ],
            { log: (m) => console.log(`[${ts()}] ${m}`) },
          );
        } catch (err) {
          console.error(`[${ts()}] trust-seed (reload) failed (non-fatal): ${String(err)}`);
        }
      }

      // Per-user lane ACL changed → log it on BOTH platforms. This is an access
      // control edit, so "did it take effect?" must be answerable from the log
      // rather than by testing with a real outsider. Both are live: Telegram via
      // the liveUserLanes provider, Discord because handleMessageCreate /
      // handleInteractionCreate re-read getSettings() per event.
      if (
        JSON.stringify(newSettings.telegram.userLanes ?? null) !==
        JSON.stringify(currentSettings.telegram.userLanes ?? null)
      ) {
        const n = Object.keys(newSettings.telegram.userLanes ?? {}).length;
        console.log(
          `[${ts()}] Telegram userLanes changed → ${n} scoped user(s), effective immediately (no restart)`,
        );
      }
      if (
        JSON.stringify(newSettings.discord.userLanes ?? null) !==
        JSON.stringify(currentSettings.discord.userLanes ?? null)
      ) {
        const n = Object.keys(newSettings.discord.userLanes ?? {}).length;
        console.log(
          `[${ts()}] Discord userLanes changed → ${n} scoped user(s), effective immediately (no restart)`,
        );
      }

      if (secChanged) {
        console.log(`[${ts()}] Security level changed → ${newSettings.security.level}`);
      }

      const newForwardCooldownMs = newSettings.forwarding?.errorCooldownMs ?? 30 * 60_000;
      if (newForwardCooldownMs !== forwardCooldownMs) {
        forwardCooldownMs = newForwardCooldownMs;
        forwardGate = createForwardGate(forwardCooldownMs);
        console.log(
          `[${ts()}] Forward error cooldown → ${forwardCooldownMs === 0 ? "disabled (every failure forwards)" : `${Math.round(forwardCooldownMs / 60_000)}m`}`,
        );
      }

      if (hbChanged) {
        console.log(
          `[${ts()}] Config change detected — heartbeat: ${newSettings.heartbeat.enabled ? `every ${newSettings.heartbeat.interval}m` : "disabled"}`,
        );
        currentSettings = newSettings;
        scheduleHeartbeat();
      } else {
        currentSettings = newSettings;
      }

      const jobNames = newJobs
        .map((j) => `${j.name}:${j.schedule}:${j.prompt}`)
        .sort()
        .join("|");
      const oldJobNames = currentJobs
        .map((j) => `${j.name}:${j.schedule}:${j.prompt}`)
        .sort()
        .join("|");
      if (jobNames !== oldJobNames) {
        console.log(`[${ts()}] Jobs reloaded: ${newJobs.length} job(s)`);
        newJobs.forEach((j) => console.log(`    - ${j.name} [${j.schedule}]`));
      }
      currentJobs = newJobs;

      await initTelegram(newSettings.telegram.token);
      await initDiscord(newSettings.discord.token);

      // Broker can be enabled (but not disabled) at runtime: flipping it on
      // brings the lanes up; flipping it off is a restart-class change so a
      // live broker keeps serving until shutdown (avoids tearing down lanes
      // mid-task). currentSettings is already updated above.
      if (newSettings.discord.useBrokerSessions && !brokerIpc) {
        await startBroker().catch((err) => {
          console.error(`[${ts()}] Broker bring-up (hot-reload) failed: ${String(err)}`);
        });
      }
    } catch (err) {
      console.error(`[${ts()}] Hot-reload error:`, err);
    }
  }, 30_000);

  // --- Cron tick (every 60s) ---
  // Track the last minute-slot each job was evaluated against so a daemon
  // sleep, clock skew, or blocked event loop doesn't drop a trigger.
  const lastTickFor = new Map<string, Date>();
  function updateState() {
    const now = new Date();
    const jobsState: { name: string; nextAt: number }[] = [];
    for (const job of currentJobs) {
      try {
        const next = nextCronMatch(job.schedule, now, currentSettings.timezoneOffsetMinutes);
        if (next) jobsState.push({ name: job.name, nextAt: next.getTime() });
      } catch (err) {
        console.error(`[${ts()}] Skipping ${job.name} in status: ${String(err)}`);
      }
    }
    const state: StateData = {
      heartbeat: currentSettings.heartbeat.enabled ? { nextAt: nextHeartbeatAt } : undefined,
      jobs: jobsState,
      security: currentSettings.security.level,
      telegram: !!currentSettings.telegram.token,
      discord: !!currentSettings.discord.token,
      startedAt: daemonStartedAt,
    };
    writeState(state);
  }

  updateState();

  setInterval(() => {
    const now = new Date();
    for (const job of currentJobs) {
      try {
        const since = lastTickFor.get(job.name) ?? new Date(now.getTime() - 60_000);
        lastTickFor.set(job.name, now);
        const hits = matchesBetween(
          job.schedule,
          since,
          now,
          currentSettings.timezoneOffsetMinutes,
        );
        if (hits.length === 0) continue;
        void executeScheduledJob(job, {
          resolvePrompt,
          run: (name, prompt, sink) => run(name, prompt, undefined, sink),
          clearJobSchedule: async (name) => {
            await clearJobSchedule(name);
            console.log(`[${ts()}] Cleared schedule for one-time job: ${name}`);
          },
          onForward: (label, r) => {
            forwardToTelegram(label, r);
            forwardToDiscord(label, r);
          },
          onError: (err) => {
            console.error(`[${ts()}] Job ${job.name} failed:`, err);
          },
          makeSink: (name) => createJobStatusSink(name, currentSettings),
        });
      } catch (err) {
        console.error(`[${ts()}] Cron tick error for ${job.name}:`, err);
      }
    }
    void (async () => {
      try {
        const db = await getSharedDb();
        const mem = currentSettings.memory ?? {
          dreamCron: false,
          dreamIntervalHours: 24,
          dreamAgeDays: 7,
        };
        await maybeRunDream(db, {
          dreamCron: mem.dreamCron,
          dreamIntervalHours: mem.dreamIntervalHours,
          dreamAgeDays: mem.dreamAgeDays,
        });
      } catch (err) {
        console.error(`[${ts()}] dream-scheduler error: ${String(err)}`);
      }
    })();
    void (async () => {
      try {
        const db = await getSharedDb();
        const result = await syncActiveSkills(db, process.cwd());
        if (result.mirrored.length || result.removed.length || result.errors.length) {
          console.log(
            `[${ts()}] skill-bridge: mirrored=${result.mirrored.length} removed=${result.removed.length} errors=${result.errors.length}`,
          );
        }
      } catch (err) {
        console.error(`[${ts()}] skill-bridge error: ${String(err)}`);
      }
    })();
    updateState();
  }, 60_000);
}
