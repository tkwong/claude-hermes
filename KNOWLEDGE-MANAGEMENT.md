# Knowledge management — problem statement

Written 2026-08-13 from the `rth-talent-fund` lane, after Benjamin hit the failure
directly: a brand-new lane did not know he holds a doctorate, and he had to
re-explain basics that other lanes already knew.

> *"而家好似乜都唔知要重新講過"* — Benjamin, 2026-08-13

## The symptom

A new project lane starts effectively blank about the person it works for. Facts
established months ago in another lane are invisible. The user notices, and it
reads as the agent having forgotten — because functionally it has.

## The actual diagnosis: four memory systems, none authoritative, none global

This is not "there is no memory". There is *too much* memory, in parallel systems
that do not share.

| # | System | Where | Scope | Populated? |
|---|---|---|---|---|
| 1 | Claude Code native per-project memory | `~/.claude/projects/<slug>/memory/*.md` + `MEMORY.md` index | **one project** | ✅ heavily — 67 project dirs, 303 files on the mini |
| 2 | hermes layered memory (`src/memory/`) | `<project-root>/memory/` — `SOUL.md`, `IDENTITY.md`, **`USER.md`**, `MEMORY.md`, `channels/<id>.md` | **one workspace** | ❌ effectively unused |
| 3 | OpenViking recall hook | `~/.claude/hooks/openviking-recall.sh`, fires on `UserPromptSubmit` | live + wiki merge | ✅ running, but returns mostly low-value session metadata |
| 4 | Global `CLAUDE.md` `@`-includes | `~/.claude/CLAUDE.md` → `RTK.md`, `browser-routing.md`, `file-exchange.md` | **every project** | ✅ — but only tooling docs, nothing about the person |

**The gap is stark**: system 1 holds everything and is per-project. System 4 is
global and held nothing about Benjamin. So the one thing that should obviously be
global — who the user is — was the one thing no lane could see.

## The most useful finding

`src/memory/files.ts` already documents a slot for exactly this:

```
 *   <project-root>/memory/
 *     SOUL.md            — long-lived agent identity (human-edited)
 *     IDENTITY.md        — workspace identity / tone
 *     USER.md            — facts about the human owner      <<<<
 *     MEMORY.md          — cross-session facts (auto-appended by nudge)
 *     channels/<id>.md   — per-channel playbook
```

`compose.ts` composes the prompt as **SOUL → IDENTITY → USER → BLOCKS → digest →
MEMORY → CHANNEL**. So there is already a first-class USER layer in the system
prompt stack.

**It is empty.** A `find` across the hermes runtime and project dirs turned up no
populated `USER.md` anywhere. The feature was built and never filled in — and it is
scoped per-workspace, so even filling it would not have made it global.

## Interim fix already applied (2026-08-13)

Created `~/.claude/about-benjamin.md` and added `@about-benjamin.md` to
`~/.claude/CLAUDE.md`, so every lane in every project now loads it. Contents: he
holds a doctorate; Cantonese; keep replies short; `2026/03` date format; no secrets
in chat output; measure before diagnosing; mini-vs-Air machine split.

This is a **convention-layer patch, not an architecture fix.** It is hand-written,
hand-maintained, has no dedupe against systems 1–3, and nothing keeps it current.

## The real questions to answer

1. **Which layer owns "facts about the human"?** Global `CLAUDE.md` include, or
   hermes's `USER.md`? Two homes will drift. Pick one and make the other point at
   it.
2. **Should `USER.md` be global rather than per-workspace?** Its stated purpose —
   "facts about the human owner" — does not vary by project. A machine-level
   `USER.md` composed into every lane looks closer to right than 67 copies.
3. **Promotion path.** A fact learned in one lane's per-project memory should be
   promotable to global. Today that requires a human noticing. `dream.ts` already
   runs a nightly consolidation pass and `scoring.ts` already ranks by
   recency/importance/relevance — the machinery to detect "this fact keeps
   recurring across projects" largely exists.
4. **Dedupe and precedence.** With four systems live, define which wins when they
   disagree, and stop injecting the same fact three times.
5. **Is the OpenViking hook earning its slot?** Observed output is mostly *"User
   had a session named X on date Y … used tools A, B, C"* — session metadata, not
   knowledge. It fires on every prompt and consumes context. Either improve what it
   surfaces or cut it.
6. **Cross-machine.** Memory lives per-machine. The Air's projects are invisible
   from the mini (and unreachable when it sleeps). Decide whether global user facts
   should sync between them.

## Recommended owner

**The `claude-hermes` lane.** Questions 1–4 are changes to `src/memory/`
(`files.ts`, `compose.ts`, `dream.ts`, `scoring.ts`) — that lane owns the code and
its tests. A general lane would spend its first hour re-deriving this map.

Questions 5–6 are `~/.claude/` convention and infra rather than hermes code, and
can be done from anywhere.

## Suggested first step

Populate and globalise the layer that already exists — point hermes's USER layer at
a single machine-level file (reuse `~/.claude/about-benjamin.md`) instead of
inventing a fifth system. Then decide on the promotion path.
