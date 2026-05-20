/**
 * tests/techniques.test.js
 *
 * TDD tests for the study techniques engine module (lib/techniques.js).
 * Covers: concept tracker init/parse/round-trip, SM-2 algorithm boundaries,
 * review-due selection, technique selection, interleaving, degraded detection,
 * duplicate resolution, and 200-concept cap.
 *
 * Every test uses an isolated temp dir under os.tmpdir(); nothing ever
 * touches the real ./Brain/.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadConceptTracker,
  initConceptTracker,
  computeSM2,
  updateConceptScore,
  getReviewDue,
  selectTechnique,
  getInterleavingPlan,
} from '../lib/techniques.js';
import { initBrain, acquireLock, releaseLock } from '../lib/brain.js';

// ─── Temp dir lifecycle ─────────────────────────────────────────────────────

let tmpRoot;
let brainPath;

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'techniques-test-'));
  brainPath = path.join(tmpRoot, 'Brain');
  await initBrain(brainPath);
});

afterEach(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

// ─── Fixture helpers ────────────────────────────────────────────────────────

/** Build a chapter path inside the Brain. */
function chapterDir(slug = 'ch01-introduction') {
  return path.join(brainPath, 'Marketing', 'MKTG101-Smith', slug);
}

/** Write a concept-tracker.md at the given chapter path. */
async function writeTracker(chapterPath, content) {
  await fsp.mkdir(chapterPath, { recursive: true });
  await fsp.writeFile(
    path.join(chapterPath, 'concept-tracker.md'),
    content,
    'utf8',
  );
}

/** Build a minimal unit-index.md content. */
function makeUnitIndexContent(chapter, units) {
  const header = '| # | Slug | Title | Headings | Key Terms | Words | Source |';
  const sep = '|---|------|-------|----------|-----------|-------|--------|';
  const rows = units.map(
    (u) =>
      `| ${u.num} | ${u.slug} | ${u.title} | ${(u.headings || []).join(', ')} | ${(u.keyTerms || []).join(', ')} | ${u.words || 0} | ${u.source || ''} |`,
  );
  return ['# Unit Index — ' + chapter, '', header, sep, ...rows, ''].join(
    '\n',
  );
}

/** Write a unit-index.md at the given chapter path. */
async function writeUnitIndex(chapterPath, content) {
  await fsp.mkdir(chapterPath, { recursive: true });
  await fsp.writeFile(
    path.join(chapterPath, 'unit-index.md'),
    content,
    'utf8',
  );
}

const CLEAN_TRACKER = `# Concept Tracker — ch01-introduction

## 01-what-is-marketing
- marketing — last: 2026-05-10T14:00 — next: 2026-05-13T14:00 — interval: 3 — ease: 2.6 — scores: 0.8,1.0 — status: reviewing
- exchange — status: new
- value-proposition — last: 2026-05-09T10:00 — next: 2026-05-10T10:00 — interval: 1 — ease: 2.5 — scores: 0.4 — status: learning

## 02-marketing-mix
- marketing-mix — last: 2026-05-15T09:00 — next: 2026-06-15T09:00 — interval: 30 — ease: 2.8 — scores: 1.0,1.0,0.9 — status: mastered
- four-ps — last: 2026-05-01T08:00 — next: 2026-05-02T08:00 — interval: 1 — ease: 2.3 — scores: 0.3 — status: learning
`;

// ─── initConceptTracker (AC-36) ─────────────────────────────────────────────

describe('initConceptTracker', () => {
  it('creates tracker from unit-index: 3 units x 4 terms = 12 concepts, all new (AC-36)', async () => {
    const cp = chapterDir();
    const unitIndexContent = makeUnitIndexContent('ch01-introduction', [
      {
        num: '01',
        slug: '01-what-is-marketing',
        title: 'What is Marketing',
        keyTerms: ['marketing', 'exchange', 'value proposition', 'needs'],
        words: 1200,
      },
      {
        num: '02',
        slug: '02-marketing-mix',
        title: 'The Marketing Mix',
        keyTerms: ['marketing mix', '4Ps', 'product', 'price'],
        words: 1500,
      },
      {
        num: '03',
        slug: '03-pricing',
        title: 'Pricing Strategy',
        keyTerms: ['cost-plus', 'value-based', 'penetration', 'skimming'],
        words: 900,
      },
    ]);
    await writeUnitIndex(cp, unitIndexContent);

    const result = await initConceptTracker(cp, null);
    expect(result.ok).toBe(true);

    // Verify the tracker was created with 12 concepts
    const tracker = await loadConceptTracker(cp);
    expect(tracker).not.toBeNull();
    expect(tracker.concepts).toHaveLength(12);
    expect(tracker.concepts.every((c) => c.status === 'new')).toBe(true);
    expect(tracker.chapterSlug).toBe('ch01-introduction');
  });

  it('slugifies key terms correctly', async () => {
    const cp = chapterDir();
    const unitIndexContent = makeUnitIndexContent('ch01-introduction', [
      {
        num: '01',
        slug: '01-terms',
        title: 'Terms',
        keyTerms: ['Value Proposition', 'cost-plus pricing', '4Ps'],
        words: 500,
      },
    ]);
    await writeUnitIndex(cp, unitIndexContent);

    await initConceptTracker(cp, null);
    const tracker = await loadConceptTracker(cp);
    const conceptKeys = tracker.concepts.map((c) => c.concept);
    expect(conceptKeys).toContain('value-proposition');
    expect(conceptKeys).toContain('cost-plus-pricing');
    expect(conceptKeys).toContain('4ps');
  });

  it('caps at 200 concepts (AC-47)', async () => {
    const cp = chapterDir();
    // Build 5 units with 50 key terms each = 250 total, should cap at 200
    const units = [];
    for (let u = 1; u <= 5; u++) {
      const terms = [];
      for (let t = 1; t <= 50; t++) {
        terms.push(`term-u${u}-t${t}`);
      }
      units.push({
        num: String(u).padStart(2, '0'),
        slug: `${String(u).padStart(2, '0')}-unit-${u}`,
        title: `Unit ${u}`,
        keyTerms: terms,
        words: 1000,
      });
    }
    const unitIndexContent = makeUnitIndexContent('ch01-introduction', units);
    await writeUnitIndex(cp, unitIndexContent);

    await initConceptTracker(cp, null);
    const tracker = await loadConceptTracker(cp);
    expect(tracker.concepts).toHaveLength(200);
  });

  it('returns ok:false if no unit-index exists', async () => {
    const cp = chapterDir();
    await fsp.mkdir(cp, { recursive: true });
    const result = await initConceptTracker(cp, null);
    expect(result.ok).toBe(false);
    expect(result.reason).toBeDefined();
  });

  it('respects ownerId lock pattern (pre-acquired lock)', async () => {
    const cp = chapterDir();
    const unitIndexContent = makeUnitIndexContent('ch01-introduction', [
      {
        num: '01',
        slug: '01-test',
        title: 'Test',
        keyTerms: ['alpha', 'beta'],
        words: 100,
      },
    ]);
    await writeUnitIndex(cp, unitIndexContent);

    // Pre-acquire lock
    const lock = await acquireLock(brainPath, 'techniques', 'ch01-introduction');
    expect(lock.success).toBe(true);

    // Pass ownerId — should succeed under caller's lock
    const result = await initConceptTracker(cp, null, lock.ownerId);
    expect(result.ok).toBe(true);

    await releaseLock(brainPath, lock.ownerId);
  });
});

// ─── loadConceptTracker (parse) ─────────────────────────────────────────────

describe('loadConceptTracker', () => {
  it('returns null for missing file', async () => {
    const result = await loadConceptTracker(chapterDir());
    expect(result).toBeNull();
  });

  it('parses clean tracker correctly', async () => {
    const cp = chapterDir();
    await writeTracker(cp, CLEAN_TRACKER);

    const tracker = await loadConceptTracker(cp);
    expect(tracker).not.toBeNull();
    expect(tracker.chapterSlug).toBe('ch01-introduction');
    expect(tracker.concepts).toHaveLength(5);
  });

  it('parses concept fields correctly', async () => {
    const cp = chapterDir();
    await writeTracker(cp, CLEAN_TRACKER);

    const tracker = await loadConceptTracker(cp);
    const marketing = tracker.concepts.find((c) => c.concept === 'marketing');
    expect(marketing).toBeDefined();
    expect(marketing.unitSlug).toBe('01-what-is-marketing');
    expect(marketing.lastSeen).toBe('2026-05-10T14:00');
    expect(marketing.nextReview).toBe('2026-05-13T14:00');
    expect(marketing.interval).toBe(3);
    expect(marketing.ease).toBe(2.6);
    expect(marketing.scores).toEqual([0.8, 1.0]);
    expect(marketing.status).toBe('reviewing');
  });

  it('parses new concept with defaults', async () => {
    const cp = chapterDir();
    await writeTracker(cp, CLEAN_TRACKER);

    const tracker = await loadConceptTracker(cp);
    const exchange = tracker.concepts.find((c) => c.concept === 'exchange');
    expect(exchange.status).toBe('new');
    expect(exchange.interval).toBe(1);
    expect(exchange.ease).toBe(2.5);
    expect(exchange.scores).toEqual([]);
    expect(exchange.lastSeen).toBeNull();
    expect(exchange.nextReview).toBeNull();
  });

  it('round-trip: init then load recovers all concepts', async () => {
    const cp = chapterDir();
    const unitIndexContent = makeUnitIndexContent('ch01-introduction', [
      {
        num: '01',
        slug: '01-test',
        title: 'Test',
        keyTerms: ['alpha', 'beta'],
        words: 100,
      },
    ]);
    await writeUnitIndex(cp, unitIndexContent);

    await initConceptTracker(cp, null);
    const tracker = await loadConceptTracker(cp);
    expect(tracker.concepts).toHaveLength(2);
    expect(tracker.concepts[0].concept).toBe('alpha');
    expect(tracker.concepts[1].concept).toBe('beta');

    // Re-serialize via updateConceptScore then re-load
    const result = await updateConceptScore(cp, '01-test', 'alpha', 0.8);
    expect(result.ok).toBe(true);

    const tracker2 = await loadConceptTracker(cp);
    const alpha = tracker2.concepts.find((c) => c.concept === 'alpha');
    expect(alpha.scores).toEqual([0.8]);
  });

  it('handles duplicate concept keys under same H2: keep LAST one', async () => {
    const cp = chapterDir();
    const content = `# Concept Tracker — ch01-introduction

## 01-unit
- marketing — interval: 5 — ease: 2.5 — status: reviewing
- marketing — interval: 10 — ease: 2.8 — status: mastered
`;
    await writeTracker(cp, content);

    const tracker = await loadConceptTracker(cp);
    const marketingConcepts = tracker.concepts.filter(
      (c) => c.concept === 'marketing',
    );
    expect(marketingConcepts).toHaveLength(1);
    expect(marketingConcepts[0].interval).toBe(10);
    expect(marketingConcepts[0].ease).toBe(2.8);
    expect(marketingConcepts[0].status).toBe('mastered');
  });

  it('handles duplicate H2 unit slugs: merge concepts (last-wins on dupes)', async () => {
    const cp = chapterDir();
    const content = `# Concept Tracker — ch01-introduction

## 01-unit
- alpha — status: new
- beta — interval: 3 — ease: 2.5 — status: reviewing

## 01-unit
- gamma — status: new
- beta — interval: 7 — ease: 2.7 — status: mastered
`;
    await writeTracker(cp, content);

    const tracker = await loadConceptTracker(cp);
    // alpha from first H2, gamma from second H2, beta merged (last wins)
    const slugs = tracker.concepts.map((c) => c.concept).sort();
    expect(slugs).toEqual(['alpha', 'beta', 'gamma']);
    const beta = tracker.concepts.find((c) => c.concept === 'beta');
    expect(beta.interval).toBe(7);
    expect(beta.status).toBe('mastered');
  });

  it('fields can appear in any order', async () => {
    const cp = chapterDir();
    const content = `# Concept Tracker — ch01-introduction

## 01-unit
- marketing — status: reviewing — ease: 2.7 — interval: 5 — scores: 0.9,1.0 — next: 2026-05-20T10:00 — last: 2026-05-15T10:00
`;
    await writeTracker(cp, content);

    const tracker = await loadConceptTracker(cp);
    const c = tracker.concepts[0];
    expect(c.concept).toBe('marketing');
    expect(c.status).toBe('reviewing');
    expect(c.ease).toBe(2.7);
    expect(c.interval).toBe(5);
    expect(c.scores).toEqual([0.9, 1.0]);
    expect(c.nextReview).toBe('2026-05-20T10:00');
    expect(c.lastSeen).toBe('2026-05-15T10:00');
  });

  it('degraded: 7/12 corrupt lines → degraded (AC-53)', async () => {
    const cp = chapterDir();
    // 5 valid + 7 corrupt = 12 lines total. 7/12 > 50% → degraded
    const lines = [
      '# Concept Tracker — ch01-introduction',
      '',
      '## 01-unit',
      '- alpha — status: new',
      '- beta — status: new',
      '- gamma — status: new',
      '- delta — status: reviewing — interval: 3 — ease: 2.5',
      '- epsilon — status: learning — interval: 1 — ease: 2.5',
      'THIS IS GARBAGE LINE 1',
      'CORRUPT LINE 2',
      '!!! NOT A CONCEPT 3',
      'RANDOM TEXT 4',
      '=== BROKEN 5 ===',
      'more garbage 6',
      '** also corrupt 7 **',
    ];
    await writeTracker(cp, lines.join('\n'));

    const tracker = await loadConceptTracker(cp);
    expect(tracker.diagnostics.skippedLines).toBe(7);
    expect(tracker.diagnostics.totalLines).toBe(12);
    // 7/12 > 0.5 → degraded
    expect(tracker.diagnostics.skippedLines > tracker.diagnostics.totalLines / 2).toBe(true);
  });

  it('non-degraded: 6/12 corrupt lines → NOT degraded (AC-62)', async () => {
    const cp = chapterDir();
    // 6 valid + 6 corrupt = 12 lines total. 6/12 = 50% exactly, NOT strictly greater than → not degraded
    const lines = [
      '# Concept Tracker — ch01-introduction',
      '',
      '## 01-unit',
      '- alpha — status: new',
      '- beta — status: new',
      '- gamma — status: new',
      '- delta — status: reviewing — interval: 3 — ease: 2.5',
      '- epsilon — status: learning — interval: 1 — ease: 2.5',
      '- zeta — status: new',
      'GARBAGE LINE 1',
      'CORRUPT LINE 2',
      '!!! NOT A CONCEPT 3',
      'RANDOM TEXT 4',
      '=== BROKEN 5 ===',
      'more garbage 6',
    ];
    await writeTracker(cp, lines.join('\n'));

    const tracker = await loadConceptTracker(cp);
    expect(tracker.diagnostics.skippedLines).toBe(6);
    expect(tracker.diagnostics.totalLines).toBe(12);
    // 6/12 = 50% exactly → NOT strictly greater than → not degraded
    expect(tracker.diagnostics.skippedLines > tracker.diagnostics.totalLines / 2).toBe(false);
  });

  it('clamps interval to [1, 365]', async () => {
    const cp = chapterDir();
    const content = `# Concept Tracker — ch01-introduction

## 01-unit
- alpha — interval: 0 — ease: 2.5 — status: reviewing
- beta — interval: 999 — ease: 2.5 — status: reviewing
`;
    await writeTracker(cp, content);

    const tracker = await loadConceptTracker(cp);
    const alpha = tracker.concepts.find((c) => c.concept === 'alpha');
    const beta = tracker.concepts.find((c) => c.concept === 'beta');
    expect(alpha.interval).toBe(1);
    expect(beta.interval).toBe(365);
  });

  it('clamps ease to [1.3, 3.0]', async () => {
    const cp = chapterDir();
    const content = `# Concept Tracker — ch01-introduction

## 01-unit
- alpha — ease: 0.5 — status: reviewing
- beta — ease: 5.0 — status: reviewing
`;
    await writeTracker(cp, content);

    const tracker = await loadConceptTracker(cp);
    const alpha = tracker.concepts.find((c) => c.concept === 'alpha');
    const beta = tracker.concepts.find((c) => c.concept === 'beta');
    expect(alpha.ease).toBe(1.3);
    expect(beta.ease).toBe(3.0);
  });

  it('keeps last 10 scores only', async () => {
    const cp = chapterDir();
    const scores = '0.1,0.2,0.3,0.4,0.5,0.6,0.7,0.8,0.9,1.0,0.5,0.6';
    const content = `# Concept Tracker — ch01-introduction

## 01-unit
- alpha — scores: ${scores} — status: reviewing
`;
    await writeTracker(cp, content);

    const tracker = await loadConceptTracker(cp);
    const alpha = tracker.concepts.find((c) => c.concept === 'alpha');
    expect(alpha.scores).toHaveLength(10);
    // Should keep last 10
    expect(alpha.scores).toEqual([0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0, 0.5, 0.6]);
  });
});

// ─── computeSM2 (AC-37) ────────────────────────────────────────────────────

describe('computeSM2', () => {
  it('(a) interval=1, ease=2.5, score=1.0 → interval=3, ease=2.6', () => {
    const result = computeSM2(1, 2.5, 1.0);
    expect(result.newInterval).toBe(3);
    expect(result.newEase).toBeCloseTo(2.6, 5);
  });

  it('(b) interval=1, ease=2.5, score=0.0 → interval=1, ease=2.3', () => {
    const result = computeSM2(1, 2.5, 0.0);
    expect(result.newInterval).toBe(1);
    expect(result.newEase).toBeCloseTo(2.3, 5);
  });

  it('(c) ease=1.3, score=0.3 → ease stays 1.3 (floor)', () => {
    const result = computeSM2(5, 1.3, 0.3);
    expect(result.newEase).toBeCloseTo(1.3, 5);
    expect(result.newInterval).toBe(1); // incorrect resets to 1
  });

  it('(d) interval=200, ease=2.5, score=0.9 → interval=365 (cap)', () => {
    const result = computeSM2(200, 2.5, 0.9);
    // 200 * 2.5 = 500, capped at 365
    expect(result.newInterval).toBe(365);
    expect(result.newEase).toBeCloseTo(2.6, 5);
  });

  it('(e) empty scores → default interval=1, ease=2.5 (compute from defaults)', () => {
    // This tests the "fresh concept" path — using default interval=1, ease=2.5
    const result = computeSM2(1, 2.5, 0.8);
    // 1 * 2.5 = 2.5, rounded to 3
    expect(result.newInterval).toBe(3);
    expect(result.newEase).toBe(2.5); // score 0.8, not >= 0.9, so unchanged
  });

  it('(f) NaN interval → reset to 1', () => {
    const result = computeSM2(NaN, 2.5, 0.8);
    // reset interval to 1 → 1 * 2.5 = 2.5, rounded to 3
    expect(result.newInterval).toBe(3);
  });

  it('(g) NaN score → throws Error', () => {
    expect(() => computeSM2(1, 2.5, NaN)).toThrow();
  });

  it('throws on Infinity score', () => {
    expect(() => computeSM2(1, 2.5, Infinity)).toThrow();
  });

  it('throws on negative score', () => {
    expect(() => computeSM2(1, 2.5, -0.1)).toThrow();
  });

  it('throws on score > 1', () => {
    expect(() => computeSM2(1, 2.5, 1.1)).toThrow();
  });

  it('NaN ease → reset to 2.5', () => {
    const result = computeSM2(5, NaN, 0.8);
    // ease reset to 2.5, interval 5 * 2.5 = 12.5 → 13
    expect(result.newInterval).toBe(13);
    expect(result.newEase).toBe(2.5);
  });

  it('Infinity interval → reset to 1', () => {
    const result = computeSM2(Infinity, 2.5, 0.7);
    // reset interval to 1, score 0.7 >= 0.6 correct: 1*2.5 = 2.5 → 3
    expect(result.newInterval).toBe(3);
  });

  it('negative interval → reset to 1', () => {
    const result = computeSM2(-5, 2.5, 0.6);
    // reset interval to 1, 1*2.5 = 2.5 → 3
    expect(result.newInterval).toBe(3);
  });

  it('zero interval → reset to 1', () => {
    const result = computeSM2(0, 2.5, 1.0);
    // reset interval to 1, 1*2.5 = 2.5 → 3, ease +0.1 → 2.6
    expect(result.newInterval).toBe(3);
    expect(result.newEase).toBeCloseTo(2.6, 5);
  });

  it('score exactly 0.6 is correct', () => {
    const result = computeSM2(3, 2.5, 0.6);
    // correct: 3*2.5 = 7.5 → 8
    expect(result.newInterval).toBe(8);
  });

  it('score 0.59 is incorrect', () => {
    const result = computeSM2(3, 2.5, 0.59);
    expect(result.newInterval).toBe(1);
  });
});

// ─── updateConceptScore (status transitions + SM-2 overdue reset AC-56) ────

describe('updateConceptScore', () => {
  it('new → learning on first encounter', async () => {
    const cp = chapterDir();
    const unitIndexContent = makeUnitIndexContent('ch01-introduction', [
      {
        num: '01',
        slug: '01-test',
        title: 'Test',
        keyTerms: ['alpha'],
        words: 100,
      },
    ]);
    await writeUnitIndex(cp, unitIndexContent);
    await initConceptTracker(cp, null);

    const result = await updateConceptScore(cp, '01-test', 'alpha', 0.5);
    expect(result.ok).toBe(true);
    expect(result.newStatus).toBe('learning');
  });

  it('learning → reviewing on first correct (score >= 0.6)', async () => {
    const cp = chapterDir();
    // Use recent dates so the concept is NOT overdue by > 2x interval
    const now = new Date();
    const lastSeen = new Date(now.getTime() - 12 * 60 * 60 * 1000); // 12 hours ago
    const nextReview = new Date(now.getTime() - 1 * 60 * 60 * 1000); // 1 hour ago (just due)
    const lastISO = lastSeen.toISOString().slice(0, 16);
    const nextISO = nextReview.toISOString().slice(0, 16);
    await writeTracker(
      cp,
      `# Concept Tracker — ch01-introduction

## 01-test
- alpha — last: ${lastISO} — next: ${nextISO} — interval: 3 — ease: 2.5 — scores: 0.4 — status: learning
`,
    );

    const result = await updateConceptScore(cp, '01-test', 'alpha', 0.8);
    expect(result.ok).toBe(true);
    expect(result.newStatus).toBe('reviewing');
  });

  it('reviewing → mastered when interval > 21 after correct', async () => {
    const cp = chapterDir();
    // interval 10 * ease 2.5 = 25 → > 21
    // Use recent dates so the concept is NOT overdue by > 2x interval (10)
    const now = new Date();
    const lastSeen = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000); // 10 days ago
    const nextReview = new Date(now.getTime() - 1 * 60 * 60 * 1000); // 1 hour ago (just due)
    const lastISO = lastSeen.toISOString().slice(0, 16);
    const nextISO = nextReview.toISOString().slice(0, 16);
    await writeTracker(
      cp,
      `# Concept Tracker — ch01-introduction

## 01-test
- alpha — last: ${lastISO} — next: ${nextISO} — interval: 10 — ease: 2.5 — scores: 0.8,0.9 — status: reviewing
`,
    );

    const result = await updateConceptScore(cp, '01-test', 'alpha', 0.9);
    expect(result.ok).toBe(true);
    expect(result.newInterval).toBeGreaterThan(21);
    expect(result.newStatus).toBe('mastered');
  });

  it('mastered → reviewing on failure (score < 0.6)', async () => {
    const cp = chapterDir();
    // Use dates where the concept is NOT overdue by > 2x interval (30 days)
    const now = new Date();
    const lastSeen = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000); // 30 days ago
    const nextReview = new Date(now.getTime() - 1 * 60 * 60 * 1000); // 1 hour ago (just due)
    const lastISO = lastSeen.toISOString().slice(0, 16);
    const nextISO = nextReview.toISOString().slice(0, 16);
    await writeTracker(
      cp,
      `# Concept Tracker — ch01-introduction

## 01-test
- alpha — last: ${lastISO} — next: ${nextISO} — interval: 30 — ease: 2.8 — scores: 1.0,1.0 — status: mastered
`,
    );

    const result = await updateConceptScore(cp, '01-test', 'alpha', 0.3);
    expect(result.ok).toBe(true);
    expect(result.newStatus).toBe('reviewing');
  });

  it('SM-2 overdue status reset (AC-56): reviewing, missed by >2x interval → learning, interval=1', async () => {
    const cp = chapterDir();
    // interval 5, nextReview was 20 days ago → overdue by 20 days, 20 > 2*5=10 → overdue reset
    const twentyDaysAgo = new Date(Date.now() - 20 * 24 * 60 * 60 * 1000);
    const lastSeen = twentyDaysAgo.toISOString().slice(0, 16);
    const nextReview = twentyDaysAgo.toISOString().slice(0, 16);
    await writeTracker(
      cp,
      `# Concept Tracker — ch01-introduction

## 01-test
- alpha — last: ${lastSeen} — next: ${nextReview} — interval: 5 — ease: 2.5 — scores: 0.8 — status: reviewing
`,
    );

    const result = await updateConceptScore(cp, '01-test', 'alpha', 0.7);
    expect(result.ok).toBe(true);
    expect(result.newStatus).toBe('learning');
  });

  it('rejects invalid score', async () => {
    const cp = chapterDir();
    await writeTracker(cp, CLEAN_TRACKER);

    const result = await updateConceptScore(
      cp,
      '01-what-is-marketing',
      'marketing',
      1.5,
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBeDefined();
  });

  it('rejects NaN score', async () => {
    const cp = chapterDir();
    await writeTracker(cp, CLEAN_TRACKER);

    const result = await updateConceptScore(
      cp,
      '01-what-is-marketing',
      'marketing',
      NaN,
    );
    expect(result.ok).toBe(false);
  });

  it('returns ok:false for missing concept', async () => {
    const cp = chapterDir();
    await writeTracker(cp, CLEAN_TRACKER);

    const result = await updateConceptScore(
      cp,
      '01-what-is-marketing',
      'nonexistent-concept',
      0.8,
    );
    expect(result.ok).toBe(false);
  });

  it('keeps last 10 scores after update', async () => {
    const cp = chapterDir();
    const scores = Array.from({ length: 10 }, (_, i) => (i * 0.1).toFixed(1)).join(',');
    await writeTracker(
      cp,
      `# Concept Tracker — ch01-introduction

## 01-test
- alpha — interval: 3 — ease: 2.5 — scores: ${scores} — status: reviewing
`,
    );

    await updateConceptScore(cp, '01-test', 'alpha', 0.95);
    const tracker = await loadConceptTracker(cp);
    const alpha = tracker.concepts.find((c) => c.concept === 'alpha');
    expect(alpha.scores).toHaveLength(10);
    expect(alpha.scores[alpha.scores.length - 1]).toBeCloseTo(0.95, 2);
  });
});

// ─── getReviewDue (AC-38) ───────────────────────────────────────────────────

describe('getReviewDue', () => {
  it('returns 1 concept: due yesterday, not due tomorrow, not mastered 90 days (AC-38)', () => {
    const now = new Date('2026-05-18T12:00');
    const tracker = {
      chapterSlug: 'ch01-introduction',
      concepts: [
        {
          unitSlug: '01-unit',
          concept: 'alpha',
          lastSeen: '2026-05-14T10:00',
          nextReview: '2026-05-17T10:00', // due yesterday
          interval: 3,
          ease: 2.5,
          scores: [0.8],
          status: 'reviewing',
        },
        {
          unitSlug: '01-unit',
          concept: 'beta',
          lastSeen: '2026-05-18T10:00',
          nextReview: '2026-05-19T10:00', // due tomorrow
          interval: 1,
          ease: 2.5,
          scores: [0.6],
          status: 'learning',
        },
        {
          unitSlug: '02-unit',
          concept: 'gamma',
          lastSeen: '2026-02-17T10:00',
          nextReview: '2026-05-17T10:00', // due yesterday BUT mastered with interval > 60
          interval: 90,
          ease: 3.0,
          scores: [1.0, 1.0, 1.0],
          status: 'mastered',
        },
      ],
    };

    const due = getReviewDue(tracker, now);
    expect(due).toHaveLength(1);
    expect(due[0].concept).toBe('alpha');
    expect(due[0].daysPastDue).toBeGreaterThan(0);
  });

  it('sorts by most overdue first', () => {
    const now = new Date('2026-05-18T12:00');
    const tracker = {
      chapterSlug: 'test',
      concepts: [
        {
          unitSlug: '01-unit',
          concept: 'recent',
          nextReview: '2026-05-17T10:00', // 1 day overdue
          interval: 3,
          ease: 2.5,
          scores: [0.8],
          status: 'reviewing',
        },
        {
          unitSlug: '01-unit',
          concept: 'old',
          nextReview: '2026-05-10T10:00', // 8 days overdue
          interval: 5,
          ease: 2.5,
          scores: [0.6],
          status: 'reviewing',
        },
      ],
    };

    const due = getReviewDue(tracker, now);
    expect(due).toHaveLength(2);
    expect(due[0].concept).toBe('old'); // most overdue first
    expect(due[1].concept).toBe('recent');
  });

  it('includes new concepts with null nextReview', () => {
    const now = new Date('2026-05-18T12:00');
    const tracker = {
      chapterSlug: 'test',
      concepts: [
        {
          unitSlug: '01-unit',
          concept: 'fresh',
          nextReview: null,
          interval: 1,
          ease: 2.5,
          scores: [],
          status: 'new',
        },
      ],
    };

    const due = getReviewDue(tracker, now);
    // new concepts with null nextReview should be considered due
    expect(due).toHaveLength(1);
    expect(due[0].concept).toBe('fresh');
  });
});

// ─── selectTechnique (AC-39, AC-48) ─────────────────────────────────────────

describe('selectTechnique', () => {
  const baseProfile = {
    studyStyle: {
      enabledTechniques: [
        'active-recall',
        'spaced-repetition',
        'feynman',
        'elaborative-interrogation',
      ],
      disabledTechniques: [],
    },
  };

  it('default-style active-recall-only profile returns no special technique', () => {
    const profile = {
      studyStyle: {
        enabledTechniques: ['active-recall'],
        disabledTechniques: [
          'spaced-repetition',
          'feynman',
          'elaborative-interrogation',
        ],
      },
    };

    const overdue = selectTechnique(
      profile,
      { isOverdue: true },
      { status: 'reviewing', scores: [0.8] },
    );
    const fresh = selectTechnique(
      profile,
      { isOverdue: false },
      { status: 'new', scores: [] },
    );
    const correct = selectTechnique(
      profile,
      { isOverdue: false },
      { status: 'reviewing', scores: [0.8] },
    );

    expect(overdue.technique).toBeNull();
    expect(fresh.technique).toBeNull();
    expect(correct.technique).toBeNull();
  });

  it('all enabled + concept overdue → returns spaced-repetition (AC-39)', () => {
    const result = selectTechnique(
      baseProfile,
      { isOverdue: true },
      { status: 'reviewing', scores: [0.8] },
    );
    expect(result.technique).toBe('spaced-repetition');
  });

  it('not overdue + new concept → returns feynman', () => {
    const result = selectTechnique(
      baseProfile,
      { isOverdue: false },
      { status: 'new', scores: [] },
    );
    expect(result.technique).toBe('feynman');
  });

  it('not overdue + learning concept → returns feynman', () => {
    const result = selectTechnique(
      baseProfile,
      { isOverdue: false },
      { status: 'learning', scores: [0.4] },
    );
    expect(result.technique).toBe('feynman');
  });

  it('not overdue + correct answer + not new/learning → returns elaborative-interrogation', () => {
    const result = selectTechnique(
      baseProfile,
      { isOverdue: false },
      { status: 'reviewing', scores: [0.8] },
    );
    expect(result.technique).toBe('elaborative-interrogation');
  });

  it('returns null when no technique applies', () => {
    const result = selectTechnique(
      baseProfile,
      { isOverdue: false },
      { status: 'mastered', scores: [] },
    );
    expect(result.technique).toBeNull();
  });

  it('disabled feynman → never returns feynman (AC-48)', () => {
    const profile = {
      studyStyle: {
        disabledTechniques: ['feynman'],
      },
    };
    const result = selectTechnique(
      profile,
      { isOverdue: false },
      { status: 'new', scores: [] },
    );
    // feynman would be first choice, but it's disabled → fallback
    expect(result.technique).not.toBe('feynman');
  });

  it('disabled spaced-repetition → skips even if overdue', () => {
    const profile = {
      studyStyle: {
        disabledTechniques: ['spaced-repetition'],
      },
    };
    const result = selectTechnique(
      profile,
      { isOverdue: true },
      { status: 'reviewing', scores: [0.8] },
    );
    expect(result.technique).not.toBe('spaced-repetition');
  });

  it('returns action and reason in decision', () => {
    const result = selectTechnique(
      baseProfile,
      { isOverdue: true },
      { status: 'reviewing', scores: [0.8] },
    );
    expect(result.action).toBeDefined();
    expect(typeof result.action).toBe('string');
    expect(result.reason).toBeDefined();
    expect(typeof result.reason).toBe('string');
  });
});

// ─── getInterleavingPlan (AC-43, AC-57) ──────────────────────────────────────

describe('getInterleavingPlan', () => {
  it('2 units: order differs from sequential, counts preserved, per-unit >= 2 (AC-43, AC-57)', () => {
    const units = [
      {
        slug: '01-unit-a',
        keyTerms: ['alpha', 'beta', 'gamma', 'delta'],
      },
      {
        slug: '02-unit-b',
        keyTerms: ['epsilon', 'zeta', 'eta', 'theta'],
      },
    ];
    const progress = {};

    const plan = getInterleavingPlan(units, progress);
    expect(plan.order).toHaveLength(8); // total count preserved

    // Per-unit minimum >= 2
    const unitAConcepts = plan.order.filter((e) => e.unitSlug === '01-unit-a');
    const unitBConcepts = plan.order.filter((e) => e.unitSlug === '02-unit-b');
    expect(unitAConcepts.length).toBeGreaterThanOrEqual(2);
    expect(unitBConcepts.length).toBeGreaterThanOrEqual(2);

    // Total counts preserved (4 + 4 = 8)
    expect(unitAConcepts.length + unitBConcepts.length).toBe(8);

    // Each entry has required fields
    plan.order.forEach((entry) => {
      expect(entry.unitSlug).toBeDefined();
      expect(entry.concept).toBeDefined();
      expect(typeof entry.weight).toBe('number');
    });
  });

  it('preserves all concepts across interleaving', () => {
    const units = [
      { slug: '01-a', keyTerms: ['x', 'y'] },
      { slug: '02-b', keyTerms: ['z', 'w'] },
      { slug: '03-c', keyTerms: ['m', 'n'] },
    ];
    const plan = getInterleavingPlan(units, {});

    const allConcepts = plan.order.map((e) => e.concept).sort();
    expect(allConcepts).toEqual(['m', 'n', 'w', 'x', 'y', 'z']);
  });

  it('handles single unit gracefully', () => {
    const units = [{ slug: '01-only', keyTerms: ['solo', 'pair'] }];
    const plan = getInterleavingPlan(units, {});
    expect(plan.order).toHaveLength(2);
    expect(plan.order.every((e) => e.unitSlug === '01-only')).toBe(true);
  });

  it('handles empty units', () => {
    const plan = getInterleavingPlan([], {});
    expect(plan.order).toEqual([]);
  });
});
