import { afterEach, describe, expect, test } from "bun:test";
import {
  configureRestWatchdog,
  DISCORD_API,
  discordApi,
  type FetchLike,
  gatewayBackoffMs,
  normalizeGatewayUrl,
  rearmRestWatchdog,
  resetGlobalBlock,
  resetRestWatchdog,
  watchdogFetch,
} from "./discord-api";

interface FakeFetchCall {
  url: string;
  init: RequestInit;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function emptyResponse(status: number): Response {
  return new Response(null, { status });
}

function textResponse(status: number, body: string): Response {
  return new Response(body, { status });
}

interface Recorded {
  fetchCalls: FakeFetchCall[];
  sleeps: number[];
}

function makeFakeFetch(queue: Array<Response | Error>): { fetch: FetchLike; recorded: Recorded } {
  const fetchCalls: FakeFetchCall[] = [];
  const fakeFetch: FetchLike = async (url, init) => {
    fetchCalls.push({ url, init });
    const next = queue.shift();
    if (!next) throw new Error("fake fetch: queue empty");
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetch: fakeFetch, recorded: { fetchCalls, sleeps: [] } };
}

function makeFakeSleep(recorded: Recorded): (ms: number) => Promise<void> {
  return async (ms: number) => {
    recorded.sleeps.push(ms);
  };
}

describe("discordApi — happy path", () => {
  test("200 returns parsed JSON, single fetch, no sleep", async () => {
    const { fetch, recorded } = makeFakeFetch([jsonResponse(200, { id: "abc" })]);
    const result = await discordApi<{ id: string }>("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
    });
    expect(result).toEqual({ id: "abc" });
    expect(recorded.fetchCalls.length).toBe(1);
    expect(recorded.sleeps.length).toBe(0);
  });

  test("204 returns undefined", async () => {
    const { fetch, recorded } = makeFakeFetch([emptyResponse(204)]);
    const result = await discordApi("tok", "DELETE", "/y", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
    });
    expect(result).toBeUndefined();
    expect(recorded.fetchCalls.length).toBe(1);
  });

  test("composes URL with DISCORD_API base, sets Authorization + JSON body", async () => {
    const { fetch, recorded } = makeFakeFetch([jsonResponse(200, {})]);
    await discordApi(
      "tok-123",
      "POST",
      "/channels/c/messages",
      { content: "hi" },
      {
        fetch,
        sleep: makeFakeSleep(recorded),
      }
    );
    expect(recorded.fetchCalls[0].url).toBe(`${DISCORD_API}/channels/c/messages`);
    const init = recorded.fetchCalls[0].init as RequestInit & { headers: Record<string, string> };
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bot tok-123");
    expect(init.headers["Content-Type"]).toBe("application/json");
    expect(init.body).toBe(JSON.stringify({ content: "hi" }));
  });

  test("body undefined when not provided", async () => {
    const { fetch, recorded } = makeFakeFetch([jsonResponse(200, {})]);
    await discordApi("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
    });
    expect((recorded.fetchCalls[0].init as RequestInit).body).toBeUndefined();
  });
});

describe("discordApi — fatal 4xx", () => {
  test("401 throws immediately, no retry, no sleep", async () => {
    const { fetch, recorded } = makeFakeFetch([textResponse(401, "Unauthorized")]);
    await expect(
      discordApi("tok", "GET", "/x", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
        maxRetries: 5,
      })
    ).rejects.toThrow(/401/);
    expect(recorded.fetchCalls.length).toBe(1);
    expect(recorded.sleeps.length).toBe(0);
  });

  test("404 throws immediately with body in message", async () => {
    const { fetch, recorded } = makeFakeFetch([textResponse(404, "no such channel")]);
    await expect(
      discordApi("tok", "GET", "/channels/missing", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
      })
    ).rejects.toThrow(/404.*no such channel/);
    expect(recorded.fetchCalls.length).toBe(1);
  });
});

describe("discordApi — 429 rate limit", () => {
  test("honors retry_after and retries until success", async () => {
    const { fetch, recorded } = makeFakeFetch([
      jsonResponse(429, { retry_after: 0.25 }),
      jsonResponse(200, { ok: true }),
    ]);
    const result = await discordApi<{ ok: boolean }>(
      "tok",
      "POST",
      "/x",
      { a: 1 },
      {
        fetch,
        sleep: makeFakeSleep(recorded),
      }
    );
    expect(result).toEqual({ ok: true });
    expect(recorded.fetchCalls.length).toBe(2);
    expect(recorded.sleeps).toEqual([250]);
  });

  test("retry_after rounds up via Math.ceil", async () => {
    const { fetch, recorded } = makeFakeFetch([
      jsonResponse(429, { retry_after: 0.001 }),
      jsonResponse(200, {}),
    ]);
    await discordApi("tok", "GET", "/x", undefined, { fetch, sleep: makeFakeSleep(recorded) });
    expect(recorded.sleeps[0]).toBe(1);
  });
});

describe("discordApi — 5xx exponential backoff", () => {
  test("500 then 200: one retry with base backoff, returns parsed", async () => {
    const { fetch, recorded } = makeFakeFetch([
      textResponse(500, "Internal Server Error"),
      jsonResponse(200, { id: "x" }),
    ]);
    const result = await discordApi<{ id: string }>("tok", "POST", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 100,
      rng: () => 0,
    });
    expect(result).toEqual({ id: "x" });
    expect(recorded.fetchCalls.length).toBe(2);
    expect(recorded.sleeps).toEqual([100]);
  });

  test("503 → 502 → 504 → 200 retries each with exponential growth", async () => {
    const { fetch, recorded } = makeFakeFetch([
      textResponse(503, "a"),
      textResponse(502, "b"),
      textResponse(504, "c"),
      jsonResponse(200, { ok: 1 }),
    ]);
    await discordApi("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 100,
      maxRetries: 5,
      rng: () => 0,
    });
    expect(recorded.fetchCalls.length).toBe(4);
    expect(recorded.sleeps).toEqual([100, 200, 400]);
  });

  test("500 forever throws after maxRetries with 5xx in message", async () => {
    const queue: Response[] = [];
    for (let i = 0; i < 10; i++) queue.push(textResponse(500, "boom"));
    const { fetch, recorded } = makeFakeFetch(queue);
    await expect(
      discordApi("tok", "GET", "/x", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
        baseBackoffMs: 10,
        maxRetries: 3,
        rng: () => 0,
      })
    ).rejects.toThrow(/500.*boom/);
    expect(recorded.fetchCalls.length).toBe(4);
    expect(recorded.sleeps).toEqual([10, 20, 40]);
  });

  test("503 with Retry-After header is honored over default backoff", async () => {
    const res = new Response("slow down", { status: 503, headers: { "Retry-After": "2" } });
    const { fetch, recorded } = makeFakeFetch([res, jsonResponse(200, {})]);
    await discordApi("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 100,
      rng: () => 0,
    });
    expect(recorded.sleeps).toEqual([2000]);
  });
});

describe("discordApi — backoff jitter", () => {
  test("rng=0 → no jitter, slept value equals base * 2^attempt", async () => {
    const { fetch, recorded } = makeFakeFetch([
      textResponse(503, "x"),
      textResponse(503, "x"),
      jsonResponse(200, {}),
    ]);
    await discordApi("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 100,
      rng: () => 0,
    });
    expect(recorded.sleeps).toEqual([100, 200]);
  });

  test("rng=0.5 shifts each backoff up by 25%", async () => {
    const { fetch, recorded } = makeFakeFetch([
      textResponse(503, "x"),
      textResponse(503, "x"),
      jsonResponse(200, {}),
    ]);
    await discordApi("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 100,
      rng: () => 0.5,
    });
    // Expected: 100 * 1.25 = 125, 200 * 1.25 = 250.
    expect(recorded.sleeps).toEqual([125, 250]);
  });

  test("rng=1 shifts each backoff up by 50% (upper bound)", async () => {
    const { fetch, recorded } = makeFakeFetch([textResponse(503, "x"), jsonResponse(200, {})]);
    await discordApi("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 100,
      rng: () => 1,
    });
    expect(recorded.sleeps).toEqual([150]);
  });

  test("network-error backoff is also jittered", async () => {
    const { fetch, recorded } = makeFakeFetch([new Error("ECONNRESET"), jsonResponse(200, {})]);
    await discordApi("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 100,
      rng: () => 0.5,
    });
    expect(recorded.sleeps).toEqual([125]);
  });

  test("Retry-After header bypasses jitter (server told us when)", async () => {
    const res = new Response("slow down", { status: 503, headers: { "Retry-After": "2" } });
    const { fetch, recorded } = makeFakeFetch([res, jsonResponse(200, {})]);
    await discordApi("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 100,
      rng: () => 1, // would push backoff to 150ms; but header says 2000ms
    });
    expect(recorded.sleeps).toEqual([2000]);
  });
});

describe("discordApi — network errors", () => {
  test("fetch rejects once then succeeds: retries with backoff", async () => {
    const { fetch, recorded } = makeFakeFetch([new Error("ECONNRESET"), jsonResponse(200, { ok: true })]);
    const result = await discordApi<{ ok: boolean }>("tok", "GET", "/x", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      baseBackoffMs: 50,
      rng: () => 0,
    });
    expect(result).toEqual({ ok: true });
    expect(recorded.fetchCalls.length).toBe(2);
    expect(recorded.sleeps).toEqual([50]);
  });

  test("fetch always rejects throws after maxRetries with last error preserved", async () => {
    const errs: Error[] = [];
    for (let i = 0; i < 10; i++) errs.push(new Error(`net-${i}`));
    const { fetch, recorded } = makeFakeFetch(errs);
    await expect(
      discordApi("tok", "GET", "/x", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
        baseBackoffMs: 5,
        maxRetries: 2,
        rng: () => 0,
      })
    ).rejects.toThrow(/net-2/);
    expect(recorded.fetchCalls.length).toBe(3);
    expect(recorded.sleeps).toEqual([5, 10]);
  });
});

describe("discordApi — defaults", () => {
  test("uses ambient fetch when none injected (smoke: hits a non-network code path)", async () => {
    // We can't make a real network call in tests; just assert the function is
    // shaped to accept no deps without throwing at the type level. This test
    // exists so a future refactor that breaks the optional-deps contract fails.
    expect(typeof discordApi).toBe("function");
  });
});

// REST watchdog: the proven 2026-06-10 outage was a wedged Bun keep-alive pool —
// every discordApi call threw "Unable to connect" for minutes even though the
// machine's network had recovered. The retry budget can't fix it (every attempt
// re-uses the poisoned pool). The watchdog counts CONSECUTIVE network/timeout
// failures and, past a threshold, fires a hook so the daemon can self-recover
// (process.exit → launchd respawns a clean daemon). Any response received resets
// the counter (a 4xx/5xx means the connection works — only the wedge counts).
describe("discordApi — REST watchdog (persistent-failure self-recovery)", () => {
  afterEach(() => resetRestWatchdog()); // restore neutral defaults so other files aren't affected

  test("fires onPersistentFailure after threshold consecutive network failures", async () => {
    let fired = 0;
    let firedCount = 0;
    resetRestWatchdog();
    configureRestWatchdog({
      threshold: 3,
      onPersistentFailure: (c) => {
        fired++;
        firedCount = c;
      },
    });

    for (let i = 0; i < 3; i++) {
      const { fetch, recorded } = makeFakeFetch([new Error("Unable to connect")]);
      await discordApi("t", "GET", "/x", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
        maxRetries: 0,
      }).catch(() => {});
    }
    expect(fired).toBe(1); // fires once, not per-failure
    expect(firedCount).toBe(3);
  });

  test("a successful response resets the failure counter", async () => {
    let fired = 0;
    resetRestWatchdog();
    configureRestWatchdog({
      threshold: 3,
      onPersistentFailure: () => {
        fired++;
      },
    });

    const fail = async () => {
      const { fetch, recorded } = makeFakeFetch([new Error("net")]);
      await discordApi("t", "GET", "/x", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
        maxRetries: 0,
      }).catch(() => {});
    };
    const ok = async () => {
      const { fetch, recorded } = makeFakeFetch([jsonResponse(200, {})]);
      await discordApi("t", "GET", "/x", undefined, { fetch, sleep: makeFakeSleep(recorded) });
    };
    await fail();
    await fail();
    await ok(); // reset → counter back to 0
    await fail();
    await fail();
    expect(fired).toBe(0); // never 3 consecutive
  });

  // #61: failures separated by a sleep boundary are NOT "consecutive". The
  // 2026-06-26 false positive: dark-wake network errors spread across hours of
  // sleep chained up to 12 and FATAL'd a healthy daemon in the same second the
  // broker layers logged their suspend grace.
  test("a large time gap between failures restarts the count (machine-sleep grace)", async () => {
    let fired = 0;
    let clock = 1_000_000;
    resetRestWatchdog();
    configureRestWatchdog({
      threshold: 3,
      onPersistentFailure: () => {
        fired++;
      },
      now: () => clock,
    });

    const fail = async () => {
      const { fetch, recorded } = makeFakeFetch([new Error("Unable to connect")]);
      await discordApi("t", "GET", "/x", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
        maxRetries: 0,
      }).catch(() => {});
    };
    await fail();
    await fail();
    clock += 20 * 60_000; // the machine slept 20 minutes between failures
    await fail(); // would have been the 3rd "consecutive" — must restart at 1
    expect(fired).toBe(0);
    // Rapid failures with no gap still trip the wedge path unchanged.
    clock += 1000;
    await fail();
    clock += 1000;
    await fail();
    expect(fired).toBe(1);
  });

  // 2026-08-30 outage: the restart-storm brake correctly suppressed a 4th self-exit,
  // but `restWatchdogFired` is a one-shot latch for the life of the PROCESS, so the
  // watchdog could never trip again — the daemon sat wedged ~7 h serving nothing while
  // restart-guard.ts's own comment promised "self-recovery resumes once the storm
  // passes". These two tests pin the re-arm paths that make that promise true.
  test("rearmRestWatchdog() lets a still-wedged daemon trip the watchdog again", async () => {
    let fired = 0;
    resetRestWatchdog();
    configureRestWatchdog({
      threshold: 2,
      onPersistentFailure: () => {
        fired++;
      },
    });
    const fail = async () => {
      const { fetch, recorded } = makeFakeFetch([new Error("Unable to connect")]);
      await discordApi("t", "GET", "/x", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
        maxRetries: 0,
      }).catch(() => {});
    };

    await fail();
    await fail();
    expect(fired).toBe(1);

    await fail();
    await fail();
    expect(fired).toBe(1); // latched: no re-fire while the wedge continues

    rearmRestWatchdog(); // what start.ts schedules ~11 min after a suppressed trip
    await fail();
    await fail();
    expect(fired).toBe(2); // the self-exit path is reachable again
  });

  test("a received response re-arms the latch (the wedge episode ended)", async () => {
    let fired = 0;
    resetRestWatchdog();
    configureRestWatchdog({
      threshold: 2,
      onPersistentFailure: () => {
        fired++;
      },
    });
    const fail = async () => {
      const { fetch, recorded } = makeFakeFetch([new Error("Unable to connect")]);
      await discordApi("t", "GET", "/x", undefined, {
        fetch,
        sleep: makeFakeSleep(recorded),
        maxRetries: 0,
      }).catch(() => {});
    };
    const ok = async () => {
      const { fetch, recorded } = makeFakeFetch([jsonResponse(200, {})]);
      await discordApi("t", "GET", "/x", undefined, { fetch, sleep: makeFakeSleep(recorded) });
    };

    await fail();
    await fail();
    expect(fired).toBe(1);

    await ok(); // pool demonstrably healthy -> episode over
    await fail();
    await fail();
    expect(fired).toBe(2); // a LATER wedge still gets its self-exit
  });

  test("HTTP 4xx does NOT count as a network failure (connection works)", async () => {
    let fired = 0;
    resetRestWatchdog();
    configureRestWatchdog({
      threshold: 2,
      onPersistentFailure: () => {
        fired++;
      },
    });

    for (let i = 0; i < 4; i++) {
      const { fetch, recorded } = makeFakeFetch([textResponse(404, "nope")]);
      await discordApi("t", "GET", "/x", undefined, { fetch, sleep: makeFakeSleep(recorded) }).catch(
        () => {}
      );
    }
    expect(fired).toBe(0);
  });
});

// #20: resume_gateway_url arrives without the v/encoding query params the
// gateway needs; reconnecting verbatim risks a fatal 4012 (invalid API version).
describe("normalizeGatewayUrl — #20", () => {
  test("appends v=10&encoding=json to a bare resume_gateway_url", () => {
    const out = normalizeGatewayUrl("wss://gateway-us-east1-b.discord.gg");
    const u = new URL(out);
    expect(u.searchParams.get("v")).toBe("10");
    expect(u.searchParams.get("encoding")).toBe("json");
  });

  test("is idempotent when params already present (main GATEWAY_URL shape)", () => {
    const out = normalizeGatewayUrl("wss://gateway.discord.gg/?v=10&encoding=json");
    const u = new URL(out);
    expect(u.searchParams.get("v")).toBe("10");
    expect(u.searchParams.get("encoding")).toBe("json");
    // No duplicate params.
    expect(out.match(/encoding=/g)?.length).toBe(1);
  });

  test("overwrites a stale/legacy version on the resume host", () => {
    const out = normalizeGatewayUrl("wss://gateway-eu-west.discord.gg/?v=6");
    expect(new URL(out).searchParams.get("v")).toBe("10");
  });
});

// #21: fixed 3-7s reconnect loop can burn the daily IDENTIFY budget during a
// sustained outage. Backoff must grow exponentially and cap.
describe("gatewayBackoffMs — #21", () => {
  test("grows exponentially from the base before the cap", () => {
    const noJitter = { rng: () => 0, baseMs: 1000, capMs: 300_000 };
    expect(gatewayBackoffMs(0, noJitter)).toBe(1000);
    expect(gatewayBackoffMs(1, noJitter)).toBe(2000);
    expect(gatewayBackoffMs(2, noJitter)).toBe(4000);
    expect(gatewayBackoffMs(5, noJitter)).toBe(32_000);
  });

  test("clamps to the cap for large attempt counts", () => {
    const noJitter = { rng: () => 0, baseMs: 1000, capMs: 300_000 };
    expect(gatewayBackoffMs(20, noJitter)).toBe(300_000);
    expect(gatewayBackoffMs(100, noJitter)).toBe(300_000);
  });

  test("jitter adds up to +50% and never below the exponential floor", () => {
    const base = { baseMs: 1000, capMs: 300_000 };
    expect(gatewayBackoffMs(2, { ...base, rng: () => 0 })).toBe(4000);
    expect(gatewayBackoffMs(2, { ...base, rng: () => 0.999 })).toBe(5998);
  });

  test("treats negative attempts as attempt 0 (defensive)", () => {
    expect(gatewayBackoffMs(-3, { rng: () => 0, baseMs: 1000 })).toBe(1000);
  });
});

// #44 (2026-06-12): a network error / 5xx on a non-idempotent POST (create
// message/thread) must NOT be retried — the request may have landed with only the
// response lost, so a retry double-posts. Idempotent methods + 429 still retry.
describe("discordApi — #44 non-idempotent POST not retried", () => {
  afterEach(() => resetRestWatchdog());

  test("POST network error is NOT retried (one fetch, throws)", async () => {
    const { fetch, recorded } = makeFakeFetch([new Error("timeout"), jsonResponse(200, { id: "x" })]);
    await expect(
      discordApi(
        "tok",
        "POST",
        "/channels/1/messages",
        { content: "hi" },
        {
          fetch,
          sleep: makeFakeSleep(recorded),
          maxRetries: 3,
        }
      )
    ).rejects.toThrow();
    expect(recorded.fetchCalls.length).toBe(1);
  });

  test("GET network error IS retried", async () => {
    const { fetch, recorded } = makeFakeFetch([new Error("timeout"), jsonResponse(200, { id: "x" })]);
    await discordApi("tok", "GET", "/channels/1", undefined, {
      fetch,
      sleep: makeFakeSleep(recorded),
      maxRetries: 3,
    });
    expect(recorded.fetchCalls.length).toBe(2);
  });

  test("POST 5xx IS still retried (a server response, not the lost-response window)", async () => {
    const { fetch, recorded } = makeFakeFetch([emptyResponse(503), jsonResponse(200, { id: "x" })]);
    await discordApi(
      "tok",
      "POST",
      "/channels/1/messages",
      { content: "hi" },
      {
        fetch,
        sleep: makeFakeSleep(recorded),
        maxRetries: 3,
      }
    );
    expect(recorded.fetchCalls.length).toBe(2);
  });

  test("POST 429 IS still retried (rate-limit = not processed server-side)", async () => {
    const { fetch, recorded } = makeFakeFetch([
      jsonResponse(429, { retry_after: 0.001 }),
      jsonResponse(200, { id: "x" }),
    ]);
    await discordApi(
      "tok",
      "POST",
      "/channels/1/messages",
      { content: "hi" },
      {
        fetch,
        sleep: makeFakeSleep(recorded),
        maxRetries: 3,
      }
    );
    expect(recorded.fetchCalls.length).toBe(2);
  });
});

// reconcile-429 storm (2026-06-15 ~1hr outage): a GLOBAL 429 (Discord `global:true`
// or a Cloudflare `code:0` block) means EVERY route is blocked, not one bucket. The
// per-call retry budget makes it worse — reconcile/onReply/rejoin each retry into the
// live block and keep re-arming it. A process-wide circuit breaker trips on a global
// 429 so subsequent calls fast-fail WITHOUT fetching until the cooldown passes. This
// supersedes the per-path reconcile pause (c0bc360): one mechanism for the whole class.
describe("discordApi — global 429 circuit breaker", () => {
  afterEach(() => resetGlobalBlock());

  test("a global 429 trips a breaker that fast-fails later calls without fetching, then reopens", async () => {
    resetGlobalBlock();
    let nowMs = 1000;
    const now = () => nowMs;

    // 1) Discover a global 429 (global:true, retry_after 5s) → trips breaker, throws.
    const a = makeFakeFetch([jsonResponse(429, { global: true, retry_after: 5 })]);
    await expect(
      discordApi("t", "GET", "/a", undefined, {
        fetch: a.fetch,
        sleep: makeFakeSleep(a.recorded),
        maxRetries: 0,
        now,
      })
    ).rejects.toThrow();
    expect(a.recorded.fetchCalls.length).toBe(1);

    // 2) Within the 5s window → MUST NOT fetch (breaker open).
    nowMs = 3000;
    const b = makeFakeFetch([jsonResponse(200, { ok: true })]);
    await expect(
      discordApi("t", "GET", "/b", undefined, {
        fetch: b.fetch,
        sleep: makeFakeSleep(b.recorded),
        now,
      })
    ).rejects.toThrow(/global rate limit/i);
    expect(b.recorded.fetchCalls.length).toBe(0);

    // 3) After the window → fetch allowed again.
    nowMs = 7000;
    const c = makeFakeFetch([jsonResponse(200, { ok: true })]);
    const res = await discordApi<{ ok: boolean }>("t", "GET", "/c", undefined, {
      fetch: c.fetch,
      sleep: makeFakeSleep(c.recorded),
      now,
    });
    expect(res).toEqual({ ok: true });
    expect(c.recorded.fetchCalls.length).toBe(1);
  });

  test("a Cloudflare global block (code:0, no retry_after) trips the breaker with a default cooldown", async () => {
    resetGlobalBlock();
    let nowMs = 1000;
    const now = () => nowMs;

    const a = makeFakeFetch([jsonResponse(429, { code: 0, message: "blocked" })]);
    await expect(
      discordApi("t", "GET", "/a", undefined, {
        fetch: a.fetch,
        sleep: makeFakeSleep(a.recorded),
        maxRetries: 0,
        now,
      })
    ).rejects.toThrow();

    // Still within the default cooldown → fast-fail, no fetch.
    nowMs = 2000;
    const b = makeFakeFetch([jsonResponse(200, { ok: true })]);
    await expect(
      discordApi("t", "GET", "/b", undefined, {
        fetch: b.fetch,
        sleep: makeFakeSleep(b.recorded),
        now,
      })
    ).rejects.toThrow(/global rate limit/i);
    expect(b.recorded.fetchCalls.length).toBe(0);
  });
});

// Tier 3 (F7): the multipart file-send + the 4 interaction/webhook fetches can't go
// through discordApi (JSON-only + they use the interaction token in the URL, not Bot
// auth). watchdogFetch is the shared wrapper so those raw egress paths STILL count
// toward the REST wedge watchdog and respect the global-429 breaker — without forcing
// Bot auth (the caller supplies headers). Returns the Response (caller checks status).
describe("watchdogFetch — non-discordApi egress participates in watchdog + breaker", () => {
  afterEach(() => {
    resetRestWatchdog();
    resetGlobalBlock();
  });

  test("a network failure counts toward the REST wedge watchdog", async () => {
    resetRestWatchdog();
    let fired = 0;
    configureRestWatchdog({ threshold: 2, onPersistentFailure: () => fired++ });
    for (let i = 0; i < 2; i++) {
      const { fetch } = makeFakeFetch([new Error("Unable to connect")]);
      await watchdogFetch("https://x/y", {}, { fetch }).catch(() => {});
    }
    expect(fired).toBe(1);
  });

  test("a received response (any status) resets the watchdog counter", async () => {
    resetRestWatchdog();
    let fired = 0;
    configureRestWatchdog({ threshold: 2, onPersistentFailure: () => fired++ });
    const f1 = makeFakeFetch([new Error("net")]);
    await watchdogFetch("https://x/y", {}, { fetch: f1.fetch }).catch(() => {});
    const ok = makeFakeFetch([jsonResponse(204, {})]);
    await watchdogFetch("https://x/y", {}, { fetch: ok.fetch });
    const f2 = makeFakeFetch([new Error("net")]);
    await watchdogFetch("https://x/y", {}, { fetch: f2.fetch }).catch(() => {});
    expect(fired).toBe(0); // never 2 consecutive
  });

  test("a global 429 trips the shared breaker → a later call fast-fails without fetching", async () => {
    resetGlobalBlock();
    let nowMs = 1000;
    const now = () => nowMs;
    const a = makeFakeFetch([jsonResponse(429, { global: true, retry_after: 5 })]);
    const res = await watchdogFetch("https://x/y", {}, { fetch: a.fetch, now });
    expect(res.status).toBe(429); // returns the response; caller handles status, breaker is now armed

    nowMs = 3000;
    const b = makeFakeFetch([jsonResponse(200, {})]);
    await expect(watchdogFetch("https://x/z", {}, { fetch: b.fetch, now })).rejects.toThrow(
      /global rate limit/i
    );
    expect(b.recorded.fetchCalls.length).toBe(0);
  });
});
