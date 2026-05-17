/**
 * progress.js — progress.md parser and serializer.
 *
 * Spec §3.2 format:
 *   # Progress — {chapter-slug}
 *
 *   ## Units
 *   - [x] {slug} — {status} — {date} — score: {n/m}
 *   - [ ] {slug} — {status} — {date} — flagged: {concept}
 *   - [ ] {slug} — pending
 *
 *   ## Summary
 *   - Total units: N
 *   - Complete: N
 *   - Needs review: N
 *   - Pending: N
 *   - Last session: YYYY-MM-DD
 *
 *   ## Tests
 *   - {date} — {description}
 *
 * Status enum: pending | in-progress | complete | needs-review | error
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (all pure functions — no filesystem IO):
 *
 *   parseProgress(content)
 *     → { data: { chapter, units: [{slug, status, date, score, flagged, reason}],
 *                 tests: string[] },
 *         errors: [{field, message}] }
 *
 *   createProgress(chapter, unitSlugs)
 *     → string (Markdown with all units as "pending", LF line endings)
 *
 *   updateUnitStatus(content, slug, status, date, opts)
 *     → string (updated Markdown, regenerates Summary, preserves Tests, LF endings)
 *     opts: { score?, flagged?, reason? }
 *
 *   addTestEntry(content, date, score, details)
 *     → string (appends to ## Tests section, LF endings)
 *
 * CRLF tolerance: all parse functions normalize \r\n → \n before processing.
 * LF contract:    all create/update functions emit \n only (no \r).
 */

import { normalize } from './_md-util.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** @type {Set<string>} */
const VALID_STATUSES = new Set(['pending', 'in-progress', 'complete', 'needs-review', 'error']);

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Parse a single unit list line.
 * Format:
 *   - [x] slug — status — date — score: n/m
 *   - [ ] slug — needs-review — date — flagged: concept
 *   - [ ] slug — error — date — reason: text
 *   - [ ] slug — pending
 *
 * Returns { slug, status, date, score, flagged, reason } or null if not a unit line.
 * @param {string} line
 * @returns {{slug:string, status:string, date:string|null, score:string|null,
 *            flagged:string|null, reason:string|null}|null}
 */
function parseUnitLine(line) {
  const m = line.match(/^- \[[ x]\] (.+)$/);
  if (!m) return null;

  const rest = m[1];
  const parts = rest.split(' — ');

  const slug = parts[0].trim();
  const status = parts[1] ? parts[1].trim() : 'pending';
  const date = parts[2] ? parts[2].trim() : null;

  let score = null;
  let flagged = null;
  let reason = null;

  // Parse the optional 4th+ parts
  for (let i = 3; i < parts.length; i++) {
    const part = parts[i].trim();
    if (part.startsWith('score: ')) {
      score = part.slice('score: '.length).trim();
    } else if (part.startsWith('flagged: ')) {
      flagged = part.slice('flagged: '.length).trim();
    } else if (part.startsWith('reason: ')) {
      reason = part.slice('reason: '.length).trim();
    }
  }

  return { slug, status, date, score, flagged, reason };
}

/**
 * Serialize a unit entry to a Markdown list line.
 * @param {{ slug:string, status:string, date:string|null, score:string|null,
 *           flagged:string|null, reason:string|null }} unit
 * @returns {string}
 */
function serializeUnitLine(unit) {
  const checkbox = unit.status === 'complete' ? '[x]' : '[ ]';
  const parts = [unit.slug, unit.status];

  if (unit.date) parts.push(unit.date);

  if (unit.score) parts.push(`score: ${unit.score}`);
  if (unit.flagged) parts.push(`flagged: ${unit.flagged}`);
  if (unit.reason) parts.push(`reason: ${unit.reason}`);

  return `- ${checkbox} ${parts.join(' — ')}`;
}

/**
 * Compute summary counts from a units array.
 * @param {Array<{status:string}>} units
 * @param {string|null} lastSession
 * @returns {string[]} Lines for the Summary section (no H2 header).
 */
function computeSummaryLines(units, lastSession) {
  const complete = units.filter(u => u.status === 'complete').length;
  const needsReview = units.filter(u => u.status === 'needs-review').length;
  const pending = units.filter(u => u.status === 'pending').length;
  const inProgress = units.filter(u => u.status === 'in-progress').length;
  const error = units.filter(u => u.status === 'error').length;

  const lines = [
    `- Total units: ${units.length}`,
    `- Complete: ${complete}`,
    `- Needs review: ${needsReview}`,
    `- Pending: ${pending}`,
  ];
  if (inProgress > 0) lines.push(`- In-progress: ${inProgress}`);
  if (error > 0) lines.push(`- Error: ${error}`);
  lines.push(`- Last session: ${lastSession || 'none'}`);
  return lines;
}

// ─── parseProgress ────────────────────────────────────────────────────────────

/**
 * Parse a progress.md content string.
 *
 * @param {string} content
 * @returns {{ data: { chapter:string, units: Array<{slug:string, status:string,
 *             date:string|null, score:string|null, flagged:string|null, reason:string|null}>,
 *             tests: string[] },
 *             errors: Array<{field:string, message:string}> }}
 */
export function parseProgress(content) {
  const lines = normalize(content).split('\n');
  /** @type {Array<{field:string,message:string}>} */
  const errors = [];

  // Parse H1
  const h1Line = lines.find(l => l.startsWith('# Progress — '));
  let chapter = '';
  if (!h1Line) {
    errors.push({ field: 'h1', message: 'Missing or invalid H1: expected "# Progress — {chapter-slug}"' });
  } else {
    chapter = h1Line.slice('# Progress — '.length).trim();
  }

  // Find section boundaries
  const unitsHeader = lines.findIndex(l => l === '## Units');
  const summaryHeader = lines.findIndex(l => l === '## Summary');
  const testsHeader = lines.findIndex(l => l === '## Tests');

  if (unitsHeader === -1) {
    errors.push({ field: 'units_section', message: 'Missing "## Units" section' });
    return { data: { chapter, units: [], tests: [] }, errors };
  }

  // Determine end of units section
  const unitsEnd = summaryHeader !== -1 ? summaryHeader :
    testsHeader !== -1 ? testsHeader :
    lines.length;

  // Parse units
  const units = [];
  for (let i = unitsHeader + 1; i < unitsEnd; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const unit = parseUnitLine(line);
    if (!unit) continue;

    // Validate status enum
    if (!VALID_STATUSES.has(unit.status)) {
      errors.push({
        field: `unit[${units.length}].status`,
        message: `Unit "${unit.slug}": invalid status "${unit.status}". Valid: ${[...VALID_STATUSES].join(', ')}`,
      });
    }

    // Validate needs-review has flagged
    if (unit.status === 'needs-review' && !unit.flagged) {
      errors.push({
        field: `unit[${units.length}].flagged`,
        message: `Unit "${unit.slug}": status "needs-review" requires "flagged: {concept}"`,
      });
    }

    // Validate error has reason
    if (unit.status === 'error' && !unit.reason) {
      errors.push({
        field: `unit[${units.length}].reason`,
        message: `Unit "${unit.slug}": status "error" requires "reason: {text}"`,
      });
    }

    units.push(unit);
  }

  // Parse tests section
  const tests = [];
  if (testsHeader !== -1) {
    for (let i = testsHeader + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (line.startsWith('#')) break;
      if (line.startsWith('- ')) {
        tests.push(line.slice(2).trim());
      }
    }
  }

  return { data: { chapter, units, tests }, errors };
}

// ─── createProgress ──────────────────────────────────────────────────────────

/**
 * Create a new progress.md content string with all units as "pending".
 *
 * @param {string} chapter  Chapter slug.
 * @param {string[]} unitSlugs  Ordered list of unit slugs.
 * @returns {string} Markdown string (LF line endings).
 */
export function createProgress(chapter, unitSlugs) {
  const units = unitSlugs.map(slug => ({
    slug,
    status: 'pending',
    date: null,
    score: null,
    flagged: null,
    reason: null,
  }));

  const unitLines = units.map(serializeUnitLine);
  const summaryLines = computeSummaryLines(units, null);

  return [
    `# Progress — ${chapter}`,
    '',
    '## Units',
    ...unitLines,
    '',
    '## Summary',
    ...summaryLines,
    '',
    '## Tests',
    '',
  ].join('\n');
}

// ─── updateUnitStatus ────────────────────────────────────────────────────────

/**
 * Update a unit's status (and optional score/flagged/reason) and regenerate
 * the Summary counts. Preserves the Tests section.
 *
 * @param {string} content
 * @param {string} slug  The unit slug to update.
 * @param {string} status  New status (must be in VALID_STATUSES).
 * @param {string} date  Date string (YYYY-MM-DD).
 * @param {{ score?:string, flagged?:string, reason?:string }} opts
 * @returns {string} Updated Markdown string (LF line endings).
 */
export function updateUnitStatus(content, slug, status, date, opts = {}) {
  const lines = normalize(content).split('\n');

  const unitsHeader = lines.findIndex(l => l === '## Units');
  const summaryHeader = lines.findIndex(l => l === '## Summary');
  const testsHeader = lines.findIndex(l => l === '## Tests');

  const unitsEnd = summaryHeader !== -1 ? summaryHeader :
    testsHeader !== -1 ? testsHeader :
    lines.length;

  // Update the target unit line
  const updatedUnitLines = [];
  for (let i = unitsHeader + 1; i < unitsEnd; i++) {
    const line = lines[i];
    if (!line.trim()) {
      updatedUnitLines.push(line);
      continue;
    }
    const unit = parseUnitLine(line);
    if (unit && unit.slug === slug) {
      const newUnit = {
        slug,
        status,
        date,
        score: status === 'complete' && opts.score ? opts.score : null,
        flagged: status === 'needs-review' && opts.flagged ? opts.flagged : null,
        reason: status === 'error' && opts.reason ? opts.reason : null,
      };
      updatedUnitLines.push(serializeUnitLine(newUnit));
    } else {
      updatedUnitLines.push(line);
    }
  }

  // Rebuild all units to compute summary
  const allUnits = [];
  for (const line of updatedUnitLines) {
    const unit = parseUnitLine(line);
    if (unit) allUnits.push(unit);
  }

  // Determine last session date (the date passed in)
  const summaryLines = computeSummaryLines(allUnits, date);

  // Get tests section lines
  const testsLines = [];
  if (testsHeader !== -1) {
    for (let i = testsHeader + 1; i < lines.length; i++) {
      testsLines.push(lines[i]);
    }
    // Trim trailing empty lines from tests section
    while (testsLines.length > 0 && !testsLines[testsLines.length - 1].trim()) {
      testsLines.pop();
    }
  }

  // Reconstruct document
  const result = [
    ...lines.slice(0, unitsHeader + 1),
    ...updatedUnitLines,
    '',
    '## Summary',
    ...summaryLines,
  ];

  if (testsHeader !== -1) {
    result.push('', '## Tests', ...testsLines);
  }

  // Ensure trailing newline
  const joined = result.join('\n');
  return joined.endsWith('\n') ? joined : joined + '\n';
}

// ─── addTestEntry ─────────────────────────────────────────────────────────────

/**
 * Append a new test entry to the ## Tests section. If the section is missing,
 * it is created.
 *
 * @param {string} content
 * @param {string} date  YYYY-MM-DD
 * @param {string} score  e.g. "88%"
 * @param {string} details  Description string
 * @returns {string} Updated Markdown string (LF line endings).
 */
export function addTestEntry(content, date, score, details) {
  const text = normalize(content);
  const newLine = `- ${date} — ${details}: ${score}`;

  const testsHeader = '## Tests';
  const idx = text.indexOf(`\n${testsHeader}`);

  if (idx === -1) {
    // No Tests section — append it
    const trimmed = text.trimEnd();
    return `${trimmed}\n\n${testsHeader}\n${newLine}\n`;
  }

  // `## Tests` is the trailing section in the canonical layout —
  // createProgress and updateUnitStatus always emit it LAST — so a new entry
  // is correctly appended at end-of-document (after trimming any trailing
  // blank line). This relies on that ordering invariant, not on locating the
  // section's last line.
  const trimmed = text.trimEnd();
  return `${trimmed}\n${newLine}\n`;
}
