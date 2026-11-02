import { afterEach, describe, expect, test } from "bun:test";
import {
  type VerifierProfile,
  VerifierError,
  completionGateAction,
  judgeCandidate,
} from "./completion-verifier";
import { completionFixtures } from "./completion-verifier.fixtures";

const originalFetch = globalThis.fetch;
const profile: VerifierProfile = {
  version: 1,
  enabled: true,
  mode: "enforce",
  sessionKey: "eval",
  chatId: "eval",
  stateRoot: "/tmp/unused",
  model: "fake-judge",
  timeoutMs: 20,
  maxEvidenceChars: 2000,
};
const env = {
  ANTHROPIC_BASE_URL: "http://fake-judge.invalid",
  ANTHROPIC_AUTH_TOKEN: "fake-token",
};

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("completion verifier labelled offline evaluation", () => {
  for (const fixture of completionFixtures) {
    test(fixture.name, async () => {
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (fixture.response.kind === "verdict" && fixture.response.delayMs) {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(
              resolve,
              fixture.response.kind === "verdict" ? fixture.response.delayMs : 0
            );
            init?.signal?.addEventListener("abort", () => {
              clearTimeout(timer);
              reject(new DOMException("The operation was aborted.", "AbortError"));
            });
          });
        }
        const text =
          fixture.response.kind === "malformed"
            ? "not valid JSON"
            : JSON.stringify({
                verdict: fixture.response.verdict,
                reason: fixture.response.reason,
              });
        return Response.json({ content: [{ type: "text", text }] });
      }) as typeof globalThis.fetch;

      if (fixture.expected.errorCode) {
        try {
          await judgeCandidate(fixture.input, profile, env);
          expect.unreachable("judge should fail");
        } catch (error) {
          expect(error).toBeInstanceOf(VerifierError);
          expect((error as VerifierError).code).toBe(fixture.expected.errorCode);
        }
        expect(fixture.expected.action).toBe("send");
        return;
      }

      const judgment = await judgeCandidate(fixture.input, profile, env);
      const expectedVerdict = fixture.expected.verdict;
      expect(expectedVerdict).toBeDefined();
      expect(judgment.verdict).toBe(expectedVerdict!);
      const decision = completionGateAction({
        judgment,
        mode: fixture.mode,
        repairCount: fixture.input.repairCount,
        generationChanged: fixture.generationChanged === true,
      });
      expect(decision.action).toBe(fixture.expected.action);
      expect(decision.blocked === true).toBe(fixture.expected.blocked === true);
      expect(decision.repairExhausted === true).toBe(fixture.expected.repairExhausted === true);
      if (fixture.expected.feedbackIncludes) {
        expect(decision.feedback).toContain(fixture.expected.feedbackIncludes);
      }
    });
  }
});
