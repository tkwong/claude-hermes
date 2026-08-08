# MacMini Team-Agent Fleet → hermes-broker Migration — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move the MacMini's hand-rolled per-project Claude+Telegram *team* agent fleet onto the hardened hermes broker, **in place on the mini**, without disrupting the teams — one bot, `group → cwd` routing, state migrated first.

**Architecture:** Deploy the TypeScript hermes broker on `benjamins-mac-mini` alongside the existing tmux fleet. One Telegram bot joins every team group; each group routes to its project `cwd` via `groupDirectories`; `respondToAllGroupMessages` keeps the bot an active team member; team-member access is granted at the group level. State (project-folder knowledge + chat history) migrates **before** the new bot takes over each group. Old per-project bots + the tmux supervisor are retired only after per-group verification.

**Tech Stack:** TypeScript (hermes-broker), `claude --channels plugin:telegram@claude-plugins-official`, tmux, launchd, AF_UNIX broker, SQLite inbox, Telegram Bot API + telethon (discovery only), Tailscale (`ssh mini`).

## Global Constraints

- **Host:** everything runs on `benjamins-mac-mini` (`ssh mini`, key `~/.ssh/id_mini`, `-o IdentitiesOnly=yes`). The MacBook Air's hermes stays untouched.
- **Do NOT touch `~/.hermes`** — that is a *separate* live GPT-5.5 agent (`ai.hermes.gateway`, model `gpt-5.5` via cliproxy), unrelated to the Claude team fleet. Out of scope.
- **Never post a Telegram bot token / api_hash / keychain value into any chat or commit.** Read from keychain, reference by name only ([[secrets-hygiene]]).
- **Routing = Option C `legacyBots` (SUPERSEDES the earlier "one bot only" constraint; locked 2026-07-27, dev green-lit):** the broker keeps its main `telegram.token` AND serves the 8 existing per-project bots via an explicitly-temporary `legacyBots: [{token, cwd, label?, allowedUserIds?}]` config — one gateway per legacy bot, ALL of a bot's traffic (DM + its group) lands in its `cwd` lane, egress replies resolve the token by lane cwd. Teams see zero change; deleting the config block deletes the legacy path (strangler). The unified-bot rename (old Task 1.2) is no longer needed for cutover.
- **Subscription-billed** interactive `claude --channels` lanes (never metered `claude -p`).
- **Lane model:** `claude-fable-5` default; keep `claude-opus-4-8` for `worldquant` (hard R&D).
- **No team disruption:** a group's visible Telegram history is preserved automatically (the new bot joins the *existing* group). Migrate the *agent's* brain (CLAUDE.md + memory + MCP) before cutover; brief the team at cutover.
- **Fail-closed:** never widen access beyond the intended group members; verify each group before retiring its old bot.

---

## File Structure

**On the mini (new):**
- `~/Projects/claude-hermes/` — the TS broker, cloned from the Air's repo (branch `feat/broker-poc`).
- `~/Projects/claude-hermes/.claude/settings.json` — runtime config: telegram `token`, `allowedUserIds`, `groupDirectories`, `respondToAllGroupMessages`, per-lane model.
- `~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist` — launchd unit (RunAtLoad + KeepAlive), mirroring the Air's deployment ([[hermes-daemon-deployment]]).
- `scratchpad/fleet-inventory.tsv` — Phase-0 output: `agent  cwd  old_bot_username  group_chat_id  member_user_ids`.

**In the repo (code, only if Option B access chosen):**
- Modify: `src/commands/telegram.ts:247-250` — group-membership auth.
- Test: `src/commands/telegram.test.ts` — auth cases.

**Reference (read before touching):**
- `src/commands/telegram.ts` — access gate (`allowedUserIds.includes(userId)`, line 249-250), group skip (line 331), reply gate (line 503-505), `resolveGroupCwd` (line 523).
- `src/config.ts:56` — telegram config schema.
- Design doc: `docs/superpowers/specs/2026-07-09-macmini-fleet-to-hermes-migration.md`.

---

## Phase 0 — Discovery / inventory (produces the map every later phase consumes)

### Task 0.1: Enumerate the live Claude team fleet

**Files:** Create `scratchpad/fleet-inventory.tsv`

- [ ] **Step 1: List the agents (launchd is the authoritative set)**

Run:
```bash
ssh -o IdentitiesOnly=yes mini 'ls ~/Library/LaunchAgents/com.benjamin.claude-project-agent.*.plist* | sed -E "s#.*claude-project-agent\.##; s#\.plist.*##" | sort -u'
```
Expected: `content-skills-ops funding-proposal gum-drafting gum-verification husky kt-fund-2026 research-paper work worldquant` (± the `.disabled`/`.bak` variants).

- [ ] **Step 2: Resolve each agent's `project_dir` (cwd)**

Run:
```bash
ssh -o IdentitiesOnly=yes mini 'for f in ~/Projects/project-agent-supervisor/config/agents/*.json; do echo "$(basename $f .json)  $(python3 -c "import json,sys;print(json.load(open(sys.argv[1]))[\"project_dir\"])" "$f")"; done'
```
For agents with no JSON (husky, worldquant, gum-*, funding-proposal, work), the cwd is `~/Projects/<name>` — confirm with `ssh mini 'ls -d ~/Projects/{husky,worldquant,funding_proposal,projectgum}'`.

- [ ] **Step 3: Map each agent → its live Telegram group chat_id**

The chat_id is NOT in the agent config. Discover it from the running telegram-plugin state per tmux window, or from the account's dialogs:
```bash
# Per-lane: read the telegram plugin's channel state inside each tmux window's cwd
ssh -o IdentitiesOnly=yes mini 'for d in ~/.claude/channels/telegram-*/data; do echo "== $d =="; ls "$d" 2>/dev/null; done'
# OR authoritative: list the account's groups via the tg-agent-dialogs CLI (local, on the Air)
cd ~/Projects/tg-agent-mcp && uv run tg-agent-dialogs | grep -iE "gum|husky|kt fund|vtc|nextads|research|funding"
```
Record each `-100…` group chat_id next to its agent.

- [ ] **Step 4: Collect member user IDs per group** (for the access model)

Run (on the Air, via telethon, read-only):
```bash
cd ~/Projects/tg-agent-mcp && uv run python - <<'EOF'
import asyncio,os
from pathlib import Path
from tg_agent_mcp.config import load_config
from tg_agent_mcp.client import TgClient
CFG=Path(os.path.expanduser("~/.config/tg-agent-mcp"))
async def main():
    tg=TgClient(load_config(CFG/"config.toml"))
    async with tg.client() as c:
        async for d in c.iter_dialogs():
            if d.is_group:
                members=[u.id async for u in c.iter_participants(d.id)]
                print(d.id, repr(d.name), members)
asyncio.run(main())
EOF
```
Write `agent  cwd  old_bot_username  group_chat_id  member_user_ids` to `scratchpad/fleet-inventory.tsv`.

- [ ] **Step 5: Commit the inventory**
```bash
git add scratchpad/fleet-inventory.tsv 2>/dev/null || cp scratchpad/fleet-inventory.tsv docs/superpowers/plans/
```
(If the scratchpad is gitignored, copy the inventory into the plan's directory so later tasks can read it.)

**Deliverable:** a complete `agent → cwd → old_bot → group_chat_id → member_user_ids` table. **Every later phase reads this.**

---

## Phase 1 — Stand up the hermes broker on the mini

### Task 1.1: Clone + build the broker on the mini

**Files:** Create `~/Projects/claude-hermes/` on the mini.

- [ ] **Step 1: Clone the broker repo onto the mini**
```bash
ssh -o IdentitiesOnly=yes mini 'cd ~/Projects && git clone <origin-of claude-hermes> claude-hermes && cd claude-hermes && git checkout feat/broker-poc'
```
(If the repo has no shared remote, `rsync -a --exclude node_modules ~/Projects/claude-hermes/ mini:~/Projects/claude-hermes/` from the Air.)

- [ ] **Step 2: Install deps + build**
```bash
ssh -o IdentitiesOnly=yes mini 'cd ~/Projects/claude-hermes && (npm ci || npm install) && npm run build 2>&1 | tail -20'
```
Expected: build completes, no TS errors.

- [ ] **Step 3: Run the test suite to confirm a clean baseline**
```bash
ssh -o IdentitiesOnly=yes mini 'cd ~/Projects/claude-hermes && npm test 2>&1 | tail -15'
```
Expected: all tests pass (matches the Air's green baseline).

- [ ] **Step 4: Commit nothing (deploy artifact only) — checkpoint**

No commit; this task's deliverable is a built broker on the mini. Verify with:
```bash
ssh -o IdentitiesOnly=yes mini 'cd ~/Projects/claude-hermes && node dist/hermes.js --version 2>&1 | head -1 || ls dist | head'
```

### Task 1.2: Recover the Telegram bot token into the mini keychain (secret-safe)

**Files:** none in repo.

- [ ] **Step 1: Decide the single bot.** Either reuse one existing project bot (e.g. `@BenjaminHuskyBot`) as the unified bot, or create ONE new bot via BotFather. Record only the **username**, never the token, in chat.
- [ ] **Step 2: Store the token in the mini keychain**
```bash
ssh -o IdentitiesOnly=yes mini 'security add-generic-password -a benjaminwong -s hermes-telegram-bot-token -w "<paste-token-locally>"'
```
(Run this from an interactive `! ssh mini …` line so the token never enters the transcript.)
- [ ] **Step 3: Verify retrieval**
```bash
ssh -o IdentitiesOnly=yes mini 'security find-generic-password -s hermes-telegram-bot-token -w | cut -c1-6' # prints first 6 chars only
```
Expected: a short non-empty prefix. **Do not print the full value.**

### Task 1.3: Write the initial broker config (single bot, no groups yet)

**Files:** Create `~/Projects/claude-hermes/.claude/settings.json` on the mini.

- [ ] **Step 1: Seed a minimal, fail-closed config**
```jsonc
{
  "telegram": {
    "token": "",                      // injected from keychain at launch (Task 1.4)
    "allowedUserIds": [188021034],    // Benjamin only, for now — widened in Phase 2
    "groupDirectories": {},           // populated in Phase 2 from the inventory
    "respondToAllGroupMessages": false,
    "useBrokerSessions": true,
    "streamChannels": []
  }
}
```
- [ ] **Step 2: Verify config parses** (dry-run the loader)
```bash
ssh -o IdentitiesOnly=yes mini 'cd ~/Projects/claude-hermes && node -e "const {getSettings}=require(\"./dist/config.js\"); console.log(JSON.stringify(getSettings().telegram,null,1))"'
```
Expected: prints the telegram block; `allowedUserIds:[188021034]`.

### Task 1.4: launchd unit + first boot (DM-only smoke)

**Files:** Create `~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist` on the mini.

- [ ] **Step 1: Write the launchd plist** (mirror the Air's, inject the token from keychain in a wrapper `bin/hermes-start.sh` that does `export TELEGRAM_BOT_TOKEN=$(security find-generic-password -s hermes-telegram-bot-token -w)` then execs the broker). RunAtLoad + KeepAlive. Logs → `~/Projects/claude-hermes/logs/`.
- [ ] **Step 2: Load + start**
```bash
ssh -o IdentitiesOnly=yes mini 'launchctl unload ~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist 2>/dev/null; launchctl load ~/Library/LaunchAgents/com.benjaminwong.claude-hermes.plist; launchctl kickstart -k gui/$(id -u)/com.benjaminwong.claude-hermes'
```
- [ ] **Step 3: Verify the gateway is polling**
```bash
ssh -o IdentitiesOnly=yes mini 'tail -20 ~/Projects/claude-hermes/logs/*.log' # expect "Telegram: enabled" + long-polling
```
- [ ] **Step 4: Smoke — DM the unified bot as Benjamin** → expect a broker lane spawn + a reply. This proves the broker works end-to-end before any team is touched.

**Rollback for Phase 1:** `launchctl unload` the new plist. The tmux fleet is untouched and still serving all teams.

---

## Phase 2 — Access model + routing config

### Task 2.1: Choose + implement the access model

Two options — **decide before coding**:
- **Option A (config-only, zero code):** enumerate every group member's user id (Phase-0 Step 4) into `telegram.allowedUserIds`. Simple; must be maintained as membership changes.
- **Option B (group-membership auth, small code change):** allow any sender whose message arrives from a group present in `groupDirectories`. Convenient for teams; the group is the trust boundary.

**If Option B:**

**Files:** Modify `src/commands/telegram.ts:247-250`; Test `src/commands/telegram.test.ts`.

- [ ] **Step 1: Write the failing test**
```typescript
test("group member is allowed when their group is mapped, even if not in allowedUserIds", () => {
  const cfg = { allowedUserIds: [188021034], groupDirectories: { "-1001234567890": "/x" } };
  expect(isSenderAllowed(cfg, 999 /*Kelvin*/, "-1001234567890" /*mapped group*/)).toBe(true);
  expect(isSenderAllowed(cfg, 999, undefined /*DM*/)).toBe(false); // DMs still fail-closed
});
```
- [ ] **Step 2: Run it — expect FAIL** (`isSenderAllowed` has no chatId param yet)
```bash
npm test -- src/commands/telegram.test.ts -t "group member is allowed"
```
- [ ] **Step 3: Implement — extend the gate**
```typescript
export function isSenderAllowed(
  config: Pick<TelegramGatewayConfig, "allowedUserIds" | "groupDirectories">,
  userId: number,
  chatId?: string,
): boolean {
  if (chatId && config.groupDirectories[chatId]) return true; // group membership = trust boundary
  if (config.allowedUserIds.length === 0) return false;        // DMs stay fail-closed
  return config.allowedUserIds.includes(userId);
}
```
- [ ] **Step 4: Run tests — expect PASS**; update the call site (line ~503) to pass `String(msg.chat.id)`.
- [ ] **Step 5: Commit**
```bash
git add src/commands/telegram.ts src/commands/telegram.test.ts
git commit -m "feat(telegram): allow group members of mapped groups (team access) [migration P2]"
```

### Task 2.2: Populate `groupDirectories` + reply behaviour from the inventory

**Files:** Modify `~/Projects/claude-hermes/.claude/settings.json` on the mini.

- [ ] **Step 1:** For each row in `fleet-inventory.tsv`, add `"<group_chat_id>": "<cwd>"` to `telegram.groupDirectories`.
- [ ] **Step 2:** Set `"respondToAllGroupMessages": true` (teams rely on the bot answering all group messages, not just @-mentions — see `telegram.ts:503-505`).
- [ ] **Step 3:** If Option A, add every member user id to `allowedUserIds`.
- [ ] **Step 4: Reload + verify the map**
```bash
ssh -o IdentitiesOnly=yes mini 'launchctl kickstart -k gui/$(id -u)/com.benjaminwong.claude-hermes; sleep 3; grep -i "groupDirectories\|respondToAll" ~/Projects/claude-hermes/logs/*.log | tail'
```

**Rollback:** revert `settings.json` to the Task-1.3 seed and kickstart.

---

## Phase 3 — State migration (THE critical path — per group)

> Migrate the *agent's brain* into each project cwd BEFORE the new bot takes over. The team's visible Telegram history is preserved automatically (new bot joins the existing group).

### Task 3.1: Snapshot everything (safety net)

- [ ] **Step 1:** Back up each old agent's message DB + project folder:
```bash
ssh -o IdentitiesOnly=yes mini 'mkdir -p ~/migration-backup-2026-07-09 && cp -R ~/.claude/channels/telegram-* ~/migration-backup-2026-07-09/ && for d in $(cut -f2 scratchpad/fleet-inventory.tsv); do tar czf ~/migration-backup-2026-07-09/$(basename $d).tgz -C "$(dirname $d)" "$(basename $d)"; done'
```
- [ ] **Step 2:** Verify the backup is non-empty (`du -sh`).

### Task 3.2: Migrate per-project knowledge into the lane cwd

For each agent (repeat this task per group):

- [ ] **Step 1:** Ensure the project cwd already holds the team's working knowledge — `CLAUDE.md`, `memory/`, docs. It does (the cwd IS the existing project folder). Confirm:
```bash
ssh -o IdentitiesOnly=yes mini 'ls "<cwd>/CLAUDE.md" "<cwd>/.claude" 2>/dev/null'
```
- [ ] **Step 2:** Port the old agent's `--append-system-prompt` persona + any `supervisor.yaml`/agent-JSON specifics into the cwd's `CLAUDE.md` or `.claude/settings.json`, so the hermes lane wakes with the same identity/instructions.
- [ ] **Step 3:** Confirm the cwd's `.claude/settings.json` lists the project's MCP servers (per-project MCP is inherited by the lane). Add any that lived only in the old launchd env.

### Task 3.3: Seed chat history into the lane

- [ ] **Step 1:** The lane can read recent group history live via the telegram plugin. For deep continuity, distil the old `~/.claude/channels/telegram-<agent>/data/messages.db` into a `memory/` summary in the cwd (so the lane "remembers" past decisions):
```bash
ssh -o IdentitiesOnly=yes mini 'sqlite3 ~/.claude/channels/telegram-<agent>/data/messages.db "select ts,sender,substr(text,1,300) from messages order by ts desc limit 200"'
```
- [ ] **Step 2:** Write the distilled highlights into `<cwd>/memory/history-pre-migration.md`.

**Rollback:** restore from `~/migration-backup-2026-07-09/`.

---

## Phase 4 — Per-group cutover (repeatable runbook, one group at a time)

> **HARD GATE (Benjamin, 2026-07-27): live teams are using the fleet — NO cutover happens
> ad-hoc.** Two preconditions per group, both mandatory:
>
> 1. **Scheduled window:** Benjamin agrees a specific time window with that group's team
>    (message the group, pick a low-activity slot). No window agreed = no cutover, even if
>    everything is technically ready.
> 2. **Fallback plan armed (warm standby — NOT concurrent polling):** Telegram allows ONE
>    getUpdates consumer per bot token, so the old session and the hermes legacy gateway can
>    never poll the same token simultaneously (they'd 409-fight and steal each other's
>    updates). Cutover for a group therefore means: **stop that agent's old tmux session →
>    immediately enable its `legacyBots` entry on the broker** (same token, same bot — the team
>    sees nothing). "Armed fallback" = instant-rollback runbook, pre-tested: kill/disable the
>    broker's legacy gateway for that bot (remove the `legacyBots` entry + restart, or stop the
>    gateway) → respawn the old tmux window (`fleet-window.sh <agent>`), which resumes polling
>    the same token. Zero data loss either direction: getUpdates offsets + the inbox dedup mean
>    whichever consumer polls next picks up pending updates exactly once; history lives in
>    Telegram + the Phase-3 backup. The old tmux window is only DELETED (not just stopped)
>    after the 24h soak passes (Step 5 becomes the LAST act, not part of cutover day).
>
> Order matters. Start with the LOWEST-risk group (`research-paper`), validate the whole runbook,
> then batch the rest. Never cut over a group whose Phase-3 state migration is unverified.

For each group, in order of increasing risk:

- [ ] **Step 1: Pre-flight** — confirm the group's row in the inventory + its Phase-3 backup exist, and `groupDirectories` maps its chat_id → cwd (Phase 2).
- [ ] **Step 2: Add the unified hermes bot to the group** (via Telegram, as an admin). Grant it read + send. The old project bot is still present.
- [ ] **Step 3: Verify take-over** — send a test message in the group; confirm the hermes lane (cwd = the project) responds with correct project context (references the migrated knowledge/history). Check the broker log shows `thread`/`workspace` key = the project cwd.
- [ ] **Step 4: Brief the team** — one message in the group: "同一個腦、同一份 project 記憶,換咗個新 bot 面（hermes）。舊 bot 即將落。" (Same brain + memory, new bot face.)
- [ ] **Step 5: Retire the old bot** — remove the old project bot from the group (or revoke its token via BotFather **after** confirming no other group uses it). Stop its tmux window:
```bash
ssh -o IdentitiesOnly=yes mini 'tmux list-windows -t project-supervisor; tmux kill-window -t project-supervisor:<agent-window>'
```
- [ ] **Step 6: Soak** — watch the group for 24h; confirm the hermes lane serves it (wedge-self-heal, feed, replies) before moving to the next group.

**Rollback (per group):** re-add/re-enable the old bot's tmux window (`fleet-window.sh <agent>`), remove the hermes bot from the group. Zero data loss (history is in Telegram + the backup).

---

## Phase 5 — Decommission + tune

### Task 5.1: Set per-lane model (LOCKED 2026-07-27: opus-4.8 default; fable-5 for gum×2 + funding + research)

- [ ] **Step 1:** Default lane launch = `--model claude-opus-4-8` (Benjamin said "opus-5"; no such model exists — opus-4.8 is the latest opus and what the fleet runs today; confirmed as the intent). Per-cwd override → `--model claude-fable-5` for: `ProjectGumVerificationNote`, `projectgum`, `funding_proposal`, `research-paper`. Everything else (husky, kt-fund-2026, NextAds/work, content-skills-ops, worldquant) rides the opus default. (Confirm hermes' per-channel model wiring; if absent, add a `modelByDirectory` map alongside `groupDirectories` — small config-plumbing task, TDD.)
- [ ] **Step 2:** Kickstart; verify a fable-5 lane answers (gum) and an opus lane answers (husky) — check the lane's `ps` args.

### Task 5.2: Retire the hand-rolled supervisor (NOT the python `~/.hermes`)

- [ ] **Step 1:** Once ALL groups are on hermes and soaked, stop the tmux supervisor + its watchdogs:
```bash
ssh -o IdentitiesOnly=yes mini 'launchctl bootout gui/$(id -u)/com.benjamin.project-supervisor-tmux 2>/dev/null; launchctl bootout gui/$(id -u)/com.benjamin.project-supervisor-auto-confirm 2>/dev/null; launchctl bootout gui/$(id -u)/com.benjamin.prompt-bridge 2>/dev/null; launchctl bootout gui/$(id -u)/com.benjamin.tmux-pane-watch 2>/dev/null; tmux kill-session -t project-supervisor 2>/dev/null'
```
- [ ] **Step 2:** Leave `ai.hermes.gateway` (python GPT-5.5) **running** — out of scope.
- [ ] **Step 3:** Archive `~/migration-backup-2026-07-09/` off-box; keep for 30 days.

### Task 5.3: Decide the supervisor-only features (cred-broker / cross-bot RPC / `/fleet`)

- [ ] **Step 1:** These have no hermes equivalent. Decide: (a) keep ONE residual hermes lane rooted at `project-agent-supervisor-runtime` for CF-token minting + fleet status, or (b) drop them. Record the decision here and implement accordingly. **Awaiting Benjamin's call — do not silently drop.**

---

## Self-Review

- **Spec coverage:** §0 team reality → Phase 0/3/4 (state + group-based cutover); §3 supervisor → Phase 5; §4 mapping have/gap → access (Phase 2) + cred-broker (5.3); §5 approach 5A one-bot → Global Constraints + Phase 2; §6 decisions → #1 (one bot, settled) / #2 (mini, settled) / scope (Phase 0) / features (5.3) / model (5.1). ✅
- **Placeholder scan:** the only runtime-substituted values are the discovered `group_chat_id` / `cwd` / `member_user_ids` — produced concretely by Phase 0 and consumed by exact config edits. No vague "handle errors" steps.
- **Open decisions still owned by Benjamin (flagged inline):** access model A vs B (Task 2.1); which groups + whether to fold GUM Verification+Drafting into one group w/ topics (Phase 0 scope); supervisor-only feature keep/drop (Task 5.3); unified-bot = reuse-existing vs new (Task 1.2).

## Execution Handoff

Plan complete and saved to `docs/superpowers/plans/2026-07-09-macmini-fleet-to-hermes-migration.md`. This spans two machines + live team traffic, so it is **not** a hands-off subagent run — Phases 1/3/4 need Benjamin-in-the-loop (bot token, briefing teams, per-group soak). Recommended: execute **inline with checkpoints** (superpowers:executing-plans), pausing at each Phase boundary and each per-group cutover for a go/no-go.
