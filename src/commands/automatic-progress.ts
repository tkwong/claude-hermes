import type { SessionEntry, SessionSupervisor } from "../broker/sessions";
import { sessionUuidFor, transcriptPathFor } from "../broker/sessions";
import type { ActivityWatcher } from "../broker/transcript-activity";
import { activityFeedText } from "./activity-feed";
import { createToolProgressReader, formatToolProgress } from "./tool-progress";

type Lane = Pick<SessionEntry, "sessionKey" | "cwd" | "freshSessionId" | "relayPending" | "bootAt">;

export function createAutomaticProgress(opts: {
  supervisor: Pick<SessionSupervisor, "capturePane"> & { get: (sessionKey: string) => Lane | undefined };
  post: (chatId: string, text: string) => Promise<boolean | void>;
  clear: (chatId: string) => Promise<void>;
  pollMs?: number;
  now?: () => number;
  home?: string;
}) {
  const watchers = new Map<string, { sessionKey: string; watcher: ActivityWatcher; mode: "turn" | "working" }>();
  const has = (chatId: string, sessionKey?: string) => {
    const entry = watchers.get(chatId);
    return Boolean(entry && (sessionKey === undefined || sessionKey === entry.sessionKey));
  };

  function disarm(chatId: string): void {
    watchers.get(chatId)?.watcher.stop();
    watchers.delete(chatId);
  }

  function arm(sessionKey: string, chatId: string, mode: "turn" | "working" = "turn"): void {
    if (has(chatId, sessionKey)) {
      if (mode === "turn") watchers.get(chatId)!.mode = mode;
      return;
    }
    disarm(chatId);
    const resolvePath = () => {
      const lane = opts.supervisor.get(sessionKey);
      return lane ? transcriptPathFor(lane.cwd, lane.freshSessionId ?? sessionUuidFor(lane.sessionKey), opts.home) : null;
    };
    const tools = createToolProgressReader(resolvePath, opts.now, () => opts.supervisor.get(sessionKey)?.bootAt);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function tick(): Promise<void> {
      if (stopped) return;
      try {
        const event = tools.read();
        const pane = opts.supervisor.capturePane(sessionKey);
        const status = pane === null ? "暫時未能讀取進度 / Progress unavailable"
          : activityFeedText(pane, Boolean(opts.supervisor.get(sessionKey)?.relayPending));
        const safeStatus = status.includes("Compacting conversation") ? "整理對話中 / Compacting"
          : status.startsWith("✶") || status.startsWith("處理中") || status.startsWith("  ○") ? "處理中 / Working" : status;
        const text = event ? `${safeStatus}\n${formatToolProgress(event)}` : safeStatus;
        await opts.post(chatId, text);
      } catch { /* 讀取或delivery失敗，下一個poll再試，唔更新活性。 */ }
      if (!stopped) schedule();
    }
    function schedule(): void {
      timer = setTimeout(() => { void tick(); }, opts.pollMs ?? 3000);
      timer.unref?.();
    }
    schedule();
    const watcher: ActivityWatcher = { stop: () => { stopped = true; clearTimeout(timer); } };
    watchers.set(chatId, { sessionKey, watcher, mode });
  }

  function stop(): void {
    for (const chatId of watchers.keys()) disarm(chatId);
  }

  function endWorking(chatId: string): boolean {
    if (watchers.get(chatId)?.mode !== "working") return false;
    disarm(chatId);
    void opts.clear(chatId).catch(() => {});
    return true;
  }

  function retainInbound(sessionKey: string, chatId: string, enabled: boolean, resetTarget: () => Promise<void>): boolean {
    if (!has(chatId, sessionKey)) return false;
    if (!enabled) {
      disarm(chatId);
      return false;
    }
    arm(sessionKey, chatId);
    void resetTarget().catch(() => {});
    return true;
  }

  return { has, arm, disarm, stop, endWorking, retainInbound };
}
