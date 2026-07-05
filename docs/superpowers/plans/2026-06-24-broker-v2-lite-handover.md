# Hermes broker v2-lite — handover brief

> **For the next session:** This is a **self-contained handover** — you have NO prior conversation context, and everything you need is here. This is a *design brief at the right altitude for development*, not a finished execution plan: the **open questions in §6 are deliberately left open** for you to resolve (don't treat the author's guesses as locked). When you're ready to implement, resolve §6 first, then use `superpowers:writing-plans` to turn §4 into a bite-sized execution plan and `superpowers:test-driven-development` to build it.

**Date:** 2026-06-24 · **Branch:** `feat/broker-poc` · **Author handoff from:** the Discord broker-design thread (Benjamin + Claude)

---

## 0. One-paragraph summary

We are building **v2-lite** of the hermes broker: keep the current *persistent-attached interactive-session-per-channel* model (it's the only way to stay on the flat Claude subscription), but **shrink its fragility** by (a) not holding idle sessions — reap after ~4h idle and cold-start on the next message, (b) making cold-start safe, (c) surfacing session state to the user through the stable messaging layer instead of silently self-healing, and (d) collapsing the heartbeat/wedge/conn-count watchdog trio into a single **reply-SLA** timer. Net goal: fewer held lanes, fewer silent mutes, far less recovery glue — without leaving the subscription.

---

## 1. Background — locked decisions (do **not** relitigate)

- **Trigger:** Anthropic shipped [Claude Tag](https://www.anthropic.com/news/introducing-claude-tag) (2026-06-23) — the official Slack version of what hermes does.
- **LOCKED: keep persistent-attached; do NOT go async-via `claude -p`.** Reason: `claude -p` / headless is **API-metered, not covered by the flat Claude subscription**. hermes runs *interactive* `claude` in tmux precisely because interactive login = subscription flat-rate. "Cheap" is a core hermes win, so per-message `-p` (per-token API spend) is off the table. Full analysis: [`2026-06-24-broker-keep-migrate-decision.md`](./2026-06-24-broker-keep-migrate-decision.md).
- **LOCKED: can't migrate to Claude Tag.** It's Slack-only, hosted, Enterprise-billed — it cannot run Claude Code in local repos with the local MCP fleet. It's a reference architecture, not a destination.
- **Standing design bar (Benjamin):** *simplicity over protection; one mechanism per failure class.* The current 11-watchdog stack violates this — it is the rent paid for holding live sessions. v2-lite pays down that rent.

## 2. The problem

The current model holds one long-lived interactive `claude` per channel **forever**. Holding idle sessions means a standing fleet to babysit, which is the entire wedge / mute / reconnect / conn-count / replay-jam bug class — defended by ~11 watchdogs across ~4,000 LOC of supervision glue. The worst-case failure is **silent permanent mute**: the user sends a message and gets *nothing*, with no idea why.

## 3. The v2-lite design (what we converged on)

Four moves, all staying inside persistent-attached + subscription:

### 3a. Reduce held-lane count via idle-reap
- Don't hold sessions forever. Reap after **~4h idle**; cold-start (with `--resume`) on the next message.
- Warm **during** an active conversation (low latency); reaped when idle (fewer lanes to babysit).
- **idle-reap already exists** in the code (`idleReapMs`) but is **currently disabled pending fixes** (verify against `broker-operations.md`). So this is *finishing/re-enabling* it, not new machinery.

### 3b. Cold-start safety (precondition for 3a)
- Frequent cold-start means **every spawn must be reliable**.
- **#1 blocker: the 2026-06-24 TUI-prompt upsell wedge** — interactive `claude` pops a fullscreen renderer/upsell on boot and freezes a no-TTY lane. **Durable fix: suppress that upsell in the lane's `--settings`** so a headless lane never sits in an interactive prompt.
- Keep the spawn-path guards: connect-timeout, circuit breaker, backoff, boot-race buffer. (These protect *spawning*, which we now do more often — they stay.)

### 3c. Messaging-layer observability (the philosophy shift)
- Instead of silently self-healing — and risking silent mute when self-heal fails — **surface state transitions to the user via the stable messaging layer**.
- The broker posts these **from its own egress path** (NOT from inside the session — at cold-start the session doesn't exist yet; this is exactly why the messaging layer is the right place, and why it's more stable):
  - cold-start in progress → e.g. "⏳ starting up, hold on" (**debounced**: only if cold-start exceeds ~2–3s)
  - spawn failure → "couldn't start the session — needs a fix"
  - reap / shutdown → "session closed after 4h idle" (optional, low priority)
- **Key win — the worst case shifts from silent-mute → visible + pokeable.** This *lowers the bar* for session-layer recovery: you no longer need bulletproof invisible self-heal if a visible, user-pokeable failure is acceptable. That lowered bar is what makes 3d possible.

### 3d. reply-SLA — the single-timer simplification
- The inbox already tracks state: `pending → delivered → answered`.
- Add **one** timer: *"message received, no `final` reply within N minutes"* → post "stuck — restarting" to the user + recycle the lane + `--resume`.
- This **subsumes heartbeat + wedge + conn-count** — all three are *proxies* for "the session can't reply"; reply-SLA measures the **actual outcome** (did the user get an answer?).
- Responsibility split: **active** sessions covered by reply-SLA; **idle** sessions covered by idle-reap → "one mechanism per failure class."
- The timer must start on **receipt (`pending`)**, not on `delivered` — so a dead-socket-can't-even-deliver case also trips it.

## 4. Development roadmap (order matters)

1. **Cold-start safety** — suppress the TUI upsell in the lane `--settings`; verify a freshly cold-started lane boots clean with no interactive prompt waiting. *(Gates everything else.)*
2. **Enable + tune idle-reap** to ~4h; verify reap → next message → cold-start → `--resume` preserves the conversation.
3. **Messaging-layer status** in the broker egress: starting (debounced), spawn-fail, reap-notify.
4. **reply-SLA timer** on the inbox; wire it to notify-user + recycle + `--resume`.
5. **Retire the keep-alive trio** (heartbeat / wedge / conn-count) — *last, and only behind evidence* that reply-SLA + idle-reap cover their cases. The layer-rationalization doc explicitly warns the EV of cutting working watchdogs preemptively is negative; respect that.

## 5. Implementation anchors (file:line, approximate — verify against current tree)

- `src/sessions.ts` — lane supervisor. idle-reap `idleReapMs` ~1126; `trySpawn()` ~737; connect-timeout ~759; circuit breaker ~781 / ~839; deterministic session UUID `sessionUuidFor()` ~1315; `--resume` / `claudeSessionExists()` ~1333.
- `src/ipc.ts` — heartbeat ping/pong ~1102; egress `sendMessage` + reply routing ~667; hello + replay ~517 / ~565.
- `src/inbox.ts` — state machine (`pending`/`delivered`/`answered`), dedup, replay queries. **The reply-SLA timer lives here / alongside.**
- `src/channel-shim.ts` — boot-race buffer ~347 (keep); pong + reconnect (retire with the trio in step 5).
- `src/restart-guard.ts` — restart-storm brake (likely keep; orthogonal to this work).
- Decision doc (why keep): [`2026-06-24-broker-keep-migrate-decision.md`](./2026-06-24-broker-keep-migrate-decision.md).
- Watchdog inventory (8 classes / 11 mechanisms): [`2026-06-22-layer-rationalization-analysis.md`](./2026-06-22-layer-rationalization-analysis.md).
- TUI-prompt wedge: see git log around 2026-06-24 and `broker-operations.md`.

## 6. Open questions — resolve these FIRST (deliberately left open)

1. **reply-SLA `N`** — the tolerance window. Too short = false restarts on legitimately slow tasks; too long = user waits in silence. **Hard sub-question:** a long autonomous task legitimately takes > N — how do you distinguish "working" from "wedged"? (Candidate: the session emits a "still working" reply that *resets* the SLA clock; needs a non-`final` progress signal.)
2. **Does reply-SLA fully subsume conn-count**, or keep conn-count as a cheap belt during the active window? Verify empirically before retiring it.
3. **idle-reap value** — is 4h right? What's the `--resume` cold-start cost on a *long* transcript (does resume get slow enough to matter for UX)?
4. **"starting" message UX** — one per cold-start; edit-in-place (like a progress line) vs a fresh message; exact debounce threshold.
5. **Long-running autonomous tasks** (Tag's headline feature) — make sure idle-reap + reply-SLA don't accidentally kill a legitimate hours-long job. Ties to Q1's "still working" signal.
6. **fleet-IPC + REST exit-watchdogs** — keep as-is (orthogonal whole-fleet / transport-death guards) or also fold into the messaging-observability philosophy?

## 7. Explicitly OUT of scope / rejected (don't wander here)

- **async-via `claude -p`** — API-metered; kills "cheap". Rejected (§1).
- **Migrating to Claude Tag** — Slack-only / hosted / can't run local workload. Rejected (§1).
- **Cutting watchdogs before reply-SLA is proven** — negative EV per the layer-rationalization doc. Retire the trio only in step 5, behind evidence.

## 8. How to start the new session

Open a fresh Claude session in this repo and give it:

> Read `docs/superpowers/plans/2026-06-24-broker-v2-lite-handover.md`. Work through the open questions in §6 with me, then use `superpowers:writing-plans` to turn §4 into a TDD execution plan and build it. Start with step 1 (cold-start safety / TUI-upsell suppression) since it gates the rest.
