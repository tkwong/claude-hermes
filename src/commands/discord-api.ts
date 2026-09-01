/**
 * Low-level Discord REST helper. Wraps `fetch` with:
 *
 *   - 429 rate-limit: honors `retry_after` from the response body.
 *   - 5xx (500/502/503/504): exponential backoff up to `maxRetries`. If the
 *     server sent `Retry-After`, that overrides our backoff.
 *   - Network errors (fetch rejects): same exponential backoff.
 *   - 4xx other than 429: throws immediately, no retry — these are caller
 *     bugs (bad token, bad channel, missing permission) that retry can't fix.
 *
 * `fetch` and `sleep` are injectable so tests don't need a real network.
 * Defaults are the ambient `fetch` and a `setTimeout`-based sleep.
 *
 * The retry budget exists because Discord's REST edge occasionally returns
 * 502/503 during deploys and the previous implementation dropped those
 * messages on the floor. The bounded budget keeps a hard outage from
 * stalling a request indefinitely.
 */

export const DISCORD_API = "https://discord.com/api/v10";

const DEFAULT_MAX_RETRIES = 4;
const DEFAULT_BASE_BACKOFF_MS = 500;
const DEFAULT_ATTEMPT_TIMEOUT_MS = 30_000;
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

/**
 * `fetch` is typed by its call signature only, not `typeof fetch`. Bun's
 * `fetch` carries an extra `preconnect` static method that test fakes can't
 * reasonably implement; the helper never uses it.
 */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export interface DiscordApiDeps {
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  /** Max retries for 5xx + network errors. 429 honors `retry_after` separately but shares the same budget. */
  maxRetries?: number;
  /** Base backoff for 5xx / network. Doubles each retry. */
  baseBackoffMs?: number;
  /**
   * Random source for backoff jitter, expected to return a value in [0, 1).
   * Jitter shifts each backoff into `[base*2^a, base*2^a * 1.5]`. Without
   * jitter, every hermes instance retries in lockstep against a Discord
   * outage and turns a small spike into a thundering herd.
   */
  rng?: () => number;
  /**
   * Per-attempt timeout. Without one, a single stalled connection hangs the
   * caller forever — and broker egress is serialized per lane (replyChains),
   * so one hung fetch mutes that lane until the daemon restarts while the
   * lane's shim still answers liveness pings. A timed-out attempt counts as a
   * network error and consumes the same retry budget.
   */
  timeoutMs?: number;
  /** Clock injection for deterministic global-429 circuit-breaker tests. Defaults to Date.now. */
  now?: () => number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

// --- REST watchdog: self-recovery for a persistently-wedged connection pool ---
//
// The proven 2026-06-10 outage: a transient network blip poisoned Bun's global
// keep-alive pool, so EVERY discordApi call threw "Unable to connect" for minutes
// even after the machine's network recovered (a fresh shell curl worked). The
// retry budget can't fix it — all retries reuse the same dead pool. Only a daemon
// restart cleared it. The watchdog counts CONSECUTIVE network/timeout failures
// (a received HTTP response of ANY status resets it — the connection works) and,
// past a threshold, fires `onPersistentFailure` exactly once. start.ts wires that
// to `process.exit(1)`; launchd's KeepAlive respawns a clean daemon, whose boot
// reconcile re-joins threads and re-verifies DMs.
const DEFAULT_PERSISTENT_FAILURE_THRESHOLD = 12;
// #61: a wedged pool fails RAPIDLY (every call, seconds apart). Failures spread
// across a large time gap are a different phenomenon — the machine was asleep
// with the network down (dark-wake heartbeat forwards, reconcile GETs), where
// the broker layers grant suspend grace but this counter previously kept
// accruing until the 12th sleep-window failure FATAL'd a healthy daemon
// (confirmed 2026-06-26 14:43:06: suspend-gap log + [FATAL] in the same second).
// A gap above this between consecutive failures restarts the count.
const REST_FAILURE_GAP_RESET_MS = 120_000;
let restNetFailures = 0;
let restLastFailureAt = 0;
let restWatchdogThreshold = DEFAULT_PERSISTENT_FAILURE_THRESHOLD;
let restWatchdogHook: ((consecutive: number) => void) | null = null;
let restWatchdogFired = false;
let restWatchdogNow: () => number = Date.now;

/** Register the self-recovery hook + (optional) threshold. Called once at boot. */
export function configureRestWatchdog(opts: {
  threshold?: number;
  onPersistentFailure?: ((consecutive: number) => void) | null;
  /** Clock injection for deterministic gap-reset tests. */
  now?: () => number;
}): void {
  if (opts.threshold !== undefined) restWatchdogThreshold = opts.threshold;
  if (opts.onPersistentFailure !== undefined) restWatchdogHook = opts.onPersistentFailure;
  if (opts.now !== undefined) restWatchdogNow = opts.now;
}

/**
 * Re-arm the one-shot latch after a SUPPRESSED trip (restart-storm brake), so the
 * self-exit path can fire again once the brake's rolling window has decayed.
 *
 * restart-guard.ts deliberately does NOT record a suppressed trip, precisely so
 * "the count can decay out of the window and self-recovery resumes once the storm
 * passes" — but that intent was unreachable while `restWatchdogFired` stayed set for
 * the process's lifetime. 2026-08-30: ONE [FATAL-SUPPRESSED] at 09:44:25, then ~7 h
 * wedged with no further trip and no Telegram/Discord traffic served.
 *
 * Clearing the counter as well means re-arming costs another full threshold of
 * consecutive failures, so this cannot spam the alert path.
 */
export function rearmRestWatchdog(): void {
  restWatchdogFired = false;
  restNetFailures = 0;
  restLastFailureAt = 0;
}

/** Reset the watchdog to neutral (counter 0, default threshold, no hook). For tests. */
export function resetRestWatchdog(): void {
  restNetFailures = 0;
  restLastFailureAt = 0;
  restWatchdogThreshold = DEFAULT_PERSISTENT_FAILURE_THRESHOLD;
  restWatchdogHook = null;
  restWatchdogFired = false;
  restWatchdogNow = Date.now;
}

function reportRestSuccess(): void {
  restNetFailures = 0;
  // A received response ends the wedge EPISODE, so the one-shot latch must drop too.
  // Without this the watchdog stays dead for the rest of the process's life after its
  // first trip, even once the pool is demonstrably healthy again (2026-08-30 outage).
  restWatchdogFired = false;
}

function reportRestNetworkFailure(): void {
  const t = restWatchdogNow();
  // #61: "consecutive" means rapid succession. A sleep boundary between failures
  // (no attempts possible while suspended) must not chain them into one wedge.
  if (restLastFailureAt > 0 && t - restLastFailureAt > REST_FAILURE_GAP_RESET_MS) {
    restNetFailures = 0;
  }
  restLastFailureAt = t;
  restNetFailures += 1;
  if (restNetFailures >= restWatchdogThreshold && !restWatchdogFired && restWatchdogHook) {
    restWatchdogFired = true;
    try {
      restWatchdogHook(restNetFailures);
    } catch {
      // a throwing hook must not mask the original network error
    }
  }
}

// --- Global-429 circuit breaker: stop a self-sustaining global rate-limit storm ---
//
// The 2026-06-15 ~1hr outage: a GLOBAL 429 (Discord `global:true`, or a Cloudflare
// `code:0` "you are being blocked … exceeding global rate limits" block) means the
// whole token is throttled — NOT one per-route bucket. The per-call retry budget
// makes it worse: reconcile (every 120s), every lane's onReply, and the boot rejoin
// pass each independently retry into the live block and keep RE-ARMING it, so it
// never decays. A single process-wide breaker fixes the whole class (and supersedes
// the per-path reconcile pause): the first call to see a global 429 records
// `globalBlockedUntil`; until then EVERY call fast-fails WITHOUT fetching, so the
// only traffic is one probe per cooldown — low enough to let the block expire. A
// global 429 with no `retry_after` (Cloudflare) uses a fixed default cooldown that
// gives a ~1 req/min probe cadence.
const DEFAULT_GLOBAL_BLOCK_MS = 60_000;
let globalBlockedUntil = 0;

/** Clear the global-429 breaker. For tests; also safe to call on a clean reconnect. */
export function resetGlobalBlock(): void {
  globalBlockedUntil = 0;
}

export async function discordApi<T>(
  token: string,
  method: string,
  endpoint: string,
  body?: unknown,
  deps: DiscordApiDeps = {},
): Promise<T> {
  const f: FetchLike = deps.fetch ?? ((url, init) => fetch(url, init));
  const sleep = deps.sleep ?? defaultSleep;
  const maxRetries = deps.maxRetries ?? DEFAULT_MAX_RETRIES;
  const baseBackoff = deps.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const rng = deps.rng ?? Math.random;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_ATTEMPT_TIMEOUT_MS;
  const now = deps.now ?? (() => Date.now());
  // Non-idempotent (POST create) requests must not be re-sent on a NETWORK error
  // (fetch throw / timeout): the request may have LANDED with only the response
  // lost, so a retry double-posts a message / duplicate-creates a thread (#44).
  // 429/5xx are server RESPONSES (the request demonstrably reached Discord's edge
  // and was rejected) and stay retryable for all methods. A genuinely-dropped POST
  // is recovered by the broker's at-least-once inbox replay.
  const idempotent = method.toUpperCase() !== "POST";

  const backoffWithJitter = (att: number): number => {
    const raw = baseBackoff * 2 ** att;
    return Math.floor(raw * (1 + rng() * 0.5));
  };

  let attempt = 0;

  while (true) {
    // Circuit breaker: while a global 429 is in effect, fail fast WITHOUT fetching so
    // we don't re-arm the block. Checked every iteration so a breaker tripped mid-loop
    // (by a concurrent call) also stops this one.
    const remaining = globalBlockedUntil - now();
    if (remaining > 0) {
      throw new Error(
        `Discord API ${method} ${endpoint}: global rate limit active (circuit breaker open, ${remaining}ms remaining)`,
      );
    }
    let res: Response;
    try {
      res = await f(`${DISCORD_API}${endpoint}`, {
        method,
        headers: {
          Authorization: `Bot ${token}`,
          "Content-Type": "application/json",
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
      });
      // A response of ANY status proves the connection works → clear the wedge counter.
      reportRestSuccess();
    } catch (err) {
      // fetch threw (connect refused / DNS / timeout) — the wedge signature.
      // A non-idempotent POST is NOT retried: it may have landed (response lost),
      // and a retry would double-post (#44). Still count it for the watchdog.
      if (!idempotent || attempt >= maxRetries) {
        reportRestNetworkFailure();
        throw err;
      }
      await sleep(backoffWithJitter(attempt));
      attempt++;
      continue;
    }

    if (res.status === 429) {
      const data = (await res.json().catch(() => ({ retry_after: 1 }))) as {
        retry_after?: number;
        global?: boolean;
        code?: number;
      };
      // A GLOBAL 429 (Discord `global:true`, or a Cloudflare `code:0` block) throttles
      // the whole token. Trip the process-wide breaker and fail fast — retrying here,
      // or letting other call sites retry, only re-arms it. `retry_after` is honored
      // when present; the Cloudflare block omits it, so fall back to a fixed cooldown
      // that yields a gentle ~1 req/min probe cadence until the block lifts.
      if (data.global === true || data.code === 0) {
        const cooldown = data.retry_after ? Math.max(1, Math.ceil(data.retry_after * 1000)) : DEFAULT_GLOBAL_BLOCK_MS;
        globalBlockedUntil = now() + cooldown;
        throw new Error(
          `Discord API ${method} ${endpoint}: global rate limit — circuit breaker open for ${cooldown}ms`,
        );
      }
      const retryMs = Math.max(1, Math.ceil((data.retry_after ?? 1) * 1000));
      if (attempt >= maxRetries) {
        throw new Error(`Discord API ${method} ${endpoint}: 429 rate-limited (gave up after ${maxRetries} retries)`);
      }
      await sleep(retryMs);
      attempt++;
      continue;
    }

    if (RETRYABLE_STATUS.has(res.status)) {
      const text = await res.text().catch(() => "");
      if (attempt >= maxRetries) {
        throw new Error(`Discord API ${method} ${endpoint}: ${res.status} ${res.statusText} ${text}`);
      }
      const retryAfterHeader = res.headers.get("retry-after");
      const headerMs = retryAfterHeader ? Number(retryAfterHeader) * 1000 : Number.NaN;
      const delay = Number.isFinite(headerMs) && headerMs > 0
        ? Math.ceil(headerMs)
        : backoffWithJitter(attempt);
      await sleep(delay);
      attempt++;
      continue;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`Discord API ${method} ${endpoint}: ${res.status} ${res.statusText} ${text}`);
    }

    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }
}

/**
 * Wrap a raw `fetch` for the egress paths that CAN'T go through `discordApi` — the
 * multipart file-send (discordApi is JSON-only) and the interaction/webhook calls
 * (they authenticate with the interaction token in the URL, not `Bot <token>`). The
 * caller supplies the full `init` (headers/body), so this does NOT force Bot auth.
 *
 * It makes those paths participate in the two fleet-protection mechanisms they would
 * otherwise bypass (F7):
 *   - REST wedge watchdog: a network/timeout throw counts toward the consecutive-
 *     failure counter (so a wedged Bun pool on these paths can still trip the daemon
 *     self-recovery); any received response resets it.
 *   - global-429 breaker: while open, fail fast WITHOUT fetching; a `global`/`code:0`
 *     429 in the response arms it (so these paths can't re-arm a global block either).
 *
 * Returns the Response unchanged (the caller checks status / reads the body).
 */
export async function watchdogFetch(
  url: string,
  init: RequestInit,
  deps: { fetch?: FetchLike; now?: () => number } = {},
): Promise<Response> {
  const f: FetchLike = deps.fetch ?? ((u, i) => fetch(u, i));
  const now = deps.now ?? (() => Date.now());
  const remaining = globalBlockedUntil - now();
  if (remaining > 0) {
    throw new Error(
      `watchdogFetch ${url}: global rate limit active (circuit breaker open, ${remaining}ms remaining)`,
    );
  }
  let res: Response;
  try {
    res = await f(url, init);
  } catch (err) {
    reportRestNetworkFailure();
    throw err;
  }
  // A received response (any status) proves the connection works → clear the wedge counter.
  reportRestSuccess();
  if (res.status === 429) {
    const data = (await res
      .clone()
      .json()
      .catch(() => ({}))) as { retry_after?: number; global?: boolean; code?: number };
    if (data.global === true || data.code === 0) {
      const cooldown = data.retry_after ? Math.max(1, Math.ceil(data.retry_after * 1000)) : DEFAULT_GLOBAL_BLOCK_MS;
      globalBlockedUntil = now() + cooldown;
    }
  }
  return res;
}

// --- Gateway connection helpers (pure; used by the gateway WebSocket loop) ---

/**
 * Discord's READY/RESUMED payload hands back `resume_gateway_url` WITHOUT the
 * `?v=&encoding=` query params the gateway requires (e.g.
 * `wss://gateway-us-east1-b.discord.gg`). Reconnecting to it verbatim makes the
 * gateway fall back to a default/legacy API version — payload shapes drift from
 * v10 and a 4012 (invalid API version) close is fatal, permanently stopping
 * reconnection. Always re-attach the same version/encoding the main GATEWAY_URL
 * carries. Idempotent: if the URL already has the params it returns unchanged.
 */
export function normalizeGatewayUrl(url: string, version = "10", encoding = "json"): string {
  const u = new URL(url);
  u.searchParams.set("v", version);
  u.searchParams.set("encoding", encoding);
  return u.toString();
}

export interface GatewayBackoffOpts {
  /** First-attempt delay floor. */
  baseMs?: number;
  /** Hard cap so a long outage settles at a steady poll, not a tight loop. */
  capMs?: number;
  /** Random source in [0, 1) for jitter. Defaults to Math.random. */
  rng?: () => number;
}

const GATEWAY_BACKOFF_BASE_MS = 1_000;
const GATEWAY_BACKOFF_CAP_MS = 300_000; // 5 min

/**
 * Exponential-with-jitter backoff for gateway reconnect attempts.
 *
 * Discord allows ~1000 IDENTIFYs/day and invalidates the bot token if that
 * budget is abused. A degraded state where connections establish, IDENTIFY,
 * then drop on a fixed 3-7s cycle is >12k identifies/day — a transient outage
 * becomes a permanent one (token reset). `attempt` is the count of consecutive
 * failed connections (0 for the first retry); delay grows base·2^attempt,
 * capped, with up to +50% jitter so fleets don't retry in lockstep. At the cap
 * (5 min) a 24h outage costs ~290 identifies — comfortably under budget.
 */
export function gatewayBackoffMs(attempt: number, opts: GatewayBackoffOpts = {}): number {
  const base = opts.baseMs ?? GATEWAY_BACKOFF_BASE_MS;
  const cap = opts.capMs ?? GATEWAY_BACKOFF_CAP_MS;
  const rng = opts.rng ?? Math.random;
  const exp = Math.min(cap, base * 2 ** Math.max(0, attempt));
  return Math.floor(exp * (1 + rng() * 0.5));
}
