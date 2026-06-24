# Hermes broker v2-lite — design spec

**Date:** 2026-06-24 · **Branch:** `feat/broker-poc`
**Status:** design LOCKED (brainstorm complete) — ready for `superpowers:writing-plans` → TDD
**Consolidates:** `docs/superpowers/plans/2026-06-24-broker-v2-lite-handover.md` (§0–§4) + the §6 open-question resolutions agreed with Benjamin (Discord, 2026-06-24) + the prompt-aware-bridge fold-in (`docs/2026-06-24-prompt-aware-bridge-handoff.md`).

---

## 1. Goal & scope

v2-lite shrinks the broker's fragility while staying on the flat Claude subscription (interactive `claude` in tmux, **NOT** metered `-p`). Four moves: idle-reap, cold-start safety, messaging-layer observability, and a single reply-SLA timer that subsumes the per-lane wedge watchdogs.

**Scope LOCKED to (i) + (ii); (iii) + own-LLM DEFERRED:**
- **(i) Status endpoint** — the broker egress speaks for itself (starting / stuck-restarting / session-died) so a failure is **visible + pokeable** instead of a silent mute.
- **(ii) Prompt relay** — on a wedge the broker surfaces any interactive prompt to the user and pipes the answer back, so a novel prompt (login / OAuth / trust-folder) is answerable instead of a permanent freeze.
- **Deferred (iii)** full output live-stream **+ own OpenAI/triage brain** — YAGNI; reintroduces metered cost / infra; cuts against the simplicity bar. The clean future path for (iii) is telemetry-from-the-transcript (no OTEL needed for the coarse case), added later if wanted.

## 2. Locked constraints
- KEEP persistent-attached interactive sessions (subscription flat-rate; `-p`/headless is API-metered — rejected).
- Cannot migrate to Claude Tag (Slack-only, hosted).
- **Standing bar (Benjamin): simplicity over protection; one mechanism per failure class.**
- TDD mandatory (red → green; full suite stays green, ~1373+ tests).

## 3. Core insight — ONE signal, two thresholds

A correctly-configured lane never legitimately sits at an interactive TUI prompt (real questions go through the `reply` tool; `AskUserQuestion` is `--disallowed-tools`). And the ground truth of "is the lane actually working" is **whether Claude Code is writing its session transcript** — `~/.claude/projects/<encoded-cwd>/<sessionUuidFor(sessionKey)>.jsonl`, appended incrementally (~5–30 s) on every assistant block / tool_use / tool_result.

⇒ **ONE signal — transcript-activity (last-write age) — drives BOTH wedge-detection and idle-detection:**

| Stale for | Meaning | Mechanism | Action |
|---|---|---|---|
| **5 min** + an unanswered inbox row | wedged (can't reply) | **reply-SLA** | relay-if-prompt / recycle-else |
| **4 h** + no pending work | idle | **idle-reap** | reap + cold-start on next msg |

This realizes "one mechanism per failure class": the same signal, two thresholds, covers wedged and idle. It also makes pong/conn pure belts (see §8).

## 4. reply-SLA (move 3d — folds in the prompt-aware bridge)

**Trip predicate (BOTH true):**
1. the session has an unanswered inbox row (`state IN ('pending','delivered')`), AND
2. its transcript has not been written for > **N = 5 min**.

- Signal = transcript-mtime. **NOT pong** (pong-but-mute is a confirmed wedge); **NOT egress-only** (egress is a subset of transcript writes — the transcript also catches silent tool runs).
- Only applies to `state=live` lanes. A cold-starting lane is governed by `connectTimeoutMs`, so a slow `--resume` does not trip the SLA.

**N = 5 min — justification:** raw inbox `created→answered` latency is useless for N (polluted by offline/overnight gaps: avg 13 h, max 7 d, 154/355 rows > 30 min). Clean reasoning: legit working turns are mostly ≤ 5 min; observed transcript flush-lag ~2 min mid-turn; and we enforce a ≥ ~5-min cadence (below). 5 min clears all three.

**Trip action (graduated):**
1. One-shot `tmux capture-pane -p | tail` on the lane.
2. **If an interactive-selector signature is present** (`❯ 1.`, `Enter to confirm · Esc to cancel`, `(y/n)`, `Press Enter to continue`, login prompts) → **(ii) relay**: post the prompt to the user (symbol-tagged ⚠️), feed the user's next reply back via `tmux send-keys`.
3. **Else (plain wedge, no selector)** → **recycle**. Fresh-vs-resume: if the transcript is **poisoned** (assistant `text` blocks containing `invoke name=` with zero real `tool_use` — the corruption mode) → mint `freshSessionId` (abandon transcript); else `--resume`.
4. Restart-storm guarded by the existing breaker / backoff.

**Cadence belt:** the lane system-prompt (`--append-system-prompt`) instructs: *if a turn will exceed ~4 min, emit a `progress` or an ack `reply`* to keep the transcript fresh — belt for the rare single > 5-min generation. (Language-neutral: the keep-alive is the `progress` IPC event / transcript write, not a particular phrase.)

## 5. idle-reap (move 3a — unified signal)
- Enable via `discord.idleReapMinutes = 240` (currently `0`/off in `start.ts`).
- **Reap predicate keys off transcript-activity (4 h stale), NOT `lastActivityAt`** — else an actively-working long autonomous job (triggered > 4 h ago, still running, no new user message) is reaped mid-run. *(writing-plans: verify what currently bumps `lastActivityAt`; switch/augment to transcript-mtime.)*
- On next message after reap → cold-start with `--resume`.
- **Cold-start cost on long transcripts is real** (lanes reach ~90 MB; `--resume` likely triggers heavy compaction). Mitigation: ship + (i) visible "⏳ starting"; **step-2 verification measures the worst-case (~90 MB) cold-start latency and tunes `connectTimeoutMs` (now 120 s) to cover it**; `recall_memory` carries durable continuity as the fallback.

## 6. (i) status endpoint (move 3c)
- The broker posts from its **own egress path** (works even when no session exists, e.g. mid-cold-start).
- **Symbol vocabulary, language-neutral** (Benjamin: don't attach to one language): ⏳ starting/working · 🔄 restarting · ⚠️ stuck · 💤 reaped · ⛔ spawn-failed.
- **Edit-in-place**: post a transient status, delete it when the real reply lands (track the status-message-id per pending row) — no channel clutter.
- **Debounce ~2–3 s**: only show "⏳ starting" if cold-start exceeds it (fast starts stay silent).

## 7. (ii) prompt relay
Implemented by the reply-SLA trip action (§4 step 2). Requires the lane to stay `tui:"default"` (already shipped, `2c240ad`) so `capture-pane` is scrape-safe (fullscreen/alt-screen breaks scraping).

## 8. What STAYS (not retired)
- **conn-count (`668d560`, ~30 s)** — keep as a cheap **fast belt** for socket-drop. reply-SLA covers the same case at 5 min (trips from receipt even on dead-socket-with-pending); conn-count's only residual value is the 30-s speed. **Retire it + the whole per-lane trio (heartbeat / wedge / conn-count) at step 5, behind evidence** that reply-SLA logs real catches — don't cut proven coverage while adding untested (v2-lite §5/§7).
- **fleet-IPC (`5b61af6`) + egress (`ee92411`) exit-watchdogs** — keep as-is. They guard whole-fleet / transport death, a **different failure class** reply-SLA structurally can't cover (reply-SLA needs the transport alive to even post "stuck").
- Cold-start spawn guards (connect-timeout, breaker, backoff, boot-race buffer, restart-storm brake) — keep (we cold-start more often now).

## 9. Roadmap (TDD; order matters)
1. **Cold-start safety** — TUI-upsell suppression: **DONE + committed** (`2c240ad`, verify-only).
2. **Enable + tune idle-reap** to 4 h (`idleReapMinutes=240`); key reap off transcript-activity (Q5); verify reap → next msg → cold-start `--resume` preserves the conversation; measure ~90 MB cold-start latency + tune `connectTimeoutMs`.
3. **(i) status endpoint** in broker egress — symbol vocab, edit-in-place, 2–3 s debounce (starting / spawn-fail / stuck-restarting / reaped).
4. **reply-SLA timer** on the inbox (transcript-activity, N=5 min) → trip action (relay-if-prompt / recycle-else, fresh-if-poisoned); add the cadence-belt line to the lane prompt.
5. **Retire the per-lane trio** (heartbeat / wedge / conn-count) — LAST, behind evidence reply-SLA + idle-reap cover their cases.

## 10. Implementation anchors *(approximate line refs — verify against current tree)*
- `src/broker/sessions.ts` — supervisor: `sweepOnce()` (~1080–1233), thresholds (~277–298), `recycleSession` (~910), `freshSessionId`/breaker half-open (~849–872), spawn argv + `--settings`/`--append-system-prompt` (~578–714), idle-reap branch (~1136–1148), `markActivity`/`lastActivityAt` (~1059), `sessionUuidFor` (~1325), `claudeSessionExists` (~1343).
- `src/broker/ipc.ts` — inbox owner + egress: `sendMessage`/reply routing (~667), `handleReply` → `markAnsweredThrough` (~674), the injected `recycleSession` callback. **The reply-SLA timer + (i) status posting live HERE** (ipc has both the inbox handle and the recycle callback).
- `src/broker/inbox.ts` — schema (`created_at`/`delivered_at`/`answered_at`, `state`), `replayFor`, `markAnsweredThrough`. Add an `unansweredSince(sessionKey)` helper.
- `src/commands/start.ts` (~815) — `idleReapMinutes` config wiring.
- `src/broker/sessions.test.ts` — fake-tmux harness (`makeSpawn`/`makeSup`), drive sweep with `sweepIntervalMs:0`. New tests inject a fake transcript-mtime + fake `capture-pane`/`send-keys` + fake clock.

## 11. Out of scope
- (iii) full output live-stream + own OpenAI brain (defer; telemetry-via-transcript is the future clean path).
- async-via `claude -p` (metered) and migrating to Claude Tag (Slack/hosted) — both rejected.
- Cutting watchdogs before reply-SLA is proven (negative EV).

## 12. Verification / open items for writing-plans
- What exactly bumps `lastActivityAt` today (Q5 wiring — switch/augment to transcript-mtime).
- Worst-case (~90 MB) cold-start `--resume` latency → the `connectTimeoutMs` value (Q3).
- The exact transcript path the broker computes per lane (`sessionUuidFor(sessionKey)` + cwd encoding); handle the brand-new-session no-file-yet case (boot grace).
- Inject a `transcriptActivityMs(sessionKey)` provider (+ a `capturePane`/`sendKeys` runner) so the supervisor/ipc stay unit-testable without real tmux or filesystem.
