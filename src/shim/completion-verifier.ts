/**
 * Reply Completion Verifier — profile loader, judge contract, and bounded
 * event log for the shim-side completion gate.
 *
 * Task 1 of the reply-completion-verifier feature. Later tasks wire these
 * exports into the reply path; this module has no side effects on import.
 *
 * Design: docs/superpowers/specs/2026-11-01-reply-completion-verifier-design.md
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type VerifierMode = "shadow" | "enforce";
export type VerifierVerdict = "complete" | "incomplete" | "needs_input";

export interface VerifierProfile {
  version: 1;
  enabled: boolean;
  mode: VerifierMode;
  sessionKey: string;
  chatId: string;
  stateRoot: string;
  model: string;
  timeoutMs: number;
  maxEvidenceChars: number;
}

export interface JudgeInput {
  originalGoal: string;
  laterInstructions: string[];
  candidate: string;
  evidenceDigest: string;
  seq: number;
  repairCount: number;
}

export interface Judgment {
  verdict: VerifierVerdict;
  reason: string;
}

export type VerifierErrorCode =
  | "timeout"
  | "transport"
  | "non2xx"
  | "malformed"
  | "candidate_too_large";

export class VerifierError extends Error {
  readonly code: VerifierErrorCode;

  constructor(code: VerifierErrorCode, message: string) {
    super(message);
    this.name = "VerifierError";
    this.code = code;
  }
}

export interface VerifierEvent {
  timestamp: string;
  seq: number;
  mode: VerifierMode;
  verdict: VerifierVerdict | "error";
  reason: string;
  latencyMs: number;
  model: string;
  candidateHash: string;
  repairCount: number;
  errorCode?: string;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Maximum candidate reply length sent to the judge (chars). */
const MAX_CANDIDATE_CHARS = 8_000;

/** Maximum reason length from the judge (chars). */
const MAX_REASON_CHARS = 4_000;

/** Maximum events.ndjson size before rotation (bytes). */
const MAX_EVENTS_FILE_BYTES = 1_048_576; // 1 MB

/** Valid verdict values. */
const VALID_VERDICTS = new Set<string>(["complete", "incomplete", "needs_input"]);

// ---------------------------------------------------------------------------
// System prompt for the judge
// ---------------------------------------------------------------------------

const JUDGE_SYSTEM_PROMPT = `You are a completion verifier. Given the original goal, any later user instructions, a candidate reply, and a bounded evidence digest, judge whether the candidate completes the deliverable.

Return ONLY a JSON object with exactly two fields:
- "verdict": one of "complete", "incomplete", "needs_input"
- "reason": a short explanation (max 4000 characters)

Do not include any other text, markdown formatting, or code fences. Return raw JSON only.`;

// ---------------------------------------------------------------------------
// loadVerifierProfile
// ---------------------------------------------------------------------------

/**
 * Read and validate a completion-verifier profile from disk.
 *
 * Returns `undefined` (bypass) when:
 * - the file does not exist
 * - the file mode is not exactly 0600
 * - the JSON is malformed or missing required fields
 * - `enabled` is false
 * - `sessionKey` or `chatId` does not match exactly
 *
 * The caller's fail-open path treats `undefined` as "no gate for this lane".
 */
export function loadVerifierProfile(
  path: string,
  sessionKey: string,
  chatId: string
): VerifierProfile | undefined {
  let raw: string;
  try {
    const stats = statSync(path);
    // Require exactly 0600 — owner read+write, nothing else
    if ((stats.mode & 0o777) !== 0o600) return undefined;
    raw = readFileSync(path, "utf-8");
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }

  if (!isValidProfile(parsed)) return undefined;

  // Exact lane identity match
  if (parsed.sessionKey !== sessionKey) return undefined;
  if (parsed.chatId !== chatId) return undefined;

  // Disabled profile = bypass
  if (!parsed.enabled) return undefined;

  return parsed;
}

function isValidProfile(obj: unknown): obj is VerifierProfile {
  if (typeof obj !== "object" || obj === null) return false;
  const p = obj as Record<string, unknown>;

  if (p.version !== 1) return false;
  if (typeof p.enabled !== "boolean") return false;
  if (p.mode !== "shadow" && p.mode !== "enforce") return false;
  if (typeof p.sessionKey !== "string" || p.sessionKey.length === 0) return false;
  if (typeof p.chatId !== "string" || p.chatId.length === 0) return false;
  if (typeof p.stateRoot !== "string" || p.stateRoot.length === 0) return false;
  if (typeof p.model !== "string" || p.model.length === 0) return false;
  if (typeof p.timeoutMs !== "number" || p.timeoutMs <= 0) return false;
  if (typeof p.maxEvidenceChars !== "number" || p.maxEvidenceChars <= 0) return false;

  return true;
}

// ---------------------------------------------------------------------------
// judgeCandidate
// ---------------------------------------------------------------------------

/**
 * Send a bounded completion-check to the lane's existing Anthropic-compatible
 * endpoint and parse the structured verdict.
 *
 * All transport, schema, and timeout failures throw `VerifierError` with a
 * typed `code` so the caller's fail-open path can log and proceed.
 *
 * Uses the lane's existing base URL / auth from `env` — never persists
 * credentials.
 */
export async function judgeCandidate(
  input: JudgeInput,
  profile: VerifierProfile,
  env: NodeJS.ProcessEnv
): Promise<Judgment> {
  // Enforce candidate size limit
  if (input.candidate.length > MAX_CANDIDATE_CHARS) {
    throw new VerifierError(
      "candidate_too_large",
      `Candidate length ${input.candidate.length} exceeds limit ${MAX_CANDIDATE_CHARS}`
    );
  }

  // Bound evidence to the profile's limit
  const boundedEvidence = input.evidenceDigest.slice(0, profile.maxEvidenceChars);

  const baseUrl = env.ANTHROPIC_BASE_URL ?? "";
  const token = env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY ?? "";

  if (!baseUrl || !token) {
    throw new VerifierError(
      "transport",
      "Missing ANTHROPIC_BASE_URL or auth token in environment"
    );
  }

  const userMessage = buildUserMessage(input, boundedEvidence);

  const requestBody = {
    model: profile.model,
    max_tokens: 1024,
    system: JUDGE_SYSTEM_PROMPT,
    messages: [{ role: "user", content: userMessage }],
  };

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), profile.timeoutMs);

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });
  } catch (err: unknown) {
    clearTimeout(timeoutId);
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new VerifierError("timeout", `Judge timed out after ${profile.timeoutMs}ms`);
    }
    const message = err instanceof Error ? err.message : String(err);
    throw new VerifierError("transport", `Fetch failed: ${message}`);
  } finally {
    clearTimeout(timeoutId);
  }

  if (!response.ok) {
    throw new VerifierError(
      "non2xx",
      `Judge returned HTTP ${response.status} ${response.statusText}`
    );
  }

  // Parse Anthropic response envelope
  let envelope: unknown;
  try {
    envelope = await response.json();
  } catch {
    throw new VerifierError("malformed", "Judge response body is not valid JSON");
  }

  const text = extractTextContent(envelope);
  if (text === undefined) {
    throw new VerifierError("malformed", "Judge response has no text content block");
  }

  // Parse the judge's JSON verdict
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new VerifierError("malformed", "Judge output is not valid JSON");
  }

  return validateJudgment(parsed);
}

// ---------------------------------------------------------------------------
// appendVerifierEvent
// ---------------------------------------------------------------------------

/**
 * Append a structured event to the local NDJSON event log.
 *
 * - Creates `root` with mode 0700 if it does not exist.
 * - Rotates `events.ndjson` to `events.ndjson.old` when the file exceeds 1 MB.
 * - Never writes candidate or user text — the `VerifierEvent` type structurally
 *   prevents it (only `candidateHash` is recorded).
 */
export function appendVerifierEvent(root: string, event: VerifierEvent): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });

  const eventsFile = join(root, "events.ndjson");

  // Rotate if over size limit
  try {
    const stats = statSync(eventsFile);
    if (stats.size > MAX_EVENTS_FILE_BYTES) {
      renameSync(eventsFile, join(root, "events.ndjson.old"));
    }
  } catch {
    // File doesn't exist yet — that's fine
  }

  const line = JSON.stringify(event) + "\n";
  appendFileSync(eventsFile, line, { mode: 0o600 });
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function buildUserMessage(input: JudgeInput, boundedEvidence: string): string {
  const laterSection =
    input.laterInstructions.length > 0
      ? input.laterInstructions.map((i, idx) => `${idx + 1}. ${i}`).join("\n")
      : "(none)";

  return [
    "## Original Goal",
    input.originalGoal,
    "",
    "## Later User Instructions",
    laterSection,
    "",
    "## Candidate Reply",
    input.candidate,
    "",
    "## Evidence Digest",
    boundedEvidence,
    "",
    `## Seq: ${input.seq} | Repair attempt: ${input.repairCount}`,
  ].join("\n");
}

/** Extract the first text content block from an Anthropic response envelope. */
function extractTextContent(envelope: unknown): string | undefined {
  if (typeof envelope !== "object" || envelope === null) return undefined;
  const e = envelope as Record<string, unknown>;
  if (!Array.isArray(e.content) || e.content.length === 0) return undefined;

  for (const block of e.content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as Record<string, unknown>).type === "text" &&
      typeof (block as Record<string, unknown>).text === "string"
    ) {
      return (block as Record<string, unknown>).text as string;
    }
  }
  return undefined;
}

/** Validate and narrow a parsed JSON value into a `Judgment`. */
function validateJudgment(parsed: unknown): Judgment {
  if (typeof parsed !== "object" || parsed === null) {
    throw new VerifierError("malformed", "Judge output is not an object");
  }

  const obj = parsed as Record<string, unknown>;

  if (typeof obj.verdict !== "string" || !VALID_VERDICTS.has(obj.verdict)) {
    throw new VerifierError("malformed", `Invalid verdict: ${String(obj.verdict)}`);
  }

  if (typeof obj.reason !== "string") {
    throw new VerifierError("malformed", "Missing or non-string reason field");
  }

  if (obj.reason.length > MAX_REASON_CHARS) {
    throw new VerifierError(
      "malformed",
      `Reason length ${obj.reason.length} exceeds limit ${MAX_REASON_CHARS}`
    );
  }

  return {
    verdict: obj.verdict as VerifierVerdict,
    reason: obj.reason,
  };
}
