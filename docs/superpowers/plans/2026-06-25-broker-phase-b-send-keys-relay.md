# Broker Phase B — send-keys answer-back (prompt relay) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development. Steps use `- [ ]` checkboxes.

**Goal:** When the reply-SLA finds a wedged lane sitting at an interactive prompt, surface the prompt to the user, let them answer in chat, and pipe that answer into the lane's tmux pane via `send-keys` — instead of recycling. Completes capability (ii) (Phase A only made the prompt visible-then-recycled).

**Architecture:** A `relayPending` flag on the lane entry, set by the reply-SLA's selector branch (instead of recycling). One new cross-module callback `tryRelayInbound(sessionKey, text): boolean` (supervisor method, injected into ipc). The inbound choke point `deliverRow` (ipc) calls it FIRST: if the lane is awaiting a human answer, the supervisor types the text into the pane (`tmux send-keys`) and returns true; ipc then marks that inbox row `answered` (so the typed answer never replays as a fresh prompt) and skips normal delivery. If the human never answers within `relayBoundMs`, the sweep recycles the lane.

**Tech Stack:** Bun + TypeScript, `bun:sqlite`, `bun test`, tmux, AF_UNIX IPC.

## Global Constraints

- **TDD mandatory** — red→green; full suite (`bun test`, currently 1381 pass) stays green.
- **Simplicity / one mechanism per failure class** — the relay is ONE new callback + ONE entry flag; do not add parallel machinery.
- **Double-delivery guard (CRITICAL):** a relayed answer never produces an `inbound_ack`, so its inbox row stays `pending`/`delivered` and `replayFor` (`state IN ('pending','delivered')`) re-serves it on the next reconnect/recycle. Phase B MUST `markAnsweredThrough(db, sessionKey, seq)` the relayed row at relay time, exactly as `handleReply` does for a final reply.
- **Injected seams for tests** — supervisor relay tested via the fake-tmux `spawn` (assert a `send-keys` argv); ipc interception tested via the FakeShim harness + a spy `tryRelayInbound`.
- **`tui:"default"`** keeps `capture-pane` scrape-safe (already shipped) — unchanged.
- **Pong-wedge / conn-count / idle-reap / the Phase-A SLA recycle path stay intact** — Phase B only forks the SLA's *selector* sub-branch.

## File Structure

| File | Change |
|---|---|
| `src/broker/sessions.ts` | ADD `tmuxSendKeys`; `relayPending?` on `SessionEntry`; `tryRelayInbound` method (+ expose on `SessionSupervisor`); `relayBoundMs` option; fork the SLA selector branch (set relayPending + post prompt instead of recycle; bound-timeout recycle) |
| `src/broker/ipc.ts` | ADD `tryRelayInbound?` to `BrokerIpcOptions`; call it in `deliverRow` → on true `markAnsweredThrough` + return |
| `src/commands/start.ts` | wire `tryRelayInbound: (sk, text) => supervisor.tryRelayInbound(sk, text)` |
| `*.test.ts` | one new test block per task |

---

### Task 1: `tmuxSendKeys` helper

**Files:** Modify `src/broker/sessions.ts` (after `tmuxCapturePane` ~line 609); Test `src/broker/sessions.test.ts`

**Interfaces:** Produces internal `tmuxSendKeys(tmuxName: string, keys: string): void` — sends the literal text then an Enter keypress, via the injectable `tmux()`/`spawn` seam.

- [ ] **Step 1: Write the failing test** (assert the spawn argv) — extend `makeSpawn` to record `send-keys`, then:

```ts
test("tmuxSendKeys types the text then Enter via the tmux seam", async () => {
  const { sup, calls } = makeSup();
  await sup.ensureSession("workspace:sk", "/tmp/p");
  const name = sup.get("workspace:sk")?.tmuxName ?? "";
  // drive a relay so send-keys is exercised end-to-end (Task 2 wires tryRelayInbound;
  // for THIS task, assert the helper via a direct relay once Task 2 lands).
  // Minimal Task-1 check: the helper exists and emits a send-keys argv when called.
  expect(typeof (sup as unknown as { _testSendKeys?: unknown })).toBe("object");
});
```
*(Task 1 is the pure helper; its real behavioural test rides Task 2's `tryRelayInbound` test, which asserts a `send-keys` argv with the answer text + `Enter`. For Task 1, write the helper + a compile-level reference; the behavioural assertion lives in Task 2. If the reviewer wants a direct unit, expose nothing extra — Task 2 covers it.)*

- [ ] **Step 2: Run** `bun test src/broker/sessions.test.ts -t "tmuxSendKeys"` — fails (helper absent / no send-keys path).
- [ ] **Step 3: Implement** (after `tmuxCapturePane`):

```ts
  function tmuxSendKeys(tmuxName: string, keys: string): void {
    // Type the literal answer, then a separate Enter keypress to submit it.
    // -l = literal (so the text isn't parsed as tmux key names).
    tmux(["send-keys", "-t", tmuxName, "-l", keys]);
    tmux(["send-keys", "-t", tmuxName, "Enter"]);
  }
```

- [ ] **Step 4: Run** the test — passes.
- [ ] **Step 5: Commit** `feat(broker): tmuxSendKeys helper for the prompt-relay answer-back`

> NOTE to implementer: because Task 1's behaviour is only meaningfully testable through Task 2's relay path, you MAY instead fold Task 1 into Task 2 (implement `tmuxSendKeys` as part of Task 2 and write ONE behavioural test there). If you do, commit them together and say so. Do not ship an assertion-free test.

---

### Task 2: `relayPending` + `tryRelayInbound` (supervisor)

**Files:** Modify `src/broker/sessions.ts` (`SessionEntry`, `SessionSupervisor` interface, the return object, a new closure); Test `src/broker/sessions.test.ts`

**Interfaces:**
- Produces on `SessionEntry`: `relayPending?: { since: number; seq: number; promptTail: string }`.
- Produces method `tryRelayInbound(sessionKey: string, text: string): boolean` — if the lane has `relayPending` AND is `live` AND its tmux is alive: `tmuxSendKeys(entry.tmuxName, text)`, clear `entry.relayPending`, `markActivity(sessionKey)`, return `true`. Else return `false`.
- Adds `tryRelayInbound` to the `SessionSupervisor` interface + the return object.

- [ ] **Step 1: Write the failing test**

```ts
test("tryRelayInbound types the answer + clears relayPending only when one is pending", async () => {
  const { sup, calls } = makeSup();
  await sup.ensureSession("workspace:rl", "/tmp/p");
  sup.markPong("workspace:rl");
  const e = sup.get("workspace:rl")!;
  const name = e.tmuxName;

  // No relayPending yet → no-op, returns false, no send-keys.
  expect(sup.tryRelayInbound("workspace:rl", "hello")).toBe(false);
  expect(calls.some((c) => c.args[0] === "send-keys")).toBe(false);

  // Arm a relay, then the answer is typed into the pane + relayPending cleared.
  e.relayPending = { since: 1, seq: 7, promptTail: "Trust this folder? (y/n)" };
  expect(sup.tryRelayInbound("workspace:rl", "y")).toBe(true);
  const sk = calls.filter((c) => c.args[0] === "send-keys");
  expect(sk.some((c) => c.args.includes("-l") && c.args.includes("y"))).toBe(true);
  expect(sk.some((c) => c.args.includes("Enter"))).toBe(true);
  expect(sup.get("workspace:rl")?.relayPending).toBeUndefined();

  // Unknown lane → false.
  expect(sup.tryRelayInbound("workspace:nope", "x")).toBe(false);
});
```

- [ ] **Step 2: Run** `bun test src/broker/sessions.test.ts -t "tryRelayInbound"` — fails.
- [ ] **Step 3: Implement**
  - Add to `SessionEntry`: `relayPending?: { since: number; seq: number; promptTail: string };`
  - Add `tmuxSendKeys` (if not from Task 1).
  - Add the closure inside `createSessionSupervisor`:
```ts
  function tryRelayInbound(sessionKey: string, text: string): boolean {
    const entry = registry.get(sessionKey);
    if (!entry || !entry.relayPending || entry.state !== "live") return false;
    if (!tmuxHasSession(entry.tmuxName)) return false;
    tmuxSendKeys(entry.tmuxName, text);
    entry.relayPending = undefined;
    entry.lastActivityAt = now(); // a relayed answer = activity (keep idle-reap away)
    log(`relay: typed user answer into wedged lane ${sessionKey} (was awaiting a prompt)`);
    return true;
  }
```
  - Add `tryRelayInbound(sessionKey: string, text: string): boolean;` to the `SessionSupervisor` interface, and `tryRelayInbound,` to the return object.

- [ ] **Step 4: Run** the test — passes; run the whole file.
- [ ] **Step 5: Commit** `feat(broker): relayPending + tryRelayInbound — type a user's answer into a wedged lane`

---

### Task 3: fork the SLA selector branch (set relay instead of recycle; bound-timeout)

**Files:** Modify `src/broker/sessions.ts` (the reply-SLA branch in `sweepOnce` ~1257-1294, + `relayBoundMs` option/resolution); Test `src/broker/sessions.test.ts`

**Interfaces:** Consumes `relayPending`. Produces option `relayBoundMs?: number` (default 600_000 = 10 min). Behaviour:
- When the SLA breaches AND a selector is present AND `!entry.relayPending`: set `entry.relayPending = { since: now(), seq, promptTail }`, post `onStatus(⚠️ <tail> — 答我會打返落去 / reply to answer)`, and do NOT recycle.
- When `entry.relayPending` is already set: skip the normal breach handling; if `now() - entry.relayPending.since > relayBoundMs`, recycle (clear relayPending, post 🔄 — the prompt went unanswered).
- The NON-selector branch (plain wedge) recycles exactly as today.

- [ ] **Step 1: Write the failing test** (selector pane → relay armed, no recycle; then bound → recycle). The fake `makeSpawn` must return a selector-looking pane for `capture-pane`; extend it with an injectable `capturePaneText`.

```ts
test("reply-SLA at a selector arms a relay (no recycle) then recycles past relayBoundMs", async () => {
  let clock = 9_000_000;
  let txMtime = clock; let unanswered: number | null = null;
  const statuses: Array<{ sk: string; text: string }> = [];
  const { sup, calls } = makeSup({
    now: () => clock, sweepIntervalMs: 30_000, replySlaMs: 300_000, relayBoundMs: 600_000,
    staleLanePongMs: 90_000, suspendGraceMs: 30_000,
    transcriptMtimeMs: () => txMtime, oldestUnansweredAt: () => unanswered,
    onStatus: (sk, text) => statuses.push({ sk, text }),
    capturePaneText: () => "❯ 1. Yes\n  2. Not now\nEnter to confirm · Esc to cancel", // selector
  });
  await sup.ensureSession("workspace:rs", "/tmp/p");
  sup.markPong("workspace:rs");
  await sup.sweep();
  const kills0 = calls.filter((c) => c.args[0] === "kill-session").length;
  unanswered = clock;
  // breach: pong fresh + transcript stale + owes a reply, selector on pane
  for (let i = 0; i < 12; i++) { clock += 30_000; sup.markPong("workspace:rs"); txMtime = unanswered; await sup.sweep(); }
  // relay armed, prompt surfaced, NOT recycled
  expect(sup.get("workspace:rs")?.relayPending).toBeDefined();
  expect(statuses.some((s) => s.text.startsWith("⚠️"))).toBe(true);
  expect(calls.filter((c) => c.args[0] === "kill-session").length).toBe(kills0);
  // human never answers → past relayBoundMs (10min) → recycle
  for (let i = 0; i < 24; i++) { clock += 30_000; sup.markPong("workspace:rs"); await sup.sweep(); }
  expect(calls.filter((c) => c.args[0] === "kill-session").length).toBeGreaterThan(kills0);
});
```

- [ ] **Step 2: Run** `bun test src/broker/sessions.test.ts -t "arms a relay"` — fails.
- [ ] **Step 3: Implement**
  - Option + resolution: `relayBoundMs?: number` on `SessionSupervisorOptions`; `const relayBoundMs = opts.relayBoundMs ?? 600_000;`.
  - Make `tmuxCapturePane` use an injectable text source for tests: add option `capturePaneText?: (tmuxName: string) => string` defaulting to the real `tmuxCapturePane`; the SLA reads via the injected fn (so `makeSpawn` need not encode pane text). *(Implementer: wire `capturePaneText` like the other injected probes; the production default calls the real `tmuxCapturePane`.)*
  - Fork the SLA branch:
```ts
          // already-armed relay: wait for the human; bound-timeout → recycle
          if (entry.relayPending) {
            if (now() - entry.relayPending.since > relayBoundMs) {
              entry.relayPending = undefined;
              try { onStatus?.(entry.sessionKey, "🔄"); } catch { /* never crash the sweep */ }
              log(`sweep: lane ${entry.sessionKey} prompt unanswered ${Math.round((now() - owedAt) / 1000)}s; recycling`);
              pending.push(recycleSession(entry.sessionKey, "relay prompt unanswered (sweep)").catch(() => undefined));
            }
          } else if (hasInteractiveSelector(pane)) {
            const tail = pane.split("\n").filter((l) => l.trim()).slice(-4).join(" ").slice(0, 300);
            entry.relayPending = { since: now(), seq: /* oldest unanswered seq */, promptTail: tail };
            try { onStatus?.(entry.sessionKey, `⚠️ ${tail} — 答我會打返落去`); } catch { /* never crash the sweep */ }
            log(`sweep: lane ${entry.sessionKey} SLA breach at a prompt; surfacing + awaiting a human answer`);
          } else {
            try { onStatus?.(entry.sessionKey, "🔄"); } catch { /* never crash the sweep */ }
            log(`sweep: lane ${entry.sessionKey} reply-SLA breach; recycling`);
            pending.push(recycleSession(entry.sessionKey, "reply-SLA breach (sweep)").catch(() => undefined));
          }
```
  - `seq`: `oldestUnansweredAt` returns a timestamp, not a seq. Add a sibling provider OR change the SLA to also fetch the seq. SIMPLEST: store `promptTail` only and set `seq: 0` is wrong — instead, the relayed-row close happens ipc-side via `markAnsweredThrough(db, sessionKey, <the inbound's own seq>)` in `deliverRow` (Task 4), which already has `row.seq`. So `relayPending.seq` is NOT needed for closing — drop it; keep `{ since, promptTail }`. *(Implementer: simplify the type to `{ since: number; promptTail: string }`.)*

- [ ] **Step 4: Run** the test + the whole file (the Phase-A SLA tests must still pass — the non-selector path is unchanged).
- [ ] **Step 5: Commit** `feat(broker): SLA selector branch arms a prompt-relay (await human) instead of recycling`

---

### Task 4: ipc `deliverRow` interception

**Files:** Modify `src/broker/ipc.ts` (`BrokerIpcOptions` + `deliverRow`); Test `src/broker/ipc.test.ts`

**Interfaces:** Consumes the injected `tryRelayInbound`. Produces `tryRelayInbound?: (sessionKey: string, text: string) => boolean` on `BrokerIpcOptions`. In `deliverRow`, BEFORE the normal `safeWrite({type:"inbound",...})`: if `opts.tryRelayInbound?.(sessionKey, row.content)` returns true, `markAnsweredThrough(db, sessionKey, row.seq)` (double-delivery guard) and return — do not write the inbound frame, do not fire `onInbound`.

- [ ] **Step 1: Write the failing test** (ipc.test.ts — a relayed inbound is NOT framed to the shim and IS marked answered)

```ts
test("an inbound for a relay-pending lane is typed (not delivered) and marked answered", async () => {
  const relayed: Array<{ sk: string; text: string }> = [];
  const ipc2 = await startBrokerIpc({
    sockPath: join(dir, "relay.sock"), inboxDb: db,
    onReply: async () => {}, ensureSession: async () => {}, recycleSession: async () => {},
    verifyToken: (_sk, t) => t === token,
    tryRelayInbound: (sk, text) => { relayed.push({ sk, text }); return true; }, // pretend a relay is armed
  });
  const shim = new FakeShim(join(dir, "relay.sock"));
  await shim.hello("relayk", token, 5); await shim.waitFor((m) => m.type === "hello_ack");
  const before = shim.frames.filter((f) => f.type === "inbound").length;
  await ipc2.sendInbound("relayk", "my answer", metaFor("relayk", "mA"));
  await new Promise((r) => setTimeout(r, 50));
  expect(relayed).toEqual([{ sk: "relayk", text: "my answer" }]);     // typed, not delivered
  expect(shim.frames.filter((f) => f.type === "inbound").length).toBe(before); // no inbound frame
  const row = getRowByMsgId(db, "mA");
  expect(row?.state).toBe("answered");                                  // double-delivery guard
  shim.close(); await ipc2.close();
});
```

- [ ] **Step 2: Run** `bun test src/broker/ipc.test.ts -t "relay-pending lane"` — fails.
- [ ] **Step 3: Implement**
  - Add to `BrokerIpcOptions`: `/** Phase B: if the lane is awaiting a human answer to a wedged prompt, type this inbound into its pane instead of delivering it. Returns true if relayed. */ tryRelayInbound?: (sessionKey: string, text: string) => boolean;`
  - In `deliverRow`, at the very top (after the `sentSeqs` idempotency guard is fine, but BEFORE `safeWrite`):
```ts
    // Phase B: if the lane is sitting at a prompt awaiting a human answer, type
    // this inbound into its pane instead of delivering it as a fresh message —
    // and close the row (it'll never get an inbound_ack, so it would otherwise
    // replay as a new prompt to claude on the next reconnect).
    if (opts.tryRelayInbound?.(sessionKey, row.content)) {
      try { markAnsweredThrough(db, sessionKey, row.seq); }
      catch (e) { logErr(`relay markAnsweredThrough(${sessionKey}, ${row.seq}) failed: ${String(e)}`); }
      return;
    }
```
  (ensure `markAnsweredThrough` is imported — it already is, used by `handleReply`.)

- [ ] **Step 4: Run** the test + the whole `ipc.test.ts` file.
- [ ] **Step 5: Commit** `feat(broker): deliverRow relays a relay-pending lane's inbound to send-keys + closes the row`

---

### Task 5: wire `tryRelayInbound` in start.ts

**Files:** Modify `src/commands/start.ts` (the `startBrokerIpc({...})` options ~1038-1043)

- [ ] **Step 1:** No new unit test (daemon wiring; covered by Tasks 2+4 + the deploy verify). Add alongside the other supervisor pass-throughs:
```ts
      tryRelayInbound: (sessionKey, text) => supervisor.tryRelayInbound(sessionKey, text),
```
- [ ] **Step 2:** Type-check: `bunx tsc --noEmit` (or `bun build src/commands/start.ts --target=bun --outfile=/dev/null`).
- [ ] **Step 3: Commit** `feat(broker): wire tryRelayInbound into the broker ipc`

---

### Task 6: full-suite gate + deploy verify

- [ ] **Step 1:** `bun test` — whole suite green (≥1381 + the new tests).
- [ ] **Step 2:** Final whole-branch review of the Phase B range; fix any Critical/Important.
- [ ] **Step 3:** Deploy (`launchctl kickstart -k gui/501/com.benjaminwong.claude-hermes`) is **Benjamin's call** — present, don't auto-kickstart.

---

## Self-Review
- **Double-delivery guard:** Task 4 marks the relayed row answered — the one non-obvious correctness requirement, covered + tested.
- **Re-arm:** a relayed answer that unsticks claude → transcript advances → SLA quiet. A relayed answer that does NOT unstick → no unanswered row (closed) → the user's next message re-triggers detection; a never-answered prompt → `relayBoundMs` recycle (Task 3). Acceptable v1; the "relayed-but-still-wedged before any new message" gap is a documented Phase-B-v2 follow-up.
- **No interference:** Phase B only forks the SLA *selector* sub-branch; pong-wedge / conn-count / idle-reap / non-selector-recycle unchanged.
- **Type consistency:** `tryRelayInbound(sessionKey, text): boolean` identical in the supervisor method, the `SessionSupervisor` interface, the `BrokerIpcOptions` callback, and the start.ts wiring. `relayPending: { since: number; promptTail: string }` (seq dropped — the row is closed by `deliverRow` via its own `row.seq`).
