import { readFileSync, statSync } from "node:fs";
import { judgeTaskStop, type VerifierProfile } from "../src/shim/completion-verifier";
import { decideTaskStop } from "../src/shim/task-stop-policy";
import { taskStopFixtures } from "../src/shim/task-stop.fixtures";

const live = process.argv.includes("--live");
let profile: VerifierProfile | undefined;
let env = process.env;
if (live) {
  const at = process.argv.indexOf("--profile");
  const path = at >= 0 ? process.argv[at + 1] : undefined;
  if (!path || (statSync(path).mode & 0o777) !== 0o600)
    throw new Error("Live evaluation requires approved use of a private --profile");
  const config = JSON.parse(readFileSync(path, "utf8"));
  if (config.version !== 2 || !config.judge || !/^https:\/\//.test(config.judge.baseUrl))
    throw new Error("Expected a version 2 task judge profile");
  profile = {
    version: 1,
    enabled: true,
    mode: "shadow",
    sessionKey: "offline-eval",
    chatId: "offline-eval",
    stateRoot: "",
    ...config.judge,
    timeoutMs: 8000,
  };
  env = process.env;
}
const results = [];
for (const f of taskStopFixtures.slice(0, 30)) {
  let verdict = f.judgment;
  let judgeFailed = f.judgeFailed === true;
  let judgeError = false;
  if (live && !f.judgeFailed && !f.generationChanged) {
    try {
      verdict = await judgeTaskStop({ context: f.context }, profile!, env);
    } catch {
      judgeFailed = true;
      judgeError = true;
    }
  }
  const result = decideTaskStop({
    context: f.context,
    judgment: verdict,
    judgeFailed,
    generationChanged: f.generationChanged === true,
    enabled: true,
  });
  results.push({
    name: f.name,
    expected: f.expected,
    actual: result.taskStatus,
    match: result.taskStatus === f.expected,
    judgeError,
  });
}
console.log(
  JSON.stringify(
    {
      mode: live ? "live-synthetic-evaluation" : "offline-routing-only",
      cases: results.length,
      matched: results.filter((r) => r.match).length,
      results,
    },
    null,
    2
  )
);
