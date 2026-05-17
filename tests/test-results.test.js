/**
 * tests/test-results.test.js
 *
 * Task 6 (controller decision) — tests/test-{YYYYMMDD}-{HHMMSS}.md
 * parser + serializer tests.
 *
 * lib/test-results.js follows the EXACT Task 3 pure-parser pattern:
 *   - NO filesystem IO, NO lib/brain.js import.
 *   - parseTestResults(content) → { data, errors } and NEVER throws.
 *   - createTestResults(...) emits LF-only Markdown.
 *   - testResultsFilename(date) → "test-YYYYMMDD-HHMMSS.md".
 *
 * The shape must let Task 8 (Test spoke) PRODUCE it and Hub AGGREGATE goal
 * progress (latest test score per chapter) on read.
 *
 * Covers: round-trip with Pass 2, round-trip without Pass 2, the §3.6
 * canonical example, malformed → structured errors, CRLF-tolerance,
 * LF-only output, the filename helper.
 */

import { describe, it, expect } from 'vitest';
import {
  parseTestResults,
  createTestResults,
  testResultsFilename,
} from '../lib/test-results.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

// The §3.6 canonical example, with Pass 2 (triggered).
const SPEC_EXAMPLE = `# Test Results — ch01-introduction — 2026-05-18

## Pass 1 — Dress Rehearsal
- **Score:** 14/20 (70%)
- **Time:** ~18 minutes
- **Per-unit breakdown:**
  - 01-what-is-marketing: 5/5 (100%)
  - 02-marketing-mix: 3/5 (60%) *
  - 03-market-environment: 4/5 (80%)
  - 04-customer-value: 2/5 (40%) *

### Question Detail
1. [MC] What is the primary goal of marketing? → **Correct** (Unit 01)
2. [SA] Name the 4Ps → **Incorrect** — wrote "Product, Price, Place, People" — correct: "Product, Price, Place, Promotion" (Unit 02)

## Pass 2 — Remediation
- **Scope:** Units 02, 04 (scored < 70%)
- **Score:** 7/8 (87.5%)
- **Per-unit breakdown:**
  - 02-marketing-mix: 4/4 (100%)
  - 04-customer-value: 3/4 (75%)

## Final Assessment
- **Adjusted score:** 85%
- **Weak areas remaining:** Customer value proposition definition
- **Recommendation:** Review Unit 04 before exam
`;

// Pass 1 only (no Pass 2 triggered).
const PASS1_ONLY = `# Test Results — ch02-market-research — 2026-05-20

## Pass 1 — Dress Rehearsal
- **Score:** 18/20 (90%)
- **Time:** ~15 minutes
- **Per-unit breakdown:**
  - 01-surveys: 9/10 (90%)
  - 02-sampling: 9/10 (90%)

### Question Detail
1. [MC] What is a representative sample? → **Correct** (Unit 02)

## Final Assessment
- **Adjusted score:** 90%
- **Weak areas remaining:** none
- **Recommendation:** Ready for exam
`;

// ─── parseTestResults ───────────────────────────────────────────────────────

describe('parseTestResults', () => {
  it('round-trip: parses the §3.6 canonical example with Pass 2', () => {
    const { data, errors } = parseTestResults(SPEC_EXAMPLE);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.date).toBe('2026-05-18');

    expect(data.pass1.score).toBe('14/20');
    expect(data.pass1.percent).toBe(70);
    expect(data.pass1.time).toBe('~18 minutes');
    expect(data.pass1.perUnit).toEqual([
      { slug: '01-what-is-marketing', score: '5/5', percent: 100, weak: false },
      { slug: '02-marketing-mix', score: '3/5', percent: 60, weak: true },
      { slug: '03-market-environment', score: '4/5', percent: 80, weak: false },
      { slug: '04-customer-value', score: '2/5', percent: 40, weak: true },
    ]);
    expect(data.pass1.questionDetail).toHaveLength(2);
    expect(data.pass1.questionDetail[0]).toMatchObject({
      num: 1,
      format: 'MC',
      result: 'Correct',
      unit: 'Unit 01',
    });
    expect(data.pass1.questionDetail[1]).toMatchObject({
      num: 2,
      format: 'SA',
      result: 'Incorrect',
      unit: 'Unit 02',
    });

    expect(data.pass2).not.toBeNull();
    expect(data.pass2.scope).toBe('Units 02, 04 (scored < 70%)');
    expect(data.pass2.score).toBe('7/8');
    expect(data.pass2.percent).toBe(87.5);
    expect(data.pass2.perUnit).toEqual([
      { slug: '02-marketing-mix', score: '4/4', percent: 100, weak: false },
      { slug: '04-customer-value', score: '3/4', percent: 75, weak: false },
    ]);

    expect(data.finalAssessment.adjustedScore).toBe('85%');
    expect(data.finalAssessment.adjustedPercent).toBe(85);
    expect(data.finalAssessment.weakAreas).toBe(
      'Customer value proposition definition',
    );
    expect(data.finalAssessment.recommendation).toBe(
      'Review Unit 04 before exam',
    );
  });

  it('round-trip: parses a Pass-1-only result (pass2 === null)', () => {
    const { data, errors } = parseTestResults(PASS1_ONLY);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch02-market-research');
    expect(data.pass1.percent).toBe(90);
    expect(data.pass2).toBeNull();
    expect(data.finalAssessment.adjustedPercent).toBe(90);
    expect(data.finalAssessment.weakAreas).toBe('none');
  });

  it('CRLF input parses identically to LF input', () => {
    const crlf = SPEC_EXAMPLE.replace(/\n/g, '\r\n');
    const lf = parseTestResults(SPEC_EXAMPLE);
    const cr = parseTestResults(crlf);
    expect(cr.data).toEqual(lf.data);
    expect(cr.errors).toEqual(lf.errors);
  });

  it('lone-CR input parses identically to LF input', () => {
    const cr = PASS1_ONLY.replace(/\n/g, '\r');
    expect(parseTestResults(cr).data).toEqual(
      parseTestResults(PASS1_ONLY).data,
    );
  });

  it('malformed: missing H1 → structured error, never throws', () => {
    const bad = `## Pass 1 — Dress Rehearsal
- **Score:** 10/10 (100%)
`;
    let res;
    expect(() => {
      res = parseTestResults(bad);
    }).not.toThrow();
    expect(res.errors.some((e) => e.field === 'h1')).toBe(true);
  });

  it('malformed: missing Pass 1 section → structured error', () => {
    const bad = `# Test Results — ch01-introduction — 2026-05-18

## Final Assessment
- **Adjusted score:** 50%
`;
    const { errors } = parseTestResults(bad);
    expect(errors.some((e) => e.field.toLowerCase().includes('pass1'))).toBe(
      true,
    );
  });

  it('empty string → structured error, never throws, safe shape', () => {
    let res;
    expect(() => {
      res = parseTestResults('');
    }).not.toThrow();
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.data.pass1.perUnit).toEqual([]);
    expect(res.data.pass2).toBeNull();
  });

  it('H1 with wrong shape (no date) → structured error', () => {
    const bad = `# Test Results — ch01-introduction

## Pass 1 — Dress Rehearsal
- **Score:** 5/5 (100%)
`;
    const { errors } = parseTestResults(bad);
    expect(errors.length).toBeGreaterThan(0);
  });
});

// ─── createTestResults ──────────────────────────────────────────────────────

describe('createTestResults', () => {
  const FULL = {
    chapter: 'ch01-introduction',
    date: '2026-05-18',
    pass1: {
      score: '14/20',
      percent: 70,
      time: '~18 minutes',
      perUnit: [
        { slug: '01-what-is-marketing', score: '5/5', percent: 100, weak: false },
        { slug: '02-marketing-mix', score: '3/5', percent: 60, weak: true },
        { slug: '03-market-environment', score: '4/5', percent: 80, weak: false },
        { slug: '04-customer-value', score: '2/5', percent: 40, weak: true },
      ],
      questionDetail: [
        {
          num: 1,
          format: 'MC',
          text: 'What is the primary goal of marketing?',
          result: 'Correct',
          unit: 'Unit 01',
          detail: null,
        },
        {
          num: 2,
          format: 'SA',
          text: 'Name the 4Ps',
          result: 'Incorrect',
          unit: 'Unit 02',
          detail:
            'wrote "Product, Price, Place, People" — correct: "Product, Price, Place, Promotion"',
        },
      ],
    },
    pass2: {
      scope: 'Units 02, 04 (scored < 70%)',
      score: '7/8',
      percent: 87.5,
      perUnit: [
        { slug: '02-marketing-mix', score: '4/4', percent: 100, weak: false },
        { slug: '04-customer-value', score: '3/4', percent: 75, weak: false },
      ],
      questionDetail: [],
    },
    finalAssessment: {
      adjustedScore: '85%',
      adjustedPercent: 85,
      weakAreas: 'Customer value proposition definition',
      recommendation: 'Review Unit 04 before exam',
    },
  };

  it('round-trip with Pass 2: createTestResults → parseTestResults', () => {
    const md = createTestResults(FULL);
    const { data, errors } = parseTestResults(md);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.date).toBe('2026-05-18');
    expect(data.pass1.percent).toBe(70);
    expect(data.pass1.perUnit).toEqual(FULL.pass1.perUnit);
    expect(data.pass1.questionDetail[1].result).toBe('Incorrect');
    expect(data.pass1.questionDetail[1].unit).toBe('Unit 02');
    expect(data.pass2.percent).toBe(87.5);
    expect(data.pass2.perUnit).toEqual(FULL.pass2.perUnit);
    expect(data.finalAssessment.adjustedPercent).toBe(85);
  });

  it('round-trip without Pass 2 (pass2 omitted/null)', () => {
    const md = createTestResults({
      chapter: 'ch02-market-research',
      date: '2026-05-20',
      pass1: {
        score: '18/20',
        percent: 90,
        time: '~15 minutes',
        perUnit: [
          { slug: '01-surveys', score: '9/10', percent: 90, weak: false },
          { slug: '02-sampling', score: '9/10', percent: 90, weak: false },
        ],
        questionDetail: [
          {
            num: 1,
            format: 'MC',
            text: 'What is a representative sample?',
            result: 'Correct',
            unit: 'Unit 02',
            detail: null,
          },
        ],
      },
      pass2: null,
      finalAssessment: {
        adjustedScore: '90%',
        adjustedPercent: 90,
        weakAreas: 'none',
        recommendation: 'Ready for exam',
      },
    });
    const { data, errors } = parseTestResults(md);
    expect(errors).toEqual([]);
    expect(data.pass2).toBeNull();
    expect(data.pass1.percent).toBe(90);
    expect(data.finalAssessment.adjustedPercent).toBe(90);
    expect(md).not.toContain('## Pass 2');
  });

  it('serialized output has no CRLF (LF-only)', () => {
    const md = createTestResults(FULL);
    expect(md).not.toContain('\r');
  });

  it('emits H1 "# Test Results — {chapter} — {date}"', () => {
    const md = createTestResults(FULL);
    expect(md.split('\n')[0]).toBe(
      '# Test Results — ch01-introduction — 2026-05-18',
    );
  });

  it('weak per-unit lines carry the trailing " *" marker', () => {
    const md = createTestResults(FULL);
    expect(md).toContain('- 02-marketing-mix: 3/5 (60%) *');
    expect(md).toContain('- 01-what-is-marketing: 5/5 (100%)');
    expect(md).not.toContain('- 01-what-is-marketing: 5/5 (100%) *');
  });

  it('CRLF round-trip stability: parse(create) under CRLF == under LF', () => {
    const md = createTestResults(FULL);
    const viaCrlf = parseTestResults(md.replace(/\n/g, '\r\n'));
    const viaLf = parseTestResults(md);
    expect(viaCrlf.data).toEqual(viaLf.data);
  });
});

// ─── testResultsFilename ────────────────────────────────────────────────────

describe('testResultsFilename', () => {
  it('produces test-YYYYMMDD-HHMMSS.md from a Date', () => {
    const d = new Date(Date.UTC(2026, 4, 18, 9, 7, 3));
    expect(testResultsFilename(d)).toBe('test-20260518-090703.md');
  });

  it('defaults to now when no arg given (shape only)', () => {
    expect(testResultsFilename()).toMatch(/^test-\d{8}-\d{6}\.md$/);
  });
});
