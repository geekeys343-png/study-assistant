/**
 * session-log.js — sessions/session-{YYYYMMDD}-{HHMMSS}.md parser/serializer.
 *
 * Spec §3.4 format:
 *   # Session Log — 2026-05-16
 *
 *   - **Goal:** Midterm Exam — Marketing Principles
 *   - **Chapter:** ch01-introduction
 *   - **Duration:** ~25 minutes
 *   - **Units covered:** 01-what-is-marketing (complete), 02-marketing-mix (needs-review)
 *   - **Concepts flagged:** 4Ps definition — confused product vs. place
 *   - **Checkpoint scores:** Unit 01: 4/4, Unit 02: 2/4
 *   - **Next up:** 03-market-environment
 *
 * Schema rules (Spec §3.4): one file per session per chapter; written by the
 * Learn spoke at session end; read by Hub for "last session" display. The H1
 * carries the session date; the artifact filename carries the timestamp.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * PURE module — NO filesystem IO, NO lib/brain.js import (Task 3 parser-purity
 * constraint). Mirrors the registry/progress/goals/active-session contract:
 *   - parse* normalizes \r\n / \r → \n, NEVER throws, returns
 *     { data, errors:[{field,message}] } with salvaged data alongside errors.
 *   - create* / serialize* emit LF only (the caller owns the line endings;
 *     brain.js writeMarkdownAtomic writes the content verbatim).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (HARD CONTRACT — Task 7 Learn imports the writer):
 *
 *   parseSessionLog(content)
 *     → { data: {
 *           date:            string,        // from the H1; '' if H1 missing
 *           goal:            string|null,   // 'none' for unguided sessions
 *           chapter:         string|null,
 *           duration:        string|null,   // free text e.g. "~25 minutes"
 *           unitsCovered:    Array<{slug:string, status:string}>,
 *           conceptsFlagged: string|null,   // free text; null if line absent
 *           checkpointScores:Array<{unit:string, score:string}>,
 *           nextUp:          string|null
 *         },
 *         errors: Array<{field:string, message:string}> }
 *
 *   createSessionLog({
 *           date, goal?, chapter, duration?, unitsCovered?, conceptsFlagged?,
 *           checkpointScores?, nextUp?
 *         }) → string  (LF Markdown; omitted optionals default sensibly:
 *                        goal → 'none', duration → '~0 minutes',
 *                        conceptsFlagged → 'none', arrays → [], nextUp → '-')
 *
 *   sessionLogFilename(date = new Date())
 *     → 'session-YYYYMMDD-HHMMSS.md'  (UTC components, zero-padded)
 *
 * Round-trip guarantee: parseSessionLog(createSessionLog(x)) recovers x's
 * fields (with the documented defaults applied for omitted optionals).
 */

import { normalize, extractBulletField } from './_md-util.js';

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Parse a "units covered" value: comma-separated `slug (status)` items.
 *   "01-intro (complete), 02-mix (needs-review)"
 * A bare slug with no parenthesised status defaults to status 'in-progress'
 * (a session that touched a unit without completing/flagging it). "none" /
 * empty → [].
 * @param {string} value
 * @returns {Array<{slug:string,status:string}>}
 */
function parseUnitsCovered(value) {
  const v = value.trim();
  if (!v || v.toLowerCase() === 'none') return [];
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const m = item.match(/^(.+?)\s*\(([^)]*)\)\s*$/);
      if (m) return { slug: m[1].trim(), status: m[2].trim() };
      return { slug: item, status: 'in-progress' };
    });
}

/**
 * Parse a "checkpoint scores" value: comma-separated `label: score` items.
 *   "Unit 01: 4/4, Unit 02: 2/4"
 * "none" / empty → [].
 * @param {string} value
 * @returns {Array<{unit:string,score:string}>}
 */
function parseCheckpointScores(value) {
  const v = value.trim();
  if (!v || v.toLowerCase() === 'none') return [];
  return v
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((item) => {
      const idx = item.lastIndexOf(':');
      if (idx === -1) return { unit: item.trim(), score: '' };
      return {
        unit: item.slice(0, idx).trim(),
        score: item.slice(idx + 1).trim(),
      };
    });
}

/** Serialize the units-covered field value (or "none"). */
function serializeUnitsCovered(units) {
  if (!units || units.length === 0) return 'none';
  return units.map((u) => `${u.slug} (${u.status})`).join(', ');
}

/** Serialize the checkpoint-scores field value (or "none"). */
function serializeCheckpointScores(scores) {
  if (!scores || scores.length === 0) return 'none';
  return scores.map((s) => `${s.unit}: ${s.score}`).join(', ');
}

// ─── parseSessionLog ──────────────────────────────────────────────────────────

/**
 * Parse a session-log Markdown content string. Never throws; malformed input
 * yields structured errors plus whatever could be salvaged.
 *
 * @param {string} content
 * @returns {{ data: { date:string, goal:string|null, chapter:string|null,
 *             duration:string|null,
 *             unitsCovered:Array<{slug:string,status:string}>,
 *             conceptsFlagged:string|null,
 *             checkpointScores:Array<{unit:string,score:string}>,
 *             nextUp:string|null },
 *             errors: Array<{field:string,message:string}> }}
 */
export function parseSessionLog(content) {
  const lines = normalize(String(content ?? '')).split('\n');
  /** @type {Array<{field:string,message:string}>} */
  const errors = [];

  // H1: "# Session Log — {date}"
  const h1Line = lines.find((l) => l.startsWith('# Session Log — '));
  let date = '';
  if (!h1Line) {
    errors.push({
      field: 'h1',
      message: 'Missing or invalid H1: expected "# Session Log — {date}"',
    });
  } else {
    date = h1Line.slice('# Session Log — '.length).trim();
    if (!date) {
      errors.push({
        field: 'h1',
        message: 'H1 is missing the session date',
      });
    }
  }

  let goal = null;
  let chapter = null;
  let duration = null;
  let unitsCovered = [];
  let conceptsFlagged = null;
  let checkpointScores = [];
  let nextUp = null;

  for (const line of lines) {
    if (line.startsWith('## ')) break; // metadata bullets only precede sections

    const gVal = extractBulletField(line, 'Goal');
    if (gVal !== null) goal = gVal;

    const cVal = extractBulletField(line, 'Chapter');
    if (cVal !== null) chapter = cVal;

    const dVal = extractBulletField(line, 'Duration');
    if (dVal !== null) duration = dVal;

    const uVal = extractBulletField(line, 'Units covered');
    if (uVal !== null) unitsCovered = parseUnitsCovered(uVal);

    const fVal = extractBulletField(line, 'Concepts flagged');
    if (fVal !== null) conceptsFlagged = fVal;

    const sVal = extractBulletField(line, 'Checkpoint scores');
    if (sVal !== null) checkpointScores = parseCheckpointScores(sVal);

    const nVal = extractBulletField(line, 'Next up');
    if (nVal !== null) nextUp = nVal;
  }

  // Chapter is the only structurally-required bullet (it scopes the file:
  // "one file per session per chapter").
  if (!chapter) {
    errors.push({
      field: 'chapter',
      message: 'Missing required field "Chapter"',
    });
  }

  return {
    data: {
      date,
      goal,
      chapter,
      duration,
      unitsCovered,
      conceptsFlagged,
      checkpointScores,
      nextUp,
    },
    errors,
  };
}

// ─── createSessionLog ─────────────────────────────────────────────────────────

/**
 * Serialize a completed session to a session-log Markdown string (LF only).
 * Omitted optionals get the documented defaults so the round-trip is total.
 *
 * @param {{ date:string, goal?:string|null, chapter:string,
 *           duration?:string|null,
 *           unitsCovered?:Array<{slug:string,status:string}>,
 *           conceptsFlagged?:string|null,
 *           checkpointScores?:Array<{unit:string,score:string}>,
 *           nextUp?:string|null }} session
 * @returns {string}
 */
export function createSessionLog(session = {}) {
  const {
    date = '',
    goal,
    chapter = '',
    duration,
    unitsCovered,
    conceptsFlagged,
    checkpointScores,
    nextUp,
  } = session;

  return (
    [
      `# Session Log — ${date}`,
      '',
      `- **Goal:** ${goal == null || goal === '' ? 'none' : goal}`,
      `- **Chapter:** ${chapter}`,
      `- **Duration:** ${
        duration == null || duration === '' ? '~0 minutes' : duration
      }`,
      `- **Units covered:** ${serializeUnitsCovered(unitsCovered)}`,
      `- **Concepts flagged:** ${
        conceptsFlagged == null || conceptsFlagged === ''
          ? 'none'
          : conceptsFlagged
      }`,
      `- **Checkpoint scores:** ${serializeCheckpointScores(
        checkpointScores,
      )}`,
      `- **Next up:** ${nextUp == null || nextUp === '' ? '-' : nextUp}`,
    ].join('\n') + '\n'
  );
}

// ─── sessionLogFilename ───────────────────────────────────────────────────────

/**
 * Build the §3.4 artifact filename `session-{YYYYMMDD}-{HHMMSS}.md` from a
 * Date, using UTC components (deterministic across machine timezones; matches
 * the registry/active-session timestamp convention).
 *
 * @param {Date} [date=new Date()]
 * @returns {string}
 */
export function sessionLogFilename(date = new Date()) {
  const p2 = (n) => String(n).padStart(2, '0');
  const y = date.getUTCFullYear();
  const mo = p2(date.getUTCMonth() + 1);
  const d = p2(date.getUTCDate());
  const h = p2(date.getUTCHours());
  const mi = p2(date.getUTCMinutes());
  const s = p2(date.getUTCSeconds());
  return `session-${y}${mo}${d}-${h}${mi}${s}.md`;
}
