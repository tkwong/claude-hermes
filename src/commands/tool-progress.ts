import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";

const LABELS = {
  Read: "讀取資料 / Read", Skill: "載入指引 / Skill", Bash: "執行指令 / Bash",
  Edit: "修改檔案 / Edit", Write: "寫入檔案 / Write", Glob: "尋找檔案 / Glob",
  Grep: "搜尋內容 / Grep", WebSearch: "搜尋資料 / WebSearch", WebFetch: "讀取網頁 / WebFetch",
  TaskCreate: "新增工作項 / TaskCreate", TaskUpdate: "更新工作項 / TaskUpdate",
  TaskList: "查看工作清單 / TaskList", TaskGet: "查看工作項 / TaskGet",
  Agent: "啟動代理工作 / Agent", TaskOutput: "讀取背景結果 / TaskOutput",
  Tool: "使用工具 / Tool", Background: "背景工作通知 / Background notification",
} as const;
type Tool = keyof typeof LABELS;
export interface ToolProgress {
  tool: Tool;
  phase: "started" | "returned" | "error" | "background" | "notification" | "item-completed";
  at: number;
}
const object = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;
const READ_BYTES = 256 * 1024;
const LINE_BYTES = 512 * 1024;

export function createToolProgressReader(
  resolvePath: () => string | null,
  now = Date.now,
  episodeStartedAt?: () => number | undefined,
) {
  let path = resolvePath();
  let startedAt = now();
  let offset = 0;
  let inode: number | null = null;
  let carry = Buffer.alloc(0);
  let discarding = false;
  let latest: ToolProgress | null = null;
  const pending = new Map<string, Tool>();
  const seen = new Set<string>();
  try {
    if (path) {
      const stat = statSync(path);
      offset = stat.size;
      inode = stat.ino;
      if (offset > 0) {
        const fd = openSync(path, "r");
        try { const end = Buffer.alloc(1); readSync(fd, end, 0, 1, offset - 1); discarding = end[0] !== 10; }
        finally { closeSync(fd); }
      }
    }
  } catch { /* transcript 未建立時，由第一條完整事件開始。 */ }

  function reset(): void {
    startedAt = Math.max(startedAt, episodeStartedAt?.() ?? now());
    offset = 0;
    inode = null;
    carry = Buffer.alloc(0);
    discarding = false;
    latest = null;
    pending.clear();
    seen.clear();
  }

  function accept(line: Buffer): void {
    let row: Record<string, unknown>;
    try { row = object(JSON.parse(line.toString("utf8"))); } catch { return; }
    if (row.isSidechain === true || row.isCompactSummary || row.isApiErrorMessage === true) return;
    const message = object(row.message);
    if (message.model === "<synthetic>") return;
    const at = typeof row.timestamp === "string" ? Date.parse(row.timestamp) : NaN;
    if (!Number.isFinite(at) || at < startedAt || at > now() + 60_000 || at < (latest?.at ?? 0)) return;
    const attachment = object(row.attachment);
    const origin = object(attachment.origin);
    const notification = row.type === "attachment" && attachment.type === "queued_command"
      && attachment.commandMode === "task-notification" && origin.kind === "task-notification"
      && origin.producer === "session-task";
    const key = notification && id(attachment.delivery_id) ? attachment.delivery_id : row.uuid;
    if (!id(key) || seen.has(key)) return;
    seen.add(key);
    if (seen.size > 512) seen.delete(seen.values().next().value!);
    if (notification) { latest = { tool: "Background", phase: "notification", at }; return; }
    if (!Array.isArray(message.content)) return;
    for (const value of message.content) {
      const block = object(value);
      if (row.type === "assistant" && block.type === "tool_use" && id(block.id) && typeof block.name === "string") {
        const name = block.name.replace(/^functions\./, "");
        if (/^mcp__plugin_discord_discord__(?:reply|progress|workflow_watch)$/.test(name)) continue;
        const tool: Tool = Object.hasOwn(LABELS, name) ? name as Tool : "Tool";
        pending.set(block.id, tool);
        if (pending.size > 256) pending.delete(pending.keys().next().value!);
        latest = { tool, phase: "started", at };
      } else if (row.type === "user" && block.type === "tool_result" && id(block.tool_use_id)) {
        const tool = pending.get(block.tool_use_id);
        if (!tool) continue;
        pending.delete(block.tool_use_id);
        const result = object(row.toolUseResult);
        let phase: ToolProgress["phase"] = block.is_error === true ? "error" : "returned";
        if (phase !== "error") {
          if (tool === "TaskUpdate" && result.success === true && object(result.statusChange).to === "completed") phase = "item-completed";
          else if ((tool === "Agent" && result.status === "async_launched" && result.isAsync === true)
            || (tool === "Bash" && id(result.backgroundTaskId))) phase = "background";
        }
        latest = { tool, phase, at };
      }
    }
  }

  function read(): ToolProgress | null {
    const nextPath = resolvePath();
    if (nextPath !== path) { path = nextPath; reset(); }
    if (!path) return null;
    let fd: number | undefined;
    try {
      fd = openSync(path, "r");
      const stat = fstatSync(fd);
      if ((inode !== null && inode !== stat.ino) || stat.size < offset) reset();
      inode = stat.ino;
      const length = Math.min(READ_BYTES, stat.size - offset);
      if (length === 0) return latest;
      const chunk = Buffer.alloc(length);
      const count = readSync(fd, chunk, 0, length, offset);
      offset += count;
      const data = Buffer.concat([carry, chunk.subarray(0, count)]);
      let start = 0;
      let end = data.indexOf(10);
      while (end !== -1) {
        if (!discarding && end - start <= LINE_BYTES) accept(data.subarray(start, end));
        discarding = false;
        start = end + 1;
        end = data.indexOf(10, start);
      }
      carry = Buffer.from(data.subarray(start));
      if (carry.length > LINE_BYTES) { carry = Buffer.alloc(0); discarding = true; }
      if (discarding) carry = Buffer.alloc(0);
      return latest;
    } catch { return null; }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  return { read };
}

export function formatToolProgress(event: ToolProgress): string {
  const time = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Hong_Kong", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).format(event.at);
  const phase = {
    started: "已開始 / started", returned: "已返回 / returned", error: "工具報錯 / tool error",
    background: "已轉背景執行 / running in background", notification: "收到通知，結果未核實 / notification received; result unverified",
    "item-completed": "清單項目標記完成，未代表驗收 / item marked completed; not verified",
  }[event.phase];
  return `最近工具回報 ${time} HKT / Last tool event: ${LABELS[event.tool]} — ${phase}`;
}
