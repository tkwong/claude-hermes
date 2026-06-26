// src/broker/transcript-activity.ts
import { openSync, fstatSync, readSync, closeSync } from "node:fs";
import { basename } from "node:path";

const TAIL_BYTES = 64 * 1024;

/** Read the last ~64KB of a (possibly huge-lined) file as text, or null. */
function readTail(path: string): string | null {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const start = Math.max(0, size - TAIL_BYTES);
    const len = size - start;
    if (len <= 0) return "";
    const buf = Buffer.allocUnsafe(len);
    readSync(fd, buf, 0, len, start);
    return buf.toString("utf8");
  } catch {
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/** Most-recent assistant tool_use as a short label, or null. */
export function extractLastToolActivity(transcriptPath: string): string | null {
  const tail = readTail(transcriptPath);
  if (!tail) return null;
  // Walk lines newest→oldest; the first complete assistant line with a tool_use wins.
  const lines = tail.split("\n").filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    let e: { type?: string; message?: { content?: Array<{ type?: string; name?: string; input?: Record<string, unknown> }> } };
    try { e = JSON.parse(lines[i]); } catch { continue; } // a partial first line (tail cut mid-line) — skip
    if (e.type !== "assistant" || !Array.isArray(e.message?.content)) continue;
    const tu = e.message!.content!.filter((b) => b?.type === "tool_use").at(-1);
    if (!tu?.name) continue;
    const name = tu.name.replace(/^mcp__[^_]+(?:_[^_]+)*__/, ""); // strip mcp__<server>__
    const fp = tu.input?.file_path;
    if (typeof fp === "string" && fp) return `${name} ${basename(fp)}`;
    return name;
  }
  return null;
}
