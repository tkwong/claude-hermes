---
description: Show Telegram bot status and manage global session
---

Show the Telegram bot integration status. Check the following:

1. **Configuration**: Read `.claude/hermes/settings.json` and report whether
   `telegram.token` is **set or unset** — never print the token or any prefix
   of it. Show `allowedUserIds`.

2. **Global Session**: Read `.claude/hermes/session.json` and show:
   - Session UUID (first 8 chars)
   - Created at
   - Last used at
   - Note: This session is shared across heartbeat, cron jobs, and Telegram messages.

3. **If $ARGUMENTS contains "clear"**: Delete `.claude/hermes/session.json` to reset the global session. Confirm to the user. The next run from any source (heartbeat, cron, or Telegram) will create a fresh session. If any chat is served by a broker lane, warn that clearing this file does not reset that lane.

4. **Running**: Check if the daemon is running by reading `.claude/hermes/daemon.pid`. The Telegram bot runs in-process with the daemon when a token is configured.

5. **Broker lanes**: Telegram chats can also be routed to long-lived broker
   lanes instead of the shared session — see `/claude-hermes:discord` for how
   the two paths differ, and `docs/broker-operations.md` for the full model.

Format the output clearly for the user.
