/**
 * learn.js — the deterministic teaching-session lifecycle that the Learn skill
 * (skills/learn/SKILL.md) drives.
 *
 * ── Why this module exists separately from SKILL.md ─────────────────────────
 * A "spoke" = an interactive SKILL.md (instructions Claude follows in a
 * conversation) PLUS a deterministic, unit-testable JS module the skill
 * invokes (the controller-set architecture established Task 5 for Ingest,
 * Task 6 for Hub). The conversational EXPLAIN → CHECKPOINT → EVALUATE → WRAP
 * cycle is CLAUDE's job (SKILL.md). This module owns the state machine:
 * selecting the next unit, the active-session.md lifecycle (deterministic
 * mid-unit resume — AC-15), the immediate per-unit progress.md write (AC-10),
 * the session log (AC-11), and lock discipline (AC-25). ALL interactive
 * decisions/content are passed in as ARGUMENTS so this module is fully
 * testable with zero prompting:
 *   - the generated checkpoint question set                → `questions`
 *   - per-question evaluation outcomes                      → `results`
 *   - the unit/phase/checkpoint transitions                 → explicit calls
 *   - the session-log metadata                              → `sessionInfo`
 *   - the lock owner token (when the caller already holds it) → `ownerId`
 * Claude PRODUCES the questions and the correctness; this module PERSISTS and
 * RESTORES them and DECIDES the unit outcome deterministically.
 *
 * ── Spoke isolation (Spec §5.1) ─────────────────────────────────────────────
 * Learn reads `units/` (immutable — NEVER writes them), reads/writes
 * `progress.md`, `active-session.md`, and `sessions/`. Learn does NOT write
 * `registry.md` (Hub owns "Last session"), `goals.md`, unit files, or
 * `unit-index.md`. The only files this module ever writes are:
 *   - {chapterPath}/progress.md
 *   - {chapterPath}/active-session.md   (create / update / delete)
 *   - {chapterPath}/sessions/session-{YYYYMMDD}-{HHMMSS}.md
 * (plus the advisory Brain/brain.lock, via lib/brain.js).
 *
 * ── Lock discipline (Spec §5.2/§5.3, AC-25) ────────────────────────────────
 * Reads needed purely to build a resume offer (loadSession / resumeSession /
 * selectNextUnit / checkSourceFidelity) take NO lock. EVERY state write
 * (active-session create/update/delete, progress.md update, session log) is
 * lock-protected. The mutating functions accept an optional `ownerId`:
 *   - ownerId GIVEN  → the caller already holds the Brain lock (a multi-step
 *                      session); the function writes under that ownership and
 *                      does NOT release it (the caller's endSession does).
 *   - ownerId OMITTED → the function acquires the lock itself, performs the
 *                      single write, and releases it in a `finally`. On a
 *                      failed acquisition it returns the structured §5.3
 *                      reason and writes NOTHING.
 * `endSession` ALWAYS releases the lock in a `finally` (it is the session's
 * single clean exit).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (every signature; `basePath` = Brain root, `chapterPath` =
 * absolute `Brain/{Subject}/{Course-Professor}/{Chapter}` dir):
 *
 *   loadSession(basePath, chapterPath) → Promise<LoadModel>
 *     READ-ONLY DECISION + the §5.3 self-healing reads. No lock. Recreates a
 *     missing progress.md from the units/ listing; marks a selected-but-
 *     missing unit file `error`(reason) and skips it; resets a stale
 *     in-progress unit (active-session.md absent) to `pending`; discards an
 *     active-session.md that references a deleted unit; flags a >24h-old
 *     active-session as stale (offer resume-or-fresh). These self-heal writes
 *     are progress.md / active-session.md only and are intentionally NOT
 *     lock-protected: they are idempotent recovery of THIS chapter's own
 *     scope that must happen before a session can even start (mirrors the
 *     "missing/corrupt → recreate on read" contract used across the Brain).
 *     LoadModel = {
 *       mode: 'fresh' | 'resume',
 *       activeSession: null | ActiveSessionData,   // parsed; questions byte-exact
 *       activeSessionStale: boolean,               // true ⇒ >24h old
 *       nextUnit: string|null,                     // slug, when mode==='fresh'
 *       status: string|null,                       // that unit's progress status
 *       needsReview: boolean,                      // nextUnit is needs-review
 *       flagged: string|null,                      // its flagged concepts
 *       allComplete: boolean,                      // no pending/needs-review left
 *       progressRecreated: boolean,                // progress.md was rebuilt
 *       chapter: string,                           // chapter slug
 *     }
 *
 *   selectNextUnit(progressData) → { slug:string|null, status:string|null,
 *                                    needsReview:boolean, flagged:string|null,
 *                                    allComplete:boolean }
 *     PURE. First unit whose status is `needs-review` (priority — carries
 *     `flagged` for the SKILL.md acknowledgment) or `pending`. Skips
 *     `complete` and `error`. `in-progress` is treated as resumable-pending
 *     here (loadSession resolves the stale case before calling this). All
 *     units complete/error ⇒ { allComplete:true, slug:null }.
 *
 *   resumeSession(basePath, chapterPath)
 *     → Promise<null | { unit, phase, checkpointIndex, attempts, flagged,
 *                        questions:[{format,text,options,answer,status}] }>
 *     READ-ONLY. Parses active-session.md and returns the EXACT restored
 *     position + the byte-exact question set (pipes/backslashes/edge-space
 *     preserved by lib/active-session.js). null if there is no
 *     active-session.md.
 *
 *   startUnit(basePath, chapterPath, chapter, unitSlug, questions, ownerId?)
 *     → Promise<{ok:true} | {ok:false, reason}>
 *     WRITES: creates active-session.md (phase=explain, checkpoint_index=0,
 *     the FULL `questions` set persisted) AND sets the unit `in-progress` in
 *     progress.md (Spec §3.2). Lock-protected.
 *
 *   updatePhase(basePath, chapterPath, updates, ownerId?)
 *     → Promise<{ok:true} | {ok:false, reason}>
 *     WRITES active-session.md. `updates` is forwarded verbatim to
 *     lib/active-session.js updateActiveSession (phase?, checkpointIndex?,
 *     attempts?, flagged?, timestamp?, questionUpdates?). Lock-protected.
 *
 *   recordQuestionStatus(basePath, chapterPath, questionIndex, status,
 *                        opts?, ownerId?)
 *     → Promise<{ok:true} | {ok:false, reason}>
 *     WRITES active-session.md: sets question[questionIndex].status and
 *     optionally checkpointIndex/attempts/phase/flagged (opts). Lock-protected.
 *
 *   completeUnit(basePath, chapterPath, chapter, unitSlug, results, date,
 *                ownerId?)
 *     → Promise<{ok:true, status:'complete'|'needs-review', flagged:string|null,
 *                score:string} | {ok:false, reason}>
 *     UNIT WRAP. `results` is the per-question outcome array Claude supplies:
 *       [{ firstTryCorrect:boolean, retryCorrect?:boolean, concept?:string }]
 *     Outcome is computed DETERMINISTICALLY: every firstTryCorrect ⇒
 *     `complete` (+ score n/n); any !firstTryCorrect ⇒ `needs-review` with
 *     `flagged:` = the concepts of the non-first-try questions (Spec §3.2
 *     REQUIRES flagged for needs-review). WRITES progress.md IMMEDIATELY
 *     (AC-10) via updateUnitStatus and DELETES active-session.md (clean unit
 *     boundary). Lock-protected.
 *
 *   abandonUnit(basePath, chapterPath, ownerId?)
 *     → Promise<{ok:true} | {ok:false, reason}>
 *     "start over" / "skip": DELETES active-session.md. Unit status is left
 *     unchanged (a subsequent loadSession resets the now-stale in-progress
 *     unit to pending — Spec §3.2). Lock-protected.
 *
 *   endSession(basePath, chapterPath, sessionInfo, ownerId?, opts?)
 *     → Promise<{ok:true, sessionLogPath:string}
 *             | {ok:false, reason}>
 *     SESSION END. Writes sessions/session-{YYYYMMDD}-{HHMMSS}.md from
 *     `sessionInfo` (forwarded to lib/session-log.js createSessionLog). If
 *     this is a CLEAN unit-boundary exit (default; opts.interrupted !== true)
 *     it ALSO deletes any lingering active-session.md (Spec §3.7 lifecycle
 *     (c)); if `opts.interrupted === true` (user said "stop for today"
 *     MID-unit) it KEEPS active-session.md so the next session resumes at the
 *     exact question (AC-15). ALWAYS releases the lock in a `finally`.
 *     Lock-protected (acquires if no ownerId given).
 *
 *   checkSourceFidelity(explanation, unitContent)
 *     → { ok:boolean, foreignTerms:string[] }
 *     PURE heuristic aid for AC-07 (SKILL.md self-check). Flags salient
 *     content terms in `explanation` that do not appear in `unitContent`
 *     (case-insensitive; common stopwords ignored; tokens < 3 chars and
 *     pure-numeric tokens ignored). HEURISTIC — it cannot understand
 *     paraphrase or morphology; it is a tripwire for obviously-foreign
 *     jargon, NOT a proof of fidelity. The behavioral guarantee is SKILL.md's.
 */

import * as fsp from 'node:fs/promises';
import {
  resolvePath,
  readMarkdown,
  writeMarkdownAtomic,
  acquireLock,
  releaseLock,
} from './brain.js';
import {
  parseProgress,
  createProgress,
  updateUnitStatus,
} from './progress.js';
import {
  parseActiveSession,
  createActiveSession,
  updateActiveSession,
} from './active-session.js';
import { createSessionLog, sessionLogFilename } from './session-log.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Active-session staleness threshold (Spec §5.3: > 24h old by its Timestamp). */
const ACTIVE_SESSION_STALE_MS = 24 * 60 * 60 * 1000;

/**
 * Stopwords ignored by checkSourceFidelity so ordinary connective prose never
 * registers as a "foreign term". Deliberately small + domain-neutral; the
 * helper is a tripwire, not a linguist.
 * @type {Set<string>}
 */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'when', 'while',
  'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'as', 'is', 'are', 'was',
  'were', 'be', 'been', 'being', 'this', 'that', 'these', 'those', 'it', 'its',
  'they', 'them', 'their', 'there', 'here', 'which', 'who', 'whom', 'whose',
  'what', 'how', 'why', 'can', 'could', 'will', 'would', 'shall', 'should',
  'may', 'might', 'must', 'do', 'does', 'did', 'done', 'has', 'have', 'had',
  'not', 'no', 'so', 'than', 'such', 'into', 'from', 'up', 'down', 'out',
  'over', 'under', 'again', 'about', 'also', 'very', 'more', 'most', 'some',
  'any', 'each', 'all', 'both', 'few', 'many', 'one', 'two', 'other', 'between',
  'because', 'through', 'during', 'before', 'after', 'above', 'below', 'only',
  'same', 'just', 'like', 'per', 'via', 'e', 'g', 'i', 'ie', 'eg', 'etc',
  'you', 'your', 'we', 'our', 'us', 'he', 'she', 'his', 'her', 'him',
]);

// ─── Path helpers ─────────────────────────────────────────────────────────────

const progressPathOf = (chapterPath) =>
  resolvePath(chapterPath, 'progress.md');
const activeSessionPathOf = (chapterPath) =>
  resolvePath(chapterPath, 'active-session.md');
const unitFilePathOf = (chapterPath, slug) =>
  resolvePath(chapterPath, 'units', `${slug}.md`);

/**
 * @param {string} p
 * @returns {Promise<boolean>} whether the path exists.
 */
async function pathExists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/**
 * Delete a file if present (idempotent, never throws for ENOENT).
 * @param {string} p
 * @returns {Promise<void>}
 */
async function rmIfExists(p) {
  await fsp.rm(p, { force: true });
}

/**
 * List the unit slugs from a chapter's units/ directory, in the zero-padded
 * lexical order Ingest writes them (NN-slug.md). Used only to rebuild a
 * missing progress.md (Spec §5.3) — a legitimate Learn read.
 * @param {string} chapterPath
 * @returns {Promise<string[]>}
 */
async function listUnitSlugs(chapterPath) {
  let entries;
  try {
    entries = await fsp.readdir(resolvePath(chapterPath, 'units'));
  } catch {
    return [];
  }
  return entries
    .filter((n) => n.endsWith('.md'))
    .map((n) => n.replace(/\.md$/, ''))
    .sort();
}

/**
 * Derive the chapter slug from the chapter directory's basename. The on-disk
 * chapter dir name IS the slug (Design §4); progress.md / active-session.md H1
 * both carry it. We avoid coupling to a parsed file so this works even when
 * progress.md is missing.
 * @param {string} chapterPath
 * @returns {string}
 */
function chapterSlugOf(chapterPath) {
  const parts = chapterPath.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || '';
}

// ─── selectNextUnit (pure) ────────────────────────────────────────────────────

/**
 * Choose the next unit to study from parsed progress data. needs-review is
 * prioritized over pending (Spec §4.3: re-study flagged concepts first) and
 * carries its flagged list for the SKILL.md acknowledgment. `complete` and
 * `error` units are skipped (Spec §3.2/§5.3). An `in-progress` unit is treated
 * as resumable (loadSession resolves the stale-in-progress case BEFORE calling
 * this, so any in-progress reaching here is a legitimate continue target).
 *
 * @param {{units:Array<{slug:string,status:string,flagged?:string|null}>}} progressData
 * @returns {{ slug:string|null, status:string|null, needsReview:boolean,
 *             flagged:string|null, allComplete:boolean }}
 */
export function selectNextUnit(progressData) {
  const units = (progressData && progressData.units) || [];

  // Priority 1: the first needs-review unit (re-study flagged first).
  const review = units.find((u) => u.status === 'needs-review');
  if (review) {
    return {
      slug: review.slug,
      status: 'needs-review',
      needsReview: true,
      flagged: review.flagged || null,
      allComplete: false,
    };
  }

  // Priority 2: the first pending / in-progress unit (skip complete + error).
  const next = units.find(
    (u) => u.status === 'pending' || u.status === 'in-progress',
  );
  if (next) {
    return {
      slug: next.slug,
      status: next.status,
      needsReview: false,
      flagged: null,
      allComplete: false,
    };
  }

  // Nothing pending/needs-review left (all complete and/or error).
  return {
    slug: null,
    status: null,
    needsReview: false,
    flagged: null,
    allComplete: true,
  };
}

// ─── resumeSession (read-only) ────────────────────────────────────────────────

/**
 * Restore an interrupted session from active-session.md. Returns the EXACT
 * checkpoint position and the BYTE-EXACT question set (lib/active-session.js
 * guarantees pipe/backslash/edge-whitespace fidelity), or null if there is no
 * active-session.md. Read-only — never writes, never locks.
 *
 * @param {string} basePath  Brain root (unused for IO here; kept for a uniform
 *   call signature with the writers and future-proofing).
 * @param {string} chapterPath
 * @returns {Promise<null | { unit:string, phase:string,
 *   checkpointIndex:string|null, attempts:number|null, flagged:string|null,
 *   questions:Array<{format:string,text:string,options:string[],
 *                     answer:string,status:string}> }>}
 */
export async function resumeSession(basePath, chapterPath) {
  const content = await readMarkdown(activeSessionPathOf(chapterPath));
  if (content == null) return null;
  const { data } = parseActiveSession(content);
  return {
    unit: data.unit,
    phase: data.phase,
    checkpointIndex: data.checkpointIndex,
    attempts: data.attempts,
    flagged: data.flagged,
    questions: data.questions,
  };
}

// ─── loadSession (read-only decision + §5.3 self-heal) ────────────────────────

/**
 * Decide how a Learn session starts for a chapter, applying every Spec §5.3
 * self-healing rule. NO Brain lock (these are reads + idempotent recovery of
 * THIS chapter's own scope that must precede any session).
 *
 * Resolution order:
 *   1. progress.md missing → recreate it from the units/ listing (§5.3).
 *   2. active-session.md present:
 *      a. references a unit whose file is gone → delete it, fall through to
 *         the fresh path (§5.3 "references deleted unit").
 *      b. otherwise → mode:'resume'; flag stale if its Timestamp is > 24h old
 *         (§5.3 "stale > 24h → resume or fresh?"). The caller (SKILL.md)
 *         resolves the stale decision; resumeSession()/discardActiveSession()
 *         provide both options.
 *   3. No (valid) active-session.md → fresh path:
 *      - reset any stale in-progress unit (active-session.md absent) to
 *        `pending` so the session never wedges (§3.2).
 *      - select the next unit (needs-review prioritized).
 *      - if the selected unit's file is missing → mark it `error`(reason),
 *        re-select, repeat until a readable unit or allComplete (§5.3
 *        "unit file missing → mark error, skip to next").
 *
 * @param {string} basePath
 * @param {string} chapterPath
 * @returns {Promise<object>} LoadModel (see module header).
 */
export async function loadSession(basePath, chapterPath) {
  const chapter = chapterSlugOf(chapterPath);
  const progressPath = progressPathOf(chapterPath);

  // (1) progress.md missing → recreate from the units/ listing (§5.3).
  let progressContent = await readMarkdown(progressPath);
  let progressRecreated = false;
  if (progressContent == null) {
    const slugs = await listUnitSlugs(chapterPath);
    progressContent = createProgress(chapter, slugs);
    await writeMarkdownAtomic(progressPath, progressContent);
    progressRecreated = true;
  }

  // (2) active-session.md present?
  const asPath = activeSessionPathOf(chapterPath);
  const asContent = await readMarkdown(asPath);
  if (asContent != null) {
    const { data: asData } = parseActiveSession(asContent);
    const unitExists = asData.unit
      ? await pathExists(unitFilePathOf(chapterPath, asData.unit))
      : false;

    if (!unitExists) {
      // (2a) Dangling active-session (unit deleted) → discard, fall through.
      await rmIfExists(asPath);
    } else {
      // (2b) Valid interrupted session → resume; compute staleness.
      let stale = true;
      if (asData.timestamp) {
        const t = Date.parse(asData.timestamp);
        stale =
          Number.isNaN(t) || Date.now() - t > ACTIVE_SESSION_STALE_MS;
      }
      return {
        mode: 'resume',
        activeSession: asData,
        activeSessionStale: stale,
        nextUnit: null,
        status: null,
        needsReview: false,
        flagged: null,
        allComplete: false,
        progressRecreated,
        chapter,
      };
    }
  }

  // (3) Fresh path. Reset a stale in-progress unit (no active-session.md) to
  //     pending so the session never gets stuck (§3.2). (We are on the fresh
  //     path, so there is definitively no active-session.md here.)
  let { data: progData } = parseProgress(progressContent);
  const staleInProgress = progData.units.find(
    (u) => u.status === 'in-progress',
  );
  if (staleInProgress) {
    progressContent = updateUnitStatus(
      progressContent,
      staleInProgress.slug,
      'pending',
      progDate(progData, staleInProgress),
    );
    await writeMarkdownAtomic(progressPath, progressContent);
    progData = parseProgress(progressContent).data;
  }

  // Select the next unit; if its file is missing mark it error and re-select
  // (§5.3). Bounded by the unit count — every iteration marks one unit error.
  let selection = selectNextUnit(progData);
  while (!selection.allComplete && selection.slug) {
    const exists = await pathExists(
      unitFilePathOf(chapterPath, selection.slug),
    );
    if (exists) break;
    progressContent = updateUnitStatus(
      progressContent,
      selection.slug,
      'error',
      todayIso(),
      { reason: 'unit file missing' },
    );
    await writeMarkdownAtomic(progressPath, progressContent);
    progData = parseProgress(progressContent).data;
    selection = selectNextUnit(progData);
  }

  return {
    mode: 'fresh',
    activeSession: null,
    activeSessionStale: false,
    nextUnit: selection.slug,
    status: selection.status,
    needsReview: selection.needsReview,
    flagged: selection.flagged,
    allComplete: selection.allComplete,
    progressRecreated,
    chapter,
  };
}

/** Preserve a unit's existing date when we only flip its status. */
function progDate(progData, unit) {
  const u = progData.units.find((x) => x.slug === unit.slug);
  return (u && u.date) || todayIso();
}

/** UTC YYYY-MM-DD (matches the registry/session date convention). */
function todayIso() {
  return new Date().toISOString().slice(0, 10);
}

// ─── Lock-protected write helper ──────────────────────────────────────────────

/**
 * Normalize an acquireLock failure reason to the Spec §5.3 user wording.
 * brain.js returns "Another study session is active for X" (fresh lock) or
 * "Lock contention — try again in a moment" (stale+race); §5.3 mandates
 * "Another study session is active. Close it first." for the fresh case.
 * @param {string} reason
 * @returns {string}
 */
function lockReason(reason) {
  if (reason && /lock contention/i.test(reason)) {
    return 'Lock contention — try again in a moment';
  }
  return 'Another study session is active. Close it first.';
}

/**
 * Run `fn(ownerId)` while holding the Brain lock.
 *   - If `ownerId` is provided, the caller already owns the lock (a multi-step
 *     session): run `fn` under that ownership and DO NOT release (the caller's
 *     endSession releases). A failed write inside `fn` still rejects to the
 *     caller, which keeps its own lock and can decide.
 *   - If `ownerId` is omitted, acquire the lock, run the single write, and
 *     release it in a `finally`. On a failed acquisition return the structured
 *     §5.3 reason and write NOTHING.
 *
 * @param {string} basePath
 * @param {string} chapter Lock "chapter" scope label.
 * @param {string|undefined} ownerId
 * @param {(ownerId:string)=>Promise<void>} fn
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
async function withLock(basePath, chapter, ownerId, fn) {
  if (ownerId) {
    // Caller already holds the lock — they own release (endSession).
    await fn(ownerId);
    return { ok: true };
  }
  const lock = await acquireLock(basePath, 'learn', chapter);
  if (!lock.success) {
    return { ok: false, reason: lockReason(lock.reason) };
  }
  try {
    await fn(lock.ownerId);
    return { ok: true };
  } finally {
    await releaseLock(basePath, lock.ownerId);
  }
}

// ─── startUnit ────────────────────────────────────────────────────────────────

/**
 * Enter a unit: create active-session.md (phase=explain, checkpoint_index=0,
 * the FULL `questions` set persisted for deterministic resume — AC-15) AND set
 * the unit `in-progress` in progress.md (Spec §3.2). Both writes are
 * lock-protected; progress.md is written FIRST so a crash mid-pair leaves a
 * stale in-progress with NO active-session.md, which loadSession self-heals to
 * `pending` (the safe direction). On a failed lock acquisition NOTHING is
 * written.
 *
 * @param {string} basePath
 * @param {string} chapterPath
 * @param {string} chapter Chapter slug (active-session.md H1 + lock scope).
 * @param {string} unitSlug
 * @param {Array<{format:string,text:string,options:string[],
 *                 answer:string,status:string}>} questions
 *   The Claude-generated checkpoint set. Persisted byte-exact.
 * @param {string} [ownerId] Existing lock owner (multi-step session).
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
export async function startUnit(
  basePath,
  chapterPath,
  chapter,
  unitSlug,
  questions,
  ownerId,
) {
  return withLock(basePath, chapter, ownerId, async () => {
    const progressPath = progressPathOf(chapterPath);
    const existing = await readMarkdown(progressPath);
    // progress.md is guaranteed to exist by loadSession; defend anyway.
    const base =
      existing != null
        ? existing
        : createProgress(chapter, await listUnitSlugs(chapterPath));
    const updated = updateUnitStatus(
      base,
      unitSlug,
      'in-progress',
      todayIso(),
    );
    await writeMarkdownAtomic(progressPath, updated);

    const asContent = createActiveSession(
      chapter,
      unitSlug,
      'explain',
      questions || [],
    );
    await writeMarkdownAtomic(activeSessionPathOf(chapterPath), asContent);
  });
}

// ─── updatePhase ──────────────────────────────────────────────────────────────

/**
 * Update active-session.md on a phase/checkpoint transition. `updates` is
 * forwarded verbatim to lib/active-session.js updateActiveSession, so it
 * accepts { phase?, checkpointIndex?, attempts?, flagged?, timestamp?,
 * questionUpdates?:[{index,status}] }. A `timestamp` is set automatically (so
 * the >24h staleness clock reflects real activity) unless the caller supplies
 * one. Lock-protected. No-op-safe if active-session.md is missing (returns ok
 * without writing — there is nothing to transition).
 *
 * @param {string} basePath
 * @param {string} chapterPath
 * @param {object} updates
 * @param {string} [ownerId]
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
export async function updatePhase(basePath, chapterPath, updates, ownerId) {
  const chapter = chapterSlugOf(chapterPath);
  return withLock(basePath, chapter, ownerId, async () => {
    const asPath = activeSessionPathOf(chapterPath);
    const content = await readMarkdown(asPath);
    if (content == null) return; // nothing to update
    const withTs =
      updates && updates.timestamp !== undefined
        ? updates
        : { ...(updates || {}), timestamp: nowTimestamp() };
    await writeMarkdownAtomic(
      asPath,
      updateActiveSession(content, withTs),
    );
  });
}

// ─── recordQuestionStatus ─────────────────────────────────────────────────────

/**
 * Record the evaluated status of ONE checkpoint question (Spec §4.3 Phase 3),
 * optionally advancing checkpointIndex / attempts / phase / flagged in the
 * same atomic write. Lock-protected; no-op-safe if active-session.md is gone.
 *
 * @param {string} basePath
 * @param {string} chapterPath
 * @param {number} questionIndex 0-based index into the persisted question set.
 * @param {string} status correct|incorrect|pending|unanswered.
 * @param {{ checkpointIndex?:string, attempts?:number, phase?:string,
 *           flagged?:string }} [opts]
 * @param {string} [ownerId]
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
export async function recordQuestionStatus(
  basePath,
  chapterPath,
  questionIndex,
  status,
  opts = {},
  ownerId,
) {
  const chapter = chapterSlugOf(chapterPath);
  return withLock(basePath, chapter, ownerId, async () => {
    const asPath = activeSessionPathOf(chapterPath);
    const content = await readMarkdown(asPath);
    if (content == null) return;
    const updates = {
      questionUpdates: [{ index: questionIndex, status }],
      timestamp: nowTimestamp(),
    };
    if (opts.checkpointIndex !== undefined) {
      updates.checkpointIndex = opts.checkpointIndex;
    }
    if (opts.attempts !== undefined) updates.attempts = opts.attempts;
    if (opts.phase !== undefined) updates.phase = opts.phase;
    if (opts.flagged !== undefined) updates.flagged = opts.flagged;
    await writeMarkdownAtomic(
      asPath,
      updateActiveSession(content, updates),
    );
  });
}

/** ISO timestamp without milliseconds (matches createActiveSession). */
function nowTimestamp() {
  return new Date().toISOString().replace(/\.\d{3}Z$/, '');
}

// ─── completeUnit (UNIT WRAP, immediate progress write — AC-10) ───────────────

/**
 * Compute a unit's wrap outcome from the per-question results Claude supplies
 * and persist it. Outcome rule (Spec §4.3 Phase 4 / §3.2):
 *   - every question firstTryCorrect ⇒ `complete`, score = n/n.
 *   - any question NOT firstTryCorrect ⇒ `needs-review`, and `flagged:` MUST
 *     carry the specific concept(s) of the non-first-try questions (§3.2
 *     REQUIRES flagged for needs-review; we synthesize a sensible label if a
 *     concept wasn't supplied so the file never violates the schema).
 *
 * WRITES progress.md IMMEDIATELY via updateUnitStatus (AC-10 — NOT batched to
 * session end) and DELETES active-session.md (this is a clean unit boundary —
 * Spec §3.7 lifecycle (a)). Lock-protected; on a failed lock acquisition
 * NOTHING is written and active-session.md is left intact.
 *
 * @param {string} basePath
 * @param {string} chapterPath
 * @param {string} chapter Chapter slug + lock scope.
 * @param {string} unitSlug
 * @param {Array<{firstTryCorrect:boolean, retryCorrect?:boolean,
 *                 concept?:string}>} results  Per-question outcomes.
 * @param {string} date YYYY-MM-DD recorded into progress.md.
 * @param {string} [ownerId]
 * @returns {Promise<{ok:true, status:'complete'|'needs-review',
 *   flagged:string|null, score:string} | {ok:false, reason:string}>}
 */
export async function completeUnit(
  basePath,
  chapterPath,
  chapter,
  unitSlug,
  results,
  date,
  ownerId,
) {
  const list = Array.isArray(results) ? results : [];
  const total = list.length;
  const firstTry = list.filter((r) => r && r.firstTryCorrect).length;
  const allFirstTry = total > 0 && firstTry === total;

  let status;
  let opts;
  let flagged = null;
  const score = `${firstTry}/${total}`;

  if (allFirstTry) {
    status = 'complete';
    opts = { score };
  } else {
    status = 'needs-review';
    // Concepts of the questions that were NOT first-try correct. §3.2 makes
    // `flagged:` mandatory for needs-review, so synthesize a label if Claude
    // didn't tag a concept (never emit an empty flagged).
    const concepts = list
      .map((r, i) =>
        r && r.firstTryCorrect
          ? null
          : (r && r.concept) || `question ${i + 1}`,
      )
      .filter(Boolean);
    flagged = concepts.length > 0 ? concepts.join('; ') : 'review needed';
    opts = { flagged };
  }

  const result = await withLock(basePath, chapter, ownerId, async () => {
    const progressPath = progressPathOf(chapterPath);
    const existing = await readMarkdown(progressPath);
    const base =
      existing != null
        ? existing
        : createProgress(chapter, await listUnitSlugs(chapterPath));
    // IMMEDIATE progress.md write (AC-10).
    const updated = updateUnitStatus(base, unitSlug, status, date, opts);
    await writeMarkdownAtomic(progressPath, updated);
    // Clean unit boundary → delete active-session.md (Spec §3.7 (a)).
    await rmIfExists(activeSessionPathOf(chapterPath));
  });

  if (!result.ok) return result;
  return { ok: true, status, flagged, score };
}

// ─── abandonUnit ("start over" / "skip") ──────────────────────────────────────

/**
 * Handle an explicit "start over" / "skip" (Spec §3.7 lifecycle (b)): DELETE
 * active-session.md. The unit's progress status is intentionally left
 * unchanged — a subsequent loadSession sees an in-progress unit with NO
 * active-session.md and resets it to `pending` (Spec §3.2 stale-in-progress
 * rule), which is exactly the desired "start this unit over" outcome.
 * Lock-protected.
 *
 * @param {string} basePath
 * @param {string} chapterPath
 * @param {string} [ownerId]
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
export async function abandonUnit(basePath, chapterPath, ownerId) {
  const chapter = chapterSlugOf(chapterPath);
  return withLock(basePath, chapter, ownerId, async () => {
    await rmIfExists(activeSessionPathOf(chapterPath));
  });
}

// ─── discardActiveSession (stale-decision: user chose "fresh") ────────────────

/**
 * Explicitly discard a (typically stale) active-session.md when the user, on
 * the §5.3 "resume or start fresh?" prompt, chooses FRESH. Functionally
 * identical to abandonUnit but named for the call site so SKILL.md reads
 * clearly. Lock-protected.
 *
 * @param {string} basePath
 * @param {string} chapterPath
 * @param {string} [ownerId]
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
export async function discardActiveSession(basePath, chapterPath, ownerId) {
  return abandonUnit(basePath, chapterPath, ownerId);
}

// ─── endSession (session end; ALWAYS releases the lock) ───────────────────────

/**
 * End a Learn session: write the session log and resolve the active-session.md
 * lifecycle, then ALWAYS release the lock.
 *
 *   - Clean unit-boundary exit (default — `opts.interrupted !== true`): the
 *     user stopped between units / after a unit wrap. Delete any lingering
 *     active-session.md (Spec §3.7 lifecycle (c)). After a normal completeUnit
 *     there is none; this also covers the "stop at a clean boundary" case.
 *   - Interrupted exit (`opts.interrupted === true`): the user said "stop for
 *     today" MID-unit. KEEP active-session.md untouched so the next session
 *     resumes at the exact question with the identical set (AC-15).
 *
 * The session log is written to
 * `sessions/session-{YYYYMMDD}-{HHMMSS}.md` (filename + content from
 * lib/session-log.js — Spec §3.4). `sessionInfo` is forwarded verbatim to
 * createSessionLog ({ date, goal?, chapter, duration?, unitsCovered?,
 * conceptsFlagged?, checkpointScores?, nextUp? }).
 *
 * The lock is released in a `finally` on EVERY path (success, write failure,
 * or a thrown error) — whether endSession acquired it (no ownerId) or the
 * caller passed an existing `ownerId` (the session's single clean exit owns
 * release either way).
 *
 * @param {string} basePath
 * @param {string} chapterPath
 * @param {object} sessionInfo  Forwarded to createSessionLog.
 * @param {string} [ownerId]    Existing lock owner; if omitted endSession
 *   acquires the lock for the final write.
 * @param {{ interrupted?:boolean }} [opts]
 * @returns {Promise<{ok:true, sessionLogPath:string}
 *                  | {ok:false, reason:string}>}
 */
export async function endSession(
  basePath,
  chapterPath,
  sessionInfo,
  ownerId,
  opts = {},
) {
  const chapter = chapterSlugOf(chapterPath);
  const interrupted = opts && opts.interrupted === true;

  // Resolve/own the lock. If the caller holds it we still release here (this
  // is the session's single clean exit); if not, acquire it now.
  let owner = ownerId;
  let acquiredHere = false;
  if (!owner) {
    const lock = await acquireLock(basePath, 'learn', chapter);
    if (!lock.success) {
      return { ok: false, reason: lockReason(lock.reason) };
    }
    owner = lock.ownerId;
    acquiredHere = true;
  }

  try {
    const when = new Date();
    const logContent = createSessionLog({
      ...sessionInfo,
      chapter: (sessionInfo && sessionInfo.chapter) || chapter,
    });
    const logPath = resolvePath(
      chapterPath,
      'sessions',
      sessionLogFilename(when),
    );
    await writeMarkdownAtomic(logPath, logContent);

    if (!interrupted) {
      // Clean boundary → ensure no lingering active-session.md (§3.7 (c)).
      await rmIfExists(activeSessionPathOf(chapterPath));
    }
    // interrupted === true → KEEP active-session.md (AC-15 resume anchor).

    return { ok: true, sessionLogPath: logPath };
  } finally {
    // ALWAYS release — whether we acquired it here or the caller handed us an
    // existing owner token (endSession is the single clean exit).
    await releaseLock(basePath, owner);
    void acquiredHere; // documented: release happens regardless of origin.
  }
}

// ─── checkSourceFidelity (AC-07 heuristic aid) ────────────────────────────────

/**
 * Tokenize prose into lowercase word tokens for the fidelity heuristic.
 * Splits on any non-alphanumeric run, drops pure-numeric tokens and tokens
 * shorter than 3 characters (too noisy to be a salient concept word).
 * @param {string} s
 * @returns {string[]}
 */
function tokenize(s) {
  return String(s)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 3 && !/^\d+$/.test(t));
}

/**
 * Heuristic source-fidelity check (AC-07 SUPPORT — the binding guarantee is
 * SKILL.md's behavioral constraint, this is a self-check tripwire).
 *
 * Flags salient content tokens that appear in `explanation` but NOT anywhere
 * in `unitContent` (case-insensitive; common stopwords ignored; tokens < 3
 * chars and pure-numeric tokens ignored). Such a token is likely an
 * introduced, non-source concept (e.g. "blockchain" in an economics unit).
 *
 * LIMITS (documented, by design): this is a lexical tripwire, not a semantic
 * proof. It cannot recognise paraphrase, morphological variants (plurals,
 * tense), synonyms, or numeric/derived facts; a sufficiently reworded foreign
 * idea can slip past, and an unusual-but-faithful word could false-positive.
 * SKILL.md instructs Claude to (a) self-check with this AND (b) never
 * introduce non-source concepts regardless of what the heuristic says.
 *
 * @param {string} explanation The explanation Claude is about to deliver.
 * @param {string} unitContent The full source unit file content.
 * @returns {{ ok:boolean, foreignTerms:string[] }} foreignTerms is the de-
 *   duplicated, input-order list of explanation tokens absent from the source.
 */
export function checkSourceFidelity(explanation, unitContent) {
  const sourceSet = new Set(tokenize(unitContent));
  const seen = new Set();
  const foreign = [];
  for (const tok of tokenize(explanation)) {
    if (STOPWORDS.has(tok)) continue;
    if (sourceSet.has(tok)) continue;
    if (seen.has(tok)) continue;
    seen.add(tok);
    foreign.push(tok);
  }
  return { ok: foreign.length === 0, foreignTerms: foreign };
}
