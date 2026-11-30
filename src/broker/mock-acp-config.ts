import { isAbsolute } from "node:path";

export const MOCK_ACP_READ = "讀 sample.txt，覆返入面嗰行";
export const MOCK_ACP_FAULT = "試 ACP 中途斷線";
export const MOCK_ACP_FAILURE = "測試：ACP 中途斷線，冇收到完整回答。";

function isDiscordId(id: unknown): id is string {
  return typeof id === "string" && /^\d{17,20}$/.test(id);
}

const reservedThread = process.env.HERMES_MOCK_ACP_THREAD_ID;
// Keep the reservation when disabled so the thread cannot fall back to Claude.
export const mockAcpThreadId = isDiscordId(reservedThread) ? reservedThread : undefined;

function loadMockAcpPilot() {
  if (reservedThread && !mockAcpThreadId) console.error("Invalid HERMES_MOCK_ACP_THREAD_ID reservation");
  const raw = process.env.HERMES_MOCK_ACP_PILOT;
  if (!raw) return null;
  try {
    const { threadId, parentId, guildId, ownerId, cwd } = JSON.parse(raw);
    if (
      mockAcpThreadId && threadId === mockAcpThreadId && threadId !== parentId &&
      isDiscordId(parentId) && isDiscordId(guildId) && isDiscordId(ownerId) && typeof cwd === "string" && isAbsolute(cwd)
    ) return { threadId: mockAcpThreadId, parentId, guildId, ownerId, cwd };
  } catch {
    // The saved reservation still blocks ordinary routing for the thread.
  }
  console.error("Invalid HERMES_MOCK_ACP_PILOT binding; mock ACP disabled");
  return null;
}

export const mockAcpPilot = loadMockAcpPilot();
