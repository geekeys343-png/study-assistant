# Study Assistant Skill — Specification (v1)

**Status:** Hardening — Spec R1 integrated
**Date:** 2026-05-16
**Depends on:** Design Overview v1

---

## 1. System Identity

**Skill name:** `/study`
**Type:** Claude Code skill (hub + spoke sub-skills)
**Runtime:** Claude Code CLI session, local file system
**Dependencies:** None beyond Claude Code and standard file system access

---

## 2. Glossary

| Term | Definition |
|------|-----------|
| **Brain** | Root directory where all study data is persisted. Default: `./Brain/` relative to working directory. |
| **Hub** | The `/study` entry point skill that reads state and routes to spokes. |
| **Spoke** | An independent sub-skill responsible for one workflow phase (Ingest, Learn, Test). |
| **Unit** | A self-contained learning chunk extracted from source material. Target: ~10-15 min study time. |
| **Goal** | A specific quiz/exam event that anchors a study effort. Has a date and chapter list. |
| **Session** | A single continuous interaction with the Learn or Test spoke. |
| **Registry** | `registry.md` — master index of all subjects, courses, and chapters in the Brain. |
| **Progress** | `progress.md` — per-chapter tracking file listing unit status and scores. |
| **Active Session** | `active-session.md` — mid-unit checkpoint state for resume. Deleted on clean session end. |
| **Goal-bound mode** | Study mode tied to a specific quiz/exam with deadline tracking. |
| **Unguided mode** | Study mode without a deadline. Same learning mechanics, no cross-chapter aggregation. |

---

## 3. Data Contracts

### 3.1 registry.md

```markdown
# Study Registry

## Marketing / Principles-of-Marketing-Dr-Ahmed
- **Chapters:** ch01-introduction, ch02-market-research
- **Added:** 2026-05-16
- **Last session:** 2026-05-18

## Financial Accounting / Intermediate-Accounting-Dr-Salem
- **Chapters:** ch01-balance-sheet, ch02-income-statement
- **Added:** 2026-05-10
- **Last session:** 2026-05-15
```

**Schema rules:**
- H2 = `{Subject} / {Course-Professor}`
- Bullet list per entry: Chapters (comma-separated slugs), Added (date), Last session (date)
- Hub reads this on every `/study` invocation
- Ingest spoke appends new entries; Hub updates `Last session`

### 3.2 progress.md

```markdown
# Progress — ch01-introduction

## Units
- [x] 01-what-is-marketing — complete — 2026-05-16 — score: 4/4
- [ ] 02-marketing-mix — needs-review — 2026-05-16 — flagged: 4Ps definition
- [ ] 03-market-environment — pending
- [ ] 04-customer-value — pending

## Summary
- Total units: 4
- Complete: 1
- Needs review: 1
- Pending: 2
- Last session: 2026-05-16

## Tests
- 2026-05-18 — Dress rehearsal: 72% — Remediation: 85%
```

**Schema rules:**
- H1 = `Progress — {chapter-slug}`
- Checkbox list: `[x]` or `[ ]` + unit slug + status enum + date + optional score or flags
- Status enum: `pending` | `in-progress` | `complete` | `needs-review` | `error`
- `needs-review` MUST include `flagged:` with specific concept(s)
- `error` MUST include `reason:` (e.g., "unit file missing"). Error units are skipped by Learn, excluded from Test, and not counted in progress summaries.
- **Status transitions:**
  - `pending` → `in-progress` (Learn starts unit) → `complete` | `needs-review` (Learn finishes unit)
  - `needs-review` → `in-progress` (Learn re-studies) → `complete` | `needs-review`
  - `complete` → `needs-review` (Test scores < 70% on this unit)
  - Any → `error` (unit file missing, corrupt, etc.)
  - `error` → `pending` (user fixes issue, Learn validates unit exists and resets)
  - Stale `in-progress` (active-session.md missing): Learn resets to `pending` on next load
- Summary section: computed counts (Hub/Learn recalculate on read — these are convenience, not authoritative)
- Tests section: dated entries with pass scores

### 3.3 goals.md

```markdown
# Goals — Principles-of-Marketing-Dr-Ahmed

## Midterm Exam
- **Date:** 2026-06-01
- **Chapters:** ch01-introduction, ch02-market-research, ch03-consumer-behavior
- **Status:** in-progress
- **Notes:** Focus on market research methods

## Quiz 3
- **Date:** 2026-05-20
- **Chapters:** ch02-market-research
- **Status:** active
- **Notes:** Short quiz, 15 minutes
```

**Schema rules:**
- H1 = `Goals — {Course-Professor}`
- H2 = Goal name (user-provided)
- Required fields: Date, Chapters, Status
- Status enum: `active` | `in-progress` | `completed` | `closed`
- Goals never auto-transition. User explicitly changes status.
- **Chapter reference validation:** On goal create and Hub read, validate that all referenced chapter slugs exist in registry.md and on disk. If a referenced chapter is missing: surface as "Goal references missing chapter [slug]" and offer remove/relink actions.
- File lives at `Brain/{Subject}/{Course-Professor}/goals.md`

### 3.4 sessions/session-{YYYYMMDD}-{HHMMSS}.md

```markdown
# Session Log — 2026-05-16

- **Goal:** Midterm Exam — Marketing Principles
- **Chapter:** ch01-introduction
- **Duration:** ~25 minutes
- **Units covered:** 01-what-is-marketing (complete), 02-marketing-mix (needs-review)
- **Concepts flagged:** 4Ps definition — confused product vs. place
- **Checkpoint scores:** Unit 01: 4/4, Unit 02: 2/4
- **Next up:** 03-market-environment
```

**Schema rules:**
- One file per session per chapter
- If a session spans multiple chapters, one file per chapter
- Written by Learn spoke at session end
- Read by Hub for "last session" display

### 3.5 Unit Files (units/*.md)

```markdown
# Unit 02 — The Marketing Mix

## Source
- File: lecture-slides.pdf
- Slides: 15-28

## Content

[Extracted and lightly reformatted content from source material]

### The Four Ps
...

### Product Decisions
...

## Key Terms
- Marketing Mix: ...
- Product: ...
```

**Schema rules:**
- H1 = `Unit {NN} — {Title}`
- Source section: attribution to original file and location
- Content section: the actual learning material
- Key Terms section (optional): extracted from content if present in source
- Units are immutable after Ingest creates them. Learn spoke reads, never writes.

### 3.6 tests/test-{YYYYMMDD}-{HHMMSS}.md

```markdown
# Test Results — ch01-introduction — 2026-05-18

## Pass 1 — Dress Rehearsal
- **Score:** 14/20 (70%)
- **Time:** ~18 minutes
- **Per-unit breakdown:**
  - 01-what-is-marketing: 5/5 (100%)
  - 02-marketing-mix: 3/5 (60%) *
  - 03-market-environment: 4/5 (80%)
  - 04-customer-value: 2/5 (40%) *

### Question Detail
1. [MC] What is the primary goal of marketing? → **Correct** (Unit 01)
2. [SA] Name the 4Ps → **Incorrect** — wrote "Product, Price, Place, People" — correct: "Product, Price, Place, Promotion" (Unit 02)
...

## Pass 2 — Remediation
- **Scope:** Units 02, 04 (scored < 70%)
- **Score:** 7/8 (87.5%)
- **Per-unit breakdown:**
  - 02-marketing-mix: 4/4 (100%)
  - 04-customer-value: 3/4 (75%)

## Final Assessment
- **Adjusted score:** 85%
- **Weak areas remaining:** Customer value proposition definition
- **Recommendation:** Review Unit 04 before exam
```

**Schema rules:**
- H1 = `Test Results — {chapter-slug} — {date}`
- Pass 1 always runs. Pass 2 only if triggered (overall < 80% OR any unit < 70%)
- Question detail: format tag [MC/SA/TF/SC], question text, result, unit reference
- Final assessment: adjusted score, remaining weak areas, recommendation
- Written by Test spoke. Read by Hub and Learn spoke (to inform future review priorities).

### 3.7 active-session.md

```markdown
# Active Session — ch01-introduction

- **Unit:** 02-marketing-mix
- **Phase:** checkpoint
- **Checkpoint index:** 2 of 4
- **Attempts on current question:** 1
- **Flagged so far:** 4Ps definition
- **Timestamp:** 2026-05-16T14:30:00

## Checkpoint Questions
1. [MC] What are the four components of the marketing mix? | A) Product, Price, Place, Promotion | B) Product, Price, Place, People | C) Product, Pricing, Positioning, Promotion | D) Product, Price, Platform, Promotion | **Answer: A** | **Status: correct**
2. [SA] Define "product" in marketing terms. | **Answer: A good, service, or idea offered to satisfy needs** | **Status: pending**
3. [TF] Place refers only to physical store locations. | **Answer: False** | **Status: unanswered**
4. [MC] Which P covers advertising and sales? | A) Product | B) Price | C) Promotion | D) Place | **Answer: C** | **Status: unanswered**
```

**Schema rules:**
- H1 = `Active Session — {chapter-slug}`
- Required fields: Unit (slug), Phase (explain | checkpoint | evaluate), Checkpoint index, Timestamp
- **Checkpoint Questions section:** persists the full generated question set with format tag, question text, answer options (if MC), expected answer, and per-question status (correct | incorrect | pending | unanswered). This enables deterministic resume at the exact question.
- Phase enum: `explain` | `checkpoint` | `evaluate`
- Written by Learn spoke on every phase transition (not just session end)
- Read by Hub (to detect interrupted sessions) and Learn spoke (to resume)
- **Lifecycle:** Created when Learn spoke starts a unit. Updated on each phase transition. DELETED when: (a) unit completes successfully, (b) user explicitly says "start over" or "skip", (c) session ends at a clean unit boundary
- If `active-session.md` exists when Hub loads, it means the previous session was interrupted mid-unit
- File lives at `Brain/{Subject}/{Course-Professor}/{Chapter}/active-session.md`

### 3.8 unit-index.md

```markdown
# Unit Index — ch01-introduction

| # | Slug | Title | Headings | Key Terms | Words | Source |
|---|------|-------|----------|-----------|-------|--------|
| 01 | 01-what-is-marketing | What is Marketing | Marketing Definition, Evolution of Marketing | marketing, exchange, value proposition | 1240 | lecture-slides.pdf:1-14 |
| 02 | 02-marketing-mix | The Marketing Mix | The Four Ps, Product Decisions, Pricing | marketing mix, 4Ps, product, price, place, promotion | 1850 | lecture-slides.pdf:15-28 |
| 03 | 03-market-environment | The Market Environment | Macro Environment, Micro Environment | PESTEL, competitive forces, market structure | 980 | lecture-slides.pdf:29-38 |
```

**Schema rules:**
- H1 = `Unit Index — {chapter-slug}`
- Pipe-separated table with columns: #, Slug, Title, Headings (comma-separated H2/H3), Key Terms (comma-separated), Words (count), Source (file:location)
- Written by Ingest spoke at decomposition time (alongside unit files)
- Read by Test spoke for context-bounded question generation (loads this instead of full units for planning)
- Read by Hub for dashboard summary
- Immutable after Ingest creates it (unless chapter is re-imported)

### 3.9 brain.lock

```markdown
# Brain Lock

- **Spoke:** learn
- **PID:** 12345
- **Chapter:** ch01-introduction
- **Timestamp:** 2026-05-16T14:30:00
```

**Schema rules:**
- Written by any spoke before performing write operations
- Read by all spokes before acquiring the lock
- If lock exists and timestamp < 5 minutes old: refuse to proceed
- If lock exists and timestamp >= 5 minutes old: treat as stale, overwrite with own lock
- DELETED on clean spoke exit
- File lives at `Brain/brain.lock`

---

## 4. Spoke Specifications

### 4.1 Hub Specification

**Entry:** User types `/study` or starts a conversation in the study assistant working directory.

**Behavior matrix:**

| State | Hub Action |
|-------|-----------|
| Brain empty (no registry.md) | Welcome message + prompt: "Drop your study files to get started" |
| Active session exists (active-session.md) | Prioritize: "You were mid-unit on [X]. Resume?" |
| Has active goals | Show goals sorted by deadline, progress per goal, quick actions |
| No active goals but has chapters (unguided) | Show chapters with progress, suggest creating a goal |
| User says "study [chapter]" | Route to Learn spoke with chapter context |
| User says "test [chapter]" | Route to Test spoke with chapter context |
| User drops files | Route to Ingest spoke |
| User says "new goal" | Prompt for goal details, write goals.md |

**Output format:** Plain text dashboard. No tables wider than 80 characters. No emoji. Example:

```
Study Assistant
===============

Upcoming: Marketing Midterm — June 1 (16 days)
  ch01-introduction    [###-------] 3/7 units  — last studied May 16
  ch02-market-research [----------] not started
  ch03-consumer-behav. [----------] not started

What would you like to do?
  1. Continue ch01-introduction (Unit 04 — Customer Value)
  2. Start ch02-market-research
  3. Take a test on ch01-introduction
  4. Add new study material
  5. Manage goals
```

### 4.2 Ingest Spoke Specification

**Entry:** Hub routes after file detection or user explicitly requests ingestion.

**Input validation:**
- Accepted: `.pdf`, `.pptx` files (text-extractable only)
- Rejected: all other formats (inform user of accepted formats)
- Rejected: encrypted PDFs ("decrypt before ingesting"), scanned/image-only PDFs ("text-extractable PDFs only")
- Hard limits: max 10 files per ingest, max 200 pages/slides per file
- Duplicate detection: if chapter path already exists in Brain, warn and require explicit overwrite confirmation
- If decomposition would produce > 30 units: reject with "split source into smaller chapters"

**Classification prompt:**

```
I see you've uploaded: {file_list}

What subject is this for?
> [user types: Marketing]

What course and professor?
> [user types: Principles of Marketing - Dr. Ahmed]

What chapter or topic?
> [user types: Chapter 1 - Introduction to Marketing]
```

If files have obvious naming patterns (e.g., `MKT301_Ch1_Slides.pdf`), propose classification and ask for confirmation instead of open prompting.

**Goal prompt (after classification):**
```
Is there an upcoming quiz or exam for this material?
> [yes → prompt for goal name, date, chapters → create goals.md]
> [no → proceed in unguided mode, no goals.md created]
```

**Conversion rules:**
- Preserve heading hierarchy from source
- Preserve tables (convert to Markdown tables)
- Preserve lists (bulleted and numbered)
- Strip formatting artifacts (page numbers, headers/footers, slide numbers)
- Concatenate multi-file output into one working document before decomposition
- Encoding: UTF-8, LF line endings

**Extraction quality gate (post-conversion, pre-decomposition):**
- Total extracted text must be > 100 words per source file
- If PPTX produces < 50 words per slide on average: warn user, offer to abort
- Failure: reject file, do not create units or progress entries for it
- This catches image-only PDFs (already rejected) AND image-only PPTX decks

**Decomposition rules:**
- Split on H2 boundaries in the converted Markdown by default
- If H2 sections are too large (> 2000 words), split on H3 boundaries within them
- If no heading structure exists, split every ~1500 words at paragraph boundaries
- Each unit file includes source attribution (file name, approximate location)
- Zero-pad unit numbers: `01-`, `02-`, etc.
- After decomposition: generate `unit-index.md` with slug, title, headings, key terms, word count, source ref

**Transactional staging:**
All ingest writes go to `Brain/{path}/.importing/` first:
1. Convert → write units to `.importing/units/`
2. Generate `unit-index.md` → write to `.importing/`
3. Validate all limits (unit count, unit sizes, extraction quality)
4. If all pass: promote `.importing/` contents to final locations
5. If chapter path already exists and user confirmed overwrite: back up to `.backup-{date}/` first
6. Update `registry.md` as final step (makes the chapter visible to Hub)
7. If interrupted: `.importing/` is ignored by Hub; cleaned up on next ingest attempt

**Completion criteria:**
- All source files copied to `source/`
- All unit files written to `units/`
- `unit-index.md` written with all unit metadata
- `progress.md` created with all units listed as `pending`
- `registry.md` updated (or created if first chapter)
- User shown unit roadmap with count and estimated study time

### 4.3 Learn Spoke Specification

**Entry:** Hub routes with chapter context, or user directly requests study session.

**Session initialization:**
1. Check for `active-session.md` in the chapter directory
2. If active session exists: load the interrupted unit and checkpoint state, offer to resume at exact position
3. If no active session: read `progress.md`, find first unit with status `pending` or `needs-review`
4. If `needs-review`: acknowledge the flagged concepts, offer quick review before continuing
5. Read the unit file

**Active session management:**
- On entering a unit: create `active-session.md` with phase=explain, checkpoint_index=0
- On each phase transition: update `active-session.md`
- On unit completion (clean boundary): DELETE `active-session.md`
- On user saying "stop for today" at a unit boundary: DELETE `active-session.md` (clean exit)
- On user saying "stop for today" mid-unit: KEEP `active-session.md` (interrupted exit)

**Teaching cycle (per unit):**

```
Phase 1: EXPLAIN (no interaction)
  - Summarize the unit's key concepts in 2-4 paragraphs
  - Use terminology from the source material exactly
  - Do not introduce concepts not in the unit file
  - Do not reference other units or external knowledge

Phase 2: CHECKPOINT (interactive)
  - Generate 2-4 questions based on unit content
  - At least 2 different formats per checkpoint set
  - Questions must be answerable from the unit content alone
  - Present one question at a time, wait for response

Phase 3: EVALUATE (per question)
  - Correct: brief confirmation, move to next question
  - Incorrect (first attempt): specific hint, allow retry
  - Incorrect (second attempt): full explanation with source reference, move on
  - Track: questions attempted, correct on first try, correct on retry, incorrect

Phase 4: UNIT WRAP
  - If all questions correct on first try: mark "complete"
  - If any questions needed retry or were incorrect: mark "needs-review" with flagged concepts
  - Update progress.md immediately (not at session end)
  - Ask: "Ready for the next unit, or stop here for today?"
```

**Session end:**
- Write session log to `sessions/session-{date}.md`
- Report: units covered, overall performance, flagged concepts, what's next

**Constraint: Source fidelity**
The Learn spoke MUST NOT:
- Introduce information not present in the unit file
- Use different terminology than the source material
- Provide examples not derived from the source content
- Contradict the source material, even if the source is arguably wrong

If the source material is ambiguous, flag it to the user rather than interpreting.

### 4.4 Test Spoke Specification

**Entry:** Hub routes with chapter context, or user directly requests a test.

**Pre-conditions:**
- At least 3 units must be `complete` or `needs-review` (testing 1-2 units is a checkpoint, not a test)
- If pre-condition not met: inform user and suggest continuing with Learn spoke

**Context-bounded test generation:**
The Test spoke MUST NOT load all unit files simultaneously. Instead:
1. Read `unit-index.md` (sole planning source — contains unit titles, headings, key terms, word counts)
2. Read `progress.md` for unit statuses and flagged concepts only (not for content planning)
3. Generate a question plan from `unit-index.md`
4. For questions requiring detailed source verification, load the specific unit file on demand
5. Unload unit content after generating its questions before loading the next

**Test generation rules — Pass 1:**
- Question count: minimum 2 per unit, scaled by word count from `unit-index.md`. Maximum 80 questions total. If > 80, cap at 80 and sample proportionally across units (every unit gets at least 2).
- Format distribution: ~40% multiple choice, ~30% short answer, ~20% scenario/application, ~10% true/false
- Coverage: every unit must have at least 2 questions
- Difficulty: mix of recall (40%), application (40%), analysis (20%)
- All questions must be answerable from the unit content
- Present all questions at once (simulating exam conditions), or one at a time based on user preference

**Scoring:**
- Each question worth 1 point (no partial credit in v1)
- Per-unit score: correct / total for that unit's questions
- Overall score: total correct / total questions as percentage

**Pass 2 trigger:** Overall < 80% OR any unit < 70%

**Test generation rules — Pass 2:**
- Targets only units scoring < 70%
- 3-5 questions per targeted unit
- Questions must be DIFFERENT from Pass 1 (not rephrased — different aspects of the same concepts)
- Focus on the specific concepts that were missed

**Post-test:**
- Write test results file
- Update progress.md unit statuses based on test performance
- If goal exists: update goal progress display
- Recommend next action (review weak units, move to next chapter, etc.)

---

## 5. Interaction Contracts

### 5.1 Spoke Independence

Spokes MUST NOT:
- Call each other directly
- Share in-memory state
- Assume they run in the same conversation session
- Read files outside their designated scope (see §3 for which spoke reads which files)

Spokes communicate ONLY through:
- Brain file system (read/write Markdown files)
- Hub routing (Hub passes context to spoke on entry)

### 5.2 Advisory Locking and Atomic Writes

**brain.lock:** Before any write operation, a spoke must:
1. Attempt atomic exclusive-create of `Brain/brain.lock` (use `fs.writeFile` with `wx` flag — fails if file exists)
2. If create succeeds → lock acquired, proceed with writes
3. If create fails (file exists) → read lock, check timestamp:
   a. If < 5 minutes old → refuse with "Another study session is active for [chapter]"
   b. If >= 5 minutes old → treat as stale, delete and re-acquire (exclusive-create again)
   c. If re-acquire also fails → refuse (another session just claimed it)
4. Before deleting lock on clean exit → verify owner matches (check PID field)
5. On clean exit → delete lock only if owned by this session

**Atomic writes:** All state file updates (progress.md, registry.md, goals.md, active-session.md) use temp-file-then-rename:
1. Write new content to `{filename}.tmp`
2. Rename `{filename}.tmp` to `{filename}`
3. This is atomic on POSIX; best-effort on Windows (v1 accepts the small Windows race window)

**Corrupt state recovery:** If a file is found in an unexpected state (e.g., missing required sections), the spoke should:
1. Report the issue to the user
2. Offer to repair the file (re-create missing sections with defaults)
3. NOT silently continue with corrupt state

### 5.3 Error Handling

| Error | Spoke | Response |
|-------|-------|----------|
| PDF extraction fails | Ingest | Abort entire import. Report which file failed and why. Do not continue with remaining files. User must retry without the failed file (explicit confirmation). |
| PPTX extraction fails | Ingest | Same as PDF — abort entire import. |
| progress.md missing | Learn | Create fresh progress.md from unit file listing |
| Unit file missing | Learn | Report missing file, skip to next unit, mark as `error` in progress |
| All units complete, user asks to study | Learn | Suggest Test spoke, or offer to re-study flagged units |
| Test attempted with < 3 units complete | Test | Inform user, redirect to Learn spoke |
| registry.md corrupt | Hub | Offer to rebuild from Brain directory scan |
| goals.md missing | Hub | Proceed in unguided mode; offer to create a goal |
| active-session.md stale (> 24h old) | Learn | Ask user: "resume interrupted session or start fresh?" |
| active-session.md references deleted unit | Learn | Delete active-session.md, start from progress.md |
| Encrypted PDF | Ingest | Reject: "Please decrypt this PDF before ingesting" |
| Image-only/scanned PDF | Ingest | Reject: "Text-extractable PDFs only — this appears to be scanned" |
| Chapter path already exists | Ingest | Warn + require explicit overwrite confirmation |
| Decomposition produces > 30 units | Ingest | Reject: "Too large — split source into smaller chapters" |
| unit-index.md missing | Test | Abort: "Chapter index missing — re-run Ingest to regenerate" |
| unit-index.md corrupt | Test | Abort: report specific parse error, suggest re-ingest |
| Lock acquisition fails (fresh lock) | All | Refuse all writes: "Another session is active. Close it first." |
| Lock acquisition fails (stale + re-acquire race) | All | Refuse: "Lock contention — try again in a moment" |
| Atomic write fails (rename) | All | Report error, leave .tmp file for manual recovery |
| .importing/ exists on ingest start | Ingest | Previous ingest was interrupted. Clean up .importing/ and proceed. |
| .backup-{date}/ creation fails | Ingest | Abort overwrite: "Cannot back up existing chapter. Check disk space." |
| Disk/permission error on any write | All | Report specific error, do not retry, release lock |

---

## 6. File System Assumptions

- **Working directory:** The Brain directory defaults to `./Brain/` relative to the Claude Code session working directory
- **Path separators:** Forward slashes in all Markdown references. Actual file operations use OS-appropriate paths.
- **File encoding:** UTF-8, no BOM
- **Line endings:** LF (Git normalizes)
- **Maximum path depth:** 6 levels (`Brain/Subject/Course/Chapter/units/file.md`)
- **File size limits:** No individual unit should exceed 50KB of Markdown (split further if needed during decomposition)

---

## 7. Acceptance Criteria

Each criterion has a unique ID for traceability.

| ID | Criterion | Tested by |
|----|-----------|-----------|
| AC-01 | User can ingest a PDF file and see converted Markdown units in the Brain directory | Ingest integration test |
| AC-02 | User can ingest a PPTX file and see converted Markdown units in the Brain directory | Ingest integration test |
| AC-03 | Ingest creates progress.md with all units listed as `pending` | Ingest state verification test |
| AC-04 | Ingest updates registry.md with new chapter entry | Ingest state verification test |
| AC-05 | Hub displays active goals sorted by deadline | Hub display test |
| AC-06 | Hub correctly identifies the next incomplete unit for a chapter | Hub routing test |
| AC-07 | Learn spoke explains a unit using only source material terminology | Learn fidelity test (manual) |
| AC-08 | Learn spoke generates 2-4 checkpoint questions per unit in mixed formats | Learn checkpoint test |
| AC-09 | Learn spoke correctly evaluates answers and allows one retry on incorrect | Learn evaluation test |
| AC-10 | Learn spoke updates progress.md immediately after each unit | Learn state verification test |
| AC-11 | Learn spoke writes session log at session end | Learn session log test |
| AC-12 | Test spoke generates proportional mixed-format questions covering all units | Test generation test |
| AC-13 | Test spoke triggers Pass 2 when overall < 80% or any unit < 70% | Test threshold test |
| AC-14 | Test spoke writes complete test results file with per-question breakdown | Test output test |
| AC-15 | Mid-unit resume: closing mid-checkpoint and re-opening lands at exact question | Active session resume test |
| AC-16 | Clean-boundary resume: closing between units and re-opening lands at next unit | Clean resume test |
| AC-17 | Goal lifecycle: user can create, progress, and close a goal | Goal lifecycle test |
| AC-18 | Unguided mode: studying without a goal works end-to-end | Unguided flow test |
| AC-19 | Multiple chapters can coexist in Brain without interference | Isolation test |
| AC-20 | Ingest rejects non-PDF/PPTX files with clear error message | Input validation test |
| AC-21 | Ingest rejects encrypted and scanned PDFs with specific messages | Input validation test |
| AC-22 | Ingest warns on duplicate chapter path and requires confirmation | Duplicate detection test |
| AC-23 | Hub handles empty Brain state gracefully (first-time user) | Empty state test |
| AC-24 | Test spoke generates questions without loading all units simultaneously | Context-bounded test |
| AC-25 | Advisory lock prevents concurrent spoke writes | Lock test |
| AC-26 | Interrupted ingest leaves .importing/ dir, Hub ignores it, next ingest cleans up | Transactional ingest test |
| AC-27 | Ingest creates unit-index.md with correct metadata for all units | Unit index test |
| AC-28 | Image-only PPTX rejected by extraction quality gate | Quality gate test |
| AC-29 | All state writes use atomic temp-file-rename pattern | Atomic write test |
| AC-30 | Multi-file ingest aborts entirely if any file fails extraction | Atomic ingest failure test |
| AC-31 | All file schemas match the contracts defined in §3 | Schema compliance test |

---

## 8. Non-Functional Requirements

| Requirement | Target | Rationale |
|-------------|--------|-----------|
| Setup-to-learning time | < 2 minutes | Design Principle #3 |
| Ingest processing time | < 60 seconds for a 50-slide deck | User patience threshold |
| Hub load time | < 5 seconds | Must feel instant |
| Unit file size | < 50KB Markdown | Context window budget for Learn spoke |
| Brain directory portability | Copy folder to new machine, resume works | No external state dependencies |
| Source fidelity | 0 introduced concepts not in source | User trusts material matches their course |
