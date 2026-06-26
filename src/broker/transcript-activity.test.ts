import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractLastToolActivity } from "./transcript-activity";
import { watchTranscriptActivity } from "./transcript-activity";

async function waitUntil(pred: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!pred() && Date.now() - start < timeoutMs) await new Promise((r) => setTimeout(r, 5));
}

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

test("watchTranscriptActivity posts only on change, stops cleanly", async () => {
  const posts: string[] = [];
  let activity: string | null = "Bash";
  const w = watchTranscriptActivity({
    readActivity: () => activity,
    postActivity: (t) => posts.push(t),
    pollMs: 5,
  });
  await waitUntil(() => posts.length >= 1);       // a few ticks, same value → ONE post
  expect(posts).toEqual(["Bash"]);
  activity = "Read x.ts";
  await waitUntil(() => posts.length >= 2);       // changed → another post
  expect(posts).toEqual(["Bash", "Read x.ts"]);
  activity = null;                                // null → no post, keeps last
  await new Promise((r) => setTimeout(r, 30));
  expect(posts).toEqual(["Bash", "Read x.ts"]);
  w.stop();
  const n = posts.length;
  activity = "Edit y.ts";
  await new Promise((r) => setTimeout(r, 30));    // stopped → no further posts
  expect(posts.length).toBe(n);
});
