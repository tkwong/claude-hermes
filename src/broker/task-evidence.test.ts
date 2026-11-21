import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectTaskEvidence } from "./task-evidence";
import type { TaskRecord } from "../shim/task-stop-policy";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function fixture(pass = true, seq = 7) {
  const dir = mkdtempSync(join(tmpdir(), "task-evidence-"));
  dirs.push(dir);
  writeFileSync(join(dir, "target.ts"), "export const ok=true;");
  writeFileSync(join(dir, "target.test.ts"), "test fixture");
  const task: TaskRecord = {
    id: "t",
    sessionKey: "s",
    chatId: "chat",
    cwd: dir,
    ownerId: "o",
    rootSeq: 7,
    rootMessageId: "1500000000000000001",
    goal: "test",
    scopeText: "local",
    acceptance: [
      {
        id: "tests",
        description: "run tests",
        evidenceKind: "local_check",
        dependsOn: [],
        allowedMilestones: ["validated"],
        check: { command: "bun test target.test.ts", targetPath: "target.ts" },
      },
    ],
    revision: 1,
    generation: 1,
    status: "active",
    nextStep: "",
    stopReason: "",
    continuationCount: 0,
    noProgressCount: 0,
    reviewCount: 0,
    progressLedger: [],
    createdAt: 0,
    updatedAt: 0,
  };
  const rows = [
    {
      type: "user",
      origin: { kind: "channel", server: "plugin:discord:discord" },
      message: { content: `<channel chat_id="chat" inbound_seq="${seq}">request</channel>` },
    },
    {
      type: "assistant",
      cwd: dir,
      message: {
        content: [
          { type: "tool_use", id: "use", name: "Bash", input: { command: "bun test target.test.ts" } },
        ],
      },
    },
    {
      type: "user",
      cwd: dir,
      timestamp: new Date(Date.now() + 1000).toISOString(),
      toolUseResult: {
        stdout: "",
        stderr: ` ${pass ? 12 : 11} pass\n ${pass ? 0 : 1} fail\nRan 12 tests across 1 file.`,
        interrupted: false,
      },
      message: {
        content: [{ type: "tool_result", tool_use_id: "use", is_error: !pass, content: "private output" }],
      },
    },
  ];
  const path = join(dir, "trace.jsonl");
  writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n"));
  return { task, path, rows };
}
test("real Bun summary plus exact command and bound turn becomes verified evidence", () => {
  const { task, path } = fixture();
  const e = collectTaskEvidence(task, [{ seq: 7, taskId: "t", revision: 1, sourceKind: "human" }], path, []);
  expect(e).toHaveLength(1);
  expect(e[0]?.verified).toBe(true);
  expect(JSON.stringify(e)).not.toContain("private output");
});
test("failed check, wrong task turn and missing transcript cannot prove success", () => {
  const f = fixture(false);
  expect(
    collectTaskEvidence(f.task, [{ seq: 7, taskId: "t", revision: 1, sourceKind: "human" }], f.path, [])
  ).toEqual([]);
  const wrong = fixture(true, 9);
  expect(
    collectTaskEvidence(
      wrong.task,
      [{ seq: 7, taskId: "t", revision: 1, sourceKind: "human" }],
      wrong.path,
      []
    )
  ).toEqual([]);
  expect(collectTaskEvidence(f.task, [], "/missing-task-transcript", [])).toEqual([]);
});
test("later failing or pending rerun invalidates an earlier passing check", () => {
  for (const failed of [true, false]) {
    const f = fixture();
    const use = {
      ...f.rows[1],
      message: {
        content: [
          { type: "tool_use", id: "rerun", name: "Bash", input: { command: "bun test target.test.ts" } },
        ],
      },
    };
    const failure = {
      ...f.rows[2],
      toolUseResult: {
        stdout: "",
        stderr: "11 pass\n1 fail\nRan 12 tests across 1 file.",
        interrupted: false,
      },
      message: { content: [{ type: "tool_result", tool_use_id: "rerun", is_error: true }] },
    };
    writeFileSync(
      f.path,
      [...f.rows, use, ...(failed ? [failure] : [])].map((r) => JSON.stringify(r)).join("\n")
    );
    expect(
      collectTaskEvidence(f.task, [{ seq: 7, taskId: "t", revision: 1, sourceKind: "human" }], f.path, [])
    ).toEqual([]);
  }
});

test("identical command in another cwd is not evidence for the enrolled target", () => {
  const f = fixture();
  f.rows[1]!.cwd = tmpdir();
  f.rows[2]!.cwd = tmpdir();
  writeFileSync(f.path, f.rows.map((r) => JSON.stringify(r)).join("\n"));
  expect(
    collectTaskEvidence(f.task, [{ seq: 7, taskId: "t", revision: 1, sourceKind: "human" }], f.path, [])
  ).toEqual([]);
});

test("tool success without an actual check result and stale revision are not evidence", () => {
  const f = fixture();
  f.rows[2]!.toolUseResult = { stdout: "done", stderr: "", interrupted: false };
  writeFileSync(f.path, f.rows.map((r) => JSON.stringify(r)).join("\n"));
  expect(
    collectTaskEvidence(f.task, [{ seq: 7, taskId: "t", revision: 1, sourceKind: "human" }], f.path, [])
  ).toEqual([]);
  const g = fixture();
  expect(
    collectTaskEvidence(g.task, [{ seq: 7, taskId: "t", revision: 2, sourceKind: "human" }], g.path, [])
  ).toEqual([]);
});
