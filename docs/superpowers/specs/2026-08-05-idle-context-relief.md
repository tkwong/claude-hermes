# Idle context-relief cycle — spec (2026-08-05)

Benjamin: "成日 context 爆 … 如果都有 memory,咁會唔會每一個時間如果 idle 就 reset session 加 upload 上 viking?" Approved direction: **distill → reset → viking**.

## Problem
Long-lived lanes grow context forever; at ~100% every turn drags the full context (51-min "Metamorphosing" crawls — infra 2026-08-05, finance 2026-08-04, the Migrate-MacMini compact-timeout). Nothing bounds context today: idle-reap (off anyway) `--resume`s the SAME transcript, so only a session RESET truly clears it. Continuity must come from memory (per-cwd auto-memory), which OpenViking already syncs every 15 min.

## The cycle (sweep-driven state machine, per lane)
**Trigger** — ALL must hold at a sweep:
- lane `live` + healthy (`connected !== false`, pong fresh, not breaker/backoff), `now() > suspendGraceUntil`
- NOTHING owed (`oldestUnansweredAt === null`), no `relayPending`, no active post-final working burst (`entry.working` unset)
- idle ≥ `contextRelief.idleMs` (default 3h — `lastActivityAt`)
- context ≥ `contextRelief.contextPct` (default 65) — parsed from the pane footer ("NN% context used"; parser must tolerate absence → skip)
- ≥ `contextRelief.minGapMs` (default 24h) since this lane's last relief cycle

**Phase 1 — distill.** Inject a synthetic inbound (dedup id `relief:<sessionKey>:<ts>`):
"[Context relief] 呢個 session context 用咗 NN%。將呢個 session 所有值得留低嘅嘢(決策、進行中嘅嘢、待辦、教訓)flush 晒落 memory(照 auto-memory 規矩寫檔 + 更新 MEMORY.md index),寫完 reply final 一句總結你留低咗乜。" It flows through the normal durable inbox; the lane's final reply closes it.

**Phase 2 — reset.** When the distill row is answered → `resetLane(sessionKey)` (existing machinery: fresh session id, transcript dropped, respawn; memory + CLAUDE.md carry identity). Post a one-line channel notice before+after (via onStatus/statusPoster path, source-aware): "♻️ context NN% + idle — 收埋重點,開新 session" → "✅ fresh session ready(舊對話已 distill 落 memory)" so users aren't surprised the conversation forgot itself.

**Phase 3 — viking.** Nothing to build: the existing 15-min OpenViking sync picks up the fresh memory writes. (Do NOT add a bespoke trigger in v1.)

**Distill timeout** (default 15 min, no final reply): ABORT the cycle (clear relief state, alert the operator via onAlert: "context-relief distill 冇回應 — lane 可能已經塞死,考慮手動 /reset") — never reset without a completed distill.

## Config
`contextRelief: { enabled?: boolean (default true), idleMs?, contextPct?, minGapMs? }` in settings (+ per-platform? NO — global, v1). Per-lane opt-out NOT in v1 (the trigger conditions already protect busy lanes). Parse with the usual fail-safe defaults in config.ts (+tests).

## State
`entry.relief?: { phase: "distill"; seq?: number; startedAt: number }` + `entry.reliefLastAt?: number` on SessionEntry (persisted via the registry like slaRecycles — survives daemon restarts; a restart mid-distill: the distill row replays like any owed row, and the sweep resumes the state machine).

## Safety notes for the builder
- The distill inbound makes the lane OWED → the trigger's own "nothing owed" guard prevents re-entry; the SLA/nudge machinery applies to the distill row like any message (good — a stuck distill gets the nudge, then the timeout aborts).
- Respect #75 (`send-keys` not used here at all — injection only), #69 (meta carries no raw).
- The channel notice must go through the source-aware egress (Telegram lanes too — B1 lesson).
- Reset ≠ recycle: use `resetLane` (fresh id), NOT `recycleSession` (--resume keeps context).

## Tests (TDD, full `bun test` gate)
- context% parser: extracts from real pane footer fixtures; absent → null; weird ("100% context used · /model …") handled.
- trigger gating: each guard individually blocks (owed / relayPending / working / idle too short / % too low / min-gap / suspend-grace / unhealthy).
- cycle: distill injected once (dedup); answered → resetLane called (fresh session id changes); timeout → abort + onAlert, NO reset; minGap stamps.
- restart-resume: relief state persists; replayed distill row doesn't double-inject.
- config parse defaults + off-switch.
Commit(s) to `feat/broker-poc`; do NOT restart the daemon — report done, operator deploys.
