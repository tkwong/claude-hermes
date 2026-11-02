import { describe, expect, test } from "bun:test";
import { executionEvidenceDigest } from "./transcript-evidence";

function assistantRow(content: unknown): string {
  return JSON.stringify({ type: "assistant", message: { role: "assistant", content } });
}

function userRow(content: unknown): string {
  return JSON.stringify({ type: "user", message: { role: "user", content } });
}

describe("executionEvidenceDigest", () => {
  test("reports tool names and paired success/error status with record counts", () => {
    const jsonl = [
      assistantRow([
        { type: "tool_use", id: "tu-1", name: "Read", input: { file_path: "/private/a.ts" } },
        { type: "tool_use", id: "tu-2", name: "Bash", input: { command: "curl secret.example" } },
      ]),
      userRow([
        { type: "tool_result", tool_use_id: "tu-1", content: "private file body", is_error: false },
        { type: "tool_result", tool_use_id: "tu-2", content: "token=super-secret", is_error: true },
      ]),
    ].join("\n");

    expect(executionEvidenceDigest(jsonl, 2000)).toBe("records=2 tool_calls=2\nRead success\nBash error");
  });

  test("marks a tool call pending until its result arrives", () => {
    const jsonl = assistantRow([
      { type: "tool_use", id: "tu-1", name: "Edit", input: { replacement: "candidate prose" } },
    ]);
    expect(executionEvidenceDigest(jsonl, 2000)).toBe("records=1 tool_calls=1\nEdit pending");
  });

  test("never emits arguments, results, secrets, or assistant prose", () => {
    const secrets = ["rm -rf /private", "tool result body", "sk-live-secret", "candidate reply prose"];
    const jsonl = [
      assistantRow([{ type: "text", text: secrets[3] }]),
      assistantRow([
        {
          type: "tool_use",
          id: "tu-1",
          name: "Bash",
          input: { command: secrets[0], env: { ANTHROPIC_API_KEY: secrets[2] } },
        },
      ]),
      userRow([{ type: "tool_result", tool_use_id: "tu-1", content: secrets[1], is_error: false }]),
    ].join("\n");

    const digest = executionEvidenceDigest(jsonl, 2000);
    for (const secret of secrets) expect(digest).not.toContain(secret);
    expect(digest).toBe("records=3 tool_calls=1\nBash success");
  });

  test("ignores truncated and malformed JSONL rows", () => {
    const valid = assistantRow([{ type: "tool_use", id: "tu-1", name: "Read", input: {} }]);
    const jsonl = ['{"type":"assistant"', valid, '{"type":"user","message":'].join("\n");
    expect(executionEvidenceDigest(jsonl, 2000)).toBe("records=1 tool_calls=1\nRead pending");
  });

  test("empty input and missing tool records produce bounded empty evidence", () => {
    expect(executionEvidenceDigest("", 2000)).toBe("");
    expect(executionEvidenceDigest(assistantRow([{ type: "text", text: "private prose" }]), 2000)).toBe("");
  });

  test("oversized evidence is cut at a complete line within maxChars", () => {
    const rows = Array.from({ length: 20 }, (_, i) =>
      assistantRow([{ type: "tool_use", id: `tu-${i}`, name: `Tool${i}`, input: { secret: `s-${i}` } }])
    );
    const digest = executionEvidenceDigest(rows.join("\n"), 55);
    expect(digest.length).toBeLessThanOrEqual(55);
    expect(digest).toBe("records=20 tool_calls=20\nTool0 pending\nTool1 pending");
    expect(digest).not.toContain("secret");
  });

  test("sanitises malformed tool names instead of forwarding raw content", () => {
    const jsonl = assistantRow([
      { type: "tool_use", id: "tu-1", name: "Bash\nsk-live-secret", input: {} },
      { type: "tool_use", id: "tu-2", name: 42, input: {} },
    ]);
    expect(executionEvidenceDigest(jsonl, 2000)).toBe(
      "records=1 tool_calls=2\nunknown pending\nunknown pending"
    );
  });
});
