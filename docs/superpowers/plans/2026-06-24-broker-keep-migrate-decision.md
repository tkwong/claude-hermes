# Hermes broker — keep vs migrate, post Claude Tag

**Date:** 2026-06-24
**Trigger:** Anthropic shipped [Claude Tag](https://www.anthropic.com/news/introducing-claude-tag) on 2026-06-23 — the official "always-on Claude in a chat channel" product. Benjamin's question: *they did the thing we wanted to do; can we learn from how they did it, since we're fragile?*
**Scope:** keep-vs-migrate decision analysis, grounded in a code-level read of the broker + the public facts about Tag. (No standalone deep-research harness — Tag is a closed product, the announcement + press are the only primary sources, folded in below.)

---

## TL;DR / recommendation

1. **Do not migrate *to* Tag.** It is Slack-only, Enterprise/Team-billed, and *hosted* — it cannot run Claude Code in your local repos with your local MCP fleet. Migrating to it means abandoning the actual use case (Discord + Telegram + local-cwd agent + full MCP + cheap). Reject.
2. **Do treat Tag as proof** that the **async-task + durable-memory** model is the robust way to put Claude in a channel — and that it's exactly the model that *dissolves* our whole wedge / mute / reconnect / replay bug class.
3. **The real fork is internal:** keep the **persistent-attached-REPL-per-channel** execution model, or refactor to **async-task-per-mention**. Tag is the second; we are the first.
4. **Non-obvious finding:** we already own ~90% of what an async model needs — deterministic session UUID + `--resume` + durable inbox. The persistent **tmux REPL** is the single component that generates the entire fragility class. Drop it and ~3k of the ~4k LOC of recovery glue retires by construction.
5. **This direction matches your own standing design bar** ("simplicity over protection; one mechanism per failure class"). The current 11-watchdog stack is the opposite of that bar — it is the cost of committing to persistent-attached.
6. **⚠️ Decisive constraint (see §0, added after Benjamin's correction):** the clean async path needs `claude -p`, but **`-p` / headless is API-metered, *not* covered by the flat Claude subscription** — and "cheap" is a core hermes win. hermes runs *interactive* sessions precisely to stay on the flat rate. So **async-via-`-p` is off the table on cost**, and the only subscription-safe async (short-lived interactive) is a wash. **Net: keep persistent-attached** — the fragility is the rent for the subscription arbitrage. Revisit only if Anthropic brings headless under the subscription, or Tag expands beyond Slack.

---

## 0. ⚠️ The decisive constraint — subscription billing

*(Added 2026-06-24 after Benjamin's correction. This overrides the lean-toward-async tone of §3–8 below; those sections remain as the contingency plan.)*

The clean async story in §3–8 assumed each message runs `claude --resume <uuid> -p <msg>`. **It does not hold:** `claude -p` / headless bills against the **metered API**, not the flat Claude subscription. hermes deliberately runs *interactive* `claude` sessions in tmux because **interactive login = subscription flat-rate** — that is the entire reason for the resident-session design. "Cheap" is one of hermes's three core wins; async-via-`-p` would turn every message into per-token API spend and **destroy it**.

**Consequence:** to stay on the subscription you must run Claude in **interactive mode**, which means a resident (or at least pty-bound) session — i.e. the persistent-attached model. The watchdog stack is therefore **not** a free architectural choice; it is **the rent paid for the subscription arbitrage**.

**The only subscription-preserving "async" variant** is *short-lived interactive* sessions — spawn an interactive `claude` per message in a pty, feed it via the shim, capture the reply, exit. But that:
- still needs the **shim + reply-capture IPC** (interactive output is a TUI; the MCP shim is how you extract a clean reply) — so it does **not** delete the shim layer;
- pays **full cold-start every message** (TUI + MCP load);
- **re-incurs the interactive-renderer hazards on every turn** — the 2026-06-24 TUI-prompt wedge was exactly an interactive-mode failure — instead of once per lane.

It deletes only the *keep-alive* watchdog family (heartbeat / wedge / conn-count / reconnect / idle-reap / suspend-grace), since there's no held session to babysit — but trades it for per-message cold-start + per-message interactive risk. **Net: a wash, plausibly worse.**

**Revised bottom line: keep persistent-attached.** Revisit only on an external trigger: Anthropic brings headless/automation under the subscription, or Tag expands beyond Slack to Discord/TG.

---

## 1. What Claude Tag is (and what it proves)

| Attribute | Claude Tag |
|---|---|
| Surface | Slack only (replaces "Claude in Slack"; old app retired 2026-08-03) |
| Availability | Beta, Claude **Team / Enterprise** plans |
| Model | Opus 4.8 |
| Execution model | **Async task**: `@Claude` → decompose → run with granted tools → post result to thread. Can **schedule tasks + work hours/days** with nobody in the conversation. |
| Continuity | **Per-channel memory** that accumulates over time — *not* a held-open session |
| Multiplayer | **One** shared Claude per channel; anyone picks up where the last left off |
| Isolation | Separate Claude identities scoped per channel / tools / data; memories stay bounded |
| Controls | Token-spend caps (org + channel), full audit log (every action + requesting user) |

**What it proves for us:** continuity does **not** require a live attached process. Tag's teammate is *persistent in identity + memory, ephemeral in execution*. Every message is a fresh task; the "always there" feeling comes from durable memory, not from a socket that must stay up. That is the architectural lesson — and it's the inverse of how we built hermes.

## 2. Why "migrate to Tag" is a non-starter

- **Wrong surface.** Slack only. Your surfaces are Discord + Telegram. Tag serves neither.
- **Wrong capability.** Tag is *hosted*. It gets "tools and data sources" an admin grants — hosted connectors. It does **not** spawn `claude` in `~/Projects/foo`, edit files, run bash, or load your ~20 local MCP servers (Gmail, browser, opencli, n8n, safari…). That local-agent power *is* hermes's reason to exist.
- **Wrong billing.** Enterprise/Team per-seat vs your Claude subscription.

So Tag is not a replacement — it's a **reference architecture**. We steal the pattern, not the product.

## 3. The real fork — two execution models

```
PERSISTENT-ATTACHED (hermes today)        ASYNC-TASK-PER-MENTION (Tag-style)
─────────────────────────────────        ──────────────────────────────────
1 tmux + 1 live `claude` REPL per         no held process; each inbound spawns
  channel, held open indefinitely           `claude --resume <uuid> -p <msg>`,
                                             runs, posts reply, exits
continuity = the live in-context REPL     continuity = --resume the on-disk
                                             transcript (+ memory)
liveness = AF_UNIX socket + 10s ping/     liveness = the task either exits 0 or
  pong + reconnect + 11 watchdogs            it doesn't; no socket to wedge
```

The entire wedge / mute-shim / conn-count / reconnect / replay-jam family exists **only** because of the left column — a long-lived socket between the broker and a live shim that can degrade in a dozen ways while still looking alive. The right column cannot have those bugs: there is no persistent socket and no held session to go mute.

> Fresh evidence (today, 2026-06-24): the new **interactive-TUI-prompt wedge** — Claude Code's own fullscreen upsell popped mid-session and froze a no-TTY lane for 30 min, missed by pong + conn self-heal. That is failure mode **N** of the persistent-attached model, surfacing weeks into a stabilization campaign. A one-shot `claude -p` task does not sit in an interactive renderer waiting to be wedged by an upsell.

## 4. Trade table

| Dimension | Keep (persistent-attached) | Migrate-internal (async-task) |
|---|---|---|
| Wedge/mute/reconnect bug class | **Inherent**; defended by 11 watchdogs | **Gone by construction** |
| Glue LOC to maintain | ~4,020 prod (sessions 1337 + ipc 1277 + inbox 400 + restart 79 + shim 927) | ~900–1,100 est. (router + spawn-task + inbox + reply-capture) |
| Per-turn latency | **Warm** — REPL + MCP already loaded, ~instant | **Cold-start each turn** — claude boot + MCP load, seconds |
| Mid-conversation follow-up | Natural (REPL is live) | Needs explicit **queue-vs-interrupt** handling per channel |
| Long autonomous task (hrs/days) | Awkward (ties up the lane) | **Native** (Tag's headline feature) |
| Streaming "progress" feel | Easy (live session) | Possible via headless stream-json, but more plumbing |
| Continuity | Live full context | `--resume` transcript — we already have this |
| Alignment with your design bar | ✗ stacked protective layers | ✓ one mechanism per failure class |
| Risk to ship | Zero (running now) | Real (it's a v2 rewrite) |

## 5. Non-obvious finding — we already own the async continuity primitives

The hard part of an async model is *not* losing the conversation. We already solved that for a different reason (surviving idle-reap/restart):

- **Deterministic session UUID** per `sessionKey` — `sessionUuidFor()` (`src/sessions.ts:1315`), SHA256 of the key.
- **`--resume <uuid>`** when the transcript exists on disk — `claudeSessionExists()` (`src/sessions.ts:1333`), else `--session-id`.
- **Durable inbox** with dedup + replay — `inbox.ts`, `replayFor()` in `src/ipc.ts:565`.

An async lane is literally: read next inbound → `claude --resume <uuid> -p <content>` in the channel's cwd → capture the reply → mark answered. The continuity machinery is **reused unchanged**; the *supervision* machinery is what disappears.

## 6. What async deletes vs what it costs

> **⚠️ Read §0 first.** This LOC-deletion estimate assumes headless `claude -p`. Because `-p` is API-metered (not subscription), the subscription-preserving variant is *short-lived interactive*, which **keeps the shim + reply-capture IPC** and deletes only the keep-alive watchdog family — a smaller cut, paid for with per-message cold-start. The numbers below are the `-p` ceiling, not the realistic figure.

**Retires (est. ~3k LOC):**
- `ipc.ts` (1,277) — AF_UNIX server, hello/replay handshake, heartbeat ping/pong, egress ordering → **mostly gone** (a thin reply capture remains).
- `sessions.ts` (1,337) — lane state machine, spawn/recycle/backoff/breaker/sweep/idle-reap/suspend-grace → **mostly gone** (one small spawn-task fn remains).
- `restart-guard.ts` (79) — self-exit storm brake → gone (no persistent fleet to babysit).
- `channel-shim.ts` (927) — boot-race buffer, pong, reconnect → **gone or much thinner**.

**Keeps:** `inbox.ts` (durable inbound + dedup), the UUID/resume continuity, the Discord/TG gateway + routing + allowlist.

**Real costs to design for (this is not a free win):**
1. **Cold-start latency** every message (claude boot + MCP load). Mitigate with a tiny warm pool, or just accept seconds for chat.
2. **Concurrency / interrupt.** If a task is mid-run and a new message arrives, decide queue-vs-interrupt per channel — the REPL gives this for free today.
3. **Streaming.** A live REPL streams progress naturally; headless needs stream-json plumbing to keep the "typing…" feel.

These three are the entire engineering surface of the migration. They are well-understood and bounded — unlike the open-ended whack-a-mole of new wedge classes.

## 7. Cheap steals from Tag even if we keep

Additive, low-risk, worth doing regardless of the fork:
- **Per-channel token-spend caps** (Tag has org + channel level). We have none — one runaway lane can burn budget unbounded.
- **Action audit log** (every action + requesting user). Useful for a multi-user channel.
- Per-channel memory/data isolation — we already get this via `sessionKey` + cwd; just confirm boundaries.

## 8. Reconciliation with the layer-rationalization doc

[`2026-06-22-layer-rationalization-analysis.md`](./2026-06-22-layer-rationalization-analysis.md) concluded *"keep all 11 mechanisms; don't collapse working mechanisms preemptively."* **That is still correct — within the persistent-attached model.** While you're on the left column, the 11 watchdogs are genuinely complementary and cutting any one reintroduces a race. This doc operates one level up: it questions the *column itself*. Both hold simultaneously — don't trim watchdogs while persistent-attached; but the larger win is leaving persistent-attached, after which most watchdogs are unnecessary by construction rather than by deletion.

## Recommendation (restated, post billing-constraint)

- **Keep persistent-attached.** The subscription arbitrage forces interactive-resident sessions; the watchdog stack is the rent. Async-via-`-p` would be cleaner but is API-metered (§0), and the subscription-safe short-lived-interactive variant is a wash.
- **Highest-leverage fragility reduction that stays inside the model:** reduce the **held-lane count** — fewer resident sessions = less to babysit = fewer wedge opportunities. Plus the cheap Tag-steal of an **action audit log**. (Per-channel token caps matter less under a flat subscription, but are still worth it for rate-limit hygiene.)
- **Do not** pursue an execution-model migration unless an external trigger flips §0: headless brought under the subscription, or Tag expands to Discord/TG.
- The async design in §3–8 stays on file as the **contingency plan** — the continuity primitives (UUID + `--resume` + inbox) are already in place, so it would be fast to build *if* that trigger ever fires.

---

### Appendix — load-bearing facts (file:line)

**Hermes (persistent-attached, proven):**
- One long-lived interactive `claude` per `sessionKey` in tmux, reused per message: `src/sessions.ts:4`, `ensureSession()` warm-lane check `src/sessions.ts:806`.
- IPC hello/bind/replay: `src/ipc.ts:517`, `src/ipc.ts:565`.
- Heartbeat 10s ping / 3-miss recycle: `src/ipc.ts:1102`.
- Continuity: `sessionUuidFor()` `src/sessions.ts:1315`, `--resume` `src/sessions.ts:1333`.
- Watchdog stack (8 classes / 11 mechanisms): inventoried in `2026-06-22-layer-rationalization-analysis.md`.
- Prod glue ≈ 4,020 LOC; +2,066 test LOC.

**Claude Tag (closed product — announcement + press):**
- Async task + per-channel durable memory; schedules + runs hours/days unattended.
- Slack only; Team/Enterprise beta; Opus 4.8; old Claude-in-Slack retired 2026-08-03.
- One shared Claude per channel; token-spend caps (org + channel); full audit log.
- Sources: [Anthropic announcement](https://www.anthropic.com/news/introducing-claude-tag), VentureBeat, TechCrunch, Fortune (2026-06-23).
