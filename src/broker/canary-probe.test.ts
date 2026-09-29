import { test, expect } from "bun:test";
import { makeCanaryProbe } from "./canary-probe";

const laneApi = { baseUrl: "http://proxy.test/", keychainService: "svc-test" };

function fakeFetch(respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  return { fn, calls };
}

test("canary: 2xx → ok, one fixed benign body on the lane's own transport + token", async () => {
  const f = fakeFetch(() => new Response("{}", { status: 200 }));
  const probe = makeCanaryProbe({ laneApi, readSecret: () => "tok-123", fetchFn: f.fn });
  expect(await probe("claude-opus-5")).toBe("ok");
  expect(f.calls.length).toBe(1);
  expect(f.calls[0].url).toBe("http://proxy.test/v1/messages");
  const h = f.calls[0].init.headers as Record<string, string>;
  expect(h["x-api-key"]).toBe("tok-123");
  expect(h.authorization).toBe("Bearer tok-123");
  const body = JSON.parse(String(f.calls[0].init.body));
  expect(body.model).toBe("claude-opus-5");
  expect(body.messages).toEqual([{ role: "user", content: "reply OK" }]);
});

test("canary: 429 and 5xx → fail (upstream will not answer)", async () => {
  for (const status of [429, 500, 503, 529]) {
    const f = fakeFetch(() => new Response("", { status }));
    const probe = makeCanaryProbe({ laneApi, readSecret: () => "t", fetchFn: f.fn });
    expect(await probe("m")).toBe("fail");
  }
});

test("canary: other 4xx → unavailable (the probe cannot judge — no hop on it)", async () => {
  for (const status of [400, 401, 403, 404]) {
    const f = fakeFetch(() => new Response("", { status }));
    const probe = makeCanaryProbe({ laneApi, readSecret: () => "t", fetchFn: f.fn });
    expect(await probe("m")).toBe("unavailable");
  }
});

test("canary: network error → fail; timeout aborts → fail", async () => {
  const boom = fakeFetch(() => {
    throw new Error("ECONNREFUSED");
  });
  expect(await makeCanaryProbe({ laneApi, readSecret: () => "t", fetchFn: boom.fn })("m")).toBe("fail");

  const hang = (async (_url: string, init: RequestInit) =>
    new Promise<Response>((_res, rej) => {
      init.signal?.addEventListener("abort", () => rej(new Error("aborted")));
    })) as unknown as typeof fetch;
  expect(await makeCanaryProbe({ laneApi, readSecret: () => "t", fetchFn: hang, timeoutMs: 20 })("m")).toBe(
    "fail"
  );
});

test("canary: no model or no token → unavailable, and no request is made", async () => {
  const f = fakeFetch(() => new Response("{}", { status: 200 }));
  expect(await makeCanaryProbe({ laneApi, readSecret: () => "t", fetchFn: f.fn })(undefined)).toBe(
    "unavailable"
  );
  expect(await makeCanaryProbe({ laneApi, readSecret: () => "t", fetchFn: f.fn })("")).toBe("unavailable");
  expect(await makeCanaryProbe({ laneApi, readSecret: () => null, fetchFn: f.fn })("m")).toBe("unavailable");
  expect(f.calls.length).toBe(0);
});

test("canary: token is read fresh per probe (rotation needs no restart)", async () => {
  const f = fakeFetch(() => new Response("{}", { status: 200 }));
  let n = 0;
  const probe = makeCanaryProbe({ laneApi, readSecret: () => `tok-${++n}`, fetchFn: f.fn });
  await probe("m");
  await probe("m");
  expect((f.calls[1].init.headers as Record<string, string>)["x-api-key"]).toBe("tok-2");
});
