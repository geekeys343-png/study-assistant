/**
 * tests/registry.test.js
 *
 * Task 3 — registry.md parser tests.
 * Tests: round-trip, append, update, malformed→structured errors, CRLF-tolerance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseRegistry,
  addRegistryEntry,
  updateLastSession,
} from '../lib/registry.js';

// ─── Fixture helpers ────────────────────────────────────────────────────────

const CLEAN_REGISTRY = `# Study Registry

## Marketing / Principles-of-Marketing-Dr-Ahmed
- **Chapters:** ch01-introduction, ch02-market-research
- **Added:** 2026-05-16
- **Last session:** 2026-05-18
`;

const TWO_ENTRY_REGISTRY = `# Study Registry

## Marketing / Principles-of-Marketing-Dr-Ahmed
- **Chapters:** ch01-introduction, ch02-market-research
- **Added:** 2026-05-16
- **Last session:** 2026-05-18

## Finance / Financial-Accounting-Dr-Smith
- **Chapters:** ch01-intro, ch02-balance-sheet
- **Added:** 2026-05-17
- **Last session:** 2026-05-19
`;

// ─── parseRegistry ───────────────────────────────────────────────────────────

describe('parseRegistry', () => {
  it('round-trip: parses clean single-entry registry', () => {
    const { data, errors } = parseRegistry(CLEAN_REGISTRY);
    expect(errors).toEqual([]);
    expect(data.entries).toHaveLength(1);
    const e = data.entries[0];
    expect(e.subject).toBe('Marketing');
    expect(e.course).toBe('Principles-of-Marketing-Dr-Ahmed');
    expect(e.chapters).toEqual(['ch01-introduction', 'ch02-market-research']);
    expect(e.added).toBe('2026-05-16');
    expect(e.lastSession).toBe('2026-05-18');
  });

  it('round-trip: parses two-entry registry', () => {
    const { data, errors } = parseRegistry(TWO_ENTRY_REGISTRY);
    expect(errors).toEqual([]);
    expect(data.entries).toHaveLength(2);
    expect(data.entries[0].subject).toBe('Marketing');
    expect(data.entries[1].subject).toBe('Finance');
    expect(data.entries[1].course).toBe('Financial-Accounting-Dr-Smith');
    expect(data.entries[1].chapters).toEqual(['ch01-intro', 'ch02-balance-sheet']);
  });

  it('CRLF input parses identically to LF input', () => {
    const crlf = CLEAN_REGISTRY.replace(/\n/g, '\r\n');
    const lf = parseRegistry(CLEAN_REGISTRY);
    const cr = parseRegistry(crlf);
    expect(cr.data).toEqual(lf.data);
    expect(cr.errors).toEqual(lf.errors);
  });

  it('malformed: missing H1 → errors include missing_h1', () => {
    const bad = `## Marketing / Principles-of-Marketing-Dr-Ahmed
- **Chapters:** ch01
- **Added:** 2026-05-16
- **Last session:** 2026-05-16
`;
    const { data, errors } = parseRegistry(bad);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.field === 'h1')).toBe(true);
  });

  it('malformed: entry missing Added field → structured error per entry', () => {
    const bad = `# Study Registry

## Marketing / Principles-of-Marketing-Dr-Ahmed
- **Chapters:** ch01-introduction
- **Last session:** 2026-05-16
`;
    const { data, errors } = parseRegistry(bad);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.field.includes('Added') || e.field.includes('added'))).toBe(true);
  });

  it('malformed: entry missing Chapters field → structured error', () => {
    const bad = `# Study Registry

## Marketing / Principles-of-Marketing-Dr-Ahmed
- **Added:** 2026-05-16
- **Last session:** 2026-05-16
`;
    const { errors } = parseRegistry(bad);
    expect(errors.some(e => e.field.toLowerCase().includes('chapter'))).toBe(true);
  });

  it('malformed: H2 with no slash separator → structured error', () => {
    const bad = `# Study Registry

## MarketingNoCourse
- **Chapters:** ch01
- **Added:** 2026-05-16
- **Last session:** 2026-05-16
`;
    const { errors } = parseRegistry(bad);
    expect(errors.length).toBeGreaterThan(0);
  });

  it('empty string → errors for missing H1', () => {
    const { errors } = parseRegistry('');
    expect(errors.some(e => e.field === 'h1')).toBe(true);
  });

  it('returns salvaged data alongside errors when possible', () => {
    // One good entry + one bad entry — should salvage the good one
    const mixed = `# Study Registry

## Marketing / Principles-of-Marketing-Dr-Ahmed
- **Chapters:** ch01-introduction
- **Added:** 2026-05-16
- **Last session:** 2026-05-16

## BadEntry
- **Chapters:** ch01
- **Added:** 2026-05-16
- **Last session:** 2026-05-16
`;
    const { data, errors } = parseRegistry(mixed);
    expect(errors.length).toBeGreaterThan(0);
    // at least the good entry should be salvaged
    expect(data.entries.length).toBeGreaterThanOrEqual(1);
    expect(data.entries.some(e => e.subject === 'Marketing')).toBe(true);
  });
});

// ─── addRegistryEntry ────────────────────────────────────────────────────────

describe('addRegistryEntry', () => {
  it('append: adds a new entry and parse recovers it', () => {
    const newEntry = {
      subject: 'Finance',
      course: 'Financial-Accounting-Dr-Smith',
      chapters: ['ch01-intro'],
      added: '2026-05-17',
      lastSession: '2026-05-17',
    };
    const updated = addRegistryEntry(CLEAN_REGISTRY, newEntry);
    const { data, errors } = parseRegistry(updated);
    expect(errors).toEqual([]);
    expect(data.entries).toHaveLength(2);
    const added = data.entries.find(e => e.course === 'Financial-Accounting-Dr-Smith');
    expect(added).toBeDefined();
    expect(added.subject).toBe('Finance');
    expect(added.chapters).toEqual(['ch01-intro']);
    expect(added.added).toBe('2026-05-17');
  });

  it('serialized output has no CRLF (LF-only)', () => {
    const newEntry = {
      subject: 'Strategy',
      course: 'Business-Strategy-Dr-Jones',
      chapters: ['ch01-intro'],
      added: '2026-05-17',
      lastSession: '2026-05-17',
    };
    const updated = addRegistryEntry(CLEAN_REGISTRY, newEntry);
    expect(updated).not.toContain('\r');
  });

  it('append preserves existing entries', () => {
    const newEntry = {
      subject: 'Strategy',
      course: 'Business-Strategy-Dr-Jones',
      chapters: ['ch01-intro', 'ch02-competitive'],
      added: '2026-05-17',
      lastSession: '2026-05-17',
    };
    const updated = addRegistryEntry(CLEAN_REGISTRY, newEntry);
    const { data } = parseRegistry(updated);
    expect(data.entries.some(e => e.subject === 'Marketing')).toBe(true);
    expect(data.entries.some(e => e.subject === 'Strategy')).toBe(true);
  });
});

// ─── updateLastSession ────────────────────────────────────────────────────────

describe('updateLastSession', () => {
  it('update: modifies Last session and parse recovers new date', () => {
    const updated = updateLastSession(
      CLEAN_REGISTRY,
      'Marketing',
      'Principles-of-Marketing-Dr-Ahmed',
      '2026-06-01',
    );
    const { data, errors } = parseRegistry(updated);
    expect(errors).toEqual([]);
    const entry = data.entries.find(e => e.course === 'Principles-of-Marketing-Dr-Ahmed');
    expect(entry.lastSession).toBe('2026-06-01');
  });

  it('update preserves other entry fields unchanged', () => {
    const updated = updateLastSession(
      CLEAN_REGISTRY,
      'Marketing',
      'Principles-of-Marketing-Dr-Ahmed',
      '2026-06-01',
    );
    const { data } = parseRegistry(updated);
    const entry = data.entries[0];
    expect(entry.added).toBe('2026-05-16');
    expect(entry.chapters).toEqual(['ch01-introduction', 'ch02-market-research']);
  });

  it('update in multi-entry registry updates only the correct entry', () => {
    const updated = updateLastSession(
      TWO_ENTRY_REGISTRY,
      'Marketing',
      'Principles-of-Marketing-Dr-Ahmed',
      '2026-06-10',
    );
    const { data } = parseRegistry(updated);
    const mkt = data.entries.find(e => e.course === 'Principles-of-Marketing-Dr-Ahmed');
    const fin = data.entries.find(e => e.course === 'Financial-Accounting-Dr-Smith');
    expect(mkt.lastSession).toBe('2026-06-10');
    expect(fin.lastSession).toBe('2026-05-19'); // unchanged
  });

  it('serialized output has no CRLF (LF-only)', () => {
    const updated = updateLastSession(
      CLEAN_REGISTRY,
      'Marketing',
      'Principles-of-Marketing-Dr-Ahmed',
      '2026-06-01',
    );
    expect(updated).not.toContain('\r');
  });
});
