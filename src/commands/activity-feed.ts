import type { MessageSource } from "../broker/inbox";
import { paneUpstreamBlock, parsePaneStatus, truncateSurrogateSafe } from "../broker/transcript-activity";

export function activityFeedText(pane: string, waitingForUser = false, afterReply = false): string {
  if (waitingForUser) return "等緊你回應 / Waiting for you";
  const displayPane = pane.replaceAll("／", "/");
  const native = parsePaneStatus(displayPane);
  if (native) return /[A-Za-z0-9_-]{24,}/.test(native) ? "處理中 / Working" : native;
  const captions = [...displayPane.matchAll(/^\s*[✶✻✳✽✢·∗*+✦]\s*([A-Z\u{4e00}-\u{9fff}][a-zA-Z0-9\u{4e00}-\u{9fff} #_/-]{0,79})(?:…|\.\.\.)\s*\((?:deep in thought|still thinking) with (?:low|medium|high|xhigh|max) effort\)/gmu)];
  const caption = captions.at(-1)?.[1];
  if (caption) return /[A-Za-z0-9_-]{24,}/.test(caption) ? "處理中 / Working" : `處理中 / Working: ${caption}`;
  const block = paneUpstreamBlock(pane);
  if (block) {
    const reason = {
      "rate-limit": "等候服務額度 / service rate limit",
      auth: "服務登入需要處理 / authentication required",
      "no-auth": "服務憑證不可用 / credentials unavailable",
      overload: "服務繁忙 / service overloaded",
      "stream-drop": "上游連線中斷，自動重試中 / connection dropped, retrying",
      "safety-refusal": "安全檢查拒絕，唔會自動重試 / safety refusal, no automatic retry",
      protocol: "連線協定出錯 / protocol error",
      unknown: "服務或工具出錯 / service or tool error",
    }[block.kind];
    return `遇到阻礙 / Blocked: ${reason}`;
  }
  // No spinner on screen = Claude Code is idle at its prompt: no model call and no
  // foreground tool. Mid-turn that usually means a background task (Bash, Monitor,
  // subagent) has not reported back yet; after the final reply it means done.
  // "Progress not observed" read as an error (Benjamin 2026/10/20), so name the state.
  return afterReply ? "閒置 / Idle" : "閒置，未覆 / Idle, reply pending";
}

export interface ActivityFeedTransport {
  post(chatId: string, text: string): Promise<string>;
  edit(chatId: string, messageId: string, text: string): Promise<unknown>;
  del(chatId: string, messageId: string): Promise<unknown>;
}

type FeedOwner = "native" | "working" | "pending" | "progress" | "automatic";
type FeedContent = {
  source: MessageSource;
  progress?: string;
  activity?: { text: string; owner: Exclude<FeedOwner, "progress"> };
};

function render(content: FeedContent): string {
  if (!content.progress) return truncateSurrogateSafe(content.activity?.text ?? "", 1900);
  const progress = `⏺ ${truncateSurrogateSafe(content.progress, 1250)}`;
  return content.activity
    ? `${progress}\n${truncateSurrogateSafe(content.activity.text, 600)}`
    : progress;
}

export function createActivityFeed(forSource: (source: MessageSource) => ActivityFeedTransport) {
  // `buried`: newer messages have landed below the card since it was posted, so an
  // in-place edit would update a message the user has scrolled past. The next flush
  // reposts it at the bottom (post the new one first, then delete the old one).
  const messages = new Map<string, { id: string; source: MessageSource; text: string; buried?: boolean }>();
  const contents = new Map<string, FeedContent>();
  const inFlight = new Set<string>();
  const generations = new Map<string, number>();

  async function flush(chatId: string): Promise<boolean> {
    if (inFlight.has(chatId)) return false;
    inFlight.add(chatId);
    try {
      while (true) {
        const content = contents.get(chatId);
        if (!content) return false;
        const text = render(content);
        const source = content.source;
        const entry = messages.get(chatId);
        if (entry?.text === text && !entry.buried) return true;
        const generation = generations.get(chatId) ?? 0;
        const transport = forSource(source);
        if (entry?.buried) {
          let id: string;
          try {
            id = await transport.post(chatId, text);
          } catch {
            return false; // keep the old card (still buried) — the next flush retries
          }
          if ((generations.get(chatId) ?? 0) !== generation) {
            await transport.del(chatId, id).catch(() => {});
          } else {
            messages.set(chatId, { id, source, text });
          }
          await forSource(entry.source).del(chatId, entry.id).catch(() => {});
          continue;
        }
        try {
          if (entry) {
            await transport.edit(chatId, entry.id, text);
            if ((generations.get(chatId) ?? 0) === generation) {
              // Mutate rather than replace: a bump() that landed during the edit
              // set `buried` on this same object and must survive it.
              const current = messages.get(chatId);
              if (current === entry) entry.text = text;
              else messages.set(chatId, { id: entry.id, source, text });
            }
          } else {
            const id = await transport.post(chatId, text);
            if ((generations.get(chatId) ?? 0) !== generation) {
              await transport.del(chatId, id).catch(() => {});
            } else {
              messages.set(chatId, { id, source, text });
            }
          }
        } catch {
          if ((generations.get(chatId) ?? 0) === generation) messages.delete(chatId);
          return false;
        }
      }
    } finally {
      inFlight.delete(chatId);
    }
  }

  async function status(chatId: string, text: string, source: MessageSource, owner: FeedOwner = "native"): Promise<boolean> {
    const content = contents.get(chatId) ?? { source };
    content.source = source;
    if (owner === "progress") content.progress = text;
    else content.activity = { text, owner };
    contents.set(chatId, content);
    return flush(chatId);
  }

  async function clear(chatId: string, owner?: FeedOwner): Promise<void> {
    const content = contents.get(chatId);
    if (owner !== undefined) {
      if (!content) return;
      if (owner === "progress") delete content.progress;
      else if (content.activity?.owner === owner) delete content.activity;
      else return;
      if (content.progress || content.activity) {
        await flush(chatId);
        return;
      }
    }
    generations.set(chatId, (generations.get(chatId) ?? 0) + 1);
    contents.delete(chatId);
    const entry = messages.get(chatId);
    messages.delete(chatId);
    if (entry) await forSource(entry.source).del(chatId, entry.id).catch(() => {});
  }

  async function clearAll(): Promise<void> {
    const chats = new Set([...contents.keys(), ...messages.keys(), ...inFlight]);
    await Promise.all([...chats].map((chatId) => clear(chatId)));
  }

  /** A newer message landed in this chat: move a live card back to the bottom. */
  async function bump(chatId: string): Promise<boolean> {
    const entry = messages.get(chatId);
    if (!entry) return false;
    entry.buried = true;
    return flush(chatId);
  }

  async function move(from: string, to: string): Promise<void> {
    if (from === to) return;
    const content = contents.get(from);
    const clearing = clear(from);
    if (content) {
      contents.set(to, { ...content });
      await flush(to);
    }
    await clearing;
  }

  return { status, clear, clearAll, move, bump };
}

export function createProgressRouting(
  feed: ReturnType<typeof createActivityFeed>,
  gate: (sessionKey: string, chatId: string, text: string, publish: (target: string, clean: string) => Promise<void>) => Promise<void>,
) {
  const targets = new Map<string, string>();
  const generations = new Map<string, number>();
  let stopped = false;
  const target = (chatId: string) => targets.get(chatId) ?? chatId;

  function redirect(from: string, to: string): Promise<void> {
    const previous = target(from);
    targets.set(from, to);
    return feed.move(previous, to);
  }

  async function progress(sessionKey: string, chatId: string, text: string): Promise<void> {
    const generation = generations.get(chatId) ?? 0;
    await gate(sessionKey, chatId, text, async (destination, clean) => {
      if (stopped || (generations.get(chatId) ?? 0) !== generation) return;
      if (target(chatId) !== destination) await redirect(chatId, destination);
      if (stopped || (generations.get(chatId) ?? 0) !== generation) return;
      await feed.status(destination, clean, "discord", "progress");
    });
  }

  async function clear(chatId: string): Promise<void> {
    const chats = new Set([chatId, target(chatId)]);
    generations.set(chatId, (generations.get(chatId) ?? 0) + 1);
    for (const [from, to] of targets) {
      if (from !== chatId && to !== chatId) continue;
      generations.set(from, (generations.get(from) ?? 0) + 1);
      targets.delete(from);
      chats.add(from);
      chats.add(to);
    }
    await Promise.all([...chats].map((id) => feed.clear(id)));
  }

  async function stop(): Promise<void> {
    stopped = true;
    targets.clear();
    await feed.clearAll();
  }

  function resetTarget(chatId: string): Promise<void> {
    const previous = target(chatId);
    generations.set(chatId, (generations.get(chatId) ?? 0) + 1);
    targets.delete(chatId);
    // Same chat: a new message just landed under the card — repost it at the
    // bottom instead of editing it in place far up the channel.
    if (previous === chatId) return feed.bump(chatId).then(() => {});
    return feed.move(previous, chatId);
  }

  /** The lane posted a non-final message below the card: keep the card at the bottom. */
  function bump(chatId: string): Promise<void> {
    return feed.bump(target(chatId)).then(() => {});
  }

  return { progress, redirect, clear, target, stop, resetTarget, bump };
}
