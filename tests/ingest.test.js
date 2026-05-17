/**
 * tests/ingest.test.js
 *
 * Task 5 — Ingest Spoke (lib/ingest.js) tests.
 *
 * The Ingest spoke is split (controller-set architecture) into:
 *   - lib/ingest.js          — deterministic, parameterized transactional
 *                              pipeline. Interactive decisions (classification,
 *                              overwrite confirmation, goal) are ARGUMENTS so
 *                              these tests can drive them with zero prompting.
 *   - skills/ingest/SKILL.md — the conversational wrapper (not executed here).
 *
 * Everything runs on the real filesystem in a unique temp Brain dir under
 * os.tmpdir(); the real ./Brain/ is never touched. No lib module is mocked —
 * real brain.js / file-converter.js / registry.js / progress.js / goals.js.
 *
 * Covers every plan Test bullet:
 *   - Ingest a test PDF → unit files created
 *   - Ingest a test PPTX → unit files created
 *   - progress.md created with correct unit count (all pending)
 *   - registry.md updated
 *   - source files copied
 *   - reject .docx with error (unsupported-type)
 *   - reject encrypted PDF with specific message
 *   - duplicate chapter path → warning + overwrite flow
 *   - ingest with goal → goals.md created
 *   - ingest without goal → no goals.md, unguided works
 *   - image-only PPTX → rejected by extraction quality gate
 *   - interrupted ingest → .importing/ left behind, Hub (scanBrain) ignores it
 *   - overwrite existing chapter → backup created before promotion
 *   - unit-index.md created with correct metadata
 *   - Multi-file atomic failure (AC-30): file 1 ok + file 2 fails → nothing
 *     promoted, no registry, no progress.md, .importing/ left for cleanup
 *   - Retry after failure: user retries without the failed file → succeeds
 *   - lock-contention: fresh lock present → ingest refuses, writes nothing
 *   - .importing/ pre-clean: stale leftover .importing/ is wiped & ingest proceeds
 *   - lock released on every path (success, abort, needs-overwrite)
 *
 * Maps to AC-01..04, AC-20..22, AC-26..28, AC-30.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ingest } from '../lib/ingest.js';
import {
  resolvePath,
  scanBrain,
  readMarkdown,
  acquireLock,
  releaseLock,
  isLocked,
  LOCK_FILENAME,
} from '../lib/brain.js';
import { parseProgress } from '../lib/progress.js';
import { parseRegistry } from '../lib/registry.js';
import { parseGoals } from '../lib/goals.js';
import { parseUnitIndex } from '../lib/unit-index.js';
import { convertPdf, decompose } from '../lib/file-converter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');
const SAMPLE_PDF = path.join(FIXTURES, 'sample.pdf');
const SAMPLE_PPTX = path.join(FIXTURES, 'sample.pptx');

const SUBJECT = 'Marketing';
const COURSE = 'Principles-of-Marketing-Dr-Ahmed';
const CHAPTER = 'ch01-introduction';

let tmpRoot;
let brainPath;
let workDir; // where synthetic input fixtures are generated (outside Brain)

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'ingest-test-'));
  brainPath = path.join(tmpRoot, 'Brain');
  workDir = path.join(tmpRoot, 'inbox');
  await fsp.mkdir(workDir, { recursive: true });
});

afterEach(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

// ─── Helpers ──────────────────────────────────────────────────────────────

/** Standard classification object for the canonical chapter. */
function classify(chapter = CHAPTER) {
  return { subject: SUBJECT, course: COURSE, chapter };
}

/** Absolute path to the chapter dir inside the temp Brain. */
function chapterDir(chapter = CHAPTER) {
  return resolvePath(brainPath, SUBJECT, COURSE, chapter);
}

/** Copy a fixture into the inbox under a chosen name; return abs path. */
async function stageFixture(srcAbs, destName) {
  const dest = path.join(workDir, destName);
  await fsp.copyFile(srcAbs, dest);
  return dest;
}

/** Write a synthetic text file into the inbox; return abs path. */
async function writeInbox(name, content) {
  const p = path.join(workDir, name);
  await fsp.writeFile(p, content);
  return p;
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

async function listDir(p) {
  try {
    return (await fsp.readdir(p)).sort();
  } catch {
    return [];
  }
}

/**
 * Generate a tiny corrupt "PDF" — a file with a .pdf extension whose bytes are
 * NOT a valid PDF. validatePdf → pdf-parse fails → code 'scanned-pdf'
 * (validatePdf maps any pdf-parse parse failure to scanned-pdf, per its
 * documented contract). Either way it is a hard per-file failure that must
 * abort the whole import.
 */
async function writeCorruptPdf(name) {
  return writeInbox(name, 'this is definitely not a real pdf body %%%% \x00\x01');
}

// ─── AC-01 / AC-03 / AC-04 / AC-27: ingest a PDF ────────────────────────────

describe('ingest PDF (AC-01, AC-03, AC-04, AC-27)', () => {
  it('produces unit files, progress.md, unit-index.md, registry.md, source copy', async () => {
    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');

    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      overwriteConfirmed: false,
      goal: null,
    });

    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.chapter).toBe(CHAPTER);
    // sample.pdf decomposes into 4 units
    expect(res.unitCount).toBe(4);
    expect(res.units).toHaveLength(4);

    const cdir = chapterDir();

    // Unit files promoted to units/ with zero-padded NN-slug.md names
    const unitFiles = await listDir(path.join(cdir, 'units'));
    expect(unitFiles).toHaveLength(4);
    expect(unitFiles.every((f) => /^\d{2}-[a-z0-9-]+\.md$/.test(f))).toBe(true);
    expect(unitFiles[0]).toMatch(/^01-/);

    // Unit file content is Spec §3.5 format
    const u1 = await readMarkdown(path.join(cdir, 'units', unitFiles[0]));
    expect(u1).toMatch(/^# Unit 01 — /);
    expect(u1).toContain('## Source');
    expect(u1).toContain('## Content');

    // progress.md created, all pending, correct count
    const prog = await readMarkdown(path.join(cdir, 'progress.md'));
    expect(prog).not.toBeNull();
    const { data: pData, errors: pErr } = parseProgress(prog);
    expect(pErr).toEqual([]);
    expect(pData.chapter).toBe(CHAPTER);
    expect(pData.units).toHaveLength(4);
    expect(pData.units.every((u) => u.status === 'pending')).toBe(true);

    // unit-index.md created with correct metadata for all units
    const uidx = await readMarkdown(path.join(cdir, 'unit-index.md'));
    expect(uidx).not.toBeNull();
    const { data: uData, errors: uErr } = parseUnitIndex(uidx);
    expect(uErr).toEqual([]);
    expect(uData.chapter).toBe(CHAPTER);
    expect(uData.units).toHaveLength(4);
    expect(uData.units[0].num).toBe('01');
    expect(uData.units[0].slug).toBe(unitFiles[0].replace(/\.md$/, ''));
    expect(uData.units[0].words).toBeGreaterThan(0);
    expect(uData.units[0].source).toContain('sample.pdf');

    // registry.md created/updated with the new chapter entry
    const reg = await readMarkdown(path.join(brainPath, 'registry.md'));
    expect(reg).not.toBeNull();
    const { data: rData, errors: rErr } = parseRegistry(reg);
    expect(rErr).toEqual([]);
    const entry = rData.entries.find(
      (e) => e.subject === SUBJECT && e.course === COURSE,
    );
    expect(entry).toBeTruthy();
    expect(entry.chapters).toContain(CHAPTER);

    // source files copied verbatim into source/
    const srcFiles = await listDir(path.join(cdir, 'source'));
    expect(srcFiles).toEqual(['sample.pdf']);
    const origBytes = await fsp.readFile(SAMPLE_PDF);
    const copiedBytes = await fsp.readFile(
      path.join(cdir, 'source', 'sample.pdf'),
    );
    expect(copiedBytes.equals(origBytes)).toBe(true);

    // No staging dir remains after a successful promote
    expect(await exists(path.join(cdir, '.importing'))).toBe(false);

    // Roadmap data present
    expect(typeof res.roadmap).toBe('string');
    expect(res.roadmap).toContain(CHAPTER);
    expect(res.estimatedMinutes).toBeGreaterThan(0);

    // Lock released
    expect(await isLocked(brainPath)).toBe(false);
  });

  it('no goals.md is written when no goal is supplied (unguided)', async () => {
    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: null,
    });
    expect(res.ok).toBe(true);
    expect(res.goalCreated).toBe(false);
    const goalsPath = resolvePath(brainPath, SUBJECT, COURSE, 'goals.md');
    expect(await exists(goalsPath)).toBe(false);
  });
});

// ─── AC-02: ingest a PPTX ───────────────────────────────────────────────────

describe('ingest PPTX (AC-02)', () => {
  it('produces unit files for a PPTX deck and copies the source', async () => {
    const pptx = await stageFixture(SAMPLE_PPTX, 'sample.pptx');
    const res = await ingest({
      basePath: brainPath,
      files: [pptx],
      classification: classify('ch02-deck'),
      goal: null,
    });

    expect(res.ok).toBe(true);
    // sample.pptx → 5 slide units
    expect(res.unitCount).toBe(5);

    const cdir = chapterDir('ch02-deck');
    const unitFiles = await listDir(path.join(cdir, 'units'));
    expect(unitFiles).toHaveLength(5);

    const srcFiles = await listDir(path.join(cdir, 'source'));
    expect(srcFiles).toEqual(['sample.pptx']);
    const origBytes = await fsp.readFile(SAMPLE_PPTX);
    const copied = await fsp.readFile(path.join(cdir, 'source', 'sample.pptx'));
    expect(copied.equals(origBytes)).toBe(true);

    const { data: pData } = parseProgress(
      await readMarkdown(path.join(cdir, 'progress.md')),
    );
    expect(pData.units).toHaveLength(5);
  });
});

// ─── AC-20: reject unsupported file type ────────────────────────────────────

describe('unsupported file type (AC-20)', () => {
  it('rejects a .docx with a structured unsupported-type failure and writes nothing', async () => {
    const docx = await writeInbox('notes.docx', 'irrelevant body');
    const res = await ingest({
      basePath: brainPath,
      files: [docx],
      classification: classify(),
      goal: null,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.code).toBe('unsupported-type');
    expect(res.file).toContain('notes.docx');

    // Nothing promoted, no registry, no chapter content
    expect(await exists(path.join(brainPath, 'registry.md'))).toBe(false);
    expect(await exists(path.join(chapterDir(), 'units'))).toBe(false);
    expect(await exists(path.join(chapterDir(), 'progress.md'))).toBe(false);
    expect(await isLocked(brainPath)).toBe(false);
  });

  it('rejects a .txt the same way', async () => {
    const txt = await writeInbox('notes.txt', 'hello');
    const res = await ingest({
      basePath: brainPath,
      files: [txt],
      classification: classify(),
      goal: null,
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('unsupported-type');
  });
});

// ─── AC-21: reject encrypted PDF with specific message ──────────────────────

describe('encrypted PDF (AC-21)', () => {
  it('rejects with the exact spec message and writes nothing', async () => {
    // A minimal byte blob containing the /Encrypt marker validatePdf checks
    // for in the raw bytes (it scans latin1 bytes for /\/Encrypt\b/).
    const enc = await writeInbox(
      'secret.pdf',
      '%PDF-1.4\n1 0 obj<< /Encrypt 2 0 R >>endobj\n%%EOF',
    );
    const res = await ingest({
      basePath: brainPath,
      files: [enc],
      classification: classify(),
      goal: null,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.code).toBe('encrypted-pdf');
    expect(res.reason).toBe('Please decrypt this PDF before ingesting');
    expect(res.file).toContain('secret.pdf');
    expect(await exists(path.join(brainPath, 'registry.md'))).toBe(false);
    expect(await isLocked(brainPath)).toBe(false);
  });
});

// ─── AC-28: image-only / scanned source rejected by quality gate ────────────

describe('quality gate — image-only / sparse source (AC-28)', () => {
  it('rejects a near-empty text PPTX (≤100 words) with quality-gate-fail', async () => {
    // pptxgenjs deck with almost no text → validateExtraction fails (>100 words
    // required). This simulates an image-only deck (no extractable text).
    const { default: PptxGenJS } = await import('pptxgenjs');
    const prs = new PptxGenJS();
    const slide = prs.addSlide();
    slide.addText('Title Only', { x: 1, y: 1, w: 8, h: 1 });
    const outPath = path.join(workDir, 'imageonly.pptx');
    await prs.writeFile({ fileName: outPath });

    const res = await ingest({
      basePath: brainPath,
      files: [outPath],
      classification: classify(),
      goal: null,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.code).toBe('quality-gate-fail');
    expect(res.file).toContain('imageonly.pptx');
    expect(await exists(path.join(brainPath, 'registry.md'))).toBe(false);
    expect(await exists(path.join(chapterDir(), 'units'))).toBe(false);
    expect(await isLocked(brainPath)).toBe(false);
  });
});

// ─── AC-22: duplicate chapter path → warn + overwrite flow ──────────────────

describe('duplicate chapter path (AC-22)', () => {
  it('first ingest succeeds; second WITHOUT overwriteConfirmed returns needs-overwrite-confirmation and touches nothing', async () => {
    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const first = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: null,
    });
    expect(first.ok).toBe(true);

    const cdir = chapterDir();
    const beforeUnits = await listDir(path.join(cdir, 'units'));
    const beforeProg = await readMarkdown(path.join(cdir, 'progress.md'));
    const beforeReg = await readMarkdown(path.join(brainPath, 'registry.md'));

    const pdf2 = await stageFixture(SAMPLE_PPTX, 'sample.pptx');
    const second = await ingest({
      basePath: brainPath,
      files: [pdf2],
      classification: classify(), // same chapter path
      overwriteConfirmed: false,
      goal: null,
    });

    expect(second.ok).toBe(false);
    expect(second.status).toBe('needs-overwrite-confirmation');
    expect(second.chapter).toBe(CHAPTER);
    expect(typeof second.reason).toBe('string');

    // Absolutely nothing changed
    expect(await listDir(path.join(cdir, 'units'))).toEqual(beforeUnits);
    expect(await readMarkdown(path.join(cdir, 'progress.md'))).toBe(beforeProg);
    expect(await readMarkdown(path.join(brainPath, 'registry.md'))).toBe(
      beforeReg,
    );
    // No new source file from the rejected attempt
    expect(await listDir(path.join(cdir, 'source'))).toEqual(['sample.pdf']);
    // Lock released even on the needs-overwrite path
    expect(await isLocked(brainPath)).toBe(false);
  });
});

// ─── overwrite existing chapter → backup created BEFORE promotion ───────────

describe('overwrite with backup', () => {
  it('overwriteConfirmed: backs up the existing chapter to .backup-{date}/ before promoting the new content', async () => {
    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const first = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: null,
    });
    expect(first.ok).toBe(true);
    const cdir = chapterDir();
    const oldUnitCount = (await listDir(path.join(cdir, 'units'))).length;
    expect(oldUnitCount).toBe(4); // from the PDF

    // Re-ingest the SAME chapter from the PPTX (5 units) with overwrite.
    const pptx = await stageFixture(SAMPLE_PPTX, 'sample.pptx');
    const fixedNow = new Date('2026-05-17T13:45:09Z');
    const second = await ingest({
      basePath: brainPath,
      files: [pptx],
      classification: classify(),
      overwriteConfirmed: true,
      goal: null,
      now: fixedNow,
    });

    expect(second.ok).toBe(true);
    expect(second.status).toBe('success');
    expect(second.unitCount).toBe(5); // PPTX content now live
    expect(typeof second.backupPath).toBe('string');

    // The backup dir is a sibling of the chapter dir, named .backup-{date}
    const backupName = path.basename(second.backupPath);
    expect(backupName).toMatch(/^\.backup-\d{8}-\d{6}$/);
    const backupDir = path.join(cdir, backupName);
    expect(await exists(backupDir)).toBe(true);

    // Backup holds the OLD (4-unit PDF) artifacts
    const backedUpUnits = await listDir(path.join(backupDir, 'units'));
    expect(backedUpUnits).toHaveLength(4);
    const backedUpSource = await listDir(path.join(backupDir, 'source'));
    expect(backedUpSource).toEqual(['sample.pdf']);

    // Live chapter now holds the NEW (5-unit PPTX) artifacts
    const liveUnits = await listDir(path.join(cdir, 'units'));
    expect(liveUnits).toHaveLength(5);
    const liveSource = await listDir(path.join(cdir, 'source'));
    expect(liveSource).toEqual(['sample.pptx']);

    const { data: pData } = parseProgress(
      await readMarkdown(path.join(cdir, 'progress.md')),
    );
    expect(pData.units).toHaveLength(5);

    // scanBrain ignores .backup-* so Hub still sees exactly one chapter
    const idx = await scanBrain(brainPath);
    const course = idx.subjects
      .find((s) => s.name === SUBJECT)
      .courses.find((c) => c.name === COURSE);
    expect(course.chapters).toEqual([CHAPTER]);

    // Staging gone, lock released
    expect(await exists(path.join(cdir, '.importing'))).toBe(false);
    expect(await isLocked(brainPath)).toBe(false);
  });
});

// ─── AC-26: interrupted ingest → .importing/ left, Hub ignores it ───────────

describe('interrupted ingest (AC-26)', () => {
  it('a hard per-file failure leaves .importing/ for cleanup and scanBrain ignores it', async () => {
    // file 1 ok, file 2 corrupt → abort. .importing/ must remain on disk.
    const good = await stageFixture(SAMPLE_PDF, 'good.pdf');
    const bad = await writeCorruptPdf('broken.pdf');

    const res = await ingest({
      basePath: brainPath,
      files: [good, bad],
      classification: classify(),
      goal: null,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');

    const cdir = chapterDir();
    // .importing/ left behind for cleanup
    expect(await exists(path.join(cdir, '.importing'))).toBe(true);
    expect(typeof res.importingDir).toBe('string');
    expect(await exists(res.importingDir)).toBe(true);

    // The chapter dir contains NOTHING but the staging dir — no promoted
    // artifacts leaked out of the aborted transaction.
    expect(await listDir(cdir)).toEqual(['.importing']);

    // scanBrain never surfaces `.importing` itself as a name; and because
    // registry.md (the Hub visibility switch) was never written, Hub does not
    // see this chapter even though the bare chapter dir exists on disk.
    const idx = await scanBrain(brainPath);
    const subj = idx.subjects.find((s) => s.name === SUBJECT);
    if (subj) {
      for (const c of subj.courses) {
        expect(c.chapters).not.toContain('.importing');
      }
    }
    // No promoted artifacts, no registry (the real visibility switch)
    expect(await exists(path.join(cdir, 'units'))).toBe(false);
    expect(await exists(path.join(cdir, 'progress.md'))).toBe(false);
    expect(await exists(path.join(brainPath, 'registry.md'))).toBe(false);
    expect(await isLocked(brainPath)).toBe(false);
  });
});

// ─── .importing/ pre-clean (Spec §5.3) ──────────────────────────────────────

describe('.importing/ pre-clean', () => {
  it('a stale leftover .importing/ from a prior interrupted run is wiped and ingest proceeds cleanly', async () => {
    const cdir = chapterDir();
    // Simulate a prior interrupted run: a junk .importing/ with garbage.
    const stale = path.join(cdir, '.importing');
    await fsp.mkdir(path.join(stale, 'units'), { recursive: true });
    await fsp.writeFile(
      path.join(stale, 'units', '99-garbage.md'),
      'leftover from a crashed ingest',
    );
    await fsp.writeFile(path.join(stale, 'progress.md'), 'stale');

    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: null,
    });

    expect(res.ok).toBe(true);
    expect(res.unitCount).toBe(4);

    // The stale 99-garbage.md must NOT survive into the promoted units/
    const unitFiles = await listDir(path.join(cdir, 'units'));
    expect(unitFiles).toHaveLength(4);
    expect(unitFiles).not.toContain('99-garbage.md');
    // Staging removed after success
    expect(await exists(stale)).toBe(false);
  });
});

// ─── ingest with a goal → goals.md created ──────────────────────────────────

describe('ingest with goal', () => {
  it('creates goals.md at course level when a goal is supplied', async () => {
    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: {
        name: 'Midterm Exam',
        date: '2026-06-01',
        status: 'active',
        notes: 'Covers chapter 1',
      },
    });

    expect(res.ok).toBe(true);
    expect(res.goalCreated).toBe(true);

    const goalsPath = resolvePath(brainPath, SUBJECT, COURSE, 'goals.md');
    const goalsMd = await readMarkdown(goalsPath);
    expect(goalsMd).not.toBeNull();
    const { data: gData, errors: gErr } = parseGoals(goalsMd);
    expect(gErr).toEqual([]);
    expect(gData.course).toBe(COURSE);
    const g = gData.goals.find((x) => x.name === 'Midterm Exam');
    expect(g).toBeTruthy();
    expect(g.date).toBe('2026-06-01');
    expect(g.status).toBe('active');
    // The new chapter is linked into the goal
    expect(g.chapters).toContain(CHAPTER);
  });

  it('appends to an existing goals.md rather than clobbering it', async () => {
    // Pre-seed a goals.md with an existing goal.
    const goalsPath = resolvePath(brainPath, SUBJECT, COURSE, 'goals.md');
    await fsp.mkdir(path.dirname(goalsPath), { recursive: true });
    await fsp.writeFile(
      goalsPath,
      [
        `# Goals — ${COURSE}`,
        '',
        '## Final Exam',
        '- **Date:** 2026-07-15',
        '- **Chapters:** ch00-old',
        '- **Status:** active',
        '',
      ].join('\n'),
    );

    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: { name: 'Quiz 1', date: '2026-05-30', status: 'active' },
    });
    expect(res.ok).toBe(true);

    const { data: gData, errors: gErr } = parseGoals(
      await readMarkdown(goalsPath),
    );
    expect(gErr).toEqual([]);
    const names = gData.goals.map((g) => g.name).sort();
    expect(names).toEqual(['Final Exam', 'Quiz 1']);
  });
});

// ─── Hard limits ────────────────────────────────────────────────────────────

describe('hard limits', () => {
  it('rejects > 10 files in a single ingest with a too-many-files failure (whole call)', async () => {
    const files = [];
    for (let i = 0; i < 11; i++) {
      files.push(await stageFixture(SAMPLE_PDF, `dup-${i}.pdf`));
    }
    const res = await ingest({
      basePath: brainPath,
      files,
      classification: classify(),
      goal: null,
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.code).toBe('too-many-files');
    // Nothing written, lock not held
    expect(await exists(path.join(brainPath, 'registry.md'))).toBe(false);
    expect(await isLocked(brainPath)).toBe(false);
  });

  it('rejects an empty file list', async () => {
    const res = await ingest({
      basePath: brainPath,
      files: [],
      classification: classify(),
      goal: null,
    });
    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.code).toBe('no-files');
  });
});

// ─── AC-30: multi-file ATOMIC failure (the single most important invariant) ─

describe('AC-30 — multi-file atomic failure', () => {
  it('file 1 succeeds and file 2 fails → NOTHING promoted: no units, no progress.md, no registry, no goals.md; .importing/ left for cleanup; lock released', async () => {
    const good = await stageFixture(SAMPLE_PDF, 'chapter-good.pdf');
    const bad = await writeInbox('chapter-bad.docx', 'unsupported on purpose');

    const res = await ingest({
      basePath: brainPath,
      files: [good, bad],
      classification: classify(),
      overwriteConfirmed: false,
      goal: { name: 'Exam', date: '2026-06-01', status: 'active' },
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    // The failure names the offending file + reason
    expect(res.file).toContain('chapter-bad.docx');
    expect(res.code).toBe('unsupported-type');
    expect(typeof res.reason).toBe('string');

    const cdir = chapterDir();
    // ABSOLUTELY nothing promoted — never a partial chapter
    expect(await exists(path.join(cdir, 'units'))).toBe(false);
    expect(await exists(path.join(cdir, 'progress.md'))).toBe(false);
    expect(await exists(path.join(cdir, 'unit-index.md'))).toBe(false);
    expect(await exists(path.join(cdir, 'source'))).toBe(false);
    expect(await exists(path.join(brainPath, 'registry.md'))).toBe(false);
    expect(
      await exists(resolvePath(brainPath, SUBJECT, COURSE, 'goals.md')),
    ).toBe(false);

    // .importing/ left on disk for cleanup, and it is the ONLY child of the
    // chapter dir — the aborted transaction promoted nothing.
    expect(await exists(path.join(cdir, '.importing'))).toBe(true);
    expect(await listDir(cdir)).toEqual(['.importing']);

    // scanBrain never surfaces `.importing` as a name; and registry.md (the
    // Hub visibility switch) was never written, so Hub cannot see this chapter.
    const idx = await scanBrain(brainPath);
    const subj = idx.subjects.find((s) => s.name === SUBJECT);
    if (subj) {
      for (const c of subj.courses) {
        expect(c.chapters).not.toContain('.importing');
      }
    }

    // Lock released in finally even on abort
    expect(await isLocked(brainPath)).toBe(false);
  });

  it('atomic abort holds even when file 1 is fully convertible and file 2 fails LATE (conversion-failed)', async () => {
    const good = await stageFixture(SAMPLE_PPTX, 'good.pptx');
    const bad = await writeCorruptPdf('corrupt.pdf');

    const res = await ingest({
      basePath: brainPath,
      files: [good, bad],
      classification: classify(),
      goal: null,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.file).toContain('corrupt.pdf');

    const cdir = chapterDir();
    expect(await exists(path.join(cdir, 'units'))).toBe(false);
    expect(await exists(path.join(brainPath, 'registry.md'))).toBe(false);
    expect(await exists(path.join(cdir, '.importing'))).toBe(true);
    expect(await isLocked(brainPath)).toBe(false);
  });
});

// ─── Retry after failure: drop the failed file, retry → succeeds ────────────

describe('retry after failure (without the failed file)', () => {
  it('after a multi-file abort, retrying with only the good file succeeds and cleans the leftover .importing/', async () => {
    const good = await stageFixture(SAMPLE_PDF, 'good.pdf');
    const bad = await writeInbox('bad.docx', 'nope');

    const failed = await ingest({
      basePath: brainPath,
      files: [good, bad],
      classification: classify(),
      goal: null,
    });
    expect(failed.ok).toBe(false);
    const cdir = chapterDir();
    expect(await exists(path.join(cdir, '.importing'))).toBe(true);

    // User confirms retry WITHOUT the failed file.
    const retry = await ingest({
      basePath: brainPath,
      files: [good],
      classification: classify(),
      goal: null,
    });

    expect(retry.ok).toBe(true);
    expect(retry.status).toBe('success');
    expect(retry.unitCount).toBe(4);

    // The pre-existing .importing/ from the failed run was pre-cleaned, then
    // a fresh staging was created and promoted then removed.
    expect(await exists(path.join(cdir, '.importing'))).toBe(false);
    const unitFiles = await listDir(path.join(cdir, 'units'));
    expect(unitFiles).toHaveLength(4);

    const { data: pData, errors } = parseProgress(
      await readMarkdown(path.join(cdir, 'progress.md')),
    );
    expect(errors).toEqual([]);
    expect(pData.units).toHaveLength(4);

    const reg = await readMarkdown(path.join(brainPath, 'registry.md'));
    const { data: rData } = parseRegistry(reg);
    expect(
      rData.entries.some(
        (e) => e.subject === SUBJECT && e.chapters.includes(CHAPTER),
      ),
    ).toBe(true);
  });
});

// ─── Lock contention ────────────────────────────────────────────────────────

describe('lock contention', () => {
  it('refuses and writes nothing when a fresh foreign lock is already held', async () => {
    // A different "session" holds a fresh lock on the Brain.
    const held = await acquireLock(brainPath, 'learn', 'ch99-other');
    expect(held.success).toBe(true);

    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: null,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.code).toBe('lock-unavailable');
    // The §5.3 lock reason is surfaced
    expect(res.reason).toMatch(/active|contention/i);

    // It must NOT have written anything, NOR released someone else's lock.
    expect(await exists(path.join(chapterDir(), '.importing'))).toBe(false);
    expect(await exists(path.join(brainPath, 'registry.md'))).toBe(false);
    expect(await exists(path.join(brainPath, LOCK_FILENAME))).toBe(true);

    // The original owner can still release its own lock.
    expect(await releaseLock(brainPath, held.ownerId)).toBe(true);
  });
});

// ─── Promotion ordering: registry.md is the LAST visible write ──────────────

describe('promotion ordering', () => {
  it('registry.md is written strictly AFTER unit files + progress.md exist', async () => {
    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: null,
    });
    expect(res.ok).toBe(true);

    const cdir = chapterDir();
    const regPath = path.join(brainPath, 'registry.md');
    const progPath = path.join(cdir, 'progress.md');
    const uidxPath = path.join(cdir, 'unit-index.md');

    // All present at the end
    expect(await exists(regPath)).toBe(true);
    expect(await exists(progPath)).toBe(true);
    expect(await exists(uidxPath)).toBe(true);

    // registry.md was modified at or after progress.md / unit-index.md
    // (it is the final visible step in the promotion sequence).
    const regStat = await fsp.stat(regPath);
    const progStat = await fsp.stat(progPath);
    const uidxStat = await fsp.stat(uidxPath);
    expect(regStat.mtimeMs).toBeGreaterThanOrEqual(progStat.mtimeMs);
    expect(regStat.mtimeMs).toBeGreaterThanOrEqual(uidxStat.mtimeMs);
  });
});

// ─── registry aggregation: a 2nd chapter in the same course ─────────────────

describe('registry aggregation (Task 6 contract)', () => {
  it('ingesting a 2nd chapter into the same course adds it to the SAME registry entry (no duplicate block)', async () => {
    const pdf1 = await stageFixture(SAMPLE_PDF, 'ch1.pdf');
    const r1 = await ingest({
      basePath: brainPath,
      files: [pdf1],
      classification: classify('ch01-introduction'),
      goal: null,
    });
    expect(r1.ok).toBe(true);

    const pptx2 = await stageFixture(SAMPLE_PPTX, 'ch2.pptx');
    const r2 = await ingest({
      basePath: brainPath,
      files: [pptx2],
      classification: classify('ch02-deck'),
      goal: null,
    });
    expect(r2.ok).toBe(true);

    const reg = await readMarkdown(path.join(brainPath, 'registry.md'));
    const { data, errors } = parseRegistry(reg);
    expect(errors).toEqual([]);
    // Exactly ONE Subject/Course entry, with BOTH chapters listed.
    const matching = data.entries.filter(
      (e) => e.subject === SUBJECT && e.course === COURSE,
    );
    expect(matching).toHaveLength(1);
    expect(matching[0].chapters.sort()).toEqual([
      'ch01-introduction',
      'ch02-deck',
    ]);

    // Both chapters are real on disk.
    expect(
      await exists(path.join(chapterDir('ch01-introduction'), 'progress.md')),
    ).toBe(true);
    expect(
      await exists(path.join(chapterDir('ch02-deck'), 'progress.md')),
    ).toBe(true);
  });
});

// ─── multi-file happy path: global slug uniqueness across files ─────────────

describe('multi-file ingest (decomposition strategy)', () => {
  it('combines a PDF + PPTX into one chapter with globally-unique zero-padded slugs and correct per-file source attribution', async () => {
    const pdf = await stageFixture(SAMPLE_PDF, 'lecture.pdf');
    const pptx = await stageFixture(SAMPLE_PPTX, 'slides.pptx');

    const res = await ingest({
      basePath: brainPath,
      files: [pdf, pptx],
      classification: classify('ch03-combined'),
      goal: null,
    });

    expect(res.ok).toBe(true);
    // 4 (pdf) + 5 (pptx) = 9 units, single chapter.
    expect(res.unitCount).toBe(9);

    const cdir = chapterDir('ch03-combined');
    const unitFiles = await listDir(path.join(cdir, 'units'));
    expect(unitFiles).toHaveLength(9);

    // Slugs are globally unique and zero-padded 01..09 (no per-file 01- clash).
    const slugs = unitFiles.map((f) => f.replace(/\.md$/, ''));
    expect(new Set(slugs).size).toBe(9);
    const nums = slugs.map((s) => s.slice(0, 2)).sort();
    expect(nums).toEqual([
      '01',
      '02',
      '03',
      '04',
      '05',
      '06',
      '07',
      '08',
      '09',
    ]);

    // unit-index Source column attributes units to the correct origin file:
    // first 4 → lecture.pdf, next 5 → slides.pptx.
    const { data: uData, errors } = parseUnitIndex(
      await readMarkdown(path.join(cdir, 'unit-index.md')),
    );
    expect(errors).toEqual([]);
    expect(uData.units).toHaveLength(9);
    for (let i = 0; i < 4; i++) {
      expect(uData.units[i].source).toContain('lecture.pdf');
      expect(uData.units[i].source).toContain(`unit-0${i + 1}`);
    }
    for (let i = 4; i < 9; i++) {
      expect(uData.units[i].source).toContain('slides.pptx');
    }

    // Both source files copied verbatim.
    expect(await listDir(path.join(cdir, 'source')).then((a) => a.sort())).toEqual(
      ['lecture.pdf', 'slides.pptx'],
    );

    // progress.md lists all 9, all pending.
    const { data: pData } = parseProgress(
      await readMarkdown(path.join(cdir, 'progress.md')),
    );
    expect(pData.units).toHaveLength(9);
    expect(pData.units.every((u) => u.status === 'pending')).toBe(true);
  });
});

// ─── I1 — corrupt registry must abort, never silently drop entries ──────────

describe('I1 — corrupt registry.md aborts atomically (no data loss)', () => {
  it('ingesting a new chapter into an existing course whose registry.md has an unparseable block → {ok:false,code:io-error}; registry UNCHANGED on disk; nothing promoted; lock released', async () => {
    // Pre-seed registry.md: one VALID Subject/Course entry (the course we are
    // about to add a chapter to) + one deliberately MALFORMED block that
    // parseRegistry will salvage-and-error on (missing required fields + a
    // broken H2 with no " / " separator). Rebuilding from parsed `data` would
    // drop the malformed block — the I1 guard must abort instead.
    const registryPath = path.join(brainPath, 'registry.md');
    const corruptRegistry = [
      '# Study Registry',
      '',
      `## ${SUBJECT} / ${COURSE}`,
      '- **Chapters:** ch00-existing',
      '- **Added:** 2026-05-01',
      '- **Last session:** 2026-05-10',
      '',
      '## ThisBlockHasNoSlashSeparator',
      '- **Chapters:**',
      '- **Added:**',
      '',
    ].join('\n');
    await fsp.mkdir(brainPath, { recursive: true });
    await fsp.writeFile(registryPath, corruptRegistry);
    const registryBefore = await fsp.readFile(registryPath, 'utf8');

    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify('ch01-introduction'), // NEW chapter, EXISTING course
      goal: null,
    });

    expect(res.ok).toBe(false);
    expect(res.status).toBe('failed');
    expect(res.code).toBe('io-error');
    expect(res.reason).toMatch(/registry\.md is corrupt/i);

    // registry.md is byte-for-byte UNCHANGED (no rebuild, no data loss).
    expect(await fsp.readFile(registryPath, 'utf8')).toBe(registryBefore);

    // Nothing promoted; .importing/ left for cleanup; lock released.
    const cdir = chapterDir('ch01-introduction');
    expect(await exists(path.join(cdir, 'units'))).toBe(false);
    expect(await exists(path.join(cdir, 'progress.md'))).toBe(false);
    expect(await exists(path.join(cdir, 'unit-index.md'))).toBe(false);
    expect(await exists(path.join(cdir, '.importing'))).toBe(true);
    expect(typeof res.importingDir).toBe('string');
    expect(await isLocked(brainPath)).toBe(false);
  });

  it('a CLEAN multi-entry registry still aggregates a new chapter into the existing course (I1 guard does not over-trigger)', async () => {
    const registryPath = path.join(brainPath, 'registry.md');
    const cleanRegistry = [
      '# Study Registry',
      '',
      `## ${SUBJECT} / ${COURSE}`,
      '- **Chapters:** ch00-existing',
      '- **Added:** 2026-05-01',
      '- **Last session:** 2026-05-10',
      '',
      '## Finance / Financial-Accounting-Dr-Smith',
      '- **Chapters:** ch01-intro',
      '- **Added:** 2026-05-02',
      '- **Last session:** 2026-05-11',
      '',
    ].join('\n');
    await fsp.mkdir(brainPath, { recursive: true });
    await fsp.writeFile(registryPath, cleanRegistry);

    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify('ch01-introduction'),
      goal: null,
    });

    expect(res.ok).toBe(true);
    const { data, errors } = parseRegistry(
      await readMarkdown(registryPath),
    );
    expect(errors).toEqual([]);
    const mkt = data.entries.find(
      (e) => e.subject === SUBJECT && e.course === COURSE,
    );
    expect(mkt.chapters.sort()).toEqual(['ch00-existing', 'ch01-introduction']);
    // The unrelated Finance entry is preserved untouched.
    const fin = data.entries.find((e) => e.subject === 'Finance');
    expect(fin).toBeTruthy();
    expect(fin.chapters).toEqual(['ch01-intro']);
  });
});

// ─── M2 — lock the decompose() NN- slug-prefix coupling ─────────────────────

describe('M2 — decompose() slug prefix contract (load-bearing coupling)', () => {
  it('every slug decompose() returns matches /^\\d+-/ (the prefix lib/ingest.js strips to build global slugs)', async () => {
    // lib/ingest.js builds globally-unique slugs by stripping decompose()'s
    // per-file "NN-" prefix and re-prefixing the global zero-padded index.
    // If file-converter ever changes that prefix format, global slugs would
    // silently become malformed — this test fails loudly first.
    const { markdown } = await convertPdf(SAMPLE_PDF);
    const units = decompose(markdown, { source: 'sample.pdf' });
    expect(units.length).toBeGreaterThan(0);
    for (const u of units) {
      expect(u.slug).toMatch(/^\d+-/);
    }

    // Also assert it on a synthetic multi-section markdown (covers titled +
    // empty-title fallback sections).
    const md = [
      '## First Section',
      'Body one with enough words to be a real unit, not an empty stub.',
      '',
      '## Second Section',
      'Body two with enough words to be a real unit, not an empty stub.',
      '',
      '## !!!',
      'Body three with enough words to be a real unit, not an empty stub.',
      '',
    ].join('\n');
    const units2 = decompose(md, { source: 'synthetic.pdf' });
    expect(units2.length).toBe(3);
    for (const u of units2) {
      expect(u.slug).toMatch(/^\d+-/);
    }
  });
});

// ─── M5 — goals.md write fails AFTER a successful promotion (soft-fail) ──────

describe('M5 — goal soft-fail after successful promotion', () => {
  it('if goals.md cannot be written, the chapter is still fully promoted + registered and result is {ok:true, goalCreated:false}', async () => {
    // Make goals.md UNwritable by pre-creating a DIRECTORY at the goals.md
    // path. writeMarkdownAtomic will fail to write the file there; the ingest
    // must treat this as a soft failure (chapter already live + registered).
    const goalsPath = resolvePath(brainPath, SUBJECT, COURSE, 'goals.md');
    await fsp.mkdir(goalsPath, { recursive: true }); // a dir where the file goes

    const pdf = await stageFixture(SAMPLE_PDF, 'sample.pdf');
    const res = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: classify(),
      goal: { name: 'Midterm Exam', date: '2026-06-01', status: 'active' },
    });

    // Soft-fail: ingest still succeeds; chapter is committed.
    expect(res.ok).toBe(true);
    expect(res.status).toBe('success');
    expect(res.goalCreated).toBe(false);

    const cdir = chapterDir();
    expect(await exists(path.join(cdir, 'units'))).toBe(true);
    const { data: pData, errors } = parseProgress(
      await readMarkdown(path.join(cdir, 'progress.md')),
    );
    expect(errors).toEqual([]);
    expect(pData.units).toHaveLength(4);

    // registry.md WAS updated (chapter is visible to Hub).
    const { data: rData } = parseRegistry(
      await readMarkdown(path.join(brainPath, 'registry.md')),
    );
    expect(
      rData.entries.some(
        (e) => e.subject === SUBJECT && e.chapters.includes(CHAPTER),
      ),
    ).toBe(true);

    // goals.md path is still the (empty) directory we created — no file
    // clobbered it, and staging was cleaned up, lock released.
    expect(await exists(path.join(cdir, '.importing'))).toBe(false);
    expect(await isLocked(brainPath)).toBe(false);
  });
});
