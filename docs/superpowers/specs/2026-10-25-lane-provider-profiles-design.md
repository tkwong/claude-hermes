# Per-lane provider profiles design

## Intent

Let a broker lane switch among Claude, an existing cliproxy/OpenAI route, and Kimi without leaving Claude Code. This addresses provider quota and availability while preserving the lane's Claude Code hooks, skills, MCP/shim, transcripts, and memory.

## Approved scope

Stage 1 covers broker lanes only. It does not cover metered `claude -p` heartbeat/scheduled runs, native Codex/Kimi runtimes, local-model certification, automatic cross-provider fallback, mid-turn switching, fleet configuration, credential creation, deployment, or paid inference probes.

The preserved native Codex pilot is a separate Stage 2 workstream.

## Configuration

`settings.json` gains an optional `laneProviders` object. Each named profile contains an Anthropic-compatible `baseUrl`, a `keychainService`, and a closed `models` map from user-facing aliases to wire model ids. No credential value is stored in settings.

Example shape only; it does not create this profile on any machine:

```json
{
  "laneProviders": {
    "kimi": {
      "baseUrl": "https://api.kimi.ai/coding",
      "keychainService": "hermes-kimi-code",
      "models": {
        "k3.1-pro": "kimi-k3.1-pro",
        "k3.1-pro-highspeed": "kimi-k3.1-pro-highspeed"
      }
    }
  }
}
```

Provider ids use lower-kebab-case. `claude`, `default`, and `laneApi` are reserved. Model aliases are non-empty and contain no whitespace or colon. The complete `/model` dropdown is limited to 24 settable choices plus the existing `default` sentinel: four legacy choices, four direct-Claude choices, and at most 16 named-provider aliases.

Existing `laneApi` and top-level `modelMapping` remain the default route for backwards compatibility. Existing unprefixed `/model` values retain their current meaning.

## Route syntax and behavior

`/model provider:model` selects an explicit route. `claude:opus` (and the other existing Claude aliases) means direct Claude Code subscription OAuth, bypassing both `laneApi` and top-level `modelMapping`. A named route such as `kimi:k3.1-pro` uses that profile's endpoint, keychain service, and wire model mapping.

The full route string is stored in the existing per-cwd `lane-overrides.json` `model` field, so `effort` merging and old override files keep working. `/model default` clears the override and returns to the daemon's existing default route.

Provider definitions are read through `getSettings()` when a lane spawns and when Discord handles/validates a model command. Changing a definition affects the next spawn only; it never mutates a live lane. Discord's dropdown is rebuilt at daemon boot.

## Failure and secret rules

- An unknown provider or alias, including one left in an old override file, refuses the spawn. It must not fall back to Claude or another endpoint.
- A missing named-provider keychain credential refuses the spawn and raises one alert per provider. It must not fall back to OAuth.
- The legacy default `laneApi` keeps its existing missing-credential OAuth fallback for compatibility.
- An explicit `claude:` route strips inherited `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, and `ANTHROPIC_API_KEY` so it cannot accidentally use the ambient proxy.
- Secrets continue through the private lane-env handoff. They must not enter tmux argv, logs, status output, settings, or the plan/spec.
- Only the selected profile's credential is read for a spawn; two lanes on different providers must not share or overwrite each other's environment.

## Fallback and recovery boundary

Automatic cross-provider fallback is out of scope. `fallback.chain`, model hops, hop-return probes, and the existing laneApi canary apply only to the legacy unprefixed default route. Explicit `claude:` and named-provider routes receive no global fallback chain and no laneApi canary.

A provider change during an in-flight legacy canary invalidates that verdict before it can quarantine, reset, or recycle based on the old endpoint. Ordinary SLA, reply, progress, recycle, resume, and transcript behavior remains unchanged.

## UX and observability

Discord registration accepts a dynamic model choice list. `/model` validates against the same list, persists the full route, and recycles only the invoking lane under the existing per-cwd rules.

A bare `/model` reports the configured provider/model/backend and the last-spawn provider/backend separately. It must not claim a configured route is active when no live lane exists. `/status` includes provider metadata for broker lanes. Invalid persisted routes produce an unavailable/invalid report, not an uncaught interaction error.

## Verification

Unit and integration tests must prove legacy compatibility, named route resolution, direct-Claude bypass, per-lane secret isolation, fail-closed unknown/missing credentials, disabled cross-provider fallback/canary, dynamic Discord choices, override persistence, and honest status reporting.

The branch must pass `bun run verify`. No real provider call is required for this PR. A post-merge Air thread canary and any runtime settings/keychain changes are a separate deployment operation.
