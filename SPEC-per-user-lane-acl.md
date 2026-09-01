# Spec — per-user lane ACL

**Status:** implemented 2026-08-20, tests green (1880 pass / 0 fail), **not yet
deployed** — the daemons still run pre-ACL code until the next restart. Inert
until a `userLanes` block exists in settings.json: with none, behaviour is
byte-identical to before.

Implementation: `src/user-lanes.ts` (predicate) · `src/config.ts` (`parseUserLanes`,
both surfaces) · `src/commands/telegram.ts` (inbound + daemon-command gate,
`buildLegacyGatewayConfigs` inheritance, `withLiveGroupSettings` live provider) ·
`src/commands/discord.ts` (`discordLaneAcl`, message + interaction gate) ·
`src/commands/start.ts` (live provider + hot-reload change log).

Two deliberate departures from the text below, both because the stated semantic
demands them: the gate runs at **three** call sites per surface, not one (daemon
commands and slash commands act on a lane — `/peek` dumps its tmux pane — so
gating only ordinary messages would leave the ACL trivially bypassable); and the
live provider **takes** an `undefined` result, so deleting the block un-scopes on
the next 30s hot-reload instead of needing a restart that would kill every lane.

## Why

Onboarding one outsider currently costs one whole bot. `telegram.legacyBots[]`
makes the *bot* the routing identity: one token, hard-bound to one cwd, with its
own allowlist. That worked for 4 team bots — it does not scale to "let this one
person talk to this one lane", and it has now hit a hard ceiling:

**BotFather allows 20 bots per account, and the account is at 20/20**
(verified 2026-08-20 via BotFather `/mybots`). There is no room to create
another per-person bot.

The other available path is worse: adding the person to the main
`telegram.allowedUserIds` opens *every* mapped chat to them — on the mini that
is 7 `groupDirectories` entries including `huskydata-investor-dataroom`,
`worldquant` and `rth-talent-fund`.

## What exists today

- `isAllowed(userId, config)` — `src/commands/telegram.ts:594` — is a flat
  membership test: `config.allowedUserIds.includes(userId)`. Fail-closed on an
  empty list, but binary: in or out.
- The lane cwd is resolved from the **chat**, not the user —
  `resolveInboundCwd(chatIdStr, config)` at `src/commands/telegram.ts:667`:
  a legacy bot's `defaultCwd` wins for any chat not in `groupDirectories`,
  otherwise `resolveGroupCwd`.
- Legacy gateways **inherit the main gateway's `groupDirectories`**
  (`src/commands/telegram.ts:279`), so a legacy bot's isolation holds for DMs
  but not for a mapped group the user manages to join.
- Discord has the same shape, minus multi-bot: `DiscordConfig` has a single
  `token` and a single global `allowedUserIds` (`src/config.ts:147-148`).

So identity is per-**gateway** and cwd is per-**chat**. Nothing expresses
"user U may reach lanes A and B, and nothing else".

## Proposed change

Add an ACL keyed by user id, listing the cwds that user may reach:

```jsonc
"telegram": {
  "userLanes": {
    "1768873139": ["/Users/benjaminwong/Projects/kt-fund-2026"],
    "999999999": ["/Users/benjaminwong/Projects/shfh"]
  }
}
```

Enforcement — one new gate, after the cwd is resolved and before the inbound is
emitted:

```
resolved = resolveInboundCwd(chatId, config)
if (userLanes[userId] is present && !userLanes[userId].includes(resolved))
    -> reject (same path as a failed isAllowed)
```

Semantics, chosen so nothing currently working breaks:

- **No entry for a user → unchanged behaviour.** Benjamin and the 4 existing
  legacy-bot users keep working with no config change. Fail-*open* by absence.
- **Entry present → fail-closed to that list.** A listed user reaches those cwds
  and nothing else, on any gateway, DM or group.
- Because the gate is on the *resolved cwd*, it also closes the
  legacy-bot-inherits-`groupDirectories` hole above: a scoped user in a mapped
  group still fails the check.

Mirror the same field and gate on the Discord side against `resolveChannelCwd`,
so one mechanism covers both surfaces.

## Scope

Small and self-contained:

- `src/config.ts` — parse `userLanes` (drop non-array / non-string values rather
  than coercing, matching the `strictMcpConfig` precedent at line ~645).
- `src/commands/telegram.ts` — one pure predicate + one call site.
- `src/commands/discord.ts` — same predicate against the resolved channel cwd.
- Hot-reloadable like the rest of settings.json; no restart.

Estimate ~40-60 lines plus tests.

## Tests

1. user with no `userLanes` entry → unchanged (reaches every mapped chat).
2. scoped user, DM to their bot → allowed.
3. scoped user, message in a mapped group resolving to another cwd → rejected.
4. scoped user whose entry lists a cwd that no chat resolves to → never allowed.
5. malformed `userLanes` value (string instead of array) → dropped, user
   behaves as unscoped, no crash.
6. empty array for a user → reaches nothing (explicit lockout).

## Note on what this does *not* fix

A lane still spawns with `--dangerously-skip-permissions`
(`src/broker/sessions.ts:1569`), and `security.allowedTools` is global. This ACL
governs **which lane a person can reach**, not **what that lane can do** on the
host. Scoping an outsider to one lane still gives that lane full Bash on the
machine. That is a separate piece of work.
