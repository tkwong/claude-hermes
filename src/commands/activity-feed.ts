import type { MessageSource } from "../broker/inbox";

export interface ActivityFeedTransport {
  post(chatId: string, text: string): Promise<string>;
  edit(chatId: string, messageId: string, text: string): Promise<unknown>;
  del(chatId: string, messageId: string): Promise<unknown>;
}

type FeedOwner = "native" | "working" | "pending";

export function createActivityFeed(forSource: (source: MessageSource) => ActivityFeedTransport) {
  const messages = new Map<string, { id: string; source: MessageSource; text: string; owner: FeedOwner }>();
  const inFlight = new Map<string, FeedOwner>();
  const generations = new Map<string, number>();

  async function status(chatId: string, text: string, source: MessageSource, owner: FeedOwner = "native"): Promise<void> {
    if (inFlight.has(chatId)) return;
    const entry = messages.get(chatId);
    if (entry?.text === text) {
      entry.owner = owner;
      return;
    }
    inFlight.set(chatId, owner);
    const generation = generations.get(chatId) ?? 0;
    const transport = forSource(source);
    try {
      if (entry) {
        await transport.edit(chatId, entry.id, text);
        if ((generations.get(chatId) ?? 0) === generation) {
          messages.set(chatId, { id: entry.id, source, text, owner });
        }
      } else {
        const id = await transport.post(chatId, text);
        if ((generations.get(chatId) ?? 0) !== generation) {
          await transport.del(chatId, id).catch(() => {});
        } else {
          messages.set(chatId, { id, source, text, owner });
        }
      }
    } catch {
      if ((generations.get(chatId) ?? 0) === generation) messages.delete(chatId);
    } finally {
      inFlight.delete(chatId);
    }
  }

  async function clear(chatId: string, owner?: FeedOwner): Promise<void> {
    const entry = messages.get(chatId);
    if (owner !== undefined && (inFlight.get(chatId) ?? entry?.owner) !== owner) return;
    generations.set(chatId, (generations.get(chatId) ?? 0) + 1);
    messages.delete(chatId);
    if (entry) await forSource(entry.source).del(chatId, entry.id).catch(() => {});
  }

  async function clearAll(): Promise<void> {
    const chats = new Set([...messages.keys(), ...inFlight.keys()]);
    await Promise.all([...chats].map((chatId) => clear(chatId)));
  }

  return { status, clear, clearAll };
}
