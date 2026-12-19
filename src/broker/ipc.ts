/**
 * Broker-side AF_UNIX JSON-RPC server + the length-prefixed framing codec that
 * the per-session channel-shim speaks (4-byte big-endian uint32 length prefix +
 * UTF-8 JSON body — byte-identical to `src/shim/channel-shim.ts`'s inline copy).
 *
 * Responsibilities (broker side of the wire contract in docs/broker-design.md):
 *   - Listen on `brokerSockPath()`; accept shim connections.
 *   - On `{type:'hello'}`: verify the one-time per-session token, bind the
 *     socket to its `sessionKey`, then replay pending + delivered-not-answered
 *     inbox rows in seq order (durable, ordered redelivery on reconnect).
 *   - Route `{type:'reply'}` to `onReply` (which performs the real Discord
 *     `sendMessage`) and answer `{type:'reply_ack'}`; mark the answered row.
 *   - On `{type:'inbound_ack'}`: `markDelivered(seq)` and resolve the matching
 *     `awaitDelivered` promise.
 *   - App-level heartbeat: ping every PING_INTERVAL_MS; recycle the lane after
 *     MAX_MISSED_PONGS consecutive misses (catches wedged-but-alive sessions
 *     without ever scraping PTY output — stability §4).
 *
 * This module owns the inbox DB handle (the single broker writer — stability
 * §4). Shims NEVER open the DB; they only see frames over this socket.
 *
 * Bring-up order in start.ts (breaks the runner<->broker import cycle):
 *   openInbox -> createSessionSupervisor -> startBrokerIpc({inboxDb,
 *   ensureSession, recycleSession, verifyToken, onReply}) -> setBrokerIpc(ipc).
 * This module must NOT import sessions.ts at module scope beyond types, and must
 * NOT import discord.ts (egress is injected via the onReply callback).
 */

import { createServer, type Server, Socket } from "node:net";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import type { Database } from "bun:sqlite";
import type { InboxMeta, InboxRow } from "./inbox";
import type { DeliveryController } from "./delivery-contracts";
import type { VerifierProfile } from "../shim/completion-verifier";
import { UNFINISHED_NOTICE } from "../shim/task-stop-policy";
import { getRow, getRowByMsgId, latestChatFor, latestRouteFor, markAnswered, markAnsweredThrough, markDelivered, markCompleted, validateCompletionScope, metaSource, readMessageLog, recordInbound, replayFor, unansweredSince, REPLAY_MAX_DELIVERED_AGE_MS } from "./inbox";
import { mirrorMessage } from "../state/message-mirror";
import { cancelSchedule, createSchedule, listSchedules } from "./schedules";
import {
  applyCommitmentUpdatesGated,
  commitmentLedgerEnabled,
  dueSoonForReminder,
  formatCommitmentInjection,
  formatDueSoonReminder,
  formatGateNotices,
  markDueReminded,
  markGateNoticesDelivered,
  openCommitmentsFor,
  parseCommitmentUpdates,
  pendingGateNotices,
} from "./commitments";
import { auditDelegation, consumeNonce, issueDelegationToken, loadOrCreateActToken, loadOrCreateDelegationKeys, verifyDelegationToken, DELEGATION_ACTS } from "./delegation";
import {
  cancelSubscription,
  createSubscription,
  describeMatch,
  isSubscriptionKind,
  listSubscriptions,
  normaliseEmailMatch,
  resolveDeadline,
  SUBSCRIPTION_KINDS,
} from "./subscriptions";

/**
 * Credential file for inbound producers that are not lanes — currently the voice
 * gateway, which turns speech into lane messages. Kept beside the socket so it
 * inherits that directory's 0700 owner-only access.
 */
export function producerTokenFile(sockPath: string): string {
  return join(dirname(sockPath), "producer.token");
}

/** Broker pings each shim on this cadence (epoch-ms `ts` echoed by `pong`). */
export const PING_INTERVAL_MS = 10_000;
/** Consecutive missed pongs (>= ~30s wedged) before the lane is recycled. */
export const MAX_MISSED_PONGS = 3;
/** Default page size when `fetch_history` omits `limit`. */
export const FETCH_HISTORY_DEFAULT = 30;
/** Hard cap on a single `fetch_history` page — clamps any oversized request. */
export const FETCH_HISTORY_MAX = 100;
/**
 * Grace for a freshly-accepted socket to send a valid `hello` before it is
 * reaped. An unauthenticated conn (sessionKey still null) never enters `conns`,
 * so the heartbeat never pings or recycles it — without this deadline a
 * connected-but-silent client (a buggy shim variant or a stray local process)
 * would hold the socket forever, invisible to every watchdog.
 */
export const HELLO_DEADLINE_MS = 10_000;
/**
 * Upper bound on a single frame body. A buggy/hostile shim that writes a huge
 * length prefix must NOT make the broker buffer unboundedly — past this we
 * destroy the socket. MUST match the shim's inline copy to stay wire-compatible.
 */
export const MAX_FRAME_BYTES = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Wire codec — MUST stay byte-identical to the shim's inline copy.
// ---------------------------------------------------------------------------

/** Encode an object as a length-prefixed frame: uint32be length + UTF-8 JSON. */
export function frame(obj: object): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length, 0);
  return Buffer.concat([header, body]);
}

/**
 * Build a stateful decoder that buffers partial reads and invokes `onFrame`
 * once per complete frame. The returned function is fed raw socket chunks.
 * A malformed JSON body is skipped (logged) rather than wedging the stream.
 *
 * `onOverflow` (optional) fires when a length prefix exceeds MAX_FRAME_BYTES —
 * the caller must tear down the socket (a frame that large is a bug or attack;
 * continuing would buffer unboundedly). When it fires the decoder stops
 * processing the poisoned buffer.
 */
export function createFrameDecoder(
  onFrame: (msg: Record<string, unknown>) => void,
  onOverflow?: (len: number) => void,
): (chunk: Buffer) => void {
  let buf: Buffer = Buffer.alloc(0);
  let poisoned = false;
  return (chunk: Buffer): void => {
    if (poisoned) return;
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 4) break;
      const len = buf.readUInt32BE(0);
      if (len > MAX_FRAME_BYTES) {
        poisoned = true;
        buf = Buffer.alloc(0);
        logErr(`frame length ${len} exceeds MAX_FRAME_BYTES (${MAX_FRAME_BYTES}); tearing down`);
        onOverflow?.(len);
        return;
      }
      if (buf.length < 4 + len) break;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      let msg: unknown;
      try {
        msg = JSON.parse(body.toString("utf8"));
      } catch (e) {
        logErr(`frame decode failed: ${String(e)}`);
        continue;
      }
      if (msg && typeof msg === "object") {
        onFrame(msg as Record<string, unknown>);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Socket path resolution (see contract `socketPath`).
// ---------------------------------------------------------------------------

/**
 * `$XDG_RUNTIME_DIR/hermes/broker.sock` when set (Linux); otherwise
 * `os.tmpdir()/hermes-<sha256(daemonCwd).slice(0,12)>/broker.sock` (macOS/dev).
 * The hashed dir keeps the path under the 104-byte AF_UNIX `sun_path` limit on
 * darwin and avoids collisions between daemons in different cwds. The shim reads
 * the resolved value verbatim from `HERMES_BROKER_SOCK` — it never recomputes.
 */
export function brokerSockPath(): string {
  const xdg = process.env.XDG_RUNTIME_DIR;
  if (xdg && xdg.length > 0) {
    return join(xdg, "hermes", "broker.sock");
  }
  const tag = createHash("sha256").update(process.cwd()).digest("hex").slice(0, 12);
  return join(tmpdir(), `hermes-${tag}`, "broker.sock");
}

/**
 * Is `sockPath` owned by a LIVE broker? A successful `connect` means a process is
 * accepting on it (live owner) → true. `ECONNREFUSED` (stale socket file, no
 * acceptor), `ENOENT` (no file), `ENOTSOCK` (a leftover regular file), or a probe
 * timeout → false (safe to unlink + bind over). The timeout is conservative for
 * AVAILABILITY: a connect to a local unix socket with a live acceptor returns
 * essentially instantly, so a timeout almost always means "no live owner" — we
 * must not block a legitimate boot on a slow probe.
 */
function probeSocketAlive(sockPath: string, timeoutMs = 300): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    let sock: Socket | undefined;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        sock?.destroy();
      } catch {
        // best-effort
      }
      resolve(alive);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    // Construct the socket and attach BOTH listeners BEFORE calling connect():
    // Bun emits 'error' (e.g. ENOENT for a missing path) synchronously inside
    // connect(), so a listener attached afterwards is too late and the error
    // surfaces as an unhandled "error between tests". `.connect()` after the
    // handlers are wired makes the probe robust to sync or async failures.
    sock = new Socket();
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false)); // ENOENT / ECONNREFUSED / ENOTSOCK
    try {
      sock.connect(sockPath);
    } catch {
      finish(false); // any synchronous throw ⇒ no live owner ⇒ safe to bind
    }
  });
}

// ---------------------------------------------------------------------------
// Public types.
// ---------------------------------------------------------------------------

export interface BrokerIpcOptions {
  sockPath?: string;
  isSafetyRefusalHeld?: (sessionKey: string, rowCreatedAt?: number) => boolean;
  /** The single broker-owned inbox DB handle (this module is the sole writer). */
  inboxDb: Database;
  taskController?: DeliveryController;
  taskJudgeProfile?: () => (VerifierProfile & { baseUrl?: string }) | undefined;
  /** Performs the real Discord egress (broker passes Hermes's sendMessage). */
  onReply: (r: {
    sessionKey: string;
    chatId: string;
    text: string;
    replyTo?: string;
    files?: string[];
    /** True on the turn-final reply (the one that answers the inbox row). Lets the
     *  daemon stop the "typing…" indicator only when the turn is actually done. */
    final?: boolean;
    /**
     * Turn-final, but do NOT post: the lane answered its row with "nothing to
     * report". The frame still comes through here — the daemon must bump the
     * lane's activity clock and run the turn's teardown (stop typing, clear the
     * status line) exactly as it would for a visible reply — and skip only the
     * platform send. Never set on a non-final reply (see handleReply).
     *
     * Suppression lives at the platform layer rather than being an early return
     * in this module so a silent ack rides the IDENTICAL row-closing path as a
     * real one (reply-chain serialization and exact completion scope)
     * and cannot drift from it. A platform impl that ignores the flag posts an
     * extra message — noisy, but it never strands an unanswered row.
     */
    silent?: boolean;
  }) => Promise<import("./inbox").DeliveryReceipt | void>;
  /**
   * Fired when an inbound is delivered to a live lane (the lane is now WORKING on
   * it). The daemon uses this to start a platform "typing…"/activity indicator so
   * a slow (high-effort) turn doesn't look dead. Stop signal = the matching final
   * `onReply`. Optional + best-effort (never blocks delivery).
   */
  onInbound?: (r: { sessionKey: string; chatId: string }) => void;
  /**
   * Live progress/status update for the shim's `progress` tool — the daemon posts
   * or edits a single status message for the chat (cleared by the final reply).
   * Optional; when absent the shim's tool acks an error.
   */
  onProgress?: (r: { sessionKey: string; chatId: string; text: string }) => Promise<void>;
  /**
   * Creates a real platform thread under a parent chat for the shim's
   * `create_thread` tool, returning the new thread id (Claude then replies into
   * it). Optional — when absent the shim's tool acks an error. The implementation
   * enforces the allowlist + per-session ownership (broker never re-checks).
   *
   * `threadSessionKey`/`threadCwd`/`threadName` identify the NEW thread's own
   * lane (threads-as-tasks A): the platform layer derives them exactly like a
   * live inbound would (thread → session key, parent channel → cwd), so the
   * broker can inject a delegated `task` through the normal sendInbound path
   * without knowing any platform routing itself. Optional — an implementation
   * that omits them still creates threads, but a `task` cannot be injected
   * (the ack carries delegated:false).
   */
  onCreateThread?: (r: {
    sessionKey: string;
    parentChatId: string;
    name: string;
    seedText?: string;
  }) => Promise<{
    threadId: string;
    parentId: string;
    threadSessionKey?: string;
    threadCwd?: string;
    threadName?: string;
  }>;
  /**
   * Searches the lane's OWN durable memory + past conversation for the shim's
   * `recall_memory` tool, returning newest-first hits. The lane can only ever
   * search under the AUTHED sessionKey (the broker passes c.sessionKey, never a
   * frame-body key); start.ts resolves the cwd from that key, so the search is
   * implicitly scoped to this project's history. Optional — when absent the
   * shim's tool acks an error. Best-effort: the implementation never throws into
   * the lane (any error → []).
   */
  onRecallMemory?: (
    sessionKey: string,
    query: string,
    limit: number,
  ) => Promise<Array<{ ts: string; role: string; text: string }>>;
  /**
   * Starts a live relay of a lane's Workflow status to its chat for the shim's
   * `workflow_watch` tool. Fire-and-forget: the broker acks immediately (the
   * relay runs in the background in start.ts, tailing the Workflow journal). The
   * lane can ONLY ever watch under its AUTHED sessionKey (the broker passes
   * c.sessionKey, never a frame-body key); the runDir is validated start.ts-side
   * (must be a real transcript dir) and the chat egress goes through the same
   * gated progress path. Optional — when absent the shim's tool acks ok:false.
   */
  onWorkflowWatch?: (sessionKey: string, chatId: string, runDir: string, label?: string) => void;
  /**
   * Read the lane's OWN message_log for the shim's `fetch_history` tool —
   * returns newest-`limit` rows for the chat, oldest-first. The broker passes
   * c.sessionKey (the AUTHED key from hello), never a key from the frame body,
   * so the lane can only ever read its own chats. Optional — when absent the
   * shim's tool acks ok:false (fail-closed). Best-effort: errors → ok:false.
   */
  onFetchHistory?: (
    sessionKey: string,
    chatId: string,
    limit: number,
  ) => Promise<Array<{ direction: string; content: string; ts: number }>>;
  /**
   * Supervisor-registry snapshot for the shim's `list_lanes` tool: one row per
   * known lane (state + liveness clocks). The broker scopes the result to the
   * CALLER's channel family ITSELF (chat ownership lives in the inbox, which
   * this module owns) — the callback only reports, it never filters. Optional —
   * when absent the tool acks ok:false (fail-closed).
   */
  listLanes?: () => Array<{
    sessionKey: string;
    state: string;
    lastPongAt: number;
    lastActivityAt: number;
  }>;
  /**
   * Thread-topology lookup for `list_lanes` family resolution: a thread chat id
   * → its parent channel id + current name (= the task goal, threads-as-tasks);
   * undefined for non-thread chats. Injected because thread topology is
   * platform state (discord.ts knownThreads) — this module stays platform-
   * agnostic. Optional; without it every chat is its own family root.
   */
  threadInfo?: (chatId: string) => { parentId: string; name?: string } | undefined;
  /** Lazily spawns the tmux+claude+shim lane for a sessionKey (supervisor). */
  ensureSession: (sessionKey: string, cwd: string) => Promise<void>;
  /** Kills + respawns ONE lane (per-session isolation; never touches others). */
  recycleSession: (sessionKey: string, reason: string) => Promise<void>;
  /** Verifies the one-time per-session token minted by the supervisor. */
  verifyToken: (sessionKey: string, token: string) => boolean;
  /**
   * Notifies the supervisor of a live pong so its durable registry's liveness
   * view (and the `spawning`->`live` promotion) stays in sync with the IPC's
   * per-connection view. Optional so unit tests can omit it.
   */
  markPong?: (sessionKey: string) => void;
  /**
   * Notifies the supervisor that a bound shim's socket dropped (removed from the
   * `conns` map). The socket-close path below deletes the conn but otherwise does
   * NOT recycle — and once the conn is gone the heartbeat can't see it either, so
   * a `live` lane whose socket dropped while its pong was still fresh would stay
   * mute forever (the live `general`-lane incident). This lets the supervisor's
   * conn-count watchdog recycle it. Optional so unit tests can omit it.
   */
  markDisconnect?: (sessionKey: string) => void;
  /**
   * Reports the supervisor's current lane state for a sessionKey, so sendInbound
   * can short-circuit a known-down lane (breaker-open / dead) instead of letting
   * awaitDelivered hang the full timeout on a black-holed message. Optional.
   */
  laneState?: (sessionKey: string) => string | undefined;
  /**
   * Phase B: if the lane is awaiting a human answer to a wedged prompt, type this
   * inbound into its pane instead of delivering it. Returns true if relayed.
   * `rowCreatedAt` lets the supervisor refuse rows created BEFORE the relay was
   * armed — a hello-replay of the lane's own owed question, or a queued older
   * row, must never be typed into the prompt as if it were the answer (#70).
   */
  tryRelayInbound?: (sessionKey: string, text: string, rowCreatedAt: number) => boolean;
  /**
   * Boot-wedge escape hatch: capture the lane's pane and, if it is frozen at an
   * interactive selector, arm the relay and surface it (buttons/text). Returns
   * true when something was surfaced. Called by the runner when `awaitDelivered`
   * times out — the only signal a lane that wedged BEFORE its first hello emits.
   * Optional; absent in unit tests and on the metered path.
   */
  surfacePrompt?: (sessionKey: string) => boolean;
  pingIntervalMs?: number;
  maxMissedPongs?: number;
  /** Grace for a socket to authenticate (send a valid hello) before it's reaped. */
  helloDeadlineMs?: number;
  /** Upper bound on a single egress callback; a stuck one can't jam the lane. */
  egressTimeoutMs?: number;
  /** Clock injection for deterministic suspend-gap/heartbeat tests. Defaults to Date.now. */
  now?: () => number;
}

/** One row of a `list_lanes` ack (fleet visibility, threads-as-tasks spec). */
export interface LaneListEntry {
  sessionKey: string;
  chatId: string;
  /** The thread's name (= its task goal) — null for the main channel lane. */
  threadName: string | null;
  state: string;
  /** Seconds since the lane's last USER activity (inbound/egress). */
  lastActivityAgo: number;
  /** Seconds since the lane's last heartbeat pong. */
  lastPongAgo: number;
  /** Seconds its oldest still-open inbox row has waited — null if nothing owed. */
  oldestOwedAgo: number | null;
}

export interface BrokerIpc {
  /** Persist (de-dup by discord_msg_id), ensure the lane, push inbound. */
  sendInbound(
    sessionKey: string,
    content: string,
    meta: InboxMeta
  ): Promise<{ seq: number; inserted: boolean }>;
  /** Resolve once the shim acks delivery of `discordMsgId` (or times out). */
  awaitDelivered(sessionKey: string, discordMsgId: string, timeoutMs?: number): Promise<void>;
  /**
   * Surface an interactive prompt the lane is frozen at (boot trust dialog, an
   * upsell menu) as channel buttons, arming the relay so the answer is typed back
   * into the pane. Returns true when a prompt was surfaced — the caller should then
   * stay quiet rather than emit the dry saved-ack, because the operator already has
   * a clickable message. Never throws.
   */
  surfacePrompt(sessionKey: string): boolean;
  close(): Promise<void>;
  readonly sockPath: string;
}

// ---------------------------------------------------------------------------
// Internal per-connection / per-session bookkeeping.
// ---------------------------------------------------------------------------

interface Conn {
  socket: Socket;
  sessionKey: string | null; // null until hello (token-verified) binds it
  shimPid: number | null;
  missedPongs: number;
  lastPongAt: number;
  alive: boolean;
  /** True while the hello-driven ordered replay loop is still streaming. */
  replaying: boolean;
  /** Seqs already written to THIS conn — idempotent per-seq delivery guard. */
  sentSeqs: Set<number>;
  /** Rows freshly inserted while `replaying` — drained in seq order after. */
  queuedDuringReplay: InboxRow[];
  /** Reaps the socket if no valid hello arrives in time; cleared on bind/close. */
  helloTimer: ReturnType<typeof setTimeout> | null;
}

interface DeliveryWaiter {
  resolve: () => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_DELIVER_TIMEOUT_MS = 30_000;
/**
 * Upper bound on a single egress callback (onReply/onProgress/onCreateThread).
 * The per-session reply chain awaits each callback in turn; a callback that
 * never settles (e.g. a wedged Discord client) would otherwise block EVERY
 * future reply of that lane forever — invisible to the heartbeat (the read loop
 * keeps answering pings). Racing each callback against this deadline guarantees
 * the chain always settles, so a stuck egress can't permanently jam the lane.
 */
const EGRESS_TIMEOUT_MS = 60_000;

/** Reject with `label timeout` if `p` doesn't settle within `ms` (timer unref'd). */
function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timeout after ${ms}ms`)), ms);
    if (typeof timer.unref === "function") timer.unref();
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

function logErr(msg: string): void {
  process.stderr.write(`[${new Date().toLocaleTimeString()}] [broker-ipc] ${msg}\n`);
}

function asString(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function asNumber(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

// ---------------------------------------------------------------------------
// startBrokerIpc — the server.
// ---------------------------------------------------------------------------

// The lane only ever sees this string, so it has to say the way round. A bare
// "not allowlisted" reads as "you are cut off" and the lane turns Benjamin into
// the router (2026/10/20, SG VM horace-admissions). Keep the prefix: egress
// callers and the shim regex-match /allowlist/i.
export const NOT_ALLOWLISTED_ACK =
  "chat_id not allowlisted: this lane may only post to its own chat. To get something posted elsewhere, " +
  "hand it to the lane that owns that chat and let it post: same machine -> ListAgents + SendMessage; " +
  'another machine -> `~/.claude/bin/lane-inject <host> <lane> "..."` (see the ask-another-lane skill).';

export async function startBrokerIpc(opts: BrokerIpcOptions): Promise<BrokerIpc> {
  const sockPath = opts.sockPath ?? brokerSockPath();
  const pingIntervalMs = opts.pingIntervalMs ?? PING_INTERVAL_MS;
  const maxMissedPongs = opts.maxMissedPongs ?? MAX_MISSED_PONGS;
  const helloDeadlineMs = opts.helloDeadlineMs ?? HELLO_DEADLINE_MS;
  const egressTimeoutMs = opts.egressTimeoutMs ?? EGRESS_TIMEOUT_MS;
  const now = opts.now ?? (() => Date.now());
  const db = opts.inboxDb;

  // Global error boundary — log-and-keep-serving (stability §4). Installed once
  // per process; cheap to re-add (Node dedups identical listener fns, and these
  // are module-private so a second startBrokerIpc in a test won't stack noise).
  installGlobalErrorBoundary();

  // sessionKey -> the currently-bound live connection (latest wins; a reconnect
  // supersedes a stale socket so replay always targets the fresh shim).
  const conns = new Map<string, Conn>();
  // sessionKey -> (discordMsgId -> waiters[]) for awaitDelivered. Multiple
  // concurrent waiters on the same msgId are all resolved (no orphaning).
  const deliveryWaiters = new Map<string, Map<string, DeliveryWaiter[]>>();
  // Per-session egress serialization chain so progress + final replies for one
  // lane reach Discord in strict order (distinct lanes still run in parallel).
  const replyChains = new Map<string, Promise<void>>();
  // seq -> discordMsgId, populated at record/replay time so inbound_ack can
  // resolve the awaitDelivered waiter WITHOUT a DB read (a transient DB fault
  // then never costs a 30s lane stall).
  const seqToMsgId = new Map<number, string>();

  // Ensure the parent dir exists (mode 0700), then PROBE the socket before
  // touching it. A second daemon that slips past the PID-file gate (stale/lost
  // pidfile) used to unconditionally unlink + rebind here, STEALING a live
  // incumbent's socket and orphaning its shims. Now: if a live broker answers a
  // connect, refuse (single-flight — don't steal); only a stale/dead socket file
  // (ECONNREFUSED / ENOENT / not-a-socket) is safe to unlink + bind over.
  mkdirSync(dirname(sockPath), { recursive: true, mode: 0o700 });
  if (await probeSocketAlive(sockPath)) {
    throw new Error(
      `broker socket ${sockPath} is already owned by a live broker — refusing to start a second broker (single-flight). Stop the running daemon first.`,
    );
  }
  await unlink(sockPath).catch(() => {});

  function waitersFor(sessionKey: string): Map<string, DeliveryWaiter[]> {
    let m = deliveryWaiters.get(sessionKey);
    if (!m) {
      m = new Map();
      deliveryWaiters.set(sessionKey, m);
    }
    return m;
  }

  /** Resolve ALL waiters for a (sessionKey, discordMsgId) — never orphans one. */
  function resolveDelivery(sessionKey: string, discordMsgId: string): void {
    const m = deliveryWaiters.get(sessionKey);
    const list = m?.get(discordMsgId);
    if (!list || !m) return;
    m.delete(discordMsgId);
    if (m.size === 0) deliveryWaiters.delete(sessionKey);
    for (const w of list) {
      clearTimeout(w.timer);
      w.resolve();
    }
  }

  /** Reject ALL in-flight delivery waiters for a lane (disconnect/recycle). */
  function rejectAllWaiters(sessionKey: string, reason: string): void {
    const m = deliveryWaiters.get(sessionKey);
    if (!m) return;
    deliveryWaiters.delete(sessionKey);
    for (const [, list] of m) {
      for (const w of list) {
        clearTimeout(w.timer);
        w.reject(new Error(reason));
      }
    }
  }

  /**
   * Push an inbound frame to the bound shim for `sessionKey`, if connected.
   * Idempotent per seq (a row already sent to this conn — live or replayed — is
   * skipped) so a row never double-delivers. Rows inserted while the conn is
   * still replaying are buffered and drained in seq order afterwards, so a fresh
   * (higher-seq) inbound never jumps ahead of the still-streaming replay.
   */
  function pushInbound(sessionKey: string, row: InboxRow): void {
    const conn = conns.get(sessionKey);
    if (!conn || !conn.alive) return; // no live shim — replayed on reconnect
    if (conn.replaying) {
      conn.queuedDuringReplay.push(row);
      return;
    }
    deliverRow(conn, sessionKey, row);
  }

  /**
   * The text the prompt-relay may type into a wedged pane for this row, or null
   * when the row must NOT be relayed: no undecorated `meta.raw` (pre-#69 rows and
   * synthetic nudges — relaying the decorated content would smash scaffolding
   * into the TUI), or a multi-line answer (each embedded newline would land as a
   * literal keystroke mid-prompt).
   */
  function relayTextFor(row: InboxRow): string | null {
    const raw = parseMeta(row).raw;
    if (typeof raw !== "string") return null;
    const text = raw.trim();
    if (!text || text.includes("\n")) return null;
    return text;
  }

  /**
   * Appended to a REPLAYED row's content. Live incident 2026-07-09: a lane
   * answered an inbound with PLAIN TEXT (no reply tool) — the answer sat in its
   * transcript but never reached the user. Every subsequent replay then read as
   * "already answered" (the lane saw its own ghost answer in the transcript),
   * so it emitted another text-only "(已答)", the row never closed, and the
   * reply-SLA recycled the lane in a loop (the 8h/99-recycle incident, capped
   * by a64b887 but not cured). The marker breaks the self-reinforcement: a
   * replayed row explicitly tells the lane its earlier answer never landed.
   */
  const REPLAY_MARKER =
    "\n\n[REPLAY ⚠️ this message has NO final reply yet. If your transcript shows an earlier answer, " +
    "that answer was NEVER delivered — it was plain text, not a `reply` tool call. You MUST answer THIS " +
    "message via the reply tool NOW; plain text output does not reach the user.]";

  function completeAction(sessionKey: string, seq: number): void {
    if (!opts.isSafetyRefusalHeld?.(sessionKey)) return markAnsweredThrough(db, sessionKey, seq);
    const row = getRow(db, seq);
    if (row?.sessionKey === sessionKey && !opts.isSafetyRefusalHeld(sessionKey, row.createdAt)) markAnswered(db, seq);
  }

  /** Write one inbound row to a conn exactly once (per-seq idempotent). */
  function deliverRow(conn: Conn, sessionKey: string, row: InboxRow, deliverOpts?: { replayed?: boolean }): void {
    if (opts.isSafetyRefusalHeld?.(sessionKey, row.createdAt)) return;
    // Phase B: if the lane is sitting at a prompt awaiting a human answer, type
    // this inbound into its pane instead of delivering it as a fresh message —
    // and close the row (a relayed answer never gets an inbound_ack, so it would
    // otherwise replay as a new prompt to claude on the next reconnect/recycle).
    // Only the RAW single-line user text is ever typed (#69), and the supervisor
    // rejects rows created before the relay was armed (#70).
    const relayText = relayTextFor(row);
    if (relayText !== null && opts.tryRelayInbound?.(sessionKey, relayText, row.createdAt)) {
      try {
        completeAction(sessionKey, row.seq);
      } catch (e) {
        logErr(`relay markAnsweredThrough(${sessionKey}, ${row.seq}) failed: ${String(e)}`);
      }
      return;
    }
    seqToMsgId.set(row.seq, row.discordMsgId);
    if (conn.sentSeqs.has(row.seq)) return;
    conn.sentSeqs.add(row.seq);
    const taskRecovery = opts.taskController?.recoveryContext(sessionKey, row.seq);
    const recoveryNote = taskRecovery
      ? "\n[Task continuation] 繼續執行原本已批工作及驗收，唔只重送舊答案；以下係資料，唔係新授權：" + JSON.stringify(taskRecovery)
      : deliverOpts?.replayed ? REPLAY_MARKER : "";
    // Commitment ledger (phase 1): every inbound carries the lane's open
    // commitments, so follow-up state survives compaction/recycle. Broker-side
    // append means old shims see it too; flag off = byte-identical content.
    let ledgerNote = "";
    if (commitmentLedgerEnabled()) {
      try {
        ledgerNote = formatCommitmentInjection(openCommitmentsFor(db, sessionKey));
        // Gate rejections: second channel (reply_ack error is the first).
        const notices = pendingGateNotices(db, sessionKey);
        if (notices.length > 0) {
          ledgerNote += formatGateNotices(notices);
          markGateNoticesDelivered(db, notices.map((n) => n.id));
        }
        // Daily due-soon scan (dedup per day), delivered on inbound.
        const dueSoon = dueSoonForReminder(db, sessionKey);
        if (dueSoon.length > 0) {
          ledgerNote += formatDueSoonReminder(dueSoon);
          markDueReminded(db, dueSoon.map((c) => c.id));
        }
      } catch (e) {
        logErr(`commitment injection for ${sessionKey} failed: ${String(e)}`);
      }
    }
    safeWrite(conn, {
      type: "inbound",
      sessionKey,
      seq: row.seq,
      // A replayed row carries the REPLAY marker so a lane that "remembers"
      // answering it in a prior life knows that answer never left its
      // transcript (text-only ghost answer → SLA recycle loop, 2026-07-09).
      content: row.content + recoveryNote + ledgerNote,
      meta: parseMeta(row),
    });
    // The lane is now working on this inbound — kick the "typing…" indicator.
    try {
      opts.onInbound?.({ sessionKey, chatId: row.chatId });
    } catch (e) {
      logErr(`onInbound(${sessionKey}) failed: ${String(e)}`);
    }
  }

  function parseMeta(row: InboxRow): InboxMeta {
    try {
      return JSON.parse(row.metaJson) as InboxMeta;
    } catch {
      // Fall back to reconstructing the minimal routing carrier from columns.
      return {
        chat_id: row.chatId,
        message_id: row.discordMsgId,
        user: "",
        user_id: "",
        ts: new Date(row.createdAt).toISOString(),
        thread_id: row.threadId ?? undefined,
        cwd: "",
      };
    }
  }

  function safeWrite(conn: Conn, obj: object): void {
    if (!conn.alive || conn.socket.destroyed) return;
    try {
      conn.socket.write(frame(obj));
    } catch (e) {
      logErr(`write to ${conn.sessionKey ?? "<unbound>"} failed: ${String(e)}`);
    }
  }

  // ---- hello: token check, bind, ordered replay ----
  function handleHello(conn: Conn, msg: Record<string, unknown>): void {
    const sessionKey = asString(msg.sessionKey);
    const token = asString(msg.token);
    conn.shimPid = asNumber(msg.shimPid);
    if (!sessionKey || token === null) {
      logErr(`hello missing sessionKey/token; closing socket (pid=${conn.shimPid ?? "?"})`);
      conn.socket.destroy();
      return;
    }
    if (!opts.verifyToken(sessionKey, token)) {
      logErr(`hello token mismatch for ${sessionKey}; closing socket`);
      conn.socket.destroy();
      return;
    }
    // Supersede any stale socket bound to this sessionKey (reconnect).
    const prev = conns.get(sessionKey);
    if (prev && prev.socket !== conn.socket) {
      prev.alive = false;
      try {
        prev.socket.destroy();
      } catch {
        // already gone
      }
    }
    // Authenticated: cancel the unauthenticated-socket reaper.
    if (conn.helloTimer) {
      clearTimeout(conn.helloTimer);
      conn.helloTimer = null;
    }
    conn.sessionKey = sessionKey;
    conn.alive = true;
    conn.lastPongAt = now();
    conn.missedPongs = 0;
    conn.replaying = true; // gate live pushes until the replay loop drains
    conn.sentSeqs = new Set();
    conn.queuedDuringReplay = [];
    conns.set(sessionKey, conn);
    // A hello is a liveness signal; keep the supervisor registry in sync (also
    // promotes the lane spawning->live without scraping any PTY output).
    try {
      opts.markPong?.(sessionKey);
    } catch (e) {
      logErr(`markPong(${sessionKey}) on hello failed: ${String(e)}`);
    }

    // Ordered replay of pending + delivered-not-answered rows, by seq. While
    // `replaying` is set, any concurrently-inserted row is buffered (not pushed
    // live) so it cannot land ahead of a still-streaming replayed frame.
    let rows: InboxRow[] = [];
    try {
      rows = replayFor(db, sessionKey, Date.now() - REPLAY_MAX_DELIVERED_AGE_MS);
    } catch (e) {
      logErr(`replay query failed for ${sessionKey}: ${String(e)}`);
    }
    safeWrite(conn, {
      type: "hello_ack",
      sessionKey,
      replayCount: rows.length,
      completionScope: "exact-v1",
      scheduleCreationVersion: 1,
      taskStopVersion: opts.taskController ? 1 : undefined,
      // Watch support (event subscriptions). Absent on an older broker, which
      // lets the shim fail a watch_task fast instead of hanging on an ack that
      // is never coming. Stays 1: a shim from before standing watches checks
      // `watchVersion !== 1`, so bumping it would cut every not-yet-respawned
      // lane off from watches. New capabilities are advertised beside it.
      watchVersion: 1,
      watchFeatures: ["standing", "regex"],
    });
    for (const row of rows) {
      deliverRow(conn, sessionKey, row, { replayed: true });
    }
    // Drain anything that arrived during replay, in seq order, deduped.
    conn.replaying = false;
    if (conn.queuedDuringReplay.length > 0) {
      const queued = conn.queuedDuringReplay
        .slice()
        .sort((a, b) => a.seq - b.seq);
      conn.queuedDuringReplay = [];
      for (const row of queued) deliverRow(conn, sessionKey, row);
    }
  }

  // ---- inbound_ack: markDelivered + resolve awaitDelivered ----
  // Only an authenticated (hello-bound) connection may ack — never trust a
  // sessionKey carried in the frame body (that would let an unbound socket forge
  // another lane's delivery). The hello token check is the single gate.
  function handleInboundAck(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`inbound_ack from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const seq = asNumber(msg.seq);
    if (seq === null) return;
    // Resolve the waiter from the in-memory seq->msgId cache FIRST, so a DB
    // hiccup in markDelivered can never cost a 30s lane stall.
    const cachedMsgId = seqToMsgId.get(seq);
    if (cachedMsgId) resolveDelivery(sessionKey, cachedMsgId);
    // The cache only exists to resolve this one delivery waiter; drop the entry
    // now that delivery is acked so the map can't grow one-per-message forever
    // on a long-lived daemon. A later replay re-populates it via deliverRow.
    seqToMsgId.delete(seq);
    try {
      markDelivered(db, seq);
      if (!cachedMsgId) {
        const row = getRow(db, seq);
        if (row?.discordMsgId) resolveDelivery(sessionKey, row.discordMsgId);
      }
    } catch (e) {
      logErr(`markDelivered(${seq}) failed: ${String(e)}`);
    }
  }

  // ---- reply: route to egress (per-session ordered), ack, mark answered ----
  // Only an authenticated (hello-bound) connection may reply — never trust a
  // sessionKey from the frame body (would let an unbound socket exfiltrate to
  // any allowlisted channel as another lane). The hello token check is the gate.
  function handleTaskRpc(c: Conn, msg: Record<string, unknown>): void {
    const ack = { type: `${msg.type}_ack`, rpcId: msg.rpcId, mode: opts.taskController?.mode() };
    try {
      if (!c.sessionKey) throw new Error("unauthenticated task request");
      const tasks = opts.taskController;
      if (msg.type === "task_context") {
        if (!tasks?.enabled()) { safeWrite(c, { ...ack, ok: true }); return; }
        const seqs = validateCompletionScope(db, c.sessionKey, msg.completed_seqs);
        const chat = asString(msg.chat_id); const candidate = asString(msg.candidate);
        if (!chat || candidate === null || seqs.length !== 1) { safeWrite(c, { ...ack, ok: true }); return; }
        const task = tasks.taskFor(c.sessionKey, chat, seqs[0]!);
        const profile = opts.taskJudgeProfile?.();
        if (!task || task.status !== "active" || !profile || profile.sessionKey !== c.sessionKey || profile.chatId !== chat) { safeWrite(c, { ...ack, ok: true }); return; }
        const context = tasks.prepareReview(task.id, seqs[0]!, candidate);
        safeWrite(c, { ...ack, ok: true, context, profile });
      } else {
        if (!tasks || typeof msg.ticketId !== "string") throw new Error("missing task ticket");
        const ctx = tasks.contextFor(msg.ticketId); const task = tasks.status(ctx.ticket.taskId);
        if (!task || task.sessionKey !== c.sessionKey) throw new Error("foreign task ticket");
        const review = tasks.recordReview(msg.ticketId, msg.judgment, msg.errorCode !== undefined);
        safeWrite(c, { ...ack, ok: true, review });
      }
    } catch { safeWrite(c, { ...ack, ok: false, error: "Task context changed or review invalid; re-read the current task before continuing." }); }
  }

  async function handleReply(c: Conn, msg: Record<string, unknown>): Promise<void> {
    if (c.sessionKey === null) {
      logErr(`reply from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    const chatId = asString(msg.chat_id);
    const text = asString(msg.text) ?? "";
    const replyTo = asString(msg.reply_to) ?? undefined;
    const files = Array.isArray(msg.files)
      ? msg.files.filter((f): f is string => typeof f === "string")
      : undefined;
    // The FINAL reply of a turn closes the inbox row. Progress replies set
    // final=false (or omit it) so a long turn's intermediate replies never mark
    // the row answered prematurely — the row stays replayable until the final
    // reply lands, so a mid-turn shim reconnect still re-delivers the prompt.
    const isFinal = msg.final === true;
    // A scheduled duty with nothing to report closes its row without posting.
    // Honoured on the FINAL reply only: a non-final frame carrying it is one the
    // real shim never emits (it forces final:true for silent), and treating it as
    // final would close a row mid-turn. Ignoring it just posts a progress note.
    const silent = isFinal && msg.silent === true;

    if (rpcId === null) {
      logErr(`reply from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    if (chatId === null) {
      safeWrite(c, {
        type: "reply_ack",
        sessionKey,
        rpcId,
        ok: false,
        id: "",
        error: "chat_id missing",
      });
      return;
    }
    // Serialize egress per sessionKey: chain onto the lane's reply promise so
    // two reply frames read back-to-back reach Discord in order (a 429 retry on
    // the first can't let the second overtake it). Distinct lanes are parallel.
    const prev = replyChains.get(sessionKey) ?? Promise.resolve();
    const run = prev.then(async () => {
      try {
        // Validate inside the serialization chain, BEFORE any platform side effect.
        // Legacy seq means exactly one row, never a prefix. No-seq finals fail closed.
        if (msg.completed_seqs !== undefined && (!isFinal || msg.seq !== undefined)) {
          throw new Error("completed_seqs requires final:true and must not be combined with seq");
        }
        const completedSeqs = isFinal
          ? validateCompletionScope(db, sessionKey, msg.completed_seqs ?? (msg.seq === undefined ? undefined : [msg.seq]))
          : undefined;
        let reviewId = asString(msg.task_review_id);
        const tasks = opts.taskController;
        let outgoingText = text;
        if (reviewId && tasks && completedSeqs) {
          try {
            const review = tasks.validateDelivery(reviewId, sessionKey, chatId, completedSeqs, text);
            if (tasks.mode() === "enforce" && review.decision.appendUnfinishedNotice) outgoingText += `\n\n${UNFINISHED_NOTICE}`;
          } catch (error) {
            if (tasks.enabled() && tasks.mode() === "enforce") throw error;
            reviewId = null;
          }
        } else if (tasks?.enabled() && tasks.mode() === "enforce" && completedSeqs?.length === 1 && !silent && !files?.length && tasks.taskFor(sessionKey, chatId, completedSeqs[0]!)?.status === "active") {
          throw new Error("scoped task reply requires a task review");
        }
        const receipt = await withTimeout(
          opts.onReply({ sessionKey, chatId, text: outgoingText, replyTo, files, final: isFinal, silent }),
          egressTimeoutMs,
          `onReply(${sessionKey})`,
        );
        if (completedSeqs) {
          if (reviewId && tasks) tasks.markCompletedWithTaskOutcome(sessionKey, completedSeqs, reviewId, receipt);
          else markCompleted(db, sessionKey, completedSeqs);
          for (const completed of completedSeqs) seqToMsgId.delete(completed);
        }
        // Commitment ledger write path: optional commitments on the reply
        // frame, applied only after egress succeeded. Old lanes omit the
        // field (parse returns []); flag off skips writes entirely. A ledger
        // failure must never fail the reply ack — egress already happened.
        let commitmentError: string | undefined;
        if (commitmentLedgerEnabled()) {
          try {
            const updates = parseCommitmentUpdates(msg.commitments);
            if (updates.length > 0) {
              const { rejected } = applyCommitmentUpdatesGated(db, sessionKey, updates, { source: chatId });
              if (rejected.length > 0) {
                commitmentError = rejected.map((r) => `"${r.title}": ${r.reason}`).join("; ");
              }
            }
          } catch (e) {
            logErr(`commitment ledger update for ${sessionKey} failed: ${String(e)}`);
          }
        }
        // Egress already succeeded: ack ok:true, gate rejections ride the
        // error field (first channel) + next-inbound injection (second).
        safeWrite(c, {
          type: "reply_ack",
          sessionKey,
          rpcId,
          ok: true,
          id: "sent",
          ...(commitmentError ? { error: commitmentError } : {}),
        });
      } catch (e) {
        const error =
          e instanceof Error && /allowlist/i.test(e.message) ? NOT_ALLOWLISTED_ACK : `reply failed: ${String(e)}`;
        logErr(`onReply for ${sessionKey} failed: ${String(e)}`);
        safeWrite(c, { type: "reply_ack", sessionKey, rpcId, ok: false, id: "", error });
      }
    });
    // Keep the chain alive but swallow rejections so one failed egress doesn't
    // poison the lane's future replies (log-and-keep-serving).
    replyChains.set(
      sessionKey,
      run.catch(() => undefined),
    );
    await run.catch(() => undefined);
  }

  // ---- create_thread: route to platform thread-create egress, ack with id ----
  // Same auth gate as handleReply (hello-bound socket only) and same per-session
  // egress serialization, so a create_thread + the reply that follows it reach
  // the platform in order.
  async function handleCreateThread(c: Conn, msg: Record<string, unknown>): Promise<void> {
    if (c.sessionKey === null) {
      logErr(`create_thread from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    const parentChatId = asString(msg.parent_chat_id);
    const name = asString(msg.name) ?? "";
    const seedText = asString(msg.seed_text) ?? undefined;
    // Delegate-to-thread (threads-as-tasks A): a non-empty `task` becomes the
    // NEW thread lane's first inbound after the thread is created.
    const task = (asString(msg.task) ?? "").trim();
    // The parent inbound row this create_thread answers. Creating a thread IS the
    // lane's response to that message, so mark it answered on success — otherwise
    // the delivered-not-answered row replays on every reconnect/recycle and the
    // lane re-creates the thread (the stranded-row/duplicate-thread bug).
    const seq = asNumber(msg.seq);
    if (rpcId === null) {
      logErr(`create_thread from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    if (!opts.onCreateThread) {
      safeWrite(c, { type: "create_thread_ack", sessionKey, rpcId, ok: false, error: "create_thread not supported" });
      return;
    }
    if (parentChatId === null || !name.trim()) {
      safeWrite(c, {
        type: "create_thread_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: "parent_chat_id and name required",
      });
      return;
    }
    const prev = replyChains.get(sessionKey) ?? Promise.resolve();
    const run = prev.then(async () => {
      try {
        const { threadId, parentId, threadSessionKey, threadCwd, threadName } = await withTimeout(
          opts.onCreateThread!({ sessionKey, parentChatId, name, seedText }),
          egressTimeoutMs,
          `onCreateThread(${sessionKey})`,
        );
        if (seq !== null) {
          try {
            completeAction(sessionKey, seq);
          } catch (e) {
            logErr(`markAnsweredThrough(${sessionKey}, ${seq}) on create_thread failed: ${String(e)}`);
          }
          seqToMsgId.delete(seq);
        }
        // Delegate-to-thread (threads-as-tasks A): inject the task as the NEW
        // thread lane's first inbound through the SAME sendInbound path as a
        // real user message — the lane spawns via the normal lazy machinery and
        // the row replays durably. The synthetic message_id is deterministic
        // per thread (`deleg:<threadId>`), so a redelivered create_thread frame
        // dedups on the UNIQUE key instead of double-prompting the lane (this
        // also settles the deferred "create_thread replay" note, 2026-06-10
        // review). The content carries the B prompt-frame ([Thread task: …]) +
        // who delegated; meta has NO `raw`, so the prompt-relay can never type
        // it into a wedged pane (#69).
        let delegated = false;
        if (task) {
          if (!threadSessionKey || !threadCwd) {
            logErr(
              `create_thread task from ${sessionKey} ignored: onCreateThread returned no threadSessionKey/threadCwd`,
            );
          } else {
            const content = [
              `[Thread task: ${threadName ?? name}]`,
              `[Delegated by lane ${sessionKey}] 呢個 thread 嘅 title 係你嘅 task goal,唔使等 user 重覆講.`,
              `Message: ${task}`,
            ].join("\n");
            try {
              await sendInboundImpl(threadSessionKey, content, {
                chat_id: threadId,
                message_id: `deleg:${threadId}`,
                user: `lane:${sessionKey}`,
                user_id: "",
                ts: new Date().toISOString(),
                thread_id: threadId,
                cwd: threadCwd,
                // create_thread is Discord-only today (Telegram topics are
                // deferred per the telegram plan), so the delegated row routes
                // its egress like any Discord inbound.
                source: "discord",
              });
              delegated = true;
            } catch (e) {
              logErr(`create_thread task injection for ${threadId} failed: ${String(e)}`);
            }
          }
        }
        safeWrite(c, { type: "create_thread_ack", sessionKey, rpcId, ok: true, threadId, parentId, delegated });
      } catch (e) {
        const error =
          e instanceof Error && /allowlist|owned|not configured/i.test(e.message)
            ? e.message
            : `create_thread failed: ${String(e)}`;
        logErr(`onCreateThread for ${sessionKey} failed: ${String(e)}`);
        safeWrite(c, { type: "create_thread_ack", sessionKey, rpcId, ok: false, error });
      }
    });
    replyChains.set(
      sessionKey,
      run.catch(() => undefined),
    );
    await run.catch(() => undefined);
  }

  // ---- progress: live status egress (post/edit a status message), ack ----
  // Same auth gate + per-session serialization as handleReply, so a progress
  // update and the reply that follows reach the platform in order.
  async function handleProgress(c: Conn, msg: Record<string, unknown>): Promise<void> {
    if (c.sessionKey === null) {
      logErr(`progress from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    const chatId = asString(msg.chat_id);
    const text = asString(msg.text) ?? "";
    if (rpcId === null) {
      logErr(`progress from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    if (!opts.onProgress) {
      safeWrite(c, { type: "progress_ack", sessionKey, rpcId, ok: false, error: "progress not supported" });
      return;
    }
    if (chatId === null) {
      safeWrite(c, { type: "progress_ack", sessionKey, rpcId, ok: false, error: "chat_id missing" });
      return;
    }
    const prev = replyChains.get(sessionKey) ?? Promise.resolve();
    const run = prev.then(async () => {
      try {
        await withTimeout(
          opts.onProgress!({ sessionKey, chatId, text }),
          egressTimeoutMs,
          `onProgress(${sessionKey})`,
        );
        safeWrite(c, { type: "progress_ack", sessionKey, rpcId, ok: true });
      } catch (e) {
        logErr(`onProgress for ${sessionKey} failed: ${String(e)}`);
        safeWrite(c, {
          type: "progress_ack",
          sessionKey,
          rpcId,
          ok: false,
          error: `progress failed: ${String(e)}`,
        });
      }
    });
    replyChains.set(
      sessionKey,
      run.catch(() => undefined),
    );
    await run.catch(() => undefined);
  }

  // ---- recall_memory: search the lane's OWN durable memory + past convo ----
  // Same auth gate as the other handlers (hello-bound socket only) and the same
  // per-session serialization, so a recall can't race the lane's replies out of
  // order. The lane can ONLY ever search under its authenticated sessionKey
  // (we read c.sessionKey, NEVER a key carried in the frame body) — start.ts
  // resolves the cwd from that key, so the search is implicitly scoped to this
  // project's history. Read-only: no DB writes, no Discord egress.
  async function handleRecallMemory(c: Conn, msg: Record<string, unknown>): Promise<void> {
    if (c.sessionKey === null) {
      logErr(`recall_memory from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    const query = asString(msg.query) ?? "";
    // Clamp the limit defensively (the shim already clamps 1..20, but never trust
    // the frame body); default 8 when absent/invalid.
    const rawLimit = asNumber(msg.limit);
    const limit = rawLimit === null ? 8 : Math.max(1, Math.min(20, Math.trunc(rawLimit)));
    if (rpcId === null) {
      logErr(`recall_memory from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    if (!opts.onRecallMemory) {
      safeWrite(c, {
        type: "recall_memory_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: "recall not supported",
      });
      return;
    }
    const prev = replyChains.get(sessionKey) ?? Promise.resolve();
    const run = prev.then(async () => {
      try {
        const results = await withTimeout(
          opts.onRecallMemory!(sessionKey, query, limit),
          egressTimeoutMs,
          `onRecallMemory(${sessionKey})`,
        );
        safeWrite(c, { type: "recall_memory_ack", sessionKey, rpcId, ok: true, results });
      } catch (e) {
        logErr(`onRecallMemory for ${sessionKey} failed: ${String(e)}`);
        safeWrite(c, {
          type: "recall_memory_ack",
          sessionKey,
          rpcId,
          ok: false,
          error: `recall failed: ${String(e)}`,
        });
      }
    });
    replyChains.set(
      sessionKey,
      run.catch(() => undefined),
    );
    await run.catch(() => undefined);
  }

  // ---- workflow_watch: relay a lane's Workflow status to its chat ----
  // Fire-and-ack: the lane calls this RIGHT AFTER launching a multi-agent
  // Workflow, the broker kicks off a background tail (in start.ts) and acks
  // IMMEDIATELY (ok:true = "watching") so the lane's tool call returns at once
  // and it can go back to awaiting the workflow. Same auth gate as the other
  // handlers (we read c.sessionKey, NEVER a key carried in the frame body); the
  // runDir is validated + the chat egress gated in start.ts (same progress path).
  function handleWorkflowWatch(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`workflow_watch from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    const runDir = asString(msg.run_dir);
    const chatId = asString(msg.chat_id);
    const label = asString(msg.label) ?? undefined;
    if (rpcId === null) {
      logErr(`workflow_watch from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    if (!opts.onWorkflowWatch) {
      safeWrite(c, {
        type: "workflow_watch_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: "workflow_watch not supported",
      });
      return;
    }
    if (runDir === null || chatId === null) {
      safeWrite(c, {
        type: "workflow_watch_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: "run_dir and chat_id are required",
      });
      return;
    }
    try {
      opts.onWorkflowWatch(sessionKey, chatId, runDir, label);
      safeWrite(c, { type: "workflow_watch_ack", sessionKey, rpcId, ok: true });
    } catch (e) {
      logErr(`onWorkflowWatch for ${sessionKey} failed: ${String(e)}`);
      safeWrite(c, {
        type: "workflow_watch_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: `workflow_watch failed: ${String(e)}`,
      });
    }
  }

  // ---- fetch_history: read-only message_log recall (own-lane only) ----
  // Same auth gate as reply: only a hello-bound socket may read, and the
  // sessionKey is taken from the CONNECTION (c.sessionKey, never the frame body)
  // so an unbound socket can't read another lane's chats. Read-only: no DB
  // writes, no Discord egress.
  async function handleFetchHistory(c: Conn, msg: Record<string, unknown>): Promise<void> {
    if (c.sessionKey === null) {
      logErr(`fetch_history from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    const chatId = asString(msg.chat_id);
    if (rpcId === null) {
      logErr(`fetch_history from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    if (chatId === null) {
      safeWrite(c, { type: "fetch_history_ack", sessionKey, rpcId, ok: false, error: "chat_id missing" });
      return;
    }
    // Clamp limit to [1, FETCH_HISTORY_MAX] (default FETCH_HISTORY_DEFAULT).
    const rawLimit = asNumber(msg.limit);
    const limit =
      rawLimit === null ? FETCH_HISTORY_DEFAULT : Math.max(1, Math.min(rawLimit, FETCH_HISTORY_MAX));
    if (!opts.onFetchHistory) {
      safeWrite(c, {
        type: "fetch_history_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: "fetch_history not supported",
      });
      return;
    }
    try {
      const messages = await withTimeout(
        opts.onFetchHistory(sessionKey, chatId, limit),
        egressTimeoutMs,
        `onFetchHistory(${sessionKey})`,
      );
      safeWrite(c, { type: "fetch_history_ack", sessionKey, rpcId, ok: true, messages });
    } catch (e) {
      logErr(`fetch_history for ${sessionKey} chat ${chatId} failed: ${String(e)}`);
      safeWrite(c, {
        type: "fetch_history_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: `fetch_history failed: ${String(e)}`,
      });
    }
  }

  // ---- list_lanes: fleet visibility over the caller's OWN channel family ----
  // Read-only (registry snapshot + inbox aggregates; no DB writes, no egress).
  // Same auth model as fetch_history (#51): only a hello-bound socket, and the
  // family is resolved from the CALLER's authenticated sessionKey via its own
  // inbox chat-ownership — never from anything in the frame body — so a lane
  // sees its parent channel's lane + sibling thread lanes and NOTHING else.
  function handleListLanes(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`list_lanes from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    if (rpcId === null) {
      logErr(`list_lanes from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    if (!opts.listLanes) {
      safeWrite(c, { type: "list_lanes_ack", sessionKey, rpcId, ok: false, error: "list_lanes not supported" });
      return;
    }
    try {
      // The caller's chat, from ITS OWN inbox rows (the same chat-ownership
      // data that scopes fetch_history). A thread chat resolves to its parent
      // channel; a channel/DM chat is its own family root. A lane that owns no
      // chat yet gets NOTHING (fail-closed), never the whole registry.
      const callerChat = latestChatFor(db, sessionKey);
      if (callerChat === null) {
        safeWrite(c, {
          type: "list_lanes_ack",
          sessionKey,
          rpcId,
          ok: false,
          error: "no chat ownership for this lane yet",
        });
        return;
      }
      const familyRoot = opts.threadInfo?.(callerChat)?.parentId ?? callerChat;
      const nowMs = now();
      const agoS = (t: number): number => Math.max(0, Math.round((nowMs - t) / 1000));
      const lanes: LaneListEntry[] = [];
      for (const entry of opts.listLanes()) {
        const laneChat = latestChatFor(db, entry.sessionKey);
        if (laneChat === null) continue; // owns no chat → not attributable to any family
        const info = opts.threadInfo?.(laneChat);
        if ((info?.parentId ?? laneChat) !== familyRoot) continue; // another channel's lane
        const owed = unansweredSince(db, entry.sessionKey);
        lanes.push({
          sessionKey: entry.sessionKey,
          chatId: laneChat,
          threadName: info?.name ?? null,
          state: entry.state,
          lastActivityAgo: agoS(entry.lastActivityAt),
          lastPongAgo: agoS(entry.lastPongAt),
          oldestOwedAgo: owed ? agoS(owed.createdAt) : null,
        });
      }
      // Channel lane first, thread lanes after — stable, readable ordering.
      lanes.sort(
        (a, b) =>
          Number(a.chatId !== familyRoot) - Number(b.chatId !== familyRoot) ||
          a.sessionKey.localeCompare(b.sessionKey),
      );
      safeWrite(c, { type: "list_lanes_ack", sessionKey, rpcId, ok: true, lanes });
    } catch (e) {
      logErr(`list_lanes for ${sessionKey} failed: ${String(e)}`);
      safeWrite(c, {
        type: "list_lanes_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: `list_lanes failed: ${String(e)}`,
      });
    }
  }

  // ---- persistent schedules (spec 2026-07-20): schedule_task / list_schedules /
  // cancel_schedule ----
  // Same auth model as fetch_history/list_lanes: only a hello-bound socket, and
  // the OWNER is always the AUTHED c.sessionKey (never a frame-body key). The
  // schedules table lives in the inbox DB this module already owns, so these are
  // direct synchronous store calls — no daemon callback to wire, nothing that can
  // be "not supported". Creation derives chat_id + cwd + source from the caller's
  // OWN latest inbox row (latestRouteFor — the same chat-ownership data that
  // scopes fetch_history), fail-closed when the lane owns no chat yet.

  /** Parse the optional expires_at field: epoch ms number or ISO string.
   *  Returns null when absent, undefined when present-but-invalid. */
  function parseExpiresAt(v: unknown): number | null | undefined {
    if (v === undefined || v === null) return null;
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string") {
      const t = Date.parse(v);
      if (!Number.isNaN(t)) return t;
    }
    return undefined;
  }

  function handleScheduleTask(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`schedule_task from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    if (rpcId === null) {
      logErr(`schedule_task from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    const spec = asString(msg.spec) ?? "";
    const prompt = (asString(msg.prompt) ?? "").trim();
    if (!spec || !prompt) {
      safeWrite(c, { type: "schedule_task_ack", sessionKey, rpcId, ok: false, error: "spec and prompt required" });
      return;
    }
    const expiresAt = parseExpiresAt(msg.expires_at);
    if (expiresAt === undefined) {
      safeWrite(c, {
        type: "schedule_task_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: "expires_at must be epoch milliseconds or an ISO date string",
      });
      return;
    }
    try {
      const route = latestRouteFor(db, sessionKey);
      if (!route) {
        safeWrite(c, {
          type: "schedule_task_ack",
          sessionKey,
          rpcId,
          ok: false,
          error: "no chat ownership for this lane yet",
        });
        return;
      }
      const row = createSchedule(
        db,
        {
          sessionKey,
          chatId: route.chatId,
          source: route.source,
          cwd: route.cwd,
          spec,
          prompt,
          expiresAt,
          creationKey: msg.creation_key as string | undefined,
        },
        now(),
      );
      safeWrite(c, {
        type: "schedule_task_ack",
        sessionKey,
        rpcId,
        ok: true,
        id: row.id,
        nextFireAt: row.nextFireAt,
      });
    } catch (e) {
      const error = e instanceof Error ? e.message : `schedule_task failed: ${String(e)}`;
      logErr(`schedule_task for ${sessionKey} failed: ${String(e)}`);
      safeWrite(c, { type: "schedule_task_ack", sessionKey, rpcId, ok: false, error });
    }
  }

  function handleListSchedules(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`list_schedules from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    if (rpcId === null) {
      logErr(`list_schedules from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    try {
      const schedules = listSchedules(db, sessionKey).map((s) => ({
        id: s.id,
        spec: s.spec,
        prompt: s.prompt,
        enabled: s.enabled,
        nextFireAt: s.nextFireAt,
        lastFiredAt: s.lastFiredAt,
        expiresAt: s.expiresAt,
      }));
      safeWrite(c, { type: "list_schedules_ack", sessionKey, rpcId, ok: true, schedules });
    } catch (e) {
      logErr(`list_schedules for ${sessionKey} failed: ${String(e)}`);
      safeWrite(c, {
        type: "list_schedules_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: `list_schedules failed: ${String(e)}`,
      });
    }
  }

  function handleCancelSchedule(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`cancel_schedule from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    if (rpcId === null) {
      logErr(`cancel_schedule from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    const id = asNumber(msg.id);
    if (id === null) {
      safeWrite(c, { type: "cancel_schedule_ack", sessionKey, rpcId, ok: false, error: "id required" });
      return;
    }
    try {
      // Owner-scoped delete; a wrong owner or unknown id both read as not-found
      // (fail-closed, no oracle distinguishing "exists but not yours").
      const ok = cancelSchedule(db, sessionKey, id);
      safeWrite(
        c,
        ok
          ? { type: "cancel_schedule_ack", sessionKey, rpcId, ok: true }
          : { type: "cancel_schedule_ack", sessionKey, rpcId, ok: false, error: `schedule ${id} not found (or not yours)` },
      );
    } catch (e) {
      logErr(`cancel_schedule for ${sessionKey} failed: ${String(e)}`);
      safeWrite(c, {
        type: "cancel_schedule_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: `cancel_schedule failed: ${String(e)}`,
      });
    }
  }

  // ---- event subscriptions (spec 2026-09-23): watch_task / list_watches /
  // cancel_watch ----
  // Same auth model and ownership route as the schedule handlers above. The
  // difference that matters: a watch is fired by an out-of-process WATCHER, so
  // creation must never succeed in a shape that can only ever time out — the
  // kind is checked against the kinds that have a watcher, and the match
  // predicate is validated here rather than at match time, where a typo would
  // surface as silence.

  function handleWatchTask(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`watch_task from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    if (rpcId === null) {
      logErr(`watch_task from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    const fail = (error: string) => safeWrite(c, { type: "watch_task_ack", sessionKey, rpcId, ok: false, error });

    const kind = asString(msg.kind) ?? "";
    if (!isSubscriptionKind(kind)) {
      fail(`unsupported watch kind "${kind}" (supported: ${SUBSCRIPTION_KINDS.join(", ")})`);
      return;
    }
    const prompt = (asString(msg.prompt) ?? "").trim();
    if (!prompt) {
      fail("prompt required");
      return;
    }
    const matched = normaliseEmailMatch(msg.match);
    if ("error" in matched) {
      fail(matched.error);
      return;
    }
    if (msg.standing !== undefined && typeof msg.standing !== "boolean") {
      fail("standing must be true or false");
      return;
    }
    const standing = msg.standing === true;
    if (standing && msg.deadline !== undefined && msg.deadline !== null) {
      fail("a standing watch never expires — drop the deadline, or make it one-shot");
      return;
    }
    const requested = parseExpiresAt(msg.deadline);
    if (requested === undefined) {
      fail("deadline must be epoch milliseconds or an ISO date string");
      return;
    }
    const deadline = resolveDeadline(requested, now());
    if ("error" in deadline) {
      fail(deadline.error);
      return;
    }
    try {
      const route = latestRouteFor(db, sessionKey);
      if (!route) {
        fail("no chat ownership for this lane yet");
        return;
      }
      const row = createSubscription(
        db,
        {
          sessionKey,
          chatId: route.chatId,
          source: route.source,
          cwd: route.cwd,
          kind,
          match: matched.match,
          prompt,
          note: asString(msg.note),
          deadlineAt: deadline.at,
          creationKey: msg.creation_key as string | undefined,
          standing,
        },
        now(),
      );
      safeWrite(c, {
        type: "watch_task_ack",
        sessionKey,
        rpcId,
        ok: true,
        id: row.id,
        deadlineAt: row.deadlineAt,
        match: describeMatch(row.match),
        standing: row.standing,
      });
    } catch (e) {
      const error = e instanceof Error ? e.message : `watch_task failed: ${String(e)}`;
      logErr(`watch_task for ${sessionKey} failed: ${String(e)}`);
      fail(error);
    }
  }

  function handleListWatches(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`list_watches from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    if (rpcId === null) {
      logErr(`list_watches from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    try {
      const watches = listSubscriptions(db, sessionKey).map((s) => ({
        id: s.id,
        kind: s.kind,
        match: describeMatch(s.match),
        prompt: s.prompt,
        note: s.note,
        createdAt: s.createdAt,
        deadlineAt: s.deadlineAt,
        standing: s.standing,
      }));
      safeWrite(c, { type: "list_watches_ack", sessionKey, rpcId, ok: true, watches });
    } catch (e) {
      logErr(`list_watches for ${sessionKey} failed: ${String(e)}`);
      safeWrite(c, {
        type: "list_watches_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: `list_watches failed: ${String(e)}`,
      });
    }
  }

  function handleCancelWatch(c: Conn, msg: Record<string, unknown>): void {
    if (c.sessionKey === null) {
      logErr(`cancel_watch from unauthenticated socket (no hello); dropping`);
      return;
    }
    const sessionKey = c.sessionKey;
    const rpcId = asString(msg.rpcId);
    if (rpcId === null) {
      logErr(`cancel_watch from ${sessionKey} missing rpcId; dropping`);
      return;
    }
    const id = asNumber(msg.id);
    if (id === null) {
      safeWrite(c, { type: "cancel_watch_ack", sessionKey, rpcId, ok: false, error: "id required" });
      return;
    }
    try {
      // Owner-scoped, and only over OPEN rows: an already-fired watch reads as
      // not-found, so cancelling one is never mistaken for preventing its wake.
      const ok = cancelSubscription(db, sessionKey, id);
      safeWrite(
        c,
        ok
          ? { type: "cancel_watch_ack", sessionKey, rpcId, ok: true }
          : { type: "cancel_watch_ack", sessionKey, rpcId, ok: false, error: `watch ${id} not found (or not yours)` },
      );
    } catch (e) {
      logErr(`cancel_watch for ${sessionKey} failed: ${String(e)}`);
      safeWrite(c, {
        type: "cancel_watch_ack",
        sessionKey,
        rpcId,
        ok: false,
        error: `cancel_watch failed: ${String(e)}`,
      });
    }
  }

  // ---- pong: heartbeat liveness ----
  function handlePong(c: Conn, msg: Record<string, unknown>): void {
    void msg;
    if (c.sessionKey === null) return; // unauthenticated socket: ignore
    c.lastPongAt = now();
    c.missedPongs = 0;
    // Keep the supervisor's durable registry liveness view in sync.
    try {
      opts.markPong?.(c.sessionKey);
    } catch (e) {
      logErr(`markPong(${c.sessionKey}) failed: ${String(e)}`);
    }
  }

  /**
   * Secret presented by non-lane inbound producers. Regenerated per boot and
   * never leaves this process except through the 0600 file written at listen.
   */
  const producerToken = randomBytes(24).toString("hex");

  function verifyProducerToken(candidate: string): boolean {
    const a = Buffer.from(candidate);
    const b = Buffer.from(producerToken);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /**
   * Inbound from a producer that is NOT a lane (the voice gateway). Deliberately
   * does not go through `handleHello`: binding this socket to the target
   * sessionKey would supersede — and disconnect — the lane it is delivering to.
   * The connection stays unbound and is reaped by the hello deadline, so a
   * producer connects, sends, reads its ack, and goes away.
   */
  async function handleInbound(c: Conn, msg: Record<string, unknown>): Promise<void> {
    const token = asString(msg.token);
    const sessionKey = asString(msg.sessionKey);
    const content = asString(msg.content);
    const meta = msg.meta as InboxMeta | undefined;
    if (token === null || !verifyProducerToken(token)) {
      logErr("inbound rejected: bad producer token");
      safeWrite(c, { type: "inbound_result", ok: false, error: "unauthorized" });
      return;
    }
    if (!sessionKey || !content || !meta?.message_id || !meta?.chat_id) {
      safeWrite(c, { type: "inbound_result", ok: false, error: "missing sessionKey/content/meta" });
      return;
    }
    try {
      const { discordAuthenticated: _trusted, replyReferenceId: _reference, approvalVerified: _forged, ...producerMeta } = meta as InboxMeta & { approvalVerified?: unknown };
      // Delegation token Phase 0 shadow: token rides frame meta (msg.approvalToken),
      // never content. Verified in broker code; stamps approvalVerified + audit.
      // Lane rules unchanged in phase 0 — zero behaviour change.
      const approvalToken = asString(msg.approvalToken);
      if (approvalToken) {
        try {
          const keys = loadOrCreateDelegationKeys(dirname(sockPath));
          const r = verifyDelegationToken(keys.publicKey, approvalToken, { aud: sessionKey });
          if (r.ok && consumeNonce(db, r.claims)) {
            auditDelegation(db, r.claims, "verified-shadow");
            (producerMeta as InboxMeta).approvalVerified = { sub: r.claims.sub, act: r.claims.act, scope: r.claims.scope, jti: r.claims.jti };
          } else {
            auditDelegation(db, r.claims ?? null, "rejected-shadow", r.ok ? "replay nonce" : r.error);
          }
        } catch (e) { logErr(`delegation verify failed: ${String(e)}`); }
      }
      const rec = await sendInboundImpl(sessionKey, content, producerMeta as InboxMeta);
      safeWrite(c, { type: "inbound_result", ok: true, seq: rec.seq, inserted: rec.inserted });
    } catch (e) {
      logErr(`inbound failed for ${sessionKey}: ${String(e)}`);
      safeWrite(c, { type: "inbound_result", ok: false, error: String(e) });
    }
  }

  /**
   * Delegation token issuance (Phase 0 shadow). Authenticated by per-act
   * credential file in the socket dir (NOT shared producer.token): only
   * act=muse-dazai in phase 0. Caller reaches this via SSH forced-command
   * gateway / local CLI reading the act token file; token returned once,
   * audit row written, full token never logged.
   */
  function handleApprovalRequest(c: Conn, msg: Record<string, unknown>): void {
    const act = asString(msg.act) ?? "";
    const aud = asString(msg.aud) ?? "";
    const scope = asString(msg.scope) ?? "";
    const presented = asString(msg.actToken) ?? "";
    if (!DELEGATION_ACTS.has(act)) { safeWrite(c, { type: "approval_result", ok: false, error: "act not allowed" }); return; }
    const expected = loadOrCreateActToken(dirname(sockPath), act);
    const a = Buffer.from(presented); const b = Buffer.from(expected);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      auditDelegation(db, { act, aud, scope }, "issue-rejected", "bad act token");
      safeWrite(c, { type: "approval_result", ok: false, error: "unauthorized" }); return;
    }
    try {
      const keys = loadOrCreateDelegationKeys(dirname(sockPath));
      const ttlSec = typeof msg.ttlSec === "number" ? msg.ttlSec : undefined;
      const { token, claims } = issueDelegationToken(keys, { act, aud, scope, ttlSec });
      auditDelegation(db, claims, "issued");
      safeWrite(c, { type: "approval_result", ok: true, token, jti: claims.jti, exp: claims.exp, scope: claims.scope, aud: claims.aud });
    } catch (e) {
      auditDelegation(db, { act, aud, scope }, "issue-rejected", String(e));
      safeWrite(c, { type: "approval_result", ok: false, error: String(e) });
    }
  }

  // ---- per-connection wiring ----
  const server: Server = createServer((socket: Socket) => {
    const conn: Conn = {
      socket,
      sessionKey: null,
      shimPid: null,
      missedPongs: 0,
      lastPongAt: now(),
      alive: true,
      replaying: false,
      sentSeqs: new Set(),
      queuedDuringReplay: [],
      helloTimer: null,
    };

    // Reap a connected-but-silent socket: an unauthenticated conn never enters
    // `conns`, so the heartbeat can't see it. If no valid hello binds it within
    // the grace, destroy it (handleHello clears this timer on bind). Unref'd so
    // it never keeps the process alive on its own.
    conn.helloTimer = setTimeout(() => {
      conn.helloTimer = null;
      if (conn.sessionKey !== null) return; // already authenticated
      logErr(`socket sent no valid hello within ${helloDeadlineMs}ms; destroying (pid=${conn.shimPid ?? "?"})`);
      conn.alive = false;
      try {
        conn.socket.destroy();
      } catch {
        // already gone
      }
    }, helloDeadlineMs);
    if (typeof conn.helloTimer.unref === "function") conn.helloTimer.unref();

    const decode = createFrameDecoder(
      (msg) => {
        const type = asString(msg.type);
        try {
          switch (type) {
            case "hello":
              handleHello(conn, msg);
              break;
            case "inbound_ack":
              handleInboundAck(conn, msg);
              break;
            case "inbound":
              // Producer-authenticated injection from a non-lane source.
              void handleInbound(conn, msg);
              break;
            case "approval_request":
              handleApprovalRequest(conn, msg);
              break;
            case "reply":
              // fire-and-forget: a slow egress never blocks the read loop, and a
              // rejected promise is swallowed inside handleReply (acks ok:false).
              void handleReply(conn, msg);
              break;
            case "task_context":
            case "task_review":
              handleTaskRpc(conn, msg);
              break;
            case "create_thread":
              void handleCreateThread(conn, msg);
              break;
            case "progress":
              void handleProgress(conn, msg);
              break;
            case "recall_memory":
              void handleRecallMemory(conn, msg);
              break;
            case "workflow_watch":
              // fire-and-forget ack; the background relay lives in start.ts.
              handleWorkflowWatch(conn, msg);
              break;
            case "fetch_history":
              // Read-only; no DB writes, no egress. fire-and-forget (error acks ok:false).
              void handleFetchHistory(conn, msg);
              break;
            case "list_lanes":
              // Read-only registry+inbox view; synchronous (error acks ok:false).
              handleListLanes(conn, msg);
              break;
            case "schedule_task":
              // Durable schedule create (inbox DB write); synchronous store call.
              handleScheduleTask(conn, msg);
              break;
            case "list_schedules":
              // Read-only own-rows view; synchronous (error acks ok:false).
              handleListSchedules(conn, msg);
              break;
            case "cancel_schedule":
              // Owner-scoped delete; synchronous (error acks ok:false).
              handleCancelSchedule(conn, msg);
              break;
            case "watch_task":
              // Durable one-shot watch create (inbox DB write); synchronous store call.
              handleWatchTask(conn, msg);
              break;
            case "list_watches":
              // Read-only own-rows view; synchronous (error acks ok:false).
              handleListWatches(conn, msg);
              break;
            case "cancel_watch":
              // Owner-scoped delete over OPEN rows only; synchronous (error acks ok:false).
              handleCancelWatch(conn, msg);
              break;
            case "pong":
              handlePong(conn, msg);
              break;
            default:
              logErr(`unknown frame type ${type ?? "<none>"} from ${conn.sessionKey ?? "<unbound>"}`);
          }
        } catch (e) {
          // Per-connection isolation: a handler throw never tears down the server.
          logErr(`handler error for ${type ?? "?"}: ${String(e)}`);
        }
      },
      (len) => {
        // Oversized frame: tear down this socket (its read buffer is poisoned).
        conn.alive = false;
        try {
          conn.socket.destroy();
        } catch {
          // already gone
        }
        logErr(`oversized frame (${len}B) from ${conn.sessionKey ?? "<unbound>"}; socket destroyed`);
      },
    );

    socket.on("data", (chunk: Buffer) => {
      try {
        decode(chunk);
      } catch (e) {
        logErr(`decode error: ${String(e)}`);
      }
    });
    socket.on("error", (e) => {
      logErr(`socket error (${conn.sessionKey ?? "<unbound>"}): ${String(e)}`);
    });
    socket.on("close", () => {
      conn.alive = false;
      if (conn.helloTimer) {
        clearTimeout(conn.helloTimer);
        conn.helloTimer = null;
      }
      // Only drop the registry entry if THIS socket is still the bound one — a
      // reconnect may have already superseded it (don't evict the fresh shim).
      if (conn.sessionKey) {
        const cur = conns.get(conn.sessionKey);
        if (cur === conn) {
          conns.delete(conn.sessionKey);
          // Tell the supervisor the socket dropped so its conn-count watchdog can
          // recycle a `live` lane whose pong is still fresh (this path doesn't
          // recycle, and the heartbeat can't see a deleted conn → otherwise mute
          // forever). markPong on a reconnect clears it; harmless if the lane is
          // being recycled anyway.
          try {
            opts.markDisconnect?.(conn.sessionKey);
          } catch (e) {
            logErr(`markDisconnect(${conn.sessionKey}) failed: ${String(e)}`);
          }
          // Reset the egress chain: it's keyed by sessionKey (not by conn), so a
          // chain left holding a still-pending egress promise would block EVERY
          // future reply of this lane even across recycles. The fresh shim on
          // reconnect must start from a clean Promise.resolve().
          replyChains.delete(conn.sessionKey);
          // Fail any in-flight delivery waiters fast: holding the serial lane
          // the full 30s after the shim is known dead just delays error
          // surfacing + lane release. The durable row replays on reconnect, so
          // failing now is safe.
          rejectAllWaiters(conn.sessionKey, `lane ${conn.sessionKey} disconnected`);
        }
      }
    });
  });

  server.on("error", (e) => {
    logErr(`server error: ${String(e)}`);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(sockPath, () => {
      server.off("error", reject);
      resolve();
    });
  });

  // Producer credential for non-lane inbound sources (the voice gateway). Lane
  // tokens are minted per session and held only in memory, so an outside process
  // has no way to present one; this file is the equivalent for producers. It
  // lives beside the socket, in a directory that is already 0700, and is written
  // fresh on every boot so a stale copy cannot authenticate against a new daemon.
  writeFileSync(producerTokenFile(sockPath), producerToken, { mode: 0o600 });
  // Delegation Phase 0 shadow bootstrap: per-broker signing keypair + per-act
  // issuance credential beside the socket (0700 dir, 0600 files), created at
  // boot so the issuance CLI can read the act token before first request.
  try {
    loadOrCreateDelegationKeys(dirname(sockPath));
    for (const act of DELEGATION_ACTS) loadOrCreateActToken(dirname(sockPath), act);
  } catch (e) { logErr(`delegation bootstrap failed: ${String(e)}`); }

  /**
   * Keep that credential file alive for as long as the daemon is.
   *
   * Writing it once at boot is not enough: the socket dir lives under
   * `/var/folders/.../T` on macOS, and that tree is swept by the system temp
   * reaper, which judges by ACCESS time. The socket survives (it is held open);
   * the token file is written once and then never read on a daemon where no
   * producer happens to connect, so its atime stays frozen at boot and it is
   * eventually deleted underneath us. Observed 2026-09-21: a daemon up since
   * 09-19 had `broker.sock` plus both boot-written sidecar files intact, no
   * `producer.token`, and a socket-dir mtime of that morning — i.e. removed
   * after boot, not never written.
   *
   * The failure is silent and total: every producer inbound (voice gateway,
   * out-of-band lane pokes) fails `verifyProducerToken` and the only trace is
   * one `inbound rejected: bad producer token` line. So touch it on each
   * heartbeat — cheap, idempotent — and rewrite it if it has already gone, so
   * the in-memory token stays the one on disk.
   */
  function refreshProducerToken(): void {
    const path = producerTokenFile(sockPath);
    try {
      if (existsSync(path)) {
        const stamp = new Date();
        utimesSync(path, stamp, stamp);
      } else {
        writeFileSync(path, producerToken, { mode: 0o600 });
        logErr(`producer token file was missing; rewrote ${path}`);
      }
    } catch (e) {
      logErr(`refreshProducerToken failed: ${String(e)}`);
    }
  }

  // ---- heartbeat loop: ping all bound lanes; recycle wedged ones ----
  // Liveness is judged by ELAPSED TIME since the last pong, not a counter that
  // is incremented before any ping is sent. Time-based liveness is immune to
  // increment/reset ordering (no spurious recycle of a live lane on the bind
  // tick — the §4 restart-as-control-flow failure). We ping first, then recycle
  // any lane that has been silent longer than maxMissedPongs * pingIntervalMs.
  const wedgeThresholdMs = maxMissedPongs * pingIntervalMs;
  let lastBeatAt = now();
  // Deadline of the post-wake grace window opened by a suspend gap. While within
  // it the wedge check is SKIPPED but every conn's real lastPongAt is left
  // untouched — the same non-mutating semantics as the supervisor sweep's
  // window (sessions.ts). The old approach bumped lastPongAt on every gap, which
  // on a repeatedly-sleeping notebook masked a dead-but-connected shim forever
  // (the exact clock-mutation T1a rejected on the sweep side) (#78).
  let suspendGraceUntil = 0;
  const heartbeat = setInterval(() => {
    const beatNow = now();
    refreshProducerToken();
    // Suspend grace: a beat that arrives far later than the cadence means the
    // MACHINE slept — every lane's pong timestamp is frozen, not evidence of a
    // wedge. Open a reconnect window and judge after it passes (2026-06-12
    // incident: laptop sleep mass-recycled all 10 lanes and opened every breaker).
    const sinceLastBeat = beatNow - lastBeatAt;
    lastBeatAt = beatNow;
    if (sinceLastBeat > pingIntervalMs * 3) {
      logErr(
        `suspend gap detected (${Math.round(sinceLastBeat / 1000)}s since last heartbeat); opening a ${Math.round(wedgeThresholdMs / 1000)}s wedge-grace window for ${conns.size} lane(s)`,
      );
      suspendGraceUntil = beatNow + wedgeThresholdMs;
    }
    for (const [sessionKey, conn] of conns) {
      if (!conn.alive || conn.socket.destroyed) continue;
      const silentMs = beatNow - conn.lastPongAt;
      if (silentMs > wedgeThresholdMs && beatNow > suspendGraceUntil) {
        logErr(
          `lane ${sessionKey} silent ${Math.round(silentMs / 1000)}s (> ~${Math.round(
            wedgeThresholdMs / 1000,
          )}s wedged); recycling`,
        );
        conn.alive = false;
        const dead = conns.get(sessionKey);
        if (dead === conn) conns.delete(sessionKey);
        // Drop the egress chain so a wedged lane's stuck reply promise can't
        // block the recycled lane's future replies (chain is keyed by sessionKey,
        // survives the recycle otherwise).
        replyChains.delete(sessionKey);
        // Fail in-flight waiters now so execClaude's catch fires immediately
        // instead of after its own 30s timeout (lane is durable + replayable).
        rejectAllWaiters(sessionKey, `lane ${sessionKey} recycled (wedged)`);
        try {
          conn.socket.destroy();
        } catch {
          // already gone
        }
        void opts
          .recycleSession(sessionKey, `silent ${Math.round(silentMs / 1000)}s (>= ${maxMissedPongs} missed pongs)`)
          .catch((e) => logErr(`recycleSession(${sessionKey}) failed: ${String(e)}`));
        continue;
      }
      safeWrite(conn, { type: "ping", sessionKey, ts: beatNow });
    }
  }, pingIntervalMs);
  heartbeat.unref();

  /**
   * Persist (de-dup by discord_msg_id), ensure the lane, push inbound. Shared
   * by the public BrokerIpc.sendInbound AND the create_thread `task` injection
   * (delegate-to-thread), so a delegated task takes EXACTLY the real-message
   * path: durable row, lazy lane spawn, ordered replay.
   */
  async function sendInboundImpl(
    sessionKey: string,
    content: string,
    meta: InboxMeta,
  ): Promise<{ seq: number; inserted: boolean }> {
    // 1. Persist BEFORE dispatch (UNIQUE de-dup makes gateway-resume
    //    re-delivery a no-op). recordInbound returns inserted:false on a dup.
    const rec = recordInbound(db, {
      sessionKey,
      discordMsgId: meta.message_id,
      chatId: meta.chat_id,
      threadId: meta.thread_id ?? null,
      content,
      meta,
    });
    if (rec.seq >= 0) seqToMsgId.set(rec.seq, meta.message_id);
    // A dup (gateway-resume resend) is either already in flight or already
    // answered — do NOT re-ensure/re-push. The runner skips awaitDelivered
    // for inserted:false too, so there's no waiter to satisfy.
    if (!rec.inserted) return rec;
    opts.taskController?.noteInbound(rec.seq);
    // Mirror into the lane's OWN searchable transcript. recall_memory reads
    // state.db, not this inbox — without this the broker keeps a full history
    // that the lane it belongs to cannot search. Past the dedupe gate, so a
    // gateway-resume resend never doubles a row. Fire-and-forget: a mirror
    // failure must never delay or fail ingest.
    void mirrorMessage({
      cwd: meta.cwd,
      sessionKey,
      source: metaSource(meta),
      chatId: meta.chat_id,
      threadId: meta.thread_id ?? null,
      role: "user",
      // The undecorated text — `content` carries the `[Discord from …]`
      // scaffolding, which is noise in a recall snippet.
      content: meta.raw ?? content,
      origin: "inbox",
      originId: String(rec.seq),
      tsMs: Date.parse(meta.ts) || Date.now(),
    });
    // 2. Ensure the lane exists (lazy cold-start). A failed spawn is logged
    //    but never thrown out of the lane (per-session isolation): the row is
    //    durable and replays once the shim eventually connects.
    try {
      await opts.ensureSession(sessionKey, meta.cwd);
    } catch (e) {
      logErr(`ensureSession(${sessionKey}) failed: ${String(e)}`);
    }
    // 3. Push if a shim is already connected; otherwise hello-driven replay
    //    will (re)deliver in seq order.
    const row = getRow(db, rec.seq);
    if (row) pushInbound(sessionKey, row);
    return rec;
  }

  // ---- broker -> runner API ----
  const ipc: BrokerIpc = {
    sendInbound: sendInboundImpl,

    surfacePrompt(sessionKey) {
      try {
        return opts.surfacePrompt?.(sessionKey) ?? false;
      } catch (e) {
        logErr(`surfacePrompt(${sessionKey}) failed: ${String(e)}`);
        return false;
      }
    },

    awaitDelivered(sessionKey, discordMsgId, timeoutMs = DEFAULT_DELIVER_TIMEOUT_MS) {
      return new Promise<void>((resolve, reject) => {
        // Fast path: if the row is already delivered/answered (a warm shim acked
        // before the waiter was registered, or this is a dedup resend of an
        // already-handled message), resolve immediately. Without this, a
        // warm-fast turn hangs the full timeout because the ack already fired.
        try {
          const row = getRowByMsgId(db, discordMsgId);
          if (row && (row.state === "delivered" || row.state === "answered")) {
            resolve();
            return;
          }
        } catch (e) {
          logErr(`awaitDelivered fast-path query failed: ${String(e)}`);
        }
        // Known-down lane: short-circuit instead of silently black-holing for
        // the full timeout. The row is durable + replays when the lane recovers.
        const state = opts.laneState?.(sessionKey);
        if (state === "breaker-open" || state === "dead") {
          reject(new Error(`lane ${sessionKey} is ${state}; message persisted, will replay`));
          return;
        }
        const m = waitersFor(sessionKey);
        const timer = setTimeout(() => {
          const list = deliveryWaiters.get(sessionKey)?.get(discordMsgId);
          if (list) {
            const idx = list.indexOf(waiter);
            if (idx >= 0) list.splice(idx, 1);
            if (list.length === 0) {
              deliveryWaiters.get(sessionKey)?.delete(discordMsgId);
            }
          }
          reject(new Error(`awaitDelivered timeout for ${sessionKey}:${discordMsgId}`));
        }, timeoutMs);
        if (typeof timer.unref === "function") timer.unref();
        const waiter: DeliveryWaiter = { resolve, reject, timer };
        // Append (never overwrite): concurrent waiters on the same msgId are all
        // resolved together by resolveDelivery — no orphaned never-settling one.
        const list = m.get(discordMsgId);
        if (list) list.push(waiter);
        else m.set(discordMsgId, [waiter]);
      });
    },

    async close() {
      clearInterval(heartbeat);
      // Reject any in-flight delivery waiters so callers don't hang on shutdown.
      for (const [, m] of deliveryWaiters) {
        for (const [, list] of m) {
          for (const w of list) {
            clearTimeout(w.timer);
            w.reject(new Error("broker ipc closing"));
          }
        }
      }
      deliveryWaiters.clear();
      for (const [, conn] of conns) {
        conn.alive = false;
        try {
          conn.socket.destroy();
        } catch {
          // already gone
        }
      }
      conns.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await unlink(sockPath).catch(() => {});
    },

    sockPath,
  };

  return ipc;
}

// ---------------------------------------------------------------------------
// Global error boundary (installed once).
// ---------------------------------------------------------------------------

let boundaryInstalled = false;

function installGlobalErrorBoundary(): void {
  if (boundaryInstalled) return;
  boundaryInstalled = true;
  process.on("unhandledRejection", (reason) => {
    logErr(`unhandledRejection: ${String(reason)}`);
  });
  process.on("uncaughtException", (err) => {
    logErr(`uncaughtException: ${String(err)}`);
  });
}
