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
} from '../../lib/learn.js';
```

Every mutating call (`startUnit`, `updatePhase`, `recordQuestionStatus`,
`completeUnit`, `abandonUnit`, `discardActiveSession`, `endSession`) takes a
trailing optional `ownerId`. **Acquire the Brain lock once at session start and
thread that `ownerId` through every mutating call**, then let `endSession`
release it. (If you call a mutator WITHOUT an `ownerId`, it acquires + releases
its own lock for that single write — correct but not what you want for a
multi-step session.)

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

Generate the checkpoint question set NOW (see Step 4 for the rules) — you need
it before entering the unit so it can be persisted for deterministic resume.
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

Then record the transition (still phase=explain after creation; move to
checkpoint when you start asking):

```js
await updatePhase(basePath, chapterPath, { phase: 'checkpoint',
  checkpointIndex: `1 of ${questions.length}` }, lock.ownerId);
```

### Phase 2 — CHECKPOINT (interactive)

- **2-4 questions**, **at least 2 different formats** in the set (e.g. one MC +
  one TF + one SA).
- Every question must be answerable **from the unit content alone**.
- Ask **one question at a time**; wait for the user's answer before the next.

These are the same `questions` you passed to `startUnit` — ask them in order.

### Phase 3 — EVALUATE (per question)

For each question, judge the user's answer against `question.answer`:

- **Correct** → brief confirmation, move on. Record it:

  ```js
  await recordQuestionStatus(basePath, chapterPath, idx, 'correct',
    { checkpointIndex: `${idx+2} of ${questions.length}`, attempts: 0 },
    lock.ownerId);
  ```

- **Incorrect, first attempt** → give a **specific hint** (grounded in the
  unit), allow **one retry**. Record the attempt:

  ```js
  await recordQuestionStatus(basePath, chapterPath, idx, 'incorrect',
    { attempts: 1, phase: 'evaluate' }, lock.ownerId);
  ```

- **Incorrect, second attempt** → give the **full explanation with the source
  reference**, then move on. Record it `incorrect` and advance the checkpoint
  index.
- **Correct on the retry** → record `correct` (it still counts as a retry for
  the wrap outcome — see Step 5).

Track, per question: attempted, correct on first try, correct on retry,
incorrect. You will pass this to `completeUnit`.

`recordQuestionStatus` / `updatePhase` rewrite `active-session.md` atomically
on **every** transition, so an interruption at any point resumes precisely
here.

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
