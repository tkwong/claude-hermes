# Hermes stabilization campaign (2026-06-20)

User directive (2026-06-20): "如果真係需要就全部都做。唔好做到一兩項就停。做到做好位置。"
= do ALL the genuinely-needed stabilization directions, don't stop after one or two, finish properly.

Context: a multi-day saga of the bot dying for DIFFERENT reasons each time (two-shim war `e25950c`,
reconcile-429 storm `c0bc360`, browser-pool connect-timeout). Root: a POC with many heavy moving parts
+ a long tail of distinct failure modes. Fix = REDUCE moving parts (matches [[design-simplicity-over-protection]]),
not stack more layers. Each item: TDD → commit → report. Runner: `bun test src`.

## Items (low-risk/high-ROI first)

- [x] **#1 Egress 429 breaker (unified)** — DONE `45e8782`. Process-wide global-429 breaker in
  `discordApi` (`globalBlockedUntil` + `resetGlobalBlock` + `now` dep + breaker-open check + detection
  on `global:true`/`code:0`, 60s default cooldown). Superseded `c0bc360` (removed `reconcileBackoffUntil`).
  36 discord-api tests + full suite 1257 green.
- [~] **#2 Lane slim** — REASSESSED. (a) boot-stagger: now MARGINAL — connectTimeoutSeconds=300 already
  stops contention from causing timeout-DEATHS; staggering would only make recovery slightly faster, not
  prevent failures. Not worth it. (b) per-cwd MCP-strip: needs a USER POLICY (which MCPs each channel
  needs) — blind strip breaks work-channels (browser-pool/husky). DEFERRED to user decision; low urgency
  since the acute cold-start death is already fixed.
- [ ] **#3 Adopt-across-restart** — the remaining real structural win (every restart cold-restarts ALL
  lanes), but RISKY: changes the deliberate boot-kill-all wedge-fix; done wrong it REINTRODUCES wedges.
  Acute deaths are already fixed, so this is optional hardening. Plan: DESIGN-FIRST → user review → TDD.
  Awaiting user's risk-call.
- [x] **#4 Monitoring / alert** — DONE `4e75c9e`. onAlert now fires from the sweep's wedge-recycle path
  (was breaker-open only), so a "looks-alive-but-mute" wedge DMs the operator instead of being found by
  probing. Full suite 1258 green.

## Status (2026-06-20): acute stability SOLID
Done + committed: #1 breaker (`45e8782`), connectTimeoutSeconds=300 (settings), #4 wedge-alert (`4e75c9e`).
These cover every failure mode that actually caused an outage this saga. #2/#3 are now OPTIONAL hardening
(one needs user MCP policy, one is risky) — awaiting user's call on whether the current "位置" suffices.

Out of scope as code: **#5 narrow channel scope** (19 channels = 19 heavy lanes) — user's decision on
which channels to drop; revisit after #1–#4.

## Progress log
- 2026-06-20: campaign approved + started. connectTimeoutSeconds already bumped 120→300 (browser-pool
  went live — see [[broker-wedge-ponging-mute-shim]]). Starting #1.
