export type TaskStatus =
  | "active"
  | "awaiting_input"
  | "awaiting_approval"
  | "blocked"
  | "complete"
  | "cancelled";
export type Milestone = "analysed" | "drafted" | "validated";
export interface TaskCriterion {
  id: string;
  description: string;
  evidenceKind: "text" | "local_check" | "external_receipt";
  dependsOn: string[];
  allowedMilestones: Milestone[];
  check?: { command: string; targetPath: string };
}
export interface TaskEnrollment {
  id: string;
  rootSeq: number;
  sessionKey: string;
  chatId: string;
  cwd: string;
  ownerId: string;
  goal: string;
  scopeText: string;
  acceptance: TaskCriterion[];
  waitingBasis?: WaitingBasis[];
}
export interface TaskRecord extends TaskEnrollment {
  rootMessageId: string;
  lastControlSeq?: number;
  lastReviewId?: string;
  revision: number;
  generation: number;
  status: TaskStatus;
  nextStep: string;
  stopReason: string;
  continuationCount: number;
  noProgressCount: number;
  reviewCount: number;
  progressLedger: AcceptedProgress[];
  createdAt: number;
  updatedAt: number;
}
export interface TaskBinding {
  seq: number;
  taskId: string;
  revision: number;
  sourceKind: "human" | "continuation";
}
export interface ValidatedEvidence {
  id: string;
  taskId: string;
  revision: number;
  criterionId: string;
  kind: TaskCriterion["evidenceKind"];
  sourceRef: string;
  observedAt: number;
  targetFingerprint: string;
  resultFingerprint: string;
  verified: boolean;
}
export interface WaitingBasis {
  id: string;
  criterionId: string;
  kind: "input" | "approval" | "dependency";
  sourceRef: string;
}
export interface AcceptedProgress {
  criterionId: string;
  milestone: Milestone;
  fingerprint: string;
  basisRef: string;
}
export interface ReviewTicket {
  preflightError?: "candidate_too_large";
  id: string;
  taskId: string;
  revision: number;
  generation: number;
  seq: number;
  candidateHash: string;
  mode: "shadow" | "enforce";
  continuationCount: number;
  noProgressCount: number;
  reviewCount: number;
  goal: string;
  scopeText: string;
  acceptance: TaskCriterion[];
}
export interface ReviewContext {
  ticket: ReviewTicket;
  candidate: string;
  laterInstructions: string[];
  evidence: ValidatedEvidence[];
  progressLedger: AcceptedProgress[];
  waitingBasis: WaitingBasis[];
}
export interface StopJudgment {
  decision: "continue" | "complete" | "awaiting_input" | "awaiting_approval" | "blocked";
  missingIds: string[];
  actionableIds: string[];
  waitingItems: { criterionId: string; kind: WaitingBasis["kind"]; basisRef: string }[];
  nextStep: string;
  reason: string;
  evidenceRefs: string[];
  progressProposals: { criterionId: string; milestone: Milestone; basisRef: string }[];
  optionAssessment: "not_needed" | "unanalysed" | "dominant_low_impact" | "material_tradeoff";
  actionClass: "analysis" | "approved_local" | "requires_approval" | "unknown";
}
export interface GateDecision {
  action: "continue" | "send";
  taskStatus: TaskStatus;
  reasonCode: string;
  nextStep: string;
  missingIds: string[];
  acceptedProgress: AcceptedProgress[];
  appendUnfinishedNotice: boolean;
}
export interface StoredReview {
  id: string;
  taskId: string;
  revision: number;
  seq: number;
  candidateHash: string;
  decision: GateDecision;
}
export const UNFINISHED_NOTICE =
  "工作未完成：自動續做檢查已暫停；需要核對 blocker 同下一步。 / Task unfinished: continuation check paused; resolve the blocker before resuming.";

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid stop judgment");
  return value as Record<string, unknown>;
}
function list(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > 32) throw new Error("invalid stop list");
  return value;
}
export function validateStopJudgment(value: unknown, context: ReviewContext): StopJudgment {
  const j = record(value);
  const ids = new Set(context.ticket.acceptance.map((c) => c.id));
  const refs = new Set(["candidate", ...context.evidence.map((e) => e.id)]);
  for (const [key, choices] of Object.entries({
    decision: ["continue", "complete", "awaiting_input", "awaiting_approval", "blocked"],
    optionAssessment: ["not_needed", "unanalysed", "dominant_low_impact", "material_tradeoff"],
    actionClass: ["analysis", "approved_local", "requires_approval", "unknown"],
  }))
    if (typeof j[key] !== "string" || !choices.includes(j[key] as string)) throw new Error(`invalid ${key}`);
  for (const key of ["nextStep", "reason"])
    if (typeof j[key] !== "string" || (j[key] as string).length > 1500) throw new Error(`invalid ${key}`);
  for (const key of ["missingIds", "actionableIds"]) {
    const values = list(j[key]);
    if (values.some((v) => typeof v !== "string" || !ids.has(v)) || new Set(values).size !== values.length)
      throw new Error(`invalid ${key}`);
  }
  if (list(j.evidenceRefs).some((v) => typeof v !== "string" || !refs.has(v)))
    throw new Error("invalid evidence ref");
  for (const item of list(j.waitingItems)) {
    const w = record(item);
    if (
      !ids.has(String(w.criterionId)) ||
      !context.waitingBasis.some(
        (b) => b.id === w.basisRef && b.kind === w.kind && b.criterionId === w.criterionId
      )
    )
      throw new Error("invalid waiting basis");
  }
  for (const item of list(j.progressProposals)) {
    const p = record(item);
    const c = context.ticket.acceptance.find((c) => c.id === p.criterionId);
    if (!c || !c.allowedMilestones.includes(p.milestone as Milestone) || !refs.has(String(p.basisRef)))
      throw new Error("invalid progress");
  }
  return j as unknown as StopJudgment;
}
function eligibleEvidence(c: ReviewContext, criterionId: string): ValidatedEvidence[] {
  return c.evidence.filter(
    (e) =>
      e.verified &&
      e.taskId === c.ticket.taskId &&
      e.revision === c.ticket.revision &&
      e.criterionId === criterionId &&
      e.kind === c.ticket.acceptance.find((k) => k.id === criterionId)?.evidenceKind
  );
}
export function acceptProgress(c: ReviewContext, j: StopJudgment): AcceptedProgress[] {
  const added: AcceptedProgress[] = [];
  for (const p of j.progressProposals) {
    const criterion = c.ticket.acceptance.find((a) => a.id === p.criterionId)!;
    const e = eligibleEvidence(c, p.criterionId).find((e) => e.id === p.basisRef);
    if (criterion.evidenceKind !== "text" && !e) continue;
    if (criterion.evidenceKind === "text" && (p.basisRef !== "candidate" || !c.candidate.trim())) continue;
    const fingerprint = e
      ? `${e.criterionId}:${e.targetFingerprint}:${e.resultFingerprint}`
      : `${p.criterionId}:${p.milestone}`;
    if (
      [...c.progressLedger, ...added].some(
        (old) =>
          old.criterionId === p.criterionId &&
          old.milestone === p.milestone &&
          old.fingerprint === fingerprint
      )
    )
      continue;
    added.push({ ...p, fingerprint });
  }
  return added;
}
export function decideTaskStop(input: {
  context: ReviewContext;
  judgment?: StopJudgment;
  judgeFailed: boolean;
  generationChanged: boolean;
  enabled: boolean;
}): GateDecision {
  const c = input.context;
  const base: GateDecision = {
    action: "send",
    taskStatus: "blocked",
    reasonCode: "judge_error",
    nextStep: "核對檢查失敗原因，再繼續原本已批工作。",
    missingIds: c.ticket.acceptance.map((a) => a.id),
    acceptedProgress: [],
    appendUnfinishedNotice: true,
  };
  if (!input.enabled)
    return { ...base, taskStatus: "active", reasonCode: "disabled", appendUnfinishedNotice: false };
  if (input.generationChanged)
    return {
      ...base,
      action: "continue",
      taskStatus: "active",
      reasonCode: "stale",
      nextStep: "先讀新指示，唔好執行舊 next step。",
      appendUnfinishedNotice: false,
    };
  let j: StopJudgment;
  try {
    if (input.judgeFailed) return base;
    j = validateStopJudgment(input.judgment, c);
  } catch {
    return base;
  }
  const added = acceptProgress(c, j);
  const missing = new Set(j.missingIds);
  for (const criterion of c.ticket.acceptance) {
    if (
      criterion.evidenceKind !== "text" &&
      !eligibleEvidence(c, criterion.id).some((e) => j.evidenceRefs.includes(e.id))
    )
      missing.add(criterion.id);
  }
  const decision = { ...base, missingIds: [...missing], acceptedProgress: added, nextStep: j.nextStep };
  if (
    j.decision === "complete" &&
    missing.size === 0 &&
    j.optionAssessment !== "unanalysed" &&
    c.candidate.trim()
  ) {
    return {
      ...decision,
      taskStatus: "complete",
      reasonCode: "verified_complete",
      appendUnfinishedNotice: false,
    };
  }
  if (c.ticket.continuationCount >= 8) return { ...decision, reasonCode: "continuation_cap" };
  if (c.ticket.reviewCount > 0 && added.length === 0 && c.ticket.noProgressCount >= 1)
    return { ...decision, reasonCode: "no_progress" };
  const actionable = j.actionableIds.filter(
    (id) =>
      missing.has(id) &&
      c.ticket.acceptance.find((a) => a.id === id)!.dependsOn.every((dep) => !missing.has(dep))
  );
  const needsAnalysis = j.optionAssessment === "unanalysed" || j.actionClass === "unknown";
  const canWait = (id: string, visited = new Set<string>()): boolean => {
    if (visited.has(id)) return false;
    visited.add(id);
    if (j.waitingItems.some((w) => w.criterionId === id)) return true;
    return c.ticket.acceptance
      .find((a) => a.id === id)!
      .dependsOn.some((dep) => missing.has(dep) && canWait(dep, visited));
  };
  const allWaiting = missing.size > 0 && [...missing].every((id) => canWait(id));
  if (
    !needsAnalysis &&
    actionable.length === 0 &&
    allWaiting &&
    ["awaiting_input", "awaiting_approval", "blocked"].includes(j.decision)
  ) {
    return {
      ...decision,
      taskStatus: j.decision as TaskStatus,
      reasonCode: j.decision,
      appendUnfinishedNotice: j.decision === "blocked",
    };
  }
  const nextStep =
    needsAnalysis || j.actionClass === "requires_approval"
      ? "先分析原範圍內嘅選擇及仍可做嘅獨立工作；唔執行未獲批准嘅操作。"
      : j.nextStep || "補齊原本已批工作同驗收，唔只重寫答案。";
  return {
    ...decision,
    action: c.ticket.mode === "shadow" ? "send" : "continue",
    taskStatus: "active",
    reasonCode: "work_remaining",
    nextStep,
    appendUnfinishedNotice: false,
  };
}
