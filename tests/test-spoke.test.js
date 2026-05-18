/**
 * tests/test-spoke.test.js
 *
 * Task 8 — Test spoke (lib/test.js) tests.
 *
 * The Test spoke is split (controller-set architecture, established Task 5/6/7)
 * into:
 *   - lib/test.js          — deterministic, PARAMETERIZED two-pass assessment
 *                            engine. NO interactive prompting / no readline /
 *                            no stdin. Claude generates the actual question
 *                            text and supplies the student's per-question
 *                            correctness; lib/test.js does PLANNING (counts +
 *                            coverage from unit-index.md ONLY), SCORING, the
 *                            Pass-2 decision, the adjusted-score computation,
 *                            and PERSISTENCE (test-results file + progress.md).
 *   - skills/test/SKILL.md — the conversational wrapper (not executed here).
 *
 * Everything runs on the real filesystem in a unique temp Brain dir under
 * os.tmpdir(); the real ./Brain/ is NEVER touched. No lib module is mocked.
 *
 * To get REALISTIC Brain data we DRIVE the real lib/ingest.js with the real
 * fixture tests/fixtures/sample.pdf (→ 4 units:
 *   01-what-is-a-market, 02-supply-and-demand, 03-consumer-behaviour,
 *   04-market-structures), then set unit statuses via the real lib/progress.js
 *   serializer (exactly what Learn's completeUnit would have written), then
 *   exercise the Test spoke against that real output. Question sets and
 *   per-question correctness are SUPPLIED by the test (fixed), exactly as
 *   Claude would supply them at runtime.
 *
 * Covers every plan Test bullet:
 *   - pre-condition rejects < 3 qualifying units (complete|needs-review)
 *   - question generation covers ALL in-scope units (≥2/unit)
 *   - context-bounded (AC-24): the PLAN reads ZERO unit files, and the
 *     on-demand loader holds at most ONE unit file in memory at a time
 *   - Pass 2 triggered when overall < 80%
 *   - Pass 2 triggered when any unit < 70%
 *   - Pass 2 NOT triggered when all thresholds met
 *   - test results file matches §3.6 schema (re-parseable, 0 errors)
 *   - progress.md updated with a ## Tests entry
 *   - §3.2 complete→needs-review(<70%) transition carries non-empty flagged
 *   - §5.3 aborts: unit-index missing / corrupt → zero writes, lock released
 *   - lock contention → structured §5.3 reason + ZERO writes
 *   - the deterministic adjusted-score formula (pinned)
 *   - Final Assessment is ALWAYS complete (Task-6 test-results carry-forward)
 *   - lock released in a finally on every path; Test writes ONLY
 *     tests/test-*.md + progress.md (spoke isolation §5.1)
 *
 * Maps to AC-12, AC-13, AC-14, AC-24, AC-25.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  planTest,
  scorePass,
  computeAdjustedScore,
  loadUnitForGeneration,
  runTest,
  updateConceptsAfterTest,
  emitTestRewardEvents,
  __unitLoadStats,
} from '../lib/test.js';
import { ingest } from '../lib/ingest.js';
import {
  resolvePath,
  readMarkdown,
  writeMarkdownAtomic,
  acquireLock,
  releaseLock,
} from '../lib/brain.js';
import { parseProgress, updateUnitStatus } from '../lib/progress.js';
import { parseUnitIndex } from '../lib/unit-index.js';
import { parseTestResults } from '../lib/test-results.js';
import { saveProfile, loadProfile, DEFAULT_PROFILE, serializeProfile } from '../lib/personality.js';
import { initConceptTracker, loadConceptTracker } from '../lib/techniques.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');
const SAMPLE_PDF = path.join(FIXTURES, 'sample.pdf');

const SUBJECT = 'Marketing';
const COURSE = 'Principles-of-Marketing-Dr-Ahmed';
const CHAPTER = 'ch01-introduction';

// Real slugs the decomposer produces from sample.pdf.
const SLUGS = [
  '01-what-is-a-market',
  '02-supply-and-demand',
  '03-consumer-behaviour',
  '04-market-structures',
];

let tmpRoot;
let brainPath;
let inbox;

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'test-spoke-'));
  brainPath = path.join(tmpRoot, 'Brain');
  inbox = path.join(tmpRoot, 'inbox');
  await fsp.mkdir(inbox, { recursive: true });
});

afterEach(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

// ─── Helpers ────────────────────────────────────────────────────────────────

function chapterDir(chapter = CHAPTER, subject = SUBJECT, course = COURSE) {
  return resolvePath(brainPath, subject, course, chapter);
}

/** Drive the REAL ingest pipeline so Test reads REAL Brain data. */
async function ingestPdf(chapter = CHAPTER) {
  const dest = path.join(inbox, `${chapter}.pdf`);
  await fsp.copyFile(SAMPLE_PDF, dest);
  const res = await ingest({
    basePath: brainPath,
    files: [dest],
    classification: { subject: SUBJECT, course: COURSE, chapter },
    overwriteConfirmed: false,
    goal: null,
  });
  expect(res.ok).toBe(true);
  expect(res.status).toBe('success');
  return res;
}

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

function progressPath(chapter = CHAPTER) {
  return resolvePath(chapterDir(chapter), 'progress.md');
}

function unitIndexPath(chapter = CHAPTER) {
  return resolvePath(chapterDir(chapter), 'unit-index.md');
}

async function readProgressData() {
  const c = await readMarkdown(progressPath());
  return parseProgress(c).data;
}

function findUnit(progressData, slug) {
  return progressData.units.find((u) => u.slug === slug);
}

/**
 * Set unit statuses by REWRITING progress.md through the real progress.js
 * serializer — exactly the bytes Learn's completeUnit would have written.
 * `marks` = [{ slug, status, score?, flagged? }].
 */
async function setUnitStatuses(marks, chapter = CHAPTER) {
  let content = await readMarkdown(progressPath(chapter));
  for (const m of marks) {
    content = updateUnitStatus(content, m.slug, m.status, '2026-05-17', {
      score: m.score,
      flagged: m.flagged,
    });
  }
  await writeMarkdownAtomic(progressPath(chapter), content);
}

/** Parsed unit-index + progress data straight from the real Brain files. */
async function loadPlanInputs(chapter = CHAPTER) {
  const ui = parseUnitIndex(await readMarkdown(unitIndexPath(chapter)));
  const pr = parseProgress(await readMarkdown(progressPath(chapter)));
  return { unitIndex: ui, progress: pr };
}

/**
 * Build a Pass-1 answer set from a plan: for every planned question emit a
 * { slug, format, text, correct } record. `correctness(slug, i)` decides each
 * question's correctness so a test can make specific units weak.
 */
function answersFromPlan(plan, correctness) {
  const answers = [];
  for (const unit of plan) {
    for (let i = 0; i < unit.count; i++) {
      answers.push({
        slug: unit.slug,
        format: unit.formats ? unit.formats[i] : 'MC',
        text: `Q for ${unit.slug} #${i + 1}`,
        correct: correctness(unit.slug, i),
        concept: `concept ${i + 1} of ${unit.slug}`,
      });
    }
  }
  return answers;
}

/** Three units complete + one pending: the canonical "testable" chapter. */
async function makeTestableChapter() {
  await ingestPdf();
  await setUnitStatuses([
    { slug: SLUGS[0], status: 'complete', score: '3/3' },
    { slug: SLUGS[1], status: 'complete', score: '3/3' },
    { slug: SLUGS[2], status: 'complete', score: '3/3' },
    // SLUGS[3] stays pending — does NOT count toward the 3.
  ]);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. Pre-condition: ≥3 units complete|needs-review (Spec §4.4)
// ─────────────────────────────────────────────────────────────────────────────

describe('pre-condition — ≥3 qualifying units (Spec §4.4)', () => {
  it('rejects when fewer than 3 units are complete|needs-review', async () => {
    await ingestPdf();
    await setUnitStatuses([
      { slug: SLUGS[0], status: 'complete', score: '3/3' },
      { slug: SLUGS[1], status: 'complete', score: '3/3' },
      // only 2 qualify
    ]);
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    expect(plan.ok).toBe(false);
    expect(plan.code).toBe('precondition');
    expect(plan.reason).toMatch(/learn/i);
  });

  it('error/pending/in-progress units do NOT count toward the 3', async () => {
    await ingestPdf();
    await setUnitStatuses([
      { slug: SLUGS[0], status: 'complete', score: '3/3' },
      { slug: SLUGS[1], status: 'needs-review', flagged: 'demand curve' },
      // SLUGS[2] pending, SLUGS[3] pending → only 2 qualify
    ]);
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    expect(plan.ok).toBe(false);
    expect(plan.code).toBe('precondition');
  });

  it('accepts exactly 3 qualifying units (complete + needs-review mix)', async () => {
    await ingestPdf();
    await setUnitStatuses([
      { slug: SLUGS[0], status: 'complete', score: '3/3' },
      { slug: SLUGS[1], status: 'needs-review', flagged: 'demand curve' },
      { slug: SLUGS[2], status: 'complete', score: '3/3' },
    ]);
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    expect(plan.ok).toBe(true);
    expect(plan.scope.map((u) => u.slug).sort()).toEqual(
      [SLUGS[0], SLUGS[1], SLUGS[2]].sort(),
    );
    // The pending unit (SLUGS[3]) is EXCLUDED from scope.
    expect(plan.scope.map((u) => u.slug)).not.toContain(SLUGS[3]);
  });

  it('runTest aborts with precondition code and writes NOTHING', async () => {
    await ingestPdf();
    await setUnitStatuses([
      { slug: SLUGS[0], status: 'complete', score: '3/3' },
    ]);
    const before = await fsp.readdir(chapterDir());
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers: [],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('precondition');
    // No tests/ dir created, no test-*.md, progress.md unchanged.
    expect(await exists(resolvePath(chapterDir(), 'tests'))).toBe(false);
    const prog = await readProgressData();
    expect(prog.tests).toEqual([]);
    // Lock not left behind.
    expect(await exists(resolvePath(brainPath, 'brain.lock'))).toBe(false);
    // No unexpected new top-level entries.
    const after = await fsp.readdir(chapterDir());
    expect(after.sort()).toEqual(before.sort());
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Question plan: coverage + counts + caps (Spec §4.4)
// ─────────────────────────────────────────────────────────────────────────────

describe('Pass 1 plan — coverage & counts (Spec §4.4)', () => {
  it('every in-scope unit gets ≥2 questions (coverage)', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    expect(plan.ok).toBe(true);
    expect(plan.plan.length).toBe(3);
    for (const u of plan.plan) {
      expect(u.count).toBeGreaterThanOrEqual(2);
    }
  });

  it('question count scales with word count from unit-index (more words ⇒ ≥ as many)', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const bySlug = new Map(plan.plan.map((u) => [u.slug, u]));
    const uiUnits = new Map(unitIndex.data.units.map((u) => [u.slug, u]));
    // Monotonic in words: a unit with more words never gets fewer questions.
    for (const a of plan.plan) {
      for (const b of plan.plan) {
        if (uiUnits.get(a.slug).words > uiUnits.get(b.slug).words) {
          expect(bySlug.get(a.slug).count).toBeGreaterThanOrEqual(
            bySlug.get(b.slug).count,
          );
        }
      }
    }
  });

  it('total is capped at 80 and every unit still gets ≥2 when capped', async () => {
    // Synthesize a unit-index with many huge units so the natural total > 80.
    const bigUnits = [];
    for (let i = 1; i <= 20; i++) {
      const n = String(i).padStart(2, '0');
      bigUnits.push({
        num: n,
        slug: `${n}-unit`,
        title: `Unit ${n}`,
        headings: [`H ${n}`],
        keyTerms: [`term${n}`],
        words: 5000,
        source: `src:unit-${n}`,
      });
    }
    const unitIndex = {
      data: { chapter: 'chXX', units: bigUnits },
      errors: [],
    };
    const progress = {
      data: {
        chapter: 'chXX',
        units: bigUnits.map((u) => ({
          slug: u.slug,
          status: 'complete',
          date: '2026-05-17',
          score: '3/3',
          flagged: null,
          reason: null,
        })),
        tests: [],
      },
      errors: [],
    };
    const plan = planTest(unitIndex, progress);
    expect(plan.ok).toBe(true);
    const total = plan.plan.reduce((s, u) => s + u.count, 0);
    expect(total).toBeLessThanOrEqual(80);
    expect(total).toBeGreaterThanOrEqual(2 * bigUnits.length); // ≥2 each fits
    for (const u of plan.plan) {
      expect(u.count).toBeGreaterThanOrEqual(2);
    }
  });

  it('exposes format & difficulty distribution targets as plan metadata', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    expect(plan.formatTargets).toEqual({ MC: 0.4, SA: 0.3, SC: 0.2, TF: 0.1 });
    expect(plan.difficultyTargets).toEqual({
      recall: 0.4,
      application: 0.4,
      analysis: 0.2,
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Context-bounded generation (AC-24) — THE structural constraint
// ─────────────────────────────────────────────────────────────────────────────

describe('context-bounded generation (AC-24, Spec §4.4 / Design §3.2)', () => {
  it('planTest reads ZERO unit files (it consumes parsed data only)', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    __unitLoadStats.reset();
    const plan = planTest(unitIndex, progress);
    expect(plan.ok).toBe(true);
    // The plan was built with ZERO unit-file reads — proven by the accounting
    // counter AND structurally (planTest's signature takes parsed data, not
    // paths, so it CANNOT open a unit file).
    expect(__unitLoadStats.totalReads).toBe(0);
    expect(__unitLoadStats.maxConcurrent).toBe(0);
  });

  it('loadUnitForGeneration loads exactly ONE unit and discards it', async () => {
    await makeTestableChapter();
    __unitLoadStats.reset();
    let sawContent = null;
    const result = await loadUnitForGeneration(
      chapterDir(),
      SLUGS[0],
      (content) => {
        sawContent = content;
        // While inside the generator exactly ONE unit file is held.
        expect(__unitLoadStats.concurrent).toBe(1);
        return 'generated';
      },
    );
    expect(result).toBe('generated');
    expect(typeof sawContent).toBe('string');
    expect(sawContent.length).toBeGreaterThan(0);
    expect(__unitLoadStats.totalReads).toBe(1);
    expect(__unitLoadStats.maxConcurrent).toBe(1);
    // Content released after the generator returns.
    expect(__unitLoadStats.concurrent).toBe(0);
  });

  it('runTest never holds more than ONE unit file at a time', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    __unitLoadStats.reset();
    const pass1Answers = answersFromPlan(plan.plan, () => true);
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
      // A generator that asserts the one-at-a-time invariant on every unit.
      generateUnitQuestions: (slug, content) => {
        expect(__unitLoadStats.concurrent).toBe(1);
        expect(typeof content).toBe('string');
        return null;
      },
    });
    expect(res.ok).toBe(true);
    // The whole run never held >1 unit file simultaneously, and the plan
    // itself (built before any load) read zero.
    expect(__unitLoadStats.maxConcurrent).toBeLessThanOrEqual(1);
    expect(__unitLoadStats.concurrent).toBe(0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 4. Scoring + Pass-2 trigger (AC-12 / AC-13)
// ─────────────────────────────────────────────────────────────────────────────

describe('scoring & Pass-2 trigger (AC-12, AC-13)', () => {
  it('scorePass: 1 pt/question, per-unit + overall percentages', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    // Make SLUGS[2] entirely wrong, the rest entirely right.
    const answers = answersFromPlan(plan.plan, (slug) => slug !== SLUGS[2]);
    const scored = scorePass(plan.plan, answers);
    const u2 = scored.perUnit.find((u) => u.slug === SLUGS[2]);
    expect(u2.percent).toBe(0);
    expect(u2.correct).toBe(0);
    const u0 = scored.perUnit.find((u) => u.slug === SLUGS[0]);
    expect(u0.percent).toBe(100);
    expect(scored.total).toBe(answers.length);
    expect(scored.correct).toBe(answers.length - u2.total);
  });

  it('Pass 2 triggered when overall < 80% (all units ~ at/above 70 individually but overall low)', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    // Every unit gets exactly 1 of its 2+ questions right → ~50% overall,
    // each unit individually < 70% too, but the key assertion here is the
    // overall<80 path.
    const answers = answersFromPlan(plan.plan, (slug, i) => i === 0);
    const scored = scorePass(plan.plan, answers);
    expect(scored.percent).toBeLessThan(80);
    const decision = computeAdjustedScore(scored, null);
    expect(decision.pass2Triggered).toBe(true);
    expect(decision.pass2Triggered).toBe(scored.pass2Triggered);
  });

  it('Pass 2 triggered when ANY unit < 70% even if overall ≥ 80%', async () => {
    // Construct a scenario: 4 in-scope units, 5 Qs each (20 total). Units
    // 0,1,2 perfect (15/15) and unit 3 at 2/5 (40%). Overall = 17/20 = 85%
    // (≥80) but unit 3 < 70 ⇒ Pass 2 MUST trigger.
    const plan = [
      { slug: 'u0', count: 5 },
      { slug: 'u1', count: 5 },
      { slug: 'u2', count: 5 },
      { slug: 'u3', count: 5 },
    ];
    const answers = answersFromPlan(plan, (slug, i) =>
      slug === 'u3' ? i < 2 : true,
    );
    const scored = scorePass(plan, answers);
    expect(scored.percent).toBeGreaterThanOrEqual(80);
    expect(scored.perUnit.find((u) => u.slug === 'u3').percent).toBeLessThan(
      70,
    );
    expect(scored.pass2Triggered).toBe(true);
    expect(scored.weakUnits).toEqual(['u3']);
  });

  it('Pass 2 NOT triggered when overall ≥ 80% AND every unit ≥ 70%', async () => {
    const plan = [
      { slug: 'u0', count: 5 },
      { slug: 'u1', count: 5 },
      { slug: 'u2', count: 5 },
    ];
    // u0,u1 perfect; u2 = 4/5 (80%). Overall 14/15 = 93%, min unit 80% ≥70.
    const answers = answersFromPlan(plan, (slug, i) =>
      slug === 'u2' ? i < 4 : true,
    );
    const scored = scorePass(plan, answers);
    expect(scored.percent).toBeGreaterThanOrEqual(80);
    expect(Math.min(...scored.perUnit.map((u) => u.percent))).toBeGreaterThanOrEqual(
      70,
    );
    expect(scored.pass2Triggered).toBe(false);
    expect(scored.weakUnits).toEqual([]);
  });

  it('exactly 70% on a unit does NOT trigger (strict < 70), exactly 80% overall does NOT trigger (strict < 80)', () => {
    // One unit, 10 Qs, 7 correct = 70% exactly; overall 70%? -> overall<80
    // WOULD trigger. Use a layout where overall is exactly 80 and the min
    // unit is exactly 70 to assert the strict boundaries.
    const plan = [
      { slug: 'a', count: 10 }, // 7/10 = 70% (boundary, NOT weak)
      { slug: 'b', count: 10 }, // 9/10 = 90%
    ];
    // total 20, correct 16 → 80% exactly (boundary, NOT triggered).
    const answers = answersFromPlan(plan, (slug, i) =>
      slug === 'a' ? i < 7 : i < 9,
    );
    const scored = scorePass(plan, answers);
    expect(scored.percent).toBe(80);
    expect(scored.perUnit.find((u) => u.slug === 'a').percent).toBe(70);
    expect(scored.pass2Triggered).toBe(false);
    expect(scored.weakUnits).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 5. Deterministic adjusted-score formula
// ─────────────────────────────────────────────────────────────────────────────

describe('adjusted-score formula (deterministic, monotonic)', () => {
  it('no Pass 2 ⇒ adjusted == Pass 1 overall', () => {
    const plan = [
      { slug: 'u0', count: 4 },
      { slug: 'u1', count: 4 },
      { slug: 'u2', count: 4 },
    ];
    const answers = answersFromPlan(plan, () => true);
    const p1 = scorePass(plan, answers);
    const dec = computeAdjustedScore(p1, null);
    expect(dec.pass2Triggered).toBe(false);
    expect(dec.adjustedPercent).toBe(p1.percent);
    expect(dec.adjustedScore).toBe(`${p1.percent}%`);
  });

  it('weak units take their Pass-2 per-unit score; strong units keep Pass-1', () => {
    // Pass 1: u0 5/5, u1 5/5, u2 1/5 (20%) ⇒ weak u2. Overall 11/15 = 73%.
    const plan = [
      { slug: 'u0', count: 5 },
      { slug: 'u1', count: 5 },
      { slug: 'u2', count: 5 },
    ];
    const a1 = answersFromPlan(plan, (slug, i) => (slug === 'u2' ? i < 1 : true));
    const p1 = scorePass(plan, a1);
    expect(p1.weakUnits).toEqual(['u2']);

    // Pass 2: only u2, 4 Qs, 3 correct = 75%.
    const p2plan = [{ slug: 'u2', count: 4 }];
    const a2 = answersFromPlan(p2plan, (slug, i) => i < 3);
    const p2 = scorePass(p2plan, a2);

    const dec = computeAdjustedScore(p1, p2);
    // Adjusted recomputes overall replacing weak unit's Pass-1 fraction with
    // its Pass-2 fraction: strong contribution = (5+5)/15; u2 → 0.75 weight
    // (5/15). Adjusted = ((5/5)*5 + (5/5)*5 + 0.75*5) / 15 = 13.75/15 = 91.67%.
    expect(dec.adjustedPercent).toBeCloseTo(91.67, 1);
    // Monotonic: remediation never lowers the score below Pass 1.
    expect(dec.adjustedPercent).toBeGreaterThanOrEqual(p1.percent);
  });

  it('a weak unit still failing Pass 2 does NOT lower the adjusted score below Pass 1 (monotonic)', () => {
    const plan = [
      { slug: 'u0', count: 5 },
      { slug: 'u1', count: 5 },
      { slug: 'u2', count: 5 },
    ];
    // Pass1: u2 = 2/5 (40%). Overall 12/15 = 80%.
    const a1 = answersFromPlan(plan, (slug, i) => (slug === 'u2' ? i < 2 : true));
    const p1 = scorePass(plan, a1);
    // Pass2 worse on u2: 0/3.
    const p2plan = [{ slug: 'u2', count: 3 }];
    const a2 = answersFromPlan(p2plan, () => false);
    const p2 = scorePass(p2plan, a2);
    const dec = computeAdjustedScore(p1, p2);
    // max(Pass1 per-unit, Pass2 per-unit) keeps u2 at its Pass-1 0.40 ⇒
    // adjusted == Pass 1 overall (no regression).
    expect(dec.adjustedPercent).toBeGreaterThanOrEqual(p1.percent);
    expect(dec.adjustedPercent).toBe(p1.percent);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 6. Full runTest — Pass 1 only (no Pass 2), persistence + schema
// ─────────────────────────────────────────────────────────────────────────────

describe('runTest — Pass 1 only path (no Pass 2 triggered)', () => {
  it('all correct ⇒ no Pass 2 section; results file matches §3.6 schema', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const pass1Answers = answersFromPlan(plan.plan, () => true);

    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      time: '~12 minutes',
      pass1Answers,
    });

    expect(res.ok).toBe(true);
    expect(res.pass2Triggered).toBe(false);
    expect(res.resultsPath).toMatch(/[/\\]tests[/\\]test-\d{8}-\d{6}\.md$/);

    const raw = await readMarkdown(res.resultsPath);
    expect(raw).toContain('# Test Results — ch01-introduction — 2026-05-17');
    expect(raw).toContain('## Pass 1 — Dress Rehearsal');
    // No Pass 2 section when not triggered (Spec §3.6).
    expect(raw).not.toContain('## Pass 2');
    expect(raw).toContain('## Final Assessment');

    // Re-parseable with ZERO errors and a COMPLETE Final Assessment.
    const parsed = parseTestResults(raw);
    expect(parsed.errors).toEqual([]);
    expect(parsed.data.pass2).toBeNull();
    expect(parsed.data.finalAssessment.adjustedScore).toBeTruthy();
    expect(parsed.data.finalAssessment.adjustedPercent).toBe(100);
    expect(parsed.data.finalAssessment.weakAreas).toBeTruthy();
    expect(parsed.data.finalAssessment.recommendation).toBeTruthy();
  });

  it('progress.md gets a ## Tests entry and still round-trips with 0 errors', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const pass1Answers = answersFromPlan(plan.plan, () => true);

    await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
    });

    const reparsed = parseProgress(await readMarkdown(progressPath()));
    expect(reparsed.errors).toEqual([]);
    expect(reparsed.data.tests.length).toBe(1);
    expect(reparsed.data.tests[0]).toMatch(/2026-05-17/);
    // All-correct ⇒ no unit demoted; the 3 complete units stay complete.
    for (const s of [SLUGS[0], SLUGS[1], SLUGS[2]]) {
      expect(findUnit(reparsed.data, s).status).toBe('complete');
    }
  });

  it('Final Assessment is ALWAYS complete even when there are no weak areas', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const pass1Answers = answersFromPlan(plan.plan, () => true);
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
    });
    const parsed = parseTestResults(await readMarkdown(res.resultsPath));
    // None of the four Final Assessment fields may be null/empty.
    const fa = parsed.data.finalAssessment;
    expect(fa.adjustedScore).toBeTruthy();
    expect(typeof fa.adjustedPercent).toBe('number');
    expect(fa.weakAreas).toBeTruthy(); // e.g. "None"
    expect(fa.recommendation).toBeTruthy();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 7. Full runTest — Pass 2 triggered, §3.2 transition, adjusted score
// ─────────────────────────────────────────────────────────────────────────────

describe('runTest — Pass 2 triggered path (Spec §3.2 / §4.4)', () => {
  it('weak unit (<70%) ⇒ Pass 2 section written + complete→needs-review w/ non-empty flagged', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);

    // SLUGS[2] completely wrong (0%); the others perfect ⇒ Pass 2 targets
    // ONLY SLUGS[2].
    const pass1Answers = answersFromPlan(
      plan.plan,
      (slug) => slug !== SLUGS[2],
    );

    // Build the Pass-2 plan the lib will produce, then answer 3/N right.
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
      // Pass-2 answers provider: given the lib-computed pass2 plan, return an
      // answer record per question. We answer SLUGS[2] partially (≥70%? we
      // make it pass to verify the transition is driven by FINAL score).
      pass2Answers: (pass2Plan) =>
        answersFromPlan(pass2Plan, (slug, i) => i > 0), // miss only Q1
    });

    expect(res.ok).toBe(true);
    expect(res.pass2Triggered).toBe(true);
    expect(res.weakUnits).toEqual([SLUGS[2]]);

    const raw = await readMarkdown(res.resultsPath);
    expect(raw).toContain('## Pass 2 — Remediation');
    expect(raw).toMatch(/## Pass 2 — Remediation[\s\S]*\*\*Scope:\*\*/);

    const parsed = parseTestResults(raw);
    expect(parsed.errors).toEqual([]);
    expect(parsed.data.pass2).not.toBeNull();
    expect(parsed.data.pass2.scope).toBeTruthy();
    // Final Assessment complete.
    expect(parsed.data.finalAssessment.adjustedScore).toBeTruthy();
    expect(typeof parsed.data.finalAssessment.adjustedPercent).toBe('number');
    expect(parsed.data.finalAssessment.recommendation).toBeTruthy();

    // §3.2: a unit whose FINAL score is still < 70 → complete→needs-review
    // with a NON-EMPTY flagged. Here we kept SLUGS[2] failing in Pass 1; if
    // the final per-unit < 70 it must be needs-review w/ flagged.
    const prog = await readProgressData();
    const u2 = findUnit(prog, SLUGS[2]);
    if (u2.status === 'needs-review') {
      expect(u2.flagged).toBeTruthy();
      expect(u2.flagged.length).toBeGreaterThan(0);
    }
    // progress.md must still parse cleanly (needs-review carries flagged).
    expect(parseProgress(await readMarkdown(progressPath())).errors).toEqual(
      [],
    );
    // The Tests entry was appended.
    expect(prog.tests.length).toBe(1);
  });

  it('a unit still < 70% after Pass 2 is demoted complete→needs-review with the missed concept flagged', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);

    // SLUGS[1] wrong in Pass 1, and STILL wrong in Pass 2 → final < 70.
    const pass1Answers = answersFromPlan(
      plan.plan,
      (slug) => slug !== SLUGS[1],
    );
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
      pass2Answers: (pass2Plan) => answersFromPlan(pass2Plan, () => false),
    });
    expect(res.ok).toBe(true);
    expect(res.weakUnits).toEqual([SLUGS[1]]);

    const prog = await readProgressData();
    const u1 = findUnit(prog, SLUGS[1]);
    expect(u1.status).toBe('needs-review');
    expect(u1.flagged).toBeTruthy();
    expect(u1.flagged.length).toBeGreaterThan(0);
    // The other previously-complete units are NOT demoted.
    expect(findUnit(prog, SLUGS[0]).status).toBe('complete');
    expect(findUnit(prog, SLUGS[2]).status).toBe('complete');
    // Clean re-parse.
    expect(parseProgress(await readMarkdown(progressPath())).errors).toEqual(
      [],
    );
  });

  it('adjusted score in the file is monotonic ≥ Pass 1 and matches the formula', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const pass1Answers = answersFromPlan(
      plan.plan,
      (slug) => slug !== SLUGS[2],
    );
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
      pass2Answers: (pass2Plan) => answersFromPlan(pass2Plan, () => true), // ace Pass 2
    });
    expect(res.ok).toBe(true);
    const parsed = parseTestResults(await readMarkdown(res.resultsPath));
    const adj = parsed.data.finalAssessment.adjustedPercent;
    const p1pct = parsed.data.pass1.percent;
    expect(adj).toBeGreaterThanOrEqual(p1pct);
    expect(adj).toBe(res.adjustedPercent);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 8. §5.3 aborts — unit-index missing / corrupt (ZERO writes, lock released)
// ─────────────────────────────────────────────────────────────────────────────

describe('§5.3 aborts — unit-index missing / corrupt', () => {
  it('unit-index.md missing → index-missing abort, ZERO writes, lock released', async () => {
    await makeTestableChapter();
    await fsp.rm(unitIndexPath(), { force: true });
    const before = await fsp.readdir(chapterDir());

    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers: [],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('index-missing');
    expect(res.reason).toMatch(/Chapter index missing — re-run Ingest/i);

    // No tests/ dir, progress.md untouched, lock released.
    expect(await exists(resolvePath(chapterDir(), 'tests'))).toBe(false);
    expect((await readProgressData()).tests).toEqual([]);
    expect(await exists(resolvePath(brainPath, 'brain.lock'))).toBe(false);
    const after = await fsp.readdir(chapterDir());
    expect(after.sort()).toEqual(before.sort());
  });

  it('unit-index.md corrupt → index-corrupt abort with specific parse error, ZERO writes', async () => {
    await makeTestableChapter();
    // Corrupt the unit-index: drop the H1 and the table so parseUnitIndex
    // returns non-empty errors.
    await writeMarkdownAtomic(
      unitIndexPath(),
      'garbage content with no header and no pipe table\n',
    );
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers: [],
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('index-corrupt');
    expect(res.reason).toMatch(/re-?ingest/i);
    // The specific parse error is surfaced.
    expect(res.reason.length).toBeGreaterThan(0);
    expect(await exists(resolvePath(chapterDir(), 'tests'))).toBe(false);
    expect((await readProgressData()).tests).toEqual([]);
    expect(await exists(resolvePath(brainPath, 'brain.lock'))).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 9. Lock discipline (AC-25)
// ─────────────────────────────────────────────────────────────────────────────

describe('lock discipline (AC-25, Spec §5.3)', () => {
  it('refuses (writes nothing) when the Brain lock is held by another session', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const pass1Answers = answersFromPlan(plan.plan, () => true);

    // Another session grabs the lock.
    const other = await acquireLock(brainPath, 'learn', CHAPTER);
    expect(other.success).toBe(true);

    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
    });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('lock');
    expect(res.reason).toMatch(/session is active|lock contention/i);

    // ZERO writes: no tests/ dir, progress.md unchanged.
    expect(await exists(resolvePath(chapterDir(), 'tests'))).toBe(false);
    expect((await readProgressData()).tests).toEqual([]);

    await releaseLock(brainPath, other.ownerId);
  });

  it('releases its OWN lock on the success path (no lock left behind)', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const pass1Answers = answersFromPlan(plan.plan, () => true);
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
    });
    expect(res.ok).toBe(true);
    // Lock released in the finally.
    expect(await exists(resolvePath(brainPath, 'brain.lock'))).toBe(false);
    // A subsequent acquire succeeds (proves the lock is truly free).
    const l = await acquireLock(brainPath, 'learn', CHAPTER);
    expect(l.success).toBe(true);
    await releaseLock(brainPath, l.ownerId);
  });

  it('an externally-supplied ownerId is used and NOT released by runTest', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const pass1Answers = answersFromPlan(plan.plan, () => true);

    const lock = await acquireLock(brainPath, 'test', CHAPTER);
    expect(lock.success).toBe(true);

    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
      ownerId: lock.ownerId,
    });
    expect(res.ok).toBe(true);
    // runTest did NOT release the caller-held lock.
    expect(await exists(resolvePath(brainPath, 'brain.lock'))).toBe(true);
    // Caller still owns it and can release.
    expect(await releaseLock(brainPath, lock.ownerId)).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 10. Spoke isolation (§5.1) — Test writes ONLY tests/ + progress.md
// ─────────────────────────────────────────────────────────────────────────────

describe('spoke isolation (Spec §5.1)', () => {
  it('runTest writes ONLY tests/test-*.md and progress.md (no other files mutated)', async () => {
    await makeTestableChapter();

    // Snapshot the content of every OTHER Brain artifact. registry.md and
    // goals.md are written by INGEST (legitimately present) — the isolation
    // guarantee is that the Test spoke does not MUTATE them, so we assert
    // byte-equality after runTest, exactly as for unit-index.md / unit files.
    const uiBefore = await fsp.readFile(unitIndexPath(), 'utf8');
    const registryPath = resolvePath(brainPath, 'registry.md');
    const goalsPath = resolvePath(
      brainPath,
      SUBJECT,
      COURSE,
      'goals.md',
    );
    const registryBefore = (await exists(registryPath))
      ? await fsp.readFile(registryPath, 'utf8')
      : null;
    const goalsBefore = (await exists(goalsPath))
      ? await fsp.readFile(goalsPath, 'utf8')
      : null;
    const unitsDirBefore = await fsp.readdir(
      resolvePath(chapterDir(), 'units'),
    );
    const unitFilesBefore = {};
    for (const f of unitsDirBefore) {
      unitFilesBefore[f] = await fsp.readFile(
        resolvePath(chapterDir(), 'units', f),
        'utf8',
      );
    }

    const { unitIndex, progress } = await loadPlanInputs();
    const plan = planTest(unitIndex, progress);
    const pass1Answers = answersFromPlan(plan.plan, () => true);
    const res = await runTest({
      basePath: brainPath,
      chapterPath: chapterDir(),
      chapter: CHAPTER,
      date: '2026-05-17',
      pass1Answers,
    });
    expect(res.ok).toBe(true);

    // unit-index.md byte-identical (NOT written).
    expect(await fsp.readFile(unitIndexPath(), 'utf8')).toBe(uiBefore);
    // Every unit file byte-identical (NOT written).
    for (const f of unitsDirBefore) {
      expect(
        await fsp.readFile(resolvePath(chapterDir(), 'units', f), 'utf8'),
      ).toBe(unitFilesBefore[f]);
    }
    // Test never creates an active-session.md (not in its scope, §5.1).
    expect(
      await exists(resolvePath(chapterDir(), 'active-session.md')),
    ).toBe(false);
    // registry.md / goals.md (Ingest's) are byte-identical — Test does NOT
    // mutate them (§5.1: Test does not write registry.md or goals.md).
    if (registryBefore !== null) {
      expect(await fsp.readFile(registryPath, 'utf8')).toBe(registryBefore);
    }
    if (goalsBefore !== null) {
      expect(await fsp.readFile(goalsPath, 'utf8')).toBe(goalsBefore);
    }
    // The two things Test IS allowed to write exist/updated:
    expect(await exists(res.resultsPath)).toBe(true);
    expect((await readProgressData()).tests.length).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 11. SKILL.md sanity — frontmatter present, stub replaced
// ─────────────────────────────────────────────────────────────────────────────

describe('skills/test/SKILL.md', () => {
  it('has valid frontmatter and is no longer the Task-1 stub', async () => {
    const skill = await fsp.readFile(
      path.join(__dirname, '..', 'skills', 'test', 'SKILL.md'),
      'utf8',
    );
    expect(skill.startsWith('---')).toBe(true);
    expect(skill).toMatch(/name:\s*study-test/);
    expect(skill).toMatch(/description:/);
    // Stub body said it was "implemented in Task 8" — must be gone now.
    expect(skill).not.toMatch(/implemented in Task 8/i);
    // Mentions the structural constraints it must enforce.
    expect(skill).toMatch(/unit-index\.md/);
    expect(skill).toMatch(/Pass 2/);
    expect(skill).toMatch(/brain\.lock|acquireLock/);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 12. Interleaving integration (v2) — planTest with profile
// ─────────────────────────────────────────────────────────────────────────────

describe('interleaving integration (v2)', () => {
  /**
   * Build a profile with interleaving enabled/disabled for testing.
   */
  function buildProfile(interleavingEnabled) {
    const techniques = interleavingEnabled
      ? ['active-recall', 'spaced-repetition', 'interleaving']
      : ['active-recall', 'spaced-repetition'];
    return {
      ...JSON.parse(JSON.stringify(DEFAULT_PROFILE)),
      studyStyle: {
        ...JSON.parse(JSON.stringify(DEFAULT_PROFILE.studyStyle)),
        enabledTechniques: techniques,
        disabledTechniques: interleavingEnabled ? [] : ['interleaving'],
      },
    };
  }

  it('planTest with interleaving enabled → interleaved flag true, total count preserved, per-unit ≥2', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const profile = buildProfile(true);

    const plan = planTest(unitIndex, progress, profile);
    expect(plan.ok).toBe(true);
    expect(plan.interleaved).toBe(true);

    // Total count preserved
    const v1Plan = planTest(unitIndex, progress);
    expect(plan.totalQuestions).toBe(v1Plan.totalQuestions);

    // Per-unit ≥2 still holds
    for (const u of plan.plan) {
      expect(u.count).toBeGreaterThanOrEqual(2);
    }

    // All scope slugs present
    const planSlugs = plan.plan.map((u) => u.slug).sort();
    const v1Slugs = v1Plan.plan.map((u) => u.slug).sort();
    expect(planSlugs).toEqual(v1Slugs);
  });

  it('planTest with interleaving enabled → order may differ from sequential v1 order', async () => {
    // With 3+ units and interleaving, the order SHOULD be different from
    // sequential. Since getInterleavingPlan uses Fisher-Yates shuffle we
    // can't predict exact order, but we CAN check the result is valid.
    // Run it several times to increase confidence that at least one differs.
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const profile = buildProfile(true);

    const v1Plan = planTest(unitIndex, progress);
    const v1Order = v1Plan.plan.map((u) => u.slug);

    // The interleaved plan is valid regardless of whether order actually
    // differs in a single trial (randomness). We verify structural
    // correctness: same set, same counts, interleaved flag true.
    const plan = planTest(unitIndex, progress, profile);
    expect(plan.ok).toBe(true);
    expect(plan.interleaved).toBe(true);
    const interleavedOrder = plan.plan.map((u) => u.slug);

    // Same slugs present (sorted)
    expect(interleavedOrder.sort()).toEqual(v1Order.sort());

    // Each unit's count is the same as v1
    const v1Counts = new Map(v1Plan.plan.map((u) => [u.slug, u.count]));
    for (const u of plan.plan) {
      expect(u.count).toBe(v1Counts.get(u.slug));
    }
  });

  it('planTest without interleaving → interleaved flag false, v1 sequential order', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const profile = buildProfile(false);

    const plan = planTest(unitIndex, progress, profile);
    expect(plan.ok).toBe(true);
    expect(plan.interleaved).toBe(false);

    // Order is the same as v1 (no profile)
    const v1Plan = planTest(unitIndex, progress);
    expect(plan.plan.map((u) => u.slug)).toEqual(
      v1Plan.plan.map((u) => u.slug),
    );
    expect(plan.totalQuestions).toBe(v1Plan.totalQuestions);
  });

  it('planTest with null profile → interleaved flag false, v1 behavior', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();

    const plan = planTest(unitIndex, progress, null);
    expect(plan.ok).toBe(true);
    expect(plan.interleaved).toBe(false);

    const v1Plan = planTest(unitIndex, progress);
    expect(plan.plan.map((u) => u.slug)).toEqual(
      v1Plan.plan.map((u) => u.slug),
    );
  });

  it('planTest with profile but empty enabledTechniques → interleaved flag false', async () => {
    await makeTestableChapter();
    const { unitIndex, progress } = await loadPlanInputs();
    const profile = buildProfile(false);
    profile.studyStyle.enabledTechniques = ['active-recall'];

    const plan = planTest(unitIndex, progress, profile);
    expect(plan.ok).toBe(true);
    expect(plan.interleaved).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 13. updateConceptsAfterTest (v2)
// ─────────────────────────────────────────────────────────────────────────────

describe('updateConceptsAfterTest (v2)', () => {
  /**
   * Write a synthetic concept-tracker.md with known concepts so the
   * updateConceptsAfterTest tests have entries to update. The sample.pdf
   * units have empty keyTerms, so initConceptTracker would create 0 concepts.
   */
  async function writeSyntheticTracker() {
    const content = [
      '# Concept Tracker — ch01-introduction',
      '',
      `## ${SLUGS[0]}`,
      '- market-definition — status: new',
      '- target-audience — status: new',
      '',
      `## ${SLUGS[1]}`,
      '- demand-curve — status: new',
      '- equilibrium-price — status: new',
      '',
      `## ${SLUGS[2]}`,
      '- buyer-behaviour — status: new',
      '',
    ].join('\n');
    const trackerPath = resolvePath(chapterDir(), 'concept-tracker.md');
    await writeMarkdownAtomic(trackerPath, content);
  }

  it('creates/updates concept tracker entries after test', async () => {
    await makeTestableChapter();
    await writeSyntheticTracker();

    // Load the tracker to find actual concept keys
    const tracker = await loadConceptTracker(chapterDir());
    expect(tracker).not.toBeNull();
    expect(tracker.concepts.length).toBeGreaterThan(0);

    // Pick a real concept from the tracker for our test results
    const firstConcept = tracker.concepts[0];

    const testResults = [
      { slug: firstConcept.unitSlug, correct: true, concept: firstConcept.concept },
      { slug: firstConcept.unitSlug, correct: false, concept: firstConcept.concept },
    ];

    const result = await updateConceptsAfterTest(chapterDir(), testResults);
    expect(result.updated).toBeGreaterThanOrEqual(1);

    // Verify the concept was actually updated (has lastSeen set)
    const updatedTracker = await loadConceptTracker(chapterDir());
    const updatedConcept = updatedTracker.concepts.find(
      (c) => c.concept === firstConcept.concept && c.unitSlug === firstConcept.unitSlug,
    );
    expect(updatedConcept).toBeDefined();
    expect(updatedConcept.lastSeen).not.toBeNull();
    expect(updatedConcept.scores.length).toBeGreaterThan(0);
  });

  it('skips answers with no concept tag', async () => {
    await makeTestableChapter();
    await writeSyntheticTracker();

    const testResults = [
      { slug: SLUGS[0], correct: true },  // no concept
      { slug: SLUGS[1], correct: false },  // no concept
    ];

    const result = await updateConceptsAfterTest(chapterDir(), testResults);
    expect(result.skipped).toBe(2);
    expect(result.updated).toBe(0);
  });

  it('returns all skipped when no concept tracker exists', async () => {
    await makeTestableChapter();
    // Do NOT init concept tracker — no concept-tracker.md exists

    const testResults = [
      { slug: SLUGS[0], correct: true, concept: 'something' },
    ];

    const result = await updateConceptsAfterTest(chapterDir(), testResults);
    expect(result.updated).toBe(0);
    expect(result.skipped).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 14. emitTestRewardEvents (v2)
// ─────────────────────────────────────────────────────────────────────────────

describe('emitTestRewardEvents (v2)', () => {
  /**
   * Write a fresh profile.md into the Brain so personality functions work.
   */
  async function writeTestProfile(overrides = {}) {
    const profile = {
      ...JSON.parse(JSON.stringify(DEFAULT_PROFILE)),
      created: '2026-05-17',
      ...overrides,
    };
    const content = serializeProfile(profile);
    const filePath = resolvePath(brainPath, 'profile.md');
    await writeMarkdownAtomic(filePath, content);
    return profile;
  }

  it('perfect quiz (pass1=100) triggers quiz-result mutation and returns milestone unlock info', async () => {
    await makeTestableChapter();
    const profile = await writeTestProfile({
      rewards: {
        ...JSON.parse(JSON.stringify(DEFAULT_PROFILE.rewards)),
        totalSessions: 5,
        perfectQuizzes: 0,
        unlocked: [],
      },
    });

    const { newUnlocks } = await emitTestRewardEvents(
      brainPath,
      profile,
      CHAPTER,
      '2026-05-17',
      100,    // pass1Score — perfect
      null,   // no pass2
    );

    // perfect-quiz milestone should be unlocked
    expect(newUnlocks).toContain('perfect-quiz');

    // Verify the profile was updated on disk
    const reloaded = await loadProfile(brainPath);
    expect(reloaded.ok).toBe(true);
    expect(reloaded.profile.rewards.perfectQuizzes).toBeGreaterThanOrEqual(1);
    expect(reloaded.profile.rewards.unlocked).toContain('perfect-quiz');
  });

  it('non-perfect quiz does not trigger perfect-quiz milestone', async () => {
    await makeTestableChapter();
    const profile = await writeTestProfile({
      rewards: {
        ...JSON.parse(JSON.stringify(DEFAULT_PROFILE.rewards)),
        totalSessions: 5,
        perfectQuizzes: 0,
        unlocked: [],
      },
    });

    const { newUnlocks } = await emitTestRewardEvents(
      brainPath,
      profile,
      CHAPTER,
      '2026-05-17',
      85,    // not perfect
      null,
    );

    expect(newUnlocks).not.toContain('perfect-quiz');
  });

  it('bombed test (pass1 < 50) records lastBombedTest in rewards', async () => {
    await makeTestableChapter();
    const profile = await writeTestProfile({
      rewards: {
        ...JSON.parse(JSON.stringify(DEFAULT_PROFILE.rewards)),
        totalSessions: 5,
        unlocked: [],
      },
    });

    await emitTestRewardEvents(
      brainPath,
      profile,
      CHAPTER,
      '2026-05-17',
      35,    // bombed
      null,
    );

    const reloaded = await loadProfile(brainPath);
    expect(reloaded.ok).toBe(true);
    expect(reloaded.profile.rewards.lastBombedTest).not.toBeNull();
    expect(reloaded.profile.rewards.lastBombedTest).toMatch(
      new RegExp(`${CHAPTER}.*35%`),
    );
  });

  it('returns empty newUnlocks when profile cannot be re-read', async () => {
    await makeTestableChapter();
    // Do NOT write a profile — loadProfile will return { ok: false }
    const fakeProfile = JSON.parse(JSON.stringify(DEFAULT_PROFILE));
    fakeProfile.created = '2026-05-17';

    // emitTestRewardEvents will fail to re-read profile (since none exists)
    // but should not throw — returns empty unlocks gracefully
    const { newUnlocks } = await emitTestRewardEvents(
      brainPath,
      fakeProfile,
      CHAPTER,
      '2026-05-17',
      100,
      null,
    );

    expect(newUnlocks).toEqual([]);
  });
});
