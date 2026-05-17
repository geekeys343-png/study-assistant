/**
 * ingest.js — the deterministic, transactional file-import pipeline that the
 * Ingest spoke (skills/ingest/SKILL.md) drives.
 *
 * ── Why this module exists separately from SKILL.md ─────────────────────────
 * A "spoke" = an interactive SKILL.md (instructions Claude follows in a
 * conversation) PLUS a deterministic, unit-testable JS module the skill
 * invokes. ALL interactive decisions are passed in as ARGUMENTS so this module
 * is fully testable with zero prompting:
 *   - classification (subject / course / chapter)  → `classification`
 *   - duplicate-overwrite confirmation             → `overwriteConfirmed`
 *   - "is there an upcoming quiz/exam?" answer      → `goal` (null = unguided)
 *   - the clock (for the `.backup-{date}` name)     → `now`
 * SKILL.md is responsible for GATHERING those (proposing classification from
 * filenames, asking the overwrite question, asking the goal question) and then
 * calling `ingest()` and rendering `result.roadmap`.
 *
 * ── Public API ──────────────────────────────────────────────────────────────
 *   ingest(options) → Promise<IngestResult>
 *
 *   options:
 *     basePath           {string}   absolute Brain root (REQUIRED). Never the
 *                                   real ./Brain in tests — callers pass a path.
 *     files              {string[]} absolute paths to source files. Only .pdf
 *                                   and .pptx are accepted; 1..10 files.
 *     classification     {{subject:string, course:string, chapter:string}}
 *                                   Title-Case subject, Hyphenated
 *                                   course-professor, slug-case chapter (Design
 *                                   §4). The on-disk chapter path is
 *                                   resolvePath(basePath, subject, course,
 *                                   chapter).
 *     overwriteConfirmed {boolean}  default false. If the chapter already has
 *                                   real promoted content and this is not
 *                                   strictly true, ingest returns
 *                                   status:'needs-overwrite-confirmation' and
 *                                   touches NOTHING.
 *     goal               {object|null} default null. null ⇒ unguided (no
 *                                   goals.md). Otherwise
 *                                   {name, date, status?, notes?}; `chapters`
 *                                   defaults to [chapter]. Written only AFTER a
 *                                   successful promotion.
 *     now                {Date}     default new Date(). Used solely to build
 *                                   the deterministic `.backup-{YYYYMMDD-
 *                                   HHMMSS}/` directory name (UTC) and the
 *                                   registry `Added`/`Last session` date.
 *
 *   IngestResult (discriminated by `ok` + `status`):
 *
 *   • success:
 *       { ok:true, status:'success',
 *         chapter, chapterPath,
 *         units: [{ num:string, slug:string, title:string, words:number,
 *                   source:string }],
 *         unitCount:number,
 *         sourceFiles:string[],          // basenames copied into source/
 *         estimatedMinutes:number,       // study-time estimate
 *         registryUpdated:true,
 *         goalCreated:boolean,
 *         backupPath:string|null,        // abs path to .backup-{date}/ or null
 *         roadmap:string }               // human-readable roadmap (for SKILL.md)
 *
 *   • duplicate, not confirmed:
 *       { ok:false, status:'needs-overwrite-confirmation',
 *         chapter, chapterPath, reason }
 *
 *   • any failure (validation / lock / conversion / limits / backup / IO):
 *       { ok:false, status:'failed',
 *         code,                          // discriminable, see CODES below
 *         reason,                        // human message (spec wording where
 *                                        //   the spec dictates it verbatim)
 *         file?:string,                  // offending source file (per-file fail)
 *         importingDir?:string }         // abs .importing/ path if one was
 *                                        //   created and left for cleanup
 *
 *   Failure `code` values (all discriminable; never an opaque throw):
 *     no-files | too-many-files | bad-classification | lock-unavailable
 *     | unsupported-type | file-unreadable | encrypted-pdf | scanned-pdf
 *     | too-many-pages | too-many-slides | conversion-failed
 *     | quality-gate-fail | too-many-units | unsplittable-oversize
 *     | backup-failed | io-error
 *
 * ── Transaction model (Spec §4.2 + the 8 critical requirements) ─────────────
 * Multi-file ingest is ATOMIC (AC-30). The sequence:
 *
 *   1. Validate the call shape (file count 1..10, classification present).
 *      No lock, no disk writes on rejection.
 *   2. Duplicate check: if the chapter dir already has REAL promoted content
 *      (units/ or progress.md) and !overwriteConfirmed → return
 *      'needs-overwrite-confirmation' WITHOUT acquiring the lock or writing.
 *   3. acquireLock(basePath, 'ingest', chapter). On failure → 'lock-unavailable'
 *      with the lock's own reason; nothing written; nothing to release.
 *   4. try { … } finally { releaseLock(...) }  — the lock is ALWAYS released,
 *      on success, abort, or thrown error.
 *   5. Pre-clean: rm -rf any pre-existing `.importing/` for this chapter (a
 *      prior interrupted run; Spec §5.3).
 *   6. Stage EVERYTHING into `.importing/` FIRST. Process files ONE AT A TIME
 *      (bounded context):
 *        for each file: validate (ext / validatePdf / slide-cap) → convert →
 *        validateExtraction quality gate → decompose. If ANY step for ANY file
 *        fails → ABORT: leave `.importing/` on disk, release lock (finally),
 *        return a structured failure naming the file + reason. NOTHING is ever
 *        promoted partially.
 *      Aggregate the per-file unit lists, GLOBALLY renumber (zero-padded
 *      NN- prefixes guarantee unique slugs across files), enforce the
 *      aggregate ≤30 cap, then write into `.importing/`:
 *        units/NN-slug.md (renderUnitFile), source/<basename> (binary copy),
 *        unit-index.md (generateUnitIndex), progress.md (createProgress, all
 *        `pending`).
 *   7. Validate hard limits on the STAGED set (≤30 units, ≤50KB/unit).
 *   8. If the chapter dir already has real content AND overwriteConfirmed:
 *      MOVE the existing chapter artifacts into a sibling
 *      `.backup-{YYYYMMDD-HHMMSS}/` FIRST. If backup fails → abort with the
 *      §5.3 message, delete nothing, leave `.importing/`.
 *   9. Promote `.importing/` children into the chapter dir (text via
 *      writeMarkdownAtomic, binary source via copyFile), ORDERED so that…
 *  10. …registry.md (the visibility switch for Hub) is written/append LAST.
 *  11. If a goal was supplied, write/append goals.md AFTER promotion.
 *  12. Remove the now-empty `.importing/`. Release lock (finally). Return
 *      success with roadmap data.
 *
 * If any step BEFORE the registry write fails, `.importing/` stays on disk for
 * the next run to pre-clean, and Hub never sees the chapter (registry not yet
 * updated, scanBrain ignores `.importing/`).
 *
 * ── Multi-file decomposition strategy (decision) ────────────────────────────
 * Decompose PER FILE, then aggregate with GLOBAL renumbering. Rationale:
 *   - Source attribution must stay per-file. decompose() emits
 *     `sourceRef = "<source>:unit-NN"` with NN local to that file; if we
 *     concatenated all files into one document we'd lose the per-file source
 *     boundary and could not say which file a unit came from.
 *   - decompose() restarts NN at 1 for each call, so two files would both emit
 *     `01-…`. We therefore re-derive the slug as `${zeroPad(globalIdx)}-${tail}`
 *     where `tail` is the kebab body of the per-file slug (drop its local NN-
 *     prefix). The zero-padded GLOBAL prefix is exactly what
 *     file-converter.decompose documents as the uniqueness guarantee, so global
 *     slugs are unique even if two files have a same-named section.
 *   - sourceRef is rewritten to `"<originalSourceFile>:unit-<globalNN>"` so the
 *     unit file's `## Source` and the unit-index `Source` column reference the
 *     correct origin file with a stable global unit number.
 *   - Each per-file decompose() still self-checks its own ≤30 / oversize; we
 *     additionally enforce the AGGREGATE (sum across files) ≤30 cap after
 *     combining, which is the AC-relevant invariant for multi-file ingest.
 *
 * ── unit-index metadata ─────────────────────────────────────────────────────
 * For each promoted unit we pass generateUnitIndex a row with:
 *   num (zero-padded), slug, title, headings (the unit's own H2/H3 lines,
 *   excluding the unit's H1), keyTerms ([] — decompose does not extract terms;
 *   §3.8/§3.5 make Key Terms optional and an empty cell is valid and
 *   round-trips through parseUnitIndex), words (body word count), source
 *   (the rewritten global sourceRef).
 *
 * Consistency scope (precise): renderUnitFile and generateUnitIndex read the
 * SAME unit object. The "never disagree" guarantee is EXACT for `keyTerms`
 * (literally the same array element-for-element) and for slug/title/source/
 * words (same scalars). The unit-index "Headings" column is DELIBERATELY a
 * lossy projection of the unit body: extractHeadings() strips commas from each
 * heading (commas are the unit-index intra-cell list delimiter; an unescaped
 * comma would corrupt the table). renderUnitFile's `## Content` keeps the
 * original heading text verbatim. So the Headings *cell* is an
 * index-cell-safe projection of the in-content headings, not a byte-identical
 * copy — this divergence is intentional and bounded to comma removal.
 *
 * ── Windows-correct staging / promotion + accepted race window ──────────────
 * Atomic directory rename over an existing directory is unreliable on win32
 * (Spec §5.2 explicitly accepts best-effort on Windows). We therefore promote
 * by ensuring the chapter dir, then moving/copying `.importing/` CHILDREN into
 * place individually:
 *   - text files (unit-index.md, progress.md, units/*.md) via brain.js
 *     writeMarkdownAtomic (its own documented temp+rename, Windows fallback);
 *   - binary source files via fs.copyFile.
 * Promotion is ORDERED so registry.md is strictly the last write. Accepted
 * Windows race window (documented, per Spec §5.2/§5.3): a crash DURING the
 * per-child promotion loop can leave the chapter dir with a subset of the new
 * units AND a `.importing/` still present, but because registry.md has NOT yet
 * been written, Hub still sees the OLD registry state and scanBrain ignores
 * `.importing/`; the next ingest pre-cleans the partial `.importing/`. On that
 * retry the promotion is genuinely IDEMPOTENT: the units/, unit-index.md and
 * progress.md text artifacts are overwritten 1:1 via writeMarkdownAtomic, and
 * the chapter `source/` is RECONCILED (wiped then re-copied from staging — see
 * promoteStaging/I2) so a crashed-promote's orphan source files cannot survive
 * to contradict the new unit-index.md. The window therefore cannot make Hub
 * see a half-built or internally-inconsistent chapter (registry is the
 * switch). v1 accepts this small Windows-only window (advisory locking already
 * serializes well-behaved spokes).
 */

import { copyFile, rm, readdir, rename, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  resolvePath,
  ensureDir,
  readMarkdown,
  writeMarkdownAtomic,
  acquireLock,
  releaseLock,
} from './brain.js';
import {
  validatePdf,
  convertPdf,
  convertPptx,
  validateExtraction,
  decompose,
  renderUnitFile,
  generateUnitIndex,
  ConversionError,
} from './file-converter.js';
import { createProgress } from './progress.js';
import { addRegistryEntry, parseRegistry } from './registry.js';
import { createGoal } from './goals.js';

// ─── Constants ──────────────────────────────────────────────────────────────

const MAX_FILES = 10;
const MAX_PAGES = 200; // pages (PDF) — validatePdf also enforces
const MAX_SLIDES = 200; // slides (PPTX) — enforced here via convertPptx metadata
const MAX_UNITS = 30; // aggregate across all files in this ingest
const MAX_UNIT_BYTES = 50 * 1024;
const WORDS_PER_MINUTE = 200; // study-time estimate basis
const CHECKPOINT_MINUTES_PER_UNIT = 3; // checkpoint/quiz overhead per unit

const SUPPORTED_EXT = new Set(['.pdf', '.pptx']);

// ─── Small helpers ──────────────────────────────────────────────────────────

/** Build a failed result. */
function fail(code, reason, extra = {}) {
  return { ok: false, status: 'failed', code, reason, ...extra };
}

// DUPLICATION (accepted): wordCount/bodyWordCount/zeroPad below intentionally
// mirror lib/file-converter.js's wordCount/bodyWordCount/zeroPad semantics.
// file-converter.js does NOT export them and is a closed module — extracting a
// shared util would require re-touching it, so we keep deliberate copies here.
// Keep these in sync if file-converter's word-count / zero-pad rules ever
// change (shared extraction is deferred to avoid re-opening a closed module).

/** Count words in a string (matches file-converter's wordCount semantics). */
function wordCount(s) {
  return String(s).split(/\s+/).filter(Boolean).length;
}

/** Zero-pad a number to ≥2 digits (matches file-converter's zeroPad). */
function zeroPad(n) {
  return String(n).padStart(2, '0');
}

/**
 * Body word count IGNORING a single leading Markdown heading line (so a unit's
 * H1 is not counted). Mirrors file-converter's bodyWordCount.
 */
function bodyWordCount(content) {
  return wordCount(String(content).replace(/^#{1,6}\s+[^\n]*\n*/, ''));
}

/**
 * Extract the section headings (## / ###) from a unit's content, EXCLUDING any
 * H1 (the unit title) and trimming the leading #'s. Used to fill the
 * unit-index "Headings" column. Commas inside a heading would clash with the
 * unit-index intra-cell delimiter, so they are replaced with a space (the
 * unit-index module documents that cell values must not break the table).
 */
function extractHeadings(content) {
  const out = [];
  for (const line of String(content).split('\n')) {
    const m = line.match(/^(#{2,6})\s+(.+?)\s*$/);
    if (m) out.push(m[2].replace(/,/g, ' ').replace(/\s+/g, ' ').trim());
  }
  return out;
}

/** UTC `.backup-YYYYMMDD-HHMMSS` directory name from a Date. */
function backupDirName(now) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  const stamp =
    `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}` +
    `-${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`;
  return `.backup-${stamp}`;
}

/** YYYY-MM-DD (UTC) for registry Added / Last session. */
function isoDate(now) {
  const d = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())}`;
}

async function pathExists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Does the chapter directory already hold REAL promoted content? "Real" =
 * units/ or progress.md (Spec/critical-req §3: a bare leftover `.importing/`
 * does NOT count as the chapter existing).
 */
async function chapterHasContent(chapterPath) {
  return (
    (await pathExists(path.join(chapterPath, 'units'))) ||
    (await pathExists(path.join(chapterPath, 'progress.md')))
  );
}

/**
 * Map a thrown ConversionError (from convertPdf/convertPptx/decompose) to a
 * structured failure. Every throw path of those functions is a
 * ConversionError carrying one of the documented `.code` values, so there is
 * no opaque-Error fallback in normal operation; an unexpected non-ConversionError
 * is still contained as `conversion-failed` rather than escaping.
 */
function classifyThrow(err, file) {
  const base = path.basename(file);
  if (err instanceof ConversionError && err.code) {
    return fail(err.code, err.message, { file: base });
  }
  return fail('conversion-failed', err && err.message ? err.message : String(err), {
    file: base,
  });
}

// ─── Per-file staging: validate → convert → quality-gate → decompose ────────

/**
 * Run the read-only pipeline for ONE file and return its decomposed units (or
 * a structured failure). NO disk writes happen here — staging writes only
 * occur after ALL files have produced units (so a late failure cannot leave a
 * partial chapter; the only on-disk artifact at abort time is the empty-ish
 * `.importing/` shell, which is intentionally left for cleanup).
 *
 * @param {string} file absolute path to a .pdf/.pptx
 * @returns {Promise<{ok:true, source:string, units:Array}
 *                  | {ok:false, ...failure}>}
 */
async function stageFile(file) {
  const ext = path.extname(file).toLowerCase();
  const source = path.basename(file);

  if (!SUPPORTED_EXT.has(ext)) {
    return fail(
      'unsupported-type',
      `Unsupported file type "${ext}" for "${source}" — only .pdf and .pptx are supported`,
      { file: source },
    );
  }

  // PDF: structured pre-validation (encrypted / scanned / unreadable / pages).
  if (ext === '.pdf') {
    const v = await validatePdf(file);
    if (!v.ok) {
      return fail(v.code, v.reason, { file: source });
    }
  }

  // Convert (throws ConversionError on any failure — all contained).
  let converted;
  try {
    if (ext === '.pdf') {
      converted = await convertPdf(file);
    } else {
      converted = await convertPptx(file);
    }
  } catch (err) {
    return classifyThrow(err, file);
  }

  const { markdown, metadata } = converted;

  // PPTX slide cap (validatePdf covers PDF pages; PPTX has no validate*).
  if (ext === '.pptx') {
    const slides = metadata && metadata.slides ? metadata.slides : 0;
    if (slides > MAX_SLIDES) {
      return fail(
        'too-many-slides',
        `PPTX has ${slides} slides — maximum is ${MAX_SLIDES}. Too large — split source into smaller chapters`,
        { file: source },
      );
    }
  }

  // Extraction quality gate (rejects image-only / sparse sources).
  const q = validateExtraction(markdown, metadata);
  if (!q.ok) {
    return fail(q.code, q.reason, { file: source });
  }

  // Decompose (throws too-many-units / unsplittable-oversize — contained).
  let units;
  try {
    units = decompose(markdown, { source });
  } catch (err) {
    return classifyThrow(err, file);
  }

  return { ok: true, source, units };
}

// ─── ingest ─────────────────────────────────────────────────────────────────

/**
 * Transactional, parameterized ingest. See the module header for the full
 * contract, the transaction model, and the multi-file decomposition strategy.
 *
 * @param {{
 *   basePath:string,
 *   files:string[],
 *   classification:{subject:string,course:string,chapter:string},
 *   overwriteConfirmed?:boolean,
 *   goal?:{name:string,date:string,status?:string,notes?:string,
 *          chapters?:string[]}|null,
 *   now?:Date
 * }} options
 * @returns {Promise<object>} IngestResult (see module header).
 */
export async function ingest(options = {}) {
  const {
    basePath,
    files,
    classification,
    overwriteConfirmed = false,
    goal = null,
    now = new Date(),
  } = options;

  // ── 1. Validate the call shape (no lock, no writes on rejection) ──────────
  if (!basePath || typeof basePath !== 'string') {
    return fail('bad-classification', 'A Brain basePath is required');
  }
  if (
    !classification ||
    !classification.subject ||
    !classification.course ||
    !classification.chapter
  ) {
    return fail(
      'bad-classification',
      'Classification requires subject, course, and chapter',
    );
  }
  if (!Array.isArray(files) || files.length === 0) {
    return fail('no-files', 'No files supplied to ingest');
  }
  if (files.length > MAX_FILES) {
    return fail(
      'too-many-files',
      `Too many files (${files.length}) — maximum is ${MAX_FILES} per ingest`,
    );
  }

  const { subject, course, chapter } = classification;
  const chapterPath = resolvePath(basePath, subject, course, chapter);
  const importingDir = path.join(chapterPath, '.importing');

  // ── 2. Duplicate check BEFORE any lock/write ─────────────────────────────
  const hadContent = await chapterHasContent(chapterPath);
  if (hadContent && overwriteConfirmed !== true) {
    return {
      ok: false,
      status: 'needs-overwrite-confirmation',
      chapter,
      chapterPath,
      reason: `Chapter "${chapter}" already exists. Re-ingesting will replace it (the existing chapter is backed up first). Confirm overwrite to proceed.`,
    };
  }

  // ── 3. Acquire the advisory lock ─────────────────────────────────────────
  const lock = await acquireLock(basePath, 'ingest', chapter);
  if (!lock.success) {
    // Nothing written; no lock owned → nothing to release.
    return fail('lock-unavailable', lock.reason);
  }
  const ownerId = lock.ownerId;

  // From here on the lock is held — release in `finally` on EVERY path.
  try {
    // ── 5. Pre-clean a prior interrupted run's .importing/ (Spec §5.3) ─────
    await rm(importingDir, { recursive: true, force: true });

    // ── 6a. Read-only per-file pipeline; ABORT-ALL on any file failure ─────
    // Process one file at a time (bounded context). No staging writes yet, so
    // a failure here leaves the Brain untouched (we still create an empty
    // `.importing/` shell below only once all files passed — so on a per-file
    // failure there is nothing partial on disk except possibly the dir we
    // ensure for the leftover-marker; we intentionally leave `.importing/` so
    // the AC-26 "interrupted ingest" contract holds and the next run cleans it).
    const perFile = [];
    for (const file of files) {
      const staged = await stageFile(file);
      if (!staged.ok) {
        // Leave a `.importing/` behind for cleanup (AC-26 / §5.3): the next
        // ingest pre-cleans it; Hub's scanBrain already ignores it.
        await ensureDir(importingDir);
        return { ...staged, importingDir };
      }
      perFile.push(staged);
    }

    // ── 6b. Aggregate + GLOBAL renumber (unique zero-padded slugs) ─────────
    /** @type {Array<{num:string,slug:string,title:string,content:string,
     *                 source:string,headings:string[],words:number}>} */
    const units = [];
    let g = 0;
    for (const pf of perFile) {
      for (const u of pf.units) {
        g += 1;
        const nn = zeroPad(g);
        // Drop the per-file local "NN-" prefix from the slug, keep the kebab
        // tail, re-prefix with the GLOBAL number (uniqueness guarantee).
        const tail = String(u.slug).replace(/^\d+-/, '') || `section-${g}`;
        const slug = `${nn}-${tail}`;
        const source = `${pf.source}:unit-${nn}`;
        units.push({
          num: nn,
          slug,
          title: u.title,
          content: u.content,
          source,
          headings: extractHeadings(u.content),
          words: bodyWordCount(u.content),
        });
      }
    }

    // ── 7. Hard-limit validation on the aggregate staged set ───────────────
    if (units.length === 0) {
      await ensureDir(importingDir);
      return fail(
        'quality-gate-fail',
        'No learning units could be extracted from the supplied files',
        { file: path.basename(files[0]), importingDir },
      );
    }
    if (units.length > MAX_UNITS) {
      await ensureDir(importingDir);
      return fail(
        'too-many-units',
        `Decomposition produced ${units.length} units across ${files.length} file(s) — maximum is ${MAX_UNITS}. Too large — split source into smaller chapters`,
        { importingDir },
      );
    }
    for (const u of units) {
      const bytes = Buffer.byteLength(u.content, 'utf8');
      if (bytes > MAX_UNIT_BYTES) {
        await ensureDir(importingDir);
        return fail(
          'unsplittable-oversize',
          `Unit "${u.slug}" is ${bytes} bytes — exceeds the 50KB unit limit`,
          { importingDir },
        );
      }
    }

    // ── 7b. Registry-integrity pre-check (I1 — no silent data loss) ─────────
    // The "new chapter into an EXISTING course" registry path must rebuild
    // registry.md from parseRegistry's entries. parseRegistry SALVAGES what it
    // can and reports unparseable blocks in `errors`; rebuilding from `data`
    // alone would DROP those blocks. Detect that here, BEFORE any backup /
    // promotion / staging write, and abort like any other pre-promotion
    // failure so atomicity holds: nothing promoted, registry untouched on
    // disk, `.importing/` left for cleanup, lock released in finally (§5.3
    // "report specific error, do not retry"). The other registry branches
    // (first-chapter / new-course = append-only; already-listed = verbatim
    // rewrite) are preservation-safe and do not need this gate.
    {
      const corrupt = await registryRebuildWouldLoseData(
        basePath,
        subject,
        course,
        chapter,
      );
      if (corrupt) {
        await ensureDir(importingDir);
        return fail(
          'io-error',
          'registry.md is corrupt — rebuild it via Hub before ingesting',
          { importingDir },
        );
      }
    }

    // ── 6c. Write the staged set into `.importing/` ────────────────────────
    // Fresh staging dir (pre-cleaned above).
    const stUnitsDir = path.join(importingDir, 'units');
    const stSourceDir = path.join(importingDir, 'source');
    await ensureDir(stUnitsDir);
    await ensureDir(stSourceDir);

    // Unit files (text — atomic write).
    for (let i = 0; i < units.length; i++) {
      const u = units[i];
      const md = renderUnitFile(
        {
          slug: u.slug,
          title: u.title,
          content: u.content,
          sourceRef: u.source,
        },
        i + 1,
      );
      await writeMarkdownAtomic(path.join(stUnitsDir, `${u.slug}.md`), md);
    }

    // Source files (binary — verbatim copy; NOT writeMarkdownAtomic).
    for (const pf of perFile) {
      // Find the original input path for this source basename.
      const orig = files.find((f) => path.basename(f) === pf.source);
      await copyFile(orig, path.join(stSourceDir, pf.source));
    }

    // unit-index.md (text — generated from the SAME unit objects).
    const unitIndexMd = generateUnitIndex(
      chapter,
      units.map((u) => ({
        num: u.num,
        slug: u.slug,
        title: u.title,
        headings: u.headings,
        keyTerms: [],
        words: u.words,
        source: u.source,
      })),
    );
    await writeMarkdownAtomic(
      path.join(importingDir, 'unit-index.md'),
      unitIndexMd,
    );

    // progress.md (text — all units `pending`).
    const progressMd = createProgress(
      chapter,
      units.map((u) => u.slug),
    );
    await writeMarkdownAtomic(
      path.join(importingDir, 'progress.md'),
      progressMd,
    );

    // ── 8. Overwrite path: back up the existing chapter FIRST ──────────────
    let backupPath = null;
    if (hadContent && overwriteConfirmed === true) {
      const backupName = backupDirName(now);
      backupPath = path.join(chapterPath, backupName);
      try {
        await moveExistingArtifactsToBackup(chapterPath, backupPath);
      } catch (err) {
        // §5.3: do NOT delete anything; abort the overwrite; leave .importing/.
        return fail(
          'backup-failed',
          'Cannot back up existing chapter. Check disk space.',
          { importingDir, file: undefined },
        );
      }
    }

    // ── 9–10. Promote `.importing/` → chapter dir; registry LAST ───────────
    try {
      await promoteStaging(importingDir, chapterPath);
    } catch (err) {
      // A promotion IO error: leave `.importing/` for cleanup (registry not
      // yet written → Hub still sees the OLD state). Report, do not retry.
      return fail(
        'io-error',
        `Failed to promote staged content: ${err && err.message ? err.message : String(err)}`,
        { importingDir },
      );
    }

    // registry.md is the FINAL visible step (makes the chapter visible to Hub).
    try {
      await updateRegistry(basePath, subject, course, chapter, now);
    } catch (err) {
      return fail(
        'io-error',
        `Failed to update registry.md: ${err && err.message ? err.message : String(err)}`,
        {},
      );
    }

    // ── 11. Optional goals.md (only AFTER a successful promotion) ───────────
    let goalCreated = false;
    if (goal && goal.name && goal.date) {
      try {
        await writeGoal(basePath, subject, course, chapter, goal);
        goalCreated = true;
      } catch (err) {
        // The chapter is already live + visible; a goals.md failure must not
        // un-promote it. Surface as a soft note via goalCreated:false but
        // still return success (the registry/chapter are committed).
        goalCreated = false;
      }
    }

    // ── 12. Remove the now-empty `.importing/` ─────────────────────────────
    await rm(importingDir, { recursive: true, force: true });

    const totalWords = units.reduce((s, u) => s + u.words, 0);
    const estimatedMinutes = Math.max(
      1,
      Math.round(totalWords / WORDS_PER_MINUTE) +
        units.length * CHECKPOINT_MINUTES_PER_UNIT,
    );

    const result = {
      ok: true,
      status: 'success',
      chapter,
      chapterPath,
      units: units.map((u) => ({
        num: u.num,
        slug: u.slug,
        title: u.title,
        words: u.words,
        source: u.source,
      })),
      unitCount: units.length,
      sourceFiles: perFile.map((p) => p.source),
      estimatedMinutes,
      registryUpdated: true,
      goalCreated,
      backupPath,
      roadmap: renderRoadmap(chapter, units, estimatedMinutes, backupPath),
    };
    return result;
  } catch (err) {
    // Defensive catch-all: anything unexpected still releases the lock
    // (finally) and reports structurally; `.importing/` is left for cleanup.
    return fail(
      'io-error',
      err && err.message ? err.message : String(err),
      { importingDir },
    );
  } finally {
    // Lock is ALWAYS released — success, abort, or thrown error.
    await releaseLock(basePath, ownerId);
  }
}

// ─── Promotion / backup helpers ─────────────────────────────────────────────

/**
 * The chapter-dir entries Ingest owns/produces. Only these are moved to the
 * backup (and only these would be promoted over). active-session.md /
 * sessions/ / tests/ are Learn/Test artifacts — on a re-ingest we still move
 * the whole existing logical chapter content into the backup snapshot so the
 * promoted chapter is a clean replacement; we therefore move EVERY child
 * except the staging dir and any prior `.backup-*` snapshots.
 *
 * @param {string} chapterPath
 * @param {string} backupPath sibling `.backup-{date}` dir to create.
 */
async function moveExistingArtifactsToBackup(chapterPath, backupPath) {
  let entries;
  try {
    entries = await readdir(chapterPath, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return; // nothing to back up
    throw err;
  }
  await mkdir(backupPath, { recursive: true });
  for (const e of entries) {
    if (e.name === '.importing') continue; // staging — not part of the chapter
    if (e.name.startsWith('.backup-')) continue; // prior snapshots stay put
    const from = path.join(chapterPath, e.name);
    const to = path.join(backupPath, e.name);
    await rename(from, to);
  }
}

/**
 * Promote every child of `.importing/` into the chapter dir. Text files go
 * through writeMarkdownAtomic (its own temp+rename, Windows fallback); the
 * binary `source/` files are copied with fs.copyFile. ORDERED so the caller
 * can write registry.md strictly afterwards (registry is the visibility
 * switch). See the module header for the accepted Windows race window.
 *
 * @param {string} importingDir
 * @param {string} chapterPath
 */
async function promoteStaging(importingDir, chapterPath) {
  await ensureDir(chapterPath);

  // units/ — recreate clean (overwrite case: old units already moved to
  // backup; if not an overwrite there is no existing units/). Write each unit
  // file atomically.
  const stUnitsDir = path.join(importingDir, 'units');
  const destUnitsDir = path.join(chapterPath, 'units');
  await ensureDir(destUnitsDir);
  for (const name of await readdir(stUnitsDir)) {
    const content = await readMarkdown(path.join(stUnitsDir, name));
    await writeMarkdownAtomic(path.join(destUnitsDir, name), content ?? '');
  }

  // source/ — binary verbatim copies. I2: make this idempotent on the
  // documented crash-retry path. Unlike the units/ text files (overwritten
  // 1:1 via writeMarkdownAtomic), bare copyFile would LEAVE orphan files if a
  // prior crashed promote wrote a source/ with DIFFERENT basenames — those
  // orphans would contradict the freshly-promoted unit-index.md. So wipe the
  // destination source/ then copy fresh. SAFE + correctly ORDERED: this runs
  // INSIDE promoteStaging, which is called strictly AFTER the
  // backup-existing-chapter step — so on the overwrite path the prior real
  // source/ has already been moved into `.backup-{date}/`; on the
  // non-overwrite path the only thing a pre-existing chapter source/ can be
  // is a crashed-promote remnant. Either way wipe-then-copy is the correct
  // reconciliation and makes promote genuinely idempotent (matching units/).
  const stSourceDir = path.join(importingDir, 'source');
  const destSourceDir = path.join(chapterPath, 'source');
  await rm(destSourceDir, { recursive: true, force: true });
  await ensureDir(destSourceDir);
  for (const name of await readdir(stSourceDir)) {
    await copyFile(
      path.join(stSourceDir, name),
      path.join(destSourceDir, name),
    );
  }

  // unit-index.md then progress.md (both text, atomic). Order within the
  // chapter dir does not matter for Hub visibility (registry is the switch),
  // but progress.md last keeps the "chapter is ready" marker latest.
  const uidx = await readMarkdown(path.join(importingDir, 'unit-index.md'));
  await writeMarkdownAtomic(
    path.join(chapterPath, 'unit-index.md'),
    uidx ?? '',
  );
  const prog = await readMarkdown(path.join(importingDir, 'progress.md'));
  await writeMarkdownAtomic(path.join(chapterPath, 'progress.md'), prog ?? '');
}

/**
 * I1 guard. Returns true iff updateRegistry() WOULD take the
 * rebuild-from-parsed-entries branch ("new chapter into an existing course")
 * AND parseRegistry reported one or more errors on the existing file — i.e.
 * the rebuild would silently DROP an unparseable block (data loss). This is
 * checked BEFORE any promotion so the ingest can abort atomically (nothing
 * promoted, registry untouched on disk) instead of corrupting/destroying a
 * hand-edited registry. The branch selection here mirrors updateRegistry()
 * EXACTLY; the preservation-safe branches (missing/empty file, new
 * Subject/Course = append-only, already-listed chapter = verbatim rewrite)
 * never lose data and return false even if `errors` is non-empty (those paths
 * do not reconstruct from `data`).
 *
 * @param {string} basePath
 * @param {string} subject
 * @param {string} course
 * @param {string} chapter
 * @returns {Promise<boolean>}
 */
async function registryRebuildWouldLoseData(
  basePath,
  subject,
  course,
  chapter,
) {
  const registryPath = resolvePath(basePath, 'registry.md');
  const existing = await readMarkdown(registryPath);
  if (existing === null || existing.trim() === '') return false; // skeleton path
  const { data, errors } = parseRegistry(existing);
  if (!errors || errors.length === 0) return false; // parses cleanly
  const match = data.entries.find(
    (e) => e.subject === subject && e.course === course,
  );
  if (!match) return false; // append-only new-course path (preservation-safe)
  if (match.chapters.includes(chapter)) return false; // verbatim-rewrite path
  // The remaining case is the rebuild-from-`data` path, and parsing produced
  // errors → reconstructing would drop the unparseable block(s).
  return true;
}

/**
 * Append/create the registry.md entry for this chapter. registry.js is pure;
 * we read the existing file (or start from a `# Study Registry` skeleton),
 * merge the chapter into the matching Subject/Course entry (or add a new
 * entry), and atomically write the whole file back. This is the LAST visible
 * write — it is what makes the chapter appear to Hub.
 *
 * Precondition (I1): registryRebuildWouldLoseData() has already been checked
 * BEFORE promotion and returned false, so if this function reaches the
 * rebuild-from-parsed-entries branch the existing file parsed without errors
 * (no silent data loss is possible here).
 *
 * @param {string} basePath
 * @param {string} subject
 * @param {string} course
 * @param {string} chapter
 * @param {Date} now
 */
async function updateRegistry(basePath, subject, course, chapter, now) {
  const registryPath = resolvePath(basePath, 'registry.md');
  const existing = await readMarkdown(registryPath);
  const date = isoDate(now);

  let nextContent;
  if (existing === null || existing.trim() === '') {
    // First chapter ever — start from the canonical skeleton.
    nextContent = addRegistryEntry('# Study Registry\n', {
      subject,
      course,
      chapters: [chapter],
      added: date,
      lastSession: date,
    });
  } else {
    const { data } = parseRegistry(existing);
    const match = data.entries.find(
      (e) => e.subject === subject && e.course === course,
    );
    if (!match) {
      // New Subject/Course block appended to the existing registry.
      nextContent = addRegistryEntry(existing, {
        subject,
        course,
        chapters: [chapter],
        added: date,
        lastSession: date,
      });
    } else if (match.chapters.includes(chapter)) {
      // Re-ingest of an already-listed chapter — registry already correct;
      // rewrite verbatim (no duplicate entry).
      nextContent = existing.endsWith('\n') ? existing : `${existing}\n`;
    } else {
      // Existing course, new chapter: rebuild the file with the chapter added
      // to that entry (preserve all other entries, order, and dates).
      nextContent = rebuildRegistryWithChapter(
        existing,
        data,
        subject,
        course,
        chapter,
      );
    }
  }

  await writeMarkdownAtomic(registryPath, nextContent);
}

/**
 * Rebuild registry.md from its parsed entries, adding `chapter` to the
 * Subject/Course entry. Uses the registry.js serializer shape (the same shape
 * addRegistryEntry emits) so the result re-parses cleanly.
 */
function rebuildRegistryWithChapter(existing, data, subject, course, chapter) {
  const lines = ['# Study Registry', ''];
  for (const e of data.entries) {
    const chapters =
      e.subject === subject && e.course === course
        ? [...e.chapters, chapter]
        : e.chapters;
    lines.push(`## ${e.subject} / ${e.course}`);
    lines.push(`- **Chapters:** ${chapters.join(', ')}`);
    lines.push(`- **Added:** ${e.added}`);
    lines.push(`- **Last session:** ${e.lastSession}`);
    lines.push('');
  }
  return lines.join('\n');
}

/**
 * Write/append goals.md at the course level. goals.js is pure; we read the
 * existing goals.md (or start from a `# Goals — {Course}` skeleton) and append
 * the new goal, then atomically write it. The goal's chapters default to
 * [chapter] so the just-ingested chapter is linked to the goal.
 *
 * @param {string} basePath
 * @param {string} subject
 * @param {string} course
 * @param {string} chapter
 * @param {{name:string,date:string,status?:string,notes?:string,
 *          chapters?:string[]}} goal
 */
async function writeGoal(basePath, subject, course, chapter, goal) {
  const goalsPath = resolvePath(basePath, subject, course, 'goals.md');
  const existing = await readMarkdown(goalsPath);
  const skeleton = `# Goals — ${course}\n`;
  const base = existing === null || existing.trim() === '' ? skeleton : existing;
  const next = createGoal(base, {
    name: goal.name,
    date: goal.date,
    chapters:
      Array.isArray(goal.chapters) && goal.chapters.length > 0
        ? goal.chapters
        : [chapter],
    status: goal.status || 'active',
    notes: goal.notes || null,
  });
  await writeMarkdownAtomic(goalsPath, next);
}

// ─── Roadmap rendering (for SKILL.md to display) ────────────────────────────

/**
 * Human-readable unit roadmap shown to the student after a successful ingest
 * (Spec §4.2 completion criteria: "user shown unit roadmap with count +
 * estimated study time"). Plain Markdown — SKILL.md prints this verbatim.
 *
 * @param {string} chapter
 * @param {Array<{num:string,title:string,words:number}>} units
 * @param {number} estimatedMinutes
 * @param {string|null} backupPath
 * @returns {string}
 */
function renderRoadmap(chapter, units, estimatedMinutes, backupPath) {
  const lines = [
    `# Ingest complete — ${chapter}`,
    '',
    `${units.length} unit${units.length === 1 ? '' : 's'} created · ~${estimatedMinutes} min estimated study time`,
    '',
    '## Units',
  ];
  for (const u of units) {
    lines.push(`- ${u.num}. ${u.title} (~${u.words} words)`);
  }
  if (backupPath) {
    lines.push('');
    lines.push(
      `_Previous chapter content was backed up to ${path.basename(backupPath)}/_`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
