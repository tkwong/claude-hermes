# Threads-as-tasks + fleet visibility — spec (2026-07-18)

Benjamin: "channel main lane 唔知其他 threads 嘅 lane 做乜? threads 要自己知道 title = task goal,唔駛 user 追。main chat 可以自己加 threads delegate task,title + first message 就係 goal."

Three features, same area (broker + shim + discord). Build order: B → A → C (B is prompt-plumbing only; A extends an existing tool; C adds a new tool).

## Current state (verified 2026-07-18)
- `create_thread` MCP tool EXISTS (shim `channel-shim.ts:105` → ipc `onCreateThread` → Discord thread-create + ack with thread id; the CREATING lane can reply into it). Missing: the new thread's OWN lane is not started — lanes spawn lazily on a USER inbound only, so a delegated thread sits dead until a human posts.
- Thread TITLE is not plumbed anywhere: the inbound prompt is `[Discord from <label>] / Message: …` (`discord.ts:1834`); meta carries `thread_id` but never the name.
- No sibling/fleet visibility: the shim exposes only reply/progress/`fetch_history`/`create_thread`; a lane cannot see other lanes.

## A. Delegate-to-thread (main lane spawns a task lane)
Extend `create_thread` with an optional `task` param (the goal text):
1. Broker creates the Discord thread (existing path).
2. If `task` is set: inject a synthetic inbound into the NEW thread's session (`sendInbound(threadSessionKey, task, meta)` with `meta.source=discord`, `chat_id=<new thread id>`, a synthetic `message_id` like `deleg:<parent-seq>` for dedup) → this SPAWNS the thread lane through the normal lazy-spawn path and the task replays like any durable message.
3. The delegated inbound's prompt must carry the delegation frame (see B) so the new lane knows its goal + who delegated.
- Answer/ack: the creating lane gets back the thread id (existing) — it should tell the user "delegated to <#threadId>".
- Auth: only allowlisted-user-triggered turns can delegate (the creating lane is already inside an allowlisted turn; keep the existing create_thread gating).
- Dedup/replay: the synthetic message_id makes redelivery idempotent (UNIQUE) — same guarantee as user messages. (Fixes the deferred "create_thread replay" note from the 2026-06-10 review while in here.)

## B. Thread title = task goal (lane self-context)
Plumb the thread NAME into every thread inbound's prompt frame:
- Discord side already knows the name (thread create/rejoin paths + `knownThreads`); store name alongside id (extend the knownThreads map / thread registry) and refresh on THREAD_UPDATE (rename).
- In the prompt builder (`discord.ts:1834` area), for thread chats prepend:
  `[Thread task: <thread name>]` — one line, before `Message:`.
- First spawn of a thread lane additionally gets: `呢個 thread 嘅 title 係你嘅 task goal,唔使等 user 重覆講` (one sentence in the delegation/first frame only, not every message).
- Telegram: out of scope v1 (topics deferred per the telegram plan).

## C. Fleet visibility (`list_lanes` shim tool)
New MCP tool on the shim, mirroring `fetch_history`'s pattern (shim → ipc frame → broker handler → ack):
- Returns the broker registry filtered to lanes sharing the caller's PARENT channel (the channel lane + its thread lanes): `[{sessionKey, threadName?, chatId, state, lastActivityAgo, lastPongAgo, oldestOwedAgo?}]`.
- Read-only, cheap (registry + inbox aggregates already exist: `unansweredSince`, `lastActivityAt`).
- Auth: scope to the caller's own parent channel (same chat-ownership rule as `fetch_history` #51 — a lane cannot enumerate other channels' lanes).
- The main lane can then answer "threads 做緊乜" itself; pairs with /peek for the operator.

## Non-goals (v1)
- Cross-channel visibility; Telegram topics; auto-closing/archiving finished task threads; task status rollup into the main channel (the activity feed covers per-lane live status where opted in).

## Test notes (TDD)
- A: create_thread with task → sendInbound called with the new thread's sessionKey + synthetic id; redelivery dedups; lane spawn path exercised via the existing ipc test harness.
- B: prompt builder unit test — thread inbound carries `[Thread task: <name>]`; rename updates the stored name.
- C: ipc-level test mirroring fetch_history's (auth-scoped, returns only same-parent lanes).
- Full `bun test` gate; commit to `feat/broker-poc`.
