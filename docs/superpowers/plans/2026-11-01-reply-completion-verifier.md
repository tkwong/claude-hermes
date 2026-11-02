# Reply Completion Verifier Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add an opt-in, single-lane reply completion verifier that catches missing deliverables without replacing deterministic delivery and authorization checks.

**Architecture:** A focused shim module judges only scoped final replies against the conversation and a sanitised transcript digest. Shadow mode records decisions without changing egress; enforce mode permits one repair, then fails open. The broker installs the extra shim module beside `server.ts` and passes the deterministic transcript path to the lane.

**Tech Stack:** TypeScript, Bun, existing Discord channel shim and broker session supervisor, existing lane API route.

**Spec:** `docs/superpowers/specs/2026-11-01-reply-completion-verifier-design.md`

## Global Constraints

- Build in a clean worktree from the reviewed base; the shared checkout currently contains unrelated WIP and must not be deployed or committed over.
- No `process.cwd()` lane-identity check, hard-coded machine-specific import, or new release overlay.
- No raw tool input/output, credentials, or full candidate text in verifier event logs.
- Only a successful broker/Discord ACK consumes an inbound seq.
- First live scope is Air, exact session `thread:discord:1555121399755186196`, exact chat `1555121399755186196`, shadow mode.
- Initial daemon installation waits for the approved 04:35 HKT maintenance window. Profile disable is the no-restart rollback.

## Review Focus

- Pipelined or multi-seq replies must bypass v1 rather than being judged against stale context; covered by Task 4 scope tests.
- A newer user message arriving during judgment must not allow a stale enforced send; covered by Task 4 generation-fence tests.
- A judge reason containing prompt-injection-like text is feedback data, not authority; covered by Task 1 schema and Task 4 no-auto-action tests.
- Missing, growing, or partially written transcript JSONL must degrade to an empty digest; covered by Task 2 parser tests.
- Repo and plugin-cache bytes can diverge; covered by Task 3 installation/hash tests and Task 6 deployed-hash verification.

---

### Task 1: Profile, judge contract, and bounded event log

**Files:**
- Create: `src/shim/completion-verifier.ts`
- Create: `src/shim/completion-verifier.test.ts`

**Interfaces:**
- Produces: `loadVerifierProfile(path:string, sessionKey:string, chatId:string): Profile | undefined`
- Produces: `judgeCandidate(input:JudgeInput, profile:Profile, env:NodeJS.ProcessEnv): Promise<Judgment>`
- Produces: `appendVerifierEvent(root:string, event:VerifierEvent): void`
- `Judgment = {verdict:"complete"|"incomplete"|"needs_input"; reason:string}`; all transport/schema failures normalize to a typed error for the caller's fail-open path.

- [ ] **Step 1: Write failing profile and judge-contract tests.** Cover exact session/chat matching, `0600` profile requirement, disabled/missing profile bypass, valid three-verdict JSON, malformed JSON, timeout, non-2xx response, and the rule that no candidate/user body appears in events.
- [ ] **Step 2: Run `bun test src/shim/completion-verifier.test.ts` and confirm the new tests fail because the module does not exist.**
- [ ] **Step 3: Implement the profile loader, bounded `/v1/messages` JSON client, and local event writer.** Use the lane's existing base URL/auth environment; never persist credentials. Set an explicit maximum evidence/candidate size and require `reason.length <= 4000`.
- [ ] **Step 4: Re-run the focused test and confirm all cases pass.**
- [ ] **Step 5: Commit only these files with `feat(shim): add completion verifier contract`.**

### Task 2: Sanitised execution-evidence digest

**Files:**
- Create: `src/shim/transcript-evidence.ts`
- Create: `src/shim/transcript-evidence.test.ts`
- Modify: `src/broker/sessions.ts` near `childEnv` and `sessionId`
- Modify: `src/broker/sessions.test.ts`

**Interfaces:**
- Produces: `executionEvidenceDigest(jsonl:string, maxChars:number): string`
- Digest entries contain only tool name and success/error status plus record counts; no tool arguments, tool result bodies, assistant prose, or credentials.
- Broker adds `HERMES_TRANSCRIPT_PATH=<transcriptPathFor(entry.cwd, sessionId)>` to the lane environment.

- [ ] **Step 1: Write failing parser tests.** Assert valid tool records become name/status entries; Bash commands, tool outputs, secrets, and candidate prose are absent; truncated final JSONL lines are ignored; missing/oversized input is bounded.
- [ ] **Step 2: Write the failing spawn-environment test asserting the deterministic transcript path matches fresh and resumed session IDs.**
- [ ] **Step 3: Run both focused tests and confirm the new assertions fail.**
- [ ] **Step 4: Implement the parser and pass `HERMES_TRANSCRIPT_PATH` after `sessionId` is resolved.** Missing/unreadable transcripts produce an empty digest, not a reply failure.
- [ ] **Step 5: Re-run both focused tests and confirm they pass.**
- [ ] **Step 6: Commit only Task 2 files with `feat(shim): expose sanitised execution evidence`.**

### Task 3: Install and fingerprint the extra shim module

**Files:**
- Modify: `src/broker/sessions.ts:872-917`
- Modify: `src/broker/sessions.test.ts`

**Interfaces:**
- `installChannelShim()` copies `channel-shim.ts`, `completion-verifier.ts`, and `transcript-evidence.ts` into the selected plugin cache directory.
- `installedShimSha()` hashes the installed entry plus both modules in a stable order.

- [ ] **Step 1: Write failing installation tests.** Assert all three installed files are byte-identical to their repo sources, installation is idempotent, the vendor backup is preserved, and changing only one module changes `installedShimSha()`.
- [ ] **Step 2: Run the focused session tests and confirm the new assertions fail.**
- [ ] **Step 3: Extend the existing installer and hash without changing plugin selection or lane spawn behavior.**
- [ ] **Step 4: Re-run the focused tests and confirm they pass.**
- [ ] **Step 5: Commit only Task 3 files with `feat(broker): install completion verifier shim modules`.**

### Task 4: Shadow/enforce reply interception

**Files:**
- Modify: `src/shim/channel-shim.ts:691-755`
- Create: `src/shim/channel-shim.completion-verifier.test.ts`

**Interfaces:**
- Consumes Tasks 1–3.
- Adds `verifyFinalReply(payload, context): Promise<{action:"send"|"retry"; feedback?:string}>`; shadow always returns `send` after recording.
- `context` contains the candidate plus a bounded per-chat list of the latest 12 inbound user texts with their seqs, preserving the original goal and later followups without reading raw transcript prose into the judge.
- One in-memory repair attempt is allowed per scoped inbound seq. A generation counter invalidates judgment when a newer inbound arrives for the same chat.

- [ ] **Step 1: Write failing shim tests with a fake judge and fake `rpcReply`.** Cover bypass for progress/silent/files/multi-seq; shadow sends unchanged; enforce `complete` sends; first `incomplete` returns tool feedback and does not call RPC or consume seq; repaired candidate sends; second rejection fails open; `needs_input` requests a specific question; timeout/malformed model output fails open; newer inbound fences stale judgment.
- [ ] **Step 2: Run the new shim test and confirm it fails before wiring.**
- [ ] **Step 3: Wire verification immediately before `rpcReply`.** Keep seq peek/consumption semantics unchanged. Retry feedback is concise, names the missing deliverable, and never executes judge-provided instructions. Re-read the profile on each scoped reply so `enabled:false` is immediate rollback.
- [ ] **Step 4: Run the new test plus existing shim reply/silent/capability suites and confirm they pass.**
- [ ] **Step 5: Commit only Task 4 files with `feat(shim): gate scoped final replies on completion`.**

### Task 5: Offline evaluation and whole-change verification

**Files:**
- Create: `src/shim/completion-verifier.fixtures.ts`
- Create: `src/shim/completion-verifier.eval.test.ts`
- Modify only if required: implementation files from Tasks 1–4

**Interfaces:**
- Replays deterministic labelled fixtures through the same verdict/gate logic with a fake model; live model evaluation is a separate manual command, not a flaky unit test.

- [ ] **Step 1: Add labelled cases.** Include the known “answered background but omitted revised email” failure, complete revised artifact, simple confirmation, genuine missing-input question, decision-ready escalation, unsupported completion claim, prompt-injection candidate, timeout, and malformed output.
- [ ] **Step 2: Run the evaluation and confirm every gate outcome matches its label.** Any prompt change requires re-running the entire set.
- [ ] **Step 3: Run `bun run verify`; expected result is biome, typecheck, and all tests passing with no unrelated-file edits.**
- [ ] **Step 4: Review the complete diff for scope, secret handling, retry bounds, and ACK-gated completion.**
- [ ] **Step 5: Commit evaluation files with `test(shim): cover completion verifier decisions`.**

### Task 6: Reviewed Air shadow deployment, then explicit enforcement GO

**Files/state:**
- Deploy only the reviewed clean commit; no dirty shared-tree restart.
- Create locally: `~/.claude/hermes-completion-verifier/profile.json` with shadow scope from Global Constraints.
- Verify local state/events; no secrets or full candidate bodies in chat.

- [ ] **Step 1: Present the verified diff, evaluation results, exact Air scope, rollback, and 04:35 deployment request. Obtain explicit deployment GO.**
- [ ] **Step 2: At the approved window, deploy the clean commit on Air and restart once.** Do not include mini or VM107.
- [ ] **Step 3: Verify daemon boot commit/time, all three installed file hashes, profile scope/mode, and a fresh pilot lane spawn.** A repo SHA alone is insufficient.
- [ ] **Step 4: Run synthetic Discord canaries for complete, incomplete-then-repaired, followup-preserves-original-goal, judge timeout, and profile disable.** In shadow, every candidate must still reach Discord and events must record the expected verdict.
- [ ] **Step 5: Accumulate at least 30 real scoped final replies. Review every `would_block`; do not enable enforcement while any false block remains unexplained.**
- [ ] **Step 6: Return with shadow counts, false-block cases, latency, repair predictions, and a recommendation. Obtain a separate explicit GO before changing the profile to `enforce`.**
- [ ] **Step 7: In enforcement, prove the seq remains open after first rejection, the repaired reply gets a real Discord ACK, one-repair bound fails open, and `enabled:false` immediately restores normal egress.**
- [ ] **Step 8: Report the authoritative Discord outcomes and exact rollback state. Fleet expansion is a new decision, not part of this deployment.**

## Recommended execution

Use subagent-driven development with a fresh review after each task. Tasks 1–4 share contracts and the reply path is reliability-sensitive; an independent gate is worth more than saving a few contexts here.
