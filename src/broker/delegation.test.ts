import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditDelegation,
  consumeNonce,
  issueDelegationToken,
  loadOrCreateActToken,
  loadOrCreateDelegationKeys,
  verifyDelegationToken,
} from "./delegation";

const dir = mkdtempSync(join(tmpdir(), "delegation-test-"));
const keys = loadOrCreateDelegationKeys(dir);
const NOW = 1797500000;
const req = { act: "muse-dazai", aud: "workspace:abc", scope: "deploy:d9c58ab" };

describe("delegation token phase0 shadow", () => {
  test("issue + verify ok, claims bound", () => {
    const { token, claims } = issueDelegationToken(keys, req, NOW);
    const r = verifyDelegationToken(
      keys.publicKey,
      token,
      { aud: "workspace:abc", scope: "deploy:d9c58ab" },
      NOW + 60
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.claims.jti).toBe(claims.jti);
      expect(r.claims.sub).toBe("benjamin");
    }
  });
  test("expired rejected", () => {
    const { token } = issueDelegationToken(keys, req, NOW);
    expect(verifyDelegationToken(keys.publicKey, token, { aud: req.aud }, NOW + 601).ok).toBe(false);
  });
  test("deploy ttl cap 1800, other cap 600", () => {
    const d = issueDelegationToken(keys, { ...req, ttlSec: 99999 }, NOW);
    expect(d.claims.exp - d.claims.iat).toBe(1800);
    const w = issueDelegationToken(
      keys,
      { act: "muse-dazai", aud: "workspace:abc", scope: "write-test:general", ttlSec: 99999 },
      NOW
    );
    expect(w.claims.exp - w.claims.iat).toBe(600);
  });
  test("aud mismatch rejected", () => {
    const { token } = issueDelegationToken(keys, req, NOW);
    const r = verifyDelegationToken(keys.publicKey, token, { aud: "workspace:other" }, NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("aud");
  });
  test("scope mismatch rejected", () => {
    const { token } = issueDelegationToken(keys, req, NOW);
    const r = verifyDelegationToken(keys.publicKey, token, { aud: req.aud, scope: "deploy:deadbee" }, NOW);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("scope");
  });
  test("tampered payload rejected", () => {
    const { token } = issueDelegationToken(keys, req, NOW);
    const [p, s] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(p, "base64url").toString()), scope: "deploy:evil" })
    ).toString("base64url");
    expect(verifyDelegationToken(keys.publicKey, `${forged}.${s}`, { aud: req.aud }, NOW).ok).toBe(false);
  });
  test("unknown act / bad scope cannot issue", () => {
    expect(() => issueDelegationToken(keys, { ...req, act: "muse-saizai" }, NOW)).toThrow();
    expect(() => issueDelegationToken(keys, { ...req, scope: "send:email" }, NOW)).toThrow();
  });
  test("nonce single-use replay rejected at store", () => {
    const db = new Database(":memory:");
    const { claims } = issueDelegationToken(keys, req, NOW);
    expect(consumeNonce(db, claims)).toBe(true);
    expect(consumeNonce(db, claims)).toBe(false);
    auditDelegation(db, claims, "issued");
    const row = db.query("SELECT event, scope FROM delegation_audit").get() as {
      event: string;
      scope: string;
    };
    expect(row.event).toBe("issued");
    expect(row.scope).toBe("deploy:d9c58ab");
  });
  test("keys + act token persist, act token stable", () => {
    const again = loadOrCreateDelegationKeys(dir);
    const { token } = issueDelegationToken(keys, req, NOW);
    expect(verifyDelegationToken(again.publicKey, token, { aud: req.aud }, NOW).ok).toBe(true);
    expect(loadOrCreateActToken(dir, "muse-dazai")).toBe(loadOrCreateActToken(dir, "muse-dazai"));
  });
});
