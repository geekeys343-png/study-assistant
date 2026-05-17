/**
 * tests/active-session.test.js
 *
 * Task 3 — active-session.md parser tests.
 * Tests: round-trip, lifecycle, persisted questions recoverable, update header/question,
 *        malformed→structured errors, CRLF-tolerance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseActiveSession,
  createActiveSession,
  updateActiveSession,
} from '../lib/active-session.js';

// ─── Fixture helpers ────────────────────────────────────────────────────────

const SAMPLE_QUESTIONS = [
  {
    format: 'MC',
    text: 'What are the four components of the marketing mix?',
    options: [
      'A) Product, Price, Place, Promotion',
      'B) Product, Price, Place, People',
      'C) Product, Pricing, Positioning, Promotion',
      'D) Product, Price, Platform, Promotion',
    ],
    answer: 'A',
    status: 'unanswered',
  },
  {
    format: 'SA',
    text: 'Define "product" in marketing terms.',
    options: [],
    answer: 'A good, service, or idea offered to satisfy needs',
    status: 'pending',
  },
  {
    format: 'TF',
    text: 'Place refers only to physical store locations.',
    options: [],
    answer: 'False',
    status: 'unanswered',
  },
  {
    format: 'MC',
    text: 'Which P covers advertising and sales?',
    options: [
      'A) Product',
      'B) Price',
      'C) Promotion',
      'D) Place',
    ],
    answer: 'C',
    status: 'unanswered',
  },
];

// ─── createActiveSession ─────────────────────────────────────────────────────

describe('createActiveSession', () => {
  it('creates serialized content with required H1', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    expect(content).toContain('# Active Session — ch01-introduction');
  });

  it('round-trip: create then parse recovers all header fields', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.unit).toBe('02-marketing-mix');
    expect(data.phase).toBe('checkpoint');
  });

  it('round-trip: create then parse recovers all 4 questions', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.questions).toHaveLength(4);
  });

  it('round-trip: MC question format, text, options, answer, status all recoverable', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const { data } = parseActiveSession(content);
    const q = data.questions[0];
    expect(q.format).toBe('MC');
    expect(q.text).toBe('What are the four components of the marketing mix?');
    expect(q.options).toHaveLength(4);
    expect(q.options[0]).toBe('A) Product, Price, Place, Promotion');
    expect(q.answer).toBe('A');
    expect(q.status).toBe('unanswered');
  });

  it('round-trip: SA question with no options recoverable', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const { data } = parseActiveSession(content);
    const q = data.questions[1];
    expect(q.format).toBe('SA');
    expect(q.text).toBe('Define "product" in marketing terms.');
    expect(q.options).toEqual([]);
    expect(q.answer).toBe('A good, service, or idea offered to satisfy needs');
    expect(q.status).toBe('pending');
  });

  it('round-trip: TF question recoverable', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const { data } = parseActiveSession(content);
    const q = data.questions[2];
    expect(q.format).toBe('TF');
    expect(q.text).toBe('Place refers only to physical store locations.');
    expect(q.answer).toBe('False');
    expect(q.status).toBe('unanswered');
  });

  it('createActiveSession output has no CRLF', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    expect(content).not.toContain('\r');
  });

  it('all three valid phases accepted', () => {
    for (const phase of ['explain', 'checkpoint', 'evaluate']) {
      const content = createActiveSession('ch01-introduction', '01-intro', phase, []);
      const { data, errors } = parseActiveSession(content);
      expect(errors.filter(e => e.field === 'phase')).toHaveLength(0);
      expect(data.phase).toBe(phase);
    }
  });
});

// ─── parseActiveSession ──────────────────────────────────────────────────────

describe('parseActiveSession', () => {
  it('parses spec verbatim example from §3.7', () => {
    const specExample = `# Active Session — ch01-introduction

- **Unit:** 02-marketing-mix
- **Phase:** checkpoint
- **Checkpoint index:** 2 of 4
- **Attempts on current question:** 1
- **Flagged so far:** 4Ps definition
- **Timestamp:** 2026-05-16T14:30:00

## Checkpoint Questions
1. [MC] What are the four components of the marketing mix? | A) Product, Price, Place, Promotion | B) Product, Price, Place, People | C) Product, Pricing, Positioning, Promotion | D) Product, Price, Platform, Promotion | **Answer: A** | **Status: correct**
2. [SA] Define "product" in marketing terms. | **Answer: A good, service, or idea offered to satisfy needs** | **Status: pending**
3. [TF] Place refers only to physical store locations. | **Answer: False** | **Status: unanswered**
4. [MC] Which P covers advertising and sales? | A) Product | B) Price | C) Promotion | D) Place | **Answer: C** | **Status: unanswered**
`;
    const { data, errors } = parseActiveSession(specExample);
    expect(errors).toEqual([]);
    expect(data.chapter).toBe('ch01-introduction');
    expect(data.unit).toBe('02-marketing-mix');
    expect(data.phase).toBe('checkpoint');
    expect(data.checkpointIndex).toBe('2 of 4');
    expect(data.attempts).toBe(1);
    expect(data.flagged).toBe('4Ps definition');
    expect(data.timestamp).toBe('2026-05-16T14:30:00');
    expect(data.questions).toHaveLength(4);

    // MC with status: correct
    expect(data.questions[0].format).toBe('MC');
    expect(data.questions[0].options).toHaveLength(4);
    expect(data.questions[0].answer).toBe('A');
    expect(data.questions[0].status).toBe('correct');

    // SA
    expect(data.questions[1].format).toBe('SA');
    expect(data.questions[1].options).toEqual([]);
    expect(data.questions[1].status).toBe('pending');

    // TF
    expect(data.questions[2].format).toBe('TF');
    expect(data.questions[2].answer).toBe('False');
  });

  it('CRLF input parses identically to LF input', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const crlf = content.replace(/\n/g, '\r\n');
    const lf = parseActiveSession(content);
    const cr = parseActiveSession(crlf);
    expect(cr.data).toEqual(lf.data);
    expect(cr.errors).toEqual(lf.errors);
  });

  it('malformed: missing H1 → error with field "h1"', () => {
    const bad = `- **Unit:** 02-mix\n- **Phase:** checkpoint\n- **Timestamp:** 2026-05-16T14:30:00\n`;
    const { errors } = parseActiveSession(bad);
    expect(errors.some(e => e.field === 'h1')).toBe(true);
  });

  it('malformed: invalid phase → structured error', () => {
    const bad = `# Active Session — ch01-introduction

- **Unit:** 02-mix
- **Phase:** study
- **Timestamp:** 2026-05-16T14:30:00
`;
    const { errors } = parseActiveSession(bad);
    expect(errors.some(e => e.field === 'phase')).toBe(true);
  });

  it('malformed: missing Timestamp → structured error', () => {
    const bad = `# Active Session — ch01-introduction

- **Unit:** 02-mix
- **Phase:** checkpoint
`;
    const { errors } = parseActiveSession(bad);
    expect(errors.some(e => e.field === 'timestamp')).toBe(true);
  });

  it('malformed: question with invalid status enum → structured error (stable field + named value)', () => {
    const bad = `# Active Session — ch01-introduction

- **Unit:** 02-mix
- **Phase:** checkpoint
- **Timestamp:** 2026-05-16T14:30:00

## Checkpoint Questions
1. [TF] Is this true? | **Answer: True** | **Status: wrong**
`;
    const { errors } = parseActiveSession(bad);
    // Pin the exact stable `field` id Tasks 6/7 consume + require the message
    // to name the offending value.
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'question[0].status',
        message: expect.stringContaining('"wrong"'),
      }),
    );
  });

  it('question text containing commas round-trips correctly', () => {
    const questionsWithCommas = [
      {
        format: 'MC',
        text: 'Which of the following: a, b, or c?',
        options: ['A) Option a, first', 'B) Option b, second', 'C) Option c, third'],
        answer: 'A',
        status: 'unanswered',
      },
    ];
    const content = createActiveSession('ch01-introduction', '01-intro', 'checkpoint', questionsWithCommas);
    const { data } = parseActiveSession(content);
    expect(data.questions[0].text).toBe('Which of the following: a, b, or c?');
    expect(data.questions[0].options[0]).toBe('A) Option a, first');
  });

  it('pipe-safe: question text with " | " and a bare "|" round-trips exactly', () => {
    const questions = [
      {
        format: 'SA',
        text: 'In a T-account, Debit | Credit columns balance. Is 2|3 a valid ratio | proportion?',
        options: [],
        answer: 'Yes, 2|3 expresses a 2-to-3 ratio',
        status: 'unanswered',
      },
    ];
    const content = createActiveSession('ch01-introduction', '01-intro', 'checkpoint', questions);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.questions).toHaveLength(1);
    expect(data.questions[0].text).toBe(
      'In a T-account, Debit | Credit columns balance. Is 2|3 a valid ratio | proportion?',
    );
    expect(data.questions[0].answer).toBe('Yes, 2|3 expresses a 2-to-3 ratio');
    expect(data.questions[0].options).toEqual([]);
  });

  it('pipe-safe: MC option text containing "|" round-trips, options array intact', () => {
    const questions = [
      {
        format: 'MC',
        text: 'Which expression is the current ratio?',
        options: [
          'A) Current Assets | Current Liabilities',
          'B) Assets - Liabilities | Equity',
          'C) Net Income | Revenue',
          'D) Debit | Credit',
        ],
        answer: 'A',
        status: 'unanswered',
      },
    ];
    const content = createActiveSession('ch01-introduction', '01-intro', 'checkpoint', questions);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.questions[0].options).toHaveLength(4);
    expect(data.questions[0].options[0]).toBe('A) Current Assets | Current Liabilities');
    expect(data.questions[0].options[3]).toBe('D) Debit | Credit');
    expect(data.questions[0].answer).toBe('A');
  });

  it('pipe-safe: answer containing "|" and a backslash round-trips', () => {
    const questions = [
      {
        format: 'SA',
        text: 'Express the quick ratio formula.',
        options: [],
        answer: '(Cash | Receivables) \\ Current Liabilities',
        status: 'pending',
      },
    ];
    const content = createActiveSession('ch01-introduction', '01-intro', 'checkpoint', questions);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.questions[0].answer).toBe('(Cash | Receivables) \\ Current Liabilities');
  });

  it('total round-trip: answer with a trailing space recovered byte-exact (no content trim)', () => {
    const questions = [
      { format: 'SA', text: 'Pick an option.', options: [], answer: 'A ', status: 'pending' },
    ];
    const content = createActiveSession('ch01-introduction', '01-intro', 'checkpoint', questions);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.questions[0].answer).toBe('A '); // trailing space preserved
  });

  it('total round-trip: text that is exactly " | " recovered byte-exact', () => {
    const questions = [
      { format: 'SA', text: ' | ', options: [], answer: 'x', status: 'pending' },
    ];
    const content = createActiveSession('ch01-introduction', '01-intro', 'checkpoint', questions);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.questions).toHaveLength(1);
    expect(data.questions[0].text).toBe(' | '); // pathological all-structural-looking text
    expect(data.questions[0].answer).toBe('x');
    expect(data.questions[0].options).toEqual([]);
  });

  it('total round-trip: an option with leading + trailing spaces recovered byte-exact', () => {
    const questions = [
      {
        format: 'MC',
        text: 'Choose:',
        options: ['  A) padded option  ', 'B) normal'],
        answer: 'A',
        status: 'unanswered',
      },
    ];
    const content = createActiveSession('ch01-introduction', '01-intro', 'checkpoint', questions);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.questions[0].options[0]).toBe('  A) padded option  '); // edge spaces kept
    expect(data.questions[0].options[1]).toBe('B) normal');
  });

  it('total round-trip: leading-space text recovered byte-exact (prefix regex not greedy)', () => {
    const questions = [
      { format: 'SA', text: ' leading space text', options: [], answer: 'y', status: 'pending' },
    ];
    const content = createActiveSession('ch01-introduction', '01-intro', 'checkpoint', questions);
    const { data, errors } = parseActiveSession(content);
    expect(errors).toEqual([]);
    expect(data.questions[0].text).toBe(' leading space text');
  });

  it('malformed: question line missing **Answer:** anchor → structured error, no silent truncation', () => {
    const bad = `# Active Session — ch01-introduction

- **Unit:** 02-mix
- **Phase:** checkpoint
- **Timestamp:** 2026-05-16T14:30:00

## Checkpoint Questions
1. [SA] A question with no answer marker | **Status: pending**
`;
    const { data, errors } = parseActiveSession(bad);
    expect(errors.length).toBeGreaterThan(0);
    expect(errors.some(e => /question\[0\]/.test(e.field) && /Answer/i.test(e.message))).toBe(true);
    // The malformed question must NOT be silently emitted as a partial.
    expect(data.questions).toHaveLength(0);
  });

  it('malformed: question line with bad [FMT] tag → structured error', () => {
    const bad = `# Active Session — ch01-introduction

- **Unit:** 02-mix
- **Phase:** checkpoint
- **Timestamp:** 2026-05-16T14:30:00

## Checkpoint Questions
1. [XYZ] Some prompt | **Answer: foo** | **Status: pending**
`;
    const { data, errors } = parseActiveSession(bad);
    expect(errors.some(e => e.field === 'question[0].format')).toBe(true);
    expect(data.questions).toHaveLength(0);
  });

  it('malformed: MC question with no options → structured error', () => {
    const bad = `# Active Session — ch01-introduction

- **Unit:** 02-mix
- **Phase:** checkpoint
- **Timestamp:** 2026-05-16T14:30:00

## Checkpoint Questions
1. [MC] An MC question that forgot its options | **Answer: A** | **Status: pending**
`;
    const { data, errors } = parseActiveSession(bad);
    expect(errors.some(e => e.field === 'question[0].options')).toBe(true);
    expect(data.questions).toHaveLength(0);
  });

  it('malformed: ≥3 segments + valid **Answer:** but non-bold Status → structured question[0].status error', () => {
    // Exercises the missing-**Status:**-anchor branch specifically: the line
    // splits into >=3 structural segments and the Answer marker is valid, but
    // the trailing segment is `Status: pending` (NOT bold) so the **Status:**
    // anchor regex fails. Must be a structured error, not a throw/partial.
    const bad = `# Active Session — ch01-introduction

- **Unit:** 02-mix
- **Phase:** checkpoint
- **Timestamp:** 2026-05-16T14:30:00

## Checkpoint Questions
1. [SA] q | **Answer: x** | Status: pending
`;
    const { data, errors } = parseActiveSession(bad);
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'question[0].status',
        message: expect.stringMatching(/Status/),
      }),
    );
    expect(data.questions).toHaveLength(0); // no silent partial
  });
});

// ─── updateActiveSession ─────────────────────────────────────────────────────

describe('updateActiveSession', () => {
  it('lifecycle: update phase from checkpoint to evaluate', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const updated = updateActiveSession(content, { phase: 'evaluate' });
    const { data, errors } = parseActiveSession(updated);
    expect(errors).toEqual([]);
    expect(data.phase).toBe('evaluate');
  });

  it('lifecycle: update checkpointIndex and attempts', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const updated = updateActiveSession(content, { checkpointIndex: '3 of 4', attempts: 2 });
    const { data } = parseActiveSession(updated);
    expect(data.checkpointIndex).toBe('3 of 4');
    expect(data.attempts).toBe(2);
  });

  it('lifecycle: update individual question status (mark q1 correct)', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const updated = updateActiveSession(content, { questionUpdates: [{ index: 0, status: 'correct' }] });
    const { data, errors } = parseActiveSession(updated);
    expect(errors).toEqual([]);
    expect(data.questions[0].status).toBe('correct');
    // other questions unchanged
    expect(data.questions[1].status).toBe('pending');
    expect(data.questions[2].status).toBe('unanswered');
  });

  it('lifecycle: update multiple question statuses', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const updated = updateActiveSession(content, {
      questionUpdates: [
        { index: 0, status: 'correct' },
        { index: 2, status: 'incorrect' },
      ],
    });
    const { data } = parseActiveSession(updated);
    expect(data.questions[0].status).toBe('correct');
    expect(data.questions[1].status).toBe('pending'); // unchanged
    expect(data.questions[2].status).toBe('incorrect');
    expect(data.questions[3].status).toBe('unanswered'); // unchanged
  });

  it('updating question status does not disturb question text/options/answer', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const updated = updateActiveSession(content, { questionUpdates: [{ index: 0, status: 'correct' }] });
    const { data } = parseActiveSession(updated);
    const q = data.questions[0];
    expect(q.text).toBe('What are the four components of the marketing mix?');
    expect(q.options).toHaveLength(4);
    expect(q.answer).toBe('A');
  });

  it('update flagged field', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const updated = updateActiveSession(content, { flagged: '4Ps definition' });
    const { data } = parseActiveSession(updated);
    expect(data.flagged).toBe('4Ps definition');
  });

  it('update output has no CRLF', () => {
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const updated = updateActiveSession(content, { phase: 'evaluate' });
    expect(updated).not.toContain('\r');
  });

  it('persisted questions lifecycle: create → update phase → parse → questions still recoverable', () => {
    // This is the critical "persisted questions recoverable" case from the task brief
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', SAMPLE_QUESTIONS);
    const afterUpdate = updateActiveSession(content, {
      phase: 'evaluate',
      checkpointIndex: '4 of 4',
      questionUpdates: [
        { index: 0, status: 'correct' },
        { index: 1, status: 'correct' },
        { index: 2, status: 'incorrect' },
        { index: 3, status: 'correct' },
      ],
    });
    const { data, errors } = parseActiveSession(afterUpdate);
    expect(errors).toEqual([]);
    expect(data.phase).toBe('evaluate');
    expect(data.questions).toHaveLength(4);
    expect(data.questions[0].status).toBe('correct');
    expect(data.questions[1].status).toBe('correct');
    expect(data.questions[2].status).toBe('incorrect');
    expect(data.questions[3].status).toBe('correct');
    // All question content preserved
    expect(data.questions[0].text).toBe('What are the four components of the marketing mix?');
    expect(data.questions[0].options).toHaveLength(4);
    expect(data.questions[1].answer).toBe('A good, service, or idea offered to satisfy needs');
  });

  it('pipe-safe lifecycle: create → update status → parse preserves pipes in text/options/answer', () => {
    const pipeQuestions = [
      {
        format: 'MC',
        text: 'Which formula gives the current ratio?',
        options: [
          'A) Current Assets | Current Liabilities',
          'B) Cash | Equity',
        ],
        answer: 'A',
        status: 'unanswered',
      },
      {
        format: 'SA',
        text: 'Explain Debit | Credit in a T-account.',
        options: [],
        answer: 'Debits left | Credits right',
        status: 'pending',
      },
    ];
    const content = createActiveSession('ch01-introduction', '02-marketing-mix', 'checkpoint', pipeQuestions);
    const updated = updateActiveSession(content, {
      phase: 'evaluate',
      questionUpdates: [
        { index: 0, status: 'correct' },
        { index: 1, status: 'incorrect' },
      ],
    });
    const { data, errors } = parseActiveSession(updated);
    expect(errors).toEqual([]);
    expect(data.questions[0].status).toBe('correct');
    expect(data.questions[0].text).toBe('Which formula gives the current ratio?');
    expect(data.questions[0].options[0]).toBe('A) Current Assets | Current Liabilities');
    expect(data.questions[0].options[1]).toBe('B) Cash | Equity');
    expect(data.questions[1].status).toBe('incorrect');
    expect(data.questions[1].text).toBe('Explain Debit | Credit in a T-account.');
    expect(data.questions[1].answer).toBe('Debits left | Credits right');
  });
});
