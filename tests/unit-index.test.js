/**
 * tests/unit-index.test.js
 *
 * Task 3 — unit-index.md parser tests.
 * Tests: round-trip, create, malformed→structured errors, CRLF-tolerance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseUnitIndex,
  createUnitIndex,
} from '../lib/unit-index.js';

// ─── Fixture helpers ────────────────────────────────────────────────────────

const CLEAN_UNIT_INDEX = `# Unit Index — ch01-introduction

| # | Slug | Title | Headings | Key Terms | Words | Source |
|---|------|-------|----------|-----------|-------|--------|
| 01 | 01-what-is-marketing | What is Marketing | Marketing Definition, Evolution of Marketing | marketing, exchange, value proposition | 1240 | lecture-slides.pdf:1-14 |
| 02 | 02-marketing-mix | The Marketing Mix | The Four Ps, Product Decisions, Pricing | marketing mix, 4Ps, product, price, place, promotion | 1850 | lecture-slides.pdf:15-28 |
`;

const SAMPLE_UNITS = [
  {
    num: '01',
    slug: '01-what-is-marketing',
    title: 'What is Marketing',
    headings: ['Marketing Definition', 'Evolution of Marketing'],
    keyTerms: ['marketing', 'exchange', 'value proposition'],
    words: 1240,
    source: 'lecture-slides.pdf:1-14',
  },
  {
    num: '02',
    slug: '02-marketing-mix',
    title: 'The Marketing Mix',
    headings: ['The Four Ps', 'Product Decisions', 'Pricing'],
    keyTerms: ['marketing mix', '4Ps', 'product', 'price', 'place', 'promotion'],
    words: 1850,
    source: 'lecture-slides.pdf:15-28',
  },
];

// ─── createUnitIndex ─────────────────────────────────────────────────────────

describe('createUnitIndex', () => {
  it('creates content with correct H1', () => {
    const content = createUnitIndex('ch01-introduction', SAMPLE_UNITS);
    expect(content).toContain('# Unit Index — ch01-introduction');
  });

  it('creates content with pipe table header', () => {
    const content = createUnitIndex('ch01-introduction', SAMPLE_UNITS);
    expect(content).toContain('| # | Slug | Title | Headings | Key Terms | Words | Source |');
  });

  it('createUnitIndex output has no CRLF', () => {
    const content = createUnitIndex('ch01-introduction', SAMPLE_UNITS);
    expect(content).not.toContain('\r');
  });
});

// ─── parseUnitIndex ──────────────────────────────────────────────────────────

describe('parseUnitIndex', () => {
  it('round-trip: parses clean fixture', () => {
    const { data, errors } = parseUnitIndex(CLEAN_UNIT_INDEX);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.units).toHaveLength(2);
  });

  it('round-trip: parses unit fields correctly', () => {
    const { data } = parseUnitIndex(CLEAN_UNIT_INDEX);
    const u = data.units[0];
    expect(u.num).toBe('01');
    expect(u.slug).toBe('01-what-is-marketing');
    expect(u.title).toBe('What is Marketing');
    expect(u.headings).toEqual(['Marketing Definition', 'Evolution of Marketing']);
    expect(u.keyTerms).toEqual(['marketing', 'exchange', 'value proposition']);
    expect(u.words).toBe(1240);
    expect(u.source).toBe('lecture-slides.pdf:1-14');
  });

  it('round-trip: second unit parses correctly', () => {
    const { data } = parseUnitIndex(CLEAN_UNIT_INDEX);
    const u = data.units[1];
    expect(u.num).toBe('02');
    expect(u.slug).toBe('02-marketing-mix');
    expect(u.keyTerms).toContain('4Ps');
    expect(u.words).toBe(1850);
  });

  it('round-trip: create → parse recovers all fields', () => {
    const content = createUnitIndex('ch01-introduction', SAMPLE_UNITS);
    const { data, errors } = parseUnitIndex(content);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.units).toHaveLength(2);
    const u0 = data.units[0];
    expect(u0.slug).toBe('01-what-is-marketing');
    expect(u0.headings).toEqual(['Marketing Definition', 'Evolution of Marketing']);
    expect(u0.keyTerms).toEqual(['marketing', 'exchange', 'value proposition']);
    expect(u0.words).toBe(1240);
  });

  it('CRLF input parses identically to LF input', () => {
    const crlf = CLEAN_UNIT_INDEX.replace(/\n/g, '\r\n');
    const lf = parseUnitIndex(CLEAN_UNIT_INDEX);
    const cr = parseUnitIndex(crlf);
    expect(cr.data).toEqual(lf.data);
    expect(cr.errors).toEqual(lf.errors);
  });

  it('malformed: missing H1 → error with field "h1"', () => {
    const bad = `| # | Slug | Title | Headings | Key Terms | Words | Source |
|---|------|-------|----------|-----------|-------|--------|
| 01 | 01-intro | Intro | H1 | term | 100 | file.pdf:1 |
`;
    const { errors } = parseUnitIndex(bad);
    expect(errors.some(e => e.field === 'h1')).toBe(true);
  });

  it('malformed: missing required column (no Words column) → structured error', () => {
    const bad = `# Unit Index — ch01-introduction

| # | Slug | Title | Headings | Key Terms | Source |
|---|------|-------|----------|-----------|--------|
| 01 | 01-intro | Intro | H1 | term | file.pdf:1 |
`;
    const { errors } = parseUnitIndex(bad);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('malformed: missing table entirely → structured error', () => {
    const bad = `# Unit Index — ch01-introduction

No table here, just some text.
`;
    const { errors } = parseUnitIndex(bad);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.field.toLowerCase().includes('table') || e.message.toLowerCase().includes('table'))).toBe(true);
  });

  it('words field is a Number (not a string)', () => {
    const { data } = parseUnitIndex(CLEAN_UNIT_INDEX);
    expect(typeof data.units[0].words).toBe('number');
    expect(typeof data.units[1].words).toBe('number');
  });

  it('empty string → errors for missing H1', () => {
    const { errors } = parseUnitIndex('');
    expect(errors.some(e => e.field === 'h1')).toBe(true);
  });

  it('single unit with single heading round-trips', () => {
    const units = [
      {
        num: '01',
        slug: '01-intro',
        title: 'Introduction',
        headings: ['Overview'],
        keyTerms: ['concept'],
        words: 500,
        source: 'slides.pdf:1-5',
      },
    ];
    const content = createUnitIndex('ch01-introduction', units);
    const { data, errors } = parseUnitIndex(content);
    expect(errors).toEqual([]);
    expect(data.units[0].headings).toEqual(['Overview']);
    expect(data.units[0].keyTerms).toEqual(['concept']);
  });
});
