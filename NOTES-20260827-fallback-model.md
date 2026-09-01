# Fallback model — reaching a non-Anthropic model from Claude Code

2026/08/27 · branch `feat/broker-poc` · all findings below were **measured**, not inferred.

## The problem

`settings.fallback.model` was `claude-sonnet-5` — the same account and the same quota
pool as the primary. It recovers nothing from the two cases that actually kill the
fleet: a quota wall, or Anthropic down org-wide. And **lanes had no fallback at all**;
hermes's upstream-block handling can only *hold* a blocked lane.

## Two verified findings

**1 · The `fallbackModel` settings key works in interactive sessions.**
The docs say `--fallback-model` "only works with `--print`". That caveat binds the
**CLI flag**, not the settings key. An interactive session whose primary was
force-529'd printed `Switched to … due to high demand for …` and finished the turn on
the fallback.

**2 · A foreign model id needs a decoy, because the request *shape* changes.**
For a model **in** Claude Code 2.1.235's registry, system-reminders fold into a single
`role:"user"` message (`roles=[user]`). For a model **outside** it, a separate
`{role:"system"}` entry appears in `messages[]` (`roles=[user,system]`).

- cliproxy's **Anthropic** path tolerates `role:"system"` — `claude-opus-5` and
  `claude-sonnet-5` are both outside the registry and both return 200.
- cliproxy's **OpenAI converter rejects it**: `400 {"detail":"System messages are not
  allowed"}`. So `fallbackModel: ["gpt-5.6-sol"]` switches and then dies.

Registry membership, as measured:

| in registry | out of registry |
|---|---|
| `claude-opus-4-6`, `claude-sonnet-4-6`, `claude-haiku-4-5-20251001`, `claude-3-7-sonnet-20250219` | `claude-opus-5`, `claude-sonnet-5`, `gpt-5.6-sol` |

## The fix — a decoy plus `modelOverrides`

`modelOverrides: Record<string, string>` rewrites the wire model id while keeping the
registry request shape. So: name a **registry** model, then override it.

```jsonc
{ "fallbackModel":   ["claude-sonnet-5", "claude-sonnet-4-6"],
  "modelOverrides":  { "claude-sonnet-4-6": "gpt-5.6-sol" } }
```

On the wire that is `gpt-5.6-sol roles=[user]` — accepted, and answered.
**No cliproxy change was needed.** Full three-hop chain verified end to end:
`claude-opus-4-6` (529 ×4) → `claude-sonnet-5` (529 ×3) → `gpt-5.6-sol` → PONG.

## What shipped

- **`src/broker/lane-fallback.ts`** — `planLaneFallback(chain, spawnModel)` turns a
  chain of real ids into the `fallbackModel` / `modelOverrides` pair. A decoy is never
  allowed to shadow the lane's own model or another chain entry (either would silently
  reroute a turn meant to stay put); if the pool runs out, the entry is dropped and
  **logged**, never silently swallowed. `modelSpawnArgs(model)` does the same job for a
  single `claude -p`.
- **`src/broker/sessions.ts`** — the per-cwd `/model` override block moved to *before*
  the settings blob is built, because the decoy choice depends on the resolved
  `spawnModel`. The plan is merged into the existing `--settings` seam.
- **`src/runner.ts`** — the metered path (heartbeat, scheduled jobs, `send`) had no
  `--settings` at all, so it could not reach a foreign model. Both spawn paths now go
  through `modelSpawnArgs()`. It already routes through cliproxy when `fallback.api` is
  empty, so nothing else was needed. **A native id returns byte-identical argv** — the
  metered path only changes when a foreign model is actually configured.
- **`settings.fallback.chain`** (new, `src/config.ts`) — non-strings are coerced away
  rather than trusted: a stray number reaches the lane's `--settings` and makes `claude`
  refuse to start, muting the lane far from the typo that caused it.

Fleet config, all three machines:
`fallback = {"model": "gpt-5.6-sol", "api": "", "chain": ["claude-sonnet-5", "gpt-5.6-sol"]}`.
`claude-sonnet-5` stays first: via cliproxy it is a different upstream account, so it
covers a personal quota wall at the same quality tier; `gpt-5.6-sol` is the hop that
survives Anthropic being down.

## Limits

- This is **spawn-time** config — a lane picks up a change on recycle, the daemon on restart.
- It fires on *overloaded / unavailable*, not on a bad answer. A degraded-but-responding
  upstream is not covered.
- `gpt-5.6-sol` behind a decoy id means transcripts show the decoy name; the real id is
  only visible on the wire.

## Tests

`bun test src` — Air 2036 / mini 1926 / iMac 1879, **0 fail**; `tsc --noEmit` clean on all
three. 17 tests in `src/broker/lane-fallback.test.ts`, 4 in `src/config.test.ts`, 3 in
`src/broker/sessions.test.ts`.
