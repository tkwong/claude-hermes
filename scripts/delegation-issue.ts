#!/usr/bin/env bun
/**
 * Request a delegation token from the local broker (Phase 0 shadow).
 * Usage: bun scripts/delegation-issue.ts <aud-sessionKey> <scope> [ttlSec]
 * Reads per-act credential from the broker socket dir (0600). Intended to be
 * invoked via SSH forced-command gateway for act=muse-dazai; prints token once.
 */
import { connect } from "node:net";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { brokerSockPath } from "../src/broker/ipc";

const [aud, scope, ttl] = process.argv.slice(2);
if (!aud || !scope) {
  console.error("usage: delegation-issue.ts <aud> <scope> [ttlSec]");
  process.exit(2);
}
const sockPath = process.env.HERMES_BROKER_SOCK ?? brokerSockPath();
const actToken = readFileSync(join(dirname(sockPath), "delegation-act-muse-dazai.token"), "utf8").trim();
const body = Buffer.from(
  JSON.stringify({
    type: "approval_request",
    act: "muse-dazai",
    actToken,
    aud,
    scope,
    ttlSec: ttl ? Number(ttl) : undefined,
  }),
  "utf8"
);
const header = Buffer.alloc(4);
header.writeUInt32BE(body.length, 0);
const sock = connect(sockPath);
let buf = Buffer.alloc(0);
sock.on("connect", () => sock.write(Buffer.concat([header, body])));
sock.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk as Buffer]);
  if (buf.length < 4) return;
  const len = buf.readUInt32BE(0);
  if (buf.length < 4 + len) return;
  const msg = JSON.parse(buf.subarray(4, 4 + len).toString("utf8"));
  console.log(JSON.stringify(msg));
  sock.end();
  process.exit(msg.ok ? 0 : 1);
});
sock.on("error", (e) => {
  console.error(String(e));
  process.exit(1);
});
setTimeout(() => {
  console.error("timeout");
  process.exit(1);
}, 10000);
