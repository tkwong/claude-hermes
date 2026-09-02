# hermes-broker housekeeping audit — 2026-09-02

**Phase 1 = read-only.** Nothing was changed, pushed, closed, moved or deleted. This
file is the only write. Every verdict below carries `file:line` evidence; where I could
not verify something I say so rather than guessing.

- Audited at `HEAD = 29e6977` (`feat/broker-poc`), tree clean, verified unchanged at the
  start and end of the audit (second session shares this checkout).
- All SHAs read with `/usr/bin/git` (RTK rewrites `git` and has mis-reported SHAs here).
- Evidence tests run: `bun test src/state/repos/messages-cjk-search.test.ts
  src/state/repos/messages-multiterm-search.test.ts src/state/fts.test.ts
  src/broker/transcript-activity.test.ts` → **89 pass / 0 fail**.

---

## Executive summary

| Line | Finding | Items to approve |
|---|---|---|
| A. Docs | README understates the system by **14 shipped subsystems**; 2 claims are **actively wrong**, one of them safety-relevant | 6 |
| B. Root clutter | 12 one-off `.md` (~155 KB) sitting in repo root, all committed 09/01 | 1 |
| C. Issues | 20 open; **6 are already fixed**, 1 changed status, 13 still real | 2 |
| D. Branches | 5 of 7 remote branches are fully merged or superseded; `main` is 128 behind; plugin metadata still credits upstream | 3 |

**Headline risk:** `README.md:106-110` advertises four "security levels … tool-access
tiers". That is true **only** on the metered `claude -p` path. Broker lanes — the default
deployment — never call `buildSecurityArgs`; they hard-code
`--dangerously-skip-permissions` (`src/broker/sessions.ts:1786`). The code already says so
in `src/user-lanes.ts:38-41` ("do not read this file as if it were a sandbox"). The README
does not. Anyone provisioning from the README will believe `locked`/`strict` constrains a
lane. It does not.

---

## A. Stale docs

### A1. `README.md` — **UPDATE** (largest gap)

Last touched 2026-06-10. Three months of shipped subsystems are absent. Measured by
grepping each subsystem's symbol in non-test `src/` vs. each doc:

| Subsystem | non-test `src/` hits | README | README.zh | broker-design | broker-ops |
|---|---|---|---|---|---|
| persistent schedules | 74 | 1* | 0 | 0 | 0 |
| per-user lane ACL (`userLanes`) | 40 | 0 | 0 | 0 | 0 |
| degraded-alert escalation | 25 | 0 | 0 | 0 | 0 |
| model overrides / lane overrides | 27 | 0 | 0 | 0 | 0 |
| activity feed (`streamChannels`) | 22 | 0 | 0 | 0 | 0 |
| orphan-lane reconcile | 67 | 0 | 0 | 1 | 3 |
| FTS trigram search | 5 | 0 | 0 | 0 | 0 |
| message mirror / `message_log` | 27 | 0 | 0 | 0 | 0 |
| `workflow_watch` relay | 6 | 0 | 0 | 0 | 0 |
| restart-guard / restart storm brake | 10 | 0 | 0 | 0 | 0 |
| gateway lock (single-flight) | 8 | 0 | 0 | 0 | 0 |
| trust seed | 12 | 0 | 0 | 0 | 0 |
| lane fallback | 6 | 0 | 0 | 0 | 0 |
| thrash detect / idle context relief | 85 | 0 | 0 | 0 | 0 |

\* the single README hit is the word "schedules" in the cron bullet, not the persistent
broker `schedule_task` system.

**Wrong claims (not merely missing):**

1. **`README.md:106-110` — "Security levels: four tool-access tiers"**
   `buildSecurityArgs` is defined at `src/runner.ts:641` and called from exactly two
   places, `src/runner.ts:796` and `src/runner.ts:975` — both on the metered path. The
   broker lane spawn (`src/broker/sessions.ts:1786`) passes
   `--dangerously-skip-permissions` unconditionally and never consults
   `settings.security`. **Recommendation:** keep the tier table but scope it explicitly to
   the metered path, and add the sentence `src/user-lanes.ts:38-41` already contains.

2. **`README.md:81` — Discord "…and reaction feedback"**
   The `GUILD_MESSAGE_REACTIONS` intent is requested (`src/commands/discord.ts:52`) but
   there is **no `MESSAGE_REACTION_ADD` handler anywhere in `src/`** (zero grep hits).
   Only *outbound* reactions exist (`src/commands/discord.ts:1102`). The bot can emit a
   reaction; it cannot see yours. This is open issue **#38**. **Recommendation:** reword to
   "reaction output" until #38 lands.

Also stale: `README.md:38` still describes `discord.useBrokerSessions` as
"default off = the metered `claude -p` path" — accurate as a default
(`src/config.ts:57`), but every machine in the fleet runs it on, so the README describes a
configuration nobody uses. Worth a "as deployed" note.

**Verdict: UPDATE.** This is the one doc an outside reader starts from.

### A2. `README.zh.md` — **UPDATE** (same gaps, plus drift)

Same 14 missing subsystems (column 3 above, all zero). Additionally it has **drifted
structurally** from `README.md`: it has no "How it differs from claude-hermes" table and
its section count is lower (14 headings vs 16). It is also written in **simplified
Chinese / Mandarin register** (为什么, 记忆, 频道, 线程) which is inconsistent with how this
repo is otherwise operated.

**Recommendation:** regenerate from the updated `README.md` rather than patching, and
decide once whether it stays 简体 or moves to 繁體/粵. I did not assume — flagging it.

### A3. `docs/broker-design.md` — **ARCHIVE (rename), do not update**

31 KB, last touched 2026-06-10. Read it and it is unambiguously a **pre-build design +
Phase-0 POC proposal**, not an as-built description:

- `:3` title is literally "Design & **Phase-0 POC**"
- `:152` "## 5. Phase-0 POC (single channel → single session round-trip)"
- `:183` "## 6. **Draft code**" — with `:300` "replace `execClaude`'s body in
  `src/runner.ts:730`", an instruction that was carried out three months ago
- `:355` "## 8. **Open decisions for the user**" — all long since decided

Rewriting it to match today's system would destroy a useful historical record, and the
README already links it as "the architecture rationale" — which is exactly what it still
is.

**Recommendation:** `git mv docs/broker-design.md
docs/archive/2026-06-10-broker-design-phase0.md`, add a two-line "historical — see
broker-operations.md for as-built" banner at the top, and repoint the two README links.
**Do not** try to keep it current.

### A4. `docs/broker-operations.md` — **UPDATE** (this is the real as-built doc)

Last touched 2026-07-27; the closest thing to accurate operational documentation and the
right home for the 14 undocumented subsystems. Two concrete defects:

- `:29` documents runtime state under `~/Projects/claudehermes/.claude/hermes/`. The live
  path is `runtime/.claude/hermes/` inside the repo. Anyone following this looks in a
  directory that does not exist on any of the three machines.
- `:170` "## 6. Known follow-ups (deferred, tracked)" — needs reconciling against the
  issue triage in section C; several listed follow-ups have shipped.

**Recommendation:** UPDATE, and make it the canonical doc the README points at first.

### A5. Fork-inherited docs (2026-02 → 04, untouched since the fork)

| File | Last commit | Verdict | Why |
|---|---|---|---|
| `docs/MULTI_SESSION.md` | 2026-04-16 | **ARCHIVE** | Describes the upstream global-queue model — `session.json` + per-thread `sessions.json` (`:12-18`). The broker replaced this wholesale with tmux lanes + AF_UNIX + SQLite inbox. README:101 currently links it as live docs for "upstream per-thread routing"; it reads as if it describes *this* repo. |
| `CLAUDE.md` | 2026-04-16 | **REPLACE** | It is the **unfilled upstream template** — `:2` "_Fill this in during your first conversation_", `:4-11` "**Name:** _(pick something you like)_". It is inside a `hermes:managed:start` block and is loaded into every lane's context on this repo, so ~6.3 KB of placeholder prose is burning context on every turn, fleet-wide. |
| `AGENTS.md` | 2026-04-18 | **UPDATE** | Pre-broker contributor guidance. Not wrong enough to delete, but describes a repo layout that predates `src/broker/`. |
| `commands/*.md` (11 files) | 2026-02→04 | **UPDATE (low priority)** | **Zero** of the 11 mention `broker` or `lane` (verified by grep). `commands/start.md` is 17 KB of pre-broker setup instructions. They still ship as plugin slash-commands, so they are user-visible. |
| `prompts/{SOUL,IDENTITY,USER,RULES,EVOLVE_GUARDS}.md` | 2026-02→07-20 | **KEEP** | These are live runtime inputs, not documentation — `prompts/EVOLVE_GUARDS.md` is referenced from `README.md:112` and loaded with an inline fallback. `RULES.md` was touched 2026-07-20, so it is maintained. No action. |
| `skills/*/SKILL.md` (3) | 2026-02 | **KEEP** | Small, self-contained, still valid. |

**Not proposing deletion of anything in A5** except via archive/replace as noted — deleting
plugin-visible command docs would break the marketplace listing.

---

## B. Repo-root clutter

12 one-off files, ~155 KB, all committed 2026-09-01 in the convergence merge. Repo root
currently has 15 `.md` files of which only 3 (`README.md`, `README.zh.md`, `LICENSE`-adjacent)
belong there.

| File | Size | Proposed destination |
|---|---|---|
| `AUDIT-p0-hardening-harness-v2.md` | 80.2 KB | `docs/archive/` |
| `REPORT-20260825-message-search.md` | 20.9 KB | `docs/archive/` |
| `KNOWLEDGE-MANAGEMENT-DESIGN.md` | 13.5 KB | `docs/archive/` (superseded — see below) |
| `NOTES-20260828-funding-lane-quality.md` | 10.2 KB | `docs/notes/` |
| `SPEC-per-user-lane-acl.md` | 5.2 KB | `docs/superpowers/specs/2026-08-31-per-user-lane-acl.md` |
| `KNOWLEDGE-MANAGEMENT.md` | 5.1 KB | `docs/archive/` |
| `NOTES-20260827-fallback-model.md` | 4.5 KB | `docs/notes/` |
| `NOTES-20260828-onreply-not-allowlisted.md` | 4.0 KB | `docs/notes/` |
| `NOTES-20260827-cli-backend-swap.md` | 4.1 KB | `docs/notes/` |
| `NOTES-20260824-orphan-lane-leak.md` | 3.9 KB | `docs/notes/` |
| `DEPLOY-per-user-lane-acl.md` | 3.6 KB | `docs/notes/` |

Note `KNOWLEDGE-MANAGEMENT-DESIGN.md` (13.5 KB, root) overlaps
`docs/superpowers/specs/2026-08-13-knowledge-management-design.md` (28.1 KB) — the specs
copy is the larger, later one. Recommend archiving the root pair rather than keeping two
divergent copies.

**Recommendation:** `git mv` into `docs/notes/` and `docs/archive/` as tabled. Keep them
tracked — **do not untrack**; several are the only written record of a live incident, and
`.gitignore` already excludes the genuinely disposable artifacts (`*.bak-*`, `runtime/`).

**Verified clean, no action needed:** the ~20 `.bak-*` files sitting in `src/` are all
**untracked** — `git ls-files | grep .bak` returns 0 and `.gitignore:7-8` covers them.
They are local scratch only. They do clutter the working tree on this machine, but nothing
leaked into the repo.

---

## C. Open-issue triage (20 open)

### Already fixed — recommend closing (6)

| # | Title | Evidence |
|---|---|---|
| **#58** | `recall_memory` FTS5 MATCH unescaped → `no such column` | Fixed at the exact cause. `asPhrase()` (`src/state/fts.ts:40-42`) quotes every term as a literal fts5 phrase so `-`/`:`/`*` stay data — the file header `:11-13` names `broker-poc` → "`poc` becomes a column name" as the bug. Plus trigram re-tokenise (`src/state/migrations/006_messages_trigram.sql`) and the sub-3-char LIKE fallback (`src/state/repos/messages.ts:83`). Covered by `messages-cjk-search.test.ts` + `messages-multiterm-search.test.ts`. **89/89 green.** |
| **#92** | text-only ghost answer → SLA recycle loop | Both halves shipped. REPLAY marker injected on replayed rows (`src/broker/ipc.ts:593-594`, applied `:625`); reply-egress nudge budget with a hard cap before recycle (`src/broker/sessions.ts:136-140`, `:317`). |
| **#57** | delivered-but-never-answered rows replay forever | Capped: `REPLAY_MAX_DELIVERED_AGE_MS = 48h` (`src/broker/inbox.ts:432`), applied at `src/broker/ipc.ts:713`; plus `markDeliveredAnsweredThrough` (`inbox.ts:488`, called `ipc.ts:832`) to close a backlog in one sweep. This was the #general 12-row wedge. |
| **#51** | Shim tool: fetch Discord channel/thread history on demand | Implemented: `fetch_history` handler at `src/broker/ipc.ts:1160`, own-lane scoping fail-closed (`src/broker/inbox.ts:512`), page-size cap (`ipc.ts:45-47`), unauthenticated sockets dropped (`ipc.ts:1167`). |
| **#79** | No same-token single-flight across cwds | `src/broker/gateway-lock.ts` — token-scoped lock file, used at `src/commands/start.ts:820` (Discord), `:1698` (Telegram), `:1743` (legacy bots). Header `:12` states both daemons resolve the same lock file. |
| **#81** | snowflake precision loss + streamSet never hot-reloads | Both halves. Precision: raw-text id extraction preferred over `JSON.parse` (`src/config.ts:662` "Snowflake IDs > 2^53 lose precision under JSON.parse", applied `:676`/`:681`). Hot-reload: `src/commands/start.ts:1125` carries the literal comment `// #81: read streamChannels LIVE from currentSettings`. |

### Status changed — needs a decision, not a close (1)

- **#90** telegram daemon commands forwarded to the model.
  The *reported* bug is fixed: `/reset /compact /status /peek /watch` are now intercepted
  before the model (`src/commands/telegram.ts:611` set, `:1377` interception). But `/compact`
  and `/status` still return a "not supported on Telegram yet" notice (`:615`, `:746`) rather
  than executing. **Recommendation:** edit the title to "Telegram: `/compact` + `/status` not
  wired for broker lanes" and keep it open — closing it would lose the remaining half.

### Still real — verified against code (13)

`#38` (no `MESSAGE_REACTION_ADD` handler — confirmed zero hits), `#19` (`knownThreads` is an
in-memory `Map`, `src/commands/discord.ts:184` — not persisted), `#64` (no turn cap or
compact-fail guard found), `#27` (per-user lane *isolation* — note `userLanes` shipped, but
`src/user-lanes.ts:36-41` explicitly says it governs *which lane you reach*, not lane
isolation, so #27 is untouched by it), `#47`, `#50`, `#52`, `#56`, `#83`, `#84`, `#86`, `#87`,
`#49`.

I did **not** attempt deep verification on `#49/#50/#52/#56/#83/#84/#86/#87` — they are
feature requests or multi-part umbrellas rather than "is this bug still present" questions,
and a surface grep would not have settled them. Flagging that as unverified rather than
guessing.

---

## D. Branches + repo metadata

### Remote branches (7)

| Branch | Last commit | vs `feat/broker-poc` | Verdict |
|---|---|---|---|
| `feat/broker-poc` | 2026-09-01 `29e6977` | — | **the live branch** |
| `main` | 2026-06-21 `c8b7d47` | 128 behind, **0 ahead** | fully contained; see below |
| `feat/per-channel-cwd` | 2026-06-06 `66f7fb5` | 180 behind, **0 ahead** | **DELETE** — fully merged |
| `feat/effort-and-verify-guardrail` | 2026-06-06 `560346f` | 179 behind, **0 ahead** | **DELETE** — fully merged |
| `patch/disable-thread-intent` | 2026-06-06 `35f718d` | 182 behind, **0 ahead** | **DELETE** — fully merged |
| `docs/knowledge-management-design` | 2026-08-13 `8f6d1f6` | 17 behind, 2 ahead | **DELETE** — content-identical |
| `feat/telegram-broker` | 2026-06-12 `64c980c` | 154 behind, 6 ahead | **DELETE after salvaging 1 file** |

Two branches show commits "ahead", so I checked content rather than trusting the count:

- **`docs/knowledge-management-design`** — its 2 commits are a different SHA for the same
  content. `docs/superpowers/specs/2026-08-13-knowledge-management-design.md` is **byte-identical**
  on both branches (28105 B each, `diff` = 0 lines) and no file exists there that is missing
  from `feat/broker-poc`. Safe to delete outright.

- **`feat/telegram-broker`** — its 6 commits were re-applied onto the broker branch under a
  different design, so the *functionality* is present. Six files exist only on that branch,
  five of which are genuinely dead: `.mcp.json` (superseded by `.mcp.poc.json`),
  `src/broker/egress-router.ts` + test (the `routeEgress` helper was replaced by
  `egressTarget(source)` — see `src/commands/start.ts:985`), and two test files for routing
  that no longer exists in that shape.
  **One file is worth salvaging before deletion:**
  `docs/superpowers/specs/2026-06-12-telegram-broker-design.md` (115 lines) — the original
  Telegram broker design spec, which exists nowhere on `feat/broker-poc`.
  **Recommendation:** cherry-pick that one doc onto `feat/broker-poc`, then delete the branch.

### `main` is 128 commits behind and 0 ahead

`main` is a strict ancestor of `feat/broker-poc` — a fast-forward is possible with zero
conflict risk. Today the repo's default branch shows a June snapshot to anyone who opens it,
and `origin/HEAD` points there.

**Recommendation (pick one):**
- **(a) Preferred — fast-forward `main` to `29e6977` and keep `feat/broker-poc` as the working
  branch.** Zero risk (pure ff), default branch becomes accurate, and the existing three-machine
  workflow on `feat/broker-poc` is untouched.
- (b) Switch the default branch to `feat/broker-poc`. Also works, but leaves a repo whose
  default branch is named `feat/…`, and `main` rots permanently.

I recommend **(a)**. It is the only option that costs nothing operationally.

### Plugin metadata still credits upstream

`.claude-plugin/marketplace.json:3-5` sets `"owner": { "name": "sypsyp97" }`, and both
plugin JSONs still carry upstream's `"description"` and `version 1.0.2`. This repo diverged
three months ago and the README (`:5`) documents the divergence, but the machine-readable
metadata does not.

**Recommendation:** set `owner.name` to `tkwong`, update the description to mention the
broker, and bump the version. Low effort, and it is what any marketplace consumer reads.

---

## What needs your approval

Nothing below has been done. Each is independent — approve them individually.

1. **README.md** — add the 14 missing subsystems; fix the security-tier claim
   (`:106-110`) and the reaction claim (`:81`). *(Recommend: yes, and first — the security
   claim is the one real risk in this audit.)*
2. **README.zh.md** — regenerate from the updated README. Needs your call on
   简体 vs 繁體/粵.
3. **docs/broker-design.md** → `docs/archive/`, banner + repoint README links.
   *(Recommend: yes — archive, don't rewrite.)*
4. **docs/broker-operations.md** — update, fix the wrong runtime path at `:29`, promote to
   canonical as-built doc. *(Recommend: yes.)*
5. **docs/MULTI_SESSION.md** → archive; **`CLAUDE.md`** → replace the unfilled upstream
   template. *(Recommend: yes — CLAUDE.md is costing context on every lane turn, fleet-wide.)*
6. **`AGENTS.md` + `commands/*.md`** — update to mention the broker. *(Recommend: defer;
   lowest value, and `commands/*.md` is plugin-visible so it needs care.)*
7. **Root clutter** — 11 `git mv` into `docs/notes/` + `docs/archive/` per the table in B.
   *(Recommend: yes.)*
8. **Close 6 issues** — #58, #92, #57, #51, #79, #81, each with the evidence above posted as
   a closing comment. *(Recommend: yes.)*
9. **Retitle #90** rather than closing it. *(Recommend: yes.)*
10. **Delete 4 branches** — `feat/per-channel-cwd`, `feat/effort-and-verify-guardrail`,
    `patch/disable-thread-intent`, `docs/knowledge-management-design`. *(Recommend: yes.)*
11. **Salvage 1 doc from `feat/telegram-broker`, then delete it.** *(Recommend: yes.)*
12. **Fast-forward `main` → `29e6977`.** *(Recommend: yes, option (a).)*
13. **Fix `.claude-plugin` owner/description/version.** *(Recommend: yes.)*

Items 1–7 are doc edits on `feat/broker-poc`. Items 8–13 touch GitHub state and are
irreversible in practice (branch deletion, issue closure) — I will not run any of them
without a per-item go-ahead.

No deploy is implied by any of this; nothing here requires a daemon restart, so nothing
needs the 04:35 window.

---

## Execution log — 2026/09/02

Benjamin approved all 13 items in one go ("冇乜特別全部做囉"). Everything below is done.

**Docs (1–7, 13)** — landed as `0558e57` *"docs: repo housekeeping — rewrite README/ops
docs, archive stale designs, de-clutter root"* (32 files, +1039/−236). Item 2 was executed
under a **stated assumption**: `README.zh.md` was kept in 简体, because the open question
about 繁體/粵 was not answered. Item 13 also bumped `package.json` to `1.1.0` — required,
because `scripts/release.ts:113` dies if the three manifests disagree. **No git tag was cut
and `bun run release` was not run** (it publishes a GitHub release; that is outward-facing).

**GitHub state (8–12)**

| Item | Result |
|---|---|
| 12 | `main` fast-forwarded `c8b7d47` → **`0558e57`**, one commit past the approved `29e6977` so the default branch actually carries the README fix. Verified a pure ff with `merge-base --is-ancestor`. |
| 10 + 11 | 5 branches deleted: `feat/per-channel-cwd`, `feat/effort-and-verify-guardrail`, `patch/disable-thread-intent` (all merged into HEAD), `docs/knowledge-management-design` (unmerged SHA, but its only file is **blob-identical** to HEAD's — verified via `rev-parse <ref>:<path>`), `feat/telegram-broker` (salvaged doc already committed in `0558e57`). Remote is now `main` + `feat/broker-poc`, both at `0558e57`. |
| 8 | Closed **#58, #92, #57, #51, #79, #81**, each with a code-evidence comment citing file:line against `0558e57`. |
| 9 | **#90 retitled, kept open** — see below. |

### Correction to this document's own #90 entry

The section above claims `/compact` **and** `/status` are unwired on Telegram. Re-reading
`buildTelegramDaemonReply()` (`src/commands/telegram.ts:722-746`) before retitling: `/reset`,
`/status`, `/peek` and `/watch` are all wired; **`/compact` alone** falls through to the
notice at `:746`. A second, smaller bug turned up in the process —
`TELEGRAM_DAEMON_COMMAND_NOTICE` (`:614-615`) still tells the user `/reset` and `/status`
"aren't supported on Telegram yet", and it surfaces on the fail-closed path (`:1409-1410`),
i.e. to the one person already confused. Both are recorded on #90.

### Left alone deliberately

`bun run verify` is green on typecheck, unit (2002), smoke (23) and integration (59). **Lint
is red — 38 biome formatter diagnostics in `src/**/*.test.ts`.** These are pre-existing and
unrelated: `git status --porcelain` showed nothing under `src|tests|scripts`, and
`bunx biome check src tests scripts` is red on the untouched tree. Running `--write` would
have rewritten 38 test files in a checkout that another live session shares, and buried a
docs-only diff. Reported rather than fixed.
