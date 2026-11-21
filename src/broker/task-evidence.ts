import { closeSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";
import type { TaskBinding, TaskRecord, ValidatedEvidence } from "../shim/task-stop-policy";
import type { DeliveryReceipt } from "./inbox";
export interface TaskReceipt {
  taskId: string;
  revision: number;
  criterionId: string;
  observedAt: number;
  sourceRef: string;
  receipt: DeliveryReceipt;
}
const hash = (s: string | Buffer) => createHash("sha256").update(s).digest("hex");
export function collectTaskEvidence(
  task: TaskRecord,
  bindings: TaskBinding[],
  transcriptPath: string,
  receipts: TaskReceipt[]
): ValidatedEvidence[] {
  const evidence: ValidatedEvidence[] = [];
  const seqs = new Set(
    bindings.filter((b) => b.taskId === task.id && b.revision === task.revision).map((b) => b.seq)
  );
  let text = "";
  let fd: number | undefined;
  try {
    fd = openSync(transcriptPath, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, 512 * 1024);
    const b = Buffer.alloc(length);
    const n = readSync(fd, b, 0, length, size - length);
    text = b.toString("utf8", 0, n);
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  let active = false;
  const calls = new Map<string, { command: string; seq: number; cwd?: string }>();
  const latestAttempt = new Map<string, string>();
  let currentSeq = 0;
  for (const line of text.split("\n")) {
    let row: any;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object" || row.isSidechain || row.isCompactSummary) continue;
    const content = row.message?.content;
    const blocks = Array.isArray(content) ? content : [];
    if (row.type === "user" && row.origin?.kind === "channel") {
      active = false;
      calls.clear();
      if (row.origin.server !== "plugin:discord:discord") continue;
      const body =
        typeof content === "string"
          ? content
          : blocks
              .filter((b: any) => b?.type === "text")
              .map((b: any) => b.text)
              .join("\n");
      const tag = body.match(/<channel\s[^>]*>/)?.[0];
      const seq = Number(tag?.match(/inbound_seq="(\d+)"/)?.[1]);
      const chat = tag?.match(/chat_id="([^"]+)"/)?.[1];
      active = seqs.has(seq) && chat === task.chatId;
      currentSeq = seq;
    }
    if (!active) continue;
    for (const block of blocks) {
      if (
        row.type === "assistant" &&
        block?.type === "tool_use" &&
        block.name === "Bash" &&
        typeof block.id === "string" &&
        typeof block.input?.command === "string"
      ) {
        calls.set(block.id, { command: block.input.command, seq: currentSeq, cwd: row.cwd });
        for (const criterion of task.acceptance) {
          if (criterion.evidenceKind !== "local_check" || criterion.check?.command !== block.input.command)
            continue;
          latestAttempt.set(criterion.id, block.id);
          for (let i = evidence.length - 1; i >= 0; i--)
            if (evidence[i]!.criterionId === criterion.id) evidence.splice(i, 1);
        }
      }
      if (row.type !== "user" || block?.type !== "tool_result" || block.is_error === true) continue;
      const call = calls.get(block.tool_use_id);
      if (!call) continue;
      const result = row.toolUseResult;
      if (
        !result ||
        result.interrupted !== false ||
        typeof result.stderr !== "string" ||
        typeof result.stdout !== "string"
      )
        continue;
      const output = result.stdout + "\n" + result.stderr;
      const pass = output.match(/^\s*(\d+) pass\s*$/m);
      const fail = output.match(/^\s*(\d+) fail\s*$/m);
      if (
        !pass ||
        Number(pass[1]) <= 0 ||
        !fail ||
        Number(fail[1]) !== 0 ||
        !/^Ran \d+ tests? across \d+ files?\./m.test(output) ||
        /^\s*[1-9]\d* fail\s*$/m.test(output)
      )
        continue;
      const observedAt = Date.parse(row.timestamp);
      if (!Number.isFinite(observedAt)) continue;
      for (const criterion of task.acceptance) {
        if (
          criterion.evidenceKind !== "local_check" ||
          !criterion.check ||
          criterion.check.command !== call.command ||
          latestAttempt.get(criterion.id) !== block.tool_use_id ||
          !/^bun test(?: [\w./][\w./-]*)+$/.test(call.command)
        )
          continue;
        try {
          const root = realpathSync(task.cwd);
          if (
            !call.cwd ||
            typeof row.cwd !== "string" ||
            realpathSync(call.cwd) !== root ||
            realpathSync(row.cwd) !== root
          )
            continue;
          const testPaths = call.command
            .split(" ")
            .slice(2)
            .map((p) => realpathSync(resolve(root, p)));
          if (
            testPaths.some((p) => {
              const rel = relative(root, p);
              const st = statSync(p);
              return (
                rel.startsWith("..") ||
                isAbsolute(rel) ||
                !st.isFile() ||
                st.mtimeMs > observedAt ||
                st.size > 1024 * 1024
              );
            })
          )
            continue;
          const target = realpathSync(resolve(root, criterion.check.targetPath));
          const rel = relative(root, target);
          if (
            rel.startsWith("..") ||
            isAbsolute(rel) ||
            statSync(target).mtimeMs > observedAt ||
            statSync(target).size > 1024 * 1024
          )
            continue;
          const targetFingerprint = hash(
            JSON.stringify([
              hash(readFileSync(target)),
              ...testPaths.map((p) => [relative(root, p), hash(readFileSync(p))]),
            ])
          );
          const resultFingerprint = hash(
            JSON.stringify({ command: call.command, pass: Number(pass[1]), fail: 0 })
          );
          const id = hash(
            `${task.id}:${task.revision}:${criterion.id}:${targetFingerprint}:${resultFingerprint}`
          );
          if (!evidence.some((e) => e.id === id))
            evidence.push({
              id,
              taskId: task.id,
              revision: task.revision,
              criterionId: criterion.id,
              kind: "local_check",
              sourceRef: `tool:${call.seq}:${block.tool_use_id}`,
              observedAt,
              targetFingerprint,
              resultFingerprint,
              verified: true,
            });
        } catch {}
      }
    }
  }
  for (const r of receipts) {
    const c = task.acceptance.find((c) => c.id === r.criterionId);
    if (
      r.taskId !== task.id ||
      r.revision !== task.revision ||
      c?.evidenceKind !== "external_receipt" ||
      r.receipt.kind !== "posted" ||
      !r.receipt.messageIds.length
    )
      continue;
    const fingerprint = hash(r.receipt.messageIds.join(","));
    evidence.push({
      id: `receipt:${fingerprint}`,
      taskId: task.id,
      revision: task.revision,
      criterionId: c.id,
      kind: "external_receipt",
      sourceRef: r.sourceRef,
      observedAt: r.observedAt,
      targetFingerprint: hash(c.id),
      resultFingerprint: fingerprint,
      verified: true,
    });
  }
  return evidence.slice(-32);
}
