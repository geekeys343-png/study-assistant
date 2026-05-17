/**
 * unit-index.js — unit-index.md parser and serializer.
 *
 * Spec §3.8 format:
 *   # Unit Index — {chapter-slug}
 *
 *   | # | Slug | Title | Headings | Key Terms | Words | Source |
 *   |---|------|-------|----------|-----------|-------|--------|
 *   | 01 | slug | Title | H1, H2 | term1, term2 | 1240 | file.pdf:1-14 |
 *
 * ─────────────────────────────────────────────────────────────────────────
 * ASSUMPTION: Cell values (title, headings, key terms, source) MUST NOT
 * contain a pipe character "|". Commas within Headings and Key Terms cells
 * are the intra-cell list delimiter. A comma in a cell value IS fine — that
 * is why Headings and Key Terms are comma-joined arrays rather than
 * pipe-separated. Do not use "|" in any cell value; if needed, use a
 * different separator in the source material before ingestion.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (all pure functions — no filesystem IO):
 *
 *   parseUnitIndex(content)
 *     → { data: { chapter:string,
 *                 units: [{num, slug, title, headings, keyTerms, words, source}] },
 *         errors: [{field, message}] }
 *
 *   createUnitIndex(chapter, units)
 *     → string (H1 + pipe table, LF line endings)
 *
 * CRLF tolerance: all parse functions normalize \r\n → \n before processing.
 * LF contract:    all create/update functions emit \n only (no \r).
 */

// ─── Constants ────────────────────────────────────────────────────────────────

const REQUIRED_COLUMNS = ['#', 'Slug', 'Title', 'Headings', 'Key Terms', 'Words', 'Source'];

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * @param {string} s
 * @returns {string}
 */
function normalize(s) {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Parse a pipe-table row into trimmed cell values.
 * Input: `| cell1 | cell2 | cell3 |`
 * @param {string} line
 * @returns {string[]|null} Array of cell strings, or null if not a table row.
 */
function parseTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) return null;
  return trimmed
    .slice(1, -1)     // remove leading and trailing |
    .split('|')
    .map(cell => cell.trim());
}

/**
 * Check if a table row is a separator (e.g., `|---|---|----|`).
 * @param {string} line
 * @returns {boolean}
 */
function isSeparatorRow(line) {
  const cells = parseTableRow(line);
  if (!cells) return false;
  return cells.every(c => /^[-: ]+$/.test(c));
}

// ─── parseUnitIndex ──────────────────────────────────────────────────────────

/**
 * Parse a unit-index.md content string.
 *
 * @param {string} content
 * @returns {{ data: { chapter:string,
 *             units: Array<{num:string, slug:string, title:string,
 *                           headings:string[], keyTerms:string[],
 *                           words:number, source:string}> },
 *             errors: Array<{field:string, message:string}> }}
 */
export function parseUnitIndex(content) {
  const lines = normalize(content).split('\n');
  /** @type {Array<{field:string,message:string}>} */
  const errors = [];

  // Parse H1
  const h1Line = lines.find(l => l.startsWith('# Unit Index — '));
  let chapter = '';
  if (!h1Line) {
    errors.push({ field: 'h1', message: 'Missing or invalid H1: expected "# Unit Index — {chapter-slug}"' });
  } else {
    chapter = h1Line.slice('# Unit Index — '.length).trim();
  }

  // Find header row
  const headerRowIdx = lines.findIndex(l => {
    const cells = parseTableRow(l);
    return cells && cells[0] === '#';
  });

  if (headerRowIdx === -1) {
    errors.push({ field: 'table', message: 'Missing pipe table (no header row found)' });
    return { data: { chapter, units: [] }, errors };
  }

  // Parse column headers
  const headerCells = parseTableRow(lines[headerRowIdx]);
  if (!headerCells) {
    errors.push({ field: 'table', message: 'Could not parse table header row' });
    return { data: { chapter, units: [] }, errors };
  }

  // Validate required columns
  for (const col of REQUIRED_COLUMNS) {
    if (!headerCells.includes(col)) {
      errors.push({ field: `table.column.${col}`, message: `Missing required table column "${col}"` });
    }
  }

  // Build column index map
  /** @type {Map<string, number>} */
  const colIdx = new Map();
  headerCells.forEach((name, i) => colIdx.set(name, i));

  // Skip separator row
  const dataStartIdx = isSeparatorRow(lines[headerRowIdx + 1]) ? headerRowIdx + 2 : headerRowIdx + 1;

  // Parse data rows
  const units = [];
  for (let i = dataStartIdx; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim()) continue;
    const cells = parseTableRow(line);
    if (!cells) continue;
    if (isSeparatorRow(line)) continue;

    const get = (col) => {
      const idx = colIdx.get(col);
      return idx !== undefined ? (cells[idx] || '').trim() : '';
    };

    const wordsRaw = get('Words');
    const words = parseInt(wordsRaw, 10);

    const headingsRaw = get('Headings');
    const keyTermsRaw = get('Key Terms');

    units.push({
      num: get('#'),
      slug: get('Slug'),
      title: get('Title'),
      headings: headingsRaw ? headingsRaw.split(',').map(s => s.trim()).filter(Boolean) : [],
      keyTerms: keyTermsRaw ? keyTermsRaw.split(',').map(s => s.trim()).filter(Boolean) : [],
      words: Number.isNaN(words) ? 0 : words,
      source: get('Source'),
    });
  }

  return { data: { chapter, units }, errors };
}

// ─── createUnitIndex ─────────────────────────────────────────────────────────

/**
 * Create a unit-index.md content string.
 *
 * @param {string} chapter  Chapter slug.
 * @param {Array<{num:string, slug:string, title:string, headings:string[],
 *               keyTerms:string[], words:number, source:string}>} units
 * @returns {string} Markdown string (H1 + pipe table, LF line endings).
 */
export function createUnitIndex(chapter, units) {
  const header = '| # | Slug | Title | Headings | Key Terms | Words | Source |';
  const separator = '|---|------|-------|----------|-----------|-------|--------|';

  const rows = units.map(u => {
    const headings = (u.headings || []).join(', ');
    const keyTerms = (u.keyTerms || []).join(', ');
    return `| ${u.num} | ${u.slug} | ${u.title} | ${headings} | ${keyTerms} | ${u.words} | ${u.source} |`;
  });

  return [
    `# Unit Index — ${chapter}`,
    '',
    header,
    separator,
    ...rows,
    '',
  ].join('\n');
}
