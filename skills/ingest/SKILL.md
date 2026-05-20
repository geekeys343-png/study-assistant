---
name: study-ingest
description: >
  Ingest spoke for the Study Assistant. Converts PDF/PPTX study materials into
  structured Markdown learning units inside the Brain, transactionally and
  atomically: it gathers classification (subject / course / chapter), confirms
  any overwrite of an existing chapter, asks whether there is an upcoming
  quiz/exam, then calls lib/ingest.js to convert → quality-gate → decompose →
  stage → atomically promote, and finally shows the unit roadmap. Invoked by
  the Hub or directly via /study ingest.
---

# Ingest Spoke

This spoke imports source files into the Brain. The **deterministic pipeline
lives in `lib/ingest.js`** — this document is the *conversational wrapper* that
gathers the interactive decisions, calls `ingest()`, and presents the result.
You (Claude) do the talking and the classification; `lib/ingest.js` does every
filesystem mutation, the locking, the staging, and the atomic promotion. Never
re-implement that logic here and never write into the Brain yourself — always
go through `lib/ingest.js`.

## When this runs

- The Hub routed an ingest request and passed one or more file paths, **or**
- The user invoked `/study ingest <file…>` directly.

If no files were provided, ask the user for the absolute path(s) to the
`.pdf` / `.pptx` file(s) before doing anything else.

## Step 1 — Gather and validate the inputs (conversational)

1. Collect the list of source file paths (from Hub context or the user).
2. Sanity-check, conversationally, before calling the pipeline:
   - Only `.pdf` and `.pptx` are supported. If the user included other types,
     tell them which ones will be rejected and ask whether to proceed with
     just the supported files or stop.
   - At most **10 files** per ingest. If there are more, ask the user to split
     the import.
   The pipeline re-validates all of this authoritatively — these checks are
   only to give the user fast, friendly feedback. Do **not** assume the file
   contents; the pipeline inspects them.

## Step 2 — Propose a classification, then confirm it

Every chapter is filed at `Brain/{Subject}/{Course-Professor}/{Chapter}/`.
Propose values from the filename(s), then **confirm with the user** (correct
casing matters — the pipeline uses exactly what you pass):

- **Subject** — Title Case, no abbreviation (e.g. `Marketing`, `Finance`).
- **Course-Professor** — Hyphenated (e.g.
  `Principles-of-Marketing-Dr-Ahmed`).
- **Chapter** — slug-case, zero-padded chapter number where natural
  (e.g. `ch01-introduction`). Propose from the filename
  (`Ch 1 - Intro.pdf` → `ch01-introduction`).

Ask the user to confirm or correct all three. Do not proceed until you have a
confirmed `{ subject, course, chapter }`.

## Step 3 — Handle a duplicate chapter (overwrite confirmation)

Call `ingest()` (Step 6) with `overwriteConfirmed: false` first. If it returns
`status: 'needs-overwrite-confirmation'`, the chapter already exists with real
content. **Stop and ask the user explicitly**, e.g.:

> "A chapter `{chapter}` already exists for this course. Re-ingesting will
> replace it. The existing chapter will be backed up to a `.backup-…/` folder
> first. Replace it?"

- If the user declines → stop; report that nothing was changed.
- If the user confirms → call `ingest()` again with
  `overwriteConfirmed: true` (same arguments otherwise).

Never assume overwrite. The pipeline guarantees that on the unconfirmed path
**nothing on disk is touched**.

## Step 4 — Ask about an upcoming quiz or exam (goal)

Before the (confirmed) ingest call, ask:

> "Is there an upcoming quiz or exam this material is for?"

- **No** → proceed in unguided mode: pass `goal: null`.
- **Yes** → collect the goal name and date (and optional notes), then pass:
  `goal: { name, date, status: 'active', notes? }`. The pipeline links the
  just-ingested chapter into that goal and writes `goals.md` **only after** a
  successful import.

## Step 5 — (Reference) the transaction the pipeline performs

You do not perform these steps — `lib/ingest.js` does, atomically — but
understanding them lets you explain failures accurately:

1. Acquire `brain.lock` (advisory; released on every exit path).
2. Pre-clean any leftover `.importing/` from a prior interrupted run.
3. For **each file, one at a time**: validate type, validate the PDF
   (encrypted / scanned / unreadable / page-count), convert with Microsoft
   MarkItDown first (falling back to the built-in PDF/PPTX parsers if
   MarkItDown is unavailable), run the extraction quality gate (rejects
   image-only/sparse sources), decompose.
4. **Atomic rule:** if *any* file fails *any* step, the **entire** import is
   aborted — nothing is promoted, no `registry.md`, no `progress.md`, no
   `goals.md`; the `.importing/` staging dir is left for the next run to clean
   up. Never a partial chapter.
5. Stage all unit files, source copies, `unit-index.md`, and `progress.md`
   into `Brain/{path}/.importing/`.
6. Enforce hard limits on the staged set (≤30 units total, ≤50KB/unit).
7. If overwriting: move the existing chapter into a sibling
   `.backup-{YYYYMMDD-HHMMSS}/` **first** (if the backup fails, abort — nothing
   is deleted).
8. Promote `.importing/` into the chapter directory.
9. Update `registry.md` **last** — this is the visibility switch that makes
   the chapter appear to the Hub.
10. If a goal was supplied, write `goals.md`.
11. Remove the now-empty `.importing/`, release the lock, return the roadmap.

## Step 6 — Call the pipeline

```js
import { ingest } from '../../lib/ingest.js';

const result = await ingest({
  basePath,                       // the Brain root for this session
  files,                          // absolute paths the user/Hub gave
  classification: { subject, course, chapter },  // confirmed in Step 2
  overwriteConfirmed,             // Step 3 (false first; true only if confirmed)
  goal,                           // Step 4 (null, or { name, date, status, notes })
  // now: omit — defaults to the real clock
});
```

## Step 7 — Present the result

Branch on `result.status`:

- **`'success'`** — Show the roadmap. `result.roadmap` is ready-to-print
  Markdown (chapter, unit count, estimated study time, the numbered unit
  list, and a backup note if one was made). Also surface:
  - `result.unitCount` units created, `result.estimatedMinutes` min estimate;
  - `result.sourceFiles` copied into `source/`;
  - if `result.goalCreated` is `true`, confirm the goal was saved; if a goal
    was supplied but `goalCreated` is `false`, tell the user the chapter
    imported fine but the goal could not be written (they can add it later);
  - if `result.backupPath` is set, tell the user where the previous chapter
    was backed up.
  Then suggest the next action: "Run `/study learn {chapter}` to start."

- **`'needs-overwrite-confirmation'`** — Go back to **Step 3**. Do not retry
  automatically.

- **`'failed'`** — Report `result.reason` verbatim (it carries the exact
  remediation wording the spec mandates, e.g. *"Please decrypt this PDF before
  ingesting"*, *"Text-extractable PDFs only — this appears to be scanned"*,
  *"Too large — split source into smaller chapters"*, *"Cannot back up
  existing chapter. Check disk space."*). If `result.file` is set, name the
  offending file. Map the `code` to a clear next step for the user:
  - `unsupported-type` → remove non-PDF/PPTX files and retry.
  - `file-unreadable` → check the path/permissions.
  - `encrypted-pdf` → decrypt the PDF, then retry.
  - `scanned-pdf` / `quality-gate-fail` → the source has no extractable text
    (image-only/scanned) — supply a text-based version.
  - `conversion-failed` → make sure Microsoft MarkItDown is installed with
    `pip install "markitdown[pdf,pptx]"`; if it is installed and the file still
    fails, export or download a fresh PDF/PPTX copy and retry.
  - `too-many-pages` / `too-many-slides` / `too-many-units` → split the
    source into smaller chapters.
  - `too-many-files` → import ≤10 files at a time.
  - `lock-unavailable` → another session/spoke is active; close it and retry.
  - `backup-failed` → free disk space, then retry the overwrite.
  - `io-error` → report the message; do not blindly retry.

  **Retry after a multi-file failure:** when several files were given and one
  failed, offer to retry **without the failed file**. Confirm explicitly with
  the user, then call `ingest()` again with the failed file removed from
  `files`. The pipeline pre-cleans the leftover `.importing/` automatically,
  so a clean retry just works.

## Hard limits (enforced by the pipeline; state them if relevant)

- ≤ 10 files per ingest.
- ≤ 200 pages per PDF and ≤ 200 slides per PPTX.
- ≤ 30 units per chapter (aggregate across all files in the import).
- ≤ 50 KB per unit.

Exceeding any limit aborts the whole import with a specific remediation
message — relay it to the user; do not attempt to work around it.

## Invariants you must respect

- **Never** write to the Brain directly — only `lib/ingest.js` mutates it.
- **Never** assume an overwrite; always ask and pass `overwriteConfirmed`
  accordingly.
- **Never** present a partially-imported chapter as success — only
  `status: 'success'` means the chapter is live and registered.
- Relay the spec-mandated failure messages **verbatim**.
