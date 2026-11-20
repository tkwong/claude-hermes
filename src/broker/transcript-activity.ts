// src/broker/transcript-activity.ts

import { createHash } from "node:crypto";

/**
 * Truncate to at most `max` UTF-16 code units without splitting a surrogate
 * pair at the boundary (a split pair is a lone surrogate — Telegram rejects it
 * with a 400, which would put the feed into a repost loop). Exported for tests.
 */
export function truncateSurrogateSafe(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max;
  const last = s.charCodeAt(end - 1);
  // High surrogate at the cut point → its low half would be dropped; back off one.
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return s.slice(0, end);
}

/**
 * Parse the rendered tmux pane text and return a compact activity status string,
 * or null if no Claude Code status line is visible (idle / between turns).
 *
 * Format returned:
 *   ✶ <Verb>… (<elapsed>[· ↓ <tokens>])
 *     ○ <agentType> <desc> <elapsed> · <tokens>   ← one line per subagent, if any
 */
export function parsePaneStatus(paneText: string): string | null {
  const lines = paneText.split("\n");

  // Match the native Claude Code status line, e.g.:
  //   ✶ Cogitating… (1m 17s · ↓ 4.9k tokens)
  //   ✻ Pondering... (4s)
  //   · Boogieing… (44s · thinking some more)
  //   ✳ Compacting conversation… (2m 4s · esc to interrupt)
  // ANCHORED to a spinner glyph at line start (#82): without the anchor, any
  // "Word… (parenthetical)" in claude's own streamed prose below the real
  // status line would win the last-match scan and get posted as bogus status.
  // Native caption 可以 CJK/English 混合；限制長度同 elapsed 格式，唔好將 prose 當 status。
  const statusRe =
    /^\s*[✶✻✳✽✢·∗*+✦]\s*([A-Z\u{4e00}-\u{9fff}][a-zA-Z0-9\u{4e00}-\u{9fff} #_/-]{0,79})(?:…|\.\.\.)\s*\(((?:\d+h(?:\s*\d+m)?(?:\s*\d+s)?|\d+m(?:\s*\d+s)?|\d+s)(?:\s*·[^)]{0,160})?)\)/u;

  // Take the LAST matching line (closest to input box = live one).
  let statusLine: string | null = null;
  for (const line of lines) {
    const m = statusRe.exec(line);
    if (m) {
      // Normalise: fixed ✶ spinner, U+2026 ellipsis.
      statusLine = `✶ ${m[1]}… (${m[2]})`;
    }
  }

  // Collect subagent lines, e.g.:
  //   ○ general-purpose Build /peek 16s · ↓ 65.2k tokens
  //   ○ general-purpose Long migration 1h 12m · ↓ 900k tokens
  const subRe = /^\s*[○●◯]\s+(.+?)\s+(\d+h\s*\d+m|\d+m\s*\d+s|\d+h|\d+m|\d+s)\s*·\s*(.+?)\s*$/;
  const subLines: string[] = [];
  for (const line of lines) {
    const m = subRe.exec(line);
    if (m) {
      subLines.push(`  ○ ${m[1]} ${m[2]} · ${m[3]}`);
    }
  }

  // Busy if EITHER a main status line OR running subagents are visible. A lane
  // whose main loop has YIELDED to await a background Agent shows the subagent
  // tree but NO main status line — it is still legitimately busy (waiting on the
  // agent), so parsePaneStatus must not report idle. This is the #64 gap: the
  // reply-SLA read null here and recycle-killed a lane's in-flight subagent.
  if (!statusLine && subLines.length === 0) return null;

  const result = [statusLine, ...subLines].filter(Boolean).join("\n");
  return truncateSurrogateSafe(result, 600);
}

/** How many trailing non-empty pane lines the context% scan may match against.
 *  The footer renders at the pane bottom (last 1–2 non-empty lines in live
 *  captures); the tail bound keeps "NN% context used" quoted in claude's own
 *  chat prose from ever reading as the footer. */
const CONTEXT_PCT_TAIL_LINES = 5;

/** The two wordings Claude Code uses for the context footer. `NN% context used`
 *  counts UP (used); `NN% until auto-compact` counts DOWN (remaining) and must be
 *  inverted. Both were captured from live lane panes — the auto-compact form on
 *  2026-08-11 (5/5 lanes rendered it, none rendered "context used"), which is why
 *  the context-relief cycle had never fired: matching only the first wording made
 *  parseContextPct return null forever, so its contextPct gate was unreachable. */
const CONTEXT_PCT_RE = /(\d{1,3})%\s*(context used|until auto-compact)/;

/**
 * Parse the Claude Code footer's context indicator from a captured tmux pane
 * (context-relief spec 2026-08-05) and return the percentage **used**. The footer
 * only renders once context is high — absence is normal and returns null (the
 * caller must skip, never assume 0). An out-of-range render (used >100, or a
 * remaining figure >100 that would invert to a negative) is rejected as noise.
 * Pure function — no I/O.
 */
export function parseContextPct(paneText: string): number | null {
  const tail = paneText
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(-CONTEXT_PCT_TAIL_LINES);
  let pct: number | null = null;
  for (const line of tail) {
    const m = line.match(CONTEXT_PCT_RE);
    if (!m) continue;
    const n = Number.parseInt(m[1], 10);
    // last match wins (closest to the footer)
    pct = m[2] === "context used" ? n : 100 - n;
  }
  if (pct === null || pct > 100 || pct < 0) return null;
  return pct;
}

/** How many trailing non-empty pane lines the upstream-block scan may match
 *  against. Same reasoning as CONTEXT_PCT_TAIL_LINES (#82): a lane that is
 *  merely *talking* about 429s — this repo's own tests do — must not read as a
 *  lane that IS 429ing. 12 lines ≈ the live error render + its surrounding box. */
const UPSTREAM_BLOCK_TAIL_LINES = 12;

/** "unknown" (2026-08-24) is the CATCH-ALL: an error-shaped line in the pane tail
 *  that matched no rule below. Detection here is a whitelist of wordings we have
 *  personally seen, and the 529 outage proved the whitelist is always one outage
 *  behind — an unclassified error read as "no block", so the SLA called the lane
 *  wedged and recycled it, which fixes nothing upstream. Unknown is treated like
 *  a block (hold + poke, raw line quoted to the channel) but the CALLER bounds
 *  it, because a stale tool error renders identically to a dead turn. */
export type UpstreamBlockKind =
  | "rate-limit"
  | "auth"
  | "overload"
  /**
   * The lane's MCP client REJECTED our channel notification (schema
   * mismatch between the shim and the client). Unlike every other kind this
   * one never self-clears and a poke cannot shake it loose — only a patched
   * shim can. It comes from laneProtocolError, not from the pane.
   */
  | "protocol"
  /**
   * cliproxy's 503 `auth_unavailable: no auth available (providers=…)`
   * (2026-09-26): the proxy holds NO usable credential for that provider at all —
   * disabled after a ban, or every one latched. Not "auth": no /login on this
   * host fixes it, and it read as "unknown" until now (mini, 2026/09/26).
   */
  | "no-auth"
  /**
   * The OpenAI side of cliproxy closed the SSE stream mid-answer (2026-10-15):
   * Claude Code renders "API Error: stream error: stream disconnected before
   * completion: stream closed before response.completed" — `response.completed`
   * is the Responses-API event, so only a lane on a GPT backend sees it. cliproxy
   * logs those requests as 200 after 1–3 min with no upstream error line, while
   * the same minutes carry OpenAI `server_is_overloaded` 502s: weather, not a
   * wedge. It read as "unknown" until now (mini nextads, 2026/10/14–15), which
   * posted a "⚠️ 唔認得嘅 error" notice for what one retry fixes. Held like every
   * named kind, but retried at once and quietly — see the hold branch in
   * sessions.ts.
   */
  | "stream-drop"
  | "safety-refusal"
  | "unknown";
export interface UpstreamBlock {
  kind: UpstreamBlockKind;
  safetyOccurrence?: string;
  /** The matched pane line, trimmed — quoted back in the operator alert. */
  line: string;
  /** cliproxy `model_cooldown` (2026-09-23): the model its 429 names, lower-cased.
   *  Only ever set on a "rate-limit" block. The sweep hops the lane along
   *  fallback.chain on it instead of holding — see modelHop in sessions.ts. */
  cooldownModel?: string;
  /** The provider cliproxy names on that same 429 ("… cooling down via provider
   *  claude"), lower-cased. "claude" means the whole Claude pool is latched for
   *  that model, so the sweep goes straight to the non-Claude fallback instead of
   *  walking Claude chain entries that share the dead pool (2026/10/04). */
  cooldownProvider?: string;
  /** The providers a "no-auth" 503 names, lower-cased (e.g. ["claude"]). Only ever
   *  set on a "no-auth" block. The sweep hops a lane off Claude on it — see
   *  modelHop in sessions.ts. */
  noAuthProviders?: string[];
}

/** Tier 1 — distinctive full-sentence renderings. Claude Code prints these as
 *  plain prose (no "Error:" prefix), so they must match anywhere in the tail. */
const BLOCK_SENTENCES: Array<[RegExp, UpstreamBlockKind]> = [
  [/you['’]ve hit your (?:usage )?limit/i, "rate-limit"],
  [/(?:usage|\d+-hour) limit reached/i, "rate-limit"],
  [/out of extra usage/i, "rate-limit"],
  [/all credentials for model .+ are cooling down/i, "rate-limit"],
  [/not logged in/i, "auth"],
  [/(?:run|use|type|please)\s+\/login/i, "auth"],
  [/(?:oauth )?token (?:has )?expired/i, "auth"],
];

/** Tier 2 — generic fragments. Only counted on an ERROR-shaped line, because
 *  bare "429" / "rate_limit_error" appear constantly in ordinary source and
 *  chat text (including the file you are reading). */
const BLOCK_FRAGMENTS: Array<[RegExp, UpstreamBlockKind]> = [
  [/request rejected \(429\)/i, "rate-limit"],
  [/rate[_ -]?limit(?:_error|ed)?\b/i, "rate-limit"],
  // 529 — the UPSTREAM is at capacity; this is not the account's quota and not
  // a wedge. Claude Code renders it as "API Error: Repeated 529 Overloaded
  // errors. The API is at capacity — …", which matched NOTHING here (verified
  // 2026/08/24 against the real pane: paneUpstreamBlock returned null). The SLA
  // therefore read the lane as wedged and fell through to the nudge/recycle arm
  // — visible in #infra as an egress nudge injected into a lane that was 529ing,
  // which promptly 529'd again. A recycle cannot fix someone else's capacity, so
  // it belongs in the hold branch like every other upstream block.
  [/overloaded_error/i, "overload"],
  [/\b529\b/, "overload"],
  [/overloaded errors?\b/i, "overload"],
  [/api is at capacity/i, "overload"],
  [/too many requests/i, "rate-limit"],
  [/quota (?:exceeded|exhausted)/i, "rate-limit"],
  [/authentication_error/i, "auth"],
  [/invalid api key/i, "auth"],
  [/401 unauthori[sz]ed/i, "auth"],
  // Live render (mini, 2026/09/26): "⏺ API Error: 503 auth_unavailable: no auth
  // available (providers=claude," with " model=claude-opus-5-5)" wrapped below.
  [/auth_unavailable|no auth available/i, "no-auth"],
  // Live render (mini, 2026/10/15): "⏺ API Error: stream error: stream
  // disconnected before completion: stream" with "closed before
  // response.completed" wrapped onto the next (not error-shaped) line — the first
  // fragment is the one that fires; the second covers an unwrapped render.
  [/stream disconnected before completion/i, "stream-drop"],
  [/stream closed before response\.completed/i, "stream-drop"],
];

/** A rendered error line, e.g. "API Error: Request rejected (429) …" or
 *  "⎿ Error: overloaded_error", allowing for tmux box/bullet glyphs. */
const ERROR_SHAPED = /^[\s⎿│┃>·✗✘×●⏺*+-]*(?:api\s+)?error\s*:/i;
const SAFETY_REFUSAL_RE = /^400thiscontentwasflaggedforpossiblecybersecurity/i;

/** cliproxy rewrites its `model_cooldown` 429 into an Anthropic rate_limit_error,
 *  so the code itself never reaches the CLI — only this sentence does. An 80-col
 *  lane wraps it mid-sentence, hence matched on the block line joined with the
 *  two lines under it. A wrap inside the model id matches nothing: that lane
 *  just holds, as before. */
const MODEL_COOLDOWN = /all credentials for model\s+(\S+)\s+are cooling down/i;
const COOLDOWN_PROVIDER = /are cooling down\s+via provider\s+([a-z0-9_-]+)/i;

/** The provider list of cliproxy's auth_unavailable 503, read off the same joined
 *  window. It ends at `)` or at the `model=` that follows it; a wrap inside a
 *  provider name yields a name no rule knows, and that lane just holds. */
const NO_AUTH_PROVIDERS = /no auth available\s*\(\s*providers=([^)]*)/i;

function upstreamBlockAt(tail: string[], i: number, kind: UpstreamBlockKind): UpstreamBlock {
  const block: UpstreamBlock = { kind, line: truncateSurrogateSafe(tail[i].trim(), 200) };
  if (kind !== "rate-limit" && kind !== "no-auth") return block;
  const joined = tail
    .slice(i, i + 3)
    .map((l) => l.trim())
    .join(" ");
  if (kind === "rate-limit") {
    const m = MODEL_COOLDOWN.exec(joined);
    if (m) block.cooldownModel = m[1].toLowerCase();
    const p = COOLDOWN_PROVIDER.exec(joined);
    if (m && p) block.cooldownProvider = p[1].toLowerCase();
    return block;
  }
  const m = NO_AUTH_PROVIDERS.exec(joined);
  if (m) {
    const providers: string[] = [];
    for (const part of m[1].split(",")) {
      const p = part.trim().toLowerCase();
      if (p.includes("=")) break; // `model=…` — the provider list is over
      if (p) providers.push(p);
    }
    if (providers.length > 0) block.noAuthProviders = providers;
  }
  return block;
}

/**
 * Detect that a lane is blocked UPSTREAM (rate limit / quota / logged out)
 * rather than merely idle. Pure function over captured tmux pane text.
 *
 * Why this exists: an upstream-blocked lane renders no spinner, so
 * parsePaneStatus returns null and the reply-SLA reads it as "wedged" and
 * recycles it — but a recycle cannot fix a 429 or an expired token, so the lane
 * burns its whole recycle budget, gives up, and goes mute for hours (observed
 * 2026-07-17: OAuth expiry → ~10h mute). Holding instead is self-clearing: once
 * the block stops rendering, the normal SLA path resumes on the same owed row.
 *
 * Returns the last (closest-to-live) match in the pane tail, or null.
 */
export function paneUpstreamBlock(paneText: string): UpstreamBlock | null {
  const lines = paneText.split(/\r?\n/).filter((l) => l.trim());
  const tailStart = Math.max(0, lines.length - UPSTREAM_BLOCK_TAIL_LINES);
  const tail = lines.slice(tailStart);

  // Tier 3 candidate: the closest-to-live error-shaped line that no rule claimed.
  // Remembered rather than returned, so a KNOWN classification found further up
  // the tail still wins — a named kind is better information than a guess, and
  // only the named kinds earn an unbounded hold.
  let unknownLine: string | null = null;

  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    for (const [re, kind] of BLOCK_SENTENCES) {
      if (re.test(line)) return upstreamBlockAt(tail, i, kind);
    }
    if (ERROR_SHAPED.test(line)) {
      const wrapped = [line];
      for (const next of tail.slice(i + 1, i + 4)) {
        if (/^\s*[⏺●⎿❯>]/.test(next)) break;
        wrapped.push(next.trim());
      }
      const safetyBody = wrapped.join("").replace(ERROR_SHAPED, "").replace(/\s+/g, "");
      const safetyMatch = SAFETY_REFUSAL_RE.exec(safetyBody);
      if (safetyMatch) {
        if (tail.slice(i + 1).some((next) => /^\s*(?:[⏺●⎿]|[❯>]\s*\S)/.test(next))) continue;
        const context = lines.slice(0, tailStart + i)
          .filter((previous) => !/^\s*[❯>]\s*$/.test(previous))
          .join("")
          .replace(/\s+/g, "");
        const safetyOccurrence = createHash("sha256").update(context).update(safetyMatch[0].toLowerCase()).digest("hex");
        return { kind: "safety-refusal", line: truncateSurrogateSafe(wrapped.join(" ").trim(), 200), safetyOccurrence };
      }
      for (const [re, kind] of BLOCK_FRAGMENTS) {
        if (re.test(line)) return upstreamBlockAt(tail, i, kind);
      }
      if (unknownLine === null) unknownLine = line;
    }
  }

  // No rule matched, but the lane's last visible act WAS an error. Before
  // 2026-08-24 this returned null and the SLA recycled the lane; a recycle is
  // the wrong move for every error we have actually met, and the ERROR_SHAPED
  // gate is what keeps this from firing on ordinary prose. The caller must cap
  // how long an unknown may hold — see unknownHoldMaxPokes in sessions.ts.
  return unknownLine === null
    ? null
    : { kind: "unknown", line: truncateSurrogateSafe(unknownLine.trim(), 200) };
}

/** How many trailing non-empty pane lines the thrash scan may match against.
 *  Bounded for the same reason as UPSTREAM_BLOCK_TAIL_LINES: this repo's own
 *  tests — and the channel conversation about this very feature — contain the
 *  banner text, so an unbounded scan would self-match on a lane that is merely
 *  *reading* about thrashing.
 *
 *  Widened 12 → 30 on 2026-08-14 against the real captured pane in
 *  `docs/superpowers/specs/2026-08-14-sla-recycle-loop-rootcause-evidence.md`.
 *  Only the FIRST banner line carries the match phrase (the wrapped remainder is
 *  continuation text), and in that capture it landed 10 non-empty lines from the
 *  bottom — under the old bound it fit by two lines. A composer holding a couple
 *  of queued lines would have pushed it out and blinded the detector.
 *
 *  The two failure modes are wildly asymmetric, which is what settles the size:
 *  a MISS costs five futile recycles, five 🔄 notices in the user's thread and a
 *  multi-hour mute (the 2026-08-14 incident); a FALSE POSITIVE costs one held
 *  owed row plus one alert, and clears itself as soon as the banner scrolls. */
const THRASH_TAIL_LINES = 30;

/** The banner is ONE flat ~250-char string constant in the CLI (no box glyphs of
 *  its own), so the TUI wraps it at render time and only this short prefix is
 *  guaranteed to survive intact on a single line. Single-tier — unlike
 *  BLOCK_FRAGMENTS this phrase is distinctive enough to need no corroboration. */
const THRASH_RE = /autocompact is thrashing/i;

export interface AutocompactThrash {
  /** The matched pane line, trimmed — quoted back in the operator alert. */
  line: string;
}

/**
 * Detect that a lane has tripped Claude Code's own autocompact circuit-breaker:
 * the context refilled to the limit within 3 turns of a compact, 3 times running.
 * Pure function over captured tmux pane text.
 *
 * Why this exists: a thrashing lane defeats every cheap guard in the relief
 * cycle. It writes transcript continuously, so `idleSince` never ages past the
 * idle gate; and it renders "✳ Compacting conversation…", so parsePaneStatus
 * reads it as busy. Relief therefore never fires on exactly the lane that needs
 * it most. Seeing the banner is what lets the sweep bypass those two gates.
 *
 * Returns the last (closest-to-live) match in the pane tail, or null.
 */
export function paneAutocompactThrash(paneText: string): AutocompactThrash | null {
  const tail = paneText
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(-THRASH_TAIL_LINES);

  for (let i = tail.length - 1; i >= 0; i--) {
    const line = tail[i];
    if (THRASH_RE.test(line)) return { line: truncateSurrogateSafe(line.trim(), 200) };
  }
  return null;
}

/** How many trailing non-empty pane lines the policy-refusal scan may look at.
 *  NOT UPSTREAM_BLOCK_TAIL_LINES: the refusal is a ~420-char error that an 80-col
 *  lane wraps over 8 lines, and the real capture (mini #alpha-capture,
 *  2026/09/28) put its "⏺ API Error" line 14 non-empty lines from the bottom —
 *  outside the 12-line upstream-block tail, so paneUpstreamBlock returned null on
 *  it and the SLA nudged and recycled a lane no recycle can help. Sized like
 *  THRASH_TAIL_LINES for the same asymmetric-cost reason. */
const POLICY_REFUSAL_TAIL_LINES = 30;

/** An assistant/tool bullet — the start of the lane's latest visible act. */
const ASSISTANT_BULLET = /^\s*[⏺●]/;

/** Two phrases of the same CLI string; an 80-col wrap can split either, hence
 *  matched on the bullet line joined with the lines under it. */
const POLICY_REFUSAL_RE =
  /violates?\s+our\s+usage\s+policy|blocked\s+under\s+anthropic['’]s\s+usage\s+policy/i;

export interface PolicyRefusal {
  /** The "⏺ API Error: …" line, trimmed — quoted back in the operator alert. */
  line: string;
}

/**
 * Detect that the lane's LATEST act was Anthropic's usage-policy refusal ("API
 * Error: Claude Code is unable to respond to this request, which appears to
 * violate our Usage Policy …"). Pure function over captured tmux pane text.
 *
 * Why this exists: the refusal is a deterministic wedge, not a blip. It lands in
 * the transcript as an error turn, so the owed row never closes; the poisoned
 * transcript is refused again on every later turn; a recycle or a daemon restart
 * `--resume`s that same transcript; and even a fresh session is re-poisoned,
 * because replayFor re-delivers the offending row (2026/09/28: a third party
 * posted credentials into #alpha-capture and the lane refused 10 times running).
 * Only "quarantine the owed rows, THEN reset" gets out, which is what the sweep
 * does on this signal.
 *
 * Only the bottom-most bullet counts: a refusal the lane has since moved past
 * (a later tool call or answer) is history, not a wedge. The ERROR_SHAPED gate
 * is what keeps a lane that is merely quoting the text — this file, its tests,
 * the channel conversation about them — from matching.
 */
export function panePolicyRefusal(paneText: string): PolicyRefusal | null {
  const tail = paneText
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .slice(-POLICY_REFUSAL_TAIL_LINES);

  for (let i = tail.length - 1; i >= 0; i--) {
    if (!ASSISTANT_BULLET.test(tail[i])) continue;
    if (!ERROR_SHAPED.test(tail[i])) return null;
    const joined = tail
      .slice(i, i + 4)
      .map((l) => l.trim())
      .join(" ");
    return POLICY_REFUSAL_RE.test(joined)
      ? { line: truncateSurrogateSafe(tail[i].trim(), 200) }
      : null;
  }
  return null;
}

/** A transcript row only counts as "the lane answered" if the assistant emitted
 *  PROSE. tool_use-only and thinking-only rows are the lane *working*, which the
 *  busy-defer arm already owns; counting them here would re-create the very
 *  false-positive this function exists to kill. */
type TranscriptRow = {
  type?: unknown;
  timestamp?: unknown;
  isSidechain?: unknown;
  isCompactSummary?: unknown;
  isApiErrorMessage?: unknown;
  message?: { content?: unknown; model?: unknown } | null;
};

/**
 * Timestamp (epoch-ms) of the newest main-chain assistant turn that actually
 * emitted text, from a slice of a lane's `.jsonl` transcript — or null if the
 * slice holds none. Pure function; the caller tail-reads the file.
 *
 * Why this exists: the reply-SLA's "did claude already answer?" test was the
 * transcript's FILE MTIME (`slaTx > owedAt`), which any write forges. Measured
 * on one real 2.6 MB lane transcript (2026-08-14): 22 main-chain assistant rows
 * carried text, against 138 tool_use, 91 thinking, 178 attachment, 162
 * mode/last-prompt/permission-mode bookkeeping rows — and 11 `isCompactSummary`
 * rows, one per autocompact. So a thrashing lane bumps that mtime repeatedly
 * while writing nothing a user could read, and the SLA concludes it answered:
 * it then nudges the lane to "resend the answer you already wrote" (there is
 * none), and once the nudge budget is spent, recycles it.
 *
 * Sidechain (subagent) rows are excluded deliberately — a subagent writing prose
 * into its own branch is not the lane replying to the user.
 *
 * Tolerant by construction: the caller starts reading mid-file, so the first
 * line is normally a fragment, and any unparseable row is skipped rather than
 * thrown. Rows are append-ordered, so the scan runs backwards and stops at the
 * first qualifying row.
 */
export function lastAssistantTextMs(jsonl: string): number | null {
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let row: TranscriptRow;
    try {
      row = JSON.parse(line) as TranscriptRow;
    } catch {
      continue; // truncated head fragment, or a partially-flushed tail row
    }
    if (row?.type !== "assistant") continue;
    if (row.isSidechain === true) continue;
    if (row.isCompactSummary) continue;
    // Claude Code writes an upstream failure ("API Error: …") as a synthetic
    // assistant TEXT row. Nobody read it — counting it would make every API
    // error look answered and hide the lane from the recovery ladder.
    if (row.isApiErrorMessage === true) continue;
    if (row.message?.model === "<synthetic>") continue;
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    const hasText = content.some(
      (c) =>
        typeof c === "object" && c !== null &&
        (c as { type?: unknown }).type === "text" &&
        typeof (c as { text?: unknown }).text === "string" &&
        ((c as { text: string }).text).trim() !== "",
    );
    if (!hasText) continue;
    if (typeof row.timestamp !== "string") continue;
    const ms = Date.parse(row.timestamp);
    if (!Number.isFinite(ms)) continue;
    return ms;
  }
  return null;
}

/** 只回傳 main-chain 真工作嘅 timestamp；queue、compact、API error 唔計。 */
export function lastActualWorkMs(jsonl: string): number | null {
  const lines = jsonl.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    let row: TranscriptRow;
    try { row = JSON.parse(lines[i]) as TranscriptRow; } catch { continue; }
    if (row?.type !== "assistant" && row?.type !== "user") continue;
    if (row.isSidechain === true || row.isCompactSummary || row.isApiErrorMessage === true) continue;
    if (row.message?.model === "<synthetic>") continue;
    const content = row.message?.content;
    if (!Array.isArray(content)) continue;
    const work = content.some((block) => {
      if (typeof block !== "object" || block === null) return false;
      if (row.type === "user") return block.type === "tool_result";
      if (block.type === "tool_use") return typeof block.name === "string" && block.name.trim() !== "";
      const text = block.type === "text" ? block.text : block.type === "thinking" ? block.thinking : null;
      return typeof text === "string" && text.trim() !== "";
    });
    if (!work || typeof row.timestamp !== "string") continue;
    const ms = Date.parse(row.timestamp);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}

/** 只讀 parsePaneStatus 嘅 counters；唔帶 caption，亦唔將 missing 當 zero。 */
export function parsePaneTokenCounters(status: string | null): Record<string, number> {
  const counters: Record<string, number> = {};
  let agent = 0;
  for (const line of status?.split("\n") ?? []) {
    const parent = /^✶ [^(]+\(([^)]*)\)$/.exec(line);
    const child = /^  ○ .+? \d+(?:h(?:\s*\d+m)?|m(?:\s*\d+s)?|s) · (.*)$/.exec(line);
    const key = parent ? "parent" : child ? `agent:${agent++}` : null;
    if (key === null) continue;
    const count = /(?:^|·)\s*(?:[↓↑]\s*)?(\d[\d,]*(?:\.\d+)?)([kKmM]?)\s+tokens?\b/.exec((parent ?? child)![1]);
    if (!count) continue;
    const scale = count[2].toLowerCase();
    const value = Number(count[1].replaceAll(",", "")) * (scale === "k" ? 1000 : scale === "m" ? 1_000_000 : 1);
    if (Number.isFinite(value)) counters[key] = value;
  }
  return counters;
}

export interface ActivityWatcher { stop: () => void; }

export function watchTranscriptActivity(opts: {
  readActivity: () => string | null;
  postActivity: (text: string) => void;
  pollMs?: number;
  now?: () => number;
}): ActivityWatcher {
  const pollMs = opts.pollMs ?? 3000;
  let stopped = false;
  let last: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  function tick(): void {
    if (stopped) return;
    try {
      const a = opts.readActivity();
      if (a && a !== last) { last = a; opts.postActivity(a); }
    } catch { /* a transient read/parse error must not kill the watcher */ }
    timer = setTimeout(tick, pollMs);
    timer.unref?.();
  }
  timer = setTimeout(tick, pollMs);
  timer.unref?.();
  return {
    stop() { stopped = true; if (timer) { clearTimeout(timer); timer = null; } },
  };
}
