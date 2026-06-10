# hermes-broker

> A multi-session Claude broker: long-running, **subscription-billed** Claude Code sessions — one "lane" per Discord/Telegram channel, in tmux, behind an AF_UNIX broker.

> **Diverged from [sypsyp97/claude-hermes](https://github.com/sypsyp97/claude-hermes)** (itself a fork of [moazbuilds/claudeclaw](https://github.com/moazbuilds/claudeclaw)). MIT. The base Hermes daemon, Telegram/Discord bridges, SQLite state engine, and memory layer are inherited; this fork adds the broker + per-lane channel-shim and re-points the Discord message path off the metered `claude -p` per-message path.

> 🇨🇳 [中文 README](README.zh.md)

## What this is

hermes-broker keeps a **persistent interactive `claude` session alive per channel** instead of spawning a metered `claude -p` subprocess per message. Each channel maps to a "lane": a long-running `claude --channels` REPL in its own tmux session, billed against your Max/Pro **subscription** rather than the per-token API meter.

One supervised **broker** (the existing Hermes daemon) owns the single Discord gateway, routing, allowlist, and a **durable SQLite inbox**. It fans inbound messages over an AF_UNIX socket to **N thin per-lane MCP channel-shims**, each glued to exactly one `claude` REPL. A crash in one lane never deafens the others; every inbound is persisted, ack'd, deduped, and replayable. You can `tmux attach` into any lane to watch it live.

The metered `claude -p` path is still there, behind the `discord.useBrokerSessions` flag (one-flip rollback).

See [docs/broker-design.md](docs/broker-design.md) for the architecture rationale and [docs/broker-operations.md](docs/broker-operations.md) for how the deployed system runs (launchd, logs, inbox recovery, the egress security model, the single-flight + wedge-self-heal protections).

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

The setup wizard walks you through model, heartbeat, Telegram, Discord, and security; the daemon then runs in the background. Bun is the only runtime dependency — `start` will offer to install it for you if it's missing. Set `discord.useBrokerSessions: true` in `.claude/hermes/settings.json` to route Discord through the broker (default off = the metered `claude -p` path).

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
- **Scaffolder (`/claude-hermes:new`):** `new job <name>`, `new skill <name>`, or `new prompt <name>` writes a template file with sensible frontmatter so you don't hand-craft YAML. Runs as a CLI too: `bun run src/index.ts new job my-job --schedule "0 9 * * *"`.
- **Self-evolution (`bun run scripts/evolve.ts`):** opt-in local tool that takes a task body (CLI arg or stdin or Discord/Telegram message), asks your local Claude to implement it, runs the full verify pipeline, and commits on green / `git restore`s on red. Small-step, verify-gated, journal-everything discipline. Human-triggered, not a cron — the verify gate is the safety net.

### Communication
- **Telegram:** text, image, and voice (whisper.cpp or any OpenAI-compatible STT endpoint).
- **Discord:** DMs, server mentions/replies, slash commands (`/start`, `/reset`), voice messages, image attachments, and reaction feedback.
- **Time-aware messages:** prefixes help the agent reason about delays and daily patterns.
- **Real-time status sinks:** task progress is streamed back to whoever triggered it — Discord reactions, Telegram typing indicators, or terminal lines — so long-running `evolve` runs or heartbeat turns aren't silent.

### Discord channel policies
The daemon auto-routes channels by name:
- **`listen-*` / `ask-*`** — free-response mode; the bot replies without needing an @mention.
- **`deliver-*`** — delivery-only, no interactive replies (use for broadcasts).
- **Server channels** — default: per-channel-user memory, reply on mention/reply only.
- **DMs** — default: per-user memory, reply to every message.
- **Manual override:** per-channel `channel_policies` rows in SQLite win over the name-based default.

### Multi-session lanes (Discord)
With `useBrokerSessions` on, each channel/thread gets its own long-running **tmux lane** (a persistent `claude --channels` session) via the broker:
- **Independent lanes:** a channel/thread maps to one lane; a crash in one never deafens the others.
- **Parallel processing:** different lanes don't block each other.
- **Auto-create + cold-start:** the first inbound to a new channel/thread spawns its lane; an idle-reaped or recycled lane cold-starts on the next message (the durable inbox replays the unanswered prompt).
- **Self-healing:** a lane whose shim loses the broker socket is detected (stale pong while its tmux is alive) and recycled automatically; a second daemon can't steal a live broker's socket (single-flight).
- **Attachable:** `tmux attach -t hermes-workspace-<hash>-<rand>` to watch a lane live.

With the broker off, the metered path keeps the per-message session model. See [docs/broker-design.md](docs/broker-design.md) and [docs/broker-operations.md](docs/broker-operations.md) for the lane model; [docs/MULTI_SESSION.md](docs/MULTI_SESSION.md) covers the upstream per-thread routing.

### Reliability and control
- **Agentic model routing:** classify each turn as `planning` (→ Opus) or `implementation` (→ Sonnet) by keyword/phrase. Modes are fully configurable in `settings.json`; disable to pin a single model.
- **Model fallback:** if the primary model hits a rate limit, automatically retry on a backup model (prefer GLM for provider diversity).
- **Security levels:** four tool-access tiers, all headless (no permission prompts):
  - `locked` → `Read`, `Grep`, `Glob` only; scoped to project dir.
  - `strict` → everything except `Bash`, `WebSearch`, `WebFetch`; scoped to project dir.
  - `moderate` → all tools; scoped to project dir.
  - `unrestricted` → all tools, no directory scoping.
- **Skill auto-promotion:** after ≥20 runs in a 7-day window with ≥85% success rate, a candidate skill is promoted to `active`. If success drops below 70% in the rollback window after promotion, it demotes back to `shadow`. Thresholds live in `src/learning/config.ts` and are tunable.
- **Evolve safety guards:** the self-edit subagent's system prompt is always prefixed with hard rules — no `git stash`, no branch switching, no `--no-verify`, no force push, no writes outside the cwd. The guards live in `prompts/EVOLVE_GUARDS.md` with a conservative inline fallback so they can never go silent.
- **Crash-safe daemon registry:** `~/.claude/hermes/daemons.json` uses atomic tmp-write + rename, so a SIGKILL mid-write can't wipe the registry.
- **Parent-daemon protection:** `/stop`, `/stop-all`, and `/clear` invoked from inside a daemon's own Claude child never kill the daemon that's running them.
- **Rate-limit retries:** Discord reaction PUTs go through a shared `discordApi` helper that honors `Retry-After` on 429s instead of silently dropping.

## Memory

Three layers, stable to volatile:

- **Identity** — `prompts/{SOUL,IDENTITY,USER}.md` + project `CLAUDE.md` + per-workspace overrides in `.claude/hermes/memory/`. Byte-identical across turns so the CLI's prompt cache stays warm.
- **Episodic** — `state.db` logs every successful turn to a `messages` table; FTS5 for search, a small importance heuristic + recency/relevance score for ranking.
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
