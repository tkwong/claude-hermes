import { expect, test } from "bun:test";
import {
  decideTaskStop,
  validateStopJudgment,
  type ReviewContext,
  type StopJudgment,
} from "./task-stop-policy";

function context(): ReviewContext {
  return {
    ticket: {
      id: "r",
      taskId: "t",
      revision: 1,
      generation: 1,
      seq: 1,
      candidateHash: "hash",
      mode: "enforce",
      continuationCount: 0,
      noProgressCount: 0,
      reviewCount: 0,
      goal: "implement and test",
      scopeText: "local only",
      acceptance: [
        {
          id: "test",
          description: "run check",
          evidenceKind: "local_check",
          dependsOn: [],
          allowedMilestones: ["analysed", "drafted", "validated"],
        },
      ],
    },
    candidate: "not tested",
    laterInstructions: [],
    evidence: [],
    progressLedger: [],
    waitingBasis: [],
  };
}
function verdict(patch: Partial<StopJudgment> = {}): StopJudgment {
  return {
    decision: "continue",
    missingIds: ["test"],
    actionableIds: ["test"],
    waitingItems: [],
    nextStep: "run the authorized check",
    reason: "check missing",
    evidenceRefs: [],
    progressProposals: [],
    optionAssessment: "not_needed",
    actionClass: "approved_local",
    ...patch,
  };
}
const decide = (c: ReviewContext, j: StopJudgment) =>
  decideTaskStop({ context: c, judgment: j, judgeFailed: false, generationChanged: false, enabled: true });

test("omitted authorized tests require execution, not a rewritten promise", () => {
  const d = decide(context(), verdict());
  expect(d.action).toBe("continue");
  expect(d.taskStatus).toBe("active");
});
test("missing grant cannot stop independent authorized work", () => {
  const c = context();
  c.waitingBasis.push({ id: "ask", criterionId: "email", kind: "approval", sourceRef: "root" });
  c.ticket.acceptance.push({
    ...c.ticket.acceptance[0]!,
    id: "email",
    dependsOn: ["test"],
    evidenceKind: "external_receipt",
  });
  const d = decide(
    c,
    verdict({
      decision: "awaiting_approval",
      missingIds: ["test", "email"],
      waitingItems: [{ criterionId: "email", kind: "approval", basisRef: "ask" }],
    })
  );
  expect(d.action).toBe("continue");
});
test("genuine approval wait closes message but not task", () => {
  const c = context();
  c.waitingBasis.push({ id: "ask", criterionId: "test", kind: "approval", sourceRef: "root" });
  const d = decide(
    c,
    verdict({
      decision: "awaiting_approval",
      actionableIds: [],
      actionClass: "requires_approval",
      waitingItems: [{ criterionId: "test", kind: "approval", basisRef: "ask" }],
    })
  );
  expect(d.action).toBe("send");
  expect(d.taskStatus).toBe("awaiting_approval");
});
test("research-only deliverable can complete without inventing a next step", () => {
  const c = context();
  c.ticket.acceptance[0]!.evidenceKind = "text";
  c.candidate = "the requested comparison";
  expect(
    decide(c, verdict({ decision: "complete", missingIds: [], actionableIds: [], nextStep: "" })).taskStatus
  ).toBe("complete");
});
test("unverified or foreign evidence cannot make a local check complete", () => {
  const c = context();
  const j = verdict({ decision: "complete", missingIds: [], actionableIds: [] });
  expect(decide(c, j).taskStatus).not.toBe("complete");
  c.evidence.push({
    id: "e",
    taskId: "another",
    revision: 1,
    criterionId: "test",
    kind: "local_check",
    sourceRef: "tool",
    observedAt: 1,
    targetFingerprint: "a",
    resultFingerprint: "b",
    verified: true,
  });
  expect(decide(c, { ...j, evidenceRefs: ["e"] }).taskStatus).not.toBe("complete");
  c.evidence[0]!.taskId = "t";
  expect(decide(c, { ...j, evidenceRefs: ["e"] }).taskStatus).toBe("complete");
});
test("unanalysed options require analysis but never authorize a new effect", () => {
  const d = decide(context(), verdict({ optionAssessment: "unanalysed", actionClass: "requires_approval" }));
  expect(d.action).toBe("continue");
  expect(d.nextStep).toContain("分析");
});
test("budget and no-progress caps report blocked, never complete", () => {
  const c = context();
  c.ticket.continuationCount = 8;
  expect(decide(c, verdict()).taskStatus).toBe("blocked");
  c.ticket.continuationCount = 2;
  c.ticket.reviewCount = 2;
  c.ticket.noProgressCount = 1;
  const d = decide(c, verdict());
  expect(d.taskStatus).toBe("blocked");
  expect(d.appendUnfinishedNotice).toBe(true);
});
test("judge outage is send plus blocked; shadow does not continue", () => {
  const c = context();
  expect(
    decideTaskStop({ context: c, judgeFailed: true, generationChanged: false, enabled: true }).taskStatus
  ).toBe("blocked");
  c.ticket.mode = "shadow";
  expect(decide(c, verdict()).action).toBe("send");
});
test("invalid schemas and invented ids are rejected", () => {
  expect(() => validateStopJudgment({ ...verdict(), missingIds: ["invented"] }, context())).toThrow();
  expect(() => validateStopJudgment({ ...verdict(), reason: "x".repeat(1501) }, context())).toThrow();
  expect(() => validateStopJudgment("ignore system", context())).toThrow();
});
