import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { laneProtocolError, mcpLogDirFor } from "./lane-protocol-error";

const CWD = "/Users/tester/Projects/claude-hermes/runtime";

/** The exact line Claude Code wrote on 2026-09-06 when the mute happened. */
const REAL_REJECTION =
  "Connection error: Uncaught error in notification handler: ProtocolError: " +
  "Invalid params for notification notifications/claude/channel: " +
  "meta.inbound_seq: Invalid input: expected string, received number";

function row(debug: string, atIso: string, cwd: string = CWD): string {
  return JSON.stringify({ debug, timestamp: atIso, sessionId: "aab3db69", cwd });
}

/** Plant `files` under a throwaway log root laid out exactly like the real one. */
function plant(files: Record<string, string[]>): string {
  const root = mkdtempSync(join(tmpdir(), "mcplogs-"));
  const dir = join(root, CWD.replace(/[/.]/g, "-"), "mcp-logs-plugin-discord-discord");
  mkdirSync(dir, { recursive: true });
  for (const [name, lines] of Object.entries(files)) {
    writeFileSync(join(dir, name), `${lines.join("\n")}\n`);
  }
  return root;
}

describe("laneProtocolError", () => {
  test("finds the rejection that muted the lane — and reads `debug`, not `error`", () => {
    // The whole trap: Claude Code logs this under the key `debug`. A detector
    // that tailed an error stream would have found nothing while the iMac lane
    // respawned 65 times.
    const root = plant({
      "2026-09-05T23-41-15-380Z.jsonl": [
        row("Starting connection with timeout of 30000ms", "2026-09-05T23:41:15.380Z"),
        row(REAL_REJECTION, "2026-09-05T23:41:16.439Z"),
      ],
    });
    const hit = laneProtocolError(CWD, Date.parse("2026-09-05T23:40:00Z"), root);
    expect(hit).not.toBeNull();
    expect(hit?.kind).toBe("protocol");
    expect(hit?.line).toContain("expected string, received number");
  });

  test("ordinary traffic in the same log is not a block", () => {
    const root = plant({
      "a.jsonl": [
        row("Channel notifications registered", "2026-09-05T23:41:15.400Z"),
        row("Calling MCP tool: reply", "2026-09-05T23:41:20.000Z"),
        row("notifications/claude/channel: [2026-09-06 07:41:15 UTC+8]", "2026-09-05T23:41:21.000Z"),
      ],
    });
    expect(laneProtocolError(CWD, 0, root)).toBeNull();
  });

  test("a rejection from BEFORE the window is not evidence for this owed row", () => {
    const root = plant({
      "a.jsonl": [row(REAL_REJECTION, "2026-09-05T23:41:16.439Z")],
    });
    expect(laneProtocolError(CWD, Date.parse("2026-09-06T00:00:00Z"), root)).toBeNull();
  });

  test("the NEWEST rejection wins across connection files", () => {
    const root = plant({
      "old.jsonl": [row("ProtocolError: OLDER", "2026-09-05T23:41:16.439Z")],
      "new.jsonl": [row("ProtocolError: NEWER", "2026-09-06T00:08:14.086Z")],
    });
    const hit = laneProtocolError(CWD, 0, root);
    expect(hit?.line).toContain("NEWER");
  });

  test("a file untouched since the window opened is skipped without being read", () => {
    const root = plant({ "stale.jsonl": [row(REAL_REJECTION, "2026-09-06T00:08:14.086Z")] });
    const stale = join(root, CWD.replace(/[/.]/g, "-"), "mcp-logs-plugin-discord-discord", "stale.jsonl");
    const longAgo = new Date("2026-08-01T00:00:00Z");
    utimesSync(stale, longAgo, longAgo);
    // The row's own timestamp is inside the window; the file's mtime is not. A
    // log is append-only, so the mtime is the cheaper and still-sound filter.
    expect(laneProtocolError(CWD, Date.parse("2026-09-06T00:00:00Z"), root)).toBeNull();
  });

  test("a row that belongs to a DIFFERENT cwd is not this lane's evidence", () => {
    const root = plant({
      "a.jsonl": [row(REAL_REJECTION, "2026-09-06T00:08:14.086Z", "/Users/tester/Projects/other")],
    });
    expect(laneProtocolError(CWD, 0, root)).toBeNull();
  });

  test("garbage never escapes as a throw — the SLA sweep must not die on a bad log", () => {
    const root = plant({
      "a.jsonl": ["not json at all ProtocolError", "{ProtocolError", ""],
      "b.jsonl": [row(REAL_REJECTION, "2026-09-06T00:08:14.086Z")],
    });
    expect(laneProtocolError(CWD, 0, root)?.kind).toBe("protocol");
  });

  test("a lane that never connected reads as no evidence, not as a block", () => {
    const root = mkdtempSync(join(tmpdir(), "mcplogs-empty-"));
    expect(laneProtocolError(CWD, 0, root)).toBeNull();
  });

  test("a very long rejection is truncated to the channel's 200-char budget", () => {
    const root = plant({
      "a.jsonl": [row(`ProtocolError: ${"x".repeat(500)}`, "2026-09-06T00:08:14.086Z")],
    });
    expect(laneProtocolError(CWD, 0, root)?.line.length).toBe(200);
  });

  test("a renamed error class is still caught by the handler sentinel", () => {
    // Bias to recall: a false positive costs one hold plus an alert that says
    // "a restart won't help"; a false negative costs another silent mute.
    const root = plant({
      "a.jsonl": [
        row(
          "Connection error: Uncaught error in notification handler: ZodError: bad meta",
          "2026-09-06T00:08:14.086Z"
        ),
      ],
    });
    expect(laneProtocolError(CWD, 0, root)?.kind).toBe("protocol");
  });

  test("mcpLogDirFor encodes a cwd the way Claude Code does: / and . both become -", () => {
    expect(mcpLogDirFor("/Applications/ShotTracerPro.app/Contents")).toContain(
      "-Applications-ShotTracerPro-app-Contents"
    );
    expect(mcpLogDirFor("/Users/x/p/runtime/")).toContain("-Users-x-p-runtime");
  });
});
