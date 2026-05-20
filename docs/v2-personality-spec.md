# Study Assistant — v2 Specification: Personality, Techniques & Rewards

**Status:** Draft — pre-hardening
**Date:** 2026-05-18
**Depends on:** Design Overview v2 (hardened, 4 rounds), Spec v1 (hardened)
**Scope:** Additive — extends v1 Spec. v1 contracts unchanged.

---

## 1. System Identity (v2 additions)

**New modules:**
- `lib/personality.js` — profile loading, tone context, milestone detection, reward mutations
- `lib/techniques.js` — concept tracker, spaced repetition, technique selection

**New Brain files:**
- `Brain/profile.md` — agent identity, user preferences, rewards state
- `Brain/{Subject}/{Course}/{Chapter}/concept-tracker.md` — per-concept spaced repetition data

**New spoke behaviors:**
- Onboarding flow (Hub, on first run)
- Profile edit (Hub)
- Review mode (Learn spoke, spaced-repetition driven)
- Personality-wrapped responses (Hub, Learn, Test)
- Technique integration (Learn, Test)

---

## 2. Glossary (v2 additions)

| Term | Definition |
|------|-----------|
| **Profile** | `profile.md` — agent identity (name, traits), user nickname, study preferences, technique settings, and reward state. One per Brain. |
| **Concept Tracker** | `concept-tracker.md` — per-chapter file tracking each concept's spaced repetition state (interval, ease, scores, next review date). |
| **Tone Context** | Object produced by `lib/personality.js` that tells SKILL.md HOW to speak. Split into `educationalTone` (safe for explanations) and `socialGuidelines` (transitions/greetings only). |
| **Core Reaction** | Pre-written response template for a specific situation (correct answer, wrong answer, milestone, etc.), selected per trait combination. |
| **Milestone** | A study behavior threshold that unlocks new agent behaviors (e.g., streak-7 unlocks "possessive" jokes). |
| **Technique** | A study science method (spaced-repetition, feynman, elaborative-interrogation, interleaving, active-recall) that runs under the hood, wrapped by personality. |
| **Review Mode** | A targeted Learn sub-flow that revisits overdue concepts from concept-tracker.md without teaching new material. |
| **Streak** | Count of consecutive calendar days with at least one qualifying session-log. Evidence-backed — only mutated by Learn spoke after writing a session-log. |

---

## 3. Data Contracts (v2 additions)

### 3.1 profile.md

```markdown
# Study Profile

## Agent
- **Name:** Nora
- **Created:** 2026-05-18

## User
- **Nickname:** babe

## Personality
- **Traits:** playful-flirty, sarcastic-funny

### Core Reactions
- **correct:** Look at you go
- **wrong:** Girl. We literally just covered this
- **milestone:** I'm actually speechless. Almost.
- **greeting:** Miss me?
- **break:** Brain timeout. Non-negotiable.
- **comeback:** I THOUGHT YOU FORGOT ABOUT ME
- **sessionEnd:** Same time tomorrow?

## Study Style
- **Break interval:** 25
- **Break duration:** 5
- **Session max:** 90
- **Techniques visible:** false

### Enabled Techniques
- spaced-repetition
- active-recall
- feynman
- interleaving
- elaborative-interrogation

### Disabled Techniques
(none)

## Rewards
- **Streak count:** 3
- **Current streak start:** 2026-05-16
- **Total sessions:** 7
- **Perfect quizzes:** 1
- **Longest streak:** 5
- **Last session date:** 2026-05-18
- **Last perfect reaction id:** 2
- **Last bombed test:** 2026-05-17T14:00 ch01 42%

### Unlocked
- first-session
- streak-3
```

**Schema rules:**
- H1 = `Study Profile` (always, exactly)
- H2 sections required: Agent, User, Personality, Study Style, Rewards
- H3 subsections: Core Reactions (under Personality), Enabled Techniques / Disabled Techniques (under Study Style), Unlocked (under Rewards)
- **Field types:**
  - Agent Name: string, 1-30 chars, no `/\:*?"<>|`
  - Created: ISO date (YYYY-MM-DD)
  - User Nickname: string, 1-30 chars, same char restrictions
  - Traits: comma-separated list from valid set: `playful-flirty`, `sarcastic-funny`, `encouraging`, `tough-love`, `dramatic-extra`, `chill-calm`. Min 1, max 3.
  - Core Reactions: key-value pairs. Keys: correct, wrong, milestone, greeting, break, comeback, sessionEnd. Values: free text strings.
  - Break interval / Break duration / Session max: positive integers (minutes)
  - Techniques visible: `true` or `false`
  - Enabled Techniques: bullet list from valid set: `spaced-repetition`, `active-recall`, `feynman`, `interleaving`, `elaborative-interrogation`. `active-recall` MUST always be present in Enabled Techniques — it is illegal in Disabled Techniques. `saveProfile` rejects any profile where `active-recall` appears in Disabled Techniques. `loadProfile` normalizes: if `active-recall` found in disabled list, move it to enabled and log a warning.
  - Disabled Techniques: bullet list. May contain any technique EXCEPT `active-recall`. Valid entries: `spaced-repetition`, `feynman`, `interleaving`, `elaborative-interrogation`.
  - Reward numbers: non-negative integers
  - Dates: ISO date or `(none)` for null
  - Unlocked: bullet list of milestone keys
- **Missing-field defaults:** agentName="Study Buddy", userNickname="friend", traits=["encouraging"], breakInterval=25, breakDuration=5, sessionMax=90, techniquesVisible=false, enabledTechniques=["active-recall"] only, optional techniques disabled, streakCount=0, totalSessions=0, perfectQuizzes=0, longestStreak=0
- **Parse-error handling:** `loadProfile` returns `{ ok: false, reason: 'parse-error', diagnostics }` if file is unparseable. Hub offers rebuild.
- **Size limit:** 5KB enforced at write time. If exceeded, truncate Unlocked list to most recent 20 entries.
- **File location:** `Brain/profile.md` (Brain root)

### 3.2 concept-tracker.md

```markdown
# Concept Tracker — ch01-introduction

## 01-what-is-marketing
- marketing-definition — last: 2026-05-18T14:00 — next: 2026-05-21T14:00 — interval: 3 — ease: 2.5 — scores: 1.0,0.8,1.0 — status: reviewing
- target-market — last: 2026-05-18T14:00 — next: 2026-05-19T14:00 — interval: 1 — ease: 2.3 — scores: 0.5 — status: learning

## 02-marketing-mix
- four-ps — last: 2026-05-17T10:00 — next: 2026-05-18T10:00 — interval: 1 — ease: 1.3 — scores: 0.0,0.5 — status: learning
- product-decisions — status: new
```

**Schema rules:**
- H1 = `Concept Tracker — {chapter-slug}`
- H2 = unit slug (one section per unit with tracked concepts)
- Bullet format: `{concept-key} — last: {ISO datetime} — next: {ISO datetime} — interval: {days} — ease: {factor} — scores: {comma-separated 0-1 values} — status: {new|learning|reviewing|mastered}`
- New concepts (not yet encountered): only `{concept-key} — status: new`
- **Field constraints:**
  - concept-key: lowercase, hyphenated, derived from unit-index key terms via slugification: `toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')`. Max 60 chars.
  - interval: integer, clamped [1, 365]
  - ease: float with 1 decimal place, clamped [1.3, 3.0]
  - scores: last 10 values, each in [0, 1] with 1 decimal, comma-separated (no spaces)
  - status: enum `new` | `learning` | `reviewing` | `mastered`
  - last/next datetimes: ISO 8601 local time without timezone, minute precision: `YYYY-MM-DDTHH:MM` (e.g., `2026-05-18T14:00`)
- **Parsing grammar (per bullet line):**
  ```
  LINE := CONCEPT_KEY " — " FIELDS
  CONCEPT_KEY := /[a-z0-9]([a-z0-9-]*[a-z0-9])?/   (1-60 chars)
  FIELDS := FIELD (" — " FIELD)*
  FIELD := KEY ": " VALUE
  KEY := "last" | "next" | "interval" | "ease" | "scores" | "status"
  ```
  Fields may appear in any order. Missing fields → defaults. Duplicate fields → last wins.
- **Duplicate resolution:** If two bullet lines under the same H2 have the same concept-key, keep the LAST one (later line wins). If two H2 sections have the same unit slug, merge their concepts (last-wins on duplicates).
- **Degraded threshold:** `skippedLines > 50%` means strictly greater than (e.g., 7 of 12 = degraded, 6 of 12 = not degraded).
- **Max concepts per chapter:** 200. On init from unit-index, if > 200 key terms, take first 200 (ordered by unit number, then term order).
- **Parse diagnostics:** Parser returns `{ totalLines, validLines, skippedLines, defaultedFields }`. Unparseable lines silently skipped but counted. Missing fields filled with defaults (interval=1, ease=2.5, scores=[], status=new).
- **Degraded tracker:** If `skippedLines > 50%` of `totalLines`, flagged as degraded. Hub surfaces warning and offers rebuild from unit-index.
- **Archival:** Concepts with status=mastered AND interval > 60 days excluded from `getReviewDue` but remain in file.
- **File location:** `Brain/{Subject}/{Course}/{Chapter}/concept-tracker.md`

---

## 4. Module Specifications

### 4.1 lib/personality.js

```js
// ── Public API ──────────────────────────────────────────────────────────

loadProfile(basePath)
// → { ok: true, profile: Profile }
//   | { ok: false, reason: 'missing' }
//   | { ok: false, reason: 'parse-error', diagnostics: string }

saveProfile(basePath, profileData)
// → Promise<{ ok: true } | { ok: false, reason: string }>
// Creates or overwrites profile.md. Lock-protected. Atomic write.
// Validates all fields against §3.1 constraints before writing.
// Rejects if name/nickname contain forbidden chars, traits not in valid set,
// or file would exceed 5KB.

getToneContext(profile, situationKey)
// situationKey: 'correct' | 'wrong' | 'greeting' | 'milestone' |
//   'break' | 'comeback' | 'sessionEnd' | 'teaching' | 'quizzing' | 'testResult'
// → ToneContext = {
//   agentName: string,
//   userNickname: string,
//   traits: string[],
//   coreReaction: string | null,
//   educationalTone: string[],    // safe for explanations/checkpoints/scoring
//   socialGuidelines: string[],   // preamble/postamble only, NEVER in educational content
//   rewardContext: string | null,
// }
//
// INVARIANT: educationalTone contains ONLY tone adjustments (word choice,
// enthusiasm level, directness). NEVER references to past sessions, other
// apps, inside jokes, or external facts. socialGuidelines MAY contain those.
// SKILL.md usage contract:
//   EXPLAIN phase:     educationalTone only
//   CHECKPOINT:        educationalTone only
//   EVALUATE:          educationalTone + coreReaction
//   GREETING/BREAK/END: all fields including socialGuidelines + rewardContext

checkMilestones(profile, event)
// event = { type: 'session-complete' | 'quiz-result' |
//           'streak-tick' | 'streak-broken' | 'late-night' | 'course-complete',
//           ...eventData }
// → { newUnlocks: string[], rewardMutation: RewardMutation } | null
// PURE function. No I/O. Returns null if no new milestones.
// rewardMutation is passed to updateRewards by the calling spoke.

updateRewards(basePath, rewardMutation, ownerId?)
// rewardMutation = {
//   type: 'streak-update' | 'session-complete' | 'milestone-unlock' | 'quiz-result',
//   payload: { ... }
// }
// → Promise<{ ok: true } | { ok: false, reason: string }>
// CRITICAL: READ-MODIFY-WRITE inside lock critical section.
// Re-reads profile.md AFTER acquiring lock. Applies mutation to FRESHLY READ state.
//
// PREREQUISITE VALIDATION (inside lock, against fresh profile):
// - milestone-unlock: validates prerequisite before persisting:
//   streak-3 requires freshProfile.streakCount >= 3
//   streak-7 requires freshProfile.streakCount >= 7
//   streak-14 requires freshProfile.streakCount >= 14
//   If prerequisite not met on fresh read: REJECT unlock, return { ok: false, reason: 'prerequisite-not-met' }
// - Already-unlocked milestone = no-op (idempotent).
// - Streak uses max(current, incoming) for longestStreak.
// - Session count guarded by lastSessionDate dedup (same date = no increment).
//
// The calling spoke MUST call checkMilestones (pure) to determine what to unlock,
// then pass the result to updateRewards. updateRewards re-validates inside the lock
// to prevent stale-caller races from persisting impossible states.
// ownerId pattern: same as all v1 mutators.
```

**Milestone definitions:**

| Key | Trigger | Detection Logic | Persisted State Used | What Unlocks |
|-----|---------|----------------|---------------------|-------------|
| `first-session` | First session-log | `totalSessions === 0` at `session-complete` | totalSessions | Agent references "our first session" |
| `streak-3` | 3 consecutive days | `streakCount` reaches 3 | streakCount | Inside jokes (socialGuidelines only) |
| `streak-7` | 7 consecutive days | `streakCount` reaches 7 | streakCount | "Possessive" jokes (socialGuidelines only) |
| `streak-14` | 14 consecutive days | `streakCount` reaches 14 | streakCount | Sincere "I'm proud of you" |
| `perfect-quiz` | 100% on quiz | `quiz-result` event with pass1Score===100 | perfectQuizzes, lastPerfectReactionId | Non-repeating dramatic reaction |
| `night-owl` | Session 00:00-05:00 | `late-night` event, hour in [0,5) | (none — session-scoped) | Late-night solidarity tone |
| `comeback` | 5+ days absence | `session-complete` + lastSessionDate > 5 days | lastSessionDate | Dramatic reunion |
| `bomb-recovery` | Score <50% on one test, then >80% on a LATER test for same chapter | TWO-STEP state machine (see below) | lastBombedTest (date+chapter+score) | "CHARACTER DEVELOPMENT" |

**bomb-recovery two-step state machine:**
1. **BOMB RECORD:** On any `quiz-result` where `pass1Score < 50`: write `lastBombedTest = { date, chapterSlug, score: pass1Score }` in profile. If an unresolved `lastBombedTest` already exists for a DIFFERENT chapter, overwrite it (only one active bomb at a time). If same chapter, overwrite (update the bomb date/score).
2. **RECOVERY UNLOCK:** On a SUBSEQUENT (different test, later date) `quiz-result` where `chapterSlug === lastBombedTest.chapter` AND the recovery score > 80%: unlock `bomb-recovery`. The recovery score = `pass2Score` if pass2 ran, otherwise `pass1Score` (user improved on the LATER test). Clear `lastBombedTest` after unlock.
3. **Same-event edge case:** A single test with pass1 < 50 AND pass2 > 80 does NOT self-unlock bomb-recovery. The bomb is recorded from this event, and recovery requires a SEPARATE later test. This ensures "CHARACTER DEVELOPMENT" reflects actual growth over time.
4. **Stale bomb:** `lastBombedTest` persists until resolved (recovery unlock) or overwritten (new bomb on different chapter). No timeout.
| `course-complete` | All chapters done | `course-complete` event | (derived from progress/test data) | Graduation monologue |

**Additional persisted reward fields (in profile.md):**
- `lastPerfectReactionId`: integer, incremented each time `perfect-quiz` fires. Used to select a different reaction template each time (mod N over a fixed pool of 10 templates). Prevents "never same text twice" without unbounded state.
- `lastBombedTest`: `{ISO datetime} {chapter-slug} {score%}` or `(none)`. Records the most recent test where score < 50%. `bomb-recovery` checks if the current test's pass2 > 80% for the SAME chapter as lastBombedTest.

**Event payload schemas:**
```js
// session-complete
{ type: 'session-complete', sessionDate: string, hour: number, chapterSlug: string, unitsCovered: number }

// quiz-result (canonical event for ALL post-test milestone detection — no separate quiz-perfect/quiz-bombed events)
// Used for: perfect-quiz (pass1Score === 100), quiz-bombed (pass1Score < 50),
//           bomb-recovery: unlocks only when a PRIOR lastBombedTest exists for same chapter
//             AND current recovery score > 80%. Current pass1<50 RECORDS the bomb, does NOT self-unlock.
{ type: 'quiz-result', chapterSlug: string, testDate: string, pass1Score: number, pass2Score: number | null }

// streak-tick
{ type: 'streak-tick', newStreakCount: number, sessionDate: string }

// late-night
{ type: 'late-night', hour: number }

// course-complete
{ type: 'course-complete', subject: string, course: string, chaptersCompleted: number }
```

`checkMilestones` matches event type against milestone detection logic using persisted state + event payload. Returns `null` if no new milestones.

### 4.2 lib/techniques.js

```js
// ── Public API ──────────────────────────────────────────────────────────

loadConceptTracker(chapterPath)
// → ConceptTracker (with diagnostics) | null (file missing)
// See §3.2 for ConceptTracker shape and parse diagnostics.

initConceptTracker(chapterPath, unitIndexData, ownerId?)
// → Promise<{ ok: true } | { ok: false, reason: string }>
// Creates concept-tracker.md from unit-index key terms.
// Called on first Learn session for a chapter (if tracker doesn't exist).
// Caps at 200 concepts. Lock-protected. ownerId pattern.

updateConceptScore(chapterPath, unitSlug, concept, score, ownerId?)
// → Promise<{ ok: true, newInterval: number, newEase: number, newStatus: string }
//         | { ok: false, reason: string }>
// score must be finite number in [0, 1]. Rejects NaN/Infinity/negative.
// Applies SM-2 algorithm (§4.3). Updates nextReview. Lock-protected.

getReviewDue(conceptTracker, now)
// → DueConcept[]
// Returns concepts where nextReview <= now AND status != 'mastered' with interval > 60.
// Sorted by most overdue first (longest past-due interval).
// DueConcept = { unitSlug, concept, daysPastDue, interval, status }
// PURE function, no I/O.

selectTechnique(profile, unitContext, conceptHistory)
// → TechniqueDecision = {
//   technique: 'spaced-repetition' | 'feynman' | 'elaborative-interrogation'
//              | 'interleaving' | null,
//   action: string,
//   reason: string,
// }
// Priority (highest first):
//   1. spaced-repetition — if concept is overdue per tracker
//   2. feynman — if concept is new or learning status
//   3. elaborative-interrogation — if correct answer just given
//   4. null — no technique applies (plain active-recall, always on)
// Returns null if the relevant technique is in disabledTechniques.
// PURE function, no I/O.

getInterleavingPlan(chapters, progressData)
// → InterleavingPlan = { order: [{ unitSlug, concept, weight }] }
// For Test spoke. Shuffles concepts across units instead of sequential.
// Total count and per-unit minimums unchanged — only ORDER changes.
// PURE function, no I/O.
```

### 4.3 SM-2 Algorithm Specification

```
INPUTS:
  previous_interval: integer (days), clamped [1, 365], default 1
  previous_ease: float, clamped [1.3, 3.0], default 2.5
  score: float in [0, 1], must be finite

VALIDATION:
  if score is NaN, Infinity, negative, or > 1: REJECT (return error)
  if previous_interval is non-finite, zero, or negative: reset to 1
  if previous_ease is non-finite: reset to 2.5

ALGORITHM:
  if score >= 0.6:  // correct
    new_interval = Math.round(previous_interval * previous_ease)
    new_interval = clamp(new_interval, 1, 365)
    if score >= 0.9:
      new_ease = previous_ease + 0.1
    else:
      new_ease = previous_ease  // unchanged
    new_ease = clamp(new_ease, 1.3, 3.0)
  else:  // incorrect
    new_interval = 1  // reset
    new_ease = previous_ease - 0.2
    new_ease = clamp(new_ease, 1.3, 3.0)

STATUS TRANSITIONS:
  new → learning        (first encounter in Learn session)
  learning → reviewing  (first correct review, score >= 0.6)
  reviewing → mastered  (interval > 21 after correct review)
  mastered → reviewing  (failed review, score < 0.6)
  any → learning        (missed review by > 2x interval)

OUTPUT:
  { newInterval, newEase, newStatus, nextReview: now + newInterval days }
```

---

## 5. Spoke Specifications (v2 modifications)

### 5.1 Hub — Onboarding (NEW flow)

**Trigger:** `loadProfile` returns `{ ok: false, reason: 'missing' }` on ANY Hub entry (not just `model.kind === 'welcome'`).

**v1 migration:** An existing v1 user who upgrades will have `registry.md` and chapters but no `profile.md`. On their first `/study` after upgrade, `buildDashboard` detects `profileError === 'missing'` regardless of `model.kind`. Hub then:
1. Shows a brief migration message: "I've got a new feature — I can be your study companion now. Quick 60-second setup, or skip and study like before?"
2. If setup: run onboarding flow (Steps 1-7 below)
3. If skip: create default profile (name="Study Buddy", nickname="friend", traits=["encouraging"]), confirm, proceed to normal dashboard with personality
4. Either way: existing Brain state (registry, progress, goals, sessions, tests) is UNTOUCHED. Profile is purely additive.

**Flow (7 steps):**

| Step | Agent Says | User Input | Validation |
|------|-----------|------------|-----------|
| 1. Name | "Hey! I'm about to become your study partner. Give me a name." | Free text | 1-30 chars, no `\/\:*?"<>\|`. Max 3 retries → default "Study Buddy". |
| 2. Nickname | "{name} — I like it. What should I call you?" | Free text | Same as name. Max 3 retries → default "friend". |
| 3. Traits | "{nickname}, what kind of energy do you want from me? Pick 2 or 3:" | Selection from §5.1.1 | 1-3 from valid set. 0 selected → default ["encouraging"]. |
| 4. Study prefs | "Quick study setup:" (break interval, break reminders, session max) | Selection from offered values | 15/25/45 min, yes/no, 60/90/120 min. Invalid → re-prompt. |
| 5. Techniques | "I'll keep study simple: teach first, then practice. Want any extra study techniques later?" | Default off, or explicit selection | Optional techniques stay off unless the user chooses them. |
| 6. Save | (internal) | — | `saveProfile(basePath, data)`. If fails: retry once → fall back to v1. |
| 7. Reintro | Agent speaks IN CHARACTER for first time using chosen traits. | — | Ends with "drop your files" invitation. |

**Failure-state handling:**
- Cancel mid-flow → no profile.md written. Next `/study` re-triggers onboarding.
- `saveProfile` failure → tell user, retry. On second failure → v1 welcome, no personality.
- Corrupt profile.md → `loadProfile` returns `{ ok: false, reason: 'parse-error' }` → offer "Reset to defaults or set up again?" Reset = overwrite defaults. Set up = delete + re-onboard.

**Skip shortcut:** User says "just let me study" at any step → save defaults, confirm, allow editing later.

#### 5.1.1 Trait Definitions

| Key | Display | educationalTone Guidelines | socialGuidelines |
|-----|---------|---------------------------|-----------------|
| `playful-flirty` | Playful & Flirty | Light compliments on correct. Teasing on wrong. Endearments using nickname. | Inside jokes when unlocked. "You're too smart for this." |
| `sarcastic-funny` | Sarcastic & Funny | Self-deprecating humor. "We literally just covered this." | Fourth wall breaks. Material complaints. App jealousy when unlocked. |
| `encouraging` | Encouraging & Warm | Specific praise (what they got right). Reframe mistakes as learning. | Celebration of milestones. "I'm proud of you." |
| `tough-love` | Tough Love Coach | Direct feedback. "We're not stopping." Competitive framing. | "Beat your last score." Push harder after absence. |
| `dramatic-extra` | Dramatic & Extra | Gasps at wrong. Standing ovation at right. | Monologues at milestones. Graduation ceremonies. |
| `chill-calm` | Chill & Calm | Low pressure. "We'll get there." No rush. | Proactive break suggestions. Zen commentary. |

**INVARIANT (Design Principle 8):** educationalTone guidelines NEVER introduce unsourced facts, references to past sessions/mistakes, other apps, or external knowledge into explanations, checkpoint questions, answer evaluation, or scoring rationale. Those belong ONLY in socialGuidelines, used in greetings, transitions, breaks, and session-end messages.

#### 5.1.2 Technique Definitions

| Key | Display | User Description | Always On? |
|-----|---------|-----------------|-----------|
| `spaced-repetition` | Smart Review | "I bring back stuff you're forgetting" | No (toggleable) |
| `active-recall` | Quiz First | "I test you before showing answers" | **Yes** (not toggleable — core to Learn) |
| `feynman` | Explain It Back | "I ask YOU to explain things to ME" | No (toggleable) |
| `interleaving` | Mix It Up | "I shuffle topics in tests" | No (toggleable) |
| `elaborative-interrogation` | The Why Game | "I ask WHY after correct answers" | No (toggleable) |

### 5.2 Hub — Dashboard Modifications

**Changes to `buildDashboard`:**
- Calls `loadProfile(basePath)` to get profile data
- If `{ ok: true }`: include `profile` in model
- If `{ ok: false, reason: 'missing' }`: trigger onboarding/migration regardless of `model.kind` (§5.1)
- If `{ ok: false, reason: 'parse-error' }`: offer rebuild
- Reads concept trackers from all chapters referenced by active goals via `loadConceptTracker`
- Computes review-due counts per chapter
- Computes streak DISPLAY state (derived from dates — NOT a write)

**DashboardModel additions:**
```js
{
  profile: Profile | null,
  profileError: null | 'missing' | 'parse-error',
  reviewsDue: { chapter: string, count: number, degraded: boolean }[],
  streakDisplay: {
    count: number,          // derived from lastSessionDate + streakCount
    active: boolean,        // studied today
    atRisk: boolean,        // yesterday was last study day, not studied today yet
  },
  newUnlocks: string[],     // milestone keys unlocked since last session
}
```

**Dashboard output constraints (unchanged from v1):** No emoji, ≤80 columns, plain text (Spec §4.1). Personality appears ONLY in:
- Greeting line: "{agentName} here. {greeting}" (uses coreReaction.greeting)
- Contextual commentary after goal countdown (one sentence max)
- Review-due nudge: "{agentName} says: 4 concepts due for review in Ch01"

**Streak display (READ-ONLY, no profile writes):**
- Active streak: "Day {n} streak" shown in dashboard
- At-risk streak: "Keep your streak alive — study today!"
- Broken streak: "Your {n}-day streak ended. Start a new one?"

**Review due surfacing:**
- If any concepts due across active-goal chapters: show count per chapter
- If tracker is degraded: show warning "Ch01 tracker needs repair — some review data corrupted"
- User can say "review" → routes to Learn review mode

### 5.3 Hub — Profile Edit (NEW)

**Trigger:** `parseIntent` recognizes "change settings" / "edit profile" / "rename {agent}" / "change personality"

**Flow:**
1. Show current profile values
2. Ask what to change (agent name, nickname, traits, study prefs, techniques)
3. Accept changes with same validation as onboarding
4. Write via `saveProfile(basePath, updatedProfile)` — lock-protected, atomic
5. Confirm changes, show updated greeting in new personality

### 5.4 Learn Spoke — Modifications

**Personality integration:**
- Every teaching explanation, checkpoint response, and session message shaped by `getToneContext`
- EXPLAIN phase: `educationalTone` only — trait-adjusted word choice/enthusiasm
- CHECKPOINT questions: `educationalTone` only — tone-matched question framing
- EVALUATE (correct/wrong): `educationalTone` + `coreReaction` template
- Between-unit transitions: all fields including `socialGuidelines` + `rewardContext`
- Session start/end: all fields

**Source fidelity invariant (Design Principle 8, AC-07):**
- Generate source-grounded content FIRST (explanation text, answer key, scoring rationale)
- Apply personality tone as a SEPARATE rendering step
- `socialGuidelines` and `rewardContext` NEVER injected into explanation/checkpoint/evaluation text
- `checkSourceFidelity` (existing v1 function) continues to validate all educational content

**Technique integration:**
1. **Session start:** If `concept-tracker.md` doesn't exist for this chapter, call `initConceptTracker(chapterPath, unitIndexData, ownerId)` to create it.
2. **Before each unit:** Only call `selectTechnique(profile, unitContext, conceptHistory)` when the profile explicitly enables optional techniques beyond `active-recall`.
   - If `spaced-repetition`: due concepts exist → use only in explicit Review Mode or after the student opted into review behavior; never ask review questions before the normal EXPLAIN phase
   - If `feynman`: after EXPLAIN phase, add FEYNMAN phase — ask user to explain the concept back. Evaluate their explanation against unit content. Score 0-1.
   - If `elaborative-interrogation`: after a correct checkpoint answer, follow up with "why?" Evaluate the "why" answer. Score 0-1.
   - If `null`: proceed with standard active-recall (checkpoints, already built into v1)
3. **After each checkpoint question:** Call `updateConceptScore(chapterPath, unitSlug, concept, score, ownerId)` to record performance in concept tracker.
4. **Pomodoro breaks:** Track session start time. After `breakInterval` minutes: personality-wrapped break nudge. After `sessionMax` minutes: strong nudge to stop. Break nudge uses `coreReaction.break`. User can say "keep going" to dismiss.

**Review mode (NEW sub-flow):**
- Triggered when Hub routes with `intent.action === 'review'`
- Load due concepts from `getReviewDue(tracker, now)` across the chapter
- For each due concept: load parent unit, ask ONE targeted question
- Score updates concept tracker (correct → longer interval, incorrect → reset to 1)
- NOT a full Learn session — no unit progression, no new teaching
- Personality-wrapped throughout (review mode is conversational)

**Reward events (exact sequence after endSession writes session-log):**
1. Persist session-complete state FIRST:
   `await updateRewards(basePath, { type: 'session-complete', payload: { sessionDate, hour, chapterSlug, unitsCovered } }, ownerId)`
   This updates: totalSessions++, lastSessionDate=sessionDate (with dedup guard)
2. Compute evidence-backed streak from freshly updated lastSessionDate
3. Persist streak update:
   `await updateRewards(basePath, { type: 'streak-update', payload: { newStreakCount, sessionDate } }, ownerId)`
4. Detect milestones (all PURE calls, no I/O):
   - `checkMilestones(profile, { type: 'session-complete', sessionDate, hour, chapterSlug, unitsCovered })`
     → Detects: first-session, comeback
   - `checkMilestones(profile, { type: 'streak-tick', newStreakCount, sessionDate })`
     → Detects: streak-3, streak-7, streak-14
   - If hour in [0, 5): `checkMilestones(profile, { type: 'late-night', hour })`
     → Detects: night-owl
5. Persist each validated milestone unlock:
   For each unlock: `await updateRewards(basePath, { type: 'milestone-unlock', payload: { unlock: key } }, ownerId)`
   updateRewards re-validates prerequisites inside the lock.
6. If `newUnlocks`: announce in character using `socialGuidelines` at session end

**ORDERING INVARIANT:** State mutations (steps 1-3) MUST complete before milestone detection (step 4), because checkMilestones reads profile state that the mutations update. All writes happen under the Learn spoke's held ownerId lock.

**NOTE:** `streak-tick` is a checkMilestones EVENT type (input). `streak-update` / `session-complete` are updateRewards MUTATION types (output). Events describe what happened; mutations describe what to persist.

### 5.5 Test Spoke — Modifications

**Personality integration:**
- Test intro: personality-wrapped invitation ("Let's see what you've got")
- Score delivery: trait-matched reaction
  - High + playful-flirty: celebratory, impressed
  - Low + tough-love: direct, "we have work to do"
  - Low + encouraging: reframe, highlight what went well
  - Perfect: detected via `quiz-result` event (pass1Score === 100)
- Per-question feedback: `educationalTone` only (source fidelity)

**Interleaving:**
- If `interleaving` is in `enabledTechniques`: call `getInterleavingPlan(chapters, progressData)`
- Shuffles question ORDER across units (not sequential by unit)
- Total question count and per-unit minimums UNCHANGED from v1 (§4.4)
- Only the ORDER changes

**Post-test concept tracking:**
- After scoring, bulk-update concept tracker with test results
- Failed questions → concept gets shorter interval (score < 0.6 → reset)
- Passed questions → concept gets longer interval (score >= 0.6 → multiply)
- Uses `updateConceptScore` for each concept, passing Test spoke's ownerId

**Reward events (exact sequence after test results are written to tests/test-*.md):**
1. Persist quiz-result state FIRST:
   `await updateRewards(basePath, { type: 'quiz-result', payload: { chapterSlug, testDate, pass1Score, pass2Score } }, ownerId)`
   This updates: perfectQuizzes++ if pass1===100, lastPerfectReactionId++ if perfect,
   lastBombedTest if pass1<50 (records/overwrites bomb)
2. Detect milestones (PURE call, reads from freshly persisted profile):
   `const milestoneResult = checkMilestones(freshProfile, { type: 'quiz-result', chapterSlug, testDate, pass1Score, pass2Score })`
   Detects:
   - perfect-quiz: pass1===100
   - bomb-recovery: ONLY if prior lastBombedTest exists for same chapter AND current recovery score > 80% (two-step state machine, §4.1). Same-event pass1<50 + pass2>80 does NOT self-unlock.
3. Persist each validated milestone unlock:
   For each unlock: `await updateRewards(basePath, { type: 'milestone-unlock', payload: { unlock: key } }, ownerId)`
4. If `newUnlocks`: announce in character at test end

**ORDERING INVARIANT:** quiz-result state mutation (step 1) MUST complete before milestone detection (step 2), because checkMilestones needs freshly persisted lastBombedTest/perfectQuizzes. All writes under Test spoke's held ownerId lock.

### 5.6 Ingest Spoke — UNCHANGED

No personality or technique integration. Ingest performs mechanical file processing. Personality is inappropriate during conversion.

Only v2 touch: after Ingest routes back to Hub, Hub's personality-aware dashboard greets the user.

---

## 6. Interaction Contracts (v2 additions)

### 6.1 Spoke Independence — profile.md access

Profile is read by Hub at dashboard build time. Spokes receive the profile in their routing context from Hub — they do NOT re-read profile.md independently during a session. This means:
- Profile edits during a spoke session don't take effect until next Hub dashboard
- This is acceptable — editing personality mid-unit would be jarring
- Spokes receive profile as part of their entry context (same pattern as subject/course/chapter)

### 6.2 Lock Discipline — v2 write paths

| Write Operation | Module | Lock Holder |
|----------------|--------|-------------|
| `saveProfile` (onboarding/edit) | personality.js | Self-acquires (Hub is not in a multi-step lock session for this) |
| `updateRewards` (streak/milestone) | personality.js | Passed ownerId from Learn/Test spoke session lock |
| `initConceptTracker` | techniques.js | Passed ownerId from Learn spoke session lock |
| `updateConceptScore` | techniques.js | Passed ownerId from Learn/Test spoke session lock |

Hub NEVER calls `updateRewards` during dashboard build. Dashboard reads are purely read-only for rewards (§7.3 invariant, AC-49).

### 6.3 Error Handling (v2 additions)

| Error | Module/Spoke | Response |
|-------|-------------|----------|
| profile.md missing | Hub | Trigger onboarding (§5.1) |
| profile.md corrupt | Hub | Offer rebuild: "Reset to defaults or set up again?" |
| concept-tracker.md missing | Learn | Create via `initConceptTracker` on first session |
| concept-tracker.md corrupt (> 50% lines bad) | Hub | Surface warning, offer rebuild from unit-index |
| concept-tracker.md partially corrupt | Learn/Test | Skip bad lines, use defaults, surface diagnostic count |
| `saveProfile` fails | Hub (onboarding) | Retry once → fall back to v1 welcome |
| `updateRewards` fails | Learn/Test | Log error, continue session — reward loss is acceptable, study data is not |
| `updateConceptScore` fails | Learn/Test | Log error, continue — concept tracker degradation is recoverable |
| SM-2 receives NaN/Infinity score | techniques.js | Reject with error, do not update tracker |
| Profile size exceeds 5KB | personality.js | Truncate Unlocked to 20 entries, then write |

---

## 7. Acceptance Criteria (v2: AC-32 through AC-53)

| AC | Criterion | Setup/Input | Expected Output | Test Type |
|----|-----------|-------------|-----------------|-----------|
| **AC-32** | Onboarding creates valid profile.md | Name="Nora", nickname="babe", traits=[playful-flirty, sarcastic-funny], defaults | profile.md on disk, `loadProfile` returns `{ ok:true }` with all fields matching input. File < 5KB. | Unit |
| **AC-33** | Onboarding skip creates defaults | User says "just let me study" | profile.md with name="Study Buddy", nickname="friend", traits=["encouraging"]. `loadProfile` success. | Unit |
| **AC-34** | Profile corruption graceful degradation | Write garbage to profile.md | `loadProfile` returns `{ ok:false, reason:'parse-error' }`. `buildDashboard` does not throw. Hub offers rebuild. | Unit |
| **AC-35** | `getToneContext` returns trait-specific fields | Profile with [playful-flirty], situation='correct' | ToneContext: agentName set, coreReaction non-null, educationalTone contains trait-specific entry, socialGuidelines separate from educationalTone. | Unit |
| **AC-36** | Concept tracker init from unit-index | unit-index with 3 units, 4 key terms each = 12 | concept-tracker.md with 12 concepts, all status='new'. Parse diagnostics: 12 valid, 0 skipped. | Unit |
| **AC-37** | SM-2 interval calculation (7 boundary cases) | (a) interval=1, ease=2.5, score=1.0 (b) score=0.0 (c) ease=1.3, score=0.3 (d) interval=200, ease=2.5, score=0.9 (e) empty scores (f) NaN interval (g) NaN score | (a) interval=3, ease=2.6 (b) interval=1, ease=2.3 (c) ease=1.3 (d) interval=365 (e) interval=1, ease=2.5 (f) reset to 1 (g) rejected with error | Unit |
| **AC-38** | `getReviewDue` returns overdue only | 3 concepts: 1 due yesterday, 1 due tomorrow, 1 mastered 90 days | Returns 1 concept (yesterday). Mastered 90-day excluded. | Unit |
| **AC-39** | `selectTechnique` priority order | All techniques enabled, concept overdue | Returns 'spaced-repetition' (highest priority) | Unit |
| **AC-40** | Streak calculation | (a) lastSessionDate=yesterday, session-log today → increment (b) lastSessionDate=3 days ago → broken | (a) streakCount+1 (b) streakCount=0 on next qualifying write | Unit |
| **AC-41** | Milestone detection | streakCount=6, streak-tick event → count=7 | newUnlocks=['streak-7'] | Unit |
| **AC-42** | Review mode routing | Hub with due concepts | `parseIntent("review")` → action='review' | Unit |
| **AC-43** | Interleaving plan | 2 units, 5 concepts each | Plan order differs from naive unit-sequential | Unit |
| **AC-44** | Profile edit | Change traits from [playful-flirty] to [tough-love] | profile.md updated. Next `loadProfile` returns new traits. | Unit |
| **AC-45** | Personality-aware dashboard | Profile exists | `renderDashboard` includes agent name in greeting. ≤80 cols. No emoji. | Unit |
| **AC-46** | v1 backward compatibility | No profile.md, run full v1 e2e | All 31 v1 ACs pass unchanged. 0 failures. | Integration |
| **AC-47** | Concept tracker 200-cap | unit-index with 250 key terms | `initConceptTracker` creates exactly 200 concepts | Unit |
| **AC-48** | Disabled technique skipped | feynman in disabledTechniques | `selectTechnique` never returns 'feynman' | Unit |
| **AC-49** | Dashboard-only visit: no reward mutation | streakCount=5, lastSession=yesterday, no session-log today | After `buildDashboard`: profile.md rewards UNCHANGED | Unit |
| **AC-50** | Source fidelity with unlocked rewards | streak-3 unlocked, Learn EXPLAIN phase | `checkSourceFidelity` passes. socialGuidelines absent from explanation text. | Unit |
| **AC-51** | Concurrent reward safety | Two sessions: A unlocks streak-3, B unlocks perfect-quiz | Both in profile.md unlocked[] after both writes complete | Integration |
| **AC-52** | Source fidelity with personality traits | playful-flirty traits, Learn explanation | Explanation uses ONLY source-material terminology. `checkSourceFidelity` ok:true. | Unit |
| **AC-53** | Degraded concept tracker surfaced | Tracker with 7/12 lines corrupt (>50%) | `loadConceptTracker` diagnostics: skippedLines=7, flagged degraded. Hub surfaces warning. | Unit |
| **AC-62** | Non-degraded tracker boundary | Tracker with 6/12 lines corrupt (exactly 50%, NOT >50%) | `loadConceptTracker` diagnostics: skippedLines=6, NOT flagged degraded. Hub does NOT surface warning. | Unit |
| **AC-63** | v1 migration: existing Brain, no profile | registry.md + chapters exist, no profile.md | Hub detects missing profile, offers migration onboarding. Existing Brain state untouched. | Integration |
| **AC-64** | Reward prerequisite rejection | Caller tries to unlock streak-7 but fresh profile has streakCount=4 | `updateRewards` returns `{ ok: false, reason: 'prerequisite-not-met' }`. Profile unchanged. | Unit |
| **AC-65** | bomb-recovery positive: same-chapter recovery | Test 1: ch01 pass1=42%. Test 2 (later): ch01 pass1=85% | Test 1 records lastBombedTest. Test 2 unlocks bomb-recovery. lastBombedTest cleared. | Unit |
| **AC-66** | bomb-recovery: same-event does NOT self-unlock | Single test: ch01 pass1=40%, pass2=85% | lastBombedTest recorded. bomb-recovery NOT unlocked (requires separate later test). | Unit |
| **AC-67** | bomb-recovery: bomb overwrite on different chapter | lastBombedTest=ch01. New bomb on ch02 pass1=30% | lastBombedTest overwritten to ch02. Ch01 bomb lost. | Unit |
| **AC-54** | Invalid profile rejected by saveProfile | Name with `*` char, active-recall in disabled list | `saveProfile` returns `{ ok: false }` — file NOT written. | Unit |
| **AC-55** | Profile 5KB truncation | Profile with 50 unlocked milestones (exceeds 5KB) | `saveProfile` truncates Unlocked to 20 entries, writes successfully. File ≤ 5KB. | Unit |
| **AC-56** | SM-2 status transitions: overdue reset | Concept status=reviewing, missed review by > 2x interval | After `updateConceptScore`: status transitions to `learning`, interval=1 | Unit |
| **AC-57** | Interleaving preserves per-unit minimums | 4 units, interleaving enabled | `getInterleavingPlan` output: every unit has ≥ 2 entries. Total count equals non-interleaved plan total. | Unit |
| **AC-58** | updateRewards re-read inside lock | Profile with streakCount=5, concurrent updateRewards with streak-tick to 6 | After write: streakCount=6 (not stale value). Verify by reading profile AFTER lock release. | Unit |
| **AC-59** | active-recall normalization on load | profile.md with active-recall in Disabled Techniques | `loadProfile` returns active-recall in enabledTechniques, NOT in disabledTechniques | Unit |
| **AC-60** | perfect-quiz non-repeating reaction | perfectQuizzes=3, lastPerfectReactionId=2 | `checkMilestones` returns reactionId=3 (different from 2). After 10 quizzes, cycles back. | Unit |
| **AC-61** | bomb-recovery requires same chapter | lastBombedTest for ch01, current quiz-result for ch02 pass2>80% | `checkMilestones` does NOT unlock bomb-recovery (different chapter) | Unit |

---

## 8. Non-Functional Requirements (v2 additions)

| Requirement | Target | Rationale |
|-------------|--------|-----------|
| Onboarding time | < 90 seconds | Design Principle #7 |
| Profile edit time | < 30 seconds | Quick preference change |
| `loadProfile` time | < 100ms | Called every `/study` invocation |
| `loadConceptTracker` time | < 200ms per chapter | Hub reads multiple trackers |
| SM-2 computation time | < 1ms per concept | Pure arithmetic |
| Concept tracker write | < 500ms | Single file, atomic write |
| Profile write | < 500ms | Single file, atomic write |
| Profile.md max size | 5KB | Prevent unbounded growth |
| Concept tracker max concepts | 200 per chapter | Prevent tracker bloat |
| v1 test suite regression | 0 failures | No breaking changes |
