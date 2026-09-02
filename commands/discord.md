---
description: Show Discord bot status and manage global session
---

Show the Discord bot integration status. Check the following:

1. **Configuration**: Read `.claude/hermes/settings.json` and report whether
   `discord.token` is **set or unset** — never print the token or any prefix of
   it. Show `allowedUserIds`, `listenChannels`, `statusChannelId`, and
   `useBrokerSessions`.

2. **Which path is serving Discord**:
   - `useBrokerSessions: true` → **broker lanes**. Each channel has its own
     long-lived Claude process (one tmux window per channel) and its own
     session. `session.json` is not used for those channels.
   - `useBrokerSessions` false or absent → **metered runs** against the shared
     global session below.

3. **Global Session** (metered path only): Read `.claude/hermes/session.json`
   and show:
   - Session UUID (first 8 chars)
   - Created at
   - Last used at
   - Note: shared across heartbeat, cron jobs, Telegram, and any Discord
     channel not served by a broker lane.

4. **If $ARGUMENTS contains "clear"**: Delete `.claude/hermes/session.json` to
   reset the global session. Confirm to the user, and warn them explicitly that
   this does **not** reset any broker lane — a lane keeps its own context until
   it is recycled.

5. **Running**: Check if the daemon is running by reading
   `.claude/hermes/daemon.pid`. The Discord bot runs in-process with the daemon
   when a token is configured; broker lanes run as separate `claude` processes
   the daemon supervises.

Format the output clearly for the user.
