/**
 * Per-session supervisor + in-memory session registry.
 *
 * One tmux session per `sessionKey` runs a long-running INTERACTIVE
 * `claude --dangerously-load-development-channels --channels <shim abs path>`
 * in the resolved project cwd, with HERMES_BROKER_SOCK / HERMES_SESSION_KEY /
 * HERMES_TOKEN injected so the per-session channel-shim (running inside that
 * claude child) can dial back to the broker over AF_UNIX.
 *
 * Stability invariants (broker-design.md §4):
 *   - Per-session failure isolation: recycleSession kills + respawns exactly ONE
 *     lane (`tmux kill-session`). It never touches any other lane.
 *   - Capped exponential backoff (1s -> 30s), failure counter reset after the
 *     lane has been `live` for `stableResetMs`.
 *   - Circuit breaker: after `breakerThreshold` rapid failures the lane goes
 *     `breaker-open` and stops auto-respawning; the operator is alerted and must
 *     manually recycle. The lane is held open (registry entry kept), not dropped.
 *   - NEVER kill a session to manage context. Recycles are for genuine crashes /
 *     wedged-heartbeat lanes only — driven by markPong + the IPC heartbeat, never
 *     by scraping tmux/PTY output.
 *   - Registry persisted via atomic write-then-rename (same pattern as
 *     runtime/daemon-registry.ts) so a crash mid-write leaves the file intact.
 *
 * This module MUST NOT import src/commands/discord.ts or src/broker/ipc.ts
 * (beyond types) — bring-up order in start.ts wires the supervisor's methods
 * into startBrokerIpc() as plain callbacks, breaking any cycle.
 */

import { spawnSync } from "node:child_process";
import { readKeychainSecret } from "../keychain";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { hermesDir } from "../paths";
import {
  lastActualWorkMs,
  lastAssistantTextMs,
  parsePaneTokenCounters,
  paneAutocompactThrash,
  panePolicyRefusal,
  paneUpstreamBlock,
  parseContextPct,
  parsePaneStatus,
  type UpstreamBlock,
} from "./transcript-activity";
import { laneProtocolError } from "./lane-protocol-error";
import { cleanupStaleLaneEnvs, createLaneEnvHandoff, LANE_ENV_NAMES, type LaneEnvHandoff } from "./lane-env";
import { mockAcpPilot, mockAcpThreadId } from "./mock-acp-config";
import { threadKey } from "../router/session-key";

/**
 * How far before the owed row to look for a client-side rejection. The reject
 * is logged within milliseconds of the send, but the broker's owedAt and the
 * client's log clock are different clocks — a minute of slack costs nothing and
 * stops an off-by-a-few-ms miss from reading as "no evidence".
 */
const PROTOCOL_LOOKBACK_MS = 60_000;
import { isNativeModelId, type LaneFallbackPlan, planLaneFallback, resolveMappedModel, resolvePlanModel } from "./lane-fallback";
import { modelDisplayName, resolveLaneRoute, type LaneProviderMap, type LaneRoute } from "./lane-providers";
import type { AcpRuntimeSettings } from "../config";

export type SessionState = "spawning" | "live" | "backoff" | "breaker-open" | "dead";

export interface SessionEntry {
  sessionKey: string;
  cwd: string;
  tmuxName: string;
  token: string;
  state: SessionState;
  pid?: number;
  bootAt: number;
  lastPongAt: number;
  failures: number;
  nextBackoffMs: number;
  /**
   * Last meaningful lane activity (inbound or reply/progress egress). NOT bumped
   * by heartbeat pongs — those prove the lane is alive, not that it is still
   * wanted. Drives idle-reap; lastEgressAt below keeps the reply-SLA distinction.
   */
  lastActivityAt: number;
  /**
   * Last explicit lane EGRESS attempt (`reply` or `progress`). Separate from
   * lastActivityAt because an inbound also bumps that general idle-reap clock;
   * only egress proves an owed turn is still deliberately progressing.
   */
  lastEgressAt?: number;
  /**
   * When the circuit breaker last opened (now()). After breakerCooldownMs the
   * next inbound triggers a single half-open auto-retry so a transient failure
   * storm can't mute a channel forever without an operator /discord recycle.
   */
  breakerOpenedAt?: number;
  breakerAlertedAt?: number;
  /**
   * When set, the lane spawns under THIS claude session id instead of the
   * deterministic one. Used by the breaker half-open path to abandon a transcript
   * that crashes claude on --resume: a fresh id starts a clean conversation
   * (history lost) so a resume-crash can't brick the lane forever.
   */
  freshSessionId?: string;
  /**
   * What kind of failure last tripped recordFailure. "boot" = the lane never came
   * up (connect timeout / spawn died) — the transcript is SUSPECT (resume-crash),
   * so a half-open retry abandons it via freshSessionId. "runtime" = the lane was
   * up and wedged/died later — the transcript is healthy and MUST be resumed
   * (2026-06-12: sleep/wake mass-wedges minted fresh sessions and abandoned
   * perfectly good transcripts because this distinction didn't exist).
   */
  lastFailureKind?: "boot" | "runtime";
  /**
   * Whether the shim's IPC socket is currently bound (present in ipc's `conns`
   * map). Set true by markPong (a pong proves the socket is up), false by
   * markDisconnect (ipc dropped the conn). The sweep's conn-count watchdog
   * recycles a `live` lane whose socket dropped (connected===false) even if its
   * pong is still fresh — conn=0 is harder evidence than a (possibly frozen)
   * pong clock. `undefined` = never observed (e.g. a reconciled lane not yet
   * re-hello'd) → the conn-check leaves it to the pong-age wedge.
   */
  connected?: boolean;
  /** When markDisconnect last fired (now()); drives the conn-lost grace window. */
  lastDisconnectAt?: number;
  /**
   * When set, the lane is waiting for a human answer to an interactive prompt
   * detected at SLA-breach time (Phase B relay). The sweep typed the prompt to
   * the channel via onStatus; the next inbound for this lane bypasses normal
   * delivery and is typed into the pane via tmuxSendKeys instead.
   * `since` = when the relay was armed (epoch-ms); `promptTail` = the last 300
   * chars of the pane text (for context). After `relayBoundMs` with no answer the
   * sweep falls back to recycling the lane.
   */
  relayPending?: { since: number; promptTail: string; numbered?: boolean };
  /**
   * Reply-SLA N-cap streak (2026-07-09 unbounded-loop incident). `slaOwedAt` is
   * the owed-row timestamp the SLA has been recycling for; `slaRecycles` counts
   * the recycles on THAT row. Separate from `failures` (which stable-reset clears,
   * defeating the breaker) so a forever-owed row is given up after slaMaxRecycles
   * instead of recycling every ~5.5 min indefinitely.
   */
  slaOwedAt?: number;
  slaRecycles?: number;
  /**
   * Reply-egress nudge budget (spec 2026-07-18). Keyed by the owed row's
   * createdAt; survives recycles (like slaRecycles) so one row gets at most
   * nudgeMaxCount nudges TOTAL, then the recycle path owns it.
   */
  nudge?: { owedAt: number; count: number; lastAt: number };
  /**
   * Time-bounded upstream hold (2026-08-24). Keyed by the owed row, like `nudge`.
   * `lastRetryAt` starts at the moment the hold is first observed, so the first
   * retry lands one full upstreamHoldRetryMs later.
   */
  upstreamHold?: { owedAt: number; lastRetryAt: number; count: number };
  /** The fallback plan and the --model this lane was last spawned with — the
   *  model_cooldown and auth_unavailable hops walk `fallbackPlan.fallbackModel`
   *  from `launchModel`. Every spawn restamps both. */
  fallbackPlan?: LaneFallbackPlan;
  launchModel?: string;
  requestedModel?: string;
  requestedProvider?: string;
  launchProvider?: string;
  launchRuntime?: "claude" | "acp";
  acpTranscriptPath?: string;
  /**
   * model_cooldown hop (2026-09-23), and the auth_unavailable hop off Claude
   * (2026-09-26). Keyed by the owed row, like `upstreamHold`.
   * `model` is the fallbackModel entry (possibly a decoy) the next spawn launches
   * on; `left` the (wire) models already hopped away from, so a stale render of
   * the same error can never hop twice. Sticky until the lane's next spawn for a
   * DIFFERENT owed row, which launches on the lane's own model again — as does the
   * fresh entry after an idle-reap or a daemon restart (the registry snapshot
   * carries it, but reconcileOnBoot never reads it back). Once the hopped row is
   * answered and the lane is idle, sweepHopReturn canaries the lane's own model and
   * recycles it back when that answers (2026/10/04) — before that, a lane with
   * idle-reap off stayed on the fallback indefinitely.
   */
  modelHop?: { owedAt: number; model: string; left: string[] };
  /** sweepHopReturn bookkeeping: when the last canary on the lane's own model
   *  was started, and whether one is still out. */
  hopReturn?: { lastAt: number; inFlight: boolean };
  /** queue 將 row 推出 bounded tail，都要記住真 activity。 */
  lastWorkAt?: number;
  /** transcript sample 同較新嘅 token observation 要分開記。 */
  lastTranscriptWorkAt?: number;
  /** 舊 footer 再出現，唔可以幫 activity clock 續命。 */
  workTokenPeaks?: Record<string, number>;
  /** Runtime-only 120s status cadence，唔係 agent egress。 */
  slaStatusAt?: number;
  slaPendingActive?: boolean;
  /** The owedAt already announced by the upstream-block hold, so a limit that
   *  lasts hours raises ONE alert + ONE channel notice, not one per sweep. */
  blockNotedOwedAt?: number;
  /** The owedAt already announced by the autocompact-thrash hold — a thrash
   *  episode runs for many sweeps, so it gets ONE alert + ONE notice per owed
   *  row. Distinct from the relief-side `thrashAlerted`, which latches per
   *  episode on a lane that owes NOTHING. */
  thrashNotedOwedAt?: number;
  /** Epoch-ms of each usage-policy auto-reset in the last hour — the loop guard.
   *  A refusal that survives two resets is not coming from the owed rows (a
   *  memory file, CLAUDE.md, a re-posted secret), and another reset would only
   *  quarantine the next innocent message. Runtime-only: a daemon restart
   *  forgets it, which costs at most two more resets. */
  policyResets?: number[];
  /** The owedAt already announced by the usage-policy hold (guard exhausted), so
   *  a held lane raises ONE alert + ONE channel notice per owed row. */
  policyNotedOwedAt?: number;
  /**
   * Unknown-error recovery ladder (2026-09-28). Keyed by the owed row, like
   * `upstreamHold`. After one plain SLA recycle fails: `reset` = a fresh session
   * went out; `canary` = the benign probe is running (`inFlight`), or ran and was
   * abandoned mid-flight (re-probed next breach); `hopped` = the canary failed on
   * this model and the lane respawned on a chain model that passed it; `held` = a
   * verdict was acted on and the ladder is done with this row. Survives recycles
   * (the entry does) so a row climbs the ladder once, never twice.
   */
  ladder?: { owedAt: number; step: "reset" | "canary" | "hopped" | "held"; inFlight?: boolean };
  /** Epoch-ms of each ladder run in the last hour — the loop guard, same shape
   *  and same reasoning as `policyResets`. Runtime-only. */
  ladderRuns?: number[];
  /**
   * Post-final working-indicator burst (spec 2026-07-19): the lane owes nothing
   * but its pane/transcript show sustained autonomous work. Runtime-only —
   * reconcileOnBoot cold-starts entries, so a daemon restart just re-detects.
   */
  working?: { busySince: number; noted: boolean; lastText?: string; quietSince?: number };
  /** When the last NOTED burst cleared (quiet/recycle) — drives workingMinGapMs. */
  workingLastEndAt?: number;
  /**
   * Idle context-relief cycle state (spec 2026-08-05). Present while a distill
   * inbound is in flight: `seq` is the injected inbox row (undefined only during
   * the async injection window — then only the timeout can end the phase);
   * `startedAt` drives the distill timeout. Persisted with the registry and
   * carried across a daemon restart by reconcileOnBoot (consume-once at the next
   * cold-start), so a restart mid-distill resumes the state machine instead of
   * re-injecting: the distill row itself replays like any owed row.
   */
  relief?: { phase: "distill"; seq?: number; startedAt: number };
  /** When this lane's last relief cycle started (stamped on a SUCCESSFUL distill
   *  injection) — drives the contextRelief min-gap. Carried across restarts. */
  reliefLastAt?: number;
  /**
   * Latch for the "Autocompact is thrashing" alert: set when we alert, cleared
   * the moment the banner leaves the pane, so one episode = one alert and a
   * fresh episode re-arms. In-memory only — a daemon restart deliberately
   * re-arms it, since a lane still thrashing after a restart is worth saying
   * again.
   */
  thrashAlerted?: boolean;
  /**
   * Start of the CURRENT thrash episode — set the first sweep the banner is
   * seen, cleared the moment it leaves the pane, so it measures one unbroken
   * episode rather than a lifetime total. Drives the auto-reset grace
   * (contextRelief.thrashResetMs) and doubles as its rate limit: a reset
   * respawns the lane with a banner-free pane, so a second auto-reset needs
   * another full grace period of continuous thrashing. In-memory only — a
   * daemon restart re-arms the clock, matching `thrashAlerted`.
   */
  thrashSince?: number;
}

/**
 * Result of a tmux invocation. Mirrors the subset of
 * `child_process.SpawnSyncReturns` the supervisor inspects, so the spawn hook
 * can be stubbed in tests without pulling in node:child_process.
 */
export interface TmuxResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface SessionSupervisorOptions {
  /** Absolute path to the channel-shim entry. Defaults to src/shim/channel-shim.ts under this repo. */
  shimPath?: string;
  /** Broker AF_UNIX socket path (from brokerSockPath()); injected into the lane env as HERMES_BROKER_SOCK. */
  sockPath: string;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
  stableResetMs?: number;
  breakerThreshold?: number;
  /**
   * After the breaker opens, the next inbound past this cooldown gets ONE
   * half-open auto-retry (no operator action needed). Default 5 min; a broken
   * lane re-opens and waits another cooldown, so retries are rate-limited.
   */
  breakerCooldownMs?: number;
  /**
   * Grace period after a successful tmux spawn for the shim to say hello before
   * the lane is treated as a boot failure (claude crashed / wedged at a prompt).
   * Default 30s — long enough for a cold claude + MCP handshake.
   */
  connectTimeoutMs?: number;
  /**
   * Cadence for the supervisor's own liveness sweep: recycles a lane that is
   * 'live' (or 'spawning') but whose tmux session has died with no traffic to
   * notice it (idle-lane-died hole the IPC heartbeat can't see — it only pings
   * CONNECTED shims). Default = 4x backoffBaseMs floored at 15s. 0 disables.
   */
  sweepIntervalMs?: number;
  /**
   * Wedge self-heal threshold: a lane that is `live` with an ALIVE tmux but has
   * not ponged for this long has a wedged shim — its socket to the broker is
   * dead (stolen/reconnect-looping with an unverifiable token), so it never
   * re-enters the IPC heartbeat's connected set and would otherwise stay mute
   * forever. The sweep recycles it (kill tmux + respawn with a fresh token).
   * A healthy connected lane pongs every PING_INTERVAL_MS (10s) regardless of
   * claude busyness, so this is a true wedge signal. Default 90s = 3x the IPC's
   * 30s connected-wedge window, so the IPC heartbeat handles still-connected
   * lanes first and the sweep only mops up the orphans-not-in-conns.
   */
  staleLanePongMs?: number;
  /**
   * Post-wake reconnect window. After a suspend gap (laptop sleep), every lane's
   * pong timestamp is frozen — not a wedge, just a paused clock — and the shims need
   * a beat to reconnect + pong. For this long after a gap the sweep SKIPS the wedge
   * recycle (so a fleet of reconnecting lanes isn't mass-recycled, the 2026-06-12
   * incident), but it does NOT touch the real pong age — so a lane whose shim is
   * genuinely dead is still recycled once the window passes, even across the repeated
   * gaps of a notebook that keeps sleeping (T1a). Default 30s; must be < staleLanePongMs.
   */
  suspendGraceMs?: number;
  /**
   * Conn-count watchdog grace. A `live` lane whose shim socket dropped
   * (connected===false via markDisconnect) is recycled by the sweep once it has
   * been disconnected for this long — even if its pong is still within
   * staleLanePongMs (the live `general`-lane mute: conn=0 but pong looked fresh,
   * so the pong-age wedge + fleet/REST watchdogs all missed it). conn=0 is harder
   * evidence than a pong clock. The short grace tolerates a transient reconnect
   * flap. Default 30s; should be < staleLanePongMs so it catches the fresh-pong case.
   */
  connLostGraceMs?: number;
  /**
   * Reap (kill tmux + drop the registry entry) a lane with no USER activity (no
   * inbound) for this long. Reclaims abandoned-conversation lanes so a long-lived
   * daemon doesn't accumulate idle claude processes. A reaped lane cold-starts on
   * the next inbound, so reaping is invisible to the user. Checked on the sweep
   * cadence. Default 1 hour; 0 disables. NOT bumped by heartbeat pongs.
   */
  idleReapMs?: number;
  /** Real-work idle allowance, not unanswered age. Boot/oldest-row grace avoids
   *  killing a newly requested turn. Default 10 min; 0 disables. */
  replySlaMs?: number;
  /** Explicit agent egress grace, including work before a follow-up; broker
   *  notices never count. Default 10 min; 0 disables the extra hold. */
  replyProgressGraceMs?: number;
  /**
   * Reply-SLA N-cap: after this many consecutive SLA recycles of the SAME owed
   * row (one that never becomes answered), give up — alert once + stop recycling —
   * instead of looping forever. A counter immune to the stable-reset that clears
   * `failures` and defeats the breaker (2026-07-09 incident: 99 recycles / 8 h).
   * Default 5.
   */
  slaMaxRecycles?: number;
  /**
   * Phase B: if the SLA breach finds an interactive selector, arm a relay
   * (don't recycle yet) and wait for the human to answer. If no answer arrives
   * within this many ms, fall back to recycling. Default 10 min (600_000).
   */
  relayBoundMs?: number;
  /** Epoch-ms of the oldest open inbox row for a session, or null. Injected from
   *  ipc's inbox (unansweredSince). The supervisor is otherwise DB-free. */
  oldestUnansweredAt?: (sessionKey: string) => number | null;
  owedSeq?: (sessionKey: string) => number | undefined;
  taskRecoveryContext?: (sessionKey: string, seq: number) => { taskId: string; revision: number; status: string; nextStep: string; continuationCount: number } | undefined;
  /** The oldest open row's chat_id, for naming the target chat in the
   *  reply-egress nudge text. Injected from inbox (unansweredSince). Optional —
   *  without it the nudge omits the chat_id. */
  owedChatId?: (sessionKey: string) => string | null;
  /** Mark every owed (pending/delivered) row of a session answered and return how
   *  many it closed. Injected from inbox (quarantineOwed). The usage-policy guard
   *  needs it BEFORE resetting: a fresh session replays owed rows, so without it
   *  the reset would re-deliver the very message that got refused. Optional —
   *  unwired, a refusal holds instead of resetting (fail-safe). */
  quarantineOwed?: (sessionKey: string) => number;
  /**
   * Unknown-error recovery ladder (2026-09-28): send ONE benign request ("reply
   * OK") to `model` (a wire id; undefined = the lane's default) over the lane's
   * own transport. "ok" = 2xx, "fail" = the upstream refused or errored,
   * "unavailable" = the probe could not run at all. It answers the one question
   * no error text can: is it the row, or is it upstream? The owed message never
   * goes into it. Optional — unwired, the SLA keeps its plain N-cap give-up.
   */
  canaryProbe?: (model: string | undefined) => Promise<"ok" | "fail" | "unavailable">;
  /**
   * Hop return (2026/10/04): how often an idle lane still on a modelHop fallback
   * canaries its own model, and recycles back once it answers. Default 300_000;
   * 0 disables. Needs canaryProbe — unwired, a hop stays until the next respawn.
   */
  hopReturnProbeMs?: number;
  /** Epoch-ms of the last outbound this lane actually SENT in a chat, or null.
   *  Injected from inbox (lastOutbound). Durable, unlike `entry.lastEgressAt`,
   *  which a daemon restart wipes while the owed row survives. Optional — with
   *  no injection the reply-egress nudge behaves exactly as it did before. */
  lastOutboundAt?: (sessionKey: string, chatId: string) => number | null;
  /**
   * Reply-egress nudge (spec 2026-07-18): when the SLA trips but the transcript
   * ADVANCED after the owed message arrived (claude worked on it — likely answered
   * in bare text without calling the reply tool), type a reminder into the pane
   * instead of recycling. At most nudgeMaxCount nudges per owed row, spaced
   * nudgeCooldownMs apart; then the normal recycle + N-cap path takes over.
   * Defaults: 2 nudges, 120s cooldown.
   */
  nudgeMaxCount?: number;
  nudgeCooldownMs?: number;
  /**
   * How often to poke a lane that the SLA is HOLDING because the pane shows an
   * upstream block (529 / 429 / logged out). The hold is self-clearing only when
   * the block stops RENDERING — but paneUpstreamBlock reads the tail of an IDLE
   * pane, and an idle lane emits nothing, so a 529 that has long since passed
   * upstream keeps the lane held with nobody retrying (Claude Code does not
   * retry the failed turn; it drops back to the prompt). Poking makes a
   * recovered upstream self-heal instead of waiting for the next inbound.
   * Never recycles. Default 3 min; 0 disables (pure hold, pre-2026-08-24).
   */
  upstreamHoldRetryMs?: number;
  /**
   * Ceiling for the exponential backoff on that poke (2026-08-24). Recovery is
   * usually ~3 min, but a real capacity outage runs far longer, and poking a
   * still-overloaded upstream every 3 min for an hour is just noise that also
   * burns a turn each time. So the wait DOUBLES after every failed poke —
   * 3 → 6 → 10 → 10 … capped here — and resets the moment a new owed row
   * appears. Values below upstreamHoldRetryMs are ignored.
   *
   * Default 10 min, NOT 30 (revised the same day, after the first live outage).
   * 30 min made the curve reach a 24-minute gap by poke #4, and from a phone a
   * channel that says nothing for 24 minutes is indistinguishable from a dead
   * lane. A poke is cheap; looking dead is not. Cap the wait below human
   * patience, not just below the upstream's rate limit.
   */
  upstreamHoldRetryMaxMs?: number;
  /**
   * How many pokes an "unknown" upstream block may survive before the SLA stops
   * holding it and lets the normal nudge/recycle path take over (2026-08-24).
   *
   * The unknown tier exists so the NEXT unrecognised error is not misread as a
   * wedge, the way 529 was. But it is a guess: a lane that merely ended its turn
   * on a tool error ("Error: file not found") renders the same shape, and that
   * lane really does want a recycle. So unknown gets the benefit of the doubt for
   * a bounded time only — each poke is itself a re-ask, so a lane that CAN answer
   * usually does so within the first one. Named kinds (529 / auth / rate-limit)
   * are exempt: those are proven, and recycling them is known to make it worse.
   *
   * Default 3 pokes (~19 min at the default backoff). 0 disables the unknown
   * hold entirely — the tier still classifies, but the SLA ignores it.
   */
  unknownHoldMaxPokes?: number;
  /** Hold the nudge while a lane is this fresh from (re)spawn — a resumed lane's
   *  transcript/owed rows are pre-kill-old, so the SLA can otherwise nudge a lane
   *  that is still booting/replaying (the REPLAY markers already instruct it).
   *  Default 180s. */
  nudgeBootGraceMs?: number;
  /** Wait this long after a relayed/nudged send-keys before capture-verifying the
   *  composer emptied (the TUI needs a beat to consume Enter). Default 600ms;
   *  tests set 0. */
  relayVerifyDelayMs?: number;
  /**
   * Injectable pane-text source for the reply-SLA selector check. In production,
   * defaults to calling `tmuxCapturePane`. Tests inject a fixed string so they
   * can drive the selector branch without encoding pane text in the fake spawn.
   */
  capturePaneText?: (tmuxName: string) => string;
  /**
   * Injectable send-keys executor. In production, defaults to calling the real
   * tmux send-keys subcommands. Tests inject a recorder so they can assert the
   * exact keys (and enter flag) sent without touching a real tmux.
   * Return false when the tmux layer failed to type (#75) — the relay must then
   * KEEP its armed state and report failure instead of closing the inbox row on
   * an answer that never reached the pane. A void return counts as success
   * (keeps existing test recorders valid).
   */
  sendKeys?: (tmuxName: string, keys: string, opts: { enter: boolean }) => boolean | void;
  /** Post a language-neutral symbol status to the lane's channel (egress). */
  onStatus?: (sessionKey: string, text: string) => void;
  /** 共用 editable activity surface；pending 同 post-final 狀態互相交接，null 清除。 */
  onWorking?: (sessionKey: string, text: string | null, owner: "working" | "pending") => void;
  /** Transcript mtime younger than this = active work. Default 45s. */
  workingActiveWindowMs?: number;
  /** Busy must sustain this long before the ⏳ posts. Must be ≥ the active window
   *  so a plain turn-end transcript tail can never fire. Default 45s. */
  workingGraceMs?: number;
  /** Quiet must sustain this long before the ⏳ clears. Default 60s. */
  workingQuietMs?: number;
  /** Min gap between burst posts (message-churn bound for a flapping lane).
   *  Not stamped on an inbound handoff. Default 120s. */
  workingMinGapMs?: number;
  /** 每次 spawn 讀 keychain，經短命 private handoff 交畀 pane；讀唔到仍沿用 OAuth fallback。 */
  laneApi?: { baseUrl: string; keychainService: string };
  laneProviders?: LaneProviderMap | (() => LaneProviderMap | undefined);
  acpSettings?: AcpRuntimeSettings | (() => AcpRuntimeSettings | undefined);
  /** Injectable keychain reader (tests). Default shells out to
   *  `security find-generic-password -w`. Null/empty = read failed. */
  readKeychainSecret?: (service: string) => string | null;
  /**
   * Post a selector prompt as interactive buttons to the lane's channel. Called
   * when an SLA breach finds a structured selector (numbered-menu, y/n, Enter).
   * If provided and the pane has parseable options, this is called instead of
   * onStatus so the user can answer by clicking a button.
   */
  onPrompt?: (sessionKey: string, promptText: string, options: SelectorOption[], armedAt: number) => void;
  onAlert?: (sessionKey: string, msg: string) => void;
  /**
   * Idle context-relief cycle (spec 2026-08-05): a live, healthy lane that owes
   * nothing, has been idle ≥ idleMs, whose pane footer shows ≥ contextPct
   * "% context used", and whose last relief cycle is ≥ minGapMs ago gets a
   * distill inbound injected (flush the important stuff to memory); once that
   * row is ANSWERED the lane is reset (fresh session id — a recycle's --resume
   * would keep the bloated context). A distill unanswered past distillTimeoutMs
   * aborts the cycle (alert, no reset). The whole feature is inert unless
   * injectRelief + reliefRowAnswered + oldestUnansweredAt are all wired.
   */
  contextRelief?: {
    enabled?: boolean;
    idleMs?: number;
    contextPct?: number;
    minGapMs?: number;
    distillTimeoutMs?: number;
    /** Alert on Claude Code's "Autocompact is thrashing" banner. Default true. */
    thrashAlert?: boolean;
    /** Auto-reset a lane whose autocompact has been thrashing continuously for
     *  this long. 0 disables (alert only). Default 10 min. */
    thrashResetMs?: number;
  };
  /**
   * Inject the distill inbound through the broker's normal durable-inbox path
   * (ipc.sendInbound — dedup'd on `dedupId`, lazy lane handling, ordered
   * replay). Returns the inbox row, or null when injection isn't possible
   * (ipc not up yet / the lane has no chat route) — the cycle then retries on a
   * later sweep. Injected from start.ts; the supervisor stays DB-free.
   */
  injectRelief?: (
    sessionKey: string,
    cwd: string,
    content: string,
    dedupId: string,
  ) => Promise<{ seq: number; inserted: boolean } | null>;
  /** Whether inbox row `seq` (the injected distill) is answered. Injected from
   *  start.ts (getRow state check); the supervisor stays DB-free. */
  reliefRowAnswered?: (seq: number) => boolean;
  /**
   * Fleet-IPC watchdog threshold: if NO lane has ponged for this long (whole-fleet
   * silence — the sleep/wake or dead-IPC-server signature that per-lane recycle
   * can't fix because respawns just re-fail into the same dead IPC), fire
   * `onFleetSilence`. Default 5 min; 0 disables. Distinct from `staleLanePongMs`
   * (one wedged lane) — this is the whole fleet going dark at once.
   */
  fleetSilenceMs?: number;
  /**
   * Fired once when the whole fleet has been silent past `fleetSilenceMs`. start.ts
   * wires this to process.exit(1) so launchd respawns a clean daemon (mirrors the
   * REST watchdog's self-recovery). Optional.
   */
  onFleetSilence?: () => void;
  /** Absolute path to the tmux binary. Defaults to resolveTmuxBin() (env HERMES_TMUX_BIN, then the first Homebrew/system path that exists). */
  tmuxBin?: string;
  /**
   * Signal a pid — or, with a NEGATIVE pid, a whole process group. Defaults to
   * process.kill (errors swallowed: reaping is best-effort). Injected so tests
   * can observe the orphan reap without signalling real processes.
   */
  killPid?: (pid: number, signal?: NodeJS.Signals) => void;
  /**
   * Snapshot the host process table (pid, ppid, pgid, command). Defaults to one
   * `ps -axww` call. A lane teardown uses it to find every command the lane's
   * claude spawned, and the memory guard uses it to find Claude-spawned command
   * trees. Injected so tests never read — let alone signal — real processes.
   */
  listProcesses?: () => ProcRow[];
  /**
   * Memory footprint in bytes for each of these pids (a missing pid = gone).
   * Defaults to `top -l 1 -stats pid,mem` — top's MEM (phys_footprint), NOT ps
   * RSS: on 2026-09-24 the runaway greps showed 1–9 MB RSS while top put them at
   * 6–18 GB each, so an RSS check would have seen nothing. Injectable for tests.
   */
  readProcessMemory?: (pids: number[]) => Map<number, number>;
  /**
   * Memory guard: once a minute, SIGKILL any command tree a claude on this host
   * spawned (a Bash-tool command and everything under it — including a tree
   * whose claude is already gone) whose combined footprint exceeds this many
   * bytes, then fire onAlert. 0 / absent = off (the default, so tests and
   * non-mac hosts never reap); start.ts turns it on. Added after 2026-09-24,
   * when orphaned greps grew to 6–18 GB each, pushed the mini into 11 GB of
   * swap and starved the daemon long enough to wedge-recycle 14 lanes twice.
   */
  memGuardBytes?: number;
  /**
   * Path to the `claude` binary the lane runs. Defaults to "claude" (resolved
   * via PATH inside tmux). Exposed mainly so tests can point at a fake.
   */
  claudeBin?: string;
  /**
   * Model + effort the lane spawns at (from settings). Without these a lane ran
   * claude's DEFAULT model/effort, NOT the daemon's configured opus/max — broker
   * lanes were silently weaker than the metered `claude -p` path. Empty = omit
   * the flag (claude default). "glm" model is omitted (routes via a separate API).
   */
  model?: string;
  effort?: string;
  /**
   * Fallback chain a lane switches to when its primary model is overloaded or
   * unavailable (Anthropic 529 / quota). Real model ids, tried in order, and
   * they may be NON-Anthropic ones served by `laneApi` — see
   * src/broker/lane-fallback.ts for how a foreign id is reached. Unset/empty =
   * previous behaviour: an upstream-blocked lane just holds. Spawn-time config,
   * so a recycle is enough to apply a change.
   */
  fallbackChain?: string[];
  /** 每次 spawn / hop-return 都讀最新 mapping；live lane 保留 spawn 時嘅 plan。 */
  modelMapping?: Readonly<Record<string, string>> | (() => Readonly<Record<string, string>> | undefined);
  /**
   * Allowlisted channel plugin id the lane launches as `--channels plugin:<id>`.
   * Its server.ts is masqueraded to our channel-shim by installChannelShim().
   * Default "discord@claude-plugins-official". Using an allowlisted name avoids
   * the interactive --dangerously-load-development-channels confirmation prompt.
   */
  channelPlugin?: string;
  /**
   * Per-lane MCP diet (context-floor item 1), keyed by the lane's cwd — the same
   * key space as discord.channelDirectories / telegram.groupDirectories. A lane
   * whose cwd maps to `true` spawns with `--strict-mcp-config` plus an
   * --mcp-config naming ONLY the channel server, cutting ~50 tools out of its
   * context floor while keeping `reply`/`progress` alive.
   *
   * Opt-IN, one cwd at a time, and deliberately with no wildcard: lanes that live
   * on gmail / browser-pool / n8n are useless without them, and the failure is
   * silent (see buildChannelOnlyMcpConfig), so the blast radius of a wrong guess
   * must stay at exactly one lane. Default {} — nobody is strict.
   */
  strictMcpConfig?: Record<string, boolean>;
  /**
   * Per-cwd model/effort override, consulted at EVERY spawn (hence a function,
   * not a snapshot map): `/model` and `/effort` write the override to disk and
   * recycle the lane, and the respawn must see the new value without a daemon
   * restart. Returning undefined — the default — leaves the lane on the global
   * `model`/`effort` above. See src/broker/lane-overrides.ts.
   */
  laneOverrides?: (cwd: string) => { model?: string; effort?: string } | undefined;
  /**
   * Override the on-disk registry path (tests inject a tmpdir). Falls back to
   * $HERMES_SESSION_REGISTRY, then sessionRegistryFile().
   */
  registryPath?: string;
  /**
   * Injectable tmux runner — defaults to a real spawnSync of the tmux binary.
   * Tests stub this to assert the spawn argv without launching a real claude
   * (whose --dangerously-load-development-channels confirmation prompt is
   * interactive and would block).
   */
  spawn?: (bin: string, args: string[], opts: { cwd?: string; env?: Record<string, string> }) => TmuxResult;
  /** Clock injection for deterministic backoff/stability tests. Defaults to Date.now. */
  now?: () => number;
  /**
   * Injectable transcript-existence probe (resume vs fresh-session decision).
   * Defaults to the real on-disk check; tests stub it to drive the
   * resume-crash fallback deterministically.
   */
  claudeSessionExists?: (cwd: string, uuid: string) => boolean;
  /** Injectable transcript-mtime probe for idle-reap/context relief, not reply-SLA. */
  transcriptMtimeMs?: (cwd: string, uuid: string) => number | null;
  /** Injectable newest main-chain model/tool activity probe (epoch-ms or null).
   *  Default tail-reads at most 512 KiB; queue/bookkeeping writes are ignored. */
  transcriptWorkMs?: (cwd: string, uuid: string) => number | null;
  /** Injectable "when did claude last write PROSE?" probe (epoch-ms or null).
   *  Default = tail-read of the lane's .jsonl. The reply-SLA uses this, not the
   *  mtime above, to decide whether an owed row was already answered — an
   *  autocompact write bumps the mtime but produces no assistant text. */
  transcriptAssistantTextMs?: (cwd: string, uuid: string) => number | null;
  /** Injectable "did the lane's MCP client reject our notification?" probe.
   *  Default = the real read of the client's MCP log. Tests stub it because the
   *  real one resolves an absolute path under the operator's own cache dir. */
  laneProtocolError?: (cwd: string, sinceMs: number) => UpstreamBlock | null;

  /**
   * Why is a stuck owed row stuck — did the model ever SEE it?
   *
   * `delivered_at` only records that the MCP client acked the frame, and a
   * client acks a notification it then discards. So "delivered but never
   * answered" has two completely different causes, and until now the give-up
   * alert could not tell an operator which one they were looking at:
   *
   *   - the frame never reached the model  → a recycle DOES fix it (replayFor
   *     re-sends `delivered` rows on spawn), so the recycles were right
   *   - the model saw it and stayed silent → a recycle will not help; the lane
   *     is wedged somewhere the transport cannot explain
   *
   * Returns a short clause appended to the alert, or null for "no verdict" —
   * which is the honest answer whenever this machine has no logs covering the
   * row. Consulted ONLY on the give-up alert (once per stuck row), never on the
   * 30s sweep, because it reads the client's log directory.
   */
  deliveryVerdict?: (cwd: string) => string | null;
}

const SAFETY_REFUSAL_LINE = "API Error: 400 This content was flagged for possible cybersecurity";

type SafetyHold = {
  owedAt: number | null;
  line: typeof SAFETY_REFUSAL_LINE;
  lastRefusal: string | null;
};

export interface SessionSupervisor {
  isSafetyRefusalHeld(sessionKey: string, rowCreatedAt?: number): boolean;
  ensureSession(sessionKey: string, cwd: string): Promise<void>;
  /**
   * Recycle a lane. `manual=true` (operator `/discord recycle`) clears the
   * breaker + backoff and respawns immediately; the default (automatic,
   * heartbeat-driven) accounts the recycle as a failure (backoff + breaker).
   */
  recycleSession(sessionKey: string, reason: string, manual?: boolean): Promise<void>;
  /**
   * Operator `/reset` (and the context-relief cycle): abandon the lane's current
   * transcript and start a clean conversation. Mints a fresh random session uuid
   * into the entry's freshSessionId (so the respawn starts a brand-new claude
   * session instead of --resume'ing the old transcript — history is
   * intentionally dropped), then manually recycles the lane (clears breaker +
   * backoff, respawns immediately). `reason` defaults to the operator form;
   * automated callers pass their own so the #84 tally buckets honestly.
   * No-op for an unknown lane.
   */
  resetLane(sessionKey: string, reason?: string): Promise<void>;
  mintToken(sessionKey: string): string;
  verifyToken(sessionKey: string, token: string): boolean;
  markPong(sessionKey: string): void;
  /**
   * Tell the supervisor the shim's IPC socket dropped (ipc removed it from its
   * `conns` map). Marks the lane connected=false + stamps lastDisconnectAt so the
   * sweep's conn-count watchdog can recycle it after connLostGraceMs even if its
   * pong is still fresh. No-op for an unknown lane.
   */
  markDisconnect(sessionKey: string): void;
  /**
   * Bump the lane's activity clocks from EGRESS (reply/progress). This keeps both
   * idle-reap and the bounded reply-SLA progress grace away from a healthy long
   * turn. Deliberately NOT driven by pong: pongs continue while truly idle.
   */
  markActivity(sessionKey: string): void;
  get(sessionKey: string): SessionEntry | undefined;
  list(): SessionEntry[];
  /**
   * Run one liveness sweep now: idle-reap, recycle lanes whose tmux died, and
   * recycle `live` lanes whose shim has gone silent (wedge self-heal). Normally
   * driven by the internal timer; exposed so it can be triggered deterministically.
   */
  sweep(): Promise<void>;
  shutdown(): Promise<void>;
  /**
   * Phase B relay: if the lane is `live` and has a `relayPending` (SLA breach at
   * an interactive prompt), type `text` into its tmux pane via send-keys and clear
   * the relay flag. Returns true if the answer was typed (ipc must then close the
   * inbox row so it does not replay). Returns false if no relay is pending, the
   * lane is unknown/not-live, the tmux is gone, the send-keys layer failed (#75),
   * or `rowCreatedAt` predates the arming (#70: a hello-replay of the lane's own
   * owed question — or any queued OLDER row — must never be typed into the prompt
   * as if it were the human's answer).
   */
  tryRelayInbound(sessionKey: string, text: string, rowCreatedAt?: number): boolean;
  /**
   * Phase B relay — button-path: send an exact key sequence (and optionally
   * Enter) into the lane's tmux pane and clear the relay flag. Used by the
   * Discord button handler after the user clicks a button from the selector
   * prompt. Returns true if the send succeeded (the ipc must then close the
   * inbox row). Returns false if no relay is pending, the lane is unknown/
   * not-live, or the tmux is gone.
   *
   * CRITICAL semantics:
   *   enter=false → NO Enter is sent (numbered-menu digit self-confirms).
   *   keys="" + enter=true → ONLY Enter is sent (no -l flag to tmux).
   */
  relaySelectorKeys(sessionKey: string, keys: string, enter: boolean, armedAt?: number): boolean;
  /**
   * Capture the current pane contents of a live lane's tmux session. Returns null
   * if the lane is unknown, not live, or the tmux session is gone. Used by
   * /peek and /watch slash commands to snapshot the terminal.
   */
  capturePane(sessionKey: string): string | null;
  /**
   * Boot-time prompt surfacing (2026-08-23 #browser-pool incident). A cold-spawned
   * lane can land straight in Claude Code's "Is this a project you trust?" menu:
   * with no TTY nobody presses a key, the shim never says hello, and EVERY existing
   * watchdog is blind to it — the reply-SLA path needs a `live` lane with an OWED
   * row, and at boot the row is still `pending`. Meanwhile the connect-timeout
   * recyclers just respawn into the same dialog, forever.
   *
   * Capture the pane once and, if it is sitting at an interactive selector, arm the
   * relay and surface it through the SAME onPrompt/onStatus egress the SLA sweep
   * uses (Discord buttons, Telegram text). Returns true when a prompt was surfaced,
   * so the caller can say something actionable instead of a dry saved-ack. Safe to
   * call repeatedly: a lane that is already armed returns true without re-posting.
   */
  surfaceInteractivePrompt(sessionKey: string): boolean;
  /**
   * #84: snapshot of the recycle-reason tally (bucket → count) since boot —
   * in-memory evidence for the layer-rationalization work (which recycle
   * MECHANISMS actually fire, and how often each fires uniquely). Reset on
   * restart; the durable sink is the daemon log. Exposed for a future /status.
   */
  recycleTally(): Record<string, number>;
}

const DEFAULT_BACKOFF_BASE_MS = 1000;
const DEFAULT_BACKOFF_MAX_MS = 30_000;
const DEFAULT_STABLE_RESET_MS = 60_000;
const DEFAULT_BREAKER_THRESHOLD = 5;
// After the breaker opens, the next inbound past this cooldown gets ONE half-open
// auto-retry — so a transient failure storm (e.g. a network wedge) can't mute a
// channel permanently until an operator runs /discord recycle.
const DEFAULT_BREAKER_COOLDOWN_MS = 5 * 60_000;
// Generous enough to cover resuming a large (multi-MB) session under load — the
// old 30s recycled legitimately-booting lanes mid-resume (esp. when a /compact
// ran concurrently). Tunable via discord.connectTimeoutSeconds.
const DEFAULT_CONNECT_TIMEOUT_MS = 120_000;
const DEFAULT_SWEEP_INTERVAL_MS = 30_000;
// 3x the IPC heartbeat's connected-wedge window (MAX_MISSED_PONGS * PING_INTERVAL_MS
// = 30s): the IPC handles still-connected wedged lanes; the sweep mops up the
// orphans that fell out of `conns` (can't re-hello) after a longer grace.
const DEFAULT_STALE_LANE_PONG_MS = 90_000;
const DEFAULT_IDLE_REAP_MS = 60 * 60_000; // 1 hour of no user activity → reap
const DEFAULT_FLEET_SILENCE_MS = 5 * 60_000; // no pong from ANY lane this long → exit for a clean respawn
const DEFAULT_SUSPEND_GRACE_MS = 30_000; // post-wake reconnect window before the wedge recycle re-arms
const DEFAULT_CONN_LOST_GRACE_MS = 30_000; // how long a dropped shim socket may stay disconnected before the conn-count recycle
const DEFAULT_SLA_MAX_RECYCLES = 5; // give up SLA-recycling a forever-owed row after this many (don't loop infinitely)
const MEM_GUARD_INTERVAL_MS = 60_000; // memory guard runs at most once a minute (the sweep ticks every 30s; top costs ~0.3s)
/**
 * tmux is RESOLVED, never hard-coded. Homebrew's prefix is /opt/homebrew on
 * Apple Silicon but /usr/local on Intel, so a fixed "/opt/homebrew/bin/tmux"
 * makes EVERY lane spawn fail on an Intel Mac: spawnSync hits ENOENT, which
 * surfaces as `status: undefined` + empty stderr, i.e. the misleading log line
 * "tmux new-session exited undefined", then a circuit breaker after 5 tries.
 * (Observed live on the Intel iMac lane host, 2026-08-19.)
 *
 * Order: explicit env override -> both Homebrew prefixes -> Apple's stock
 * /usr/bin/tmux -> bare "tmux" so PATH still gets a chance.
 */
function resolveTmuxBin(): string {
  const override = process.env.HERMES_TMUX_BIN?.trim();
  if (override) return override;
  for (const candidate of ["/opt/homebrew/bin/tmux", "/usr/local/bin/tmux", "/usr/bin/tmux"]) {
    if (existsSync(candidate)) return candidate;
  }
  return "tmux";
}
const DEFAULT_TMUX_BIN = resolveTmuxBin();

/**
 * On-disk path for the persisted session registry. Deliberately distinct from
 * `daemons.json` (daemon-registry.ts) and `sessions.json` (thread sessions) to
 * avoid clobbering either.
 */
export function sessionRegistryFile(cwd?: string): string {
  return join(hermesDir(cwd ?? process.cwd()), "broker-sessions.json");
}

/**
 * tmux session names cannot contain ':' (it is the window/pane addressing
 * separator in `tmux -s`). We map ':' -> '-', prefix `hermes-`, and append a
 * short hash of the RAW sessionKey. The readable part stays human-friendly for
 * `tmux attach`, while the hash suffix makes the mapping provably injective for
 * ANY key shape — it no longer relies on the source alphabet never containing a
 * '-' (e.g. a future source label like "x-y" would otherwise collide with a
 * ':'->'-' substitution). The reverse map is kept in SessionEntry.tmuxName.
 */
export function sanitizeTmuxName(sessionKey: string): string {
  const safe = sessionKey.replace(/[^A-Za-z0-9_-]/g, "-");
  const tag = createHash("sha256").update(sessionKey).digest("hex").slice(0, 8);
  return `hermes-${safe}-${tag}`;
}

function defaultShimPath(): string {
  // sessions.ts lives at src/broker/sessions.ts; the shim at src/shim/channel-shim.ts.
  return join(dirname(import.meta.dir), "shim", "channel-shim.ts");
}

/**
 * Masquerade install: overwrite the allowlisted channel plugin's `server.ts`
 * with our channel-shim so `claude --channels plugin:<pluginId>` runs the shim
 * under an allowlisted name — no interactive --dangerously-load-development-
 * channels confirmation prompt (which would wedge a headless lane). Idempotent;
 * call at broker bring-up so the masqueraded shim tracks the repo copy. Backs up
 * the vendor original ONCE to `server.ts.orig-backup`. Returns the installed
 * path, or null if the plugin isn't cached on this machine.
 */
export function installChannelShim(
  shimPath: string = defaultShimPath(),
  pluginId = "discord@claude-plugins-official",
  home: string = pluginHome(),
): string | null {
  const dir = channelPluginDir(pluginId, home);
  if (!dir) return null;
  const target = join(dir, "server.ts");
  const backup = `${target}.orig-backup`;
  if (!existsSync(backup)) copyFileSync(target, backup);
  copyFileSync(shimPath, target);
  for (const name of ["completion-verifier.ts", "transcript-evidence.ts", "task-stop-policy.ts"]) {
    copyFileSync(join(dirname(shimPath), name), join(dir, name));
  }
  return target;
}

/**
 * Short content hash of the channel shim a lane on THIS machine actually loads.
 *
 * Not a git sha on purpose. `installChannelShim()` copies the repo's shim into
 * the plugin cache at broker bring-up and every lane re-reads that copy at
 * spawn, so the cache can be ahead of a boot (a hot-patch) or behind the repo
 * (a checkout that never restarted). The installed bytes are the only thing
 * that answers "is this machine running the fix?", which is the single question
 * a schema-mismatch alert has to answer.
 */
export function installedShimSha(home: string = pluginHome()): string {
  try {
    const dir = channelPluginDir("discord@claude-plugins-official", home);
    if (!dir) return "none";
    const hash = createHash("sha256");
    for (const name of ["server.ts", "completion-verifier.ts", "transcript-evidence.ts", "task-stop-policy.ts"]) {
      hash.update(name).update("\0").update(readFileSync(join(dir, name))).update("\0");
    }
    return hash.digest("hex").slice(0, 8);
  } catch {
    return "unknown";
  }
}

/**
 * Where the plugin cache lives. HOME first so a test (or a lane running under a
 * different HOME) resolves the shim and the strict lane's --mcp-config to the SAME
 * tree; homedir() reads the passwd entry and would ignore that.
 */
function pluginHome(): string {
  return process.env.HOME ?? homedir();
}

/**
 * Resolve the on-disk dir of an installed channel plugin: the HIGHEST version dir
 * that actually ships a server.ts. A plain string .sort() orders lexicographically,
 * so '10.0.0' < '9.0.0' and we'd pick the stale 9.x dir while claude loads 10.x —
 * hence compareVersionDirs. Shared by installChannelShim (which overwrites that
 * server.ts with our shim) and buildChannelOnlyMcpConfig (which points a strict
 * lane's --mcp-config at the same dir), so the two can never disagree about WHICH
 * copy of the plugin a lane ends up running. Null if the plugin isn't cached here.
 */
export function channelPluginDir(
  pluginId = "discord@claude-plugins-official",
  home: string = pluginHome(),
): string | null {
  const [name, marketplace] = pluginId.split("@");
  if (!name || !marketplace) return null;
  const base = join(home, ".claude", "plugins", "cache", marketplace, name);
  if (!existsSync(base)) return null;
  const versions = readdirSync(base)
    .filter((v) => existsSync(join(base, v, "server.ts")))
    .sort(compareVersionDirs);
  const ver = versions[versions.length - 1];
  return ver ? join(base, ver) : null;
}

/**
 * Build the channel-ONLY MCP config that a `strictMcpConfig` lane runs with, as
 * a JSON string. Returns null when it can't be built — the caller then passes
 * NEITHER flag (fail-open: a fat lane beats a mute one).
 *
 * Why this exists: `--strict-mcp-config` suppresses EVERY MCP server, including
 * the channel plugin's own. Measured on this host 2026-08-15 with two tmux lanes
 * differing only in that flag — control registered 12 servers; bare-strict spawned
 * ZERO MCP children, yet still printed the same "Channels (experimental)" banner.
 * No shim means no `reply` tool: a lane that looks perfectly healthy and can never
 * answer anybody. Adding an --mcp-config naming just the plugin's server brings it
 * back and nothing else — measured side by side: control 9 children vs strict
 * exactly 1 (the shim), and `/mcp` showing a single `discord · ✔ connected ·
 * 10 tools`.
 *
 * The plugin ships its own .mcp.json templated with ${CLAUDE_PLUGIN_ROOT}; claude
 * only expands that for plugin-loaded servers, so resolve it to an absolute path
 * ourselves. We copy the plugin's spec rather than hardcoding an argv so a future
 * plugin release that changes how it starts keeps working.
 */
export function buildChannelOnlyMcpConfig(
  pluginId = "discord@claude-plugins-official",
  home: string = pluginHome(),
): string | null {
  const dir = channelPluginDir(pluginId, home);
  if (!dir) return null;
  try {
    const parsed = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };
    const servers = parsed?.mcpServers;
    if (!servers || typeof servers !== "object" || Object.keys(servers).length === 0) return null;
    return JSON.stringify({ mcpServers: servers }).replaceAll("${CLAUDE_PLUGIN_ROOT}", dir);
  } catch {
    return null;
  }
}

/**
 * Semver-aware comparator for plugin version DIR names. Splits on '.' and
 * compares each component numerically so '10.0.0' sorts ABOVE '9.0.0' (a plain
 * string sort gets this backwards once any component reaches two digits). A
 * component that isn't a pure integer (e.g. a '1.0.0-beta' pre-release tag)
 * falls back to a localeCompare for that position; a shorter version is treated
 * as having implicit 0 components ('1.2' < '1.2.1'). Use with Array.sort to get
 * ascending order — the supervisor takes the LAST (highest) entry.
 */
export function compareVersionDirs(a: string, b: string): number {
  const pa = a.split(".");
  const pb = b.split(".");
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i] ?? "0";
    const sb = pb[i] ?? "0";
    const na = Number.parseInt(sa, 10);
    const nb = Number.parseInt(sb, 10);
    const aNum = /^\d+$/.test(sa);
    const bNum = /^\d+$/.test(sb);
    if (aNum && bNum) {
      if (na !== nb) return na - nb;
    } else {
      const cmp = sa.localeCompare(sb);
      if (cmp !== 0) return cmp;
    }
  }
  return 0;
}

function realSpawn(
  bin: string,
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> },
): TmuxResult {
  const r = spawnSync(bin, args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: r.status,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
  };
}

/** One row of the host process table — see `listProcesses`. */
export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
}

/**
 * Parse `ps -axww -o pid=,ppid=,pgid=,command=`. ps escapes a newline inside an
 * argument as `\012`, so every line is exactly one process; a line that doesn't
 * parse is skipped.
 */
export function parsePsTable(stdout: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)(?:\s(.*))?$/.exec(line);
    if (!m) continue;
    rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), command: m[4] ?? "" });
  }
  return rows;
}

function realListProcesses(): ProcRow[] {
  // spawnSync blocks the event loop, so every host probe carries a timeout (a
  // timed-out run comes back with status null = an empty table = no action).
  const r = spawnSync("/bin/ps", ["-axww", "-o", "pid=,ppid=,pgid=,command="], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return [];
  return parsePsTable(r.stdout);
}

const TOP_MEM_UNITS: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

/**
 * Parse `top -l 1 -stats pid,mem` into pid → bytes: skip the summary block down
 * to the `PID MEM` column header, then read rows like `527 9665K` / `8123 12G+`
 * (top appends +/- to a value that moved since its previous sample).
 */
export function parseTopMem(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  let inTable = false;
  for (const line of stdout.split("\n")) {
    if (!inTable) {
      inTable = /^\s*PID\s+MEM\b/.test(line);
      continue;
    }
    const m = /^\s*(\d+)\s+(\d+(?:\.\d+)?)([BKMGT])?[+-]?\s*$/.exec(line);
    if (!m) continue;
    const bytes = Number(m[2]) * (TOP_MEM_UNITS[m[3] ?? "B"] ?? 1);
    if (Number.isFinite(bytes)) out.set(Number(m[1]), Math.round(bytes));
  }
  return out;
}

function realReadProcessMemory(pids: number[]): Map<number, number> {
  const out = new Map<number, number>();
  if (pids.length === 0) return out;
  // One full sample, filtered here: narrowing it with `-pid` saves nothing (on
  // the Air the whole table — all 1044 processes, same count as ps — took
  // ~0.33s) and a pid that exits mid-call can't fail the read.
  const r = spawnSync("/usr/bin/top", ["-l", "1", "-stats", "pid,mem"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 15_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.status !== 0 || typeof r.stdout !== "string") return out;
  const all = parseTopMem(r.stdout);
  for (const pid of pids) {
    const bytes = all.get(pid);
    if (bytes !== undefined) out.set(pid, bytes);
  }
  return out;
}

/**
 * In the command line of the shell every Claude Code Bash-tool call runs in:
 * `/bin/zsh -c source ~/.claude/shell-snapshots/snapshot-zsh-….sh … && eval …`.
 * claude starts each one as its own process-group leader with no tty, which is
 * why killing a lane's pane group never reached them.
 */
const CLAUDE_SNAPSHOT_SHELL = ".claude/shell-snapshots/snapshot-";

function isSnapshotShell(row: ProcRow): boolean {
  return row.command.includes(CLAUDE_SNAPSHOT_SHELL);
}

/** Basename of a ps command line's first word: `/bin/zsh -c …` → `zsh`. */
function argv0Base(command: string): string {
  const argv0 = command.trimStart().split(/\s/, 1)[0] ?? "";
  return argv0.slice(argv0.lastIndexOf("/") + 1);
}

/**
 * A claude process — a lane, or a `claude -p` worker some loop started: argv0's
 * basename is `claude` however it was launched. (Claude's embedded grep/find
 * run the same binary under argv0 `ugrep` / `bfs` / `rg`, so they don't count.)
 */
function isAgent(row: ProcRow): boolean {
  return argv0Base(row.command) === "claude";
}

/**
 * `zsh, ugrep×2` — what a tree is made of, for an operator alert. argv0
 * basenames only, never arguments: a command line can carry a token.
 */
export function argv0Summary(rows: ProcRow[], pids: number[]): string {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const counts = new Map<string, number>();
  for (const pid of pids) {
    const row = byPid.get(pid);
    if (!row) continue;
    const name = argv0Base(row.command).slice(0, 32) || "?";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const parts = Array.from(counts, ([name, n]) => (n > 1 ? `${name}×${n}` : name));
  return parts.length > 8 ? `${parts.slice(0, 8).join(", ")}, …` : parts.join(", ");
}

/**
 * The Bash-tool shells the memory guard measures: a snapshot shell whose nearest
 * ancestor that is itself a snapshot shell or an agent is an agent — or doesn't
 * exist, which is how an ORPHANED command looks once its lane is gone (ppid 1).
 * A snapshot shell under another one is part of that outer command, not a root.
 */
export function claudeCommandTreeRoots(rows: ProcRow[]): number[] {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const roots: number[] = [];
  for (const row of rows) {
    if (!isSnapshotShell(row)) continue;
    let nested = false;
    const seen = new Set<number>([row.pid]);
    let cur = byPid.get(row.ppid);
    // seen-set: pid 0 is its own parent, and a pid reused mid-snapshot could loop.
    while (cur && !seen.has(cur.pid) && !isAgent(cur)) {
      if (isSnapshotShell(cur)) {
        nested = true;
        break;
      }
      seen.add(cur.pid);
      cur = byPid.get(cur.ppid);
    }
    if (!nested) roots.push(row.pid);
  }
  return roots;
}

/**
 * `roots` plus every process under them, from one process-table snapshot. With
 * `stopAtAgents` an agent child is left out together with its subtree: a
 * `claude -p` worker a loop started is a session of its own (hundreds of MB that
 * are not a runaway command), and its Bash calls are roots of their own.
 */
export function descendantPids(
  rows: ProcRow[],
  roots: number[],
  walkOpts: { stopAtAgents?: boolean } = {},
): number[] {
  const children = new Map<number, ProcRow[]>();
  for (const r of rows) {
    if (r.pid === r.ppid) continue;
    const list = children.get(r.ppid);
    if (list) list.push(r);
    else children.set(r.ppid, [r]);
  }
  const out: number[] = [];
  const seen = new Set<number>();
  const queue = [...roots];
  for (let pid = queue.shift(); pid !== undefined; pid = queue.shift()) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    out.push(pid);
    for (const child of children.get(pid) ?? []) {
      if (walkOpts.stopAtAgents && isAgent(child)) continue;
      queue.push(child.pid);
    }
  }
  return out;
}

/** `pid`, its parent, grandparent… up to launchd — never signal any of these. */
function ancestorPids(rows: ProcRow[], pid: number): Set<number> {
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  const out = new Set<number>();
  for (let cur: number | undefined = pid; cur !== undefined && !out.has(cur); cur = byPid.get(cur)?.ppid) {
    out.add(cur);
  }
  return out;
}

const SELECTOR_SIGNATURES: RegExp[] = [
  /❯\s*\d+\./,                         // numbered selector cursor
  /Enter to confirm\s*·\s*Esc to cancel/i,
  /\(y\/n\)[ \t]*$/im,                 // end-of-line anchor prevents mid-scroll false positives
  /Press Enter to continue/i,
  /^[ \t]*1\.[ \t]+Yes[ \t]*\r?\n[ \t]*2\.[ \t]+(No|Not now)\b/m, // adjacent lines, no trailing prose
];

/** A correctly-configured lane never legitimately sits at an interactive TUI
 *  prompt (real questions use the reply tool; AskUserQuestion is disallowed), so
 *  any match is harness noise (upsell / trust-folder / login) worth surfacing. */
/**
 * The composer's current text: the `❯`-line content between the LAST pair of
 * full-width horizontal rules (the input-box borders), or null when that
 * structure isn't visible. A non-empty result after a send-keys submit means
 * the Enter DIDN'T take (the 2026-07-18 relay-swallow bug) — a submitted echo
 * in scrollback never matches because only the final rule pair is read.
 */
export function composerText(paneText: string): string | null {
  const lines = paneText.split(/\r?\n/);
  const ruleIdx: number[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*─{8,}\s*$/.test(lines[i])) ruleIdx.push(i);
  }
  if (ruleIdx.length < 2) return null;
  const a = ruleIdx[ruleIdx.length - 2];
  const b = ruleIdx[ruleIdx.length - 1];
  if (b - a < 2) return null;
  const inner = lines.slice(a + 1, b).join("\n");
  const m = inner.match(/❯\s?([\s\S]*)$/);
  if (!m) return null;
  return m[1].trim();
}

export function hasInteractiveSelector(paneText: string): boolean {
  return SELECTOR_SIGNATURES.some((re) => re.test(paneText));
}

export interface SelectorOption {
  label: string;
  keys: string;
  enter: boolean;
}

/** Matches a single-digit numbered option line (with or without ❯ cursor),
 *  tolerating box-drawing borders around bordered dialogs (`│ ❯ 1. Yes │`). */
const NUMBERED_OPT_RE = /^[ \t]*(?:[│┃][ \t]*)?(❯[ \t]*)?([1-9])\.[ \t]+(.+?)[ \t]*[│┃]?[ \t]*$/;

/** Matches separator / box-drawing lines to exclude from the prompt. */
const SEPARATOR_LINE_RE = /[─-╿]/;

/** How many trailing non-empty pane lines the one-line signatures (press-enter,
 *  y/n) may match against. A LIVE prompt sits at the pane bottom; matching the
 *  whole pane let stale prose ("press Enter to continue" quoted in claude's own
 *  output) hijack a real selector (#74). */
const SIGNATURE_TAIL_LINES = 12;

/** How far above the first option parseSelectorOptions walks looking for the
 *  question text. Bounded so a blank-tolerant walk cannot climb out of the
 *  dialog and glue unrelated chat output onto the prompt. */
const PROMPT_LOOKBACK_LINES = 12;

/** Cap on the surfaced prompt text. Sized well under postSelectorButtons' own
 *  1900-char Discord cap so the question always fits alongside the buttons. */
const PROMPT_MAX_CHARS = 700;

/**
 * Parse a captured tmux pane showing a Claude Code selector into a structured
 * option list for rendering as Discord buttons.
 *
 * Priority (#74): a ❯-cursor-anchored numbered block is the strongest evidence
 * and wins outright — claude's own chat output is full of numbered lists, so an
 * unanchored "first run from 1" scan built buttons out of conversation text.
 * Without a cursor, the one-line signatures are checked against the pane TAIL
 * only, then the LAST contiguous numbered run (closest to the input box) is the
 * fallback.
 *
 * Returns null if no recognisable selector is present.
 * Pure function — no I/O, no side effects.
 */
export function parseSelectorOptions(
  paneText: string,
): { prompt: string; options: SelectorOption[] } | null {
  const lines = paneText.split(/\r?\n/);
  const tailText = lines
    .filter((l) => l.trim())
    .slice(-SIGNATURE_TAIL_LINES)
    .join("\n");

  // Collect every numbered-option-shaped line.
  const optionEntries: Array<{ lineIdx: number; num: number; label: string; cursor: boolean }> = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(NUMBERED_OPT_RE);
    if (m) {
      optionEntries.push({ lineIdx: i, num: parseInt(m[2], 10), label: m[3].trim(), cursor: Boolean(m[1]) });
    }
  }

  // 1. Cursor-anchored numbered block: expand around the ❯ entry while numbers
  //    stay consecutive; valid only if the block reaches down to 1.
  let block: typeof optionEntries | null = null;
  const cursorIdx = optionEntries.findIndex((e) => e.cursor);
  if (cursorIdx >= 0) {
    let start = cursorIdx;
    while (start > 0 && optionEntries[start - 1].num === optionEntries[start].num - 1) start--;
    let end = cursorIdx;
    while (end + 1 < optionEntries.length && optionEntries[end + 1].num === optionEntries[end].num + 1) end++;
    const candidate = optionEntries.slice(start, end + 1);
    if (candidate[0].num === 1) block = candidate;
  }

  if (!block) {
    // 2. "Press Enter to continue" — pane tail only.
    if (/press enter to continue/i.test(tailText)) {
      return {
        prompt: "Press Enter to continue",
        options: [{ label: "Continue ⏎", keys: "", enter: true }],
      };
    }

    // 3. (y/n) at end of a line — pane tail only.
    const ynLineMatch = tailText.match(/^(.*\(y\/n\)[ \t]*)$/im);
    if (ynLineMatch) {
      return {
        prompt: ynLineMatch[1].trim().slice(0, 300),
        options: [
          { label: "Yes", keys: "y", enter: true },
          { label: "No", keys: "n", enter: true },
        ],
      };
    }

    // 4. Fallback: the LAST contiguous run starting at 1 (closest to the input
    //    box — the real selector renders at the bottom; earlier runs are chat).
    let run: typeof optionEntries | null = null;
    let current: typeof optionEntries = [];
    for (const e of optionEntries) {
      if (e.num === 1) {
        current = [e];
      } else if (current.length > 0 && e.num === current[current.length - 1].num + 1) {
        current.push(e);
      } else {
        current = [];
      }
      if (current.length > 0) run = current;
    }
    if (!run) return null;
    block = run;
  }

  // Cap at 9 — a digit keypress selects+confirms; never send trailing Enter
  const capped = block.slice(0, 9);

  // Numbered options ALWAYS have enter:false — a digit keypress already
  // selects+confirms a Claude Code menu; a trailing Enter would mis-fire.
  const options: SelectorOption[] = capped.map((e) => ({
    label: e.label,
    keys: String(e.num),
    enter: false,
  }));

  // Extract prompt from lines immediately above the first option (strip
  // box-drawing borders so a bordered dialog's question survives the walk).
  //
  // A BLANK line must not terminate the walk. Claude Code spaces a dialog's
  // question away from its options ("Detected a custom API key in your
  // environment" ⏎ ⏎ "1. Yes"), so breaking on the first blank dropped the
  // whole question and rendered a bare "Choose an option / Yes / No" with
  // nothing to decide on — 2026-08-29 a custom-API-key prompt was surfaced
  // that way, went unanswered for ~40min because it was unreadable, and the
  // lane burned all 5 spawns into an open circuit breaker. A run of 2+ blanks
  // IS a paragraph break into unrelated pane output, so it still stops the
  // walk once some question text has been collected; a separator (the dialog's
  // own top border) always stops it.
  const firstOptIdx = capped[0].lineIdx;
  const optIdxSet = new Set(capped.map((e) => e.lineIdx));
  const promptParts: string[] = [];
  let blankRun = 0;
  for (let i = firstOptIdx - 1; i >= 0 && firstOptIdx - i <= PROMPT_LOOKBACK_LINES; i--) {
    const line = lines[i]
      .replace(/^[ \t]*[│┃][ \t]?/, "")
      .replace(/[ \t]*[│┃][ \t]*$/, "")
      .trim();
    if (!line) {
      blankRun++;
      if (blankRun >= 2 && promptParts.length > 0) break;
      continue;
    }
    if (SEPARATOR_LINE_RE.test(line)) break;
    blankRun = 0;
    if (optIdxSet.has(i)) continue;
    promptParts.unshift(line);
  }

  // Truncate from the HEAD, not the tail. The walk collects top-down, so the
  // decision-relevant text — a tool description and the question itself ("Do
  // you want to proceed?") — sits at the END, while a long command sits at the
  // start. slice(0, 300) therefore kept the least useful half and threw the
  // question away: 2026-09-05 a bash permission prompt reached Discord as 300
  // chars of raw ffmpeg, truncated mid-path, with no question on it at all,
  // and Benjamin could not tell what he was being asked ("無頭無尾我唔知問乜").
  const joined = promptParts.join(" ").trim();
  const prompt =
    (joined.length > PROMPT_MAX_CHARS ? `… ${joined.slice(-PROMPT_MAX_CHARS)}` : joined) ||
    "Choose an option";

  return { prompt, options };
}

/**
 * Map a raw recycle-reason string to a small, STABLE bucket so slightly-varying
 * reasons (they embed timings, counts, and a "(sweep)" suffix) collapse to one
 * category. The buckets mirror the distinct recycle MECHANISMS — this is the unit
 * the supervisor's recycle tally counts (#84 layer-rationalization evidence: which
 * mechanisms actually fire, and how often each fires UNIQUELY). PURE — no side
 * effects; exported so it can be asserted directly. Match order matters: the most
 * specific markers are tested first (e.g. "missed pong" before "no pong").
 */
export function recycleReasonCategory(reason: string): string {
  const r = reason.toLowerCase();
  // Context-relief resets ride the manual-recycle machinery (resetLane) but are
  // AUTOMATED — tested before the operator bucket so the #84 evidence separates
  // them from real operator /reset actions.
  if (r.includes("context-relief")) return "context-relief";
  // The model_cooldown hop rides the same manual machinery (no backoff, no breaker)
  // and is just as automated; its reason names a model, so it is tested this early.
  // So does the auth_unavailable hop off Claude (2026-09-26).
  if (r.includes("model_cooldown") || r.includes("auth_unavailable")) return "model-hop";
  // The usage-policy auto-reset (2026-09-28) is resetLane too, and just as automated.
  if (r.includes("usage-policy")) return "policy-refusal";
  // The unknown-error recovery ladder (2026-09-28) resets / hops through the same
  // manual machinery; its reasons also say "SLA", so it must be matched first.
  if (r.includes("recovery-ladder")) return "recovery-ladder";
  // Operator-initiated (/reset, /recycle) — kept separate from the automatic
  // watchdog evidence. The tally-increment site also forces this via the `manual`
  // flag; matching the strings here keeps the pure function self-complete.
  if (r.includes("/reset") || r.includes("/recycle") || r.includes("operator") || r.includes("user /")) {
    return "manual";
  }
  if (r.includes("sla")) return "reply-sla"; // "reply-SLA breach (sweep)"
  if (r.includes("relay")) return "relay-timeout"; // "relay prompt unanswered (sweep)"
  if (r.includes("missed pong")) return "heartbeat"; // ipc heartbeat: "silent Ns (>= K missed pongs)"
  if (r.includes("conn lost") || r.includes("disconnected")) return "conn-count"; // "shim disconnected — conn lost (sweep)"
  if (r.includes("no pong") || r.includes("wedged")) return "pong-wedge"; // "shim wedged — no pong (sweep)"
  // Boot-phase failures (the lane never said hello) — mirrors recordFailure's own
  // "boot" classifier: connect timeout / no hello / spawn died / cold-start hang.
  if (
    r.includes("connect timeout") ||
    r.includes("no hello") ||
    r.includes("spawn died") ||
    r.includes("spawn failed") ||
    r.includes("cold-start hang")
  ) {
    return "connect-timeout";
  }
  if (r.includes("tmux session died") || r.includes("tmux gone")) return "tmux-died"; // sweep: tmux died while live
  return "other";
}

/**
 * Cadence at which the sweep emits the recycle-reason tally summary to the daemon
 * log (#84 evidence sink). Piggybacks the existing sweep — no new timer — and only
 * logs when the tally is non-empty. Throttled via the injectable now().
 */
const RECYCLE_TALLY_LOG_INTERVAL_MS = 60 * 60_000; // hourly

// Context-relief defaults (spec 2026-08-05). Overridable via opts.contextRelief;
// config.ts parses the operator-facing settings with the same defaults.
const DEFAULT_RELIEF_IDLE_MS = 3 * 60 * 60_000; // idle this long before relief may trigger
const DEFAULT_RELIEF_CONTEXT_PCT = 65; // pane-footer "% context used" threshold
const DEFAULT_RELIEF_MIN_GAP_MS = 24 * 60 * 60_000; // min gap between cycles on one lane
const DEFAULT_RELIEF_DISTILL_TIMEOUT_MS = 15 * 60_000; // unanswered distill → abort, never reset
const DEFAULT_THRASH_RESET_MS = 10 * 60_000; // continuous thrashing this long → auto-reset (0 = alert only)

/**
 * The distill inbound injected by the context-relief cycle (spec 2026-08-05).
 * Pure — exported for tests. Two constraints shape the wording, both learned
 * the expensive way:
 *
 *  1. The summary MUST go out through the reply tool. Bare assistant text never
 *     closes the inbox row (ghost-answer class, 2026-07-09), so the cycle would
 *     abort on timeout despite the lane having done the work.
 *  2. Because of (1) that reply LANDS IN THE CHANNEL — group channels with third
 *     parties included. So the prompt is English and the reply is pinned to one
 *     short neutral system line: on 2026-08-26 a group saw a full Cantonese
 *     maintenance report addressed to nobody in the room.
 */
export function distillFrame(pct: number): string {
  return [
    `[Context relief] This session is at ${pct}% context. Flush everything worth keeping (decisions, work in progress, open todos, lessons learned) into memory \u2014 write the files the auto-memory way and update the MEMORY.md index.`,
    "[Automated broker context relief. When the flush is done send EXACTLY ONE final reply through the reply tool, and make it this single line and nothing else: `[context relief] flushed N notes to memory` (N = how many memory files you wrote or updated). No summary, no list, no other language \u2014 that line is visible in the channel, which may include people this session has nothing to do with. Plain text is never delivered, so the reply tool is mandatory. A fresh session starts afterwards; memory carries over.]",
  ].join("\n");
}

export function createSessionSupervisor(opts: SessionSupervisorOptions): SessionSupervisor {
  const shimPath = opts.shimPath ?? defaultShimPath();
  const sockPath = opts.sockPath;
  const backoffBaseMs = opts.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS;
  const backoffMaxMs = opts.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS;
  const stableResetMs = opts.stableResetMs ?? DEFAULT_STABLE_RESET_MS;
  const breakerThreshold = opts.breakerThreshold ?? DEFAULT_BREAKER_THRESHOLD;
  const breakerCooldownMs = opts.breakerCooldownMs ?? DEFAULT_BREAKER_COOLDOWN_MS;
  const connectTimeoutMs = opts.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const sweepIntervalMs = opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  const staleLanePongMs = opts.staleLanePongMs ?? DEFAULT_STALE_LANE_PONG_MS;
  const fleetSilenceMs = opts.fleetSilenceMs ?? DEFAULT_FLEET_SILENCE_MS;
  const suspendGraceMs = opts.suspendGraceMs ?? DEFAULT_SUSPEND_GRACE_MS;
  const connLostGraceMs = opts.connLostGraceMs ?? DEFAULT_CONN_LOST_GRACE_MS;
  const onFleetSilence = opts.onFleetSilence;
  // Idle-reap: kill a lane with no user activity for this long (0 = disabled).
  const idleReapMs = opts.idleReapMs ?? DEFAULT_IDLE_REAP_MS;
  const tmuxBin = opts.tmuxBin ?? DEFAULT_TMUX_BIN;
  const laneRunUser = process.env.HERMES_LANE_RUN_USER?.trim() ?? "";
  const laneRunHome = process.env.HERMES_LANE_HOME?.trim() || (laneRunUser ? `/home/${laneRunUser}` : "");
  const laneRunPath = `${laneRunHome}/bin:/home/hermes/.bun/bin:/home/hermes/.npm-global/bin:/usr/local/bin:/usr/bin:/bin`;
  const lanePreserveEnv = [
    "HERMES_BROKER_SOCK",
    "HERMES_SESSION_KEY",
    "HERMES_TOKEN",
    "HERMES_TRANSCRIPT_PATH",
    "DISABLE_AUTOUPDATER",
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "CLAUDE_CODE_DISABLE_THINKING",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
    "CLAUDE_AUTOCOMPACT_PCT_OVERRIDE",
  ].join(",");
  const acpPreserveEnv = [
    "HERMES_BROKER_SOCK",
    "HERMES_SESSION_KEY",
    "HERMES_TOKEN",
    "HERMES_TRANSCRIPT_PATH",
    "DISABLE_AUTOUPDATER",
  ].join(",");
  const killPidFn =
    opts.killPid ??
    ((pid: number, signal: NodeJS.Signals = "SIGKILL") => {
      try {
        process.kill(pid, signal);
      } catch (err) {
        if (laneRunUser && (err as NodeJS.ErrnoException)?.code === "EPERM") {
          spawnSync("sudo", ["-u", laneRunUser, "kill", `-${signal.replace(/^SIG/, "")}`, String(pid)], {
            timeout: 5000,
            env: process.env,
          });
        }
        // ESRCH (already gone) / EPERM (not ours) — reaping is best-effort and
        // must never take the broker down.
      }
    });
  const listProcessesFn = opts.listProcesses ?? realListProcesses;
  const readProcessMemoryFn = opts.readProcessMemory ?? realReadProcessMemory;
  const memGuardBytes = opts.memGuardBytes ?? 0;
  const claudeBin = opts.claudeBin ?? "claude";
  const channelPlugin = opts.channelPlugin ?? "discord@claude-plugins-official";
  // Model/effort the lane runs at. Without these a lane silently ran claude's
  // DEFAULT model + effort instead of the daemon's configured opus/max — the
  // metered path passes them (runner.ts) but the lane never did, so broker lanes
  // were quietly dumber than `claude -p`. glm routes via a separate API, so (like
  // the metered path) we don't pass --model for it — applied to the per-cwd
  // override too, not just this global default.
  const normalizeModel = (m: string | undefined): string =>
    m?.trim() && m.trim() !== "glm" ? m.trim() : "";
  const laneModel = normalizeModel(opts.model);
  const laneEffort = opts.effort?.trim() ?? "";
  const laneFallbackChain = opts.fallbackChain;
  // cwd -> "this lane runs on the MCP diet". Spawn-time like model/effort: adding
  // a cwd needs a daemon restart, and only that cwd's lane is affected.
  const strictMcpLanes = opts.strictMcpConfig ?? {};
  const laneOverridesFor = opts.laneOverrides;
  const spawn = opts.spawn ?? realSpawn;
  const now = opts.now ?? (() => Date.now());
  const sessionExists = opts.claudeSessionExists ?? claudeSessionExists;
  const transcriptMtimeFn = opts.transcriptMtimeMs ?? transcriptMtimeMs;
  const transcriptAssistantTextFn = opts.transcriptAssistantTextMs ?? transcriptAssistantTextMs;
  const transcriptWorkFn = opts.transcriptWorkMs ?? transcriptWorkMs;
  const replySlaMs = opts.replySlaMs ?? 600_000;
  const replyProgressGraceMs = opts.replyProgressGraceMs ?? 600_000;
  const slaMaxRecycles = opts.slaMaxRecycles ?? DEFAULT_SLA_MAX_RECYCLES;
  const relayBoundMs = opts.relayBoundMs ?? 600_000;
  const capturePaneFn = opts.capturePaneText ?? tmuxCapturePane;
  const sendKeysFn = opts.sendKeys ?? tmuxSendKeysRaw;
  const oldestUnansweredAt = opts.oldestUnansweredAt;
  const owedChatId = opts.owedChatId;
  const quarantineOwedFn = opts.quarantineOwed;
  const canaryProbe = opts.canaryProbe;
  const hopReturnProbeMs = opts.hopReturnProbeMs ?? 300_000;
  const lastOutboundAt = opts.lastOutboundAt;
  const nudgeMaxCount = opts.nudgeMaxCount ?? 2;
  const nudgeCooldownMs = opts.nudgeCooldownMs ?? 120_000;
  const upstreamHoldRetryMs = opts.upstreamHoldRetryMs ?? 180_000;
  const upstreamHoldRetryMaxMs = opts.upstreamHoldRetryMaxMs ?? 600_000;
  const unknownHoldMaxPokes = opts.unknownHoldMaxPokes ?? 3;
  const laneProtocolErrorFn = opts.laneProtocolError ?? laneProtocolError;
  const nudgeBootGraceMs = opts.nudgeBootGraceMs ?? 180_000;
  const relayVerifyDelayMs = opts.relayVerifyDelayMs ?? 600;
  const onStatus = opts.onStatus;
  const laneApi = opts.laneApi;
  const readKeychainSecret = opts.readKeychainSecret ?? defaultReadKeychainSecret;
  const onWorking = opts.onWorking;
  const workingActiveWindowMs = opts.workingActiveWindowMs ?? 45_000;
  const workingGraceMs = opts.workingGraceMs ?? 45_000;
  const workingQuietMs = opts.workingQuietMs ?? 60_000;
  const workingMinGapMs = opts.workingMinGapMs ?? 120_000;
  const onPrompt = opts.onPrompt;
  const onAlert = opts.onAlert;
  // Context-relief (spec 2026-08-05). Enabled by default, but inert unless the
  // three injection seams are all wired (fail-safe: no wiring → no behavior).
  const reliefEnabled = opts.contextRelief?.enabled !== false;
  const reliefIdleMs = opts.contextRelief?.idleMs ?? DEFAULT_RELIEF_IDLE_MS;
  const reliefContextPct = opts.contextRelief?.contextPct ?? DEFAULT_RELIEF_CONTEXT_PCT;
  const reliefMinGapMs = opts.contextRelief?.minGapMs ?? DEFAULT_RELIEF_MIN_GAP_MS;
  const reliefDistillTimeoutMs = opts.contextRelief?.distillTimeoutMs ?? DEFAULT_RELIEF_DISTILL_TIMEOUT_MS;
  const reliefThrashAlert = opts.contextRelief?.thrashAlert !== false;
  const thrashResetMs = opts.contextRelief?.thrashResetMs ?? DEFAULT_THRASH_RESET_MS;
  const injectRelief = opts.injectRelief;
  const reliefRowAnswered = opts.reliefRowAnswered;
  const registryPath = opts.registryPath ?? process.env.HERMES_SESSION_REGISTRY ?? sessionRegistryFile();

  const registry = new Map<string, SessionEntry>();
  const safetyHolds = new Map<string, SafetyHold>();
  const laneEnvRoot = laneRunUser ? join(dirname(registryPath), "lane-env") : join(dirname(sockPath), "lane-env");
  const laneEnvFiles = new Map<string, LaneEnvHandoff>();
  let laneEnvSwept = false;

  function releaseLaneEnv(tmuxName: string): boolean {
    const handoff = laneEnvFiles.get(tmuxName);
    if (!handoff) return true;
    try {
      handoff.dispose();
      laneEnvFiles.delete(tmuxName);
      return true;
    } catch {
      log("lane environment handoff cleanup failed");
      return false;
    }
  }
  // sessionKey → freshSessionId carried over from a PRIOR broker's persisted
  // registry by reconcileOnBoot. The breaker half-open path mints freshSessionId
  // to abandon a transcript that crashes claude on --resume; it persists, but the
  // in-memory registry is deliberately NOT repopulated from disk (clean cold-start
  // per key is the safe path). Without this carry-over a daemon restart would
  // newEntry() the lane with freshSessionId=undefined and --resume the SAME
  // poisoned transcript again — replaying 5 failures + backoff + breaker + a mute
  // every boot. We keep just the poison-abandon decision (not the whole entry) so
  // the first cold-start after a restart spawns on the already-known fresh id.
  const poisonedTranscripts = new Map<string, string>();
  // sessionKey → context-relief state carried over from a PRIOR broker's persisted
  // registry by reconcileOnBoot (the in-memory registry is deliberately not
  // repopulated from disk — see reconcileOnBoot). A restart mid-distill must
  // RESUME the state machine, not re-inject: the distill row is durable in the
  // inbox and replays on its own; the carried {relief, reliefLastAt} lets the
  // sweep pick up where it left off (answered → reset / timeout → abort) and
  // keeps the min-gap honest across restarts. CONSUMED at the lane's first
  // cold-start (newEntry deletes the map row) so a relief cycle that completes
  // in THIS daemon can never be haunted by the stale carried copy after a later
  // idle-reap + cold-start.
  const carriedRelief = new Map<string, { relief?: SessionEntry["relief"]; reliefLastAt?: number }>();
  // Serialize ensure/recycle per sessionKey so concurrent inbound for the same
  // lane can't double-spawn or interleave a kill with a respawn. Distinct keys
  // run fully in parallel (per-session isolation).
  const laneChains = new Map<string, Promise<void>>();
  // Serialize on-disk registry writes (in-flight promise chain), same idea as
  // daemon-registry.ts. Cross-process races are out of scope (one broker owns it).
  let writeChain: Promise<void> = Promise.resolve();
  let shuttingDown = false;
  // Wall-clock of the previous sweep — drives the suspend-gap detection.
  let lastSweepAt = now();
  // Newest REAL pong from ANY lane (never bumped by suspend grace) + whether the
  // fleet has ever ponged. Drive the fleet-IPC watchdog: a whole-fleet silence past
  // fleetSilenceMs means the broker↔shim IPC is dead fleet-wide (sleep/wake / dead
  // socket server) and per-lane recycle can't help — exit for a clean launchd respawn.
  let lastAnyPongAt = now();
  let everPonged = false;
  // #104: how many lanes the PREVIOUS sweep expected a pong from, plus a ONE-SHOT
  // deadline for the first pong after a recovery. `pongExpected` going 0 → >0 means
  // every eligible lane had been held/backing off and one has just come back; the
  // fleet pong clock is still stale from that outage, so without this the very next
  // sweep exits before the fresh lane can possibly have connected. The window is
  // deliberately NOT a bump of lastAnyPongAt: only a REAL pong rearms it, so a
  // spawn/recycle/all-held flap against a genuinely dead IPC gets one window in
  // total rather than one per transition (which would defer the exit forever —
  // 2026-09-06's unbreakable loop with the sign flipped).
  let prevPongExpected = 0;
  let firstPongGraceUntil = 0;
  let firstPongGraceArmed = true;
  // Keychain failures alert once per provider; named providers must never
  // silently fall back to a different endpoint or OAuth.
  const providerAlerts = new Set<string>();
  // Deadline of the post-wake reconnect window opened by the last suspend gap. While
  // now() < suspendGraceUntil the sweep skips the wedge recycle (lanes are mid-reconnect),
  // but the real lastPongAt is left UNTOUCHED so a genuinely dead lane is still caught the
  // instant the window passes — even across the repeated gaps of a sleeping notebook (T1a).
  let suspendGraceUntil = 0;
  // #84 (layer-rationalization evidence): tally COMMITTED recycles by reason bucket
  // (recycleReasonCategory) so the daemon log accrues how often each recycle
  // MECHANISM fires — the data that will justify eventually retiring the keep-alive
  // trio. In-memory only (a restart resets it; the durable daemon.log is the real
  // sink, grep-able). Purely observational — it never influences a recycle decision.
  const recycleCounts = new Map<string, number>();
  // Wall-clock of the last tally summary the sweep emitted (throttled ~1/hour).
  let lastTallyLogAt = now();
  // Wall-clock of the last memory-guard pass (throttled to MEM_GUARD_INTERVAL_MS).
  let lastMemGuardAt = now();

  function log(msg: string): void {
    console.error(`[${new Date().toLocaleTimeString()}] [broker/sessions] ${msg}`);
  }

  /**
   * #84: emit the recycle-reason tally to the daemon log on a low cadence
   * (RECYCLE_TALLY_LOG_INTERVAL_MS, ~1/hour), throttled via now() and only when the
   * tally is non-empty. Piggybacks the sweep (no new timer); a restart just resets
   * the in-memory counts. Buckets are ordered high→low count for a readable line.
   */
  function maybeLogRecycleTally(): void {
    if (recycleCounts.size === 0) return;
    if (now() - lastTallyLogAt < RECYCLE_TALLY_LOG_INTERVAL_MS) return;
    lastTallyLogAt = now();
    const summary = Array.from(recycleCounts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([bucket, count]) => `${bucket}=${count}`)
      .join(" ");
    log(`recycle tally (since boot): ${summary}`);
  }

  /**
   * Crash-recovery reconcile (runs once at construction). The persisted registry
   * is otherwise WRITE-ONLY: after a broker crash/restart, previously-spawned
   * tmux sessions keep running with tokens this fresh supervisor doesn't know
   * (the sock was unlinked + re-bound, so those orphan shims reconnect-loop on
   * verifyToken forever). We can't adopt them (token unrecoverable), so we KILL
   * the orphans here and start clean. This also prevents the next inbound from
   * cold-starting a SECOND claude for the same key (double-billing). We do NOT
   * repopulate the in-memory registry from disk — a clean cold-start per key is
   * the safe path; the file is then overwritten on the next persist().
   */
  function reconcileOnBoot(): void {
    let parsed: {
      sessions?: Array<{
        tmuxName?: string;
        sessionKey?: string;
        freshSessionId?: string;
        relief?: unknown;
        reliefLastAt?: unknown;
      }>;
      tombstones?: Record<string, string>;
      safetyHolds?: unknown;
    } | null = null;
    try {
      const text = readFileSync(registryPath, "utf8");
      parsed = JSON.parse(text);
    } catch {
      return; // no prior registry (fresh boot) — nothing to reconcile
    }
    // #86: carry over the DURABLE poison-abandon/reset tombstones first. Unlike a
    // per-row freshSessionId (below), a tombstone survives the idle-reap that deleted
    // the lane's row — so a reaped-then-restarted lane restores the fresh
    // (non-poisoned) id at newEntry() instead of resuming the known-poisoned
    // deterministic transcript (which replays the boot-failure storm AND discards the
    // good conversation). Reading tombstones BEFORE the per-row loop means a live row
    // (should any survive) can still refresh a stale value.
    if (parsed?.tombstones && typeof parsed.tombstones === "object") {
      for (const [k, v] of Object.entries(parsed.tombstones)) {
        if (typeof k === "string" && typeof v === "string" && v) poisonedTranscripts.set(k, v);
      }
    }
    if (parsed?.safetyHolds && typeof parsed.safetyHolds === "object" && !Array.isArray(parsed.safetyHolds)) {
      for (const [key, value] of Object.entries(parsed.safetyHolds)) {
        if (!value || typeof value !== "object" || Array.isArray(value)) continue;
        const hold = value as Record<string, unknown>;
        if (
          (hold.owedAt !== null && (typeof hold.owedAt !== "number" || !Number.isFinite(hold.owedAt) || hold.owedAt < 0)) ||
          hold.line !== SAFETY_REFUSAL_LINE ||
          (hold.lastRefusal !== null && (typeof hold.lastRefusal !== "string" || !/^[a-f0-9]{64}$/.test(hold.lastRefusal)))
        ) continue;
        safetyHolds.set(key, { owedAt: hold.owedAt as number | null, line: SAFETY_REFUSAL_LINE, lastRefusal: hold.lastRefusal as string | null });
      }
    }
    const sessions = Array.isArray(parsed?.sessions) ? parsed.sessions : [];
    let killed = 0;
    for (const s of sessions) {
      // Carry over a prior broker's poison-abandon decision: if the breaker
      // half-open path had minted a freshSessionId to escape a --resume-crashing
      // transcript, remember it so the first cold-start after this restart spawns
      // on that fresh id instead of re-resuming the same poisoned transcript.
      if (typeof s?.sessionKey === "string" && typeof s?.freshSessionId === "string" && s.freshSessionId) {
        poisonedTranscripts.set(s.sessionKey, s.freshSessionId);
      }
      // Carry over context-relief state (spec 2026-08-05) so a restart mid-distill
      // resumes the cycle and the min-gap survives. Validated field-by-field —
      // a hand-edited/corrupt row degrades to "no carried state", never a crash.
      if (typeof s?.sessionKey === "string") {
        const rl = s.relief as { phase?: unknown; seq?: unknown; startedAt?: unknown } | undefined;
        const relief =
          rl && typeof rl === "object" && rl.phase === "distill" && typeof rl.startedAt === "number"
            ? {
                phase: "distill" as const,
                startedAt: rl.startedAt,
                ...(typeof rl.seq === "number" ? { seq: rl.seq } : {}),
              }
            : undefined;
        const reliefLastAt = typeof s.reliefLastAt === "number" ? s.reliefLastAt : undefined;
        if (relief || reliefLastAt !== undefined) {
          carriedRelief.set(s.sessionKey, { relief, reliefLastAt });
        }
      }
      const tmuxName = typeof s?.tmuxName === "string" ? s.tmuxName : undefined;
      if (!tmuxName) continue;
      // Kill UNCONDITIONALLY. At boot the in-memory registry is empty, so every
      // persisted lane is from a prior broker and unadoptable (its token can never
      // verify). Gating on tmuxHasSession would leak a still-live orphan whenever
      // the probe transiently false-negatives (tmux server momentarily down /
      // racing). tmuxKillSession is idempotent — killing a gone session is a
      // harmless no-op. Safe because each cwd has a single broker (one registry +
      // one socket, enforced by the boot single-flight check), so we never kill a
      // peer broker's lanes.
      log(`reconcile: killing orphan tmux ${tmuxName} (unadoptable token from prior broker)`);
      tmuxKillSession(tmuxName);
      killed += 1;
    }
    if (sessions.length > 0) {
      log(`reconcile: ${sessions.length} persisted lane(s), ${killed} orphan tmux kill(s) issued`);
    }
  }

  function enqueueLane(sessionKey: string, fn: () => Promise<void>): Promise<void> {
    const prev = laneChains.get(sessionKey) ?? Promise.resolve();
    const next = prev.then(fn, fn); // run regardless of a prior lane op's outcome
    // Keep the chain alive but swallow rejections so one failure doesn't poison
    // the lane's future ops (log-and-keep-serving).
    laneChains.set(
      sessionKey,
      next.catch(() => undefined),
    );
    return next;
  }

  function persist(): Promise<void> {
    const snapshot = Array.from(registry.values()).map((e) => ({ ...e }));
    // #86: persist the poison-abandon/reset tombstones so a decision survives the
    // idle-reap that deletes the lane's registry row (and with it, its freshSessionId).
    const tombstones = Object.fromEntries(poisonedTranscripts);
    const safetySnapshot = Object.fromEntries(safetyHolds);
    const next = writeChain.then(() => writeRegistry(registryPath, snapshot, tombstones, safetySnapshot));
    writeChain = next.catch((err) => {
      log(`registry persist failed: ${err instanceof Error ? err.message : String(err)}`);
    });
    return next;
  }

  function isSafetyRefusalHeld(sessionKey: string, rowCreatedAt?: number): boolean {
    const hold = safetyHolds.get(sessionKey);
    if (!hold || hold.owedAt === null) return false;
    if (oldestUnansweredAt && oldestUnansweredAt(sessionKey) !== hold.owedAt) {
      safetyHolds.set(sessionKey, { ...hold, owedAt: null });
      void persist().catch(() => undefined);
      return false;
    }
    return rowCreatedAt === undefined || rowCreatedAt === hold.owedAt;
  }

  function observeSafetyRefusal(entry: SessionEntry, paneCache?: Map<string, string>): boolean {
    const active = isSafetyRefusalHeld(entry.sessionKey);
    const owedAt = oldestUnansweredAt?.(entry.sessionKey) ?? null;
    if (owedAt === null && !safetyHolds.has(entry.sessionKey)) return active;
    if (!relayable(entry) || !tmuxHasSession(entry.tmuxName)) return active;
    let block: ReturnType<typeof paneUpstreamBlock>;
    try {
      const pane = paneCache?.get(entry.sessionKey) ?? capturePaneFn(entry.tmuxName);
      paneCache?.set(entry.sessionKey, pane);
      block = paneUpstreamBlock(pane);
    } catch {
      return active;
    }
    const fingerprint = block?.kind === "safety-refusal" ? block.safetyOccurrence ?? null : null;
    const previous = safetyHolds.get(entry.sessionKey);
    const latch = !active && owedAt !== null && fingerprint !== null && fingerprint !== previous?.lastRefusal;
    if (latch || (previous && fingerprint !== previous.lastRefusal) || (!previous && fingerprint !== null)) {
      safetyHolds.set(entry.sessionKey, {
        owedAt: latch ? owedAt : previous?.owedAt ?? null,
        line: SAFETY_REFUSAL_LINE,
        lastRefusal: fingerprint,
      });
      void persist().catch(() => undefined);
    }
    if (latch) {
      entry.upstreamHold = undefined;
      entry.relayPending = undefined;
      try {
        onStatus?.(entry.sessionKey, "上游安全檢查拒絕咗呢個請求，唔係暫時斷線；已停止自動重試，任務仍未完成，需要人手檢視 / upstream safety refusal — no automatic retry; task remains open for review");
      } catch {}
      try {
        onAlert?.(entry.sessionKey, `lane hit an upstream safety refusal — holding without retry, recycle, model hop or quarantine: ${SAFETY_REFUSAL_LINE}`);
      } catch {}
    }
    return active || latch;
  }

  function tmux(args: string[], cwd?: string, env?: Record<string, string>): TmuxResult {
    try {
      return spawn(tmuxBin, args, { cwd, env });
    } catch (err) {
      // log-and-keep-serving: a spawn-layer throw becomes a non-zero status so
      // callers treat it as a failed tmux op rather than crashing the broker.
      return { status: -1, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
    }
  }

  function tmuxHasSession(tmuxName: string): boolean {
    const r = tmux(["has-session", "-t", tmuxName]);
    return r.status === 0;
  }

  /** pids of the processes running inside `tmuxName`'s panes ([] if it's gone). */
  function tmuxPanePids(tmuxName: string): number[] {
    const r = tmux(["list-panes", "-t", tmuxName, "-F", "#{pane_pid}"]);
    if (r.status !== 0) return [];
    return (
      r.stdout
        .split("\n")
        .map((line) => Number(line.trim()))
        // pid > 1 is a HARD guard, not tidiness: a blank line parses to 0 and
        // kill(-0) would signal our own process group — i.e. the whole broker.
        .filter((pid) => Number.isInteger(pid) && pid > 1)
    );
  }

  function tmuxKillSession(tmuxName: string): void {
    releaseLaneEnv(tmuxName);
    // `kill-session` closes the pane but does NOT reliably kill what was running
    // inside it: claude survives the SIGHUP tmux sends, is reparented to the tmux
    // server, and keeps running with its OLD token — re-hello'ing every 10s
    // ("hello token mismatch", 4372 log lines in one day) while the respawned
    // lane --resume's the SAME transcript, so two claudes bill one conversation.
    // That is exactly what reconcileOnBoot claims to prevent. Measured on the
    // iMac 2026-08-24: right after two kill-sessions `list-panes -a` reported 1
    // pane while `pgrep claude` reported 3, the oldest orphan 6h28m old.
    // So read the pane pids FIRST — afterwards tmux can no longer tell us — then
    // signal them ourselves.
    const panePids = tmuxPanePids(tmuxName);
    // …and, while claude is still their parent, everything it spawned. The pane
    // group below does NOT cover that: claude runs every Bash-tool command as a
    // process group of its own, so those commands outlived the lane, reparented
    // to launchd. 2026-09-24 on the mini: greps left behind by recycled lanes
    // grew to 6–18 GB each — 11 GB of swap, 14 lanes wedge-recycled twice. One
    // ps snapshot, taken BEFORE kill-session: once claude is gone nothing ties a
    // command to this lane any more.
    let rows: ProcRow[] = [];
    let spawned: number[] = [];
    try {
      if (panePids.length > 0) {
        rows = listProcessesFn();
        spawned = descendantPids(rows, panePids).filter((pid) => !panePids.includes(pid));
      }
    } catch (err) {
      // Never let the snapshot stop the kill itself; the memory guard is the backstop.
      log(`kill: ${tmuxName} — ps failed, killing the pane group only: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Best-effort: a missing session returns non-zero, which is fine for reap.
    tmux(["kill-session", "-t", tmuxName]);
    for (const pid of panePids) {
      // Negative pid = the pane's process GROUP. tmux setsid()s each pane, so
      // pane_pid IS the group leader (verified live: pane_pid 95231 -> PGID
      // 95231), which takes out claude and whatever stayed in its group (its
      // MCP servers). SIGKILL rather than SIGTERM because the live orphans sat
      // through SIGTERM for 3s and only -9 landed.
      killPidFn(-pid, "SIGKILL");
      killPidFn(pid, "SIGKILL");
    }
    const groups = killProcessTree(rows, spawned);
    if (groups > 0) log(`kill: ${tmuxName} — also killed ${groups} process group(s) its claude had spawned`);
  }

  /**
   * SIGKILL `tree` (pids read from the one `rows` snapshot), never touching the
   * broker, anything it runs under, or their process groups. A group is
   * signalled whole only when every member of it is inside `tree` — a
   * `claude -p` worker a loop started shares the loop shell's group, and the
   * memory guard leaves workers out of a tree — then every pid on its own,
   * which also reaches a member that setsid()'d away. Returns the number of
   * groups signalled.
   */
  function killProcessTree(rows: ProcRow[], tree: number[]): number {
    if (tree.length === 0) return 0;
    const self = ancestorPids(rows, process.pid);
    const selfGroups = new Set(rows.filter((r) => self.has(r.pid)).map((r) => r.pgid));
    const inTree = new Set(tree);
    const touched = new Set<number>(); // groups with a member inside the tree
    const straddling = new Set<number>(); // groups with a member outside it
    for (const r of rows) (inTree.has(r.pid) ? touched : straddling).add(r.pgid);
    let groups = 0;
    for (const pgid of touched) {
      // pgid > 1 is the same hard guard as tmuxPanePids': kill(-0) is our own group.
      if (pgid <= 1 || straddling.has(pgid) || selfGroups.has(pgid)) continue;
      killPidFn(-pgid, "SIGKILL");
      groups++;
    }
    for (const pid of tree) {
      if (pid > 1 && !self.has(pid)) killPidFn(pid, "SIGKILL");
    }
    return groups;
  }

  function tmuxCapturePane(tmuxName: string): string {
    // -p print to stdout; tail is enough to spot a blocking prompt. tui:"default"
    // keeps this scrape-safe (fullscreen/alt-screen would hide it).
    return tmux(["capture-pane", "-p", "-t", tmuxName]).stdout;
  }

  function tmuxSendKeysRaw(tmuxName: string, keys: string, sendOpts: { enter: boolean }): boolean {
    // -l = literal (so the text isn't parsed as tmux key names). `--` terminates
    // option parsing so an answer starting with '-' isn't read as tmux flags
    // (#75: "-v" previously made tmux exit 1 while the caller still reported
    // success). Skip when keys is empty (Press-Enter case: only Enter should be
    // sent, no -l call). Returns false if any tmux subcommand failed.
    let ok = true;
    if (keys.length > 0) ok = tmux(["send-keys", "-t", tmuxName, "-l", "--", keys]).status === 0 && ok;
    if (sendOpts.enter) ok = tmux(["send-keys", "-t", tmuxName, "Enter"]).status === 0 && ok;
    return ok;
  }

  function tmuxSendKeys(tmuxName: string, keys: string, sendOpts: { enter: boolean } = { enter: true }): boolean {
    // Delegate to the injectable send-keys function. A void return from an
    // injected recorder counts as success (#75).
    return sendKeysFn(tmuxName, keys, sendOpts) !== false;
  }

  /**
   * Type text + Enter and VERIFY the composer actually emptied (the submit
   * took). The 2026-07-18 swallow bug: send-keys reported success but Enter
   * never submitted — the text sat in the composer while the relay had already
   * marked the row answered. On a stuck composer: C-u clear + ONE retry; still
   * stuck → C-u cleanup and report 'stuck' so the caller can fall back.
   */
  function typeSubmitVerified(tmuxName: string, text: string): "sent" | "sendfail" | "stuck" {
    const probe = (): boolean => {
      const c = composerText(capturePaneFn(tmuxName));
      return c !== null && c.length > 0 && c.includes(text.slice(0, 20));
    };
    if (!tmuxSendKeys(tmuxName, text, { enter: true })) return "sendfail";
    if (relayVerifyDelayMs > 0) Bun.sleepSync(relayVerifyDelayMs);
    if (!probe()) return "sent";
    tmux(["send-keys", "-t", tmuxName, "C-u"]); // clear the stuck composer
    if (!tmuxSendKeys(tmuxName, text, { enter: true })) return "sendfail";
    if (relayVerifyDelayMs > 0) Bun.sleepSync(relayVerifyDelayMs);
    if (!probe()) return "sent";
    tmux(["send-keys", "-t", tmuxName, "C-u"]); // leave the composer clean
    return "stuck";
  }

  /**
   * argv payload 落檔，避免 prompt / settings 喺 ps 公開（#59）。
   * settings 按內容保存獨立快照：reload 同 per-lane override 唔會覆寫
   * 行緊嘅 lane 所讀嘅檔。寫唔到先退返 inline argv。
   */
  const laneArgFiles = new Map<string, { settings: string; prompt: string } | null>();
  function ensureLaneArgFiles(settingsJson: string, promptText: string): { settings: string; prompt: string } | null {
    const cached = laneArgFiles.get(settingsJson);
    if (cached && existsSync(cached.settings) && existsSync(cached.prompt)) return cached;
    try {
      const dir = dirname(registryPath);
      mkdirSync(dir, { recursive: true });
      const name = laneArgFiles.size === 0
        ? "lane-settings.json"
        : `lane-settings-${createHash("sha256").update(settingsJson).digest("hex")}.json`;
      const settings = join(dir, name);
      const prompt = join(dir, "lane-append-prompt.txt");
      writeFileSync(settings, settingsJson, "utf8");
      if (laneArgFiles.size === 0 || !existsSync(prompt)) writeFileSync(prompt, promptText, "utf8");
      const files = { settings, prompt };
      laneArgFiles.set(settingsJson, files);
      return files;
    } catch (err) {
      log(`lane arg-file write failed (${err instanceof Error ? err.message : String(err)}); falling back to inline argv`);
      return null;
    }
  }

  /**
   * Materialise the channel-only MCP config a strict lane points --mcp-config at,
   * ONCE per supervisor (same file, next to the socket, as the lane arg-files).
   * Null = we could not build it, and the caller then passes NEITHER strict flag:
   * a lane keeping 50 tools it doesn't need is a nuisance, a lane silently
   * stripped of `reply` is a lane that can never answer anyone.
   */
  let strictMcpFile: string | null | undefined;
  function ensureStrictMcpConfigFile(): string | null {
    if (strictMcpFile !== undefined) return strictMcpFile;
    const json = buildChannelOnlyMcpConfig(channelPlugin);
    if (!json) {
      log(`strict-mcp-config: cannot read ${channelPlugin}'s .mcp.json; lanes stay non-strict`);
      strictMcpFile = null;
      return strictMcpFile;
    }
    try {
      const dir = dirname(sockPath);
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "lane-mcp-channel-only.json");
      writeFileSync(file, json, "utf8");
      strictMcpFile = file;
    } catch (err) {
      log(
        `strict-mcp-config write failed (${err instanceof Error ? err.message : String(err)}); lanes stay non-strict`,
      );
      strictMcpFile = null;
    }
    return strictMcpFile;
  }

  /**
   * Launch one detached tmux session running the interactive claude REPL with
   * the channel-shim and the broker env injected. Returns the tmux pane pid on
   * success (best-effort), or undefined.
   */
  function tmuxSpawnLane(entry: SessionEntry): { ok: boolean; pid?: number; stderr: string } {
    if (mockAcpThreadId && entry.sessionKey === threadKey("discord", mockAcpThreadId)) {
      if (!mockAcpPilot) return { ok: false, stderr: "Mock ACP is disabled for the reserved thread" };
      if (entry.cwd !== mockAcpPilot.cwd) return { ok: false, stderr: "Mock ACP workspace mismatch" };
      const command = [process.execPath, join(import.meta.dir, "mock-acp-pilot.ts"), mockAcpThreadId, mockAcpPilot.ownerId]
        .map(shellQuote).join(" ");
      return startLanePane(entry, command, {}, { HERMES_TOKEN: entry.token });
    }
    const override = laneOverrideFor(entry.cwd);
    const spawnModel = override?.model ? normalizeModel(override.model) : laneModel;
    const spawnEffort = override?.effort?.trim() || laneEffort;
    const modelMapping = currentModelMapping();
    let route: LaneRoute;
    entry.requestedModel = spawnModel;
    const acpCfg = currentAcpSettings();
    try {
      route = resolveLaneRoute(spawnModel, {
        laneApi,
        laneProviders: currentLaneProviders(),
        modelMapping,
        opencodeModels: acpCfg?.opencodeModels,
      });
      entry.requestedModel = route.model;
      entry.requestedProvider = route.provider;
    } catch (error) {
      entry.requestedProvider = "invalid";
      return {
        ok: false,
        stderr: `lane provider route rejected: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (route.acp) {
      const sessionId = entry.freshSessionId ?? sessionUuidFor(entry.sessionKey);
      const acpDir = laneRunHome
        ? join(laneRunHome, ".claude", "hermes", "acp-sessions")
        : join(dirname(registryPath), "acp-sessions");
      if (!laneRunUser) {
        try {
          mkdirSync(acpDir, { recursive: true });
        } catch {
          /* worker also creates parent dir on write */
        }
      }
      const stateFile = join(acpDir, `${sessionId}-${route.acp.cli}.json`);
      const transcriptFile = join(acpDir, `${sessionId}-${route.acp.cli}.jsonl`);
      const cliBin =
        route.acp.cli === "agy"
          ? acpCfg?.agyBin
          : route.acp.cli === "opencode"
            ? acpCfg?.opencodeBin
            : acpCfg?.codexBin;
      const mode =
        route.acp.cli === "agy"
          ? (acpCfg?.agyMode ?? "auto")
          : route.acp.cli === "opencode"
            ? (acpCfg?.opencodeMode ?? "build")
            : (acpCfg?.codexSandboxMode ?? "agent-full-access");

      entry.fallbackPlan = { skipped: [] };
      entry.modelHop = undefined;
      entry.launchModel = route.acp.model;
      entry.launchProvider = route.acp.cli;
      entry.launchRuntime = "acp";
      entry.acpTranscriptPath = transcriptFile;
      log(`lane ${entry.sessionKey} ACP runtime ${route.acp.cli} model: ${route.value} → ${route.acp.model}`);

      const acpChildEnv: Record<string, string> = {
        ...process.env,
        HERMES_BROKER_SOCK: sockPath,
        HERMES_SESSION_KEY: entry.sessionKey,
        DISABLE_AUTOUPDATER: "1",
      } as Record<string, string>;
      for (const name of LANE_ENV_NAMES) {
        delete acpChildEnv[name];
      }
      const acpCmd = [
        ...(laneRunUser
          ? [
              "sudo",
              "-u",
              laneRunUser,
              `--preserve-env=${acpPreserveEnv}`,
              "env",
              `HOME=${laneRunHome}`,
              `PATH=${laneRunPath}`,
            ]
          : []),
        process.execPath,
        join(import.meta.dir, "acp-lane-worker.ts"),
        "--cli",
        route.acp.cli,
        "--model",
        route.acp.model,
        ...(spawnEffort ? ["--effort", spawnEffort] : []),
        "--mode",
        mode,
        ...(cliBin ? ["--cli-bin", cliBin] : []),
        "--session-slot",
        sessionId,
        "--state-file",
        stateFile,
        "--transcript-file",
        transcriptFile,
      ]
        .map(shellQuote)
        .join(" ");
      return startLanePane(entry, acpCmd, acpChildEnv, { HERMES_TOKEN: entry.token }, transcriptFile);
    }
    entry.launchRuntime = "claude";
    entry.acpTranscriptPath = undefined;
    let apiEnv: Record<string, string> | null = null;
    if (route.api) {
      const apiTok = readKeychainSecret(route.api.keychainService);
      if (apiTok) {
        apiEnv = {
          ANTHROPIC_BASE_URL: route.api.baseUrl,
          ANTHROPIC_AUTH_TOKEN: apiTok,
          ANTHROPIC_API_KEY: apiTok,
        };
      } else if (route.explicit) {
        if (!providerAlerts.has(route.provider)) {
          providerAlerts.add(route.provider);
          log(`lane provider ${route.provider}: keychain credential unavailable; refusing OAuth fallback`);
          try {
            onAlert?.(
              entry.sessionKey,
              `lane provider ${route.provider} credential unavailable — refusing to fall back to another provider`,
            );
          } catch {
            /* an alert callback must never block a spawn */
          }
        }
        return { ok: false, stderr: `lane provider ${route.provider} credential unavailable` };
      } else if (!providerAlerts.has(route.provider)) {
        providerAlerts.add(route.provider);
        log(
          `laneApi: keychain service "${route.api.keychainService}" unreadable — lanes falling back to direct OAuth`,
        );
        try {
          onAlert?.(
            entry.sessionKey,
            `laneApi keychain read failed (${route.api.keychainService}) — lanes running on direct-OAuth fallback`,
          );
        } catch {
          /* an alert callback must never block a spawn */
        }
      }
    }
    const childEnv: Record<string, string> = {
      ...process.env,
      ...(apiEnv ?? {}),
      HERMES_BROKER_SOCK: sockPath,
      HERMES_SESSION_KEY: entry.sessionKey,
      HERMES_TOKEN: entry.token,
      // Lanes are headless daemon children: an auto-update download at spawn
      // time stalled claude past the connect timeout on 2026-07-03 (232MB
      // download post-wake → no MCP init → no hello for 5+ min). The operator
      // updates claude deliberately; lanes pick it up on natural respawn (#60).
      DISABLE_AUTOUPDATER: "1",
    } as Record<string, string>;

    // `claude --channels plugin:<channelPlugin> --dangerously-skip-permissions`
    // run inside tmux in the lane's cwd. We launch via the ALLOWLISTED official
    // plugin name (whose server.ts is masqueraded to our shim by
    // installChannelShim) so there is NO interactive
    // `--dangerously-load-development-channels` confirmation prompt to wedge a
    // headless lane (verified: the raw `--channels <path>` dev form makes claude
    // exit immediately). tmux keeps the PTY so the user can `tmux attach -t
    // <tmuxName>`. We do NOT redirect/scrape its output. shimPath is consumed by
    // installChannelShim (the masquerade install), not the launch argv.
    void shimPath;
    // `--channels plugin:X` only ACTIVATES the channel of an ALREADY-ENABLED
    // plugin — it does NOT enable the plugin. If the masqueraded discord plugin
    // isn't enabled in this lane's session scope, claude never spawns its MCP
    // server (verified: debug log shows "Loaded plugins - Enabled: N" with no
    // discord entry, yet the cosmetic "Channels (experimental) … inject directly"
    // banner still prints). So we enable it PER-LANE via --settings (a JSON
    // override that does NOT touch the user's or project settings.json), which is
    // what makes claude actually spawn our masqueraded server.ts → broker hello.
    //
    // `tui: "default"` pins the line-based renderer. Without it the lane inherits
    // whatever the user's renderer pref resolves to, and a lane that is NOT already
    // on the new fullscreen renderer gets Claude Code's interactive upsell prompt
    // mid-session ("Try the new fullscreen renderer? 1.Yes 2.Not now / Enter ·
    // Esc"). A no-TTY lane has nobody to answer it, so it wedges forever (and a
    // freeze mid-tool-call can even seed the lane's transcript with tool-call XML
    // rendered as plain text, after which the model imitates it and stops actually
    // calling reply/progress). "default" also keeps capture-pane scrape-safe (no
    // alternate-screen buffer). 2026-06-24 wedge fix.
    // Per-cwd route and effort were resolved before credential lookup so an
    // invalid explicit provider can never fall through to the default endpoint.
    // Lane-level model fallback. Claude Code's own `fallbackModel` chain fires on
    // an overloaded/unavailable primary, which is the ONE recovery path that keeps
    // working when Anthropic is down org-wide — hermes's upstream-block handling
    // can only hold the lane. It has to be resolved here, after spawnModel, because
    // reaching a non-Anthropic model needs a decoy id that must not collide with
    // what this lane actually runs on. See src/broker/lane-fallback.ts.
    const fallbackPlan = route.explicit
      ? planLaneFallback(undefined, route.wireModel)
      : planLaneFallback(laneFallbackChain, spawnModel, undefined, modelMapping);
    if (fallbackPlan.skipped.length > 0) {
      log(
        `lane fallback: no decoy left for ${fallbackPlan.skipped.join(", ")} in ${entry.cwd} — ` +
          `those entries are NOT in the chain`,
      );
    }
    // model_cooldown / auth_unavailable hop (2026-09-23 / 09-26): the sweep picked a
    // later chain entry for THIS owed row. Claude Code's own fallbackModel never
    // switches on a rate-limit or a 503, so the hop is a respawn. Any other row — or
    // a fresh entry after an idle-reap or daemon restart — starts back on the lane's
    // own model: the only way back.
    if (
      entry.modelHop &&
      (oldestUnansweredAt?.(entry.sessionKey) !== entry.modelHop.owedAt ||
        !fallbackPlan.fallbackModel?.includes(entry.modelHop.model))
    ) {
      entry.modelHop = undefined;
    }
    const launchModel = entry.modelHop?.model ?? fallbackPlan.primaryModel ??
      (route.explicit ? route.wireModel : resolveMappedModel(spawnModel, modelMapping));
    entry.fallbackPlan = fallbackPlan;
    entry.launchModel = launchModel;
    entry.launchProvider = route.provider;
    if (route.explicit || modelMapping || fallbackPlan.primaryModel) {
      log(`lane ${entry.sessionKey} provider ${route.provider} model: ${route.model || "default"} → ${resolvePlanModel(launchModel, fallbackPlan)}`);
    }
    if (entry.modelHop) {
      log(
        `lane ${entry.sessionKey} spawning on fallback ` +
          `${resolvePlanModel(launchModel, fallbackPlan)} (model hop)`,
      );
    }
    const enableSettings = JSON.stringify({
      tui: "default",
      enabledPlugins: { [channelPlugin]: true },
      ...(fallbackPlan.fallbackModel ? { fallbackModel: fallbackPlan.fallbackModel } : {}),
      ...(fallbackPlan.modelOverrides ? { modelOverrides: fallbackPlan.modelOverrides } : {}),
      ...(fallbackPlan.autoCompactWindow ? { autoCompactWindow: fallbackPlan.autoCompactWindow } : {}),
    });
    // A lane is a HEADLESS interactive session — nobody is at the tmux keyboard.
    // AskUserQuestion would render a selection menu and block the turn forever (no
    // one can answer), so the lane wedges and the user's message never gets a
    // reply. Two guards: (1) hard-remove the tool so it can't be called, and (2) a
    // behavioural nudge telling Claude to ask via the channel `reply` tool (or take
    // the safe default) instead of stopping at an interactive prompt.
    const noTtyPrompt =
      "You are running as a headless, no-TTY daemon session driven over a chat channel — " +
      "there is NO human at this terminal. NEVER call the AskUserQuestion tool: it renders an " +
      "interactive selector that will hang this session forever because nobody can answer it. " +
      "When you need a decision, ASK the user via the `reply` tool (send your question to the " +
      "chat and wait for their next message) or proceed with the safest / recommended default. " +
      "Never block on an interactive prompt. " +
      "FEEDBACK: the user only sees a 'typing…' dot while you work. If a turn will take more than " +
      "a few seconds (reading files, running commands, investigating), call the `progress` tool " +
      "FIRST with a short status line (e.g. progress('🔍 睇緊 memory…')) and update it as you move " +
      "to each new step, so the user can see what you're doing. It edits one status message (no " +
      "spam) and is auto-removed when you send your final `reply`. " +
      "MEMORY: you have a `recall_memory` tool that searches your durable memory + past conversation " +
      "in this project/channel. When you lack context about the user, prior decisions, or earlier " +
      "work here, call it FIRST instead of answering from a blank slate. " +
      "WORKFLOWS: when you launch a multi-agent Workflow, IMMEDIATELY call `workflow_watch` with its " +
      "Transcript dir and this chat's id so the user sees live 'N/M agents done' progress while it runs. " +
      "ONE ANSWER per message: send exactly ONE final `reply` per inbound. Use `progress` for interim " +
      "status, but never post a full answer and then a second 'correction' answer. If a message carries " +
      "a '↪ REPLY to an earlier message' marker, answer THAT specific message — not the most recent topic " +
      "in your transcript; if you realise mid-turn you misread it, fold the correction into your single reply. " +
      "NEVER narrate or speculate about message-delivery internals to the user — words like 'replay', " +
      "'reconnect', 'Discord/MCP re-sent this', 'glitch' are BROKER PLUMBING they must not see. If an inbound " +
      "looks like one you have ALREADY fully answered earlier in this transcript, do NOT re-dump the answer and " +
      "do NOT explain why it arrived again: reply with ONE short line like '(已經喺上面答咗)' so the turn still " +
      "closes (never leave an inbound with no reply). Just be a normal chat partner — no meta-commentary about " +
      "the transport. " +
      "LIVENESS: a watchdog recycles a lane that produces nothing for ~5 min while it still owes the user a reply. " +
      "If a turn will run long, emit a `progress` (or a short ack `reply`) at least every ~4 min so the watchdog sees you working and never restarts a healthy long task. " +
      "SCHEDULES: for ANY recurring duty ('every hour check X', '每朝 9 點 digest', 'poll until further " +
      "notice'), register it with the `schedule_task` tool — NEVER /loop, ScheduleWakeup, CronCreate, or any " +
      "in-session timer: those are bound to this process and silently die when the lane recycles or the daemon " +
      "restarts (which happens routinely), whereas broker schedules persist and re-arm on boot. Check " +
      "`list_schedules` before registering (no duplicates); cancel with `cancel_schedule`. When a " +
      "'[Scheduled task #N]' message arrives, do the duty and close with ONE final reply. " +
      "VERIFY BEFORE CLAIMING: never tell the user something is impossible, broken, or 'no permission' from " +
      "surface signals alone — run ONE cheap empirical check first (a curl/API probe, a --help, reading the " +
      "actual log). Your MCP tool list is a convenience surface, NOT your capability boundary: you have Bash and " +
      "host access, so 'no tool for X' almost never means 'cannot do X'. Three real incidents in ten days came " +
      "from skipping this (a 'no Manage Channels permission' claim that one API call disproved; two diagnoses " +
      "built on a stale log and an untested theory). If you cannot test it, say '未驗證' out loud instead of " +
      "asserting. ";
    // Persistent context across reap/restart: each lane maps to a DETERMINISTIC
    // claude session id (derived from its sessionKey). First spawn creates it with
    // --session-id; a respawn (after idle-reap, crash, or daemon restart) finds the
    // transcript on disk and --resume's it, so the conversation survives — a reaped
    // lane cold-starts WITH its history instead of as a blank slate. (--session-id
    // on an existing id errors "already in use", hence the file-existence switch.)
    // A freshSessionId (set by the breaker half-open path) abandons a transcript
    // that crashes claude on --resume; otherwise the deterministic id resumes the
    // conversation. Either way claude errors if --session-id reuses an existing id,
    // hence the file-existence switch to --resume.
    const sessionId = entry.freshSessionId ?? sessionUuidFor(entry.sessionKey);
    const transcriptPath = transcriptPathFor(entry.cwd, sessionId);
    childEnv.HERMES_TRANSCRIPT_PATH = transcriptPath;
    const resumeArgs = sessionExists(entry.cwd, sessionId)
      ? ["--resume", sessionId]
      : ["--session-id", sessionId];
    // #59: pass the settings JSON + the no-TTY doctrine as FILES so `ps` shows
    // two short paths instead of a multi-KB prompt wall on every lane.
    const argFiles = ensureLaneArgFiles(enableSettings, noTtyPrompt);
    // Context-floor item 1, opt-in per cwd. The two flags travel TOGETHER or not
    // at all: --strict-mcp-config alone also suppresses the channel plugin, and a
    // lane without the shim has no `reply` tool — mute, while still printing the
    // usual Channels banner. ensureStrictMcpConfigFile() returns null when it
    // can't produce that file, and then we simply spawn a normal fat lane.
    const strictMcpFilePath = strictMcpLanes[entry.cwd] === true ? ensureStrictMcpConfigFile() : null;
    const claudeCmd = [
      ...(laneRunUser
        ? [
            "sudo",
            "-u",
            laneRunUser,
            `--preserve-env=${lanePreserveEnv}`,
            "env",
            `HOME=${laneRunHome}`,
            `PATH=${laneRunPath}`,
            claudeBin,
          ]
        : [claudeBin]),
      "--channels",
      `plugin:${channelPlugin}`,
      ...resumeArgs,
      ...(launchModel ? ["--model", launchModel] : []),
      ...(spawnEffort ? ["--effort", spawnEffort] : []),
      "--settings",
      argFiles ? argFiles.settings : enableSettings,
      ...(strictMcpFilePath ? ["--strict-mcp-config", "--mcp-config", strictMcpFilePath] : []),
      "--disallowed-tools",
      "AskUserQuestion",
      ...(argFiles
        ? ["--append-system-prompt-file", argFiles.prompt]
        : ["--append-system-prompt", noTtyPrompt]),
      "--dangerously-skip-permissions",
    ]
      .map(shellQuote)
      .join(" ");

    // 新 tmux server 會保存 client env；secret 只交畀 pane。
    const privateEnv: Record<string, string> = {};
    const stripAmbientProviderEnv =
      (route.explicit && route.provider === "claude") ||
      (!route.explicit && route.api !== undefined && apiEnv === null);
    for (const name of LANE_ENV_NAMES) {
      if (typeof childEnv[name] === "string" && (name === "HERMES_TOKEN" || !stripAmbientProviderEnv)) privateEnv[name] = childEnv[name];
      delete childEnv[name];
    }
    return startLanePane(entry, claudeCmd, childEnv, privateEnv, transcriptPath);
  }

  function startLanePane(
    entry: SessionEntry,
    command: string,
    childEnv: Record<string, string>,
    privateEnv: Record<string, string>,
    transcriptPath?: string,
  ): { ok: boolean; pid?: number; stderr: string } {
    if (!releaseLaneEnv(entry.tmuxName)) {
      return { ok: false, stderr: "pending lane environment cleanup failed; refusing a new handoff" };
    }
    let handoff: LaneEnvHandoff;
    try {
      if (!laneEnvSwept) {
        cleanupStaleLaneEnvs(laneEnvRoot);
        laneEnvSwept = true;
      }
      handoff = createLaneEnvHandoff(laneEnvRoot, privateEnv);
      laneEnvFiles.set(entry.tmuxName, handoff);
    } catch {
      return { ok: false, stderr: "lane environment handoff unavailable; refusing inline fallback" };
    }
    const launcher = ["exec", "/bin/sh", shellQuote(join(import.meta.dir, "lane-env.sh")), shellQuote(handoff.path), command].join(" ");
    let r: TmuxResult;
    try {
      r = tmux(
        [
          "new-session",
          "-d",
          "-s",
          entry.tmuxName,
          "-c",
          entry.cwd,
          "-e",
          `HERMES_BROKER_SOCK=${sockPath}`,
          "-e",
          `HERMES_SESSION_KEY=${entry.sessionKey}`,
          ...(transcriptPath ? ["-e", `HERMES_TRANSCRIPT_PATH=${transcriptPath}`] : []),
          "-e",
          "DISABLE_AUTOUPDATER=1",
          launcher,
        ],
        entry.cwd,
        childEnv,
      );
    } catch {
      releaseLaneEnv(entry.tmuxName);
      return { ok: false, stderr: "tmux lane launch failed" };
    }
    if (r.status !== 0) {
      releaseLaneEnv(entry.tmuxName);
      return { ok: false, stderr: r.stderr || `tmux new-session exited ${r.status}` };
    }
    // Best-effort pane pid for orphan diagnostics; failure is non-fatal.
    const pidRes = tmux(["display-message", "-p", "-t", entry.tmuxName, "#{pane_pid}"]);
    const pid = pidRes.status === 0 ? Number.parseInt(pidRes.stdout.trim(), 10) : Number.NaN;
    return { ok: true, pid: Number.isFinite(pid) ? pid : undefined, stderr: "" };
  }

  function newEntry(sessionKey: string, cwd: string): SessionEntry {
    // Consume (once) any context-relief state a prior broker persisted for this
    // key — restoring it lets the sweep resume a restart-interrupted distill and
    // keeps the min-gap honest; deleting the map row keeps a LATER cold-start
    // (post idle-reap, same daemon) from resurrecting a long-finished cycle.
    const carried = carriedRelief.get(sessionKey);
    if (carried) carriedRelief.delete(sessionKey);
    return {
      sessionKey,
      cwd,
      tmuxName: sanitizeTmuxName(sessionKey),
      token: mintTokenValue(),
      state: "spawning",
      pid: undefined,
      bootAt: now(),
      lastPongAt: now(),
      failures: 0,
      nextBackoffMs: backoffBaseMs,
      lastActivityAt: now(),
      // Survive a daemon restart's poison-abandon decision: if a prior broker had
      // minted a freshSessionId to escape a --resume-crashing transcript (carried
      // over by reconcileOnBoot), cold-start on that fresh id rather than resuming
      // the known-poisoned transcript and replaying the breaker storm every boot.
      freshSessionId: poisonedTranscripts.get(sessionKey),
      relief: carried?.relief,
      reliefLastAt: carried?.reliefLastAt,
    };
  }

  /**
   * Attempt one spawn for an existing registry entry, transitioning its state.
   * A successful `tmux new-session` only means tmux LAUNCHED claude — claude may
   * still crash on boot or wedge at the dev-channels confirmation prompt. So we
   * leave the lane in 'spawning' (NOT 'live') until the shim's hello/pong proves
   * the MCP handshake completed (markPong promotes spawning->live). A connect
   * watchdog recycles the lane if no hello arrives within connectTimeoutMs, so a
   * boot-hang is retried/breaker'd instead of masquerading as live forever.
   * On a tmux-layer failure -> backoff bookkeeping + breaker check.
   */
  function trySpawn(entry: SessionEntry): boolean {
    if (isSafetyRefusalHeld(entry.sessionKey)) return false;
    entry.state = "spawning";
    entry.bootAt = now();
    entry.workTokenPeaks = undefined;
    const res = tmuxSpawnLane(entry);
    if (res.ok) {
      entry.state = "spawning"; // promoted to 'live' on first hello/pong
      entry.pid = res.pid;
      entry.lastPongAt = now();
      log(`lane spawning: ${entry.sessionKey} (tmux ${entry.tmuxName}, pid ${entry.pid ?? "?"})`);
      armConnectWatchdog(entry);
      return true;
    }
    recordFailure(entry, res.stderr);
    return false;
  }

  /**
   * Log the tail of a lane's tmux pane BEFORE a kill destroys it. Every no-hello
   * recycle previously erased its own evidence (the 2026-07-03 boot-stall took
   * the exact stall screen with it), making the incident class undiagnosable.
   * Best-effort: capture failures only log. Minimal slice of #50.
   */
  function logPaneEvidence(entry: SessionEntry, context: string): void {
    try {
      const pane = capturePaneFn(entry.tmuxName);
      const tail = pane
        .split("\n")
        .map((l) => l.trimEnd())
        .filter((l) => l.trim())
        .slice(-15)
        .join("\n");
      if (tail) log(`${context} — pane tail for ${entry.sessionKey}:\n${tail}`);
      else log(`${context} — pane empty for ${entry.sessionKey}`);
    } catch (err) {
      log(`${context} — pane capture failed for ${entry.sessionKey}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * A lane can be sitting at an interactive prompt BEFORE it has ever said hello
   * (the boot trust dialog), so the relay + pane reads must accept `spawning` as
   * well as `live`. The state label was never the real safety here: `tmuxHasSession`
   * proves the pane exists and the `armedAt` check proves the answer matches the
   * prompt that was actually surfaced. `backoff`/`dead` stay excluded — no pane.
   */
  function relayable(entry: SessionEntry): boolean {
    return entry.state === "live" || entry.state === "spawning";
  }

  /**
   * Arm `entry.relayPending` from a pane that is sitting at an interactive selector
   * and surface it to the channel: structured options through `onPrompt` (Discord
   * buttons / Telegram text), anything unparseable through `onStatus` as text so
   * the prompt is never armed silently (#72 — an unsurfaced relay eats the user's
   * next message). Returns true when a selector was found and armed.
   *
   * Shared by the reply-SLA sweep (a lane that wedged mid-conversation) and
   * `surfaceInteractivePrompt` (a lane that wedged at BOOT) so both paths post the
   * identical, clickable thing — one relay implementation, two triggers.
   */
  function armAndSurfacePrompt(entry: SessionEntry, pane: string, reason: string): boolean {
    if (!hasInteractiveSelector(pane)) return false;
    const tail = pane.split("\n").filter((l) => l.trim()).slice(-4).join(" ").slice(0, 300);
    const parsed = parseSelectorOptions(pane);
    entry.relayPending = {
      since: now(),
      promptTail: tail,
      // #69: remember whether the armed prompt is a numbered menu — a relayed
      // single-digit answer must then NOT carry a trailing Enter.
      numbered: parsed !== null && parsed.options.length > 0 && parsed.options.every((o) => !o.enter),
    };
    if (parsed && parsed.options.length > 0 && onPrompt) {
      try {
        onPrompt(entry.sessionKey, parsed.prompt || tail, parsed.options, entry.relayPending.since);
      } catch {
        /* an egress callback must never take down the caller */
      }
    } else {
      try {
        onStatus?.(entry.sessionKey, `⚠️ ${tail} — 答我會打返落去 / reply to answer`);
      } catch {
        /* an egress callback must never take down the caller */
      }
    }
    log(`lane ${entry.sessionKey} sitting at a prompt (${reason}); surfacing + awaiting a human answer`);
    return true;
  }

  /**
   * A `spawning` lane sitting at a surfaced boot prompt must NOT be recycled out
   * from under the buttons the operator is about to press — the respawn lands on
   * the same dialog and the loop restarts (that is exactly the 2026-08-23 wedge).
   * Both connect-timeout paths call this to HOLD while an answer is outstanding,
   * bounded by the same `relayBoundMs` the live path uses (#71). Past the bound the
   * relay is disarmed and the caller's recycle proceeds as before.
   *
   * Returns true when the caller should skip its recycle this round.
   */
  function holdForBootPrompt(entry: SessionEntry): boolean {
    if (!entry.relayPending) return false;
    if (now() - entry.relayPending.since <= relayBoundMs) return true;
    entry.relayPending = undefined;
    log(
      `lane ${entry.sessionKey} boot prompt unanswered after ${relayBoundMs}ms; releasing the connect-timeout hold`,
    );
    return false;
  }

  /**
   * If a freshly-spawned lane hasn't said hello (state still 'spawning') after
   * connectTimeoutMs, treat it as a boot failure: recycle it (automatic →
   * backoff/breaker accounting) so a wedged boot doesn't sit "spawning" forever
   * black-holing inbound. Re-armed on every spawn; cancelled once promoted live.
   */
  function armConnectWatchdog(entry: SessionEntry): void {
    const bootedAt = entry.bootAt;
    const t = setTimeout(() => {
      const cur = registry.get(entry.sessionKey);
      // Only fire if THIS boot is still un-promoted (a newer spawn re-arms its
      // own watchdog; a promotion to live clears the concern).
      if (!cur || cur.bootAt !== bootedAt || cur.state !== "spawning") return;
      // Sitting at a surfaced boot prompt — a human answer is outstanding, so do
      // NOT respawn into the same dialog. Returning here drops this one-shot timer;
      // the sweep's spawning branch is the standing backstop (it re-evaluates every
      // sweep and recycles once holdForBootPrompt lets go past relayBoundMs).
      if (holdForBootPrompt(cur)) {
        log(`lane ${entry.sessionKey} connect timeout, but it is awaiting a human answer to a boot prompt; holding`);
        return;
      }
      log(`lane ${entry.sessionKey} never connected within ${connectTimeoutMs}ms; recycling`);
      logPaneEvidence(cur, "connect timeout"); // capture BEFORE the kill (#60)
      void recycleSession(entry.sessionKey, "connect timeout (no hello)").catch(() => undefined);
    }, connectTimeoutMs);
    if (typeof t.unref === "function") t.unref();
  }

  function recordFailure(entry: SessionEntry, reason: string): void {
    entry.failures += 1;
    // Classify: a lane that never said hello (or whose spawn died) failed to BOOT
    // — its transcript is suspect. Anything else wedged/died at runtime — the
    // transcript is healthy. Drives the half-open fresh-vs-resume decision.
    entry.lastFailureKind = /connect timeout|no hello|spawn died|spawn failed/i.test(reason)
      ? "boot"
      : "runtime";
    log(`lane spawn failed (#${entry.failures}) ${entry.sessionKey}: ${reason}`);
    if (entry.failures >= breakerThreshold) {
      entry.state = "breaker-open";
      entry.breakerOpenedAt = now();
      const location = `${hostname()}/${basename(entry.cwd) || entry.cwd}`;
      const msg = `circuit breaker OPEN after ${entry.failures} rapid failures [${location}]: ${reason}`;
      log(`${entry.sessionKey}: ${msg} — lane held; manual /discord recycle required`);
      // Keep each failure in the daemon log and limit repeated channel alerts.
      if (entry.breakerAlertedAt !== undefined && entry.breakerOpenedAt - entry.breakerAlertedAt < 60 * 60_000) return;
      try {
        onAlert?.(entry.sessionKey, msg);
        entry.breakerAlertedAt = entry.breakerOpenedAt;
      } catch {
        // never let the alert callback take down the supervisor
      }
      return;
    }
    entry.state = "backoff";
    // Capped exponential backoff. nextBackoffMs holds the delay to apply BEFORE
    // the next spawn attempt; double it (capped) for the attempt after that.
    entry.nextBackoffMs = Math.min(entry.nextBackoffMs * 2, backoffMaxMs);
  }

  function delay(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      if (typeof t.unref === "function") t.unref();
    });
  }

  async function ensureSession(sessionKey: string, cwd: string): Promise<void> {
    return enqueueLane(sessionKey, async () => {
      if (shuttingDown) return;
      let entry = registry.get(sessionKey);
      if (entry ? observeSafetyRefusal(entry) : isSafetyRefusalHeld(sessionKey)) return;
      // An inbound for this lane = user activity; push back the idle-reap clock.
      if (entry) entry.lastActivityAt = now();

      // Cold start: no entry yet. Kill any pre-existing orphan tmux session for
      // this key first (e.g. survivor of a broker crash holding a stale token)
      // so we never run TWO claude sessions for one lane (double-billing + a
      // reconnect-looping orphan that fails verifyToken).
      if (!entry || entry.state === "dead") {
        // Preserve a pre-minted token (a `dead` placeholder from mintToken that a
        // pending shim may already hold) before overwriting the entry.
        const preMintedToken = entry?.state === "dead" ? entry.token : undefined;
        entry = newEntry(sessionKey, cwd);
        if (preMintedToken) entry.token = preMintedToken;
        registry.set(sessionKey, entry);
        if (tmuxHasSession(entry.tmuxName)) {
          log(`cold-start: killing orphan tmux ${entry.tmuxName} before spawn`);
          tmuxKillSession(entry.tmuxName);
        }
        trySpawn(entry);
        await persist();
        return;
      }

      // Breaker is open. Held until the cooldown elapses, then ONE half-open
      // auto-retry on this inbound so a transient failure storm (e.g. a network
      // wedge) recovers without an operator /discord recycle. Setting failures to
      // threshold-1 rate-limits it: a single fresh failure re-opens the breaker
      // (and re-stamps breakerOpenedAt) for another cooldown; a successful spawn
      // that reaches a stable-uptime window resets failures to 0 normally.
      if (entry.state === "breaker-open") {
        if (now() - (entry.breakerOpenedAt ?? 0) < breakerCooldownMs) return;
        // Abandon a possibly-poisoned transcript: start the half-open retry on a
        // FRESH session id (history lost) so a --resume that crashes claude can't
        // brick the lane forever. Minted once; later respawns --resume the new id.
        // Abandon the transcript ONLY for a boot failure (resume-crash signature):
        // the lane never came up, so the transcript is suspect. A runtime wedge
        // (heartbeat silence, tmux died mid-run) has a HEALTHY transcript — resume
        // it; minting fresh here would throw away the conversation (2026-06-12
        // sleep/wake incident abandoned 5 healthy lanes this way).
        if (entry.lastFailureKind === "boot") {
          entry.freshSessionId ??= randomSessionUuid();
          // #86: tombstone the poison-abandon at decision time (same durable path as
          // resetLane) so it survives an idle-reap + daemon restart — otherwise a
          // reaped lane cold-starts the known-poisoned deterministic transcript again.
          poisonedTranscripts.set(sessionKey, entry.freshSessionId);
          log(`breaker half-open for ${sessionKey}: cooldown elapsed, one auto-retry on a fresh session`);
        } else {
          log(`breaker half-open for ${sessionKey}: cooldown elapsed, one auto-retry (resuming transcript)`);
        }
        entry.failures = Math.max(0, breakerThreshold - 1);
        entry.nextBackoffMs = backoffBaseMs;
        entry.state = "spawning";
        if (tmuxHasSession(entry.tmuxName)) tmuxKillSession(entry.tmuxName);
        entry.token = mintTokenValue();
        trySpawn(entry);
        await persist();
        return;
      }

      // Already live/spawning AND the tmux session is actually present -> warm,
      // nothing to do (don't double-spawn a still-booting lane). A 'spawning'
      // lane is promoted to 'live' by markPong on the shim's first hello/pong.
      // Stable-uptime resets the failure counter (per §4 backoff reset).
      if ((entry.state === "live" || entry.state === "spawning") && tmuxHasSession(entry.tmuxName)) {
        if (entry.state === "live" && now() - entry.bootAt >= stableResetMs && entry.failures !== 0) {
          entry.failures = 0;
          entry.breakerAlertedAt = undefined;
          entry.nextBackoffMs = backoffBaseMs;
          await persist();
        }
        return;
      }

      // Entry exists but the lane is down (crashed, never-came-up, or in backoff).
      // Apply the backoff delay if we're in a backoff window, then (re)spawn.
      if (entry.state === "backoff") {
        await delay(entry.nextBackoffMs);
        if (shuttingDown) return;
      }
      if (observeSafetyRefusal(entry)) return;
      // Reap any stale tmux session before respawning (defensive).
      if (tmuxHasSession(entry.tmuxName)) tmuxKillSession(entry.tmuxName);
      // Mint a fresh one-time token for the new boot so a stale shim can't auth.
      entry.token = mintTokenValue();
      trySpawn(entry);
      await persist();
    });
  }

  /**
   * Recycle a lane. `manual` (operator `/discord recycle`) clears the breaker
   * and respawns immediately. The default (automatic, heartbeat-driven wedge
   * recycle) is treated as a FAILURE for backoff/breaker accounting — otherwise
   * a lane that wedges every ~40s would loop live->recycle->respawn->wedge with
   * zero backoff and never trip the breaker (the §4 "restart storm" vector).
   */
  async function recycleSession(sessionKey: string, reason: string, manual = false): Promise<void> {
    return enqueueLane(sessionKey, async () => {
      const entry = registry.get(sessionKey);
      if (!entry) {
        log(`recycle ignored, unknown lane: ${sessionKey}`);
        return;
      }
      if (observeSafetyRefusal(entry)) return;
      // Any recycle abandons a pending prompt-relay: the respawned lane is no
      // longer sitting at that prompt, and leaving relayPending set would make the
      // owed row's replay type itself into the fresh REPL (final-review CRITICAL).
      entry.relayPending = undefined;
      // A stale ⏳ working indicator must not outlive the process it described
      // (spec 2026-07-19) — the respawned lane re-detects if it works again.
      endWorkingBurst(entry, { stampGap: true });
      clearPendingActivityStatus(entry);
      log(`recycling lane ${sessionKey} (${manual ? "manual" : "auto"}): ${reason}`);
      // #84: count this committed recycle (entry exists → tmux is about to be
      // killed). A manual (/reset, /recycle) recycle is bucketed as "manual" via
      // the flag so it never inflates the automatic-watchdog evidence; every other
      // recycle buckets by MECHANISM. A context-relief reset and a model_cooldown
      // hop ride the manual machinery but are AUTOMATED — each keeps its own bucket.
      // Observational only.
      const category = recycleReasonCategory(reason);
      const tallyBucket =
        manual &&
        category !== "context-relief" &&
        category !== "model-hop" &&
        category !== "policy-refusal" &&
        category !== "recovery-ladder"
          ? "manual"
          : category;
      recycleCounts.set(tallyBucket, (recycleCounts.get(tallyBucket) ?? 0) + 1);
      // Per-session isolation: kill ONLY this lane's tmux session. Rotate the
      // token FIRST (before any await) so a racing reconnect from the old/wedged
      // shim with the stale token is rejected — exactly one teardown owner.
      const oldToken = entry.token;
      entry.token = mintTokenValue();
      tmuxKillSession(entry.tmuxName);
      void oldToken;
      if (shuttingDown) {
        entry.state = "dead";
        await persist();
        return;
      }
      if (manual) {
        // Operator override: clear the breaker + backoff and respawn now.
        entry.failures = 0;
        entry.breakerAlertedAt = undefined;
        entry.nextBackoffMs = backoffBaseMs;
        entry.state = "spawning";
        trySpawn(entry);
        await persist();
        return;
      }
      // Automatic (wedged) recycle: account it as a failure so a flapping lane
      // backs off and ultimately trips the breaker.
      recordFailure(entry, reason);
      if (entry.state === "breaker-open") {
        // Breaker just opened (or was already open): hold the lane, do not
        // respawn. Operator must /discord recycle (manual) to clear it.
        await persist();
        return;
      }
      // In backoff: wait the capped delay before respawning.
      await delay(entry.nextBackoffMs);
      if (shuttingDown) return;
      entry.token = mintTokenValue();
      trySpawn(entry);
      await persist();
    });
  }

  /**
   * Respawn a lane stuck in `backoff` whose backoff window has elapsed, WITHOUT
   * accounting a new failure (the failure that put it in backoff was already
   * counted by recordFailure). Driven by the sweep: a tmux-layer spawn failure
   * (ensureSession cold-start or the recycleSession respawn) leaves the lane in
   * `backoff` with no retry scheduled, so the triggering durable inbox row would
   * otherwise wait indefinitely for the NEXT user inbound. Re-checks state inside
   * the lane chain so it can't race a concurrent ensureSession into a double-spawn.
   */
  async function retryBackoffLane(sessionKey: string): Promise<void> {
    return enqueueLane(sessionKey, async () => {
      if (shuttingDown) return;
      const entry = registry.get(sessionKey);
      // Only act if it's STILL in backoff with the window elapsed — a concurrent
      // ensureSession/recycle may have already moved it on while we were queued.
      if (!entry || entry.state !== "backoff") return;
      if (now() - entry.bootAt < entry.nextBackoffMs) return;
      if (observeSafetyRefusal(entry)) return;
      log(`sweep: lane ${sessionKey} backoff window elapsed; respawning`);
      if (tmuxHasSession(entry.tmuxName)) tmuxKillSession(entry.tmuxName);
      entry.token = mintTokenValue();
      trySpawn(entry);
      await persist();
    });
  }

  /**
   * Operator `/reset`: mint a fresh random session uuid so the lane abandons its
   * current (possibly long / wedged) transcript and starts a clean conversation,
   * then manually recycle it (clears breaker + backoff, respawns now). Setting
   * freshSessionId BEFORE the recycle (which is enqueued on the lane chain) means
   * the manual respawn's trySpawn picks up the new id and --session-id's a brand-
   * new claude session. Also stamp it into poisonedTranscripts so the decision
   * survives a daemon restart (same carry-over path as the breaker half-open).
   */
  async function resetLane(sessionKey: string, reason = "user /reset"): Promise<void> {
    const entry = registry.get(sessionKey);
    if (!entry) {
      log(`reset ignored, unknown lane: ${sessionKey}`);
      return;
    }
    if (observeSafetyRefusal(entry)) return;
    const fresh = randomSessionUuid();
    entry.freshSessionId = fresh;
    poisonedTranscripts.set(sessionKey, fresh);
    log(`reset lane ${sessionKey}: fresh session ${fresh}, recycling (${reason})`);
    await recycleSession(sessionKey, reason, true);
  }

  function mintTokenValue(): string {
    return randomBytes(24).toString("hex");
  }

  function mintToken(sessionKey: string): string {
    const entry = registry.get(sessionKey);
    if (!entry) {
      // Pre-mint for a lane we haven't spawned yet (ipc may verify before
      // ensureSession lands). Create a placeholder dead entry holding the token.
      const placeholder = newEntry(sessionKey, process.cwd());
      placeholder.state = "dead";
      registry.set(sessionKey, placeholder);
      return placeholder.token;
    }
    // Read-only for a running lane: rotating the token here would invalidate the
    // live shim's env token, so its next reconnect-hello would fail verifyToken
    // and it would loop in backoff the broker never accepts. Token rotation
    // happens ONLY at (re)spawn (ensureSession/recycleSession), which is the only
    // place a fresh shim picks up the new token via its env.
    if (entry.state === "live" || entry.state === "spawning") {
      return entry.token;
    }
    entry.token = mintTokenValue();
    return entry.token;
  }

  function verifyToken(sessionKey: string, token: string): boolean {
    const entry = registry.get(sessionKey);
    if (!entry || !entry.token || !token) return false;
    return timingSafeEqualStr(entry.token, token);
  }

  function markPong(sessionKey: string): void {
    const entry = registry.get(sessionKey);
    if (!entry) return;
    releaseLaneEnv(entry.tmuxName);
    entry.lastPongAt = now();
    // The socket is demonstrably up — clear any prior disconnect so the conn-count
    // watchdog doesn't recycle a lane that has reconnected and is ponging again.
    entry.connected = true;
    entry.lastDisconnectAt = undefined;
    // Fleet-IPC watchdog signal: a real pong from any lane proves the IPC is alive.
    lastAnyPongAt = now();
    everPonged = true;
    // #104: the IPC just proved itself, so close any open first-pong window and
    // rearm it for the NEXT recovery. A real pong is the only thing that rearms.
    firstPongGraceUntil = 0;
    firstPongGraceArmed = true;
    // A healthy pong is the strongest liveness signal; if we'd marked the lane
    // down-but-present, promote it back to live without scraping any output.
    if (entry.state === "spawning") entry.state = "live";
  }

  function markDisconnect(sessionKey: string): void {
    const entry = registry.get(sessionKey);
    if (!entry) return;
    entry.connected = false;
    entry.lastDisconnectAt = now();
  }

  function markActivity(sessionKey: string): void {
    const entry = registry.get(sessionKey);
    if (!entry) return;
    const at = now();
    entry.lastActivityAt = at;
    entry.lastEgressAt = at;
  }

  function get(sessionKey: string): SessionEntry | undefined {
    return registry.get(sessionKey);
  }

  function list(): SessionEntry[] {
    return Array.from(registry.values()).map((e) => ({ ...e }));
  }

  /** Returns the lane's current transcript mtime (epoch-ms) or null. */
  function laneTranscriptMtime(entry: SessionEntry): number | null {
    if (entry.launchRuntime === "acp" && entry.acpTranscriptPath) {
      return fileMtimeMs(entry.acpTranscriptPath);
    }
    return transcriptMtimeFn(entry.cwd, entry.freshSessionId ?? sessionUuidFor(entry.sessionKey));
  }

  /** 延遲寫入嘅 Agent row，仍然可以證明 child counter 開咗新 epoch。 */
  function observeActualWork(entry: SessionEntry, pane: string): void {
    const tx =
      entry.launchRuntime === "acp" && entry.acpTranscriptPath
        ? fileTailTimestamp(entry.acpTranscriptPath, lastActualWorkMs)
        : transcriptWorkFn(entry.cwd, entry.freshSessionId ?? sessionUuidFor(entry.sessionKey));
    if (tx !== null && Number.isFinite(tx) && tx <= now() && tx > (entry.lastTranscriptWorkAt ?? -Infinity)) {
      entry.lastTranscriptWorkAt = tx;
      entry.lastWorkAt = Math.max(entry.lastWorkAt ?? tx, tx);
      // 舊 history 唔可以當成新 counter reset 嘅證據。
      if (tx >= entry.bootAt && now() - tx <= replySlaMs) entry.workTokenPeaks = undefined;
    }
    const counters = parsePaneTokenCounters(parsePaneStatus(pane));
    const peaks = entry.workTokenPeaks ??= {};
    for (const [key, value] of Object.entries(counters)) {
      const previous = peaks[key];
      if (previous !== undefined && value > previous) entry.lastWorkAt = now();
      peaks[key] = Math.max(previous ?? value, value);
    }
  }

  function clearPendingActivityStatus(entry: SessionEntry): void {
    entry.slaStatusAt = undefined;
    if (!entry.slaPendingActive) return;
    entry.slaPendingActive = false;
    try { onWorking?.(entry.sessionKey, null, "pending"); } catch { /* never crash the sweep */ }
  }

  function pendingActivityStatus(entry: SessionEntry, owedAt: number, activityAt: number): void {
    if (!onWorking || entry.launchRuntime === "acp") return;
    endWorkingBurst(entry, { stampGap: false });
    const since = entry.slaStatusAt ?? Math.max(entry.bootAt, owedAt);
    if (now() - since < 120_000) return;
    entry.slaStatusAt = now();
    const idleMs = now() - activityAt;
    const recent = entry.lastWorkAt !== undefined && now() - entry.lastWorkAt < 120_000 ||
      entry.lastEgressAt !== undefined && now() - entry.lastEgressAt < 120_000;
    const text = recent
      ? "仲有活動，等緊回覆 / still active; reply pending"
      : `已經 ${Math.floor(idleMs / 60_000)} 分鐘冇新活動，等緊回覆 / no new activity for ${Math.floor(idleMs / 60_000)}m; reply pending`;
    entry.slaPendingActive = true;
    try { onWorking(entry.sessionKey, text, "pending"); } catch { /* never crash the sweep */ }
  }

  /** Returns when the lane last wrote assistant PROSE (epoch-ms) or null. */
  function laneAssistantTextMs(entry: SessionEntry): number | null {
    if (entry.launchRuntime === "acp" && entry.acpTranscriptPath) {
      return fileTailTimestamp(entry.acpTranscriptPath, lastAssistantTextMs);
    }
    return transcriptAssistantTextFn(
      entry.cwd,
      entry.freshSessionId ?? sessionUuidFor(entry.sessionKey),
    );
  }

  /**
   * End a working burst (spec 2026-07-19): clear the channel ⏳ if one was posted
   * (onWorking null), drop the state, and stamp the min-gap unless the clear is a
   * handoff to an open turn — the continue-after-final case (the feature's whole
   * point) must not be delayed by a gap stamped at handoff time.
   */
  function endWorkingBurst(entry: SessionEntry, o: { stampGap: boolean }): void {
    const w = entry.working;
    if (!w) return;
    entry.working = undefined;
    if (!w.noted) return;
    if (o.stampGap) entry.workingLastEndAt = now();
    try {
      onWorking?.(entry.sessionKey, null, "working");
    } catch {
      /* never crash the sweep/recycle */
    }
  }

  /** #80: kill hermes-* tmux sessions that carry OUR sock in their env but are
   *  not in the registry (spawn persisted nowhere → invisible to every other
   *  mechanism). Best-effort; any tmux failure is a silent no-op. */
  function sweepOrphanTmux(): void {
    const r = tmux(["list-sessions", "-F", "#{session_name}"]);
    if (r.status !== 0) return;
    const known = new Set(Array.from(registry.values()).map((e) => e.tmuxName));
    for (const raw of r.stdout.split("\n")) {
      const name = raw.trim();
      if (!name || !/^hermes-.+-[0-9a-f]{8}$/.test(name) || known.has(name)) continue;
      const env = tmux(["show-environment", "-t", name, "HERMES_BROKER_SOCK"]);
      if (env.status === 0 && env.stdout.trim() === `HERMES_BROKER_SOCK=${sockPath}`) {
        log(`sweep: killing orphan tmux ${name} (ours, not in registry — leaked spawn)`);
        tmuxKillSession(name);
      }
    }
  }

  /** Who a memory-guard tree belongs to, for the log line + alert: the lane
   *  whose pane it runs under, else whether some other claude still owns it. */
  function treeOwner(rows: ProcRow[], root: number): string {
    const chain = ancestorPids(rows, root);
    for (const entry of registry.values()) {
      if (tmuxPanePids(entry.tmuxName).some((pane) => chain.has(pane))) return entry.sessionKey;
    }
    const underClaude = rows.some((r) => r.pid !== root && chain.has(r.pid) && isAgent(r));
    return underClaude ? "(non-hermes claude)" : "(orphan)";
  }

  /**
   * Memory guard (2026-09-24), throttled to MEM_GUARD_INTERVAL_MS: SIGKILL any
   * command tree a claude on this host spawned whose summed memory (top's MEM —
   * the footprint Activity Monitor shows, swap included — not RSS) is over
   * memGuardBytes, then alert the operator. Silent otherwise. It is the
   * backstop for what tmuxKillSession cannot reach: a runaway command under a
   * lane that is still alive, and trees already orphaned (before that fix, or
   * by a daemon restart). A tree = one Bash-tool command: its snapshot shell
   * and everything under it, minus any nested claude and that claude's own
   * subtree (the guard judges those separately). The alert names the argv0s
   * only — a full command line can carry a secret.
   */
  function sweepMemoryGuard(): void {
    if (memGuardBytes <= 0 || now() - lastMemGuardAt < MEM_GUARD_INTERVAL_MS) return;
    lastMemGuardAt = now();
    try {
      const rows = listProcessesFn();
      const roots = claudeCommandTreeRoots(rows);
      if (roots.length === 0) return;
      // Never judge a tree the broker itself runs inside (a daemon started from
      // a Bash-tool command during development).
      const self = ancestorPids(rows, process.pid);
      const trees = roots
        .map((root) => ({ root, pids: descendantPids(rows, [root], { stopAtAgents: true }) }))
        .filter((t) => !t.pids.some((pid) => self.has(pid)));
      if (trees.length === 0) return;
      const mem = readProcessMemoryFn(trees.flatMap((t) => t.pids));
      const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
      for (const tree of trees) {
        const bytes = tree.pids.reduce((sum, pid) => sum + (mem.get(pid) ?? 0), 0);
        if (bytes <= memGuardBytes) continue;
        const owner = treeOwner(rows, tree.root);
        const names = argv0Summary(rows, tree.pids);
        // Root first: it is typically the loop that would start the next grep.
        if (tree.root > 1 && !self.has(tree.root)) killPidFn(tree.root, "SIGKILL");
        killProcessTree(rows, tree.pids);
        const msg = `memory guard: kill 咗一棵食緊 ${gb(bytes)} GB 嘅 command tree(上限 ${gb(memGuardBytes)} GB)— root pid ${tree.root}, ${tree.pids.length} 個 process: ${names}`;
        log(`memguard: ${owner}: ${msg}`);
        try {
          onAlert?.(owner, msg);
        } catch {
          /* never crash the sweep */
        }
      }
    } catch (err) {
      log(`memguard error: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /**
   * Idle context-relief cycle (spec 2026-08-05), one lane per call — driven from
   * the sweep loop. Two halves:
   *
   *  IN-FLIGHT (entry.relief set — runs for ANY lane state, so a lane that dips
   *  into backoff mid-distill doesn't stall the monitor):
   *    - distill row answered → resetLane (fresh session id; a recycle's
   *      --resume would keep the bloated context) + a ✅ channel notice.
   *    - unanswered past reliefDistillTimeoutMs → ABORT: clear the state and
   *      alert the operator. NEVER reset without a completed distill.
   *
   *  TRIGGER (no relief in flight — live/healthy/quiet lanes only): idle ≥
   *  reliefIdleMs, nothing owed, no relay/working burst, pane idle with the
   *  footer showing ≥ reliefContextPct "% context used", and ≥ reliefMinGapMs
   *  since this lane's last cycle → inject the distill inbound (durable inbox,
   *  dedup id `relief:<key>:<ts>`) + a ♻️ channel notice. The distill row makes
   *  the lane OWED, so the trigger's own nothing-owed guard prevents re-entry;
   *  the SLA/nudge machinery applies to the row like any other message.
   *
   *  THRASH ALERT (2026-08-14): the pane capture also feeds an alert-only
   *  detector for Claude Code's "Autocompact is thrashing" banner — the one
   *  state that looks neither idle nor answerable, so neither this trigger nor
   *  the reply-SLA would ever surface it on its own.
   */
  function currentModelMapping(): Readonly<Record<string, string>> | undefined {
    return typeof opts.modelMapping === "function" ? opts.modelMapping() : opts.modelMapping;
  }

  function currentLaneProviders(): LaneProviderMap | undefined {
    return typeof opts.laneProviders === "function" ? opts.laneProviders() : opts.laneProviders;
  }

  function currentAcpSettings(): AcpRuntimeSettings | undefined {
    return typeof opts.acpSettings === "function" ? opts.acpSettings() : opts.acpSettings;
  }

  function laneOverrideFor(cwd: string): { model?: string; effort?: string } | undefined {
    try {
      return laneOverridesFor?.(cwd);
    } catch (err) {
      log(`lane override lookup failed for ${cwd}: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /**
   * Hop return (2026/10/04, infra-37). A modelHop is sticky for its owed row, and
   * the way back is a respawn — but nothing respawned an idle lane, so with
   * idle-reap off (mini) three lanes hopped to gpt during the 18:54 outage were
   * still on it 40 minutes after Claude recovered. Here: once nothing is owed and
   * the lane has been quiet a minute, canary the lane's OWN model at most every
   * hopReturnProbeMs; when it answers, recycle (--resume keeps the conversation)
   * and the spawn — no row owed — launches on the own model. A canary that fails
   * leaves the lane where it is, so it never bounces back into the same 429.
   */
  function sweepHopReturn(entry: SessionEntry, pending: Promise<void>[]): void {
    const hop = entry.modelHop;
    if (!hop || entry.state !== "live" || entry.launchProvider !== "laneApi" || !canaryProbe || hopReturnProbeMs <= 0 || shuttingDown) return;
    if (entry.hopReturn?.inFlight) return;
    if (oldestUnansweredAt?.(entry.sessionKey) != null) return;
    const quietSince = Math.max(entry.lastActivityAt, laneTranscriptMtime(entry) ?? 0);
    if (now() - quietSince < 60_000) return;
    if (entry.hopReturn && now() - entry.hopReturn.lastAt < hopReturnProbeMs) return;
    const override = laneOverrideFor(entry.cwd);
    const requested = override?.model ? normalizeModel(override.model) : laneModel;
    let requestedRoute: LaneRoute;
    try {
      requestedRoute = resolveLaneRoute(requested, {
        laneApi,
        laneProviders: currentLaneProviders(),
        modelMapping: currentModelMapping(),
      });
    } catch {
      return;
    }
    if (requestedRoute.provider !== "laneApi" || requestedRoute.explicit) return;
    const own = requestedRoute.wireModel;
    const current = resolvePlanModel(hop.model, entry.fallbackPlan);
    if (!own || own.toLowerCase() === current.toLowerCase()) return;
    const sk = entry.sessionKey;
    const requestedProviderAtStart = entry.requestedProvider;
    const requestedModelAtStart = entry.requestedModel;
    entry.hopReturn = { lastAt: now(), inFlight: true };
    pending.push(
      (async () => {
        let verdict: "ok" | "fail" | "unavailable" = "unavailable";
        try {
          verdict = await canaryProbe(own);
        } catch {
          verdict = "unavailable";
        }
        if (entry.hopReturn) entry.hopReturn.inFlight = false;
        // The probe takes seconds: act only if nothing moved underneath it.
        if (
          registry.get(sk) !== entry ||
          shuttingDown ||
          entry.modelHop !== hop ||
          entry.requestedProvider !== requestedProviderAtStart ||
          entry.requestedModel !== requestedModelAtStart
        ) return;
        if (oldestUnansweredAt?.(sk) != null) return;
        if (verdict !== "ok") {
          log(`sweep: lane ${sk} still on ${hop.model} (model hop); canary on ${own}: ${verdict}`);
          return;
        }
        const from = resolvePlanModel(hop.model, entry.fallbackPlan);
        log(`sweep: lane ${sk} canary ok on ${own}; leaving ${from} (model hop) — recycling back`);
        try {
          onStatus?.(sk, `🔀 ${own} 好返，轉返用 ${own} / ${own} is answering again — back on it`);
        } catch {
          /* never crash the sweep */
        }
        entry.hopReturn = undefined;
        await recycleSession(sk, `model_cooldown hop return to ${own} (sweep)`, true).catch(() => undefined);
      })(),
    );
  }

  function sweepContextRelief(entry: SessionEntry, pending: Promise<void>[], cachedPane?: string): void {
    if (!reliefEnabled) return;
    if (entry.launchRuntime === "acp") return;
    // Fail-safe: without all three seams the cycle can neither verify nor act.
    if (!injectRelief || !reliefRowAnswered || !oldestUnansweredAt) return;

    const r = entry.relief;
    if (r) {
      if (r.seq !== undefined && reliefRowAnswered(r.seq)) {
        entry.relief = undefined;
        log(`context-relief: distill answered for ${entry.sessionKey}; resetting to a fresh session`);
        pending.push(
          resetLane(entry.sessionKey, "context-relief reset")
            .then(() => {
              try {
                onStatus?.(
                  entry.sessionKey,
                  "✅ 開咗新 session,舊對話已經 distill 落 memory / fresh session ready",
                );
              } catch {
                /* never crash the sweep */
              }
            })
            .catch(() => undefined),
        );
        void persist().catch(() => undefined);
      } else if (now() > suspendGraceUntil && now() - r.startedAt > reliefDistillTimeoutMs) {
        // The post-wake grace also holds the timeout: a sleep gap freezes the
        // lane's chance to answer, not the wall clock.
        entry.relief = undefined;
        log(
          `context-relief: distill unanswered ${Math.round((now() - r.startedAt) / 1000)}s for ${entry.sessionKey}; aborting cycle (no reset)`,
        );
        try {
          onAlert?.(entry.sessionKey, "context-relief distill 冇回應 — lane 可能已經塞死,考慮手動 /reset");
        } catch {
          /* never crash the sweep */
        }
        void persist().catch(() => undefined);
      }
      return;
    }

    // Trigger evaluation. Cheap guards first, then the pane capture — which now
    // sits ABOVE the idle/busy gates because the thrash detector below has to
    // see a lane that defeats both of them (see its comment).
    if (entry.state !== "live") return;
    if (now() <= suspendGraceUntil) return;
    if (entry.connected === false) return;
    if (now() - entry.lastPongAt > staleLanePongMs) return;
    if (!tmuxHasSession(entry.tmuxName)) return; // a dead tmux is the liveness sweep's job
    const pane = cachedPane ?? capturePaneFn(entry.tmuxName);
    const owedAt = oldestUnansweredAt(entry.sessionKey);

    // Autocompact thrashing — Claude Code's own banner saying the context refills
    // to the limit within a few turns of every compact. It is the one state that
    // defeats BOTH cheap guards below: the compacts write the transcript
    // continuously (never idle) and leave a "✳ Compacting conversation…" status
    // line up (always busy), so a thrashing lane would otherwise be invisible
    // here forever.
    //
    // This block owns the WHOLE thrash lifecycle — clock, alert, auto-reset —
    // because it is the one place that captures a pane for every live lane on
    // every sweep. The reply-SLA's thrash branch only declines to recycle (a
    // recycle re-loads the same bloated context); the rescue happens here.
    //
    // A distill is pointless mid-compact — the lane could not answer one — so a
    // thrashing lane always returns. The clock runs for OWED lanes too: those
    // are the ones that actually need rescuing, and skipping them would also
    // leave a stale `thrashSince` behind that auto-resets a later episode
    // instantly.
    const thrash = paneAutocompactThrash(pane);
    if (thrash) {
      const since = entry.thrashSince ?? now();
      entry.thrashSince = since;

      // Alert once per episode. An owed lane is the reply-SLA's to narrate — it
      // posts its own hold notice — so stay quiet there and just rescue.
      if (reliefThrashAlert && owedAt === null && !entry.thrashAlerted) {
        entry.thrashAlerted = true;
        log(`context-relief: autocompact thrashing on ${entry.sessionKey}: ${thrash.line}`);
        const plan =
          thrashResetMs > 0
            ? `再 thrash ${Math.round(thrashResetMs / 60_000)} 分鐘就自動開新 session`
            : "考慮 /clear 或者手動 reset";
        try {
          onAlert?.(
            entry.sessionKey,
            `autocompact thrashing — compact 完幾個 turn 又即刻爆滿,lane 卡死喺度;${plan}: ${thrash.line}`,
          );
        } catch {
          /* never crash the sweep */
        }
      }

      // Auto-reset once the episode has run unbroken for the full grace. The
      // reset respawns the lane on a fresh session, so the pane comes back
      // banner-free and this clock re-arms from zero — that IS the rate limit:
      // at most one auto-reset per thrashResetMs of CONTINUOUS thrashing, no
      // separate cooldown field needed. Delivered-but-unanswered rows replay on
      // respawn, so an owed lane gets its question re-asked against the fresh
      // context instead of needing a hand rescue.
      if (thrashResetMs > 0 && now() - since >= thrashResetMs) {
        entry.thrashSince = undefined;
        entry.thrashAlerted = false;
        log(
          `context-relief: autocompact thrashing ${Math.round((now() - since) / 1000)}s on ${entry.sessionKey}; auto-resetting to a fresh session`,
        );
        pending.push(
          resetLane(entry.sessionKey, "autocompact thrash auto-reset")
            .then(() => {
              try {
                onStatus?.(
                  entry.sessionKey,
                  "🌀 autocompact 一直 thrash,已經自動開咗新 session / auto-reset after sustained autocompact thrashing",
                );
              } catch {
                /* never crash the sweep */
              }
            })
            .catch(() => undefined),
        );
      }
      return;
    }
    entry.thrashSince = undefined;
    entry.thrashAlerted = false;

    if (entry.relayPending || entry.working) return;
    if (now() - (entry.reliefLastAt ?? 0) < reliefMinGapMs) return;
    // Same idle definition as the idle-reap: transcript writes count as activity,
    // so a lane doing silent autonomous work is never distilled mid-task.
    const idleSince = Math.max(entry.lastActivityAt, laneTranscriptMtime(entry) ?? 0);
    if (now() - idleSince < reliefIdleMs) return;
    if (owedAt !== null) return;
    if (parsePaneStatus(pane) !== null) return; // live status line = actively working
    const pct = parseContextPct(pane);
    if (pct === null || pct < reliefContextPct) return;

    // TRIGGER. Set the phase synchronously (blocks a racing next sweep) but
    // stamp the min-gap only on a SUCCESSFUL injection, so a transient inject
    // failure (ipc still booting / no chat route yet) retries next sweep
    // instead of burning the 24h gap.
    const startedAt = now();
    entry.relief = { phase: "distill", startedAt };
    const dedupId = `relief:${entry.sessionKey}:${startedAt}`;
    const idleMin = Math.round((now() - idleSince) / 60_000);
    log(`context-relief: lane ${entry.sessionKey} at ${pct}% context, idle ${idleMin}m; injecting distill (${dedupId})`);
    pending.push(
      (async () => {
        const res = await injectRelief(entry.sessionKey, entry.cwd, distillFrame(pct), dedupId);
        const cur = registry.get(entry.sessionKey);
        if (!cur) return;
        if (!res) {
          if (cur.relief?.startedAt === startedAt) cur.relief = undefined;
          log(`context-relief: distill injection failed for ${entry.sessionKey}; will retry next sweep`);
          return;
        }
        if (cur.relief?.startedAt === startedAt) cur.relief.seq = res.seq;
        cur.reliefLastAt = startedAt;
        try {
          onStatus?.(
            cur.sessionKey,
            `♻️ context ${pct}% + idle — 收埋重點,開新 session / distilling then resetting`,
          );
        } catch {
          /* never crash the sweep */
        }
        await persist();
      })().catch(() => undefined),
    );
  }

  /**
   * Recovery ladder: stop climbing for this owed row. Holds like the N-cap
   * give-up — the lane stays live for NEW messages — and speaks once: every
   * caller is a rung transition, and a `held` row is skipped by the sweep.
   */
  function ladderGiveUp(entry: SessionEntry, owedAt: number, owedS: number, why: string): void {
    entry.ladder = { owedAt, step: "held" };
    let verdict = "";
    try {
      const v = opts.deliveryVerdict?.(entry.cwd);
      if (v) verdict = ` — ${v}`;
    } catch {
      /* a diagnosis is never worth losing the alert over */
    }
    log(`sweep: lane ${entry.sessionKey} recovery ladder gave up — ${why} (owed ${owedS}s)${verdict}; holding — needs /recycle or a re-send`);
    try {
      onStatus?.(entry.sessionKey, "⚠️ 重啟同開新 session 都覆唔到，已經通知咗 — 要人手 /recycle 或者重新 send / still no reply after recovery attempts — holding; /recycle or resend");
    } catch {
      /* never crash the sweep */
    }
    try {
      onAlert?.(entry.sessionKey, `reply-SLA recovery ladder gave up — ${why} (owed ${owedS}s)${verdict}; /recycle or re-send`);
    } catch {
      /* never crash the sweep */
    }
  }

  /**
   * Unknown-error recovery ladder (2026-09-28), one rung per call. Reached only
   * from the SLA N-cap, after one plain recycle failed to clear an owed row whose
   * error nothing earlier in the breach chain could name. Each rung acts at most
   * once per owed row:
   *   1. fresh session — rules out a poisoned transcript or an overfull context;
   *   2. canary — a fixed benign request on the lane's own model tells "this row"
   *      from "upstream": ok → quarantine the row + reset; fail → hop to the first
   *      chain model that passes the same canary; unavailable → hold;
   *   3. still stuck after a hop → hold.
   * Never hops on error text (a refusal is not an outage — only a failed benign
   * canary is), and the owed content never leaves the lane.
   */
  function climbRecoveryLadder(
    entry: SessionEntry,
    owedAt: number,
    owedS: number,
    hopChain: string[],
    wireOf: (m: string) => string,
  ): Promise<void> | undefined {
    const sk = entry.sessionKey;
    const rung = entry.ladder?.owedAt === owedAt ? entry.ladder : undefined;
    if (rung === undefined) {
      // Loop guard, same shape as the usage-policy one: a third stuck row in an
      // hour means something a reset does not clear, and another quarantine would
      // only eat the next innocent message.
      const hourAgo = now() - 3_600_000;
      entry.ladderRuns = (entry.ladderRuns ?? []).filter((t) => t > hourAgo);
      if (entry.ladderRuns.length >= 2) {
        ladderGiveUp(entry, owedAt, owedS, "loop guard spent (2 ladder runs this hour)");
        return undefined;
      }
      entry.ladderRuns.push(now());
      entry.ladder = { owedAt, step: "reset" };
      const owedMin = Math.max(1, Math.round(owedS / 60));
      log(`sweep: lane ${sk} reply-SLA breach survived a recycle (owed ${owedS}s); recovery ladder: fresh session (${entry.ladderRuns.length}/2 this hour)`);
      try {
        onStatus?.(sk, `🔁 ${owedMin} 分鐘冇回應，重啟都唔掂，開緊新 session 再試 / no reply ${owedMin}m after a restart — retrying in a fresh session`);
      } catch {
        /* never crash the sweep */
      }
      return resetLane(sk, "recovery-ladder fresh reset (sweep)");
    }
    if (rung.step === "hopped") {
      ladderGiveUp(entry, owedAt, owedS, "still stuck after a model hop");
      return undefined;
    }
    if (rung.step === "held" || rung.inFlight === true) return undefined;
    // A host without laneApi still gets rung 1 — a fresh session needs no probe —
    // but has no canary to tell "this row" from "upstream", so it stops here.
    if (!canaryProbe || entry.launchProvider !== "laneApi") {
      const reason = !canaryProbe
        ? "a fresh session did not help either, and no canary is wired (laneApi unset)"
        : "a fresh session did not help either, and no laneApi canary is allowed for an explicit provider route";
      ladderGiveUp(entry, owedAt, owedS, reason);
      return undefined;
    }
    // "reset" (the fresh session did not help either) or "canary" (a probe that
    // was abandoned mid-flight) → probe now. inFlight is set synchronously so the
    // next 30s sweep holds instead of starting a second probe.
    rung.step = "canary";
    rung.inFlight = true;
    return runLadderCanary(entry, owedAt, owedS, hopChain, wireOf);
  }

  async function runLadderCanary(
    entry: SessionEntry,
    owedAt: number,
    owedS: number,
    hopChain: string[],
    wireOf: (m: string) => string,
  ): Promise<void> {
    try {
      await ladderCanaryVerdict(entry, owedAt, owedS, hopChain, wireOf);
    } finally {
      // Every verdict replaces the rung; one still at "canary" here was abandoned
      // mid-flight (lane gone, broker stopping) — let the next breach re-probe it.
      const l = entry.ladder;
      if (l?.owedAt === owedAt && l.step === "canary") l.inFlight = false;
    }
  }

  async function ladderCanaryVerdict(
    entry: SessionEntry,
    owedAt: number,
    owedS: number,
    hopChain: string[],
    wireOf: (m: string) => string,
  ): Promise<void> {
    const sk = entry.sessionKey;
    const ask = async (model: string | undefined): Promise<"ok" | "fail" | "unavailable"> => {
      if (!canaryProbe) return "unavailable";
      try {
        return await canaryProbe(model);
      } catch {
        return "unavailable";
      }
    };
    const launchProviderAtStart = entry.launchProvider;
    const requestedProviderAtStart = entry.requestedProvider;
    const requestedModelAtStart = entry.requestedModel;
    // The probes take seconds; by the time one returns the lane may be gone, the
    // broker stopping, or the row answered — act on none of those.
    const gone = (): boolean => {
      if (
        entry.launchProvider !== launchProviderAtStart ||
        entry.requestedProvider !== requestedProviderAtStart ||
        entry.requestedModel !== requestedModelAtStart
      ) {
        entry.ladder = undefined;
        log(`sweep: lane ${sk} recovery ladder: provider changed while the canary ran; discarding stale verdict`);
        return true;
      }
      if (registry.get(sk) !== entry || shuttingDown || entry.ladder?.owedAt !== owedAt) return true;
      if (observeSafetyRefusal(entry)) return true;
      if (oldestUnansweredAt?.(sk) === owedAt) return false;
      entry.ladder = undefined;
      log(`sweep: lane ${sk} recovery ladder: owed row answered while the canary ran; standing down`);
      return true;
    };
    const curWire = entry.launchModel ? wireOf(entry.launchModel) : undefined;
    let verdict = await ask(curWire);
    if (gone()) return;
    if (verdict === "fail") verdict = await ask(curWire); // one retry: a single 429 / 5xx is noise
    if (gone()) return;

    if (verdict === "unavailable") {
      ladderGiveUp(entry, owedAt, owedS, `canary could not run on ${curWire ?? "the default model"}`);
      return;
    }

    if (verdict === "ok") {
      // Upstream answers a trivial request on this very model, and a fresh session
      // still could not answer the row. Unless the lane DID write an answer that
      // never reached the reply tool (an egress fault — quarantining would lose a
      // good row), the row itself is what cannot be processed.
      const textMs = laneAssistantTextMs(entry);
      if (textMs !== null && textMs > owedAt) {
        ladderGiveUp(entry, owedAt, owedS, "upstream answers and the lane wrote a reply after the row, but it never reached the reply tool (egress fault, not the row)");
        return;
      }
      entry.ladder = { owedAt, step: "held" };
      let closed: number | null = null;
      try {
        closed = quarantineOwedFn ? quarantineOwedFn(sk) : null;
      } catch (e) {
        // A reset without the quarantine would replay the same row — hold instead.
        log(`sweep: lane ${sk} recovery ladder quarantine failed, not resetting: ${e}`);
      }
      if (closed === null) {
        ladderGiveUp(entry, owedAt, owedS, `the row looks unprocessable but ${quarantineOwedFn ? "the quarantine failed" : "no quarantine seam is wired"}`);
        return;
      }
      log(`sweep: lane ${sk} recovery ladder: canary ok on ${curWire}, fresh session still stuck — quarantined ${closed} owed row(s), resetting (owed ${owedS}s)`);
      try {
        onStatus?.(sk, `🧯 呢條 message 處理唔到，已隔離 ${closed} 條未覆嘅 message 同開新 session，請重新 send / couldn't process this message — quarantined ${closed} owed message(s) and reset, please resend`);
      } catch {
        /* never crash the sweep */
      }
      try {
        onAlert?.(sk, `recovery ladder quarantined ${closed} owed row(s) — upstream answers a canary on ${curWire} but a fresh session still could not answer the row (owed ${owedS}s)`);
      } catch {
        /* never crash the sweep */
      }
      await resetLane(sk, "recovery-ladder quarantine reset (sweep)");
      return;
    }

    // "fail": upstream will not answer even a trivial request on this model — the
    // row is not the problem, so never quarantine it. Hop to the first chain model
    // that passes the same canary, once per model (modelHop.left), exactly like the
    // cooldown hop; the lane returns to its own model on the next row's spawn.
    const left = entry.modelHop?.left ?? [];
    let tried = 0;
    for (const m of hopChain) {
      const w = wireOf(m);
      if (w === curWire || left.includes(w)) continue;
      tried += 1;
      const r = await ask(w);
      if (gone()) return;
      if (r !== "ok") continue;
      const leftWire = curWire ?? "default";
      entry.modelHop = { owedAt, model: m, left: [...left, leftWire] };
      entry.ladder = { owedAt, step: "hopped" };
      const target = resolvePlanModel(m, entry.fallbackPlan);
      log(`sweep: lane ${sk} recovery ladder: canary failed on ${leftWire}, passed on ${target}; hopping (owed ${owedS}s)`);
      try {
        onStatus?.(sk, `🔀 ${modelDisplayName(leftWire)} 上游連簡單 request 都覆唔到，轉用 ${modelDisplayName(target)} 再試 / ${modelDisplayName(leftWire)} failed a trivial request upstream — retrying on ${modelDisplayName(target)}`);
      } catch {
        /* never crash the sweep */
      }
      try {
        onAlert?.(sk, `lane hopped by the recovery ladder — canary failed on ${leftWire}, passed on ${target}; respawning (owed ${owedS}s)`);
      } catch {
        /* never crash the sweep */
      }
      await recycleSession(sk, `recovery-ladder hop to ${target} (sweep)`, true);
      return;
    }
    entry.ladder = { owedAt, step: "held" };
    log(`sweep: lane ${sk} recovery ladder: canary failed on ${curWire} and on ${tried} chain model(s) — upstream outage, holding; owed row kept (owed ${owedS}s)`);
    try {
      onStatus?.(sk, "⚠️ 上游連最簡單嘅 request 都覆唔到，等緊上游恢復 — 你條 message 冇刪 / upstream is not answering even a trivial request — holding, your message is kept");
    } catch {
      /* never crash the sweep */
    }
    try {
      onAlert?.(sk, `upstream outage suspected — recovery ladder canary failed on ${curWire} and on ${tried} chain model(s); lane holding, owed row kept (owed ${owedS}s); /recycle once upstream recovers`);
    } catch {
      /* never crash the sweep */
    }
  }

  /**
   * Low-frequency liveness sweep. The IPC heartbeat can only ping CONNECTED
   * shims, so a lane whose claude/tmux dies while IDLE (no traffic) is invisible
   * to it — it would only self-heal on the next inbound. This sweep closes that
   * hole: any 'live' lane whose tmux session is gone (dead), and any 'spawning'
   * lane that has overshot its connect window, is recycled (automatic → backoff
   * + breaker). Per-session isolation: each entry handled independently.
   */
  async function sweepOnce(): Promise<void> {
    if (shuttingDown) return;
    // Suspend grace: if far more wall-clock passed since the last sweep than the
    // sweep cadence, the MACHINE slept — every pong timestamp is frozen, not
    // evidence of a wedge. Open a short reconnect WINDOW (suspendGraceUntil) instead
    // of bumping every lastPongAt: the old blanket bump marked dead shims as fresh, so
    // on a notebook that keeps sleeping every gap re-armed the wedge countdown and a
    // genuinely dead lane was masked forever (T1a). The window suppresses the wedge
    // recycle for suspendGraceMs after a wake (lanes are mid-reconnect → don't mass-
    // recycle them, the 2026-06-12 incident) but leaves the real pong age intact, so a
    // lane that never re-pongs IS recycled the instant the window passes.
    const sinceLastSweep = now() - lastSweepAt;
    lastSweepAt = now();
    if (sweepIntervalMs > 0 && sinceLastSweep > sweepIntervalMs * 3) {
      log(
        `sweep: suspend gap detected (${Math.round(sinceLastSweep / 1000)}s since last sweep); opening a ${Math.round(suspendGraceMs / 1000)}s reconnect window`,
      );
      suspendGraceUntil = now() + suspendGraceMs;
      // Give the fleet a fresh reconnect window after a wake before the fleet-IPC
      // watchdog can fire — otherwise the sleep-duration silence would trip it the
      // instant the machine wakes, before any shim has had a chance to reconnect.
      lastAnyPongAt = now();
      return;
    }
    // Fleet-IPC watchdog: the WHOLE fleet has gone silent (no real pong from ANY
    // lane) past fleetSilenceMs. Per-lane recycle can't fix this — the respawns just
    // re-fail into the same dead IPC — so exit and let launchd respawn a clean daemon
    // (mirrors the REST watchdog). Only armed once the fleet has ponged at least once
    // so a cold boot still warming up isn't nuked. Checked BEFORE the per-lane loop so
    // we don't kick off a futile recycle storm first.
    // Count only lanes that are SUPPOSED to be talking. A breaker-held or
    // backing-off lane is deliberately not running, so its silence is the breaker
    // working, not dead IPC — and exiting cannot clear it. On a small host where
    // every lane is held that made an unbreakable respawn loop (2026-09-06 iMac,
    // 2 lanes, 65 boots in one morning).
    let pongExpected = 0;
    const safetyPanes = new Map<string, string>();
    for (const e of registry.values()) {
      if (!observeSafetyRefusal(e, safetyPanes) && relayable(e)) pongExpected += 1;
    }
    await writeChain;
    // #104: coming back from "no eligible lane at all" — give that recovery one
    // bounded window to produce its first pong before the watchdog may fire.
    if (pongExpected > 0 && prevPongExpected === 0 && firstPongGraceArmed) {
      firstPongGraceUntil = now() + fleetSilenceMs;
      firstPongGraceArmed = false;
      log(
        `sweep: fleet back to ${pongExpected} running lane(s) after none; allowing ${Math.round(
          fleetSilenceMs / 1000,
        )}s for a first pong before the fleet-IPC watchdog re-arms`,
      );
    }
    prevPongExpected = pongExpected;
    if (
      onFleetSilence &&
      fleetSilenceMs > 0 &&
      everPonged &&
      pongExpected > 0 &&
      now() >= firstPongGraceUntil &&
      now() - lastAnyPongAt > fleetSilenceMs
    ) {
      log(
        `sweep: FLEET-WIDE silence ${Math.round(
          (now() - lastAnyPongAt) / 1000,
        )}s (no pong from any of ${pongExpected} running lane(s)); exiting for a clean respawn`,
      );
      onFleetSilence();
      return;
    }
    // #80: orphan-tmux sweep. A crash between `tmux new-session` and persist()
    // (or a swallowed persist failure) leaves a hermes-* lane NO mechanism can
    // see — a full claude session burning the subscription forever, its shim
    // reconnect-looping on verifyToken. Enumerate tmux and kill any lane that
    // carries OUR broker sock in its session env (provably spawned by a broker
    // for this cwd-hash — a peer daemon's lanes carry a different sock path)
    // but is absent from the registry.
    sweepOrphanTmux();
    // #84: piggyback the low-frequency recycle-tally summary here (throttled to
    // ~1/hour). Runs before the per-lane loop so the logged snapshot reflects the
    // tally as-of sweep-start, independent of any recycle this same sweep triggers.
    maybeLogRecycleTally();
    // Memory guard (2026-09-24): kill a runaway command tree before it drives the
    // host into swap and wedges every lane on it. Off unless memGuardBytes is set.
    sweepMemoryGuard();
    const pending: Promise<void>[] = [];
    for (const entry of registry.values()) {
      if (isSafetyRefusalHeld(entry.sessionKey)) continue;
      // Context-relief cycle (spec 2026-08-05): monitor an in-flight distill for
      // EVERY lane state (a backoff dip must not stall the answered/timeout
      // machine), and evaluate the trigger for live+healthy+quiet lanes. Runs
      // before the idle-reap so a triggered cycle isn't raced by a reap.
      sweepContextRelief(entry, pending, safetyPanes.get(entry.sessionKey));
      sweepHopReturn(entry, pending);
      // Idle-reap first: a lane with no user activity for idleReapMs is killed
      // outright (no respawn) and dropped from the registry; the next inbound
      // cold-starts it via ensureSession. Takes priority over the liveness checks
      // below (a long-idle lane shouldn't be recycled-then-reaped).
      // Only a LIVE lane is reapable: reaping a breaker-open/backoff lane would
      // erase its failure bookkeeping and let the next inbound cold-start a
      // poisoned lane past the cooldown (#1). The body runs through enqueueLane
      // so it can't interleave with a queued ensureSession/recycleSession, with a
      // re-check inside (an inbound may have arrived while queued).
      if (idleReapMs > 0 && entry.state === "live") {
        const tx = laneTranscriptMtime(entry);
        const idleSince = Math.max(entry.lastActivityAt, tx ?? 0);
        if (now() - idleSince > idleReapMs) {
          const reapKey = entry.sessionKey;
          void enqueueLane(reapKey, async () => {
            const e = registry.get(reapKey);
            if (!e || e.state !== "live" || observeSafetyRefusal(e)) return;
            const txr = laneTranscriptMtime(e);
            const idleSinceR = Math.max(e.lastActivityAt, txr ?? 0);
            if (now() - idleSinceR <= idleReapMs) return;
            const idleMin = Math.round((now() - idleSinceR) / 60_000);
            log(`sweep: reaping idle lane ${reapKey} (idle ${idleMin}m) — tmux killed, will cold-start on next message`);
            if (tmuxHasSession(e.tmuxName)) tmuxKillSession(e.tmuxName);
            registry.delete(reapKey);
            await persist();
          });
          continue;
        }
      }
      if (entry.state === "live") {
        // Time-based failure-counter reset (NOT gated on a fresh inbound). The
        // ensureSession warm-branch only resets `failures` when a NEW inbound
        // arrives while the lane is live+stable; a lane that wedges once per quiet
        // period (auto-recycle → recordFailure) otherwise accumulates isolated
        // failures across days of healthy uptime until the 5th trips the breaker.
        // The sweep runs on its own cadence, so resetting here breaks that false
        // trip: once a lane has been live for stableResetMs, its prior failures
        // are stale and start fresh. Same condition as the ensureSession branch.
        if (now() - entry.bootAt >= stableResetMs && entry.failures !== 0) {
          log(`sweep: lane ${entry.sessionKey} stable for ${stableResetMs}ms; resetting failure counter`);
          entry.failures = 0;
          entry.breakerAlertedAt = undefined;
          entry.nextBackoffMs = backoffBaseMs;
          void persist().catch(() => undefined);
        }
        const alive = tmuxHasSession(entry.tmuxName);
        let activityPane = safetyPanes.get(entry.sessionKey);
        if (!alive) {
          log(`sweep: lane ${entry.sessionKey} tmux gone while live; recycling`);
          pending.push(recycleSession(entry.sessionKey, "tmux session died (sweep)").catch(() => undefined));
        } else if (
          now() > suspendGraceUntil &&
          entry.connected === false &&
          now() - (entry.lastDisconnectAt ?? 0) > connLostGraceMs
        ) {
          // Conn-count watchdog: the shim's socket dropped (it fell out of ipc's
          // `conns` map → markDisconnect) but its last pong may still be within
          // staleLanePongMs, so the pong-age wedge below can't see it — exactly the
          // live `general`-lane mute (conn=0, pong looked fresh, all three existing
          // watchdogs missed it). conn=0 is harder evidence than a pong clock: a
          // frozen/slow pong can look fresh, a dropped socket cannot. Recycle so a
          // fresh-token respawn rebinds. Gated on connected===false (a reconciled
          // lane not yet re-hello'd is `undefined` → left to the pong-age wedge) and
          // the post-wake suspendGraceUntil window (don't fight a reconnect in flight).
          const lostS = Math.round((now() - (entry.lastDisconnectAt ?? now())) / 1000);
          log(`sweep: lane ${entry.sessionKey} disconnected (conn lost ${lostS}s, pong still fresh); recycling`);
          // #4 monitoring: surface it like the wedge case — "looks alive but mute".
          try {
            onAlert?.(entry.sessionKey, `disconnected — shim socket dropped ${lostS}s ago; auto-recovering`);
          } catch {
            // an alert callback must never take down the sweep
          }
          pending.push(recycleSession(entry.sessionKey, "shim disconnected — conn lost (sweep)").catch(() => undefined));
        } else if (now() > suspendGraceUntil && now() - entry.lastPongAt > staleLanePongMs) {
          // Wedge self-heal: tmux is alive but the shim has gone silent — its
          // socket to the broker is dead (stolen / reconnect-looping with an
          // unverifiable token), so it fell out of the IPC heartbeat's connected
          // set and would stay mute forever. Recycle it (kill + fresh-token
          // respawn) so the new shim hello's with a token this broker minted.
          const silentS = Math.round((now() - entry.lastPongAt) / 1000);
          log(`sweep: lane ${entry.sessionKey} alive but silent ${silentS}s (shim wedged); recycling`);
          try {
            onAlert?.(entry.sessionKey, `wedged — shim silent ${silentS}s; auto-recovering`);
          } catch {
            // an alert callback must never take down the sweep
          }
          pending.push(recycleSession(entry.sessionKey, "shim wedged — no pong (sweep)").catch(() => undefined));
        }
        // #71: the relay bound-timeout must be checked UNCONDITIONALLY, not nested
        // under the breach re-evaluation. If the breach lapses after arming (claude
        // replied late, transcript freshened) the old nesting made the bound
        // unreachable forever — a healthy lane kept a stale armed relay that would
        // silently eat the user's next message (typed into the composer, closed,
        // never answered).
        if (entry.launchRuntime === "acp") {
          // ACP lanes (`acp-lane-worker.ts`) speak JSON-RPC over stdio rather than an
          // interactive Claude TUI: they stream live thinking/tool progress cards,
          // auto-deliver final prose as `reply(final:true)` on `end_turn`, and enforce
          // `ACP_TURN_TIMEOUT_MS` internally. Skip TUI pending notices, pane scraping,
          // and `tmux send-keys` nudges while keeping the tmux/socket/pong watchdogs active.
          entry.relayPending = undefined;
          clearPendingActivityStatus(entry);
        }
        if (entry.launchRuntime !== "acp" && entry.relayPending && now() - entry.relayPending.since > relayBoundMs) {
          entry.relayPending = undefined;
          const boundOwedAt = oldestUnansweredAt?.(entry.sessionKey) ?? null;
          if (boundOwedAt !== null && now() - boundOwedAt > replySlaMs) {
            // Carry TEXT, not a bare emoji: Discord jumbo-renders an emoji-only
            // message into a giant symbol that tells the operator nothing.
            try {
              onStatus?.(entry.sessionKey, "🔄 個 prompt 冇人答,重啟緊條 lane / restarting (prompt unanswered)");
            } catch {
              /* never crash the sweep */
            }
            log(`sweep: lane ${entry.sessionKey} relay prompt unanswered; recycling`);
            pending.push(recycleSession(entry.sessionKey, "relay prompt unanswered (sweep)").catch(() => undefined));
          } else {
            log(`sweep: lane ${entry.sessionKey} relay prompt expired but lane no longer owes a reply; disarmed without recycle`);
          }
        }
        // 只計真 activity；boot 同 oldest owed row 都有初始 grace，唔會一收新 prompt 就 kill。
        if (
          entry.launchRuntime !== "acp" &&
          replySlaMs > 0 &&
          oldestUnansweredAt &&
          now() > suspendGraceUntil &&
          alive &&
          entry.connected !== false && // a dropped socket is conn-count's job
          now() - entry.lastPongAt <= staleLanePongMs // pong fresh: this is the connected-but-mute case; a stale pong is the wedge's job (avoids a double recycle)
        ) {
          const owedAt = oldestUnansweredAt(entry.sessionKey);
          const pane = activityPane ??= capturePaneFn(entry.tmuxName);
          observeActualWork(entry, pane); // also observe work BEFORE a follow-up arrives
          const activityAt = Math.max(entry.bootAt, entry.lastWorkAt ?? 0);
          const txStale = now() - activityAt;
          const recentEgress =
            replyProgressGraceMs > 0 &&
            entry.lastEgressAt !== undefined &&
            now() - entry.lastEgressAt <= replyProgressGraceMs;
          if (owedAt === null) {
            clearPendingActivityStatus(entry);
          } else if (!entry.relayPending && !hasInteractiveSelector(pane)) {
            // A selector already has its own prompt/button surface.
            pendingActivityStatus(entry, owedAt, Math.max(activityAt, entry.lastEgressAt ?? 0));
          }
          if (
            owedAt !== null &&
            now() - owedAt > replySlaMs &&
            txStale > replySlaMs &&
            !recentEgress
          ) {
            const owedS = Math.round((now() - owedAt) / 1000);
            if (entry.relayPending) {
              // already awaiting a human answer within the bound — wait (the
              // bound-timeout is handled unconditionally above, #71)
            } else {
              // 真 activity 已經過期；舊 spinner 唔可以遮住 known error 或 MCP rejection。
              let upstreamBlock = paneUpstreamBlock(pane) ??
                laneProtocolErrorFn(entry.cwd, owedAt - PROTOCOL_LOOKBACK_MS);
              if (upstreamBlock?.kind === "safety-refusal") {
                if (observeSafetyRefusal(entry)) continue;
                upstreamBlock = null;
              }
              const thrash = paneAutocompactThrash(pane);
              const policyRefusal = panePolicyRefusal(pane);
              // An "unknown" block is a GUESS — the pane tail ends in an error we
              // have no rule for. Hold it like a real block (a poke is cheap; a
              // wrongly-recycled lane is not), but only for a bounded number of
              // pokes: after that there is no evidence upstream is at fault, so
              // the normal nudge/recycle path owns it again. With pokes disabled
              // there is no self-heal at all, so an unknown must never hold.
              const unknownHoldExhausted =
                upstreamBlock?.kind === "unknown" &&
                (upstreamHoldRetryMs <= 0 ||
                  unknownHoldMaxPokes <= 0 ||
                  (entry.upstreamHold?.owedAt === owedAt &&
                    entry.upstreamHold.count >= unknownHoldMaxPokes));
              // model_cooldown hop (2026-09-23). cliproxy latched every credential for
              // ONE model ("All credentials for model X are cooling down"), so another
              // model can still answer. Only a model this lane is actually on counts —
              // its launch model or a chain entry Claude Code's own fallback moved the
              // turn to — and the next model is the chain entry past BOTH the one it was
              // launched on and the one that cooled. A model already hopped away from
              // is a stale render of the same error, never a second hop.
              const cooled = upstreamBlock?.cooldownModel;
              const hopChain = entry.fallbackPlan?.fallbackModel ?? [];
              const wireOf = (m: string) => (resolvePlanModel(m, entry.fallbackPlan)).toLowerCase();
              const cooledAt = cooled === undefined ? -1 : hopChain.findIndex((m) => wireOf(m) === cooled);
              const hopIndex = Math.max(hopChain.indexOf(entry.launchModel ?? ""), cooledAt) + 1;
              const onClaude = entry.launchModel === undefined || isNativeModelId(wireOf(entry.launchModel));
              const firstForeign = () =>
                hopChain.find((m) => !isNativeModelId(wireOf(m)) && !entry.modelHop?.left.includes(wireOf(m)));
              // "… cooling down via provider claude" (2026/10/04, infra-37): every
              // Claude credential cliproxy holds is latched, and the next Claude chain
              // entry draws on the same pool — on 10/04 the opus → sonnet hop just
              // re-hit the 429 one SLA breach later, keeping lanes mute 5–10 min.
              // Treat it like the auth_unavailable 503 below: straight to the first
              // non-Claude entry. Still once per entry and sticky only for this owed
              // row, so if sonnet would have answered, the cost is one row on gpt.
              const cooledClaudePool =
                cooled !== undefined && upstreamBlock?.cooldownProvider === "claude" && onClaude;
              const cooldownHop =
                cooledClaudePool && !entry.modelHop?.left.includes(cooled) && firstForeign() !== undefined
                  ? firstForeign()
                  : cooled !== undefined &&
                (cooledAt >= 0 || (entry.launchModel !== undefined && wireOf(entry.launchModel) === cooled)) &&
                !entry.modelHop?.left.includes(cooled) &&
                hopIndex < hopChain.length
                  ? hopChain[hopIndex]
                  : undefined;
              // auth_unavailable hop (2026-09-26). cliproxy answered 503 "no auth
              // available (providers=claude)": it holds NO usable Claude credential at
              // all — every account banned, disabled or latched — so no Claude model
              // can answer and walking the chain one Claude entry at a time would just
              // re-hit the same 503. Jump straight to the first non-Claude entry (the
              // gpt fallback). Only a lane still on Claude hops: one already on the
              // foreign model that renders this is a stale render, or a 503 naming a
              // provider a hop cannot route around, and holds as before.
              const noAuthProviders = upstreamBlock?.noAuthProviders;
              const claudeDown = noAuthProviders !== undefined && noAuthProviders.every((p) => p === "claude");
              const noAuthHop = claudeDown && onClaude ? firstForeign() : undefined;
              if (armAndSurfacePrompt(entry, pane, `SLA breach, owed ${owedS}s`)) {
                // Armed + surfaced. The unconditional bound-timeout above (#71) owns
                // the deadline; nothing else to do this round.
              } else if (policyRefusal !== null) {
                // Usage-policy refusal (2026-09-28, #alpha-capture): a third party
                // posted credentials and Anthropic's classifier refused the turn.
                // The error turn is not a reply, so the row stays owed, and every
                // generic remedy re-feeds the same content: a nudge types into the
                // poisoned transcript, a recycle --resumes it, and even /reset
                // replays the owed row into the fresh session. So: close the owed
                // rows FIRST (quarantineOwed), THEN reset — the only order that
                // leaves nothing to replay. The content is never read or relayed;
                // the channel is told to resend without the secret.
                // Loop guard: two resets an hour. A refusal that survives them is
                // coming from somewhere a reset does not clear (a memory file,
                // CLAUDE.md, the same secret re-posted), and a third would only
                // quarantine the next innocent message — hold for a human instead.
                const hourAgo = now() - 3_600_000;
                entry.policyResets = (entry.policyResets ?? []).filter((t) => t > hourAgo);
                let closed: number | null = null;
                if (quarantineOwedFn && entry.policyResets.length < 2) {
                  try {
                    closed = quarantineOwedFn(entry.sessionKey);
                  } catch (e) {
                    // A reset without the quarantine is the very replay loop this
                    // guards against — skip it; the next sweep tries again.
                    log(`sweep: lane ${entry.sessionKey} usage-policy quarantine failed, not resetting: ${e}`);
                  }
                }
                if (closed !== null) {
                  entry.policyResets.push(now());
                  log(`sweep: lane ${entry.sessionKey} SLA breach on a usage-policy refusal (owed ${owedS}s); quarantined ${closed} owed row(s), resetting to a fresh session (${entry.policyResets.length}/2 this hour): ${policyRefusal.line}`);
                  try {
                    onStatus?.(
                      entry.sessionKey,
                      `🛑 Anthropic usage policy 拒答咗（多數係有人貼咗 password / credential）。已隔離 ${closed} 條未覆嘅 message 同開新 session — 要嘅話請重新 send，但唔好再貼 secret；貼咗出嚟嘅 credential 當已外洩，即刻 rotate / usage-policy refusal: quarantined ${closed} owed message(s) and reset the lane — resend without the secret, and rotate anything that was posted`,
                    );
                  } catch {
                    /* never crash the sweep */
                  }
                  try {
                    onAlert?.(entry.sessionKey, `lane hit a usage-policy refusal — quarantined ${closed} owed row(s) and auto-reset (${entry.policyResets.length}/2 this hour); any posted credential must be rotated: ${policyRefusal.line}`);
                  } catch {
                    /* never crash the sweep */
                  }
                  pending.push(resetLane(entry.sessionKey, "usage-policy refusal auto-reset").catch(() => undefined));
                } else if (!quarantineOwedFn || entry.policyResets.length >= 2) {
                  // (A quarantine that threw falls through both arms: logged above,
                  // retried next sweep, never announced as a spent guard.)
                  log(`sweep: lane ${entry.sessionKey} SLA breach on a usage-policy refusal (owed ${owedS}s); holding — ${quarantineOwedFn ? "loop guard spent (2 resets this hour)" : "no quarantine seam"}, a recycle would replay the same content`);
                  if (entry.policyNotedOwedAt !== owedAt) {
                    entry.policyNotedOwedAt = owedAt;
                    try {
                      onStatus?.(
                        entry.sessionKey,
                        "🛑 Anthropic usage policy 一路拒答，自動 reset 都救唔到 — 要人手清走嗰段內容（memory / CLAUDE.md / 再貼嘅 secret）再 /reset / usage-policy refusal persists after auto-reset — remove the content by hand, then /reset",
                      );
                    } catch {
                      /* never crash the sweep */
                    }
                    try {
                      onAlert?.(entry.sessionKey, `lane stuck on a usage-policy refusal — SLA holding, no recycle (${quarantineOwedFn ? "2 auto-resets this hour did not clear it" : "quarantine seam not wired"}): ${policyRefusal.line}`);
                    } catch {
                      /* never crash the sweep */
                    }
                  }
                }
              } else if (thrash !== null) {
                // Autocompact thrashing (2026-08-14): the context refills to the
                // limit within a few turns of every compact, so the lane spends
                // its life compacting and never gets to the owed reply. It is
                // ABOVE the two branches below on purpose, because it defeats
                // both and each one then tells the channel a false story:
                //   · busy-defer — a compact IS a live status line, so the lane
                //     sits on "⏳ 仲做緊嘢" forever while doing no work.
                //   · reply-egress nudge — every compact rewrites the transcript,
                //     so its mtime lands after the owed row and the lane gets
                //     told to resend an answer nobody ever wrote (live misfire).
                // A recycle is not the fix either: --resume reloads the same
                // oversized context and thrashes again. Only a reset (fresh
                // session, no --resume) breaks the loop — and sweepContextRelief
                // above owns that: it clocks the episode and auto-resets once it
                // has run unbroken for contextRelief.thrashResetMs, replaying
                // this very owed row against the fresh context. So the SLA's job
                // here is just to hold and say so. Self-clearing: once the banner
                // stops rendering, the same owed row takes the normal path.
                log(`sweep: lane ${entry.sessionKey} SLA breach but autocompact is thrashing (owed ${owedS}s); holding — a recycle re-loads the same context`);
                if (entry.thrashNotedOwedAt !== owedAt) {
                  entry.thrashNotedOwedAt = owedAt;
                  try {
                    onStatus?.(entry.sessionKey, "🌀 context 一 compact 完又爆滿，lane 卡死喺度；等緊自動開新 session / autocompact thrashing — holding for auto-reset");
                  } catch {
                    /* never crash the sweep */
                  }
                  try {
                    onAlert?.(entry.sessionKey, `lane owes a reply but autocompact is thrashing — SLA holding, no recycle; context-relief will auto-reset: ${thrash.line}`);
                  } catch {
                    /* never crash the sweep */
                  }
                }
              } else if (cooled !== undefined && cooldownHop !== undefined) {
                // Claude Code's own fallbackModel never switches on a rate-limit error,
                // and the hold below only waits out a latch that can last hours or days
                // (cliproxy reset_seconds). Respawn on the next chain entry instead —
                // once per entry (modelHop.left), so it cannot loop, and an exhausted
                // chain falls through to the hold exactly as before. The lane stays on
                // that model until its next spawn for a different owed row (see modelHop).
                entry.modelHop = { owedAt, model: cooldownHop, left: [...(entry.modelHop?.left ?? []), cooled] };
                const target = resolvePlanModel(cooldownHop, entry.fallbackPlan);
                const hopPos = cooledClaudePool ? hopChain.indexOf(cooldownHop) + 1 : hopIndex + 1;
                log(`sweep: lane ${entry.sessionKey} SLA breach on a model cooldown (${cooled}${cooledClaudePool ? ", whole Claude pool" : ""}: ${upstreamBlock?.line}); hopping to ${target} (${hopPos}/${hopChain.length}), owed ${owedS}s`);
                try {
                  onStatus?.(entry.sessionKey, `🔀 ${modelDisplayName(cooled)} 上游 cooling down（429），轉用 ${modelDisplayName(target)} 再試 / ${modelDisplayName(cooled)} cooling down upstream — retrying on ${modelDisplayName(target)}`);
                } catch {
                  /* never crash the sweep */
                }
                try {
                  onAlert?.(entry.sessionKey, `lane hopped on model_cooldown — ${cooled} cooling down, respawning on ${target}: ${upstreamBlock?.line}`);
                } catch {
                  /* never crash the sweep */
                }
                pending.push(recycleSession(entry.sessionKey, `model_cooldown hop to ${target} (sweep)`, true).catch(() => undefined));
              } else if (noAuthProviders !== undefined && noAuthHop !== undefined) {
                // Same respawn as the cooldown hop, same once-per-entry guard. The lane
                // comes back to Claude on its next spawn for a different owed row.
                const leftWire = entry.launchModel !== undefined ? wireOf(entry.launchModel) : "default";
                entry.modelHop = { owedAt, model: noAuthHop, left: [...(entry.modelHop?.left ?? []), leftWire] };
                const target = resolvePlanModel(noAuthHop, entry.fallbackPlan);
                const providers = noAuthProviders.join(",");
                log(`sweep: lane ${entry.sessionKey} SLA breach on auth_unavailable (${providers}: ${upstreamBlock?.line}); hopping to ${target}, owed ${owedS}s`);
                try {
                  onStatus?.(entry.sessionKey, `🔀 Claude 所有 credential 都用唔到（503 auth_unavailable），轉用 ${modelDisplayName(target)} 再試 / no usable Claude credential upstream (503 auth_unavailable) — retrying on ${modelDisplayName(target)}`);
                } catch {
                  /* never crash the sweep */
                }
                try {
                  onAlert?.(entry.sessionKey, `lane hopped on auth_unavailable — no usable ${providers} credential, respawning on ${target}: ${upstreamBlock?.line}`);
                } catch {
                  /* never crash the sweep */
                }
                pending.push(recycleSession(entry.sessionKey, `auth_unavailable hop to ${target} (sweep)`, true).catch(() => undefined));
              } else if (upstreamBlock !== null && !unknownHoldExhausted) {
                // Lane-level failover (2026-08-09): the lane is blocked UPSTREAM
                // — rate limit / quota / logged out. It renders no spinner, so
                // without this branch it reads as wedged and gets recycled; but a
                // recycle re-hits the same wall, so the lane burns its whole
                // slaMaxRecycles budget, gives up, and stays mute for hours
                // (observed 2026-07-17: OAuth expiry → ~10h mute + 🔄 spam).
                // Hold instead — no recycle, no nudge, no counter burn. It is
                // self-clearing: once the block stops rendering this branch is no
                // longer taken and the normal path answers the same owed row.
                log(`sweep: lane ${entry.sessionKey} SLA breach but upstream is blocked (${upstreamBlock.kind}: ${upstreamBlock.line}); holding — a recycle cannot fix this`);
                // A stream drop (2026-10-15) says nothing up front: one retry
                // usually fixes it, and a "⚠️ 唔認得嘅 error" notice plus an operator
                // DM for every OpenAI hiccup was the noise this kind exists to stop.
                // If the first retry fails too, the per-poke 🚦 status below speaks.
                // With pokes disabled nothing would ever speak, so it notices as usual.
                if (entry.blockNotedOwedAt !== owedAt && upstreamBlock.kind === "stream-drop" && upstreamHoldRetryMs > 0) {
                  entry.blockNotedOwedAt = owedAt;
                } else if (entry.blockNotedOwedAt !== owedAt) {
                  entry.blockNotedOwedAt = owedAt;
                  const human =
                    upstreamBlock.kind === "protocol"
                      ? `🧩 Shim 同 client 個 schema 對唔上 — 重啟冇用,要 patch (shim sha ${installedShimSha()}) / shim-client schema mismatch — a restart won't help, this needs a patch`
                      : upstreamBlock.kind === "unknown"
                      ? "⚠️ 條 lane 停咗喺一個我唔認得嘅 error，我當上游問題 hold 住 + 自動重試 / unknown error — holding + retrying:\n" +
                        upstreamBlock.line
                      : upstreamBlock.kind === "auth"
                      ? "🔑 部機要 /login（lane 上游登入過期），我重啟都冇用 / host needs /login"
                      : upstreamBlock.kind === "no-auth"
                      ? `🪪 上游 cliproxy 冇 credential 用得（503 auth_unavailable, providers=${upstreamBlock.noAuthProviders?.join(",") ?? "?"}）— 重啟冇用，要人手喺 cliproxy 救返 / 加 account / cliproxy has no usable credential — holding`
                      : upstreamBlock.kind === "stream-drop"
                      ? "🚦 上游 stream 中途斷咗（OpenAI 斷線）— 唔係部機死咗，hold 住 / upstream stream dropped — holding"
                      : upstreamBlock.kind === "overload"
                        ? "🚦 上游 API 過載（529 at capacity）— 唔係部機死咗，重啟都冇用，等佢回氣會自動接返 / upstream overloaded (529) — holding, resumes by itself"
                        : "🚦 撞正上游 limit / 429，唔重啟住，等佢回氣 / upstream rate-limited — holding";
                  try { onStatus?.(entry.sessionKey, human); } catch { /* never crash the sweep */ }
                  try {
                    onAlert?.(
                      entry.sessionKey,
                      upstreamBlock.kind === "protocol"
                        ? `lane MUTED by a channel-protocol rejection — SLA holding, no recycle (a respawn re-sends the same shape); patch the shim, installed sha ${installedShimSha()}: ${upstreamBlock.line}`
                        : `lane blocked upstream (${upstreamBlock.kind}) — SLA holding, no recycle: ${upstreamBlock.line}`,
                    );
                  } catch {
                    /* never crash the sweep */
                  }
                }
                // Time-bounded hold (2026-08-24). The comment above says the hold
                // is "self-clearing once the block stops rendering" — true, but
                // nothing MAKES it stop rendering: paneUpstreamBlock reads the tail
                // of the pane, an idle lane writes nothing, and Claude Code does not
                // retry the turn it just failed (it drops back to the `❯` prompt).
                // So a 529 that cleared upstream ten minutes ago can still hold the
                // lane, and the owed row waits for the next inbound to shake it
                // loose. Poke it instead — same send-keys path as the nudge, but it
                // never consumes the nudge budget and never falls through to a
                // recycle: if upstream is still down the poke just re-renders the
                // same error and we hold again.
                if (upstreamHoldRetryMs > 0 && upstreamBlock.kind !== "protocol") {
                  // A stream drop is retried on the FIRST held sweep: it is a single
                  // cut stream, not a capacity wall that needs time to recover, and
                  // the SLA has already waited replySlaMs to get here.
                  const firstHold = entry.upstreamHold?.owedAt !== owedAt;
                  if (firstHold) entry.upstreamHold = { owedAt, lastRetryAt: now(), count: 0 };
                  const hold = entry.upstreamHold!;
                  if (
                    firstHold
                      ? upstreamBlock.kind === "stream-drop"
                      : now() - hold.lastRetryAt >=
                        Math.min(
                          upstreamHoldRetryMs * 2 ** hold.count,
                          Math.max(upstreamHoldRetryMs, upstreamHoldRetryMaxMs),
                        )
                  ) {
                    const heldChat = owedChatId?.(entry.sessionKey) ?? null;
                    const blockWhat =
                      upstreamBlock.kind === "unknown"
                        ? "一個 error"
                        : upstreamBlock.kind === "stream-drop"
                        ? "上游 stream 中途斷咗（OpenAI 斷線）"
                        : upstreamBlock.kind === "no-auth"
                        ? "上游冇 credential 用得（503 auth_unavailable）"
                        : "上游封鎖（529 / rate limit）";
                    const retryText =
                      `[hermes broker] 你頭先個 turn 撞正${blockWhat}掛咗,唔關你事。` +
                      `如果而家通返,請重新答返用戶最後嗰條 message${heldChat ? `（chat_id=${heldChat}）` : ""},記住用 reply tool 出。` +
                      "如果仲係 error,唔使理,我過陣再試。";
                    const submit = typeSubmitVerified(entry.tmuxName, retryText);
                    hold.lastRetryAt = now();
                    hold.count += 1;
                    const nextInMs = Math.min(
                      upstreamHoldRetryMs * 2 ** hold.count,
                      Math.max(upstreamHoldRetryMs, upstreamHoldRetryMaxMs),
                    );
                    log(
                      `sweep: lane ${entry.sessionKey} upstream-hold retry #${hold.count} (${upstreamBlock.kind}, owed ${owedS}s, next in ${Math.round(nextInMs / 60_000)}m)${submit !== "sent" ? ` [submit ${submit}]` : ""}`,
                    );
                    // Tell the CHANNEL, not just the log. The poke is silent by
                    // design and the 🚦 notice above fires ONCE per owed row, so
                    // through a long outage the user saw nothing at all and could
                    // not tell "still retrying" from "the lane is dead" — from a
                    // phone those are the same thing. Cadence is the poke cadence,
                    // so the retry cap doubles as the spam cap. A stream drop's
                    // first retry is the quiet one-shot fix, so it only speaks
                    // once that retry has failed too.
                    const nextInMin = Math.round(nextInMs / 60_000);
                    if (!(upstreamBlock.kind === "stream-drop" && hold.count === 1)) {
                      try {
                        onStatus?.(
                          entry.sessionKey,
                          `🚦 仲係卡住（${upstreamBlock.kind}）,啱啱再試咗第 ${hold.count} 次,下次 ~${nextInMin} 分鐘後 / still blocked — retry #${hold.count}, next in ${nextInMin}m`,
                        );
                      } catch {
                        /* never crash the sweep */
                      }
                    }
                  }
                }
              } else {
                // Reply-egress nudge (spec 2026-07-18): the transcript advanced AFTER
                // the owed message arrived — claude worked on it (typically it answered
                // in bare text without calling the reply tool; the 567-min OpenViking
                // loop). Recycling loses that answer and --resume tends to repeat the
                // miss, so first NUDGE the still-healthy lane to send the answer
                // through the reply tool. Budget: nudgeMaxCount per owed row (persists
                // across recycles, like slaRecycles), nudgeCooldownMs apart; only when
                // the budget is exhausted does the recycle + N-cap path below own it.
                if (entry.nudge && entry.nudge.owedAt !== owedAt) entry.nudge = undefined;
                // NOT the transcript mtime (2026-08-14). The nudge's premise is
                // "claude wrote the answer as bare text and forgot the reply tool",
                // so the honest test is: did it emit assistant PROSE after the row
                // arrived? The mtime says only "the file was written", and an
                // autocompact (or any bookkeeping row) writes plenty while producing
                // nothing a user could read — a thrashing lane therefore reads as
                // "answered", gets nudged to resend an answer that was never written,
                // and is recycled once the nudge budget runs out. Read lazily: only
                // this arm needs it, and it costs a tail-read of the .jsonl.
                const txAssist = laneAssistantTextMs(entry);
                const answeredAfterOwed = txAssist !== null && txAssist > owedAt;
                // ...and did anything ACTUALLY reach the user since (2026-09-08)?
                // "Wrote prose after owedAt" is true of TWO different illnesses: the
                // answer never went out (the original case), and the answer went out
                // fine but the seq was never closed. Measured on air 2026-09-08: a
                // real 629-char outbound at 11:30:43, nudged at 11:41:00 with "your
                // answer never went out, resend it", byte-identical repost at
                // 11:41:15 — the user reads the same message twice. Same window: 3 of
                // 5 nudges rescued an answer that genuinely never went out, so the
                // nudge stays; it just has to tell the two apart. message_log (not
                // entry.lastEgressAt) is the signal: it survives a restart, and unlike
                // lastEgressAt it is not bumped by a mere `progress` line, so a lane
                // that only posted status still reads as having answered nothing.
                const owedChat = answeredAfterOwed ? (owedChatId?.(entry.sessionKey) ?? null) : null;
                const outboundAt = owedChat ? (lastOutboundAt?.(entry.sessionKey, owedChat) ?? null) : null;
                const egressAfterOwed = outboundAt !== null && outboundAt > owedAt;
                let nudgeHolds = false;
                if (answeredAfterOwed && now() - entry.bootAt < nudgeBootGraceMs) {
                  // Boot-grace (2026-07-18): a just-(re)spawned lane inherits old
                  // transcript mtimes + old owed rows, so the trip fires while it is
                  // still booting/replaying. The replayed rows already carry the
                  // REPLAY markers — hold both the nudge AND the recycle until the
                  // lane has had a chance to act.
                  nudgeHolds = true;
                } else if (answeredAfterOwed && (entry.nudge?.count ?? 0) < nudgeMaxCount) {
                  if (now() - (entry.nudge?.lastAt ?? 0) >= nudgeCooldownMs) {
                    // Two illnesses, one budget and one cooldown. When the answer DID
                    // go out, the only thing still wrong is the open seq, so this text
                    // must never ask for a resend — that IS the duplicate-post bug.
                    const taskSeq = opts.owedSeq?.(entry.sessionKey);
                    const recovery = taskSeq === undefined ? undefined : opts.taskRecoveryContext?.(entry.sessionKey, taskSeq);
                    const nudgeText = recovery?.status === "active"
                      ? "[hermes broker] 任務仍未完成；繼續執行原本已批工作及驗收，唔只重送舊答案。以下係續做資料、唔係新授權：" + JSON.stringify(recovery)
                      : egressAfterOwed
                      ? "[hermes broker] 你頭先個答案已經到咗用戶度，但個 inbound 仲 open（seq 未 close）。" +
                        `唔好再貼多次同樣內容：用 reply tool 加 silent:true（需要就加 completed_seqs）close 返個 seq${owedChat ? `（chat_id=${owedChat}）` : ""}。` +
                        "如果你其實仲做緊嘢，忽略呢句。"
                      : "[hermes broker] 你頭先個答案冇送到去用戶（個 reply 未經 reply tool 出過去）。" +
                        `而家即刻用 reply tool send 返${owedChat ? `（chat_id=${owedChat}）` : ""}。` +
                        "如果你其實仲做緊嘢，忽略呢句。";
                    const submit = typeSubmitVerified(entry.tmuxName, nudgeText);
                    entry.nudge = { owedAt, count: (entry.nudge?.count ?? 0) + 1, lastAt: now() };
                    log(
                      `sweep: lane ${entry.sessionKey} ${egressAfterOwed ? "answered-but-row-open" : "answered-but-no-egress"} (owed ${owedS}s); nudged (#${entry.nudge.count}/${nudgeMaxCount})${submit !== "sent" ? ` [submit ${submit}]` : ""} instead of recycling`,
                    );
                    // Visibility: tell the channel the broker is on it (bounded by
                    // the nudge budget, so at most nudgeMaxCount posts per row).
                    // NOT in the row-open case: the user already HAS the answer, so
                    // "寫咗答案但未送出" would be both false and precisely the channel
                    // noise this fix exists to remove. Log-only there.
                    if (!egressAfterOwed) {
                      try {
                        onStatus?.(entry.sessionKey, recovery?.status === "active"
                          ? `任務仍未完成，已提示繼續執行 (${entry.nudge.count}/${nudgeMaxCount}) / prompted to continue the task`
                          : `💬 佢寫咗答案但未送出，提咗佢補返 (${entry.nudge.count}/${nudgeMaxCount}) / nudged to resend`);
                      } catch {
                        /* never crash the sweep */
                      }
                    }
                  }
                  // budget remains → hold the recycle (also inside the cooldown window)
                  nudgeHolds = true;
                }
                if (nudgeHolds) {
                  // handled above — no recycle this sweep
                } else if (
                  slaMaxRecycles >= 1 &&
                  entry.ladder?.owedAt === owedAt &&
                  (entry.ladder.inFlight === true || entry.ladder.step === "held")
                ) {
                  // Recovery ladder owns this row: a canary is still out, or a verdict
                  // was already acted on (and alerted). Hold without burning the N-cap
                  // counter — the sweep runs every 30s and the ladder speaks once.
                } else {
                // N-cap (2026-07-09 incident): don't SLA-recycle the SAME owed row
                // forever. Track the owedAt streak in a counter immune to the
                // stable-reset that clears `failures` (which is why the breaker never
                // caught the 8h / 99-recycle loop). After slaMaxRecycles, give up:
                // alert once + STOP recycling, leaving the lane live so it still
                // handles NEW messages (the stuck row needs a /recycle or a re-send).
                if (entry.slaOwedAt === owedAt) {
                  entry.slaRecycles = (entry.slaRecycles ?? 0) + 1;
                } else {
                  entry.slaOwedAt = owedAt;
                  entry.slaRecycles = 1;
                }
                if (slaMaxRecycles >= 1 && entry.slaRecycles > 1) {
                  // Unknown-error recovery ladder (2026-09-28): the first breach got
                  // the plain recycle below and it did not help. Everything that
                  // names its error (usage policy, cooldown, auth, rate limit) was
                  // handled above; what is left has no code to switch on, so instead
                  // of recycling the same way N more times, climb: a fresh session →
                  // a benign canary that tells the row apart from upstream → a
                  // verdict. Bounded: every rung acts once per owed row.
                  // Not gated on canaryProbe (2026-10-14): Kevin's VM has no laneApi,
                  // so an overfull context got 5 `--resume` recycles of the same
                  // transcript and a give-up, when rung 1 alone would have cleared it.
                  const step = climbRecoveryLadder(entry, owedAt, owedS, hopChain, wireOf);
                  if (step) pending.push(step.catch(() => undefined));
                } else if (entry.slaRecycles > slaMaxRecycles) {
                  if (entry.slaRecycles === slaMaxRecycles + 1) {
                    let verdict = "";
                    try {
                      const v = opts.deliveryVerdict?.(entry.cwd);
                      if (v) verdict = ` — ${v}`;
                    } catch {
                      /* a diagnosis is never worth losing the alert over */
                    }
                    log(`sweep: lane ${entry.sessionKey} reply-SLA gave up after ${slaMaxRecycles} recycles on a stuck owed row (owed ${owedS}s)${verdict}; holding — needs /recycle or a re-send`);
                    try {
                      onAlert?.(entry.sessionKey, `reply-SLA gave up after ${slaMaxRecycles} recycles — a row is stuck unanswerable (owed ${owedS}s)${verdict}; /recycle or re-send`);
                    } catch {
                      /* never crash the sweep */
                    }
                  }
                  // stop the infinite loop — do NOT recycle again
                } else {
                  // Carry TEXT, not a bare emoji: Discord jumbo-renders an emoji-only
                  // message into a giant symbol that tells the operator nothing.
                  const owedMin = Math.max(1, Math.round(owedS / 60));
                  try {
                    onStatus?.(entry.sessionKey, `🔄 ${owedMin} 分鐘冇回應,重啟緊條 lane / restarting (no reply ${owedMin}m)`);
                  } catch {
                    /* never crash the sweep */
                  }
                  log(`sweep: lane ${entry.sessionKey} reply-SLA breach (owed ${owedS}s, transcript silent ${Math.round(txStale / 1000)}s); recycling (${entry.slaRecycles}/${slaMaxRecycles})`);
                  pending.push(recycleSession(entry.sessionKey, "reply-SLA breach (sweep)").catch(() => undefined));
                }
                }
              }
            }
          }
        }
        // Post-final working indicator (spec 2026-07-19): no owed row (the lane
        // replied final) yet the pane/transcript show sustained work — the typing
        // indicator follows open inbounds, so this autonomous follow-up phase is
        // otherwise invisible from the channel (2026-07-19 "係唔係做緊野?").
        // Healthy lanes only: a wedged/disconnected lane's recycle clears instead.
        if (entry.launchRuntime === "acp") {
          endWorkingBurst(entry, { stampGap: false });
        } else if (onWorking && alive && now() > suspendGraceUntil) {
          const wOwedAt = oldestUnansweredAt?.(entry.sessionKey) ?? null;
          const wHealthy = entry.connected !== false && now() - entry.lastPongAt <= staleLanePongMs;
          if (wOwedAt !== null || entry.relayPending || !wHealthy) {
            // An open turn / armed relay owns the channel surface now — hand off
            // without stamping the min-gap (see endWorkingBurst).
            endWorkingBurst(entry, { stampGap: false });
          } else {
            const wPane = activityPane ?? capturePaneFn(entry.tmuxName);
            const wStatus = parsePaneStatus(wPane);
            const wTx = laneTranscriptMtime(entry);
            const wBusy = wStatus !== null || (wTx !== null && now() - wTx < workingActiveWindowMs);
            if (wBusy) {
              const w = entry.working ?? { busySince: now(), noted: false };
              entry.working = w;
              w.quietSince = undefined; // a busy sweep cancels any quiet countdown
              if (
                now() - w.busySince >= workingGraceMs &&
                now() - (entry.workingLastEndAt ?? 0) >= workingMinGapMs
              ) {
                const text =
                  "⏳ 覆完之後仲做緊嘢 / still working (post-reply)" +
                  (wStatus ? `\n${wStatus}` : "");
                if (!w.noted || w.lastText !== text) {
                  if (!w.noted) {
                    log(
                      `sweep: lane ${entry.sessionKey} post-final work detected (busy ${Math.round((now() - w.busySince) / 1000)}s, no owed row); posting ⏳ indicator`,
                    );
                  }
                  w.noted = true;
                  w.lastText = text;
                  try {
                    onWorking(entry.sessionKey, text, "working");
                  } catch {
                    /* never crash the sweep */
                  }
                }
              }
            } else if (entry.working) {
              if (!entry.working.noted) {
                // a blip that never posted (e.g. the turn-end transcript tail)
                entry.working = undefined;
              } else if (entry.working.quietSince === undefined) {
                entry.working.quietSince = now();
              } else if (now() - entry.working.quietSince >= workingQuietMs) {
                log(`sweep: lane ${entry.sessionKey} post-final work went quiet; clearing the ⏳ indicator`);
                endWorkingBurst(entry, { stampGap: true });
              }
            }
          }
        }
      } else if (entry.state === "spawning" && now() - entry.bootAt > connectTimeoutMs) {
        // Past the connect window without a hello — recycle REGARDLESS of whether the
        // tmux is alive. A DEAD tmux = the spawn crashed; a LIVE tmux that never
        // hello'd = a cold-start hang (the 64-min-stuck bug: heavy-MCP load wedged
        // claude before it registered the channel). Both need a kill + fresh-token
        // respawn. The old `!tmuxHasSession` gate left the live-but-hung case stuck
        // "spawning" forever. (The connect-timeout setTimeout watchdog is the primary
        // path; this sweep branch is the backup for when that timer is lost/raced.)
        // Same hold as the one-shot watchdog: never respawn into a dialog the
        // operator has been asked to answer. Bounded by relayBoundMs.
        if (holdForBootPrompt(entry)) continue;
        const stillUp = tmuxHasSession(entry.tmuxName);
        const why = stillUp ? "cold-start hang (no hello)" : "spawn died";
        log(
          `sweep: lane ${entry.sessionKey} spawning ${Math.round(
            (now() - entry.bootAt) / 1000,
          )}s without hello (${why}); recycling`,
        );
        if (stillUp) logPaneEvidence(entry, "cold-start hang"); // capture BEFORE the kill (#60)
        pending.push(recycleSession(entry.sessionKey, `${why} (sweep)`).catch(() => undefined));
      } else if (entry.state === "backoff" && now() - entry.bootAt >= entry.nextBackoffMs) {
        // A lane stuck in `backoff` (a tmux-layer spawn failure left it here with
        // no retry scheduled) is black-holing its pending inbox row until the next
        // user inbound. Once its backoff window has elapsed, respawn it from the
        // sweep so a failed spawn self-heals instead of waiting indefinitely.
        pending.push(retryBackoffLane(entry.sessionKey).catch(() => undefined));
      }
    }
    await Promise.allSettled(pending);
  }

  // Crash-recovery: kill orphan tmux sessions from a prior broker before serving.
  try {
    reconcileOnBoot();
  } catch (e) {
    log(`reconcileOnBoot error: ${e instanceof Error ? e.message : String(e)}`);
  }

  const sweepTimer =
    sweepIntervalMs > 0
      ? setInterval(() => {
          void sweepOnce().catch((e) => {
            log(`sweep error: ${e instanceof Error ? e.message : String(e)}`);
          });
        }, sweepIntervalMs)
      : null;
  if (sweepTimer && typeof sweepTimer.unref === "function") sweepTimer.unref();

  async function shutdown(): Promise<void> {
    shuttingDown = true;
    if (sweepTimer) clearInterval(sweepTimer);
    // Kill every lane's tmux session (each isolated; failures swallowed).
    for (const entry of registry.values()) {
      tmuxKillSession(entry.tmuxName);
      entry.state = "dead";
    }
    // Flush any in-flight lane chains and the final persisted snapshot.
    await Promise.allSettled(Array.from(laneChains.values()));
    for (const tmuxName of laneEnvFiles.keys()) releaseLaneEnv(tmuxName);
    await persist();
    await writeChain.catch(() => undefined);
  }

  function tryRelayInbound(sessionKey: string, text: string, rowCreatedAt?: number): boolean {
    const entry = registry.get(sessionKey);
    if (!entry || !entry.relayPending || !relayable(entry)) return false;
    // #70: only a row created AFTER the relay was armed can be the human's
    // answer. A hello-replay re-delivers the lane's own owed question (oldest
    // seq first) — typing that into the prompt would destroy the question AND
    // mis-answer the selector. Rows without a createdAt (direct callers/tests)
    // skip the check; ipc always passes it.
    if (rowCreatedAt !== undefined && rowCreatedAt <= entry.relayPending.since) return false;
    if (!tmuxHasSession(entry.tmuxName)) return false;
    // #69: a single digit answered into a NUMBERED menu self-confirms — a
    // trailing Enter would fire again on whatever screen follows.
    const digitToMenu = entry.relayPending.numbered === true && /^[1-9]$/.test(text);
    if (digitToMenu) {
      if (!tmuxSendKeys(entry.tmuxName, text, { enter: false })) {
        // #75: nothing reached the pane — keep the relay armed so the answer can
        // be retried; the caller must NOT close the inbox row.
        log(`relay: send-keys FAILED for ${sessionKey}; keeping relay armed`);
        return false;
      }
    } else {
      const submit = typeSubmitVerified(entry.tmuxName, text);
      if (submit === "sendfail") {
        // #75 semantics: nothing typed → keep armed, retry on the next attempt.
        log(`relay: send-keys FAILED for ${sessionKey}; keeping relay armed`);
        return false;
      }
      if (submit === "stuck") {
        // The pane's Enter is dead (2026-07-18 swallow bug): typed text never
        // submits. Re-typing would loop, so DISARM the relay and fall back to a
        // normal inbound frame — the caller must NOT close the row.
        entry.relayPending = undefined;
        log(`relay: submit did not take for ${sessionKey} (composer stuck); falling back to frame delivery`);
        return false;
      }
    }
    entry.relayPending = undefined;
    entry.lastActivityAt = now(); // a relayed answer = activity (keep idle-reap away)
    log(`relay: typed user answer into wedged lane ${sessionKey} (was awaiting a prompt)`);
    return true;
  }

  function relaySelectorKeys(sessionKey: string, keys: string, enter: boolean, armedAt?: number): boolean {
    const entry = registry.get(sessionKey);
    if (!entry || !entry.relayPending || !relayable(entry)) return false;
    if (!tmuxHasSession(entry.tmuxName)) return false;
    if (armedAt !== undefined && entry.relayPending.since !== armedAt) return false;
    if (sendKeysFn(entry.tmuxName, keys, { enter }) === false) {
      // #75: tmux failed — keep the relay armed rather than pretending success.
      log(`relay: selector send-keys FAILED for ${sessionKey}; keeping relay armed`);
      return false;
    }
    entry.relayPending = undefined;
    entry.lastActivityAt = now();
    log(`relay: sent selector keys ${JSON.stringify(keys)}${enter ? "+Enter" : ""} into ${sessionKey}`);
    return true;
  }

  function capturePane(sessionKey: string): string | null {
    const entry = registry.get(sessionKey);
    // `spawning` included on purpose: during the 2026-08-23 boot wedge /peek
    // reported "No live lane" for a lane whose pane was showing the exact dialog
    // the operator needed to see.
    if (!entry || !relayable(entry)) return null;
    if (!tmuxHasSession(entry.tmuxName)) return null;
    // Same injectable seam as the SLA branch — /peek and the SLA must never
    // read different panes for the same lane.
    return capturePaneFn(entry.tmuxName);
  }

  /**
   * Boot-time prompt surfacing — see the interface doc. Called by the runner from
   * its `awaitDelivered` timeout fallback, the ONLY signal a boot wedge produces.
   */
  function surfaceInteractivePrompt(sessionKey: string): boolean {
    const entry = registry.get(sessionKey);
    if (!entry || !relayable(entry)) return false;
    // Already armed + surfaced (a retry, or the SLA path got there first): report
    // success without posting a second set of buttons for the same prompt.
    if (entry.relayPending) return true;
    if (!tmuxHasSession(entry.tmuxName)) return false;
    let pane: string;
    try {
      pane = capturePaneFn(entry.tmuxName);
    } catch {
      return false;
    }
    return armAndSurfacePrompt(entry, pane, `boot-time, lane ${entry.state}`);
  }

  /**
   * #84: snapshot of the in-memory recycle-reason tally (bucket → count) since
   * boot. Exposed so a future /status can surface it; the durable evidence sink is
   * the daemon log (maybeLogRecycleTally). Returns a fresh object (no live ref).
   */
  function recycleTally(): Record<string, number> {
    return Object.fromEntries(recycleCounts);
  }

  return {
    isSafetyRefusalHeld,
    ensureSession,
    recycleSession,
    resetLane,
    mintToken,
    verifyToken,
    markPong,
    markDisconnect,
    markActivity,
    get,
    list,
    sweep: sweepOnce,
    shutdown,
    tryRelayInbound,
    relaySelectorKeys,
    capturePane,
    surfaceInteractivePrompt,
    recycleTally,
  };
}

/**
 * Atomic write-then-rename of the registry snapshot (mirrors
 * runtime/daemon-registry.ts::writeEntries). A crash mid-write leaves the
 * previous file intact.
 */
async function writeRegistry(
  path: string,
  entries: SessionEntry[],
  tombstones: Record<string, string> = {},
  safetyHolds: Record<string, SafetyHold> = {},
): Promise<void> {
  await mkdir(dirname(path), { recursive: true }).catch(() => {});
  // #86: `tombstones` (sessionKey → freshSessionId) is a DURABLE record of every
  // poison-abandon / user-/reset decision, persisted ALONGSIDE the live session
  // rows so it survives idle-reap's registry.delete (which drops the row that used
  // to carry freshSessionId). reconcileOnBoot reads it back so a reaped-then-
  // restarted lane restores the fresh (non-poisoned) id instead of cold-starting
  // the known-poisoned deterministic transcript. Extra top-level key → an older
  // daemon parsing this file ignores it (forward-safe); a newer daemon reading an
  // older file with no `tombstones` falls back to the per-row freshSessionId.
  const body = `${JSON.stringify({ sessions: entries, tombstones, safetyHolds }, null, 2)}\n`;
  const tmpPath = `${path}.tmp.${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    await writeFile(tmpPath, body, "utf8");
    await rename(tmpPath, path);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/** Constant-time-ish string compare so token verification doesn't leak via timing. */
function timingSafeEqualStr(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) {
    mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return mismatch === 0;
}

/**
 * Minimal POSIX single-quote shell-quoting for the claude argv we hand to tmux
 * as one command string. The shim path / binary names are operator-controlled,
 * but quoting keeps spaces in paths from splitting the command.
 */
function shellQuote(s: string): string {
  if (s.length > 0 && /^[A-Za-z0-9_/.:=@%+-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Deterministic v4-shaped UUID for a sessionKey. A lane always maps to the SAME
 * claude session id across reaps/restarts, so the same on-disk transcript can be
 * --resume'd and the conversation context persists.
 */
export function sessionUuidFor(sessionKey: string): string {
  const h = createHash("sha256").update(`hermes-lane:${sessionKey}`).digest("hex");
  const variant = ((Number.parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Random v4-shaped UUID for a fresh (non-resumable) lane session. */
function randomSessionUuid(): string {
  const h = randomBytes(16).toString("hex");
  const variant = ((Number.parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** The `~/.claude/projects/<enc>/<uuid>.jsonl` path using the broker's encoder `[^a-zA-Z0-9]→-`. */
export function transcriptPathFor(
  cwd: string,
  uuid: string,
  home = process.env.HERMES_LANE_HOME ?? process.env.HOME ?? homedir(),
): string {
  const enc = cwd.replace(/[^a-zA-Z0-9]/g, "-");
  return join(home, ".claude", "projects", enc, `${uuid}.jsonl`);
}

/** The file's mtime in epoch-ms, or null if it doesn't exist. */
/**
 * Default keychain reader for laneApi (2026-07-20 cliproxy flip): the proxy
 * token lives ONLY in the macOS keychain (`security add-generic-password -s
 * <service>`), read fresh at each lane spawn. Null on any failure — the caller
 * falls back to direct OAuth.
 *
 * Thin alias over the shared reader in src/keychain.ts, which runner.ts uses
 * for the heartbeat/scheduled spawn path. Kept as a named export because it is
 * the documented default for `SupervisorOptions.readKeychainSecret`.
 */
export function defaultReadKeychainSecret(service: string): string | null {
  return readKeychainSecret(service);
}

function fileMtimeMs(filePath: string): number | null {
  const laneUser = process.env.HERMES_LANE_RUN_USER?.trim();
  if (laneUser) {
    const r = spawnSync("sudo", ["-u", laneUser, "stat", "-c", "%Y", filePath], {
      encoding: "utf8",
      timeout: 5000,
      env: process.env,
    });
    const seconds = Number(r.stdout?.trim());
    return r.status === 0 && Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  try {
    return statSync(filePath).mtimeMs;
  } catch {
    return null; // no transcript yet (brand-new session) or unreadable
  }
}

export function transcriptMtimeMs(
  cwd: string,
  uuid: string,
  home = process.env.HERMES_LANE_HOME ?? process.env.HOME ?? homedir(),
): number | null {
  return fileMtimeMs(transcriptPathFor(cwd, uuid, home));
}

/** How much of the transcript tail the assistant-text probe reads. Transcripts
 *  reach megabytes, and this runs per breached lane per sweep, so it is bounded
 *  rather than a whole-file read. Generous on purpose: falling off the front of
 *  the window reads as "no text answer", which sends the row down the recycle
 *  path — the direction that costs the user a lane. 512 KiB covers hundreds of
 *  rows on a real transcript. */
const TRANSCRIPT_TAIL_BYTES = 512 * 1024;

/**
 * Epoch-ms of the lane's newest main-chain assistant turn that emitted text, or
 * null. The reply-SLA's honest "did claude answer?" probe — see
 * lastAssistantTextMs for why the file mtime cannot serve that role.
 */
export function transcriptAssistantTextMs(
  cwd: string,
  uuid: string,
  home = process.env.HERMES_LANE_HOME ?? process.env.HOME ?? homedir(),
): number | null {
  return transcriptTailTimestamp(cwd, uuid, home, lastAssistantTextMs);
}

/** Real model/tool activity, read with the same bounded tail I/O as prose. */
export function transcriptWorkMs(
  cwd: string,
  uuid: string,
  home = process.env.HERMES_LANE_HOME ?? process.env.HOME ?? homedir(),
): number | null {
  return transcriptTailTimestamp(cwd, uuid, home, lastActualWorkMs);
}

function transcriptTailTimestamp(
  cwd: string,
  uuid: string,
  home: string,
  parse: (jsonl: string) => number | null,
): number | null {
  return fileTailTimestamp(transcriptPathFor(cwd, uuid, home), parse);
}

function fileTailTimestamp(
  filePath: string,
  parse: (jsonl: string) => number | null,
): number | null {
  let fd: number | null = null;
  try {
    const laneUser = process.env.HERMES_LANE_RUN_USER?.trim();
    if (laneUser) {
      const r = spawnSync("sudo", ["-u", laneUser, "tail", "-c", String(TRANSCRIPT_TAIL_BYTES), filePath], {
        encoding: "utf8",
        timeout: 5000,
        env: process.env,
        maxBuffer: TRANSCRIPT_TAIL_BYTES + 64 * 1024,
      });
      return r.status === 0 ? parse(r.stdout) : null;
    }
    const size = statSync(filePath).size;
    const len = Math.min(size, TRANSCRIPT_TAIL_BYTES);
    if (len <= 0) return null;
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(len);
    // Starting mid-file can split a UTF-8 sequence; that only mangles the head
    // fragment, which is not a whole JSON row and is skipped either way.
    const read = readSync(fd, buf, 0, len, size - len);
    return parse(buf.toString("utf8", 0, read));
  } catch {
    return null; // no transcript yet (brand-new session) or unreadable
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* fd already gone — nothing to salvage */ }
    }
  }
}

/**
 * True if claude already has a transcript for this (cwd, session-id) — i.e. the
 * lane ran before and must be --resume'd (claude errors if --session-id reuses an
 * existing id). claude stores it at ~/.claude/projects/<cwd-with-nonalnum→->/<id>.jsonl.
 */
export function claudeSessionExists(cwd: string, uuid: string): boolean {
  const laneUser = process.env.HERMES_LANE_RUN_USER?.trim();
  if (laneUser) {
    return spawnSync("sudo", ["-u", laneUser, "test", "-f", transcriptPathFor(cwd, uuid)], {
      timeout: 5000,
      env: process.env,
    }).status === 0;
  }
  return existsSync(transcriptPathFor(cwd, uuid));
}
