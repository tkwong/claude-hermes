# OpenViking sync — hermes per-cwd memory → OpenViking (2026-07-09)

Status: **draft for review.** Split off from `hermes-multiuser-design` (#83) as an
independent sub-project — valuable on its own (recall / cross-project search /
backup), and a dependency for the multi-user DM "my projects" semantic view.
Background + brainstorm in the durable memory `hermes-multiuser-design`.

## Goal

Get each hermes **workspace's** live conversation memory into OpenViking,
**timely** and **incrementally** — so memory written during Discord/Telegram
sessions is searchable in OpenViking shortly after it lands, not only via a
daily wiki batch.

Uses:
- **Recall / cross-project search** — semantic query across projects in OpenViking.
- **Backup** — an off-machine copy of local memory.
- **(Downstream)** the multi-user DM "my projects" view (`hermes-multiuser-design`,
  retrieval option a) needs fresh per-project memory in OpenViking.

## Non-goals
- The multi-user **access gate / membership map** (who may read which project) —
  that lives in `hermes-multiuser-design`. This doc only **pushes** memory in; it
  does not govern reads.
- Changing the existing llm-wiki → OpenViking pipeline.
- Syncing the binary `state.db` runtime digest (separate concern — see Open questions).

## Current state (verified)

**The existing pipeline is NOT hermes.** `com.benjamin.openviking-wiki-ingest`
(launchd, daily 05:30) runs `~/Projects/mem0-zeabur/scripts/ingest_wiki_openviking.py`.
Its source is **`~/Projects/llm-wiki/wiki/projects/*.md`** (portfolio narratives)
→ 13 project-tenants. It is a full re-write upsert (create→replace, **not**
incremental; the last run already hit one write timeout on `huskydata-io`). **It
never touches hermes memory.**
- ⇒ The earlier idea "just change the launchd schedule to a short interval" rested
  on a wrong premise: that script does not read hermes memory at all. openviking-sync
  is a **new pipeline**, not a schedule change.
- **Reusable** from it: the OpenViking write path — tenant provisioning
  (`POST /api/v1/admin/accounts/<acct>/users` + `/key`), `POST /api/v1/content/write`
  with `mode: create`→`replace` upsert, CF-Access headers, keychain-resolved
  secrets (`openviking-root-key` etc.), and the `redact()` filter.

**Hermes memory layout** (Explore-mapped, file:line):
- `memoryDir(cwd)` = `~/.claude/projects/<slug>/memory/` (slug = cwd with
  `/`,`\`,`:` → `-`; `src/runtime/claude-paths.ts:20-32`, `src/paths.ts:111`).
  Contains `SOUL.md` / `IDENTITY.md` / `USER.md` (owner facts), `MEMORY.md`
  (cross-session facts, auto-appended with ISO-timestamp comments — `src/memory/files.ts:50-55`),
  `channels/<id>.md`, `blocks/`, `agent/`.
- The `state.db` digest is **not** under memoryDir — it's at
  `<cwd>/.claude/hermes/state.db` (`paths.ts:74-75`), rendered at runtime by
  `buildRuntimeMemoryDigest` (`runner.ts:935`).

**Two facts that reshape the design:**
1. **Memory is per-cwd, NOT per-channel.** `memoryDir` keys solely on cwd.
   `channelDirectories` / `groupDirectories` are **many-to-one** (`config.ts:114,90`),
   and every unmapped channel + all DMs fall back to the one **daemon cwd**
   (`discord.ts:544`, `telegram-egress.ts:167`). So N channels routinely share ONE
   memory dir. **"one channel = one OpenViking tenant" is not expressible** — the
   real unit is **per-cwd / workspace**.
2. **`channels/<id>.md` is dead code.** Never loaded (the sole composer call passes
   no `channelId`, `runner.ts:941`; the channel layer needs it, `compose.ts:113`)
   and never written by live code (`writeChannelMemory` has no non-test caller,
   `files.ts:62`). **There is no per-channel memory content to sync today.**

**No unified channel registry.** Enumerating "all channels/cwds" requires unioning:
(a) config maps `channelDirectories` ∪ `groupDirectories`; (b) running daemon cwds
in `daemons.json` (`src/runtime/daemon-registry.ts:19-23`); (c) the inbox recall log
(`start.ts:1217`).

## Reframe: sync unit = per-cwd (≈ project) → OpenViking project-tenant

Because memory is per-cwd, a cwd is a project directory, and OpenViking tenants are
**already keyed by project**, the natural mapping is:

> **hermes `memoryDir(cwd)`'s `MEMORY.md` → the OpenViking tenant for that project.**

This is exactly the gap the wiki pipeline leaves: wiki narratives are
curated/daily/stale; hermes `MEMORY.md` is the **live** conversation memory.
openviking-sync supplies the live layer under the same per-project tenant model.

**Work-list (which cwds to sync)** = the cwds in `channelDirectories` ∪
`groupDirectories` (projects that actually have a channel attached), **minus**:
- the ephemeral `…/T/hermes-agent-dispatch-*` temp cwds (subagent dispatch; no real
  `MEMORY.md`),
- and a **decision**: whether to include the **daemon catch-all cwd** — it aggregates
  every DM + unmapped channel, i.e. mixes multiple users' private conversation, so
  syncing it can leak (see Security).

## Options (timeliness × coupling)

**A. Sibling launchd sweep (incremental).** A new script (mirroring the wiki ingester)
sweeps the work-list cwds' `MEMORY.md`, skips unchanged via an mtime/hash state file,
writes changed ones to OpenViking. Interval ~10–15 min.
- ➕ Zero broker coupling; reuses the proven write path; a crash/timeout never touches
  a lane.
- ➖ Up to ~15 min lag; polls; must re-derive the work-list (config ∪ daemons.json)
  and maintain its own incremental state.

**B. Broker event-trigger (reply-seam hook).** Hook the one place where
`sessionKey → chatId → cwd → source` are resolved together — the reply funnel at
`start.ts:1204` (`brokerReply`) / out-log at `start.ts:1216-1224`. After a lane
replies, sync that cwd.
- ➕ Truly timely; naturally incremental (only the cwd that just moved); work-list is
  free (activity is observed).
- ➖ Couples into the broker hot path; the OpenViking write is slow and can time out
  (already seen), so it MUST be async/non-blocking and never able to stall or crash a
  lane.

**C. Broker-internal sync thread.** Rejected — couples sync into the broker and
duplicates the ingestion logic (already rejected in prior brainstorm).

**Recommendation — B as a thin seam + external worker (hybrid):**
At the reply seam the broker does one cheap non-blocking thing: **enqueue the cwd as
dirty** (append to a small queue/dirty-set file, or `touch` a marker). A **sibling
worker** (launchd, reusing the wiki write path) drains the queue and does the actual
OpenViking write.
- Keeps the broker hot path to a single local file append — no network, no timeout
  risk on the lane (respects the "one write timeout already seen" reality and
  `design-simplicity-over-protection`).
- Timely + naturally incremental (the queue *is* the dirty set) without a polling sweep.
- If even that seam-touch is unwanted coupling, fall back to **A** (pure polling),
  accepting ≤15 min lag for zero broker changes.

## Blocking prerequisites (both required before any sync goes live)

1. **Redaction.** Nothing redacts memory on export today — the only egress gate
   (`assertBrokerEgressAllowed`, `discord.ts:954`) guards chat sends, not file export.
   `MEMORY.md` / `USER.md` hold private conversation facts and possibly secrets, and
   OpenViking is third-party-hosted (Zeabur + CF-Access). The existing `redact()` only
   masks one NDA counterparty. **Before sync: extend redaction to at least
   secret-shaped patterns (per `secrets-hygiene`) and decide whether owner `USER.md`
   personal facts are in-scope to scrub.** Hard gate.
2. **Work-list allow-list.** Sync must read from an explicit allow-list of cwds (mapped
   projects), never a blind sweep of `~/.claude/projects/*` (which holds every
   Claude-Code project + hundreds of dispatch temp dirs).

## Security (cross-ref multi-user)

OpenViking has **no ACL** — `search_peer` reads any tenant. openviking-sync only
**pushes**; the read-side boundary (the `user→projects` membership gate) is the
multi-user doc's job. But the **push itself must not widen the leak surface**: the
daemon catch-all cwd mixes multiple users' private DMs, so syncing it into a shared
tenant exposes them to any `search_peer`. ⇒ Default **exclude the daemon catch-all
cwd**; only sync cwds that are 1:1 with a project/owner.

## Phasing

- **Phase 0 (gate):** extend redaction + define the cwd allow-list (exclude daemon
  catch-all + dispatch temps).
- **Phase 1:** the sync mechanism — recommended: reply-seam enqueue + sibling worker;
  fallback: A (polling). Reuse the wiki script's OpenViking write path; add incremental
  state.
- **Phase 2 (downstream, in `hermes-multiuser-design`):** membership gate + DM
  `search_peer` "my projects" view consumes the freshly-synced tenants.

## Open questions (for review)
1. **Scope:** sync only the mapped-cwd allow-list, or every project dir with a
   `MEMORY.md`? Include the daemon catch-all cwd (mixes users — privacy risk) or
   exclude it?
2. **Timeliness bar:** near-real-time (B / enqueue) or is ≤15 min (A / polling)
   enough? — drives B vs A.
3. **Redaction scope:** secret-shaped patterns enough, or also scrub owner `USER.md`
   personal facts?
4. **Tenant naming:** reuse the existing per-project tenant (merge hermes live memory
   into the same tenant as the wiki narrative) or a separate namespace (e.g.
   `hermes-<slug>`)? The wiki ingester writes `viking://user/memories/wiki-<project>.md`;
   hermes could write `…/hermes-<project>.md` under the same tenant to coexist without
   overwriting.
5. **state.db digest:** sync it too (binary/SQLite from a different dir, or re-render
   via `buildRuntimeMemoryDigest`) or is `MEMORY.md` alone enough for v1?
