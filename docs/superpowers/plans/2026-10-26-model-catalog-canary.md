# Unified Model Catalog Canary Runbook

This is a live acceptance procedure, not part of implementation verification.
A green unit suite does not prove any provider route works.

## Boundaries

- Run only on Air during an explicitly active 04:35 HKT maintenance window.
- Boot the reviewed local candidate through the normal approved maintenance
  process. Do not treat a commit, push, or working-tree edit as deployment.
- Add only the two test profiles containing the five approved aliases. Do not
  copy them to mini or VM107, change a machine default, or set a global subagent
  model. Remove them after the canary.
- Luna is an experimental selectable route. Do not infer a compact window for
  Luna or highspeed; only `kimi-k3.1-pro` has the 1,000,000-token window.
- Use one existing Discord test thread, candidate id `1557663222583267355`.
  Re-verify that Air owns that exact thread and its parent before posting. If
  ownership is unclear, choose another already-designated test thread instead.
  Do not post canary traffic to any other channel.
- Never print settings, lane-env files, keychain values, tokens, or message
  bodies into the canary record. Record only route, result, latency, and model
  ids.

## 1. Pre-flight and backups

Confirm the candidate passed `bun run verify`, the daemon is otherwise healthy,
and the maintenance window explicitly permits both the candidate boot and the
final restore boot. Record the candidate commit and daemon boot time.

Resolve the test thread's current parent/cwd mapping from Air's live settings.
Call it `TEST_CWD`; do not infer it from the thread id. Confirm the lane key is
`thread:discord:1557663222583267355` after substituting the verified thread id.

```bash
RUN="$HOME/Projects/claude-hermes/runtime/.claude/hermes"
SETTINGS="$RUN/settings.json"
OVERRIDES="$RUN/lane-overrides.json"
STAMP="$(date +%Y%m%d-%H%M%S)"
SETTINGS_BACKUP="$SETTINGS.bak-model-catalog-$STAMP"
OVERRIDE_BACKUP="$OVERRIDES.bak-model-catalog-$STAMP"
cp -p "$SETTINGS" "$SETTINGS_BACKUP"
if [ -f "$OVERRIDES" ]; then
  cp -p "$OVERRIDES" "$OVERRIDE_BACKUP"
fi
```

Preserve the test cwd's entry in the daemon's shared override file for
restoration. Do not run other `/model` or `/effort` changes during the canary.

Obtain the already-approved Anthropic-compatible cliproxy base URL and keychain
service reference from the operator's existing provider configuration. Export
them as `CANARY_BASE_URL` and `CANARY_KEYCHAIN_SERVICE`; do not echo either into
chat or the canary record. The credential itself stays in keychain.

## 2. Temporarily add the five routes

Use Python rather than JavaScript/jq to rewrite settings: Discord snowflakes in
`allowedUserIds` exceed JavaScript's safe-integer range. This script preserves
those integer values, refuses to replace existing named profiles, and adds no
other setting.

```bash
export SETTINGS CANARY_BASE_URL CANARY_KEYCHAIN_SERVICE
python3 -I - <<'PY'
import json
import os
from pathlib import Path

path = Path(os.environ["SETTINGS"])
settings = json.loads(path.read_text())
if settings.get("laneProviders"):
    raise SystemExit("laneProviders already exists; stop instead of replacing live profiles")
api = {
    "baseUrl": os.environ["CANARY_BASE_URL"],
    "keychainService": os.environ["CANARY_KEYCHAIN_SERVICE"],
}
settings["laneProviders"] = {
    "openai": {
        **api,
        "models": {
            "sol": "gpt-6.1-sol",
            "astra": "gpt-6-astra",
            "luna": "gpt-6-luna",
        },
    },
    "kimi": {
        **api,
        "models": {
            "k3.1-pro": "kimi-k3.1-pro",
            "k3.1-pro-highspeed": "kimi-k3.1-pro-highspeed",
        },
    },
}
path.write_text(json.dumps(settings, indent=2, ensure_ascii=False) + "\n")
PY
```

Boot Air's candidate only after the settings backup and profile write succeed.
Verify the new daemon pid/boot banner and a normal non-model reply in the test
thread before testing routes. If readiness regresses, execute rollback.

## 3. Exercise each route

For every row below:

1. In the verified test thread, run `/model` with the full route. Confirm the
   reply says the friendly backend name and one recycle, and that effort did not
   change.
2. Run `/status`. Confirm configured provider/backend and last-spawn
   provider/backend are distinct fields, the active backend is friendly rather
   than a Claude decoy, and no-live-lane states say unavailable.
3. Send one harmless prompt requiring a reply and one harmless read-only tool
   action. Record reply success, tool behavior, and observed latency.
4. Read the lane's actual transcript path from the supervisor's session id and
   `transcriptPathFor(TEST_CWD, sessionId)`; do not guess a transcript filename.
   Inspect only model fields, for example
   `jq -r 'select(.message.model != null) | .message.model' "$TRANSCRIPT"`.
   The post-prompt assistant entry must equal the expected wire id below.
5. Check that no silent cross-provider hop occurred. Normal `/model` and
   `/status` still report only the last-spawn route/fallback plan; the
   transcript check is the live wire-model evidence.

| route | expected transcript `message.model` |
|---|---|
| `openai:sol` | `gpt-6.1-sol` |
| `openai:astra` | `gpt-6-astra` |
| `openai:luna` | `gpt-6-luna` |
| `kimi:k3.1-pro` | `kimi-k3.1-pro` |
| `kimi:k3.1-pro-highspeed` | `kimi-k3.1-pro-highspeed` |

For Luna, additionally run a normal lane smoke conversation and, where
practical, an Explore/subagent task. Luna remains only the explicitly selected
lane route; do not configure it as a global subagent model.

Stop at the first missing credential, wrong wire model, cross-provider fallback,
lost reply, or tool/readiness regression. A failed route is not verified.

## 4. Restore and roll back

Restoration is required after both success and failure:

1. Restore the original settings and the daemon's actual override file. Do not
   run `/model default` afterward: byte-for-byte restoration is the only
   override-cleanup step, and another clear would delete the restored original.

   ```bash
   cp -p "$SETTINGS_BACKUP" "$SETTINGS"
   if [ -f "$OVERRIDE_BACKUP" ]; then
     cp -p "$OVERRIDE_BACKUP" "$OVERRIDES"
   else
     rm -f "$OVERRIDES"
   fi
   ```

   The `else` branch applies only when no override file existed before this
   canary; the no-other-changes rule above makes the canary-created file safe
   to remove.
2. Boot the daemon again inside the same approved window so Discord command
   choices are rebuilt without the temporary profiles. Verify the restored
   daemon pid/boot banner, original default route, and a normal test-thread
   reply.
3. Confirm settings match `SETTINGS_BACKUP` with `cmp`. If an override backup
   exists, confirm `OVERRIDES` matches it with `cmp`; otherwise confirm the
   canary-created override file is absent. Confirm no canary profiles remain
   and no other machine or channel was changed.

If the candidate itself is implicated, roll back to the prior reviewed daemon
code using the normal maintenance rollback, then perform the same settings and
override restoration. If the window cannot permit the required boot or restore,
leave live canary marked **not verified** and keep the original configuration
restored before yielding.
