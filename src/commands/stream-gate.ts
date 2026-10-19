type StreamSettings = {
  discord: { streamOptOut?: string[] };
  telegram: { streamOptOut?: string[] };
};

/**
 * Whether a chat gets the live activity card while its lane works.
 *
 * On by default for Discord and Telegram: a chat already reached a lane through
 * its platform's gate, and a turn with no card shows only the generic "still
 * active" notice. `<platform>.streamOptOut` switches it off for chats whose
 * members should not see the lane's working text (task names, subagent
 * descriptions). A thread follows its parent, because its id cannot be
 * pre-listed in settings. Mattermost has no card.
 */
export function streamEnabledFor(
  settings: StreamSettings,
  chatId: string,
  parentId: string | undefined,
  target: "discord" | "telegram" | "mattermost",
): boolean {
  if (target === "mattermost") return false;
  const optOut = (target === "discord" ? settings.discord.streamOptOut : settings.telegram.streamOptOut) ?? [];
  const ids = parentId ? [chatId, parentId] : [chatId];
  return !ids.some((id) => optOut.includes(id));
}
