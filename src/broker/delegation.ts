/**
 * Delegation token — Phase 0 shadow (2026/12/19, Benjamin approved).
 *
 * Broker-issued Ed25519 token proving "act claims Benjamin approved this
 * exact scoped action for this exact lane", verified in broker code at the
 * producer-inbound入口. Phase 0 is SHADOW ONLY: a verified token stamps
 * meta.approvalVerified and writes audit rows; lane rules are unchanged and
 * gates behave exactly as before. Enforcement is a later phase decision.
 *
 * Token: base64url(claims_json) + "." + base64url(ed25519_signature).
 * Claims: sub=benjamin, act=muse-dazai (only act in phase 0), aud=sessionKey,
 * scope=<deploy|restart|write-test>:<target>, iat/exp (10m default, deploy
 * cap 30m), jti + nonce single-use (nonce burned on first verify).
 * Private key: per-broker, socket dir, 0600, never in repo/log/chat.
 */
import { generateKeyPairSync, randomBytes, randomUUID, sign, verify, createPrivateKey, createPublicKey, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

export const DELEGATION_SUB = "benjamin";
export const DELEGATION_ACTS: ReadonlySet<string> = new Set(["muse-dazai"]);
export const DELEGATION_SCOPE_PREFIXES = ["deploy:", "restart:", "write-test:"] as const;
export const DELEGATION_TTL_DEFAULT_SEC = 600;
export const DELEGATION_TTL_DEPLOY_MAX_SEC = 1800;

export interface DelegationClaims {
  jti: string; sub: string; act: string; aud: string; scope: string;
  iat: number; exp: number; nonce: string;
}
export interface DelegationKeys { privateKey: KeyObject; publicKey: KeyObject; }

export function delegationKeyFiles(dir: string): { priv: string; pub: string } {
  return { priv: join(dir, "delegation-signing-key.pem"), pub: join(dir, "delegation-signing-key.pub.pem") };
}
export function actTokenFile(dir: string, act: string): string {
  return join(dir, `delegation-act-${act}.token`);
}

/** Load per-broker keypair from the socket dir, generating on first boot. */
export function loadOrCreateDelegationKeys(dir: string): DelegationKeys {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { priv, pub } = delegationKeyFiles(dir);
  if (existsSync(priv) && existsSync(pub)) {
    return { privateKey: createPrivateKey(readFileSync(priv, "utf8")), publicKey: createPublicKey(readFileSync(pub, "utf8")) };
  }
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  writeFileSync(priv, privateKey.export({ type: "pkcs8", format: "pem" }) as string, { mode: 0o600 });
  writeFileSync(pub, publicKey.export({ type: "spki", format: "pem" }) as string, { mode: 0o644 });
  return { privateKey, publicKey };
}

/** Per-act issuance credential, persistent across boots, 0600 in socket dir. */
export function loadOrCreateActToken(dir: string, act: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const f = actTokenFile(dir, act);
  if (existsSync(f)) return readFileSync(f, "utf8").trim();
  const tok = randomBytes(32).toString("hex");
  writeFileSync(f, tok + "\n", { mode: 0o600 });
  return tok;
}

export function validateScope(scope: string): string | null {
  if (!DELEGATION_SCOPE_PREFIXES.some((p) => scope.startsWith(p))) return `scope must start with ${DELEGATION_SCOPE_PREFIXES.join("/")}`;
  const target = scope.slice(scope.indexOf(":") + 1);
  if (!target || /\s/.test(scope) || scope.length > 200) return "scope target missing/invalid";
  return null;
}
export function ttlCapSec(scope: string): number {
  return scope.startsWith("deploy:") ? DELEGATION_TTL_DEPLOY_MAX_SEC : DELEGATION_TTL_DEFAULT_SEC;
}

const b64u = (b: Buffer): string => b.toString("base64url");

export function issueDelegationToken(
  keys: DelegationKeys,
  req: { act: string; aud: string; scope: string; ttlSec?: number },
  nowSec = Math.floor(Date.now() / 1000),
): { token: string; claims: DelegationClaims } {
  if (!DELEGATION_ACTS.has(req.act)) throw new Error(`act not allowed: ${req.act}`);
  if (!req.aud) throw new Error("aud required");
  const scopeErr = validateScope(req.scope);
  if (scopeErr) throw new Error(scopeErr);
  const ttl = Math.min(req.ttlSec ?? DELEGATION_TTL_DEFAULT_SEC, ttlCapSec(req.scope));
  if (ttl <= 0) throw new Error("ttl must be positive");
  const claims: DelegationClaims = {
    jti: randomUUID(), sub: DELEGATION_SUB, act: req.act, aud: req.aud,
    scope: req.scope, iat: nowSec, exp: nowSec + ttl, nonce: randomBytes(16).toString("hex"),
  };
  const payload = b64u(Buffer.from(JSON.stringify(claims), "utf8"));
  const sig = sign(null, Buffer.from(payload, "utf8"), keys.privateKey);
  return { token: `${payload}.${b64u(sig)}`, claims };
}

export type VerifyResult = { ok: true; claims: DelegationClaims } | { ok: false; error: string; claims?: DelegationClaims };

export function verifyDelegationToken(
  publicKey: KeyObject, token: string,
  expect: { aud: string; scope?: string },
  nowSec = Math.floor(Date.now() / 1000),
): VerifyResult {
  const parts = token.split(".");
  if (parts.length !== 2) return { ok: false, error: "malformed token" };
  let claims: DelegationClaims;
  try { claims = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); }
  catch { return { ok: false, error: "malformed claims" }; }
  const sigOk = verify(null, Buffer.from(parts[0], "utf8"), publicKey, Buffer.from(parts[1], "base64url"));
  if (!sigOk) return { ok: false, error: "bad signature", claims };
  if (claims.sub !== DELEGATION_SUB) return { ok: false, error: "bad sub", claims };
  if (!DELEGATION_ACTS.has(claims.act)) return { ok: false, error: "bad act", claims };
  if (claims.aud !== expect.aud) return { ok: false, error: "aud mismatch", claims };
  if (expect.scope !== undefined && claims.scope !== expect.scope) return { ok: false, error: "scope mismatch", claims };
  const scopeErr = validateScope(claims.scope);
  if (scopeErr) return { ok: false, error: scopeErr, claims };
  if (nowSec >= claims.exp) return { ok: false, error: "expired", claims };
  if (claims.exp - claims.iat > ttlCapSec(claims.scope)) return { ok: false, error: "ttl exceeds cap", claims };
  return { ok: true, claims };
}

// ---- audit + nonce store (inbox.db, lazy tables) ----
export function ensureDelegationTables(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS delegation_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT, jti TEXT, sub TEXT, act TEXT, aud TEXT,
    scope TEXT, event TEXT NOT NULL, reason TEXT, ts INTEGER NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS delegation_nonces (
    nonce TEXT PRIMARY KEY, jti TEXT NOT NULL, used_at INTEGER NOT NULL)`);
}
export function auditDelegation(db: Database, claims: Partial<DelegationClaims> | null, event: string, reason?: string): void {
  ensureDelegationTables(db);
  db.run(`INSERT INTO delegation_audit (jti,sub,act,aud,scope,event,reason,ts) VALUES (?,?,?,?,?,?,?,?)`,
    [claims?.jti ?? null, claims?.sub ?? null, claims?.act ?? null, claims?.aud ?? null, claims?.scope ?? null, event, reason ?? null, Date.now()]);
}
/** Burn nonce atomically; false = replay. */
export function consumeNonce(db: Database, claims: DelegationClaims): boolean {
  ensureDelegationTables(db);
  try {
    db.run(`INSERT INTO delegation_nonces (nonce,jti,used_at) VALUES (?,?,?)`, [claims.nonce, claims.jti, Date.now()]);
    return true;
  } catch { return false; }
}
