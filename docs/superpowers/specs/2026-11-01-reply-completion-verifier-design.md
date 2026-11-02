# Reply Completion Verifier Design

## Intent

Catch replies that answer the latest background question but leave the original deliverable undone, or bounce a decision back to Benjamin without the analysis already requested. The verifier is a completion check, not a second general-purpose agent and not a replacement for deterministic authorization, delivery, or test checks.

## Decisions

- Intercept only broker-mode `reply` calls that are final, non-silent, text-only, and complete exactly one inbound seq. Progress replies, reactions, files, silent acknowledgements, and multi-seq batches bypass v1.
- Gate on `HERMES_SESSION_KEY` plus an exact `chatId` from a local profile. Never use `process.cwd()` as lane identity.
- Put implementation in the main repository. Do not use another release overlay or a hard-coded absolute import.
- Give the judge the original goal, later user instructions, current candidate, and a bounded execution-evidence digest. The digest contains tool names and success/error status, not raw tool input/output or credentials.
- The judge returns structured JSON only: `complete`, `incomplete`, or `needs_input`, with a short reason. It has no tools and no authority to change the goal, approve an action, or compose the user-facing replacement.
- In `shadow`, always send the original candidate and record the verdict. In `enforce`, the first `incomplete` or `needs_input` verdict returns actionable tool feedback and leaves the inbound open; after one repair attempt, fail open and record the outcome.
- Judge timeout, unavailable model, malformed output, or local gate failure fails open. A quality check must not become another lane wedge.
- Only the existing successful Discord ACK closes an inbound. A judge verdict is never delivery proof.
- The initial model is a strong online model through the lane's existing API route. Jev/local models are candidates only after the same labelled evaluation set measures their accuracy.
- Primary rollback is setting the profile to `enabled:false`; the profile is re-read for each gated reply so rollback needs no restart.

## Non-goals

- No global rollout in the first deployment.
- No verdict on whether a test genuinely passed, an email genuinely sent, or a deployment genuinely completed from prose alone.
- No new general policy engine, model router, retry loop, or autonomous external action.
- No raw transcript, tool output, secret, or candidate body in ordinary logs.
- No changes to outbound-action authorization.

## Profile

Local path: `~/.claude/hermes-completion-verifier/profile.json`, mode `0600`.

Required fields: `version:1`, `enabled`, `mode:"shadow"|"enforce"`, `sessionKey`, `chatId`, `stateRoot`, `model`, `timeoutMs`, `maxEvidenceChars`.

`stateRoot` is local-only, mode `0700`. Events contain seq, mode, verdict, reason, latency, model, candidate hash, repair count, and error code. Candidate/user text is not duplicated there.

## Acceptance

- Unit/integration tests prove scope bypass, exact lane identity, structured verdict handling, one-repair bound, fail-open behaviour, and ACK-gated completion.
- A labelled offline set includes known incomplete-deliverable cases, complete answers, simple confirmations, necessary-question cases, malformed judge output, and timeout.
- Shadow deployment handles at least 30 real scoped final replies; every would-block verdict is reviewed before enforcement.
- Live enforcement proves: incomplete first candidate is rejected without closing the seq; repaired candidate is sent; second failed judgment fails open; judge outage does not block reply; disabling the profile restores the original path.
- Deployment evidence ties the daemon boot, committed tree, installed shim/module hashes, fresh lane spawn, and observed Discord outcome together.
