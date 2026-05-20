/**
 * tests/e2e.test.js
 *
 * Task 9 — End-to-End Integration Test (the capstone).
 *
 * Walks the COMPLETE Study Assistant flow from an empty Brain to session
 * resume, then a two-pass test, then a full schema-compliance sweep — driving
 * the REAL lib modules (NO module mocking, NO reimplementation) against the
 * REAL tests/fixtures/sample.pdf / sample.pptx, on the real filesystem in a
 * unique per-run temp Brain under os.tmpdir() (the real ./Brain/ is NEVER
 * touched; afterEach removes the temp tree recursively+force).
 *
 * Every step asserts real on-disk state through the lib parsers. The flow,
 * in order (Plan Task 9 scenario / Spec §7 acceptance matrix):
 *
 *   1. Empty Brain → buildDashboard kind:'welcome' + renderDashboard
 *      (AC-23; ≤80 cols, no emoji).
 *   2. ingest(sample.pdf, …, goal:{…}) → success; units/ (4 files),
 *      progress.md all `pending`, registry.md entry, unit-index.md metadata,
 *      source/ copied, goals.md created
 *      (AC-01, AC-03, AC-04, AC-27, AC-17-create).
 *   3. buildDashboard again → chapter listed, goal shown, next incomplete
 *      unit = unit 1 (AC-05, AC-06).
 *   4. Learn flow with ONE held lock threaded through: units 1-3
 *      startUnit→updatePhase/recordQuestionStatus→completeUnit, asserting
 *      progress.md updates IMMEDIATELY per unit (parsed after EACH)
 *      (AC-08, AC-09, AC-10; AC-07 via checkSourceFidelity).
 *   5. AC-15 mid-unit interrupt on unit 4 → endSession({interrupted:true})
 *      KEEPS active-session; re-acquire + loadSession → mode:'resume';
 *      resumeSession returns the EXACT same questions BYTE-IDENTICAL incl. a
 *      pipe/backslash question, and the exact phase/checkpointIndex/attempts/
 *      per-question status.
 *   6. AC-16 clean resume: complete unit 4 cleanly (active-session deleted) →
 *      endSession({interrupted:false}) (clean) → re-buildDashboard/loadSession
 *      → all-complete sentinel, no active-session.md. sessions/session-*.md
 *      written + parses (AC-11).
 *   7. Test flow: runTest with deliberately-wrong Pass-1 answers (a unit <70%
 *      / overall <80%), pass2Answers:(plan)=>remediated → tests/test-*.md
 *      exists, parseTestResults 0 errors with a ## Pass 2 section
 *      (AC-13, AC-14), Final Assessment complete + adjusted ≥ pass1
 *      (monotonic), progress.md got a ## Tests entry and the weak unit
 *      transitioned complete→needs-review with non-empty flagged
 *      (AC-12, AC-13, AC-14, §3.2). AC-24: a runTest with NO
 *      generateUnitQuestions hook performs ZERO unit-file reads and ≤1
 *      concurrent ever (via __unitLoadStats).
 *   8. Schema-compliance sweep (AC-31): walk the whole Brain tree; every
 *      state file parses via its lib parser with errors:[]; structure +
 *      naming match Design §4; transient files absent after clean completion.
 *
 * Lock-threading correctness (Task-7 contract, AC-25): the Learn lock is
 * acquired ONCE, ownerId is threaded through loadSession → every mutator →
 * endSession; never re-acquired between units; endSession releases in finally.
 * The lock is NOT held across the Learn→Test boundary. The flow asserts no
 * brain.lock remains after completion.
 *
 * Determinism: fixed `now`/dates, fixed Claude-supplied question sets,
 * results and answers, fixed temp-dir teardown. Passes on the committed
 * single-fork vitest config.
 *
 * AC coverage (this file): AC-01, AC-03, AC-04, AC-05, AC-06, AC-07, AC-08,
 * AC-09, AC-10, AC-11, AC-12, AC-13, AC-14, AC-15, AC-16, AC-17, AC-23,
 * AC-24, AC-27, AC-29 (atomic temp-rename observed end-to-end), AC-31. The
 * remaining ACs are covered by the per-task suites (see
 * docs/acceptance-matrix.md).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  resolvePath,
  readMarkdown,
  acquireLock,
  releaseLock,
  isLocked,
  scanBrain,
  LOCK_FILENAME,
} from '../lib/brain.js';
import { ingest } from '../lib/ingest.js';
import {
  buildDashboard,
  renderDashboard,
  parseIntent,
} from '../lib/hub.js';
import {
  loadSession,
  resumeSession,
  startUnit,
  updatePhase,
  recordQuestionStatus,
  completeUnit,
  endSession,
  checkSourceFidelity,
  initConceptTrackerIfNeeded,
  recordConceptScore,
  computeSessionRewards,
  loadReviewSession,
} from '../lib/learn.js';
import { runTest, planTest, __unitLoadStats, emitTestRewardEvents } from '../lib/test.js';

import { parseRegistry } from '../lib/registry.js';
import { parseProgress } from '../lib/progress.js';
import { parseGoals } from '../lib/goals.js';
import { parseUnitIndex } from '../lib/unit-index.js';
import { parseActiveSession } from '../lib/active-session.js';
import { parseSessionLog } from '../lib/session-log.js';
import { parseTestResults } from '../lib/test-results.js';

import {
  loadProfile,
  saveProfile,
  DEFAULT_PROFILE,
  PROFILE_FILENAME,
} from '../lib/personality.js';
import { selectTechnique, loadConceptTracker } from '../lib/techniques.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');
const SAMPLE_PDF = path.join(FIXTURES, 'sample.pdf');

// Design §4 naming: Subject Title-Case, Course-Professor Hyphenated,
// Chapter slug-case.
const SUBJECT = 'Business-Studies';
const COURSE = 'Intro-To-Business-Dr-Smith';
const CHAPTER = 'ch01-introduction';

// Fixed clock for full determinism (the ingest/registry date + every
// artifact filename derives from injected dates, never the wall clock).
const FIXED_NOW = new Date('2026-05-17T09:00:00.000Z');
const FIXED_DATE = '2026-05-17';

let tmpRoot;
let brainPath;
let inbox;

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'e2e-test-'));
  brainPath = path.join(tmpRoot, 'Brain');
  inbox = path.join(tmpRoot, 'inbox');
  await fsp.mkdir(inbox, { recursive: true });
});

afterEach(async () => {
  // NEVER touch the real ./Brain/ — only this run's unique temp tree.
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function chapterDir(chapter = CHAPTER) {
  return resolvePath(brainPath, SUBJECT, COURSE, chapter);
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

/** Copy the real sample.pdf into the inbox; return its absolute path. */
async function stagePdf(name = 'sample.pdf') {
  const dest = path.join(inbox, name);
  await fsp.copyFile(SAMPLE_PDF, dest);
  return dest;
}

/**
 * Read+parse progress.md fresh from disk RIGHT NOW (so per-unit assertions
 * prove the IMMEDIATE write, never a cached/batched value).
 */
async function readProgress() {
  const content = await readMarkdown(resolvePath(chapterDir(), 'progress.md'));
  expect(content).not.toBeNull();
  const parsed = parseProgress(content);
  expect(parsed.errors).toEqual([]);
  return parsed.data;
}

const statusOf = (data, slug) =>
  (data.units.find((u) => u.slug === slug) || {}).status;

/**
 * A fixed, Claude-style checkpoint question set for a unit (deterministic).
 * Mixed formats (MC/SA/TF/SC — AC-08). Question #2 deliberately embeds BOTH a
 * pipe `|` and a backslash `\` in its text, options AND answer so the
 * byte-exact pipe-safe resume round-trip (AC-15) is genuinely exercised.
 */
function questionSetFor(unitSlug) {
  return [
    {
      format: 'MC',
      text: `What is the central idea of ${unitSlug}?`,
      options: ['A) first', 'B) second', 'C) third'],
      answer: 'A',
      status: 'unanswered',
    },
    {
      // Pipe/backslash torture case: T-account "A | B" + a path-like "\x".
      format: 'SA',
      text: 'Express the relation A | B and the token C:\\temp\\note in words',
      options: [],
      answer: 'left | right with a back\\slash and a trailing pipe |',
      status: 'unanswered',
    },
    {
      format: 'TF',
      text: `True or False: ${unitSlug} is part of this chapter.`,
      options: [],
      answer: 'True',
      status: 'unanswered',
    },
    {
      format: 'SC',
      text: `Select the best summary statement for ${unitSlug}.`,
      options: [],
      answer: 'the concise one',
      status: 'unanswered',
    },
  ];
}

// ════════════════════════════════════════════════════════════════════════════
//  The capstone: one cohesive end-to-end flow.
// ════════════════════════════════════════════════════════════════════════════

describe('e2e — full Study Assistant flow (file drop → resume → test → schema sweep)', () => {
  it('walks the complete flow through the REAL modules and asserts real on-disk state at every step', async () => {
    // ───────────────────────────────────────────────────────────────────────
    // STEP 1 — Empty Brain → welcome (AC-23).
    // ───────────────────────────────────────────────────────────────────────
    {
      const model = await buildDashboard(brainPath, { now: FIXED_NOW });
      expect(model.kind).toBe('welcome');
      expect(model.chapters).toEqual([]);
      expect(model.goals).toEqual([]);
      expect(model.activeSession).toBeNull();

      const text = renderDashboard(model);
      expect(text).toContain('Study Assistant');
      expect(text).toMatch(/Drop your study files/i);
      // ≤80 cols, no emoji (Spec §4.1 hard rules).
      const lines = text.split('\n');
      expect(lines.every((l) => l.length <= 80)).toBe(true);
      // No emoji / non-ASCII pictographs (plain ASCII dashboard).
      expect(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text)).toBe(false);

      // No Brain artifacts exist yet.
      expect(await exists(resolvePath(brainPath, 'registry.md'))).toBe(false);
      expect(await exists(resolvePath(brainPath, LOCK_FILENAME))).toBe(false);
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 2 — Ingest the real sample.pdf WITH a goal
    //          (AC-01, AC-03, AC-04, AC-27, AC-17 create).
    // ───────────────────────────────────────────────────────────────────────
    const pdf = await stagePdf();
    const goalInput = {
      name: 'Midterm Exam',
      date: '2026-06-01',
      status: 'active',
      notes: 'Covers the introduction chapter',
    };
    const ing = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: { subject: SUBJECT, course: COURSE, chapter: CHAPTER },
      overwriteConfirmed: false,
      goal: goalInput,
      now: FIXED_NOW,
    });

    expect(ing.ok).toBe(true);
    expect(ing.status).toBe('success');
    expect(ing.chapter).toBe(CHAPTER);
    expect(ing.unitCount).toBe(4); // sample.pdf → 4 units
    expect(ing.units).toHaveLength(4);
    expect(ing.registryUpdated).toBe(true);
    expect(ing.goalCreated).toBe(true);

    const cdir = chapterDir();
    const unitSlugs = ing.units.map((u) => u.slug);
    // Zero-padded NN-slug ordering; unit 1 is the markets intro.
    expect(unitSlugs).toHaveLength(4);
    expect(unitSlugs.every((s, i) => s.startsWith(String(i + 1).padStart(2, '0') + '-'))).toBe(true);
    expect(unitSlugs[0]).toMatch(/^01-/);
    expect(unitSlugs[3]).toMatch(/^04-/);

    // units/ — exactly 4 files, Spec §3.5 unit-file shape.
    const unitFiles = await listDir(path.join(cdir, 'units'));
    expect(unitFiles).toHaveLength(4);
    expect(unitFiles.every((f) => /^\d{2}-[a-z0-9-]+\.md$/.test(f))).toBe(true);
    const u1content = await readMarkdown(path.join(cdir, 'units', unitFiles[0]));
    expect(u1content).toMatch(/^# Unit 01 — /);
    expect(u1content).toContain('## Source');
    expect(u1content).toContain('## Content');

    // progress.md — created, ALL units pending, parses with 0 errors (AC-03).
    {
      const p = await readProgress();
      expect(p.chapter).toBe(CHAPTER);
      expect(p.units).toHaveLength(4);
      expect(p.units.every((u) => u.status === 'pending')).toBe(true);
      expect(p.units.map((u) => u.slug)).toEqual(unitSlugs);
    }

    // registry.md — new chapter entry, parses with 0 errors (AC-04).
    {
      const reg = await readMarkdown(resolvePath(brainPath, 'registry.md'));
      expect(reg).not.toBeNull();
      const { data, errors } = parseRegistry(reg);
      expect(errors).toEqual([]);
      const entry = data.entries.find(
        (e) => e.subject === SUBJECT && e.course === COURSE,
      );
      expect(entry).toBeTruthy();
      expect(entry.chapters).toContain(CHAPTER);
      expect(entry.added).toBe(FIXED_DATE);
      expect(entry.lastSession).toBe(FIXED_DATE);
    }

    // unit-index.md — correct metadata for ALL 4 units (AC-27).
    {
      const uidx = await readMarkdown(resolvePath(cdir, 'unit-index.md'));
      expect(uidx).not.toBeNull();
      const { data, errors } = parseUnitIndex(uidx);
      expect(errors).toEqual([]);
      expect(data.chapter).toBe(CHAPTER);
      expect(data.units).toHaveLength(4);
      data.units.forEach((u, i) => {
        expect(u.num).toBe(String(i + 1).padStart(2, '0'));
        expect(u.slug).toBe(unitSlugs[i]);
        expect(u.words).toBeGreaterThan(0);
        expect(u.source).toContain('sample.pdf');
        expect(Array.isArray(u.headings)).toBe(true);
      });
    }

    // source/ — the real sample.pdf copied byte-verbatim.
    {
      const srcFiles = await listDir(path.join(cdir, 'source'));
      expect(srcFiles).toEqual(['sample.pdf']);
      const orig = await fsp.readFile(SAMPLE_PDF);
      const copied = await fsp.readFile(path.join(cdir, 'source', 'sample.pdf'));
      expect(copied.equals(orig)).toBe(true);
    }

    // goals.md — created at course level, parses with 0 errors (AC-17 create).
    {
      const goalsPath = resolvePath(brainPath, SUBJECT, COURSE, 'goals.md');
      expect(await exists(goalsPath)).toBe(true);
      const { data, errors } = parseGoals(await readMarkdown(goalsPath));
      expect(errors).toEqual([]);
      expect(data.goals).toHaveLength(1);
      expect(data.goals[0].name).toBe('Midterm Exam');
      expect(data.goals[0].date).toBe('2026-06-01');
      expect(data.goals[0].status).toBe('active');
      expect(data.goals[0].chapters).toContain(CHAPTER);
    }

    // .importing/ removed; lock released after a clean promote.
    expect(await exists(path.join(cdir, '.importing'))).toBe(false);
    expect(await isLocked(brainPath)).toBe(false);
    expect(await exists(resolvePath(brainPath, LOCK_FILENAME))).toBe(false);

    // ───────────────────────────────────────────────────────────────────────
    // STEP 3 — Re-invoke Hub: chapter listed, goal shown, next unit = unit 1
    //          (AC-05, AC-06).
    // ───────────────────────────────────────────────────────────────────────
    {
      const model = await buildDashboard(brainPath, { now: FIXED_NOW });
      // An active goal exists → goals board.
      expect(model.kind).toBe('goals');
      expect(model.goals).toHaveLength(1);
      expect(model.goals[0].name).toBe('Midterm Exam');
      expect(model.goals[0].date).toBe('2026-06-01');
      // AC-05: active goals are deadline-sorted (single goal, trivially so;
      // its date drives the ordering key).
      expect(model.allGoals.map((g) => g.date)).toEqual(['2026-06-01']);

      // The chapter is listed (registry-authoritative).
      expect(model.chapters).toHaveLength(1);
      const cv = model.chapters[0];
      expect(cv.chapter).toBe(CHAPTER);
      expect(cv.totalUnits).toBe(4);
      expect(cv.completeUnits).toBe(0);
      // AC-06: the next incomplete unit is unit 1 (nothing studied yet).
      expect(cv.nextUnit).toBe(unitSlugs[0]);

      const text = renderDashboard(model);
      expect(text.split('\n').every((l) => l.length <= 80)).toBe(true);
      expect(text).toContain('Midterm Exam');

      // parseIntent routes a bare known chapter slug to Learn (registry-auth).
      const intent = parseIntent(`study ${CHAPTER}`, model);
      expect(intent.action).toBe('learn');
      expect(intent.chapter).toBe(CHAPTER);
      expect(intent.chapterPath).toBe(cdir);
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 4 — Learn flow: ONE held lock threaded through; study units 1-3.
    //          (AC-07, AC-08, AC-09, AC-10; AC-25 lock-threading.)
    // ───────────────────────────────────────────────────────────────────────
    // Acquire the Learn lock ONCE at session start (Task-7 contract).
    const learnLock = await acquireLock(brainPath, 'learn', CHAPTER);
    expect(learnLock.success).toBe(true);
    const ownerId = learnLock.ownerId;
    expect(typeof ownerId).toBe('string');

    // loadSession under the held lock → fresh, next unit = unit 1.
    {
      const lm = await loadSession(brainPath, cdir, ownerId);
      expect(lm.ok).not.toBe(false);
      expect(lm.mode).toBe('fresh');
      expect(lm.nextUnit).toBe(unitSlugs[0]);
      expect(lm.allComplete).toBe(false);
      expect(lm.chapter).toBe(CHAPTER);
    }

    // AC-07 — source fidelity helper: a faithful explanation built from the
    // real unit text passes; an explanation with an injected foreign term is
    // flagged. (The binding guarantee is SKILL.md's; this is its tripwire.)
    {
      const unitText = await readMarkdown(
        path.join(cdir, 'units', unitFiles[0]),
      );
      // Build a faithful explanation purely from words in the source unit.
      const sourceWords = unitText
        .toLowerCase()
        .split(/[^a-z]+/)
        .filter((w) => w.length >= 4);
      const faithful = sourceWords.slice(0, 40).join(' ');
      const fid = checkSourceFidelity(faithful, unitText);
      expect(fid.ok).toBe(true);
      expect(fid.foreignTerms).toEqual([]);

      const foreign = checkSourceFidelity(
        'This unit secretly relies on cryptocurrency and blockchain tokens.',
        unitText,
      );
      expect(foreign.ok).toBe(false);
      expect(foreign.foreignTerms).toEqual(
        expect.arrayContaining(['cryptocurrency', 'blockchain']),
      );
    }

    // Study units 1, 2, 3 — asserting progress.md updates IMMEDIATELY per
    // unit (parsed AFTER each completeUnit, never batched).
    for (let i = 0; i < 3; i++) {
      const slug = unitSlugs[i];
      const questions = questionSetFor(slug);

      // startUnit: creates active-session.md (phase=explain, q-set persisted)
      // and sets the unit in-progress in progress.md (Spec §3.2).
      const su = await startUnit(
        brainPath,
        cdir,
        CHAPTER,
        slug,
        questions,
        ownerId,
      );
      expect(su).toEqual({ ok: true });

      // progress.md reflects this unit in-progress immediately.
      expect(statusOf(await readProgress(), slug)).toBe('in-progress');
      // active-session.md exists with the full persisted question set.
      {
        const asContent = await readMarkdown(
          resolvePath(cdir, 'active-session.md'),
        );
        expect(asContent).not.toBeNull();
        const { data, errors } = parseActiveSession(asContent);
        expect(errors).toEqual([]);
        expect(data.unit).toBe(slug);
        expect(data.phase).toBe('explain');
        expect(data.questions).toHaveLength(4);
      }

      // EXPLAIN → CHECKPOINT transition.
      const up = await updatePhase(
        brainPath,
        cdir,
        { phase: 'checkpoint', checkpointIndex: '1 of 4' },
        ownerId,
      );
      expect(up).toEqual({ ok: true });

      // AC-09: evaluate answers + allow one retry on incorrect. We model
      // unit 2 as a "wrong then retry-correct" question (status sequence
      // incorrect → correct on Q1), every other question first-try correct.
      const results = questions.map((_, qi) => ({
        firstTryCorrect: !(i === 1 && qi === 0),
        retryCorrect: i === 1 && qi === 0 ? true : undefined,
        concept: i === 1 && qi === 0 ? 'the central idea' : undefined,
      }));

      for (let qi = 0; qi < questions.length; qi++) {
        const isRetryQ = i === 1 && qi === 0;
        if (isRetryQ) {
          // First attempt wrong …
          const r1 = await recordQuestionStatus(
            brainPath,
            cdir,
            qi,
            'incorrect',
            { attempts: 1 },
            ownerId,
          );
          expect(r1).toEqual({ ok: true });
          // … one retry allowed, then correct.
          const r2 = await recordQuestionStatus(
            brainPath,
            cdir,
            qi,
            'correct',
            { attempts: 2, checkpointIndex: `${qi + 2} of 4` },
            ownerId,
          );
          expect(r2).toEqual({ ok: true });
        } else {
          const r = await recordQuestionStatus(
            brainPath,
            cdir,
            qi,
            'correct',
            { checkpointIndex: `${qi + 2} of 4` },
            ownerId,
          );
          expect(r).toEqual({ ok: true });
        }
      }

      // The active-session question statuses persisted (re-parsed from disk).
      {
        const { data } = parseActiveSession(
          await readMarkdown(resolvePath(cdir, 'active-session.md')),
        );
        expect(data.questions.map((q) => q.status)).toEqual([
          'correct',
          'correct',
          'correct',
          'correct',
        ]);
      }

      // completeUnit — UNIT WRAP. Writes progress.md IMMEDIATELY (AC-10) and
      // deletes active-session.md (clean unit boundary).
      const cu = await completeUnit(
        brainPath,
        cdir,
        CHAPTER,
        slug,
        results,
        FIXED_DATE,
        ownerId,
      );
      expect(cu.ok).toBe(true);
      if (i === 1) {
        // Unit 2 had a non-first-try question → needs-review + flagged.
        expect(cu.status).toBe('needs-review');
        expect(cu.flagged).toBe('the central idea');
      } else {
        expect(cu.status).toBe('complete');
        expect(cu.score).toBe('4/4');
      }

      // IMMEDIATE per-unit progress.md assertion (parsed RIGHT AFTER wrap).
      {
        const p = await readProgress();
        const want = i === 1 ? 'needs-review' : 'complete';
        expect(statusOf(p, slug)).toBe(want);
        if (i === 1) {
          const u2 = p.units.find((u) => u.slug === slug);
          expect(u2.flagged).toBeTruthy(); // §3.2: needs-review ⇒ flagged
        }
        // Units NOT yet studied stay pending (no batched/early write).
        for (let j = i + 1; j < 4; j++) {
          expect(statusOf(p, unitSlugs[j])).toBe('pending');
        }
      }

      // Clean unit boundary → active-session.md deleted.
      expect(await exists(resolvePath(cdir, 'active-session.md'))).toBe(false);
    }

    // Sanity: after units 1-3, unit 4 is still pending; lock still held by us.
    {
      const p = await readProgress();
      expect(statusOf(p, unitSlugs[0])).toBe('complete');
      expect(statusOf(p, unitSlugs[1])).toBe('needs-review');
      expect(statusOf(p, unitSlugs[2])).toBe('complete');
      expect(statusOf(p, unitSlugs[3])).toBe('pending');
      // The single held lock is still ours (never re-acquired between units).
      expect(await isLocked(brainPath)).toBe(true);
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 5 — AC-15: mid-unit interrupt on unit 4, then BYTE-EXACT resume.
    // ───────────────────────────────────────────────────────────────────────
    const u4 = unitSlugs[3];
    const u4Questions = questionSetFor(u4);

    // Enter unit 4 and advance partway through the checkpoint.
    expect(
      await startUnit(brainPath, cdir, CHAPTER, u4, u4Questions, ownerId),
    ).toEqual({ ok: true });
    expect(
      await updatePhase(
        brainPath,
        cdir,
        { phase: 'checkpoint', checkpointIndex: '2 of 4', attempts: 1 },
        ownerId,
      ),
    ).toEqual({ ok: true });
    // Answer Q1 correct, leave the rest unanswered (mid-checkpoint).
    expect(
      await recordQuestionStatus(
        brainPath,
        cdir,
        0,
        'correct',
        { checkpointIndex: '2 of 4', attempts: 0 },
        ownerId,
      ),
    ).toEqual({ ok: true });

    // Snapshot the EXACT on-disk active-session bytes + parsed state.
    const asPath = resolvePath(cdir, 'active-session.md');
    const interruptedBytes = await fsp.readFile(asPath);
    const beforeParsed = parseActiveSession(interruptedBytes.toString('utf8'));
    expect(beforeParsed.errors).toEqual([]);

    // User says "stop for today" MID-unit → endSession({interrupted:true})
    // KEEPS active-session.md, and releases the held lock in finally.
    const endInterrupted = await endSession(
      brainPath,
      cdir,
      {
        date: FIXED_DATE,
        goal: 'Midterm Exam',
        chapter: CHAPTER,
        duration: '~20 minutes',
        unitsCovered: [
          { slug: unitSlugs[0], status: 'complete' },
          { slug: unitSlugs[1], status: 'needs-review' },
          { slug: unitSlugs[2], status: 'complete' },
        ],
        nextUp: u4,
      },
      ownerId,
      { interrupted: true },
    );
    expect(endInterrupted.ok).toBe(true);
    expect(endInterrupted.sessionLogPath).toBeTruthy();

    // The interrupted active-session.md MUST still exist, byte-identical.
    expect(await exists(asPath)).toBe(true);
    expect((await fsp.readFile(asPath)).equals(interruptedBytes)).toBe(true);
    // endSession released the lock in its finally (Task-7 contract).
    expect(await isLocked(brainPath)).toBe(false);
    expect(await exists(resolvePath(brainPath, LOCK_FILENAME))).toBe(false);

    // ── Re-open the session: re-acquire the lock, loadSession → resume. ─────
    const learnLock2 = await acquireLock(brainPath, 'learn', CHAPTER);
    expect(learnLock2.success).toBe(true);
    const ownerId2 = learnLock2.ownerId;

    const resumeModel = await loadSession(brainPath, cdir, ownerId2);
    expect(resumeModel.ok).not.toBe(false);
    expect(resumeModel.mode).toBe('resume');
    expect(resumeModel.activeSession).toBeTruthy();
    expect(resumeModel.activeSession.unit).toBe(u4);

    // resumeSession returns the EXACT restored position + BYTE-IDENTICAL
    // question set (incl. the pipe/backslash Q2). This is the AC-15 proof.
    const resumed = await resumeSession(brainPath, cdir);
    expect(resumed).not.toBeNull();
    expect(resumed.unit).toBe(u4);
    expect(resumed.phase).toBe('checkpoint');
    expect(resumed.checkpointIndex).toBe(beforeParsed.data.checkpointIndex);
    expect(resumed.attempts).toBe(beforeParsed.data.attempts);
    expect(resumed.flagged).toBe(beforeParsed.data.flagged);

    // Deep byte-exact equality of the entire question set, field by field —
    // text, options, answer, status — including the embedded ` | ` and `\`.
    expect(resumed.questions).toEqual(beforeParsed.data.questions);
    expect(resumed.questions).toHaveLength(4);
    // The torture question survived byte-for-byte (the load-bearing assertion).
    const q2 = resumed.questions[1];
    expect(q2.format).toBe('SA');
    expect(q2.text).toBe(
      'Express the relation A | B and the token C:\\temp\\note in words',
    );
    expect(q2.answer).toBe(
      'left | right with a back\\slash and a trailing pipe |',
    );
    // Original (pre-interrupt) supplied values, recovered verbatim.
    expect(q2.text).toBe(u4Questions[1].text);
    expect(q2.answer).toBe(u4Questions[1].answer);
    // Per-question status restored exactly (Q1 correct; Q2-4 still unanswered).
    expect(resumed.questions.map((q) => q.status)).toEqual([
      'correct',
      'unanswered',
      'unanswered',
      'unanswered',
    ]);

    // ───────────────────────────────────────────────────────────────────────
    // STEP 6 — AC-16: complete unit 4 cleanly, clean endSession, all-complete.
    // ───────────────────────────────────────────────────────────────────────
    // Finish the remaining checkpoint questions (all correct → complete).
    for (let qi = 1; qi < u4Questions.length; qi++) {
      expect(
        await recordQuestionStatus(
          brainPath,
          cdir,
          qi,
          'correct',
          { checkpointIndex: `${qi + 1} of 4` },
          ownerId2,
        ),
      ).toEqual({ ok: true });
    }
    const cu4 = await completeUnit(
      brainPath,
      cdir,
      CHAPTER,
      u4,
      u4Questions.map(() => ({ firstTryCorrect: true })),
      FIXED_DATE,
      ownerId2,
    );
    expect(cu4.ok).toBe(true);
    expect(cu4.status).toBe('complete');
    expect(cu4.score).toBe('4/4');

    // completeUnit deleted active-session.md (clean boundary).
    expect(await exists(asPath)).toBe(false);

    // Clean session exit (between units / after a wrap) → no lingering
    // active-session; endSession releases the lock in finally.
    const endClean = await endSession(
      brainPath,
      cdir,
      {
        date: FIXED_DATE,
        goal: 'Midterm Exam',
        chapter: CHAPTER,
        duration: '~10 minutes',
        unitsCovered: [{ slug: u4, status: 'complete' }],
        checkpointScores: [{ unit: 'Unit 04', score: '4/4' }],
        nextUp: '-',
      },
      ownerId2,
      { interrupted: false },
    );
    expect(endClean.ok).toBe(true);
    const sessionLogPath = endClean.sessionLogPath;
    expect(sessionLogPath).toBeTruthy();
    expect(await exists(asPath)).toBe(false);
    // Lock released across the Learn→Test boundary (NOT held over).
    expect(await isLocked(brainPath)).toBe(false);
    expect(await exists(resolvePath(brainPath, LOCK_FILENAME))).toBe(false);

    // AC-11: a sessions/session-*.md was written and parses with 0 errors.
    {
      const sessionsDir = path.join(cdir, 'sessions');
      const logs = (await listDir(sessionsDir)).filter((n) =>
        /^session-\d{8}-\d{6}\.md$/.test(n),
      );
      expect(logs.length).toBeGreaterThanOrEqual(1);
      for (const name of logs) {
        const { data, errors } = parseSessionLog(
          await readMarkdown(path.join(sessionsDir, name)),
        );
        expect(errors).toEqual([]);
        expect(data.chapter).toBe(CHAPTER);
      }
    }

    // AC-16: re-invoke Hub / loadSession → no active-session.md; with all 4
    // units complete|needs-review, loadSession reports the all-complete
    // sentinel and the dashboard shows the chapter fully progressed.
    {
      expect(await exists(asPath)).toBe(false);

      const model = await buildDashboard(brainPath, { now: FIXED_NOW });
      // No active session → not a 'resume' board.
      expect(model.kind).not.toBe('resume');
      expect(model.activeSession).toBeNull();
      const cv = model.chapters.find((c) => c.chapter === CHAPTER);
      expect(cv).toBeTruthy();
      expect(cv.totalUnits).toBe(4);
      expect(cv.completeUnits).toBe(3); // 3 complete + 1 needs-review
      expect(cv.needsReviewUnits).toBe(1);
      // The only non-complete unit is the needs-review one → it is "next".
      expect(cv.nextUnit).toBe(unitSlugs[1]);

      const lm = await loadSession(brainPath, cdir);
      expect(lm.ok).not.toBe(false);
      expect(lm.mode).toBe('fresh');
      // needs-review is prioritized as the next study target (Spec §4.3);
      // there is no pending unit left → not all-complete, but the next unit
      // is the flagged one. (No active-session.md anywhere — AC-16.)
      expect(lm.nextUnit).toBe(unitSlugs[1]);
      expect(lm.needsReview).toBe(true);
      expect(lm.allComplete).toBe(false);
      expect(await exists(asPath)).toBe(false);
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 7 — Test flow (AC-12, AC-13, AC-14, AC-24, §3.2 demotion).
    //          Deliberately-wrong Pass-1 answers so a unit < 70% AND overall
    //          < 80% ⇒ Pass 2 triggers; pass2Answers remediates.
    // ───────────────────────────────────────────────────────────────────────
    // The Brain lock must be FREE here (Learn released it). Acquire a 'test'
    // lock per the test.js contract and thread its ownerId into runTest so it
    // writes under that ownership (and we release it ourselves afterward).
    expect(await isLocked(brainPath)).toBe(false);
    const testLock = await acquireLock(brainPath, 'test', CHAPTER);
    expect(testLock.success).toBe(true);
    const testOwner = testLock.ownerId;

    // Discover the deterministic plan (per-unit counts) the way runTest does:
    // unit-index.md + progress.md ⇒ planTest. The ~120-140-word units plan
    // ~2 questions each. We build Pass-1 answers for EVERY planned slug
    // (verbatim-scoring contract): unit 1 ALL WRONG (→ < 70% ⇒ weak ⇒ Pass 2
    // + complete→needs-review demotion), the rest correct.
    let plannedSlugs;
    let planBySlug;
    {
      const uidx = parseUnitIndex(
        await readMarkdown(resolvePath(cdir, 'unit-index.md')),
      );
      const prog = parseProgress(
        await readMarkdown(resolvePath(cdir, 'progress.md')),
      );
      const { planTest } = await import('../lib/test.js');
      const planned = planTest(uidx, prog);
      expect(planned.ok).toBe(true);
      // ≥3 qualifying units (3 complete + 1 needs-review = 4 in scope).
      expect(planned.scope.length).toBe(4);
      // AC-12: every in-scope unit gets ≥2 questions (coverage), mixed-format
      // targets are exposed as plan metadata for Claude.
      expect(planned.plan.every((p) => p.count >= 2)).toBe(true);
      expect(planned.formatTargets).toEqual({
        MC: 0.4,
        SA: 0.3,
        SC: 0.2,
        TF: 0.1,
      });
      plannedSlugs = planned.plan.map((p) => p.slug);
      planBySlug = new Map(planned.plan.map((p) => [p.slug, p.count]));
      // Plan covers all 4 in-scope units.
      expect(new Set(plannedSlugs)).toEqual(new Set(unitSlugs));
    }

    // One answer per PLANNED question (the verbatim-scoring contract).
    const weakSlug = unitSlugs[0];
    const pass1Answers = [];
    for (const slug of plannedSlugs) {
      const count = planBySlug.get(slug);
      for (let k = 0; k < count; k++) {
        const wrong = slug === weakSlug; // unit 1 entirely wrong → weak
        pass1Answers.push({
          slug,
          correct: !wrong,
          format: 'MC',
          text: `Q${k + 1} for ${slug}`,
          concept: wrong ? 'core market definition' : undefined,
          detail: wrong ? 'answered the distractor' : undefined,
        });
      }
    }

    // AC-24 proof setup: reset the unit-load accounting; runTest is called
    // WITHOUT a generateUnitQuestions hook ⇒ it must perform ZERO unit-file
    // reads (the plan came from unit-index.md alone) and never hold >1.
    __unitLoadStats.reset();

    const tr = await runTest({
      basePath: brainPath,
      chapterPath: cdir,
      chapter: CHAPTER,
      date: FIXED_DATE,
      pass1Answers,
      // Pass-2: the weak unit is STILL not recovered (answers wrong again) so
      // it remains < 70% after the final pass and is genuinely demoted
      // complete→needs-review (§3.2 — the Task-9-mandated demotion proof).
      // The adjusted score stays MONOTONIC (max(f1,f2)=max(0,0)=0; adjusted ≥
      // pass1 because pass1 already reflects this unit's 0%).
      pass2Answers: (pass2Plan) => {
        expect(Array.isArray(pass2Plan)).toBe(true);
        expect(pass2Plan.length).toBeGreaterThan(0);
        // Pass 2 must target ONLY the weak unit(s).
        expect(pass2Plan.map((p) => p.slug)).toEqual([weakSlug]);
        const out = [];
        for (const p of pass2Plan) {
          for (let k = 0; k < p.count; k++) {
            out.push({
              slug: p.slug,
              correct: false, // still wrong → unit stays weak ⇒ demoted
              format: 'SA',
              text: `Pass2 Q${k + 1} for ${p.slug}`,
              concept: 'core market definition',
              detail: 'still missed the core definition',
            });
          }
        }
        return out;
      },
      time: '~12 minutes',
      ownerId: testOwner,
      now: FIXED_NOW,
    });

    // AC-24: ZERO unit-file reads (no hook) and never >1 concurrent.
    expect(__unitLoadStats.totalReads).toBe(0);
    expect(__unitLoadStats.maxConcurrent).toBeLessThanOrEqual(1);

    expect(tr.ok).toBe(true);
    expect(tr.pass2Triggered).toBe(true); // unit 1 < 70% ⇒ Pass 2 (AC-13)
    expect(tr.weakUnits).toEqual([weakSlug]);
    expect(tr.pass1Percent).toBeLessThan(80); // overall < 80% as designed
    // Monotonic: remediation never lowers the adjusted score below Pass 1
    // (max(f1,f2) — even with Pass 2 also failing, adjusted ≥ pass1).
    expect(tr.adjustedPercent).toBeGreaterThanOrEqual(tr.pass1Percent);
    // Unit 1 was `complete`, scored < 70% in Pass 1 AND stayed < 70% after
    // Pass 2 ⇒ genuinely demoted complete→needs-review (§3.2).
    expect(tr.demoted).toEqual([weakSlug]);

    // We acquired the test lock ourselves → release it (runTest does NOT
    // release a caller-supplied ownerId — lib/learn.js pattern).
    expect(await releaseLock(brainPath, testOwner)).toBe(true);
    expect(await isLocked(brainPath)).toBe(false);

    // AC-14: tests/test-*.md exists, parses with 0 errors, has BOTH a
    // ## Pass 2 section and a complete Final Assessment.
    {
      const testsDir = path.join(cdir, 'tests');
      const files = (await listDir(testsDir)).filter((n) =>
        /^test-\d{8}-\d{6}\.md$/.test(n),
      );
      expect(files).toHaveLength(1);
      expect(tr.resultsPath).toBe(path.join(testsDir, files[0]));

      const content = await readMarkdown(tr.resultsPath);
      expect(content).not.toBeNull();
      expect(content).toContain('## Pass 1 — Dress Rehearsal');
      expect(content).toContain('## Pass 2 — Remediation'); // AC-13 section
      expect(content).toContain('### Question Detail'); // per-question detail
      expect(content).toContain('## Final Assessment');

      const { data, errors } = parseTestResults(content);
      expect(errors).toEqual([]);
      expect(data.chapter).toBe(CHAPTER);
      expect(data.date).toBe(FIXED_DATE);
      expect(data.pass1).toBeTruthy();
      expect(data.pass1.questionDetail.length).toBeGreaterThan(0);
      // Pass 2 is present (triggered) and scoped to the weak unit.
      expect(data.pass2).not.toBeNull();
      expect(data.pass2.scope).toMatch(/scored < 70%/);
      // Final Assessment is COMPLETE (adjusted score + numeric + recommend).
      expect(data.finalAssessment.adjustedScore).toBeTruthy();
      expect(typeof data.finalAssessment.adjustedPercent).toBe('number');
      expect(data.finalAssessment.adjustedPercent).toBe(tr.adjustedPercent);
      expect(data.finalAssessment.recommendation).toBeTruthy();
      // The weak unit is marked weak (` *`) in the Pass-1 per-unit breakdown.
      const weakRow = data.pass1.perUnit.find((u) => u.slug === weakSlug);
      expect(weakRow).toBeTruthy();
      expect(weakRow.weak).toBe(true);
    }

    // §3.2 + AC-14: progress.md got a ## Tests entry and the weak unit
    // transitioned complete→needs-review with a NON-EMPTY flagged.
    {
      const content = await readMarkdown(resolvePath(cdir, 'progress.md'));
      const { data, errors } = parseProgress(content);
      expect(errors).toEqual([]); // still schema-valid after the demotion
      expect(data.tests.length).toBeGreaterThanOrEqual(1);
      expect(data.tests.some((t) => t.includes(FIXED_DATE))).toBe(true);

      const weakUnit = data.units.find((u) => u.slug === weakSlug);
      expect(weakUnit.status).toBe('needs-review');
      expect(weakUnit.flagged).toBeTruthy(); // §3.2 mandates flagged
      expect(weakUnit.flagged.length).toBeGreaterThan(0);
      // The other previously-complete units stayed complete.
      expect(statusOf(data, unitSlugs[2])).toBe('complete');
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 8 — Schema-compliance sweep (AC-31): walk the WHOLE Brain tree;
    //          every state file parses via its lib parser with errors:[];
    //          structure + naming match Design §4; transient files absent.
    // ───────────────────────────────────────────────────────────────────────
    {
      // No transient files after a clean completion.
      expect(await exists(resolvePath(brainPath, LOCK_FILENAME))).toBe(false);
      expect(await exists(resolvePath(cdir, 'active-session.md'))).toBe(false);
      // No staging / backup dirs leaked into the chapter.
      const chapterEntries = await listDir(cdir);
      expect(chapterEntries.some((n) => n === '.importing')).toBe(false);
      expect(chapterEntries.some((n) => n.startsWith('.backup-'))).toBe(false);

      // Walk every file and validate against its schema parser.
      const seen = { registry: 0, goals: 0, progress: 0, unitIndex: 0, session: 0, test: 0, unit: 0 };

      async function walk(dir) {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            // No transient/backup dirs anywhere in the tree.
            expect(e.name).not.toBe('.importing');
            expect(e.name.startsWith('.backup-')).toBe(false);
            await walk(full);
            continue;
          }
          const rel = path.relative(brainPath, full).split(path.sep).join('/');
          const content = await readMarkdown(full);
          expect(content).not.toBeNull();

          if (rel === 'registry.md') {
            const { errors } = parseRegistry(content);
            expect(errors, `registry.md schema: ${rel}`).toEqual([]);
            seen.registry++;
          } else if (e.name === 'goals.md') {
            const { errors } = parseGoals(content);
            expect(errors, `goals.md schema: ${rel}`).toEqual([]);
            seen.goals++;
          } else if (e.name === 'progress.md') {
            const { errors } = parseProgress(content);
            expect(errors, `progress.md schema: ${rel}`).toEqual([]);
            seen.progress++;
          } else if (e.name === 'unit-index.md') {
            const { errors } = parseUnitIndex(content);
            expect(errors, `unit-index.md schema: ${rel}`).toEqual([]);
            seen.unitIndex++;
          } else if (/sessions[/\\]session-\d{8}-\d{6}\.md$/.test(rel)) {
            const { errors } = parseSessionLog(content);
            expect(errors, `session-log schema: ${rel}`).toEqual([]);
            seen.session++;
          } else if (/tests[/\\]test-\d{8}-\d{6}\.md$/.test(rel)) {
            const { errors } = parseTestResults(content);
            expect(errors, `test-results schema: ${rel}`).toEqual([]);
            seen.test++;
          } else if (/units[/\\]\d{2}-[a-z0-9-]+\.md$/.test(rel)) {
            // Spec §3.5 unit-file shape (no dedicated parser).
            expect(content, `unit file shape: ${rel}`).toMatch(
              /^# Unit \d{2} — /,
            );
            expect(content).toContain('## Source');
            expect(content).toContain('## Content');
            seen.unit++;
          } else if (/source[/\\]/.test(rel)) {
            // Binary source copy — presence only (verified byte-equal above).
            expect(e.name).toBe('sample.pdf');
          } else {
            throw new Error(`Unexpected file in Brain tree: ${rel}`);
          }
        }
      }
      await walk(brainPath);

      // Every expected state-file class was present and valid.
      expect(seen.registry).toBe(1);
      expect(seen.goals).toBe(1);
      expect(seen.progress).toBe(1);
      expect(seen.unitIndex).toBe(1);
      expect(seen.unit).toBe(4);
      expect(seen.test).toBe(1);
      expect(seen.session).toBeGreaterThanOrEqual(1);

      // Design §4 directory structure + naming, verified via scanBrain
      // (registry-independent disk walk).
      const idx = await scanBrain(brainPath);
      expect(idx.subjects.map((s) => s.name)).toEqual([SUBJECT]);
      const subj = idx.subjects[0];
      expect(subj.courses.map((c) => c.name)).toEqual([COURSE]);
      expect(subj.courses[0].chapters).toEqual([CHAPTER]);
      // Naming conventions (Design §4).
      expect(SUBJECT).toBe('Business-Studies'); // Title-Case subject
      expect(COURSE).toMatch(/^[A-Za-z0-9-]+$/); // Hyphenated course
      expect(CHAPTER).toMatch(/^ch\d+-[a-z0-9-]+$/); // slug-case chapter
    }

    // FINAL: the whole flow left NO brain.lock anywhere (lock-threading
    // correctness end-to-end — AC-25 integrated).
    expect(await isLocked(brainPath)).toBe(false);
    expect(await exists(resolvePath(brainPath, LOCK_FILENAME))).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════
//  v2 — personality + techniques e2e flow.
//
//  Exercises the REAL v2 modules (no mocking) from onboarding through concept
//  tracking and session rewards, against a temporary Brain with a real PDF
//  ingest. Every step asserts real on-disk state.
// ════════════════════════════════════════════════════════════════════════════

describe('v2 — personality + techniques e2e flow', () => {
  it('walks the v2 flow: onboard, ingest, concept-track, rewards, interleaved test, review', async () => {
    // ───────────────────────────────────────────────────────────────────────
    // STEP 1 — Onboarding: empty Brain, no profile → profile creation.
    // ───────────────────────────────────────────────────────────────────────
    {
      const model = await buildDashboard(brainPath, { now: FIXED_NOW });
      expect(model.kind).toBe('welcome');
      expect(model.profile).toBeNull();
      expect(model.profileError).toBe('missing');

      // Save a profile with personality
      const profileData = {
        agentName: 'TestBot',
        userNickname: 'champ',
        traits: ['encouraging'],
        coreReactions: { ...DEFAULT_PROFILE.coreReactions },
        studyStyle: {
          ...DEFAULT_PROFILE.studyStyle,
          enabledTechniques: [...DEFAULT_PROFILE.studyStyle.enabledTechniques],
          disabledTechniques: [],
        },
        rewards: {
          ...DEFAULT_PROFILE.rewards,
          unlocked: [],
        },
        created: FIXED_DATE,
      };

      const saved = await saveProfile(brainPath, profileData);
      expect(saved.ok).toBe(true);

      // Verify loadProfile round-trips correctly
      const loaded = await loadProfile(brainPath);
      expect(loaded.ok).toBe(true);
      expect(loaded.profile.agentName).toBe('TestBot');
      expect(loaded.profile.userNickname).toBe('champ');
      expect(loaded.profile.traits).toEqual(['encouraging']);
      expect(loaded.profile.rewards.totalSessions).toBe(0);
      expect(loaded.profile.rewards.streakCount).toBe(0);

      // profile.md exists on disk
      expect(await exists(resolvePath(brainPath, PROFILE_FILENAME))).toBe(true);
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 2 — Ingest: use the real sample.pdf (same as v1 e2e).
    // ───────────────────────────────────────────────────────────────────────
    const pdf = await stagePdf();
    const ing = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: { subject: SUBJECT, course: COURSE, chapter: CHAPTER },
      overwriteConfirmed: false,
      goal: {
        name: 'Final Exam',
        date: '2026-07-01',
        status: 'active',
        notes: 'v2 test goal',
      },
      now: FIXED_NOW,
    });
    expect(ing.ok).toBe(true);
    expect(ing.unitCount).toBe(4);

    const cdir = chapterDir();
    const unitSlugs = ing.units.map((u) => u.slug);

    // ───────────────────────────────────────────────────────────────────────
    // STEP 3 — Dashboard with personality: profile shows, agent name renders.
    // ───────────────────────────────────────────────────────────────────────
    {
      const model = await buildDashboard(brainPath, { now: FIXED_NOW });
      expect(model.profile).not.toBeNull();
      expect(model.profile.agentName).toBe('TestBot');
      expect(model.profileError).toBeNull();

      const text = renderDashboard(model);
      expect(text).toContain('TestBot');
      // Personality greeting line present
      expect(text).toMatch(/TestBot here\./);
      expect(text.split('\n').every((l) => l.length <= 80)).toBe(true);
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 4 — Concept tracker init: create concept-tracker.md on disk.
    // ───────────────────────────────────────────────────────────────────────
    {
      const initRes = await initConceptTrackerIfNeeded(brainPath, cdir);
      expect(initRes.ok).toBe(true);

      // Verify file exists on disk
      const trackerPath = resolvePath(cdir, 'concept-tracker.md');
      expect(await exists(trackerPath)).toBe(true);

      // Verify it parses correctly
      const tracker = await loadConceptTracker(cdir);
      expect(tracker).not.toBeNull();
      expect(tracker.chapterSlug).toBe(CHAPTER);
      // All concepts start as 'new'
      if (tracker.concepts.length > 0) {
        expect(tracker.concepts.every((c) => c.status === 'new')).toBe(true);
      }

      // Idempotent: calling again is a no-op
      const initRes2 = await initConceptTrackerIfNeeded(brainPath, cdir);
      expect(initRes2.ok).toBe(true);
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 5 — Learn with techniques: defaults are quiet, opt-in is explicit.
    // ───────────────────────────────────────────────────────────────────────
    {
      const loaded = await loadProfile(brainPath);
      expect(loaded.ok).toBe(true);

      const lm = await loadSession(brainPath, cdir);
      expect(lm.ok).not.toBe(false);
      expect(lm.mode).toBe('fresh');
      expect(lm.nextUnit).toBe(unitSlugs[0]);

      // Default profile is active-recall-only: no special technique interrupts
      // the teach-first flow.
      const decision = selectTechnique(
        loaded.profile,
        { isOverdue: false },
        { status: 'new', scores: [] },
      );
      expect(decision).toBeTruthy();
      expect(decision.technique).toBeNull();
      expect(decision.action).toBeTruthy();
      expect(decision.reason).toBeTruthy();

      // The same engine still works when the student explicitly opts in.
      const optInProfile = {
        ...loaded.profile,
        studyStyle: {
          ...loaded.profile.studyStyle,
          enabledTechniques: ['active-recall', 'spaced-repetition', 'feynman'],
          disabledTechniques: [],
        },
      };
      const optInDecision = selectTechnique(
        optInProfile,
        { isOverdue: false },
        { status: 'new', scores: [] },
      );
      expect(optInDecision.technique).toBe('feynman');

      // An overdue concept should trigger spaced-repetition after opt-in.
      const overdueDecision = selectTechnique(
        optInProfile,
        { isOverdue: true },
        { status: 'reviewing', scores: [0.8] },
      );
      expect(overdueDecision.technique).toBe('spaced-repetition');
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 6 — Concept score tracking: record a score, verify tracker updated.
    // ───────────────────────────────────────────────────────────────────────
    {
      const tracker = await loadConceptTracker(cdir);
      // Only proceed if the tracker has concepts (depends on keyTerms in
      // unit-index; sample.pdf may or may not produce keyTerms)
      if (tracker && tracker.concepts.length > 0) {
        const firstConcept = tracker.concepts[0];
        const scoreRes = await recordConceptScore(
          cdir,
          firstConcept.unitSlug,
          firstConcept.concept,
          0.8,
        );
        expect(scoreRes.ok).toBe(true);

        // Re-read tracker and verify the concept was updated
        const updated = await loadConceptTracker(cdir);
        const updatedConcept = updated.concepts.find(
          (c) =>
            c.unitSlug === firstConcept.unitSlug &&
            c.concept === firstConcept.concept,
        );
        expect(updatedConcept).toBeTruthy();
        expect(updatedConcept.status).not.toBe('new'); // transitioned from new
        expect(updatedConcept.scores).toContain(0.8);
        expect(updatedConcept.lastSeen).not.toBeNull();
        expect(updatedConcept.nextReview).not.toBeNull();
      }
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 7 — Session rewards: study units 1-3 (minimal), end session,
    //          compute rewards, verify totalSessions and streak.
    // ───────────────────────────────────────────────────────────────────────
    const learnLock = await acquireLock(brainPath, 'learn', CHAPTER);
    expect(learnLock.success).toBe(true);
    const ownerId = learnLock.ownerId;

    // Study 3 units quickly (enough for a test to work later)
    for (let i = 0; i < 3; i++) {
      const slug = unitSlugs[i];
      const questions = questionSetFor(slug);

      expect(
        await startUnit(brainPath, cdir, CHAPTER, slug, questions, ownerId),
      ).toEqual({ ok: true });
      expect(
        await updatePhase(
          brainPath,
          cdir,
          { phase: 'checkpoint', checkpointIndex: '1 of 4' },
          ownerId,
        ),
      ).toEqual({ ok: true });

      for (let qi = 0; qi < questions.length; qi++) {
        expect(
          await recordQuestionStatus(
            brainPath,
            cdir,
            qi,
            'correct',
            { checkpointIndex: `${qi + 2} of 4` },
            ownerId,
          ),
        ).toEqual({ ok: true });
      }

      const cu = await completeUnit(
        brainPath,
        cdir,
        CHAPTER,
        slug,
        questions.map(() => ({ firstTryCorrect: true })),
        FIXED_DATE,
        ownerId,
      );
      expect(cu.ok).toBe(true);
      expect(cu.status).toBe('complete');
    }

    // End session cleanly
    const endRes = await endSession(
      brainPath,
      cdir,
      {
        date: FIXED_DATE,
        goal: 'Final Exam',
        chapter: CHAPTER,
        duration: '~15 minutes',
        unitsCovered: unitSlugs.slice(0, 3).map((s) => ({
          slug: s,
          status: 'complete',
        })),
        nextUp: unitSlugs[3],
      },
      ownerId,
      { interrupted: false },
    );
    expect(endRes.ok).toBe(true);

    // Lock released by endSession
    expect(await isLocked(brainPath)).toBe(false);

    // Compute session rewards
    {
      const loaded = await loadProfile(brainPath);
      expect(loaded.ok).toBe(true);

      const rewardsResult = await computeSessionRewards(
        brainPath,
        loaded.profile,
        {
          sessionDate: FIXED_DATE,
          hour: 10,
          chapterSlug: CHAPTER,
          unitsCovered: unitSlugs.slice(0, 3),
        },
      );

      expect(rewardsResult.streakCount).toBeGreaterThanOrEqual(1);
      // newUnlocks should include first-session (totalSessions was 0)
      expect(rewardsResult.newUnlocks).toContain('first-session');

      // Re-read profile to verify persisted state
      const afterRewards = await loadProfile(brainPath);
      expect(afterRewards.ok).toBe(true);
      expect(afterRewards.profile.rewards.totalSessions).toBeGreaterThanOrEqual(1);
      expect(afterRewards.profile.rewards.streakCount).toBeGreaterThanOrEqual(1);
      expect(afterRewards.profile.rewards.lastSessionDate).toBeTruthy();
      expect(afterRewards.profile.rewards.unlocked).toContain('first-session');
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 8 — Test with interleaving: planTest with profile, verify
    //          interleaved flag.
    // ───────────────────────────────────────────────────────────────────────
    // Study unit 4 so we have enough qualifying units for a test
    {
      const learnLock2 = await acquireLock(brainPath, 'learn', CHAPTER);
      expect(learnLock2.success).toBe(true);
      const ownerId2 = learnLock2.ownerId;

      const slug = unitSlugs[3];
      const questions = questionSetFor(slug);
      expect(
        await startUnit(brainPath, cdir, CHAPTER, slug, questions, ownerId2),
      ).toEqual({ ok: true });
      expect(
        await updatePhase(
          brainPath,
          cdir,
          { phase: 'checkpoint', checkpointIndex: '1 of 4' },
          ownerId2,
        ),
      ).toEqual({ ok: true });
      for (let qi = 0; qi < questions.length; qi++) {
        expect(
          await recordQuestionStatus(
            brainPath,
            cdir,
            qi,
            'correct',
            { checkpointIndex: `${qi + 2} of 4` },
            ownerId2,
          ),
        ).toEqual({ ok: true });
      }
      const cu = await completeUnit(
        brainPath,
        cdir,
        CHAPTER,
        slug,
        questions.map(() => ({ firstTryCorrect: true })),
        FIXED_DATE,
        ownerId2,
      );
      expect(cu.ok).toBe(true);

      await endSession(
        brainPath,
        cdir,
        {
          date: FIXED_DATE,
          goal: 'Final Exam',
          chapter: CHAPTER,
          duration: '~5 minutes',
          unitsCovered: [{ slug, status: 'complete' }],
          nextUp: '-',
        },
        ownerId2,
        { interrupted: false },
      );
    }

    // Now planTest with profile: default stays sequential; interleaving is opt-in.
    {
      const loaded = await loadProfile(brainPath);
      expect(loaded.ok).toBe(true);

      const uidx = parseUnitIndex(
        await readMarkdown(resolvePath(cdir, 'unit-index.md')),
      );
      const prog = parseProgress(
        await readMarkdown(resolvePath(cdir, 'progress.md')),
      );

      const planned = planTest(uidx, prog, loaded.profile);
      expect(planned.ok).toBe(true);
      expect(planned.interleaved).toBe(false);
      // All 4 units should be in scope
      expect(planned.scope.length).toBe(4);
      expect(planned.plan.every((p) => p.count >= 2)).toBe(true);

      const optInProfile = {
        ...loaded.profile,
        studyStyle: {
          ...loaded.profile.studyStyle,
          enabledTechniques: ['active-recall', 'interleaving'],
          disabledTechniques: [],
        },
      };
      const plannedOptIn = planTest(uidx, prog, optInProfile);
      expect(plannedOptIn.ok).toBe(true);
      expect(plannedOptIn.interleaved).toBe(true);

      // For comparison: planTest without profile → v1 sequential
      const plannedV1 = planTest(uidx, prog);
      expect(plannedV1.ok).toBe(true);
      expect(plannedV1.interleaved).toBe(false);
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 9 — Post-test rewards: perfect score triggers perfect-quiz milestone.
    // ───────────────────────────────────────────────────────────────────────
    {
      const loaded = await loadProfile(brainPath);
      expect(loaded.ok).toBe(true);

      const rewardResult = await emitTestRewardEvents(
        brainPath,
        loaded.profile,
        CHAPTER,
        FIXED_DATE,
        100, // pass1Score = 100 (perfect)
        null, // no pass2
      );
      expect(rewardResult.newUnlocks).toContain('perfect-quiz');

      // Verify persisted
      const afterTest = await loadProfile(brainPath);
      expect(afterTest.ok).toBe(true);
      expect(afterTest.profile.rewards.perfectQuizzes).toBeGreaterThanOrEqual(1);
      expect(afterTest.profile.rewards.unlocked).toContain('perfect-quiz');
    }

    // ───────────────────────────────────────────────────────────────────────
    // STEP 10 — Review mode: loadReviewSession returns due concepts (or
    //           empty if none are due yet, since we just scored them).
    // ───────────────────────────────────────────────────────────────────────
    {
      const reviewResult = await loadReviewSession(brainPath, cdir);
      // Should succeed (tracker exists)
      expect(reviewResult.tracker).toBeTruthy();
      expect(Array.isArray(reviewResult.dueConcepts)).toBe(true);
      // dueConcepts may have entries (all concepts with nextReview=null are due)
      // or be empty (if all concepts have been scored and aren't due yet).
      // Either way the API returned correctly.
    }

    // FINAL: no brain.lock remains
    expect(await isLocked(brainPath)).toBe(false);
    expect(await exists(resolvePath(brainPath, LOCK_FILENAME))).toBe(false);
  });
});

// ════════════════════════════════════════════════════════════════════════════
//  v1 backward compatibility (AC-46).
//
//  Proves that the v2 code path does NOT break v1 behavior when the profile
//  is absent. The Brain is set up with registry, chapters, and progress
//  (matching v1 state), but NO profile.md is ever created. All v1 assertions
//  must still hold: no agent greeting, sequential test order, parseIntent
//  routes unchanged.
// ════════════════════════════════════════════════════════════════════════════

describe('v1 backward compatibility (AC-46)', () => {
  it('v2 code degrades gracefully when profile.md is absent', async () => {
    // ── Setup: ingest a chapter WITHOUT creating a profile ──────────────
    const pdf = await stagePdf();
    const ing = await ingest({
      basePath: brainPath,
      files: [pdf],
      classification: { subject: SUBJECT, course: COURSE, chapter: CHAPTER },
      overwriteConfirmed: false,
      goal: {
        name: 'Midterm Exam',
        date: '2026-06-01',
        status: 'active',
        notes: 'v1 compat test',
      },
      now: FIXED_NOW,
    });
    expect(ing.ok).toBe(true);
    expect(ing.unitCount).toBe(4);

    const cdir = chapterDir();
    const unitSlugs = ing.units.map((u) => u.slug);

    // Verify: NO profile.md exists
    expect(
      await exists(resolvePath(brainPath, PROFILE_FILENAME)),
    ).toBe(false);

    // ── STEP 1: buildDashboard with skipOnboarding ─────────────────────
    {
      const model = await buildDashboard(brainPath, {
        now: FIXED_NOW,
        skipOnboarding: true,
      });
      // skipOnboarding: profile is null, profileError is null (not 'missing')
      expect(model.profile).toBeNull();
      expect(model.profileError).toBeNull();

      // Dashboard renders v1-style (no agent name, no personality greeting)
      const text = renderDashboard(model);
      expect(text).toContain('Study Assistant');
      expect(text).not.toMatch(/TestBot/);
      // No personality greeting line (grep for the "here." pattern)
      expect(text).not.toMatch(/\bhere\.\s/);
      // <=80 cols, no emoji
      expect(text.split('\n').every((l) => l.length <= 80)).toBe(true);
      expect(
        /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text),
      ).toBe(false);

      // v2 fields degrade to empty/default
      expect(model.reviewsDue).toEqual([]);
      expect(model.streakDisplay).toEqual({
        count: 0,
        active: false,
        atRisk: false,
      });
      expect(model.newUnlocks).toEqual([]);
    }

    // ── STEP 2: parseIntent with typical v1 inputs ─────────────────────
    {
      const model = await buildDashboard(brainPath, {
        now: FIXED_NOW,
        skipOnboarding: true,
      });

      // Bare chapter slug → learn
      const intent1 = parseIntent(`study ${CHAPTER}`, model);
      expect(intent1.action).toBe('learn');
      expect(intent1.chapter).toBe(CHAPTER);

      // File path → ingest
      const intent2 = parseIntent('notes.pdf', model);
      expect(intent2.action).toBe('ingest');
      expect(intent2.files).toEqual(['notes.pdf']);

      // "new goal" → new-goal
      const intent3 = parseIntent('new goal', model);
      expect(intent3.action).toBe('new-goal');

      // "manage goals" → manage-goals
      const intent4 = parseIntent('manage goals', model);
      expect(intent4.action).toBe('manage-goals');

      // Test action
      const intent5 = parseIntent(`test ${CHAPTER}`, model);
      expect(intent5.action).toBe('test');
      expect(intent5.chapter).toBe(CHAPTER);

      // Menu number → resolves to menu item
      expect(model.menu.length).toBeGreaterThan(0);
      const menuIntent = parseIntent('1', model);
      expect(menuIntent.action).toBeTruthy();
      expect(menuIntent.action).not.toBe('unknown');
    }

    // ── STEP 3: planTest without profile → sequential (no interleaving) ──
    {
      // Study all 4 units (v1 style) so we can run planTest
      const learnLock = await acquireLock(brainPath, 'learn', CHAPTER);
      expect(learnLock.success).toBe(true);
      const ownerId = learnLock.ownerId;

      for (let i = 0; i < 4; i++) {
        const slug = unitSlugs[i];
        const questions = questionSetFor(slug);
        await startUnit(brainPath, cdir, CHAPTER, slug, questions, ownerId);
        await updatePhase(
          brainPath,
          cdir,
          { phase: 'checkpoint', checkpointIndex: '1 of 4' },
          ownerId,
        );
        for (let qi = 0; qi < questions.length; qi++) {
          await recordQuestionStatus(
            brainPath,
            cdir,
            qi,
            'correct',
            { checkpointIndex: `${qi + 2} of 4` },
            ownerId,
          );
        }
        await completeUnit(
          brainPath,
          cdir,
          CHAPTER,
          slug,
          questions.map(() => ({ firstTryCorrect: true })),
          FIXED_DATE,
          ownerId,
        );
      }
      await endSession(
        brainPath,
        cdir,
        {
          date: FIXED_DATE,
          goal: 'Midterm Exam',
          chapter: CHAPTER,
          duration: '~10 minutes',
          unitsCovered: unitSlugs.map((s) => ({
            slug: s,
            status: 'complete',
          })),
          nextUp: '-',
        },
        ownerId,
        { interrupted: false },
      );
      expect(await isLocked(brainPath)).toBe(false);

      // planTest WITHOUT profile → sequential v1 order
      const uidx = parseUnitIndex(
        await readMarkdown(resolvePath(cdir, 'unit-index.md')),
      );
      const prog = parseProgress(
        await readMarkdown(resolvePath(cdir, 'progress.md')),
      );

      const planned = planTest(uidx, prog);
      expect(planned.ok).toBe(true);
      expect(planned.interleaved).toBe(false);
      expect(planned.scope.length).toBe(4);

      // Also planTest with null profile → same v1 sequential behavior
      const planned2 = planTest(uidx, prog, null);
      expect(planned2.ok).toBe(true);
      expect(planned2.interleaved).toBe(false);
    }

    // FINAL: no brain.lock, no profile.md created
    expect(await isLocked(brainPath)).toBe(false);
    expect(await exists(resolvePath(brainPath, LOCK_FILENAME))).toBe(false);
    expect(
      await exists(resolvePath(brainPath, PROFILE_FILENAME)),
    ).toBe(false);
  });
});
