# Knowledge management — design proposal

Written 2026-08-13, answering `KNOWLEDGE-MANAGEMENT.md`. **Nothing here is
implemented.** Every claim below was verified against the code on the mini today;
file:line references are given so the next reader can re-check rather than trust.

---

## Part 1 — corrections to the problem statement

Four of its claims did not survive verification.

### ❌ "Four memory systems" → there are **three**

`src/paths.ts:110` —

```ts
export function memoryDir(cwd = process.cwd()): string {
  return claudeProjectMemoryDir(effectiveHome(), cwd);   // ~/.claude/projects/<slug>/memory/
}
```

Systems 1 (Claude Code auto-memory) and 2 (hermes layered memory) **resolve to the
same directory**. `USER.md` / `MEMORY.md` / `SOUL.md` / `IDENTITY.md` are siblings
of the 303 auto-memory files, not a parallel store. `src/memory/files.ts:121` even
says so: *"memoryDir() now resolves to the Claude Code auto-memory dir"*.

This is good news — the unification the problem statement asks for already happened
at the storage layer. What is missing is a **writer** and a **global scope**.

### ❌ "USER.md is empty" → it is **structurally unwritable**

Empty, yes — `find ~/.claude/projects -name USER.md` returns **0** (also 0 `SOUL.md`,
0 `IDENTITY.md`). But the reason matters:

| Function | Production call sites |
|---|---|
| `readUserMemory()` (`files.ts:38`) | 1 — `compose.ts:100` ✅ |
| `writeUserMemory()` (`files.ts:57`) | **0** |
| `nudgeAndPersist()` (`nudge.ts:42`) | **0** |
| `setExtractor()` (`nudge.ts:25`) | **0** |

Nothing has ever written a `USER.md`, and nothing can — the only writer is exported
from `src/memory/index.ts` and imported by tests alone. The `files.ts:9` comment
"auto-appended by nudge" is aspirational; the nudge pipeline is dead code.

Note `nudge.ts:17` already types `scope: "user" | "channel" | "workspace"` — and
`nudgeAndPersist` then throws the distinction away, writing **every** scope into
`MEMORY.md` as the text prefix `- (user:key) …`. The routing intent exists; the
routing does not.

### ❌ "`dream.ts` runs nightly" → it has **never run in production**

`src/commands/start.ts:1965` defaults `memory` to `{ dreamCron: false, … }` when the
settings key is absent, and `dream-scheduler.ts:39` short-circuits on it:

```ts
if (!settings.dreamCron) return { ran: false, reason: "disabled" };
```

The live `runtime/.claude/hermes/settings.json` has top-level keys
`discord, effort, heartbeat, laneApi, model, security, telegram, timezone` — **no
`memory` key**. So `dreamCron` is false and `maybeRunDream` returns `disabled` on
every 60 s tick.

Separately, even if enabled, dream cannot carry a promotion path as-is: its three
passes (`dream.ts:45`) are *digest old messages*, *dedupe MEMORY.md*, *mark
contradictions* — all scoped to a single `cwd`, all deliberately LLM-free
heuristics. It has no cross-project view.

### ✅ Confirmed: the USER layer *is* live in the hot path

`runner.ts:947` calls `composeSystemPrompt({ memoryScope: "workspace", cwd, … })`
and pushes the result into `--append-system-prompt` on **every** invocation
(`runner.ts:962`), new or resumed. `compose.ts:99` includes the USER layer for every
scope except `"none"`.

**Consequence: dropping a file at `~/.claude/projects/<slug>/memory/USER.md` takes
effect on the next message with zero code change.** That is the cheapest possible
first move.

---

## Part 2 — the finding the problem statement missed

**A global, cross-project, cross-machine memory store already exists and is already
populated. Only the *retrieval* is narrow.**

`openviking-ingest/scripts/ingest_hermes_openviking.py:7` —

> *"Enumerates `~/.claude/projects/*/memory/*.md`, redacts, and upserts each into
> its workspace tenant `hermes-<slug>`."*

It runs every **900 s** via `com.benjamin.openviking-hermes-sync.plist`, is
incremental (mtime + sha256), redacted, and `OV_HERMES_PREFIX=mini` namespaces the
mini's tenants. So all 303 memory files from all 67 projects, on both machines, are
**already in one queryable store.**

The failure is in `deploy/openviking-recall.sh:40-67`, which builds the tenant
fan-out purely from `basename(cwd)`:

```
LIVE  = hermes-${PFX}-${BASE}     # this machine, this project
MAINT = hermes-${BASE}            # the Air, this project
MINIT = hermes-mini-${BASE}       # the mini, this project
WIKI  = <keyword-mapped narrative tenant>
```

Every tenant is **derived from the current project**. A fact recorded in another
project is in the store but structurally unreachable. That is the actual mechanism
behind *"而家好似乜都唔知要重新講過"* — not absence of memory, but a retrieval scope
pinned to `cwd`.

### The duplication this causes, measured

Across the 303 files under `*/memory/*.md`:

| Fact | Independently re-recorded in |
|---|---|
| Benjamin writes Cantonese | **17 files** |
| Wants concise / short / phone-readable replies | **10 files** |
| Carry `type: user` frontmatter at all | 4 files |
| Mention his doctorate | **1 project** — `rth-talent-fund`, the lane that had to ask |

17 lanes each rediscovered the same sentence and wrote it down, and lane 18 still
started blank. That is the cost of `cwd`-scoped retrieval, quantified.

---

## Part 3 — the design

### Q1 · Which layer owns facts about the human?

**One file: `~/.claude/USER.md`.** Machine-level, hand-curated, small (target
< 60 lines).

`~/.claude/about-benjamin.md` is **absorbed into it and deleted** — not kept
alongside. `~/.claude/CLAUDE.md` changes its `@about-benjamin.md` include to
`@USER.md`. This keeps plain (non-hermes) Claude Code lanes working with zero code,
because the `@`-include mechanism is what already delivers that content today —
verified: `about-benjamin.md` is present verbatim in this lane's own context.

Two readers, one file, no drift:

- plain Claude Code → via the `~/.claude/CLAUDE.md` `@`-include
- hermes lanes → via the USER layer in `compose.ts` (Q2)

### Q2 · Should `USER.md` be machine-level rather than per-workspace? — **Yes**

`src/paths.ts`, new function alongside the existing one:

```ts
/** Machine-level user facts — shared by every workspace on this host. */
export function globalUserMemoryFile(): string {
  return join(effectiveHome(), ".claude", "USER.md");
}
```

`src/memory/files.ts`, `readUserMemory` reads **global first, then per-project**:

```ts
export async function readUserMemory(cwd?: string): Promise<string> {
  const [global, local] = await Promise.all([
    readIfExists(globalUserMemoryFile()),
    readIfExists(userMemoryFile(cwd)),
  ]);
  return [global, local].map((s) => s.trim()).filter(Boolean).join("\n\n");
}
```

Global is emitted first so the per-project file reads as an override/addendum and
wins on conflict (later text is the more specific instruction). Per-project
`USER.md` stays optional and rare — for genuine per-project facts about the person,
not a copy of the global one.

**Cost:** one extra file read per invocation. `effectiveHome()` already reads `$HOME`
first specifically so tests can override it (`paths.ts:105`), so this stays testable.
Compose remains cache-stable — the content is static between edits.

**Blast radius:** `compose.test.ts` and `paths.test.ts` assert on the current
single-file behaviour and will need cases for the merge. That is the whole change:
~15 lines of source, plus tests.

### Q3 · Promotion path — how a fact learned in one lane goes global

Three options considered.

**(a) Manual only.** Each lane writes durable person-facts straight to
`~/.claude/USER.md`. Zero code. Weak — depends on every lane remembering, which is
the failure mode we are fixing. *Rejected as the sole mechanism, kept as the
curation path for (c).*

**(b) ✅ Recommended — globalise *retrieval*, not storage.** Two small edits to the
OpenViking pipeline:

1. `ingest_hermes_openviking.py` — parse the YAML frontmatter it currently uploads
   as opaque text, and when `type: user`, upsert the file into a shared
   `hermes-user` tenant **in addition to** its project tenant. (~10 lines; the
   sha256 incremental skip already there prevents re-upload churn.)
2. `openviking-recall.sh` — add `hermes-user` to the `TENANTS` list at line ~62.
   (~1 line.)

Result: a user-fact written in **any** project becomes retrievable from **every**
project on **both machines** within 15 minutes, with no human step, no new store,
and no file moving on disk. The `type: user` convention already exists in 4 files
and the harness's own memory instructions already tell every lane to use it.

**(c) `dream.ts` writes `USER.md`.** Enable `dreamCron` and add a fourth pass that
scans sibling project memory dirs for `type: user` files and merges them into
`~/.claude/USER.md`. **Recommend deferring.** Three reasons: it requires enabling a
scheduler that has never run in production (unknown blast radius across 67
workspaces); dream is deliberately LLM-free heuristics, and merging prose facts
without contradicting or duplicating them is exactly what heuristics do badly; and
(b) already delivers the outcome without a write path that can corrupt the curated
file.

**So: (b) for breadth + (a) for the core.** They do different jobs —

| | `~/.claude/USER.md` | `hermes-user` tenant |
|---|---|---|
| Size | small, curated (< 60 lines) | unbounded long tail |
| Injection | **always**, every prompt | on semantic relevance |
| Written by | a human or a lane, deliberately | automatically, from any `type: user` file |
| Job | the 5–10 facts no lane may miss | everything else, retrieved when it matters |

### Q4 · Precedence and dedupe

Explicit order, **most authoritative last**:

1. `~/.claude/USER.md` — curated, always injected → **authoritative**
2. `<project>/memory/USER.md` — per-project override about the person
3. `<project>/memory/*.md` — Claude Code auto-memory → project facts, not person facts
4. OpenViking recall block — **advisory only, never authoritative**

Rule: **if a recalled hit contradicts `USER.md`, `USER.md` wins, and the lane should
fix `USER.md`.** Recall reflects what was true when written; the curated file is
what is true now. This rule goes in `USER.md`'s own header so every lane reads it as
part of the fact set.

Dedupe: the ingest's existing (mtime, sha256) skip already prevents re-upload. Some
overlap between the always-injected `USER.md` and a recalled hit is acceptable and
cheap — `USER.md` is small by construction. Not worth machinery.

### Q5 · Does the OpenViking hook earn its context slot? — **not today; fix it, don't cut it**

Hard evidence from this very session's injected block:

```
[0.73 misc] User had a session named '4e82d3dc-c8d' … used tools A, B, C
[0.70 misc] User had a session named '25391600-20d' … used no tools
[0.70 misc] User had a session named '56af8535-5f2' … used no tools
[0.69 hermes-mini-rth-talent-fund] telegram-allowlist-is-global-pin-dms …
```

Three of four hits are session metadata, and they **out-scored** the one genuinely
useful memory (0.73/0.70/0.70 vs 0.69). Signal ratio 1-in-4, and the noise is
winning the ranking. `recall.sh` takes top-4 ≥ 0.40, so the junk is actively
displacing knowledge.

Fixes, cheapest first:

1. **Drop session-metadata hits in the merge.** They share a fixed prefix (`User had
   a session named`). One `if` in the python block at `openviking-recall.sh:~137`.
   Roughly 4× the signal for one line.
2. Better: stop ingesting them, or move them to a tenant recall never queries.
3. Then add `hermes-user` to the fan-out (Q3b).

**Keep the hook.** It is the only cross-machine, cross-project retrieval that
exists, and it is already deployed, authenticated, redacted, incremental and
rate-limited. Cutting it discards the one piece of working global infrastructure —
the problem is its ranking input, not its existence.

### Q6 · Cross-machine

Solved for free by (b): OpenViking is the shared plane and `OV_HERMES_PREFIX`
already namespaces per host.

`~/.claude/USER.md` itself still needs to exist on both machines. It changes rarely,
so options are (i) accept manual copy, (ii) keep `~/.claude/` under git and pull.
**Dropbox is not an option** — the mini cannot read `~/Library/CloudStorage/Dropbox/`
(`Operation not permitted`, no Full Disk Access). *Open decision — deliberately not
over-built.*

---

## Part 4 — proposed sequencing

Every step is separately revertible. Nothing runs without approval.

| # | Change | Size | Effect |
|---|---|---|---|
| 0 | Write `~/.claude/USER.md`; absorb + delete `about-benjamin.md`; repoint the `@`-include | 0 code | Every **plain** Claude Code lane fixed immediately |
| 1 | `globalUserMemoryFile()` + merge in `readUserMemory` (+ tests) | ~15 lines | Hermes lanes get USER as a first-class prompt layer |
| 2 | Recall hook drops session-metadata hits | ~1 line | ~4× signal in the injected block |
| 3 | Ingest dual-routes `type: user` → `hermes-user`; hook queries it | ~11 lines | Any lane's user-fact reachable from every lane, both machines |
| — | *Deferred:* dream-based promotion, nudge revival, `dreamCron` enablement | — | Revisit only if 0–3 prove insufficient |

**No fifth system is created.** Steps 0–1 populate the USER layer that
`compose.ts` already composes; steps 2–3 are edits to the OpenViking pipeline that
already runs.

## Open questions for Benjamin

1. Step 0 deletes `~/.claude/about-benjamin.md` (contents move into `USER.md`).
   Confirm that is wanted rather than keeping both.
2. Cross-machine sync of `~/.claude/USER.md` — manual copy, or put `~/.claude/`
   under git?
3. Anything in `about-benjamin.md` that should **not** be in every prompt on every
   project? `USER.md` is unconditional.
