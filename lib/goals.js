/**
 * goals.js — goals.md parser and serializer.
 *
 * Spec §3.3 format:
 *   # Goals — {Course-Professor}
 *
 *   ## {Goal Name}
 *   - **Date:** YYYY-MM-DD
 *   - **Chapters:** ch01-foo, ch02-bar
 *   - **Status:** active
 *   - **Notes:** optional text
 *
 * Status enum: active | in-progress | completed | closed
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (all pure functions — no filesystem IO):
 *
 *   parseGoals(content)
 *     → { data: { course:string,
 *                 goals: [{ name, date, chapters, status, notes }] },
 *         errors: [{field, message}] }
 *
 *   createGoal(content, goal)
 *     → string (updated Markdown with goal appended, LF line endings)
 *
 *   updateGoalStatus(content, goalName, status)
 *     → string (updated Markdown, LF line endings)
 *
 * CRLF tolerance: all parse functions normalize \r\n → \n before processing.
 * LF contract:    all create/update functions emit \n only (no \r).
 */

// ─── Constants ────────────────────────────────────────────────────────────────

/** @type {Set<string>} */
const VALID_STATUSES = new Set(['active', 'in-progress', 'completed', 'closed']);

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * @param {string} s
 * @returns {string}
 */
function normalize(s) {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Extract the value from a bullet line `- **Field:** value`.
 * @param {string} line
 * @param {string} field
 * @returns {string|null}
 */
function extractBullet(line, field) {
  const re = new RegExp(`^- \\*\\*${field}:\\*\\*\\s*(.+?)\\s*$`);
  const m = line.match(re);
  return m ? m[1] : null;
}

/**
 * Serialize a goal block (no trailing newline after block).
 * @param {{ name:string, date:string, chapters:string[], status:string, notes:string|null }} goal
 * @returns {string}
 */
function serializeGoal(goal) {
  const lines = [
    `## ${goal.name}`,
    `- **Date:** ${goal.date}`,
    `- **Chapters:** ${goal.chapters.join(', ')}`,
    `- **Status:** ${goal.status}`,
  ];
  if (goal.notes) {
    lines.push(`- **Notes:** ${goal.notes}`);
  }
  return lines.join('\n');
}

// ─── parseGoals ───────────────────────────────────────────────────────────────

/**
 * Parse a goals.md content string.
 *
 * @param {string} content
 * @returns {{ data: { course:string,
 *             goals: Array<{name:string, date:string, chapters:string[],
 *                           status:string, notes:string|null}> },
 *             errors: Array<{field:string, message:string}> }}
 */
export function parseGoals(content) {
  const lines = normalize(content).split('\n');
  /** @type {Array<{field:string,message:string}>} */
  const errors = [];
  /** @type {Array<{name:string,date:string,chapters:string[],status:string,notes:string|null}>} */
  const goals = [];

  // Parse H1: "# Goals — {Course-Professor}"
  const h1Line = lines.find(l => l.startsWith('# Goals — '));
  let course = '';
  if (!h1Line) {
    errors.push({ field: 'h1', message: 'Missing or invalid H1: expected "# Goals — {Course-Professor}"' });
  } else {
    course = h1Line.slice('# Goals — '.length).trim();
  }

  // Collect H2 block start positions
  const h2Starts = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) {
      h2Starts.push(i);
    }
  }

  for (let bi = 0; bi < h2Starts.length; bi++) {
    const startIdx = h2Starts[bi];
    const endIdx = bi + 1 < h2Starts.length ? h2Starts[bi + 1] : lines.length;
    const blockLines = lines.slice(startIdx, endIdx);

    const name = blockLines[0].slice(3).trim(); // remove "## "

    let date = null;
    let chapters = null;
    let status = null;
    let notes = null;

    for (const line of blockLines.slice(1)) {
      const dateVal = extractBullet(line, 'Date');
      if (dateVal !== null) date = dateVal;

      const chapVal = extractBullet(line, 'Chapters');
      if (chapVal !== null) chapters = chapVal.split(',').map(s => s.trim()).filter(Boolean);

      const statusVal = extractBullet(line, 'Status');
      if (statusVal !== null) status = statusVal;

      const notesVal = extractBullet(line, 'Notes');
      if (notesVal !== null) notes = notesVal;
    }

    // Validate required fields
    if (!date) {
      errors.push({
        field: `goal[${bi}].date`,
        message: `Goal "${name}" is missing required "Date" field`,
      });
    }
    if (!chapters) {
      errors.push({
        field: `goal[${bi}].chapters`,
        message: `Goal "${name}" is missing required "Chapters" field`,
      });
    }
    if (!status) {
      errors.push({
        field: `goal[${bi}].status`,
        message: `Goal "${name}" is missing required "Status" field`,
      });
    } else if (!VALID_STATUSES.has(status)) {
      errors.push({
        field: `goal[${bi}].status`,
        message: `Goal "${name}": invalid status "${status}". Valid: ${[...VALID_STATUSES].join(', ')}`,
      });
    }

    goals.push({
      name,
      date: date || '',
      chapters: chapters || [],
      status: status || '',
      notes,
    });
  }

  return { data: { course, goals }, errors };
}

// ─── createGoal ──────────────────────────────────────────────────────────────

/**
 * Append a new goal to an existing goals.md content string.
 *
 * @param {string} content
 * @param {{ name:string, date:string, chapters:string[], status:string, notes:string|null }} goal
 * @returns {string} Updated Markdown string (LF line endings).
 */
export function createGoal(content, goal) {
  const text = normalize(content).trimEnd();
  return `${text}\n\n${serializeGoal(goal)}\n`;
}

// ─── updateGoalStatus ────────────────────────────────────────────────────────

/**
 * Update the Status field of a named goal.
 *
 * @param {string} content
 * @param {string} goalName
 * @param {string} status  New status value.
 * @returns {string} Updated Markdown string (LF line endings).
 */
export function updateGoalStatus(content, goalName, status) {
  const lines = normalize(content).split('\n');
  const targetH2 = `## ${goalName}`;

  let inBlock = false;
  const result = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      inBlock = line === targetH2;
    }
    if (inBlock && line.match(/^- \*\*Status:\*\*/)) {
      result.push(`- **Status:** ${status}`);
    } else {
      result.push(line);
    }
  }

  return result.join('\n');
}
