# hermes-broker

> A multi-session Claude broker: long-running, **subscription-billed** Claude Code sessions — one "lane" per Discord/Telegram channel, in tmux, behind an AF_UNIX broker.

> **Diverged from [sypsyp97/claude-hermes](https://github.com/sypsyp97/claude-hermes)** (itself a fork of [moazbuilds/claudeclaw](https://github.com/moazbuilds/claudeclaw)). MIT. The base Hermes daemon, Telegram/Discord bridges, SQLite state engine, and memory layer are inherited; this fork adds the broker + per-lane channel-shim and re-points the Discord message path off the metered `claude -p` per-message path.

> 🇨🇳 [中文 README](README.zh.md)

## What this is

hermes-broker keeps a **persistent interactive `claude` session alive per channel** instead of spawning a metered `claude -p` subprocess per message. Each channel maps to a "lane": a long-running `claude --channels` REPL in its own tmux session, billed against your Max/Pro **subscription** rather than the per-token API meter.

One supervised **broker** (the existing Hermes daemon) owns the single Discord gateway, routing, allowlist, and a **durable SQLite inbox**. It fans inbound messages over an AF_UNIX socket to **N thin per-lane MCP channel-shims**, each glued to exactly one `claude` REPL. A crash in one lane never deafens the others; every inbound is persisted, ack'd, deduped, and replayable. You can `tmux attach` into any lane to watch it live.

The metered `claude -p` path is still there, behind the `discord.useBrokerSessions` flag (one-flip rollback).

See [docs/broker-operations.md](docs/broker-operations.md) for how the deployed system actually runs — launchd, logs, inbox recovery, the egress security model, the single-flight and wedge-self-heal protections. The original design rationale is archived at [docs/archive/2026-06-10-broker-design-phase0.md](docs/archive/2026-06-10-broker-design-phase0.md) (historical: it describes the system before it was built).

## How it differs from claude-hermes

| | hermes-broker | claude-hermes (upstream) |
| --- | --- | --- |
| Message path | persistent interactive `claude --channels` session per channel | one `claude -p --resume` subprocess per message |
| Billing | subscription (Max/Pro) — long-lived interactive session | metered / API-billed per message |
| Session lifetime | long-running "lanes" in tmux, attachable, restartable per-lane | spawned and torn down per turn |
| Transport | AF_UNIX broker + per-lane stdio MCP channel-shim | direct `Bun.spawn` of the CLI |
| Delivery durability | durable SQLite inbox (`pending`→`delivered`→`answered`), de-dup, ordered replay | in-process, no cross-restart replay |
| Failure isolation | per-lane; broker is the only always-up component | per-subprocess, no shared gateway |
| Egress | single broker-owned path, gated by `assertBrokerEgressAllowed` (allowlist + lane ownership) | direct `sendMessage` from the runner |
| Scheduling | broker-owned rows that survive lane recycle and daemon restart | in-session timers, lost on restart |
| Tool access | lanes run in permission-bypass mode (see [Access control](#access-control)) | four configurable `security.level` tiers |

Everything else — the Telegram/Discord bridges, heartbeat, cron, the auto-promoting skills pipeline, the memory layer, the verify-gated self-evolution loop — is inherited from claude-hermes and works as documented below. No web dashboard; the Telegram and Discord bridges are the only interfaces.

## Install

This fork (the broker) is run **from source** — the broker + per-lane shim aren't in the upstream plugin. Clone and point Claude Code at the working tree:

```bash
git clone https://github.com/tkwong/hermes-broker.git
cd hermes-broker
bun install
bun run verify
```

```
/plugin marketplace add /absolute/path/to/hermes-broker
/plugin install claude-hermes@claude-hermes
/claude-hermes:start
```

The setup wizard walks you through model, heartbeat, Telegram, Discord, and security; the daemon then runs in the background. Bun is the only runtime dependency — `start` will offer to install it for you if it's missing.

Set `discord.useBrokerSessions: true` in `.claude/hermes/settings.json` to route Discord through the broker. The **default is `false`** (the metered `claude -p` path) so that upgrading can't silently change your billing — but the broker is the point of this fork, and every deployment it was built for runs with it on. Read the rest of this README as describing `useBrokerSessions: true` unless a section says otherwise.

If you previously ran the upstream Claw daemon in this workspace, the first `start` migrates `.claude/claudeclaw/` → `.claude/hermes/` once and then leaves the legacy directory untouched as a safety net.

### Vanilla claude-hermes (no broker)

For the upstream agent without the broker, install from the Claude Code plugin marketplace instead:

```
/plugin marketplace add sypsyp97/claude-hermes
/plugin install claude-hermes@claude-hermes
/claude-hermes:start
```

Then point Claude Code at the working tree:

```
/plugin marketplace add /absolute/path/to/claude-hermes
/plugin install claude-hermes@claude-hermes
```

## Features

### Automation
- **Heartbeat:** periodic check-ins with configurable intervals, quiet hours, and editable prompts. The heartbeat prompt can be an inline string or a file path; edits take effect without restarting the daemon.
- **Cron jobs:** timezone-aware schedules for repeating or one-time tasks. Job files hot-reload every 30s — no daemon restart needed.
- **Persistent schedules (broker-owned):** a lane can register its own recurring duty with the `schedule_task` shim tool. Unlike a `/loop` or any in-session timer — which is bound to that `claude` process and dies on the next recycle or daemon restart — these are rows in the broker's inbox DB. They fire by injecting a synthetic inbound through the normal `sendInbound` path, so they get durable rows, UNIQUE de-dup, lazy lane cold-start, and ordered replay for free. Two spec forms: `every:<seconds>` (floor `MIN_EVERY_SECONDS` = 60, so a typo'd `every:5` can't become an injection hose) and `daily:HH:MM` (host-local). Each fire's message id is deterministic per slot (`sched:<id>:<next_fire_at>`), so two sweeps racing the same slot collapse onto one row; a schedule missed while the daemon was down fires exactly **once** on catch-up, never a burst. Managed with `list_schedules` / `cancel_schedule`. See `src/broker/schedules.ts`.
- **Scaffolder (`/claude-hermes:new`):** `new job <name>`, `new skill <name>`, or `new prompt <name>` writes a template file with sensible frontmatter so you don't hand-craft YAML. Runs as a CLI too: `bun run src/index.ts new job my-job --schedule "0 9 * * *"`.
- **Self-evolution (`bun run scripts/evolve.ts`):** opt-in local tool that takes a task body (CLI arg or stdin or Discord/Telegram message), asks your local Claude to implement it, runs the full verify pipeline, and commits on green / `git restore`s on red. Small-step, verify-gated, journal-everything discipline. Human-triggered, not a cron — the verify gate is the safety net.

### Communication
- **Telegram:** text, image, and voice (whisper.cpp or any OpenAI-compatible STT endpoint). Daemon-control slash commands (`/reset`, `/compact`, `/status`, `/peek`, `/watch`) are intercepted before the model rather than forwarded to it as chat text.
- **Discord:** DMs, server mentions/replies, voice messages, image attachments, and slash commands — `/start`, `/reset`, `/recycle`, `/model`, `/effort`, `/compact`, `/status`, `/context`, `/peek`, `/watch`, plus any skill exposed as a command.
- **Outbound reactions:** the bot can *emit* a reaction on a message (rate-limit aware — reaction PUTs honor `Retry-After` on 429s instead of silently dropping). It does **not** currently read reactions you add: the `GUILD_MESSAGE_REACTIONS` intent is requested but there is no `MESSAGE_REACTION_ADD` handler, so reactions are an output channel only.
- **Live activity feed (opt-in):** channels listed in `discord.streamChannels` get a live `⏳ <tool>` status line as the lane works, so a long turn isn't a silent typing dot. Read live from settings, so adding a channel takes effect without a restart. Threads inherit it via their parent.
- **Post-final working indicator:** when a lane replies `final` and then keeps working autonomously, one edit-in-place ⏳ status is posted and cleared when the work stops. `discord.workingIndicator`, default on.
- **Time-aware messages:** prefixes help the agent reason about delays and daily patterns.
- **Real-time status sinks:** task progress is streamed back to whoever triggered it — Discord reactions, Telegram typing indicators, or terminal lines — so long-running `evolve` runs or heartbeat turns aren't silent.

### Discord channel policies
The daemon auto-routes channels by name:
- **`listen-*` / `ask-*`** — free-response mode; the bot replies without needing an @mention.
- **`deliver-*`** — delivery-only, no interactive replies (use for broadcasts).
- **Server channels** — default: per-channel-user memory, reply on mention/reply only.
- **DMs** — default: per-user memory, reply to every message.
- **Manual override:** per-channel `channel_policies` rows in SQLite win over the name-based default.

### Multi-session lanes (Discord + Telegram)
With `useBrokerSessions` on, each channel/thread gets its own long-running **tmux lane** (a persistent `claude --channels` session) via the broker:
- **Independent lanes:** a channel/thread maps to one lane; a crash in one never deafens the others.
- **Parallel processing:** different lanes don't block each other.
- **Auto-create + cold-start:** the first inbound to a new channel/thread spawns its lane; an idle-reaped or recycled lane cold-starts on the next message (the durable inbox replays the unanswered prompt). Replay is capped at 48h so an abandoned backlog can't jam a cold-starting lane forever.
- **Threads as sub-tasks:** a lane can open a Discord thread with `create_thread`, and the thread becomes its own lane. Passing a `task` makes the new lane start on it immediately.
- **Self-healing:** a lane whose shim loses the broker socket is detected (stale pong while its tmux is alive) and recycled automatically.
- **Idle reap:** `discord.idleReapMinutes` (default 60, `0` disables) kills an idle lane's session; it cold-starts on the next message.
- **Attachable:** `tmux attach -t hermes-workspace-<hash>-<rand>` to watch a lane live.

**Lane tools** (the per-lane MCP shim, `src/shim/channel-shim.ts`): `reply`, `progress`, `create_thread`, `recall_memory`, `fetch_history`, `list_lanes`, `workflow_watch`, `schedule_task`, `list_schedules`, `cancel_schedule`. `reply` is the *only* egress path — plain assistant text never reaches the channel.

With the broker off, the metered path keeps the per-message session model. The upstream per-thread routing model it replaced is archived at [docs/archive/MULTI_SESSION.md](docs/archive/MULTI_SESSION.md).

### Search and recall
- **Message mirror:** broker traffic is mirrored live into the lane's own `messages` table with `(origin, origin_id)` provenance, so a message written live and the same message replayed by a later backfill collapse to one row instead of doubling up. Best-effort by construction — a mirror failure is logged and swallowed, never surfaced into the send path.
- **`recall_memory`:** searches durable memory plus past conversations in the lane's own project/channel, across sessions.
- **`fetch_history`:** reads back recent conversation from the broker's own message log — no platform API call, same behavior on Discord and Telegram. Scoped to the calling lane (fail-closed) and page-capped.
- **FTS5 with a `trigram` tokenizer:** the default `unicode61` tokenizer does not segment CJK, so Chinese search returned nothing. Migration `006_messages_trigram.sql` rebuilds the index on `trigram`; queries shorter than 3 characters fall back to `LIKE`. Search terms are quoted as literal fts5 phrases (`asPhrase`, `src/state/fts.ts`) so that `-`, `:` and `*` in a query stay data instead of becoming operators — an unquoted `broker-poc` used to fail with `no such column: poc`.

### Reliability and control
- **Agentic model routing:** classify each turn as `planning` (→ Opus) or `implementation` (→ Sonnet) by keyword/phrase. Modes are fully configurable in `settings.json`; disable to pin a single model.
- **Per-lane model/effort overrides:** `settings.model` and `settings.effort` are global — every lane runs at the same tier. `/model` and `/effort` write a per-cwd override to `.claude/hermes/lane-overrides.json` (deliberately not `settings.json`, which the daemon owns), keyed by the lane's cwd and read back at spawn time. A channel with no `channelDirectories` mapping shares the daemon-cwd lane, so overriding it moves every other unmapped channel too — that's the existing isolation model, not a new wrinkle.
- **Lane model fallback:** `settings.fallback.chain` is a list of **real model ids**, tried in order when the primary is overloaded or blocked. Written with the ids you actually want — including non-Anthropic ones served through `laneApi` — and translated at spawn time into the `fallbackModel` / `modelOverrides` pair Claude Code understands. Without it, an org-wide Anthropic block takes every lane on every machine down at once. Spawn-time config: a recycle applies it.
- **`laneApi`:** optionally routes broker lanes through an Anthropic-compatible proxy. Both `baseUrl` and `keychainService` are required; the token is read from the macOS keychain at spawn time and is **never** stored in settings. Absent = lanes run direct subscription OAuth.
- **Gateway single-flight (token-scoped):** the broker's socket probe is *cwd*-scoped, so it cannot see a second daemon running the same bot token from a different directory — which produced duplicate replies and stale-registry mutes. `src/broker/gateway-lock.ts` keys the lock by hashed **token** in a cwd-independent location, so both daemons resolve the same lock file; a stale lock left by a dead pid is reclaimed.
- **Gateway deaf-sweep:** a one-way-deaf socket still heartbeats, ACKs, and can POST, so every local signal says healthy. Every `discord.gatewaySweepMinutes` (default 10) the daemon asks the REST API whether a watched channel holds an allowlisted message the gateway never dispatched; a hit is recovered *and* forces a fresh IDENTIFY.
- **Restart-storm brake:** both watchdogs recover by `process.exit(1)` so launchd respawns a clean daemon — correct for a *transient* wedge, catastrophic when the root cause survives a restart (launchd has no give-up-after-N). `src/broker/restart-guard.ts` persists exit timestamps to disk (an in-memory counter would always read zero) and, past a cap in a rolling window, refuses to exit: better a known-degraded daemon the operator is told about than an infinite fleet-killing loop.
- **Degraded-daemon escalation:** when the brake holds the daemon up in a broken state, the alert must not travel over the subsystem that is broken. `src/broker/degraded-alert.ts` writes a **sentinel file first and always** (no network, so it cannot be taken out by the failure it reports), then tries **Telegram before Discord** (different host, `Connection: close`, no shared pooled socket), and logs every channel's outcome. Nothing is swallowed — a silently-`.catch(() => {})`'d alert is what turned one outage into seven hours.
- **Orphan-lane reconcile:** on boot the broker rebinds its socket, which leaves shims from a prior broker reconnect-looping and their tmux sessions holding real `claude` processes — double-counting against your session limit. The reconcile pass kills unadoptable tmux sessions from a previous broker, and a later sweep mops up orphans that never re-hello'd.
- **Trust seed:** a cold-spawned lane whose cwd Claude Code has never seen lands on the interactive "Is this a project you trust?" menu. A lane has no TTY, so nothing presses a key: the shim never says hello and the watchdogs respawn straight back into the same dialog. `--dangerously-skip-permissions` does **not** cover this — trust is stored per project in `~/.claude.json`, not in the permission mode. Mapping a cwd into `channelDirectories` / `groupDirectories` *is* the operator's trust decision, so those cwds (and only those) are pre-seeded.
- **Connect watchdog:** `discord.connectTimeoutSeconds` (default 120, min 30) is how long a freshly-spawned lane has to say hello before the boot counts as failed. It must be generous enough to cover resuming a multi-MB transcript while a compact runs — a tighter bound killed legitimately-booting lanes mid-resume.
- **Idle context relief:** a long-lived lane whose context is nearly full and that has been idle for `contextRelief.idleMs` (default 3h) gets a distill inbound (flush what matters to memory) followed by a session **reset** — a fresh id, because a recycle's `--resume` would just reload the bloated context. Rate-limited by `minGapMs` (default 24h).
- **Autocompact thrash detection:** when Claude Code's own "Autocompact is thrashing" banner appears, relief is *not* triggered (a thrashing lane is busy compacting and cannot answer a distill). Instead the operator is alerted (`thrashAlert`), and a lane thrashing continuously for `thrashResetMs` (default 10min, `0` = alert-only) is auto-reset to a fresh session — the only thing that breaks the loop. Any owed reply is replayed against the fresh context, so the lane answers instead of needing a hand rescue.
- **Skill auto-promotion:** after ≥20 runs in a 7-day window with ≥85% success rate, a candidate skill is promoted to `active`. If success drops below 70% in the rollback window after promotion, it demotes back to `shadow`. Thresholds live in `src/learning/config.ts` and are tunable.
- **Evolve safety guards:** the self-edit subagent's system prompt is always prefixed with hard rules — no `git stash`, no branch switching, no `--no-verify`, no force push, no writes outside the cwd. The guards live in `prompts/EVOLVE_GUARDS.md` with a conservative inline fallback so they can never go silent.
- **Crash-safe daemon registry:** `~/.claude/hermes/daemons.json` uses atomic tmp-write + rename, so a SIGKILL mid-write can't wipe the registry.
- **Parent-daemon protection:** `/stop`, `/stop-all`, and `/clear` invoked from inside a daemon's own Claude child never kill the daemon that's running them.

### Access control

**Read this before exposing a lane to anyone but yourself.**

- **`security.level` — four tool-access tiers, all headless (no permission prompts):**
  - `locked` → `Read`, `Grep`, `Glob` only; scoped to project dir.
  - `strict` → everything except `Bash`, `WebSearch`, `WebFetch`; scoped to project dir.
  - `moderate` → all tools; scoped to project dir.
  - `unrestricted` → all tools, no directory scoping.

  ⚠️ **These tiers apply to the metered `claude -p` path only.** `buildSecurityArgs` (`src/runner.ts`) is called from the metered runner and nowhere else. **Broker lanes are spawned with `--dangerously-skip-permissions` unconditionally** (`src/broker/sessions.ts`) and never consult `settings.security`. If you are running `useBrokerSessions: true` — the deployment this fork exists for — setting `level: "locked"` constrains nothing. Treat a lane as full shell access on the host.

- **Allowlists:** `discord.allowedUserIds` / `telegram.allowedUserIds` are the real gate on who can talk to the daemon at all. Discord snowflakes exceed `Number.MAX_SAFE_INTEGER`, so ids are read from the raw settings text rather than through `JSON.parse`, which silently rounds them.
- **Per-user lane ACL:** `discord.userLanes` / `telegram.userLanes` map a user id → the list of lane cwds they may reach. Absent = unscoped; present = fail-closed to that list, enforced against the *resolved* channel cwd. This governs **which lane a person can reach — not what that lane can do.** Because lanes still spawn in bypass mode and `security.allowedTools` is global, scoping an outsider to one lane still hands that lane full Bash on the host. Tightening that is separate, unfinished work (`src/user-lanes.ts`).
- **Egress:** every outbound message goes through the single broker-owned path gated by `assertBrokerEgressAllowed` (allowlist + lane ownership). A lane cannot post into a channel it does not own.

## Memory

Three layers, stable to volatile:

- **Identity** — `prompts/{SOUL,IDENTITY,USER}.md` + project `CLAUDE.md` + per-workspace overrides in `.claude/hermes/memory/`. Byte-identical across turns so the CLI's prompt cache stays warm.
- **Episodic** — `state.db` logs every successful turn to a `messages` table; FTS5 for search, a small importance heuristic + recency/relevance score for ranking. Broker lanes additionally mirror their live traffic into the same table (see [Search and recall](#search-and-recall)).
- **Runtime digest** — every Claude invocation injects a deterministic digest from `state.db` into the appended system prompt, so fresh sessions proactively see recent durable facts plus compact snippets from prior persisted conversations.
- **Primitives** — four opt-in or human-gated pieces, all wired into the runtime:
  - Labeled memory blocks in `.claude/hermes/memory/blocks/` land in the system prompt as `<block:NAME>…</block>`.
  - A scratchpad at `.claude/hermes/memory/agent/` with the six-op protocol (`view / create / strReplace / insert / del / rename`).
  - A nightly `Dream` pass digests old messages and dedupes `MEMORY.md`. Gated by `settings.memory.dreamCron`.
  - Learned skills live under `.claude/hermes/skills/<name>/`. Candidate capture is on by default and records the real tool trace from each successful turn unless `settings.learning.captureCandidateSkills` is explicitly set to `false`; only when *you* mark one `active` does it get mirrored into `.claude/skills/hermes_<name>/` where the spawned agent can see it.

## Verify pipeline

`bun run verify` runs five stages and any failure is fatal:

```
typecheck → lint → unit → smoke → integration
```

The self-evolution loop only commits a change if all five are green; otherwise it `git restore`s and starts a fresh journal entry. Use `bun run verify --fast` for the inner loop (typecheck + unit).

## Development

```bash
bun run typecheck   # tsc --noEmit
bun run lint        # biome check src tests scripts
bun run fmt         # biome format --write
bun test src        # unit tests
bun test tests/smoke
bun test tests/integration
```

Design specs live in `docs/superpowers/specs/`, operational notes in `docs/notes/`, and superseded documents in `docs/archive/`.

## License

MIT — see [LICENSE](LICENSE).

## Acknowledgements

Diverged from [sypsyp97/claude-hermes](https://github.com/sypsyp97/claude-hermes) — the direct base for everything except the broker + per-lane channel-shim. claude-hermes in turn started as a fork of [moazbuilds/claudeclaw](https://github.com/moazbuilds/claudeclaw); the shared-name files that remain (Telegram + Discord bridges, voice transcription, cron/heartbeat scaffolding) were rewritten from scratch against the test suite.

The self-evolve cadence (small step, verify-gated, journal-everything) is lifted from [yologdev/yoyo-evolve](https://github.com/yologdev/yoyo-evolve).

The memory layer borrows ideas from several open-source agent-memory projects:
- **Labeled blocks** with per-slot budgets — [Letta](https://github.com/letta-ai/letta) (formerly MemGPT).
- **Six-op agent scratchpad protocol** (`view / create / strReplace / insert / del / rename`) — Anthropic's [`memory_20250818`](https://platform.claude.com/docs/en/agents-and-tools/tool-use/memory-tool) tool shape.
- **Dream-style offline consolidation** (digest, dedupe, invalidate) — [Honcho](https://github.com/plastic-labs/honcho).
- **`(SKILL.md + description + trajectory)` skill library with FTS retrieval** — [Voyager](https://github.com/MineDojo/Voyager)'s skill library pattern.
- **Importance · recency · relevance scoring** — the Stanford Generative Agents paper ([Park et al., 2023](https://arxiv.org/abs/2304.03442)).
- **Episodic + semantic split, with FTS5 as the retrieval backbone** — echoes [Zep](https://github.com/getzep/zep) and [mem0](https://github.com/mem0ai/mem0), minus the graph / vector store.
