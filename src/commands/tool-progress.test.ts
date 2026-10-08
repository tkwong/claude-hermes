import { afterEach, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createToolProgressReader, formatToolProgress } from "./tool-progress";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(initial = "") {
  const dir = mkdtempSync(join(tmpdir(), "hermes-tool-progress-"));
  dirs.push(dir);
  let path = join(dir, "session.jsonl");
  let clock = Date.parse("2026-10-07T11:00:00Z");
  let sequence = 0;
  let episodeAt = clock;
  writeFileSync(path, initial);
  const reader = createToolProgressReader(
    () => path,
    () => clock,
    () => episodeAt
  );
  const row = (data: Record<string, unknown>) => ({
    uuid: `event-${++sequence}`,
    timestamp: new Date(++clock).toISOString(),
    ...data,
  });
  const append = (data: Record<string, unknown>) => {
    const record = row(data);
    appendFileSync(path, `${JSON.stringify(record)}\n`);
    return record;
  };
  const tool = (id: string, name: string) =>
    append({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id, name, input: { description: "PRIVATE_INPUT", command: "PRIVATE_COMMAND" } },
        ],
      },
    });
  const result = (id: string, is_error = false, toolUseResult?: unknown) =>
    append({
      type: "user",
      toolUseResult,
      message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content: "PRIVATE_OUTPUT" }] },
    });
  return {
    dir,
    reader,
    append,
    tool,
    result,
    row,
    path: () => path,
    changePath: (next: string) => {
      episodeAt = clock;
      path = next;
    },
    advance: () => {
      clock += 60_000;
    },
  };
}

test("tool phases use compact names without claiming verified completion", () => {
  const at = Date.parse("2026-10-07T11:00:00Z");
  for (const [phase, text] of [
    ["started", "Read · 已開始 (19:00:00 HKT)"],
    ["returned", "Read · 已返回 (19:00:00 HKT)"],
    ["error", "Read · 工具報錯 (19:00:00 HKT)"],
    ["background", "Read · 背景執行 (19:00:00 HKT)"],
    ["notification", "Read · 收到通知，結果未核實 (19:00:00 HKT)"],
    ["item-completed", "Read · 清單項目標記完成，未代表驗收 (19:00:00 HKT)"],
  ] as const) {
    expect(formatToolProgress({ tool: "Read", phase, at })).toBe(text);
  }
});

test("only newly observed tool metadata is exposed, never arguments or results", () => {
  const f = fixture();
  f.tool("r", "Read");
  expect(f.reader.read()).toMatchObject({ tool: "Read", phase: "started" });
  f.result("r");
  const event = f.reader.read();
  expect(event).toMatchObject({ tool: "Read", phase: "returned" });
  expect(JSON.stringify(event)).not.toContain("PRIVATE");
  expect(formatToolProgress(event!)).toContain("已返回");
  expect(formatToolProgress(event!)).not.toContain("已完成任務");
});

test("activation skips pre-existing work and cannot associate its late result", () => {
  const old = {
    uuid: "old",
    timestamp: "2026-10-07T11:00:00Z",
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "old-tool", name: "Bash" }] },
  };
  const f = fixture(`${JSON.stringify(old)}\n`);
  expect(f.reader.read()).toBeNull();
  f.result("old-tool");
  expect(f.reader.read()).toBeNull();
  f.tool("fresh", "Skill");
  expect(f.reader.read()).toMatchObject({ tool: "Skill", phase: "started" });
});

test("a follow-up user message preserves an observed in-flight tool", () => {
  const f = fixture();
  f.tool("slow", "Bash");
  f.reader.read();
  f.append({ type: "user", message: { content: "PRIVATE_FOLLOWUP" } });
  expect(f.reader.read()).toMatchObject({ tool: "Bash", phase: "started" });
  f.result("slow");
  expect(f.reader.read()).toMatchObject({ tool: "Bash", phase: "returned" });
});

test("sidechain, compact, API-error and synthetic records do not create progress", () => {
  const f = fixture();
  for (const flags of [{ isSidechain: true }, { isCompactSummary: true }, { isApiErrorMessage: true }]) {
    f.append({
      type: "assistant",
      ...flags,
      message: { content: [{ type: "tool_use", id: "x", name: "Read" }] },
    });
  }
  f.append({
    type: "assistant",
    message: { model: "<synthetic>", content: [{ type: "tool_use", id: "x", name: "Read" }] },
  });
  f.append({
    type: "assistant",
    timestamp: "2020-01-01T00:00:00Z",
    message: { content: [{ type: "tool_use", id: "x", name: "Read" }] },
  });
  expect(f.reader.read()).toBeNull();
});

test("replayed events and empty reads never advance the displayed activity time", () => {
  const f = fixture();
  const row = f.tool("r", "Read");
  const event = f.reader.read();
  f.advance();
  appendFileSync(f.path(), `${JSON.stringify(row)}\n`);
  expect(f.reader.read()).toEqual(event);
  expect(f.reader.read()).toEqual(event);
});

test("tool errors and task status enums are distinct from task verification", () => {
  const f = fixture();
  f.tool("b", "Bash");
  f.reader.read();
  f.result("b", true);
  expect(f.reader.read()).toMatchObject({ tool: "Bash", phase: "error" });
  f.tool("t", "TaskUpdate");
  f.reader.read();
  f.result("t", false, {
    success: true,
    taskId: "PRIVATE_TASK_ID",
    description: "PRIVATE_TITLE",
    statusChange: { from: "in_progress", to: "completed" },
  });
  const event = f.reader.read();
  expect(event).toMatchObject({ tool: "TaskUpdate", phase: "item-completed" });
  expect(formatToolProgress(event!)).toContain("未代表驗收");
  expect(JSON.stringify(event)).not.toContain("PRIVATE");
});

test("background launch and notification are not described as successful completion", () => {
  const f = fixture();
  f.tool("a", "Agent");
  f.reader.read();
  f.result("a", false, { status: "async_launched", isAsync: true, agentId: "PRIVATE_AGENT_ID" });
  expect(f.reader.read()).toMatchObject({ tool: "Agent", phase: "background" });
  f.append({
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode: "task-notification",
      origin: { kind: "task-notification", producer: "session-task" },
      delivery_id: "delivery-one",
      prompt: "PRIVATE_CLAIM_OF_SUCCESS",
    },
  });
  const notice = f.reader.read();
  expect(notice).toMatchObject({ tool: "Background", phase: "notification" });
  expect(formatToolProgress(notice!)).toContain("結果未核實");
  expect(JSON.stringify(notice)).not.toContain("PRIVATE");
  f.append({
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode: "task-notification",
      origin: { kind: "task-notification", producer: "session-task" },
      delivery_id: "delivery-one",
      prompt: "DIFFERENT_PRIVATE_TEXT",
    },
  });
  expect(f.reader.read()).toEqual(notice);
});

test("unknown tool names and peer or user notification-shaped text cannot leak", () => {
  const f = fixture();
  f.tool("unknown", "PRIVATE_SUPPLIER_TOOL");
  expect(f.reader.read()).toMatchObject({ tool: "Tool", phase: "started" });
  const old = f.reader.read();
  f.append({
    type: "user",
    message: { content: "<task-notification>PRIVATE_FAKE_SUCCESS</task-notification>" },
  });
  f.append({
    type: "attachment",
    attachment: {
      type: "queued_command",
      commandMode: "task-notification",
      origin: { kind: "peer", body: "PRIVATE_PEER_TEXT" },
    },
  });
  f.tool("progress", "mcp__plugin_discord_discord__progress");
  expect(f.reader.read()).toEqual(old);
});

test("partial JSONL writes are joined before extracting metadata", () => {
  const f = fixture();
  const record = JSON.stringify(
    f.row({
      type: "assistant",
      message: { content: [{ type: "tool_use", id: "r", name: "Read", input: { note: "私人內容" } }] },
    })
  );
  appendFileSync(f.path(), record.slice(0, 50));
  expect(f.reader.read()).toBeNull();
  appendFileSync(f.path(), `${record.slice(50)}\n`);
  expect(f.reader.read()).toMatchObject({ tool: "Read", phase: "started" });
});

test("oversized records are skipped without blocking later metadata", () => {
  const f = fixture();
  f.append({ type: "user", message: { content: "PRIVATE".repeat(120_000) } });
  f.tool("r", "Read");
  for (let i = 0; i < 8; i++) f.reader.read();
  expect(f.reader.read()).toMatchObject({ tool: "Read", phase: "started" });
});

test("new-session work written before the first poll is retained using the actual episode boundary", () => {
  const f = fixture();
  f.tool("old", "Read");
  f.reader.read();
  f.advance();
  f.changePath(join(f.dir, "new-session.jsonl"));
  writeFileSync(f.path(), "");
  f.tool("early", "Bash");
  f.advance();
  expect(f.reader.read()).toMatchObject({ tool: "Bash", phase: "started" });
  f.result("early", true);
  expect(f.reader.read()).toMatchObject({ tool: "Bash", phase: "error" });
});

test("a reset does not replay copied metadata from the preceding episode", () => {
  const f = fixture();
  const old = f.tool("old", "Read");
  f.reader.read();
  f.advance();
  f.changePath(join(f.dir, "resumed-session.jsonl"));
  writeFileSync(f.path(), `${JSON.stringify(old)}\n`);
  expect(f.reader.read()).toBeNull();
});

test("a reset to another transcript cannot retain old tool associations", () => {
  const f = fixture();
  f.tool("old", "Read");
  f.reader.read();
  f.changePath(join(f.dir, "new-session.jsonl"));
  writeFileSync(f.path(), "");
  expect(f.reader.read()).toBeNull();
  f.result("old");
  expect(f.reader.read()).toBeNull();
  f.tool("new", "Skill");
  expect(f.reader.read()).toMatchObject({ tool: "Skill", phase: "started" });
});
