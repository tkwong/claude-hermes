---
description: Show recent heartbeat logs
---

Show recent heartbeat daemon logs. Use `$ARGUMENTS` to filter or limit results.

1. **List log files**: List files in `.claude/hermes/logs/` sorted by modification time (newest first).

2. **Filter**: If `$ARGUMENTS` contains a job name (e.g. "heartbeat", "example"), only show logs matching that name. If it contains a number, show that many recent logs. Default to showing the 5 most recent logs.

3. **Display**: For each log file, read and display its contents with a clear header showing the filename and timestamp.

If `.claude/hermes/logs/` doesn't exist or is empty, tell the user there are no logs yet.

**Broker lanes log elsewhere.** A lane is an interactive Claude process in a
tmux window, not a logged one-shot run, so nothing about it appears in
`.claude/hermes/logs/`. To see a lane, attach to its window
(`tmux list-windows -t hermes`, then `tmux capture-pane -p -t hermes:<window>`);
the daemon's own log is `.claude/hermes/logs/daemon.log`.
