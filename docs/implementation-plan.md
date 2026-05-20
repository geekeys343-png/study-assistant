# Study Assistant Skill — Implementation Plan (v1)

**Status:** Hardening — Spec R1 + Plan R1 integrated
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
│   ├── brain.js                # Brain directory ops (read/write/scan/lock)
│   ├── registry.js             # Registry.md parsing and updating
│   ├── progress.js             # Progress.md parsing and updating
│   ├── goals.js                # Goals.md parsing and updating
│   ├── active-session.js       # Active-session.md lifecycle
│   ├── unit-index.js           # Unit-index.md parsing
│   ├── session-log.js          # Session log writing
│   ├── test-results.js         # Test results file writing
│   └── file-converter.js       # PDF/PPTX → Markdown conversion + quality gate
├── templates/
│   ├── registry.md             # Empty registry template
│   ├── progress.md             # Empty progress template
│   ├── goals.md                # Empty goals template
│   └── active-session.md       # Empty active-session template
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
└── package.json                # JS fallback deps (pdf-parse, officeparser)
```

---

## 3. Task Breakdown

### Task 1: Project Scaffolding

**Goal:** Set up project structure, dependencies, and test infrastructure.

**Steps:**
1. Create directory structure as defined in §2
2. Initialize `package.json` with dependencies:
   - Microsoft MarkItDown — primary PDF/PPTX to Markdown conversion (`pip install "markitdown[pdf,pptx]"`)
   - `pdf-parse` — PDF text extraction fallback
   - `officeparser` — PPTX text + speaker-notes extraction fallback (chosen in Task 1; replaces the earlier mammoth/officegen/pptx-parser notes)
   - `vitest` — test runner
3. Create empty SKILL.md templates for hub and all spokes
4. Create template files for registry.md, progress.md, goals.md, active-session.md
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
- `writeMarkdownAtomic(path, content)` — Write to `{path}.tmp` then rename to `{path}` (atomic on POSIX, best-effort on Windows)
- `acquireLock(basePath, spoke, chapter)` — Exclusive-create `brain.lock` (wx flag). If exists and stale (>5min), delete then re-acquire. Returns `{ success, ownerId }` or `{ success: false, reason }`.
- `releaseLock(basePath, ownerId)` — Read lock, verify ownerId matches, delete only if owned. Returns false if not owned.
- `isLocked(basePath)` — Check if lock exists and is fresh (<5min)
- `listChapters(subject, course)` — List chapter directories
- `scanBrain(basePath)` — Walk Brain directory, return structured index (ignores `.importing/` and `.backup-*/` dirs)

**Tests (brain.test.js):**
- `initBrain` creates directory
- `resolvePath` produces correct paths for all combinations
- `readMarkdown` returns null for missing files (not throws)
- `writeMarkdownAtomic` creates parent directories, writes via temp file
- `acquireLock` succeeds when no lock exists (exclusive-create)
- `acquireLock` fails when fresh lock exists
- `acquireLock` succeeds when stale lock exists (>5min), re-acquires
- `acquireLock` stale re-acquire race: if re-acquire fails (another session claimed), returns failure
- `releaseLock` with correct ownerId: deletes lock
- `releaseLock` with wrong ownerId: refuses to delete, returns false
- `scanBrain` returns correct structure, ignores `.importing/` directories

**Acceptance:** All brain.test.js tests pass. Maps to AC-19, AC-25, AC-29, AC-30.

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

**active-session.js:**
- `parseActiveSession(content)` → `{ chapter, unit, phase, checkpointIndex, attempts, flagged, timestamp, questions: [{ format, text, options, answer, status }] }`
- `createActiveSession(chapter, unit, phase, questions)` → Markdown string (includes full question set from Spec §3.7)
- `updateActiveSession(content, updates)` → updated Markdown string (can update question statuses)
- Phase enum: `explain` | `checkpoint` | `evaluate`

**unit-index.js:**
- `parseUnitIndex(content)` → `{ chapter, units: [{ num, slug, title, headings, keyTerms, words, source }] }`
- `createUnitIndex(chapter, units)` → Markdown table string
- Used by Test spoke for context-bounded question planning

**Tests:**
- Round-trip: create → parse → verify fields for all file types
- Append: add entry → parse → verify count
- Update: modify status → parse → verify change
- Active session lifecycle: create → update phase → delete on completion
- Active session with persisted questions: create with question set → parse → verify questions recoverable
- Malformed input: missing sections → return `{ data, errors: [{ field, message }] }` (structured validation, not silent partial)
- Malformed progress.md → parser returns errors array, Learn/Hub can show repair prompt

**Acceptance:** All parser tests pass. Maps to AC-03, AC-04, AC-17, AC-25.

---

### Task 4: File Converter (lib/file-converter.js)

**Goal:** Convert PDF and PPTX files to Markdown.

**Functions:**
- `convertPdf(filePath)` → MarkItDown first, then PDF fallback; returns `{ markdown, metadata: { pages, title } }`
- `convertPptx(filePath)` → MarkItDown first, then PPTX fallback; returns `{ markdown, metadata: { slides, title } }`
- `convertFile(filePath)` → dispatches to correct converter based on extension; rejects unsupported types
- `validatePdf(filePath)` → checks: encrypted? scanned/image-only? page count within limit?
- `validateExtraction(markdown, metadata)` → checks: > 100 words total? PPTX avg > 50 words/slide?
- `decompose(markdown, options)` → `[{ slug, title, content, sourceRef }]`; rejects if > 30 units or any unit > 50KB
- `generateUnitIndex(chapter, units)` → unit-index.md content with headings, key terms, word counts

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
- Encrypted PDF detected and rejected with message
- Scanned/image-only PDF detected (no extractable text) and rejected
- Page count > 200 rejected
- Decomposition producing > 30 units rejected
- Unit > 50KB triggers further splitting

**Acceptance:** All converter tests pass. Maps to AC-01, AC-02, AC-20, AC-21.

**Dependencies:** Task 1 (package.json with pdf-parse and PPTX library fallback; local Python MarkItDown install for best conversion).

---

### Task 5: Ingest Spoke (skills/ingest/SKILL.md)

**Goal:** Complete Ingest spoke skill that converts files and populates the Brain.

**Skill behavior:**
1. Accept file paths from Hub context or user input
2. Validate file types (.pdf, .pptx only), reject encrypted/scanned, enforce hard limits (10 files, 200 pages)
3. Check for duplicate chapter path — if exists, require explicit overwrite confirmation
4. Prompt for classification (subject, course, chapter) — propose from filename if possible
5. Acquire brain.lock via lib/brain.js
6. Run file conversion via lib/file-converter.js (one file at a time)
7. Run extraction quality gate (reject image-only files)
8. Run decomposition (reject if > 30 units)
9. Write all outputs to staging dir `Brain/{path}/.importing/`:
   - Unit files to `.importing/units/`
   - Source files to `.importing/source/`
   - `unit-index.md` to `.importing/`
   - `progress.md` to `.importing/`
10. Validate all limits, then atomically promote `.importing/` to final locations
11. If overwrite: back up existing to `.backup-{date}/` before promoting
12. Update `registry.md` via lib/registry.js (final step, makes chapter visible)
11. Prompt: "Is there an upcoming quiz or exam?" → if yes, create `goals.md`; if no, proceed in unguided mode
12. Display unit roadmap

**Tests (ingest.test.js):**
- Ingest a test PDF → verify unit files created
- Ingest a test PPTX → verify unit files created
- Verify progress.md created with correct unit count
- Verify registry.md updated
- Verify source files copied
- Reject .docx with error message
- Reject encrypted PDF with specific message
- Duplicate chapter path → warning and overwrite flow
- Ingest with goal → verify goals.md created
- Ingest without goal → verify no goals.md, system works in unguided mode
- Image-only PPTX → rejected by extraction quality gate
- Interrupted ingest → .importing/ left behind, Hub ignores it
- Overwrite existing chapter → backup created before promotion
- unit-index.md → created with correct metadata
- **Multi-file atomic failure:** ingest 2 files where file 1 succeeds and file 2 fails → assert: no units promoted, no registry update, no progress.md, .importing/ left for cleanup
- **Retry after failure:** user confirms retry without failed file → succeeds with file 1 only

**Acceptance:** All ingest tests pass. Maps to AC-01 through AC-04, AC-20 through AC-22, AC-26 through AC-28, AC-30.

**Dependencies:** Tasks 2, 3, 4.

---

### Task 6: Hub Skill (SKILL.md)

**Goal:** The `/study` entry point that reads Brain state and routes to spokes.

**Skill behavior:**
1. Check if Brain directory exists. If not: welcome message + "Drop files to start"
2. Scan for `active-session.md` files across all chapters — if found, prioritize interrupted session
3. Read registry.md via lib/registry.js
4. Scan for goals.md files across all courses
5. Build dashboard display:
   - If active session exists: "You were mid-unit on [X]. Resume?"
   - If goals exist: show sorted by deadline, progress per goal
   - If no goals (unguided mode): show chapters with progress
6. Parse user intent:
   - File paths mentioned → route to Ingest
   - "study [chapter]" → route to Learn
   - "test [chapter]" → route to Test
   - "new goal" → prompt and write goals.md
   - Number selection from menu → route accordingly
7. Pass context to spoke (chapter path, goal context, active session if any)
8. **Goal management flow:**
   - "new goal" → prompt for name, date, chapters → write goals.md
   - "manage goals" → show active goals → user can update status (active → completed/closed)
   - Goal progress display: read progress.md and test results for each chapter in the goal, show aggregate

**Tests (hub.test.js):**
- Empty Brain → shows welcome message
- Brain with active session → prioritizes interrupted session resume
- Brain with chapters but no goals (unguided) → shows chapters with progress
- Brain with active goals → shows sorted by deadline
- Correct spoke routing for each user intent
- Registry with multiple subjects → all displayed
- **Goal lifecycle:** create → display progress from test/progress files → close → verify status change
- Lock contention: Hub refuses goal writes when lock held by another session

**Acceptance:** All hub tests pass. Maps to AC-05, AC-06, AC-15, AC-16, AC-17, AC-18, AC-23, AC-25.

**Dependencies:** Tasks 2, 3, 5 (needs real Brain data from Ingest to test against).

---

### Task 7: Learn Spoke (skills/learn/SKILL.md)

**Goal:** Interactive teaching with checkpoint questions and progress tracking.

**Skill behavior:**
1. **Acquire brain.lock** via lib/brain.js (refuse if another session is active)
2. Receive chapter context from Hub (including active session if any)
3. Check for `active-session.md` — if exists, offer to resume at exact checkpoint (with persisted questions)
4. If resuming: load unit, restore checkpoint state and question set
5. If starting fresh: read progress.md → find next pending/needs-review unit → read unit file
6. Create `active-session.md` on entering a unit (including generated questions)
6. Execute teaching cycle (Spec §4.3):
   - Phase 1: Explain (source-faithful summary) — update active-session phase=explain
   - Phase 2: Checkpoint (2-4 mixed-format questions) — update active-session on each question
   - Phase 3: Evaluate (correct/retry/explain pattern) — update active-session with attempts
   - Phase 4: Unit wrap (update progress, ask continue/stop) — DELETE active-session.md
7. At session end: write session log, delete active-session.md if at clean boundary, **release brain.lock**

**Tests (learn.test.js):**
- Loads correct next unit from progress.md
- Skips completed units
- Prioritizes needs-review units (with acknowledgment)
- Active session resume: loads interrupted checkpoint state correctly
- Active session lifecycle: created → updated → deleted on unit complete
- Updates progress.md after each unit (not batched)
- Session log written with correct format
- Source fidelity: explanation contains no terms absent from unit file

**Acceptance:** All learn tests pass. Maps to AC-07 through AC-11, AC-15, AC-16.

**Dependencies:** Tasks 2, 3, 5 (needs real unit files from Ingest).

---

### Task 8: Test Spoke (skills/test/SKILL.md)

**Goal:** Comprehensive assessment with two-pass scoring.

**Skill behavior:**
1. **Acquire brain.lock** via lib/brain.js (refuse if another session is active)
2. Receive chapter context from Hub
3. Check pre-condition: at least 3 units complete or needs-review
4. Read `unit-index.md` (sole planning source — titles, headings, key terms, word counts)
4. Read `progress.md` for statuses and flagged concepts only (not for content planning)
5. For each unit's questions: load that unit on demand, generate questions, release
6. Generate Pass 1 questions (Spec §4.4 rules) — context-bounded
7. Present questions, collect answers
8. Score and produce per-unit breakdown
9. If Pass 2 triggered: generate targeted questions for weak units (load those units on demand)
10. Write test results file
11. Update progress.md with test results
12. Provide recommendation
13. **Release brain.lock**

**Tests (test-spoke.test.js):**
- Pre-condition: rejects test with < 3 qualifying units
- Question generation covers all units
- Context-bounded: never loads more than one full unit file at a time
- Pass 2 triggered when overall < 80%
- Pass 2 triggered when any unit < 70%
- Pass 2 NOT triggered when all thresholds met
- Test results file matches schema
- Progress.md updated with test entry

**Acceptance:** All test spoke tests pass. Maps to AC-12 through AC-14, AC-24, AC-25.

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

**Acceptance:** E2E test passes. All 31 acceptance criteria (AC-01 through AC-31) covered.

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
- [ ] All 31 acceptance criteria (AC-01 through AC-31) verified
- [ ] `npm test` passes with 0 failures
- [ ] Complete flow demonstrated with test fixtures
- [ ] Brain directory structure matches Design Overview §4
