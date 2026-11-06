import { afterEach, expect, test } from "bun:test";
import { judgeTaskStop, type VerifierProfile } from "./completion-verifier";
import type { ReviewContext } from "./task-stop-policy";
const fetchBefore = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = fetchBefore;
});
const context: ReviewContext = {
  ticket: {
    id: "r",
    taskId: "t",
    seq: 1,
    revision: 1,
    generation: 1,
    candidateHash: "h",
    mode: "enforce",
    continuationCount: 0,
    noProgressCount: 0,
    reviewCount: 0,
    goal: "explain",
    scopeText: "analysis only",
    acceptance: [
      { id: "a", description: "explanation", evidenceKind: "text", dependsOn: [], allowedMilestones: [] },
    ],
  },
  candidate: "explanation",
  laterInstructions: [],
  evidence: [],
  progressLedger: [],
  waitingBasis: [],
};
const profile: VerifierProfile = {
  version: 1,
  enabled: true,
  mode: "shadow",
  sessionKey: "s",
  chatId: "c",
  stateRoot: "/unused",
  model: "fake",
  timeoutMs: 100,
  maxEvidenceChars: 2000,
};
const value = {
  decision: "complete",
  missingIds: [],
  actionableIds: [],
  waitingItems: [],
  nextStep: "",
  reason: "answered",
  evidenceRefs: [],
  progressProposals: [],
  optionAssessment: "not_needed",
  actionClass: "analysis",
};
test("task judge uses pinned task and separate stop schema through existing auth transport", async () => {
  let sent: any;
  globalThis.fetch = (async (_url: any, init: any) => {
    sent = JSON.parse(init.body);
    return Response.json({ content: [{ type: "text", text: JSON.stringify(value) }] });
  }) as unknown as typeof fetch;
  const result = await judgeTaskStop({ context }, profile, {
    ANTHROPIC_BASE_URL: "http://localhost.invalid",
    ANTHROPIC_AUTH_TOKEN: "fake",
  });
  expect(result.decision).toBe("complete");
  expect(sent.messages[0].content).toContain('"goal":"explain"');
  expect(sent.system).toContain("authorized");
});
test("explicit judge endpoint never receives ambient lane credentials", async () => {
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return Response.json({ content: [{ type: "text", text: JSON.stringify(value) }] });
  }) as unknown as typeof fetch;
  await expect(
    judgeTaskStop(
      { context },
      { ...profile, baseUrl: "https://judge.invalid" },
      {
        ANTHROPIC_BASE_URL: "https://lane.invalid",
        ANTHROPIC_AUTH_TOKEN: "lane-secret",
        ANTHROPIC_API_KEY: "lane-key",
      }
    )
  ).rejects.toThrow();
  expect(called).toBe(false);
});

test("explicit task judge keychain credential wins even when lane auth exists", async () => {
  let url = "";
  let authorization = "";
  globalThis.fetch = (async (input: any, init: any) => {
    url = String(input);
    authorization = init.headers.authorization;
    return Response.json({ content: [{ type: "text", text: JSON.stringify(value) }] });
  }) as unknown as typeof fetch;
  await judgeTaskStop(
    { context },
    { ...profile, baseUrl: "https://judge.invalid", keychainService: "judge-credential" },
    { ANTHROPIC_BASE_URL: "https://lane.invalid", ANTHROPIC_AUTH_TOKEN: "lane-secret" },
    () => "judge-secret"
  );
  expect(url).toBe("https://judge.invalid/v1/messages");
  expect(authorization).toBe("Bearer judge-secret");
});

test("invalid task judgments reject rather than count as successful completion", async () => {
  globalThis.fetch = (async () =>
    Response.json({
      content: [{ type: "text", text: JSON.stringify({ ...value, missingIds: ["made-up"] }) }],
    })) as unknown as typeof fetch;
  await expect(
    judgeTaskStop({ context }, profile, {
      ANTHROPIC_BASE_URL: "http://localhost.invalid",
      ANTHROPIC_AUTH_TOKEN: "fake",
    })
  ).rejects.toThrow();
});
