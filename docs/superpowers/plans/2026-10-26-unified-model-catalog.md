# Unified Model Catalog Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Combine #135/#118 with the friendly-model-selector into one per-lane `provider:model` catalog, with honest backend presentation, five initial coding routes, and Telegram `/model` support.

**Architecture:** Keep `lane-providers.ts` authoritative for route parsing and choices. Add `model-catalog.ts` for presentation only, then adapt the selector's command helper for Telegram and apply friendly presentation to Discord without weakening provider/recovery isolation.

**Tech Stack:** Bun, TypeScript, Discord/Telegram gateways, tmux Claude Code lanes, bun:test.

**Spec:** `docs/superpowers/specs/2026-10-26-unified-model-catalog-design.md`

## Global Constraints

- Work only in `worktree-model-catalog-20261026` at `dd3fe90`; local candidate commits only, no push, merge, live settings change, or daemon restart during implementation.
- Preserve Air/mini/VM107 defaults, unprefixed legacy routing, `laneApi`, modelMapping, credential fallback, and #135 recovery isolation.
- The only new canary profiles are `openai:{sol,astra,luna}` and `kimi:{k3.1-pro,k3.1-pro-highspeed}`. They are test configuration, not live configuration.
- Luna is an experimental selectable route, never a default; canary includes a normal lane smoke check and an Explore/subagent check where practical. No Claude route is added.
- Only `kimi-k3.1-pro` receives a 1,000,000 compact window; do not infer highspeed/Luna windows.
- No real inference before the 04:35 canary window. At that window, temporarily add only the five canary `laneProviders` profiles to Air's runtime settings with a backup, and restore the original settings afterward; no other machine receives them.
- Normal `/model` and `/status` use the last-spawn route/fallback plan; transcript `message.model` is canary evidence only.
- `lane-providers.ts` owns `modelDisplayName`; `model-catalog.ts` reuses it. No credential values in source, logs, plans, or chat.
- Preserve `lane-providers.ts` → no `model-catalog.ts` imports; compatibility re-exports flow through `lane-overrides.ts`.

## Review Focus

- A later profile with `models: {}` must be rejected just like the first empty profile (Task 1 test).
- A configured route or decoy must not be displayed as the active backend without a live lane (Tasks 1–2 tests).
- Full route persistence must preserve effort and never recycle for invalid input or a failed write (Task 2 tests).
- Explicit routes must retain #135's no-global-fallback/canary behavior (Task 3 verification).
- Group `/model` must not execute for another bot's mention (Task 2 test).
- Live canary must wait for a daemon-boot window; a green unit suite is not live verification (Task 3 runbook). The five profiles are temporarily added to Air's settings at that window and restored afterward, not left as live config.

---

### Task 1: Catalog model, presentation, and validation

**Files:**
- Modify: `src/broker/lane-providers.ts`
- Modify: `src/broker/lane-providers.test.ts`
- Modify: `src/broker/lane-overrides.ts`
- Modify: `src/broker/lane-overrides.test.ts`
- Modify: `src/broker/lane-fallback.ts`
- Modify: `src/broker/lane-fallback.test.ts`
- Create: `src/model-catalog.ts`
- Create: `src/model-catalog.test.ts`

**Interfaces:**
- `MODEL_CHOICES` moves to `lane-providers.ts` and is re-exported by `lane-overrides.ts`.
- `modelDisplayName(backendId: string): string` lives in `lane-providers.ts`; `model-catalog.ts` reuses it for configured/launched presentation.
- `ModelPresentation = { requestedId: string; backendId: string; name: string; provider?: string }`.
- `getModelChoices(mapping?: ModelMapping, providers?: LaneProviderMap): { name: string; value: string }[]`.
- `resolveModelChoice(input: string, mapping?: ModelMapping, providers?: LaneProviderMap): string | undefined`.
- `presentConfiguredModel(value: string, mapping: ModelMapping | undefined, options: { laneApi?: LaneApi; laneProviders?: LaneProviderMap }): ModelPresentation`.
- `presentLaunchedModel(launchModel: string | undefined, plan?: LaneFallbackPlan, launchProvider?: string): ModelPresentation | undefined`.

- [ ] **Step 1: Write failing catalog and validation tests**

Use the five approved profiles. Assert 13 settable routes plus `default`, labels shaped as `provider: Friendly name (wire id)`, exact route values, numeric/friendly/full-route parsing, unknown-id raw presentation, decoy-to-backend presentation, and a later empty profile rejected. Add `kimi-k3.1-pro` compact-window 1,000,000 only; highspeed and Luna must not gain guessed windows.

- [ ] **Step 2: Run the tests and confirm the new module/behaviors are missing**

Run: `bun test src/model-catalog.test.ts src/broker/lane-providers.test.ts src/broker/lane-fallback.test.ts`
Expected: `src/model-catalog.ts` missing and the later-empty-profile test fails.

- [ ] **Step 3: Implement catalog and per-profile validation**

Move `MODEL_CHOICES` into `lane-providers.ts` and re-export from `lane-overrides.ts`. Add friendly backend display, `getModelChoices`, `resolveModelChoice`, `presentConfiguredModel`, and `presentLaunchedModel` in `model-catalog.ts` using the interfaces above. Require a nonempty model map on every profile. Add only the approved Kimi compact window.

- [ ] **Step 4: Run Task 1 tests**

Run: `bun test src/model-catalog.test.ts src/broker/lane-providers.test.ts src/broker/lane-overrides.test.ts src/broker/lane-fallback.test.ts`
Expected: all pass.

- [ ] **Step 5: Commit Task 1**

```bash
git add src/broker/lane-providers.ts src/broker/lane-providers.test.ts src/broker/lane-overrides.ts src/broker/lane-overrides.test.ts src/broker/lane-fallback.ts src/broker/lane-fallback.test.ts src/model-catalog.ts src/model-catalog.test.ts docs/superpowers/specs/2026-10-26-unified-model-catalog-design.md docs/superpowers/plans/2026-10-26-unified-model-catalog.md
git commit -m "feat(models): add unified provider catalog presentation"
```

### Task 2: Telegram command and friendly Discord presentation

**Files:**
- Create: `src/commands/lane-model-command.ts`
- Create: `src/commands/lane-model-command.test.ts`
- Modify: `src/commands/telegram.ts`
- Modify: `src/commands/telegram.test.ts`
- Modify: `src/commands/start.ts`
- Modify: `src/commands/discord.ts`
- Modify: `src/commands/discord.test.ts`
- Modify: `src/broker/sessions.ts`
- Modify: `src/broker/sessions.test.ts`

**Interfaces:**
- `LaneModelCommandInput` adds `laneApi?: LaneApi`, `laneProviders?: LaneProviderMap`, and retains `modelMapping?: ModelMapping`.
- `executeLaneModelCommand(input): Promise<{ kind: "report" | "set" | "cleared" | "invalid" | "writeFailed" | "recycleFailed"; message: string }>`.
- Telegram `/model` and `/status` use that helper. Discord keeps #135's provider fields but uses Task 1 presentation.

- [ ] **Step 1: Write failing command tests**

Assert all five routes are listed, numeric/friendly/full-route selection stores the full route with effort unchanged, bare reports distinguish configured from active and show unavailable without a live lane, invalid input does not write/recycle, write failure does not recycle, and recycle failure is distinct. Assert another bot's mention does not execute `/model`.

- [ ] **Step 2: Write failing Discord/status presentation tests**

Assert backend display names replace decoys, configured and last-spawn providers remain distinct, active provider is unavailable in backoff, and hop notices use friendly backend names. Keep #135's recovery expectations unchanged.

- [ ] **Step 3: Run Task 2 tests and confirm failures**

Run: `bun test src/commands/lane-model-command.test.ts src/commands/telegram.test.ts src/commands/discord.test.ts src/broker/sessions.test.ts`
Expected: command module missing and presentation assertions fail.

- [ ] **Step 4: Implement command integration and presentation**

Adapt the selector's helper to `resolveLaneRoute`/`isLaneModelChoice`. Wire Telegram `/model` and `/status`, including correct bot-username matching and cwd/sessionKey handling. Apply Task 1 presentation to Discord and hop notices without changing recovery behavior.

- [ ] **Step 5: Run Task 2 tests**

Run: `bun test src/commands/lane-model-command.test.ts src/commands/telegram.test.ts src/commands/discord.test.ts src/broker/sessions.test.ts src/model-catalog.test.ts src/broker/lane-providers.test.ts`
Expected: all pass.

- [ ] **Step 6: Commit Task 2**

```bash
git add src/commands/lane-model-command.ts src/commands/lane-model-command.test.ts src/commands/telegram.ts src/commands/telegram.test.ts src/commands/start.ts src/commands/discord.ts src/commands/discord.test.ts src/broker/sessions.ts src/broker/sessions.test.ts
git commit -m "feat(commands): expose unified model selection"
```

### Task 3: Documentation, whole-branch verification, and canary runbook

**Files:**
- Modify: `docs/broker-operations.md`
- Create: `docs/superpowers/plans/2026-10-26-model-catalog-canary.md`

**Interfaces:**
- Documents Task 1–2 behavior and the exact test-only/live separation. No runtime configuration changes.

- [ ] **Step 1: Document the operator contract and canary runbook**

Document the unified route syntax, five initial profiles, friendly presentation, defaults, empty-map rejection, compact-window limits, and Telegram `/model`. Normal status uses the last-spawn route/fallback plan, with transcript `message.model` reserved for canary verification. The runbook temporarily adds only the five `laneProviders` profiles to Air's runtime settings at the window and restores them afterward, names the existing Discord test thread `1557663222583267355` only after re-verifying ownership, backup/restore steps, per-route transcript-model checks, a normal Luna lane smoke plus Explore/subagent check where practical, no other-channel posts, and rollback.

- [ ] **Step 2: Run focused tests**

Run: `bun test src/model-catalog.test.ts src/broker/lane-providers.test.ts src/broker/lane-overrides.test.ts src/broker/lane-fallback.test.ts src/commands/lane-model-command.test.ts src/commands/telegram.test.ts src/commands/discord.test.ts src/broker/sessions.test.ts src/config.test.ts tests/integration/lane-env-end-to-end.test.ts`
Expected: all pass.

- [ ] **Step 3: Run whole-branch verification**

Run: `bun run verify`
Expected: typecheck, lint, unit, smoke, integration all pass with zero failures.

- [ ] **Step 4: Review the diff and secret boundary**

Run `git status --porcelain`, `git diff --check dd3fe90...HEAD`, and `git diff --stat dd3fe90...HEAD`. Confirm only intended files changed, no runtime settings/credentials entered, and #135's fallback/canary isolation still holds. Run one fresh read-only reviewer without nested skills; fix Critical/Important findings with RED→GREEN tests, and record deferred minors.

- [ ] **Step 5: Commit documentation**

```bash
git add docs/broker-operations.md docs/superpowers/plans/2026-10-26-model-catalog-canary.md
git commit -m "docs(broker): prepare unified model catalog canary"
```

- [ ] **Step 6: Hold live canary for the maintenance window**

Do not restart during implementation. Only after the runbook is complete and the 04:35 window is explicitly active may the candidate boot for the single-thread acceptance. If that boot does not happen, report live canary as not verified rather than claiming success.
