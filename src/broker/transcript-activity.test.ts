import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractLastToolActivity } from "./transcript-activity";

function tx(lines: object[]): string {
  const p = join(mkdtempSync(join(tmpdir(), "hermes-ta-")), "t.jsonl");
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
}

test("extractLastToolActivity returns the last tool_use label, basename for files, stripped mcp prefix", () => {
  expect(extractLastToolActivity("/no/such/file.jsonl")).toBeNull();
  const bash = tx([{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "ls", description: "list" } }] } }]);
  expect(extractLastToolActivity(bash)).toBe("Bash");
  const read = tx([{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }, { type: "tool_use", name: "Read", input: { file_path: "/Users/x/Projects/p/src/sessions.ts" } }] } }]);
  expect(extractLastToolActivity(read)).toBe("Read sessions.ts");
  const mcp = tx([{ type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", name: "mcp__hermes-shim__reply", input: { text: "ok" } }] } }]);
  expect(extractLastToolActivity(mcp)).toBe("reply");
  const noTool = tx([{ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } }]);
  expect(extractLastToolActivity(noTool)).toBeNull();
});
