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
 * DELIMITER / ESCAPING / ANCHORING RULE (loss-free, pipe-safe):
 *
 *   The on-disk field separator between question segments is " | "
 *   (space-pipe-space). Because LLM-generated business/finance/accounting
 *   questions can legitimately contain `|` or ` | ` (e.g. T-account columns,
 *   "A | B" alternatives, ratio notation), serialization ESCAPES every
 *   literal backslash and pipe inside the *content* fields (question text,
 *   each option, answer) and parsing UNESCAPES them, so the round-trip is
 *   loss-free:
 *
 *     escape:   `\` → `\\`   then   `|` → `\|`   (backslash first)
 *     unescape: `\\` → `\`         `\|` → `|`    (single left-to-right pass)
 *
 *   After escaping, a *bare* `|` can only ever be the structural separator,
 *   never content. Parsing is therefore done structurally, anchored on the
 *   bold markers, located FROM THE RIGHT:
 *
 *     1. Strip the leading `N. [FMT] ` prefix (FMT ∈ {MC,SA,TF,SC}).
 *     2. Split the remainder on the raw ` | ` separator.
 *     3. The LAST segment MUST match `**Status: …**`; the SECOND-TO-LAST
 *        MUST match `**Answer: …**`. These bold markers are the anchors.
 *     4. Everything BEFORE `**Answer:**` is: segment[0] = question text;
 *        segment[1..] = options. MC must have ≥1 option; SA/TF/SC must
 *        have none (the content fields never contain a bare ` | ` after
 *        escaping, so this segmentation is unambiguous).
 *     5. Unescape text / each option / answer on the way out.
 *
 *   The escape makes the round-trip total: `parse(create(q))` recovers the
 *   EXACT original text/options/answer, pipes and backslashes included.
 *   There is NO remaining content restriction. A line that cannot be
 *   resolved unambiguously (missing `[FMT]`, unknown FMT, missing
 *   `**Answer:**` or `**Status:**` anchor, MC with zero options, invalid
 *   status enum) is NOT silently truncated — it pushes a specific
 *   `{ field: 'question[i]…', message }` into `errors` (module-wide
 *   structured-error contract; Spec §5.2 repair prompt).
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

import { normalize, extractBulletField } from './_md-util.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** @type {Set<string>} */
const VALID_PHASES = new Set(['explain', 'checkpoint', 'evaluate']);

/** @type {Set<string>} */
const VALID_Q_STATUSES = new Set(['correct', 'incorrect', 'pending', 'unanswered']);

/** @type {Set<string>} */
const VALID_FORMATS = new Set(['MC', 'SA', 'TF', 'SC']);

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Escape a content field so it can be embedded between ` | ` separators
 * without colliding with the structural pipe. Backslash MUST be escaped
 * first so the pipe escape is unambiguous.
 *   `\` → `\\`   then   `|` → `\|`
 * @param {string} s
 * @returns {string}
 */
function escapeField(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

/**
 * Reverse {@link escapeField} in a single left-to-right pass so an escaped
 * backslash is never re-interpreted: `\\` → `\`, `\|` → `|`. A trailing lone
 * backslash (should not occur in well-formed output) is preserved verbatim.
 * @param {string} s
 * @returns {string}
 */
function unescapeField(s) {
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && i + 1 < s.length) {
      const next = s[i + 1];
      if (next === '\\' || next === '|') {
        out += next;
        i++;
        continue;
      }
    }
    out += c;
  }
  return out;
}

/**
 * Split a question line body on the STRUCTURAL ` | ` separator only. A pipe
 * that is escaped (`\|`) — or any pipe preceded by an odd run of backslashes —
 * is content and must NOT split. Because every content pipe is escaped by
 * {@link escapeField}, a bare ` | ` here is always the separator.
 * @param {string} body
 * @returns {string[]} Raw (still-escaped) segments.
 */
function splitStructural(body) {
  const segments = [];
  let cur = '';
  for (let i = 0; i < body.length; i++) {
    // Candidate separator: a literal " | " starting at i.
    if (
      body[i] === ' ' &&
      body[i + 1] === '|' &&
      body[i + 2] === ' '
    ) {
      // Count trailing backslashes already accumulated in `cur`. An odd count
      // means the pipe is escaped (part of content) → not a separator.
      let bs = 0;
      let k = cur.length - 1;
      while (k >= 0 && cur[k] === '\\') {
        bs++;
        k--;
      }
      if (bs % 2 === 0) {
        segments.push(cur);
        cur = '';
        i += 2; // consume " | "
        continue;
      }
    }
    cur += body[i];
  }
  segments.push(cur);
  return segments;
}

/**
 * Parse a single question line. Pipe-safe and loss-free: content fields are
 * unescaped on the way out; structure is anchored on the `**Answer:**` /
 * `**Status:**` bold markers located from the right. An unresolvable line
 * yields a structured error (never a silent truncation, never a throw).
 *
 * @param {string} line
 * @param {number} lineIdx  Zero-based index for error reporting.
 * @returns {{ q: {format:string, text:string, options:string[], answer:string, status:string}|null,
 *             err: {field:string,message:string}|null }}
 */
function parseQuestionLine(line, lineIdx) {
  // Must start with the EXACT serializer prefix "N. [FMT] " — one literal
  // space after "." and after "]" (serializeQuestion is the only writer and
  // emits exactly that; the Spec §3.7 example uses the same single spaces).
  // Using `\s+` here was greedy and swallowed leading whitespace that belongs
  // to the question text content (I1), e.g. text " | " or " leading". The
  // body is captured with [\s\S]+ so an all-whitespace body still matches.
  const lineMatch = line.match(/^\d+\. \[([A-Z]+)\] ([\s\S]+)$/);
  if (!lineMatch) {
    return { q: null, err: { field: `question[${lineIdx}]`, message: `Cannot parse question line (missing "N. [FMT] " prefix): "${line.slice(0, 60)}"` } };
  }

  const format = lineMatch[1];
  const rest = lineMatch[2];

  if (!VALID_FORMATS.has(format)) {
    return { q: null, err: { field: `question[${lineIdx}].format`, message: `Unknown question format "${format}". Valid: ${[...VALID_FORMATS].join(', ')}` } };
  }

  // Split on the STRUCTURAL separator only (escaped pipes stay in content).
  const segments = splitStructural(rest);

  if (segments.length < 3) {
    return { q: null, err: { field: `question[${lineIdx}]`, message: `Question line has fewer than 3 structural segments (need text | **Answer:** | **Status:**): "${line.slice(0, 60)}"` } };
  }

  // Anchor FROM THE RIGHT: last = **Status:**, second-to-last = **Answer:**.
  // Trimmed copies are used ONLY for structural marker detection / error
  // messages; the CONTENT is captured from the RAW (untrimmed) segment so the
  // round-trip is byte-exact (Task 7 deterministic resume). The marker regex
  // tolerates an optional single leading space and uses `*` (not `+`) so an
  // empty / all-whitespace content value is captured rather than rejected.
  const rawStatusSeg = segments[segments.length - 1];
  const rawAnswerSeg = segments[segments.length - 2];

  const answerMatch = rawAnswerSeg.match(/^ ?\*\*Answer: ([\s\S]*?)\*\*$/);
  const statusMatch = rawStatusSeg.match(/^ ?\*\*Status: ([\s\S]*?)\*\*$/);

  if (!answerMatch) {
    return { q: null, err: { field: `question[${lineIdx}].answer`, message: `Missing "**Answer: ...**" anchor (expected as second-to-last segment), got: "${rawAnswerSeg.trim()}"` } };
  }
  if (!statusMatch) {
    return { q: null, err: { field: `question[${lineIdx}].status`, message: `Missing "**Status: ...**" anchor (expected as last segment), got: "${rawStatusSeg.trim()}"` } };
  }

  // Answer is content → unescape WITHOUT trimming (preserve edge whitespace).
  const answer = unescapeField(answerMatch[1]);
  // Status is a closed enum literal → trim is safe (and never has pipes, so
  // unescape is unnecessary). Enum check below rejects anything off-list.
  const status = statusMatch[1].trim();

  if (!VALID_Q_STATUSES.has(status)) {
    return { q: null, err: { field: `question[${lineIdx}].status`, message: `Invalid question status "${status}". Valid: ${[...VALID_Q_STATUSES].join(', ')}` } };
  }

  // Everything before **Answer:**  →  segment[0] = text, segment[1..] = options.
  // Content fields: unescape WITHOUT trimming so leading/trailing spaces (and
  // the pathological all-whitespace / " | " text) round-trip byte-exact.
  const text = unescapeField(segments[0]);
  const options = segments.slice(1, segments.length - 2).map(s => unescapeField(s));

  // MC must carry options; SA/TF/SC must not (post-escape this is unambiguous).
  if (format === 'MC' && options.length === 0) {
    return { q: null, err: { field: `question[${lineIdx}].options`, message: `MC question has no options (expected pipe-delimited "A) … | B) …")` } };
  }
  if (format !== 'MC' && options.length > 0) {
    return { q: null, err: { field: `question[${lineIdx}].options`, message: `${format} question must not have option segments, found ${options.length}` } };
  }

  return { q: { format, text, options, answer, status }, err: null };
}

/**
 * Serialize a question to a numbered list line. Content fields (text, each
 * option, answer) are escaped so any literal `|`/`\` round-trips losslessly.
 * @param {{ format:string, text:string, options:string[], answer:string, status:string }} q
 * @param {number} num  1-based question number.
 * @returns {string}
 */
function serializeQuestion(q, num) {
  const segments = [escapeField(q.text)];
  if (q.options && q.options.length > 0) {
    segments.push(...q.options.map(escapeField));
  }
  segments.push(`**Answer: ${escapeField(q.answer)}**`);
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

    const unitVal = extractBulletField(line, 'Unit');
    if (unitVal !== null) unit = unitVal;

    const phaseVal = extractBulletField(line, 'Phase');
    if (phaseVal !== null) phase = phaseVal;

    const checkpointVal = extractBulletField(line, 'Checkpoint index');
    if (checkpointVal !== null) checkpointIndex = checkpointVal;

    const attemptsVal = extractBulletField(line, 'Attempts on current question');
    if (attemptsVal !== null) attempts = parseInt(attemptsVal, 10);

    const flaggedVal = extractBulletField(line, 'Flagged so far');
    if (flaggedVal !== null) flagged = flaggedVal;

    const tsVal = extractBulletField(line, 'Timestamp');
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

    // Question line updates. Detector only (parse/serialize fidelity is
    // delegated to parseQuestionLine/serializeQuestion). Kept structurally
    // identical to the parser's prefix so detection never diverges from
    // parsing (e.g. on an all-whitespace question text).
    if (questionsHeader !== -1 && i > questionsHeader) {
      const qm = line.match(/^\d+\. \[[A-Z]+\] [\s\S]+$/);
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
