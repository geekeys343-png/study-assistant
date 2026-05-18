/**
 * test.js — the deterministic two-pass assessment engine that the Test skill
 * (skills/test/SKILL.md) drives.
 *
 * ── Why this module exists separately from SKILL.md ─────────────────────────
 * A "spoke" = an interactive SKILL.md (instructions Claude follows in a
 * conversation) PLUS a deterministic, unit-testable JS module the skill
 * invokes (the controller-set architecture established Task 5 for Ingest,
 * Task 6 for Hub, Task 7 for Learn). Generating the actual Pass-1 / Pass-2
 * question PROSE and judging each answer is CLAUDE's job (SKILL.md). This
 * module owns the deterministic parts that must be provably correct:
 *   - the PRE-CONDITION (≥3 units complete|needs-review — Spec §4.4),
 *   - the QUESTION PLAN: per-unit counts scaled by word count, the ≥2/unit
 *     coverage guarantee, and the 80-question cap with proportional sampling,
 *     derived SOLELY from parsed unit-index.md data (AC-24 — see below),
 *   - SCORING (1 pt/question, per-unit %, overall %),
 *   - the PASS-2 TRIGGER (overall < 80% OR any in-scope unit < 70%) and the
 *     Pass-2 scope (only units < 70%, 3–5 questions each),
 *   - the deterministic ADJUSTED-SCORE formula (defined + pinned below),
 *   - PERSISTENCE: the tests/test-{YYYYMMDD}-{HHMMSS}.md file and the
 *     progress.md test entry + the §3.2 complete→needs-review transition,
 *   - LOCK discipline (Spec §5.2/§5.3, AC-25).
 * All interactive content is passed in as ARGUMENTS so this module is fully
 * testable with zero prompting: Claude SUPPLIES the per-question correctness
 * (`pass1Answers` / `pass2Answers`); this module PLANS the counts/coverage,
 * SCORES, decides Pass 2, computes the adjusted score, and PERSISTS.
 *
 * ── AC-24: context-bounded generation is STRUCTURAL, not optional ───────────
 * Test MUST NOT load all unit files simultaneously (Design §3.2). This module
 * guarantees that structurally, two ways that a test can prove:
 *   1. `planTest(unitIndexData, progressData)` takes ALREADY-PARSED data
 *      structures — NOT a basePath, NOT file paths. It is *physically unable*
 *      to open a unit file. The plan (titles/headings/keyTerms/words) is
 *      derived from `unitIndexData.data.units` ALONE. The accounting counter
 *      `__unitLoadStats` confirms `totalReads === 0` across a planTest call.
 *   2. On-demand source verification goes through `loadUnitForGeneration`,
 *      which reads EXACTLY ONE unit file, hands its content to the caller's
 *      generator callback, and DISCARDS it before returning. No array of unit
 *      contents is ever held. `__unitLoadStats.maxConcurrent` is therefore
 *      always ≤ 1 (a test asserts `concurrent === 1` *inside* the callback and
 *      `=== 0` after). `runTest` only ever loads units one at a time via this
 *      helper, in plan order.
 *
 * ── Spoke isolation (Spec §5.1) ─────────────────────────────────────────────
 * Test reads unit-index.md + progress.md + units/ (ON DEMAND, ONE AT A TIME);
 * the ONLY files it ever writes are:
 *   - {chapterPath}/tests/test-{YYYYMMDD}-{HHMMSS}.md
 *   - {chapterPath}/progress.md   (a ## Tests entry + the §3.2 unit-status
 *                                   complete→needs-review transition)
 * Test does NOT write registry.md, goals.md, active-session.md, unit files,
 * or unit-index.md. (Goal progress is computed on read by Hub — Test does NOT
 * write goals.md; §4.4.)
 *
 * ── Lock discipline (Spec §5.2/§5.3, AC-25) ────────────────────────────────
 * Reads needed purely to evaluate the pre-condition / build the plan take NO
 * lock (pure reads are safe). EVERY write (the results file + progress.md) is
 * lock-protected. `runTest` acquires the Brain lock BEFORE any write; on a
 * failed acquisition it returns the structured §5.3 reason and writes NOTHING;
 * it ALWAYS releases the lock in a `finally` on every exit path
 * (success / precondition / index-missing / index-corrupt / thrown error).
 * If the caller already holds the lock it passes `ownerId`; runTest then
 * writes under that ownership and does NOT release it (the caller does) — the
 * exact pattern lib/learn.js uses.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE ADJUSTED-SCORE FORMULA (deterministic; Spec §3.6 gives only an
 * ILLUSTRATIVE example — Pass1 70% → Pass2 87.5% → Adjusted 85% — NOT a
 * normative formula, so this module defines and pins its own):
 *
 *   Let the Pass-1 plan assign weight wᵤ = (Pass-1 question count for unit u)
 *   and let f1ᵤ = (Pass-1 correct for u) / wᵤ be its Pass-1 fraction.
 *   For a unit that was in the Pass-2 scope (weak: Pass-1 < 70%), let f2ᵤ =
 *   (Pass-2 correct for u) / (Pass-2 question count for u) be its Pass-2
 *   fraction; for every other unit f2ᵤ is undefined (it had no Pass-2).
 *
 *   The per-unit ADJUSTED fraction is:
 *       fᵤ = max(f1ᵤ, f2ᵤ)   if u had a Pass 2
 *       fᵤ = f1ᵤ             otherwise
 *
 *   ADJUSTED % = round( 100 · Σ(fᵤ · wᵤ) / Σ wᵤ , 2 )   (weights = Pass-1
 *   question counts, so a strong unit keeps its full Pass-1 contribution and
 *   a remediated weak unit's contribution rises to its Pass-2 level).
 *
 *   Properties (pinned by tests):
 *     • No Pass 2 ⇒ every fᵤ = f1ᵤ ⇒ ADJUSTED % == Pass-1 overall %.
 *     • MONOTONIC: max(...) means a weak unit doing WORSE in Pass 2 cannot
 *       lower the adjusted score below Pass 1 (remediation never hurts).
 *     • A weak unit improving in Pass 2 raises the adjusted score toward,
 *       at most, full marks on that unit's Pass-1 weight.
 *   This is defensible (it credits demonstrated remediation on exactly the
 *   weak material, weighted by how much of the test that material was) and
 *   strictly monotonic.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (every signature; how Claude-supplied answers are passed; what
 * each reads/writes; the return / {ok:false,code,reason} shapes):
 *
 *   planTest(unitIndexParsed, progressParsed)
 *     PURE. Inputs are the FULL return objects of lib/unit-index.js
 *     parseUnitIndex and lib/progress.js parseProgress (i.e. { data, errors }).
 *     Reads ZERO files (structurally — it has no path/basePath). Order:
 *       (a) unitIndexParsed.errors non-empty → { ok:false, code:'index-corrupt',
 *           reason:<first parse error> + " — re-ingest to regenerate" }.
 *       (b) compute scope = unit-index units whose progress status is
 *           `complete` OR `needs-review` (exclude error|pending|in-progress).
 *           |scope| < 3 → { ok:false, code:'precondition',
 *             reason:'…fewer than 3 units complete… redirect to Learn…' }.
 *       (c) otherwise → {
 *             ok:true,
 *             scope:   [{ slug, num, title, headings, keyTerms, words,
 *                         status, flagged }],   // in unit-index order
 *             plan:    [{ slug, num, title, words, count }],  // ≥2 each,
 *                                                  // Σcount ≤ 80
 *             totalQuestions: Σ count,
 *             formatTargets:     { MC:0.4, SA:0.3, SC:0.2, TF:0.1 },
 *             difficultyTargets: { recall:0.4, application:0.4, analysis:0.2 },
 *           }
 *
 *   scorePass(plan, answers)
 *     PURE. `plan` is an array of { slug, count } (planTest's `.plan`, or a
 *     Pass-2 plan). `answers` is the Claude-supplied flat list, one record per
 *     planned question, each: { slug, correct:boolean, format?, text?,
 *     concept?, detail? }. Records are bucketed by `slug`. Returns:
 *       { perUnit:[{ slug, correct, total, percent, weak }],   // weak=<70
 *         total, correct, percent,                              // overall
 *         pass2Triggered:boolean,   // overall<80 OR any unit<70
 *         weakUnits:string[] }      // slugs with per-unit percent < 70
 *     (1 pt/question, no partial credit — Spec §4.4.)
 *     ANSWER-BUCKETING CONTRACT (verbatim scoring — the Task-9 foot-gun;
 *     full prose on the scorePass JSDoc): answers are scored as supplied —
 *     the caller MUST supply exactly one record per PLANNED question (every
 *     in-scope slug, ≥2 each). A planned slug with ZERO answers scores 0/0:
 *     `percent` 0, NOT `weak` (total===0), and 0 weight in the adjusted
 *     score — a dropped unit silently vanishes from scoring rather than
 *     failing. Extra/over-count answers for a slug are all counted (per-unit
 *     % is over the SUPPLIED count). A slug absent from `plan` is scored as
 *     its own extra unit and can itself trigger Pass 2. (Related: Pass 2
 *     triggered but runTest `pass2Answers` omitted ⇒ synthesized
 *     all-incorrect, conservative — see runTest step 7.)
 *
 *   computeAdjustedScore(pass1Scored, pass2Scored|null)
 *     PURE. Applies the formula above. Returns:
 *       { pass2Triggered:boolean,        // == pass1Scored.pass2Triggered
 *         adjustedPercent:number,        // rounded to 2 dp
 *         adjustedScore:string }         // `${adjustedPercent}%`
 *     pass2Scored null ⇒ adjustedPercent == pass1Scored.percent.
 *
 *   loadUnitForGeneration(chapterPath, slug, generator)
 *     The ONE-UNIT-AT-A-TIME on-demand loader (AC-24). Reads exactly the file
 *     {chapterPath}/units/{slug}.md, calls `generator(content, slug)` while
 *     that single content string is the ONLY unit content in memory, then
 *     RETURNS generator's value and discards the content. `generator` may be
 *     async. Missing unit file → generator is called with `null`. Returns
 *     whatever `generator` returns. Reads only; never writes; never locks.
 *     CONTRACT: callers MUST invoke this strictly SEQUENTIALLY — fully
 *     `await` each call before starting the next; it must NEVER be called
 *     concurrently (e.g. `Promise.all(slugs.map(s =>
 *     loadUnitForGeneration(...)))`), because overlapping calls would hold
 *     more than one unit file in memory at once and violate the AC-24 /
 *     Design §3.2 context-bound invariant (the whole point of this helper).
 *     `__unitLoadStats.maxConcurrent` is the existing test guard that proves
 *     this (it must stay ≤ 1); there is deliberately NO runtime guard.
 *
 *   runTest({ basePath, chapterPath, chapter, date, pass1Answers,
 *             pass2Answers?, time?, generateUnitQuestions?, ownerId? })
 *     `pass1Answers` (and each `pass2Answers` record) has the shape
 *     { slug, correct:boolean, format?, text?, concept?, detail? } — one
 *     record per PLANNED question (every in-scope slug, ≥2 each); `detail?`
 *     is the incorrect-answer explanation shown in the Question Detail line,
 *     `concept?` the missed concept used for the needs-review `flagged:`
 *     value. See scorePass's ANSWER-BUCKETING CONTRACT above for verbatim-
 *     scoring semantics (dropped/extra/unknown slugs).
 *     The orchestrator. Steps:
 *       1. Read unit-index.md (SOLE planning source). Missing → { ok:false,
 *          code:'index-missing', reason:'Chapter index missing — re-run
 *          Ingest to regenerate' }, ZERO writes.
 *       2. Read progress.md.
 *       3. planTest(...). On { ok:false } propagate verbatim (code is
 *          'index-corrupt' or 'precondition'); ZERO writes.
 *       4. Acquire the Brain lock (acquireLock(basePath,'test',chapter)) —
 *          UNLESS `ownerId` was supplied (caller holds it). Failure → {
 *          ok:false, code:'lock', reason:<§5.3 wording> }, ZERO writes.
 *       5. (Optional) for each in-scope unit IN PLAN ORDER, call
 *          loadUnitForGeneration(chapterPath, slug, c =>
 *          generateUnitQuestions(slug, c)) — one unit in memory at a time —
 *          so the caller can do on-demand source verification. The PLAN
 *          itself was already built in step 3 from unit-index.md ALONE.
 *       6. scorePass(plan.plan, pass1Answers) → Pass-1 result.
 *       7. If pass1.pass2Triggered: build a Pass-2 plan targeting ONLY the
 *          weak units (3–5 Qs each — see PASS2_QUESTIONS); obtain Pass-2
 *          answers: if `pass2Answers` is a function call it with the Pass-2
 *          plan (Claude generates differing questions, supplies correctness);
 *          if it is an array use it directly; if absent treat as all-correct
 *          remediation skipped → but Pass 2 IS triggered so a function/array
 *          is expected. scorePass the Pass-2 answers.
 *       8. computeAdjustedScore(pass1, pass2|null).
 *       9. Build a COMPLETE finalAssessment (adjustedScore, numeric
 *          adjustedPercent, non-empty weakAreas (e.g. "None"),
 *          recommendation) — ALWAYS complete (lib/test-results.js does NOT
 *          police a missing Final Assessment; Task-6 carry-forward).
 *      10. createTestResults({chapter,date,pass1,pass2|null,finalAssessment})
 *          → write to tests/test-{YYYYMMDD}-{HHMMSS}.md (UTC filename).
 *      11. progress.md: addTestEntry(...) then, for every unit whose FINAL
 *          per-unit score (Pass-2 if it had one, else Pass-1) is < 70 AND is
 *          currently `complete`, transition complete→needs-review via
 *          updateUnitStatus with a NON-EMPTY flagged (the missed concept(s));
 *          a unit already needs-review stays needs-review (with flagged).
 *          Parse → mutate → single atomic write; re-parseable, 0 errors.
 *      12. releaseLock in a `finally` (only if runTest acquired it).
 *     Returns on success:
 *       { ok:true, resultsPath:string, pass2Triggered:boolean,
 *         weakUnits:string[], pass1Percent:number, adjustedPercent:number,
 *         demoted:string[] }   // slugs transitioned complete→needs-review
 *     On any abort: { ok:false, code, reason } where code ∈
 *       'index-missing' | 'index-corrupt' | 'precondition' | 'lock' and NO
 *       write occurred and any lock runTest acquired was released.
 *
 *   __unitLoadStats
 *     Test-only accounting of unit-file loads (AC-24 proof). { totalReads,
 *     concurrent, maxConcurrent, reset() }. Production code ignores it.
 */

import { readMarkdown, writeMarkdownAtomic, resolvePath, acquireLock, releaseLock } from './brain.js';
import { parseUnitIndex } from './unit-index.js';
import { parseProgress, addTestEntry, updateUnitStatus } from './progress.js';
import { createTestResults, testResultsFilename } from './test-results.js';
import { loadProfile, getToneContext, checkMilestones, updateRewards } from './personality.js';
import { loadConceptTracker, updateConceptScore, getInterleavingPlan } from './techniques.js';

// ─── Constants (Spec §4.4) ────────────────────────────────────────────────────

/** Pre-condition: at least this many units must be complete|needs-review. */
const MIN_QUALIFYING_UNITS = 3;

/** Per-unit minimum question count (coverage — every in-scope unit). */
const MIN_QUESTIONS_PER_UNIT = 2;

/** Hard cap on total Pass-1 questions (Spec §4.4 — sample if exceeded). */
const MAX_TOTAL_QUESTIONS = 80;

/**
 * Words-per-question divisor for the Pass-1 count scaling. count(u) =
 * max(MIN_QUESTIONS_PER_UNIT, round(words / WORDS_PER_QUESTION)). The real
 * sample.pdf units are ~120–140 words so this yields the floor (2) for short
 * units and scales up smoothly for longer ones. The PRECISE counts are the
 * lib's deterministic job; the question PROSE is Claude's.
 * @type {number}
 */
const WORDS_PER_QUESTION = 70;

/** Pass-2 questions per targeted weak unit (Spec §4.4: 3–5). */
const PASS2_QUESTIONS = 4;

/** Pass-2 trigger thresholds (Spec §4.4) — STRICT inequalities. */
const OVERALL_PASS_THRESHOLD = 80; // overall < 80 ⇒ Pass 2
const UNIT_PASS_THRESHOLD = 70; // any unit < 70 ⇒ Pass 2

/** Format distribution targets (plan metadata for SKILL.md/Claude). */
const FORMAT_TARGETS = Object.freeze({ MC: 0.4, SA: 0.3, SC: 0.2, TF: 0.1 });

/** Difficulty mix targets (plan metadata for SKILL.md/Claude). */
const DIFFICULTY_TARGETS = Object.freeze({
  recall: 0.4,
  application: 0.4,
  analysis: 0.2,
});

/** Statuses that count toward the §4.4 pre-condition. */
const QUALIFYING_STATUSES = new Set(['complete', 'needs-review']);

// ─── AC-24 accounting (test-only; production ignores it) ──────────────────────

/**
 * Instrumentation proving the context-bounding invariant. `loadUnitForGeneration`
 * increments `concurrent` while a unit's content is held and decrements it on
 * release; `maxConcurrent` is the high-water mark; `totalReads` counts unit
 * reads. A test asserts `__unitLoadStats.totalReads === 0` across a planTest
 * call (plan reads zero unit files) and `maxConcurrent <= 1` across a full
 * runTest (never more than one unit file in memory). This is observability
 * ONLY — it changes no behavior.
 */
export const __unitLoadStats = {
  totalReads: 0,
  concurrent: 0,
  maxConcurrent: 0,
  reset() {
    this.totalReads = 0;
    this.concurrent = 0;
    this.maxConcurrent = 0;
  },
};

// ─── Path helpers ─────────────────────────────────────────────────────────────

const unitIndexPathOf = (chapterPath) =>
  resolvePath(chapterPath, 'unit-index.md');
const progressPathOf = (chapterPath) =>
  resolvePath(chapterPath, 'progress.md');
const unitFilePathOf = (chapterPath, slug) =>
  resolvePath(chapterPath, 'units', `${slug}.md`);

/**
 * Normalize an acquireLock failure reason to the Spec §5.3 user wording
 * (mirrors lib/learn.js lockReason). brain.js returns "Another study session
 * is active for X" (fresh) or "Lock contention — try again in a moment"
 * (stale+race); §5.3 mandates "Another study session is active. Close it
 * first." for the fresh case.
 * @param {string} reason
 * @returns {string}
 */
function lockReason(reason) {
  if (reason && /lock contention/i.test(reason)) {
    return 'Lock contention — try again in a moment';
  }
  return 'Another study session is active. Close it first.';
}

/**
 * Round to 2 decimals (banker-free, deterministic).
 * @param {number} n
 * @returns {number}
 */
function round2(n) {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Integer percent for a fraction (0 total ⇒ 0). Used for per-unit/overall
 * display percentages (Spec §3.6 shows whole-number unit percents; the
 * trigger thresholds compare these values).
 * @param {number} correct
 * @param {number} total
 * @returns {number}
 */
function pct(correct, total) {
  if (!total) return 0;
  return round2((correct / total) * 100);
}

// ─── planTest (PURE — reads ZERO files; AC-24 structural guarantee) ───────────

/**
 * Build the Test plan from ALREADY-PARSED unit-index + progress data. This
 * function takes no path and no basePath — it is *structurally incapable* of
 * reading a unit file (AC-24). The per-unit question counts, the ≥2/unit
 * coverage, and the 80-cap proportional sampling are derived SOLELY from
 * `unitIndexParsed.data.units` (titles/headings/keyTerms/words). progress is
 * used ONLY for unit statuses & flagged concepts (NOT content planning).
 *
 * @param {{data:{chapter:string,units:Array},errors:Array}} unitIndexParsed
 *   The full return of lib/unit-index.js parseUnitIndex.
 * @param {{data:{units:Array},errors:Array}} progressParsed
 *   The full return of lib/progress.js parseProgress.
 * @param {object|null} [profile=null]  Optional personality profile. If profile
 *   exists AND 'interleaving' is in profile.studyStyle.enabledTechniques, the
 *   plan's question ORDER is interleaved across units (via getInterleavingPlan).
 *   Per-unit minimums (>=2 per unit) and total count are UNCHANGED — only ORDER
 *   changes. If null or interleaving not enabled: v1 sequential order.
 * @returns {{ok:true, scope:Array, plan:Array, totalQuestions:number,
 *             formatTargets:object, difficultyTargets:object, interleaved?:boolean}
 *          | {ok:false, code:'index-corrupt'|'precondition', reason:string}}
 */
export function planTest(unitIndexParsed, progressParsed, profile = null) {
  // (a) Corrupt unit-index → abort with the SPECIFIC parse error (§5.3).
  const uiErrors = (unitIndexParsed && unitIndexParsed.errors) || [];
  if (uiErrors.length > 0) {
    const first = uiErrors[0];
    return {
      ok: false,
      code: 'index-corrupt',
      reason: `Chapter index corrupt: ${first.field}: ${first.message} — re-ingest to regenerate`,
    };
  }

  const uiUnits =
    (unitIndexParsed && unitIndexParsed.data && unitIndexParsed.data.units) ||
    [];
  const progUnits =
    (progressParsed && progressParsed.data && progressParsed.data.units) || [];
  const statusBySlug = new Map(
    progUnits.map((u) => [u.slug, u]),
  );

  // (b) Scope = unit-index units whose progress status qualifies (complete |
  //     needs-review). error / pending / in-progress are excluded (§4.4).
  const scope = [];
  for (const u of uiUnits) {
    const prog = statusBySlug.get(u.slug);
    const status = prog ? prog.status : 'pending';
    if (!QUALIFYING_STATUSES.has(status)) continue;
    scope.push({
      slug: u.slug,
      num: u.num,
      title: u.title,
      headings: u.headings || [],
      keyTerms: u.keyTerms || [],
      words: u.words || 0,
      status,
      flagged: prog ? prog.flagged || null : null,
    });
  }

  if (scope.length < MIN_QUALIFYING_UNITS) {
    return {
      ok: false,
      code: 'precondition',
      reason:
        `Only ${scope.length} unit(s) are complete or needs-review — a test ` +
        `needs at least ${MIN_QUALIFYING_UNITS}. Testing 1–2 units is a ` +
        `checkpoint, not a test. Redirect to Learn to study more units first.`,
    };
  }

  // (c) Per-unit count scaled by word count (from unit-index ONLY), floored at
  //     MIN_QUESTIONS_PER_UNIT. Then cap the total at 80 by proportionally
  //     scaling DOWN the above-floor portion so EVERY unit keeps ≥2.
  const raw = scope.map((u) => ({
    slug: u.slug,
    num: u.num,
    title: u.title,
    words: u.words,
    count: Math.max(
      MIN_QUESTIONS_PER_UNIT,
      Math.round(u.words / WORDS_PER_QUESTION),
    ),
  }));

  let total = raw.reduce((s, r) => s + r.count, 0);
  if (total > MAX_TOTAL_QUESTIONS) {
    // Reserve the floor for every unit; distribute the remaining budget
    // proportionally to each unit's ABOVE-FLOOR demand. This keeps coverage
    // (≥2 each) while honoring the 80 cap and the relative weighting.
    const floorTotal = MIN_QUESTIONS_PER_UNIT * raw.length;
    const budget = Math.max(0, MAX_TOTAL_QUESTIONS - floorTotal);
    const extraDemand = raw.map((r) => r.count - MIN_QUESTIONS_PER_UNIT);
    const demandTotal = extraDemand.reduce((s, d) => s + d, 0) || 1;

    // Largest-remainder apportionment of `budget` over the extra demand.
    const exact = extraDemand.map((d) => (d / demandTotal) * budget);
    const floors = exact.map((x) => Math.floor(x));
    let used = floors.reduce((s, x) => s + x, 0);
    const remainders = exact
      .map((x, i) => ({ i, frac: x - Math.floor(x) }))
      .sort((a, b) => b.frac - a.frac);
    let k = 0;
    while (used < budget && k < remainders.length) {
      floors[remainders[k].i] += 1;
      used += 1;
      k += 1;
    }
    raw.forEach((r, i) => {
      r.count = MIN_QUESTIONS_PER_UNIT + floors[i];
    });
    total = raw.reduce((s, r) => s + r.count, 0);
  }

  // (d) If profile has interleaving enabled, shuffle the plan ORDER while
  //     preserving per-unit counts, total count, and >=2/unit coverage.
  let interleaved = false;
  if (
    profile &&
    profile.studyStyle &&
    Array.isArray(profile.studyStyle.enabledTechniques) &&
    profile.studyStyle.enabledTechniques.includes('interleaving') &&
    raw.length > 1
  ) {
    // Use getInterleavingPlan to generate a shuffled unit ordering. We
    // pass the scope units so it has keyTerms to build concept pools from.
    // The plan.order is a flat list of { unitSlug, concept, weight }; we
    // extract the FIRST-SEEN unit ordering to reorder our plan entries.
    // If keyTerms are empty for all units (e.g. older ingested content),
    // we synthesize one concept per unit slug so the interleaving plan
    // still produces a shuffled ordering.
    const scopeForInterleave = scope.map((u) => {
      const terms = u.keyTerms && u.keyTerms.length > 0
        ? u.keyTerms
        : [u.slug]; // fallback: use slug as a single "concept"
      return { slug: u.slug, keyTerms: terms };
    });
    const ilPlan = getInterleavingPlan(scopeForInterleave, progressParsed);

    // Extract the unit-slug ordering from the interleaving plan (first
    // occurrence of each slug determines the plan row order).
    const seenSlugs = new Set();
    const slugOrder = [];
    for (const entry of ilPlan.order) {
      if (!seenSlugs.has(entry.unitSlug)) {
        seenSlugs.add(entry.unitSlug);
        slugOrder.push(entry.unitSlug);
      }
    }

    // If the interleaving plan produced a valid ordering (at least one
    // slug), reorder the plan entries to match that ordering.
    if (slugOrder.length > 0) {
      const rawBySlug = new Map(raw.map((r) => [r.slug, r]));
      const reordered = [];

      // Place units in the interleaving order first.
      for (const slug of slugOrder) {
        const planEntry = rawBySlug.get(slug);
        if (planEntry) {
          reordered.push(planEntry);
        }
      }

      // Any units not in the interleaving order (edge case: something
      // unexpected from getInterleavingPlan) get appended at the end.
      for (const r of raw) {
        if (!reordered.includes(r)) {
          reordered.push(r);
        }
      }

      raw.length = 0;
      raw.push(...reordered);
      interleaved = true;
    }
  }

  return {
    ok: true,
    scope,
    plan: raw,
    totalQuestions: total,
    formatTargets: FORMAT_TARGETS,
    difficultyTargets: DIFFICULTY_TARGETS,
    interleaved,
  };
}

// ─── scorePass (PURE) ─────────────────────────────────────────────────────────

/**
 * Score one pass. 1 pt/question, no partial credit (Spec §4.4). Per-unit % =
 * correct/total for that unit; overall % = totalCorrect/total. A unit is
 * `weak` when its per-unit % is STRICTLY < 70. Pass 2 is triggered when the
 * overall % is STRICTLY < 80 OR any unit is weak (Spec §4.4 trigger).
 *
 * ANSWER-BUCKETING CONTRACT (the Task-9 foot-gun — this is the explicit
 * contract, not a warning; behavior is deterministic and correct):
 *   - Supplied `answers` are scored VERBATIM. The caller (Claude) is
 *     responsible for supplying EXACTLY ONE record per PLANNED question —
 *     every in-scope slug, ≥ 2 each (the plan guarantees the counts; the
 *     caller must actually answer them all).
 *   - A planned unit with ZERO supplied answers scores 0/0 → `percent` is 0
 *     but the unit is NOT marked `weak` (because `total === 0`), and it
 *     contributes 0 weight to the adjusted score (Pass-1 weight = supplied
 *     count). I.e. a dropped unit SILENTLY VANISHES from scoring rather than
 *     failing — callers MUST supply answers for every planned slug.
 *   - Extra / over-count answers for a slug are ALL counted: that unit's %
 *     is over the SUPPLIED count, not the planned count.
 *   - A slug NOT in `plan` is scored as its own extra unit (appended) and
 *     can itself be `weak` and thus trigger Pass 2.
 *   - Cross-ref (full contract in one place): when Pass 2 IS triggered but
 *     `runTest`'s `pass2Answers` is omitted, runTest synthesizes an
 *     all-incorrect Pass-2 answer set (conservative — the weak unit stays
 *     weak and is flagged); see runTest step 7.
 *
 * @param {Array<{slug:string,count:number}>} plan
 * @param {Array<{slug:string,correct:boolean,format?:string,text?:string,
 *                concept?:string,detail?:string}>} answers  Claude-supplied,
 *   one per planned question (see ANSWER-BUCKETING CONTRACT above). Bucketed
 *   by `slug` (order within a unit is preserved for the question-detail
 *   listing). `detail?` is the incorrect-answer explanation surfaced in the
 *   Question Detail line; `concept?` is the missed concept used for the
 *   needs-review `flagged:` value.
 * @returns {{perUnit:Array<{slug:string,correct:number,total:number,
 *             percent:number,weak:boolean}>, total:number, correct:number,
 *             percent:number, pass2Triggered:boolean, weakUnits:string[]}}
 */
export function scorePass(plan, answers) {
  const list = Array.isArray(answers) ? answers : [];
  const order = (plan || []).map((p) => p.slug);
  const byUnit = new Map(order.map((s) => [s, []]));
  for (const a of list) {
    if (!byUnit.has(a.slug)) byUnit.set(a.slug, []);
    byUnit.get(a.slug).push(a);
  }

  const perUnit = [];
  let total = 0;
  let correct = 0;
  const weakUnits = [];
  for (const slug of byUnit.keys()) {
    const recs = byUnit.get(slug);
    const t = recs.length;
    const c = recs.filter((r) => r && r.correct === true).length;
    const p = pct(c, t);
    const weak = t > 0 && p < UNIT_PASS_THRESHOLD;
    perUnit.push({ slug, correct: c, total: t, percent: p, weak });
    if (weak) weakUnits.push(slug);
    total += t;
    correct += c;
  }

  const overall = pct(correct, total);
  const pass2Triggered =
    overall < OVERALL_PASS_THRESHOLD || weakUnits.length > 0;

  return {
    perUnit,
    total,
    correct,
    percent: overall,
    pass2Triggered,
    weakUnits,
  };
}

// ─── computeAdjustedScore (PURE — the pinned formula) ─────────────────────────

/**
 * Apply the deterministic adjusted-score formula documented in the module
 * header. Per-unit adjusted fraction = max(Pass-1 fraction, Pass-2 fraction)
 * for units that had a Pass 2, else the Pass-1 fraction. The overall adjusted
 * % is the Pass-1-question-count-weighted mean of those fractions. MONOTONIC:
 * remediation can never lower the adjusted score below Pass 1. With no Pass 2,
 * adjusted % == Pass-1 overall %.
 *
 * @param {ReturnType<typeof scorePass>} pass1Scored
 * @param {ReturnType<typeof scorePass>|null} pass2Scored
 * @returns {{pass2Triggered:boolean, adjustedPercent:number,
 *            adjustedScore:string}}
 */
export function computeAdjustedScore(pass1Scored, pass2Scored) {
  const p1Units = (pass1Scored && pass1Scored.perUnit) || [];
  if (!pass2Scored) {
    const adjustedPercent = pass1Scored ? pass1Scored.percent : 0;
    return {
      pass2Triggered: !!(pass1Scored && pass1Scored.pass2Triggered),
      adjustedPercent,
      adjustedScore: `${adjustedPercent}%`,
    };
  }

  const p2BySlug = new Map(
    (pass2Scored.perUnit || []).map((u) => [u.slug, u]),
  );

  let weightedSum = 0;
  let weightTotal = 0;
  for (const u of p1Units) {
    const w = u.total; // Pass-1 question count = the unit's weight
    if (w === 0) continue;
    const f1 = u.correct / w;
    const p2 = p2BySlug.get(u.slug);
    let f = f1;
    if (p2 && p2.total > 0) {
      const f2 = p2.correct / p2.total;
      f = Math.max(f1, f2); // MONOTONIC — remediation never lowers the score
    }
    weightedSum += f * w;
    weightTotal += w;
  }

  const adjustedPercent = weightTotal
    ? round2((weightedSum / weightTotal) * 100)
    : 0;
  return {
    pass2Triggered: !!pass1Scored.pass2Triggered,
    adjustedPercent,
    adjustedScore: `${adjustedPercent}%`,
  };
}

// ─── loadUnitForGeneration (the ONE-AT-A-TIME on-demand loader; AC-24) ────────

/**
 * Read EXACTLY ONE unit file and hand its content to `generator` while that
 * single string is the only unit content in memory, then return generator's
 * value and discard the content. This is the ONLY way Test ever touches a
 * unit file, and it never holds more than one at once (no array of unit
 * contents is ever built) — the structural core of AC-24. A missing unit
 * file invokes `generator(null, slug)` (Test plans from unit-index regardless;
 * source verification is best-effort). The accounting counter records the
 * read + the concurrency high-water mark for the proving tests.
 *
 * CONTRACT (the only realistic AC-24 regression seam): callers MUST invoke
 * this strictly SEQUENTIALLY — fully `await` each call before beginning the
 * next. It must NEVER be called concurrently (e.g.
 * `await Promise.all(slugs.map(s => loadUnitForGeneration(chapterPath, s,
 * gen)))`): overlapping invocations would hold more than one unit file in
 * memory simultaneously and break the AC-24 / Design §3.2 context-bound
 * invariant this helper exists to enforce. `__unitLoadStats.maxConcurrent`
 * is the existing test guard (it must remain ≤ 1); there is deliberately NO
 * runtime guard here — sequential use is the caller's contract.
 *
 * @param {string} chapterPath
 * @param {string} slug
 * @param {(content:string|null, slug:string)=>any|Promise<any>} generator
 * @returns {Promise<any>} Whatever `generator` returns.
 */
export async function loadUnitForGeneration(chapterPath, slug, generator) {
  const content = await readMarkdown(unitFilePathOf(chapterPath, slug));
  __unitLoadStats.totalReads += 1;
  __unitLoadStats.concurrent += 1;
  if (__unitLoadStats.concurrent > __unitLoadStats.maxConcurrent) {
    __unitLoadStats.maxConcurrent = __unitLoadStats.concurrent;
  }
  try {
    return await generator(content, slug);
  } finally {
    // Content goes out of scope here — exactly one unit was ever in memory.
    __unitLoadStats.concurrent -= 1;
  }
}

// ─── Pass-2 plan + flagged-concept synthesis ──────────────────────────────────

/**
 * Build the Pass-2 plan: ONLY the weak units (per-unit < 70 in Pass 1), each
 * with PASS2_QUESTIONS questions (Spec §4.4: 3–5; differing aspects — that the
 * questions DIFFER from Pass 1 is SKILL.md/Claude's job; the lib enforces the
 * SCOPE and the COUNT). `weakSlugs` is taken from the Pass-1 score.
 * @param {string[]} weakSlugs
 * @param {Array<{slug:string,num?:string,title?:string}>} scope
 * @returns {Array<{slug:string,num:string,title:string,count:number}>}
 */
function buildPass2Plan(weakSlugs, scope) {
  const meta = new Map(scope.map((u) => [u.slug, u]));
  return weakSlugs.map((slug) => {
    const m = meta.get(slug) || {};
    return {
      slug,
      num: m.num || '',
      title: m.title || slug,
      count: PASS2_QUESTIONS,
    };
  });
}

/**
 * Synthesize a NON-EMPTY flagged-concept string for a unit being transitioned
 * complete→needs-review (§3.2 REQUIRES flagged for needs-review). Prefer the
 * `concept` tags Claude attached to that unit's MISSED answers; fall back to
 * the unit's key terms / title so the flag is always specific and never empty.
 * @param {string} slug
 * @param {Array} answers     The pass whose misses we flag (final pass).
 * @param {Array} scope       planTest scope (for keyTerms/title fallback).
 * @returns {string} non-empty.
 */
function flaggedFor(slug, answers, scope) {
  const missedConcepts = (answers || [])
    .filter((a) => a.slug === slug && a.correct !== true)
    .map((a) => a.concept)
    .filter(Boolean);
  if (missedConcepts.length > 0) {
    // De-dup, preserve order.
    return [...new Set(missedConcepts)].join('; ');
  }
  const meta = (scope || []).find((u) => u.slug === slug);
  if (meta && meta.keyTerms && meta.keyTerms.length > 0) {
    return meta.keyTerms.slice(0, 3).join('; ');
  }
  if (meta && meta.title) return meta.title;
  return 'concepts from this unit need review';
}

// ─── runTest (the orchestrator) ───────────────────────────────────────────────

/**
 * Run a full two-pass assessment. See the module header for the precise
 * step-by-step contract and every return / {ok:false,code,reason} shape.
 *
 * @param {{
 *   basePath:string,
 *   chapterPath:string,
 *   chapter:string,
 *   date:string,                       // 'YYYY-MM-DD' (file H1 + progress)
 *   pass1Answers:Array<{slug:string,correct:boolean,format?:string,
 *                       text?:string,concept?:string,detail?:string}>,
 *                                      // one record per PLANNED question;
 *                                      // detail? = incorrect-answer
 *                                      // explanation shown in the Question
 *                                      // Detail line; concept? = missed
 *                                      // concept for the needs-review flag
 *   pass2Answers?:Function|Array,      // fn(pass2Plan)->answers, OR an array,
 *                                      // OR omitted (only consulted if Pass 2
 *                                      // triggers). Records have the SAME
 *                                      // shape as pass1Answers
 *                                      // {slug,correct,format?,text?,
 *                                      //  concept?,detail?}
 *   time?:string,                      // e.g. "~18 minutes" (Pass-1 Time)
 *   generateUnitQuestions?:Function,   // optional (slug,content)->any source-
 *                                      // verification hook, ONE unit at a time
 *   ownerId?:string,                   // caller-held Brain lock (not released
 *                                      // by runTest if supplied)
 *   now?:Date                          // override for the results filename
 * }} opts
 * @returns {Promise<{ok:true, resultsPath:string, pass2Triggered:boolean,
 *   weakUnits:string[], pass1Percent:number, adjustedPercent:number,
 *   demoted:string[]}
 *  | {ok:false, code:'index-missing'|'index-corrupt'|'precondition'|'lock',
 *     reason:string}>}
 */
export async function runTest(opts = {}) {
  const {
    basePath,
    chapterPath,
    chapter,
    date,
    pass1Answers,
    pass2Answers,
    time = null,
    generateUnitQuestions = null,
    ownerId,
    now = new Date(),
  } = opts;

  // ── Step 1: unit-index.md is the SOLE planning source. Missing → abort
  //    (§5.3) with ZERO writes and no lock taken.
  const uiContent = await readMarkdown(unitIndexPathOf(chapterPath));
  if (uiContent == null) {
    return {
      ok: false,
      code: 'index-missing',
      reason: 'Chapter index missing — re-run Ingest to regenerate',
    };
  }
  const uiParsed = parseUnitIndex(uiContent);

  // ── Step 2: progress.md (statuses & flagged only — NOT content planning).
  const progContent = await readMarkdown(progressPathOf(chapterPath));
  const progParsed = parseProgress(progContent != null ? progContent : '');

  // ── Step 3: PLAN (pure; reads zero unit files). Propagate corrupt /
  //    precondition aborts verbatim — still ZERO writes, no lock.
  const planned = planTest(uiParsed, progParsed);
  if (!planned.ok) {
    return planned; // { ok:false, code:'index-corrupt'|'precondition', reason }
  }

  // ── Step 4: acquire the Brain lock BEFORE any write (AC-25). If the caller
  //    already holds it (ownerId given) we write under that ownership and do
  //    NOT release it (the caller does) — the lib/learn.js pattern.
  let owner = ownerId;
  let acquiredHere = false;
  if (!owner) {
    const lock = await acquireLock(basePath, 'test', chapter);
    if (!lock.success) {
      return { ok: false, code: 'lock', reason: lockReason(lock.reason) };
    }
    owner = lock.ownerId;
    acquiredHere = true;
  }

  try {
    // ── Step 5: OPTIONAL on-demand source verification, strictly ONE unit in
    //    memory at a time (AC-24). The plan was ALREADY built (step 3) from
    //    unit-index.md alone; this only lets the caller (Claude) inspect a
    //    unit's prose to ground its question text. Plan order.
    if (typeof generateUnitQuestions === 'function') {
      for (const u of planned.plan) {
        // eslint-disable-next-line no-await-in-loop
        await loadUnitForGeneration(chapterPath, u.slug, (content) =>
          generateUnitQuestions(u.slug, content),
        );
      }
    }

    // ── Step 6: score Pass 1 (1 pt/question; Spec §4.4).
    const pass1 = scorePass(planned.plan, pass1Answers || []);

    // ── Step 7: Pass 2 — ONLY if triggered (overall<80 OR any unit<70).
    let pass2 = null;
    let pass2Plan = [];
    let pass2AnswerList = [];
    if (pass1.pass2Triggered) {
      pass2Plan = buildPass2Plan(pass1.weakUnits, planned.scope);
      if (typeof pass2Answers === 'function') {
        pass2AnswerList = (await pass2Answers(pass2Plan)) || [];
      } else if (Array.isArray(pass2Answers)) {
        pass2AnswerList = pass2Answers;
      } else {
        // Pass 2 triggered but no answers supplied: treat every Pass-2
        // question as unanswered/incorrect (conservative — the unit stays
        // weak and is flagged). Production SKILL.md always supplies them.
        pass2AnswerList = pass2Plan.flatMap((p) =>
          Array.from({ length: p.count }, () => ({
            slug: p.slug,
            correct: false,
          })),
        );
      }
      pass2 = scorePass(pass2Plan, pass2AnswerList);
    }

    // ── Step 8: deterministic adjusted score (pinned formula).
    const adj = computeAdjustedScore(pass1, pass2);

    // ── Step 9: FINAL per-unit scores (Pass-2 if the unit had one, else
    //    Pass-1) → weak-after-final units + a COMPLETE Final Assessment.
    const p2BySlug = new Map(
      (pass2 ? pass2.perUnit : []).map((u) => [u.slug, u]),
    );
    const finalWeak = []; // slugs still < 70 after the FINAL pass
    for (const u of pass1.perUnit) {
      const fin = p2BySlug.get(u.slug) || u;
      if (fin.percent < UNIT_PASS_THRESHOLD) finalWeak.push(u.slug);
    }

    const weakAreas =
      finalWeak.length > 0
        ? finalWeak
            .map((s) => {
              const meta = planned.scope.find((x) => x.slug === s);
              return meta ? `${meta.num} ${meta.title}` : s;
            })
            .join(', ')
        : 'None';
    const recommendation =
      finalWeak.length > 0
        ? `Re-study and re-test ${weakAreas} before the exam (Learn spoke).`
        : adj.adjustedPercent >= OVERALL_PASS_THRESHOLD
          ? 'Solid across all units — ready for the exam; do a light review of any 70–80% units.'
          : 'Review the weaker units before the exam.';

    // ALWAYS complete (lib/test-results.js does NOT police a missing Final
    // Assessment — Task-6 carry-forward; never rely on the parser).
    const finalAssessment = {
      adjustedScore: adj.adjustedScore,
      adjustedPercent: adj.adjustedPercent,
      weakAreas,
      recommendation,
    };

    // ── Step 10: build + write the results file (Test's own scope; §5.1).
    const pass1Block = buildPassBlock({
      scored: pass1,
      scope: planned.scope,
      answers: pass1Answers || [],
      time,
    });
    const pass2Block = pass2
      ? buildPassBlock({
          scored: pass2,
          scope: planned.scope,
          answers: pass2AnswerList,
          scope2: pass2Plan,
        })
      : null;

    const resultsMd = createTestResults({
      chapter,
      date,
      pass1: pass1Block,
      pass2: pass2Block,
      finalAssessment,
    });
    const resultsPath = resolvePath(
      chapterPath,
      'tests',
      testResultsFilename(now),
    );
    await writeMarkdownAtomic(resultsPath, resultsMd);

    // ── Step 11: progress.md — append the ## Tests entry, then transition
    //    every still-weak `complete` unit to needs-review with a NON-EMPTY
    //    flagged (§3.2). Parse → mutate → SINGLE atomic write.
    // progress.md is guaranteed present and parseable here: planTest already
    // succeeded, which means it found ≥3 qualifying units in progParsed —
    // impossible from a missing/empty progress.md. progContent is non-null.
    let progressMd = progContent;
    const scoreStr = `${adj.adjustedPercent}%`;
    const detail = pass2
      ? `Test (Pass 1 ${pass1.percent}%, adjusted after Pass 2)`
      : 'Test (Pass 1, no remediation needed)';
    progressMd = addTestEntry(progressMd, date, scoreStr, detail);

    const demoted = [];
    const finalAnswersForFlag = pass2 ? pass2AnswerList : pass1Answers || [];
    for (const slug of finalWeak) {
      const progUnit = progParsed.data.units.find((u) => u.slug === slug);
      // §3.2: complete → needs-review when Test scores < 70 on that unit. A
      // unit already needs-review stays needs-review (re-affirm with flagged).
      if (
        progUnit &&
        (progUnit.status === 'complete' || progUnit.status === 'needs-review')
      ) {
        const flagged = flaggedFor(slug, finalAnswersForFlag, planned.scope);
        progressMd = updateUnitStatus(
          progressMd,
          slug,
          'needs-review',
          date,
          { flagged },
        );
        if (progUnit.status === 'complete') demoted.push(slug);
      }
    }
    await writeMarkdownAtomic(progressPathOf(chapterPath), progressMd);

    return {
      ok: true,
      resultsPath,
      pass2Triggered: pass1.pass2Triggered,
      weakUnits: pass1.weakUnits,
      pass1Percent: pass1.percent,
      adjustedPercent: adj.adjustedPercent,
      demoted,
    };
  } finally {
    // ── Step 12: ALWAYS release the lock we acquired (every path: success,
    //    a thrown write error, …). If the caller supplied `ownerId` we do NOT
    //    release it — the caller owns its lifecycle (lib/learn.js pattern).
    if (acquiredHere) {
      await releaseLock(basePath, owner);
    }
  }
}

// ─── Post-test concept tracker updates ────────────────────────────────────────

/**
 * After test scoring, bulk-update concept tracker with test results. For each
 * question result, calls `updateConceptScore` with score = 1.0 for correct and
 * 0.0 for incorrect. This updates the spaced repetition intervals for tested
 * concepts.
 *
 * NOTE: This function is best-effort — if the concept tracker does not exist
 * or a concept is not found, those entries are silently skipped (the test
 * results file and progress.md are already written; concept-tracker updates
 * are a v2 enhancement, not a gating requirement).
 *
 * @param {string} chapterPath  Absolute path to the chapter directory.
 * @param {Array<{slug:string, correct:boolean, concept?:string}>} testResults
 *   Flat list of answer records from the test (Pass 1 + Pass 2 if any).
 * @param {string} [ownerId]  If given, writes under caller's lock.
 * @returns {Promise<{updated:number, skipped:number}>}
 */
export async function updateConceptsAfterTest(chapterPath, testResults, ownerId) {
  let updated = 0;
  let skipped = 0;

  const tracker = await loadConceptTracker(chapterPath);
  if (!tracker) {
    return { updated: 0, skipped: (testResults || []).length };
  }

  for (const result of testResults || []) {
    const concept = result.concept;
    if (!concept) {
      skipped++;
      continue;
    }

    const score = result.correct === true ? 1.0 : 0.0;
    const res = await updateConceptScore(
      chapterPath,
      result.slug,
      concept,
      score,
      ownerId,
    );
    if (res.ok) {
      updated++;
    } else {
      skipped++;
    }
  }

  return { updated, skipped };
}

// ─── Post-test reward events ─────────────────────────────────────────────────

/**
 * Handle the post-test reward sequence: persist quiz-result state, detect
 * milestones, and persist each validated unlock.
 *
 * Steps:
 *   1. Persist quiz-result state via updateRewards
 *   2. Re-read profile for milestone detection
 *   3. Detect milestones via checkMilestones
 *   4. Persist each validated unlock via updateRewards
 *   5. Return newUnlocks array
 *
 * @param {string} basePath  Brain root.
 * @param {object} profile   The loaded profile object.
 * @param {string} chapterSlug  e.g. 'ch01-introduction'.
 * @param {string} testDate  'YYYY-MM-DD'.
 * @param {number} pass1Score  Pass-1 overall percent (0–100).
 * @param {number} pass2Score  Pass-2 overall percent (0–100), or null if no Pass 2.
 * @param {string} [ownerId]  If given, writes under caller's lock.
 * @returns {Promise<{newUnlocks:string[]}>}
 */
export async function emitTestRewardEvents(
  basePath,
  profile,
  chapterSlug,
  testDate,
  pass1Score,
  pass2Score,
  ownerId,
) {
  // Step 1: persist quiz-result state
  await updateRewards(
    basePath,
    {
      type: 'quiz-result',
      pass1Score,
      pass2Score,
      chapter: chapterSlug,
      testDate,
    },
    ownerId,
  );

  // Step 2: re-read profile for milestone detection
  const freshLoad = await loadProfile(basePath);
  if (!freshLoad.ok) {
    return { newUnlocks: [] };
  }
  const freshProfile = freshLoad.profile;

  // Step 3: detect milestones
  const milestoneResult = checkMilestones(freshProfile, {
    type: 'quiz-result',
    pass1Score,
    pass2Score,
    chapter: chapterSlug,
    testDate,
  });

  const newUnlocks = [];
  if (milestoneResult && milestoneResult.newUnlocks) {
    // Step 4: persist each validated unlock
    for (const key of milestoneResult.newUnlocks) {
      const unlockRes = await updateRewards(
        basePath,
        { type: 'milestone-unlock', milestone: key },
        ownerId,
      );
      if (unlockRes.ok) {
        newUnlocks.push(key);
      }
    }
  }

  // Step 5: return newUnlocks
  return { newUnlocks };
}

// ─── Results-file Pass block construction ─────────────────────────────────────

/**
 * Build a lib/test-results.js `Pass` object from a scored pass. Per-unit
 * breakdown carries the weak marker (` *` is added by the serializer when
 * `weak:true`). The question-detail list is derived from the Claude-supplied
 * answers in their given order, numbered globally.
 *
 * @param {{scored:object, scope:Array, answers:Array, time?:string|null,
 *          scope2?:Array}} args
 *   `scope` = planTest scope (for unit numbers in the "(Unit NN)" suffix);
 *   `scope2` = the Pass-2 plan (sets the "Scope:" line for Pass 2).
 * @returns {object} a `Pass` for createTestResults.
 */
function buildPassBlock({ scored, scope, answers, time = null, scope2 }) {
  const numBySlug = new Map((scope || []).map((u) => [u.slug, u.num]));

  const perUnit = scored.perUnit.map((u) => ({
    slug: u.slug,
    score: `${u.correct}/${u.total}`,
    percent: u.percent,
    weak: u.weak,
  }));

  const questionDetail = (answers || []).map((a, i) => ({
    num: i + 1,
    format: a.format || 'MC',
    text: a.text || '(question)',
    result: a.correct === true ? 'Correct' : 'Incorrect',
    unit: numBySlug.has(a.slug) ? `Unit ${numBySlug.get(a.slug)}` : null,
    detail: a.correct === true ? null : a.detail || null,
  }));

  const block = {
    score: `${scored.correct}/${scored.total}`,
    percent: scored.percent,
    time,
    scope: null,
    perUnit,
    questionDetail,
  };

  // Pass 2 only: a "Scope:" line naming the targeted weak units (Spec §3.6).
  if (scope2 && scope2.length > 0) {
    const names = scope2
      .map((p) => `Unit ${p.num || p.slug}`)
      .join(', ');
    block.scope = `${names} (scored < ${UNIT_PASS_THRESHOLD}%)`;
  }

  return block;
}
