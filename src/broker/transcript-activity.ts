// src/broker/transcript-activity.ts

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
  // ANCHORED to a spinner glyph at line start (#82): without the anchor, any
  // "Word… (parenthetical)" in claude's own streamed prose below the real
  // status line would win the last-match scan and get posted as bogus status.
  const statusRe = /^\s*[✶✻✳✽✢·∗*+✦]\s*([A-Z][a-zA-Z]+)(?:…|\.\.\.)\s*\(([^)]*)\)/;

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
