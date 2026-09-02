# Deploy note — per-user lane ACL (2026-08-21)

Status after this session: **code is on BOTH machines' working trees, tests
green on both, NOT yet running.** The daemons still execute pre-ACL code until
they restart.

## What was verified (not assumed)

| Check | Result |
|---|---|
| Air full suite | `bun test src` → **1796 pass / 0 fail** |
| mini full suite (after sync) | **1796 pass / 0 fail** |
| mini typecheck | `tsc --noEmit` → exit 0 |
| Air tree vs mini tree | Air was a strict **superset** — the only diff was the ACL itself, so the sync lost nothing (mini's pre-sync copies backed up to `mini:/tmp/hermes-preacl-backup/`) |
| Discord allowlist | fail-closed (`discord.ts` — empty list rejects everyone), and it runs **before** the ACL gate |
| `/peek` bypass | **FIXED** — `discordLaneAcl` also gates interactions (`discord.ts:2195`), and Telegram daemon commands are gated at `telegram.ts:1253`. The old memory note saying "not fixed" was stale. |
| Does a restart kill lanes? | **YES.** `sessions.ts:1191` — a prior broker's tmux token is unrecoverable, so it is killed (`:1314`), plus an orphan sweep at `:2774`. Air had 6 live lanes, mini 6. |
| Deploy needs a build/commit? | **No.** launchd runs `bun src/index.ts` straight off the working tree, so a restart alone picks the code up. Commit is a safety net, not a deploy step. |

## Files synced Air → mini

`src/user-lanes.ts`, `src/user-lanes.test.ts`, `SPEC-per-user-lane-acl.md`,
`src/config.ts`, `src/config.test.ts`, `src/commands/discord.ts`,
`src/commands/discord.test.ts`, `src/commands/start.ts`,
`src/commands/telegram.ts`, `src/commands/telegram.test.ts`

Rollback: `cp /tmp/hermes-preacl-backup/* back` on mini, or `git checkout --` the
four modified files (the ACL is the only uncommitted delta on top of what mini
already had).

## Remaining step — ONE restart per machine

```bash
# mini (the one that matters — it serves the 7 project channels)
ssh mini 'launchctl kickstart -k gui/$(id -u)/com.benjaminwong.claude-hermes'
```

Cost: every live lane on that machine dies (tmux killed, sessions do not
survive). Benefit: the ACL becomes real. Do it when the lanes are idle.

## Onboarding an outsider over Discord (no new bot needed)

Telegram is capped at 20/20 bots — Discord has no such limit, and one bot can
serve any number of channels. Steps, once the daemon runs ACL code:

1. They join the guild "My Agent OS" (`1484758980604596347`).
2. Get their Discord user ID (snowflake) — Developer Mode → right-click → Copy User ID.
3. Edit `mini:~/Projects/claude-hermes/runtime/.claude/hermes/settings.json`:
   ```jsonc
   "discord": {
     "allowedUserIds": ["928951041083445288", "<their-snowflake>"],
     "userLanes": { "<their-snowflake>": ["/Users/benjaminwong/Projects/shfh"] }
   }
   ```
   The shfh channel is already mapped: `1539977258188537882 → …/Projects/shfh`.
4. Both keys **hot-reload in ~30s — no restart** (`start.ts:1954`).
5. Also lock the Discord channel permissions so they only *see* that channel —
   the ACL is the backstop, not the only layer.

### ⚠️ ORDER MATTERS

**Never add them to `allowedUserIds` before the daemon is running ACL code.**
Pre-ACL, `userLanes` is ignored, so that single line would open all **7** mapped
channels to them — including `huskydata-investor-dataroom`, `worldquant` and
`rth-talent-fund`.

## Hard boundary — repeat this to anyone who asks

The ACL controls **which lane a person reaches**, never **what that lane can
do**. Lanes still spawn `--dangerously-skip-permissions`, so scoping an outsider
to one lane still gives that lane full Bash on the mini. Sandboxing is separate,
unstarted work.
