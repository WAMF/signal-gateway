/**
 * The Signal profile name of a sender. A sender sets it, so it is not trusted:
 * this is the one cleaning step. The adapter (`envelope.ts`) and the backend ingest both call it. No other code changes the
 * name. The name is never logged. This file imports nothing, so the backend can use it.
 */

/** The longest sender name, in UTF-16 units. A longer name is cut to this length. */
export const SENDER_NAME_MAX_LENGTH = 80;

/** Line and paragraph breaks. Each becomes one space, so two words do not join. */
const BREAKS = /[\t\n\v\f\r\u0085\u2028\u2029]/gu;
/** Other control characters, and the direction marks, embeddings, overrides and isolates. They are removed. */
const REMOVED = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/**
 * The name as the app stores and shows it, or `undefined` when there is no name to show. Breaks become spaces; control and
 * direction characters are removed; runs of spaces become one; the ends are trimmed; then the name is cut to
 * `SENDER_NAME_MAX_LENGTH` UTF-16 units without splitting a character. Anything that is not a string gives `undefined`.
 */
export function cleanSenderName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clean = value.replace(BREAKS, " ").replace(REMOVED, "").replace(/\s+/gu, " ").trim();
  let cut = "";
  for (const char of clean) {
    if (cut.length + char.length > SENDER_NAME_MAX_LENGTH) break;
    cut += char;
  }
  return cut.trimEnd() || undefined;
}
