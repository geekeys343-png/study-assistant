---
name: study-test
description: >
  Test spoke for the Study Assistant. Runs a comprehensive, context-bounded
  two-pass assessment of a chapter: it checks the ≥3-units pre-condition, builds
  a question PLAN from unit-index.md ALONE (never loading all unit files at
  once), has you generate Pass-1 questions from that plan, scores them, and —
  only if overall < 80% or any unit < 70% — runs a targeted Pass 2 on the weak
  units with DIFFERENT questions. It then computes a deterministic adjusted
  score, writes the test-results file, and updates progress.md (including the
  complete→needs-review transition). All filesystem mutation, locking, planning,
  scoring, and the two-pass orchestration are done by lib/test.js. Invoked by
  the Hub or directly via /study test.
---

# Test Spoke

This spoke gives a chapter a real test. The **deterministic assessment engine
lives in `lib/test.js`** — this document is the *conversational wrapper* that
generates the question PROSE, presents it, judges the answers, and calls
`lib/test.js` to plan, score, decide Pass 2, compute the adjusted score, and
persist. You (Claude) write the questions and grade them; `lib/test.js` does
every filesystem mutation, the locking, the planning (counts/coverage from
`unit-index.md` ONLY), the scoring, the Pass-2 decision, the adjusted-score
formula, and the progress.md / results-file writes. **Never write into the
Brain yourself and never re-implement that logic here** — always go through
`lib/test.js`.

## When this runs

- The Hub routed a test request and passed chapter context (`subject`,
  `course`, `chapter`, `chapterPath`), **or**
- the user invoked `/study test <chapter>` directly.

`chapterPath` is the absolute `Brain/{Subject}/{Course-Professor}/{Chapter}`
directory. `basePath` is the Brain root. You need both for every `lib/test.js`
call. The Hub may route a chapter with **fewer than 3 testable units** here
(it does not pre-screen) — that is handled gracefully in Step 4 (a precondition
abort that redirects to Learn). Do not crash; relay the message.

## The library you drive

```js
import {
  planTest, scorePass, computeAdjustedScore,
  loadUnitForGeneration, runTest,
  updateConceptsAfterTest, emitTestRewardEvents,
} from '../../lib/test.js';
import { loadProfile, getToneContext } from '../../lib/personality.js';
```

`runTest` does the entire flow end-to-end (lock → plan → score → Pass 2 →
adjusted score → write results → update progress → release lock). The other
exports are the pure pieces it is built from; you mainly call **`runTest`**,
supplying the per-question correctness you judged.

## Context-bounded generation — THE structural rule (Spec §4.4 / Design §3.2)

Test **MUST NOT load all unit files at once**. This is structural, not a
nicety:

1. The question **PLAN is built from `unit-index.md` ALONE** — unit titles,
   headings, key terms, and word counts. `planTest(unitIndexParsed,
   progressParsed)` takes parsed data, not paths; it is *physically unable* to
   open a unit file. `progress.md` is read ONLY for unit statuses & flagged
   concepts (the pre-condition + the Pass-2 / needs-review bookkeeping) —
   **never for content planning**.
2. When you need a unit's actual prose to ground a question's wording, load
   that **ONE** unit on demand via `loadUnitForGeneration(chapterPath, slug,
   generator)` (or let `runTest`'s `generateUnitQuestions` hook do it). It
   reads exactly one unit file, hands you its content, and **discards it
   before the next unit**. Never hold an array of unit contents. Never read a
   second unit while the first is still in scope.

`runTest` enforces #1 (it plans before any load) and #2 (its
`generateUnitQuestions` hook is invoked one unit at a time, in plan order).

## Step 1 — Receive chapter context from the Hub

You are given `subject`, `course`, `chapter`, `chapterPath`, `basePath`. No
lock is needed yet — the pre-condition and the plan are pure reads.

## Step 2 — Pre-condition: ≥3 units `complete` or `needs-review`

Testing 1–2 units is a *checkpoint*, not a test (Spec §4.4). `runTest`
enforces this for you (via `planTest`): a chapter with fewer than 3 units whose
status is `complete` or `needs-review` (`error` excluded; `pending` /
`in-progress` do NOT count) aborts with:

```
{ ok:false, code:'precondition', reason:'…fewer than 3 units… redirect to Learn…' }
```

When you get `code:'precondition'`, **tell the user they need to study more
units first and point them at the Learn spoke** (`/study learn {chapter}`).
Nothing was written; no lock was taken. Stop.

## Step 3 — Generate the question PLAN (from `unit-index.md` only)

`runTest` reads `unit-index.md` (the SOLE planning source) and `progress.md`
(statuses & flagged only), then calls `planTest`. The plan it produces:

- **Coverage:** every in-scope unit gets **≥ 2** questions.
- **Counts:** scaled by each unit's word count from `unit-index.md`.
- **Cap:** total Pass-1 questions never exceeds **80**; if the natural total
  would exceed 80 the counts are sampled down proportionally while **every
  unit still keeps ≥ 2**.
- **Format distribution targets** (`plan.formatTargets`): ~**40% MC / 30%
  short-answer / 20% scenario-application / 10% true-false**.
- **Difficulty mix targets** (`plan.difficultyTargets`): **40% recall / 40%
  application / 20% analysis**.

The deterministic **counts and coverage are the lib's job**; **you generate
the actual question text** to those format/difficulty targets, per unit, from
that unit's content (use `loadUnitForGeneration` for the one unit you are
writing questions for — one at a time). Every question MUST be answerable
**from that unit's content alone**.

If the chapter index is missing or corrupt you will instead get
`code:'index-missing'` ("Chapter index missing — re-run Ingest to regenerate")
or `code:'index-corrupt'` (the specific parse error + a re-ingest suggestion).
Relay that and stop — nothing was written.

## Step 4 — Pass 1 (Dress Rehearsal): present, collect, score

Generate the full Pass-1 set per the plan, then **present** it — *all at once
or one question at a time, per the user's preference* (ask if unstated).
Collect every answer and **judge each one** (correct / incorrect — 1 pt each,
no partial credit, Spec §4.4).

Call `runTest` with the per-question correctness as `pass1Answers` — one
record **per planned question**:

```js
const res = await runTest({
  basePath, chapterPath, chapter,
  date: todayDate,                 // 'YYYY-MM-DD'
  time: '~18 minutes',             // your estimate of Pass-1 duration
  pass1Answers: [
    { slug: '02-supply-and-demand', format: 'MC',
      text: 'Which curve slopes downward?',
      correct: true,
      concept: 'demand curve' },
    { slug: '02-supply-and-demand', format: 'SA',
      text: 'Define equilibrium price.',
      correct: false,
      concept: 'market equilibrium',
      detail: 'wrote "the highest price" — expected "where supply meets demand"' },
    // … exactly one record per question in plan order, every in-scope slug
  ],
  // OPTIONAL one-unit-at-a-time source-verification hook (plan order):
  generateUnitQuestions: (slug, content) => { /* inspect this ONE unit */ },
  // pass2Answers — see Step 5 (only consulted if Pass 2 triggers)
});
```

- `slug` MUST be the unit slug from the plan; `concept` is the specific
  concept the question tested (used as the `flagged:` value if the unit ends
  up needs-review — **always set a meaningful concept**). `format` is one of
  `MC|SA|SC|TF`. `detail` (optional, incorrect answers) is shown in the
  Question Detail line.
- Provide a record for **every** planned question and cover **every** in-scope
  unit (≥2 each) — the plan guarantees the counts; you must answer them all.

`lib/test.js` scores it: per-unit % = correct/total, overall % =
totalCorrect/total.

## Step 5 — Pass 2 (Remediation): ONLY if triggered

`runTest` triggers Pass 2 **iff overall < 80% OR any in-scope unit < 70%**
(strict). When triggered it builds a Pass-2 plan that targets **ONLY the units
that scored < 70%**, **3–5 questions each**. Supply Pass-2 correctness via
`pass2Answers` — either an **array** of the same answer-record shape, or
(preferred) a **function** `(pass2Plan) => answers` so you generate the
Pass-2 questions *after* seeing exactly which units/counts are targeted:

```js
pass2Answers: (pass2Plan) => {
  // pass2Plan = [{ slug, num, title, count }]  — only weak units
  // Generate `count` NEW questions per unit — DIFFERENT from Pass 1:
  //   not rephrased — different ASPECTS of the same concepts, focused on
  //   the specific missed material. Present, collect, judge, then return:
  return [ { slug, format, text, correct, concept }, /* … count per unit */ ];
}
```

**Pass-2 questions MUST differ from Pass 1** — not reworded versions, but
different angles on the same concepts the student missed. The lib enforces the
**scope** (only weak units) and the **count** (3–5/unit); generating
*genuinely different* questions is your responsibility.

If Pass 2 is **not** triggered there is no Pass 2 — do not generate one, and
the results file will (correctly) have **no `## Pass 2` section**.

## Step 6 — Adjusted score (deterministic formula — for transparency)

`lib/test.js` computes the **adjusted score** with a fixed, monotonic formula
(it is NOT the illustrative arithmetic in the spec example). State it to the
user as the rule that was applied:

> For each unit, take the **better** of its Pass-1 fraction and (if it had a
> Pass 2) its Pass-2 fraction: `fᵤ = max(Pass1ᵤ, Pass2ᵤ)`, else `fᵤ =
> Pass1ᵤ`. The **adjusted %** is the average of those per-unit fractions
> **weighted by each unit's Pass-1 question count**.

Consequences (true by construction): with **no Pass 2**, adjusted % == Pass-1
overall %; remediation is **monotonic** — doing the Pass 2 can only raise (or
leave unchanged) the adjusted score, **never lower it below Pass 1**; a
remediated weak unit's contribution rises toward full marks on its Pass-1
weight.

## Step 7 — Results file + progress.md (done by `lib/test.js`)

On success `runTest` has already, atomically and under the lock:

- written `tests/test-{YYYYMMDD}-{HHMMSS}.md` (Spec §3.6: H1, `## Pass 1 —
  Dress Rehearsal` with Score/Time/Per-unit breakdown (weak units marked
  ` *`)/`### Question Detail`; `## Pass 2 — Remediation` **only if triggered**;
  and a **`## Final Assessment` that is ALWAYS complete** — Adjusted score,
  Weak areas remaining (literally `None` if there are none), Recommendation).
  The Final Assessment is always fully populated by the lib because the
  results parser does **not** police a missing one — never rely on it being
  enforced downstream.
- updated `progress.md`: a new `## Tests` entry, and for **every unit whose
  FINAL score (Pass-2 if it had one, else Pass-1) is still < 70%** that is
  currently `complete`, the **§3.2 transition `complete → needs-review`** with
  a **non-empty `flagged:`** (the missed concept(s) — from your `concept`
  tags, falling back to the unit's key terms). A unit already `needs-review`
  stays `needs-review` (re-affirmed with flagged). Strong units are untouched.

`runTest` returns:

```js
{ ok:true, resultsPath, pass2Triggered, weakUnits,
  pass1Percent, adjustedPercent,
  demoted /* slugs moved complete→needs-review */ }
```

`lib/test.js` does **NOT** write `goals.md` — goal progress is computed on
*read* by the Hub from the latest test-results file. Do not write it here.

## Step 8 — Recommend the next action

Report to the user, grounded in `res`:

- Pass-1 score and, if Pass 2 ran, the adjusted score (state the formula from
  Step 6 so the number is transparent).
- Per-unit performance; which units were weak; which were `demoted` to
  needs-review and the concepts flagged.
- A concrete recommendation: if anything is still weak, **re-study those units
  via the Learn spoke** (`/study learn {chapter}`) then re-test; if everything
  is solid, the chapter is exam-ready (suggest a light review of any 70–80%
  units). If a goal exists, the Hub will reflect the new score in goal
  progress on its next read (you do not write it).

## Lock discipline (Spec §5.2/§5.3, AC-25)

`runTest` acquires `acquireLock(basePath,'test',chapter)` **before any write**
and **always releases it in a `finally`** on every exit path (success,
precondition, index-missing, index-corrupt, or a thrown write error). You do
**not** manage the lock yourself for the normal `/study test` flow.

- If the Brain is already locked, `runTest` returns
  `{ ok:false, code:'lock', reason }`. Relay the reason verbatim and stop —
  **nothing was written**:
  - "Another study session is active. Close it first."
  - "Lock contention — try again in a moment."
- If the Hub already holds the Brain lock for a multi-step flow it can pass
  its `ownerId` to `runTest`; then `runTest` writes under that ownership and
  does **not** release it (the holder does). In the standalone `/study test`
  flow you do not pass `ownerId` — `runTest` owns the whole lock lifecycle.

The pre-condition check and the plan are pure reads and may run before the
lock; **every write is lock-protected**, and on any `{ ok:false }` abort no
write occurred and any lock `runTest` took was released.

## Personality wrapping (v2 — optional, profile-dependent)

If the Hub passes a `profile` in the routing context (loaded via
`loadProfile(basePath)`):

### Interleaving

Pass `profile` as the third argument to `planTest(unitIndexParsed,
progressParsed, profile)`. If `interleaving` is in
`profile.studyStyle.enabledTechniques`, the question ORDER across units is
shuffled (per-unit minimums and total count are unchanged). The plan's
`interleaved` flag will be `true`.

### Tone zones (when profile exists)

| Zone | Where | What to use |
|---|---|---|
| **Test intro** | Before first question | `getToneContext(profile, 'quizzing')` — use `coreReaction` + `socialGuidelines` + `rewardContext` |
| **Per-question feedback** | After each answer | `educationalTone` ONLY — source fidelity, no flirting/jokes during corrections |
| **Score delivery** | After all scoring | `getToneContext(profile, 'testResult')` — use `coreReaction` for the primary reaction |
| **Test outro** | After rewards/unlocks | `socialGuidelines` + `rewardContext` allowed again |

The rule: **`educationalTone` during questions/feedback** (never social),
**`socialGuidelines` + `rewardContext` only in intro/outro**.

### Post-test concept tracker updates

After `runTest` completes successfully, call:

```js
await updateConceptsAfterTest(chapterPath, allAnswers, ownerId);
```

where `allAnswers` is the combined Pass 1 + Pass 2 answer records. This
bulk-updates the spaced repetition intervals for tested concepts (1.0 for
correct, 0.0 for incorrect). Best-effort — missing tracker or concepts are
silently skipped.

### Post-test reward events

After concept tracker updates, call:

```js
const { newUnlocks } = await emitTestRewardEvents(
  basePath, profile, chapter, date,
  res.pass1Percent,
  res.pass2Triggered ? pass2Percent : null,
  ownerId
);
```

This persists the quiz-result, detects milestones (e.g. `perfect-quiz` for
pass1 === 100), and persists each validated unlock. If `newUnlocks` is
non-empty, announce each in character at the test outro using the profile's
milestone reaction (`getToneContext(profile, 'milestone')`).

### If no profile

All v1 behavior is unchanged. No tone wrapping, no interleaving, no concept
tracker updates, no reward events. The test runs exactly as before.

## Invariants you must respect

- **Context-bounded is structural:** the plan comes from `unit-index.md`
  alone; load **one** unit at a time via `loadUnitForGeneration` for source
  verification; **never** hold all units at once. `progress.md` informs
  statuses/flagged ONLY, never content planning.
- **Never** write into the Brain directly — only `lib/test.js` mutates it
  (`tests/test-*.md` + `progress.md`). Test never writes `registry.md`,
  `goals.md`, `active-session.md`, unit files, or `unit-index.md`.
- **Pre-condition:** < 3 `complete|needs-review` units → redirect to Learn;
  do not test.
- **Every in-scope unit gets ≥ 2 questions**, all answerable from that unit's
  content; honor the format/difficulty targets.
- **Pass 2 triggers iff overall < 80% OR any unit < 70%**; it targets ONLY
  the < 70% units, 3–5 questions each, and those questions **must differ**
  from Pass 1 (different aspects, not rephrasings). No trigger ⇒ no Pass 2
  section.
- **Always produce a complete Final Assessment** — the lib does this for you;
  never rely on the results parser to enforce it.
- **§3.2 transition:** a unit still < 70% after the final pass moves
  `complete → needs-review` with a non-empty `flagged:`; strong units are
  untouched; progress.md must re-parse with zero errors.
- **Lock** acquired before any write and released in a `finally` on every
  path; refuse with the §5.3 wording if unavailable; **no state-mutating
  write ever occurs outside the lock**.
