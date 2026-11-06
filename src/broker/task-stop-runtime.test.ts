import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTaskStopRuntime } from "./task-stop-runtime";
import { openInbox, recordInbound, markDelivered } from "./inbox";
test("host profile control resumes a pending task without granting scope and survives restart", () => {
  const dir = mkdtempSync(join(tmpdir(), "task-resume-"));
  const db = openInbox(":memory:");
  try {
    const path = join(dir, "profile.json");
    const meta = {
      source: "discord" as const,
      discordAuthenticated: true,
      chat_id: "chat",
      message_id: "1500000000000000001",
      user: "owner",
      user_id: "o",
      ts: new Date().toISOString(),
      cwd: dir,
    };
    const root = recordInbound(db, {
      sessionKey: "s",
      discordMsgId: meta.message_id,
      chatId: "chat",
      threadId: null,
      content: "write analysis",
      meta,
    });
    markDelivered(db, root.seq);
    const enrollment = {
      id: "t",
      rootSeq: root.seq,
      sessionKey: "s",
      chatId: "chat",
      cwd: dir,
      ownerId: "o",
      goal: "write analysis",
      scopeText: "analysis only",
      acceptance: [
        { id: "a", description: "analysis", evidenceKind: "text", dependsOn: [], allowedMilestones: [] },
      ],
      waitingBasis: [{ id: "input", criterionId: "a", kind: "input", sourceRef: "root" }],
    };
    const profile = {
      version: 2,
      enabled: true,
      mode: "enforce",
      enrollment,
      judge: { baseUrl: "https://model.invalid", model: "fake", timeoutMs: 8000, maxEvidenceChars: 2000 },
    };
    writeFileSync(path, JSON.stringify(profile), { mode: 0o600 });
    const rt = createTaskStopRuntime(db, path, () => join(dir, "trace"));
    expect(rt.controller.enabled()).toBe(true);
    const ctx = rt.controller.prepareReview("t", root.seq, "Which subject?");
    const r = rt.controller.recordReview(ctx.ticket.id, {
      decision: "awaiting_input",
      missingIds: ["a"],
      actionableIds: [],
      waitingItems: [{ criterionId: "a", kind: "input", basisRef: "input" }],
      nextStep: "ask subject",
      reason: "missing subject",
      evidenceRefs: [],
      progressProposals: [],
      optionAssessment: "not_needed",
      actionClass: "analysis",
    });
    rt.controller.markCompletedWithTaskOutcome("s", [root.seq], r.id, {
      kind: "posted",
      messageIds: ["1500000000000000002"],
    });
    const answerMeta = {
      ...meta,
      message_id: "1500000000000000003",
      replyReferenceId: "1500000000000000002",
    };
    const answer = recordInbound(db, {
      sessionKey: "s",
      discordMsgId: answerMeta.message_id,
      chatId: "chat",
      threadId: null,
      content: "The subject is local tests",
      meta: answerMeta,
    });
    markDelivered(db, answer.seq);
    expect(rt.controller.status("t")?.status).toBe("awaiting_input");
    writeFileSync(
      path,
      JSON.stringify({ ...profile, control: { action: "resume", inboundSeq: answer.seq, revision: 2 } })
    );
    expect(rt.controller.enabled()).toBe(true);
    expect(rt.controller.status("t")?.status).toBe("active");
    expect(rt.controller.status("t")?.revision).toBe(2);
    const restored = createTaskStopRuntime(db, path, () => join(dir, "trace"));
    expect(restored.controller.enabled()).toBe(true);
    expect(restored.controller.status("t")?.revision).toBe(2);
    const resumed = restored.controller.prepareReview("t", answer.seq, "analysis ready");
    expect(resumed.laterInstructions).toContain("The subject is local tests");
    expect(resumed.ticket.scopeText).toBe("analysis only");
    const revisedMeta = { ...meta, message_id: "1500000000000000004", replyReferenceId: meta.message_id };
    const newRoot = recordInbound(db, {
      sessionKey: "s",
      discordMsgId: revisedMeta.message_id,
      chatId: "chat",
      threadId: null,
      content: "Revise scope to include local checks",
      meta: revisedMeta,
    });
    markDelivered(db, newRoot.seq);
    writeFileSync(
      path,
      JSON.stringify({
        ...profile,
        enrollment: {
          ...enrollment,
          rootSeq: newRoot.seq,
          goal: "analysis plus checks",
          scopeText: "local checks only",
        },
        control: { action: "revise", inboundSeq: newRoot.seq, revision: 3 },
      })
    );
    expect(restored.controller.enabled()).toBe(true);
    expect(restored.controller.status("t")?.revision).toBe(3);
    expect(restored.controller.status("t")?.scopeText).toBe("local checks only");
    const nextReview = restored.controller.prepareReview("t", newRoot.seq, "Which detail?");
    expect(nextReview.ticket.goal).toBe("analysis plus checks");
    const awaiting = restored.controller.recordReview(nextReview.ticket.id, {
      decision: "awaiting_input",
      missingIds: ["a"],
      actionableIds: [],
      waitingItems: [{ criterionId: "a", kind: "input", basisRef: "input" }],
      nextStep: "ask",
      reason: "need detail",
      evidenceRefs: [],
      progressProposals: [],
      optionAssessment: "not_needed",
      actionClass: "analysis",
    });
    restored.controller.markCompletedWithTaskOutcome("s", [newRoot.seq], awaiting.id, {
      kind: "posted",
      messageIds: ["1500000000000000006"],
    });
    const detailMeta = {
      ...meta,
      message_id: "1500000000000000007",
      replyReferenceId: "1500000000000000006",
    };
    const detail = recordInbound(db, {
      sessionKey: "s",
      discordMsgId: detailMeta.message_id,
      chatId: "chat",
      threadId: null,
      content: "Here is the detail",
      meta: detailMeta,
    });
    markDelivered(db, detail.seq);
    restored.controller.noteInbound(detail.seq);
    expect(restored.controller.status("t")?.revision).toBe(4);
    expect(restored.controller.enabled()).toBe(true);
    expect(restored.controller.prepareReview("t", detail.seq, "final answer").ticket.revision).toBe(4);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime enrollment is default-off, requires private scoped profile, and rereads disable", () => {
  const dir = mkdtempSync(join(tmpdir(), "stop-profile-"));
  const db = openInbox(":memory:");
  try {
    const path = join(dir, "profile.json");
    const rt = createTaskStopRuntime(db, path, () => join(dir, "trace"));
    expect(rt.controller.enabled()).toBe(false);
    const meta = {
      source: "discord" as const,
      discordAuthenticated: true,
      chat_id: "chat",
      message_id: "1500000000000000001",
      user: "owner",
      user_id: "o",
      ts: new Date().toISOString(),
      cwd: dir,
    };
    const { seq } = recordInbound(db, {
      sessionKey: "s",
      discordMsgId: meta.message_id,
      chatId: "chat",
      threadId: null,
      content: "answer",
      meta,
    });
    const profile = {
      version: 2,
      enabled: true,
      mode: "shadow",
      enrollment: {
        id: "t",
        rootSeq: seq,
        sessionKey: "s",
        chatId: "chat",
        cwd: dir,
        ownerId: "o",
        goal: "answer",
        scopeText: "analysis",
        acceptance: [
          { id: "a", description: "answer", evidenceKind: "text", dependsOn: [], allowedMilestones: [] },
        ],
      },
      judge: { baseUrl: "https://model.invalid", model: "fake", timeoutMs: 8000, maxEvidenceChars: 2000 },
    };
    writeFileSync(path, JSON.stringify(profile), { mode: 0o600 });
    expect(rt.controller.enabled()).toBe(true);
    expect(rt.controller.status("t")?.status).toBe("active");
    expect(rt.judgeProfile()?.chatId).toBe("chat");
    db.run("DELETE FROM inbox WHERE seq=?", [seq]);
    expect(rt.controller.enabled()).toBe(true);
    expect(rt.controller.status("t")?.goal).toBe("answer");
    chmodSync(path, 0o644);
    expect(rt.controller.enabled()).toBe(false);
    chmodSync(path, 0o600);
    writeFileSync(path, JSON.stringify({ ...profile, enabled: false }));
    expect(rt.controller.enabled()).toBe(false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
