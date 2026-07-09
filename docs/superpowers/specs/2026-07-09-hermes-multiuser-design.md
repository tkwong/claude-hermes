# Hermes multi-user — design (2026-07-09, #83)

Status: **draft for review.** Brainstormed with Benjamin 2026-07-09. Background + rationale in the durable memory `hermes-multiuser-design`.

## Goal

Let several real users share one hermes daemon, with:
- **per-channel/project isolation** (a user's channel context stays separate),
- a **per-user DM "my projects" view** (in DM the user sees which channels/projects they belong to and can pull those projects' memory),
- an **owner (Benjamin) privileged admin/monitor DM** (health alerts + provision channels/groups by DM).

## Current model (verified)

Isolation is **per-cwd (channel/project), NOT per-user**. `sessionKey = knownThreads.has(channelId) ? threadKey("discord", channelId) : workspaceKey(cwd)` (discord.ts, runner.ts:780); `resolveChannelCwd` returns the mapped `channelDirectories[id]` or the daemon cwd. So:
- A **channel mapped to a project cwd** (`~/Projects/<slug>`) = that project: its lane + workspace memory (`memoryDir(cwd)` → MEMORY.md + blocks + state.db digest) are the project's. Isolated. ✓
- **DMs + unmapped channels collapse to the daemon-cwd lane** (`workspaceKey(daemon cwd)`) → a second user here shares the owner's lane + memory. ✗ (the gap this design closes)
- The owner's global `~/.claude/CLAUDE.md` is injected into every lane → cross-user leak of the owner's personal config.
- `src/memory/compose.ts` already supports a `user` memoryScope but the runner hardcodes `"workspace"`.

## Design

### Roles
- **Regular user** — talks in their own channel(s) = project(s); may DM for a cross-project view. No admin.
- **Owner (Benjamin)** — privileged DM = admin + monitor over all channels.

### Regular user, in a channel
No change: the channel maps to its project cwd → per-cwd isolation (existing). The user gets that project's memory only.

### Regular user, in DM  (the new isolation + "my projects" view)
1. **Per-user DM lane keying.** Key a DM lane by the user (the DM `channel_id` is per-user), NOT by `workspaceKey(daemon cwd)`. So each user's DM = its own lane, never the shared daemon-cwd lane. (This is the "Shape B" change; it also fixes the current DM-collapse gap.)
2. **"My projects" view.** The DM lane resolves the user's projects from the membership map (below), lists them, and retrieves their memory — **gated** so the user only ever touches projects they belong to.

### Owner admin/monitor DM
Extends existing infra (mostly already present):
- **Health:** "channel X silent / not responding → DM the owner." The broker already has `onAlert` → operator DM (wedge / breaker-open / FATAL). Add a "silent too long" trigger; optionally a "why" diagnosis (introspect lane state + summarize).
- **Provisioning by DM:** "add a channel / telegram group for user Y" → mutate config (`channelDirectories` / allowlist) + the hot-reload that #81 shipped. NL-driven = the model reasons + calls the mutation. **Owner-only.**

### Core state: `user → projects` membership map
The single source-of-truth for both "list my projects" and the access gate. Fed by the allowlist + "seen in channel" (record user↔channel on authorized inbound). Small persistent table (e.g. in the inbox/state DB).

### Access gate (security boundary)
The DM "my projects" retrieval MUST compute the user's projects **first** and only query those. Neither OpenViking (`search_peer` has no ACL — it reads any project) nor the local memory files self-enforce. **The membership map IS the boundary.** Owner-admin operations are owner-only.

### Memory retrieval for the DM view (two options)
- **(a) OpenViking semantic** — each project is an OpenViking tenant; the DM `search_peer`s the user's projects. Depends on the **OpenViking timely-sync sub-project** (split into its own Discord thread) getting channel/project memory into OpenViking freshly. Enables "what did we decide about X across my projects."
- **(b) Local aggregate** — read + concat the user's projects' local MEMORY.md. No new store, no semantic, no dependency. Good fallback / phase 1.

## Dependencies
- **OpenViking timely-sync** (separate sub-project / thread) — required only for retrieval option (a). Phase 1 can ship on (b).

## Phasing
1. **Phase 1 (no OpenViking dependency):** `user→projects` membership map + access gate + per-user DM lane keying + DM "my projects" view via **local aggregate**. Closes the DM-collapse isolation gap and delivers the core value.
2. **Phase 2:** swap/augment retrieval with **OpenViking semantic** (once the timely-sync sub-project lands).
3. **Owner-admin track (parallel):** silent-channel alert (extend `onAlert`) + DM-driven provisioning (config-mutate + #81 hot-reload). Mostly existing infra.
4. **Memory-leak hardening:** scope the owner's global/system memory so non-owner lanes don't inherit it (or accept it if the users are a trusted team).

## Error handling & security
- Fail-closed membership: unknown user / no membership → no cross-project access (only their own channel).
- Access gate enforced before any `search_peer` / file read.
- Admin ops owner-only; config mutations validated + hot-reloaded, not applied blind.
- Per-user DM cwd provisioning must not land two users on one cwd.

## Testing
- Unit: membership map (add/gate/fail-closed); per-user DM sessionKey derivation (two users → two distinct keys, never the daemon-cwd key); access gate (a user cannot retrieve a project they're not in).
- Integration: a DM from user A returns only A's projects' memory; a channel turn stays per-project.

## Open questions (for review)
1. Do regular users actually DM the bot (→ Phase 1 per-user DM needed), or only use channels (→ owner-admin DM is the only DM)?
2. Membership source: auto (seen-in-channel) vs explicit (owner assigns)? Recommend auto + owner override.
3. Per-user DM cwd: a per-user workspace dir (`~/hermes-users/<id>/`) vs no cwd (view-only, memory pulled from their projects)? A view-only DM (no writable per-user workspace) is simpler and matches "my projects" being a read/aggregate.
4. Owner memory-leak: scope owner global memory away from non-owner lanes, or accept (trusted team)?
