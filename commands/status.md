---
description: Show heartbeat daemon status
---

Show the current status of the heartbeat daemon. Check all of the following:

1. **Daemon process**: Read `.claude/hermes/daemon.pid` and check if the process is alive with `kill -0 <pid>`. Report whether the daemon is running or stopped.

2. **Countdowns**: Read `.claude/hermes/state.json` and show the time remaining until each next run (heartbeat and jobs). Calculate the countdown from the current time.

3. **Configuration**: Read `.claude/hermes/settings.json` and show the current settings (heartbeat interval, prompt, enabled status).

4. **Jobs**: List all `.md` files in `.claude/hermes/jobs/` and show their name and schedule.

5. **Broker lanes** (only if `discord.useBrokerSessions` is true in settings):
   - Check whether `.claude/hermes/broker.sock` exists — that socket is the
     broker's front door.
   - List the live lanes with `tmux list-windows -t hermes` (each window is one
     channel's lane); report the count and any window that is missing.
   - Report unanswered inbound rows from the durable inbox:
     `sqlite3 .claude/hermes/hermes.db "select status, count(*) from inbox group by status"`.
     Rows stuck in `delivered` mean a lane took a message and never replied.

Format the output clearly for the user. If broker lanes are off, say so rather
than reporting the lane section as empty.
