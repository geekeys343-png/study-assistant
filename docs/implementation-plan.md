# Study Assistant Skill — Implementation Plan (v1)

**Status:** Draft — pending adversarial review
**Date:** 2026-05-16
**Depends on:** Design Overview v1, Spec v1

---

## 1. Build Strategy

**Approach:** Sequential spoke build, each tested before the next.
**Execution:** Subagent-driven development — one subagent per task, fresh context per task.
**Test strategy:** Integration tests against the Brain file system. Each task includes its own verification.

**Build order rationale:**
1. Brain directory scaffolding first (all spokes depend on it)
2. Ingest spoke next (produces the files Learn and Test need)
3. Hub next (reads Brain state — can only be tested with real data from Ingest)
4. Learn spoke next (reads units from Ingest output)
5. Test spoke last (requires Learn to have marked units complete)
6. End-to-end integration test

---

## 2. Skill File Structure

```
study-assistant/
├── SKILL.md                    # Hub skill definition (entry point)
├── skills/
│   ├── ingest/
│   │   └── SKILL.md            # Ingest spoke skill definition
│   ├── learn/
│   │   └── SKILL.md            # Learn spoke skill definition
│   └── test/
│       └── SKILL.md            # Test spoke skill definition
├── lib/
│   ├── brain.js                # Brain directory operations (read/write/scan)
│   ├── registry.js             # Registry.md parsing and updating
│   ├── progress.js             # Progress.md parsing and updating
│   ├── goals.js                # Goals.md parsing and updating
│   ├── session-log.js          # Session log writing
│   ├── test-results.js         # Test results file writing
│   └── file-converter.js       # PDF/PPTX → Markdown conversion
├── templates/
│   ├── registry.md             # Empty registry template
│   ├── progress.md             # Empty progress template
│   └── goals.md                # Empty goals template
├── tests/
│   ├── brain.test.js           # Brain directory operations tests
│   ├── ingest.test.js          # Ingest spoke integration tests
│   ├── learn.test.js           # Learn spoke integration tests
│   ├── test-spoke.test.js      # Test spoke integration tests
│   ├── hub.test.js             # Hub routing and display tests
│   ├── e2e.test.js             # End-to-end flow test
│   └── fixtures/
│       ├── sample.pdf          # Test PDF for ingest
│       └── sample.pptx         # Test PPTX for ingest
└── package.json                # Dependencies (pdf-parse, pptx-parser)
```

---

## 3. Task Breakdown

### Task 1: Project Scaffolding

**Goal:** Set up project structure, dependencies, and test infrastructure.

**Steps:**
1. Create directory structure as defined in §2
2. Initialize `package.json` with dependencies:
   - `pdf-parse` — PDF text extraction
   - `mammoth` or `officegen` — PPTX text extraction (evaluate which handles PPTX better)
   - `vitest` — test runner
3. Create empty SKILL.md templates for hub and all spokes
4. Create template files for registry.md, progress.md, goals.md
5. Verify: `npm install` succeeds, `npm test` runs (0 tests, 0 failures)

**Acceptance:** Directory structure matches §2. `npm test` executes.

---

### Task 2: Brain Library (lib/brain.js)

**Goal:** Core file system operations for the Brain directory.

**Functions:**
- `initBrain(basePath)` — Create Brain root directory if it doesn't exist
- `resolvePath(subject, course, chapter, ...rest)` — Build Brain-relative paths using naming conventions from Design Overview §4
- `ensureDir(path)` — Recursive mkdir
- `readMarkdown(path)` — Read and return file content, or null if missing
- `writeMarkdown(path, content)` — Write UTF-8 Markdown file
- `listChapters(subject, course)` — List chapter directories
- `scanBrain(basePath)` — Walk Brain directory, return structured index of all subjects/courses/chapters

**Tests (brain.test.js):**
- `initBrain` creates directory
- `resolvePath` produces correct paths for all combinations
- `readMarkdown` returns null for missing files (not throws)
- `writeMarkdown` creates parent directories
- `scanBrain` returns correct structure for a populated Brain

**Acceptance:** All brain.test.js tests pass. Maps to AC-17 (multiple chapters coexist), AC-20 (schema compliance).

---

### Task 3: State File Parsers (lib/registry.js, lib/progress.js, lib/goals.js)

**Goal:** Read and write the structured Markdown state files defined in Spec §3.

**registry.js:**
- `parseRegistry(content)` → `{ entries: [{ subject, course, chapters, added, lastSession }] }`
- `addRegistryEntry(content, entry)` → updated Markdown string
- `updateLastSession(content, subject, course, date)` → updated Markdown string

**progress.js:**
- `parseProgress(content)` → `{ chapter, units: [{ slug, status, date, score, flagged }], tests: [...] }`
- `createProgress(chapter, unitSlugs)` → Markdown string with all units as `pending`
- `updateUnitStatus(content, slug, status, date, opts)` → updated Markdown string
- `addTestEntry(content, date, score, details)` → updated Markdown string

**goals.js:**
- `parseGoals(content)` → `{ course, goals: [{ name, date, chapters, status, notes }] }`
- `createGoal(content, goal)` → updated Markdown string
- `updateGoalStatus(content, goalName, status)` → updated Markdown string

**Tests:**
- Round-trip: create → parse → verify fields
- Append: add entry → parse → verify count
- Update: modify status → parse → verify change
- Malformed input: missing sections → graceful handling (return partial, flag issues)

**Acceptance:** All parser tests pass. Maps to AC-03, AC-04, AC-16, AC-20.

---

### Task 4: File Converter (lib/file-converter.js)

**Goal:** Convert PDF and PPTX files to Markdown.

**Functions:**
- `convertPdf(filePath)` → `{ markdown, metadata: { pages, title } }`
- `convertPptx(filePath)` → `{ markdown, metadata: { slides, title } }`
- `convertFile(filePath)` → dispatches to correct converter based on extension
- `decompose(markdown, options)` → `[{ slug, title, content, sourceRef }]`

**Conversion rules (from Spec §4.2):**
- Preserve heading hierarchy
- Convert tables to Markdown tables
- Strip artifacts (page numbers, footers, slide numbers)
- UTF-8 output

**Decomposition rules (from Spec §4.2):**
- Split on H2 boundaries by default
- If H2 section > 2000 words, split on H3
- If no headings, split every ~1500 words at paragraph boundaries
- Zero-pad unit numbers
- Include source attribution in each unit

**Tests:**
- PDF conversion produces Markdown with headings preserved
- PPTX conversion extracts slide content and speaker notes
- Decomposition splits correctly on H2 boundaries
- Decomposition handles no-heading documents
- Large section splitting triggers at 2000-word threshold
- Unsupported file types rejected with clear error

**Acceptance:** All converter tests pass. Maps to AC-01, AC-02, AC-18.

**Dependencies:** Task 1 (package.json with pdf-parse and PPTX library).

---

### Task 5: Ingest Spoke (skills/ingest/SKILL.md)

**Goal:** Complete Ingest spoke skill that converts files and populates the Brain.

**Skill behavior:**
1. Accept file paths from Hub context or user input
2. Validate file types (.pdf, .pptx only)
3. Prompt for classification (subject, course, chapter) — propose from filename if possible
4. Run file conversion via lib/file-converter.js
5. Run decomposition
6. Write unit files to `Brain/{path}/units/`
7. Copy source files to `Brain/{path}/source/`
8. Create `progress.md` via lib/progress.js
9. Update `registry.md` via lib/registry.js
10. Optionally create `goals.md` if user provides exam/quiz details
11. Display unit roadmap

**Tests (ingest.test.js):**
- Ingest a test PDF → verify unit files created
- Ingest a test PPTX → verify unit files created
- Verify progress.md created with correct unit count
- Verify registry.md updated
- Verify source files copied
- Reject .docx with error message
- Ingest with goal → verify goals.md created

**Acceptance:** All ingest tests pass. Maps to AC-01 through AC-04, AC-18.

**Dependencies:** Tasks 2, 3, 4.

---

### Task 6: Hub Skill (SKILL.md)

**Goal:** The `/study` entry point that reads Brain state and routes to spokes.

**Skill behavior:**
1. Check if Brain directory exists. If not: welcome message + "Drop files to start"
2. Read registry.md via lib/registry.js
3. Scan for goals.md files across all courses
4. Build dashboard display (format from Spec §4.1)
5. Parse user intent:
   - File paths mentioned → route to Ingest
   - "study [chapter]" → route to Learn
   - "test [chapter]" → route to Test
   - "new goal" → prompt and write goals.md
   - Number selection from menu → route accordingly
6. Pass context to spoke (chapter path, goal context)

**Tests (hub.test.js):**
- Empty Brain → shows welcome message
- Brain with chapters but no goals → shows chapters, suggests goals
- Brain with active goals → shows sorted by deadline
- Correct spoke routing for each user intent
- Registry with multiple subjects → all displayed

**Acceptance:** All hub tests pass. Maps to AC-05, AC-06, AC-15, AC-16, AC-19.

**Dependencies:** Tasks 2, 3, 5 (needs real Brain data from Ingest to test against).

---

### Task 7: Learn Spoke (skills/learn/SKILL.md)

**Goal:** Interactive teaching with checkpoint questions and progress tracking.

**Skill behavior:**
1. Receive chapter context from Hub
2. Read progress.md → find next pending/needs-review unit
3. Read unit file
4. Execute teaching cycle (Spec §4.3):
   - Phase 1: Explain (source-faithful summary)
   - Phase 2: Checkpoint (2-4 mixed-format questions)
   - Phase 3: Evaluate (correct/retry/explain pattern)
   - Phase 4: Unit wrap (update progress, ask continue/stop)
5. At session end: write session log

**Tests (learn.test.js):**
- Loads correct next unit from progress.md
- Skips completed units
- Prioritizes needs-review units (with acknowledgment)
- Updates progress.md after each unit (not batched)
- Session log written with correct format
- Source fidelity: explanation contains no terms absent from unit file

**Acceptance:** All learn tests pass. Maps to AC-07 through AC-11, AC-15.

**Dependencies:** Tasks 2, 3, 5 (needs real unit files from Ingest).

---

### Task 8: Test Spoke (skills/test/SKILL.md)

**Goal:** Comprehensive assessment with two-pass scoring.

**Skill behavior:**
1. Receive chapter context from Hub
2. Check pre-condition: at least 3 units complete or needs-review
3. Load all unit files for the chapter
4. Generate Pass 1 questions (Spec §4.4 rules)
5. Present questions, collect answers
6. Score and produce per-unit breakdown
7. If Pass 2 triggered: generate targeted questions for weak units
8. Write test results file
9. Update progress.md with test results
10. Provide recommendation

**Tests (test-spoke.test.js):**
- Pre-condition: rejects test with < 3 qualifying units
- Question generation covers all units
- Pass 2 triggered when overall < 80%
- Pass 2 triggered when any unit < 70%
- Pass 2 NOT triggered when all thresholds met
- Test results file matches schema
- Progress.md updated with test entry

**Acceptance:** All test spoke tests pass. Maps to AC-12 through AC-14, AC-20.

**Dependencies:** Tasks 2, 3, 7 (needs progress data with completed units).

---

### Task 9: End-to-End Integration Test

**Goal:** Verify the complete flow works from file drop to session resume.

**Scenario:**
1. Start with empty Brain
2. Invoke Hub → see welcome message
3. Ingest a test PDF → verify Brain populated
4. Invoke Hub → see chapter listed, create goal
5. Study 3 units via Learn spoke → verify progress.md updates
6. Close session
7. Re-invoke Hub → verify resume at Unit 4
8. Complete remaining units
9. Take test → verify results file, Pass 2 behavior
10. Check all Brain files for schema compliance

**This test walks the entire acceptance matrix from Spec §7.**

**Acceptance:** E2E test passes. All 20 acceptance criteria covered.

**Dependencies:** Tasks 1-8 complete.

---

## 4. Dependency Graph

```
Task 1 (Scaffolding)
  ├── Task 2 (Brain lib)
  │     ├── Task 3 (State parsers)
  │     │     ├── Task 5 (Ingest spoke)
  │     │     │     ├── Task 6 (Hub)
  │     │     │     ├── Task 7 (Learn spoke)
  │     │     │     │     └── Task 8 (Test spoke)
  │     │     │     └── ...
  │     │     └── ...
  │     └── Task 4 (File converter)
  │           └── Task 5 (Ingest spoke)
  └── ...

Task 9 (E2E) depends on all of Tasks 1-8
```

**Parallelizable pairs:**
- Task 2 + Task 4 (Brain lib and File converter are independent)
- Task 3 can start as soon as Task 2 is done
- Task 6 (Hub) + Task 7 (Learn) can run in parallel after Task 5

---

## 5. Risk Mitigations

| Risk | Mitigation in this plan |
|------|------------------------|
| PDF extraction quality | Task 4 includes test with real PDF; converter designed to degrade gracefully |
| PPTX library choice | Task 1 evaluates libraries; Task 4 tests actual extraction quality |
| Context limits during Learn | Two-phase architecture: Learn loads only current unit file, never raw sources |
| Spoke coupling | Each spoke tested independently with file fixtures; no shared memory |
| State file corruption | Task 3 tests malformed input handling; Task 9 validates schema compliance end-to-end |
| Skill file structure wrong | Task 1 validates Claude Code skill loading before any spoke work |

---

## 6. Completion Markers

After each task, the subagent must confirm:
- [ ] All task-specific tests pass
- [ ] No regressions in previously passing tests
- [ ] Files match the schemas defined in the Spec
- [ ] Task-specific acceptance criteria are covered

After Task 9:
- [ ] All 20 acceptance criteria verified
- [ ] `npm test` passes with 0 failures
- [ ] Complete flow demonstrated with test fixtures
- [ ] Brain directory structure matches Design Overview §4
