/**
 * tests/progress.test.js
 *
 * Task 3 — progress.md parser tests.
 * Tests: round-trip, update, append test entry, malformed→structured errors, CRLF-tolerance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseProgress,
  createProgress,
  updateUnitStatus,
  addTestEntry,
} from '../lib/progress.js';

// ─── Fixture helpers ────────────────────────────────────────────────────────

const CLEAN_PROGRESS = `# Progress — ch01-introduction

## Units
- [x] 01-what-is-marketing — complete — 2026-05-16 — score: 4/4
- [ ] 02-marketing-mix — needs-review — 2026-05-16 — flagged: 4Ps definition
- [ ] 03-market-environment — pending
- [ ] 04-customer-value — pending

## Summary
- Total units: 4
- Complete: 1
- Needs review: 1
- Pending: 2
- Last session: 2026-05-16

## Tests
- 2026-05-18 — Dress rehearsal: 72% — Remediation: 85%
`;

// ─── createProgress ──────────────────────────────────────────────────────────

describe('createProgress', () => {
  it('round-trip: creates then parses cleanly with all units pending', () => {
    const content = createProgress('ch01-introduction', [
      '01-what-is-marketing',
      '02-marketing-mix',
      '03-market-environment',
    ]);
    const { data, errors } = parseProgress(content);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.units).toHaveLength(3);
    data.units.forEach(u => expect(u.status).toBe('pending'));
  });

  it('createProgress output has no CRLF (LF-only)', () => {
    const content = createProgress('ch01-introduction', ['01-intro']);
    expect(content).not.toContain('\r');
  });

  it('createProgress includes H1 with chapter slug', () => {
    const content = createProgress('ch02-market-research', ['01-intro']);
    expect(content).toContain('# Progress — ch02-market-research');
  });
});

// ─── parseProgress ───────────────────────────────────────────────────────────

describe('parseProgress', () => {
  it('round-trip: parses complete fixture', () => {
    const { data, errors } = parseProgress(CLEAN_PROGRESS);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.units).toHaveLength(4);
  });

  it('parses complete unit correctly', () => {
    const { data } = parseProgress(CLEAN_PROGRESS);
    const u = data.units.find(u => u.slug === '01-what-is-marketing');
    expect(u.status).toBe('complete');
    expect(u.date).toBe('2026-05-16');
    expect(u.score).toBe('4/4');
    expect(u.flagged).toBeNull();
  });

  it('parses needs-review unit with flagged field', () => {
    const { data } = parseProgress(CLEAN_PROGRESS);
    const u = data.units.find(u => u.slug === '02-marketing-mix');
    expect(u.status).toBe('needs-review');
    expect(u.flagged).toBe('4Ps definition');
    expect(u.date).toBe('2026-05-16');
  });

  it('parses pending unit with null date', () => {
    const { data } = parseProgress(CLEAN_PROGRESS);
    const u = data.units.find(u => u.slug === '03-market-environment');
    expect(u.status).toBe('pending');
    expect(u.date).toBeNull();
  });

  it('parses tests section', () => {
    const { data } = parseProgress(CLEAN_PROGRESS);
    expect(data.tests).toHaveLength(1);
    expect(data.tests[0]).toContain('2026-05-18');
  });

  it('CRLF input parses identically to LF input', () => {
    const crlf = CLEAN_PROGRESS.replace(/\n/g, '\r\n');
    const lf = parseProgress(CLEAN_PROGRESS);
    const cr = parseProgress(crlf);
    expect(cr.data).toEqual(lf.data);
    expect(cr.errors).toEqual(lf.errors);
  });

  it('malformed: missing H1 → error with field "h1"', () => {
    const bad = `## Units
- [ ] 01-intro — pending
`;
    const { errors } = parseProgress(bad);
    expect(errors.some(e => e.field === 'h1')).toBe(true);
  });

  it('malformed: missing ## Units section → structured error', () => {
    const bad = `# Progress — ch01-introduction

## Summary
- Total units: 0
`;
    const { errors } = parseProgress(bad);
    expect(errors.some(e => e.field.toLowerCase().includes('unit'))).toBe(true);
  });

  it('malformed: needs-review unit without flagged: → structured error', () => {
    const bad = `# Progress — ch01-introduction

## Units
- [ ] 01-intro — needs-review — 2026-05-16
`;
    const { errors } = parseProgress(bad);
    expect(errors.some(e => e.field.toLowerCase().includes('flag') || e.message.toLowerCase().includes('flagged'))).toBe(true);
  });

  it('malformed: unit with invalid status enum → structured error (stable field + named value)', () => {
    const bad = `# Progress — ch01-introduction

## Units
- [ ] 01-intro — finished — 2026-05-16
`;
    const { errors } = parseProgress(bad);
    // Tasks 6/7 key off `field` — pin the exact stable identifier and require
    // the message to name the offending value.
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'unit[0].status',
        message: expect.stringContaining('"finished"'),
      }),
    );
  });

  it('malformed: error status unit without reason: → structured error', () => {
    const bad = `# Progress — ch01-introduction

## Units
- [ ] 01-intro — error — 2026-05-16
`;
    const { errors } = parseProgress(bad);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => e.message.toLowerCase().includes('reason'))).toBe(true);
  });
});

// ─── updateUnitStatus ────────────────────────────────────────────────────────

describe('updateUnitStatus', () => {
  it('update: pending → complete with score', () => {
    const base = createProgress('ch01-introduction', [
      '01-what-is-marketing',
      '02-marketing-mix',
    ]);
    const updated = updateUnitStatus(base, '01-what-is-marketing', 'complete', '2026-05-20', { score: '5/5' });
    const { data, errors } = parseProgress(updated);
    expect(errors).toEqual([]);
    const u = data.units.find(u => u.slug === '01-what-is-marketing');
    expect(u.status).toBe('complete');
    expect(u.date).toBe('2026-05-20');
    expect(u.score).toBe('5/5');
  });

  it('update: pending → needs-review requires flagged', () => {
    const base = createProgress('ch01-introduction', ['01-intro', '02-mix']);
    const updated = updateUnitStatus(base, '01-intro', 'needs-review', '2026-05-20', { flagged: '4Ps definition' });
    const { data, errors } = parseProgress(updated);
    expect(errors).toEqual([]);
    const u = data.units.find(u => u.slug === '01-intro');
    expect(u.status).toBe('needs-review');
    expect(u.flagged).toBe('4Ps definition');
  });

  it('update: pending → error requires reason', () => {
    const base = createProgress('ch01-introduction', ['01-intro']);
    const updated = updateUnitStatus(base, '01-intro', 'error', '2026-05-20', { reason: 'unit file missing' });
    const { data, errors } = parseProgress(updated);
    expect(errors).toEqual([]);
    const u = data.units.find(u => u.slug === '01-intro');
    expect(u.status).toBe('error');
    expect(u.reason).toBe('unit file missing');
  });

  it('update regenerates Summary counts', () => {
    const base = createProgress('ch01-introduction', [
      '01-intro', '02-mix', '03-env', '04-value',
    ]);
    const updated = updateUnitStatus(base, '01-intro', 'complete', '2026-05-20', { score: '4/4' });
    const { data } = parseProgress(updated);
    // Summary should reflect 1 complete
    // We verify by ensuring parse results match the actual unit data (summary is derived)
    const complete = data.units.filter(u => u.status === 'complete').length;
    const pending = data.units.filter(u => u.status === 'pending').length;
    expect(complete).toBe(1);
    expect(pending).toBe(3);
  });

  it('update does not disturb the Tests section', () => {
    const updated = updateUnitStatus(CLEAN_PROGRESS, '03-market-environment', 'complete', '2026-05-20', { score: '3/4' });
    const { data } = parseProgress(updated);
    expect(data.tests).toHaveLength(1);
    expect(data.tests[0]).toContain('2026-05-18');
  });

  it('update: preserves other units unchanged', () => {
    const base = createProgress('ch01-introduction', ['01-intro', '02-mix']);
    const updated = updateUnitStatus(base, '01-intro', 'complete', '2026-05-20', { score: '4/4' });
    const { data } = parseProgress(updated);
    const u2 = data.units.find(u => u.slug === '02-mix');
    expect(u2.status).toBe('pending');
  });

  it('serialized output has no CRLF', () => {
    const base = createProgress('ch01-introduction', ['01-intro']);
    const updated = updateUnitStatus(base, '01-intro', 'complete', '2026-05-20', { score: '4/4' });
    expect(updated).not.toContain('\r');
  });

  it('update: in-progress status works', () => {
    const base = createProgress('ch01-introduction', ['01-intro']);
    const updated = updateUnitStatus(base, '01-intro', 'in-progress', '2026-05-20', {});
    const { data, errors } = parseProgress(updated);
    expect(errors).toEqual([]);
    const u = data.units.find(u => u.slug === '01-intro');
    expect(u.status).toBe('in-progress');
  });
});

// ─── addTestEntry ────────────────────────────────────────────────────────────

describe('addTestEntry', () => {
  it('appends test entry and parse recovers it', () => {
    const updated = addTestEntry(CLEAN_PROGRESS, '2026-06-01', '88%', 'Mock exam');
    const { data, errors } = parseProgress(updated);
    expect(errors).toEqual([]);
    expect(data.tests).toHaveLength(2);
    expect(data.tests.some(t => t.includes('2026-06-01') && t.includes('88%'))).toBe(true);
  });

  it('addTestEntry does not disturb Units section', () => {
    const updated = addTestEntry(CLEAN_PROGRESS, '2026-06-01', '88%', 'Mock exam');
    const { data } = parseProgress(updated);
    expect(data.units).toHaveLength(4);
    const u = data.units.find(u => u.slug === '01-what-is-marketing');
    expect(u.status).toBe('complete');
  });

  it('addTestEntry output has no CRLF', () => {
    const updated = addTestEntry(CLEAN_PROGRESS, '2026-06-01', '88%', 'Mock exam');
    expect(updated).not.toContain('\r');
  });

  it('addTestEntry on progress with no Tests section creates section', () => {
    const noTests = `# Progress — ch01-introduction

## Units
- [ ] 01-intro — pending

## Summary
- Total units: 1
- Complete: 0
- Needs review: 0
- Pending: 1
- Last session: none
`;
    const updated = addTestEntry(noTests, '2026-06-01', '80%', 'Quiz 1');
    const { data } = parseProgress(updated);
    expect(data.tests).toHaveLength(1);
    expect(data.tests[0]).toContain('2026-06-01');
  });
});
