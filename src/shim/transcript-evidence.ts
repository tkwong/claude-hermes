type ToolStatus = "pending" | "success" | "error";

type ToolCall = {
  id?: string;
  name: string;
  status: ToolStatus;
};

function safeToolName(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value) ? value : "unknown";
}

function contentBlocks(row: unknown): Record<string, unknown>[] {
  if (typeof row !== "object" || row === null) return [];
  const message = (row as { message?: unknown }).message;
  if (typeof message !== "object" || message === null) return [];
  const content = (message as { content?: unknown }).content;
  if (!Array.isArray(content)) return [];
  return content.filter(
    (block): block is Record<string, unknown> => typeof block === "object" && block !== null,
  );
}

export function executionEvidenceDigest(jsonl: string, maxChars: number): string {
  if (!jsonl || !Number.isSafeInteger(maxChars) || maxChars <= 0) return "";

  let records = 0;
  const calls: ToolCall[] = [];
  const byId = new Map<string, ToolCall>();

  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof row !== "object" || row === null) continue;
    records += 1;

    for (const block of contentBlocks(row)) {
      if (block.type === "tool_use") {
        const call: ToolCall = { name: safeToolName(block.name), status: "pending" };
        if (typeof block.id === "string" && block.id) {
          call.id = block.id;
          byId.set(block.id, call);
        }
        calls.push(call);
      } else if (block.type === "tool_result" && typeof block.tool_use_id === "string") {
        const call = byId.get(block.tool_use_id);
        if (call) call.status = block.is_error === true ? "error" : "success";
      }
    }
  }

  if (calls.length === 0) return "";
  const lines = [
    `records=${records} tool_calls=${calls.length}`,
    ...calls.map((call) => `${call.name} ${call.status}`),
  ];
  let digest = "";
  for (const line of lines) {
    const candidate = digest ? `${digest}\n${line}` : line;
    if (candidate.length > maxChars) break;
    digest = candidate;
  }
  return digest;
}
