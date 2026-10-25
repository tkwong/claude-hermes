# Per-lane Provider Profiles Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let each Claude Code broker lane select an explicit Claude, cliproxy/OpenAI, or Kimi provider/model route through `/model`, without changing the legacy default or silently falling back across providers.

**Architecture:** Add a small route/config module beside the existing lane overrides. Keep the override file's `model` string as the durable route, resolve it to endpoint/auth/wire model at every spawn, and disable legacy fallback/canary behavior for explicit routes. Extend the existing Discord command and status surfaces rather than adding a second control plane.

**Tech Stack:** Bun, TypeScript, Discord slash commands, tmux Claude Code lanes, macOS keychain, bun:test.

**Spec:** `docs/superpowers/specs/2026-10-25-lane-provider-profiles-design.md`

## Global Constraints

- Work only in `feat/lane-provider-profiles`; do not touch the shared checkout, runtime settings, keychain, fleet processes, or preserved Codex branch.
- Existing unprefixed models, `laneApi`, top-level `modelMapping`, and legacy missing-credential OAuth fallback remain behaviorally unchanged.
- No automatic cross-provider fallback, mid-turn switch, metered-runner change, native-runtime work, real inference probe, push to another branch, or deployment.
- Credentials are keychain references only and continue through the private lane-env handoff; never print or commit a credential.
- Use TDD and preserve the existing bilingual `COMMAND_NOTICES` style.

## Review Focus

- A stale override naming a removed provider must fail closed rather than spawn on OAuth (Task 2 unknown-route test).
- A named profile with an unreadable keychain item must not use the legacy OAuth fallback (Task 2 credential tests).
- `claude:opus` must bypass both a configured proxy and global model mapping, and strip ambient Anthropic proxy variables (Task 2 direct-route test).
- A provider switch while a legacy canary is in flight must invalidate the old verdict (Task 2 canary test).
- More than 24 settable models must be rejected before Discord registration, and a configured route must not be reported as active without a live lane (Tasks 1 and 3).

---

### Task 1: Provider configuration and route resolution

**Files:**
- Create: `src/broker/lane-providers.ts`
- Create: `src/broker/lane-providers.test.ts`
- Modify: `src/config.ts`
- Modify: `src/config.test.ts`

**Interfaces:**
- Produces:
  - `LaneApi = { baseUrl: string; keychainService: string }`
  - `LaneProviderProfile = LaneApi & { models: Record<string, string> }`
  - `LaneProviderMap = Readonly<Record<string, LaneProviderProfile>>`
  - `parseLaneProviders(raw: unknown): LaneProviderMap | undefined`
  - `laneModelChoices(providers?: LaneProviderMap): { name: string; value: string }[]`
  - `isLaneModelChoice(value: unknown, providers?: LaneProviderMap): value is string`
  - `resolveLaneRoute(value: string, options: { laneApi?: LaneApi; laneProviders?: LaneProviderMap; modelMapping?: Readonly<Record<string, string>> }): LaneRoute`
  - `LaneRoute = { value: string; provider: string; model: string; wireModel: string; explicit: boolean; api?: LaneApi }`
- `provider` is `laneApi` for the legacy proxy default, `claude` for direct/default OAuth, or the named profile id. `model` is unprefixed; `value` retains the full route.

- [ ] **Step 1: Write failing parser and choice tests**

Cover a valid `kimi` profile, trailing-slash normalization, malformed profiles, empty models, reserved ids (`claude`, `default`, `laneApi`), invalid aliases, duplicate normalized provider ids, and more than 16 named aliases. Assert legacy choices keep their values, direct choices are `claude:opus`/`sonnet`/`haiku`/`fable`, and named choices are `kimi:k3.1-pro` with the wire id in the display name.

- [ ] **Step 2: Write failing route tests**

Assert:
- Unprefixed `opus` uses legacy `laneApi` and global `modelMapping`, with `explicit === false`.
- `claude:opus` has no API profile, returns wire model `opus`, and ignores global mapping.
- `kimi:k3.1-pro` returns that profile and wire model `kimi-k3.1-pro`, with `explicit === true`.
- Unknown providers, unknown aliases, malformed prefixed values, and non-native `claude:` aliases throw.
- `isLaneModelChoice` accepts exactly the generated settable values and rejects `default` and junk.

- [ ] **Step 3: Run the new tests and confirm the module is missing**

Run: `bun test src/broker/lane-providers.test.ts`
Expected: FAIL because `./lane-providers` does not exist.

- [ ] **Step 4: Implement the provider module**

Keep parsing strict at the settings boundary and route failures explicit. Do not import `config.ts` or Discord modules. Reuse `MODEL_CHOICES` for legacy/direct aliases and `resolveMappedModel` for the legacy default. Enforce 24 total settable choices in `laneModelChoices`.

- [ ] **Step 5: Add failing `Settings.laneProviders` parsing tests**

In `src/config.test.ts`, assert a complete `laneProviders` block round-trips through `reloadSettings`, absent remains `undefined`, and malformed/reserved profiles fail reload rather than being silently dropped.

- [ ] **Step 6: Wire config parsing**

Add `laneProviders?: LaneProviderMap` to `Settings` and populate it with `parseLaneProviders(raw.laneProviders)` in `parseSettings`.

- [ ] **Step 7: Run Task 1 tests**

Run: `bun test src/broker/lane-providers.test.ts src/config.test.ts`
Expected: all tests pass.

- [ ] **Step 8: Commit Task 1**

```bash
git add src/broker/lane-providers.ts src/broker/lane-providers.test.ts src/config.ts src/config.test.ts docs/superpowers/specs/2026-10-25-lane-provider-profiles-design.md docs/superpowers/plans/2026-10-25-lane-provider-profiles.md
git commit -m "feat(broker): add lane provider route resolution"
```

### Task 2: Spawn-time provider routing and recovery isolation

**Files:**
- Modify: `src/broker/sessions.ts`
- Modify: `src/broker/sessions.test.ts`
- Modify: `src/commands/start.ts`
- Modify: `tests/integration/lane-env-end-to-end.test.ts`

**Interfaces:**
- Consumes Task 1's `LaneProviderMap`, `LaneRoute`, and `resolveLaneRoute`.
- Adds `SessionSupervisorOptions.laneProviders?: LaneProviderMap | (() => LaneProviderMap | undefined)`.
- Adds `SessionEntry.requestedProvider?: string` and `SessionEntry.launchProvider?: string` for read-only status reporting.
- `start.ts` passes `laneProviders: () => getSettings().laneProviders`.

- [ ] **Step 1: Write failing named-provider spawn tests**

Configure two lanes with different overrides and profiles. Assert each spawn reads only its selected keychain service, receives its own base URL/token through the private handoff, resolves its own wire model/decoy, and does not inherit the other lane's provider environment. Assert named routes do not receive the global `fallback.chain` or top-level `modelMapping`.

- [ ] **Step 2: Write failing direct-route and failure-mode tests**

Assert:
- `claude:opus` bypasses configured `laneApi`/global mapping and strips ambient Anthropic proxy variables.
- An unknown persisted provider/model refuses spawn with a route-specific error and no OAuth environment.
- A missing named credential refuses spawn, emits at most one alert per provider on repeated attempts, and never falls back to OAuth.
- Legacy unprefixed `laneApi` behavior, including its missing-credential OAuth fallback, remains unchanged.

- [ ] **Step 3: Write failing recovery-isolation tests**

Pin that explicit routes have no laneApi canary/model-hop path. Start a legacy canary, change the lane's `launchProvider`, and prove the old verdict cannot quarantine/reset/recycle. Pin hop-return so it only probes when both the last-spawn and requested routes are the legacy `laneApi` route.

- [ ] **Step 4: Run the targeted tests and confirm failures**

Run: `bun test src/broker/sessions.test.ts tests/integration/lane-env-end-to-end.test.ts`
Expected: the new provider/routing tests fail; existing tests identify the unchanged legacy contract.

- [ ] **Step 5: Implement spawn routing**

Resolve the override and `LaneRoute` before reading any credential. Use `route.api` for the selected endpoint, return `{ ok: false }` for invalid routes/missing named credentials, and replace the single global alert latch with per-provider latches. Preserve the legacy OAuth exception and explicit-Claude ambient-env stripping exactly as specified.

For explicit routes, plan only the primary wire model/decoy with no fallback chain. Stamp `requestedProvider` and `launchProvider`; clear stale model hops when the route changes. Keep secrets in the existing lane-env handoff.

- [ ] **Step 6: Gate recovery by provider and wire start.ts**

Restrict laneApi canaries and hop-return probes to `launchProvider === "laneApi"`; capture the provider at canary start and treat a change as stale. Resolve the requested route for hop-return instead of applying global mapping to a prefixed override. Pass the live provider-map getter from `start.ts`.

- [ ] **Step 7: Run Task 2 tests**

Run: `bun test src/broker/lane-providers.test.ts src/broker/sessions.test.ts tests/integration/lane-env-end-to-end.test.ts`
Expected: all tests pass, including secret-free argv and handoff cleanup tests.

- [ ] **Step 8: Commit Task 2**

```bash
git add src/broker/sessions.ts src/broker/sessions.test.ts src/commands/start.ts tests/integration/lane-env-end-to-end.test.ts
git commit -m "feat(broker): route lanes through selected providers"
```

### Task 3: Dynamic `/model` choices and honest provider status

**Files:**
- Modify: `src/commands/slash-commands.ts`
- Modify: `src/commands/slash-commands.test.ts`
- Modify: `src/commands/discord.ts`
- Modify: `src/commands/discord.test.ts`
- Modify: `src/broker/lane-overrides.test.ts`

**Interfaces:**
- `buildSlashCommandList(skills: SkillInfo[], modelChoices = MODEL_CHOICES)` accepts an optional dynamic list without changing existing callers.
- Discord uses `laneModelChoices(getSettings().laneProviders)` and `isLaneModelChoice` for registration and validation.
- `COMMAND_NOTICES.laneTierReport` accepts an optional configured provider and includes `launchProvider` in its lane pick; `/status` reads `requestedProvider`/`launchProvider` without mutating lanes.

- [ ] **Step 1: Write failing slash-registration tests**

Pass named choices into `buildSlashCommandList` and assert the model option contains them plus `default`, stays within 25 choices, and leaves effort unchanged. Assert the default call still returns exactly the old model list.

- [ ] **Step 2: Write failing override/reporting tests**

Assert a full `kimi:k3.1-pro` override round-trips without disturbing effort. Extend notice tests to distinguish configured provider from last-spawn provider, show unavailable active provider with no live lane, and render an invalid persisted route without throwing. Assert `/status` formatting includes provider metadata only when present.

- [ ] **Step 3: Run Task 3 tests and confirm failures**

Run: `bun test src/commands/slash-commands.test.ts src/commands/discord.test.ts src/broker/lane-overrides.test.ts`
Expected: dynamic-choice and provider-status assertions fail.

- [ ] **Step 4: Implement dynamic registration and command reporting**

Build the model command with the supplied choice list instead of mutating shared command objects. Register with the live provider choices, validate submitted routes against the same provider map, and keep the existing set/recycle/clear flow. Resolve configured routes for backend display; catch invalid persisted routes and report them as unavailable. Add configured/active provider lines without claiming next-spawn state is active.

- [ ] **Step 5: Run Task 3 tests**

Run: `bun test src/commands/slash-commands.test.ts src/commands/discord.test.ts src/broker/lane-overrides.test.ts src/broker/lane-providers.test.ts`
Expected: all tests pass.

- [ ] **Step 6: Commit Task 3**

```bash
git add src/commands/slash-commands.ts src/commands/slash-commands.test.ts src/commands/discord.ts src/commands/discord.test.ts src/broker/lane-overrides.test.ts
git commit -m "feat(discord): expose per-lane provider model choices"
```

### Task 4: Operations documentation and whole-branch verification

**Files:**
- Modify: `docs/broker-operations.md`

**Interfaces:**
- Documents Task 1–3 behavior; no runtime configuration is changed.

- [ ] **Step 1: Document the operator contract**

Add the `laneProviders` shape, reserved names, `/model provider:model` syntax, direct-Claude behavior, next-spawn semantics, choice limit, fail-closed credential behavior, legacy OAuth exception, and the rule that explicit routes do not use global fallback/canary. State that dropdown changes appear at daemon boot and real canaries are outside this PR.

- [ ] **Step 2: Run focused tests**

Run: `bun test src/broker/lane-providers.test.ts src/broker/sessions.test.ts src/broker/lane-overrides.test.ts src/commands/slash-commands.test.ts src/commands/discord.test.ts src/config.test.ts tests/integration/lane-env-end-to-end.test.ts`
Expected: all tests pass.

- [ ] **Step 3: Run whole-branch verification**

Run: `bun run verify`
Expected: typecheck, lint, unit, smoke, and integration all pass with zero failures.

- [ ] **Step 4: Review the final diff and secret boundary**

Run `git status --porcelain`, `git diff --check origin/feat/broker-poc...HEAD`, and `git diff --stat origin/feat/broker-poc...HEAD`. Inspect only the intended files, confirm no runtime settings or credential files entered the branch, and scan the diff for credential-shaped values. Review the provider/fallback/canary paths against the spec's failure rules.

- [ ] **Step 5: Commit documentation**

```bash
git add docs/broker-operations.md
git commit -m "docs(broker): document lane provider profiles"
```

- [ ] **Step 6: Publish the approved Stage 1 PR without deploying**

Push only `feat/lane-provider-profiles` and open a PR against `feat/broker-poc` in `tkwong/hermes-broker`. Include the route/secret/recovery contract, test totals from the actual verify run, the two preserved Codex facts only as unrelated background if needed, and an explicit note that no settings, credentials, inference probes, or deployment changed.
