# Hermes Broker — Operations & As-Built

**This is the canonical description of the running system.** It covers how the
broker actually behaves today and how to start, stop, debug, and recover it.
The pre-build design rationale is archived at
[archive/2026-06-10-broker-design-phase0.md](archive/2026-06-10-broker-design-phase0.md)
— read that only for *why* the architecture is shaped this way, never for what
the code does now.

---

## 1. What's deployed

The Hermes daemon routes Discord and Telegram messages to long-running,
**subscription-billed** interactive `claude --channels` sessions ("lanes") in
tmux, via an AF_UNIX broker + a per-lane MCP channel-shim. Gated behind
`discord.useBrokerSessions` / `telegram.useBrokerSessions`.

| | |
|---|---|
| **Code** | `~/Projects/claude-hermes` (this repo) |
| **Run dir (cwd)** | `~/Projects/claude-hermes/runtime` — a gitignored dir *inside* the checkout |
| **Runtime state** | `~/Projects/claude-hermes/runtime/.claude/hermes/` |
| **Process manager** | launchd user agent `com.benjaminwong.claude-hermes` |
| **Fleet** | the same checkout + the same layout on the Air, the Mac mini, and the iMac; each machine runs its own daemon with its own `runtime/` |

> Why a separate cwd: the daemon reads its settings/state from
> `<cwd>/.claude/hermes`. Running it from `runtime/` keeps daemon state out of
> the tracked tree (the repo's own `.claude/hermes/` is used only by e2e tests)
> while keeping it on the same disk as the code.

> ⚠️ **The daemon's real config is `runtime/.claude/hermes/settings.json`, not
> `~/.claude/`.** Editing the wrong one is the most common way to "change a
> setting" and see nothing happen.

### Runtime state files (`runtime/.claude/hermes/`)

| file | purpose |
|---|---|
| `settings.json` | daemon config — tokens, allowlists, channel→cwd map, `useBrokerSessions`, `laneApi`, `fallback` |
| `logs/daemon.log` | combined stdout/stderr (launchd appends here) |
| `inbox.db` | durable SQLite inbox — every inbound row, `pending`→`delivered`→`answered`, plus `message_log` |
| `broker-sessions.json` | persisted lane registry (sessionKey, tmux name, token, state) |
| `broker-status-msgs.json` | the edit-in-place status/working-indicator message per channel |
| `daemons.json`, `daemon.pid` | crash-safe daemon registry (atomic tmp-write + rename) |
| `restart-guard.json` | persisted exit timestamps for the restart-storm brake |
| `degraded.json` | sentinel written when the brake holds a degraded daemon up |
| `gateway-last-alive.json` | last-known-good gateway timestamp for the deaf-sweep |
| `sweep-dm-channels.json` | DM channels the REST sweep is allowed to inspect |
| `telegram-offset.json` | Telegram getUpdates offset (per-bot: `telegram-offset-<label>.json`) |
| `state.db`, `state.json` | heartbeat schedule, message history, FTS index |

---

## 2. Process management (launchd)

The daemon runs under `~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist`:

- **`RunAtLoad`** — starts at user login.
- **`KeepAlive { SuccessfulExit: false }`** — respawns on crash / signal death,
  stays down after a clean `exit(0)` (so `bootout` actually stops it).
- **`ThrottleInterval 15`** — a boot-time crash can't hot-loop.
- **Hardcoded `PATH`** — launchd agents get a bare environment; the daemon
  spawns `claude` (`~/.local/bin`) and `tmux` (`/opt/homebrew/bin`, or
  `/usr/local/bin` on the Intel iMac) for lanes, so those dirs are in the
  plist's `EnvironmentVariables.PATH`. launchd does **not** read `~/.zshrc`, so
  anything a lane needs must be in the plist.

> ⚠️ A GUI launchd agent starts at **login**, not at boot. If the Mac reboots to
> the login window and nobody logs in, the bot stays down. (Acceptable on an
> always-logged-in personal machine; the 2026-06-10 reboot outage — daemon dead
> from 08:42 until a manual restart — is what motivated moving off `nohup`.)

### Operate it

```bash
# Restart (use this after pulling code changes — picks up the new src/)
launchctl kickstart -k gui/$(id -u)/com.benjaminwong.claude-hermes

# Stop (won't respawn until next login or bootstrap)
launchctl bootout gui/$(id -u)/com.benjaminwong.claude-hermes

# Start / re-register after editing the plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist

# Is it alive? (column 1 = pid, or '-' if not running)
launchctl list | grep claude-hermes
```

Do **not** start it by hand with `nohup bun … start` anymore — two managers
fighting over one daemon (and one pidfile) is avoidable confusion. The
token-scoped gateway lock (`src/broker/gateway-lock.ts`) now catches the
two-daemon case even across different cwds, but the operational rule stands.

> **Deploy ≠ git.** The daemon reads `src/` only at boot, so a `git pull` (or an
> edit) changes nothing until the process restarts. "Deployed" means *restarted*
> — verify by checking the boot banner in `logs/daemon.log`, not by looking at
> the working tree. On the shared fleet, land code first and restart in the
> nightly window.

> **Restart hygiene:** a restart runs `reconcileOnBoot`, which **kills surviving
> tmux lanes** (their broker tokens are unrecoverable across a restart). A lane
> that was mid-turn loses its in-flight work; the durable inbox replays the
> unanswered row when the user next messages that channel. So prefer to restart
> when lanes are idle. On this fleet, non-urgent restarts are queued for the
> **04:35 HKT maintenance window** rather than taken during the day.

> **Restart-storm brake:** both watchdogs recover by `process.exit(1)` and let
> launchd respawn. launchd has no give-up-after-N, so a root cause that survives
> a restart would loop forever. `restart-guard.json` persists exit timestamps
> across restarts (an in-memory counter always reads zero on a fresh process);
> past a cap in a rolling window the daemon **refuses to exit** and instead
> escalates via `degraded-alert.ts` — sentinel file first (no network), then
> Telegram, then Discord. If you see `degraded.json`, the daemon is deliberately
> up-but-broken and waiting for you.

---

## 3. Observability & recovery

```bash
RUN=~/Projects/claude-hermes/runtime/.claude/hermes

# Live daemon log
tail -f $RUN/logs/daemon.log

# Running lanes (tmux sessions named hermes-workspace-<hash>-<rand>)
tmux ls

# Attach to a lane to watch the interactive claude session
tmux attach -t hermes-workspace-<hash>-<rand>     # detach with ctrl-b d

# Inbox: anything stuck unanswered?
sqlite3 $RUN/inbox.db \
  "SELECT seq, session_key, chat_id, state,
          datetime(created_at/1000,'unixepoch','+8 hours')
   FROM inbox WHERE state != 'answered' ORDER BY seq"
```

**Reading a lane's tmux pane.** A spinner that is not moving means the lane is
dead, not busy — compare two captures a few seconds apart before concluding
anything from a single screenshot.

**Stranded inbox rows.** A row stays `delivered` (never `answered`) when a lane
read the message but no successful final reply explicitly completed it. Final
replies now close only their exact scope (#94), never a prefix or all delivered
rows. The shim defaults to one oldest unanswered message in the destination chat;
combined, out-of-order, and cross-chat answers must pass `completed_seqs` from
channel `meta.inbound_seq`. Progress closes nothing; silent completion uses the
same exact scope. Replay is capped at `REPLAY_MAX_DELIVERED_AGE_MS` = 48h.
To clear them deliberately anyway (back up first):

```bash
cd $RUN && cp inbox.db inbox.db.bak-$(date +%F)
sqlite3 inbox.db \
  "UPDATE inbox SET state='answered', answered_at=CAST(strftime('%s','now') AS INTEGER)*1000
   WHERE state != 'answered'"
```

**Usage-policy refusal.** When someone posts a credential (or anything else
Anthropic's classifier refuses), the lane's turn ends on `⏺ API Error: … usage
policy` and every generic remedy re-feeds it: the nudge types into the same
transcript, a recycle `--resume`s it, and `/reset` replays the owed row. Even a
clean fresh session reads the text back: it calls `fetch_history` (served from
`message_log`) and `recall_memory` (the lane's `<cwd>/.claude/hermes/state.db`
`messages` mirror), and both hold a copy — a hand `/reset` on 2026-09-28 was
refused again that way. The SLA sweep handles it: on an idle pane ending on
that bullet it **first** quarantines the lane's owed rows — marks them
`answered` and overwrites their `message_log` and recall copies with a
bilingual `[已隔離 … / quarantined …]` placeholder — then resets to a fresh
session, with one 🛑 channel notice (resend without the secret, rotate what was
posted) and one alert. The `inbox` row keeps its text as the forensic record;
nothing replays an answered row. Two auto-resets per lane per hour at most;
after that it holds and alerts once per owed row, because what a reset does not
clear (memory, CLAUDE.md, the same secret posted again) is the source. Fix
that, then quarantine by hand — blank the history copy **before** closing the
row, since the match is on the still-owed row — and `/reset`:

```bash
sqlite3 inbox.db <<'SQL'
.timeout 8000
UPDATE message_log SET content='[quarantined]'
 WHERE direction='in' AND EXISTS (SELECT 1 FROM inbox i
   WHERE i.session_key=message_log.session_key AND i.chat_id=message_log.chat_id
     AND i.content=message_log.content AND i.session_key='<key>'
     AND i.state IN ('pending','delivered'));
UPDATE inbox SET state='answered', answered_at=CAST(strftime('%s','now') AS INTEGER)*1000
 WHERE session_key='<key>' AND state IN ('pending','delivered');
SQL
```

Then blank the recall copies in the lane's `state.db` (`UPDATE messages SET
content='[quarantined]' WHERE origin='inbox' AND origin_id IN ('<seq>',…)`;
the FTS trigger re-indexes). To reset from the host instead of the channel:
move the transcript aside, `tmux kill-session` the lane, confirm the `claude`
pid is gone, then move aside the ~300-byte stub `.jsonl` claude re-creates on
shutdown — left in place, the respawn `--resume`s it. The broker respawns the
lane fresh within about a minute.

Do not open the quarantined rows to check them — they carry the secret, and
reading them into any session re-feeds the classifier. Select by id and print
counts only. Rotating the posted credential is always a human step.

---

## 4. Egress security model

A lane is an interactive Claude session fed untrusted Discord/web content, so
**every broker→Discord text path is gated** by `assertBrokerEgressAllowed`
(`src/commands/discord.ts`) before any API call. Both `brokerReply` and
`brokerProgress` run it; the `chat_id` is lane-supplied, so an ungated path is
an exfiltration primitive.

The gate is two checks:

1. **Allowlist** — `chat_id` must be in the union of `channelDirectories` keys ∪
   `listenChannels` ∪ known thread channels ∪ **verified DM channels**. A DM
   channel id never appears in the config maps, so `verifyDmChannel` does a
   `GET /channels/{id}` and admits only a **type-1** (1:1) DM whose recipient is
   an allowlisted user — group DMs (type 3) and guild channels are barred. The
   result is cached per boot (pre-warmed on authorized inbound DMs) and dropped
   by `clearDiscordAuthCaches()` when `allowedUserIds` changes on hot-reload, so
   a revocation takes effect without a restart.
2. **Ownership** — the replying `sessionKey` must own that `chat_id` (a thread
   accepts its own lane or its parent channel's lane; a plain channel/DM is owned
   only by its workspace lane). Stops lane A replying into lane B's channel.

The worst a gated lane can reach is a DM with an already-allowlisted user.

> ⚠️ **This gate controls where a lane can *speak*, not what it can *do*.** Lanes
> spawn with `--dangerously-skip-permissions` and never consult
> `settings.security`, whose four tiers apply only to the metered `claude -p`
> path. Treat every lane as full shell access on the host — see the README's
> *Access control* section before exposing one to anyone else.

---

## 5. Key settings (`discord` block)

Values below are this machine's; the shape is what matters.

| key | current | meaning |
|---|---|---|
| `useBrokerSessions` | `true` | route runs through the broker (vs. metered `claude -p`). One-flip rollback to `false`. |
| `idleReapMinutes` | `0` (disabled) | reap a lane after N idle minutes; it cold-starts on the next message. Default 60. Held at 0 here — see §6. |
| `connectTimeoutSeconds` | `300` | how long a freshly-spawned lane has to say hello. Must cover resuming a multi-MB transcript while a compact runs; too tight kills booting lanes. |
| `gatewaySweepMinutes` | default `10` | REST cross-check for a one-way-deaf gateway; a hit is recovered *and* forces a fresh IDENTIFY. |
| `channelDirectories` | 11 entries | channel id → project cwd for that channel's lane. A channel with no entry shares the daemon-cwd lane (trust-seeded at boot) — except a *reply* to this bot there, which gets a one-line "not my channel" pointer instead of a lane. |
| `listenChannels` | 11 ids | channels the bot answers without an @-mention |
| `streamChannels` | 7 ids | channels that get the live `⏳ <tool>` activity feed. Read live from settings — no restart needed. Threads inherit from the parent. |
| `statusChannelId` | 1 id | where daemon-level status/degraded notices go |
| `allowedUserIds` | 1 id | fail-closed allowlist. Snowflakes are read from the raw settings **text**, not `JSON.parse` (which silently rounds ids past `Number.MAX_SAFE_INTEGER`). |
| `userLanes` | unset | user id → the lane cwds they may reach. Unset = unscoped; set = fail-closed, checked against the *resolved* cwd. |
| `workingIndicator` | default `true` | post-final ⏳ indicator while a lane keeps working after replying |

Top-level blocks that affect lanes: `laneApi` (`baseUrl` + `keychainService`;
the token is read from the macOS keychain at spawn and never stored in
settings; it also wires the reply-SLA recovery-ladder canary — without it the
ladder still gives a stuck row one fresh session, then holds), `fallback.chain` (real model ids tried in order, translated at spawn
into `fallbackModel` / `modelOverrides`), and `contextRelief`. Per-lane model /
effort overrides live in `.claude/hermes/lane-overrides.json`, not here.

### Lane provider profiles

Optional top-level `laneProviders` gives broker lanes explicit Anthropic-compatible
provider routes without storing credentials in settings:

```json
{
  "laneProviders": {
    "kimi": {
      "baseUrl": "https://provider.example/anthropic",
      "keychainService": "hermes-kimi-code",
      "models": {
        "k3.1-pro": "kimi-k3.1-pro"
      }
    }
  }
}
```

Provider ids are lower-kebab-case; `claude`, `default`, and `laneApi` are reserved.
Each profile has a closed alias → wire-model map. The `/model` menu allows 24
settable choices plus `default`: the four legacy models, four direct-Claude routes,
and at most 16 named-provider aliases.

- `/model kimi:k3.1-pro` stores the full route in `lane-overrides.json` and recycles
  the invoking lane. Other lanes on the same cwd pick it up on their next spawn.
- `/model claude:opus` (also `sonnet` / `haiku` / `fable`) uses direct Claude Code
  OAuth, bypassing `laneApi` and top-level `modelMapping` and stripping ambient
  Anthropic proxy variables. `/model default` clears the override and restores the
  legacy daemon default.
- Provider definitions are resolved at spawn and command time; changing one does
  not mutate a live lane. Dropdown changes appear only when commands are rebuilt
  at daemon boot. There is no mid-turn or automatic cross-provider fallback.
- An unknown provider/alias or an unreadable named-provider keychain item refuses
  the spawn rather than falling back to OAuth. Missing named credentials alert at
  most once per provider on repeated attempts. The legacy unprefixed `laneApi`
  route deliberately keeps its old missing-credential OAuth fallback.
- Explicit `claude:` and named-provider routes do not inherit `fallback.chain`,
  model hops, hop-return probes, or the laneApi canary. A provider change also
  invalidates an in-flight legacy canary verdict. Secrets still travel through the
  private lane-env handoff, never tmux argv, logs, or status output.

A bare `/model` and `/status` distinguish configured route/backend from the
last-spawn provider/backend; no live lane means active is unavailable, and an
invalid persisted route is reported as invalid rather than throwing. Friendly
names come from the shared catalog (for example `GPT 6.1 Sol` and
`Kimi 3.1 Pro`); unknown wire ids stay raw. Normal reports use the supervisor's
last-spawn route and fallback plan, including the existing caveat that
CC-internal fallback is not tracked. They do not inspect live transcripts;
transcript `message.model` is canary evidence, not a status data source.

The unified catalog has 13 settable routes plus `default`: four legacy choices,
four direct-Claude choices, and these five named routes. The named profiles are
isolated canary examples, not new fleet defaults; Luna is experimental and is
never a default or a global subagent model.

| route | wire model |
|---|---|
| `openai:sol` | `gpt-6.1-sol` |
| `openai:astra` | `gpt-6-astra` |
| `openai:luna` | `gpt-6-luna` |
| `kimi:k3.1-pro` | `kimi-k3.1-pro` |
| `kimi:k3.1-pro-highspeed` | `kimi-k3.1-pro-highspeed` |

Air's Kimi default and mini/VM107's GPT defaults remain machine configuration,
unchanged by the catalog. Every provider profile must have a nonempty `models`
map; an empty later profile is rejected just like an empty first one. Only
`kimi-k3.1-pro` has the approved 1,000,000-token compact window. Highspeed and
Luna have no inferred window.

Telegram `/model` accepts a number, friendly name, or full `provider:model`
route and persists the canonical full route without changing effort. Invalid
input and failed writes never recycle; a failed recycle is reported separately
from a failed write. `/status` appends the same configured/last-spawn report.
Group commands scoped to another bot are ignored.

Real provider canaries and runtime settings/keychain changes are deployment
work, not part of the provider-profile code change.

`emailWatcher` turns `watch_task` email watches from deadline-only into real
wakes: `{ "accounts": [{ "email", "serviceAccountKeyFile" } | { "email",
"oauthCredentialsFile" }], "intervalMs"? }` (default 45s, floor 15s). Paths
only — the key / refresh token stays in its file. It runs in-process on every
machine (watches live in that daemon's own `inbox.db`), polls Gmail
`messages.list?q=after:` **only while an open email watch exists**, keeps a
per-mailbox watermark in `inbox.db` (`email_watch_state`) so restarts and
failed polls are caught up, and never fires on mail older than the watch.
Absent = off; every watch still fires at its deadline. Boot-time config.

### legacyBots (temporary)

`telegram.legacyBots` is an explicitly-temporary strangler config for the
macmini fleet migration: `[{ "token", "cwd", "label?", "allowedUserIds?" }]` —
each entry runs one extra getUpdates gateway whose bot is hard-bound to that
project `cwd`, so DMs **and** group messages to a legacy team bot all land in
that project's lane and replies go back out via the same bot (zero
team-visible change). Per-bot `allowedUserIds` falls back to the main
`telegram.allowedUserIds`; `label` names the per-bot offset file
(`telegram-offset-<label>.json`). Duplicate `cwd`s keep the first entry only.
Deleting the block fully removes the legacy path — no other config or code
references it.

---

## Optional task stop gate（v2，default-off）

此功能係 execution discipline，唔係新工具授權器；部署／enforce 必須另外批准。唔將 v1 reply-completeness shadow 數字當 v2 completion evidence。

- Profile：`~/.claude/hermes-task-stop/profile.json`，必須 mode `0600`、`version:2`、`enabled:true`、`mode:"shadow"|"enforce"`。
- `enrollment` 明確列 `id,rootSeq,sessionKey,chatId,cwd,ownerId,goal,scopeText,acceptance[]`；root 必須係已入庫、真 Discord owner request。`acceptance` 每項列 `id,description,evidenceKind,dependsOn,allowedMilestones`；metadata／引用文字唔會自動變批准。
- `judge` 列 `baseUrl`（HTTPS）、`model`、`timeoutMs`（≤8000）、`maxEvidenceChars`（≤12000），可指定 `keychainService` 名；唔可存 credential。獨立judge endpoint唔繼承lane credential，明確keychain reference優先；模型仍無工具。
- `awaiting_input` 收到owner對已綁question嘅真reply會恢復同scope新revision。其他恢復／改scope用host profile `control:{action:"resume"|"revise",inboundSeq,revision}`；revision要恰好加1、inbound要較新且有可信root/outbound reference。Resume唔改scope、唔能解除awaiting_approval；新批准必須revise完整enrollment（rootSeq=inboundSeq）。同control重讀冇重複reset。
- Broker 唯一持久狀態在 `inbox.db` 嘅 `task_contracts/task_bindings/task_reviews/task_anchors`。Message ACK 同 task complete 分開；只有合規 review＋送達 outcome 才改 task。
- `continue` 回傳要求真正續做嘅 tool feedback，不 egress／不關 seq；restart/SLA recovery 會帶返已保存 nextStep。每 revision最多8次，首輪後連續2次無進展會停成blocked，唔會假裝complete。
- `awaiting_input/awaiting_approval/blocked` 可以正常回答同關訊息，但task仍未完成。新指示有可信root/outbound reference可綁同task；無可信綁定則暫停舊task，唔猜新scope。
- 目前 host local-check adapter 只核 exact `bun test <relative-test-files>` command、同一execution cwd、綁定turn、最新attempt嘅真test summary及target/test files fingerprint；criteria可帶 `check:{command,targetPath}`。較新failed／pending rerun會失效舊pass。其餘commands／外部effects冇對應host receipt時保持未驗證，不以tool success冒稱成功。
- Shadow只記prediction，唔要求executor做多一步；`enabled:false` 每次RPC即時讀取，ordinary delivery保留。取消task／撤銷revision會fence舊review。
- `bun scripts/eval-task-stop.ts` 預設離線，只測routing；實際model評估要經批准先加 `--live --profile <private-profile>`，最多30題。Production canary必須驗到真下一步執行及成果，唔只係JSON verdict。
- Installer必須包括 `task-stop-policy.ts`；deploy要用clean durable release，唔只改plugin cache。保留現行release其他已批改動，唔以舊base覆蓋。

## 6. Known follow-ups

The 2026-06-10 adversarial review of the Phase-1 branch raised six items. Four
have shipped; the state of each is recorded here so the list isn't re-litigated.

**Still open:**

1. **No per-user DM isolation.** All DM lanes collapse to
   `workspaceKey(daemon cwd)`, so a second allowlisted user would share one lane
   — and a channel with no `channelDirectories` entry lands in that same lane.
   `userLanes` (`src/user-lanes.ts`) scopes *which* lane a person can reach, but
   not what that lane can do, and `security.allowedTools` is global. Harden
   before adding a second user.
2. **Idle-reap is deployed but held at `0` here.** The three POC bugs are fixed
   and covered by tests in `src/broker/sessions.test.ts` — `breaker-open` lanes
   are excluded, the idle clock is bumped by egress and transcript activity (not
   just inbound) so a lane can't be killed mid-turn, and the sweep no longer
   races the per-lane serialization chain. The setting stays at `0` on this
   machine by preference, not because of a known defect.

**Shipped:**

3. **create_thread leaving the parent inbox row unanswered** — thread creation
   retains its existing parent-row handoff path. Reply completion is separate:
   #94 replaces implicit prefix/backlog closure with validated `completed_seqs`.
   A combined reply must name every covered row; unfinished rows remain owed.
4. **`knownDMs` surviving allowlist revocation** — `clearDiscordAuthCaches()` is
   called from the settings hot-reload when `allowedUserIds` changes.
5. **Shim RPC acks with no deadline** — `RPC_ACK_TIMEOUT_MS` (default 90s,
   overridable via `HERMES_RPC_ACK_TIMEOUT_MS`) bounds the wait, and
   `replyChains` entries are deleted on disconnect and recycle.
6. **Two-daemon / stale-registry wedge** — `src/broker/gateway-lock.ts` keys the
   single-flight lock by hashed bot **token** in a cwd-independent location, so
   two daemons in different directories resolve the same lock file instead of
   silently stealing each other's socket; a stale lock from a dead pid is
   reclaimed. `reconcileOnBoot` additionally kills unadoptable tmux lanes left
   by a previous broker, and a later sweep mops up orphans that never re-hello.
