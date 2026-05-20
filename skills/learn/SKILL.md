---
name: study-learn
description: >
  Learn spoke for the Study Assistant. Teaches one chapter interactively, one
  unit at a time: it explains the unit using ONLY the source material, asks 2-4
  mixed-format checkpoint questions, evaluates answers with one retry, and
  tracks progress. It persists every phase transition and the full generated
  question set to active-session.md so an interrupted session resumes at the
  EXACT question, updates progress.md immediately after each unit, and writes a
  session log at the end. All filesystem mutation, locking, the active-session
  lifecycle, and the immediate progress write are done by lib/learn.js. Invoked
  by the Hub or directly via /study learn.
---

# Learn Spoke

This spoke teaches a chapter. The **deterministic session lifecycle lives in
`lib/learn.js`** — this document is the *conversational wrapper* that does the
EXPLAIN / CHECKPOINT / EVALUATE / WRAP talking and calls `lib/learn.js` to
persist and restore state. You (Claude) generate the explanation, the
questions, and judge the answers; `lib/learn.js` does every filesystem
mutation, the locking, the active-session.md lifecycle, the immediate
progress.md write, and the session log. **Never write into the Brain yourself
and never re-implement that logic here** — always go through `lib/learn.js`.

## When this runs

- The Hub routed a learn/resume request and passed chapter context
  (`subject`, `course`, `chapter`, `chapterPath`, and possibly an active
  session), **or**
- the user invoked `/study learn <chapter>` directly.

`chapterPath` is the absolute `Brain/{Subject}/{Course-Professor}/{Chapter}`
directory. `basePath` is the Brain root. You need both for every `lib/learn.js`
call.

## The library you drive

```js
import {
  loadSession, selectNextUnit, resumeSession, discardActiveSession,
  startUnit, updatePhase, recordQuestionStatus, completeUnit,
  abandonUnit, endSession, checkSourceFidelity,
  // v2 additions:
  initConceptTrackerIfNeeded, recordConceptScore, computeSessionRewards,
  loadReviewSession,
} from '../../lib/learn.js';
import { getToneContext } from '../../lib/personality.js';
import { selectTechnique } from '../../lib/techniques.js';
```

Every mutating call (`startUnit`, `updatePhase`, `recordQuestionStatus`,
`completeUnit`, `abandonUnit`, `discardActiveSession`, `endSession`) takes a
trailing optional `ownerId`. **Acquire the Brain lock once at session start and
thread that `ownerId` through every mutating call**, then let `endSession`
release it. (If you call a mutator WITHOUT an `ownerId`, it acquires + releases
its own lock for that single write — correct but not what you want for a
multi-step session.)

## Step 0 — Profile + Technique Setup (v2)

If the Hub passed a `profile` in the routing context, load it into your session
state for personality wrapping throughout the session. If `profile` is `null` or
absent, ALL v2 personality/technique behavior is skipped and the session runs
exactly as v1 (every personality/technique call is gated on profile existence).

Optional study techniques are **off by default**. In a normal Learn session,
the core flow is simple: teach first, then ask whether the student is ready for
practice questions. Treat `active-recall` as the core checkpoint flow, not as an
extra technique. Only run optional technique behavior when the profile explicitly
enables at least one technique besides `active-recall`.

After acquiring the lock (Step 1) and calling `loadSession` (Step 2), initialize
the concept tracker only when optional techniques are enabled, or when the Hub
explicitly routed to `mode: 'review'`:

```js
const optionalTechniquesEnabled = profile
  ? (profile.studyStyle.enabledTechniques || []).some(t => t !== 'active-recall')
  : false;

if (profile && (optionalTechniquesEnabled || mode === 'review')) {
  await initConceptTrackerIfNeeded(basePath, chapterPath, lock.ownerId);
}
```

This is a no-op if the tracker already exists; if not, it reads `unit-index.md`
and creates `concept-tracker.md` with all key terms as initial concepts. If no
optional techniques are enabled, skip this setup and keep the session focused.

If the Hub passed `mode: 'review'`, skip the normal teaching flow entirely and
go to **Review Mode** (see below) after Step 0 and Step 1. Review Mode is an
explicit user choice, so it may ask review questions.

Record the session start time (`Date.now()`) for Pomodoro break tracking.

## Step 1 — Acquire the Brain lock (ONCE, for the whole session)

A study session is exclusive. The **entire** session runs under ONE held
lock: acquire it here, thread its `ownerId` into `loadSession` and every
mutator, and let `endSession` release it in a `finally`. There is **no
unlocked write path** anywhere in this flow — `loadSession`'s §5.3 self-heal
writes (recreate a missing progress.md, discard a dangling active-session,
reset stale in-progress units, mark a missing unit file `error`) also run
under this held lock.

```js
import { acquireLock, releaseLock } from '../../lib/brain.js';
const lock = await acquireLock(basePath, 'learn', chapter);
```

- `lock.success === false` → **refuse and stop**. Tell the user the exact
  reason and do nothing else:
  - "Another study session is active for {chapter}" → say: *"Another study
    session is active. Close it first."*
  - "Lock contention — try again in a moment" → relay that verbatim.
- `lock.success === true` → keep `lock.ownerId`; pass it to `loadSession` and
  every mutating call; `endSession` will release it.

**The lock must always be released.** The single clean exit is
`endSession(...)` (it releases in a `finally` on every path). If you abort
AFTER acquiring the lock but BEFORE a normal session end (e.g. an unexpected
error, or the user bails before any unit), explicitly call
`releaseLock(basePath, lock.ownerId)` so the Brain never stays wedged.

## Step 2 — Decide: resume or start fresh

Call `loadSession`, **passing the `ownerId` you acquired in Step 1**:

```js
const sess = await loadSession(basePath, chapterPath, lock.ownerId);
```

`loadSession` is read-only when no recovery is needed; if it must self-heal
per Spec §5.3 (missing progress.md, dangling active-session, stale
in-progress unit(s), missing unit file) it performs those writes **under the
lock you hold** (it does NOT release it — `endSession` does). Because you
already hold the lock, `loadSession` here will not be refused for lock
contention.

> If you ever call `loadSession` WITHOUT an `ownerId` and a heal is needed, it
> self-acquires + releases its own lock for those writes, and on a lock-acquire
> failure it returns a discriminable `{ ok:false, reason }` (same §5.3 wording
> as Step 1) having written nothing. In the normal flow you always pass
> `lock.ownerId`, so you will get a `LoadModel`. Defensively: if `sess.ok ===
> false`, relay `sess.reason` and stop.

Branch on `sess` (a `LoadModel`):

### 2a. `sess.mode === 'resume'` — an interrupted session exists

```js
const r = await resumeSession(basePath, chapterPath);
// r = { unit, phase, checkpointIndex, attempts, flagged, questions }
```

- If `sess.activeSessionStale === true` (the interrupted session is **> 24h
  old**): **ask the user** — *"You have an interrupted session on `{r.unit}`
  from a while ago. Resume where you left off, or start fresh?"*
  - **Resume** → continue with the restored state below.
  - **Fresh** → `await discardActiveSession(basePath, chapterPath,
    lock.ownerId)`, then go to **2b**.
- If not stale: briefly tell the user you're resuming `{r.unit}` at
  question/phase `{r.checkpointIndex}` / `{r.phase}`, then **continue the
  teaching cycle from exactly that position using `r.questions` AS-IS** — do
  NOT regenerate questions. `r.questions` is the byte-exact original set
  (pipes, options, answers, and per-question status all preserved). Resume at
  `r.checkpointIndex` in phase `r.phase` with `r.attempts` already spent on the
  current question. This exact-resume is the whole point of persisting the set.

### 2b. `sess.mode === 'fresh'` — start the next unit

- `sess.allComplete === true` → there is nothing pending. Tell the user the
  chapter is fully studied and suggest the **Test spoke** (`/study test
  {chapter}`), or offer to re-study any flagged units. Then end (Step 6 with
  no units covered, or just release the lock if you wrote nothing).
- Otherwise `sess.nextUnit` is the unit slug to teach.
  - If `sess.needsReview === true`: **acknowledge the flagged concepts first**
    — *"Last time, `{sess.flagged}` needed review in this unit. Let's revisit
    it."* Offer a quick review of those concepts before the normal cycle.
  - Read the unit file: `Brain/{...}/units/{sess.nextUnit}.md` (via
    `readMarkdown` from `lib/brain.js`). This is your **only** content source
    for this unit.

## Step 3 — Enter the unit (create active-session.md)

Generate the checkpoint question set privately NOW (see Step 4 for the rules) —
you need it before entering the unit so it can be persisted for deterministic
resume. Do not show, preview, or ask any of these questions until after the
EXPLAIN phase and after the student agrees they are ready to practice.
Then:

```js
const start = await startUnit(
  basePath, chapterPath, chapter, sess.nextUnit, questions, lock.ownerId,
);
```

`startUnit` creates `active-session.md` (phase=`explain`, checkpoint index 0,
**the full `questions` set persisted**) and sets the unit `in-progress` in
`progress.md`. If `start.ok === false`, relay `start.reason` and stop.

`questions` is an array of:

```js
{ format: 'MC'|'SA'|'TF'|'SC',
  text: 'question text',
  options: ['A) ...','B) ...'],   // MC only; [] for SA/TF/SC
  answer: 'expected answer',
  status: 'unanswered' }          // initial status
```

The set is persisted **byte-exact** (pipes, backslashes, edge whitespace
included) — write the questions exactly as you will ask them so resume is
faithful.

## Step 4 — The teaching cycle (Spec §4.3)

### Phase 1 — EXPLAIN (no interaction)

Summarize the unit's key concepts in **2-4 paragraphs**. Hard constraints
(Spec §4.3 source-fidelity — these are absolute):

- Use the **source material's terminology exactly**.
- Introduce **nothing** that is not in the unit file.
- **No** references to other units or outside knowledge.
- **No** examples that are not derived from the unit content.
- Do **not** contradict the source, even if it seems wrong. If the source is
  genuinely ambiguous, **flag that to the user** — do not resolve it yourself.

**Personality wrapping (v2):** If profile is loaded, call
`getToneContext(profile, 'teaching')` and apply ONLY `educationalTone` to adjust
word choice and enthusiasm. `socialGuidelines` are NEVER applied during
EXPLAIN — source fidelity (AC-07) is absolute. Personality tone adjusts HOW you
present (enthusiastic vs calm vs witty), NOT WHAT you present.

**Technique hook (v2):** In normal Learn, do not call `selectTechnique` and do
not add review/Feynman/elaboration questions unless `optionalTechniquesEnabled`
is true. Even when optional techniques are enabled, do not ask technique
questions before the EXPLAIN phase. The student should always understand what
they are doing right now: first study the material, then practice.

**Self-check before you present the explanation:**

```js
const fid = checkSourceFidelity(yourExplanationText, unitFileContent);
```

If `fid.ok === false`, `fid.foreignTerms` lists words not found in the unit.
Treat any flagged term as a red flag: either it is genuinely foreign (rewrite
to remove it) or it is a faithful paraphrase the lexical heuristic can't see —
in which case prefer the source's own wording so the explanation stays
demonstrably grounded. This helper is a lexical tripwire, not a proof: **the
binding rule is the constraint above — never introduce non-source concepts,
regardless of what the helper says.**

After the explanation, ask a simple readiness question such as:

> "Want a few practice questions now, or would you like me to explain any part
> again first?"

Only when the student chooses practice, record the transition (still
phase=explain after creation; move to checkpoint when you start asking):

```js
await updatePhase(basePath, chapterPath, { phase: 'checkpoint',
  checkpointIndex: `1 of ${questions.length}` }, lock.ownerId);
```

### Phase 2 — CHECKPOINT (interactive)

- **2-4 questions**, **at least 2 different formats** in the set (e.g. one MC +
  one TF + one SA).
- Every question must be answerable **from the unit content alone**.
- Ask **one question at a time**; wait for the user's answer before the next.
- This phase starts only after the EXPLAIN phase and after the student chose to
  practice.

**Personality wrapping (v2):** Use `educationalTone` only for question framing.

These are the same `questions` you passed to `startUnit` — ask them in order.

### Phase 3 — EVALUATE (per question)

For each question, judge the user's answer against `question.answer`:

**Personality wrapping (v2):** Apply both `educationalTone` AND `coreReaction`
from `getToneContext(profile, 'correct')` or `getToneContext(profile, 'wrong')`:

- **Correct** → personality-wrapped confirmation (educationalTone + coreReaction
  from 'correct' context), move on. Record it:

  ```js
  await recordQuestionStatus(basePath, chapterPath, idx, 'correct',
    { checkpointIndex: `${idx+2} of ${questions.length}`, attempts: 0 },
    lock.ownerId);
  // v2: record concept score for spaced repetition
  if (profile) {
    await recordConceptScore(chapterPath, unitSlug, conceptKey, 1.0, lock.ownerId);
  }
  ```

  **Technique hook (v2):** If `'elaborative-interrogation'` is active and the
  answer was correct, follow up with "Why is that?" or "How does that work?"
  Evaluate their deeper answer.

- **Incorrect, first attempt** → personality-wrapped hint (educationalTone +
  coreReaction from 'wrong' context), allow **one retry**. Record the attempt:

  ```js
  await recordQuestionStatus(basePath, chapterPath, idx, 'incorrect',
    { attempts: 1, phase: 'evaluate' }, lock.ownerId);
  ```

- **Incorrect, second attempt** → give the **full explanation with the source
  reference**, then move on. Record it `incorrect` and advance the checkpoint
  index.

  ```js
  // v2: record concept score (incorrect = 0.0)
  if (profile) {
    await recordConceptScore(chapterPath, unitSlug, conceptKey, 0.0, lock.ownerId);
  }
  ```

- **Correct on the retry** → record `correct` (it still counts as a retry for
  the wrap outcome — see Step 5).

  ```js
  // v2: record concept score (retry correct = 0.6)
  if (profile) {
    await recordConceptScore(chapterPath, unitSlug, conceptKey, 0.6, lock.ownerId);
  }
  ```

Track, per question: attempted, correct on first try, correct on retry,
incorrect. You will pass this to `completeUnit`.

`recordQuestionStatus` / `updatePhase` rewrite `active-session.md` atomically
on **every** transition, so an interruption at any point resumes precisely
here.

### Between-unit transitions (v2 personality)

When transitioning between units (after a unit wrap, before starting the next),
apply ALL personality fields: call `getToneContext(profile, 'milestone')` or
an appropriate situation key and use `educationalTone`, `coreReaction`,
`socialGuidelines`, AND `rewardContext` in your transition message.
`socialGuidelines` are permitted here because this is NOT educational content.

### Pomodoro break logic (v2, opt-in)

Only run this when `profile.studyStyle.enabledTechniques` includes `pomodoro`.
Default profiles do not enable it.

Track the session start time (set when Step 1 acquires the lock). After each
unit completion, check elapsed time:

- If elapsed >= `profile.studyStyle.breakInterval` minutes (default 25): give a
  personality-wrapped break nudge using `getToneContext(profile, 'break')`.
  Include `coreReaction` and `socialGuidelines` in the break message.
- If elapsed >= `profile.studyStyle.sessionMax` minutes (default 90): give a
  strong nudge to stop the session.
- The user can say "keep going" to dismiss either nudge and continue.

### Phase 4 — UNIT WRAP

Build the per-question `results` array (one entry per question, in order) and
call `completeUnit`:

```js
const wrap = await completeUnit(
  basePath, chapterPath, chapter, sess.nextUnit,
  results,            // see shape below
  todayDate,          // 'YYYY-MM-DD'
  lock.ownerId,
);
// results: [{ firstTryCorrect: boolean,
//             retryCorrect?: boolean,
//             concept?: 'the specific concept this Q tested' }, ...]
```

`lib/learn.js` computes the outcome deterministically and **writes
`progress.md` immediately** (not at session end) and **deletes
`active-session.md`** (clean unit boundary):

- **All questions `firstTryCorrect: true`** → unit `complete` (score n/n).
- **Any question not first-try correct** → unit `needs-review`, and the
  `concept` fields of the non-first-try questions become the required
  `flagged:` list. **Always set a meaningful `concept`** for every question so
  a needs-review flag is specific (if you omit it, the lib falls back to
  "question N", which is far less useful for the next review session).

`wrap.status` is `'complete'` or `'needs-review'`; `wrap.flagged` is the flagged
string (or null); `wrap.score` is `n/n`. Tell the user how they did.

Then **ask: "Ready for the next unit, or stop here for today?"**

- **Next unit** → loop back to **Step 2b**: call
  `loadSession(basePath, chapterPath, lock.ownerId)` again (still passing the
  SAME held `lock.ownerId`), or `selectNextUnit` on fresh progress data, and
  repeat for the next unit. The lock stays held across the whole multi-unit
  session — never re-acquire, never release between units.
- **Stop** → go to **Step 6** as a **clean** exit (a unit just completed →
  there is no active-session.md; this is a clean unit boundary).

## Step 5 — Mid-unit "stop for today" (interrupted exit)

If the user wants to stop **in the middle of a unit** (before the wrap — e.g.
mid-checkpoint), this is an **interrupted exit**. Do NOT call `completeUnit`
and do NOT discard the session. Go to **Step 6 with `{ interrupted: true }`**:
the active-session.md (with the full question set and exact position) is KEPT
so the next session resumes at the precise question.

If instead the user says **"start over"** or **"skip this unit"**:

```js
await abandonUnit(basePath, chapterPath, lock.ownerId);
```

This deletes `active-session.md`; the unit's status is left as-is and a later
`loadSession` resets the now-stale in-progress unit to `pending` (a clean
"start this unit over"). Then continue (next unit) or end.

## Review Mode (v2)

Triggered when the Hub routes with `mode: 'review'`. This is a focused spaced
repetition session, NOT a full teaching session — no new material, no unit
progression.

1. Acquire the lock (Step 1) and call `initConceptTrackerIfNeeded`.
2. Call `loadReviewSession(basePath, chapterPath)` to get due concepts.
3. If `result.ok === false` or no due concepts: tell the user there is nothing
   to review right now. End session.
4. For each due concept:
   - Load the parent unit file (via the concept's `unitSlug`).
   - Ask ONE targeted question about that concept (grounded in the unit content).
   - Score via `recordConceptScore(chapterPath, unitSlug, concept, score)`:
     correct (1.0) extends the review interval, incorrect (0.0) resets it.
5. Personality-wrapped throughout: use `getToneContext(profile, 'quizzing')` for
   question framing, `getToneContext(profile, 'correct'/'wrong')` for feedback.
6. End with session-end using `getToneContext(profile, 'sessionEnd')` for the
   farewell, then proceed to Step 6.

## Step 6 — End the session

`endSession` writes the session log, resolves the active-session.md lifecycle,
and **always releases the lock**:

```js
const end = await endSession(
  basePath, chapterPath,
  {
    date: todayDate,                       // 'YYYY-MM-DD'
    goal: goalName || null,                // null for unguided
    chapter,
    duration: '~25 minutes',               // your estimate
    unitsCovered: [{ slug, status }, ...], // every unit touched this session
    conceptsFlagged: 'free text or null',
    checkpointScores: [{ unit, score }, ...],
    nextUp: nextPendingSlug || null,
  },
  lock.ownerId,
  { interrupted: false },   // true ONLY for a mid-unit "stop for today"
);
```

- **Clean exit** (`interrupted: false`, the default) — used when you stopped
  between units or after a wrap. Any lingering `active-session.md` is deleted
  (Spec §3.7 lifecycle (c)).
- **Interrupted exit** (`interrupted: true`) — used ONLY for a mid-unit "stop
  for today". `active-session.md` is KEPT untouched for exact resume (AC-15).

**v2 reward events:** After `endSession` writes the session log, if profile
exists, call `computeSessionRewards`:

```js
if (profile) {
  const rewards = await computeSessionRewards(basePath, profile, {
    sessionDate: todayDate,
    hour: new Date().getHours(),
    chapterSlug: chapter,
    unitsCovered,
  });
  // If newUnlocks: announce in character using socialGuidelines
  if (rewards.newUnlocks.length > 0) {
    const tone = getToneContext(profile, 'milestone');
    // Use tone.coreReaction + tone.socialGuidelines to announce each unlock
  }
}
```

Use `getToneContext(profile, 'sessionEnd')` for the farewell message. Apply
`educationalTone`, `coreReaction`, `socialGuidelines`, and `rewardContext` to
the session-end summary.

`end.sessionLogPath` is the written log. Then **report to the user**: units
covered and their outcomes, overall performance, concepts flagged for review,
and what's next (the next pending/needs-review unit, or a suggestion to take a
test if everything is complete).

The lock is released by `endSession` on every path — you do not release it
yourself after a successful `endSession`.

## Invariants you must respect

- **Never** write into the Brain directly — only `lib/learn.js` mutates it
  (progress.md, active-session.md, sessions/). Learn never writes registry.md
  (Hub owns "Last session"), goals.md, unit files, or unit-index.md.
- **Never** regenerate questions on resume — use the persisted set from
  `resumeSession` exactly, so the user lands on the identical question.
- **Always** generate the question set BEFORE `startUnit` so it is persisted
  for deterministic mid-unit resume.
- **Always** acquire the lock ONCE first (Step 1); refuse if unavailable;
  thread its `ownerId` into `loadSession` AND every mutator so the whole
  session — including `loadSession`'s §5.3 self-heal — runs under that one
  held lock; ensure it is released (via `endSession`, or `releaseLock` on an
  early abort). **No state-mutating write may ever occur outside the lock.**
- **Source fidelity is absolute** — explain and quiz ONLY from the unit file;
  flag ambiguity, never resolve it with outside knowledge.
- `progress.md` is updated **immediately at each unit wrap** by `completeUnit`,
  never batched to session end.

### v2 Personality Invariants

- **Source fidelity (AC-07, Design Principle 8):** `educationalTone` ONLY during
  EXPLAIN/CHECKPOINT/EVALUATE phases. `socialGuidelines` NEVER appear in
  educational content — they are permitted ONLY in between-unit transitions,
  break nudges, session-end farewells, and milestone announcements.
- **Profile-null safety:** ALL v2 personality, technique, Pomodoro, and reward
  behavior is gated on `profile !== null`. When profile is null, the session
  runs exactly as v1 — no personality wrapping, no technique hooks, no break
  nudges, no reward events. Every `getToneContext`, `selectTechnique`,
  `recordConceptScore`, `computeSessionRewards`, and Pomodoro check MUST be
  inside an `if (profile)` guard. Pomodoro checks also require `pomodoro` in
  `profile.studyStyle.enabledTechniques`.
- **Technique opt-in:** Optional technique behavior is gated on
  `optionalTechniquesEnabled`. A default profile with only `active-recall`
  enabled uses the simple teach-first flow. Do not ask review, Feynman, or
  elaboration questions unless the student explicitly enabled those techniques
  or chose Review Mode.
