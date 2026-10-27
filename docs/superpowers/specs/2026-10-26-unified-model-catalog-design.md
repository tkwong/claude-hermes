# Unified Model Catalog Design

## Intent

Give every broker lane one consistent way to select a small set of current coding models, while preserving each machine's existing default. Show the real backend model instead of a Claude decoy in Discord and Telegram.

## Approved scope

Build a local combined candidate from `dd3fe90` and the friendly-model-selector work in `~/Projects/claude-hermes-model-selector`. Do not push, merge, change live settings, or restart a daemon during implementation. Local commits in the isolated worktree are allowed; they are candidate commits, not publication.

The five initial named routes are:

- `openai:sol` → `gpt-6.1-sol`
- `openai:astra` → `gpt-6-astra`
- `openai:luna` → `gpt-6-luna`
- `kimi:k3.1-pro` → `kimi-k3.1-pro`
- `kimi:k3.1-pro-highspeed` → `kimi-k3.1-pro-highspeed`

These are example profiles for the isolated canary, not new live configuration. The cliproxy credential stays in the existing keychain reference; no credential value enters source, logs, plans, or chat.

Air's Kimi default and mini/VM107's GPT defaults remain unchanged. Luna is an experimental but selectable route, not a default; its canary includes a normal lane smoke check and an Explore/subagent check where practical. Claude availability remains unverified and is not added to this round.

## Single route contract

`src/broker/lane-providers.ts` remains authoritative for `LaneRoute`, `resolveLaneRoute`, `laneModelChoices`, `isLaneModelChoice`, and the backend-name helper `modelDisplayName`. `/model provider:model` stores the full route in the existing per-cwd override. Existing unprefixed values, `laneApi`, top-level `modelMapping`, legacy credential fallback, and provider-specific recovery behavior remain unchanged.

Move the legacy `MODEL_CHOICES` constant into `lane-providers.ts` and re-export it from `lane-overrides.ts` for compatibility. `src/model-catalog.ts` may import `lane-providers.ts`; `lane-providers.ts` must not import `model-catalog.ts`. This prevents a module cycle.

`src/model-catalog.ts` owns choice parsing and configured/launched presentation, reusing `modelDisplayName` from `lane-providers.ts`. Provider labels use `provider: Friendly name (wire id)` so a user can see both the route family and actual backend. Unknown ids remain raw strings.

## Commands and status

Discord keeps the #135 spawn/provider/recovery contract and dynamic slash registration. Its configured/active backend text uses the friendly presentation, while `requestedProvider` and `launchProvider` remain distinct and only a live lane has an active provider. Decoys are never presented as the active backend.

Telegram gains `/model` through the adapted `executeLaneModelCommand`:

- Bare invocation reports configured and active provider/backend separately and can list numbered choices.
- Numeric index, friendly label, or full `provider:model` route resolves to the same canonical full route.
- Setting persists that full route without changing effort and recycles at most once. Invalid input does not write or recycle. Write failure does not recycle; recycle failure is reported separately from write failure.
- `/status` includes the same honest model report. Group commands only match the intended bot username.

`gpt-6-luna` is an experimental selectable route, not a global subagent model or a default. This change does not set a global subagent model.

Normal `/model` and `/status` present the last-spawn route/fallback plan, with the existing CC-internal-fallback-not-tracked caveat. They do not read live transcripts. Transcript `message.model` is evidence for the canary only, not a normal status data source.

## Reliability and validation

Reject an empty `models` map on every profile, including a later profile after a valid one. Keep the 24-settable-choice limit; this catalog uses 13 settable routes plus `default`.

Only `kimi-k3.1-pro` gets the already-approved 1,000,000 compact window. Do not infer windows for highspeed or Luna before measuring them. Explicit routes retain #135's no-global-fallback/canary rules.

## Verification and live canary

Use TDD for parser, presentation, command, and recovery changes. Run `bun run verify` on the final combined tree and inspect that no runtime settings or credentials entered the branch.

A real Air test-thread canary requires the candidate to be loaded at daemon boot, so it belongs in the next 04:35 maintenance window, not during the no-restart implementation phase. At that window, temporarily add only the five canary `laneProviders` profiles to Air's runtime settings with a backup, then restore the original settings afterward. No other machine receives these profiles. Use one designated test thread, preserve/restore its override, and roll back if readiness or reply behavior regresses.

For each of the five routes, verify actual transcript `message.model`, reply/tool behavior, latency, and that no silent cross-provider fallback occurred. Luna gets a normal lane smoke check plus an Explore/subagent check where practical. Highspeed/Luna compact windows remain unassigned until measured. If the window cannot restart Air, hold the live canary and report it as not verified.
