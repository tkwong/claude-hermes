# Persistent schedules — spec (2026-07-20)

Benjamin: "成日都會有 restart lane,但係只要係有 set schedule,restart 就會無左。會唔會有方法 persist 個 schedule?"

## Problem
A schedule set INSIDE a lane (`/loop`, `ScheduleWakeup`, any in-session timer) is bound to that claude **process**. Lane recycle / daemon restart kills the timer; `--resume` restores the conversation but nothing re-arms the schedule → recurring duties silently die (e.g. the memory-monitor channel's hourly MONITORING.md health-check loop — see memory `memory-monitor-channel-duty`).

## Design — the broker remembers, not the lane
Move schedule ownership into the broker's durable state, and fire by injecting a synthetic inbound (the exact machinery `create_thread task` delegation already uses — durable row, UNIQUE dedup, lazy lane cold-start, replay-safe).

### 1. Durable store
New `schedules` table in the inbox DB (single source of truth, same file the broker already owns):
- `id` (pk), `session_key`, `chat_id`, `source` (discord/telegram), `cwd`
- `spec` — v1: interval form `every:<seconds>` AND daily form `daily:HH:MM` (host-local time). (Full cron parsing is NOT v1 — keep the parser trivial + tested; the two forms cover the real uses: hourly checks + 09:00 digests.)
- `prompt` — the text injected each fire
- `enabled`, `created_at`, `last_fired_at`, `next_fire_at`
- Optional `max_fires` / `expires_at` (v1: support `expires_at`, null = forever).

### 2. Firing
- Broker keeps ONE sweep-cadence check (reuse the existing sweep timer or a dedicated 30s interval, unref'd): `now >= next_fire_at && enabled` → inject `sendInbound(session_key, prompt, meta)` with synthetic `message_id = sched:<id>:<next_fire_at>` (deterministic → UNIQUE dedup makes double-fire impossible even across daemon restarts racing the same slot), then advance `next_fire_at` (from the SCHEDULED time, not now — no drift) + stamp `last_fired_at`.
- The injected prompt gets a frame prefix so the lane knows it's a scheduled task, e.g. `[Scheduled task <id> — <spec>]` + the prompt. It flows through the normal durable inbox → delivery/replay → the lane answers via reply as usual (a quiet duty SHOULD final-reply something short or use progress; that's the lane's prompt's business).
- Missed-while-down semantics (daemon was off past a fire time): fire ONCE on boot if `next_fire_at` is in the past (catch-up single fire, then re-align to the schedule); do NOT burst-fire every missed slot.

### 3. Boot re-arm
On broker bring-up, load all enabled schedules and resume the check loop — mirror the workflow-watch re-arm (#55) placement in `start.ts`. This is the whole point: daemon restarts don't lose anything.

### 4. Lane-facing shim tools (mirror `fetch_history`/`list_lanes` end-to-end pattern: tool → frame → broker handler → ack)
- `schedule_task {spec, prompt, expires_at?}` → creates for the CALLER's session (auth: the authed sessionKey owns it; chat_id = the caller's current chat via the same ownership data as fetch_history). Ack returns the id + next fire time.
- `list_schedules {}` → the caller's OWN schedules only (id, spec, prompt head, next_fire_at, last_fired_at, enabled).
- `cancel_schedule {id}` → only the owner sessionKey may cancel. Fail closed.
- Tool descriptions written for the lane-side model: when the user asks for a recurring duty ("every hour check X", "每朝 9 點 digest"), REGISTER a schedule instead of /loop or ScheduleWakeup — schedules survive restarts, in-session timers do not.

### 5. Operator visibility
- `list_lanes` unchanged; add schedule count to `/status` only if trivial — otherwise skip (non-goal).
- Log each fire: `[broker] schedule <id> fired for <sessionKey>`.

## Non-goals (v1)
Full cron syntax; per-fire jitter; cross-lane schedules (a schedule always injects into its owner session); UI beyond the three tools; Telegram-specific work (source-aware meta comes free via the injection path — verify with one test, don't build extra).

## Migration note
The memory-monitor channel's hourly loop (chat `1514102781752119368`, now owned by the memory-system cwd lane — see memory `memory-monitor-channel-duty`) is the first real customer: after deploy, that lane should register `every:3600` + a `daily:09:00` digest schedule and STOP relying on /loop. Note it in the report; actually re-registering is that lane's/Benjamin's move, not this build's.

## Test notes (TDD, full `bun test` gate)
- Store: create/parse both spec forms; next_fire_at advance from scheduled time (no drift); expires_at honored.
- Firing: due schedule injects exactly one row (dedup on the deterministic id — double-sweep + restart-race safe); missed-while-down = single catch-up fire; disabled/expired never fire.
- Boot re-arm: schedules fire after a simulated broker restart (mirror the #55 workflow-watch re-arm test).
- Shim tools: ipc-level FakeShim tests — auth scoping (own schedules only, forged sessionKey ignored, fail-closed), ack shapes.
- Commit(s) to `feat/broker-poc`, conventional style. Do NOT restart the daemon — report done; the operator deploys.
