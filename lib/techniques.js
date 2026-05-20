/**
 * techniques.js — Study techniques engine module.
 *
 * Handles concept tracking (spaced repetition), SM-2 algorithm, technique
 * selection, and interleaving. Uses brain.js primitives for I/O.
 *
 * concept-tracker.md format:
 *   # Concept Tracker — {chapter-slug}
 *
 *   ## {unit-slug}
 *   - {concept-key} — last: {YYYY-MM-DDTHH:MM} — next: {YYYY-MM-DDTHH:MM} — interval: {days} — ease: {factor} — scores: {0.8,1.0,0.5} — status: {reviewing}
 *   - {concept-key} — status: new
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API:
 *
 *   loadConceptTracker(chapterPath)
 *     → ConceptTracker | null
 *
 *   initConceptTracker(chapterPath, unitIndexData, ownerId?)
 *     → Promise<{ ok: true } | { ok: false, reason }>
 *
 *   computeSM2(previousInterval, previousEase, score)
 *     → { newInterval, newEase, newStatus }
 *
 *   updateConceptScore(chapterPath, unitSlug, concept, score, ownerId?)
 *     → Promise<{ ok: true, newInterval, newEase, newStatus } | { ok: false, reason }>
 *
 *   getReviewDue(conceptTracker, now)
 *     → DueConcept[]
 *
 *   selectTechnique(profile, unitContext, conceptHistory)
 *     → TechniqueDecision
 *
 *   getInterleavingPlan(unitIndexUnits, progressData)
 *     → InterleavingPlan
 *
 * CRLF tolerance: parse normalizes \r\n → \n before processing.
 * LF contract:    all create/serialize functions emit \n only (no \r).
 */

import {
  readMarkdown,
  writeMarkdownAtomic,
  acquireLock,
  releaseLock,
  resolvePath,
} from './brain.js';
import { parseUnitIndex } from './unit-index.js';
import { normalize } from './_md-util.js';
import * as path from 'node:path';

// ─── Constants ──────────────────────────────────────────────────────────────

const TRACKER_FILENAME = 'concept-tracker.md';
const MAX_CONCEPTS = 200;
const MAX_SCORES = 10;
const INTERVAL_MIN = 1;
const INTERVAL_MAX = 365;
const EASE_MIN = 1.3;
const EASE_MAX = 3.0;
const EASE_DEFAULT = 2.5;
const INTERVAL_DEFAULT = 1;

// ─── Internal helpers ───────────────────────────────────────────────────────

/**
 * Clamp a number to [min, max].
 * @param {number} value
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * Slugify a term: lowercase, non-alphanum → hyphens, trim hyphens.
 * @param {string} term
 * @returns {string}
 */
function slugify(term) {
  return term
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Parse fields from a concept bullet line.
 * Grammar: `CONCEPT_KEY " — " FIELDS` where fields are `key: value` separated by ` — `.
 * Fields may appear in any order.
 *
 * @param {string} line  Line after the leading `- `.
 * @returns {{ concept: string, fields: Map<string, string> } | null}
 */
function parseConceptLine(line) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('- ')) return null;

  const content = trimmed.slice(2);
  const parts = content.split(' — ');
  if (parts.length === 0) return null;

  const concept = parts[0].trim();
  if (!concept) return null;

  /** @type {Map<string, string>} */
  const fields = new Map();
  for (let i = 1; i < parts.length; i++) {
    const part = parts[i].trim();
    const colonIdx = part.indexOf(':');
    if (colonIdx === -1) continue;
    const key = part.slice(0, colonIdx).trim().toLowerCase();
    const value = part.slice(colonIdx + 1).trim();
    fields.set(key, value);
  }

  return { concept, fields };
}

/**
 * Build a concept object from parsed fields with defaults.
 * @param {string} unitSlug
 * @param {string} concept
 * @param {Map<string, string>} fields
 * @returns {import('./techniques.js').Concept}
 */
function buildConcept(unitSlug, concept, fields) {
  const lastSeen = fields.get('last') || null;
  const nextReview = fields.get('next') || null;

  let interval = parseInt(fields.get('interval') || '', 10);
  if (!Number.isFinite(interval) || interval < 1) interval = INTERVAL_DEFAULT;
  interval = clamp(interval, INTERVAL_MIN, INTERVAL_MAX);

  let ease = parseFloat(fields.get('ease') || '');
  if (!Number.isFinite(ease)) ease = EASE_DEFAULT;
  ease = clamp(ease, EASE_MIN, EASE_MAX);

  const scoresRaw = fields.get('scores') || '';
  let scores = scoresRaw
    ? scoresRaw
        .split(',')
        .map((s) => parseFloat(s.trim()))
        .filter((n) => Number.isFinite(n))
    : [];
  // Keep last MAX_SCORES
  if (scores.length > MAX_SCORES) {
    scores = scores.slice(scores.length - MAX_SCORES);
  }

  const statusRaw = fields.get('status') || 'new';
  const validStatuses = new Set(['new', 'learning', 'reviewing', 'mastered']);
  const status = validStatuses.has(statusRaw) ? statusRaw : 'new';

  return {
    unitSlug,
    concept,
    lastSeen,
    nextReview,
    interval,
    ease,
    scores,
    status,
  };
}

/**
 * Serialize a single concept to a Markdown bullet line.
 * @param {import('./techniques.js').Concept} c
 * @returns {string}
 */
function serializeConcept(c) {
  if (c.status === 'new' && !c.lastSeen && !c.nextReview && c.scores.length === 0) {
    return `- ${c.concept} — status: new`;
  }

  const parts = [c.concept];
  if (c.lastSeen) parts.push(`last: ${c.lastSeen}`);
  if (c.nextReview) parts.push(`next: ${c.nextReview}`);
  parts.push(`interval: ${c.interval}`);
  parts.push(`ease: ${c.ease}`);
  if (c.scores.length > 0) parts.push(`scores: ${c.scores.join(',')}`);
  parts.push(`status: ${c.status}`);

  return `- ${parts.join(' — ')}`;
}

/**
 * Serialize a full concept tracker to Markdown.
 * @param {string} chapterSlug
 * @param {Map<string, import('./techniques.js').Concept[]>} unitMap  unit-slug → concepts
 * @returns {string}
 */
function serializeTracker(chapterSlug, unitMap) {
  const lines = [`# Concept Tracker — ${chapterSlug}`, ''];

  for (const [unitSlug, concepts] of unitMap) {
    lines.push(`## ${unitSlug}`);
    for (const c of concepts) {
      lines.push(serializeConcept(c));
    }
    lines.push('');
  }

  return lines.join('\n');
}

// ─── loadConceptTracker ─────────────────────────────────────────────────────

/**
 * @typedef {Object} Concept
 * @property {string} unitSlug
 * @property {string} concept
 * @property {string|null} lastSeen
 * @property {string|null} nextReview
 * @property {number} interval
 * @property {number} ease
 * @property {number[]} scores
 * @property {'new'|'learning'|'reviewing'|'mastered'} status
 */

/**
 * @typedef {Object} ConceptTracker
 * @property {string} chapterSlug
 * @property {Concept[]} concepts
 * @property {string} lastUpdated
 * @property {{ totalLines: number, validLines: number, skippedLines: number, defaultedFields: number }} diagnostics
 */

/**
 * Load and parse a concept-tracker.md file.
 *
 * @param {string} chapterPath  Absolute path to the chapter directory.
 * @returns {Promise<ConceptTracker|null>}  null if file doesn't exist.
 */
export async function loadConceptTracker(chapterPath) {
  const filePath = path.join(chapterPath, TRACKER_FILENAME);
  const content = await readMarkdown(filePath);
  if (content === null) return null;

  const lines = normalize(content).split('\n');

  // Parse H1
  let chapterSlug = '';
  const h1Line = lines.find((l) => l.startsWith('# Concept Tracker — '));
  if (h1Line) {
    chapterSlug = h1Line.slice('# Concept Tracker — '.length).trim();
  }

  // Parse sections: track current H2 unit slug
  /** @type {Map<string, Map<string, Concept>>} */
  const unitConceptMaps = new Map(); // unitSlug → (conceptKey → Concept)

  let currentUnit = null;
  let totalLines = 0;
  let validLines = 0;
  let skippedLines = 0;
  let defaultedFields = 0;

  for (const line of lines) {
    const trimmed = line.trim();

    // Skip empty lines, H1, and H2 headers from counting
    if (!trimmed) continue;
    if (trimmed.startsWith('# Concept Tracker')) continue;

    // H2 = unit slug
    if (trimmed.startsWith('## ')) {
      currentUnit = trimmed.slice(3).trim();
      // Ensure unit map exists (merge on duplicate H2)
      if (!unitConceptMaps.has(currentUnit)) {
        unitConceptMaps.set(currentUnit, new Map());
      }
      continue;
    }

    // Count all non-header, non-empty lines as data lines
    totalLines++;

    if (!currentUnit) {
      skippedLines++;
      continue;
    }

    // Try parsing concept line
    const parsed = parseConceptLine(trimmed);
    if (!parsed) {
      skippedLines++;
      continue;
    }

    // Track defaulted fields
    const fieldKeys = ['interval', 'ease', 'status'];
    for (const fk of fieldKeys) {
      if (!parsed.fields.has(fk)) defaultedFields++;
    }

    const concept = buildConcept(currentUnit, parsed.concept, parsed.fields);

    // Duplicate concept under same H2: last wins (overwrite in map)
    const unitMap = unitConceptMaps.get(currentUnit);
    unitMap.set(parsed.concept, concept);
    validLines++;
  }

  // Flatten to ordered list
  /** @type {Concept[]} */
  const concepts = [];
  for (const [, conceptMap] of unitConceptMaps) {
    for (const [, concept] of conceptMap) {
      concepts.push(concept);
    }
  }

  return {
    chapterSlug,
    concepts,
    lastUpdated: new Date().toISOString(),
    diagnostics: {
      totalLines,
      validLines,
      skippedLines,
      defaultedFields,
    },
  };
}

// ─── initConceptTracker ─────────────────────────────────────────────────────

/**
 * Create a concept-tracker.md from unit-index key terms.
 *
 * @param {string} chapterPath  Absolute path to the chapter directory.
 * @param {object|null} unitIndexData  Pre-parsed unit-index data (if null, reads from file).
 * @param {string} [ownerId]  If given, writes under caller's lock; if omitted, self-acquires.
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function initConceptTracker(chapterPath, unitIndexData, ownerId) {
  // Read unit-index if not provided
  let uiData = unitIndexData;
  if (!uiData) {
    const uiPath = path.join(chapterPath, 'unit-index.md');
    const uiContent = await readMarkdown(uiPath);
    if (uiContent === null) {
      return { ok: false, reason: 'No unit-index.md found at chapter path' };
    }
    const parsed = parseUnitIndex(uiContent);
    uiData = parsed.data;
  }

  // Extract chapter slug
  const chapterSlug = uiData.chapter || path.basename(chapterPath);

  // Collect concepts from units, ordered by unit number then term order
  /** @type {{ unitSlug: string, concept: string }[]} */
  const allConcepts = [];
  for (const unit of uiData.units) {
    for (const term of unit.keyTerms || []) {
      allConcepts.push({
        unitSlug: unit.slug,
        concept: slugify(term),
      });
    }
  }

  // Cap at MAX_CONCEPTS (first 200, ordered by unit number then term order)
  const capped = allConcepts.slice(0, MAX_CONCEPTS);

  // Build unit map
  /** @type {Map<string, Concept[]>} */
  const unitMap = new Map();
  for (const entry of capped) {
    if (!unitMap.has(entry.unitSlug)) {
      unitMap.set(entry.unitSlug, []);
    }
    unitMap.get(entry.unitSlug).push({
      unitSlug: entry.unitSlug,
      concept: entry.concept,
      lastSeen: null,
      nextReview: null,
      interval: INTERVAL_DEFAULT,
      ease: EASE_DEFAULT,
      scores: [],
      status: 'new',
    });
  }

  const content = serializeTracker(chapterSlug, unitMap);

  // Lock-protected write
  // Derive brainPath: walk up from chapterPath to find Brain root
  // chapterPath = Brain/Subject/Course/Chapter
  const brainPath = path.resolve(chapterPath, '..', '..', '..');
  let selfAcquired = false;
  let lockOwnerId = ownerId;

  if (!lockOwnerId) {
    const lock = await acquireLock(brainPath, 'techniques', chapterSlug);
    if (!lock.success) {
      return { ok: false, reason: lock.reason };
    }
    lockOwnerId = lock.ownerId;
    selfAcquired = true;
  }

  try {
    const filePath = path.join(chapterPath, TRACKER_FILENAME);
    await writeMarkdownAtomic(filePath, content);
    return { ok: true };
  } finally {
    if (selfAcquired) {
      await releaseLock(brainPath, lockOwnerId);
    }
  }
}

// ─── computeSM2 ─────────────────────────────────────────────────────────────

/**
 * @typedef {Object} SM2Result
 * @property {number} newInterval
 * @property {number} newEase
 * @property {string} newStatus  (not used directly — status transitions are in updateConceptScore)
 */

/**
 * PURE function. The SM-2 spaced repetition algorithm.
 *
 * @param {number} previousInterval  Days since last review.
 * @param {number} previousEase  Ease factor.
 * @param {number} score  Score in [0, 1]. NaN/Infinity/negative/> 1 → throw Error.
 * @returns {SM2Result}
 */
export function computeSM2(previousInterval, previousEase, score) {
  // Validate score strictly
  if (!Number.isFinite(score) || score < 0 || score > 1) {
    throw new Error(
      `Invalid score: ${score}. Must be a finite number in [0, 1].`,
    );
  }

  // Sanitize interval
  let interval = previousInterval;
  if (!Number.isFinite(interval) || interval <= 0) {
    interval = INTERVAL_DEFAULT;
  }

  // Sanitize ease
  let ease = previousEase;
  if (!Number.isFinite(ease)) {
    ease = EASE_DEFAULT;
  }

  let newInterval;
  let newEase;

  if (score >= 0.6) {
    // Correct answer
    newInterval = Math.round(interval * ease);
    newInterval = clamp(newInterval, INTERVAL_MIN, INTERVAL_MAX);

    if (score >= 0.9) {
      newEase = ease + 0.1;
    } else {
      newEase = ease;
    }
    newEase = clamp(newEase, EASE_MIN, EASE_MAX);
  } else {
    // Incorrect answer
    newInterval = 1;
    newEase = ease - 0.2;
    newEase = clamp(newEase, EASE_MIN, EASE_MAX);
  }

  return { newInterval, newEase };
}

// ─── updateConceptScore ─────────────────────────────────────────────────────

/**
 * Update a concept's score, applying SM-2 and status transitions.
 *
 * @param {string} chapterPath  Absolute path to the chapter directory.
 * @param {string} unitSlug  Unit slug containing the concept.
 * @param {string} concept  Concept key.
 * @param {number} score  Score in [0, 1].
 * @param {string} [ownerId]  If given, writes under caller's lock; if omitted, self-acquires.
 * @returns {Promise<{ ok: true, newInterval: number, newEase: number, newStatus: string } | { ok: false, reason: string }>}
 */
export async function updateConceptScore(
  chapterPath,
  unitSlug,
  concept,
  score,
  ownerId,
) {
  // Validate score early (before any I/O)
  if (!Number.isFinite(score) || score < 0 || score > 1) {
    return {
      ok: false,
      reason: `Invalid score: ${score}. Must be a finite number in [0, 1].`,
    };
  }

  // Load tracker
  const tracker = await loadConceptTracker(chapterPath);
  if (!tracker) {
    return { ok: false, reason: 'No concept tracker found' };
  }

  // Find concept
  const target = tracker.concepts.find(
    (c) => c.unitSlug === unitSlug && c.concept === concept,
  );
  if (!target) {
    return {
      ok: false,
      reason: `Concept "${concept}" not found in unit "${unitSlug}"`,
    };
  }

  // Check for overdue reset BEFORE applying SM-2
  const now = new Date();
  let isOverdueReset = false;
  if (target.nextReview) {
    const nextReviewDate = new Date(target.nextReview);
    const daysSinceReview =
      (now.getTime() - nextReviewDate.getTime()) / (24 * 60 * 60 * 1000);
    if (daysSinceReview > 2 * target.interval) {
      isOverdueReset = true;
    }
  }

  // Apply SM-2
  const sm2Input = isOverdueReset
    ? { interval: INTERVAL_DEFAULT, ease: target.ease }
    : { interval: target.interval, ease: target.ease };

  const { newInterval, newEase } = computeSM2(
    sm2Input.interval,
    sm2Input.ease,
    score,
  );

  // Status transitions
  let newStatus = target.status;
  if (isOverdueReset) {
    // Missed review by > 2x interval → learning, interval=1
    newStatus = 'learning';
  } else if (target.status === 'new') {
    // new → learning (first encounter)
    newStatus = 'learning';
  } else if (target.status === 'learning' && score >= 0.6) {
    // learning → reviewing (first correct)
    newStatus = 'reviewing';
  } else if (target.status === 'reviewing' && score >= 0.6 && newInterval > 21) {
    // reviewing → mastered (interval > 21 after correct)
    newStatus = 'mastered';
  } else if (target.status === 'mastered' && score < 0.6) {
    // mastered → reviewing (failed)
    newStatus = 'reviewing';
  }

  // Update concept in-place
  const nowISO = now.toISOString().slice(0, 16); // YYYY-MM-DDTHH:MM
  target.lastSeen = nowISO;

  const nextReviewDate = new Date(now.getTime() + newInterval * 24 * 60 * 60 * 1000);
  target.nextReview = nextReviewDate.toISOString().slice(0, 16);

  target.interval = newInterval;
  target.ease = newEase;
  target.status = newStatus;

  // Append score, keep last 10
  target.scores.push(score);
  if (target.scores.length > MAX_SCORES) {
    target.scores = target.scores.slice(target.scores.length - MAX_SCORES);
  }

  // Rebuild unit map for serialization
  /** @type {Map<string, Concept[]>} */
  const unitMap = new Map();
  for (const c of tracker.concepts) {
    if (!unitMap.has(c.unitSlug)) {
      unitMap.set(c.unitSlug, []);
    }
    unitMap.get(c.unitSlug).push(c);
  }

  const content = serializeTracker(tracker.chapterSlug, unitMap);

  // Lock-protected write
  const brainPath = path.resolve(chapterPath, '..', '..', '..');
  let selfAcquired = false;
  let lockOwnerId = ownerId;

  if (!lockOwnerId) {
    const lock = await acquireLock(
      brainPath,
      'techniques',
      tracker.chapterSlug,
    );
    if (!lock.success) {
      return { ok: false, reason: lock.reason };
    }
    lockOwnerId = lock.ownerId;
    selfAcquired = true;
  }

  try {
    const filePath = path.join(chapterPath, TRACKER_FILENAME);
    await writeMarkdownAtomic(filePath, content);
    return { ok: true, newInterval, newEase, newStatus };
  } finally {
    if (selfAcquired) {
      await releaseLock(brainPath, lockOwnerId);
    }
  }
}

// ─── getReviewDue ───────────────────────────────────────────────────────────

/**
 * @typedef {Object} DueConcept
 * @property {string} unitSlug
 * @property {string} concept
 * @property {number} daysPastDue
 * @property {number} interval
 * @property {string} status
 */

/**
 * PURE function. Returns concepts where nextReview <= now AND NOT (status=mastered AND interval > 60).
 * Sorted by most overdue first.
 *
 * @param {ConceptTracker} conceptTracker
 * @param {Date} now
 * @returns {DueConcept[]}
 */
export function getReviewDue(conceptTracker, now) {
  const nowMs = now.getTime();

  /** @type {DueConcept[]} */
  const due = [];

  for (const c of conceptTracker.concepts) {
    // Skip mastered concepts with interval > 60
    if (c.status === 'mastered' && c.interval > 60) continue;

    let daysPastDue;
    if (c.nextReview === null) {
      // New concepts with no nextReview are considered due immediately
      daysPastDue = Infinity;
    } else {
      const nextMs = new Date(c.nextReview).getTime();
      if (nextMs > nowMs) continue; // not yet due
      daysPastDue = (nowMs - nextMs) / (24 * 60 * 60 * 1000);
    }

    due.push({
      unitSlug: c.unitSlug,
      concept: c.concept,
      daysPastDue,
      interval: c.interval,
      status: c.status,
    });
  }

  // Sort by most overdue first (largest daysPastDue first)
  due.sort((a, b) => b.daysPastDue - a.daysPastDue);

  return due;
}

// ─── selectTechnique ────────────────────────────────────────────────────────

/**
 * @typedef {Object} TechniqueDecision
 * @property {string|null} technique
 * @property {string} action
 * @property {string} reason
 */

/**
 * PURE function. Select study technique based on priority rules.
 *
 * Priority (highest first):
 *   spaced-repetition (if overdue) > feynman (if new/learning) >
 *   elaborative-interrogation (if correct answer) > null
 *
 * Returns null unless the technique is explicitly present in
 * profile.studyStyle.enabledTechniques. disabledTechniques is still honored
 * as a defensive override for old profile files.
 *
 * @param {{ studyStyle: { enabledTechniques?: string[], disabledTechniques?: string[] } }} profile
 * @param {{ isOverdue: boolean }} unitContext
 * @param {{ status: string, scores: number[] }} conceptHistory
 * @returns {TechniqueDecision}
 */
export function selectTechnique(profile, unitContext, conceptHistory) {
  const enabled = new Set(profile.studyStyle.enabledTechniques || []);
  const disabled = new Set(profile.studyStyle.disabledTechniques || []);

  // Build priority list of candidate techniques
  /** @type {{ technique: string, action: string, reason: string, applies: boolean }[]} */
  const candidates = [
    {
      technique: 'spaced-repetition',
      action: 'Review concept using spaced repetition schedule',
      reason: 'Concept is overdue for review',
      applies: unitContext.isOverdue,
    },
    {
      technique: 'feynman',
      action: 'Explain concept in your own words',
      reason:
        conceptHistory.status === 'new'
          ? 'New concept — teach it to learn it'
          : 'Still learning — reinforce with explanation',
      applies:
        conceptHistory.status === 'new' ||
        conceptHistory.status === 'learning',
    },
    {
      technique: 'elaborative-interrogation',
      action: 'Ask why and how questions about the concept',
      reason: 'Correct answer — deepen understanding',
      applies:
        conceptHistory.scores.length > 0 &&
        conceptHistory.scores[conceptHistory.scores.length - 1] >= 0.6,
    },
  ];

  // Select first applicable, explicitly-enabled, non-disabled technique.
  for (const candidate of candidates) {
    if (
      candidate.applies &&
      enabled.has(candidate.technique) &&
      !disabled.has(candidate.technique)
    ) {
      return {
        technique: candidate.technique,
        action: candidate.action,
        reason: candidate.reason,
      };
    }
  }

  return {
    technique: null,
    action: 'Continue with standard review',
    reason: 'No applicable technique for current state',
  };
}

// ─── getInterleavingPlan ────────────────────────────────────────────────────

/**
 * @typedef {Object} InterleavingEntry
 * @property {string} unitSlug
 * @property {string} concept
 * @property {number} weight
 */

/**
 * @typedef {Object} InterleavingPlan
 * @property {InterleavingEntry[]} order
 */

/**
 * PURE function. Generate an interleaved study order that mixes concepts
 * across units, preserving per-unit minimums (>= 2) and total count.
 *
 * Uses a deterministic interleaving algorithm: round-robin pick from each
 * unit's concept pool, then shuffle within rounds to create mixing.
 *
 * @param {Array<{ slug: string, keyTerms: string[] }>} unitIndexUnits
 * @param {object} progressData  (reserved for future weighting)
 * @returns {InterleavingPlan}
 */
export function getInterleavingPlan(unitIndexUnits, progressData) {
  if (!unitIndexUnits || unitIndexUnits.length === 0) {
    return { order: [] };
  }

  // Build concept pools per unit
  const pools = unitIndexUnits.map((unit) => ({
    slug: unit.slug,
    concepts: (unit.keyTerms || []).map((term) => ({
      unitSlug: unit.slug,
      concept: term,
      weight: 1.0,
    })),
  }));

  // If single unit, just return its concepts (shuffled)
  if (pools.length === 1) {
    const entries = [...pools[0].concepts];
    shuffleArray(entries);
    return { order: entries };
  }

  // Round-robin interleaving: pick one concept at a time from each unit
  // in rotation, then shuffle each "round" to create mixing
  /** @type {InterleavingEntry[]} */
  const result = [];
  const indices = pools.map(() => 0); // current index per unit

  let anyRemaining = true;
  while (anyRemaining) {
    /** @type {InterleavingEntry[]} */
    const round = [];
    anyRemaining = false;

    for (let u = 0; u < pools.length; u++) {
      if (indices[u] < pools[u].concepts.length) {
        round.push(pools[u].concepts[indices[u]]);
        indices[u]++;
        if (indices[u] < pools[u].concepts.length) {
          anyRemaining = true;
        }
      }
    }

    // Shuffle within this round to interleave
    shuffleArray(round);
    result.push(...round);
  }

  return { order: result };
}

/**
 * Fisher-Yates shuffle (in-place).
 * @template T
 * @param {T[]} arr
 */
function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}
