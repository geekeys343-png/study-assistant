/**
 * registry.js — Study Registry (Brain/registry.md) parser and serializer.
 *
 * Spec §3.1 format:
 *   # Study Registry
 *
 *   ## {Subject} / {Course-Professor}
 *   - **Chapters:** ch01-foo, ch02-bar
 *   - **Added:** YYYY-MM-DD
 *   - **Last session:** YYYY-MM-DD
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (all pure functions — no filesystem IO):
 *
 *   parseRegistry(content)
 *     → { data: { entries: [{ subject, course, chapters, added, lastSession }] },
 *         errors: [{ field, message }] }
 *
 *   addRegistryEntry(content, entry)
 *     → string (updated Markdown, LF line endings)
 *
 *   updateLastSession(content, subject, course, date)
 *     → string (updated Markdown, LF line endings)
 *
 * CRLF tolerance: all parse functions normalize \r\n → \n before processing.
 * LF contract:    all create/update functions emit \n only (no \r).
 */

// ─── Internal helpers ────────────────────────────────────────────────────────

/**
 * Strip \r from content (CRLF → LF normalization).
 * @param {string} s
 * @returns {string}
 */
function normalize(s) {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Extract the value from a bullet line like `- **Field:** value`.
 * @param {string} line
 * @param {string} field
 * @returns {string|null}
 */
function extractBullet(line, field) {
  const re = new RegExp(`^- \\*\\*${field}:\\*\\*\\s*(.+?)\\s*$`);
  const m = line.match(re);
  return m ? m[1] : null;
}

// ─── parseRegistry ────────────────────────────────────────────────────────────

/**
 * Parse a registry.md content string.
 *
 * @param {string} content
 * @returns {{ data: { entries: Array<{subject:string, course:string,
 *             chapters:string[], added:string, lastSession:string}> },
 *             errors: Array<{field:string, message:string}> }}
 */
export function parseRegistry(content) {
  const lines = normalize(content).split('\n');
  /** @type {Array<{field:string,message:string}>} */
  const errors = [];
  /** @type {Array<{subject:string,course:string,chapters:string[],added:string,lastSession:string}>} */
  const entries = [];

  // Check H1
  const h1Line = lines.find(l => l.startsWith('# '));
  if (!h1Line || !h1Line.match(/^# Study Registry/)) {
    errors.push({ field: 'h1', message: 'Missing or invalid H1: expected "# Study Registry"' });
  }

  // Collect H2 blocks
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

    const h2 = blockLines[0].slice(3).trim(); // remove "## "
    // Parse "Subject / Course-Professor"
    const slashIdx = h2.indexOf(' / ');
    if (slashIdx === -1) {
      errors.push({
        field: `entry[${bi}].h2`,
        message: `Entry H2 "${h2}" does not match "{Subject} / {Course-Professor}" format`,
      });
      continue;
    }
    const subject = h2.slice(0, slashIdx).trim();
    const course = h2.slice(slashIdx + 3).trim();

    let chapters = null;
    let added = null;
    let lastSession = null;

    for (const line of blockLines.slice(1)) {
      const chapVal = extractBullet(line, 'Chapters');
      if (chapVal !== null) chapters = chapVal.split(',').map(s => s.trim()).filter(Boolean);

      const addedVal = extractBullet(line, 'Added');
      if (addedVal !== null) added = addedVal;

      const lastVal = extractBullet(line, 'Last session');
      if (lastVal !== null) lastSession = lastVal;
    }

    // Validate required fields
    if (!chapters) {
      errors.push({
        field: `entry[${bi}].chapters`,
        message: `Entry "${h2}" is missing required "Chapters" field`,
      });
    }
    if (!added) {
      errors.push({
        field: `entry[${bi}].Added`,
        message: `Entry "${h2}" is missing required "Added" field`,
      });
    }
    if (!lastSession) {
      errors.push({
        field: `entry[${bi}].lastSession`,
        message: `Entry "${h2}" is missing required "Last session" field`,
      });
    }

    // Salvage whatever we have
    entries.push({
      subject,
      course,
      chapters: chapters || [],
      added: added || '',
      lastSession: lastSession || '',
    });
  }

  return { data: { entries }, errors };
}

// ─── serializeEntry ───────────────────────────────────────────────────────────

/**
 * Serialize a single registry entry to Markdown lines (no trailing newline).
 * @param {{ subject:string, course:string, chapters:string[], added:string, lastSession:string }} entry
 * @returns {string}
 */
function serializeEntry(entry) {
  return [
    `## ${entry.subject} / ${entry.course}`,
    `- **Chapters:** ${entry.chapters.join(', ')}`,
    `- **Added:** ${entry.added}`,
    `- **Last session:** ${entry.lastSession}`,
  ].join('\n');
}

// ─── addRegistryEntry ────────────────────────────────────────────────────────

/**
 * Append a new entry to an existing registry.md content string.
 *
 * @param {string} content
 * @param {{ subject:string, course:string, chapters:string[], added:string, lastSession:string }} entry
 * @returns {string} Updated Markdown string (LF line endings).
 */
export function addRegistryEntry(content, entry) {
  const text = normalize(content).trimEnd();
  return `${text}\n\n${serializeEntry(entry)}\n`;
}

// ─── updateLastSession ────────────────────────────────────────────────────────

/**
 * Update the "Last session" date for a specific entry.
 *
 * @param {string} content
 * @param {string} subject
 * @param {string} course
 * @param {string} date  ISO date string (YYYY-MM-DD)
 * @returns {string} Updated Markdown string (LF line endings).
 */
export function updateLastSession(content, subject, course, date) {
  const lines = normalize(content).split('\n');
  const targetH2 = `## ${subject} / ${course}`;

  let inBlock = false;
  const result = [];

  for (const line of lines) {
    if (line.startsWith('## ')) {
      inBlock = line === targetH2;
    }
    if (inBlock && line.match(/^- \*\*Last session:\*\*/)) {
      result.push(`- **Last session:** ${date}`);
    } else {
      result.push(line);
    }
  }

  return result.join('\n');
}
