/**
 * tests/hub.test.js
 *
 * Task 6 — Hub (lib/hub.js) tests.
 *
 * The Hub is split (controller-set architecture, established Task 5) into:
 *   - lib/hub.js       — deterministic, PARAMETERIZED dashboard/routing/goal
 *                        logic. No interactive prompting; user input/decisions
 *                        are ARGUMENTS so these tests drive them with zero
 *                        prompting.
 *   - root SKILL.md    — the conversational wrapper (not executed here).
 *
 * Everything runs on the real filesystem in a unique temp Brain dir under
 * os.tmpdir(); the real ./Brain/ is never touched. No lib module is mocked.
 *
 * To get REALISTIC Brain data we DRIVE the real lib/ingest.js with the real
 * fixtures tests/fixtures/sample.pdf / sample.pptx (Task 5 dependency), then
 * assert the Hub reads that real output correctly. active-session / sessions/
 * tests/ fixtures are produced via the real serializers.
 *
 * Covers every plan Test bullet + the Task-5 integration contracts:
 *   - Empty Brain → welcome
 *   - Brain w/ active session → prioritizes interrupted resume
 *   - Brain w/ chapters but no goals (unguided) → chapters w/ progress
 *   - Brain w/ active goals → sorted by deadline
 *   - correct spoke routing for each intent
 *   - registry w/ multiple subjects → all displayed
 *   - goal lifecycle: create → display progress from test/progress files →
 *     close → verify status change
 *   - lock contention: Hub refuses goal writes when lock held by another
 *   - registry-visibility: a chapter present on disk but absent from
 *     registry.md (e.g. .importing/-only) is INVISIBLE to the dashboard
 *   - corrupt registry → rebuild offer skips content-less chapter dirs
 *
 * Maps to AC-05, AC-06, AC-15, AC-16, AC-17, AC-18, AC-23, AC-25.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildDashboard,
  renderDashboard,
  parseIntent,
  addGoal,
  setGoalStatus,
  rebuildRegistry,
} from '../lib/hub.js';
import { ingest } from '../lib/ingest.js';
import {
  resolvePath,
  readMarkdown,
  writeMarkdownAtomic,
  acquireLock,
  releaseLock,
  initBrain,
} from '../lib/brain.js';
import { parseRegistry } from '../lib/registry.js';
import { parseGoals } from '../lib/goals.js';
import { createActiveSession } from '../lib/active-session.js';
import { createSessionLog } from '../lib/session-log.js';
import { createTestResults } from '../lib/test-results.js';
import {
  saveProfile,
  serializeProfile,
  DEFAULT_PROFILE,
  PROFILE_FILENAME,
} from '../lib/personality.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');
const SAMPLE_PDF = path.join(FIXTURES, 'sample.pdf');

const SUBJECT = 'Marketing';
const COURSE = 'Principles-of-Marketing-Dr-Ahmed';
const CHAPTER = 'ch01-introduction';

let tmpRoot;
let brainPath;
let inbox;

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'hub-test-'));
  brainPath = path.join(tmpRoot, 'Brain');
  inbox = path.join(tmpRoot, 'inbox');
  await fsp.mkdir(inbox, { recursive: true });
});

afterEach(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function classify(chapter = CHAPTER, subject = SUBJECT, course = COURSE) {
  return { subject, course, chapter };
}

async function stage(srcAbs, destName) {
  const dest = path.join(inbox, destName);
  await fsp.copyFile(srcAbs, dest);
  return dest;
}

/** Drive the REAL ingest pipeline so the Hub reads REAL Brain data. */
async function ingestPdf(opts = {}) {
  const chapter = opts.chapter || CHAPTER;
  const pdf = await stage(SAMPLE_PDF, `${chapter}.pdf`);
  const res = await ingest({
    basePath: brainPath,
    files: [pdf],
    classification: classify(
      chapter,
      opts.subject || SUBJECT,
      opts.course || COURSE,
    ),
    overwriteConfirmed: false,
    goal: opts.goal || null,
  });
  expect(res.ok).toBe(true);
  expect(res.status).toBe('success');
  return res;
}


function chapterDir(chapter = CHAPTER, subject = SUBJECT, course = COURSE) {
  return resolvePath(brainPath, subject, course, chapter);
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

// ─── Empty Brain (AC-23) ────────────────────────────────────────────────────

describe('buildDashboard — empty Brain (AC-23)', () => {
  it('no Brain dir at all → welcome model, never throws', async () => {
    let model;
    await expect(
      (async () => {
        model = await buildDashboard(brainPath);
      })(),
    ).resolves.not.toThrow();
    expect(model.kind).toBe('welcome');
    expect(model.activeSession).toBeNull();
    expect(model.goals).toEqual([]);
    expect(model.chapters).toEqual([]);
  });

  it('Brain dir exists but no registry.md → welcome model', async () => {
    await initBrain(brainPath);
    const model = await buildDashboard(brainPath);
    expect(model.kind).toBe('welcome');
  });

  it('welcome renders the "Drop your study files" prompt, no emoji, ≤80 cols', async () => {
    const model = await buildDashboard(brainPath);
    const out = renderDashboard(model);
    expect(out).toContain('Study Assistant');
    expect(out.toLowerCase()).toContain('drop your study files');
    expect(out).not.toMatch(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    for (const line of out.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });
});

// ─── Unguided: chapters but no goals (AC-18) ────────────────────────────────

describe('buildDashboard — unguided (chapters, no goals) (AC-18)', () => {
  it('shows chapters with progress and marks unguided', async () => {
    await ingestPdf(); // real ingest, no goal → unguided
    const model = await buildDashboard(brainPath);
    expect(model.kind).toBe('unguided');
    expect(model.goals).toEqual([]);
    expect(model.chapters.length).toBe(1);
    const ch = model.chapters[0];
    expect(ch.chapter).toBe(CHAPTER);
    expect(ch.subject).toBe(SUBJECT);
    expect(ch.course).toBe(COURSE);
    expect(ch.totalUnits).toBe(4); // sample.pdf → 4 units
    expect(ch.completeUnits).toBe(0); // fresh ingest → all pending
    expect(ch.started).toBe(false);
  });

  it('renders chapter progress bars, suggests creating a goal, ≤80 cols', async () => {
    await ingestPdf();
    const model = await buildDashboard(brainPath);
    const out = renderDashboard(model);
    expect(out).toContain(CHAPTER);
    expect(out).toMatch(/\[#*-*\]/); // a progress bar
    expect(out.toLowerCase()).toContain('goal');
    for (const line of out.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });

  it('registry with multiple subjects → all displayed (AC-19 isolation)', async () => {
    // Two DISTINCT subjects in the registry. Both ingests use the real
    // pipeline; we drive the PDF fixture for both (the PPTX path has a
    // pre-existing officeparser flake under vitest's *parallel-worker*
    // contention — exercised independently by tests/ingest.test.js AC-02 —
    // and it is irrelevant to what this test asserts, which is purely that
    // the Hub surfaces *every registry subject*, not any PPTX-specific
    // behaviour).
    await ingestPdf({ chapter: CHAPTER, subject: SUBJECT, course: COURSE });
    await ingestPdf({
      chapter: 'ch01-intro',
      subject: 'Finance',
      course: 'Financial-Accounting-Dr-Smith',
    });
    const model = await buildDashboard(brainPath);
    const subjects = new Set(model.chapters.map((c) => c.subject));
    expect(subjects.has('Marketing')).toBe(true);
    expect(subjects.has('Finance')).toBe(true);
    expect(model.chapters.length).toBe(2);
  });
});

// ─── Registry-visibility contract (#1 from Task 5) ──────────────────────────

describe('buildDashboard — registry is authoritative for visibility (contract #1)', () => {
  it('a chapter dir present on disk but ABSENT from registry.md is NOT listed', async () => {
    await ingestPdf(); // ch01 is real + in registry

    // Simulate an aborted/in-progress import: a chapter dir that exists on
    // disk containing only .importing/ and is NOT in registry.md. scanBrain
    // would still enumerate it; the Hub must NOT list it.
    const ghost = resolvePath(brainPath, SUBJECT, COURSE, 'ch99-aborted');
    await fsp.mkdir(path.join(ghost, '.importing'), { recursive: true });
    await fsp.writeFile(
      path.join(ghost, '.importing', 'partial.md'),
      'incomplete',
    );

    const model = await buildDashboard(brainPath);
    const slugs = model.chapters.map((c) => c.chapter);
    expect(slugs).toContain(CHAPTER);
    expect(slugs).not.toContain('ch99-aborted');
  });

  it('does not route to a chapter that is not in registry.md', async () => {
    await ingestPdf();
    const model = await buildDashboard(brainPath);
    const intent = parseIntent('study ch99-not-real', model);
    expect(intent.action).toBe('unknown');
    expect(intent.chapter).toBeUndefined();
  });
});

// ─── Active session prioritized (AC-15/16 support) ──────────────────────────

describe('buildDashboard — active session prioritized', () => {
  it('active-session.md in a registered chapter → resume model with chapter+unit', async () => {
    await ingestPdf();
    const as = createActiveSession(
      CHAPTER,
      '02-the-marketing-mix',
      'checkpoint',
      [
        {
          format: 'MC',
          text: 'Q?',
          options: ['A) x', 'B) y'],
          answer: 'A',
          status: 'unanswered',
        },
      ],
    );
    await writeMarkdownAtomic(path.join(chapterDir(), 'active-session.md'), as);

    const model = await buildDashboard(brainPath);
    expect(model.kind).toBe('resume');
    expect(model.activeSession).not.toBeNull();
    expect(model.activeSession.chapter).toBe(CHAPTER);
    expect(model.activeSession.unit).toBe('02-the-marketing-mix');
    expect(model.activeSession.subject).toBe(SUBJECT);
    expect(model.activeSession.course).toBe(COURSE);
    expect(model.activeSession.chapterPath).toBe(chapterDir());
  });

  it('resume model renders "You were mid-unit on ... Resume?"', async () => {
    await ingestPdf();
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'active-session.md'),
      createActiveSession(CHAPTER, '01-what-is-marketing', 'explain', []),
    );
    const model = await buildDashboard(brainPath);
    const out = renderDashboard(model);
    expect(out.toLowerCase()).toContain('resume');
    expect(out).toContain(CHAPTER);
  });

  it('an active-session.md in an UNregistered chapter dir is ignored', async () => {
    await ingestPdf();
    // ghost chapter not in registry, but with an active-session.md
    const ghost = resolvePath(brainPath, SUBJECT, COURSE, 'ch88-ghost');
    await fsp.mkdir(ghost, { recursive: true });
    await fsp.writeFile(
      path.join(ghost, 'active-session.md'),
      createActiveSession('ch88-ghost', '01-x', 'explain', []),
    );
    const model = await buildDashboard(brainPath);
    // ch01 has no active session; ghost is invisible → not a resume dashboard
    expect(model.kind).not.toBe('resume');
    expect(model.activeSession).toBeNull();
  });

  it('active session resume takes priority over goals', async () => {
    await ingestPdf({
      goal: { name: 'Midterm', date: '2026-06-01', status: 'active' },
    });
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'active-session.md'),
      createActiveSession(CHAPTER, '03-market-environment', 'evaluate', []),
    );
    const model = await buildDashboard(brainPath);
    expect(model.kind).toBe('resume');
    expect(model.activeSession.unit).toBe('03-market-environment');
  });
});

// ─── Active goals sorted by deadline (AC-05) + progress (AC-17) ─────────────

describe('buildDashboard — active goals sorted by deadline (AC-05, AC-17)', () => {
  it('goals sorted by deadline ascending; nearest deadline first', async () => {
    await ingestPdf({
      goal: { name: 'Final Exam', date: '2026-07-15', status: 'active' },
    });
    // Add an earlier-deadline goal to the same course goals.md.
    const add = await addGoal(brainPath, SUBJECT, COURSE, {
      name: 'Midterm',
      date: '2026-06-01',
      chapters: [CHAPTER],
      status: 'active',
    });
    expect(add.ok).toBe(true);

    const model = await buildDashboard(brainPath);
    expect(model.kind).toBe('goals');
    expect(model.goals.length).toBe(2);
    expect(model.goals[0].name).toBe('Midterm'); // 2026-06-01
    expect(model.goals[1].name).toBe('Final Exam'); // 2026-07-15
    expect(model.goals[0].daysUntil).toBeTypeOf('number');
  });

  it('goal progress aggregated from progress.md + latest test-*.md ON READ', async () => {
    await ingestPdf({
      goal: { name: 'Midterm', date: '2026-06-01', status: 'active' },
    });

    // Write a test results file into the chapter's tests/ dir (as Test would).
    const tr = createTestResults({
      chapter: CHAPTER,
      date: '2026-05-18',
      pass1: {
        score: '14/20',
        percent: 70,
        time: '~18 minutes',
        perUnit: [
          { slug: '01-a', score: '5/5', percent: 100, weak: false },
          { slug: '02-b', score: '3/5', percent: 60, weak: true },
        ],
        questionDetail: [],
      },
      pass2: null,
      finalAssessment: {
        adjustedScore: '78%',
        adjustedPercent: 78,
        weakAreas: 'b',
        recommendation: 'Review b',
      },
    });
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'tests', 'test-20260518-101010.md'),
      tr,
    );
    // A later test result — Hub must pick the LATEST by filename.
    const tr2 = createTestResults({
      chapter: CHAPTER,
      date: '2026-05-20',
      pass1: {
        score: '18/20',
        percent: 90,
        time: '~15 minutes',
        perUnit: [{ slug: '01-a', score: '9/10', percent: 90, weak: false }],
        questionDetail: [],
      },
      pass2: null,
      finalAssessment: {
        adjustedScore: '90%',
        adjustedPercent: 90,
        weakAreas: 'none',
        recommendation: 'Ready',
      },
    });
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'tests', 'test-20260520-090000.md'),
      tr2,
    );

    const model = await buildDashboard(brainPath);
    const goal = model.goals.find((g) => g.name === 'Midterm');
    expect(goal).toBeDefined();
    expect(goal.chapters).toHaveLength(1);
    const cp = goal.chapters[0];
    expect(cp.chapter).toBe(CHAPTER);
    expect(cp.totalUnits).toBe(4);
    expect(cp.completeUnits).toBe(0);
    // latest test (2026-05-20) wins, not the earlier one
    expect(cp.lastTestPercent).toBe(90);
    expect(cp.lastTestDate).toBe('2026-05-20');
    // aggregate exposed at the goal level too
    expect(goal.aggregate.totalUnits).toBe(4);
    expect(goal.aggregate.completeUnits).toBe(0);
  });

  it('goal referencing a missing chapter → surfaced, not crashed', async () => {
    await ingestPdf({
      goal: {
        name: 'Midterm',
        date: '2026-06-01',
        status: 'active',
        chapters: [CHAPTER, 'ch77-does-not-exist'],
      },
    });
    const model = await buildDashboard(brainPath);
    const goal = model.goals.find((g) => g.name === 'Midterm');
    expect(goal.missingChapters).toContain('ch77-does-not-exist');
    // present chapter still aggregated
    expect(goal.chapters.some((c) => c.chapter === CHAPTER)).toBe(true);
  });

  it('renders goals sorted, with per-goal progress, ≤80 cols, no emoji', async () => {
    await ingestPdf({
      goal: { name: 'Marketing Midterm', date: '2026-06-01', status: 'active' },
    });
    const model = await buildDashboard(brainPath);
    const out = renderDashboard(model);
    expect(out).toContain('Marketing Midterm');
    expect(out).toMatch(/\d+ days|today|overdue/i);
    expect(out).not.toMatch(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    for (const line of out.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });

  it('completed/closed goals are excluded from the active goals dashboard', async () => {
    await ingestPdf({
      goal: { name: 'Old Goal', date: '2026-06-01', status: 'completed' },
    });
    const model = await buildDashboard(brainPath);
    // The only goal is completed → fall back to unguided chapter view.
    expect(model.kind).toBe('unguided');
    expect(model.goals).toEqual([]);
  });
});

// ─── Intent parsing / routing (AC-06) ───────────────────────────────────────

describe('parseIntent — routing decisions (AC-06)', () => {
  let model;
  beforeEach(async () => {
    await ingestPdf();
    model = await buildDashboard(brainPath);
  });

  it('file paths → ingest', () => {
    const i = parseIntent('C:\\Users\\me\\slides.pdf', model);
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual(['C:\\Users\\me\\slides.pdf']);
  });

  it('multiple file paths and .pptx → ingest with all files', () => {
    const i = parseIntent('please import /tmp/a.pdf and /tmp/b.pptx', model);
    expect(i.action).toBe('ingest');
    expect(i.files.sort()).toEqual(['/tmp/a.pdf', '/tmp/b.pptx']);
  });

  // ── review fix: robust file-path detection (spaces, quotes, anchoring) ──

  it('unquoted path with spaces is preserved, not truncated', () => {
    const i = parseIntent('./docs/My Notes.pptx', model);
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual(['./docs/My Notes.pptx']);
  });

  it('unquoted spaced path embedded after a verb keeps the full path', () => {
    const i = parseIntent('ingest ./Lecture 1.pdf', model);
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual(['./Lecture 1.pdf']);
  });

  it('double-quoted path with spaces → captured verbatim without quotes', () => {
    const i = parseIntent('import "C:\\My Files\\Week 3 Slides.pptx"', model);
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual(['C:\\My Files\\Week 3 Slides.pptx']);
  });

  it('single-quoted path with spaces → captured verbatim without quotes', () => {
    const i = parseIntent("'./docs/My Notes.pdf'", model);
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual(['./docs/My Notes.pdf']);
  });

  it('two paths in one input (quoted + unquoted) → both intact, in order', () => {
    const i = parseIntent('"a b.pdf" ./c d.pptx', model);
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual(['a b.pdf', './c d.pptx']);
  });

  it('comma-separated mixed quoted/unquoted paths → all intact, in order', () => {
    const i = parseIntent(
      'use "/tmp/My Deck.pptx", ./reports/Q1 Summary.pdf',
      model,
    );
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual([
      '/tmp/My Deck.pptx',
      './reports/Q1 Summary.pdf',
    ]);
  });

  it('archive.pdf.bak is NOT treated as a file (extension not terminal)', () => {
    const i = parseIntent('archive.pdf.bak', model);
    expect(i.action).not.toBe('ingest');
    expect(i.files).toBeUndefined();
  });

  it('a .pdf.bak token mixed with prose does not yield an ingest', () => {
    const i = parseIntent('what about old/archive.pptx.bak here', model);
    expect(i.action).not.toBe('ingest');
  });

  it('regression: plain no-space path still routes to ingest', () => {
    const i = parseIntent('./fixtures/sample.pdf', model);
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual(['./fixtures/sample.pdf']);
  });

  it('regression: a real terminal .pdf next to a .pdf.bak is the only match', () => {
    const i = parseIntent('./real slides.pdf not archive.pdf.zip', model);
    expect(i.action).toBe('ingest');
    expect(i.files).toEqual(['./real slides.pdf']);
  });

  it('"study ch01-introduction" → learn with chapter context', () => {
    const i = parseIntent('study ch01-introduction', model);
    expect(i.action).toBe('learn');
    expect(i.chapter).toBe(CHAPTER);
    expect(i.subject).toBe(SUBJECT);
    expect(i.course).toBe(COURSE);
    expect(i.chapterPath).toBe(chapterDir());
  });

  it('"test ch01-introduction" → test with chapter context', () => {
    const i = parseIntent('test ch01-introduction', model);
    expect(i.action).toBe('test');
    expect(i.chapter).toBe(CHAPTER);
    expect(i.chapterPath).toBe(chapterDir());
  });

  it('"new goal" → new-goal', () => {
    expect(parseIntent('new goal', model).action).toBe('new-goal');
    expect(parseIntent('I want to add a new goal', model).action).toBe(
      'new-goal',
    );
  });

  it('"manage goals" → manage-goals', () => {
    expect(parseIntent('manage goals', model).action).toBe('manage-goals');
  });

  it('bare menu number resolves against the rendered menu', () => {
    // Menu item 1 on an unguided board = "Continue/Start <chapter>".
    const i = parseIntent('1', model);
    expect(['learn', 'test', 'ingest', 'new-goal', 'manage-goals']).toContain(
      i.action,
    );
    expect(i.menuIndex).toBe(1);
  });

  it('chapter match is case-insensitive and tolerant of extra words', () => {
    const i = parseIntent('Study CH01-Introduction please', model);
    expect(i.action).toBe('learn');
    expect(i.chapter).toBe(CHAPTER);
  });

  it('unrecognized input → unknown (no crash)', () => {
    const i = parseIntent('asdfqwerty', model);
    expect(i.action).toBe('unknown');
  });

  it('resume model: "resume"/"yes" → resume action with active-session context', async () => {
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'active-session.md'),
      createActiveSession(CHAPTER, '02-the-marketing-mix', 'checkpoint', []),
    );
    const rm = await buildDashboard(brainPath);
    const i = parseIntent('resume', rm);
    expect(i.action).toBe('resume');
    expect(i.chapter).toBe(CHAPTER);
    expect(i.unit).toBe('02-the-marketing-mix');
    expect(i.chapterPath).toBe(chapterDir());
  });

  it('menu number 1 on a resume board → resume', async () => {
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'active-session.md'),
      createActiveSession(CHAPTER, '01-what-is-marketing', 'explain', []),
    );
    const rm = await buildDashboard(brainPath);
    const i = parseIntent('1', rm);
    expect(i.action).toBe('resume');
  });
});

// ─── Goal lifecycle (AC-17) + lock (AC-25) ──────────────────────────────────

describe('goal lifecycle: create → progress → close (AC-17)', () => {
  it('addGoal creates goals.md (seeds H1) and parseGoals recovers it', async () => {
    await ingestPdf(); // unguided: no goals.md yet
    const goalsPath = resolvePath(brainPath, SUBJECT, COURSE, 'goals.md');
    expect(await exists(goalsPath)).toBe(false);

    const res = await addGoal(brainPath, SUBJECT, COURSE, {
      name: 'Midterm Exam',
      date: '2026-06-01',
      chapters: [CHAPTER],
      status: 'active',
      notes: 'Focus on the 4Ps',
    });
    expect(res.ok).toBe(true);

    const content = await readMarkdown(goalsPath);
    expect(content).not.toBeNull();
    expect(content).not.toContain('\r'); // LF-only on disk
    const { data, errors } = parseGoals(content);
    expect(errors).toEqual([]);
    expect(data.course).toBe(COURSE);
    expect(data.goals).toHaveLength(1);
    expect(data.goals[0].name).toBe('Midterm Exam');
    expect(data.goals[0].status).toBe('active');
    expect(data.goals[0].chapters).toEqual([CHAPTER]);
  });

  it('addGoal appends to an existing goals.md without losing prior goals', async () => {
    await ingestPdf({
      goal: { name: 'Final Exam', date: '2026-07-15', status: 'active' },
    });
    const res = await addGoal(brainPath, SUBJECT, COURSE, {
      name: 'Midterm Exam',
      date: '2026-06-01',
      chapters: [CHAPTER],
      status: 'active',
    });
    expect(res.ok).toBe(true);
    const { data } = parseGoals(
      await readMarkdown(resolvePath(brainPath, SUBJECT, COURSE, 'goals.md')),
    );
    const names = data.goals.map((g) => g.name).sort();
    expect(names).toEqual(['Final Exam', 'Midterm Exam']);
  });

  it('full lifecycle: create → dashboard shows progress → close → status changes', async () => {
    await ingestPdf();
    // create
    expect(
      (
        await addGoal(brainPath, SUBJECT, COURSE, {
          name: 'Midterm Exam',
          date: '2026-06-01',
          chapters: [CHAPTER],
          status: 'active',
        })
      ).ok,
    ).toBe(true);

    // progress visible on the dashboard, computed from progress.md (+ tests)
    let model = await buildDashboard(brainPath);
    let goal = model.goals.find((g) => g.name === 'Midterm Exam');
    expect(goal).toBeDefined();
    expect(goal.status).toBe('active');
    expect(goal.aggregate.totalUnits).toBe(4);
    expect(goal.aggregate.completeUnits).toBe(0);

    // close it
    const close = await setGoalStatus(
      brainPath,
      SUBJECT,
      COURSE,
      'Midterm Exam',
      'closed',
    );
    expect(close.ok).toBe(true);

    // status changed on disk
    const { data } = parseGoals(
      await readMarkdown(resolvePath(brainPath, SUBJECT, COURSE, 'goals.md')),
    );
    expect(data.goals.find((g) => g.name === 'Midterm Exam').status).toBe(
      'closed',
    );

    // closed goal no longer drives the active goals dashboard
    model = await buildDashboard(brainPath);
    expect(model.goals.find((g) => g.name === 'Midterm Exam')).toBeUndefined();
    expect(model.kind).toBe('unguided');
  });

  it('manage-goals listing surfaces all goals incl. completed/closed', async () => {
    await ingestPdf({
      goal: { name: 'G1', date: '2026-06-01', status: 'active' },
    });
    await addGoal(brainPath, SUBJECT, COURSE, {
      name: 'G2',
      date: '2026-07-01',
      chapters: [CHAPTER],
      status: 'completed',
    });
    const model = await buildDashboard(brainPath);
    // The manage view is derived from model.allGoals (unfiltered by status).
    const names = model.allGoals.map((g) => g.name).sort();
    expect(names).toEqual(['G1', 'G2']);
  });
});

describe('goal writes require the lock (AC-25)', () => {
  it('addGoal refuses & writes NOTHING when a fresh lock is held by another session', async () => {
    await ingestPdf();
    const goalsPath = resolvePath(brainPath, SUBJECT, COURSE, 'goals.md');

    // Another session holds a fresh lock.
    const other = await acquireLock(brainPath, 'learn', CHAPTER);
    expect(other.success).toBe(true);
    try {
      const res = await addGoal(brainPath, SUBJECT, COURSE, {
        name: 'Should Not Write',
        date: '2026-06-01',
        chapters: [CHAPTER],
        status: 'active',
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toMatch(/another session is active/i);
      // NOTHING written
      expect(await exists(goalsPath)).toBe(false);
    } finally {
      await releaseLock(brainPath, other.ownerId);
    }
  });

  it('setGoalStatus refuses when a fresh lock is held by another session', async () => {
    await ingestPdf({
      goal: { name: 'G1', date: '2026-06-01', status: 'active' },
    });
    const goalsPath = resolvePath(brainPath, SUBJECT, COURSE, 'goals.md');
    const before = await readMarkdown(goalsPath);

    const other = await acquireLock(brainPath, 'test', CHAPTER);
    expect(other.success).toBe(true);
    try {
      const res = await setGoalStatus(
        brainPath,
        SUBJECT,
        COURSE,
        'G1',
        'closed',
      );
      expect(res.ok).toBe(false);
      expect(res.reason).toMatch(/another session is active/i);
      // goals.md unchanged
      expect(await readMarkdown(goalsPath)).toBe(before);
    } finally {
      await releaseLock(brainPath, other.ownerId);
    }
  });

  it('after the other session releases, the goal write succeeds (lock freed in finally)', async () => {
    await ingestPdf();
    const other = await acquireLock(brainPath, 'learn', CHAPTER);
    await releaseLock(brainPath, other.ownerId); // released

    const res = await addGoal(brainPath, SUBJECT, COURSE, {
      name: 'Now OK',
      date: '2026-06-01',
      chapters: [CHAPTER],
      status: 'active',
    });
    expect(res.ok).toBe(true);

    // And a subsequent write also succeeds → proves addGoal released its own
    // lock in a finally (no self-deadlock).
    const res2 = await setGoalStatus(
      brainPath,
      SUBJECT,
      COURSE,
      'Now OK',
      'completed',
    );
    expect(res2.ok).toBe(true);
  });
});

// ─── Corrupt registry → rebuild (contract #2) ───────────────────────────────

describe('corrupt registry.md → rebuild (Spec §5.3, contract #2)', () => {
  it('buildDashboard surfaces a corrupt registry instead of crashing', async () => {
    await ingestPdf();
    await writeMarkdownAtomic(
      resolvePath(brainPath, 'registry.md'),
      'this is not a valid registry at all\n',
    );
    const model = await buildDashboard(brainPath);
    expect(model.kind).toBe('corrupt-registry');
    expect(model.registryError).toBe(true);
  });

  it('rebuildRegistry scans disk and INCLUDES only chapters with real content', async () => {
    await ingestPdf(); // ch01 has units/ + progress.md (real content)

    // An aborted ingest: chapter dir whose only child is .importing/
    const aborted = resolvePath(brainPath, SUBJECT, COURSE, 'ch02-aborted');
    await fsp.mkdir(path.join(aborted, '.importing'), { recursive: true });
    await fsp.writeFile(path.join(aborted, '.importing', 'x.md'), 'partial');

    // A .backup-* sibling (must never be resurrected as a chapter)
    const backup = resolvePath(
      brainPath,
      SUBJECT,
      COURSE,
      '.backup-20260101-000000',
    );
    await fsp.mkdir(backup, { recursive: true });

    // Corrupt the registry, then rebuild.
    await writeMarkdownAtomic(resolvePath(brainPath, 'registry.md'), 'garbage\n');

    const res = await rebuildRegistry(brainPath);
    expect(res.ok).toBe(true);

    const rebuilt = await readMarkdown(resolvePath(brainPath, 'registry.md'));
    const { data, errors } = parseRegistry(rebuilt);
    expect(errors).toEqual([]);
    const entry = data.entries.find((e) => e.course === COURSE);
    expect(entry).toBeDefined();
    expect(entry.chapters).toContain(CHAPTER);
    // the .importing/-only dir and the .backup-* dir are NOT resurrected
    expect(entry.chapters).not.toContain('ch02-aborted');
    expect(entry.chapters).not.toContain('.backup-20260101-000000');
  });

  it('after rebuild, the dashboard lists the real chapter again', async () => {
    await ingestPdf();
    await writeMarkdownAtomic(resolvePath(brainPath, 'registry.md'), 'broken\n');
    await rebuildRegistry(brainPath);
    const model = await buildDashboard(brainPath);
    expect(model.kind).not.toBe('corrupt-registry');
    expect(model.chapters.map((c) => c.chapter)).toContain(CHAPTER);
  });

  it('rebuildRegistry refuses when a fresh lock is held by another session', async () => {
    await ingestPdf();
    await writeMarkdownAtomic(resolvePath(brainPath, 'registry.md'), 'broken\n');
    const before = await readMarkdown(resolvePath(brainPath, 'registry.md'));

    const other = await acquireLock(brainPath, 'learn', CHAPTER);
    try {
      const res = await rebuildRegistry(brainPath);
      expect(res.ok).toBe(false);
      expect(res.reason).toMatch(/another session is active/i);
      // registry.md untouched
      expect(await readMarkdown(resolvePath(brainPath, 'registry.md'))).toBe(
        before,
      );
    } finally {
      await releaseLock(brainPath, other.ownerId);
    }
  });
});

// ─── "last session" display from sessions/ ──────────────────────────────────

describe('buildDashboard — last-session enrichment from sessions/', () => {
  it('reads the latest sessions/session-*.md and exposes lastStudied on the chapter', async () => {
    await ingestPdf();
    const s1 = createSessionLog({
      date: '2026-05-16',
      goal: 'none',
      chapter: CHAPTER,
      duration: '~20 minutes',
      unitsCovered: [{ slug: '01-a', status: 'complete' }],
      conceptsFlagged: 'none',
      checkpointScores: [{ unit: 'Unit 01', score: '4/4' }],
      nextUp: '02-b',
    });
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'sessions', 'session-20260516-101010.md'),
      s1,
    );
    const s2 = createSessionLog({
      date: '2026-05-17',
      goal: 'none',
      chapter: CHAPTER,
      duration: '~12 minutes',
      unitsCovered: [{ slug: '02-b', status: 'complete' }],
      conceptsFlagged: 'none',
      checkpointScores: [{ unit: 'Unit 02', score: '3/4' }],
      nextUp: '03-c',
    });
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'sessions', 'session-20260517-090000.md'),
      s2,
    );

    const model = await buildDashboard(brainPath);
    const ch = model.chapters.find((c) => c.chapter === CHAPTER);
    expect(ch.lastStudied).toBe('2026-05-17'); // the LATEST session wins
  });

  it('chapter with no sessions/ → lastStudied null, no crash', async () => {
    await ingestPdf();
    const model = await buildDashboard(brainPath);
    const ch = model.chapters.find((c) => c.chapter === CHAPTER);
    expect(ch.lastStudied).toBeNull();
  });
});

// ─── Hub does not reimplement parsers/lock/ingest ───────────────────────────

describe('Hub integration boundaries', () => {
  it('buildDashboard reflects REAL ingest output (drove lib/ingest.js)', async () => {
    const res = await ingestPdf();
    const model = await buildDashboard(brainPath);
    const ch = model.chapters.find((c) => c.chapter === CHAPTER);
    // unit count comes from the real progress.md the real pipeline wrote
    expect(ch.totalUnits).toBe(res.unitCount);
  });
});

// ─── v2 Personality integration ────────────────────────────────────────────

/**
 * Create a test profile in the Brain directory using saveProfile.
 * Returns the saved profile object.
 */
async function createTestProfile(bp, overrides = {}) {
  const profile = {
    agentName: overrides.agentName || 'Aria',
    userNickname: overrides.userNickname || 'Habiba',
    traits: overrides.traits || ['encouraging'],
    coreReactions: {
      ...DEFAULT_PROFILE.coreReactions,
      ...(overrides.coreReactions || {}),
    },
    studyStyle: {
      ...DEFAULT_PROFILE.studyStyle,
      enabledTechniques: [...DEFAULT_PROFILE.studyStyle.enabledTechniques],
      disabledTechniques: [...DEFAULT_PROFILE.studyStyle.disabledTechniques],
      ...(overrides.studyStyle || {}),
    },
    rewards: {
      ...DEFAULT_PROFILE.rewards,
      unlocked: [...(DEFAULT_PROFILE.rewards.unlocked || [])],
      ...(overrides.rewards || {}),
    },
    created: overrides.created || '2026-05-01',
  };
  const res = await saveProfile(bp, profile);
  expect(res.ok).toBe(true);
  return profile;
}

describe('buildDashboard — corrupt profile.md (AC-34 Hub layer)', () => {
  it('corrupt profile.md does NOT throw, model has profileError=parse-error', async () => {
    await ingestPdf();
    // Write a corrupt profile.md (no valid H1)
    await writeMarkdownAtomic(
      resolvePath(brainPath, PROFILE_FILENAME),
      'this is garbage, not a profile\n',
    );

    let model;
    await expect(
      (async () => {
        model = await buildDashboard(brainPath);
      })(),
    ).resolves.not.toThrow();

    expect(model.profileError).toBe('parse-error');
    expect(model.profile).toBeNull();
    // Dashboard still works — chapters are present
    expect(model.chapters.length).toBeGreaterThan(0);
  });
});

describe('parseIntent — review action (AC-42)', () => {
  let model;
  beforeEach(async () => {
    await ingestPdf();
    model = await buildDashboard(brainPath);
  });

  it('"review" → action=review', () => {
    const i = parseIntent('review', model);
    expect(i.action).toBe('review');
  });

  it('"review concepts" → action=review', () => {
    const i = parseIntent('review concepts', model);
    expect(i.action).toBe('review');
  });

  it('"spaced repetition" → action=review', () => {
    const i = parseIntent('spaced repetition', model);
    expect(i.action).toBe('review');
  });

  it('"review ch01-introduction" still routes to learn (chapter takes priority)', () => {
    // "review <chapter>" should still route to learn for that chapter, because
    // (3a) only matches bare "review" / "review concepts" / "spaced repetition"
    const i = parseIntent('review ch01-introduction', model);
    expect(i.action).toBe('learn');
    expect(i.chapter).toBe(CHAPTER);
  });
});

describe('parseIntent — edit-profile action', () => {
  let model;
  beforeEach(async () => {
    await ingestPdf();
    model = await buildDashboard(brainPath);
  });

  it('"edit profile" → action=edit-profile', () => {
    expect(parseIntent('edit profile', model).action).toBe('edit-profile');
  });

  it('"change settings" → action=edit-profile', () => {
    expect(parseIntent('change settings', model).action).toBe('edit-profile');
  });

  it('"change personality" → action=edit-profile', () => {
    expect(parseIntent('change personality', model).action).toBe('edit-profile');
  });

  it('"rename" → action=edit-profile', () => {
    expect(parseIntent('rename', model).action).toBe('edit-profile');
  });
});

describe('renderDashboard — profile greeting (AC-45)', () => {
  it('dashboard with profile includes agent name in greeting, <=80 cols, no emoji', async () => {
    await ingestPdf();
    await createTestProfile(brainPath, {
      agentName: 'Aria',
      userNickname: 'Habiba',
      traits: ['encouraging'],
    });

    const model = await buildDashboard(brainPath);
    expect(model.profile).not.toBeNull();
    expect(model.profile.agentName).toBe('Aria');

    const out = renderDashboard(model);

    // Agent name appears in the greeting line
    expect(out).toContain('Aria here.');

    // No emoji (same test as v1)
    expect(out).not.toMatch(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);

    // Every line <= 80 cols
    for (const line of out.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });

  it('dashboard with sarcastic profile uses sarcastic greeting', async () => {
    await ingestPdf();
    await createTestProfile(brainPath, {
      agentName: 'Snark',
      traits: ['sarcastic-funny'],
    });
    const model = await buildDashboard(brainPath);
    const out = renderDashboard(model);
    expect(out).toContain('Snark here.');
  });
});

describe('buildDashboard — degraded tracker (AC-53 Hub layer)', () => {
  it('active-goal chapter with degraded tracker → reviewsDue includes degraded:true', async () => {
    await ingestPdf({
      goal: { name: 'Midterm', date: '2026-06-01', status: 'active' },
    });
    await createTestProfile(brainPath);

    // Write a concept-tracker.md with >50% skipped lines (degraded)
    const trackerContent = [
      '# Concept Tracker — ch01-introduction',
      '',
      '## 01-what-is-marketing',
      // 1 valid concept line
      '- marketing-mix — last: 2025-01-01T10:00 — next: 2025-01-01T10:00 — interval: 1 — ease: 2.5 — scores: 0.8 — status: reviewing',
      // 3 garbage lines (skipped) → 3/4 = 75% skipped → degraded
      'garbage line one',
      'garbage line two',
      'garbage line three',
      '',
    ].join('\n');
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'concept-tracker.md'),
      trackerContent,
    );

    const model = await buildDashboard(brainPath);
    // The chapter should appear in reviewsDue with degraded=true
    const rd = model.reviewsDue.find((r) => r.chapter === CHAPTER);
    expect(rd).toBeDefined();
    expect(rd.degraded).toBe(true);
    expect(rd.count).toBeGreaterThan(0);

    // renderDashboard surfaces the warning
    const out = renderDashboard(model);
    expect(out).toContain(`Some review data in ${CHAPTER} needs repair`);
  });

  it('healthy tracker with due concepts → degraded=false', async () => {
    await ingestPdf({
      goal: { name: 'Midterm', date: '2026-06-01', status: 'active' },
    });
    await createTestProfile(brainPath);

    // Write a clean concept-tracker.md with a due concept (nextReview in the past)
    const trackerContent = [
      '# Concept Tracker — ch01-introduction',
      '',
      '## 01-what-is-marketing',
      '- marketing-mix — last: 2025-01-01T10:00 — next: 2025-01-02T10:00 — interval: 1 — ease: 2.5 — scores: 0.8 — status: reviewing',
      '- target-market — last: 2025-01-01T10:00 — next: 2025-01-03T10:00 — interval: 2 — ease: 2.5 — scores: 0.7 — status: learning',
      '',
    ].join('\n');
    await writeMarkdownAtomic(
      path.join(chapterDir(), 'concept-tracker.md'),
      trackerContent,
    );

    const model = await buildDashboard(brainPath);
    const rd = model.reviewsDue.find((r) => r.chapter === CHAPTER);
    expect(rd).toBeDefined();
    expect(rd.degraded).toBe(false);
    expect(rd.count).toBe(2);

    // renderDashboard shows review nudge but NOT degraded warning
    const out = renderDashboard(model);
    expect(out).toContain(`concepts due for review in ${CHAPTER}`);
    expect(out).not.toContain('needs repair');
  });
});

describe('buildDashboard — existing Brain + no profile (AC-63)', () => {
  it('registry exists but no profile.md → profileError=missing (migration trigger)', async () => {
    await ingestPdf(); // creates registry.md but no profile.md
    const model = await buildDashboard(brainPath);
    expect(model.profileError).toBe('missing');
    expect(model.profile).toBeNull();
    // Dashboard still works
    expect(model.kind).not.toBe('welcome');
    expect(model.chapters.length).toBeGreaterThan(0);
  });
});

describe('buildDashboard — v1 compat: skipOnboarding (AC-46)', () => {
  it('skipOnboarding=true and no profile → v1 dashboard renders correctly, no personality', async () => {
    await ingestPdf();
    // No profile.md exists — but skipOnboarding suppresses the error
    const model = await buildDashboard(brainPath, { skipOnboarding: true });

    // profileError should be null (suppressed), not 'missing'
    expect(model.profileError).toBeNull();
    expect(model.profile).toBeNull();

    // Dashboard still works in v1 mode
    expect(model.kind).not.toBe('welcome');
    expect(model.chapters.length).toBeGreaterThan(0);

    // Render produces v1-style output (no greeting, no streak, no review nudge)
    const out = renderDashboard(model);
    expect(out).toContain('Study Assistant');
    expect(out).toContain(CHAPTER);
    // No personality greeting (no "here." pattern)
    expect(out).not.toMatch(/\w+ here\./);

    // Still no emoji, <=80 cols
    expect(out).not.toMatch(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
    for (const line of out.split('\n')) {
      expect(line.length).toBeLessThanOrEqual(80);
    }
  });
});

describe('buildDashboard — streak display', () => {
  it('active streak → streakDisplay has count/active/atRisk', async () => {
    await ingestPdf();
    const today = new Date().toISOString().split('T')[0];
    await createTestProfile(brainPath, {
      rewards: {
        ...DEFAULT_PROFILE.rewards,
        unlocked: [],
        streakCount: 5,
        lastSessionDate: today,
        currentStreakStart: '2026-05-13',
        longestStreak: 5,
      },
    });
    const model = await buildDashboard(brainPath);
    expect(model.streakDisplay.count).toBe(5);
    expect(model.streakDisplay.active).toBe(true);
    const out = renderDashboard(model);
    expect(out).toContain('Day 5 streak');
  });

  it('no profile → streakDisplay defaults to zeroed', async () => {
    await ingestPdf();
    const model = await buildDashboard(brainPath, { skipOnboarding: true });
    expect(model.streakDisplay).toEqual({ count: 0, active: false, atRisk: false });
  });
});
