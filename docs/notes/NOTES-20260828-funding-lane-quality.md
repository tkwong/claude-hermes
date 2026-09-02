# Funding lane quality regression — diagnosis (2026-08-28)

**Lane:** `workspace:4055a733d624` = `/Users/benjaminwong/Projects/funding_proposal`
**Host:** Mac mini only. Telegram legacyBot `funding-proposal` (`@BenjaminFundingProposalBot`),
group chat `-5174165308`. Kevin = Telegram user `1768873139`.
**Window examined:** 2026-08-11 → 2026-08-28.
**Status:** diagnosis only. No production behaviour was changed.

---

## 0 · Two premises from the brief were wrong — corrected before anything else

| Premise in the brief | What the check showed |
|---|---|
| Transcripts under `…/projects/-Users-benjaminwong-Projects-funding_proposal/` | That dir holds only a **stale 2-file memory folder (May 6)**. Claude Code slugifies `_` → `-`; the live dir is `…-funding-proposal` (hyphen), 7 transcripts + a 28-file memory dir. Searching the underscore path returns "no transcripts" and is a false negative. |
| `fallbackModel` decoy may have dropped the lane onto a non-Anthropic model | **Disproved.** Every one of the 603 assistant entries across the two August sessions is `claude-opus-5`. Zero `gpt-5.6-sol`, zero `claude-sonnet-5`. |

Also disproved: **autocompact**. Both sessions have `isCompactSummary: 0` — the CLI never
self-compacted. The context resets are all broker-driven context-relief.

**Evidence**
```
$ shasum -a 256 <<< '/Users/benjaminwong/Projects/funding_proposal'  → 4055a733d624 ✓
6427eba2…jsonl  831 lines  2026-08-26T07:04Z → 2026-08-27T07:04Z  models {claude-opus-5: 330}  compact 0
30a96502…jsonl  676 lines  2026-08-20T15:08Z → 2026-08-26T07:03Z  models {claude-opus-5: 273}  compact 0
```

---

## 1 · Machine divergence — real, but **not** the cause (latent risk)

Both machines route this cwd:
- mini → Telegram legacyBot `funding-proposal`
- iMac → Discord channel `1514102800248868944` → `/Users/benjaminwong/Projects/funding_proposal`

But the iMac side is **dormant**:

| | mini | iMac |
|---|---|---|
| memory dir mtime | **2026-08-27 15:04** | **2026-06-09 11:01** |
| memory files | **28** | 3 |
| transcripts | 7 | **0** |

The iMac has not run this lane since 9 June. Kevin's traffic is 100% on mini, so divergence
did **not** cause the regression. It stays on the list as a **latent** hazard: if anyone ever
posts in that Discord channel, the iMac lane wakes with a **two-and-a-half-month-old memory**
and would confidently contradict the mini.

---

## 2 · Symptom「懶咗 — 淨係 capture 返之前講過嘅嘢」→ **ROOT CAUSE FOUND**

The broker's **context-relief distill summary was being posted into Kevin's group chat.**

Relief works like this: at ≥65% context + 3 h idle, the broker injects a "flush everything to
memory" prompt. Because a bare assistant message never closes an inbox row (ghost-answer class),
the lane must answer through the `reply` tool — and **that reply lands in the channel**.

Until the fix, the prompt did not constrain that reply. So Kevin literally received, twice, a
long message whose entire content was a recap of the conversation:

- **2026-08-26 15:03** — `"Memory flush 做完。留低咗： **新開三個 memory 檔** …"` (Cantonese, in a
  group that works in English)
- **2026-08-27 15:04** — `"Memory flushed — 28 files, all indexed… **The state that carries
  forward:** …"`

That is exactly the reported symptom: he asks for work, and what appears in the group is a
summary of things already said, with no deliverable.

**Six relief cycles on this lane, five of them at 100% context:**

| # | fired (HKT) | context | idle | new session |
|---|---|---|---|---|
| 1 | 2026-08-13 02:19 | 100% | 180m | `c7481702` |
| 2 | 2026-08-14 13:32 | 90% | 180m | `3238da2b` |
| 3 | 2026-08-15 21:04 | 100% | 180m | `0c6d85f5` |
| 4 | 2026-08-20 23:05 | 100% | 180m | `30a96502` |
| 5 | **2026-08-26 15:02** | 100% | 180m | `6427eba2` |
| 6 | **2026-08-27 15:02** | 100% | 231m | `eee35f5f` |

First cycle 2026-08-13 — context-relief itself shipped ~2026-08-05. That matches Kevin's
"之前好少咁易錯 / 最近先咁": **the behaviour he is describing did not exist before mid-August.**
Second-heaviest lane in the fleet for relief (nextads 11, funding 6).

### Already fixed on disk, and already deployed
`distillFrame()` (`src/broker/sessions.ts:1120`) now pins the reply to one neutral line —
`` `[context relief] flushed N notes to memory` `` — and says so in English.

- mini's `src/broker/sessions.ts:1123` **contains the fix** ✓
- mini daemon **pid 91033, booted 2026-08-28 04:42:50 HKT** — i.e. **after** the fix ✓

**⇒ Both incidents Kevin saw (08-26, 08-27) predate the restart. No further action needed for
the leak itself.** The residual issue is §3.

---

## 3 · Symptom「有時會錯」→ **ROOT CAUSE FOUND: memory poisoning, amplified by relief**

A reset lane starts with **literally nothing**. Verified at the 08-26 boundary — the first entry
of `6427eba2` is Kevin's next Telegram message, full stop. There is **no boot prompt** and no
carry-over frame (`grep -rn bootPrompt src/` → nothing; only three orphan `*.boot-prompt.test.ts`
files from 08-24 with no implementation behind them).

So after every reset the lane reconstructs the entire project **from its own memory files** — its
first six tool calls on 08-26 are all `Read …/memory/*.md`. Whatever is in memory *is* the truth.

And memory has been carrying the lane's **own unmarked inferences**. Three self-documented
incidents, all inside the complaint window:

1. **2026-08-12 → 08-20 (8 days wrong).** The lane inferred "~12 months to the EdUHK internal
   deadline" and wrote it to memory in the same voice as user-confirmed facts. Real deadline:
   **21 August**. For over a week both standing recommendations ("run a 40-student pilot first",
   "get a log-analysis paper submitted first") were **impossible from the day they were first
   said**. — `memory/feedback_never_record_my_own_estimate_as_fact.md`
2. **2026-08-13 → 08-27 (2 weeks wrong).** An over-reading — *"RFS requires an artefact"* — was
   filed as fact in `reference_rfs_awardee_landscape.md` and **steered the project for two weeks**
   before the lane caught it itself.
3. **2026-08-26.** Recommended a no-build design that is **verbatim RQ4 of Kevin's own funded
   GRF 18608824**, with Bray as Co-I on it. Kevin caught it: *"are you writing something like what
   I already wrote in my GRF18608824?"* The PDF had been on disk since 3 August; the lane
   recommended from its **memory summary** instead of reading the source.
   — `memory/feedback_diff_against_funded_grants.md`

The 08-27 flush also caught memory actively lying about live state: *"the project memory still
ended with 'Kevin's live decision: EDU-Mix / SAVI'… superseded hours ago. A fresh session reading
it would have resumed on a direction abandoned hours earlier."*

**The mechanism, in one line:** relief resets the lane roughly daily → the lane rebuilds 100% from
memory → memory does not distinguish *"Kevin confirmed X"* from *"I inferred X"* → an inference
becomes ground truth and survives every reset until a human contradicts it.

**Not general laziness.** When the lane *has* context it works well: 2026-08-27 10:01, Kevin asks
"are we still building a platform or not? Can you send me an abstract first?" → the lane pulled H1/H2
out of the existing RPS, built a measured one-page abstract, and answered all three questions
concretely. The failure is concentrated at the reset boundary and in memory-derived assertions.

---

## 4 · Secondary finding (already fixed, recorded for completeness)

`[broker] out-log failed for workspace:4055a733d624: ReferenceError: sentAt is not defined` —
11 occurrences, **all on 2026-08-26**, 10 of them on this lane. Outbound messages were silently
dropped from `message_log`, which is what `recall_memory` searches — so for that evening the lane
could not recall its own answers. `sentAt` no longer appears in `src/broker/ipc.ts` on either
machine ⇒ fixed. Also seen once: `sweep: lane … answered-but-no-egress (owed 368s); nudged`.

---

## 5 · Recommendations — Benjamin's call

**Nothing below is implemented.**

| # | Change | Why | Risk | Rec |
|---|---|---|---|---|
| **R1** | **Provenance markers in memory.** Extend the funding lane's memory convention so every factual line is tagged `[confirmed: Kevin 2026-08-20]` / `[inferred]` / `[open question]`, and teach the read path to treat `[inferred]` as a hypothesis. | Directly kills the mechanism behind all three wrong-fact incidents. The lane already wrote this rule for itself in `feedback_never_record_my_own_estimate_as_fact.md` — it just has no enforcement. | Low. Per-cwd memory convention, no broker code. | **Do it** — highest value per unit of risk |
| **R2** | **Carry-over frame on relief reset.** Have the distill also write a dated `CURRENT STATE` block that the fresh session is pointed at first (the 08-27 flush invented this by hand — make it the contract). | A blank lane reconstructing from 28 unordered files is where stale facts get promoted. | Low–medium: prompt-only if scoped to `distillFrame`. | **Do it** |
| **R3** | **Raise `contextRelief.contextPct` / add a per-lane override for this cwd.** It fires at 65%; this lane hits 100% and resets ~daily. | Fewer resets = fewer blank-slate reconstructions. | Medium — trades against the reason relief exists. Needs a number, not a hunch. | Discuss |
| **R4** | **Close the iMac divergence.** Either remove `1514102800248868944` from the iMac's `channelDirectories`, or accept it and sync the memory dir. | A dormant lane with June memory will contradict the mini the first time anyone posts there. | Low. One settings edit. | **Do it** — pick which |
| **R5** | **Memory hygiene pass.** 28 files, MEMORY.md ~6.8 KB, at least one entry known stale within hours of being written. | Reconstruction cost and error surface both scale with the pile. | Low, but manual. | Optional |

**Needs Benjamin specifically:** R3 (the threshold number is a product judgement — it trades
answer quality against context cost across the whole fleet) and R4 (which way to close it).
R1/R2 are contained enough that they only need a go-ahead.

**Not yet verified:** whether the 08-28 04:42 restart has actually produced a clean relief cycle
— **no relief has fired on this lane since the restart**, so the fix is deployed but not yet
observed in the wild. Next cycle is the confirmation.
