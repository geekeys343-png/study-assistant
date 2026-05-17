/**
 * _md-util.js — shared leaf utilities for the Brain Markdown state-file
 * parsers (registry, progress, goals, active-session, unit-index).
 *
 * PURE module: content string(s) in, primitive/string out. NO filesystem IO,
 * NO `lib/brain.js` import — this preserves the Task 3 parser-purity
 * constraint (parsers stay unit-testable in isolation).
 *
 * Rationale: `normalize` was byte-identical in all 5 parser modules, and the
 * `- **Field:** value` bullet-field extractor was byte-identical in
 * registry/goals/active-session. Deduping the leaf utilities here removes the
 * copy drift risk WITHOUT merging the per-format parsers themselves (those
 * stay in their own modules).
 *
 * Public API:
 *   normalize(s)                  → string  (CRLF/CR → LF)
 *   extractBulletField(line, fld) → string|null
 */

/**
 * Normalize line endings to LF. Tolerates `\r\n` (Windows) and lone `\r`
 * (old Mac / mangled) input — every parser calls this before splitting on
 * `\n` so a Windows editor rewrite cannot change parse results (Spec §6 /
 * Task 2 CRLF bug class).
 * @param {string} s
 * @returns {string} `s` with all `\r\n` and `\r` converted to `\n`.
 */
export function normalize(s) {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Extract the value from a Markdown bold-label bullet line:
 *   `- **{field}:** value`
 *
 * Used for registry/goals entry bullets AND active-session header fields
 * (the on-disk grammar is identical). `field` is interpolated into a RegExp;
 * callers pass only fixed, regex-safe label literals (e.g. "Chapters",
 * "Last session", "Checkpoint index") — no user input reaches this.
 *
 * Leading/trailing surrounding whitespace around the value is trimmed by the
 * `\s*` anchors and the non-greedy `(.+?)` capture (this is metadata-bullet
 * behavior and is intentionally distinct from the pipe-delimited question
 * grammar in active-session.js, which must NOT trim content).
 *
 * @param {string} line  A single line.
 * @param {string} field Fixed label literal (regex-safe).
 * @returns {string|null} The captured value, or null if the line is not a
 *   matching bullet.
 */
export function extractBulletField(line, field) {
  const re = new RegExp(`^- \\*\\*${field}:\\*\\*\\s*(.+?)\\s*$`);
  const m = line.match(re);
  return m ? m[1] : null;
}
