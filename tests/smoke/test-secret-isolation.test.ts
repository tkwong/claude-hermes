import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

test("test subprocesses remove inherited lane credentials before loading fixtures", () => {
  const dir = mkdtempSync(join(tmpdir(), "hermes-test-secret-env-"));
  const fixture = join(dir, "fixture.test.ts");
  const report = join(dir, "present.json");
  try {
    writeFileSync(
      fixture,
      `import {expect,test} from 'bun:test';\nimport {writeFileSync} from 'node:fs';\nconst present=['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','HERMES_TOKEN'].map(name=>Object.hasOwn(process.env,name));\nwriteFileSync(${JSON.stringify(report)},JSON.stringify(present));\ntest('clean inherited env',()=>expect(present).toEqual([false,false,false,false]));\n`
    );
    const result = Bun.spawnSync([process.execPath, "test", fixture], {
      cwd: resolve(import.meta.dir, "../.."),
      env: {
        ...process.env,
        ANTHROPIC_API_KEY: "fake-inherited-key",
        ANTHROPIC_AUTH_TOKEN: "fake-inherited-auth",
        ANTHROPIC_BASE_URL: "https://proxy.test",
        HERMES_TOKEN: "fake-inherited-broker",
      },
    });
    expect(JSON.parse(readFileSync(report, "utf8"))).toEqual([false, false, false, false]);
    expect(result.exitCode).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
