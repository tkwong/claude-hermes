import { readKeychainSecret } from "../keychain";

export type CanaryVerdict = "ok" | "fail" | "unavailable";

/**
 * Production canary for the unknown-error recovery ladder (2026-09-28): ONE
 * fixed, benign request ("reply OK") to the lane's own transport (laneApi /
 * cliproxy), with the lane's own keychain token. It answers the one question no
 * error text can — is it the owed row, or is it upstream?
 *
 *   2xx                          → "ok"          upstream answers this model
 *   429 / 5xx / timeout / network → "fail"        upstream will not answer it
 *   any other 4xx, no token, no model → "unavailable"  the probe cannot judge
 *
 * The owed message never goes into it, and the token is never logged or
 * returned. A lane with no explicit model (launchModel "") cannot be probed —
 * the default model is chosen inside Claude Code, not here — so it reads as
 * "unavailable" and the ladder holds instead of guessing.
 */
export function makeCanaryProbe(o: {
  laneApi: { baseUrl: string; keychainService: string };
  readSecret?: (service: string) => string | null;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
}): (model: string | undefined) => Promise<CanaryVerdict> {
  const readSecret = o.readSecret ?? readKeychainSecret;
  const fetchFn = o.fetchFn ?? fetch;
  const timeoutMs = o.timeoutMs ?? 20_000;
  const url = `${o.laneApi.baseUrl.replace(/\/+$/, "")}/v1/messages`;
  return async (model) => {
    if (!model) return "unavailable";
    // Read fresh per probe, like the spawn path, so a rotation needs no restart.
    const token = readSecret(o.laneApi.keychainService);
    if (!token) return "unavailable";
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetchFn(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "anthropic-version": "2023-06-01",
          "x-api-key": token,
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ model, max_tokens: 16, messages: [{ role: "user", content: "reply OK" }] }),
        signal: ac.signal,
      });
      try {
        await res.body?.cancel();
      } catch {
        /* the status is all the verdict needs */
      }
      if (res.status >= 200 && res.status < 300) return "ok";
      if (res.status === 429 || res.status >= 500) return "fail";
      return "unavailable";
    } catch {
      // Aborted (timeout) or the transport itself is down — upstream did not answer.
      return "fail";
    } finally {
      clearTimeout(timer);
    }
  };
}
