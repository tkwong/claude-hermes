type StreamSettings = {
  discord: { streamChannels?: string[]; streamByDefault?: boolean };
  telegram: { streamChannels?: string[] };
};

/**
 * Whether a chat gets the live activity card while its lane works.
 *
 * Discord is on by default: every Discord chat a lane answers is already gated
 * by listenChannels / channelDirectories, and a turn with no card shows only
 * the generic "still active" notice. Telegram stays opt-in — its groups carry
 * third parties and editMessageText is flood-limited. A thread inherits its
 * parent's opt-in, because its id cannot be pre-listed in settings.
 */
export function streamEnabledFor(
  settings: StreamSettings,
  chatId: string,
  parentId: string | undefined,
  target: "discord" | "telegram" | "mattermost",
): boolean {
  if (target === "mattermost") return false;
  if (target === "discord" && settings.discord.streamByDefault !== false) return true;
  const listed = target === "discord" ? settings.discord.streamChannels : settings.telegram.streamChannels;
  const ids = parentId ? [chatId, parentId] : [chatId];
  return ids.some((id) => (listed ?? []).includes(id));
}
