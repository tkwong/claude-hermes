import type { Database } from "bun:sqlite";
import { readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createDeliveryController } from "./delivery-contracts";
import { collectTaskEvidence } from "./task-evidence";
import type { TaskEnrollment, TaskRecord } from "../shim/task-stop-policy";
import type { VerifierProfile } from "../shim/completion-verifier";
interface TaskStopProfile {
  version: 2;
  enabled: boolean;
  mode: "shadow" | "enforce";
  enrollment: TaskEnrollment;
  control?: { action: "resume" | "revise"; inboundSeq: number; revision: number };
  judge: {
    baseUrl: string;
    model: string;
    timeoutMs: number;
    maxEvidenceChars: number;
    keychainService?: string;
  };
}
export function createTaskStopRuntime(
  db: Database,
  path: string,
  transcriptFor: (task: TaskRecord) => string
) {
  let config: TaskStopProfile | undefined;
  function read(): TaskStopProfile | undefined {
    try {
      const st = statSync(path);
      if ((st.mode & 0o777) !== 0o600 || st.size > 65536) return;
      const c = JSON.parse(readFileSync(path, "utf8")) as TaskStopProfile;
      if (
        c.version !== 2 ||
        c.enabled !== true ||
        !["shadow", "enforce"].includes(c.mode) ||
        !c.enrollment ||
        !c.judge
      )
        return;
      if (
        !/^https:\/\//.test(c.judge.baseUrl) ||
        !c.judge.model ||
        c.judge.model.length > 128 ||
        !Number.isInteger(c.judge.timeoutMs) ||
        c.judge.timeoutMs <= 0 ||
        c.judge.timeoutMs > 8000 ||
        !Number.isInteger(c.judge.maxEvidenceChars) ||
        c.judge.maxEvidenceChars <= 0 ||
        c.judge.maxEvidenceChars > 12000
      )
        return;
      if (
        c.judge.keychainService !== undefined &&
        (typeof c.judge.keychainService !== "string" || !c.judge.keychainService.trim())
      )
        return;
      if (
        c.control &&
        (!Number.isSafeInteger(c.control.inboundSeq) ||
          c.control.inboundSeq <= 0 ||
          !Number.isSafeInteger(c.control.revision) ||
          c.control.revision < 2 ||
          !["resume", "revise"].includes(c.control.action))
      )
        return;
      return c;
    } catch {
      return;
    }
  }
  const controller = createDeliveryController(db, {
    enabled: () => {
      config = read();
      if (!config) return false;
      try {
        const task = controller.status(config.enrollment.id);
        const control = config.control;
        if (control) {
          if (!task) throw new Error("control requires existing task");
          if (control.revision === task.revision + 1) {
            if (control.action === "resume") {
              controller.register(config.enrollment);
              controller.resume(task.id, task.revision, control.inboundSeq);
            } else {
              if (config.enrollment.rootSeq !== control.inboundSeq)
                throw new Error("revision must name its approved root");
              controller.revise(task.id, task.revision, config.enrollment);
            }
          } else if (
            control.revision > task.revision ||
            (control.revision === task.revision && control.inboundSeq !== task.lastControlSeq)
          )
            throw new Error("stale task control");
        }
        controller.register(config.enrollment);
        return true;
      } catch {
        return false;
      }
    },
    mode: () => read()?.mode ?? "shadow",
    evidence: (t, b) => collectTaskEvidence(t, b, transcriptFor(t), []),
  });
  function judgeProfile(): (VerifierProfile & { baseUrl: string }) | undefined {
    if (!controller.enabled() || !config) return;
    const c = config;
    return {
      version: 1,
      enabled: true,
      mode: c.mode,
      sessionKey: c.enrollment.sessionKey,
      chatId: c.enrollment.chatId,
      stateRoot: dirname(path),
      ...c.judge,
    };
  }
  return { controller, judgeProfile };
}
