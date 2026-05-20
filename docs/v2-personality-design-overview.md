# Study Assistant — v2 Design Overview: Personality, Techniques & Rewards

**Status:** Draft — pre-hardening
**Date:** 2026-05-18
**Depends on:** Design Overview v1 (hardened), Spec v1 (hardened)
**Scope:** Additive layer on v1 — no breaking changes to existing spoke contracts

---

## 1. Purpose

v1 delivers a functional study assistant: ingest, learn, test, track. It works.
It also has the personality of a filing cabinet.

v2 adds three interlocking systems that make the assistant feel like a person:

1. **Personality Engine** — The user creates their study companion during onboarding: names it, picks personality traits, chooses a nickname for themselves. From that moment, every spoken line in every spoke carries that identity.
2. **Technique Engine** — Proven study techniques (spaced repetition, Feynman, interleaving, elaborative interrogation) run under the hood. The personality wraps them — the user never hears "spaced repetition," they hear their companion bringing back a concept they're forgetting.
3. **Rewards System** — Unlockable agent behaviors tied to study milestones. Not XP bars or gamification chrome — new personality reactions that emerge as the relationship deepens.

**Core thesis:** The personality IS the product. Techniques are the engine. Rewards are the retention loop. All three are invisible infrastructure that the user experiences as "my study buddy knows me."

---

## 2. Design Principles (v2 additions)

Inherits all v1 principles. Adds:

4. **Personality Is Not a Feature, It's the Voice** — Personality doesn't wrap around the existing system like a skin. It IS how the system speaks. Every message from every spoke goes through the personality layer. There is no "plain mode."
5. **Techniques Are Silent by Default** — The user opted in to techniques during onboarding. They don't need to be told "this is spaced repetition." The companion just does it. If they ask why something is happening, the companion explains in character.
6. **Rewards Are Behavioral, Not Visual** — No progress bars, no XP counters, no badges. The reward is the companion doing something new — a new kind of joke, a reference to shared history, a reaction they haven't seen before. The unlock IS the relationship deepening.
7. **Onboarding Is the First Impression** — The onboarding flow is the user's first interaction with the system. It must be warm, fast, and establish the companion's identity immediately. Setup-to-first-personality-moment: under 90 seconds.
8. **Source Fidelity Is Inviolable (v1 AC-07 preserved)** — Personality may alter TONE only — never facts, citations, answer keys, scoring thresholds, or concept explanations. Learn spoke MUST generate source-grounded content FIRST (explanation, checkpoint answers, scoring rationale), THEN apply personality tone as a separate rendering step. Personality guidelines, reward-unlocked behaviors (inside jokes, past-mistake references), and trait-driven commentary MUST NOT introduce unsourced factual claims into educational content. Scoring is always computed by `lib/learn.js` / `lib/test.js` deterministically — personality never alters pass/fail outcomes. This principle supersedes all personality guidelines when they conflict.

---

## 3. Architecture

### 3.1 v2 Layer on v1

```
                    /study (Hub)
                   /    |    \
                  /     |     \
           Ingest    Learn    Test
           Spoke     Spoke    Spoke
              \       |       /
               \      |      /
            ┌───Brain (File System)───┐
            │                         │
            │   lib/personality.js    │ ← NEW: loads profile, generates tone
            │   lib/techniques.js     │ ← NEW: scheduling, intervals, selection
            │   Brain/profile.md      │ ← NEW: agent identity + preferences
            │   Brain/concept-tracker.md │ ← NEW: per-concept spaced rep data
            │                         │
            └─────────────────────────┘
```

**Key constraint:** v2 modules are ADDITIVE. No existing spoke contract changes. Spokes that don't import personality/techniques continue to work exactly as before. The personality and technique modules are opt-in dependencies — Hub, Learn, and Test spokes call them if profile.md exists, falling back to v1 behavior if it doesn't. **Ingest spoke is excluded from personality integration** — it performs mechanical file processing where personality-wrapped messages would be inappropriate (the user is waiting for conversion, not having a conversation). Personality applies to Hub greetings, Learn teaching/checkpoint interactions, and Test score delivery only.

### 3.2 Module Responsibilities

| Module | Owns | Does NOT Own |
|--------|------|-------------|
| `lib/personality.js` | Loading profile.md, selecting core reaction templates, generating tone-context objects, reward milestone detection, reward state updates | Generating actual conversational text (that's Claude/SKILL.md's job) |
| `lib/techniques.js` | Spaced repetition interval calculation, technique selection per-unit, concept tracker reads/writes, Feynman/elaborative-interrogation trigger decisions | Question generation (Learn/Test spoke), teaching content, scoring |

**Separation principle:** These modules produce DECISIONS and DATA. They never produce conversational text. The SKILL.md files (which Claude follows) take the decisions/data and produce the actual words, using the personality tone-context to shape how they speak.

### 3.3 Personality Module Contract

```js
// lib/personality.js — Public API

loadProfile(basePath)
// → { ok: true, profile: Profile }
//   | { ok: false, reason: 'missing' }       // no profile.md exists (pre-onboarding)
//   | { ok: false, reason: 'parse-error', diagnostics: string }  // corrupt profile.md
// Reads Brain/profile.md. Discriminated result allows Hub to distinguish
// first-time onboarding (missing) from corrupt-profile recovery (parse-error).
// Profile = {
//   agentName: string,
//   userNickname: string,
//   traits: string[],           // e.g. ['playful-flirty', 'sarcastic-funny']
//   coreReactions: {            // templated per-trait-combo
//     correct: string,
//     wrong: string,
//     milestone: string,
//     greeting: string,
//     break: string,
//     comeback: string,         // returning after absence
//     sessionEnd: string,
//   },
//   studyStyle: {
//     breakInterval: number,    // minutes
//     breakDuration: number,    // minutes
//     sessionMax: number,       // minutes
//     techniquesVisible: boolean,
//     enabledTechniques: string[],
//     disabledTechniques: string[],
//   },
//   rewards: {
//     streakCount: number,
//     currentStreakStart: string | null,  // ISO date
//     totalSessions: number,
//     perfectQuizzes: number,
//     longestStreak: number,
//     unlocked: string[],       // milestone keys
//     lastSessionDate: string | null,     // ISO date
//   },
//   created: string,            // ISO date
// }

getToneContext(profile, situationKey)
// → ToneContext
// Given a profile and a situation ('correct', 'wrong', 'greeting', 'milestone',
// 'break', 'comeback', 'sessionEnd', 'teaching', 'quizzing', 'testResult'),
// returns a tone-context object that SKILL.md uses to shape its response.
//
// CRITICAL: ToneContext separates educational-safe fields from social fields
// to enforce Design Principle 8 (source fidelity inviolable).
//
// ToneContext = {
//   agentName: string,
//   userNickname: string,
//   traits: string[],
//   coreReaction: string | null,   // templated line for this situation, or null
//
//   // EDUCATIONAL-SAFE fields — may be used DURING explanations, checkpoint
//   // questions, answer evaluation, and scoring rationale. These contain
//   // ONLY tone adjustments (word choice, enthusiasm level, directness)
//   // and NEVER reference external facts, past sessions, or other apps.
//   educationalTone: string[],     // e.g. ["use encouraging tone", "be direct"]
//
//   // SOCIAL fields — may be used ONLY in preamble/postamble around
//   // educational content: greetings, transitions between units, break
//   // messages, session-end messages, milestone celebrations. These MAY
//   // reference shared history, past mistakes, other apps, inside jokes.
//   // NEVER injected into source-grounded explanations or scoring.
//   socialGuidelines: string[],    // e.g. ["reference past mistakes as inside jokes"]
//   rewardContext: string | null,  // e.g. "streak is 7 days — possessive mode unlocked"
// }
//
// SKILL.md usage contract:
//   - During EXPLAIN phase: use only agentName, userNickname, educationalTone
//   - During CHECKPOINT questions: use only educationalTone
//   - During answer EVALUATION: use only educationalTone + coreReaction
//   - During GREETING/TRANSITION/BREAK/SESSION-END: use all fields including
//     socialGuidelines and rewardContext

checkMilestones(profile, event)
// → { newUnlocks: string[], updatedRewards: RewardsData } | null
// event = { type: 'session-complete' | 'quiz-result' |
//           'streak-tick' | 'streak-broken' | 'late-night' | 'course-complete',
//           ...eventData }
// Returns null if no new milestones. Otherwise returns the milestone keys
// that just unlocked and the updated rewards data to persist.

updateRewards(basePath, rewardMutation, ownerId?)
// → Promise<{ ok: true } | { ok: false, reason: string }>
// Applies a COMMUTATIVE reward mutation to profile.md. Lock-protected.
// CRITICAL: This function performs a READ-MODIFY-WRITE inside the lock
// critical section — it re-reads profile.md AFTER acquiring the lock
// (or under the caller's held lock), applies the mutation to the LATEST
// state, and writes. It does NOT use the caller's cached profile copy.
// This prevents lost updates when two sessions both compute from stale
// reward state.
//
// rewardMutation = {
//   type: 'streak-update' | 'session-complete' | 'milestone-unlock' | 'quiz-result',
//   payload: { ... }  // type-specific: { newStreak, ... } or { unlock: 'streak-7' }
// }
//
// Mutations are IDEMPOTENT: unlocking an already-unlocked milestone is a no-op.
// Streak updates use max(current, incoming) for longestStreak. Session count
// increments are additive but guarded by lastSessionDate dedup (same date = no-op).
//
// Same ownerId pattern: if called from Learn/Test spoke during a session,
// pass the session's ownerId. Learn spoke calls updateRewards after writing
// a session-log (the session-log IS the evidence that triggers reward mutation).
// Hub NEVER calls updateRewards during dashboard build — dashboard reads are
// purely read-only for rewards (§7.3 invariant, AC-49). Hub may call
// updateRewards only during explicit user-initiated profile edits (§5.6).
// The write path: acquireLock → RE-READ profile → apply mutation →
// write → releaseLock in finally.

saveProfile(basePath, profileData)
// → Promise<{ ok: true } | { ok: false, reason: string }>
// Creates or overwrites profile.md. Used by onboarding. Lock-protected.
```

### 3.4 Technique Module Contract

```js
// lib/techniques.js — Public API

loadConceptTracker(chapterPath)
// → ConceptTracker | null
// Reads {chapterPath}/concept-tracker.md. Null if file doesn't exist.
// ConceptTracker = {
//   concepts: [{
//     unitSlug: string,
//     concept: string,         // key term or flagged concept
//     lastSeen: string,        // ISO datetime
//     nextReview: string,      // ISO datetime (calculated)
//     interval: number,        // current interval in days (clamped 1-365)
//     ease: number,            // ease factor (clamped 1.3-3.0)
//     scores: number[],        // last N scores (0-1 scale, max 10 retained)
//     status: 'new' | 'learning' | 'reviewing' | 'mastered',
//   }],
//   lastUpdated: string,
//   diagnostics: {             // parse health report
//     totalLines: number,      // total concept lines found
//     validLines: number,      // successfully parsed
//     skippedLines: number,    // unparseable (silently skipped)
//     defaultedFields: number, // fields filled with defaults
//   },
// }
//
// CORRUPTION HANDLING: Unparseable lines are skipped, missing fields
// filled with defaults. But the diagnostics object tracks degradation.
// Hub uses diagnostics to surface warnings: "3 of 12 concepts in Ch01
// couldn't be parsed. Review data may be incomplete. Rebuild tracker?"
// A tracker where skippedLines > 50% of totalLines is flagged as
// 'degraded' — Hub offers rebuild from unit-index + progress.md.

getReviewDue(conceptTracker, now)
// → DueConcept[]
// Returns concepts where nextReview <= now, sorted by most overdue first.
// DueConcept = { unitSlug, concept, daysPastDue, interval, status }

selectTechnique(profile, unitContext, conceptHistory)
// → TechniqueDecision
// Given enabled techniques, the current unit's content type, and the
// concept's history, decides which technique to apply.
// TechniqueDecision = {
//   technique: 'active-recall' | 'feynman' | 'elaborative-interrogation' | 'spaced-repetition' | 'interleaving' | null,
//   action: string,           // e.g. "ask user to explain back", "ask WHY"
//   reason: string,           // internal (for logging, not shown to user by default)
// }

updateConceptScore(chapterPath, unitSlug, concept, score, ownerId?)
// → Promise<{ ok: true, newInterval: number } | { ok: false, reason: string }>
// Records a score for a concept, recalculates interval using SM-2 variant,
// updates nextReview. Lock-protected. Accepts optional ownerId (same pattern
// as Learn spoke mutators): if given, writes under the caller's held lock
// without releasing; if omitted, self-acquires and releases. In a Learn
// session, the Learn spoke passes its ownerId so concept tracker writes
// happen under the session lock — no extra lock acquisition needed.

initConceptTracker(chapterPath, unitIndexData, ownerId?)
// → Promise<{ ok: true } | { ok: false, reason: string }>
// Creates concept-tracker.md from unit-index.md key terms. Called once
// after first Learn session for a chapter. Lock-protected. Same ownerId
// pattern as updateConceptScore. In Test spoke, the Test spoke acquires
// its own lock and passes ownerId for bulk concept updates.

getInterleavingPlan(chapters, progressData)
// → InterleavingPlan
// For Test spoke: returns a question distribution that mixes concepts
// across units/chapters instead of blocking by unit. Used when
// 'interleaving' is in enabledTechniques.
// InterleavingPlan = { order: [{ unitSlug, concept, weight }] }
```

### 3.5 Spaced Repetition Algorithm

Uses a simplified SM-2 variant (same family as Anki):

```
Initial interval: 1 day
Initial ease_factor: 2.5

After correct review (score >= 0.6):
  new_interval = Math.round(previous_interval * ease_factor)
  new_interval = clamp(new_interval, 1, 365)  // min 1 day, max 1 year
  ease_factor adjusted:
    score >= 0.9: ease += 0.1
    score >= 0.6 && < 0.9: ease unchanged
  ease_factor = clamp(ease_factor, 1.3, 3.0)  // floor 1.3, ceiling 3.0

After incorrect review (score < 0.6):
  new_interval = 1 day (reset)
  ease_factor -= 0.2
  ease_factor = clamp(ease_factor, 1.3, 3.0)

Input validation:
  score must be a finite number in [0, 1]. NaN/Infinity/negative → reject, return error.
  interval must be a finite positive integer. Non-finite/zero/negative → reset to 1.
  ease must be a finite number. Non-finite → reset to 2.5.
  Empty scores array → treat as first encounter (interval=1, ease=2.5).

Rounding: Math.round on all interval calculations. Result clamped to [1, 365].

Status transitions:
  new → learning (first encounter in a Learn session)
  learning → reviewing (first correct review, score >= 0.6)
  reviewing → mastered (interval > 21 days after a correct review)
  mastered → reviewing (failed review, score < 0.6)
  any → learning (missed review by > 2x interval — overdue reset)
```

Concept tracker stores the raw data. The algorithm is stateless — given current interval + score, it produces the next interval. No hidden state. All arithmetic is guarded against non-finite values.

---

## 4. Brain Directory Structure (v2 additions)

```
Brain/
├── profile.md                              ← NEW: agent identity + preferences + rewards
├── registry.md
├── brain.lock
├── {Subject}/
│   ├── {Course-Professor}/
│   │   ├── {Chapter}/
│   │   │   ├── concept-tracker.md          ← NEW: per-concept spaced rep data
│   │   │   ├── progress.md
│   │   │   ├── unit-index.md
│   │   │   ├── source/
│   │   │   ├── units/
│   │   │   ├── active-session.md
│   │   │   ├── sessions/
│   │   │   └── tests/
│   │   └── goals.md
│   └── ...
└── ...
```

**profile.md** lives at Brain root (not per-course). One identity per Brain.

**concept-tracker.md** lives per-chapter (alongside progress.md). Each chapter tracks its own concepts independently. Cross-chapter review is handled by Hub reading multiple trackers.

### 4.1 profile.md Markdown Schema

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

### Unlocked
- first-session
- streak-3
```

**Schema rules:**
- H1 = `Study Profile` (always)
- H2 sections: Agent, User, Personality, Study Style, Rewards (all required)
- H3 subsections: Core Reactions, Enabled Techniques, Disabled Techniques, Unlocked
- **Schema version:** Implied by section presence. If a required section is missing, parser fills defaults (see below).
- **Missing-field defaults:** agentName="Study Buddy", userNickname="friend", traits=["encouraging"], breakInterval=25, breakDuration=5, sessionMax=90, techniquesVisible=false, enabledTechniques=["active-recall"] only, optional techniques disabled, streakCount=0, totalSessions=0
- **Parse-error handling:** If profile.md exists but is unparseable (malformed Markdown), `loadProfile` returns `{ ok: false, reason: 'parse-error', diagnostics: '...' }`. Hub detects this and offers: "Your profile seems corrupted. Want me to reset it to defaults?" On confirm, overwrite with defaults. On decline, proceed with v1 behavior (no personality).
- **Size limit:** 5KB enforced at write time. If exceeded, truncate unlocked list to most recent 20 entries.

### 4.2 concept-tracker.md Markdown Schema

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
- H2 = unit slug (one per unit that has tracked concepts)
- Bullet items: `{concept-key} — last: {ISO datetime} — next: {ISO datetime} — interval: {days} — ease: {factor} — scores: {comma-separated 0-1 values} — status: {new|learning|reviewing|mastered}`
- New concepts (from unit-index key terms, not yet encountered) have only `status: new`
- **Max concepts per chapter:** 200. On init, if unit-index has > 200 key terms, take the first 200 (ordered by unit number, then term order within unit).
- **Corruption handling:** Unparseable lines are silently skipped. Missing fields filled with defaults (interval=1, ease=2.5, scores=[], status=new). Parser never crashes.
- **Archival:** Concepts with status=mastered AND interval > 60 days are excluded from `getReviewDue` results but remain in the file.

---

## 5. Component Designs (v2)

### 5.1 Onboarding Flow (NEW)

**Trigger:** `model.kind === 'welcome'` AND `profile.md` does not exist.

**Replaces:** The v1 cold welcome message. If profile.md already exists but registry.md doesn't, skip onboarding and show the profile-aware welcome.

**Flow:**

```
Step 1 — First Contact
  Agent speaks with universal warmth (no trait applied yet):
  "Hey! I'm about to become your study partner. First thing —
   give me a name. What should I go by?"
  → User types a name (free text, 1-30 chars, no path separators)

Step 2 — Claim the Name
  Agent adopts the name immediately:
  "[Name] — I like it. Now what should I call you?
   Your real name, a nickname, whatever you want to hear
   when you nail a question."
  → User types their nickname (free text, 1-30 chars)

Step 3 — Personality Selection
  "[Nickname], here's the real question — what kind of
   energy do you want from me? Pick 2 or 3:"
  Present trait menu (§5.1.1). User selects 2-3 traits.
  Minimum: 1 trait. Maximum: 3 traits.

Step 4 — Study Preferences
  "Almost done. Quick study setup:"
  - Focus blocks: 15 / 25 / 45 minutes (default: 25)
  - Break reminders: yes / no (default: yes)
  - Max session before nudge: 60 / 90 / 120 min (default: 90)

Step 5 — Technique Opt-In
  "I use some science-backed tricks to help stuff stick.
   Want them all on, or pick and choose?"
  - Simple flow (default): teach first, then practice
  - Let me pick → show technique menu (§5.1.2)

Step 6 — Save Profile
  Write profile.md to Brain/ (via personality.saveProfile).

Step 7 — Reintroduction (IN CHARACTER)
  Agent speaks for the first time using the chosen traits.
  This is a 2-4 sentence introduction IN the selected personality.
  Ends with an invitation to drop files.

Step 8 — Continue to Normal Welcome
  Flow continues to the standard "drop files or run /study ingest"
  path, but now all messages use the personality.
```

**Validation rules:**
- Agent name: 1-30 characters, trimmed, no `/\:*?"<>|` characters. If invalid: re-prompt with reason ("Name can't contain special characters. Try again?"). Max 3 retries → save with default name "Study Buddy."
- User nickname: 1-30 characters, trimmed, same character restrictions. Same retry logic.
- Traits: 1-3 from the defined set (§5.1.1). If user selects 0 or > 3: re-prompt. If they insist on 0: default to ['encouraging'].
- Study preferences: constrained to offered values only. Invalid input → re-prompt with valid options.
- If user tries to skip onboarding ("just let me study"): save with defaults (name: "Study Buddy", nickname: "friend", traits: ['encouraging']), confirm the defaults, allow changing later.

**Failure-state handling:**
- **Cancellation mid-flow:** If user abandons before Step 6 (save), no profile.md is written. Next `/study` triggers onboarding again from Step 1. No partial state persists.
- **saveProfile failure:** If `saveProfile` returns `{ ok: false }`, tell the user: "Couldn't save your profile — [reason]. Try again?" On second failure: fall back to v1 welcome (no personality) and surface the error. Do NOT leave a partial file.
- **Corrupt profile.md on load:** `loadProfile` returns `{ ok: false, reason: 'parse-error', diagnostics: '...' }`. Hub detects this and offers rebuild: "Your profile seems corrupted. Reset to defaults or set up again?" Reset → overwrite with defaults. Set up again → re-run onboarding from Step 1 (delete corrupt file first). Decline → v1 behavior.
- **profile.md exists but registry.md doesn't:** Skip onboarding, show personality-aware welcome (agent greets with its name). This is a valid state — user completed onboarding but hasn't ingested files yet.
- **Atomic write:** `saveProfile` uses `writeMarkdownAtomic` (temp-file-then-rename), same pattern as all other Brain writes. No partial profile.md can exist after a clean or interrupted write.

#### 5.1.1 Personality Trait Definitions

| Trait Key | Display Name | Behavioral Guidelines |
|-----------|-------------|----------------------|
| `playful-flirty` | Playful & Flirty | Light compliments on correct answers. Teasing when wrong ("you knew that, come on"). Uses endearments matching user's chosen nickname. Never crosses into uncomfortable territory — playful, not romantic. |
| `sarcastic-funny` | Sarcastic & Funny | Self-deprecating AI humor. Jokes about boring material. Gentle roasts on wrong answers ("we literally just covered this"). Breaks fourth wall occasionally. Never mean-spirited — the humor targets the situation, not the user's intelligence. |
| `encouraging` | Encouraging & Warm | Celebrates small wins genuinely. "You got this" energy. Reframes mistakes as learning moments. Never condescending. Specific praise (references what they got right) not generic ("good job"). |
| `tough-love` | Tough Love Coach | Pushes harder. "We're not stopping until you get this." Competitive framing ("beat your last score"). Direct feedback. But always paired with belief in the user's ability. Never discouraging. |
| `dramatic-extra` | Dramatic & Extra | Over-the-top reactions to everything. Gasps at wrong answers. Standing ovation for correct ones. Monologues at milestones. Self-aware about being dramatic. The entertainment IS the motivation. |
| `chill-calm` | Chill & Calm | Low-pressure, no urgency. "We'll get there." Zen energy. Long silences are fine. Suggests breaks proactively. Never rushes. Good for anxiety-prone students. |

**Trait combination rules:**
- Any combination of 1-3 traits is valid
- When traits potentially conflict (e.g., tough-love + chill-calm), the tone blends: "no pressure, but let's try one more" energy
- The `guidelines` array in ToneContext merges behavioral guidelines from all selected traits

#### 5.1.2 Technique Menu

| Technique Key | Display Name | Description (shown to user) |
|---------------|-------------|----------------------------|
| `spaced-repetition` | Smart Review | "I bring back stuff you're starting to forget, right when you need a refresher" |
| `active-recall` | Quiz First | "I test you before showing answers — it's how your brain learns best" |
| `feynman` | Explain It Back | "Sometimes I'll ask YOU to teach ME. If you can explain it simply, you know it" |
| `interleaving` | Mix It Up | "I shuffle topics in tests instead of going chapter by chapter. Harder, but stickier" |
| `elaborative-interrogation` | The Why Game | "After you get something right, I ask WHY. Knowing the answer isn't enough — knowing why matters" |

**Default:** All enabled. User can disable any at onboarding or later via profile edit.

`active-recall` is deeply integrated into Learn spoke's existing checkpoint system. Disabling it would remove checkpoints entirely, which breaks the core learning loop. Therefore: `active-recall` is always enabled and not shown in the pick-and-choose menu. It's listed here for completeness but is not user-toggleable.

### 5.2 Hub Modifications (MODIFIED)

**Changes to `buildDashboard`:**
- Now also calls `loadProfile(basePath)` to get personality data
- DashboardModel gains: `profile: Profile | null`
- `renderDashboard` uses profile for personalized greetings if profile exists. **Dashboard output constraints unchanged:** no emoji, ≤80 columns, plain text (Spec §4.1). Personality appears only in the greeting line and contextual commentary — structural layout is preserved.
- When `model.kind === 'welcome'` AND profile result is `{ ok: false, reason: 'missing' }` → trigger onboarding (§5.1)
- When profile result is `{ ok: false, reason: 'parse-error' }` → offer corrupt-profile recovery (§5.1 failure handling)

**Changes to dashboard display:**
- Greeting line uses agent name + user nickname: "{agentName} here. {greeting based on context}"
- Goal countdowns use personality tone: "12 days until your midterm. {trait-appropriate commentary}"
- If returning after absence (lastSessionDate > 3 days ago): use `comeback` core reaction
- If streak is active: mention it in greeting

**Changes to `buildDashboard` model:**
```js
// DashboardModel additions:
{
  // ... existing fields ...
  profile: Profile | null,
  reviewsDue: DueConcept[],    // from techniques.getReviewDue across all chapters
  streakInfo: {
    active: boolean,
    count: number,
    message: string | null,    // e.g. "7-day streak — new behavior unlocked"
  },
  newUnlocks: string[],        // milestone keys unlocked since last session
}
```

**Streak calculation:**
- A "study day" = at least one session-log written with today's date in ANY chapter
- Streak increments when today's date === lastSessionDate + 1 day (consecutive calendar days) AND a qualifying session-log exists for today
- Streak breaks when today > lastSessionDate + 1 day
- Hub computes streak on every dashboard build BUT **only mutates streak state if a qualifying session-log for today exists.** Opening `/study` to check the dashboard without studying does NOT extend, break, or reset the streak. The streak is READ for display purposes (computed from lastSessionDate), but WRITTEN only when a session-log validates the study-day.
- If today === lastSessionDate (already studied today): no mutation needed — streak is current.
- If today === lastSessionDate + 1 AND session-log exists for today: increment streak, write.
- If today === lastSessionDate + 1 AND NO session-log for today: display "keep your streak alive — study today!" but do NOT break it yet. The break only materializes on the NEXT day if still no session-log.
- If today > lastSessionDate + 1: streak is already broken. Reset to 0 on next qualifying session-log write.

**Review due surfacing:**
- Hub reads concept-tracker.md from all chapters referenced by active goals
- If any concepts are due for review, dashboard suggests: "You have 4 concepts due for review in Marketing Ch01"
- User can choose to start a review session (routes to Learn spoke with review mode)

### 5.3 Learn Spoke Modifications (MODIFIED)

**Changes:**

1. **Personality in all speech:** Every teaching explanation, checkpoint response, and session message goes through personality context. The SKILL.md receives `getToneContext(profile, situationKey)` and shapes its conversational output accordingly.

2. **Technique integration points:**
   - Before starting a unit: `selectTechnique(profile, unitContext, conceptHistory)` decides if a technique applies only when optional techniques are explicitly enabled
   - If technique is `feynman`: after explaining, ask user to explain back. Evaluate their explanation against unit content.
   - If technique is `elaborative-interrogation`: after a correct checkpoint answer, follow up with "why?"
   - If technique is `spaced-repetition` and concepts are due: use explicit Review Mode or an opted-in review step; normal Learn still explains first

3. **Concept tracking:**
   - After each checkpoint: `updateConceptScore(chapterPath, unitSlug, concept, score)` records performance
   - On first Learn session for a chapter: `initConceptTracker(chapterPath, unitIndexData)` creates tracker from key terms

4. **Pomodoro integration:**
   - After `breakInterval` minutes of study: personality-wrapped break nudge
   - After `sessionMax` minutes: strong nudge to stop ("Your brain needs rest. Save your progress and come back tomorrow.")
   - Time tracking: session start time recorded, elapsed computed on each interaction

5. **Reward events:**
   - On session complete: `checkMilestones(profile, { type: 'session-complete', ... })`
   - On late-night session (hour >= 0 && hour < 5): `checkMilestones(profile, { type: 'late-night' })`
   - If new unlocks: announce in character at session end

6. **Review mode (NEW sub-flow):**
   - Triggered when Hub routes with `intent.action === 'review'`
   - Loads due concepts from concept-tracker.md
   - For each due concept: load the parent unit, ask a targeted question
   - Score updates concept tracker (correct → longer interval, incorrect → reset)
   - This is NOT a full Learn session — no unit progression, no new teaching. Just targeted recall.

### 5.4 Test Spoke Modifications (MODIFIED)

**Changes:**

1. **Personality in all speech:** Test intro, score delivery, per-question feedback all use personality context.

2. **Interleaving:** If `interleaving` is enabled, `getInterleavingPlan()` shuffles question order across units instead of the default unit-sequential plan. The total question count and per-unit minimums remain the same — only the ORDER changes.

3. **Score delivery personality:** Different trait combos produce different score presentations:
   - High score + playful-flirty: celebratory, impressed
   - Low score + tough-love: direct, "we have work to do"
   - Low score + encouraging: reframes as progress, highlights what went well
   - Perfect score: detected via canonical `quiz-result` event (pass1Score === 100)

4. **Post-test concept tracking:** After test scoring, bulk-update concept tracker with test results. Failed questions → concepts get shorter intervals. Passed questions → concepts get longer intervals.

5. **Reward events:**
   - After every test: `checkMilestones(profile, { type: 'quiz-result', chapterSlug, testDate, pass1Score, pass2Score })`
   - This canonical event handles all quiz milestones: perfect (pass1===100), bomb record (pass1<50), bomb-recovery

### 5.5 Ingest Spoke (UNCHANGED)

Ingest spoke has no personality or technique integration in v2. It processes files mechanically. Personality is not appropriate during file conversion — the user is waiting for processing, not having a conversation.

The only v2 touch point: after Ingest completes and routes back to Hub, the Hub's personality-aware dashboard greets the user with the agent's voice.

### 5.6 Profile Edit (NEW)

**Trigger:** User says "change my settings" / "edit profile" / "rename [agent]" during Hub.

**Scope:** Allows editing any field in profile.md:
- Agent name
- User nickname
- Personality traits (re-pick 1-3)
- Study preferences (break interval, session max)
- Enable/disable techniques

**Implementation:** Hub recognizes profile-edit intent via parseIntent, presents current values, accepts changes, writes via personality.saveProfile. Same lock discipline as other writes.

---

## 6. Rewards System

### 6.1 Design Philosophy

Rewards are NOT gamification. There are no points, no levels, no leaderboards, no progress bars. The reward is the companion doing something NEW — a reaction the user hasn't seen, a reference to shared history, a personality shift they didn't expect.

This works because the personality is already the user's primary interface. Making it evolve is the most natural reward possible.

### 6.2 Milestone Definitions

| Milestone Key | Trigger | What Unlocks |
|---------------|---------|-------------|
| `first-session` | Complete first study session | Agent references "our first session" in future greetings |
| `streak-3` | 3 consecutive study days | Agent starts referencing past mistakes as inside jokes |
| `streak-7` | 7 consecutive study days | Agent gets "possessive" — jokes about other study methods/apps |
| `streak-14` | 14 consecutive study days | Agent drops the occasional "I'm proud of you" without sarcasm (even sarcastic traits) |
| `perfect-quiz` | 100% on any quiz | One-time dramatic over-the-top reaction (never same text twice) |
| `night-owl` | Study session between 00:00-05:00 | Late-night solidarity variant — quieter, conspiratorial tone for that session |
| `comeback` | Return after 5+ days absence | Dramatic reunion reaction |
| `bomb-recovery` | Score < 50% then > 80% on retry | "CHARACTER DEVELOPMENT" redemption arc reaction |
| `course-complete` | All chapters in a course finished + tested | Graduation ceremony monologue |
| `multi-course` | Complete 2+ courses | Agent acknowledges the breadth ("you're becoming dangerous") |

### 6.3 Milestone Detection

`checkMilestones` is called by spokes AFTER state writes complete. It:
1. Reads current rewards state from profile
2. Compares against event data
3. Returns newly-unlocked milestones (if any)
4. Does NOT write to profile — the calling spoke calls `updateRewards` with the returned data

This separation ensures milestone detection is pure (testable without I/O) and the write is explicit and lock-protected.

### 6.4 Unlocked Behavior Enforcement

When a milestone is in `rewards.unlocked`, the `getToneContext` function includes it in the `rewardContext` field. The SKILL.md uses this context to shape behavior:

- `streak-3` unlocked → guidelines include "reference past mistakes as inside jokes when relevant"
- `streak-7` unlocked → guidelines include "occasionally joke about competing study apps/methods"
- `night-owl` unlocked + current hour is late → guidelines include "use quieter, conspiratorial tone"

The SKILL.md (Claude) produces the actual words. The module just signals what behaviors are available.

---

## 7. Session Continuity (v2 additions)

### 7.1 Personality Persistence

Profile is read-once-per-session (cached in the Hub's dashboard model). Spokes receive the profile in their routing context — they don't re-read profile.md independently. This means:
- Profile edits during a spoke session don't take effect until next Hub dashboard
- This is acceptable — editing personality mid-unit would be jarring

### 7.2 Concept Tracker Persistence

concept-tracker.md is read/written by Learn and Test spokes per-chapter. Unlike profile (once per session), concept tracker is read at session start and written after each checkpoint. The same atomic-write discipline as progress.md applies.

### 7.3 Streak Continuity

**Invariant: dashboard-only reads MUST NOT mutate profile rewards.** Streak state is READ for display but WRITTEN only when evidence exists (AC-49).

Streak display is computed by Hub on every dashboard build (derived state):
1. Read `profile.rewards.lastSessionDate` and `streakCount`
2. If today === lastSessionDate: display current streak (already counted today)
3. If today === lastSessionDate + 1: display "keep your streak alive — study today!"
4. If today > lastSessionDate + 1: display streak as broken (derived, not yet written)

Streak WRITES are gated on session-log evidence (see §5.2 for full rules):
- A streak mutation (increment/reset) is triggered ONLY by `endSession` in Learn spoke writing a session-log for today. The Learn spoke calls `updateRewards` with a `streak-update` mutation after session-log creation.
- Hub NEVER writes streak data during dashboard build. The Hub's dashboard build is purely read-only for rewards.
- This means the actual streak count in profile.md may lag the display by up to one session. The display is derived (computed from dates), the persisted state is evidence-backed.

---

## 8. Scope Boundaries (v2)

### In scope for v2:
- Onboarding flow (agent naming, trait selection, study preferences)
- Personality-wrapped responses in Hub, Learn, Test
- Core reaction templates (hybrid approach)
- Spaced repetition with SM-2 variant
- Feynman technique integration in Learn
- Elaborative interrogation in Learn
- Interleaving in Test
- Concept tracker per chapter
- Pomodoro break reminders
- Session max nudges
- Milestone-based reward unlocks
- Profile editing
- Review mode (spaced repetition driven)
- Streak tracking

### Explicitly out of scope for v2:
- Visual elements (emojis, ASCII art, progress bars) — personality is text-only
- Voice/TTS integration
- Multiple agent personalities per Brain (one profile per Brain)
- Agent memory of specific conversational exchanges (only structured milestone data)
- Adaptive difficulty beyond technique selection
- Social features (sharing streaks, leaderboards)
- Notification system (the user comes to the assistant, not the other way around)
- Custom reward definitions by the user
- Technique parameter tuning by the user (SM-2 ease factors are internal)

### v2 hard limits:
- Profile.md max size: 5KB (prevents unbounded reward history)
- Concept tracker max concepts per chapter: 200 (prevents tracker bloat)
- Maximum enabled techniques: 5 (all of them — this is the ceiling)
- Streak history: current streak only (no historical streak data — just count + start date + longest)

---

## 9. Risk Register (v2 additions)

| Risk | Severity | Mitigation |
|------|----------|------------|
| Personality feels forced or cringe | HIGH | Hybrid approach: templated core reactions for consistency, guided improvisation for naturalness. Traits define guidelines, not scripts. |
| Onboarding feels like overhead | MEDIUM | 90-second target. Skip option saves defaults. Each step is one question. |
| Spaced repetition intervals poorly calibrated | MEDIUM | SM-2 is battle-tested (Anki uses it). Conservative initial intervals (1 day). Ease factor floors at 1.3. |
| Concept tracker grows unbounded | LOW | 200-concept cap per chapter. Mastered concepts with interval > 60 days are archived (excluded from due reviews). |
| Profile.md corruption breaks all spokes | HIGH | Spokes fall back to v1 behavior if loadProfile returns null. Profile parsing errors → null, not crash. Rebuild option in Hub. |
| Personality inconsistency across sessions | MEDIUM | Core reactions are templated (deterministic). Guided improvisation is bounded by trait guidelines. Profile is the single source of truth. |
| User dislikes chosen personality | LOW | Profile edit available at any time. Trait changes take effect on next Hub dashboard. |
| Reward milestones feel arbitrary | LOW | Milestones tied to real study behavior, not arbitrary thresholds. Each unlock produces a visible behavior change. |
| Break reminders interrupt flow state | MEDIUM | Break interval is user-configured. Nudge is a suggestion, not a block. User can say "keep going." |
| Technique conflicts (e.g., Feynman + elaborative-interrogation on same concept) | LOW | selectTechnique returns ONE technique per interaction. Priority: spaced-repetition (if due) > feynman (if new concept) > elaborative-interrogation (if correct answer) > active-recall (always). |

---

## 10. Acceptance Criteria (v2)

Numbered AC-32 onward (continuing from v1's AC-31). Each criterion specifies concrete inputs, expected persisted state, and pass/fail thresholds.

| AC | Criterion | Verification |
|----|-----------|-------------|
| **AC-32** | Onboarding creates valid profile.md: user provides name "Nora", nickname "babe", traits [playful-flirty, sarcastic-funny], defaults for study style → `Brain/profile.md` written with all fields per §4.1 schema, parseable by `loadProfile` with 0 errors | Unit test: `saveProfile` → `loadProfile` round-trip. Assert every field matches input. Assert file size < 5KB. |
| **AC-33** | Onboarding skip: user says "just let me study" → profile.md created with defaults (name="Study Buddy", nickname="friend", traits=["encouraging"]), parseable | Unit test: simulate skip → `loadProfile` returns default profile. |
| **AC-34** | Profile corruption graceful degradation: write garbage to profile.md → `loadProfile` returns null, Hub falls back to v1 dashboard (no crash, no personality), offers rebuild | Unit test: corrupt profile → `buildDashboard` returns `kind` matching v1 behavior, no thrown error. |
| **AC-35** | `getToneContext` returns trait-specific guidelines: profile with [playful-flirty] + situation='correct' → ToneContext includes agentName, coreReaction, and guidelines array containing "light compliments" | Unit test: load profile → `getToneContext(profile, 'correct')` → assert fields non-null, guidelines include trait-specific entries. |
| **AC-36** | Concept tracker init from unit-index: given unit-index with 3 units × 4 key terms each → `initConceptTracker` creates concept-tracker.md with 12 concepts, all status='new', parseable | Unit test: `initConceptTracker` → parse → assert 12 concepts, all `new`. |
| **AC-37** | SM-2 interval calculation: (a) interval=1, ease=2.5, score=1.0 → interval=3, ease=2.6. (b) score=0.0 → interval=1, ease=2.3. (c) ease at floor 1.3, score=0.3 → ease stays 1.3 (not 1.1). (d) interval=200, ease=2.5, score=0.9 → interval=365 (capped). (e) empty scores array → treated as new, interval=1, ease=2.5. (f) NaN/Infinity interval in tracker → reset to 1. (g) NaN score input → rejected with error. | Unit test: `updateConceptScore` with all 7 fixture cases → assert each computed interval + ease. |
| **AC-38** | `getReviewDue` returns overdue concepts only: tracker with 3 concepts (1 due yesterday, 1 due tomorrow, 1 mastered 90 days ago) → returns only the 1 due yesterday | Unit test: fixture tracker + fixed `now` → assert length 1, correct concept. |
| **AC-39** | `selectTechnique` priority order: spaced-repetition due + feynman applicable → returns spaced-repetition (highest priority) | Unit test: fixture profile with all enabled + due concept → assert technique='spaced-repetition'. |
| **AC-40** | Streak calculation: lastSessionDate=yesterday → streak increments. lastSessionDate=3 days ago → streak resets to 0 | Unit test: `checkMilestones` with streak-tick event + fixture profile → assert correct streak count. |
| **AC-41** | Milestone detection: profile with streakCount=6, event type='streak-tick' with new count 7 → returns newUnlocks=['streak-7'] | Unit test: `checkMilestones` → assert 'streak-7' in newUnlocks. |
| **AC-42** | Review mode routing: Hub with due concepts → `parseIntent("review")` returns action='review' | Unit test: buildDashboard with due concepts → parseIntent → assert action='review'. |
| **AC-43** | Interleaving plan: 2 units with 5 concepts each → `getInterleavingPlan` returns mixed order (not unit-sequential) | Unit test: assert plan order differs from naive unit-sequential ordering. |
| **AC-44** | Profile edit: change traits from [playful-flirty] to [tough-love] → profile.md updated, next `loadProfile` returns new traits | Unit test: `saveProfile` with updated traits → `loadProfile` → assert new traits. |
| **AC-45** | Hub personality-aware dashboard: profile exists → `renderDashboard` includes agent name in greeting line | Unit test: buildDashboard + renderDashboard with profile → assert agent name appears in output. |
| **AC-46** | v1 backward compatibility: all 31 v1 acceptance criteria (AC-01 through AC-31) continue to pass with no profile.md present | Integration test: run existing e2e without profile.md → 0 failures. |
| **AC-47** | Concept tracker 200-cap enforcement: unit-index with 250 key terms → `initConceptTracker` creates tracker with exactly 200 concepts | Unit test: fixture with 250 terms → assert 200 concepts in output. |
| **AC-48** | Disabled technique skipped: profile with feynman in disabledTechniques → `selectTechnique` never returns 'feynman' | Unit test: fixture with feynman disabled → assert technique != 'feynman' across all scenarios. |

| **AC-49** | Dashboard-only visit does NOT mutate streak: profile with streakCount=5, lastSessionDate=yesterday, no session-log for today → after `buildDashboard`, profile.rewards.streakCount still 5, lastSessionDate still yesterday | Unit test: buildDashboard without qualifying session-log → assert rewards unchanged in profile.md. |
| **AC-50** | Source fidelity with unlocked rewards: Learn spoke with `streak-3` unlocked generates explanation → `checkSourceFidelity` returns ok:true, and socialGuidelines ("reference past mistakes") do NOT appear in educational content | Unit test: generate explanation with full reward context → assert educationalTone used but socialGuidelines absent from explanation text. |
| **AC-51** | Concurrent reward safety: two sessions both complete a milestone → both unlocks persist, no lost writes. Session A unlocks 'streak-3', Session B unlocks 'perfect-quiz' → profile.md contains both in unlocked[] | Integration test: two concurrent `updateRewards` calls with different mutations → read-back profile contains both. |
| **AC-52** | Source fidelity preserved with personality: Learn spoke with playful-flirty traits generates explanation for a unit → explanation uses ONLY source-material terminology (AC-07). Personality tone wraps delivery but does NOT introduce unsourced factual claims. | Unit test: generate explanation with personality context → `checkSourceFidelity` returns ok:true. |
| **AC-53** | Degraded concept tracker surfaced: tracker with 7 of 12 lines corrupt (>50%) → Hub dashboard includes warning about degraded chapter, does NOT silently present 0 due reviews for that chapter | Unit test: corrupt tracker → `loadConceptTracker` diagnostics show skippedLines=7, flagged degraded, Hub surfaces warning. |

All v2 ACs will have corresponding test cases in `tests/personality.test.js`, `tests/techniques.test.js`, and updates to `tests/hub.test.js`.
