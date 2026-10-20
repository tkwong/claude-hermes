import type { SessionEntry, SessionSupervisor } from "../broker/sessions";
import { sessionUuidFor, transcriptPathFor } from "../broker/sessions";
import type { ActivityWatcher } from "../broker/transcript-activity";
import { activityFeedText } from "./activity-feed";
import { createToolProgressReader, formatToolProgress } from "./tool-progress";

// CLI 內建詞庫；唔將任意 task title 當成原生 spinner 動詞。
const SPINNER_VERBS = new Set(`Accomplishing Actioning Actualizing Architecting Baking Beaming Befuddling Billowing Blanching Bloviating Boogieing Boondoggling Booping Bootstrapping Brewing Bunning Burrowing Calculating Canoodling Caramelizing Cascading Catapulting Cerebrating Channeling Choreographing Churning Clauding Coalescing Cogitating Combobulating Composing Computing Concocting Considering Contemplating Cooking Crafting Creating Crunching Crystallizing Cultivating Deciphering Deliberating Determining Dilly-dallying Discombobulating Doing Doodling Drizzling Ebbing Effecting Elucidating Embellishing Enchanting Envisioning Fermenting Fiddle-faddling Finagling Flibbertigibbeting Flowing Flummoxing Fluttering Forging Forming Frolicking Frosting Gallivanting Galloping Garnishing Generating Gesticulating Germinating Gitifying Grooving Gusting Harmonizing Hashing Hatching Herding Honking Hullaballooing Hyperspacing Ideating Imagining Improvising Incubating Inferring Infusing Ionizing Jitterbugging Julienning Kerfuffling Kneading Leavening Levitating Lollygagging Manifesting Marinating Meandering Metamorphosing Misting Moonwalking Moseying Mulling Mustering Musing Nebulizing Nesting Newspapering Noodling Nucleating Onioning Orbiting Orchestrating Osmosing Perambulating Percolating Perusing Philosophizing Photosynthesizing Polishing Pollinating Pondering Pontificating Pouncing Precipitating Prestidigitating Processing Proofing Propagating Puttering Puzzling Quantumizing Razzle-dazzling Razzmatazzing Recombobulating Reticulating Roosting Ruminating Scampering Schlepping Scurrying Seasoning Shenaniganing Shimmying Simmering Skedaddling Sketching Slithering Smooshing Sock-hopping Spelunking Spinning Sprouting Stewing Sublimating Swirling Swooping Symbioting Synthesizing Tempering Thinking Thundering Tinkering Tomfoolering Topsy-turvying Transfiguring Transmogrifying Transmuting Twisting Undulating Unfurling Unraveling Vibing Waddling Wandering Warping Whatchamacalliting Whirlpooling Whirring Whisking Wibbling Working Wrangling Zesting Zigzagging`.split(" "));

function nativeStatus(status: string, pane: string): string {
  const match = /^✶ (.+?)… \(([^)\n]+)\)/.exec(status);
  if (!match) return status.startsWith("處理中") || status.startsWith("  ○") ? "處理中 / Working" : status;
  const elapsed = /^(\d+h(?:\s*\d+m)?(?:\s*\d+s)?|\d+m(?:\s*\d+s)?|\d+s)(?=\s*·|$)/.exec(match[2])?.[1];
  if (!elapsed) return "處理中 / Working";
  const tokens = /(?:^|·)\s*([↓↑]?\s*\d[\d,]*(?:\.\d+)?[kKmM]?\s+tokens?)\s*(?=·|$)/.exec(match[2])?.[1]?.trim();
  const verb = match[1] === "Compacting conversation" || SPINNER_VERBS.has(match[1]) ? match[1] : "Working";
  const lines = [...pane.matchAll(/^\s*([✶✻✳✽✢·∗*+✦])\s*(.+?)(?:…|\.\.\.)\s*\(([^)\n]+)\)/gm)];
  const original = lines.reverse().find((line) => line[2] === match[1] && line[3] === match[2]);
  return `${original?.[1] ?? "✶"} ${verb}… (${elapsed}${tokens ? ` · ${tokens}` : ""})`;
}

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
          : activityFeedText(
            pane,
            Boolean(opts.supervisor.get(sessionKey)?.relayPending),
            watchers.get(chatId)?.mode === "working",
          );
        const safeStatus = nativeStatus(status, pane ?? "");
        const verb = /^✶ (.+?)… \(/.exec(status)?.[1];
        const statusLine = verb && (verb === "Compacting conversation" || SPINNER_VERBS.has(verb))
          ? safeStatus : `· ${safeStatus.replace(/^[✶✻✳✽✢·∗*+✦]\s*/, "")}`;
        const text = event ? `${statusLine}\n  ⎿ ${formatToolProgress(event)}` : statusLine;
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
