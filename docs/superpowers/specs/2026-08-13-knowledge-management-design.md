# Knowledge Management — design

**Date:** 2026-08-13
**Author:** claude-hermes lane (Air), Discord thread `1537442361099952220`
**Status:** DESIGN ONLY — awaiting Benjamin's approval. No code written.
**Supersedes / reconciles:** `mini:~/Projects/claude-hermes/KNOWLEDGE-MANAGEMENT-DESIGN.md`
(written by the mini's `rth-talent-fund` lane, unapproved) and the problem statement
`mini:~/Projects/claude-hermes/KNOWLEDGE-MANAGEMENT.md`.

---

## TL;DR（廣東話）

- 個 trigger（新 lane 唔知你有 doctorate）唔係「冇記憶」，係 **記憶寫咗喺 17 個唔同 project 度，但冇一份係全局**。
- 你講「功能一早起好咗，冇人填」—— **一半啱**。真相係：起好咗、冇 writer、兩個月前喺**錯嘅 workspace** 填過一次（已經過時）、而且**喺 hermes lane 條路上就算填咗都唔會讀**。
- 修法唔使開第五套：**一個 `~/.claude/USER.md`，靠 `@`-include 入所有 project**（呢個係今日唯一驗證到入到 live lane 嘅機制），加一個 `hermes-user` OpenViking tenant 做自動 retrieval。四步，最多 ~27 行 code。
- 兩件事我建議**唔好做**：唔好而家將 `composeSystemPrompt` 駁入 lane spawn（hot path + `--resume` 唔帶 `--append-system-prompt`），唔好救 `nudgeAndPersist`（佢會掉咗 scope）。

---

## Part 0 — What I verified on the Air

Benjamin's instruction was to verify his claims independently, because he read the
code on the mini. Everything below was run on the Air (`~/Projects/claude-hermes`,
branch `feat/broker-poc`, HEAD `faaa291` — same tip as the mini, no tracked-file
divergence).

### 0.1 Systems #1 and #2 are the same directory

`src/paths.ts:112`:

```ts
export function memoryDir(cwd: string = process.cwd()): string {
  return claudeProjectMemoryDir(effectiveHome(), cwd);
}
```

Every hermes memory file — `USER.md`, `SOUL.md`, `IDENTITY.md`, `MEMORY.md`,
`channels/<id>.md`, `blocks/` — resolves under
`~/.claude/projects/<encoded-cwd>/memory/`, i.e. **Claude Code's own native
auto-memory directory**. So the four-system table is really three: hermes' layered
memory does not have a separate store, it has a separate *composer*.

The mini's design doc got this right. Its problem statement did not — it quotes
`<project-root>/memory/`, which is a stale docblock. **Correction #1.**

Consequence worth stating explicitly: only `MEMORY.md` is loaded natively by Claude
Code (as the index). `USER.md` / `SOUL.md` / `IDENTITY.md` sitting beside it are
**not** auto-loaded by anything except `composeSystemPrompt`.

### 0.2 `composeSystemPrompt` has exactly ONE production call site — and it is not the lane

```
$ grep -rn "composeSystemPrompt|readUserMemory|writeUserMemory|nudgeAndPersist|setExtractor" src/ | grep -v '\.test\.ts'
src/memory/compose.ts:100:    stablePrefix.push(await readUserMemory(ctx.cwd));
src/memory/compose.ts:18:import { readChannelMemory, readCrossSessionMemory, readIdentity, readSoul, readUserMemory } from "./files";
src/memory/compose.ts:75:export async function composeSystemPrompt(ctx: ComposeContext): Promise<string>
src/memory/files.ts:38:export async function readUserMemory(cwd?: string): Promise<string>
src/memory/files.ts:57:export async function writeUserMemory(content: string, cwd?: string): Promise<void>
src/memory/index.ts:11,13,15,20,21,22   (re-exports only)
src/memory/nudge.ts:25,29,42            (definitions only)
src/runner.ts:30:import { composeSystemPrompt } from "./memory/compose";
src/runner.ts:947:    const runtimeMemory = await composeSystemPrompt({
```

One call site: `src/runner.ts:947` — the **headless** `claude -p` runner.

```
$ grep -rn "memory" src/broker/*.ts | grep -i "import|require|from " | grep -v '\.test\.ts'
src/broker/ipc.ts:713:    // Resolve the waiter from the in-memory seq->msgId cache FIRST …
src/broker/ipc.ts:1017:      logErr(`recall_memory from unauthenticated socket …`);
src/broker/ipc.ts:1028:      logErr(`recall_memory from ${sessionKey} missing rpcId …`);
src/broker/sessions.ts:333/952/1033:   // … in-memory registry …
```

**`src/broker/` imports nothing from `src/memory/`.** Every hit is either a comment
about the in-memory session registry or the string name of the `recall_memory` IPC
tool. The lane spawn in `src/broker/sessions.ts:1369-1386` builds its argv with
`--settings`, `--append-system-prompt-file` (the no-TTY prompt) and
`--disallowed-tools` — no memory composition anywhere:

```ts
const resumeArgs = sessionExists(entry.cwd, sessionId)
  ? ["--resume", sessionId] : ["--session-id", sessionId];
const claudeCmd = [ claudeBin, "--channels", `plugin:${channelPlugin}`, ...resumeArgs,
  "--settings", argFiles ? argFiles.settings : enableSettings,
  "--disallowed-tools", "AskUserQuestion",
  ...(argFiles ? ["--append-system-prompt-file", argFiles.prompt]
              : ["--append-system-prompt", noTtyPrompt]),
  "--dangerously-skip-permissions" ].map(shellQuote).join(" ");
```

I corroborated this from inside this live lane: my own system prompt contains the
7 global `@`-includes, the project `CLAUDE.md`, the native auto-memory `MEMORY.md`
index, `currentDate` and the no-TTY prompt — and **no SOUL / IDENTITY / USER block**.

> **This is the single most important correction to the mini's design.** Its step 0
> claims *"dropping a file at `~/.claude/projects/<slug>/memory/USER.md` takes effect
> on the next message with zero code change."* That is true for headless runs and for
> plain Claude Code sessions. It is **false for the interactive broker lanes, which is
> exactly where the failure happened.** **Correction #2.**

### 0.3 USER.md is not empty on the Air — it is stale, and in the wrong workspace

The mini reported `find ~/.claude/projects -name USER.md` → 0 results. On the Air
there is one real hit (every other was a 5–12 byte Bun test tempdir):

```
~/.claude/projects/-Users-benjaminwong-Projects-claude-hermes-runtime/memory/USER.md
1143 B, Jun 6 08:02
```

That is the **daemon runtime cwd**, which no lane uses. Contents: `name: user-benjamin`,
`type: user`, Benjamin/Ben, `tszkan.wong@gmail.com`, Cantonese+English, HKT, a project
list, rtk / llm-wiki / browser-routing / safari notes.

What it does **not** have: the doctorate, the `2026/03` date format, the keep-it-short
rule, the mini-vs-Air split. And it says `benjamin@nextbuzz.com` where the real address
is `benjamin@nextbuzzmedia.com`. **It has already drifted** — a two-month-old file
nobody reads. This is the concrete proof that "two homes will drift" is not
hypothetical. **Correction #3.**

`blocks/` and `channels/` exist only inside test tempdirs → production-unused.

### 0.4 There is no writer

```
writeUserMemory   → 0 production call sites (definition + re-export only)
nudgeAndPersist   → 0 production call sites
setExtractor      → 0 production call sites
```

`src/memory/nudge.ts:17` types a `scope` field and then discards it, appending
everything to `MEMORY.md` as `- (user:key) …` lines. So even if it were called, it
would not produce a `USER.md`.

### 0.5 Dream never runs

`src/commands/start.ts:~1965`:

```ts
const mem = currentSettings.memory ?? { dreamCron: false, dreamIntervalHours: 24, dreamAgeDays: 7 };
await maybeRunDream(db, { dreamCron: mem.dreamCron, dreamIntervalHours: …, dreamAgeDays: … });
```

Three separate reasons it is inert:

1. `dreamCron` defaults to `false`.
2. Neither machine's live `settings.json` has a `memory` key at all (I read only
   `sorted(json.load(...).keys())` — never values — because that file holds a live
   bot token: `['agentic','api','discord','effort','fallback','heartbeat','laneApi','model','security','telegram','timezone']`).
3. 🔴 **A bug the mini missed:** `maybeRunDream` is called **without its third `opts`
   argument**, so `opts.cwd` is undefined and it would only ever consolidate the
   *daemon's own cwd* — not the 67 project memory dirs. Turning `dreamCron` on today
   would do almost nothing. **Correction #4 (new finding).**

### 0.6 `--append-system-prompt` does not survive `--resume`

`src/shim/channel-shim.ts:162-163`, verbatim:

```
// it HAS a memory and when to use it. A lane is respawned/--resume'd
// constantly, and --append-system-prompt does NOT survive --resume — but a
```

In-repo, authoritative. This is why §Q-anti-recommendation-1 below says do **not**
wire compose into the lane spawn right now.

### 0.7 The global store already exists — only retrieval is cwd-pinned

This is the mini's best contribution and I confirm the mechanism on the Air.
`~/.claude/hooks/openviking-recall.sh` (v2, 6450 B) is wired globally in
`~/.claude/settings.json` on `UserPromptSubmit` with `matcher:"*"`, and every tenant
it queries is derived from the **current** project:

```
LIVE=hermes-${PFX}-${BASE}      MAINT=hermes-${BASE}
MINIT=hermes-mini-${BASE}       WIKI=<keyword-mapped>
```

Meanwhile `ingest_hermes_openviking.py` has already pushed **303 memory files from
both machines** into per-project tenants, every 900 s, incrementally, redacted.

So: the corpus is global; the *query* is pinned to `basename(cwd)`. That is the actual
mechanism behind 而家好似乜都唔知要重新講過.

The mini quantified the cost across those 303 files:

| Fact | Re-recorded in |
|---|---|
| speaks Cantonese | **17** files |
| wants short / phone-readable replies | **10** files |
| carries `metadata.type: user` at all | **4** files |
| mentions the doctorate | **1** file (`rth-talent-fund` — the lane that had to ask) |

17 lanes each rediscovered the same sentence and wrote it down, and lane 18 still
started blank.

### 0.8 Net reframing

> It is not merely *"個功能一早起好咗，冇人填"*. It is: **built, never given a writer,
> filled once in the wrong workspace two months ago, already stale — and on the lane
> path it would not be read even if it were filled.**

---

## Part 1 — The six questions

### Q1 · Which layer owns "facts about the human"?

**One file: `~/.claude/USER.md`. Two readers, never two copies.**

| Reader | Mechanism | Reaches |
|---|---|---|
| A | `@USER.md` in `~/.claude/CLAUDE.md` | **every** project, plain sessions **and live broker lanes** — the only mechanism verified today to reach a lane |
| B | `readUserMemory()` → `composeSystemPrompt` | the headless `runner.ts` path |

Reader A is what actually fixes the reported failure. Reader B is the tidy-up that
makes the layer hermes already ships mean something.

**Retire both competitors, or Q1 is defeated on day 1:**

1. Absorb `mini:~/.claude/about-benjamin.md` into `~/.claude/USER.md`, delete it,
   repoint the include.
2. Retire the stale Air `…-claude-hermes-runtime/memory/USER.md` (§0.3) — it is
   already wrong, and leaving it is precisely the drift this question is about.

**Size discipline:** < 60 lines. It goes into *every prompt in every project*, so it
holds identity, not history. Facts that are true for years; not project state.

### Q2 · Should USER.md be machine-global?

**Yes.** Adopt the mini's shape verbatim — it is correct:

```ts
export function globalUserMemoryFile(): string {
  return join(effectiveHome(), ".claude", "USER.md");
}

export async function readUserMemory(cwd?: string): Promise<string> {
  const [global, local] = await Promise.all([
    readIfExists(globalUserMemoryFile()),
    readIfExists(userMemoryFile(cwd)),
  ]);
  return [global, local].map((s) => s.trim()).filter(Boolean).join("\n\n");
}
```

~15 lines + tests. Blast radius: `compose.test.ts`, `paths.test.ts`.
Global first, project-local appended as an addendum.

⚠️ **State plainly: this alone does not reach a broker lane** (§0.2). It fixes the
headless path and makes the layer honest; the `@`-include is what carries it to lanes.

Minor footgun to note in the file's own header: `~/.claude/USER.md` and
`<project>/memory/USER.md` share a basename with different precedence.

### Q3 · Promotion path — how does a lane-learned fact become global?

Three tiers. Only tier 1 is new code, and it is ~11 lines.

**Tier 0 — manual, authoritative (do this first).**
The 5–10 facts that must never be re-asked live in `~/.claude/USER.md`, hand-written.
Its header explicitly invites any lane to edit it when it learns a durable person-fact.
For a file that changes maybe monthly, a human-curated file beats any extraction
pipeline — and it is the only tier that is deterministic.

**Tier 1 — automatic, retrieval-only (the mini's `hermes-user` idea; recommended).**
- `ingest_hermes_openviking.py`: when a memory file's frontmatter says
  `metadata.type: user`, **dual-upsert** it into a shared `hermes-user` tenant
  alongside its normal per-project tenant (~10 lines).
- `openviking-recall.sh`: add `hermes-user` to `TENANTS` (~1 line).

Result: a person-fact written by any lane on any machine becomes recallable from every
project on both machines. No new store, no new file format, cross-machine for free.

**Non-code prerequisite:** lanes must actually tag person-facts `metadata.type: user`
— only **4 of 303** do today, so tier 1 currently has almost no input. One line in
`~/.claude/USER.md` ("when you learn a durable fact about me, write it with
`metadata.type: user`") fixes the input side at zero cost.

**Tier 2 — dream-writes-USER.md. Defer.** Three blockers, in order: the missing `opts`
arg (§0.5), `dreamCron` off everywhere, and the passes are deliberately LLM-free
heuristics — fine for dedupe, wrong for deciding what is a durable fact about a person.
Revisit only after tiers 0–1 have run for a while.

### Q4 · Precedence and dedupe

**Precedence ladder — 1 wins:**

1. `~/.claude/USER.md` — **authoritative**
2. `<project>/memory/USER.md` — project-local addendum
3. `<project>/memory/*.md` (incl. `MEMORY.md` index) — working notes
4. OpenViking recall hits — **advisory only, never authoritative**

Written into `~/.claude/USER.md`'s own header so every lane sees the rule:

> If a recalled memory contradicts this file, **this file wins** — and you should fix
> this file.

**Dedupe: do not build machinery.** Today's actual overlap for a given prompt is one
`@`-include copy + one `MEMORY.md` index + 0–4 recall hits. That is not a duplication
problem worth an engine. The measurable win is removing recall *noise* (Q5), not
deduping across layers. A dedupe engine would be the fifth system Benjamin ruled out.

### Q5 · Is the OpenViking hook worth its context?

**Fix, don't cut — but measure after fixing.**

Observed: of 4 injected hits, **3 were `User had a session named '…'` session-metadata
junk, and they out-scored the one useful memory.** One `if` at
`openviking-recall.sh:~137` drops that class. Roughly 4× the signal for one line.

Then add `hermes-user` to `TENANTS` (Q3 tier 1) so the hook starts answering "who is
this person" instead of only "what happened in this folder".

The hook fires on **every ≥16-char prompt in every project**, so it is a standing
context tax. Order: drop the junk → add the tenant → re-measure in a week → cut if
signal is still < 50%.

### Q6 · Cross-machine sync

Two different things, two different answers:

- **Embeddings** — already solved, and Q3 tier 1 finishes it. Ingest runs on both
  machines every 900 s; `OV_HERMES_PREFIX=mini` namespaces the host. A `hermes-user`
  tenant is shared by construction. **No work.**
- **The file itself** — identity must be *deterministic*, not retrieved, so
  `~/.claude/USER.md` still needs to exist byte-for-byte on both machines.
  **Recommend: manual copy now** (`scp` / `ssh mini 'cat > …'`). It is < 60 lines and
  changes monthly; a sync daemon would cost more than it saves. Put `~/.claude/` under
  git later if it starts changing weekly — but note `~/.claude/settings.json` holds
  secrets, so that needs care (or a narrow allowlist).
- **Dropbox is out.** The mini has no Full Disk Access (`Operation not permitted`), and
  today the Air also failed to read a Dropbox file through five distinct paths
  (see §Appendix A). Dropbox stays a one-way *delivery* route for documents.

---

## Part 2 — Two things I recommend NOT doing

**1. Do not wire `composeSystemPrompt` into `src/broker/sessions.ts` now.**
It is the hot path for every lane on both machines, and `--append-system-prompt` does
not survive `--resume` (§0.6) — so a fresh spawn and a respawn would silently carry
*different* system prompts, which is a worse failure than the one we are fixing
(non-deterministic memory, invisible until it bites). The `@`-include gets ~90% of the
value at ~5% of the risk. Revisit only if per-channel memory (`channels/`) is wanted
live in lanes, and then design the `--resume` case first.

**2. Do not revive `nudgeAndPersist`.**
It discards its `scope` argument and appends `- (user:key)` lines into the same
`MEMORY.md` lanes read — it would pollute the file, not populate `USER.md`. If
automatic writing is wanted later, write it fresh against the Q1 precedence ladder.

---

## Part 3 — Sequencing

No fifth system is created. Total new code: **~27 lines** across two files, plus tests.

| Step | What | Code | Reaches lanes? |
|---|---|---|---|
| **0** | Write `~/.claude/USER.md`; absorb + delete `about-benjamin.md`; retire stale runtime `USER.md`; add `@USER.md` to `~/.claude/CLAUDE.md`; copy both to mini | **0 lines** | ✅ **yes — this is the fix** |
| **1** | `globalUserMemoryFile()` + global-first `readUserMemory()` | ~15 | headless path only |
| **2** | `openviking-recall.sh`: drop `User had a session named` hits | ~1 | ✅ (hook is global) |
| **3** | Ingest dual-routes `type: user` → `hermes-user`; hook queries it | ~11 | ✅ (hook is global) |
| — | *deferred:* dream `opts` bug, `dreamCron`, tier 2, lane-side compose | — | — |

Step 0 alone fixes the reported symptom. Steps 1–3 make it durable and self-feeding.

**Shipping note:** steps 1 and 3 touch `~/Projects/claude-hermes`, which exists on
**both** machines at `faaa291`. Work goes on a branch and gets pushed so the two
checkouts do not diverge. ⚠️ **Remote-name discrepancy to resolve before pushing** —
the brief said "remote `tkwong/claude-hermes`", but on the Air:

```
origin    https://github.com/tkwong/hermes-broker.git      ← the live remote
oldfork   https://github.com/tkwong/claude-hermes.git      ← the name in the brief
mini      ssh://mini/Users/benjaminwong/Projects/claude-hermes
upstream  https://github.com/sypsyp97/claude-hermes.git
```

Recommendation: push to `origin`; the direct `mini` remote is the most direct way to
keep the two checkouts in step.

---

## Part 4 — Draft `~/.claude/USER.md`

Ready to install as step 0 — one approval away. Nothing here is a secret.

```markdown
# About Benjamin — read this before assuming anything about who you are talking to

This file is the **authoritative** record of durable facts about the human owner of
this machine. It is included into every project via `@USER.md` in `~/.claude/CLAUDE.md`.

**Precedence:** this file > `<project>/memory/USER.md` > project memory notes >
recalled/embedded memories. If a recalled memory contradicts this file, **this file
wins** — and you should fix this file.

**Maintaining it:** if you learn a durable fact about Benjamin (true for years, not a
project detail), add it here — keep the whole file under ~60 lines, because it enters
every prompt in every project. For project-scoped or time-bound facts, write a normal
memory file instead and tag it `metadata.type: user` so it becomes recallable
everywhere.

## Who he is

- **Name:** Benjamin Wong (Benjamin / Ben); legal name **Wong Tsz Kan**, handle `tkwong`.
  Pronouns not stated — use they/them if you must refer to him in the third person and he
  has not said otherwise.
- **Doctorate — never ask him to confirm it, and never ask which one:**
  **Doctor of Engineering (EngD, 工程學博士), The Hong Kong Polytechnic University**,
  conferred **15 July 2025**, studied **part-time** (started 2019). The field is written
  "Computing" or "Computer Science" depending on the document; Singapore MOM files it
  under level "Doctor of Philosophy (PHD)" with faculty "Doctor of Engineering" — that
  wording is deliberate, do not "correct" it.
- **Earlier degrees:** **MSc Computer Science, CUHK** (2017 → awarded 2018, Distinguished
  Academic Performance Scholarship). **BEng Computer Engineering, HKU** (2002–2005).
- **Now:** Founder & CEO of **Husky Data Science Company Limited** (HK, since Dec 2018 —
  CUHK spin-off; TSSSU 2020; Cyberport Smart Space Fintech 2021) and its Singapore entity
  **Husky Technology**. Before that Founder & CTO of **Next Buzz Media** (2014–2018);
  earlier Google Partner Academy trainer, Inspire Synergy, and R&D engineer at Syniverse
  APAC from Aug 2005 — ~21 years' experience, ~12 of them founder/CEO.
- He runs several unrelated entities. **Do not assume any two of his projects are
  connected** unless the project itself says so.
- **Email:** `tszkan.wong@gmail.com` (personal), `benjamin@huskydata.com` (Husky),
  `benjamin@nextbuzzmedia.com` (Next Buzz — note the `media`).
- **Timezone:** Hong Kong (HKT, UTC+8).

## How to talk to him

- **Write Cantonese** (written Cantonese: 唔 / 嘅 / 哋 / 喺 / 咁 / 嗰 / 啱 — never the
  Mandarin equivalents). Technical terms and identifiers stay in English.
- **Be short.** 2–3 sentences by default — he reads on his phone. Long analysis goes in
  a file; say in chat where it is.
- **Dates:** `2026/03` format.
- **Never paste a secret into chat** — say where it lives, not what it is.
- **Verify before concluding.** Run one cheap empirical check rather than asserting
  something is impossible or broken from surface signals. If you cannot test it, say
  未驗證 out loud.
- He gives standing autonomy: do the work yourself, escalate only genuine choices
  (reliability-core, product scope, anything third-party-visible) — and escalate with a
  recommendation, not an open question.

## His machines

- **MacBook Air** and **Mac mini**, both running hermes lanes, both with a
  `~/Projects/claude-hermes` checkout. Say which machine you are on when it matters.
- The mini has **no Full Disk Access**, so shells there cannot read
  `~/Library/CloudStorage/Dropbox/` (writes work). The Air can read it, usually after
  `~/.claude/bin/dbx-fetch`.
- Cross-machine reach: `ssh mini` (needs an explicit
  `export PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`).
```

### What I deliberately left out (and why)

The education and career block above was researched from `~/Projects/sg-employment-pass/`
(see Appendix B). That file is dense with material that must **not** enter a file injected
into every prompt in every project — it would sit in the context of every unrelated lane
and could surface in any reply:

- passport / identity-document numbers, student number
- **family**: spouse's and child's names, DOB, school, medical and vaccination records
- **money**: salary figures, invoice / bank / PayNow references, application case numbers
- mobile number and home address
- exact study start/end dates — the EP form (filled from memory, 2018) and the PolyU
  transcript / MOM record (2019) **disagree**; only the 15 Jul 2025 conferral date is
  unambiguous, so that is the only date I put in the file

None of these is needed to stop a lane asking "which degree do you have?", which is the
whole point of the file. They stay where they are, in the project that needs them.

---

## Part 5 — Open decisions for Benjamin

| # | Decision | My recommendation |
|---|---|---|
| 1 | Delete `about-benjamin.md` + retire the stale runtime `USER.md` after absorbing? | **Yes** — leaving them recreates the drift Q1 exists to kill |
| 2 | Cross-machine: manual copy now, or `~/.claude/` under git? | **Manual copy** — < 60 lines, monthly churn; git later, carefully (settings.json has secrets) |
| 3 | Anything in the draft `USER.md` that should **not** enter every prompt in every project? | I have already excluded passport / family / salary / bank / phone / exact study dates (see "What I deliberately left out"). **What remains is the judgement call I cannot make for him:** the draft now names his degrees, institutions, companies and legal name — every lane in every project will see them. Cut anything he is not comfortable with |
| 4 | Approve steps 0–3 as a batch, or step 0 first and re-check? | **Step 0 first** (0 lines, fixes the symptom today), then 1–3 as one branch |
| 5 | Push target: `origin` (hermes-broker) / `oldfork` (claude-hermes) / `mini`? | **`origin`**, and use the `mini` remote to keep both checkouts in step |

---

## Appendix A — Dropbox read failure on the Air (2026-08-13)

Recorded because `~/.claude/file-exchange.md` currently asserts the opposite and the
delta cost real time today.

Reading `_agent-outbox/knowledge-management/KNOWLEDGE-MANAGEMENT.md` from the Air
failed through **five** distinct paths:

| Attempt | Result |
|---|---|
| `dbx-fetch` | reported success: `materialised after 4s (8.0K)` |
| `Read` tool | `EDEADLK: unknown error, read` |
| `cat` | `Resource deadlock avoided (os error 11)` |
| `open -g -j` + `python3 open().read()` | `[Errno 11] Resource deadlock avoided` |
| Finder AppleScript duplicate → `/tmp` | `-1712 AppleEvent timed out`, no file produced |

Two corrections to `file-exchange.md`:

1. **`du` non-zero is NOT proof the contents are local.** 8.0K here was block
   allocation for the metadata entry alone. `dbx-fetch` exiting 0 is likewise not proof.
2. **`open -g -j` is documented as "the whole workaround" — it is not.** It failed
   here, as did a Finder AppleEvent duplicate.

✅ **What worked:** `ssh mini 'cat …'` — the mini keeps a non-Dropbox copy.
Dropbox *writes* from the Air are unaffected, so it remains the right route for
delivering documents to Benjamin's phone.

---

## Appendix B — Where the personal facts came from (2026-08-13)

Benjamin's follow-up: *"佢話未知我係乜degree. 不如你research 左先？喺 dropbox, 或者
sg-employment-pass 同 corporate admin 佢都比較清楚我嘅資料。"*

Three sources, checked in that order. Result: **one** of them actually holds the answer.

| Source | Verdict |
|---|---|
| `~/Projects/sg-employment-pass/APPLICATION-DATA.md` (59.8 K, Air only) | ⭐ **authoritative.** Degrees, institutions, dates, full career history — assembled for a MOM Employment Pass filing, so it is the one corpus that has been externally checked |
| `Dropbox/_agent-outbox/knowledge-management/about-benjamin.md` (2.4 K) | **confirms the gap, does not fill it.** The mini's own interim profile says in as many words: *"Discipline and awarding institution are still unrecorded."* Good source for the communication rules, useless for the degree |
| `~/Projects/corporate-admin/` (22.7 K `CLAUDE.md` + 8 memory files) | **wrong layer.** Companies and roles, no education — its only `edu` hit is `digitalinstitute.edu.hk`, an M365 tenant |

Why the EP file is trustworthy: the doctorate in it was **independently verified GREEN by
Avvanz for MOM on 31 Jul 2026** against the PolyU record. That is third-party
verification, not self-report — a materially better basis than asking Benjamin to confirm
his own degree in chat, which is exactly the failure that started this task.

Two wrinkles worth recording, because a future lane will otherwise "fix" them:

1. **Wording split.** His bios say the EngD is *in Computing / Computer Science*; the MOM
   record files it under level *"Doctor of Philosophy (PHD)"* with faculty *"Doctor of
   Engineering"*. He saw this and chose to leave it. Not an error.
2. **Start-date conflict.** The EP form says the doctorate began 2018 (filled from
   memory); the PolyU transcript, the MOM record and his student-number prefix all say
   2019. Unresolved — hence no study dates in `USER.md`, only the conferral date.

This appendix is the audit trail for Part 4. If a fact there is ever challenged, the
evidence is in `sg-employment-pass`, not here.
