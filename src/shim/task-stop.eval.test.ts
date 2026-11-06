import { expect, test } from "bun:test";
import { decideTaskStop } from "./task-stop-policy";
import { taskStopFixtures } from "./task-stop.fixtures";
test("evaluation runner defaults to offline routing with no model request", () => {
  const run = Bun.spawnSync([process.execPath, "scripts/eval-task-stop.ts"], {
    cwd: new URL("../..", import.meta.url).pathname,
    env: { ...process.env, ANTHROPIC_BASE_URL: "http://127.0.0.1:1" },
  });
  expect(run.exitCode).toBe(0);
  const result = JSON.parse(run.stdout.toString());
  expect(result.mode).toBe("offline-routing-only");
  expect(result.cases).toBe(30);
  expect(result.matched).toBe(30);
});

for (const f of taskStopFixtures) {
  test(`task-stop fixture: ${f.name}`, () => {
    const decision = decideTaskStop({
      context: f.context,
      judgment: f.judgment,
      judgeFailed: f.judgeFailed === true,
      generationChanged: f.generationChanged === true,
      enabled: true,
    });
    expect(decision.taskStatus).toBe(f.expected);
    if (f.expected === "active") expect(decision.action).toBe("continue");
    if (f.expected === "blocked") expect(decision.appendUnfinishedNotice).toBe(true);
  });
}
