/**
 * active-session.js — active-session.md parser and serializer.
 *
 * Spec §3.7 format:
 *   # Active Session — {chapter-slug}
 *
 *   - **Unit:** {slug}
 *   - **Phase:** explain|checkpoint|evaluate
 *   - **Checkpoint index:** N of M
 *   - **Attempts on current question:** N
 *   - **Flagged so far:** text
 *   - **Timestamp:** ISO-8601
 *
 *   ## Checkpoint Questions
 *   1. [MC] text | A) opt | B) opt | ... | **Answer: X** | **Status: Y**
 *   2. [SA] text | **Answer: text** | **Status: Y**
 *   3. [TF] text | **Answer: True/False** | **Status: Y**
 *
 * ─────────────────────────────────────────────────────────────────────────
 * DELIMITER / ESCAPING RULE (documented per task brief):
 *
 *   Question lines are delimited by " | " (space-pipe-space).
 *   The structural segments are always the final two: "**Answer: X**" and
 *   "**Status: Y**", identified by the bold marker pattern (**...**).
 *   Options (MC) are the middle segments between the question text and Answer.
 *   SA/TF/SC have no options — the segment after question text goes straight
 *   to **Answer:**.
 *
 *   ASSUMPTION: question text, option text, answer text, and heading cells
 *   MUST NOT contain the literal " | " (space-pipe-space) sequence, since
 *   that is the structural delimiter. A bare "|" without surrounding spaces
 *   is safe (e.g., "2|3"). This is the same constraint documented in
 *   unit-index.js for table cells. If a question must contain " | ", it should
 *   be reworded or escaped by the question generator (Tasks 7/8), not here.
 *
 *   Question status enum: correct | incorrect | pending | unanswered
 *   Phase enum:           explain | checkpoint | evaluate
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (all pure functions — no filesystem IO):
 *
 *   parseActiveSession(content)
 *     → { data: { chapter, unit, phase, checkpointIndex, attempts, flagged,
 *                 timestamp, questions: [{format, text, options, answer, status}] },
 *         errors: [{field, message}] }
 *
 *   createActiveSession(chapter, unit, phase, questions)
 *     → string (Markdown, LF line endings)
 *
 *   updateActiveSession(content, updates)
 *     → string (updated Markdown, LF line endings)
 *     updates: { phase?, checkpointIndex?, attempts?, flagged?, timestamp?,
 *                questionUpdates?: [{index, status}] }
 *
 * CRLF tolerance: all parse functions normalize \r\n → \n before processing.
 * LF contract:    all create/update functions emit \n only (no \r).
 */

// ─── Constants ────────────────────────────────────────────────────────────────

/** @type {Set<string>} */
const VALID_PHASES = new Set(['explain', 'checkpoint', 'evaluate']);

/** @type {Set<string>} */
const VALID_Q_STATUSES = new Set(['correct', 'incorrect', 'pending', 'unanswered']);

/** @type {Set<string>} */
const VALID_FORMATS = new Set(['MC', 'SA', 'TF', 'SC']);

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * @param {string} s
 * @returns {string}
 */
function normalize(s) {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Extract a bold-field value from header lines:
 *   - **Field:** value
 * @param {string} line
 * @param {string} field  Regex-safe field name.
 * @returns {string|null}
 */
function extractHeader(line, field) {
  const re = new RegExp(`^- \\*\\*${field}:\\*\\*\\s*(.+?)\\s*$`);
  const m = line.match(re);
  return m ? m[1] : null;
}

/**
 * Parse a single question line.
 * Format: `{n}. [{FORMAT}] {text} | [A) ...| B) ...| ...] | **Answer: X** | **Status: Y**`
 *
 * Segments are split by " | " (space-pipe-space).
 * The last two segments must be **Answer: ...** and **Status: ...**.
 * For MC: intermediate segments (between text-segment and Answer) are options.
 * For SA/TF/SC: no option segments.
 *
 * @param {string} line
 * @param {number} lineIdx  Zero-based index for error reporting.
 * @returns {{ q: {format:string, text:string, options:string[], answer:string, status:string}|null,
 *             err: {field:string,message:string}|null }}
 */
function parseQuestionLine(line, lineIdx) {
  // Must start with "N. [FORMAT] ..."
  const lineMatch = line.match(/^\d+\.\s+\[([A-Z]+)\]\s+(.+)$/);
  if (!lineMatch) {
    return { q: null, err: { field: `question[${lineIdx}]`, message: `Cannot parse question line: "${line.slice(0, 60)}"` } };
  }

  const format = lineMatch[1];
  const rest = lineMatch[2];

  if (!VALID_FORMATS.has(format)) {
    return { q: null, err: { field: `question[${lineIdx}].format`, message: `Unknown question format "${format}"` } };
  }

  // Split by " | " to get all segments
  const segments = rest.split(' | ');

  if (segments.length < 3) {
    return { q: null, err: { field: `question[${lineIdx}]`, message: `Question line has fewer than 3 segments: "${line.slice(0, 60)}"` } };
  }

  // Last two segments must be **Answer: ...** and **Status: ...**
  const statusSeg = segments[segments.length - 1].trim();
  const answerSeg = segments[segments.length - 2].trim();

  const answerMatch = answerSeg.match(/^\*\*Answer:\s*(.+?)\*\*$/);
  const statusMatch = statusSeg.match(/^\*\*Status:\s*(.+?)\*\*$/);

  if (!answerMatch) {
    return { q: null, err: { field: `question[${lineIdx}].answer`, message: `Expected "**Answer: ...**" as second-to-last segment, got: "${answerSeg}"` } };
  }
  if (!statusMatch) {
    return { q: null, err: { field: `question[${lineIdx}].status`, message: `Expected "**Status: ...**" as last segment, got: "${statusSeg}"` } };
  }

  const answer = answerMatch[1].trim();
  const status = statusMatch[1].trim();

  if (!VALID_Q_STATUSES.has(status)) {
    return { q: null, err: { field: `question[${lineIdx}].status`, message: `Invalid question status "${status}". Valid: ${[...VALID_Q_STATUSES].join(', ')}` } };
  }

  // First segment is the question text
  const text = segments[0].trim();

  // Middle segments (between text and Answer) are options (for MC)
  const options = segments.slice(1, segments.length - 2).map(s => s.trim());

  return { q: { format, text, options, answer, status }, err: null };
}

/**
 * Serialize a question to a numbered list line.
 * @param {{ format:string, text:string, options:string[], answer:string, status:string }} q
 * @param {number} num  1-based question number.
 * @returns {string}
 */
function serializeQuestion(q, num) {
  const segments = [q.text];
  if (q.options && q.options.length > 0) {
    segments.push(...q.options);
  }
  segments.push(`**Answer: ${q.answer}**`);
  segments.push(`**Status: ${q.status}**`);
  return `${num}. [${q.format}] ${segments.join(' | ')}`;
}

// ─── parseActiveSession ──────────────────────────────────────────────────────

/**
 * Parse an active-session.md content string.
 *
 * @param {string} content
 * @returns {{ data: { chapter:string, unit:string, phase:string,
 *             checkpointIndex:string|null, attempts:number|null,
 *             flagged:string|null, timestamp:string|null,
 *             questions: Array<{format:string, text:string, options:string[],
 *                               answer:string, status:string}> },
 *             errors: Array<{field:string, message:string}> }}
 */
export function parseActiveSession(content) {
  const lines = normalize(content).split('\n');
  /** @type {Array<{field:string,message:string}>} */
  const errors = [];

  // Parse H1
  const h1Line = lines.find(l => l.startsWith('# Active Session — '));
  let chapter = '';
  if (!h1Line) {
    errors.push({ field: 'h1', message: 'Missing or invalid H1: expected "# Active Session — {chapter-slug}"' });
  } else {
    chapter = h1Line.slice('# Active Session — '.length).trim();
  }

  // Parse header fields (lines that start with "- **...")
  let unit = null;
  let phase = null;
  let checkpointIndex = null;
  let attempts = null;
  let flagged = null;
  let timestamp = null;

  for (const line of lines) {
    if (line.startsWith('## ')) break; // stop at first section

    const unitVal = extractHeader(line, 'Unit');
    if (unitVal !== null) unit = unitVal;

    const phaseVal = extractHeader(line, 'Phase');
    if (phaseVal !== null) phase = phaseVal;

    const checkpointVal = extractHeader(line, 'Checkpoint index');
    if (checkpointVal !== null) checkpointIndex = checkpointVal;

    const attemptsVal = extractHeader(line, 'Attempts on current question');
    if (attemptsVal !== null) attempts = parseInt(attemptsVal, 10);

    const flaggedVal = extractHeader(line, 'Flagged so far');
    if (flaggedVal !== null) flagged = flaggedVal;

    const tsVal = extractHeader(line, 'Timestamp');
    if (tsVal !== null) timestamp = tsVal;
  }

  // Validate required header fields
  if (!unit) {
    errors.push({ field: 'unit', message: 'Missing required header field "Unit"' });
  }
  if (!phase) {
    errors.push({ field: 'phase', message: 'Missing required header field "Phase"' });
  } else if (!VALID_PHASES.has(phase)) {
    errors.push({ field: 'phase', message: `Invalid phase "${phase}". Valid: ${[...VALID_PHASES].join(', ')}` });
  }
  if (!timestamp) {
    errors.push({ field: 'timestamp', message: 'Missing required header field "Timestamp"' });
  }

  // Find Checkpoint Questions section
  const questionsHeader = lines.findIndex(l => l === '## Checkpoint Questions');
  const questions = [];

  if (questionsHeader !== -1) {
    let qIdx = 0;
    for (let i = questionsHeader + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) continue;
      if (line.startsWith('## ')) break;

      const { q, err } = parseQuestionLine(line, qIdx);
      if (err) {
        errors.push(err);
        qIdx++;
        continue;
      }
      if (q) {
        questions.push(q);
        qIdx++;
      }
    }
  }

  return {
    data: {
      chapter,
      unit: unit || '',
      phase: phase || '',
      checkpointIndex,
      attempts,
      flagged,
      timestamp,
      questions,
    },
    errors,
  };
}

// ─── createActiveSession ─────────────────────────────────────────────────────

/**
 * Create a new active-session.md content string.
 *
 * @param {string} chapter  Chapter slug.
 * @param {string} unit     Unit slug.
 * @param {string} phase    Phase enum: explain|checkpoint|evaluate.
 * @param {Array<{format:string, text:string, options:string[],
 *               answer:string, status:string}>} questions
 * @returns {string} Markdown string (LF line endings).
 */
export function createActiveSession(chapter, unit, phase, questions) {
  const timestamp = new Date().toISOString().replace(/\.\d{3}Z$/, '');

  const headerLines = [
    `# Active Session — ${chapter}`,
    '',
    `- **Unit:** ${unit}`,
    `- **Phase:** ${phase}`,
    `- **Checkpoint index:** 1 of ${questions.length || 0}`,
    `- **Attempts on current question:** 0`,
    `- **Timestamp:** ${timestamp}`,
  ];

  if (questions.length === 0) {
    return [...headerLines, ''].join('\n');
  }

  const questionLines = questions.map((q, i) => serializeQuestion(q, i + 1));

  return [
    ...headerLines,
    '',
    '## Checkpoint Questions',
    ...questionLines,
    '',
  ].join('\n');
}

// ─── updateActiveSession ─────────────────────────────────────────────────────

/**
 * Update header fields and/or individual question statuses.
 *
 * @param {string} content
 * @param {{ phase?:string, checkpointIndex?:string, attempts?:number,
 *           flagged?:string, timestamp?:string,
 *           questionUpdates?: Array<{index:number, status:string}> }} updates
 * @returns {string} Updated Markdown string (LF line endings).
 */
export function updateActiveSession(content, updates = {}) {
  const lines = normalize(content).split('\n');
  const qUpdates = updates.questionUpdates || [];

  // Build a map from 0-based question index → new status
  /** @type {Map<number, string>} */
  const qStatusMap = new Map();
  for (const u of qUpdates) {
    qStatusMap.set(u.index, u.status);
  }

  const questionsHeader = lines.findIndex(l => l === '## Checkpoint Questions');
  let qIdx = 0;
  const result = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Header field updates
    if (!line.startsWith('## ') && line.startsWith('- **')) {
      if (updates.phase !== undefined && line.match(/^- \*\*Phase:\*\*/)) {
        result.push(`- **Phase:** ${updates.phase}`);
        continue;
      }
      if (updates.checkpointIndex !== undefined && line.match(/^- \*\*Checkpoint index:\*\*/)) {
        result.push(`- **Checkpoint index:** ${updates.checkpointIndex}`);
        continue;
      }
      if (updates.attempts !== undefined && line.match(/^- \*\*Attempts on current question:\*\*/)) {
        result.push(`- **Attempts on current question:** ${updates.attempts}`);
        continue;
      }
      if (updates.flagged !== undefined && line.match(/^- \*\*Flagged so far:\*\*/)) {
        result.push(`- **Flagged so far:** ${updates.flagged}`);
        continue;
      }
      if (updates.flagged !== undefined && !line.match(/^- \*\*(Unit|Phase|Checkpoint|Attempts|Flagged|Timestamp):\*\*/)) {
        // Not a known header field — pass through
        result.push(line);
        continue;
      }
      if (updates.timestamp !== undefined && line.match(/^- \*\*Timestamp:\*\*/)) {
        result.push(`- **Timestamp:** ${updates.timestamp}`);
        continue;
      }
    }

    // Handle "Flagged so far" insertion: if updates.flagged is set but the field
    // didn't exist, insert it before Timestamp
    if (updates.flagged !== undefined && line.match(/^- \*\*Timestamp:\*\*/)) {
      // Check if there's already a flagged line (we'll handle it above)
      // Only insert if not already present in the source
      const hasFlaggedLine = lines.some(l => l.match(/^- \*\*Flagged so far:\*\*/));
      if (!hasFlaggedLine) {
        result.push(`- **Flagged so far:** ${updates.flagged}`);
      }
    }

    // Question line updates
    if (questionsHeader !== -1 && i > questionsHeader) {
      const qm = line.match(/^(\d+)\.\s+\[([A-Z]+)\]\s+(.+)$/);
      if (qm) {
        const newStatus = qStatusMap.get(qIdx);
        if (newStatus !== undefined) {
          // Re-parse and re-serialize with new status
          const { q } = parseQuestionLine(line, qIdx);
          if (q) {
            const updated = { ...q, status: newStatus };
            result.push(serializeQuestion(updated, qIdx + 1));
            qIdx++;
            continue;
          }
        }
        qIdx++;
      }
    }

    result.push(line);
  }

  const joined = result.join('\n');
  return joined.endsWith('\n') ? joined : joined + '\n';
}
