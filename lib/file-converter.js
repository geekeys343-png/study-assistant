/**
 * file-converter.js
 *
 * Responsibility: PDF/PPTX → Markdown conversion + quality gate + decomposition.
 *
 * ── Library interop ─────────────────────────────────────────────────────────
 * MarkItDown is a Python CLI; pdf-parse and officeparser are CommonJS.
 * Production conversion tries Microsoft MarkItDown first so the ingest starts
 * from real Markdown. If MarkItDown is missing or fails for a file, we quietly
 * fall back to the original JS parsers so the assistant still works.
 *
 * pdf-parse and officeparser interop: this project is ESM.
 * Interop: `createRequire(import.meta.url)` → require() for both libraries.
 *
 * pdf-parse gotcha: importing the package at module level can auto-run its
 * internal test harness if ./test/data/05-versions-space.pdf is missing.
 * Mitigation: we require() lazily inside the function and pass a Buffer we
 * read ourselves — the test harness is only triggered when the package is
 * loaded with no arguments on import.
 *
 * officeparser returns a flat string with slide content interleaved with notes
 * separated by blank lines and bare slide-number lines (e.g. "\n1\n" … "\n2\n").
 * Default mode (notes inline after their slide) is what we use.
 *
 * ── Structured failure convention ───────────────────────────────────────────
 * Two complementary failure channels, both keyed by a stable `.code` string:
 *
 * (A) convert* / decompose THROW a typed ConversionError (.code discriminator):
 *
 *   ConversionError (extends Error):
 *     .code = 'unsupported-type'       — file extension not .pdf / .pptx
 *     .code = 'encrypted-pdf'          — PDF has /Encrypt; cannot be parsed
 *     .code = 'scanned-pdf'            — PDF has 0 extractable text characters
 *     .code = 'too-many-pages'         — PDF page count > 200
 *     .code = 'conversion-failed'      — the lazy require, the input file read
 *                                        (ENOENT/EACCES/locked), OR the
 *                                        underlying parser (pdf-parse /
 *                                        officeparser) threw; message wraps
 *                                        the underlying error (I3)
 *     .code = 'too-many-units'         — decompose would produce > 30 units
 *     .code = 'unsplittable-oversize'  — single atomic paragraph > 50KB
 *
 *   QualityGateError (extends ConversionError):
 *     .code = 'quality-gate-fail'      — total extracted text ≤ 100 words
 *     NOTE (M3): QualityGateError is exported for callers that choose to
 *     throw; the built-in quality gate (validateExtraction) RETURNS
 *     { ok:false, code:'quality-gate-fail' } rather than throwing — it is
 *     never instantiated internally.
 *
 * (B) validate* functions (validatePdf, validateExtraction) do NOT throw —
 * they RETURN structured { ok:boolean, code?:string, reason?:string,
 * warnings?:[] }. Discriminable result codes (in addition to the gate code
 * above):
 *     code = 'file-unreadable'         — validatePdf could not read the file
 *                                        (ENOENT/EACCES/locked); aligns with
 *                                        Spec §5.3 disk/permission handling
 *     code = 'encrypted-pdf' | 'scanned-pdf' | 'too-many-pages'
 *                                      — same semantics as the throw list
 * This lets the Ingest spoke (Task 5) branch on results without try/catch.
 *
 * GUARANTEE (now factually true): every throw path of convert* / decompose
 * is a ConversionError carrying one of the .code values above — the lazy
 * require, the input-file read, and the parser call are ALL contained and
 * mapped to 'conversion-failed'. validate* NEVER throw (a fs read failure
 * becomes { ok:false, code:'file-unreadable' }). Therefore Task 5 can
 * classify ANY file-converter failure purely by `err.code` (for throws) or
 * `result.code` (for validate*), with no opaque-Error fallback path on
 * either channel.
 *
 * ── I2: double read (documented, accepted for v1) ───────────────────────────
 * Task 5's expected sequence is validatePdf(path) THEN convertFile/convertPdf
 * (path). Each independently does readFile(path) + a full pdf-parse parse, so
 * a PDF is read AND parsed TWICE per ingest. This is accepted for v1 (fixtures
 * are ≤ a few hundred KB; correctness/isolation favored over a shared-state
 * cache). Documented so Task 5 does NOT add a THIRD read, and so a future
 * iteration can introduce a single combined validate+convert path here.
 *
 * ── Conversion heuristics (PDF) ─────────────────────────────────────────────
 * PDF text extraction via pdf-parse is imperfect (justified text produces
 * multi-space runs; no inherent heading markup). Heuristics applied:
 *   1. Normalize line endings to LF.
 *   2. Strip page-number artifact lines (bare 1–4 digit integers).
 *   3. Collapse multi-space runs (justified-text alignment) to one space.
 *   4. Detect section headings: a short line (3–80 chars) NOT ending in
 *      sentence punctuation whose NEXT non-blank line is notably longer
 *      (≥ heading length + 10) → treat as ## heading. Bold headings in the
 *      fixture are extracted by pdf-parse as plain text lines; we detect
 *      them by this length-contrast position heuristic.
 *
 * ── v1 LIMITATIONS (heuristics; documented, accepted) ───────────────────────
 *   - PDF headings: the length-contrast heuristic can miss a heading that is
 *     itself long, or misclassify a short standalone sentence as a heading.
 *     Running headers/footers that repeat per page are NOT stripped in v1.
 *   - PPTX bullet/note split (M4): a slide line is treated as a BULLET when
 *     it starts with •, -, *, OR a digit. The digit case can misread a
 *     prose note that opens with a number — e.g. "2008 recession caused…"
 *     or "4Ps of marketing…" — as a bullet (so it may be grouped with
 *     bullets rather than the speaker-note prose). Acceptable for v1
 *     (typical decks lead notes with prose, not digits); a future iteration
 *     could use the notesSlides XML boundary directly instead of a heuristic.
 *
 * ── Conversion heuristics (PPTX) ────────────────────────────────────────────
 * officeparser default output (ignoreNotes:false, putNotesAtLast:false):
 *   - Slide content is separated by bare slide-number lines (e.g. "\n2\n")
 *   - Notes follow immediately after their slide content, before the next
 *     slide number.
 * We parse this format into per-slide sections and render as:
 *   ## Slide Title (first non-empty line of slide)
 *   Bullet content
 *   > **Speaker note:** …   (if note exists)
 *
 * ── Decomposition rules ──────────────────────────────────────────────────────
 * 1. Split on ## boundaries (H2).
 * 2. If any H2 section > 2000 words: split on ### (H3) boundaries within it.
 * 3. If any resulting piece still > 50KB OR > 2000w with no H3: split at
 *    paragraph (~1500 word target) boundaries, never mid-paragraph. The
 *    section's heading line travels with its real content (it is peeled
 *    before splitting and re-prepended to the FIRST chunk only — no
 *    heading-only stub unit is ever emitted; see paragraphSplit / C1).
 * 4. If a single paragraph > 50KB: reject with 'unsplittable-oversize'.
 * 5. Sections with an empty/whitespace-only body after heading stripping are
 *    SKIPPED (no unit emitted; not counted toward the 30-unit cap — M2).
 * 6. After all splitting: if total units > 30: reject with 'too-many-units'.
 * 7. No headings present: split every ~1500 words at paragraph boundaries.
 * 8. Slugs: zero-padded NN-kebab-from-title; the NN- prefix guarantees
 *    uniqueness; empty kebab → `NN-section-{num}` fallback (M1).
 * 9. sourceRef: "filename:unit-NN".
 *
 * ── Public API ────────────────────────────────────────────────────────────────
 *   convertPdf(filePath[, options])   → { markdown:string, metadata:{ pages:number, title:string } }
 *   convertPptx(filePath[, options])  → { markdown:string, metadata:{ slides:number, title:string } }
 *   convertFile(filePath[, options])  → dispatches; throws ConversionError 'unsupported-type' if unknown ext
 *   validatePdf(filePath)  → { ok:bool, code?:string, reason?:string }
 *   validateExtraction(markdown, metadata) → { ok:bool, code?:string, reason?:string, warnings?:[] }
 *   decompose(markdown, options) → [{ slug, title, content, sourceRef }]
 *   generateUnitIndex(chapter, units) → string (delegates to unit-index.js)
 *   renderUnitFile(unit, num) → string (LF, Spec §3.5 format)
 *   class ConversionError extends Error
 *   class QualityGateError extends ConversionError
 */

import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { createUnitIndex } from './unit-index.js';

const require = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

// ─── Error classes ────────────────────────────────────────────────────────────

export class ConversionError extends Error {
  /**
   * @param {string} message
   * @param {string} code  Discriminator code (see module header).
   */
  constructor(message, code) {
    super(message);
    this.name = 'ConversionError';
    this.code = code;
  }
}

export class QualityGateError extends ConversionError {
  constructor(message, code = 'quality-gate-fail') {
    super(message, code);
    this.name = 'QualityGateError';
  }
}

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_PAGES = 200;
const MAX_UNITS = 30;
const MAX_UNIT_BYTES = 50 * 1024; // 50KB
const SPLIT_WORDS = 1500; // target for paragraph splits
const H2_SPLIT_THRESHOLD = 2000; // words
const MARKITDOWN_TIMEOUT_MS = 120000;
const MARKITDOWN_MAX_BUFFER = 20 * 1024 * 1024;

// ─── Text utilities ───────────────────────────────────────────────────────────

/** Count words in a string. */
function wordCount(s) {
  return s.split(/\s+/).filter(Boolean).length;
}

/** Convert a title string to a kebab-case slug. */
function toKebab(title) {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 60);
}

/** Zero-pad a number to at least 2 digits. */
function zeroPad(n) {
  return String(n).padStart(2, '0');
}

/** Normalize line endings to LF and trim trailing whitespace per line. */
function normalizeLF(s) {
  return s.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/** Collapse runs of 2+ spaces on a single line to one space. */
function collapseSpaces(line) {
  return line.replace(/ {2,}/g, ' ');
}

// ─── MarkItDown conversion ──────────────────────────────────────────────────

/**
 * Run Microsoft's MarkItDown CLI. The binary can be overridden for local
 * setups where the command is not on PATH.
 *
 * @param {string} filePath
 * @returns {Promise<string>}
 */
async function runMarkItDownCli(filePath) {
  const bin = process.env.MARKITDOWN_BIN || 'markitdown';
  const { stdout } = await execFileAsync(bin, [filePath], {
    timeout: MARKITDOWN_TIMEOUT_MS,
    maxBuffer: MARKITDOWN_MAX_BUFFER,
    windowsHide: true,
  });
  return stdout;
}

/** Normalize Markdown returned by MarkItDown without reinterpreting content. */
function normalizeMarkItDownMarkdown(markdown) {
  const normalized = normalizeLF(String(markdown))
    .split('\n')
    .map(line => line.trimEnd())
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trimEnd();
  return normalized ? `${normalized}\n` : '';
}

/**
 * Try MarkItDown and return normalized Markdown, or null when it is unavailable
 * or cannot convert this file. Tests can pass markitdownRunner to avoid a real
 * Python install.
 *
 * @param {string} filePath
 * @param {{ markitdownRunner?: (filePath:string) => Promise<string>|string }} options
 * @returns {Promise<string|null>}
 */
async function tryMarkItDown(filePath, options = {}) {
  const runner =
    options.markitdownRunner ||
    (process.env.STUDY_ASSISTANT_DISABLE_MARKITDOWN === '1'
      ? null
      : runMarkItDownCli);

  if (!runner) return null;

  try {
    const markdown = normalizeMarkItDownMarkdown(await runner(filePath));
    return markdown.trim() ? markdown : null;
  } catch {
    return null;
  }
}

/** Count likely study sections in MarkItDown output. */
function countMarkdownSections(markdown) {
  const h2 = markdown.match(/^##\s+\S.*$/gm);
  if (h2) return h2.length;

  const h1 = markdown.match(/^#\s+\S.*$/gm);
  return h1 ? h1.length : 0;
}

/** Best-effort PDF metadata lookup for MarkItDown conversions. */
async function readPdfMetadata(filePath) {
  try {
    const pdfParse = require('pdf-parse');
    const buf = await readFile(filePath);
    const result = await pdfParse(buf);
    return {
      pages: result.numpages || 0,
      title: (result.info && (result.info.Title || result.info.title)) || '',
    };
  } catch {
    return { pages: 0, title: '' };
  }
}

// ─── PDF conversion ───────────────────────────────────────────────────────────

/**
 * Convert a PDF file to Markdown.
 *
 * I3: pdf-parse can throw on a malformed/corrupt PDF (bad xref, truncated
 * stream, etc.), AND the file read itself can fail (ENOENT / EACCES / locked
 * file). Either escaping unguarded would be an opaque Error with no `.code`,
 * which Task 5 (which classifies failures by ConversionError.code) cannot
 * route. We therefore wrap the lazy require, the file read, AND the library
 * call in one try/catch and re-raise EVERY failure as
 * ConversionError(code='conversion-failed') with the underlying message.
 *
 * @param {string} filePath
 * @param {{ markitdownRunner?: (filePath:string) => Promise<string>|string }} [options]
 * @returns {Promise<{ markdown:string, metadata:{ pages:number, title:string } }>}
 * @throws {ConversionError} 'conversion-failed' if the require, the file read,
 *   or pdf-parse throws (no raw fs/library Error ever escapes).
 */
export async function convertPdf(filePath, options = {}) {
  const markitdownMarkdown = await tryMarkItDown(filePath, options);
  if (markitdownMarkdown) {
    const pdfMetadata = await readPdfMetadata(filePath);
    return {
      markdown: markitdownMarkdown,
      metadata: {
        pages: pdfMetadata.pages,
        title:
          extractFirstHeading(markitdownMarkdown) ||
          pdfMetadata.title ||
          path.basename(filePath, path.extname(filePath)),
      },
    };
  }

  let result;
  try {
    // Lazy require to avoid pdf-parse internal test-harness auto-run on import
    const pdfParse = require('pdf-parse');
    const buf = await readFile(filePath);
    result = await pdfParse(buf);
  } catch (err) {
    throw new ConversionError(
      `Failed to parse PDF "${path.basename(filePath)}": ${err && err.message ? err.message : String(err)}`,
      'conversion-failed',
    );
  }

  const rawText = normalizeLF(result.text);
  const markdown = normalizeLF(pdfTextToMarkdown(rawText));

  const title =
    (result.info && (result.info.Title || result.info.title)) ||
    extractFirstHeading(markdown) ||
    path.basename(filePath, path.extname(filePath));

  return {
    markdown,
    metadata: {
      pages: result.numpages,
      title,
    },
  };
}

/**
 * Convert raw PDF text (from pdf-parse) to Markdown.
 *
 * Heuristics (all applied in order):
 *   1. Strip lines that are purely page-number artifacts (1–4 digit integers).
 *   2. Collapse multi-space runs (from PDF justified-text alignment).
 *   3. Detect section headings: a short line (≤ 80 chars, ≥ 3 chars) whose
 *      NEXT non-blank line is significantly longer (body text). Headings do
 *      NOT end with a period, comma, or semicolon.
 *      NOTE: the PDF fixture does NOT have blank lines between headings and
 *      body text, so we do NOT require `prevBlank`. We detect solely by the
 *      length contrast (heading is short; next line is ≥ 2× longer).
 *   4. Paragraph breaks: we insert blank lines around every heading.
 *
 * @param {string} rawText
 * @returns {string}
 */
function pdfTextToMarkdown(rawText) {
  const lines = rawText.split('\n').map(l => l.trimEnd());
  const out = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();

    // Skip blank lines (we reconstruct spacing below)
    if (trimmed === '') {
      continue;
    }

    // Strip page-number artifacts: standalone 1–4 digit integers
    if (/^\d{1,4}$/.test(trimmed)) {
      continue;
    }

    // Detect section headings
    const nextNonBlank = findNextNonBlank(lines, i + 1);
    const isHeadingCandidate =
      trimmed.length <= 80 &&
      trimmed.length >= 3 &&
      !/[.,;]$/.test(trimmed) &&  // headings don't end with sentence punctuation
      nextNonBlank !== null &&
      nextNonBlank.length >= trimmed.length + 10; // next line is notably longer

    if (isHeadingCandidate) {
      // Add blank line before heading if we have prior content
      if (out.length > 0 && out[out.length - 1] !== '') {
        out.push('');
      }
      out.push(`## ${trimmed}`);
      out.push('');
    } else {
      out.push(collapseSpaces(trimmed));
    }
  }

  // Collapse multiple consecutive blank lines to at most two
  const cleaned = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
  return cleaned + '\n';
}

/** Find the text of the next non-blank line starting from index i. */
function findNextNonBlank(lines, i) {
  for (let j = i; j < lines.length; j++) {
    if (lines[j].trim() !== '') return lines[j].trim();
  }
  return null;
}

/** Extract the first heading from Markdown content. */
function extractFirstHeading(md) {
  const m = md.match(/^#{1,3}\s+(.+)$/m);
  return m ? m[1].trim() : '';
}

// ─── PPTX conversion ──────────────────────────────────────────────────────────

/**
 * Convert a PPTX file to Markdown.
 *
 * officeparser default output format:
 *   {slide content}
 *   {notes if any}
 *   {slide number as bare int}
 *   {next slide content}
 *   …
 *
 * Slide number lines appear as standalone digits. We parse these as slide
 * boundaries and structure each slide as:
 *   ## {Slide title}
 *   {bullets}
 *   > **Speaker note:** {note}
 *
 * I3: officeparser can throw on a corrupt/non-PPTX ZIP or missing slide XML
 * (it owns the file read internally — a missing/locked file throws inside
 * parseOfficeAsync). As with convertPdf, we contain the require AND the
 * library call and re-raise as ConversionError(code='conversion-failed') so
 * Task 5 can classify it — symmetric with convertPdf, no escape path.
 *
 * @param {string} filePath
 * @param {{ markitdownRunner?: (filePath:string) => Promise<string>|string }} [options]
 * @returns {Promise<{ markdown:string, metadata:{ slides:number, title:string } }>}
 * @throws {ConversionError} 'conversion-failed' if the require or officeparser
 *   throws (no raw fs/library Error ever escapes).
 */
export async function convertPptx(filePath, options = {}) {
  const markitdownMarkdown = await tryMarkItDown(filePath, options);
  if (markitdownMarkdown) {
    return {
      markdown: markitdownMarkdown,
      metadata: {
        slides: countMarkdownSections(markitdownMarkdown),
        title: extractFirstHeading(markitdownMarkdown) || path.basename(filePath, path.extname(filePath)),
      },
    };
  }

  let rawText;
  try {
    const { parseOfficeAsync } = require('officeparser');
    rawText = await parseOfficeAsync(filePath, { outputErrorToConsole: false });
  } catch (err) {
    throw new ConversionError(
      `Failed to parse PPTX "${path.basename(filePath)}": ${err && err.message ? err.message : String(err)}`,
      'conversion-failed',
    );
  }

  const normalized = normalizeLF(rawText);
  const { slides, title } = parsePptxSlides(normalized);

  const markdown = slidesToMarkdown(slides);

  return {
    markdown: normalizeLF(markdown),
    metadata: {
      slides: slides.length,
      title: title || path.basename(filePath, path.extname(filePath)),
    },
  };
}

/**
 * Parse the flat officeparser output into an array of slide objects.
 *
 * The output from officeparser (default mode) is:
 *   {content lines}
 *   {optional note lines}
 *   {bare slide number}
 *   {next slide content}
 *   …
 *
 * Slide numbers appear as standalone digit lines and act as slide boundaries.
 *
 * @param {string} text  Normalized (LF) text from officeparser.
 * @returns {{ slides: Array<{content:string[], note:string}>, title:string }}
 */
function parsePptxSlides(text) {
  const lines = text.split('\n');
  const slides = [];
  let current = { contentLines: [], noteLines: [] };
  let inNote = false;
  let firstSlideTitle = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Bare slide number → slide boundary
    if (/^\d+$/.test(trimmed)) {
      if (current.contentLines.length > 0 || current.noteLines.length > 0) {
        slides.push(finalizeSlide(current));
      }
      current = { contentLines: [], noteLines: [] };
      inNote = false;
      continue;
    }

    // Empty line after content could signal transition to notes
    // officeparser puts notes after a blank line, then slide number
    // We heuristically detect: after all content lines, a non-bullet non-heading
    // line that doesn't look like a title or bullet is a note
    // Strategy: collect everything; separate note vs content heuristically
    // Actually — officeparser puts slide content first, then notes,
    // then slide number. The note is the text that comes AFTER the main
    // bullet-list content and BEFORE the next slide number.
    // We'll put ALL non-slide-number lines into contentLines for now
    // and then separate notes in finalizeSlide.
    current.contentLines.push(line);
  }

  // Flush last slide
  if (current.contentLines.length > 0) {
    slides.push(finalizeSlide(current));
  }

  // Extract presentation title (first slide's first non-empty line)
  if (slides.length > 0) {
    firstSlideTitle = slides[0].title || '';
  }

  return { slides, title: firstSlideTitle };
}

/**
 * Finalize a slide: separate note from content.
 *
 * Within a slide block, officeparser outputs:
 *   Title line
 *   Bullet lines
 *   (blank line)
 *   Note text (if any)
 *
 * Heuristic for note detection: in the fixture, the note is a long prose
 * sentence that appears after the bullets. Bullets start with "•" or "-".
 * We identify the note as: non-empty lines that appear AFTER all bullet lines
 * and do not start with "•" or "-" and are not the title.
 *
 * @param {{ contentLines: string[] }} raw
 * @returns {{ title:string, bullets:string[], note:string }}
 */
function finalizeSlide(raw) {
  const lines = raw.contentLines.map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return { title: '', bullets: [], note: '' };

  const title = lines[0];
  const rest = lines.slice(1);

  // Find where bullets end and prose (note) begins
  // Bullets: lines starting with "•", "-", "*", or a number+dot pattern
  // Once we see a non-bullet non-empty line after bullets, that's the note
  const isBullet = (l) => /^[•\-\*\d]/.test(l);

  let lastBulletIdx = -1;
  for (let i = 0; i < rest.length; i++) {
    if (isBullet(rest[i])) lastBulletIdx = i;
  }

  const bullets = lastBulletIdx >= 0 ? rest.slice(0, lastBulletIdx + 1) : rest;
  const noteLines = lastBulletIdx >= 0 ? rest.slice(lastBulletIdx + 1) : [];
  const note = noteLines.join(' ').trim();

  return { title, bullets, note };
}

/**
 * Convert parsed slides to Markdown.
 * @param {Array<{title:string, bullets:string[], note:string}>} slides
 * @returns {string}
 */
function slidesToMarkdown(slides) {
  const parts = [];

  for (const slide of slides) {
    if (!slide.title && slide.bullets.length === 0 && !slide.note) continue;

    if (slide.title) {
      parts.push(`## ${slide.title}`);
      parts.push('');
    }

    for (const bullet of slide.bullets) {
      // Normalize bullet character to "-"
      const normalized = bullet.replace(/^[•]\s*/, '- ').replace(/^[-\*]\s*/, '- ');
      parts.push(normalized);
    }

    if (slide.note) {
      parts.push('');
      parts.push(`> **Speaker note:** ${slide.note}`);
    }

    parts.push('');
  }

  return parts.join('\n').trimEnd() + '\n';
}

// ─── convertFile ─────────────────────────────────────────────────────────────

/**
 * Dispatch to the correct converter based on file extension.
 *
 * @param {string} filePath
 * @param {{ markitdownRunner?: (filePath:string) => Promise<string>|string }} [options]
 * @returns {Promise<{ markdown:string, metadata:object }>}
 * @throws {ConversionError} code='unsupported-type' for unknown extensions.
 */
export async function convertFile(filePath, options = {}) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.pdf') return convertPdf(filePath, options);
  if (ext === '.pptx') return convertPptx(filePath, options);
  throw new ConversionError(
    `Unsupported file type "${ext}" — only .pdf and .pptx are supported`,
    'unsupported-type',
  );
}

// ─── validatePdf ─────────────────────────────────────────────────────────────

/**
 * Validate a PDF file before conversion.
 * Checks: readable?, encrypted?, scanned/image-only?, page count ≤ 200?
 *
 * Non-throwing contract: this is a validate* function — it NEVER throws.
 * A missing/locked/permission-denied file is returned as a structured
 * { ok:false, code:'file-unreadable' } result (aligns with Spec §5.3
 * disk/permission error handling), so Task 5's primary path
 * (validatePdf → convert) gets a clean classification, not an exception.
 *
 * @param {string} filePath
 * @returns {Promise<{ ok:boolean, code?:string, reason?:string }>}
 */
export async function validatePdf(filePath) {
  let buf;
  try {
    buf = await readFile(filePath);
  } catch (err) {
    return {
      ok: false,
      code: 'file-unreadable',
      reason: `Cannot read file "${path.basename(filePath)}": ${err && err.message ? err.message : String(err)}`,
    };
  }

  // Check for encryption: look for /Encrypt in the raw bytes
  // pdf-parse also sets info.IsEncrypted but may fail to parse encrypted PDFs.
  // We check the raw bytes first as a more reliable method.
  const pdfStr = buf.toString('latin1'); // latin1 preserves all byte values
  if (/\/Encrypt\b/.test(pdfStr)) {
    return {
      ok: false,
      code: 'encrypted-pdf',
      reason: 'Please decrypt this PDF before ingesting',
    };
  }

  // Parse with pdf-parse to get page count and text
  let parsed;
  try {
    const pdfParse = require('pdf-parse');
    parsed = await pdfParse(buf);
  } catch (e) {
    // If pdf-parse fails (e.g., corrupted), surface as scanned/invalid
    return {
      ok: false,
      code: 'scanned-pdf',
      reason: 'Text-extractable PDFs only — this appears to be scanned',
    };
  }

  // Check for scanned/image-only: no extractable text
  const text = (parsed.text || '').trim();
  if (text.length === 0) {
    return {
      ok: false,
      code: 'scanned-pdf',
      reason: 'Text-extractable PDFs only — this appears to be scanned',
    };
  }

  // Check page count
  if (parsed.numpages > MAX_PAGES) {
    return {
      ok: false,
      code: 'too-many-pages',
      reason: `PDF has ${parsed.numpages} pages — maximum is ${MAX_PAGES}`,
    };
  }

  return { ok: true };
}

// ─── validateExtraction ───────────────────────────────────────────────────────

/**
 * Validate extracted Markdown quality after conversion.
 *
 * Rules:
 *   - Total word count must be > 100 (failure → ok:false, code:'quality-gate-fail')
 *   - PPTX: avg words per slide < 50 → warn (ok:true, warnings:[...])
 *
 * Does NOT throw. Returns structured result.
 *
 * @param {string} markdown  Extracted Markdown text.
 * @param {{ pages?:number, slides?:number }} metadata
 * @returns {{ ok:boolean, code?:string, reason?:string, warnings?:string[] }}
 */
export function validateExtraction(markdown, metadata) {
  const wc = wordCount(markdown);

  if (wc <= 100) {
    return {
      ok: false,
      code: 'quality-gate-fail',
      reason: `Extracted text has only ${wc} words — minimum is 101 (content too sparse or image-only source)`,
    };
  }

  const warnings = [];

  if (metadata && metadata.slides) {
    const avgWordsPerSlide = wc / metadata.slides;
    if (avgWordsPerSlide < 50) {
      warnings.push(
        `Average ${Math.round(avgWordsPerSlide)} words/slide is below 50 — deck may be image-heavy`,
      );
    }
  }

  return { ok: true, warnings };
}

// ─── decompose ────────────────────────────────────────────────────────────────

/**
 * Decompose a Markdown string into unit objects.
 *
 * Split order:
 *   1. H2 boundaries.
 *   2. H2 section > 2000 words → split on H3 boundaries within.
 *   3. Any piece still > 50KB or > 2000w with no H3 → paragraph splits
 *      (~1500 word target, never mid-paragraph).
 *   4. Single paragraph > 50KB → throw ConversionError('unsplittable-oversize').
 *   5. Total units > 30 → throw ConversionError('too-many-units').
 *
 * Empty-section rule (M2): a section whose body is empty or whitespace-only
 * AFTER its leading heading line is stripped is NOT a learning unit and is
 * skipped entirely — no unit is emitted, it does not count toward the 30-unit
 * limit, and it never reaches unit-index.md. Legitimately short but NON-empty
 * sections (≥ 1 real body word) are kept (there is no minimum-word floor here;
 * the per-source quality gate is validateExtraction's job, not decompose's).
 *
 * @param {string} markdown
 * @param {{ source:string }} options
 * @returns {Array<{ slug:string, title:string, content:string, sourceRef:string }>}
 * @throws {ConversionError} 'too-many-units' | 'unsplittable-oversize'
 */
export function decompose(markdown, { source } = {}) {
  const fileName = source || 'unknown';
  const normalized = normalizeLF(markdown);

  // Step 1: Split on H2 boundaries
  const h2Sections = splitOnH2(normalized);

  let rawPieces; // [{title, content}]

  if (h2Sections === null) {
    // No H2 headings → paragraph split
    rawPieces = paragraphSplit(normalized, null);
  } else {
    rawPieces = [];
    for (const section of h2Sections) {
      const wc = wordCount(section.content);
      if (wc > H2_SPLIT_THRESHOLD) {
        // Step 2: Try H3 split
        const h3Parts = splitOnH3(section.content, section.title);
        if (h3Parts !== null) {
          // Check each H3 part
          for (const h3Part of h3Parts) {
            const h3wc = wordCount(h3Part.content);
            const h3bytes = Buffer.byteLength(h3Part.content, 'utf8');
            if (h3bytes > MAX_UNIT_BYTES || h3wc > H2_SPLIT_THRESHOLD) {
              // Step 3: paragraph split
              const subParts = paragraphSplit(h3Part.content, h3Part.title);
              rawPieces.push(...subParts);
            } else {
              rawPieces.push(h3Part);
            }
          }
        } else {
          // No H3 → paragraph split
          const subParts = paragraphSplit(section.content, section.title);
          rawPieces.push(...subParts);
        }
      } else {
        // Check size
        const bytes = Buffer.byteLength(section.content, 'utf8');
        if (bytes > MAX_UNIT_BYTES) {
          const subParts = paragraphSplit(section.content, section.title);
          rawPieces.push(...subParts);
        } else {
          rawPieces.push(section);
        }
      }
    }
  }

  // M2: drop sections that are heading-only / empty after stripping the
  // leading heading line. A bare heading with no body is not a learning unit;
  // emitting it would create a garbage 0–1-word unit, waste a slot against
  // the 30-unit cap, and pollute unit-index.md.
  rawPieces = rawPieces.filter((piece) => bodyWordCount(piece.content) > 0);

  // Step 4+5: Validate limits and finalize (count AFTER empty-section drop)
  if (rawPieces.length > MAX_UNITS) {
    throw new ConversionError(
      `Decomposition produced ${rawPieces.length} units — maximum is ${MAX_UNITS}. Too large — split source into smaller chapters`,
      'too-many-units',
    );
  }

  return rawPieces.map((piece, idx) => {
    const num = idx + 1;
    // M1: the zero-padded `NN-` prefix is what guarantees slug uniqueness
    // across a chapter (the kebab-title tail may collide for similar titles;
    // the index prefix never does). When toKebab(title) is empty (e.g. a
    // punctuation-only "!!!" title), fall back to `section-{num}` so the slug
    // is never a bare `NN-` (yields e.g. `03-section-3`, not `03-`).
    const kebab = toKebab(piece.title || '');
    const slug = `${zeroPad(num)}-${kebab || `section-${num}`}`;
    return {
      slug,
      title: piece.title || `Section ${zeroPad(num)}`,
      content: piece.content,
      sourceRef: `${fileName}:unit-${zeroPad(num)}`,
    };
  });
}

/**
 * Count words in a unit's content body, IGNORING a single leading Markdown
 * heading line (so a heading-only piece reports 0). Used by the M2
 * empty-section filter in decompose().
 *
 * @param {string} content
 * @returns {number}
 */
function bodyWordCount(content) {
  const body = content.replace(/^#{1,6}\s+[^\n]*\n*/, '');
  return wordCount(body);
}

/**
 * Split Markdown on H2 (## …) boundaries.
 * The title is included in content as "## Title\n\n{body}" so that
 * sub-heading context is preserved when the unit is rendered.
 *
 * @param {string} md
 * @returns {Array<{title:string, content:string}>|null}  null if no H2 found.
 */
function splitOnH2(md) {
  const lines = md.split('\n');
  const sections = [];
  let currentTitle = null;
  let currentLines = [];

  const flushSection = () => {
    if (currentTitle !== null) {
      // Include the heading line in content
      const body = currentLines.join('\n').trim();
      const content = body ? `## ${currentTitle}\n\n${body}` : `## ${currentTitle}`;
      sections.push({ title: currentTitle, content });
    }
  };

  for (const line of lines) {
    const h2Match = line.match(/^##\s+(.+)$/);
    if (h2Match) {
      flushSection();
      currentTitle = h2Match[1].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }

  flushSection();

  return sections.length > 0 ? sections : null;
}

/**
 * Split a section's content on H3 (### …) boundaries.
 *
 * Content may start with the "## Title" line (as produced by splitOnH2).
 * We skip any leading H2 line before looking for H3 boundaries.
 * Preamble text before the first H3 (ignoring the H2 heading line itself)
 * is attached to the parentTitle piece only if it has substantive words.
 *
 * @param {string} content
 * @param {string} parentTitle
 * @returns {Array<{title:string, content:string}>|null}  null if no H3 found.
 */
function splitOnH3(content, parentTitle) {
  const lines = content.split('\n');
  const sections = [];
  let currentTitle = null;
  let currentLines = [];

  for (const line of lines) {
    // Skip the top-level H2 heading line (it was included by splitOnH2)
    if (/^##\s+/.test(line) && !/^###/.test(line)) {
      continue;
    }

    const h3Match = line.match(/^###\s+(.+)$/);
    if (h3Match) {
      if (currentTitle !== null) {
        sections.push({ title: currentTitle, content: currentLines.join('\n').trim() });
      } else {
        // Preamble before first H3 — only add if it has real content
        const preamble = currentLines.join('\n').trim();
        if (preamble.length > 0 && preamble.split(/\s+/).filter(Boolean).length > 5) {
          sections.push({ title: parentTitle, content: preamble });
        }
      }
      currentTitle = h3Match[1].trim();
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }

  if (currentTitle !== null) {
    sections.push({ title: currentTitle, content: currentLines.join('\n').trim() });
  }

  return sections.length > 0 ? sections : null;
}

/**
 * Split content at paragraph boundaries targeting ~SPLIT_WORDS words per chunk.
 * Never cuts mid-paragraph.
 * Throws ConversionError('unsplittable-oversize') if any single paragraph > 50KB.
 *
 * C1 fix — leading-heading handling: splitOnH2 emits section content as
 * `## {title}\n\n{body}`. A naive `/\n{2,}/` split would treat that `## {title}`
 * line as its own "paragraph", producing a heading-only stub unit (e.g. a
 * 3-word `"{Title} (Part 1)"` containing just `## Title`) AND stripping the
 * heading off the real content. To prevent that we:
 *   1. Detect & peel a single leading Markdown heading line (`#`..`######`)
 *      off the FRONT of `content` BEFORE paragraph-splitting.
 *   2. Paragraph-split the remaining body only.
 *   3. Re-prepend the peeled heading to the FIRST emitted chunk's content
 *      only (so the title travels with the real content; no standalone
 *      heading-only unit is ever produced, and the multi-paragraph path —
 *      where the heading was previously glued to the first chunk — stays
 *      behaviourally identical).
 * The H3 path is unaffected (splitOnH3 already strips the leading `## ` line
 * before producing its sections, so content reaching here via H3 has no
 * leading heading; if it ever does, this peel handles it idempotently).
 *
 * @param {string} content
 * @param {string|null} baseTitle  Used as title prefix for chunks.
 * @returns {Array<{title:string, content:string}>}
 */
function paragraphSplit(content, baseTitle) {
  // C1: peel a single leading heading line (e.g. "## Title") off the front.
  let leadingHeading = '';
  let body = content;
  const headingMatch = content.match(/^(#{1,6}\s+[^\n]*)\n*/);
  if (headingMatch) {
    leadingHeading = headingMatch[1];
    body = content.slice(headingMatch[0].length);
  }

  // Split the body (heading-free) into paragraphs (separated by blank lines)
  const paragraphs = body.split(/\n{2,}/).filter(p => p.trim());

  // Validate: no single paragraph > 50KB
  for (const para of paragraphs) {
    if (Buffer.byteLength(para, 'utf8') > MAX_UNIT_BYTES) {
      throw new ConversionError(
        `A single paragraph (${Buffer.byteLength(para, 'utf8')} bytes) exceeds the 50KB limit and cannot be split further`,
        'unsplittable-oversize',
      );
    }
  }

  const chunks = [];
  let currentParas = [];
  let currentWords = 0;
  let chunkIdx = 1;

  const flushChunk = () => {
    if (currentParas.length === 0) return;
    const title = baseTitle ? `${baseTitle} (Part ${chunkIdx})` : `Section ${zeroPad(chunkIdx)}`;
    let chunkContent = currentParas.join('\n\n');
    // C1: re-prepend the peeled heading to the FIRST chunk only, so the
    // section title stays with its real content (no heading-only stub).
    if (chunkIdx === 1 && leadingHeading) {
      chunkContent = `${leadingHeading}\n\n${chunkContent}`;
    }
    chunks.push({ title, content: chunkContent });
    chunkIdx++;
    currentParas = [];
    currentWords = 0;
  };

  for (const para of paragraphs) {
    const paraWords = wordCount(para);
    if (currentWords + paraWords > SPLIT_WORDS && currentWords > 0) {
      flushChunk();
    }
    currentParas.push(para);
    currentWords += paraWords;
  }

  flushChunk();

  // C1 edge: body was heading-only / empty (no real paragraphs). The caller
  // (decompose) drops such sections via its empty-body filter; we return []
  // here rather than emitting a heading-only chunk.
  return chunks;
}

// ─── generateUnitIndex ────────────────────────────────────────────────────────

/**
 * Generate unit-index.md content by delegating to lib/unit-index.js.
 * This guarantees the Test spoke (Task 8) and Task 3's parser agree on format.
 *
 * @param {string} chapter  Chapter slug.
 * @param {Array<{num:string, slug:string, title:string, headings:string[],
 *               keyTerms:string[], words:number, source:string}>} units
 * @returns {string}  LF Markdown string.
 */
export function generateUnitIndex(chapter, units) {
  return createUnitIndex(chapter, units);
}

// ─── renderUnitFile ───────────────────────────────────────────────────────────

/**
 * Render a decomposed unit object to Spec §3.5 Markdown format.
 *
 * Format:
 *   # Unit NN — {Title}
 *
 *   ## Source
 *   - File: {filename}
 *   - Location: {location}
 *
 *   ## Content
 *
 *   {content}
 *
 *   ## Key Terms          ← OPTIONAL: emitted only if unit.keyTerms is non-empty
 *   - {Term}
 *   - {Term}
 *
 * LF line endings. Task 5 writes this string verbatim via brain.js writeMarkdownAtomic.
 *
 * ── Unit-object contract (what renderUnitFile reads) ────────────────────────
 * Required:
 *   unit.title     {string}  — H1 title (rendered as `# Unit {NN} — {title}`)
 *   unit.content   {string}  — learning material; sub-headings preserved verbatim
 *   unit.sourceRef {string}  — "filename.ext:location"; split on the FIRST ':'
 *                              into `- File:` / `- Location:` lines
 * Optional enrichment (caller may attach; decompose() does NOT populate this —
 * its documented return shape `[{slug,title,content,sourceRef}]` is unchanged):
 *   unit.keyTerms  {string[]} — list of key-term strings. This is the SAME
 *                              field/shape consumed by generateUnitIndex →
 *                              createUnitIndex (which joins the array with
 *                              ", " for the unit-index "Key Terms" cell, and
 *                              parseUnitIndex splits back on ",").
 *                              renderUnitFile reads the IDENTICAL array, one
 *                              `- {term}` bullet per element, so a unit file
 *                              and the unit-index row can never disagree:
 *                              both serialize the same `keyTerms` array
 *                              element-for-element.
 *                              §3.5 shows `- {Term}: {definition}`; a bare
 *                              `- {Term}` list is explicitly acceptable per
 *                              §3.5 "if present". If a caller embeds a
 *                              definition in the term string (e.g.
 *                              "Marketing Mix: the 4Ps"), it renders as
 *                              `- Marketing Mix: the 4Ps` AND appears
 *                              byte-identically in the index cell — still
 *                              consistent because both read the same string.
 *
 * When unit.keyTerms is absent or empty, the `## Key Terms` header is omitted
 * entirely (the section is strictly optional per §3.5 — no empty header).
 *
 * @param {{ slug:string, title:string, content:string, sourceRef:string,
 *           keyTerms?:string[] }} unit
 * @param {number} num  1-based unit number (will be zero-padded).
 * @returns {string}
 */
export function renderUnitFile(unit, num) {
  const nn = zeroPad(num);
  const sourceRef = unit.sourceRef || '';

  // Parse sourceRef into file + location
  // sourceRef format: "filename.ext:location"
  const colonIdx = sourceRef.indexOf(':');
  const file = colonIdx >= 0 ? sourceRef.slice(0, colonIdx) : sourceRef;
  const location = colonIdx >= 0 ? sourceRef.slice(colonIdx + 1) : '';

  const lines = [
    `# Unit ${nn} — ${unit.title}`,
    '',
    '## Source',
    `- File: ${file}`,
    location ? `- Location: ${location}` : null,
    '',
    '## Content',
    '',
    unit.content,
  ];

  // Optional ## Key Terms section — emitted only when present (Spec §3.5).
  // Reads the SAME unit.keyTerms array generateUnitIndex/createUnitIndex
  // consumes, so the unit file and the unit-index row stay consistent.
  const keyTerms = Array.isArray(unit.keyTerms)
    ? unit.keyTerms.map(t => String(t).trim()).filter(Boolean)
    : [];
  if (keyTerms.length > 0) {
    lines.push('');
    lines.push('## Key Terms');
    for (const term of keyTerms) {
      lines.push(`- ${term}`);
    }
  }

  lines.push('');

  return normalizeLF(lines.filter(l => l !== null).join('\n'));
}
