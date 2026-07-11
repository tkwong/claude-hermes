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

## Decisions (2026-07-11, Benjamin)

1. **Scope → sync everything, incl. the daemon catch-all cwd.** OpenViking is
   Benjamin's own managed / self-hosted, trusted store, so the catch-all's mixed
   content is acceptable. (Still exclude the ephemeral dispatch-temp cwds — pure
   noise, no real `MEMORY.md`.)
2. **Timeliness → ≤15 min is enough** ("depends on volume"). So option **A (launchd
   polling sweep)** is the acceptable baseline; the B-hybrid seam-enqueue stays as the
   upgrade if volume/latency warrants. **Lean A first** — simplest, zero broker coupling.
3. **Redaction → secret-shaped patterns only.** No need to scrub owner `USER.md`
   personal facts (self-hosted, trusted). Secret-shaped stays a hard gate — secrets
   must never leave, even to a self-host.
4. **Tenant naming → new namespace** (e.g. `hermes-<slug>`), NOT merged into the wiki
   tenant. Benjamin considers the wiki tenant likely obsolete / low-value, so hermes
   lives in its own namespace and the wiki pipeline can be retired separately later.
5. **state.db → NOT in v1** (`MEMORY.md` only). Analysis below.

### What `state.db` is (analysis for Q5)

`<cwd>/.claude/hermes/state.db` (`paths.ts:74`) is hermes's SQLite state store. Tables
(`state/migrations/*.sql`): `sessions` + `messages` (the **raw user/assistant
conversation transcript**), `memory_entries` (structured durable key/value facts, scope
user/workspace), plus operational/telemetry tables (`skills`, `skill_runs`,
`learn_events`, `jobs`, `digests`, `kv`, `channel_policies`). The per-run digest the
agent sees is rendered from it by `buildRuntimeMemoryDigest` (`runtime-digest.ts`) —
top-N recent facts + short excerpts of recent session messages.

**Recommendation: v1 syncs `MEMORY.md` only; leave state.db out.**
- `MEMORY.md` is *curated / digested* memory — high signal-to-noise, exactly what
  semantic recall wants.
- `state.db` is binary SQLite in a *different* dir; syncing it needs a query→text
  export step, not a file copy.
- Its `sessions/messages` are **raw private transcript** — largest volume + most
  sensitive; pushing raw conversation into OpenViking is the biggest exposure even
  self-hosted, and adds noise to recall.
- Its `memory_entries` facts are mostly what gets digested into `MEMORY.md` anyway.
- **v2 upgrade if recall proves too shallow:** export `memory_entries` durable facts
  (structured, bounded) — *not* the raw messages. Raw-transcript semantic search is a
  separate, higher-cost use case to decide deliberately.

### OpenViking security surface (answer to Q3's follow-up)

For **today (single-owner, self-hosted, all-trusted)** the risk is low — every tenant
is Benjamin's, so the gaps below don't bite yet. They become **hard requirements at
multi-user (Phase 2)**:
- **No ACL — `search_peer` reads ANY tenant.** OpenViking does not authorize
  per-tenant. Once other users have tenants, user A's key could read user B's memory.
  ⇒ the access boundary MUST live in hermes (the membership gate), never in OpenViking
  (same conclusion as `hermes-multiuser-design`).
- **Admin `list_projects` returns every tenant's `api_key`** — an admin/root key
  exposes all tenant keys. Keep root/admin keys in the keychain (already done); never
  log or echo them.
- **CF-Access fronts the host** (good — not public) + **no redaction at rest**
  (plaintext stored — hence redact-before-push). Self-hosting contains the blast radius
  to Benjamin's own infra.
- **Net:** openviking-sync (push-only, single-owner) is safe to ship now; the no-ACL
  reality is a Phase-2 (multi-user read side) gate, not a blocker here.

## Next step
Decisions locked → `writing-plans` → implementation. Build order: **Phase 0** (redaction
secret-shaped filter + cwd allow-list incl. catch-all, excl. dispatch-temps) → **Phase 1**
(option A: launchd polling sweep, incremental via mtime/hash, writing to the `hermes-<slug>`
namespace, reusing the wiki script's OpenViking write path).
