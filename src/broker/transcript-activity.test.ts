import { test, expect } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { extractLastToolActivity, parsePaneStatus } from "./transcript-activity";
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

// ── parsePaneStatus ──────────────────────────────────────────────────────────

test("parsePaneStatus: status only — excludes mode/tip/input lines", () => {
  const pane = [
    "✶ Cogitating… (1m 17s · ↓ 4.9k tokens)",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
    "  ⎿  Tip: something",
  ].join("\n");
  expect(parsePaneStatus(pane)).toBe("✶ Cogitating… (1m 17s · ↓ 4.9k tokens)");
});

test("parsePaneStatus: status + subagent — result contains both", () => {
  const pane = [
    "✶ Cogitating… (1m 17s · ↓ 4.9k tokens)",
    "○ general-purpose Build feed-v2 16s · ↓ 65.2k tokens",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
  ].join("\n");
  const result = parsePaneStatus(pane);
  expect(result).not.toBeNull();
  expect(result).toContain("✶ Cogitating… (1m 17s · ↓ 4.9k tokens)");
  expect(result).toContain("general-purpose Build feed-v2 16s");
});

test("parsePaneStatus: early turn — no token count", () => {
  expect(parsePaneStatus("✶ Forging… (4s)")).toBe("✶ Forging… (4s)");
});

test("parsePaneStatus: idle pane — returns null", () => {
  const pane = [
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
  ].join("\n");
  expect(parsePaneStatus(pane)).toBeNull();
});

test("parsePaneStatus: literal ... and different spinner normalized to ✶ and …", () => {
  expect(parsePaneStatus("✻ Pondering... (8s · ↓ 1.2k tokens)")).toBe(
    "✶ Pondering… (8s · ↓ 1.2k tokens)",
  );
});

test("parsePaneStatus: two status lines — returns the last (live) one", () => {
  const pane = [
    "✶ Creating… (2s)",
    "some other content",
    "✶ Cogitating… (1m 5s · ↓ 3k tokens)",
    "❯ ",
  ].join("\n");
  expect(parsePaneStatus(pane)).toBe("✶ Cogitating… (1m 5s · ↓ 3k tokens)");
});

// ── watchTranscriptActivity ──────────────────────────────────────────────────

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
