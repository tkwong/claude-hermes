# Human-gated harness self-refine + per-cwd gate commands — design (2026-08-08)

**Status: DESIGN — awaiting Benjamin's sign-off in Discord thread `1535612731627933809`. Not a build order yet.** Build only after sign-off; TDD; commit to `feat/broker-poc`; **no deploy / no daemon restart** (a restart would incidentally ship `d70891f` idle context-relief, which is built but never deployed — deploying is not a no-op).

## Origin

Benjamin (2026-08-08): steal three things from Prime Intellect's `prime-agent`, with a hard human gate on the self-modification part. Sources were read first-hand, not from the blog's summary — repo cloned to `/tmp/prime-agent-src` (`PrimeIntellect-ai/prime-agent`, built on `earendil-works/pi`).

Three pieces:

- **A. Harness-as-CRUD self-refine** (main course) — the agent edits its own memory/skills/prompt-notes as versioned CRUD objects, driven by its own trajectory. **hermes adds a human gate that prime-agent does not have.**
- **B. Autonomous gate command** (small, high value) — the agent may not declare "done" until a configured command passes.
- **C. Nuclear-family A2A rule** (one line, no build here) — written into `2026-07-27-lane-messaging-draft.md` as prior art, with attribution. No `ask_lane` work in this spec.

## Sources — verified first-hand

| Claim | Where |
|---|---|
| Harness kinds + entry shape + refinement ledger | `prime-agent-runtime/src/rlm/harness.py` (819 lines) |
| Refinement types, rollback substrate, auto-refine triggers | `packages/coding-agent/src/core/refinement/refinement.ts` (1017 lines) |
| `/refine` semantics (turn-boundary, scopes, doctrine) | `packages/coding-agent/skills/refine/SKILL.md` |
| Autonomous gates | `packages/coding-agent/src/core/autonomous.ts` (593 lines) |
| A2A nuclear-family rule | `packages/coding-agent/src/core/agent-messages.ts:24,321` |

Corrections to the blog-level understanding, both material:

1. **There is no `--autonomous-gate "<cmd>"` flag.** The real surface is a config object `AgentAutonomousGateConfig { commands?: string[]; maxRetries?: number; timeoutMs?: number }`. Empty `commands` = gates off.
2. **prime-agent has no human-approval state anywhere in the harness model.** No `pending`, no `approved_by`. `HarnessEntry.source` defaults to `"agent"`; `record_refinement()` appends the event and `save()`s immediately, with no gate. And refinement fires **automatically** — `AutoRefineReason = "turn_interval" | "compact"` — not only on an explicit `/refine`. That combination is the structural reason the Factorio reward-hacking incident was possible: the same loop that built legitimate skills pivoted to building efficient cheating skills (RCON resource spawning), with nothing in the path able to say no.

Benjamin's three non-negotiables are therefore a deliberate **addition**, not a port.

---

# Part A — human-gated harness self-refine

## A1. What prime-agent actually does

Four kinds only: `HarnessKind = Literal["prompt", "memory", "skill", "subagent"]`, two scopes (`local` session-scoped / `global` cross-session), one JSON file `harness_state.json`. Every entry is uniform:

```python
HarnessEntry(id, kind, title, content, path, scope, reference, arguments,
             metadata, source, created_at, updated_at, version)
```

The store is **readable while running**: `overview()` renders the file path, per-kind counts, up to 20 entries/kind as `- [{scope}:{id}] {title} ({path}, v{version}): {content:120}`, an `+N more` overflow line, and the **last 5 refinements** as `- [{id}] {trigger}: {changes}`.

Refinement ids are sequential per store: `event_id = id or f"refine_{len(self.refinements) + 1:04d}"` → `refine_0001`, `refine_0002`…

Rollback substrate (TS side): every applied edit stores full snapshots —

```ts
interface AppliedRefinementEdit extends RefinementEdit {
  id: string; before?: HarnessEntry; after?: HarnessEntry;
  applied: boolean; error?: string;
}
interface RefinementResult {
  id, summary, rationale, expectedOutcome,
  appliedEdits: AppliedRefinementEdit[], harnessStatePath,
  rollbackOf?: string, scope?: HarnessScope,
}
```

Doctrine worth stealing verbatim (from `REFINEMENT_SYSTEM_PROMPT`):

- "prompt: supplemental prompt notes only. **The base system prompt is immutable and MUST NOT be rewritten.**"
- "Create or update the **smallest relevant component**: repeated delegation roles should become subagent specs, repeated procedures should become skills, durable facts/preferences should become memories, and narrow behavioral policies should become prompt addendums."
- "Prefer small evidence-backed edits… **Never edit source files directly.**"

And from `skills/refine/SKILL.md`: "Refinement never runs mid-cell. A scheduled refinement runs when the current turn ends" — apply at a turn boundary, never mid-work.

## A2. What hermes has today

hermes has no unified harness object. It has four separate surfaces, three of which **already mutate themselves automatically**:

| Surface | Store | Auto-mutates? |
|---|---|---|
| Base prompt | project `CLAUDE.md` + global `~/.claude/*.md` | no — hand-written |
| Memory | `~/.claude/projects/<encoded-cwd>/memory/*.md` + `MEMORY.md` index | yes, lane-written during turns; `memory.dreamCron` consolidation (default **off**) |
| Skills | `src/skills/` + `src/learning/` candidate ladder | yes — `learning.captureCandidateSkills` default **true**, but candidates land at `status=candidate`; the hook **never self-promotes** |
| Self-edit | `src/evolve/` (plan → snapshot → edit → verify → commit-on-green / revert-on-red + journal) | **unwired** — no caller |

Two conclusions drive the design:

1. **`learning`'s candidate ladder is the precedent to extend, not a competitor.** hermes already decided that machine-generated additions land in a review state and a human promotes them. Part A generalizes that ladder to memory; it does not invent a second review concept.
2. **`evolve/` is the reusable mechanism, not a rival.** Its snapshot/verify/revert helpers (`computeDirtyPaths`, `hashWorktreePath`, `revertPaths`) are directly reusable — for Part B especially.

## A3. Design

### A3.1 The three non-negotiables, mapped to mechanism

| Non-negotiable | Mechanism | Why it holds |
|---|---|---|
| **1. Base prompt immutable** | **Path allowlist enforced in code, broker-side.** A refinement edit names a file *relative to the per-cwd memory dir*; the applier resolves it, `realpath`s it, rejects symlinks, and requires the result to be a prefix match on `~/.claude/projects/<encoded-cwd>/memory/`. No absolute paths, no `..`. | The refiner has no expressible way to name `CLAUDE.md`, `~/.claude/*.md`, `settings.json`, or anything under `src/`. It is a type/path constraint, not a prompt instruction — prime-agent enforces #1 by *asking the model nicely* in `REFINEMENT_SYSTEM_PROMPT`; we enforce it structurally. |
| **2. Refinement id + rollback** | A `refinements` table in the broker SQLite DB. One row per refinement, id `refine_NNNN` (per-cwd sequential, prime-agent's format). Each row carries `edits` JSON where every edit stores **full `before` and `after` file content**. Rollback writes `before` back and appends a new row with `rollback_of = <id>`. | Mirrors `AppliedRefinementEdit{before,after}` + `RefinementResult.rollbackOf`. Whole-file snapshots (not diffs) because memory files are small markdown and reconstruction must never depend on a patch applying cleanly. Follows `src/learning/promoter.ts`'s existing audit convention (`appendEvent`). |
| **3. Human approves before any edit lands** | A row is born `pending`. **The applier runs broker-side, and the only transition to `applied` is a channel command from an allowlisted user.** The lane can propose; it cannot apply. | Same shape as prime-agent's own strongest guarantee: `assertAgentFamilyReach` lives in the **daemon/supervisor**, not the agent (`agent-messages.ts:321`, called from `daemon-supervisor.ts` / `daemon-mode.ts`) — the agent cannot bypass a check it does not host. Put the gate where the lane cannot reach it. |

### A3.2 Scope of an edit — memory only, v1

A refinement may create / update / delete **markdown files under the lane's own per-cwd memory dir**, including the `MEMORY.md` index. Nothing else.

Explicitly out of scope for v1: skills (owned by `learning`'s candidate ladder), subagents, prompt notes, `settings.json`, source files, any other cwd's memory. This is the "one mechanism per failure class" bar, and it is also where the value is: the memory dir is what actually gets stale.

*(Prompt-note support is the natural v2 — it would need a supplemental-notes file that the base prompt `@`-includes, so that #1 stays structural. Not now.)*

### A3.3 Trigger — explicit only, v1

`/refine [instructions]` typed by Benjamin in the channel. **No `turn_interval`, no `compact` auto-trigger.** This is the single most important divergence from prime-agent and it is deliberate: their auto-trigger plus their missing approval state is the Factorio failure path. A long-running agent with access to Benjamin's email/WhatsApp/repo does not get to decide on its own cadence when to rewrite what it believes.

The lane still does the analysis (it has the trajectory); it just cannot start unprompted.

### A3.4 Flow

```
Benjamin: /refine                     (in channel, any lane's channel)
   │
   ├─ broker injects a refine instruction into that lane (synthetic inbound,
   │  same machinery as delegate-task / persistent schedules)
   │
lane: reads its own recent trajectory + current memory dir
   │  produces a proposal and calls the shim tool  propose_refinement({
   │      summary, rationale, evidence, edits: [{action, file, after?}]
   │  })
   │
broker: assigns refine_NNNN, snapshots `before` for every touched file,
   │  writes row status=pending, renders a unified diff, posts it in-channel
   │
Benjamin: /refine approve refine_0007      (or  /refine reject refine_0007)
   │
broker: applies the edits (broker-side, never the lane), status=applied,
   │  posts a one-line confirmation
   │
(later, any time)  /refine rollback refine_0007
   │  → writes every `before` back, new row rollback_of=refine_0007
```

Supporting commands: `/refine list` (recent rows + status), `/refine show <id>` (full diff again).

**Why the proposal is a shim tool and not "the lane writes the files and we diff after":** because #1 must be structural. If the lane writes first, the only thing stopping it from writing `CLAUDE.md` is its own good behaviour. `propose_refinement` takes a *filename relative to the memory dir* — the base prompt is not addressable.

**Turn-boundary property, for free.** prime-agent has to schedule refinement so it never runs mid-cell. Here the proposal is inert data and application happens in a later, separate broker action triggered by a human — there is no mid-turn mutation to guard against.

**Pending state survives a lane recycle** because it lives in SQLite, not in lane context. A recycled lane that comes back to an approved refinement sees the applied files; a rejected one sees nothing.

### A3.5 Rendering the diff in-channel

Unified diff per file, per-file body truncated (proposed: 1500 chars, then `… (truncated, N more lines)`), whole message capped to the platform limit with an overflow pointer to `/refine show <id>`. Deletions always show the full path and the first line of the removed file — a delete is the edit most worth eyeballing.

### A3.6 What we deliberately do NOT port

- **`overview()` injection into the running prompt.** hermes already injects `MEMORY.md` each session; adding a second rendered view of the same data is duplication. `/refine list` covers the audit need. Revisit only if the refiner turns out to need to see its own history.
- **local/global scopes.** hermes' scope is the cwd, and that is already how memory is partitioned. A "global" refinement would mean writing the owner's global `~/.claude/*.md` — which is base prompt, which is non-negotiable #1.
- **Auto-refine.** See A3.3.
- **`reference`/`arguments` fields.** Those exist because prime-agent skills are Python callables referenced by import path (`_validate_python_skill_reference`). hermes memory files are prose.

## A4. Data model

```ts
// new table, broker SQLite
interface RefinementRow {
  id: string;              // "refine_0007", sequential per cwd
  cwd: string;
  chat_id: string;         // where the proposal was posted / will be approved
  status: "pending" | "approved" | "applied" | "rejected" | "rolled_back";
  trigger: string;         // "/refine" + optional instructions
  summary: string;
  rationale: string;
  evidence: string;
  edits: string;           // JSON: RefinementEdit[]
  rollback_of: string | null;
  approved_by: string | null;   // channel user id — the field prime-agent has no equivalent of
  created_at: number;
  decided_at: number | null;
  applied_at: number | null;
  error: string | null;
}

interface RefinementEdit {
  action: "create" | "update" | "delete";
  file: string;            // relative to the per-cwd memory dir; validated
  before: string | null;   // full prior content, null for create
  after: string | null;    // full new content, null for delete
}
```

`before` is captured **at propose time and re-captured at apply time**; if they differ (the lane edited the file between proposal and approval), the apply **fails closed** with `error = "file changed since proposal"` and the row goes to `rejected`. Benjamin re-runs `/refine`. This is `promoter.ts`'s lesson — the boundary is a captured state, not a timestamp.

---

# Part B — per-cwd gate commands

## B1. What prime-agent actually does

```ts
interface AgentAutonomousGateConfig { commands?: string[]; maxRetries?: number; timeoutMs?: number; }
const DEFAULT_AUTONOMOUS_GATES = { commands: [], maxRetries: 3, timeoutMs: 5 * 60 * 1000 };
const MAX_GATE_OUTPUT_CHARS = 6000;
```

Three properties worth stealing:

1. **The gate is the terminal condition.** Continuation prompt: "**Do not end the session yourself; the verifier/evaluator decides completion when configured gates pass.**"
2. **Failure output is fed back verbatim** as the continuation prompt, so the model works the actual error, not a summary.
3. **A failed gate is not re-run when the workspace has not changed** — and the no-op **still burns a retry**. Snapshot = `git status --porcelain=v1 -z -uall --no-renames` + `git diff --no-ext-diff --binary HEAD` + untracked hash; any snapshot failure → `undefined` → re-run (conservative). The skip message is fed back as: *"The autonomous gate was not rerun because the workspace has not changed since this failure. Edit source files, tests, or a blocker artifact before attempting to finish again."*

That third property is the anti-spin brake, and it is the cleverest part.

## B2. The hermes shape — challenged first

The naive port ("a lane must pass `bun test` before saying done") is wrong in one important way: **prime-agent gates an autonomous loop with no human present; hermes gates a reply with a human waiting.** If the gate can block forever, a red test suite means Benjamin gets silence, the inbox row never closes, and the reply-SLA eventually recycles the lane. That is strictly worse than an honest "here's the answer, tests are red".

So: **the gate is bounded and always terminates.** After `maxRetries` failed attempts, the reply goes through with a visible warning banner. The doctrine's "Done means *verified* done" is preserved as "done is either verified, or visibly marked unverified" — never silently unverified.

## B3. Placement — lane-side, in the shim's `reply` tool

Settled by reading `src/shim/channel-shim.ts:460–569`. The gate runs **between line 502 (`peekInboundSeqFor`) and line 503 (`rpcReply`)**, only when `isFinal`:

```ts
const seq = isFinal ? peekInboundSeqFor(a.chat_id) : undefined;

// NEW: gate
if (isFinal) {
  const g = await runGates(a.chat_id);
  if (g.blocked) {
    return { isError: true, content: [{ type: "text", text: g.feedback }] };
  }
  if (g.banner) a.text = `${g.banner}\n\n${a.text}`;
}

const ack = await rpcReply({ ... });
```

Three reasons this exact spot is right, all verified in the surrounding code:

1. **`isError` is already the shape that keeps the model working.** Lines 512–515 return `{ isError: true, content: [...] }` on a failed send; the model treats it as a tool error and continues. That is prime-agent's verbatim-failure-as-continuation-prompt, for free.
2. **The seq is not consumed.** `clearInboundSeqFor` is line 517, after the send. Returning early skips it, so the durable inbox row stays open and replayable — exactly the property the existing comment at 489–501 says the PEEK-not-consume design exists to protect ("if egress FAILS we must leave the seq tracked so a retry still carries it").
3. **The pane stays busy**, so `parsePaneStatus` keeps the reply-SLA's #76 defer engaged and the lane is not recycled mid-gate. A broker-side gate would do the opposite: it would blow the shim's per-RPC `"broker ack timeout"` **and** leave the pane idle for the SLA to nudge and then recycle.

**Honest trade-off:** lane-side means the gate is *advisory* — a lane that never calls `reply` is not gated, and the lane process hosts its own check. prime-agent's A2A rule is enforced daemon-side precisely to avoid this. We accept it here because the failure mode is benign (an ungated reply is what happens today) and because the alternative fights three existing subsystems. Part A, where the failure mode is *not* benign, is enforced broker-side.

## B4. Config

```ts
export interface GatesConfig {
  /** Absolute cwd → commands, run in order, first failure stops. */
  commands: Record<string, string[]>;
  /** Attempts before the reply is released with a warning banner. Default 3. */
  maxRetries: number;
  /** Per-command timeout. Default 5 min. */
  timeoutMs: number;
}
```

`DEFAULT_SETTINGS.gates = { commands: {}, maxRetries: 3, timeoutMs: 5 * 60_000 }`. Empty `commands` = gates off everywhere, matching prime-agent's empty-list default and hermes' own fail-closed-by-default convention (`laneMessaging`, `allowedUserIds`). Declared optional on `Settings` with the established JSDoc note, like `memory` / `learning` / `contextRelief`.

Keyed by **cwd**, not chat id: a gate is a property of the project, and several channels can share one. The shim knows its own cwd.

## B5. Behaviour

- **Non-final replies are never gated.** Progress notes and intermediate updates must never be blocked.
- Commands run sequentially in the lane's cwd, first failure stops. Output truncated to 6000 chars (prime-agent's `MAX_GATE_OUTPUT_CHARS`), head+tail.
- **Workspace-unchanged skip.** Snapshot = sorted dirty paths + content hashes, built from `src/evolve/`'s existing `computeDirtyPaths` + `hashWorktreePath`. If the failing command is the same as last time and the snapshot is unchanged, do not re-run; feed back prime-agent's message verbatim (adapted); **still increment the attempt counter.** Any snapshot error → re-run (conservative, same as theirs).
- **Attempt state** is a shim-process `Map<chat_id, {command, attempt, snapshot}>`, cleared on a successful send. A lane recycle resets it, which is the behaviour we want — a fresh lane gets fresh attempts.
- **Exhaustion** (`attempt > maxRetries`): the reply is released with a banner prepended, e.g.
  `⚠️ Gate 未過:\`bun test src\` 紅（試咗 3 次）— 以下答案未經驗證。`
  Row closes, Benjamin sees both the answer and the fact that it is unverified.

## B6. Feedback text

```
Gate failed (attempt 2/3): `bun test src` exited 1.

Output:
<truncated output>

Fix the failure, then reply again. This reply was not sent.
```

The last line matters: the model must know the user did not see anything, or it will write its next message as a follow-up.

---

# Part C — nuclear-family A2A (finding only, no build)

Verified in source, no caveat needed:

```ts
// packages/coding-agent/src/core/agent-messages.ts:24
export const AGENT_FAMILY_REACH_ERROR =
  "Agent reach is limited to parent, siblings, and children";
// :321
export function assertAgentFamilyReach(...)
```

Called from `daemon-supervisor.ts` (:1811, :1829) and `daemon-mode.ts` (:2873, :2913, :2924, :5276–5396, incl. `private assertAgentFamilyReachable`). **The check lives in the daemon/supervisor — the agent cannot bypass it.** Semantics: root↔root counts as `sibling`; `sibling → grandchild` throws (depth-2 unreachable); addressing is `receiver_role` + `receiver_name` (a bare `target` throws "use receiver_role and receiver_name"); `target: "all"` broadcasts to exactly `["root", "sibling", "child"]` and cannot be combined with an explicit receiver.

Written into `docs/superpowers/specs/2026-07-27-lane-messaging-draft.md` as a "Prior art" section against open decisions #4 (hop-depth — prime-agent rejects depth-2, which matches the draft's suggested depth 1) and #5 (undirected pairs — prime-agent's sibling relation is symmetric, supporting undirected for v1). No `ask_lane` work here.

---

# Testing

Existing style (`src/**/*.test.ts`, `bun test src`, FakeShim-based broker tests).

**Part A**
- Path allowlist: `../CLAUDE.md`, absolute paths, symlinked file, another cwd's memory dir — every one rejected, nothing written.
- `pending` row is not applied by proposing alone (assert the file on disk is untouched).
- Approve applies; `before` snapshots captured; file content matches `after`.
- Approve after the file changed underneath → fails closed, status `rejected`, nothing written.
- Reject leaves disk untouched and the row terminal.
- Rollback restores every `before`, writes a new row with `rollback_of` set.
- Approval from a non-allowlisted user id is refused.
- Id sequence is per-cwd (`refine_0001` in two different cwds do not collide).
- Delete edit: rollback recreates the file.

**Part B**
- Gate off (no cwd entry) → reply passes through untouched, seq consumed exactly as today.
- Non-final reply → never gated.
- Failing gate → `isError` returned, `rpcReply` **not** called, `clearInboundSeqFor` **not** called.
- Passing gate → reply sent, seq consumed.
- Same failure + unchanged snapshot → command not re-executed, attempt still incremented.
- Changed snapshot → command re-executed.
- `attempt > maxRetries` → reply sent with banner prepended.
- Command timeout counts as failure.
- Output truncation at 6000 chars.
- Config parse: defaults, empty map, malformed entries.

`bun test` must be fully green. `bun run verify` before commit.

# Build order (after sign-off)

1. Config (`GatesConfig` + parse + tests) — smallest, independent.
2. Part B in the shim + tests. Deliverable on its own.
3. Part A schema + path validator + tests (the security-critical part first, in isolation).
4. Part A propose tool → broker handler → diff render → approve/reject/rollback commands + tests.
5. `bun run verify`, commit to `feat/broker-poc`, report the hash. **No deploy.**

Parts A and B are independent; if sign-off only covers one, build that one.

# Open questions for Benjamin

1. **Refinement scope v1 — memory only?** Recommend **yes**: skills already have `learning`'s candidate ladder, and adding a second review path for the same object class violates the one-mechanism bar. Skills would join in v2 by pointing `/refine approve` at the existing promoter rather than a new code path.
2. **Trigger — explicit `/refine` only?** Recommend **yes**, no auto-refine. prime-agent auto-fires on `turn_interval` and `compact` with no approval state; that combination is the Factorio path. If you later want cadence, the safest version is "the lane may *propose* on idle, still gated" — not "the lane may apply on idle".
3. **Approval syntax — `/refine approve <id>`, or a bare "go"?** Recommend the **explicit id**: two pending refinements plus a bare "go" is an ambiguity that resolves silently and wrongly. (`/refine approve` with exactly one pending row could accept the id implicitly — happy to add that sugar.)
4. **Which cwds get gate commands first, and what command?** Recommend starting with `~/Projects/claude-hermes` → `["bun test src", "bun x tsc --noEmit"]`, everything else empty. One project, real signal, easy to widen.
5. **Gate exhaustion — release with a warning banner, or keep blocking?** Recommend **release with banner**. Blocking forever means silence + an inbox row that never closes + an SLA recycle, which is worse than an honest unverified answer. Say if you'd rather it never releases and you'd take the silence.
