# Hermes dual-folder consolidation — migration runbook (2026-07-18)

**Trigger:** Benjamin — "點解有兩個 project folder? 好亂喎" → "好呀,寫。要包埋 fallback. 唔好 lose state."

## The problem
Two near-identically-named folders; the launchd plist splits them:
- **Code repo:** `~/Projects/claude-hermes` (WITH hyphen) — git, `src/`, `node_modules`. Build/commit/deploy here.
- **Daemon runtime home (current cwd):** `~/Projects/claudehermes` (NO hyphen) — no git. Holds all runtime state.
- Plist: `ProgramArguments = bun ~/Projects/claude-hermes/src/index.ts`, but `WorkingDirectory = ~/Projects/claudehermes`.

Because every state path is **cwd-relative** (`hermesDir(cwd) = join(cwd, ".claude/hermes")`, resolved from `process.cwd()` — verified in `src/paths.ts`), the daemon reads/writes state under whatever `WorkingDirectory` the plist sets. So relocating the daemon = **move the cwd + copy the state to the new cwd**, no code change.

## Target (key design decision — confirm before executing)
**daemon cwd → `~/Projects/claude-hermes/runtime/`** — a **gitignored subfolder inside the repo**, NOT the repo root.

Why the subfolder, not the repo root:
1. **Avoids a CLAUDE.md collision.** The daemon-cwd lane loads *cwd's* `CLAUDE.md`. The repo root already has a git-tracked project `CLAUDE.md`; the daemon's identity is a *different* 12K `CLAUDE.md` (in `claudehermes/`). A subfolder keeps them separate: `runtime/CLAUDE.md` = identity, repo-root `CLAUDE.md` = project instructions.
2. **Fixes the heartbeat `git status` bug for free.** `runtime/` is inside the git tree, so `git status` run from there sees the repo (today it runs in `claudehermes`, which is not a repo → always empty).
3. **Keeps runtime state out of the repo root** (gitignored subfolder; the root stays clean code).
4. One folder to reason about (`claude-hermes/`); the confusing `claudehermes` twin is retired.

## State to migrate (source: `~/Projects/claudehermes/`)
- `.claude/hermes/` — **inbox.db (173 rows)**, **settings.json (contains the Discord token)**, broker-sessions.json, `inbox/` (~14M attachments), `logs/` (~14M), `skills/`, `jobs/`, `prompts/`
- `CLAUDE.md` (12K, daemon identity)
- `memory/` (per-cwd memory + `channels/`)
- `element_clones/`

## Safety invariants (the "唔好 lose state" + "fallback" requirements)
- **COPY, never MOVE.** The live state stays untouched in `claudehermes/` for the whole procedure. Rollback = repoint the plist + restart; nothing was lost because nothing moved.
- **Snapshot first** — a tarball of the full live state before touching anything (last-resort restore).
- **Clean daemon stop** (`bootout`, not kill) so SQLite WAL checkpoints and `inbox.db` isn't mid-write when copied.
- **Verify before any cleanup** — the old folder AND the snapshot are kept until the new cwd has run stable for days.
- The Discord **token** moves as a file copy only — never printed/echoed (secrets-hygiene).

## Steps

### 0 — Pre-flight (record baseline, nothing changed yet)
```bash
pgrep -f 'src/index.ts start'                                   # note pid
sqlite3 ~/Projects/claudehermes/.claude/hermes/inbox.db 'SELECT count(*) FROM inbox'   # expect 173+
ls ~/Projects/claudehermes/.claude/hermes/settings.json        # present (token inside — don't cat)
```
Repo's stale `.claude/hermes/` = a dev `state.db` (no inbox.db) → will be left as-is (new state goes under `runtime/`, a different path).

### 1 — Snapshot (last-resort restore)
```bash
ts=$(date +%Y%m%d-%H%M%S)
tar czf ~/hermes-premigration-$ts.tgz -C ~/Projects/claudehermes .claude CLAUDE.md memory element_clones
tar tzf ~/hermes-premigration-$ts.tgz | grep -E 'hermes/inbox.db|hermes/settings.json'   # must list both
```

### 2 — Prepare the target (daemon STILL running — zero disruption)
```bash
mkdir -p ~/Projects/claude-hermes/runtime
grep -qxF 'runtime/' ~/Projects/claude-hermes/.gitignore || echo 'runtime/' >> ~/Projects/claude-hermes/.gitignore
```

### 3 — Stop the daemon cleanly (start of the ~2-5 min mute window)
```bash
launchctl bootout gui/501/com.benjaminwong.claude-hermes
sleep 2; pgrep -f 'src/index.ts start' || echo "daemon stopped ✓"
```

### 4 — COPY live state into the runtime subfolder (NOT move)
```bash
cp -a ~/Projects/claudehermes/.claude       ~/Projects/claude-hermes/runtime/.claude
cp -a ~/Projects/claudehermes/CLAUDE.md      ~/Projects/claude-hermes/runtime/CLAUDE.md
cp -a ~/Projects/claudehermes/memory         ~/Projects/claude-hermes/runtime/memory
cp -a ~/Projects/claudehermes/element_clones ~/Projects/claude-hermes/runtime/element_clones
# verify the copy is faithful
sqlite3 ~/Projects/claude-hermes/runtime/.claude/hermes/inbox.db 'SELECT count(*) FROM inbox'   # == baseline (173+)
ls ~/Projects/claude-hermes/runtime/.claude/hermes/settings.json                                 # present
```

### 5 — Point the plist at the new cwd
Edit `~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist`:
- `WorkingDirectory` → `/Users/benjaminwong/Projects/claude-hermes/runtime`
- `ProgramArguments` **unchanged** (still `bun /Users/benjaminwong/Projects/claude-hermes/src/index.ts`)

### 6 — Start + verify (the go/no-go gate)
```bash
launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist
```
ALL must hold:
- [ ] new pid up; log shows `Ready as claude_hermes` + `Rejoined N threads`; 0 429
- [ ] daemon is on the NEW cwd: new log lines appear under `runtime/.claude/hermes/logs/`, and `runtime/.claude/hermes/inbox.db` row count keeps matching (173+)
- [ ] `broker-sessions.json` under `runtime/` shows lanes
- [ ] heartbeat `git status` now non-empty (cwd is inside the repo)
- [ ] a live round-trip: a lane replies through the broker

### 7 — FALLBACK (any verify box fails)
```bash
launchctl bootout gui/501/com.benjaminwong.claude-hermes
# revert plist WorkingDirectory → /Users/benjaminwong/Projects/claudehermes
launchctl bootstrap gui/501 ~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist
```
The live state in `claudehermes/` was never touched → instant, clean rollback to the exact prior setup. Last resort: restore `~/hermes-premigration-$ts.tgz`.

### 8 — Cleanup (LATER — only after days of stable new-cwd operation)
```bash
mv ~/Projects/claudehermes ~/Projects/claudehermes.retired-$(date +%Y%m%d)   # rename, NOT delete (cold backup)
# delete the snapshot tarball only once fully confident
```

## Post-migration follow-ups (separate, not part of this runbook)
- The heartbeat `git status` bug is auto-fixed by the new cwd; if any prompt still hard-codes `claudehermes`, update it.
- Update [[hermes-daemon-deployment]] memory: daemon cwd is now `~/Projects/claude-hermes/runtime`.
