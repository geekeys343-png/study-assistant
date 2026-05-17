/**
 * tests/goals.test.js
 *
 * Task 3 — goals.md parser tests.
 * Tests: round-trip, create/append, update status, malformed→structured errors, CRLF-tolerance.
 */

import { describe, it, expect } from 'vitest';
import {
  parseGoals,
  createGoal,
  updateGoalStatus,
} from '../lib/goals.js';

// ─── Fixture helpers ────────────────────────────────────────────────────────

const CLEAN_GOALS = `# Goals — Principles-of-Marketing-Dr-Ahmed

## Midterm Exam
- **Date:** 2026-06-01
- **Chapters:** ch01-introduction, ch02-market-research, ch03-consumer-behavior
- **Status:** in-progress
- **Notes:** Focus on market research methods
`;

const TWO_GOAL_GOALS = `# Goals — Principles-of-Marketing-Dr-Ahmed

## Midterm Exam
- **Date:** 2026-06-01
- **Chapters:** ch01-introduction, ch02-market-research
- **Status:** in-progress
- **Notes:** Focus on chapter 1

## Final Exam
- **Date:** 2026-07-15
- **Chapters:** ch01-introduction, ch02-market-research, ch03-consumer-behavior, ch04-strategy
- **Status:** active
`;

// ─── parseGoals ───────────────────────────────────────────────────────────────

describe('parseGoals', () => {
  it('round-trip: parses clean single-goal file', () => {
    const { data, errors } = parseGoals(CLEAN_GOALS);
    expect(errors).toEqual([]);
    expect(data.course).toBe('Principles-of-Marketing-Dr-Ahmed');
    expect(data.goals).toHaveLength(1);
    const g = data.goals[0];
    expect(g.name).toBe('Midterm Exam');
    expect(g.date).toBe('2026-06-01');
    expect(g.chapters).toEqual([
      'ch01-introduction',
      'ch02-market-research',
      'ch03-consumer-behavior',
    ]);
    expect(g.status).toBe('in-progress');
    expect(g.notes).toBe('Focus on market research methods');
  });

  it('round-trip: parses two-goal file', () => {
    const { data, errors } = parseGoals(TWO_GOAL_GOALS);
    expect(errors).toEqual([]);
    expect(data.goals).toHaveLength(2);
    expect(data.goals[0].name).toBe('Midterm Exam');
    expect(data.goals[1].name).toBe('Final Exam');
    expect(data.goals[1].status).toBe('active');
    expect(data.goals[1].notes).toBeNull();
  });

  it('CRLF input parses identically to LF input', () => {
    const crlf = CLEAN_GOALS.replace(/\n/g, '\r\n');
    const lf = parseGoals(CLEAN_GOALS);
    const cr = parseGoals(crlf);
    expect(cr.data).toEqual(lf.data);
    expect(cr.errors).toEqual(lf.errors);
  });

  it('malformed: missing H1 → error with field "h1"', () => {
    const bad = `## Midterm Exam
- **Date:** 2026-06-01
- **Chapters:** ch01
- **Status:** active
`;
    const { errors } = parseGoals(bad);
    expect(errors.some(e => e.field === 'h1')).toBe(true);
  });

  it('malformed: goal missing Status → structured error', () => {
    const bad = `# Goals — Principles-of-Marketing-Dr-Ahmed

## Midterm Exam
- **Date:** 2026-06-01
- **Chapters:** ch01-introduction
`;
    const { errors } = parseGoals(bad);
    expect(errors.some(e => e.field.toLowerCase().includes('status') || e.message.toLowerCase().includes('status'))).toBe(true);
  });

  it('malformed: goal missing Date → structured error', () => {
    const bad = `# Goals — Principles-of-Marketing-Dr-Ahmed

## Midterm Exam
- **Chapters:** ch01-introduction
- **Status:** active
`;
    const { errors } = parseGoals(bad);
    expect(errors.some(e => e.field.toLowerCase().includes('date') || e.message.toLowerCase().includes('date'))).toBe(true);
  });

  it('malformed: goal missing Chapters → structured error', () => {
    const bad = `# Goals — Principles-of-Marketing-Dr-Ahmed

## Midterm Exam
- **Date:** 2026-06-01
- **Status:** active
`;
    const { errors } = parseGoals(bad);
    expect(errors.some(e => e.field.toLowerCase().includes('chapter') || e.message.toLowerCase().includes('chapter'))).toBe(true);
  });

  it('malformed: invalid Status enum → structured error (stable field + named value)', () => {
    const bad = `# Goals — Principles-of-Marketing-Dr-Ahmed

## Midterm Exam
- **Date:** 2026-06-01
- **Chapters:** ch01-introduction
- **Status:** done
`;
    const { errors } = parseGoals(bad);
    // Pin the exact stable `field` id Tasks 6/7 consume + require the message
    // to name the offending value.
    expect(errors).toContainEqual(
      expect.objectContaining({
        field: 'goal[0].status',
        message: expect.stringContaining('"done"'),
      }),
    );
  });

  it('empty string → errors for missing H1', () => {
    const { errors } = parseGoals('');
    expect(errors.some(e => e.field === 'h1')).toBe(true);
  });

  it('all four valid statuses parse without error', () => {
    const statuses = ['active', 'in-progress', 'completed', 'closed'];
    for (const status of statuses) {
      const content = `# Goals — Course-Prof\n\n## Goal\n- **Date:** 2026-06-01\n- **Chapters:** ch01\n- **Status:** ${status}\n`;
      const { errors } = parseGoals(content);
      expect(errors.filter(e => e.message.toLowerCase().includes('status'))).toHaveLength(0);
    }
  });
});

// ─── createGoal ───────────────────────────────────────────────────────────────

describe('createGoal', () => {
  it('append: adds a new goal and parse recovers it', () => {
    const newGoal = {
      name: 'Final Exam',
      date: '2026-07-15',
      chapters: ['ch01-introduction', 'ch02-market-research'],
      status: 'active',
      notes: null,
    };
    const updated = createGoal(CLEAN_GOALS, newGoal);
    const { data, errors } = parseGoals(updated);
    expect(errors).toEqual([]);
    expect(data.goals).toHaveLength(2);
    const g = data.goals.find(g => g.name === 'Final Exam');
    expect(g).toBeDefined();
    expect(g.date).toBe('2026-07-15');
    expect(g.status).toBe('active');
  });

  it('append: goal with notes round-trips correctly', () => {
    const newGoal = {
      name: 'Quiz 1',
      date: '2026-05-20',
      chapters: ['ch01-introduction'],
      status: 'active',
      notes: 'Focus on definitions only',
    };
    const updated = createGoal(CLEAN_GOALS, newGoal);
    const { data } = parseGoals(updated);
    const g = data.goals.find(g => g.name === 'Quiz 1');
    expect(g.notes).toBe('Focus on definitions only');
  });

  it('createGoal output has no CRLF', () => {
    const newGoal = {
      name: 'Final Exam',
      date: '2026-07-15',
      chapters: ['ch01'],
      status: 'active',
      notes: null,
    };
    const updated = createGoal(CLEAN_GOALS, newGoal);
    expect(updated).not.toContain('\r');
  });

  it('append preserves existing goals', () => {
    const newGoal = {
      name: 'Quiz 1',
      date: '2026-05-25',
      chapters: ['ch01'],
      status: 'active',
      notes: null,
    };
    const updated = createGoal(TWO_GOAL_GOALS, newGoal);
    const { data } = parseGoals(updated);
    expect(data.goals).toHaveLength(3);
    expect(data.goals.some(g => g.name === 'Midterm Exam')).toBe(true);
    expect(data.goals.some(g => g.name === 'Final Exam')).toBe(true);
  });
});

// ─── updateGoalStatus ────────────────────────────────────────────────────────

describe('updateGoalStatus', () => {
  it('update: modifies Status and parse recovers new value', () => {
    const updated = updateGoalStatus(CLEAN_GOALS, 'Midterm Exam', 'completed');
    const { data, errors } = parseGoals(updated);
    expect(errors).toEqual([]);
    const g = data.goals.find(g => g.name === 'Midterm Exam');
    expect(g.status).toBe('completed');
  });

  it('update preserves other fields of the goal', () => {
    const updated = updateGoalStatus(CLEAN_GOALS, 'Midterm Exam', 'completed');
    const { data } = parseGoals(updated);
    const g = data.goals[0];
    expect(g.date).toBe('2026-06-01');
    expect(g.chapters).toEqual([
      'ch01-introduction',
      'ch02-market-research',
      'ch03-consumer-behavior',
    ]);
    expect(g.notes).toBe('Focus on market research methods');
  });

  it('update in multi-goal file updates only the correct goal', () => {
    const updated = updateGoalStatus(TWO_GOAL_GOALS, 'Midterm Exam', 'completed');
    const { data } = parseGoals(updated);
    const midterm = data.goals.find(g => g.name === 'Midterm Exam');
    const final = data.goals.find(g => g.name === 'Final Exam');
    expect(midterm.status).toBe('completed');
    expect(final.status).toBe('active'); // unchanged
  });

  it('update output has no CRLF', () => {
    const updated = updateGoalStatus(CLEAN_GOALS, 'Midterm Exam', 'completed');
    expect(updated).not.toContain('\r');
  });

  it('goal name with spaces round-trips correctly', () => {
    const content = `# Goals — Course-Prof\n\n## My Special Goal\n- **Date:** 2026-06-01\n- **Chapters:** ch01\n- **Status:** active\n`;
    const updated = updateGoalStatus(content, 'My Special Goal', 'closed');
    const { data } = parseGoals(updated);
    const g = data.goals.find(g => g.name === 'My Special Goal');
    expect(g.status).toBe('closed');
  });
});
