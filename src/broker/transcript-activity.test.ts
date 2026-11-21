import { test, expect } from "bun:test";
import { parsePaneStatus, truncateSurrogateSafe } from "./transcript-activity";
import { watchTranscriptActivity } from "./transcript-activity";

async function waitUntil(pred: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!pred() && Date.now() - start < timeoutMs) await new Promise((r) => setTimeout(r, 5));
}

// ── parsePaneStatus ──────────────────────────────────────────────────────────

test("parsePaneStatus: status only — excludes mode/tip/input lines", () => {
  const pane = [
    "✶ Cogitating… (1m 17s · ↓ 4.9k tokens)",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
    "  ⎿  Tip: something",
  ].join("\n");
  expect(parsePaneStatus(pane)).toBe("✶ Cogitating… (1m 17s · ↓ 4.9k tokens)");
});

test("parsePaneStatus: status + subagent — result contains both", () => {
  const pane = [
    "✶ Cogitating… (1m 17s · ↓ 4.9k tokens)",
    "○ general-purpose Build feed-v2 16s · ↓ 65.2k tokens",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt",
  ].join("\n");
  const result = parsePaneStatus(pane);
  expect(result).not.toBeNull();
  expect(result).toContain("✶ Cogitating… (1m 17s · ↓ 4.9k tokens)");
  expect(result).toContain("general-purpose Build feed-v2 16s");
});

test("parsePaneStatus: early turn — no token count", () => {
  expect(parsePaneStatus("✶ Forging… (4s)")).toBe("✶ Forging… (4s)");
});

test("parsePaneStatus: idle pane — returns null", () => {
  const pane = ["❯ ", "  ⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt"].join("\n");
  expect(parsePaneStatus(pane)).toBeNull();
});

test("parsePaneStatus: literal ... and different spinner normalized to ✶ and …", () => {
  expect(parsePaneStatus("✻ Pondering... (8s · ↓ 1.2k tokens)")).toBe("✶ Pondering… (8s · ↓ 1.2k tokens)");
});

test("parsePaneStatus: two status lines — returns the last (live) one", () => {
  const pane = ["✶ Creating… (2s)", "some other content", "✶ Cogitating… (1m 5s · ↓ 3k tokens)", "❯ "].join(
    "\n"
  );
  expect(parsePaneStatus(pane)).toBe("✶ Cogitating… (1m 5s · ↓ 3k tokens)");
});

test("parsePaneStatus: status-shaped CONVERSATION text without a spinner glyph is ignored (#82)", () => {
  // Claude's own streamed prose below the real status line must not win.
  const pane = [
    "✶ Cogitating… (12s)",
    "The build shows Downloading… (3 files) before it settles.",
    'and the test fixture contains "Pondering... (8s)" as a plain string',
    "❯ ",
  ].join("\n");
  expect(parsePaneStatus(pane)).toBe("✶ Cogitating… (12s)");
});

test("parsePaneStatus: pane with ONLY status-shaped prose (no glyph anywhere) → null (#82)", () => {
  const pane = ["Fetching… (retry 2/4) is what the log said", "❯ "].join("\n");
  expect(parsePaneStatus(pane)).toBeNull();
});

test("parsePaneStatus: dot spinner variant matches (live pane shape)", () => {
  expect(parsePaneStatus("· Boogieing… (44s · thinking some more)")).toBe(
    "✶ Boogieing… (44s · thinking some more)"
  );
});

test("parsePaneStatus: MULTI-WORD verb (compaction) is busy, not idle", () => {
  // Claude Code's compaction status is two words. A single-word-only capture
  // read this pane as IDLE, so a compacting lane showed no activity at all —
  // the user saw a bare "typing…" dot for the whole compaction.
  const pane = ["✳ Compacting conversation… (2m 4s · esc to interrupt)", "❯ "].join("\n");
  expect(parsePaneStatus(pane)).toBe("✶ Compacting conversation… (2m 4s · esc to interrupt)");
});

test("parsePaneStatus: multi-word verb still requires the spinner anchor (#82)", () => {
  const pane = ["the log line read Compacting conversation… (2m 4s) right before it died", "❯ "].join("\n");
  expect(parsePaneStatus(pane)).toBeNull();
});

test("parsePaneStatus: exact Gum mixed-CJK native caption and token output are visible", () => {
  const pane = "· 核對 cutover gate… (26m 18s · ↓ 43.8k tokens)";
  expect(parsePaneStatus(pane)).toBe("✶ 核對 cutover gate… (26m 18s · ↓ 43.8k tokens)");
  expect(parsePaneTokenCounters(parsePaneStatus(pane))).toEqual({ parent: 43800 });
  expect(parsePaneStatus("✶ Checking cutover 狀態… (1s · ↓ 2k tokens)")).toBe(
    "✶ Checking cutover 狀態… (1s · ↓ 2k tokens)"
  );
});

test("parsePaneStatus: issue-number caption replaces an older visible spinner", () => {
  const pane = [
    "✶ Deliberating… (2m 40s · ↓ 5.6k tokens)",
    "· 修正同驗收 #98 ACL 解析… (7m 29s · ↓ 17.6k tokens)",
  ].join("\n");
  expect(parsePaneStatus(pane)).toBe("✶ 修正同驗收 #98 ACL 解析… (7m 29s · ↓ 17.6k tokens)");
  expect(parsePaneTokenCounters(parsePaneStatus(pane))).toEqual({ parent: 17600 });
});

test("activity watcher updates from the old caption to issue-number progress", async () => {
  let pane = "✶ Deliberating… (2m 40s · ↓ 5.6k tokens)";
  const posted: string[] = [];
  const watcher = watchTranscriptActivity({
    readActivity: () => parsePaneStatus(pane),
    postActivity: (text) => posted.push(text),
    pollMs: 5,
  });
  try {
    await waitUntil(() => posted.length === 1);
    expect(posted).toHaveLength(1);
    pane += "\n· 修正同驗收 #98 ACL 解析… (7m 29s · ↓ 17.6k tokens)";
    await waitUntil(() => posted.length === 2);
    expect(posted[1]).toBe("✶ 修正同驗收 #98 ACL 解析… (7m 29s · ↓ 17.6k tokens)");
  } finally {
    watcher.stop();
  }
});

test("parsePaneStatus: CJK captions still require a native glyph, bounded caption and elapsed format", () => {
  for (const pane of [
    "核對 cutover gate… (26m 18s · ↓ 43.8k tokens)",
    '"· 核對 cutover gate… (26m 18s · ↓ 43.8k tokens)"',
    "The pane said · 核對 cutover gate… (26m 18s · ↓ 43.8k tokens)",
    `· ${"核對".repeat(50)}… (26m 18s · ↓ 43.8k tokens)`,
    "· 核對 cutover gate… (not a native elapsed field)",
    "✶ Checking cutover… (not a native elapsed field)",
  ])
    expect(parsePaneStatus(pane)).toBeNull();
});

test("parsePaneStatus: multi-word verb stops at the ellipsis, not at prose", () => {
  // Only lowercase continuation words belong to the verb phrase; the capture
  // must not run past the ellipsis into the parenthetical.
  expect(parsePaneStatus("✶ Running background tasks… (17s)")).toBe("✶ Running background tasks… (17s)");
});

test("parsePaneStatus: subagent running >1h (Nh Nm form) stays in the tree (#82)", () => {
  const pane = [
    "✶ Cogitating… (1h 2m · ↓ 4.9k tokens)",
    "○ general-purpose Long migration 1h 12m · ↓ 900k tokens",
    "❯ ",
  ].join("\n");
  const result = parsePaneStatus(pane);
  expect(result).toContain("Long migration 1h 12m");
});

test("parsePaneStatus: subagents running with NO main status line → busy, not null (#64 SLA gap)", () => {
  // A lane whose main loop has YIELDED to await a background Agent shows the
  // subagent tree but NO "✶ Verb… (elapsed)" main status line. It is still busy
  // (waiting on the agent), not wedged — the reply-SLA must treat it as busy
  // (this is exactly the gap that let the SLA recycle-kill a #64-fix subagent
  // 2026-07-05: parsePaneStatus returned null when only subagents were visible).
  const pane = [
    "  ⎿  done reading",
    "○ general-purpose Reading start.ts feed wiring 59s · ↓ 71.6k tokens",
    "○ general-purpose Sizing broker source files 43s · ↓ 40.9k tokens",
    "",
    "❯ ",
    "  ⏵⏵ bypass permissions on",
  ].join("\n");
  const result = parsePaneStatus(pane);
  expect(result).not.toBeNull();
  expect(result).toContain("general-purpose Reading start.ts feed wiring 59s");
});

// ── truncateSurrogateSafe ────────────────────────────────────────────────────

test("truncateSurrogateSafe never splits a surrogate pair at the boundary (#82)", () => {
  const s = "a".repeat(599) + "😀"; // 😀 = surrogate pair straddling index 600
  const cut = truncateSurrogateSafe(s, 600);
  expect(cut.length).toBe(599); // dropped the whole pair, not half of it
  expect(cut).toBe("a".repeat(599));
  // well-formed check: no lone surrogates
  expect(() => encodeURIComponent(cut)).not.toThrow();
  // short strings pass through untouched
  expect(truncateSurrogateSafe("abc", 600)).toBe("abc");
});

// ── watchTranscriptActivity ──────────────────────────────────────────────────

test("watchTranscriptActivity posts only on change, stops cleanly", async () => {
  const posts: string[] = [];
  let activity: string | null = "Bash";
  const w = watchTranscriptActivity({
    readActivity: () => activity,
    postActivity: (t) => posts.push(t),
    pollMs: 5,
  });
  await waitUntil(() => posts.length >= 1); // a few ticks, same value → ONE post
  expect(posts).toEqual(["Bash"]);
  activity = "Read x.ts";
  await waitUntil(() => posts.length >= 2); // changed → another post
  expect(posts).toEqual(["Bash", "Read x.ts"]);
  activity = null; // null → no post, keeps last
  await new Promise((r) => setTimeout(r, 30));
  expect(posts).toEqual(["Bash", "Read x.ts"]);
  w.stop();
  const n = posts.length;
  activity = "Edit y.ts";
  await new Promise((r) => setTimeout(r, 30)); // stopped → no further posts
  expect(posts.length).toBe(n);
});

// ── parseContextPct (context-relief spec 2026-08-05) ─────────────────────────
// Fixtures captured from LIVE hermes lane panes on 2026-08-05 — the footer line
// is `  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent  NN% context used`.

import { parseContextPct } from "./transcript-activity";

test("parseContextPct: real footer fixture (93%) parses", () => {
  const pane = [
    "  go(或改字眼)先至真正發個 draft 俾 Norman。",
    "✻ Sautéed for 1m 26s",
    "────────────────────────────────────────────────────────────────────────────────",
    "❯ go 發俾 Norman",
    "────────────────────────────────────────────────────────────────────────────────",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent   93% context used",
  ].join("\n");
  expect(parseContextPct(pane)).toBe(93);
});

test("parseContextPct: real footer fixture (100%) parses", () => {
  const pane = [
    "✻ Churned for 1m 52s",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent  100% context used",
  ].join("\n");
  expect(parseContextPct(pane)).toBe(100);
});

test("parseContextPct: footer without the percentage (low context) → null", () => {
  const pane = [
    "✻ Cooked for 1m 26s",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
    "                                        new task? /clear to save 133.6k tokens",
  ].join("\n");
  expect(parseContextPct(pane)).toBeNull();
});

test("parseContextPct: trailing-text variant ('100% context used · /model …') parses", () => {
  const pane = ["❯ ", "  100% context used · /model to change model"].join("\n");
  expect(parseContextPct(pane)).toBe(100);
});

test("parseContextPct: the string in CHAT PROSE above the pane tail is ignored", () => {
  const pane = [
    "  我頭先講過 88% context used 呢個字眼只係例子。",
    "  more chat",
    "  more chat",
    "  more chat",
    "  more chat",
    "  more chat",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
  ].join("\n");
  expect(parseContextPct(pane)).toBeNull();
});

test("parseContextPct: an out-of-range render (>100) is rejected → null", () => {
  expect(parseContextPct("❯ \n  999% context used")).toBeNull();
});

test("parseContextPct: empty pane → null", () => {
  expect(parseContextPct("")).toBeNull();
});

// The SECOND footer wording. Captured from five LIVE lanes on 2026-08-11 — every
// one of them renders `NN% until auto-compact` on its own trailing line, and NOT
// `NN% context used`. Missing this form is why the context-relief cycle (spec
// 2026-08-05) had never once fired: parseContextPct returned null forever, so the
// trigger's contextPct gate could never be met. It counts DOWN (remaining), so the
// used percentage is 100 − N.

test("parseContextPct: the 'N% until auto-compact' footer form parses as 100−N", () => {
  const pane = [
    "  一段普通嘅回覆文字。",
    "✻ Cooked for 11m 17s",
    "────────────────────────────────────────────────────────────────────────────────",
    "❯ ",
    "────────────────────────────────────────────────────────────────────────────────",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
    "                                                         2% until auto-compact",
  ].join("\n");
  expect(parseContextPct(pane)).toBe(98);
});

test("parseContextPct: '0% until auto-compact' (live fixture) → 100", () => {
  const pane = [
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
    "                                                         0% until auto-compact",
  ].join("\n");
  expect(parseContextPct(pane)).toBe(100);
});

test("parseContextPct: '12% until auto-compact' (live fixture) → 88", () => {
  const pane = ["❯ ", "                                                        12% until auto-compact"].join(
    "\n"
  );
  expect(parseContextPct(pane)).toBe(88);
});

test("parseContextPct: an out-of-range auto-compact render (>100) is rejected → null", () => {
  expect(parseContextPct("❯ \n  999% until auto-compact")).toBeNull();
});

test("parseContextPct: the auto-compact wording in CHAT PROSE above the tail is ignored", () => {
  const pane = [
    "  我頭先講過 2% until auto-compact 呢個字眼只係例子。",
    "  more chat",
    "  more chat",
    "  more chat",
    "  more chat",
    "  more chat",
    "❯ ",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
  ].join("\n");
  expect(parseContextPct(pane)).toBeNull();
});

// ── paneUpstreamBlock (lane-level failover, task B 2026-08-09) ────────────────
// An upstream-blocked lane renders NO spinner, so parsePaneStatus says idle and
// the reply-SLA recycles it — which cannot fix a 429 or an expired token, so the
// lane burns its recycle budget and goes mute. These fixtures are the renderings
// we have actually seen (cliproxy 429 + the 2026-07-17 OAuth expiry).

import { paneUpstreamBlock } from "./transcript-activity";

test("paneUpstreamBlock: the cliproxy 429 that broke the fleet → rate-limit", () => {
  const pane = [
    "  ⏺ 開始睇 supplier sync",
    "  ⎿  API Error: Request rejected (429) · All credentials for model claude-fable-5 are cooling down via provider claude",
    "❯ ",
  ].join("\n");
  const hit = paneUpstreamBlock(pane);
  expect(hit?.kind).toBe("rate-limit");
  expect(hit?.line).toContain("429");
  expect(hit?.cooldownModel).toBe("claude-fable-5");
  expect(hit?.cooldownProvider).toBe("claude");
});

test("paneUpstreamBlock: the 2026/10/04 render (provider + last error, wrapped at 80 cols) → provider claude", () => {
  const pane = [
    "  ⎿  API Error: Request rejected (429) · All credentials for model claude-opus-5-5 are",
    "     cooling down via provider claude (last error: rate_limit_error: …)",
    "❯ ",
  ].join("\n");
  const hit = paneUpstreamBlock(pane);
  expect(hit?.cooldownModel).toBe("claude-opus-5-5");
  expect(hit?.cooldownProvider).toBe("claude");
});

test("paneUpstreamBlock: a cooldown render with no provider leaves cooldownProvider unset", () => {
  const hit = paneUpstreamBlock(
    "  ⎿  API Error: Request rejected (429) · All credentials for model claude-opus-5 are cooling down\n❯ "
  );
  expect(hit?.cooldownModel).toBe("claude-opus-5");
  expect(hit?.cooldownProvider).toBeUndefined();
});

test("paneUpstreamBlock: Anthropic's own limit banner → rate-limit (no Error: prefix)", () => {
  expect(paneUpstreamBlock("  Claude usage limit reached. Resets at 3pm.\n❯ ")?.kind).toBe("rate-limit");
  expect(paneUpstreamBlock("  You've hit your limit · out of extra usage\n❯ ")?.kind).toBe("rate-limit");
  expect(paneUpstreamBlock("  5-hour limit reached ∙ resets 3pm\n❯ ")?.kind).toBe("rate-limit");
});

test("paneUpstreamBlock: the 2026-07-17 OAuth expiry rendering → auth", () => {
  expect(paneUpstreamBlock("  Not logged in · run /login\n❯ ")?.kind).toBe("auth");
  expect(paneUpstreamBlock("  ⎿  Error: authentication_error\n❯ ")?.kind).toBe("auth");
});

test("paneUpstreamBlock: a generic 429/rate_limit mention on a NON-error line is ignored", () => {
  // This lane is editing the rate-limit code, not hitting a rate limit.
  const pane = [
    "  ⏺ Update(src/runner.ts)",
    "  ⎿  const RATE_LIMIT_PATTERN = /rate_limit_error|too many requests/i;",
    "  ⏺ 加咗 429 detection,跑晒 5 個 test",
    "❯ ",
  ].join("\n");
  expect(paneUpstreamBlock(pane)).toBeNull();
});

test("paneUpstreamBlock: a block scrolled ABOVE the pane tail is ignored", () => {
  const pane = [
    "  ⎿  API Error: Request rejected (429) · cooling down",
    ...Array.from({ length: 14 }, (_, i) => `  ⏺ later work line ${i}`),
    "❯ ",
  ].join("\n");
  expect(paneUpstreamBlock(pane)).toBeNull();
});

test("paneUpstreamBlock: ordinary idle pane / empty pane → null", () => {
  expect(paneUpstreamBlock("❯ \n  ⏵⏵ bypass permissions on (shift+tab to cycle)")).toBeNull();
  expect(paneUpstreamBlock("")).toBeNull();
});

// cliproxy model_cooldown (2026-09-23): the cooled model is what the sweep hops
// away from, so it must survive the 80-col wrap every lane pane actually has.
test("paneUpstreamBlock: cliproxy model_cooldown names the cooled model, single line", () => {
  const hit = paneUpstreamBlock(
    "  ⎿  API Error: Request rejected (429) · All credentials for model claude-fable-5 are cooling down via provider claude\n❯ "
  );
  expect(hit?.kind).toBe("rate-limit");
  expect(hit?.cooldownModel).toBe("claude-fable-5");
});

test("paneUpstreamBlock: cliproxy model_cooldown wrapped at 80 cols still names the model", () => {
  const pane = [
    "  ⏺ working",
    "  ⎿  API Error: Request rejected (429) · All credentials for model",
    "     Claude-Opus-5-5 are cooling down via provider claude",
    "❯ ",
  ].join("\n");
  const hit = paneUpstreamBlock(pane);
  expect(hit?.kind).toBe("rate-limit");
  expect(hit?.line).toContain("429");
  expect(hit?.cooldownModel).toBe("claude-opus-5-5");
});

// The render live lanes actually show (Air daemon.log, 2026-09-23: 274 holds
// matched exactly this first line): the model id wrapped onto the next line, and
// cliproxy's "(last error: …)" suffix trailing after it.
test("paneUpstreamBlock: cliproxy model_cooldown as a live lane renders it", () => {
  const pane = [
    "⏺ API Error: Request rejected (429) · All credentials for model",
    "  claude-opus-5 are cooling down via provider claude (last error:",
    "  rate_limit_error: This request would exceed your account's rate limit.",
    "  Please try again later.)",
    "❯ ",
  ].join("\n");
  const hit = paneUpstreamBlock(pane);
  expect(hit?.kind).toBe("rate-limit");
  expect(hit?.line).toBe("⏺ API Error: Request rejected (429) · All credentials for model");
  expect(hit?.cooldownModel).toBe("claude-opus-5");
});

test("paneUpstreamBlock: a 429 that is not a model cooldown carries no cooldownModel", () => {
  expect(
    paneUpstreamBlock("  ⎿  API Error: Request rejected (429) · slow down\n❯ ")?.cooldownModel
  ).toBeUndefined();
  expect(
    paneUpstreamBlock("  You've hit your limit · out of extra usage\n❯ ")?.cooldownModel
  ).toBeUndefined();
  // cliproxy's wording when the request carried no model names nothing to hop away from.
  const noModel = paneUpstreamBlock(
    "  ⎿  API Error: Request rejected (429) · All credentials for model requested model are cooling down\n❯ "
  );
  expect(noModel?.kind).toBe("rate-limit");
  expect(noModel?.cooldownModel).toBeUndefined();
});

test("paneUpstreamBlock: auth blocks never carry a cooldownModel", () => {
  const auth = paneUpstreamBlock("  ⎿  Error: authentication_error\n❯ ");
  expect(auth?.kind).toBe("auth");
  expect(auth?.cooldownModel).toBeUndefined();
  const expired = paneUpstreamBlock("  Not logged in · run /login\n❯ ");
  expect(expired?.kind).toBe("auth");
  expect(expired?.cooldownModel).toBeUndefined();
});

// ── cliproxy 503 auth_unavailable (2026-09-26) ───────────────────────────────
// "no auth available (providers=claude)": the proxy holds no usable credential for
// that provider at all. Read as "unknown" until the mini hit it live 2026/09/26;
// the sweep hops a lane off Claude on providers=claude (sessions.ts modelHop).

test("paneUpstreamBlock: cliproxy 503 auth_unavailable (live wrapped render) is no-auth, providers=claude", () => {
  const hit = paneUpstreamBlock(
    "  ⏺ API Error: 503 auth_unavailable: no auth available (providers=claude,\n     model=claude-opus-5-5)\n❯ "
  );
  expect(hit?.kind).toBe("no-auth");
  expect(hit?.noAuthProviders).toEqual(["claude"]);
  expect(hit?.cooldownModel).toBeUndefined();
  expect(hit?.line).toBe("⏺ API Error: 503 auth_unavailable: no auth available (providers=claude,");
});

test("paneUpstreamBlock: auth_unavailable on one line, no model= tail", () => {
  const hit = paneUpstreamBlock(
    "  ⎿  API Error: 503 auth_unavailable: no auth available (providers=claude)\n❯ "
  );
  expect(hit?.kind).toBe("no-auth");
  expect(hit?.noAuthProviders).toEqual(["claude"]);
});

test("paneUpstreamBlock: auth_unavailable lists every provider it names, and stops at model=", () => {
  const hit = paneUpstreamBlock(
    "  ⎿  API Error: 503 auth_unavailable: no auth available (providers=Claude, codex, model=x)\n❯ "
  );
  expect(hit?.kind).toBe("no-auth");
  expect(hit?.noAuthProviders).toEqual(["claude", "codex"]);
});

test("paneUpstreamBlock: a wrap inside the provider name never reads as claude", () => {
  const hit = paneUpstreamBlock(
    "  ⎿  API Error: 503 auth_unavailable: no auth available (providers=cla\n     ude, model=claude-opus-5)\n❯ "
  );
  expect(hit?.kind).toBe("no-auth");
  expect(hit?.noAuthProviders).not.toEqual(["claude"]);
});

test("paneUpstreamBlock: auth_unavailable in ordinary prose is not a block", () => {
  expect(
    paneUpstreamBlock("  cliproxy said no auth available (providers=claude) earlier today\n❯ ")
  ).toBeNull();
});

// ── OpenAI stream drop (2026-10-15) ───────────────────────────────────────────
// The GPT backend behind cliproxy closed the SSE stream mid-answer. Read as
// "unknown" until now, so every OpenAI hiccup posted "⚠️ 唔認得嘅 error".

test("paneUpstreamBlock: OpenAI stream drop (live wrapped render) is stream-drop", () => {
  const hit = paneUpstreamBlock(
    "  ⏺ API Error: stream error: stream disconnected before completion: stream\n    closed before response.completed\n❯ "
  );
  expect(hit?.kind).toBe("stream-drop");
  expect(hit?.line).toBe("⏺ API Error: stream error: stream disconnected before completion: stream");
});

test("paneUpstreamBlock: OpenAI stream drop rendered on one line is stream-drop", () => {
  const hit = paneUpstreamBlock("  ⎿  API Error: stream error: stream closed before response.completed\n❯ ");
  expect(hit?.kind).toBe("stream-drop");
});

test("paneUpstreamBlock: a stream drop in ordinary prose is not a block", () => {
  expect(
    paneUpstreamBlock("  earlier the stream disconnected before completion, then recovered\n❯ ")
  ).toBeNull();
});

test("paneUpstreamBlock: other kinds never carry noAuthProviders", () => {
  expect(paneUpstreamBlock("  ⎿  Error: authentication_error\n❯ ")?.noAuthProviders).toBeUndefined();
  expect(
    paneUpstreamBlock(
      "  ⎿  API Error: Request rejected (429) · All credentials for model claude-opus-5 are cooling down via provider claude\n❯ "
    )?.noAuthProviders
  ).toBeUndefined();
});

// ── paneAutocompactThrash (context-relief item 2, 2026-08-13) ─────────────────
// Claude Code trips its own autocompact circuit-breaker when the context refills
// to the limit within 3 turns of a compact, 3 times running. The lane then just
// keeps compacting: it writes transcript the whole time (so idleSince never
// ages) and renders "✳ Compacting conversation…" (so parsePaneStatus says busy),
// which means every cheap guard in the relief cycle holds and relief never
// fires. Detecting the banner is what lets the sweep bypass those two gates.
//
// The banner is ONE flat ~250-char string constant in the CLI binary with no box
// glyphs of its own — the TUI wraps it at render time — so these fixtures model
// the WRAPPED rendering and the detector must anchor on the short prefix.

import { paneAutocompactThrash } from "./transcript-activity";

test("paneAutocompactThrash: the wrapped banner in the pane tail → hit", () => {
  const pane = [
    "  ⏺ Read(docs/big-report.md)",
    "  ⎿  Read 4210 lines",
    "  ⎿  Autocompact is thrashing: the context refilled to the limit within 3 turns of the previous",
    "     compact, 3 times in a row. A file being read or a tool output is likely too large for the",
    "     context window. Try reading in smaller chunks, or use /clear to start fresh.",
    "❯ ",
  ].join("\n");
  const hit = paneAutocompactThrash(pane);
  expect(hit?.line).toContain("Autocompact is thrashing");
});

test("paneAutocompactThrash: the banner with no glyph prefix at all → hit", () => {
  expect(paneAutocompactThrash("Autocompact is thrashing: the context refilled\n❯ ")?.line).toContain(
    "Autocompact is thrashing"
  );
});

test("paneAutocompactThrash: a lane merely SAYING 'thrashing' is ignored", () => {
  // This lane is discussing compaction, not thrashing.
  const pane = ["  ⏺ 個 lane compact 到黐線,好似 thrashing 咁", "  ⏺ autocompact 行咗 3 次", "❯ "].join("\n");
  expect(paneAutocompactThrash(pane)).toBeNull();
});

test("paneAutocompactThrash: a banner scrolled ABOVE the pane tail is ignored", () => {
  const pane = [
    "  ⎿  Autocompact is thrashing: the context refilled to the limit within 3 turns",
    ...Array.from({ length: 34 }, (_, i) => `  ⏺ later work line ${i}`),
    "❯ ",
  ].join("\n");
  expect(paneAutocompactThrash(pane)).toBeNull();
});

// Regression guard for the tail-window margin (2026-08-14). This is the pane
// captured verbatim off the stuck lane in the root-cause evidence doc, footer
// and all. Only its FIRST line carries the match phrase, and it sits 10
// non-empty lines from the bottom — under the old 12-line bound the detector
// cleared it by two lines, so any extra composer or footer row would have
// silently blinded the SLA thrash hold and handed the lane back to the recycler.
test("paneAutocompactThrash: the REAL captured pane, footer and all → hit", () => {
  const pane = [
    "⏺ Autocompact is thrashing: the context refilled to the limit within 3 turns of",
    "  the previous compact, 3 times in a row. A file being read or a tool output is",
    "  likely too large for the context window. Try reading in smaller chunks, or use",
    "  /clear to start fresh.",
    "",
    "✻ Sautéed for 11m 42s",
    "────────────────────────────────────────",
    "❯",
    "────────────────────────────────────────",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
    "                                       0% until auto-compact",
  ].join("\n");
  expect(paneAutocompactThrash(pane)?.line).toContain("Autocompact is thrashing");
});

// Same pane, but the operator has queued a few lines into the composer — the
// exact drift that the old bound could not absorb.
test("paneAutocompactThrash: still a hit with a multi-line composer below the banner", () => {
  const pane = [
    "⏺ Autocompact is thrashing: the context refilled to the limit within 3 turns of",
    "  the previous compact, 3 times in a row. A file being read or a tool output is",
    "  likely too large for the context window. Try reading in smaller chunks, or use",
    "  /clear to start fresh.",
    "",
    "✻ Sautéed for 11m 42s",
    "────────────────────────────────────────",
    "❯ 幫我睇下個 lane 做成點",
    "  仲有頭先 telegram 個 prune",
    "  同埋記住唔好 git add -A",
    "  搞掂即刻同我講",
    "────────────────────────────────────────",
    "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← 1 agent",
    "                                       0% until auto-compact",
  ].join("\n");
  expect(paneAutocompactThrash(pane)?.line).toContain("Autocompact is thrashing");
});

test("paneAutocompactThrash: ordinary idle pane / empty pane → null", () => {
  expect(paneAutocompactThrash("❯ \n  ⏵⏵ bypass permissions on (shift+tab to cycle)")).toBeNull();
  expect(paneAutocompactThrash("")).toBeNull();
});

// ── panePolicyRefusal (2026-09-28) ────────────────────────────────────────────
// A third party posted credentials into #alpha-capture; every turn after that
// came back as the usage-policy refusal, and neither a recycle nor a restart nor
// a plain reset could get the lane out (the poisoned row replays). The fixture
// is the mini pane captured that day from the refusal down, footer and all, at
// the lane's 80 columns. The inbound content above it is deliberately not kept.

import { panePolicyRefusal } from "./transcript-activity";

const REAL_REFUSAL_PANE = [
  "⏺ API Error: Claude Code is unable to respond to this request, which",
  "  appears to violate our Usage Policy",
  "  (https://www.anthropic.com/legal/aup). This request triggered",
  "  restrictions on violative cyber content and was blocked under",
  "  Anthropic's Usage Policy. To learn more, see https://platform.claude.c",
  "  om/docs/en/build-with-claude/refusals-and-fallback. Please double",
  "  press esc to edit your last message or start a new session for Claude",
  "  Code to assist with a different task.",
  "",
  "✻ Sautéed for 2s",
  "",
  "────────────────────────────────────────────────────────────────────────────────",
  "❯ ",
  "────────────────────────────────────────────────────────────────────────────────",
  "  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents",
  "                                                             100% context used",
].join("\n");

test("panePolicyRefusal: the REAL captured pane, footer and all → hit", () => {
  expect(panePolicyRefusal(REAL_REFUSAL_PANE)?.line).toStartWith("⏺ API Error: Claude Code is unable");
});

// Why this needs its own detector: the refusal's first line sits 14 non-empty
// lines from the bottom, outside the 12-line upstream-block tail, so the older
// scan never saw it and the SLA nudged and recycled the lane instead.
test("panePolicyRefusal: the real pane is invisible to paneUpstreamBlock", () => {
  expect(paneUpstreamBlock(REAL_REFUSAL_PANE)).toBeNull();
});

test("panePolicyRefusal: a wide pane that renders the refusal on one line → hit", () => {
  const pane = [
    "⏺ API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup).",
    "",
    "❯ ",
  ].join("\n");
  expect(panePolicyRefusal(pane)?.line).toContain("violate our Usage Policy");
});

test("panePolicyRefusal: a refusal the lane has since moved past → null", () => {
  const pane = [
    ...REAL_REFUSAL_PANE.split("\n").slice(0, 8),
    "",
    "⏺ Bash(git status --porcelain)",
    "  ⎿  (No content)",
    "❯ ",
  ].join("\n");
  expect(panePolicyRefusal(pane)).toBeNull();
});

test("panePolicyRefusal: a lane QUOTING the text is ignored", () => {
  // Source code and prose about the refusal — the latest bullet is not an error.
  const source = [
    "⏺ Read(src/broker/transcript-activity.ts)",
    '  ⎿  const RE = /violate our usage policy/i; // "API Error: … violate our Usage Policy"',
    "❯ ",
  ].join("\n");
  expect(panePolicyRefusal(source)).toBeNull();
  const prose = [
    "⏺ 個 lane 出咗 API Error, which appears to violate our Usage Policy — 要 /reset",
    "❯ ",
  ].join("\n");
  expect(panePolicyRefusal(prose)).toBeNull();
});

test("panePolicyRefusal: an unrelated API error → null (left to paneUpstreamBlock)", () => {
  const pane = [
    "⏺ API Error: Repeated 529 Overloaded errors. The API is at capacity — try again later.",
    "❯ ",
  ].join("\n");
  expect(panePolicyRefusal(pane)).toBeNull();
});

test("panePolicyRefusal: ordinary idle pane / empty pane → null", () => {
  expect(panePolicyRefusal("❯ \n  ⏵⏵ bypass permissions on (shift+tab to cycle)")).toBeNull();
  expect(panePolicyRefusal("")).toBeNull();
});

// ---------------------------------------------------------------------------
// lastAssistantTextMs — the reply-SLA's honest "did claude answer?" probe.
//
// Fixtures below copy the shapes off a real 2.6 MB lane transcript (2026-08-14),
// where the census was: 178 attachment, 138 assistant+tool_use, 137 user+
// tool_result, 91 assistant+thinking, 162 mode/last-prompt/permission-mode
// bookkeeping and 11 isCompactSummary rows — against only 22 main-chain
// assistant rows that actually carried text. Every one of those non-text rows
// bumps the file mtime, which is exactly why the mtime cannot answer this
// question.

import { lastActualWorkMs, lastAssistantTextMs, parsePaneTokenCounters } from "./transcript-activity";

const T1 = "2026-08-14T02:00:00.000Z";
const T2 = "2026-08-14T03:00:00.000Z";

const rowAssistantText = (ts: string, text = "搞掂,已經 deploy 咗") =>
  JSON.stringify({
    parentUuid: "0d329a6c",
    isSidechain: false,
    type: "assistant",
    timestamp: ts,
    message: { role: "assistant", content: [{ type: "text", text }] },
  });

const rowToolUse = (ts: string) =>
  JSON.stringify({
    isSidechain: false,
    type: "assistant",
    timestamp: ts,
    message: { role: "assistant", content: [{ type: "tool_use", name: "Read", input: {} }] },
  });

const rowThinking = (ts: string) =>
  JSON.stringify({
    isSidechain: false,
    type: "assistant",
    timestamp: ts,
    message: { role: "assistant", content: [{ type: "thinking", thinking: "諗緊" }] },
  });

// Verbatim shape of a real autocompact row: type "user", content a bare string.
const rowCompactSummary = (ts: string) =>
  JSON.stringify({
    isSidechain: false,
    type: "user",
    isCompactSummary: true,
    isVisibleInTranscriptOnly: true,
    timestamp: ts,
    message: { role: "user", content: "This session is being continued from…" },
  });

test("lastAssistantTextMs: a main-chain assistant text row → its timestamp", () => {
  expect(lastAssistantTextMs(rowAssistantText(T1))).toBe(Date.parse(T1));
});

test("lastAssistantTextMs: returns the NEWEST text row, not the first one seen", () => {
  const jsonl = [rowAssistantText(T1), rowToolUse(T2), rowAssistantText(T2)].join("\n");
  expect(lastAssistantTextMs(jsonl)).toBe(Date.parse(T2));
});

// The whole point of the change: an autocompact writes rows (and so bumps the
// mtime) while producing nothing the user could read.
test("lastAssistantTextMs: a compact-summary row does NOT count as an answer", () => {
  expect(lastAssistantTextMs(rowCompactSummary(T2))).toBeNull();
});

test("lastAssistantTextMs: prose at T1 then a compact at T2 → still T1", () => {
  const jsonl = [rowAssistantText(T1), rowCompactSummary(T2)].join("\n");
  expect(lastAssistantTextMs(jsonl)).toBe(Date.parse(T1));
});

// tool_use / thinking rows are the lane WORKING — that is the busy-defer arm's
// job, and counting them here would rebuild the false positive being removed.
test("lastAssistantTextMs: tool_use-only and thinking-only rows → null", () => {
  expect(lastAssistantTextMs([rowToolUse(T1), rowThinking(T2)].join("\n"))).toBeNull();
});

test("lastAssistantTextMs: an empty / whitespace text block does not count", () => {
  expect(lastAssistantTextMs(rowAssistantText(T1, "   "))).toBeNull();
});

// A subagent writing prose into its own branch is not the lane replying.
test("lastAssistantTextMs: sidechain prose is ignored", () => {
  const side = JSON.stringify({
    isSidechain: true,
    type: "assistant",
    timestamp: T2,
    message: { role: "assistant", content: [{ type: "text", text: "subagent 報告" }] },
  });
  expect(lastAssistantTextMs([rowAssistantText(T1), side].join("\n"))).toBe(Date.parse(T1));
});

// The caller tail-reads from a byte offset, so line 1 is normally a fragment and
// the last line can be half-flushed. Neither may throw, and neither may blind
// the scan to the good rows in between.
test("lastAssistantTextMs: truncated head and tail fragments are skipped", () => {
  const jsonl = ['ail":"broken","typ', rowAssistantText(T1), '{"type":"assistant","time'].join("\n");
  expect(lastAssistantTextMs(jsonl)).toBe(Date.parse(T1));
});

test("lastAssistantTextMs: empty input / no qualifying row → null", () => {
  expect(lastAssistantTextMs("")).toBeNull();
  expect(lastAssistantTextMs("\n\n")).toBeNull();
  expect(lastAssistantTextMs(JSON.stringify({ type: "system", timestamp: T1 }))).toBeNull();
});

test("lastAssistantTextMs: a text row with an unusable timestamp → null, not NaN", () => {
  const noTs = JSON.stringify({
    isSidechain: false,
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
  });
  const badTs = JSON.stringify({
    isSidechain: false,
    type: "assistant",
    timestamp: "not-a-date",
    message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
  });
  expect(lastAssistantTextMs(noTs)).toBeNull();
  expect(lastAssistantTextMs(badTs)).toBeNull();
});

// Claude Code writes an upstream failure INTO the transcript as a synthetic
// assistant text row (shape copied off real hermes lane transcripts,
// 2026-09-28). Counting it as prose made every API error read as "answered",
// which sent the SLA down the nudge path instead of the recovery ladder.
const rowApiError = (ts: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    isSidechain: false,
    type: "assistant",
    timestamp: ts,
    message: {
      model: "<synthetic>",
      role: "assistant",
      content: [{ type: "text", text: "API Error: 400 something upstream" }],
    },
    isApiErrorMessage: true,
    error: "invalid_request",
    ...extra,
  });

test("lastAssistantTextMs: an isApiErrorMessage row is NOT an answer", () => {
  expect(lastAssistantTextMs(rowApiError(T2))).toBeNull();
});

test("lastAssistantTextMs: prose at T1 then an API error at T2 → still T1", () => {
  const jsonl = [rowAssistantText(T1), rowApiError(T2)].join("\n");
  expect(lastAssistantTextMs(jsonl)).toBe(Date.parse(T1));
});

test("lastAssistantTextMs: a <synthetic> model row without the flag is still not an answer", () => {
  const unflagged = rowApiError(T2, { isApiErrorMessage: undefined });
  expect(lastAssistantTextMs(unflagged)).toBeNull();
});

// Actual work is not file activity, and work is not necessarily a text answer.
const rowToolResult = (ts: string) =>
  JSON.stringify({
    type: "user",
    timestamp: ts,
    isSidechain: false,
    message: { content: [{ type: "tool_result", tool_use_id: "tool-1", content: "" }] },
  });

test("lastActualWorkMs: text, thinking, tool calls and returned tool results are work", () => {
  for (const row of [rowAssistantText(T1), rowThinking(T1), rowToolUse(T1), rowToolResult(T1)]) {
    expect(lastActualWorkMs(row)).toBe(Date.parse(T1));
  }
  expect(lastActualWorkMs([rowToolUse(T1), rowToolResult(T2)].join("\n"))).toBe(Date.parse(T2));
  expect(lastAssistantTextMs(rowThinking(T1))).toBeNull(); // answer predicate stays narrow
});

test("lastActualWorkMs: fresh queue, prompts, summaries and bookkeeping leave old work untouched", () => {
  const ignored = [
    { type: "queue-operation", operation: "enqueue", content: "notification" },
    { type: "user", message: { content: [{ type: "text", text: "follow-up" }] } },
    { type: "system", message: { content: [{ type: "tool_result", content: "bookkeeping" }] } },
    { type: "progress", data: { type: "hook_progress" } },
    { type: "last-prompt", lastPrompt: "follow-up" },
    { type: "assistant", isSidechain: true, message: { content: [{ type: "text", text: "child" }] } },
    { type: "user", isSidechain: true, message: { content: [{ type: "tool_result" }] } },
    { type: "assistant", isCompactSummary: true, message: { content: [{ type: "text", text: "summary" }] } },
  ].map((row) => JSON.stringify({ timestamp: T2, ...row }));
  ignored.push(rowCompactSummary(T2), rowApiError(T2), rowApiError(T2, { isApiErrorMessage: undefined }));
  expect(lastActualWorkMs([rowThinking(T1), ...ignored].join("\n"))).toBe(Date.parse(T1));
  expect(lastActualWorkMs(ignored.join("\n"))).toBeNull();
});

test("lastActualWorkMs: fragmented rows, empty blocks and invalid timestamps are skipped", () => {
  const emptyThinking = JSON.stringify({
    type: "assistant",
    timestamp: T2,
    message: { content: [{ type: "thinking", thinking: "  " }] },
  });
  expect(
    lastActualWorkMs(
      [
        "broken-head",
        rowToolResult(T1),
        emptyThinking,
        rowAssistantText(T2, " "),
        rowToolUse("bad-date"),
        '{"type":"assistant"',
      ].join("\n")
    )
  ).toBe(Date.parse(T1));
  expect(lastActualWorkMs("null\n{}\n[]\n")).toBeNull();
  expect(lastActualWorkMs(rowToolUse("bad-date"))).toBeNull();
});

test("parsePaneTokenCounters: native parent and subagent token output only, never prose", () => {
  const status = parsePaneStatus(
    [
      "ordinary prose: 999k tokens",
      "✶ Cogitating… (1m 17s · ↓ 4.9k tokens)",
      "○ general-purpose A private description 16s · ↓ 65.2k tokens",
      "○ general-purpose Other task 2m 4s · ↓ 1,234 tokens",
      "❯ ",
    ].join("\n")
  );
  expect(parsePaneTokenCounters(status)).toEqual({ parent: 4900, "agent:0": 65200, "agent:1": 1234 });
  expect(parsePaneTokenCounters(parsePaneStatus("✶ Thinking… (20s · ↓ 1.2M tokens)"))).toEqual({
    parent: 1200000,
  });
  expect(parsePaneTokenCounters(parsePaneStatus("prose mentions 123 tokens\n❯ "))).toEqual({});
  expect(parsePaneTokenCounters(parsePaneStatus("✶ Thinking… (20s)"))).toEqual({});
});

test("parsePaneTokenCounters: elapsed, verbs and subagent descriptions do not affect counts", () => {
  expect(parsePaneTokenCounters(parsePaneStatus("✶ Cogitating… (1s · ↓ 2k tokens)"))).toEqual(
    parsePaneTokenCounters(parsePaneStatus("✶ Working… (9m · ↓ 2k tokens)"))
  );
  expect(
    parsePaneTokenCounters(parsePaneStatus("○ general-purpose quoted 999k tokens 1s · ↓ 2k tokens"))
  ).toEqual({ "agent:0": 2000 });
  expect(parsePaneTokenCounters(null)).toEqual({});
});

// ── 529 / upstream overload (2026-08-24, the #infra "Asset Management IB
// Gateway" thread) ───────────────────────────────────────────────────────────
// The pane below is the real rendering. Before this fix every pattern missed
// it, so the lane read as WEDGED: the SLA skipped the hold branch and injected
// an egress nudge into a lane that was 529ing, which 529'd again. 529 is the
// upstream at capacity — a recycle cannot fix it, and the user should simply be
// told to wait.
const PANE_529 = [
  "● API Error: Repeated 529 Overloaded errors. The API is at",
  "  capacity —",
  "  this is usually temporary. Try again in a moment. If it persists,",
  "  check your inference gateway (cliproxy-twk.zeabur.app).",
  "",
  "✻ Sautéed for 37s",
].join("\n");

test("paneUpstreamBlock: the 2026-08-24 529 rendering → overload, so the SLA holds", () => {
  const hit = paneUpstreamBlock(PANE_529);
  expect(hit?.kind).toBe("overload");
  expect(hit?.line).toContain("529");
});

test("paneUpstreamBlock: overloaded_error is an overload, not this account's quota", () => {
  expect(paneUpstreamBlock("  ⎿  Error: overloaded_error\n❯ ")?.kind).toBe("overload");
});

test("paneUpstreamBlock: 529 mentioned on a NON-error line is still ignored", () => {
  const pane = [
    "  we were talking about how http 529 means overloaded errors",
    "  and that the api is at capacity sometimes",
    "❯ ",
  ].join("\n");
  expect(paneUpstreamBlock(pane)).toBeNull();
});

// ── paneUpstreamBlock tier 3: the unknown catch-all (2026-08-24) ─────────────
// The two tiers above are a WHITELIST of wordings we have personally met, and
// the 529 outage proved a whitelist is always one outage behind: an error nobody
// had written a rule for read as "no block at all", so the SLA called the lane
// wedged and recycled it — which cannot fix anything upstream. Tier 3 says: if
// the lane's last visible act was an ERROR of any kind, treat it as blocked and
// let the caller bound how long that guess is allowed to hold.

test("paneUpstreamBlock: an error wording NO rule covers → unknown, with the raw line", () => {
  const pane = [
    "  ⏺ 執緊 supplier sync",
    "  ⎿  API Error: 503 upstream_connect_error · gateway said no",
    "❯ ",
  ].join("\n");
  const hit = paneUpstreamBlock(pane);
  expect(hit?.kind).toBe("unknown");
  // the whole line is carried so the channel can show the user what actually broke
  expect(hit?.line).toContain("503 upstream_connect_error");
});

test("paneUpstreamBlock: broker retry prose is not a rendered error", () => {
  for (const pane of [
    "error,唔使理,我過陣再試。",
    "如果仲係\nerror,唔使理,我過陣再試。\n❯ ",
    "[hermes broker] 如果仲係 error,唔使理,我過陣再試。\n❯ ",
    "error that could not be retried (400)",
  ]) {
    expect(paneUpstreamBlock(pane)).toBeNull();
  }
});

test("paneUpstreamBlock: cybersecurity safety refusal is explicit across wrapped error lines", () => {
  for (const pane of [
    "API Error: 400 This content was flagged for possible cybersecurity risk.",
    "⏺ API Error: 400 This content was flagged for possible cybersecurity",
    "⏺ API Error: 400 This content was flagged\n  for possible cybersecurity risk.\n❯ ",
    "● API Error: 400 This content was flagged for\n  possible cybersecurity risk.\n❯ ",
    "● API Error: 400 This content was flagged for possible\n  cybersecurity risk.\n❯ ",
  ]) {
    expect(paneUpstreamBlock(pane)?.kind).toBe("safety-refusal");
  }
});

test("paneUpstreamBlock: terminal hard-wrap inside the safety refusal words remains classified", () => {
  for (const pane of [
    "⏺ API Error: 400 This content was flagged for possible cyber\nsecurity concerns.\n❯ ",
    "⏺ API Error: 400 This content was flagged for possible cybersecuri\nty concerns.\n❯ ",
    "⏺ API Error: 400 This content was flag\nged for possible cybersecurity concerns.\n❯ ",
  ]) {
    const block = paneUpstreamBlock(pane);
    expect(block?.kind).toBe("safety-refusal");
    expect(block?.line).toContain("400 This content was");
  }
});

test("paneUpstreamBlock: historical safety refusals never fall back to unknown after a newer act", () => {
  const refusal = "⏺ API Error: 400 This content was flagged for possible cyber\nsecurity concerns.";
  for (const later of [
    "⏺ Completed successfully.",
    "● Read(file.ts)",
    "⎿ Tool completed",
    "❯ A different request",
    "> A submitted request",
  ]) {
    expect(paneUpstreamBlock(`${refusal}\n${later}\n❯ `)).toBeNull();
  }
  for (const later of ["❯ ", "> ", "  ? for shortcuts", "  Context left: 75%\n❯ "]) {
    expect(paneUpstreamBlock(`${refusal}\n${later}`)?.kind).toBe("safety-refusal");
  }
  expect(paneUpstreamBlock(`${refusal}\n⏺ Completed successfully.\n${refusal}\n❯ `)?.kind).toBe(
    "safety-refusal"
  );
});

test("paneUpstreamBlock: safety occurrence hashes distinguish visible turns but not wrapping or trailing status", () => {
  const refusal = "⏺ API Error: 400 This content was flagged for possible cybersecurity concerns.";
  const first = `❯ private first request\n${refusal}`;
  const second = `${first}\n❯ private second request\n${refusal}`;
  const repeated = `${first}\n${refusal}`;
  const ids = [first, second, repeated].map((pane) => paneUpstreamBlock(pane)?.safetyOccurrence);
  for (const id of ids) expect(id).toMatch(/^[a-f0-9]{64}$/);
  expect(new Set(ids).size).toBe(3);
  for (const pane of [first, second, repeated]) {
    const expected = paneUpstreamBlock(pane)?.safetyOccurrence;
    for (const width of [60, 80, 120]) {
      const wrapped = pane
        .split("\n")
        .map((line) => {
          const chars = [...line];
          const chunks: string[] = [];
          for (let start = 0; start < chars.length; start += width)
            chunks.push(chars.slice(start, start + width).join(""));
          return chunks.join("\n");
        })
        .join("\n");
      expect(paneUpstreamBlock(wrapped)?.safetyOccurrence).toBe(expected);
    }
    for (const status of ["\n❯ ", "\nContext left: 75%\n❯ ", "\nContext left: 55%\n❯ "]) {
      expect(paneUpstreamBlock(pane + status)?.safetyOccurrence).toBe(expected);
    }
  }
});

test("paneUpstreamBlock: hard-wrap normalization cannot cross a new terminal act", () => {
  for (const pane of [
    "⏺ API Error: 400 This content was flagged for possible cyber\n⏺ security concerns.\n❯ ",
    "⏺ API Error: 400 This content was flagged for possible cyber\n❯ security concerns.",
    "⏺ API Error: 503 gateway unavailable\n  400 This content was flagged for possible cybersecurity concerns.\n❯ ",
  ]) {
    expect(paneUpstreamBlock(pane)?.kind).not.toBe("safety-refusal");
  }
});

test("paneUpstreamBlock: safety discussion and a separate later message do not classify another error", () => {
  for (const pane of [
    "⏺ This content was flagged for possible cybersecurity risk.\n❯ ",
    "[hermes broker] This content was flagged for possible cybersecurity risk.\n❯ ",
    "⏺ API Error: 503 gateway unavailable\n⏺ This content was flagged for possible cybersecurity risk.\n❯ ",
  ]) {
    expect(paneUpstreamBlock(pane)?.kind).not.toBe("safety-refusal");
  }
});

test("paneUpstreamBlock: a KNOWN kind higher in the tail beats an unknown lower down", () => {
  // Both are visible; the 529 is the real diagnosis and earns the unbounded hold,
  // so it must win even though the unclassified line is closer to the prompt.
  const pane = [
    "  ⎿  API Error: Repeated 529 Overloaded errors. The API is at capacity",
    "  ⎿  Error: something we have never seen",
    "❯ ",
  ].join("\n");
  expect(paneUpstreamBlock(pane)?.kind).toBe("overload");
});

test("paneUpstreamBlock: a plain TOOL error also reads as unknown — this is why the caller caps it", () => {
  // Documented false positive, not a bug. A lane whose turn merely ended on a
  // failed tool call looks identical to a lane killed by an upstream error, and
  // that lane genuinely does want a recycle. sessions.ts bounds the unknown hold
  // to unknownHoldMaxPokes for exactly this case; each poke is itself a re-ask,
  // so a lane that CAN answer usually does before the cap is reached.
  const pane = ["  ⏺ Bash(bun test src)", "  ⎿  Error: No such file or directory", "❯ "].join("\n");
  expect(paneUpstreamBlock(pane)?.kind).toBe("unknown");
});

test("paneUpstreamBlock: prose that merely MENTIONS an error is still null", () => {
  // The ERROR_SHAPED gate is the whole reason tier 3 is safe to have: without it
  // every lane discussing an error would read as blocked, including this repo's
  // own tests and the channel conversation that produced this feature.
  const pane = ["  ⏺ 個 error 係 upstream_connect_error,我加咗 rule", "  ⏺ 跑晒 test,130 pass", "❯ "].join(
    "\n"
  );
  expect(paneUpstreamBlock(pane)).toBeNull();
});
