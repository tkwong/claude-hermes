import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeliveryController } from "./delivery-contracts";
import { getRow, markCompleted, markDelivered, openInbox, recordInbound } from "./inbox";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function setup(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "task-stop-"));
  dirs.push(dir);
  const path = join(dir, "inbox.db");
  const db = openInbox(path);
  const meta = {
    source: "discord" as const,
    discordAuthenticated: true,
    chat_id: "chat",
    message_id: "1500000000000000001",
    user: "owner",
    user_id: "owner",
    ts: new Date().toISOString(),
    cwd: dir,
    raw: "write an answer",
    ...overrides,
  };
  const { seq } = recordInbound(db, {
    sessionKey: "lane",
    discordMsgId: meta.message_id,
    chatId: "chat",
    threadId: null,
    content: "write an answer",
    meta,
  });
  markDelivered(db, seq);
  const enrollment = {
    id: "task",
    rootSeq: seq,
    sessionKey: "lane",
    chatId: "chat",
    cwd: dir,
    ownerId: "owner",
    goal: "write an answer",
    scopeText: "analysis only",
    acceptance: [
      {
        id: "answer",
        description: "answer supplied",
        evidenceKind: "text" as const,
        dependsOn: [],
        allowedMilestones: ["analysed" as const, "drafted" as const, "validated" as const],
      },
    ],
  };
  const controller = createDeliveryController(db, { mode: () => "enforce" });
  return { db, path, seq, controller, enrollment };
}
const judgment = (decision: string, missingIds = ["answer"]) => ({
  decision,
  missingIds,
  actionableIds: missingIds,
  waitingItems: [],
  nextStep: "finish the requested answer",
  reason: "missing answer",
  evidenceRefs: [],
  progressProposals: [],
  optionAssessment: "not_needed",
  actionClass: "analysis",
});

test("delivery ACK alone cannot complete active task; root survives row pruning and reopen", () => {
  const h = setup();
  h.controller.register(h.enrollment);
  markCompleted(h.db, "lane", [h.seq]);
  expect(h.controller.status("task")?.status).toBe("active");
  h.db.run("DELETE FROM inbox WHERE seq=?", [h.seq]);
  h.db.close();
  const db = openInbox(h.path);
  const c = createDeliveryController(db);
  expect(c.status("task")?.goal).toBe("write an answer");
  expect(c.recover()[0]?.status).toBe("blocked");
  db.close();
});

test("synthetic, wrong-owner and unauthenticated roots cannot enroll", () => {
  for (const bad of [{ message_id: "sched:1:1" }, { user_id: "peer" }, { discordAuthenticated: false }]) {
    const h = setup(bad);
    expect(() => h.controller.register(h.enrollment)).toThrow();
    h.db.close();
  }
});

test("same review id counts once and counts survive reopen", () => {
  const h = setup();
  h.controller.register(h.enrollment);
  const ctx = h.controller.prepareReview("task", h.seq, "not done");
  const r = h.controller.recordReview(ctx.ticket.id, judgment("continue"));
  expect(r.decision.action).toBe("continue");
  h.controller.recordReview(ctx.ticket.id, judgment("continue"));
  expect(h.controller.status("task")?.continuationCount).toBe(1);
  h.db.close();
  const db = openInbox(h.path);
  const c = createDeliveryController(db);
  expect(c.status("task")?.continuationCount).toBe(1);
  db.close();
});

test("complete requires a decision then delivered outcome; silent cannot anchor", () => {
  const h = setup();
  h.controller.register(h.enrollment);
  const ctx = h.controller.prepareReview("task", h.seq, "requested answer");
  const r = h.controller.recordReview(ctx.ticket.id, judgment("complete", []));
  expect(h.controller.status("task")?.status).toBe("active");
  h.controller.commitAfterDelivery(r.id, { kind: "posted", messageIds: ["1500000000000000002"] });
  expect(h.controller.status("task")?.status).toBe("complete");
  expect(h.controller.anchorTask("1500000000000000002", "lane", "chat")).toBe("task");
  expect(getRow(h.db, h.seq)?.state).toBe("delivered");
  h.db.close();
});

test("cancel and new inbound invalidate pending reviews", () => {
  const h = setup();
  h.controller.register(h.enrollment);
  const ctx = h.controller.prepareReview("task", h.seq, "answer");
  h.controller.stop("task", 1);
  expect(() => h.controller.recordReview(ctx.ticket.id, judgment("complete", []))).toThrow();
  expect(h.controller.status("task")?.status).toBe("cancelled");
  h.db.close();
});

test("awaiting approval survives restart after the message was answered", () => {
  const h = setup();
  h.enrollment.acceptance[0]!.evidenceKind = "text";
  h.controller.register({
    ...h.enrollment,
    waitingBasis: [{ id: "approval", criterionId: "answer", kind: "approval", sourceRef: "root" }],
  });
  const ctx = h.controller.prepareReview("task", h.seq, "Choose the remaining approved option");
  const r = h.controller.recordReview(ctx.ticket.id, {
    ...judgment("awaiting_approval"),
    actionableIds: [],
    actionClass: "requires_approval",
    waitingItems: [{ criterionId: "answer", kind: "approval", basisRef: "approval" }],
  });
  h.controller.markCompletedWithTaskOutcome("lane", [h.seq], r.id, {
    kind: "posted",
    messageIds: ["1500000000000000002"],
  });
  h.db.close();
  const db = openInbox(h.path);
  const c = createDeliveryController(db);
  expect(c.status("task")?.status).toBe("awaiting_approval");
  expect(getRow(db, h.seq)?.state).toBe("answered");
  expect(c.recoveryContext("lane", h.seq)).toBeUndefined();
  db.close();
});

test("eight real progress continuations persist, ninth pauses without claiming complete", () => {
  const h = setup();
  const acceptance = Array.from({ length: 9 }, (_, i) => ({
    ...h.enrollment.acceptance[0]!,
    id: `part${i}`,
  }));
  h.controller.register({ ...h.enrollment, acceptance });
  const ids = acceptance.map((c) => c.id);
  for (let i = 0; i < 8; i++) {
    const c = createDeliveryController(h.db, { mode: () => "enforce" });
    const ctx = c.prepareReview("task", h.seq, `analysis step ${i}`);
    const r = c.recordReview(ctx.ticket.id, {
      ...judgment("continue", ids),
      progressProposals: [{ criterionId: `part${i}`, milestone: "analysed", basisRef: "candidate" }],
    });
    expect(r.decision.action).toBe("continue");
  }
  expect(h.controller.status("task")?.continuationCount).toBe(8);
  const ctx = h.controller.prepareReview("task", h.seq, "still unfinished");
  const r = h.controller.recordReview(ctx.ticket.id, judgment("continue", ids));
  expect(r.decision.taskStatus).toBe("blocked");
  expect(r.decision.reasonCode).toBe("continuation_cap");
  h.db.close();
});

test("two controller instances cannot commit competing review generations", () => {
  const h = setup();
  h.controller.register(h.enrollment);
  const other = createDeliveryController(h.db, { mode: () => "enforce" });
  const a = h.controller.prepareReview("task", h.seq, "a");
  const b = other.prepareReview("task", h.seq, "b");
  h.controller.recordReview(a.ticket.id, judgment("continue"));
  expect(() => other.recordReview(b.ticket.id, judgment("continue"))).toThrow();
  h.db.close();
});

test("changed host evidence after judgment cannot complete the task", () => {
  const h = setup();
  const evidence = {
    id: "e",
    taskId: "task",
    revision: 1,
    criterionId: "answer",
    kind: "local_check" as const,
    sourceRef: "tool",
    observedAt: Date.now(),
    targetFingerprint: "old",
    resultFingerprint: "pass",
    verified: true,
  };
  let current = [evidence];
  const c = createDeliveryController(h.db, { mode: () => "enforce", evidence: () => current });
  c.register({
    ...h.enrollment,
    acceptance: [{ ...h.enrollment.acceptance[0]!, evidenceKind: "local_check" }],
  });
  const ctx = c.prepareReview("task", h.seq, "passed");
  const r = c.recordReview(ctx.ticket.id, { ...judgment("complete", []), evidenceRefs: ["e"] });
  current = [];
  expect(() => c.validateDelivery(r.id, "lane", "chat", [h.seq], "passed")).toThrow();
  expect(c.status("task")?.status).toBe("active");
  h.db.close();
});

test("a stop received during successful egress preserves cancellation but ACKs delivered message", () => {
  const h = setup();
  h.controller.register(h.enrollment);
  const ctx = h.controller.prepareReview("task", h.seq, "answer");
  const r = h.controller.recordReview(ctx.ticket.id, judgment("complete", []));
  h.controller.validateDelivery(r.id, "lane", "chat", [h.seq], "answer");
  h.controller.stop("task", 1);
  expect(() =>
    h.controller.markCompletedWithTaskOutcome("lane", [h.seq], r.id, {
      kind: "posted",
      messageIds: ["1500000000000000002"],
    })
  ).not.toThrow();
  expect(h.controller.status("task")?.status).toBe("cancelled");
  expect(getRow(h.db, h.seq)?.state).toBe("answered");
  h.db.close();
});

test("newer continue decision fences an older complete send decision", () => {
  const h = setup();
  h.controller.register(h.enrollment);
  const first = h.controller.prepareReview("task", h.seq, "complete candidate");
  const old = h.controller.recordReview(first.ticket.id, judgment("complete", []));
  const second = h.controller.prepareReview("task", h.seq, "unfinished candidate");
  h.controller.recordReview(second.ticket.id, judgment("continue"));
  expect(() =>
    h.controller.validateDelivery(old.id, "lane", "chat", [h.seq], "complete candidate")
  ).toThrow();
  expect(h.controller.status("task")?.status).toBe("active");
  h.db.close();
});

test("shadow records prediction without consuming continuation budget or completing task", () => {
  const h = setup();
  const c = createDeliveryController(h.db, { mode: () => "shadow" });
  c.register(h.enrollment);
  const ctx = c.prepareReview("task", h.seq, "answer");
  const r = c.recordReview(ctx.ticket.id, judgment("complete", []));
  c.commitAfterDelivery(r.id, { kind: "posted", messageIds: ["1500000000000000002"] });
  expect(c.status("task")?.status).toBe("active");
  expect(c.status("task")?.continuationCount).toBe(0);
  h.db.close();
});
