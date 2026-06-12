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
  /**
   * Whether re-sending this request is safe after a NETWORK error (fetch throw /
   * timeout). Defaults to `method !== "POST"`: a POST that creates a message or
   * thread may have LANDED with only the response lost (the AbortSignal.timeout
   * firing mid-flight is the realistic case on a flaky link), so retrying would
   * double-post (#44). GET/PUT/DELETE/PATCH are idempotent and retried. 429 (rate-
   * limit) and 5xx are server RESPONSES and still retried for all methods. A
   * genuinely-dropped POST is recovered at a higher layer (the broker's
   * at-least-once inbox replay). Pass `true` to force-retry an idempotent POST.
   */
  idempotent?: boolean;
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
let restNetFailures = 0;
let restWatchdogThreshold = DEFAULT_PERSISTENT_FAILURE_THRESHOLD;
let restWatchdogHook: ((consecutive: number) => void) | null = null;
let restWatchdogFired = false;

/** Register the self-recovery hook + (optional) threshold. Called once at boot. */
export function configureRestWatchdog(opts: {
  threshold?: number;
  onPersistentFailure?: ((consecutive: number) => void) | null;
}): void {
  if (opts.threshold !== undefined) restWatchdogThreshold = opts.threshold;
  if (opts.onPersistentFailure !== undefined) restWatchdogHook = opts.onPersistentFailure;
}

/** Reset the watchdog to neutral (counter 0, default threshold, no hook). For tests. */
export function resetRestWatchdog(): void {
  restNetFailures = 0;
  restWatchdogThreshold = DEFAULT_PERSISTENT_FAILURE_THRESHOLD;
  restWatchdogHook = null;
  restWatchdogFired = false;
}

function reportRestSuccess(): void {
  restNetFailures = 0;
}

function reportRestNetworkFailure(): void {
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
  // Non-idempotent (POST create) requests must not be re-sent on a NETWORK error
  // — the request may have landed and only the response was lost (#44).
  const idempotent = deps.idempotent ?? method.toUpperCase() !== "POST";

  const backoffWithJitter = (att: number): number => {
    const raw = baseBackoff * 2 ** att;
    return Math.floor(raw * (1 + rng() * 0.5));
  };

  let attempt = 0;

  while (true) {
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
      const data = (await res.json().catch(() => ({ retry_after: 1 }))) as { retry_after?: number };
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
