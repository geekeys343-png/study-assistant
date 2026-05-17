/**
 * tests/session-log.test.js
 *
 * Task 6 (controller decision) — sessions/session-{YYYYMMDD}-{HHMMSS}.md
 * parser + serializer tests.
 *
 * lib/session-log.js follows the EXACT Task 3 pure-parser pattern:
 *   - NO filesystem IO, NO lib/brain.js import.
 *   - parseSessionLog(content) → { data, errors } and NEVER throws.
 *   - createSessionLog(...) emits LF-only Markdown.
 *   - sessionLogFilename(date) → "session-YYYYMMDD-HHMMSS.md".
 *
 * Covers: round-trip, malformed → structured errors, CRLF-tolerance,
 * LF-only output, the §3.4 example, the filename helper.
 */

import { describe, it, expect } from 'vitest';
import {
  parseSessionLog,
  createSessionLog,
  sessionLogFilename,
} from '../lib/session-log.js';

// ─── Fixtures ───────────────────────────────────────────────────────────────

// The §3.4 canonical example, byte-for-byte.
const SPEC_EXAMPLE = `# Session Log — 2026-05-16

- **Goal:** Midterm Exam — Marketing Principles
- **Chapter:** ch01-introduction
- **Duration:** ~25 minutes
- **Units covered:** 01-what-is-marketing (complete), 02-marketing-mix (needs-review)
- **Concepts flagged:** 4Ps definition — confused product vs. place
- **Checkpoint scores:** Unit 01: 4/4, Unit 02: 2/4
- **Next up:** 03-market-environment
`;

// ─── parseSessionLog ────────────────────────────────────────────────────────

describe('parseSessionLog', () => {
  it('round-trip: parses the §3.4 canonical example', () => {
    const { data, errors } = parseSessionLog(SPEC_EXAMPLE);
    expect(errors).toEqual([]);
    expect(data.date).toBe('2026-05-16');
    expect(data.goal).toBe('Midterm Exam — Marketing Principles');
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.duration).toBe('~25 minutes');
    expect(data.unitsCovered).toEqual([
      { slug: '01-what-is-marketing', status: 'complete' },
      { slug: '02-marketing-mix', status: 'needs-review' },
    ]);
    expect(data.conceptsFlagged).toBe(
      '4Ps definition — confused product vs. place',
    );
    expect(data.checkpointScores).toEqual([
      { unit: 'Unit 01', score: '4/4' },
      { unit: 'Unit 02', score: '2/4' },
    ]);
    expect(data.nextUp).toBe('03-market-environment');
  });

  it('CRLF input parses identically to LF input', () => {
    const crlf = SPEC_EXAMPLE.replace(/\n/g, '\r\n');
    const lf = parseSessionLog(SPEC_EXAMPLE);
    const cr = parseSessionLog(crlf);
    expect(cr.data).toEqual(lf.data);
    expect(cr.errors).toEqual(lf.errors);
  });

  it('lone-CR input parses identically to LF input', () => {
    const cr = SPEC_EXAMPLE.replace(/\n/g, '\r');
    expect(parseSessionLog(cr).data).toEqual(parseSessionLog(SPEC_EXAMPLE).data);
  });

  it('unguided session: Goal "none" parses with no error', () => {
    const content = `# Session Log — 2026-05-17

- **Goal:** none
- **Chapter:** ch02-market-research
- **Duration:** ~10 minutes
- **Units covered:** 01-intro (complete)
- **Concepts flagged:** none
- **Checkpoint scores:** Unit 01: 3/4
- **Next up:** 02-surveys
`;
    const { data, errors } = parseSessionLog(content);
    expect(errors).toEqual([]);
    expect(data.goal).toBe('none');
    expect(data.chapter).toBe('ch02-market-research');
    expect(data.unitsCovered).toEqual([
      { slug: '01-intro', status: 'complete' },
    ]);
  });

  it('malformed: missing H1 → structured error, never throws', () => {
    const bad = `- **Goal:** X
- **Chapter:** ch01
- **Duration:** ~5 minutes
`;
    let res;
    expect(() => {
      res = parseSessionLog(bad);
    }).not.toThrow();
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.errors.some((e) => e.field === 'h1')).toBe(true);
  });

  it('malformed: missing required Chapter → structured error', () => {
    const bad = `# Session Log — 2026-05-16

- **Goal:** X
- **Duration:** ~5 minutes
`;
    const { errors } = parseSessionLog(bad);
    expect(errors.some((e) => e.field.toLowerCase().includes('chapter'))).toBe(
      true,
    );
  });

  it('empty string → structured error, never throws', () => {
    let res;
    expect(() => {
      res = parseSessionLog('');
    }).not.toThrow();
    expect(res.errors.length).toBeGreaterThan(0);
    expect(res.data.unitsCovered).toEqual([]);
    expect(res.data.checkpointScores).toEqual([]);
  });

  it('tolerates missing optional fields (flagged / next up absent)', () => {
    const content = `# Session Log — 2026-05-16

- **Goal:** none
- **Chapter:** ch01-introduction
- **Duration:** ~8 minutes
- **Units covered:** 01-intro (in-progress)
`;
    const { data, errors } = parseSessionLog(content);
    expect(errors).toEqual([]);
    expect(data.conceptsFlagged).toBeNull();
    expect(data.nextUp).toBeNull();
    expect(data.checkpointScores).toEqual([]);
  });
});

// ─── createSessionLog ───────────────────────────────────────────────────────

describe('createSessionLog', () => {
  it('round-trip: createSessionLog → parseSessionLog recovers all fields', () => {
    const md = createSessionLog({
      date: '2026-05-16',
      goal: 'Midterm Exam — Marketing Principles',
      chapter: 'ch01-introduction',
      duration: '~25 minutes',
      unitsCovered: [
        { slug: '01-what-is-marketing', status: 'complete' },
        { slug: '02-marketing-mix', status: 'needs-review' },
      ],
      conceptsFlagged: '4Ps definition — confused product vs. place',
      checkpointScores: [
        { unit: 'Unit 01', score: '4/4' },
        { unit: 'Unit 02', score: '2/4' },
      ],
      nextUp: '03-market-environment',
    });
    const { data, errors } = parseSessionLog(md);
    expect(errors).toEqual([]);
    expect(data).toEqual({
      date: '2026-05-16',
      goal: 'Midterm Exam — Marketing Principles',
      chapter: 'ch01-introduction',
      duration: '~25 minutes',
      unitsCovered: [
        { slug: '01-what-is-marketing', status: 'complete' },
        { slug: '02-marketing-mix', status: 'needs-review' },
      ],
      conceptsFlagged: '4Ps definition — confused product vs. place',
      checkpointScores: [
        { unit: 'Unit 01', score: '4/4' },
        { unit: 'Unit 02', score: '2/4' },
      ],
      nextUp: '03-market-environment',
    });
  });

  it('emits H1 "# Session Log — {date}"', () => {
    const md = createSessionLog({
      date: '2026-05-16',
      chapter: 'ch01-introduction',
    });
    expect(md.split('\n')[0]).toBe('# Session Log — 2026-05-16');
  });

  it('serialized output has no CRLF (LF-only)', () => {
    const md = createSessionLog({
      date: '2026-05-16',
      goal: 'none',
      chapter: 'ch01-introduction',
      duration: '~5 minutes',
      unitsCovered: [{ slug: '01-intro', status: 'complete' }],
      conceptsFlagged: 'none',
      checkpointScores: [{ unit: 'Unit 01', score: '4/4' }],
      nextUp: '02-next',
    });
    expect(md).not.toContain('\r');
  });

  it('defaults: unguided goal serializes as "none" and round-trips', () => {
    const md = createSessionLog({
      date: '2026-05-16',
      chapter: 'ch01-introduction',
      duration: '~5 minutes',
      unitsCovered: [],
      checkpointScores: [],
    });
    const { data, errors } = parseSessionLog(md);
    expect(errors).toEqual([]);
    expect(data.goal).toBe('none');
    expect(data.unitsCovered).toEqual([]);
  });

  it('CRLF round-trip stability: parse(create) under CRLF == under LF', () => {
    const md = createSessionLog({
      date: '2026-05-16',
      goal: 'G',
      chapter: 'ch01-introduction',
      duration: '~9 minutes',
      unitsCovered: [{ slug: '01-a', status: 'complete' }],
      conceptsFlagged: 'none',
      checkpointScores: [{ unit: 'Unit 01', score: '4/4' }],
      nextUp: '02-b',
    });
    const viaCrlf = parseSessionLog(md.replace(/\n/g, '\r\n'));
    const viaLf = parseSessionLog(md);
    expect(viaCrlf.data).toEqual(viaLf.data);
  });
});

// ─── sessionLogFilename ─────────────────────────────────────────────────────

describe('sessionLogFilename', () => {
  it('produces session-YYYYMMDD-HHMMSS.md from a Date', () => {
    const d = new Date(Date.UTC(2026, 4, 16, 14, 30, 5));
    expect(sessionLogFilename(d)).toBe('session-20260516-143005.md');
  });

  it('zero-pads every component', () => {
    const d = new Date(Date.UTC(2026, 0, 3, 4, 5, 6));
    expect(sessionLogFilename(d)).toBe('session-20260103-040506.md');
  });

  it('defaults to now when no arg given (shape only)', () => {
    expect(sessionLogFilename()).toMatch(/^session-\d{8}-\d{6}\.md$/);
  });
});
