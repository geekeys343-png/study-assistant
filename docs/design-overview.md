# Study Assistant Skill — Design Overview (v1)

**Status:** Hardened — Rounds 1-4 integrated
**Date:** 2026-05-16
**Source:** Brainstorming session 2026-05-14-001

---

## 1. Purpose

A Claude Code skill that turns file-based course materials (PDFs, PowerPoints) into an interactive, tracked learning experience. The user drops study files, and the system organizes, converts, teaches, tests, and tracks progress — all anchored to a specific upcoming quiz or exam.

**Target user:** Business studies student across multiple subjects (marketing, finance, strategy, accounting). Content ranges from conceptual to analytical to problem-solving.

**Core value proposition:** Replace passive re-reading with active, checkpoint-driven learning that persists across sessions and adapts when the student struggles.

---

## 2. Design Principles

1. **Working First, Smart Later** — Ship the simplest useful version of every component. Sophistication layers on after the end-to-end flow works.
2. **Event-Driven Studying** — Every study session is anchored to a specific quiz or exam. The event determines scope, urgency, and completion criteria.
3. **If It Feels Like Overhead, Simplify It** — If the user would rather just read the PDF than endure the setup, the step is too heavy. Setup-to-learning should take under 2 minutes.

---

## 3. Architecture

### 3.1 Hub & Spoke

```
                    /study (Hub)
                   /    |    \
                  /     |     \
           Ingest    Learn    Test
           Spoke     Spoke    Spoke
              \       |       /
               \      |      /
                Brain (File System)
```

- **Hub (`/study`)** is the single entry point. It reads Brain state, shows active goals, and routes to the appropriate spoke.
- **Spokes** are independent sub-skills. Each spoke owns one phase of the workflow. Spokes communicate only through the Brain file system — never directly.
- **Brain** is a folder structure on disk. No database, no state machine. Files are the source of truth.

### 3.2 Two-Phase Architecture (Context Limit Mitigation)

Large file sets (200+ slide decks) will exceed conversation context. The architecture handles this through bounded context at every spoke:

- **Ingest spoke** runs in its own session. It processes files one at a time, converts to Markdown, writes units to disk, and moves to the next file. It never holds more than one source file in context simultaneously. Maximum unit size: 50KB Markdown (~12,000 words). If decomposition produces a unit larger than 50KB, split further.
- **Learn spoke** starts a fresh session. It loads only the current learning unit from disk (max 50KB). It never sees raw source files or other units.
- **Test spoke** starts a fresh session. It loads a chapter index (unit titles and key terms from progress.md, not full unit content) to generate questions. For each question that requires detailed source verification, it loads the specific unit on demand. It never loads all units simultaneously.

**Hard limits (v1):**
- Maximum unit file size: 50KB Markdown
- Maximum units per chapter: 30
- Maximum files per ingest: 10
- Maximum pages/slides per source file: 200

If any limit is exceeded, the spoke rejects with an explicit error and remediation suggestion (e.g., "Split this PDF into chapters before ingesting").

This separation is not optional — it is a structural requirement for handling real course material volumes.

### 3.3 State Management

All state lives in files within the Brain directory:

| File | Purpose | Written by | Read by |
|------|---------|-----------|---------|
| `registry.md` | Index of all subjects, courses, chapters | Hub, Ingest | Hub |
| `progress.md` | Per-chapter unit status, scores, timestamps, test entries | Learn, Test | Hub, Learn, Test |
| `goals.md` | Active quiz/exam goals for a course | Ingest, Hub | Hub, Test |
| `unit-index.md` | Unit manifest: slug, title, headings, key terms, word count | Ingest | Hub, Test |
| `active-session.md` | Mid-unit checkpoint state for resume | Learn | Hub, Learn |
| `brain.lock` | Per-Brain advisory lock file (PID + timestamp) | All spokes | All spokes |
| `sessions/session-{YYYYMMDD}-{HHMMSS}.md` | Completed study session log | Learn | Hub |
| `units/*.md` | Converted learning units (one per file, max 50KB) | Ingest | Learn, Test |
| `tests/test-{YYYYMMDD}-{HHMMSS}.md` | Assessment results with per-question breakdown | Test | Hub, Learn |

### 3.4 Advisory Locking

Since Claude Code sessions are single-threaded but the user could open two sessions:

- Before any write operation, a spoke writes `brain.lock` containing: `{ spoke, pid, timestamp, chapter }`
- If `brain.lock` exists and is < 5 minutes old: refuse to proceed, inform user "Another study session is active"
- If `brain.lock` exists but is > 5 minutes old: treat as stale, claim the lock
- On clean spoke exit: delete `brain.lock`
- All state file writes use temp-file-then-rename (atomic on POSIX; best-effort on Windows via `fs.rename`)

This is advisory — not bulletproof — but sufficient for single-user v1.

### 3.5 Transactional Ingest

Ingest writes to a staging directory (`Brain/{path}/.importing/`) during conversion:
1. Convert files → write units to `.importing/units/`
2. Validate: all units < 50KB, count < 30, extraction quality passes
3. Write `unit-index.md` to `.importing/`
4. Write `progress.md` to `.importing/`
5. If all validations pass: rename `.importing/` contents to final locations
6. Update `registry.md` as last step
7. If interrupted: `.importing/` is ignored by Hub and can be cleaned up on next ingest

If the chapter path already exists and user confirms overwrite: back up existing to `.backup-{date}/` before promoting new import.

---

## 4. Brain Directory Structure

```
Brain/
├── registry.md                          # Master index of all tracked material
├── brain.lock                           # Advisory lock (PID + timestamp, deleted on clean exit)
├── {Subject}/
│   ├── {Course-Professor}/
│   │   ├── {Chapter}/
│   │   │   ├── progress.md              # Unit completion status for this chapter
│   │   │   ├── unit-index.md            # Unit manifest (titles, headings, key terms, word counts)
│   │   │   ├── source/                  # Original uploaded files (preserved)
│   │   │   │   ├── lecture-slides.pdf
│   │   │   │   └── chapter-notes.pptx
│   │   │   ├── units/                   # Converted learning units
│   │   │   │   ├── 01-introduction.md
│   │   │   │   ├── 02-core-concepts.md
│   │   │   │   └── 03-applications.md
│   │   │   ├── active-session.md         # Mid-unit resume state (deleted on clean exit)
│   │   │   ├── sessions/                # Completed session logs
│   │   │   │   ├── session-2026-05-16.md
│   │   │   │   └── session-2026-05-18.md
│   │   │   └── tests/                   # Test results
│   │   │       ├── test-2026-05-18.md
│   │   │       └── test-2026-05-20.md
│   │   └── goals.md                     # Active quiz/exam goals for this course
│   └── ...
└── ...
```

**Naming conventions:**
- Subject: Title case, no abbreviation (`Marketing`, `Financial Accounting`)
- Course-Professor: Hyphenated (`Principles-of-Marketing-Dr-Ahmed`)
- Chapter: Slug-case (`ch01-introduction-to-marketing`)
- Units: Zero-padded sequential (`01-topic-name.md`)

---

## 5. Component Designs (v1)

### 5.1 Hub (`/study`)

**Responsibility:** Entry point, state reader, router.

**Flow:**
1. Read `registry.md` to list all tracked subjects/chapters.
2. Read `goals.md` files to find active quiz/exam deadlines.
3. Present dashboard:
   - Active goals sorted by deadline (nearest first)
   - Per-goal progress summary (X of Y units complete, last session date)
   - Quick actions: "Continue studying [Chapter]", "Start new chapter", "Take a test"
4. Route to the appropriate spoke based on user selection.

**v1 scope:** Simple text-based dashboard. No fancy formatting. Reads files, presents status, asks what to do.

### 5.2 Ingest Spoke

**Responsibility:** File conversion and unit decomposition.

**Trigger:** User says "I want to study [files]" or Hub routes to ingest for new material.

**Flow:**
1. **Classify:** Prompt for subject, course/professor, chapter name. Propose from file names if possible. User confirms.
2. **Acquire lock:** Write `brain.lock` via advisory locking protocol (§3.4).
3. **Stage (all writes go to `.importing/` directory):**
   a. **Convert** each file (one at a time, sequentially):
      - PDF → Convert with Microsoft MarkItDown first to preserve Markdown structure; fall back to the built-in PDF parser if needed
      - PPTX → Convert with Microsoft MarkItDown first for slide Markdown; fall back to the built-in PPTX parser if needed
      - Run extraction quality gate after each file
      - **If any file fails extraction:** abort entire import. Report which file failed and why. Do NOT continue with remaining files — this prevents chapters with silently missing material. User may retry with the failed file removed (explicit confirmation required).
      - Output: Concatenated Markdown per source → `.importing/converted.md`
   b. **Decompose** into self-contained learning units:
      - Target: 1 unit = ~10-15 minutes of study time
      - Boundaries: Topic shifts, section breaks, concept clusters
      - Output: Numbered unit files → `.importing/units/`
   c. **Generate** `unit-index.md` → `.importing/unit-index.md`
   d. **Create** `progress.md` with all units as `pending` → `.importing/progress.md`
   e. **Copy** source files → `.importing/source/`
4. **Validate:** All limits (unit count ≤ 30, unit size ≤ 50KB, extraction quality). If any fail → abort, leave `.importing/` for cleanup.
5. **Promote:** If chapter path exists and user confirmed overwrite → back up to `.backup-{date}/`. Move `.importing/` contents to final locations atomically.
6. **Register:** Update `registry.md` (this is the last step — makes chapter visible to Hub).
7. **Goal prompt:** "Is there an upcoming quiz or exam?" If yes → create `goals.md` (written after successful promotion, not staged).
8. **Release lock.** Delete `brain.lock`.
9. **Present roadmap:** Show unit list with estimated study time.

**Extraction quality gate:**
After conversion, before decomposition, validate:
- Extracted text must be > 100 words per source file (rejects image-only PDFs AND image-only PPTX)
- If a PPTX produces < 50 words per slide on average, warn: "This deck appears to be mostly images. Text-only extraction may be incomplete."
- If extraction fails quality gate: reject the file, do not create units or progress entries

**Unit index generation:**
After decomposition, write `unit-index.md` containing per-unit: slug, title, H2/H3 headings list, key terms (extracted from content), word count, source file reference. This index is consumed by Test spoke for context-bounded question generation.

**v1 constraints:**
- No OCR, no image extraction (text-only from PDFs and PPTX)
- No multi-file synthesis (each file processed independently)
- No smart reorganization (preserve source structure, just clean it up)
- Basic decomposition by document sections/headings (not cognitive-load-based)

### 5.3 Learn Spoke

**Responsibility:** Interactive teaching with checkpoint questions.

**Trigger:** User selects "Continue studying" from Hub, or directly asks to study a specific chapter.

**Flow:**
1. **Load state:** Read `progress.md` to find the next incomplete unit.
2. **Load unit:** Read the unit Markdown file.
3. **Teach:** For the current unit:
   a. **Explain** the content — clear summary of key concepts, using source material terminology. Do not invent jargon. Do not diverge from what the material says.
   b. **Checkpoint questions** (2-4 per unit):
      - Format matches content type:
        - Conceptual content → definition/explanation questions
        - Analytical content → scenario/application questions
        - Problem-solving content → calculation/process questions
      - Mix of formats: multiple choice, short answer, true/false
   c. **Evaluate responses:**
      - Correct: Acknowledge, move forward.
      - Incorrect: Explain the error specifically. Give one more try. If still wrong, explain fully and move on — don't loop endlessly.
   d. **Mark unit status** in `progress.md`:
      - `complete` — passed checkpoints
      - `needs-review` — struggled but moved on (tag specific concepts)
4. **Session boundary:** After each unit, ask: "Continue to the next unit, or stop for today?"
5. **Save session log:** Write `sessions/session-{YYYYMMDD}-{HHMMSS}.md` with units covered, time spent, concepts flagged.

**v1 constraints:**
- No bridging to prior knowledge from Brain history
- No adaptive difficulty adjustment
- No time tracking per concept
- Questions generated fresh each time (no question bank persistence)

### 5.4 Test Spoke

**Responsibility:** Comprehensive assessment across all units in a chapter.

**Trigger:** User selects "Take a test" from Hub, or all units marked complete.

**Flow:**
1. **Load chapter index:** Read `unit-index.md` (sole planning source — contains unit titles, headings, key terms, word counts). Read `progress.md` for statuses and flagged concepts only. Build a question plan from `unit-index.md` without loading full unit content.
2. **Generate test — Pass 1 (Dress Rehearsal):**
   - Cover all units: minimum 2 questions per unit, scaled by unit word count
   - Total questions: 2 per unit minimum (e.g., 30 units = 60 questions). No arbitrary cap.
   - Mixed format: multiple choice, short answer, scenario-based, true/false
   - Timed feel (suggest time target, don't enforce)
3. **Score and review:**
   - Present score as percentage and per-unit breakdown
   - For each wrong answer: show correct answer with explanation
   - Flag units where score < 70% as `needs-review`
4. **Pass 2 (Remediation) — only if needed:**
   - Triggered if overall score < 80% or any unit scores < 70%
   - Targets only weak units
   - 5-10 focused questions on flagged concepts
   - After Pass 2, update final scores
5. **Save results:** Write `tests/test-{YYYYMMDD}-{HHMMSS}.md` with:
   - Overall score
   - Per-unit scores
   - Per-question breakdown (question, answer given, correct answer, unit reference)
   - Concepts still flagged as weak
6. **Update progress:** Append test entry to Tests section of `progress.md` (date, scores). Update unit statuses based on test results (units scoring < 70% → `needs-review`). Update `goals.md` if this test relates to an active goal. Do NOT write a chapter-level "tested" status — progress.md tracks unit-level status only.

**v1 constraints:**
- Generic exam format only (no professor-specific patterns)
- No exam paper ingestion for pattern learning
- No spaced repetition or review scheduling
- Questions generated fresh (no bank)

### 5.5 Brain Save

Brain save is not a separate spoke — it is behavior distributed across all spokes. Every spoke writes its outputs to the Brain directory structure defined in Section 4.

**What gets saved:**
- Ingest: source files, converted units, progress.md, registry.md entry, goals.md
- Learn: updated progress.md, session logs
- Test: test results, updated progress.md

**What does NOT get saved in v1:**
- Concept maps
- Cross-chapter knowledge graphs
- Flashcard decks
- Confidence scores

---

## 6. Session Continuity

### 6.1 Goal-Bound vs. Unguided Sessions

Study sessions operate in two modes:

**Goal-bound (recommended):** The user has an upcoming quiz or exam. Ingest prompts for goal details during setup. Goals provide deadline tracking, cross-chapter progress views, and urgency-based prioritization in the Hub dashboard.

**Unguided:** The user just wants to study material without a specific deadline. The system works identically — units, checkpoints, tests, progress — but the Hub displays chapter-level progress only, with no deadline or cross-chapter aggregation. The user can add a goal later at any time.

Ingest always prompts: "Is there an upcoming quiz or exam for this material?" If yes, create a goal. If no, proceed without one. Design Principle #2 (Event-Driven Studying) means goals are the intended workflow, but forcing them would violate Design Principle #3 (no overhead).

```markdown
# Goals — Principles-of-Marketing-Dr-Ahmed

## Midterm Exam
- **Date:** 2026-06-01
- **Chapters:** ch01-introduction, ch02-market-research, ch03-consumer-behavior
- **Status:** in-progress
- **Notes:** Focus on market research methods
```

Goal progress is computed from `progress.md` and `tests/` files on read — not persisted in `goals.md`.

Goals stay active until:
- The user marks the exam as passed/done
- The user explicitly closes the goal
- (Goals never auto-close — the user controls lifecycle)

### 6.2 Mid-Unit Resume State

When the user exits mid-unit (closes the session during a checkpoint or explanation), the Learn spoke writes `active-session.md`:

```markdown
# Active Session — ch01-introduction

- **Unit:** 02-marketing-mix
- **Phase:** checkpoint
- **Checkpoint index:** 2 of 4
- **Attempts on current question:** 1
- **Questions answered:** [1: correct, 2: pending]
- **Flagged so far:** 4Ps definition
- **Timestamp:** 2026-05-16T14:30:00
```

On next session start, if `active-session.md` exists:
1. Learn spoke loads the unit and checkpoint state
2. Resumes at the exact question (not the start of the unit)
3. After the unit is completed or the session ends cleanly, `active-session.md` is deleted

If the user explicitly says "start over" or "skip this unit," delete `active-session.md` and proceed from the next pending unit.

### 6.3 Clean Resume

When the user returns and says `/study`:
1. Hub reads all `goals.md` files and scans for `active-session.md` files
2. If an active session exists: "Welcome back. You were in the middle of Unit 2 — The Marketing Mix. Resume?"
3. If no active session: identifies the most urgent active goal (nearest deadline) or most recently studied chapter (unguided mode)
4. Shows: "Your Marketing midterm is in 16 days. Next up: Unit 4 of Chapter 1. Continue?"
5. One confirmation → Learn spoke loads exact position. No re-setup, no overhead.

---

## 7. Scope Boundaries

### In scope for v1:
- Single-user, local file system
- PDF and PPTX input formats (text-extractable only)
- Text extraction only (no images, no OCR)
- English language content
- Business studies domain (but no domain-specific logic — the skill is domain-agnostic in implementation)
- File-based state (Markdown files, no external dependencies)

### Hard v1 limits:
- Maximum 10 files per ingest operation
- Maximum 200 pages/slides per source file
- Maximum 30 units per chapter
- Maximum 50KB Markdown per unit file
- Encrypted PDFs: rejected with "decrypt before ingesting" message
- Scanned/image-only PDFs: rejected with "text-extractable PDFs only" message
- Duplicate import (same chapter path already exists): warn and require explicit overwrite confirmation
- Manually edited Brain files: spokes read as-is; malformed files trigger repair prompt, never silent corruption

### Explicitly out of scope for v1:
- Multi-user / collaborative features
- Cloud storage integration
- Image/diagram extraction or analysis
- Spaced repetition / review scheduling
- Flashcard generation
- Confidence scoring
- Professor/exam pattern learning
- Subject-adapted teaching pedagogy
- Time tracking per concept
- Cross-chapter knowledge bridging

---

## 8. Risk Register

| Risk | Severity | Mitigation |
|------|----------|------------|
| Context limits with large file sets | HIGH | Two-phase architecture + hard per-spoke context bounds (50KB unit cap, indexed Test generation) |
| PDF extraction quality varies wildly | MEDIUM | v1 accepts text-only; user can manually fix converted units |
| Checkpoint questions too easy/repetitive | MEDIUM | Mix formats; use source material for distractors |
| Brain folder structure gets messy over time | LOW | Strict naming conventions; registry.md as index |
| Mid-unit session loss | MEDIUM | `active-session.md` persists checkpoint state; cleaned on completion |
| Concurrent sessions corrupt state | HIGH | Advisory `brain.lock` + atomic temp-file-rename writes |
| Ingest interrupted mid-conversion | HIGH | Transactional staging (`.importing/` dir) with atomic promotion |
| Image-only PPTX produces empty content | MEDIUM | Extraction quality gate: min 100 words per file, warn on sparse slides |
| User abandons setup before reaching learning | HIGH | 2-minute setup rule (Design Principle #3) |
| Unbounded file input | MEDIUM | Hard limits: 10 files, 200 pages, 30 units; exceeded = reject with suggestion |
| Explanations diverge from professor's framing | MEDIUM | Stick to source material terminology exclusively |

---

## 9. Success Criteria

The v1 is successful if a user can:

1. Drop a PDF or PPTX file and have it converted to study units in under 2 minutes of interaction
2. Study through all units in a chapter with checkpoint questions after each unit
3. Take a comprehensive test and see per-unit score breakdown
4. Close the session, return days later, and resume at the exact point they left off
5. Track progress toward a specific exam across multiple chapters

Each criterion maps to a testable acceptance scenario in the Spec document.
