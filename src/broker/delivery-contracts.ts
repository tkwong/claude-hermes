import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { getRow, markCompleted, type DeliveryReceipt, type InboxMeta } from "./inbox";
import {
  decideTaskStop,
  type ReviewContext,
  type StoredReview,
  type TaskBinding,
  type TaskEnrollment,
  type TaskRecord,
  type ValidatedEvidence,
} from "../shim/task-stop-policy";
export type { TaskRecord, TaskEnrollment } from "../shim/task-stop-policy";
export const candidateHash = (text: string) => createHash("sha256").update(text).digest("hex");

export function createDeliveryController(
  db: Database,
  options: {
    mode?: () => "shadow" | "enforce";
    enabled?: () => boolean;
    now?: () => number;
    evidence?: (task: TaskRecord, bindings: TaskBinding[]) => ValidatedEvidence[];
  } = {}
) {
  const now = options.now ?? Date.now;
  const enabled = options.enabled ?? (() => true);
  const mode = options.mode ?? (() => "shadow");
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_contracts(id TEXT PRIMARY KEY, session_key TEXT NOT NULL, chat_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS task_one_open ON task_contracts(session_key,chat_id) WHERE status NOT IN ('complete','cancelled');
    CREATE TABLE IF NOT EXISTS task_bindings(seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, revision INTEGER NOT NULL, source_kind TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_reviews(id TEXT PRIMARY KEY, task_id TEXT NOT NULL, context TEXT NOT NULL, result TEXT, committed INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS task_anchors(message_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, revision INTEGER NOT NULL, session_key TEXT NOT NULL, chat_id TEXT NOT NULL);
  `);
  const status = (id: string): TaskRecord | undefined => {
    const r = db
      .query<{ payload: string }, [string]>("SELECT payload FROM task_contracts WHERE id=?")
      .get(id);
    return r ? JSON.parse(r.payload) : undefined;
  };
  function save(t: TaskRecord) {
    t.updatedAt = now();
    db.run("UPDATE task_contracts SET status=?,payload=? WHERE id=?", [t.status, JSON.stringify(t), t.id]);
  }
  function human(seq: number, t: TaskEnrollment) {
    const row = getRow(db, seq);
    if (!row) throw new Error("missing task inbound");
    const m = JSON.parse(row.metaJson) as InboxMeta;
    if (
      row.sessionKey !== t.sessionKey ||
      row.chatId !== t.chatId ||
      m.cwd !== t.cwd ||
      m.user_id !== t.ownerId ||
      m.source !== "discord" ||
      m.discordAuthenticated !== true ||
      !/^\d{17,20}$/.test(row.discordMsgId)
    )
      throw new Error("untrusted task inbound");
    return { row, meta: m };
  }
  function validate(e: TaskEnrollment) {
    if (
      !e.id ||
      !e.goal.trim() ||
      e.goal.length + e.scopeText.length > 16000 ||
      !e.acceptance.length ||
      e.acceptance.length > 32
    )
      throw new Error("invalid task enrollment");
    const ids = new Set(e.acceptance.map((c) => c.id));
    if (ids.size !== e.acceptance.length || ids.has("")) throw new Error("invalid criteria");
    const visit = (id: string, trail: Set<string>) => {
      if (!ids.has(id) || trail.has(id)) throw new Error("invalid dependency graph");
      const next = new Set(trail);
      next.add(id);
      const c = e.acceptance.find((c) => c.id === id)!;
      if (
        !["text", "local_check", "external_receipt"].includes(c.evidenceKind) ||
        c.allowedMilestones.some((m) => !["analysed", "drafted", "validated"].includes(m))
      )
        throw new Error("invalid criterion");
      for (const dep of c.dependsOn) visit(dep, next);
    };
    for (const id of ids) visit(id, new Set());
    for (const w of e.waitingBasis ?? [])
      if (!ids.has(w.criterionId) || !w.sourceRef || !["input", "approval", "dependency"].includes(w.kind))
        throw new Error("invalid waiting basis");
  }
  const bindings = (id: string): TaskBinding[] =>
    db
      .query<
        { seq: number; task_id: string; revision: number; source_kind: "human" | "continuation" },
        [string]
      >("SELECT * FROM task_bindings WHERE task_id=? ORDER BY seq")
      .all(id)
      .map((r) => ({ seq: r.seq, taskId: r.task_id, revision: r.revision, sourceKind: r.source_kind }));
  function register(input: TaskEnrollment): TaskRecord {
    validate(input);
    const old = status(input.id);
    if (old) {
      if (
        old.rootSeq !== input.rootSeq ||
        old.sessionKey !== input.sessionKey ||
        old.chatId !== input.chatId ||
        old.cwd !== input.cwd ||
        old.ownerId !== input.ownerId ||
        JSON.stringify(old.waitingBasis ?? []) !== JSON.stringify(input.waitingBasis ?? []) ||
        old.scopeText !== input.scopeText ||
        old.goal !== input.goal ||
        JSON.stringify(old.acceptance) !== JSON.stringify(input.acceptance)
      )
        throw new Error("task identity already enrolled");
      return old;
    }
    const { row } = human(input.rootSeq, input);
    const t: TaskRecord = {
      ...input,
      rootMessageId: row.discordMsgId,
      revision: 1,
      generation: 1,
      status: "active",
      nextStep: "",
      stopReason: "",
      continuationCount: 0,
      noProgressCount: 0,
      reviewCount: 0,
      progressLedger: [],
      createdAt: now(),
      updatedAt: now(),
    };
    db.transaction(() => {
      db.run("INSERT INTO task_contracts VALUES (?,?,?,?,?)", [
        t.id,
        t.sessionKey,
        t.chatId,
        t.status,
        JSON.stringify(t),
      ]);
      db.run("INSERT INTO task_bindings VALUES (?,?,?,?)", [input.rootSeq, t.id, t.revision, "human"]);
    })();
    return t;
  }
  function anchorTask(messageId: string, sessionKey: string, chatId: string): string | undefined {
    return db
      .query<{ task_id: string }, [string, string, string]>(
        "SELECT task_id FROM task_anchors WHERE message_id=? AND session_key=? AND chat_id=?"
      )
      .get(messageId, sessionKey, chatId)?.task_id;
  }
  function bindInbound(taskId: string, seq: number, revision: number) {
    db.transaction(() => {
      const t = status(taskId);
      if (!t || t.revision !== revision || ["complete", "cancelled"].includes(t.status))
        throw new Error("stale task binding");
      const { meta } = human(seq, t);
      if (
        meta.replyReferenceId &&
        meta.replyReferenceId !== t.rootMessageId &&
        anchorTask(meta.replyReferenceId, t.sessionKey, t.chatId) !== t.id
      )
        throw new Error("foreign task reference");
      const old = db
        .query<{ task_id: string }, [number]>("SELECT task_id FROM task_bindings WHERE seq=?")
        .get(seq);
      if (old) {
        if (old.task_id !== t.id) throw new Error("ambiguous task binding");
        return;
      }
      db.run("INSERT INTO task_bindings VALUES (?,?,?,?)", [seq, t.id, t.revision, "human"]);
      t.generation++;
      save(t);
    })();
  }
  function noteInbound(seq: number) {
    if (!enabled()) return;
    const row = getRow(db, seq);
    if (!row) return;
    const m = JSON.parse(row.metaJson) as InboxMeta;
    if (!m.discordAuthenticated) return;
    const ts = db
      .query<{ payload: string }, [string, string]>(
        "SELECT payload FROM task_contracts WHERE session_key=? AND chat_id=? AND status NOT IN ('complete','cancelled')"
      )
      .all(row.sessionKey, row.chatId);
    for (const r of ts) {
      const t: TaskRecord = JSON.parse(r.payload);
      t.generation++;
      save(t);
      if (m.user_id !== t.ownerId) continue;
      if (["stop", "停", "停止"].includes((m.raw ?? "").trim().toLowerCase())) {
        t.status = "cancelled";
        save(t);
        continue;
      }
      if (
        m.replyReferenceId === t.rootMessageId ||
        (m.replyReferenceId && anchorTask(m.replyReferenceId, t.sessionKey, t.chatId) === t.id)
      ) {
        try {
          if (t.status === "awaiting_input") resume(t.id, t.revision, seq);
          else bindInbound(t.id, seq, t.revision);
        } catch {
          t.status = "awaiting_input";
          t.stopReason = "ambiguous_followup";
          save(t);
        }
      } else {
        t.status = "awaiting_input";
        t.stopReason = "unbound_followup";
        t.nextStep = "先確認新指示同原任務嘅關係；唔沿用舊步驟執行。";
        save(t);
      }
    }
  }
  function trustedControl(t: TaskRecord, seq: number) {
    const { meta } = human(seq, t);
    if (
      seq <= (t.lastControlSeq ?? t.rootSeq) ||
      !meta.replyReferenceId ||
      (meta.replyReferenceId !== t.rootMessageId &&
        anchorTask(meta.replyReferenceId, t.sessionKey, t.chatId) !== t.id)
    )
      throw new Error("task control requires a newer authenticated bound request");
  }
  function resume(id: string, expectedRevision: number, seq: number): TaskRecord {
    return db.transaction(() => {
      const t = status(id);
      if (
        !t ||
        t.revision !== expectedRevision ||
        t.status === "awaiting_approval" ||
        t.status === "complete"
      )
        throw new Error("task requires an explicit scoped revision");
      trustedControl(t, seq);
      t.revision++;
      t.generation++;
      t.status = "active";
      t.lastControlSeq = seq;
      t.continuationCount = 0;
      t.noProgressCount = 0;
      t.reviewCount = 0;
      t.progressLedger = [];
      t.nextStep = "";
      t.stopReason = "";
      db.run("INSERT OR REPLACE INTO task_bindings VALUES (?,?,?,?)", [seq, t.id, t.revision, "human"]);
      save(t);
      return t;
    })();
  }
  function revise(id: string, expectedRevision: number, input: TaskEnrollment) {
    validate(input);
    human(input.rootSeq, input);
    return db.transaction(() => {
      const t = status(id);
      if (
        !t ||
        t.revision !== expectedRevision ||
        input.id !== id ||
        input.ownerId !== t.ownerId ||
        input.chatId !== t.chatId ||
        input.sessionKey !== t.sessionKey ||
        input.cwd !== t.cwd
      )
        throw new Error("stale task revision");
      trustedControl(t, input.rootSeq);
      const next: TaskRecord = {
        ...t,
        ...input,
        rootMessageId: getRow(db, input.rootSeq)!.discordMsgId,
        lastControlSeq: input.rootSeq,
        nextStep: "",
        stopReason: "",
        revision: t.revision + 1,
        generation: t.generation + 1,
        status: "active",
        continuationCount: 0,
        noProgressCount: 0,
        reviewCount: 0,
        progressLedger: [],
      };
      db.run("INSERT OR REPLACE INTO task_bindings VALUES (?,?,?,?)", [
        input.rootSeq,
        id,
        next.revision,
        "human",
      ]);
      save(next);
      return next;
    })();
  }
  function stop(id: string, revision: number) {
    const t = status(id);
    if (!t || t.revision !== revision) throw new Error("stale task stop");
    t.status = "cancelled";
    t.generation++;
    save(t);
  }
  function prepareReview(taskId: string, seq: number, candidate: string): ReviewContext {
    if (!enabled()) throw new Error("task gate disabled");
    const t = status(taskId);
    const row = getRow(db, seq);
    if (
      !t ||
      !row ||
      row.state !== "delivered" ||
      t.status !== "active" ||
      !bindings(taskId).some((b) => b.seq === seq && b.revision === t.revision)
    )
      throw new Error("task not eligible for review");
    const ctx: ReviewContext = {
      ticket: {
        id: randomUUID(),
        taskId,
        seq,
        revision: t.revision,
        generation: t.generation,
        candidateHash: candidateHash(candidate),
        preflightError: candidate.length > 8000 ? "candidate_too_large" : undefined,
        mode: mode(),
        continuationCount: t.continuationCount,
        noProgressCount: t.noProgressCount,
        reviewCount: t.reviewCount,
        goal: t.goal,
        scopeText: t.scopeText,
        acceptance: t.acceptance,
      },
      candidate: candidate.slice(0, 8000),
      laterInstructions: bindings(taskId)
        .filter((b) => b.revision === t.revision && b.seq !== t.rootSeq)
        .slice(-12)
        .map((b) => getRow(db, b.seq)?.content.slice(0, 4000) ?? ""),
      evidence: options.evidence?.(t, bindings(taskId)) ?? [],
      progressLedger: t.progressLedger,
      waitingBasis: t.waitingBasis ?? [],
    };
    db.run("INSERT INTO task_reviews(id,task_id,context,created_at) VALUES (?,?,?,?)", [
      ctx.ticket.id,
      t.id,
      JSON.stringify(ctx),
      now(),
    ]);
    return ctx;
  }
  function contextFor(id: string): ReviewContext {
    const r = db.query<{ context: string }, [string]>("SELECT context FROM task_reviews WHERE id=?").get(id);
    if (!r?.context) throw new Error("unknown review");
    return JSON.parse(r.context);
  }
  function assertCurrent(ctx: ReviewContext, includeCount = true) {
    const t = status(ctx.ticket.taskId);
    if (
      !enabled() ||
      mode() !== ctx.ticket.mode ||
      !t ||
      t.status !== "active" ||
      t.revision !== ctx.ticket.revision ||
      t.generation !== ctx.ticket.generation ||
      (includeCount && t.reviewCount !== ctx.ticket.reviewCount)
    )
      throw new Error("stale task review");
    return t;
  }
  function recordReview(id: string, judgment: unknown, judgeFailed = false): StoredReview {
    return db.transaction(() => {
      const ctx = contextFor(id);
      const existing = db
        .query<{ result: string | null }, [string]>("SELECT result FROM task_reviews WHERE id=?")
        .get(id);
      if (existing?.result) {
        assertCurrent(ctx, false);
        return JSON.parse(existing.result);
      }
      const t = assertCurrent(ctx);
      const decision = decideTaskStop({
        context: ctx,
        judgment: judgment as import("../shim/task-stop-policy").StopJudgment,
        judgeFailed: judgeFailed || ctx.ticket.preflightError !== undefined,
        generationChanged: false,
        enabled: true,
      });
      const result: StoredReview = {
        id,
        taskId: t.id,
        seq: ctx.ticket.seq,
        revision: t.revision,
        candidateHash: ctx.ticket.candidateHash,
        decision,
      };
      if (ctx.ticket.mode === "enforce") {
        if (t.reviewCount > 0)
          t.noProgressCount = decision.acceptedProgress.length ? 0 : t.noProgressCount + 1;
        t.reviewCount++;
        t.lastReviewId = id;
        t.progressLedger.push(...decision.acceptedProgress);
        if (decision.action === "continue") {
          t.continuationCount++;
          t.nextStep = decision.nextStep;
          t.stopReason = decision.reasonCode;
        }
        save(t);
      }
      db.run("UPDATE task_reviews SET result=? WHERE id=?", [JSON.stringify(result), id]);
      return result;
    })();
  }
  function validateDelivery(
    id: string,
    sessionKey: string,
    chatId: string,
    seqs: number[],
    text: string
  ): StoredReview {
    const ctx = contextFor(id);
    const t = assertCurrent(ctx, false);
    const row = db
      .query<{ result: string | null; committed: number }, [string]>(
        "SELECT result,committed FROM task_reviews WHERE id=?"
      )
      .get(id);
    if (
      !row?.result ||
      row.committed ||
      t.sessionKey !== sessionKey ||
      t.chatId !== chatId ||
      seqs.length !== 1 ||
      seqs[0] !== ctx.ticket.seq ||
      candidateHash(text) !== ctx.ticket.candidateHash
    )
      throw new Error("invalid task delivery");
    const r: StoredReview = JSON.parse(row.result);
    if (
      ctx.ticket.mode === "enforce" &&
      (r.decision.action !== "send" || t.lastReviewId !== id || t.reviewCount !== ctx.ticket.reviewCount + 1)
    )
      throw new Error("task requires the latest reviewed send decision");
    if (ctx.ticket.mode === "enforce" && r.decision.taskStatus === "complete") {
      const fresh = options.evidence?.(t, bindings(t.id)) ?? [];
      for (const criterion of t.acceptance.filter((c) => c.evidenceKind !== "text")) {
        if (
          !ctx.evidence.some(
            (old) =>
              old.verified &&
              old.criterionId === criterion.id &&
              fresh.some(
                (e) =>
                  e.verified &&
                  e.id === old.id &&
                  e.taskId === t.id &&
                  e.revision === t.revision &&
                  e.targetFingerprint === old.targetFingerprint &&
                  e.resultFingerprint === old.resultFingerprint
              )
          )
        )
          throw new Error("task evidence changed before send");
      }
    }
    return r;
  }
  function commitAfterDelivery(id: string, receipt: DeliveryReceipt | void) {
    const ctx = contextFor(id);
    const t = status(ctx.ticket.taskId);
    if (!t) throw new Error("missing task after egress");
    const stillCurrent =
      enabled() &&
      mode() === ctx.ticket.mode &&
      t.status === "active" &&
      t.revision === ctx.ticket.revision &&
      t.generation === ctx.ticket.generation &&
      (ctx.ticket.mode === "shadow" || t.lastReviewId === id);
    const r = db
      .query<{ result: string; committed: number }, [string]>(
        "SELECT result,committed FROM task_reviews WHERE id=?"
      )
      .get(id);
    if (!r?.result || r.committed) throw new Error("review already delivered");
    const review: StoredReview = JSON.parse(r.result);
    if (stillCurrent && ctx.ticket.mode === "enforce") {
      if (review.decision.action !== "send") throw new Error("cannot deliver continuation");
      t.status = review.decision.taskStatus;
      t.nextStep = review.decision.nextStep;
      t.stopReason = review.decision.reasonCode;
      if (t.status === "complete" && (!receipt || receipt.kind !== "posted" || !receipt.messageIds.length)) {
        t.status = "blocked";
        t.stopReason = "delivery_unobserved";
      }
      save(t);
    }
    if (stillCurrent && receipt?.kind === "posted")
      for (const id of receipt.messageIds)
        if (/^\d{17,20}$/.test(id))
          db.run("INSERT OR IGNORE INTO task_anchors VALUES (?,?,?,?,?)", [
            id,
            t.id,
            t.revision,
            t.sessionKey,
            t.chatId,
          ]);
    db.run("UPDATE task_reviews SET committed=1 WHERE id=?", [id]);
  }
  function markCompletedWithTaskOutcome(
    sessionKey: string,
    seqs: number[],
    reviewId: string,
    receipt: DeliveryReceipt | void
  ) {
    db.transaction(() => {
      commitAfterDelivery(reviewId, receipt);
      markCompleted(db, sessionKey, seqs);
    })();
  }
  function taskFor(sessionKey: string, chatId: string, seq: number): TaskRecord | undefined {
    const b = db
      .query<{ task_id: string; revision: number }, [number]>(
        "SELECT task_id,revision FROM task_bindings WHERE seq=?"
      )
      .get(seq);
    const t = b ? status(b.task_id) : undefined;
    return t && b!.revision === t.revision && t.sessionKey === sessionKey && t.chatId === chatId
      ? t
      : undefined;
  }
  function recoveryContext(sessionKey: string, seq: number) {
    if (!enabled() || mode() !== "enforce") return;
    const row = getRow(db, seq);
    if (!row || row.state === "answered") return;
    const t = taskFor(sessionKey, row.chatId, seq);
    if (!t || t.status !== "active" || !t.nextStep) return;
    return {
      taskId: t.id,
      revision: t.revision,
      status: t.status,
      nextStep: t.nextStep,
      continuationCount: t.continuationCount,
    };
  }
  function recover(): TaskRecord[] {
    const tasks = db
      .query<{ payload: string }, []>(
        "SELECT payload FROM task_contracts WHERE status NOT IN ('complete','cancelled')"
      )
      .all()
      .map((r) => JSON.parse(r.payload) as TaskRecord);
    for (const t of tasks)
      if (
        t.status === "active" &&
        !bindings(t.id).some((b) => {
          const r = getRow(db, b.seq);
          return (
            b.revision === t.revision && r && r.state !== "answered" && now() - r.createdAt < 48 * 3600000
          );
        })
      ) {
        t.status = "blocked";
        t.stopReason = "inbound_unavailable";
        save(t);
      }
    db.run(
      "UPDATE task_reviews SET context='' WHERE created_at<? AND task_id IN (SELECT id FROM task_contracts WHERE status IN ('complete','cancelled'))",
      [now() - 86400000]
    );
    return tasks;
  }
  return {
    register,
    status,
    bindInbound,
    noteInbound,
    revise,
    resume,
    stop,
    prepareReview,
    recordReview,
    validateDelivery,
    commitAfterDelivery,
    markCompletedWithTaskOutcome,
    recover,
    taskFor,
    anchorTask,
    recoveryContext,
    contextFor,
    enabled,
    mode,
  };
}
export type DeliveryController = ReturnType<typeof createDeliveryController>;
