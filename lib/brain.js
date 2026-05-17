/**
 * brain.js — Core file-system operations for the Study Assistant "Brain".
 *
 * The Brain is a portable on-disk directory tree:
 *
 *   Brain/
 *   ├── registry.md                              (Brain root)
 *   ├── brain.lock                               (Brain root, advisory lock)
 *   ├── {Subject}/                               Title case, no abbreviation
 *   │   ├── {Course-Professor}/                  Hyphenated
 *   │   │   ├── goals.md                         (course level)
 *   │   │   └── {Chapter}/                       slug-case (ch01-foo)
 *   │   │       ├── progress.md
 *   │   │       ├── unit-index.md
 *   │   │       ├── source/
 *   │   │       ├── units/                       01-topic.md (zero-padded)
 *   │   │       ├── active-session.md
 *   │   │       ├── sessions/
 *   │   │       └── tests/
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (all paths are OS-native; callers pass `basePath` explicitly —
 * nothing is hardcoded to ./Brain/):
 *
 *   initBrain(basePath)                       → Promise<string>  (idempotent)
 *   resolvePath(basePath, ...segments)        → string           (sync)
 *   ensureDir(dirPath)                        → Promise<void>    (idempotent)
 *   readMarkdown(filePath)                    → Promise<string|null>
 *                                               null on ENOENT (never throws
 *                                               for a missing file)
 *   writeMarkdownAtomic(filePath, content)    → Promise<void>
 *   acquireLock(basePath, spoke, chapter)     → Promise<{success:true,
 *                                                 ownerId:string}
 *                                               | {success:false,reason}>
 *   releaseLock(basePath, ownerId)            → Promise<boolean>
 *   isLocked(basePath)                        → Promise<boolean>
 *   listChapters(basePath, subject, course)   → Promise<string[]>
 *   scanBrain(basePath)                       → Promise<BrainIndex>
 *
 * ─────────────────────────────────────────────────────────────────────────
 * resolvePath signature (decision):
 *   resolvePath(basePath, ...segments)
 *   Variadic — `basePath` (the Brain root) is always the first arg, followed
 *   by any of: subject, course, chapter, ...rest. This single signature
 *   covers every consumer in Tasks 3–8:
 *     • Brain-root file : resolvePath(base, 'registry.md')
 *     • course-level    : resolvePath(base, subject, course, 'goals.md')
 *     • chapter dir     : resolvePath(base, subject, course, chapter)
 *     • deep unit file  : resolvePath(base, subject, course, chapter,
 *                                     'units', '01-intro.md')
 *   null/undefined/'' segments are filtered out (so callers can pass optional
 *   levels without building arrays), then the remainder is joined via
 *   `path.resolve(basePath, ...segments)`. Consequences of `path.resolve`
 *   (not `path.join`):
 *     (a) the result is ALWAYS an absolute, OS-native path (backslashes on
 *         win32) — even if `basePath` were relative it would be resolved
 *         against process.cwd();
 *     (b) any absolute segment is treated as a NEW root and discards earlier
 *         segments. This is an accepted/defensive property: Task callers
 *         always pass an absolute Brain root and relative slug segments, so
 *         the discard branch is never exercised in normal use, and it cannot
 *         silently produce a non-absolute path.
 *
 * scanBrain return shape (decision):
 *   {
 *     subjects: [
 *       { name: string,
 *         courses: [ { name: string, chapters: string[] } ] }
 *     ]
 *   }
 *   `chapters` is the list of chapter directory names (slugs). This is
 *   sufficient for Task 6/Hub to rebuild a corrupt registry.md purely from a
 *   disk scan. `.importing/` and any `.backup-*` directory are skipped at
 *   EVERY level (root-as-subject, course, and chapter).
 *
 * brain.lock file format (Spec §3.9 + authorized internal Owner field):
 *   # Brain Lock
 *
 *   - **Spoke:** learn
 *   - **PID:** 12345
 *   - **Chapter:** ch01-introduction
 *   - **Timestamp:** 2026-05-16T14:30:00.000Z   (ISO 8601, read from content)
 *   - **Owner:** 12345-1234567890123-<uuid>      (collision-resistant token)
 *
 *   Owner is a per-acquisition, collision-resistant token. Release/ownership
 *   checks compare the persisted Owner token ONLY — never bare PID equality
 *   (OS PIDs are reused; a reused PID must not be mistaken for ownership).
 *
 * Implemented in Task 2.
 */

import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Staleness threshold for brain.lock, in milliseconds (Spec §3.9 / §5.2:
 * 5 minutes). Exported so tests can construct a deterministically-stale lock
 * by writing a Timestamp this far in the past — no real waiting, no time
 * mocking.
 * @type {number}
 */
export const LOCK_STALE_MS = 5 * 60 * 1000;

/**
 * Lock file name, relative to the Brain root (Spec §3.9: `Brain/brain.lock`).
 * @type {string}
 */
export const LOCK_FILENAME = 'brain.lock';

/**
 * Directory-name predicates for scanBrain: staging dir `.importing/` and any
 * backup snapshot `.backup-*` are runtime artifacts and never part of the
 * logical Brain structure (Spec §5.3; .gitignore lists them).
 * @param {string} name
 * @returns {boolean} true if the directory must be ignored by scanBrain.
 */
function isIgnoredDir(name) {
  return name === '.importing' || name.startsWith('.backup-');
}

/**
 * Create the Brain root directory if it does not exist. Idempotent — does not
 * error if the directory already exists (recursive mkdir).
 * @param {string} basePath Absolute path to the Brain root.
 * @returns {Promise<string>} The (existing) Brain root path.
 */
export async function initBrain(basePath) {
  await fsp.mkdir(basePath, { recursive: true });
  return basePath;
}

/**
 * Build a Brain-relative path. See module header for the full signature
 * rationale. null/undefined/'' segments are dropped; remaining segments are
 * coerced to string and passed to `path.resolve(basePath, ...segments)` (NOT
 * path.join) — so the result is always absolute and OS-native, and any
 * absolute segment would become a new root (a defensive property; callers
 * always pass an absolute basePath + relative slugs).
 * @param {string} basePath Absolute Brain root path.
 * @param {...(string|number|null|undefined)} segments
 *   Ordered path segments (e.g. subject, course, chapter, ...rest).
 * @returns {string} Absolute, OS-native path (backslashes on win32).
 */
export function resolvePath(basePath, ...segments) {
  const clean = segments
    .filter((s) => s !== null && s !== undefined && s !== '')
    .map((s) => String(s));
  return path.resolve(basePath, ...clean);
}

/**
 * Recursively create a directory. Idempotent.
 * @param {string} dirPath
 * @returns {Promise<void>}
 */
export async function ensureDir(dirPath) {
  await fsp.mkdir(dirPath, { recursive: true });
}

/**
 * Read a Markdown (or any text) file as UTF-8.
 * @param {string} filePath
 * @returns {Promise<string|null>} File content, or `null` if the file (or a
 *   parent path component) does not exist. ENOENT is swallowed and returned
 *   as null — this function MUST NOT throw for a missing file. Other IO
 *   errors (EACCES, EISDIR, …) propagate.
 */
export async function readMarkdown(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Atomically (best-effort on Windows) write `content` to `filePath`.
 *
 * Algorithm (Spec §5.2):
 *   1. Recursive mkdir of the parent directory.
 *   2. Write `content` to `{filePath}.tmp` as UTF-8, LF, no BOM.
 *   3. rename `{filePath}.tmp` → `{filePath}`.
 *
 * POSIX `rename` atomically replaces an existing destination. Windows
 * `rename` (MoveFileEx without REPLACE_EXISTING semantics, which Node's
 * fs.rename does not request) FAILS with EEXIST/EPERM when the destination
 * already exists. So on a rename failure we fall back to a best-effort
 * replace: unlink the destination, then rename the temp into place.
 *
 * ── Accepted Windows race window (documented, per Spec §5.2/§5.3) ──
 * Between the destination unlink and the follow-up rename there is a brief
 * window in which `{filePath}` does not exist. v1 explicitly accepts this
 * small Windows-only race (advisory locking already serializes well-behaved
 * spokes). If even the fallback rename fails, the `.tmp` file is LEFT IN
 * PLACE so the content can be recovered manually (Spec §5.3: "Atomic write
 * fails (rename) → leave .tmp file for manual recovery"), and the original
 * error is re-thrown.
 *
 * @param {string} filePath
 * @param {string} content
 * @returns {Promise<void>}
 */
export async function writeMarkdownAtomic(filePath, content) {
  const tmpPath = `${filePath}.tmp`;
  await fsp.mkdir(path.dirname(filePath), { recursive: true });

  // UTF-8, no BOM. Caller is responsible for LF line endings in `content`;
  // we never inject a BOM or rewrite newlines.
  await fsp.writeFile(tmpPath, content, { encoding: 'utf8' });

  try {
    await fsp.rename(tmpPath, filePath);
  } catch (renameErr) {
    // POSIX replaces in-place, so this branch is effectively Windows-only
    // (EEXIST / EPERM when the destination already exists). Best-effort
    // replace: drop the destination, then move the temp into place.
    try {
      await fsp.rm(filePath, { force: true });
      await fsp.rename(tmpPath, filePath);
    } catch {
      // Final failure — leave {filePath}.tmp on disk for manual recovery
      // and surface the original rename error to the caller.
      throw renameErr;
    }
  }
}

/**
 * Serialize the §3.9 lock body (+ Owner field).
 * @param {{spoke:string, pid:number, chapter:string, timestamp:string,
 *          owner:string}} fields
 * @returns {string}
 */
function formatLock({ spoke, pid, chapter, timestamp, owner }) {
  return [
    '# Brain Lock',
    '',
    `- **Spoke:** ${spoke}`,
    `- **PID:** ${pid}`,
    `- **Chapter:** ${chapter}`,
    `- **Timestamp:** ${timestamp}`,
    `- **Owner:** ${owner}`,
    '',
  ].join('\n');
}

/**
 * Parse a brain.lock body. Tolerant of surrounding whitespace; only the
 * fields needed for staleness + ownership checks are extracted.
 * @param {string} body
 * @returns {{timestamp: string|null, owner: string|null, chapter: string|null,
 *            pid: string|null}}
 */
function parseLock(body) {
  const field = (label) => {
    const m = body.match(
      new RegExp(`^- \\*\\*${label}:\\*\\*\\s*(.+?)\\s*$`, 'm'),
    );
    return m ? m[1] : null;
  };
  return {
    timestamp: field('Timestamp'),
    owner: field('Owner'),
    chapter: field('Chapter'),
    pid: field('PID'),
  };
}

/**
 * Decide whether a parsed lock is stale. Staleness is derived from the
 * Timestamp field IN THE FILE CONTENT — never from filesystem mtime (mtime
 * is unreliable across copy/restore, and the Brain dir is portable). An
 * unparseable/missing/invalid timestamp is treated as STALE (a corrupt lock
 * must not wedge the Brain forever).
 * @param {string|null} timestamp ISO string from the lock body.
 * @param {number} [now=Date.now()]
 * @returns {boolean}
 */
function isStaleTimestamp(timestamp, now = Date.now()) {
  if (!timestamp) return true;
  const t = Date.parse(timestamp);
  if (Number.isNaN(t)) return true;
  return now - t >= LOCK_STALE_MS;
}

/**
 * Generate a per-acquisition, collision-resistant owner token. Combines the
 * PID, a high-resolution monotonic counter, and a random UUID so that a
 * reused OS PID can never be mistaken for the same logical owner.
 * @returns {string}
 */
function newOwnerToken() {
  return `${process.pid}-${process.hrtime.bigint()}-${randomUUID()}`;
}

/**
 * Acquire the advisory `brain.lock` (Spec §5.2 algorithm, implemented
 * precisely):
 *
 *   1. Atomic exclusive-create (`wx`) of Brain/brain.lock.
 *   2. Success → lock acquired.
 *   3. Failure (EEXIST) → read existing lock, check Timestamp:
 *      a. fresh (< 5 min)  → refuse: "Another study session is active for
 *         [chapter]".
 *      b. stale (>= 5 min) → delete it, then re-attempt the `wx` create.
 *      c. re-create fails  → refuse (another session claimed it in the
 *         window) — lock-contention reason. NO loop, NO force-overwrite.
 *
 * The lock body persists a collision-resistant Owner token; the same token
 * is returned as `ownerId` and is the ONLY thing releaseLock will accept.
 *
 * @param {string} basePath Brain root.
 * @param {string} spoke Spoke name acquiring the lock (e.g. 'learn').
 * @param {string} chapter Chapter slug the lock pertains to.
 * @param {{ _onAfterStaleDetected?: () => (void|Promise<void>) }} [options]
 *   Internal test seam ONLY. `_onAfterStaleDetected` is invoked exactly once,
 *   AFTER a stale lock is detected but BEFORE this call deletes it and
 *   re-creates its own — i.e. precisely the §5.2 step-3b window in which a
 *   concurrent session could claim the lock. Production callers (Tasks 3–8)
 *   never pass this; the default is a no-op, so the public behavior is the
 *   §5.2 algorithm verbatim. It exists so the documented step-3c race
 *   ("re-create fails because another session claimed it") can be exercised
 *   deterministically with real filesystem calls and zero module mocking.
 * @returns {Promise<{success:true, ownerId:string}
 *                  | {success:false, reason:string}>}
 */
export async function acquireLock(basePath, spoke, chapter, options = {}) {
  // options: internal test seam only — see JSDoc; production callers (Tasks 3–8) pass nothing
  const onAfterStaleDetected = options._onAfterStaleDetected;
  const lockPath = path.join(basePath, LOCK_FILENAME);
  await fsp.mkdir(basePath, { recursive: true });

  const ownerId = newOwnerToken();
  const body = formatLock({
    spoke,
    pid: process.pid,
    chapter,
    timestamp: new Date().toISOString(),
    owner: ownerId,
  });

  // Step 1–2: try the exclusive create first.
  try {
    await fsp.writeFile(lockPath, body, { encoding: 'utf8', flag: 'wx' });
    return { success: true, ownerId };
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err;
    // fall through to step 3
  }

  // Step 3: a lock already exists — inspect its timestamp.
  let existing;
  try {
    existing = await fsp.readFile(lockPath, 'utf8');
  } catch (readErr) {
    if (readErr && readErr.code === 'ENOENT') {
      // The lock vanished between our failed create and this read. Retry the
      // exclusive create exactly once; if THAT loses too, report contention.
      try {
        await fsp.writeFile(lockPath, body, { encoding: 'utf8', flag: 'wx' });
        return { success: true, ownerId };
      } catch {
        return {
          success: false,
          reason: 'Lock contention — try again in a moment',
        };
      }
    }
    throw readErr;
  }

  const { timestamp } = parseLock(existing);

  if (!isStaleTimestamp(timestamp)) {
    // Step 3a: fresh lock — refuse.
    return {
      success: false,
      reason: `Another study session is active for ${chapter}`,
    };
  }

  // Step 3b: stale lock — delete it, then re-attempt the exclusive create.
  try {
    await fsp.unlink(lockPath);
  } catch (unlinkErr) {
    // Someone already removed it — that's fine, the re-create below decides.
    if (unlinkErr && unlinkErr.code !== 'ENOENT') {
      // Could not remove a stale lock (e.g. EPERM). Treat as contention
      // rather than forcing through.
      return {
        success: false,
        reason: 'Lock contention — try again in a moment',
      };
    }
  }

  // Test seam (default no-op): fire in the EXACT §5.2 step-3b→3c window —
  // after we removed the stale lock, before our exclusive re-create. A test
  // claims the lock here with a real `wx` write, deterministically forcing
  // the documented step-3c EEXIST outcome below with zero fs mocking.
  if (typeof onAfterStaleDetected === 'function') {
    await onAfterStaleDetected();
  }

  try {
    await fsp.writeFile(lockPath, body, { encoding: 'utf8', flag: 'wx' });
    return { success: true, ownerId };
  } catch (reErr) {
    if (reErr && reErr.code === 'EEXIST') {
      // Step 3c: another session claimed the lock in the window between our
      // delete and re-create. Documented race resolution: refuse, no retry.
      return {
        success: false,
        reason: 'Lock contention — try again in a moment',
      };
    }
    throw reErr;
  }
}

/**
 * Release the advisory lock — but ONLY if it is owned by this session.
 *
 * Reads the lock, compares the persisted Owner token to `ownerId`, and
 * unlinks the lock file ONLY on an exact Owner-token match. Ownership is
 * NEVER inferred from PID equality (OS PIDs are reused; a stale lock from a
 * dead process whose PID was reused must not be deletable by the unrelated
 * reuser).
 *
 * @param {string} basePath Brain root.
 * @param {string} ownerId The token returned by a successful acquireLock.
 * @returns {Promise<boolean>} true iff the lock existed, was owned by
 *   `ownerId`, and was deleted. false (never throws) if the lock is missing,
 *   unreadable, malformed, or owned by someone else.
 */
export async function releaseLock(basePath, ownerId) {
  const lockPath = path.join(basePath, LOCK_FILENAME);

  let body;
  try {
    body = await fsp.readFile(lockPath, 'utf8');
  } catch {
    // Missing or unreadable lock → nothing we own to release.
    return false;
  }

  const { owner } = parseLock(body);
  // Exact-match ownership ONLY. No PID fallback by design.
  if (!owner || owner !== ownerId) return false;

  try {
    await fsp.unlink(lockPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the Brain is currently locked by a *live* (fresh) session.
 * @param {string} basePath Brain root.
 * @returns {Promise<boolean>} true iff `brain.lock` exists AND its Timestamp
 *   is less than LOCK_STALE_MS old. A stale lock (or missing/corrupt lock)
 *   yields false.
 */
export async function isLocked(basePath) {
  const lockPath = path.join(basePath, LOCK_FILENAME);
  let body;
  try {
    body = await fsp.readFile(lockPath, 'utf8');
  } catch {
    return false;
  }
  const { timestamp } = parseLock(body);
  return !isStaleTimestamp(timestamp);
}

/**
 * List chapter directories for a given subject/course.
 * @param {string} basePath Brain root.
 * @param {string} subject Subject directory name.
 * @param {string} course Course-Professor directory name.
 * @returns {Promise<string[]>} Sorted chapter directory names. Empty array if
 *   the course directory does not exist. Files (e.g. goals.md) and ignored
 *   dirs (`.importing/`, `.backup-*`) are excluded.
 */
export async function listChapters(basePath, subject, course) {
  const coursePath = resolvePath(basePath, subject, course);
  let entries;
  try {
    entries = await fsp.readdir(coursePath, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  return entries
    .filter((e) => e.isDirectory() && !isIgnoredDir(e.name))
    .map((e) => e.name)
    .sort();
}

/**
 * @typedef {Object} BrainCourse
 * @property {string} name
 * @property {string[]} chapters
 */
/**
 * @typedef {Object} BrainSubject
 * @property {string} name
 * @property {BrainCourse[]} courses
 */
/**
 * @typedef {Object} BrainIndex
 * @property {BrainSubject[]} subjects
 */

/**
 * Walk the Brain directory and return a structured index suitable for
 * rebuilding a corrupt registry.md from disk (Spec §5.3).
 *
 * Structure depth: Brain / Subject / Course / Chapter. `.importing/` and any
 * `.backup-*` directory are skipped at EVERY level (so a `.backup-x`
 * masquerading as a subject, course, or chapter is excluded). Root-level
 * files (registry.md, brain.lock) and course-level files (goals.md) are
 * naturally excluded because only directories are descended.
 *
 * A missing Brain directory returns `{ subjects: [] }` (does not throw) so
 * Hub can offer a clean rebuild.
 *
 * @param {string} basePath Brain root.
 * @returns {Promise<BrainIndex>}
 */
export async function scanBrain(basePath) {
  /** @type {BrainIndex} */
  const index = { subjects: [] };

  const dirNames = async (dir) => {
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw err;
    }
    return entries
      .filter((e) => e.isDirectory() && !isIgnoredDir(e.name))
      .map((e) => e.name)
      .sort();
  };

  for (const subject of await dirNames(basePath)) {
    const subjectPath = path.join(basePath, subject);
    /** @type {BrainSubject} */
    const subjectEntry = { name: subject, courses: [] };

    for (const course of await dirNames(subjectPath)) {
      const coursePath = path.join(subjectPath, course);
      const chapters = await dirNames(coursePath);
      subjectEntry.courses.push({ name: course, chapters });
    }

    index.subjects.push(subjectEntry);
  }

  return index;
}
