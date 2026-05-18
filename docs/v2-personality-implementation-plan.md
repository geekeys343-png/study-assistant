# Study Assistant — v2 Implementation Plan: Personality, Techniques & Rewards

**Status:** Draft — pre-hardening
**Date:** 2026-05-18
**Depends on:** Design Overview v2 (hardened, 4 rounds), Spec v2 (hardened, 4 rounds)

---

## 1. Build Strategy

**Approach:** Bottom-up module build. New modules first (no spoke changes), then spoke integration.
**Execution:** Subagent-driven development — one subagent per task.
**Test strategy:** TDD — tests before implementation. Each task verified independently. v1 regression run after every spoke modification.

**Build order rationale:**
1. New parsers first (profile, concept-tracker) — foundation modules with no dependencies beyond brain.js
2. New logic modules next (personality engine, technique engine) — use the parsers
3. Hub modifications (onboarding, dashboard, profile edit) — first spoke to integrate
4. Learn spoke modifications — most complex integration (techniques + personality + rewards)
5. Test spoke modifications — simpler integration (personality + interleaving)
6. Integration tests + v1 regression

**Critical constraint:** v1 test suite (`npm test` → 393 passed) MUST remain green after every task. Run `npm test` as final verification for tasks 3-6.

---

## 2. File Changes Summary

### New Files
| File | Task | Purpose |
|------|------|---------|
| `lib/personality.js` | 1 | Profile parsing, tone context, milestones, reward mutations |
| `lib/techniques.js` | 2 | Concept tracker, SM-2, technique selection, interleaving |
| `tests/personality.test.js` | 1 | AC-32 through AC-35, AC-44, AC-49, AC-50, AC-51, AC-54, AC-55, AC-58, AC-59, AC-60, AC-61, AC-64, AC-65, AC-66, AC-67 |
| `tests/techniques.test.js` | 2 | AC-36 through AC-39, AC-43, AC-47, AC-48, AC-53, AC-56, AC-57, AC-62 |

### Modified Files
| File | Task | Changes |
|------|------|---------|
| `lib/hub.js` | 3, 4 | Add loadProfile call, DashboardModel additions, parseIntent additions, profile edit, review-due surfacing |
| `SKILL.md` | 3, 4 | Onboarding flow, personality-aware dashboard, profile edit flow, migration flow |
| `skills/learn/SKILL.md` | 5 | Personality wrapping, technique hooks, Pomodoro breaks, review mode, reward events |
| `lib/learn.js` | 5 | Concept tracker init/update calls, session-time tracking, review mode loadSession variant |
| `skills/test/SKILL.md` | 6 | Personality wrapping, interleaving, reward events |
| `lib/test.js` | 6 | Interleaving plan integration, post-test concept tracker bulk update |
| `tests/hub.test.js` | 3, 4 | AC-42, AC-45, AC-46, AC-63 |
| `tests/learn.test.js` | 5 | AC-52 (source fidelity with personality) |
| `tests/test-spoke.test.js` | 6 | Interleaving integration |
| `tests/e2e.test.js` | 7 | v2 e2e flow: onboard → learn with personality → test with interleaving |

---

## 3. Task Breakdown

### Task 1: lib/personality.js + tests/personality.test.js

**Goal:** Implement the personality module — profile parsing, tone context, milestone detection, reward mutations.

**ACs covered:** AC-32, AC-33, AC-34 (parser layer only — Hub layer in Task 3), AC-35, AC-44, AC-49, AC-50 (module layer — Learn layer in Task 5), AC-51, AC-54, AC-55, AC-58, AC-59, AC-60, AC-61, AC-64, AC-65, AC-66, AC-67

**Dependencies:** `lib/brain.js` (existing: readMarkdown, writeMarkdownAtomic, acquireLock, releaseLock)

**Steps:**
1. Write `tests/personality.test.js` first (TDD):
   - Profile round-trip: saveProfile → loadProfile → assert all fields match (AC-32)
   - Default profile creation (AC-33)
   - Corrupt profile → `{ ok: false, reason: 'parse-error' }` (AC-34)
   - Tone context with trait-specific educationalTone + separate socialGuidelines (AC-35)
   - active-recall normalization on load (AC-59)
   - Invalid profile rejection: name with forbidden chars, active-recall in disabled (AC-54)
   - 5KB truncation (AC-55)
   - Profile edit round-trip (AC-44)
   - Dashboard-only visit: no reward mutation (AC-49)
   - Source fidelity: socialGuidelines NOT in educationalTone (AC-50)
   - Concurrent reward safety (AC-51)
   - updateRewards re-read inside lock (AC-58)
   - Milestone detection: streak-7 (AC-41 via checkMilestones)
   - perfect-quiz non-repeating reaction (AC-60)
   - bomb-recovery positive (AC-65), same-event no self-unlock (AC-66), overwrite (AC-67)
   - bomb-recovery different-chapter rejection (AC-61)
   - Prerequisite rejection (AC-64)
2. Implement `lib/personality.js`:
   - `parseProfile(content)` → Profile | ParseError (internal parser)
   - `serializeProfile(profile)` → string (internal serializer)
   - `loadProfile(basePath)` → discriminated result
   - `saveProfile(basePath, profileData)` → lock-protected, validates, atomic write
   - `getToneContext(profile, situationKey)` → ToneContext with educationalTone/socialGuidelines split
   - `checkMilestones(profile, event)` → pure, all 9 milestones, bomb-recovery two-step state machine
   - `updateRewards(basePath, rewardMutation, ownerId?)` → lock-protected, re-read, prerequisite validation
   - Core reaction template bank: 6 trait keys × 7 situations = 42 templates
3. Run tests → all pass
4. Run `npm test` → v1 tests still pass (new file, no v1 changes)

**Verification:** `tests/personality.test.js` green. `npm test` green (393 + new tests).

**Estimated subagent prompt size:** Large. Profile schema is complex. Quote the §3.1 schema and §4.1 API from spec inline.

---

### Task 2: lib/techniques.js + tests/techniques.test.js

**Goal:** Implement the technique module — concept tracker, SM-2 algorithm, technique selection, interleaving.

**ACs covered:** AC-36, AC-37, AC-38, AC-39, AC-43, AC-47, AC-48, AC-53, AC-56, AC-57, AC-62

**Dependencies:** `lib/brain.js` (existing), `lib/unit-index.js` (existing: parseUnitIndex)

**Steps:**
1. Write `tests/techniques.test.js` first (TDD):
   - Concept tracker init from unit-index: 12 concepts, all new (AC-36)
   - SM-2 boundary cases: all 7 fixtures (AC-37)
   - SM-2 status transitions including overdue reset (AC-56)
   - getReviewDue: overdue only, mastered 90-day excluded (AC-38)
   - selectTechnique priority order (AC-39)
   - selectTechnique with disabled technique (AC-48)
   - Interleaving plan: order differs, counts preserved, per-unit min ≥2 (AC-43, AC-57)
   - 200-concept cap (AC-47)
   - Degraded tracker: 7/12 corrupt → degraded (AC-53), 6/12 → not degraded (AC-62)
2. Implement `lib/techniques.js`:
   - `parseConceptTracker(content)` → ConceptTracker with diagnostics (internal parser, per §3.2 grammar)
   - `serializeConceptTracker(tracker)` → string (internal serializer)
   - `loadConceptTracker(chapterPath)` → ConceptTracker | null
   - `initConceptTracker(chapterPath, unitIndexData, ownerId?)` → lock-protected, 200 cap, slugification
   - `computeSM2(previousInterval, previousEase, score)` → { newInterval, newEase, newStatus } (pure, all guards)
   - `updateConceptScore(chapterPath, unitSlug, concept, score, ownerId?)` → lock-protected
   - `getReviewDue(conceptTracker, now)` → DueConcept[] (pure)
   - `selectTechnique(profile, unitContext, conceptHistory)` → TechniqueDecision (pure)
   - `getInterleavingPlan(chapters, progressData)` → InterleavingPlan (pure)
3. Run tests → all pass
4. Run `npm test` → v1 tests still pass

**Verification:** `tests/techniques.test.js` green. `npm test` green.

---

### Task 3: Hub — Onboarding & Migration (lib/hub.js + SKILL.md)

**Goal:** Add onboarding flow, v1 migration detection, and loadProfile integration to Hub.

**ACs covered:** AC-34 (Hub layer), AC-42, AC-45, AC-53 (Hub layer), AC-63

**Dependencies:** Task 1 (lib/personality.js), Task 2 (lib/techniques.js for review-due)

**Steps:**
1. Modify `lib/hub.js`:
   - `buildDashboard`: add `loadProfile(basePath)` call. Add profile/profileError/reviewsDue/streakDisplay/newUnlocks to DashboardModel.
   - `renderDashboard`: if profile exists, include agent name in greeting line. ≤80 cols, no emoji preserved.
   - `parseIntent`: add 'review' action (when user says "review"), 'edit-profile' action
   - Review-due computation: read concept trackers from all goal chapters, surface counts and degradation warnings
   - Streak display: computed from dates (READ-ONLY, no writes)
2. Modify `SKILL.md`:
   - On `profileError === 'missing'`: trigger onboarding (7-step flow from Spec §5.1) regardless of `model.kind`
   - On `profileError === 'parse-error'`: offer rebuild
   - v1 migration message for existing Brains without profile
   - Personality-aware greetings using `getToneContext(profile, 'greeting')`
3. Add/update tests in `tests/hub.test.js`:
   - AC-34 (Hub layer): corrupt profile.md → buildDashboard does NOT throw, renderDashboard offers rebuild
   - AC-42: parseIntent("review") → action='review'
   - AC-45: renderDashboard with profile → agent name in output, ≤80 cols
   - AC-53 (Hub layer): active-goal chapter with 7/12 corrupt tracker → buildDashboard carries degraded:true, renderDashboard surfaces warning
   - AC-63: existing Brain + no profile → migration trigger
4. Run `npm test` → ALL tests pass (v1 + new)

**Verification:** `tests/hub.test.js` green (existing + new). `npm test` green (393 + Task 1 + Task 2 + new).

**v1 backward compatibility contract:**
- In PRODUCTION (v2 deployed): missing profile always triggers onboarding/migration per Spec §5.1. After onboarding, all subsequent visits have a profile.
- For AC-46 TESTING: the test creates a Brain with registry+chapters but NO profile.md, then calls `buildDashboard` with a test flag `skipOnboarding: true` that forces the v1 rendering path. This proves the v1 code path is not broken — it just won't be reached in production because onboarding creates the profile on first visit.
- The v1 ACs (AC-01 through AC-31) are tested by running the existing e2e with `skipOnboarding: true` — a focused regression path that proves existing functionality is structurally intact.
- `buildDashboard` internal logic: `if (profileResult.ok === false && profileResult.reason === 'missing' && !options.skipOnboarding) → trigger onboarding`. The `skipOnboarding` option exists ONLY for testing.

---

### Task 4: Hub — Profile Edit & Review Routing

**Goal:** Add profile edit flow and review mode routing to Hub.

**ACs covered:** AC-44 (integration-level)

**Dependencies:** Task 3

**Steps:**
1. Modify `SKILL.md`:
   - Profile edit flow: parseIntent detects "change settings"/"edit profile"/"rename"/"change personality"
   - Show current profile values, accept changes, save via saveProfile
2. Add review routing: when parseIntent returns 'review', route to Learn spoke with `mode: 'review'` + due concepts list
3. Update tests
4. Run `npm test`

**Verification:** `npm test` green.

---

### Task 5: Learn Spoke — Personality + Techniques

**Goal:** Integrate personality wrapping, technique hooks, Pomodoro breaks, review mode, and reward events into Learn spoke.

**ACs covered:** AC-40, AC-50 (Learn layer — source fidelity with unlocked rewards), AC-52

**Dependencies:** Task 1, Task 2, Task 3, Task 4 (review-mode routing contract)

**Steps:**
1. Modify `lib/learn.js`:
   - Add optional concept tracker init on first session (if tracker doesn't exist, call initConceptTracker)
   - Add updateConceptScore calls after each checkpoint question
   - Add session-time tracking (start timestamp, elapsed computation)
   - Add review mode variant of loadSession (loads due concepts instead of next unit)
   - Add streak computation + reward event calls at endSession
2. Modify `skills/learn/SKILL.md`:
   - Personality wrapping for all phases (using ToneContext):
     - EXPLAIN: educationalTone only
     - CHECKPOINT: educationalTone only
     - EVALUATE: educationalTone + coreReaction
     - Transitions/breaks/session-end: all fields including socialGuidelines
   - Technique integration:
     - Before each unit: call selectTechnique
     - Feynman: add explain-back phase after EXPLAIN
     - Elaborative-interrogation: add "why?" follow-up after correct checkpoint answers
     - Spaced-repetition: if due concepts exist, start with review before new material
   - Pomodoro: break nudge after breakInterval minutes, strong nudge after sessionMax
   - Review mode: targeted concept review (no new teaching)
   - Reward events: exact 6-step sequence from Spec §5.4
3. Add/update tests:
   - AC-40: streak calculation (in personality.test.js, but integration via learn.test.js)
   - AC-50: source fidelity with UNLOCKED rewards — Learn EXPLAIN phase with streak-3 unlocked, checkSourceFidelity passes, socialGuidelines text ABSENT from explanation (THIS is the spec-required Learn-layer proof, not just a personality module test)
   - AC-52: source fidelity with personality traits — Learn EXPLAIN with playful-flirty, checkSourceFidelity passes
4. Run `npm test` → ALL tests pass

**Verification:** `npm test` green. Source fidelity (AC-07, AC-52) preserved.

---

### Task 6: Test Spoke — Personality + Interleaving

**Goal:** Integrate personality wrapping, interleaving, and reward events into Test spoke.

**ACs covered:** (integration coverage of AC-43, AC-57)

**Dependencies:** Task 1, Task 2

**Steps:**
1. Modify `lib/test.js`:
   - Add interleaving integration: if 'interleaving' in enabledTechniques, call getInterleavingPlan to shuffle question order. Per-unit minimums and total count preserved.
   - Add post-test concept tracker bulk update: for each question, updateConceptScore with pass/fail score
   - Add quiz-result reward event call after test completion
2. Modify `skills/test/SKILL.md`:
   - Personality-wrapped test intro/outro using getToneContext
   - Trait-matched score delivery
   - educationalTone only for per-question feedback (source fidelity)
3. Add/update tests in `tests/test-spoke.test.js`:
   - Interleaving preserves counts
   - Personality-wrapped score delivery
4. Run `npm test` → ALL tests pass

**Verification:** `npm test` green.

---

### Task 7: Integration Tests & v1 Regression

**Goal:** Full v2 e2e test + v1 backward compatibility proof.

**ACs covered:** AC-46

**Dependencies:** Tasks 1-6

**Steps:**
1. Add v2 e2e flow to `tests/e2e.test.js`:
   - Empty Brain → onboarding → profile created
   - Ingest files → Learn with personality + techniques → Test with personality
   - Verify personality-wrapped output at each step
   - Verify concept tracker created and updated
   - Verify streak + milestone after session
2. Add v1 backward-compat test (AC-46):
   - Create Brain with registry+chapters+progress but NO profile.md
   - Call `buildDashboard(basePath, { skipOnboarding: true })` to force v1 rendering path
   - Run existing v1 e2e assertions against the v1-style dashboard
   - This proves v2 code doesn't break the v1 rendering path when invoked with the test flag
   - In PRODUCTION, missing profile always triggers onboarding — `skipOnboarding` exists only for this regression test
3. Run `npm test` → ALL tests pass (v1 + v2)

**Verification:** `npm test` green. All 31 v1 ACs + all 36 v2 ACs (AC-32 through AC-67) covered.

---

## 4. Dependency Graph

```
Task 1: lib/personality.js ─────────────────┐
                                             ├── Task 3: Hub Onboarding ──── Task 4: Hub Profile Edit ──── Task 5: Learn Spoke ─┐
Task 2: lib/techniques.js ──────────────────┤                                                                                    ├── Task 7
                                             └── Task 6: Test Spoke ────────────────────────────────────────────────────────────┘
```

**Tasks 1 and 2 are independent** — can be dispatched in parallel.
**Tasks 3 and 4 are sequential** — 4 depends on 3.
**Task 5 depends on Task 4** — needs review-routing contract from Hub.
**Task 6 is independent** after Tasks 1+2 — can run parallel to Tasks 3-5.
**Task 7 depends on all others.**

**Optimal execution path:** 1∥2 → (6 ∥ 3→4→5) → 7
That is: Tasks 1+2 in parallel. Then Task 6 starts immediately (only needs 1+2). Simultaneously, Task 3→4→5 runs sequentially. Task 7 waits for all.

---

## 5. Risk Mitigations

| Risk | Mitigation |
|------|-----------|
| Personality module is large (42 reaction templates) | Template bank is mechanical — trait × situation lookup table. Test each combo. |
| SM-2 edge cases | 7 boundary fixtures + overdue reset test. Algorithm is stateless — easy to unit test. |
| Hub modifications break v1 | loadProfile returns discriminated result. Missing profile = v1 path. Run v1 tests after every Hub change. |
| Learn spoke complexity (techniques + personality + breaks + rewards) | Each integration point is a separate call. Test them independently before combining. |
| Concept tracker corruption during Learn session | Lock discipline inherited from v1. ownerId threading already proven. Diagnostic counts surface problems. |
| 5KB profile limit with many milestones | Truncation is a single guard in serializeProfile. Test with 50-milestone fixture. |
| Interleaving breaks test coverage guarantees | getInterleavingPlan preserves per-unit minimums by contract. AC-57 tests this explicitly. |

---

## 6. Acceptance Gate

After Task 7, walk the full acceptance matrix:
- AC-01 through AC-31: v1 — must all pass (393 existing tests)
- AC-32 through AC-67: v2 — must all pass (new tests)
- `npm test` → green, 0 failures, deterministic across ≥3 runs

Ship condition: all ACs green + v1 regression green.
