/**
 * Shared fts5 query helpers.
 *
 * fts5 has two sharp edges that every caller hits and no caller expects:
 *
 *  1. **Implicit AND.** Bare whitespace-separated terms are AND-ed, so a
 *     natural-language query only matches a row containing EVERY word — in
 *     practice none of them, and the caller gets zero hits instead of the one
 *     row that was actually relevant.
 *  2. **Bare operators.** An unquoted `-`, `:` or `*` is parsed as syntax
 *     (`poc` in `broker-poc` becomes a column name), so the query throws
 *     `no such column` instead of matching text.
 *
 * Both are handled the same way wherever they appear: quote terms as literal
 * phrases, and — only when the precise query returned nothing — retry the
 * terms OR-ed together. Precision stays the primary path; widening is what
 * happens instead of failing.
 */

/** Length in CODE POINTS — `.length` counts UTF-16 units and would overcount
 * surrogate pairs (emoji), letting a too-short term through a min-length gate. */
export function codePointLength(s: string): number {
  return [...s].length;
}

/**
 * The user's actual query, minus any phrase-quoting an escaper already added.
 * Callers hand `search()` either a raw query or one `toFtsMatchQuery` has
 * already wrapped in `"…"`; the widened retry needs the words back, not the
 * wrapper, or it would split `"foo bar"` into the junk terms `"foo` and `bar"`.
 */
export function unquote(query: string): string {
  const trimmed = query.trim();
  return trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1)
    : trimmed;
}

/** Quote a term as a literal fts5 phrase, so `-`, `:` and friends stay data. */
export function asPhrase(term: string): string {
  return `"${term.replaceAll('"', '""')}"`;
}

/**
 * Build the OR retry for a natural-language query: `"a" OR "b"`.
 *
 * `minTermChars` drops terms the index physically cannot answer, so they never
 * contribute a guaranteed-empty branch. It is 1 by default (unicode61 indexes
 * short tokens fine) and must be raised to 3 for a trigram index, which cannot
 * see a term shorter than its window.
 *
 * Returns null when there is nothing to widen — no usable term, or only one,
 * in which case the OR would be identical to the query that already failed.
 */
export function orRetryQuery(term: string, minTermChars = 1): string | null {
  const tokens = term
    .split(/\s+/)
    .filter((t) => t.length > 0 && codePointLength(t) >= minTermChars);
  return tokens.length >= 2 ? tokens.map(asPhrase).join(" OR ") : null;
}
