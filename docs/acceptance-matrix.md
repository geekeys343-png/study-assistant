# Acceptance Traceability Matrix — AC-01 … AC-31

This is the **acceptance-gate artifact** for the Study Assistant skill (Spec
§7). Every acceptance criterion below maps to one or more **existing, passing**
tests, cited as `test-file::exact test name`. The full suite is green on the
committed single-fork `vitest.config.js` (`npm test` → **393 passed**, 0
failures, deterministic across ≥3 consecutive runs).

Two coverage classes:

- **E2E** — exercised by the integrated capstone flow in
  `tests/e2e.test.js` (one cohesive describe driving the REAL lib modules
  against the REAL `tests/fixtures/sample.pdf`, asserting real on-disk state).
- **Suite** — exercised by the focused per-task suite that owns that
  behaviour (the e2e deliberately does not re-prove every isolated edge case;
  it proves the integrated happy path + the integration-critical ACs).

Many ACs are covered by **both** (cited together). The e2e test name is, in
full:

> `tests/e2e.test.js::e2e — full Study Assistant flow (file drop → resume →
> test → schema sweep) > walks the complete flow through the REAL modules and
> asserts real on-disk state at every step`

— abbreviated below as **`e2e::full-flow`**.

---

| AC | Criterion | Covered by (`file::testname`) | Class |
|----|-----------|-------------------------------|-------|
| **AC-01** | Ingest a PDF → converted Markdown units in Brain | `e2e::full-flow` (Step 2: real `sample.pdf` → 4 unit files asserted on disk) · `tests/ingest.test.js::ingest PDF (AC-01, AC-03, AC-04, AC-27) > produces unit files, progress.md, unit-index.md, registry.md, source copy` | E2E + Suite |
| **AC-02** | Ingest a PPTX → converted Markdown units in Brain | `tests/ingest.test.js::ingest PPTX (AC-02) > produces unit files for a PPTX deck and copies the source` | Suite |
| **AC-03** | Ingest creates progress.md with all units `pending` | `e2e::full-flow` (Step 2: `parseProgress` 0 errors, all 4 units `pending`) · `tests/ingest.test.js::ingest PDF (AC-01, AC-03, AC-04, AC-27) > produces unit files, progress.md, unit-index.md, registry.md, source copy` | E2E + Suite |
| **AC-04** | Ingest updates registry.md with new chapter entry | `e2e::full-flow` (Step 2: `parseRegistry` 0 errors, chapter in entry, dates = injected) · `tests/ingest.test.js::ingest PDF (AC-01, AC-03, AC-04, AC-27) > produces unit files, progress.md, unit-index.md, registry.md, source copy` | E2E + Suite |
| **AC-05** | Hub displays active goals sorted by deadline | `e2e::full-flow` (Step 3: goals board, deadline-sorted order asserted) · `tests/hub.test.js::buildDashboard — active goals sorted by deadline (AC-05, AC-17) > goals sorted by deadline ascending; nearest deadline first` | E2E + Suite |
| **AC-06** | Hub identifies the next incomplete unit for a chapter | `e2e::full-flow` (Step 3: `cv.nextUnit === unit 1`; Step 6: next = the needs-review unit) · `tests/hub.test.js::parseIntent — routing decisions (AC-06) > "study ch01-introduction" → learn with chapter context` | E2E + Suite |
| **AC-07** | Learn explains a unit using only source-material terminology | `e2e::full-flow` (Step 4: `checkSourceFidelity` faithful→ok, foreign-term→flagged, against the REAL ingested unit file) · `tests/learn.test.js::source fidelity against a real ingested unit file (AC-07) > an explanation drawn from the real unit text passes the helper` · `tests/learn.test.js::checkSourceFidelity (AC-07 heuristic helper) > explanation with an injected non-source term → ok:false, term listed` | E2E + Suite |
| **AC-08** | Learn generates 2-4 checkpoint questions per unit in mixed formats | `e2e::full-flow` (Step 4: a fixed 4-question MC/SA/TF/SC set persisted + re-parsed per unit) · `tests/learn.test.js::active-session lifecycle: created → updated → deleted (AC-15/16) > startUnit creates active-session.md (phase=explain, q-set persisted) and sets unit in-progress` | E2E + Suite |
| **AC-09** | Learn evaluates answers and allows one retry on incorrect | `e2e::full-flow` (Step 4: unit-2 Q1 modeled incorrect→retry→correct via `recordQuestionStatus` with `attempts`) · `tests/learn.test.js::completeUnit outcome computation (AC-09, AC-10) > any retry/incorrect → needs-review + flagged concepts (REQUIRED by §3.2)` | E2E + Suite |
| **AC-10** | Learn updates progress.md immediately after each unit | `e2e::full-flow` (Step 4: progress.md re-parsed from disk RIGHT AFTER each `completeUnit`; later units still `pending`) · `tests/learn.test.js::progress.md updated immediately per unit, not batched (AC-10) > progress.md reflects unit 1 complete BEFORE unit 2 is started` | E2E + Suite |
| **AC-11** | Learn writes session log at session end | `e2e::full-flow` (Step 6: `sessions/session-*.md` written, `parseSessionLog` 0 errors) · `tests/learn.test.js::AC-16 — clean between-units resume > endSession at a clean boundary writes a session log with correct format` | E2E + Suite |
| **AC-12** | Test generates proportional mixed-format questions covering all units | `e2e::full-flow` (Step 7: `planTest` — every in-scope unit ≥2 questions, all 4 units in plan, format targets exposed) · `tests/test-spoke.test.js::Pass 1 plan — coverage & counts (Spec §4.4) > every in-scope unit gets ≥2 questions (coverage)` · `tests/test-spoke.test.js::Pass 1 plan — coverage & counts (Spec §4.4) > question count scales with word count from unit-index (more words ⇒ ≥ as many)` | E2E + Suite |
| **AC-13** | Test triggers Pass 2 when overall < 80% or any unit < 70% | `e2e::full-flow` (Step 7: deliberately-wrong unit-1 answers ⇒ `pass2Triggered`, `## Pass 2` section in file) · `tests/test-spoke.test.js::scoring & Pass-2 trigger (AC-12, AC-13) > Pass 2 triggered when ANY unit < 70% even if overall ≥ 80%` · `tests/test-spoke.test.js::scoring & Pass-2 trigger (AC-12, AC-13) > Pass 2 triggered when overall < 80% (all units ~ at/above 70 individually but overall low)` | E2E + Suite |
| **AC-14** | Test writes complete test results file with per-question breakdown | `e2e::full-flow` (Step 7: `tests/test-*.md` `parseTestResults` 0 errors, Pass 1 + Pass 2 + Question Detail + complete Final Assessment) · `tests/test-spoke.test.js::runTest — Pass 2 triggered path (Spec §3.2 / §4.4) > weak unit (<70%) ⇒ Pass 2 section written + complete→needs-review w/ non-empty flagged` | E2E + Suite |
| **AC-15** | Mid-unit resume: closing mid-checkpoint and re-opening lands at exact question | `e2e::full-flow` (Step 5: interrupt on unit 4 → `endSession({interrupted:true})` keeps active-session BYTE-IDENTICAL; re-acquire + `loadSession`→resume; `resumeSession` deep-equals the question set incl. a `|`/`\` torture question + exact phase/checkpointIndex/attempts/per-question status) · `tests/learn.test.js::AC-15 — deterministic mid-unit resume (byte-exact, pipe-safe) > interrupt mid-checkpoint → resume restores EXACT questions + position` | E2E + Suite |
| **AC-16** | Clean-boundary resume: closing between units and re-opening lands at next unit | `e2e::full-flow` (Step 6: `completeUnit` deletes active-session, `endSession({interrupted:false})` clean, re-`buildDashboard`/`loadSession` → no active-session.md, correct next state) · `tests/learn.test.js::AC-16 — clean between-units resume > finish unit 1 cleanly (no active-session) → next session starts unit 2` | E2E + Suite |
| **AC-17** | Goal lifecycle: user can create, progress, and close a goal | `e2e::full-flow` (Step 2: goal created via `ingest` goal arg, `parseGoals` 0 errors; Step 3: progress shown on the goals board) · `tests/hub.test.js::goal lifecycle: create → progress → close (AC-17) > full lifecycle: create → dashboard shows progress → close → status changes` | E2E + Suite |
| **AC-18** | Unguided mode: studying without a goal works end-to-end | `tests/hub.test.js::buildDashboard — unguided (chapters, no goals) (AC-18) > shows chapters with progress and marks unguided` · `tests/ingest.test.js::ingest PDF (AC-01, AC-03, AC-04, AC-27) > no goals.md is written when no goal is supplied (unguided)` | Suite |
| **AC-19** | Multiple chapters can coexist in Brain without interference | `tests/hub.test.js::buildDashboard — unguided (chapters, no goals) (AC-18) > registry with multiple subjects → all displayed (AC-19 isolation)` · `tests/ingest.test.js::registry aggregation (Task 6 contract) > ingesting a 2nd chapter into the same course adds it to the SAME registry entry (no duplicate block)` | Suite |
| **AC-20** | Ingest rejects non-PDF/PPTX files with clear error message | `tests/ingest.test.js::unsupported file type (AC-20) > rejects a .docx with a structured unsupported-type failure and writes nothing` · `tests/ingest.test.js::unsupported file type (AC-20) > rejects a .txt the same way` | Suite |
| **AC-21** | Ingest rejects encrypted and scanned PDFs with specific messages | `tests/ingest.test.js::encrypted PDF (AC-21) > rejects with the exact spec message and writes nothing` · `tests/file-converter.test.js::validatePdf > rejects encrypted PDF with code encrypted-pdf` · `tests/file-converter.test.js::validatePdf > rejects scanned/image-only PDF (no extractable text)` | Suite |
| **AC-22** | Ingest warns on duplicate chapter path and requires confirmation | `tests/ingest.test.js::duplicate chapter path (AC-22) > first ingest succeeds; second WITHOUT overwriteConfirmed returns needs-overwrite-confirmation and touches nothing` | Suite |
| **AC-23** | Hub handles empty Brain state gracefully (first-time user) | `e2e::full-flow` (Step 1: empty Brain → `kind:'welcome'`, `renderDashboard` ≤80 cols, no emoji, no artifacts on disk) · `tests/hub.test.js::buildDashboard — empty Brain (AC-23) > no Brain dir at all → welcome model, never throws` · `tests/hub.test.js::buildDashboard — empty Brain (AC-23) > welcome renders the "Drop your study files" prompt, no emoji, ≤80 cols` | E2E + Suite |
| **AC-24** | Test generates questions without loading all units simultaneously | `e2e::full-flow` (Step 7: `__unitLoadStats.reset()` then `runTest` with NO `generateUnitQuestions` hook ⇒ `totalReads === 0`, `maxConcurrent ≤ 1`) · `tests/test-spoke.test.js::context-bounded generation (AC-24, Spec §4.4 / Design §3.2) > planTest reads ZERO unit files (it consumes parsed data only)` · `tests/test-spoke.test.js::context-bounded generation (AC-24, Spec §4.4 / Design §3.2) > runTest never holds more than ONE unit file at a time` | E2E + Suite |
| **AC-25** | Advisory lock prevents concurrent spoke writes | `e2e::full-flow` (lock-threading: Learn lock acquired ONCE, `ownerId` threaded through `loadSession`→mutators→`endSession`, never re-acquired between units, released across the Learn→Test boundary, no `brain.lock` after the full flow) · `tests/learn.test.js::lock contention — Learn refuses to write when lock held (AC-25) > startUnit acquiring its own lock fails when another session holds it` · `tests/hub.test.js::goal writes require the lock (AC-25) > addGoal refuses & writes NOTHING when a fresh lock is held by another session` · `tests/test-spoke.test.js::lock discipline (AC-25, Spec §5.3) > refuses (writes nothing) when the Brain lock is held by another session` · `tests/brain.test.js::acquireLock / releaseLock > acquireLock fails when a fresh lock exists` | E2E + Suite |
| **AC-26** | Interrupted ingest leaves .importing/, Hub ignores it, next ingest cleans up | `tests/ingest.test.js::interrupted ingest (AC-26) > a hard per-file failure leaves .importing/ for cleanup and scanBrain ignores it` · `tests/ingest.test.js::.importing/ pre-clean > a stale leftover .importing/ from a prior interrupted run is wiped and ingest proceeds cleanly` | Suite |
| **AC-27** | Ingest creates unit-index.md with correct metadata for all units | `e2e::full-flow` (Step 2: `parseUnitIndex` 0 errors, all 4 units' num/slug/words/source/headings asserted) · `tests/ingest.test.js::ingest PDF (AC-01, AC-03, AC-04, AC-27) > produces unit files, progress.md, unit-index.md, registry.md, source copy` · `tests/unit-index.test.js` round-trip suite | E2E + Suite |
| **AC-28** | Image-only PPTX rejected by extraction quality gate | `tests/ingest.test.js::quality gate — image-only / sparse source (AC-28) > rejects a near-empty text PPTX (≤100 words) with quality-gate-fail` · `tests/file-converter.test.js::validateExtraction > rejects <= 100 words even for PPTX (catches image-only decks)` | Suite |
| **AC-29** | All state writes use atomic temp-file-rename pattern | `tests/brain.test.js::writeMarkdownAtomic > creates missing parent directories and writes via a temp file` · `tests/brain.test.js::writeMarkdownAtomic > overwrites an existing file (Windows rename-replace correctness)` · `tests/brain.test.js::writeMarkdownAtomic > writes UTF-8 with no BOM` (every lib writer routes state writes through `writeMarkdownAtomic`; the e2e exercises that path end-to-end across ingest/learn/test) | Suite |
| **AC-30** | Multi-file ingest aborts entirely if any file fails extraction | `tests/ingest.test.js::AC-30 — multi-file atomic failure > file 1 succeeds and file 2 fails → NOTHING promoted: no units, no progress.md, no registry, no goals.md; .importing/ left for cleanup; lock released` · `tests/ingest.test.js::AC-30 — multi-file atomic failure > atomic abort holds even when file 1 is fully convertible and file 2 fails LATE (conversion-failed)` | Suite |
| **AC-31** | All file schemas match the contracts defined in §3 | `e2e::full-flow` (Step 8: a full Brain-tree walk — every state file parsed via its lib parser with `errors:[]`; structure + Design §4 naming via `scanBrain`; transient files absent after clean completion) · per-parser round-trip suites: `tests/registry.test.js`, `tests/progress.test.js`, `tests/goals.test.js`, `tests/unit-index.test.js`, `tests/active-session.test.js`, `tests/session-log.test.js`, `tests/test-results.test.js` | E2E + Suite |

---

## Verification

- Every cited test name was grep-verified to **exist** in its file and the
  suite is **green** (`npm test` → 14 files, **393 passed**, 0 failures).
- The e2e capstone (`tests/e2e.test.js`) drives the REAL `lib/*` modules (no
  mocking) against the REAL `tests/fixtures/sample.pdf`, on a unique
  `os.tmpdir()` Brain torn down per run; the real `./Brain/` is never touched.
- Deterministic: fixed `now`/dates, fixed Claude-supplied question sets,
  results and answers; confirmed identical 0-failure results across ≥3
  consecutive `npm test` runs on the committed single-fork
  `vitest.config.js`.

**All 31 acceptance criteria (AC-01 … AC-31) are covered by at least one
existing, passing test. Acceptance gate: PASS.**
