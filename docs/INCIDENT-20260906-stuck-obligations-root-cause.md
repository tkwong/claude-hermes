# 2026-09-06 — why obligations got stuck (root cause, independent investigation)

**Scope.** The companion doc
`docs/INCIDENT-20260906-imac-cold-lane-sla-loop.md` explains the *amplifier*: the
reply-SLA watchdog scored a lane with no transcript as `Infinity` silence, turning one
stuck row into an unbounded recycle loop (PR #99). That is real and it is fixed. It
does not explain why a stuck row existed in the first place. This doc answers that,
and is deliberately independent — it does not modify the other one.

**Verdict: CONFIRMED.** The origin is PR #95 (`f05e1e0`), but *not* through its
completion-scope change, which was the hypothesis I was asked to test. It is through a
one-line wire-format regression in the same commit. Established by a within-machine
before/after control, not by reading code.

**Status at time of writing (2026-09-06 09:54 HKT): the iMac is still failing, live.**

---

## 1 · The defect

`src/shim/channel-shim.ts:1198`, introduced by `f05e1e0`:

```ts
if (seq !== undefined) meta.inbound_seq = seq;   // seq is a number
```

`git log -S` confirms sole provenance:

```
$ /usr/bin/git log --oneline -S'meta.inbound_seq' -- src/shim/channel-shim.ts
f05e1e0 fix: acknowledge only exact final reply obligations
```

Claude Code validates the `meta` map of a `notifications/claude/channel` as
string-valued and rejects the whole notification when it is not:

```
ProtocolError: Invalid params for notification notifications/claude/channel:
meta.inbound_seq: Invalid input: expected string, received number
```

The error is emitted by **Claude Code (the MCP client)**, not by the broker, so it
appears in `~/Library/Caches/claude-cli-nodejs/*/mcp-logs-plugin-discord-discord/*.jsonl`
and **not** in `runtime/.claude/hermes/logs/daemon.log`. Grepping only the daemon log
returns zero hits and would wrongly exonerate the commit.

## 2 · Why that produces a permanently stuck row

The broker marks a row `delivered` when the **shim emits**, not when the **model
receives**. So:

1. broker writes `delivered`, starts the reply clock;
2. the client rejects the notification — the lane never sees the message;
3. no reply is ever possible, so the row never reaches `answered`;
4. the reply-SLA watchdog breaches and recycles the lane;
5. the replacement lane loads the same shim and hits the same rejection.

It is **deterministic**, so recycling can never exit it. PR #99 does not close this:
with the `Infinity` bug fixed, a schema-rejected inbound still burns its 5 recycles,
still ends breaker-OPEN, and the row is still never answered. It converts an infinite
loop into a bounded loop that ends in a mute channel.

## 3 · Empirical evidence

### 3.1 Within-machine before/after control (the decisive one)

The Air's deployed shim was hand-patched at **08:10:05 HKT**. Nothing else about the
machine changed — same client build, same daemon, same repo sha.

| | value |
|---|---|
| ProtocolError files on the Air | 16 |
| first | 2026-09-06 04:50:06 HKT |
| **last** | **2026-09-06 07:57:09 HKT** |
| deployed shim patched | 2026-09-06 08:10:05 HKT |
| after the patch | **zero** |

One variable changed; the errors stopped. That is the causal claim, tested.

### 3.2 The iMac, still failing while this was written

| | value |
|---|---|
| ProtocolErrors | 72 → **75** during this investigation |
| newest | 2026-09-06 **09:52:40** HKT, cwd `husky` (the SG-compliance thread) |
| lane respawns | 09:50:10, 09:51:10, 09:52:40 — one per minute, new session id each |
| deployed shim | still `meta.inbound_seq = seq` |

The newest error file timestamp matches a lane spawn timestamp exactly: every respawn
immediately re-hits the same rejection.

The iMac runs `2d187e2` — its own copy of the PR #99 fix. **So PR #99 is deployed
there and the loop continues anyway**, which independently refutes the idea that the
`Infinity` bug was the origin rather than the amplifier.

### 3.3 Correction to my own earlier reasoning

I initially reasoned that mini ran the same sha with zero stuck rows, so PR #95 could
not be at fault. That inference was invalid twice over. Mini's deployed shim had
*already been patched* (08:34:46), and mini also runs an older client (2.1.165) that
may not enforce the constraint. It is not a control in either direction. USER.md:
*a diagnostic with no known-good control proves nothing.* §3.1 is the control that
actually holds.

## 4 · Why the iMac never got the fix — the second, worse finding

The hotfix **was never committed anywhere**. It exists only as an uncommitted
working-tree edit on two machines:

| machine | HEAD | repo working tree | deployed plugin copy | errors |
|---|---|---|---|---|
| Air | `5dc00ff` | `String(seq)` — **uncommitted** | patched 08:10:05 | 16, stopped 07:57 |
| mini | `f9c3e87` | `String(seq)` — **uncommitted** | patched 08:34:46 | 0 |
| iMac | `2d187e2` | `seq` — clean checkout | **broken**, 09:04:07 | 75, ongoing |

`/usr/bin/git show HEAD:src/shim/channel-shim.ts` on both the Air and mini still
returns the buggy line. There is nothing to pull. The one machine that was actually
broken could not receive the fix, because the fix was not in git.

It is worse than a missed machine, because of how the shim is deployed:

- lanes run `claude --channels plugin:discord@claude-plugins-official`; the plugin's
  `server.ts` **is** the hermes shim, installed by masquerade;
- `installChannelShim()` (`src/broker/sessions.ts:757`) does
  `copyFileSync(repoShim, pluginServerTs)` and is called at broker bring-up
  (`src/commands/start.ts:1014`) — "so the masqueraded shim tracks the repo copy";
- the iMac's deployed copy has mtime **09:04:07**, which is exactly its daemon start
  time. Its own boot re-installed the broken shim from its clean checkout.

Two consequences:

1. **the iMac re-breaks itself on every daemon boot**, and will keep doing so until
   its *repo* file is fixed;
2. the Air and mini are only "fixed" for as long as their uncommitted edits survive —
   `git checkout` / `git stash` / a clean clone silently regresses them at the next
   boot.

Also worth stating plainly: the shim is read **per lane spawn**, not at daemon boot.
So correcting the deployed copy takes effect on the next recycle — **no daemon restart
is required** to stop the bleeding. The 04:35 restart window is not on the critical
path here.

## 5 · Timeline

| time (HKT) | event |
|---|---|
| 09-05 16:05 | `ddeb4a3` merges PR #95, carrying `f05e1e0` and the defect |
| 09-06 04:40:01 | iMac fast-forwards to `f9c3e87` |
| 09-06 04:41:27 | Air reaches the same sha; daemon up 04:45:36 |
| 09-06 04:50:06 | **first ProtocolError on the Air** |
| 09-06 07:23:26 | iMac row `seq 1731` (`[Scheduled task #19] [lane-audit]`) marked delivered |
| 09-06 07:23:32 | ProtocolError in the matching `lane-audit` cwd — six seconds later |
| 09-06 07:23→ | that row can never be answered; SLA breach → recycle → repeat (65×) |
| 09-06 07:57:09 | last ProtocolError on the Air |
| 09-06 08:10:05 | Air's deployed shim hand-patched — Air recovers |
| 09-06 08:34:46 | mini's deployed shim hand-patched |
| 09-06 09:04:07 | **iMac daemon boots and re-installs the broken shim from its own checkout** |
| 09-06 09:52:40 | iMac still erroring; lanes recycling once a minute |

## 6 · What the tests missed

`f05e1e0` shipped with tests, and they pass. They cover the **reply** direction —
`completed_seqs` scope, `markCompleted`, `validateCompletionScope`. Nothing asserted
the **inbound** direction still validates against the client's schema. TypeScript
could not catch it either: `meta` is `Record<string, unknown>`, so a number is a
legal value at the type level and illegal only on the wire.

### 6.1 The test that encoded the bug

Worse than an absent test. `src/shim/channel-shim.silent.test.ts` *does* read
`meta.inbound_seq` off the emitted notification — and asserted it was a **number**:

```ts
const inboundSeqs: number[] = [];                                    // :41
inboundSeqs.push((msg.params as { meta: { inbound_seq: number } }).meta.inbound_seq);  // :117
expect(inboundSeqs).toEqual(expect.arrayContaining(rows));           // :238  rows: number[]
```

So the wire type the client rejects was pinned in place by a green test. Applying
`String(seq)` turns that suite red (`#94 explicit out-of-order batch…`), which is
exactly what happened during this investigation and was at first misread as unrelated
WIP from a concurrent session in the shared checkout. A negative control settled it:

| tree | `channel-shim.silent.test.ts` |
|---|---|
| `f9c3e87` clean | 5 pass, 0 fail |
| + `String(seq)` only | 4 pass, **1 fail** |
| reverted again | 5 pass, 0 fail |

One variable, reversible, both directions. The red belongs to the hotfix, not to
anyone's WIP. The three lines above are updated to the string wire contract as part of
this fix — the harness was wrong, not the fix.

**Process note.** The task framing handed to this investigation asserted the red
`verify` was someone else's WIP and off-limits. That premise was empirically false and
is corrected here rather than worked around: had it been accepted, the fix would have
been shipped with a knowingly-red suite blamed on a third party.

### 6.2 The failing test, with a negative control

Added by this investigation: `src/broker/channel-meta-contract.test.ts`. It asserts
every value entering the channel-notification `meta` is a string — one predicate
covering all present and future `meta` fields, rather than one assertion per field.
Run against the **deployed** source it goes red and names the defect:

```
$ /usr/bin/git show HEAD:src/shim/channel-shim.ts > /tmp/headshim/src/shim/channel-shim.ts
$ cd /tmp/headshim && bun test src/broker/channel-meta-contract.test.ts
- Expected  - []
+ Received  + [ "meta.inbound_seq = seq" ]
(fail) every meta assignment in the shim's inbound path stringifies
 2 pass, 1 fail
```

Against a tree carrying `String(seq)` it is green (`3 pass`). The negative control is
the point: the file's other two tests exercise the validator itself — it **accepts** a
fully-stringified meta and **rejects** the exact `{chat_id: string, inbound_seq: 1731}`
payload that stalled the row, reproducing the wire error verbatim. Both stay green in
both runs, so the red above is the source scan discriminating, not a checker that
fails everything.

The scan also guards itself: `expect(assignments.length).toBeGreaterThan(0)` fails if a
refactor renames the `meta.` assignment shape out from under the regex, so the test can
never pass by matching nothing.

Suite state on the fix branch: `bun test src` → **2016 pass, 0 fail**;
`bun test src/broker/` → 398 pass; `bunx tsc --noEmit` clean.

## 7 · Recommended fix

Ordered by urgency. **Fix 1 is APPLIED and verified** (Benjamin authorised it at
10:04 HKT); see §9. **Fixes 2 and 3 are in a PR** (authorised 10:20 HKT) — branch
`fix/channel-meta-inbound-seq-string`, opened against `feat/broker-poc` rather than
pushed to it, because the Air's local HEAD is the still-open PR #99 and pushing that
branch would side-door it in. Fixes 4–5 are not applied: `sessions.ts` / `ipc.ts` /
`inbox.ts` are reliability-core and this is a report, not a merge.

**Fix 1 — stop the bleeding on the iMac (no daemon restart). ✅ DONE 10:05:16 HKT.**
Patched both its repo file and its deployed copy; the next recycle (≈60s) picked it
up, and the repo edit stops the next boot from re-installing the broken one.

```bash
ssh imac 'cd ~/Projects/claude-hermes &&
 sed -i "" "s/meta.inbound_seq = seq;/meta.inbound_seq = String(seq);/" src/shim/channel-shim.ts &&
 sed -i "" "s/meta.inbound_seq = seq;/meta.inbound_seq = String(seq);/" \
   ~/.claude/plugins/cache/claude-plugins-official/discord/0.0.4/server.ts'
```

**Fix 2 — get the fix into git. ✅ IN PR.** The change was uncommitted on all three
machines, which is why the iMac could not receive it and why any of them can silently
regress on one `git checkout`. Commit `String(seq)` and propagate. The consumer of the field is the model
reading the rendered frame — text either way — and the shim's reply path resolves the
seq from `unansweredSeqsByChat`, never from `meta`, so the change is confined to the
wire type. `completed_seqs` stays an integer array in the tool schema.

**Fix 3 — keep the class of bug out. ✅ IN PR.** Lands
`src/broker/channel-meta-contract.test.ts` (§6.2) so the next `meta.<field> = <value>`
cannot ship unstringified — together with the correction to
`channel-shim.silent.test.ts` (§6.1), which had pinned the broken wire type green.

**Fix 4 — stop counting "sent" as "received".** The row goes `delivered` on emit. A
client-side rejection is invisible to the broker, to the heartbeat, and to the recycle
logic, so a row can age into an SLA breach while the transport is cleanly reporting an
error nobody reads. Separate *sent* from *acknowledged*, and surface the client's
notification errors into the daemon log.

**Fix 5 — do not recycle deterministic protocol errors.** A schema rejection is not
transient; recycling can only reproduce it. Classify it like the existing `overload`
kind: hold the lane, alert, and name the offending sha, instead of burning five
recycles into a mute channel.

## 8 · Confidence and limits

Confirmed: the defect and its provenance; that it rejects the notification; that the
Air recovered on patching it and nothing else (§3.1); that the iMac is still failing
now with the unpatched copy; that the fix is in no commit; that boot re-installs from
the repo.

**未驗證:** the exact client version at which the constraint began to be enforced —
mini (2.1.165) has both an older client *and* a patched shim, so it cannot separate
them. This does not affect the conclusion, which rests on the Air's before/after.

Separate finding, **not causal**: ~55 `delivered` rows dating to 2026-06-12…06-22,
08-13 and 08-19 exist on both the Air and the iMac. All are far past
`REPLAY_MAX_DELIVERED_AGE_MS` (48h, `src/broker/inbox.ts:463`), so they never replay
and were never fuel for this incident. Worth its own cleanup.

---

## 9 · Fix 1 applied — live verification

Applied on the iMac at **2026-09-06 10:05:16 HKT**, with a `.bak-20260906` of each
file. Both paths patched to `String(seq)`; `cmp` then reports the repo file and the
plugin copy byte-identical, so the next daemon boot's `installChannelShim()` is a
no-op rather than a regression. No daemon was restarted.

**Same-cwd before/after control.** Two lane spawns in `Projects/husky`, 4.5 minutes
apart, nothing changed between them but the shim:

| lane spawn | `inbound_seq` errors | outcome |
|---|---|---|
| 10:02:10 (pre-patch) | 1 | notification rejected, no reply |
| 10:06:40 (post-patch) | **0** | `notifications/claude/channel:` delivered, then `Calling MCP tool: reply` at 10:06:59 |

The post-patch log shows the inbound text actually reaching the model and the lane
calling `reply` 19 seconds after spawn — closing `seq 1733`, Benjamin's 09:39 message,
which had been stuck for 27 minutes across roughly a dozen recycles.

Rows `1734` / `1735` belong to two other lanes whose last spawn predated the patch;
they still held the old shim in memory and healed on their own next SLA recycle. No
manual intervention was needed for them: the recycle loop that had been the symptom
became the delivery mechanism for the fix.

**Still outstanding: Fix 2.** The one-liner is committed nowhere. On the Air it sits in
a working tree that a *different* session is concurrently editing (`channel-shim.ts`,
`inbox.ts`), so it cannot be committed from here without carrying their WIP. It needs
to be committed deliberately, from a clean tree, and propagated — until then all three
machines are one `git checkout` away from regressing.
