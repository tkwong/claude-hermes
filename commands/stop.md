---
description: Stop the heartbeat daemon
---

Stop the heartbeat daemon by running:

```bash
bun run ${CLAUDE_PLUGIN_ROOT}/src/index.ts --stop
```

Report the output to the user.

If broker lanes are enabled (`discord.useBrokerSessions: true`), note that
stopping the daemon also takes down every live lane — each channel's long-lived
Claude process and its in-memory context go with it. Queued inbound messages
survive in the durable inbox and are replayed when the daemon comes back.
