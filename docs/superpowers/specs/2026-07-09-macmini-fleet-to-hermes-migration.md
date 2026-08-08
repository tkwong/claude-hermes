# MacMini project-agent fleet → hermes-broker migration analysis

- **Date:** 2026-07-09
- **Author:** Claude (hermes Discord lane) with Benjamin Wong
- **Status:** Draft analysis — pending decisions (§6). Not yet an approved spec.
- **Source:** `benjamins-mac-mini` @ `100.95.225.124` (Tailscale), macOS 26.5.1
- **Target:** `hermes-broker` (this repo, `feat/broker-poc`), currently deployed on the MacBook Air

---

## 0. Update (2026-07-09) — this is a multi-user TEAM system, not Benjamin's personal agents

Benjamin clarified (with a Telegram screenshot): **each project is a team workspace.** A
Telegram *group* per project holds multiple real human collaborators + that project's Claude
agent bot. Evidence: the "Husky Data pipeline Ops" group (3 members) shows **Kelvin Chan** (a
non-Benjamin human) telling the bot "Deploy now please", the bot streaming a live activity feed
(`❄️ Channeling… 1m17s · ↓5.5k tokens`), then confirming a Snowflake deploy. Other live team
groups: Project Gum Verification, Project Gum — Drafting, KT Fund Application 2026, VTC Funding
Proposal, NextAds Ops, Husky Data pipeline Ops. 170 unread / daily use.

This reshapes the migration:

- **Interaction is group-based, not DM** ("佢地好小 DM 個 bot"). The bot is an active member of
  each team group and **replies to all group messages** (not just @-mentions) — see the
  screenshot where "Deploy now please" (no @-mention) gets a response.
- **State migration is the #1 priority, not an afterthought.** Each project folder holds the
  *team's* accumulated knowledge, and each group holds a long chat history. Both must migrate
  intact. This is the highest-risk, highest-value part of the whole job.
- **Where it runs is settled: the mini.** Real teams depend on it 24/7; the Air sleeps. So the
  migration is **"upgrade the mini's hand-rolled tmux supervisor to the hermes broker, in
  place"** — NOT relocate to the Air. Keep the groups, bots, per-project cwd + MCP + knowledge
  + history where they are; swap the supervision layer underneath.
- **Routing recommendation flips to multi-bot (§5B), tentatively.** Each team already knows and
  trusts its own named bot (`Husky Data Ops`, `KT Fund 2026 Agent`, …). Collapsing to one shared
  hermes bot changes every team's UX and mixes contexts. `group → cwd` via `groupDirectories`
  still applies, but the broker should own **one telegram token per group** (5B). The counter-
  argument is Benjamin's standing simplicity bar ([[design-simplicity-over-protection]]): one bot
  is less code; teams just re-add a new bot once. **Open — awaiting his call.**
- **Two migration gotchas surfaced:**
  1. Migrated lanes need `telegram.respondToAllGroupMessages: true` per group — otherwise
     hermes' default group etiquette (reply only when @-mentioned) silences bots the teams rely on.
  2. Access must widen from "Benjamin only" (`allowedUserIds = [188021034]`) to **group
     membership** — every collaborator in an allowed group must reach the bot. This is the
     multi-user access question in [[hermes-multiuser-design]], now concrete.
- **Per-project MCP differs per team** and is preserved naturally: each lane is
  `claude --channels` in the project cwd, so it inherits that project's `.claude/settings.json`
  MCP set.

The subsystem mapping (§4), approaches (§5), and phased plan (§7) below remain valid; read them
through this team-workspace lens, and treat §7-P3 (state) as the critical path.

---

## 1. TL;DR

The MacMini "telegram channel system" is a **homegrown per-project Claude + Telegram
agent fleet** — effectively the architectural *predecessor* of hermes-broker. Both run
the exact same core primitive: a long-lived `claude --channels plugin:telegram` session
per project, in tmux, billed against the subscription.

Migrating = **folding the ~8 project agents into a single hermes broker as per-cwd
lanes.** hermes already re-implements almost all of the fleet's machinery (supervision,
wedge recovery, per-cwd routing, durable inbox) and does it *more robustly*. The real
work is four decisions, not a big rebuild:

1. **Routing/identity** — collapse the 8 BotFather bots into one hermes bot (plays to
   hermes' existing `groupDirectories` + topic-keyed lanes), or teach hermes multi-bot.
2. **Where hermes runs** — the always-on mini, or the Air (which sleeps).
3. **Per-agent state migration** — each agent's `CLAUDE.md`, memory, and message history.
4. **Which supervisor-only features to keep** — credential broker, cross-bot RPC, `/fleet`.

**Recommended path:** run hermes **on the mini**, one bot, per-project **group/topic → cwd**
via `groupDirectories`, migrate state per-cwd, pilot one low-risk agent, then cut the rest
over and retire the tmux supervisor + old bots + legacy python hermes. Lane model → `fable-5`
for cost (8+ persistent `opus-4.8 --effort xhigh` sessions is the expensive part today).

---

## 2. Source system — the MacMini fleet

### 2.1 What's running

~10 persistent sessions, all identical shape:

```
claude --channels plugin:telegram@claude-plugins-official \
  --dangerously-skip-permissions --model claude-opus-4-8 --effort xhigh \
  --disallowed-tools AskUserQuestion \
  --append-system-prompt "You run as a no-TTY background daemon … never AskUserQuestion …"
```

Each session = one **project agent**, each paired with its own `bun … telegram/0.0.6 start`
gateway (so **one telegram-plugin gateway per session**, not shared).

### 2.2 The 8 managed agents (from `supervisor-manifest-v1.md`)

| Telegram bot | project role |
|---|---|
| `@BenjaminOpenclawConfigBot` (work) | NextAds Ops, infra, dev tooling |
| `@BenjaminWorldQuantBot` | WorldQuant signal R&D (runs a `claude -p` alpha loop too) |
| `@BenjaminKTFund2026Bot` | KT Fund 2026 admin / paralegal |
| `@BenjaminContentSkillsBot` | brand / blog / LinkedIn / Husky / DI |
| `@BenjaminFundingProposalBot` | grant drafting (Cassidy) |
| `@BenjaminResearchPaperBot` | OSF preregistration, paper drafting |
| `@BenjaminGumVerificationBot` | hardware procurement, doc verification |
| `@BenjaminSupervisorRuntimeBot` | the supervisor itself |

Remote peers on **separate servers** (out of scope for a mini migration):
`@BWBybitBot`, `@BW_polymarketHFTBot`.

### 2.3 The supervisor (`project-agent-supervisor-runtime`)

A long-lived Claude daemon that orchestrates the fleet. Key machinery in `scripts/`:

- **Fleet lifecycle:** `fleet-up.sh`, `respawn-fleet.sh`, `fleet-window.sh`, `fleet-send.sh`,
  `fleet-ping.py`, `move-agent.sh`, `ensure-tmux-supervisor.sh`,
  `migrate-daemon-to-tmux.sh` (they already migrated launchd → tmux — hence the `.disabled`
  plists).
- **Prompt / wedge handling:** `prompt-bridge.py`, `prompt-alert-watch.py`,
  `auto-confirm-prompts.py`, `tmux-pane-watch.py`.
- **Per-project bot provisioning:** `create-husky-bot.py`, `create-gum-drafting-bot.py`,
  `create-*-group.py`, `setprivacy-*`, `botfather-disable-privacy.py`,
  `list_botfather_bots.py`, `delete_botfather_bots.py`, `migrate-keychain.sh`
  (bot tokens live in the macOS Keychain).
- **Subscription routing:** `cliproxy-*` (mint / probe / shipper / smoke) — a CLI proxy layer.

Config: `project-agent-supervisor/config/supervisor.yaml` — global defaults
(`model: opus`, `effort: xhigh`, `permission_mode: bypassPermissions`,
`channels_plugin: plugin:telegram@…`, `dm_policy: allowlist`, owner tg id `188021034`).

Supervisor RPC capabilities (`supervisor-manifest-v1.md`): distress relay (wedge rescue),
credential broker (Cloudflare token mint → Keychain), cross-bot context broker (queries each
bot's `messages.db`, relays handoffs), `/fleet` status, `launchctl kickstart` of siblings,
`[BOT-RPC v1]` envelope protocol, audit trail (`messages.db` + rate-limited DM mirror),
`/fleet pause` kill switch.

### 2.4 Also present

- **`ai.hermes.gateway`** launchd agent → a **separate, live GPT-5.5 agent** at
  `~/.hermes` (`hermes_cli.main gateway run`; `config.yaml` → `model.default: gpt-5.5`,
  provider custom, `base_url: …cliproxy-twk.zeabur.app/v1`; own `SOUL.md`, toolsets
  `hermes-cli`/`computer_use`). **NOT** part of the Claude team fleet and **not** to be
  touched by this migration — different model, different purpose (Benjamin's general Hermes
  agent). (Corrected 2026-07-09 — earlier draft wrongly called it a droppable legacy daemon.)

---

## 3. Target system — hermes-broker

One supervised **broker** owns a single Discord gateway + single Telegram gateway, a durable
SQLite inbox, and fans inbound over AF_UNIX to **N thin per-lane MCP shims**, each glued to
one `claude --channels` REPL. Protections already shipped: wedge-self-heal, restart-storm
breaker, connection-count watchdog, reply-SLA (agent-aware), egress watchdog, suspend-grace.

Routing primitives relevant to this migration (verified in source):

- **Single telegram bot token** — `config.ts:56`: `telegram: { token, allowedUserIds,
  groupDirectories: {}, respondToAllGroupMessages, streamChannels }`. **One bot, not multi-bot.**
- **`groupDirectories`** — map a Telegram group/chat → a working directory (cwd). The
  Telegram twin of Discord's `channelDirectories` (`config.ts:57`).
- **Topic-keyed lanes** — session keys are `thread:telegram:<topicId>`
  (`runner.session-key.test.ts`), so each Telegram **topic** already routes to its own lane.
- Per-cwd isolation is the unit of a lane (per `2026-07-09-hermes-multiuser-design.md`):
  channel/group/topic → cwd → lane with that project's MCP + memory + `CLAUDE.md`.

**Implication:** the "one bot, per-project group/topic → cwd" model is *already most of the
way built* in hermes. Multi-bot is the part that would need real new code.

---

## 4. Subsystem mapping (have / partial / gap)

| MacMini subsystem | hermes equivalent | verdict |
|---|---|---|
| N× `claude --channels plugin:telegram` sessions | per-cwd broker lanes | ✅ **hermes better** (durable inbox, self-heal) |
| tmux supervisor (fleet-up / respawn / pane-watch) | broker + launchd + wedge-self-heal | ✅ have, hardened |
| prompt-bridge / auto-confirm-prompts | `bypassPermissions` + `--disallowed-tools AskUserQuestion` + reply-SLA | ✅ have |
| distress relay (wedge rescue) | wedge-self-heal + breaker + conn-count watchdog | ✅ **hermes better** |
| per-project BotFather bot (8 tokens) | single bot + `groupDirectories` / topics | ⚠️ **UX change** (or multi-bot code if kept) |
| routing = "which bot you DM" | `groupDirectories` + `thread:telegram:<topic>` keys | ✅ have (config) |
| model `opus --effort xhigh` (all agents) | per-lane model → `fable-5` | ⚠️ confirm per-channel model wiring |
| credential broker (CF mint → Keychain) | none | ❌ **gap** — keep supervisor for it, or drop |
| cross-bot context broker (query `messages.db`, relay) | none (lanes are isolated) | ❌ **gap** — drop or re-implement as a skill |
| `/fleet` status / `/status_all` | `/peek`, `/watch`, feed-v2 | ✅ partial |
| audit trail (`messages.db` + DM mirror) | durable inbox + activity feed | ✅ partial |
| `cliproxy-*` subscription routing | broker runs interactive subscription sessions natively | ✅ have (obviated) |
| python `~/.hermes` gateway (`ai.hermes.gateway`) | **separate live GPT-5.5 agent, unrelated** | ⛔ out of scope — leave running |
| remote peers (bybit, polyhft — other servers) | — | out of scope |

Net: **~70% is already covered and more robust in hermes.** The genuinely new items are the
routing/identity choice and the two supervisor-only brokers (credential, cross-bot).

---

## 5. Migration approaches

### 5A. One bot + per-project group/topic → cwd  — **RECOMMENDED**

One hermes telegram bot. Each project becomes either a **group** (mapped via
`groupDirectories`) or a **topic** in one group (`thread:telegram:<topic>` → cwd). Retire the
8 BotFather bots.

- **Pros:** aligns with hermes' existing design → **mostly config, little new code**; one
  gateway not eight (less RAM, one poll loop); single allowlist; unified feed.
- **Cons:** UX change — Benjamin stops DMing `@BenjaminHuskyBot` and instead uses one bot with
  a project per group/topic. Need to recreate the group/topic layout once.

### 5B. Multi-bot broker (preserve per-bot UX)

Teach the broker to own **multiple telegram tokens**, each bound to a lane. Keep all 8 bots.

- **Pros:** zero change to how Benjamin addresses agents; drop-in.
- **Cons:** real new code (multi-gateway lifecycle, per-bot allowlist, N poll loops); more
  moving parts — cuts against the "one mechanism per failure class" bar in memory.

### 5C. Lift-and-shift (minimal change)

Don't consolidate. Just move/keep the tmux fleet as-is and bolt hermes on beside it.

- **Pros:** least effort now. **Cons:** doesn't actually migrate — keeps the fragile ad-hoc
  supervisor Benjamin is trying to move *off*. Not recommended.

---

## 6. Open decisions (need Benjamin)

1. **Routing/identity model** — 5A (one bot + groups/topics, rec) vs 5B (multi-bot)?
2. **Where does the consolidated hermes run** — the **mini** (always-on, 24/7; the reason the
   fleet lives there) or the **Air** (sleeps)? Strong lean: **the mini.**
3. **Scope** — all 8 agents? include the currently-`.disabled` ones? confirm remote peers
   (bybit/polyhft) stay independent.
4. **Supervisor-only features** — keep the credential broker + cross-bot RPC (as a residual
   supervisor lane, or re-implemented as a hermes skill), or drop them?
5. **Model** — `fable-5` for the migrated lanes (cost) vs keep `opus` for specific agents
   (e.g. worldquant R&D)?

---

## 7. Phased plan (once §6 is decided)

- **P0 — decide** §6 (this doc).
- **P1 — host** hermes on the chosen box (if the mini: deploy broker + launchd, migrate the
  telegram token + allowlist). Keep the Air's personal hermes untouched or fold in.
- **P2 — routing** create per-project groups/topics; write the `groupDirectories` map
  (`husky → ~/Projects/husky`, `worldquant → …`, etc.).
- **P3 — state** migrate each agent's `CLAUDE.md`, memory, and (optionally) `messages.db`
  history into its lane cwd. Move Keychain bot secrets only for whatever survives.
- **P4 — pilot** cut over one low-risk agent (e.g. `research-paper`), validate end-to-end
  (inbound → lane → reply, wedge recovery, feed), then migrate the rest in a batch.
- **P5 — decommission** stop the tmux supervisor, `.disabled` → removed, delete retired
  BotFather bots, unload `ai.hermes.gateway` (legacy python). Set lane model to `fable-5`.
- **Keep** (if §6.4 = keep) a single residual supervisor lane for credential/cross-bot duties,
  or file them as hermes skills.

---

## 8. Risks

- **Always-on host:** if hermes stays on the Air and it sleeps, the fleet goes dark — this is
  the single biggest correctness risk. Decide §6.2 first.
- **State loss:** per-agent memory/history is the irreplaceable part. Snapshot each
  `~/.claude/channels/telegram-<agent>/data/messages.db` before cutover.
- **UX muscle memory:** 5A changes how Benjamin reaches each agent; worth a short adjustment.
- **Feature gaps:** credential broker + cross-bot RPC have no hermes equivalent — an explicit
  keep/drop call, not a silent loss.
- **Model downgrade:** `fable-5` is cheaper but weaker; keep `opus` for genuinely hard agents
  (worldquant) if quality matters there.
- **Concurrent-session collision:** the mini already runs live agents — do the cutover from a
  single driver to avoid clobbering (per `multi-session-branch-collision` memory).
```
