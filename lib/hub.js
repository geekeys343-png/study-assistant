/**
 * hub.js — the deterministic dashboard / routing / goal-management logic that
 * the Hub skill (root SKILL.md) drives.
 *
 * ── Why this module exists separately from SKILL.md ─────────────────────────
 * A "hub" = an interactive SKILL.md (instructions Claude follows in a
 * conversation) PLUS a deterministic, unit-testable JS module it invokes
 * (the controller-set architecture established in Task 5 for the Ingest
 * spoke). ALL interactive decisions are passed in as ARGUMENTS so this module
 * is fully testable with zero prompting:
 *   - buildDashboard(basePath)                      → a pure data MODEL of the
 *                                                     dashboard (no rendering,
 *                                                     no prompting, no writes)
 *   - renderDashboard(model)                        → the plain-text dashboard
 *                                                     string (Spec §4.1 layout)
 *   - parseIntent(input, model)                     → a routing DECISION
 *   - addGoal / setGoalStatus / rebuildRegistry     → the only WRITERS; each
 *                                                     takes the lock, mutates
 *                                                     via the Task-3
 *                                                     serializers, releases in
 *                                                     a finally
 * SKILL.md gathers the actual conversational input (the user's typed line, the
 * goal name/date/chapters, the confirmation to rebuild) and calls these.
 *
 * ── Integration contracts honoured (from Task 5) ───────────────────────────
 * 1. REGISTRY IS AUTHORITATIVE FOR VISIBILITY. A chapter is listable/routable
 *    ONLY if it appears in registry.md. A chapter dir present on disk but
 *    absent from registry.md (e.g. an aborted ingest that only created
 *    `.importing/`) is INVISIBLE to the dashboard and to parseIntent. We never
 *    enumerate chapters from scanBrain for the dashboard — only from
 *    parseRegistry(registry.md).
 * 2. CORRUPT registry.md ⇒ rebuild offer. parseRegistry(...).errors non-empty
 *    ⇒ buildDashboard returns kind:'corrupt-registry'; rebuildRegistry()
 *    scans the disk via scanBrain BUT includes a chapter only if it has REAL
 *    content (`units/` OR `progress.md` present) — an `.importing/`-only /
 *    `.backup-*` dir is never resurrected — and writes the rebuilt file with
 *    the Task-3 registry serializer, lock-protected.
 *
 * ── Lock discipline (Spec §5.2/§5.3, AC-25) ────────────────────────────────
 * Reading/building the dashboard takes NO lock. Every WRITER (addGoal,
 * setGoalStatus, rebuildRegistry) MUST acquireLock → writeMarkdownAtomic →
 * releaseLock in a `finally`. On a failed acquisition it returns the
 * structured reason and writes NOTHING ("Another session is active." for a
 * fresh lock, "Lock contention — try again in a moment" for the stale+race).
 *
 * Goal progress is computed ON READ from progress.md + the latest
 * tests/test-*.md for each chapter (§6.1) — NEVER persisted into goals.md.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API:
 *
 *   buildDashboard(basePath, options?) → Promise<DashboardModel>
 *     options = { now?: Date, skipOnboarding?: boolean }
 *     DashboardModel = {
 *       kind: 'welcome'|'corrupt-registry'|'resume'|'goals'|'unguided',
 *       registryError: boolean,
 *       activeSession: null | { chapter, unit, phase, subject, course,
 *                               chapterPath },
 *       goals: GoalView[],          // ACTIVE/in-progress only, deadline-sorted
 *       allGoals: GoalView[],       // every goal (manage view), deadline-sorted
 *       chapters: ChapterView[],    // every registry chapter (unguided view)
 *       menu: MenuItem[],           // ordered actionable menu (Spec §4.1)
 *       profile: Profile|null,      // v2 personality profile (null = absent)
 *       profileError: null|'missing'|'parse-error',
 *       reviewsDue: ReviewDue[],    // chapters with concepts past nextReview
 *       streakDisplay: { count:number, active:boolean, atRisk:boolean },
 *       newUnlocks: [],             // populated by caller after session
 *     }
 *     ReviewDue = { chapter:string, chapterPath:string, count:number,
 *                   degraded:boolean }
 *     ChapterView = { subject, course, chapter, chapterPath, totalUnits,
 *                     completeUnits, needsReviewUnits, pendingUnits,
 *                     started, lastStudied, nextUnit,
 *                     lastTestPercent, lastTestDate }
 *     GoalView    = { subject, course, name, date, status, notes,
 *                     daysUntil:number|null, chapters: ChapterView[],
 *                     missingChapters: string[],
 *                     aggregate:{ totalUnits, completeUnits } }
 *     MenuItem    = { index:number, label:string, action, chapter?,
 *                     chapterPath?, subject?, course?, unit? }
 *
 *   renderDashboard(model) → string   (plain text, ≤80 cols, no emoji)
 *
 *   parseIntent(input, model) → {
 *       action:'ingest'|'learn'|'test'|'new-goal'|'manage-goals'|'resume'
 *              |'review'|'edit-profile'|'unknown',
 *       files?, chapter?, chapterPath?, subject?, course?, unit?, menuIndex? }
 *
 *   addGoal(basePath, subject, course, { name, date, chapters, status?,
 *           notes? }) → Promise<{ ok:true } | { ok:false, reason }>
 *
 *   setGoalStatus(basePath, subject, course, goalName, status)
 *           → Promise<{ ok:true } | { ok:false, reason }>
 *
 *   rebuildRegistry(basePath)
 *           → Promise<{ ok:true, chaptersRecovered:number }
 *                   | { ok:false, reason }>
 */

import * as fsp from 'node:fs/promises';
import {
  resolvePath,
  readMarkdown,
  writeMarkdownAtomic,
  acquireLock,
  releaseLock,
  scanBrain,
} from './brain.js';
import { parseRegistry, addRegistryEntry } from './registry.js';
import { parseGoals, createGoal, updateGoalStatus } from './goals.js';
import { parseProgress } from './progress.js';
import { parseActiveSession } from './active-session.js';
import { parseTestResults } from './test-results.js';
import { parseSessionLog } from './session-log.js';
import { loadProfile, getToneContext, PROFILE_FILENAME } from './personality.js';
import { loadConceptTracker, getReviewDue } from './techniques.js';

// ─── Constants ────────────────────────────────────────────────────────────────

/** Goal statuses that count as "active" for the upcoming-goals dashboard. */
const ACTIVE_GOAL_STATUSES = new Set(['active', 'in-progress']);

/** A reference date for "days until deadline". Injectable for tests via the
 *  `now` arg threaded through buildDashboard → enrichGoal. */
function todayUtc(now = new Date()) {
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
  );
}

// ─── FS scan helpers (read-only) ──────────────────────────────────────────────

/**
 * List directory entry names (no throw on ENOENT).
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function listDir(dir) {
  try {
    return await fsp.readdir(dir);
  } catch {
    return [];
  }
}

/**
 * Whether `p` exists (file or dir).
 * @param {string} p
 * @returns {Promise<boolean>}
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
 * Read the latest tests/test-*.md for a chapter and return its parsed data,
 * or null if there are none. "Latest" = lexicographically-greatest filename;
 * testResultsFilename's `test-YYYYMMDD-HHMMSS.md` makes that chronological by
 * construction. Parse errors are swallowed (the dashboard degrades, it never
 * crashes on a bad artifact).
 * @param {string} chapterPath
 * @returns {Promise<object|null>}
 */
async function latestTestResult(chapterPath) {
  const dir = resolvePath(chapterPath, 'tests');
  const names = (await listDir(dir))
    .filter((n) => /^test-\d{8}-\d{6}\.md$/.test(n))
    .sort();
  if (names.length === 0) return null;
  const content = await readMarkdown(resolvePath(dir, names[names.length - 1]));
  if (content == null) return null;
  const { data } = parseTestResults(content);
  return data;
}

/**
 * Read the latest sessions/session-*.md for a chapter and return its parsed
 * data, or null. Same "latest by filename" rule as the test artifacts.
 * @param {string} chapterPath
 * @returns {Promise<object|null>}
 */
async function latestSession(chapterPath) {
  const dir = resolvePath(chapterPath, 'sessions');
  const names = (await listDir(dir))
    .filter((n) => /^session-\d{8}-\d{6}\.md$/.test(n))
    .sort();
  if (names.length === 0) return null;
  const content = await readMarkdown(resolvePath(dir, names[names.length - 1]));
  if (content == null) return null;
  const { data } = parseSessionLog(content);
  return data;
}

/**
 * Build a ChapterView for one registry-listed chapter by reading progress.md
 * (+ latest test/session artifacts) ON READ. A chapter with no/corrupt
 * progress.md still yields a safe, zeroed view (the dashboard degrades).
 * @param {string} basePath
 * @param {string} subject
 * @param {string} course
 * @param {string} chapter
 * @returns {Promise<object>}
 */
async function buildChapterView(basePath, subject, course, chapter) {
  const chapterPath = resolvePath(basePath, subject, course, chapter);
  const progressContent = await readMarkdown(
    resolvePath(chapterPath, 'progress.md'),
  );

  let units = [];
  if (progressContent != null) {
    const { data } = parseProgress(progressContent);
    units = data.units || [];
  }

  const totalUnits = units.length;
  const completeUnits = units.filter((u) => u.status === 'complete').length;
  const needsReviewUnits = units.filter(
    (u) => u.status === 'needs-review',
  ).length;
  const pendingUnits = units.filter((u) => u.status === 'pending').length;

  // Next unit to study: first needs-review, else first non-complete.
  const nextReview = units.find((u) => u.status === 'needs-review');
  const nextPending = units.find(
    (u) => u.status !== 'complete' && u.status !== 'needs-review',
  );
  const nextUnit = nextReview
    ? nextReview.slug
    : nextPending
    ? nextPending.slug
    : null;

  const test = await latestTestResult(chapterPath);
  const session = await latestSession(chapterPath);

  return {
    subject,
    course,
    chapter,
    chapterPath,
    totalUnits,
    completeUnits,
    needsReviewUnits,
    pendingUnits,
    started: completeUnits > 0 || needsReviewUnits > 0,
    lastStudied: session ? session.date || null : null,
    nextUnit,
    lastTestPercent:
      test && test.finalAssessment
        ? test.finalAssessment.adjustedPercent
        : null,
    lastTestDate: test ? test.date || null : null,
  };
}

// ─── buildDashboard ───────────────────────────────────────────────────────────

/**
 * Build the dashboard MODEL. Pure of prompting and of writes. Order of
 * precedence (Spec §4.1 behaviour matrix):
 *   1. No registry.md            → 'welcome'
 *   2. registry.md corrupt       → 'corrupt-registry'
 *   3. an active-session.md in a REGISTERED chapter → 'resume'
 *   4. ≥1 ACTIVE goal            → 'goals'
 *   5. otherwise                 → 'unguided'
 *
 * @param {string} basePath Brain root.
 * @param {{ now?: Date, skipOnboarding?: boolean }} [opts] `now` injects the
 *   reference date for "days until deadline" (tests); `skipOnboarding` (AC-46)
 *   suppresses the profile-missing error so v1 dashboards render without
 *   personality. Defaults to the real clock and false.
 * @returns {Promise<object>} DashboardModel (see module header).
 */
export async function buildDashboard(basePath, opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const skipOnboarding = opts.skipOnboarding === true;

  const empty = {
    kind: 'welcome',
    registryError: false,
    activeSession: null,
    goals: [],
    allGoals: [],
    chapters: [],
    menu: [],
    profile: null,
    profileError: null,
    reviewsDue: [],
    streakDisplay: { count: 0, active: false, atRisk: false },
    newUnlocks: [],
  };

  // ── Profile loading (v2 personality) ─────────────────────────────────────
  // Load profile BEFORE registry; profile errors are informational (the
  // dashboard NEVER throws on a bad/missing profile — it degrades to v1).
  let profile = null;
  let profileError = null;
  const profileResult = await loadProfile(basePath);
  if (profileResult.ok) {
    profile = profileResult.profile;
  } else if (profileResult.reason === 'missing') {
    profileError = skipOnboarding ? null : 'missing';
  } else {
    profileError = 'parse-error';
  }

  // (1) No registry.md → welcome (AC-23). readMarkdown returns null on ENOENT
  //     (missing Brain dir OR missing file) and never throws.
  const registryContent = await readMarkdown(
    resolvePath(basePath, 'registry.md'),
  );
  if (registryContent == null) {
    return { ...empty, kind: 'welcome', profile, profileError };
  }

  // (2) Corrupt registry → offer rebuild (contract #2 / Spec §5.3).
  const { data: regData, errors: regErrors } = parseRegistry(registryContent);
  if (regErrors.length > 0) {
    return {
      ...empty,
      kind: 'corrupt-registry',
      registryError: true,
      profile,
      profileError,
    };
  }

  // Registry is authoritative for visibility (contract #1): chapters come
  // ONLY from registry entries, never from a raw scanBrain enumeration.
  /** @type {Array<{subject,course,chapter}>} */
  const registryChapters = [];
  for (const entry of regData.entries) {
    for (const chapter of entry.chapters) {
      registryChapters.push({
        subject: entry.subject,
        course: entry.course,
        chapter,
      });
    }
  }

  // Build a ChapterView for every registry chapter (progress on read).
  const chapterViews = [];
  for (const rc of registryChapters) {
    chapterViews.push(
      await buildChapterView(basePath, rc.subject, rc.course, rc.chapter),
    );
  }
  const chapterByKey = new Map(
    chapterViews.map((c) => [`${c.subject} ${c.course} ${c.chapter}`, c]),
  );

  // (3) Active session: scan ONLY registry-listed chapters for
  //     active-session.md. An active-session.md inside a chapter dir that is
  //     not in the registry is invisible (contract #1).
  let activeSession = null;
  for (const cv of chapterViews) {
    const asContent = await readMarkdown(
      resolvePath(cv.chapterPath, 'active-session.md'),
    );
    if (asContent == null) continue;
    const { data: asData } = parseActiveSession(asContent);
    activeSession = {
      chapter: cv.chapter,
      unit: asData.unit || '',
      phase: asData.phase || '',
      subject: cv.subject,
      course: cv.course,
      chapterPath: cv.chapterPath,
    };
    break; // prioritise the first interrupted session found
  }

  // Goals: scan goals.md for every DISTINCT course that appears in the
  // registry (§3.3: goals.md is course-level). Missing goals.md → unguided
  // for that course (Spec §5.3: "proceed in unguided mode").
  const seenCourses = new Set();
  /** @type {object[]} */
  const allGoals = [];
  for (const rc of registryChapters) {
    const courseKey = `${rc.subject} ${rc.course}`;
    if (seenCourses.has(courseKey)) continue;
    seenCourses.add(courseKey);

    const goalsContent = await readMarkdown(
      resolvePath(basePath, rc.subject, rc.course, 'goals.md'),
    );
    if (goalsContent == null) continue;
    const { data: goalsData } = parseGoals(goalsContent);
    for (const g of goalsData.goals) {
      allGoals.push(
        enrichGoal(rc.subject, rc.course, g, chapterByKey, now),
      );
    }
  }

  const sortByDeadline = (a, b) => {
    // Goals with a parseable date sort ascending; undated goals sink last.
    const at = Date.parse(a.date);
    const bt = Date.parse(b.date);
    const av = Number.isNaN(at) ? Infinity : at;
    const bv = Number.isNaN(bt) ? Infinity : bt;
    if (av !== bv) return av - bv;
    return a.name.localeCompare(b.name);
  };

  allGoals.sort(sortByDeadline);
  const activeGoals = allGoals
    .filter((g) => ACTIVE_GOAL_STATUSES.has(g.status))
    .sort(sortByDeadline);

  // Decide the dashboard kind.
  let kind;
  if (activeSession) kind = 'resume';
  else if (activeGoals.length > 0) kind = 'goals';
  else kind = 'unguided';

  // ── Streak display (read-only computation from profile.rewards) ──────────
  let streakDisplay = { count: 0, active: false, atRisk: false };
  if (profile && profile.rewards) {
    const r = profile.rewards;
    const count = r.streakCount || 0;
    let active = count > 0;
    let atRisk = false;
    if (r.lastSessionDate) {
      const lastMs = Date.parse(r.lastSessionDate);
      if (!Number.isNaN(lastMs)) {
        const daysSince = Math.floor(
          (todayUtc(now).getTime() - Date.UTC(
            new Date(lastMs).getUTCFullYear(),
            new Date(lastMs).getUTCMonth(),
            new Date(lastMs).getUTCDate(),
          )) / (24 * 60 * 60 * 1000),
        );
        // Streak is at risk if last session was yesterday (still alive but
        // needs today's session). Streak is dead if > 1 day ago.
        if (daysSince > 1) active = false;
        else if (daysSince === 1) atRisk = true;
      }
    }
    streakDisplay = { count, active, atRisk };
  }

  // ── Review-due aggregation from concept trackers ───────────────────────
  // Read concept trackers from all chapters referenced by active goals.
  // If no active goals, scan all registry chapters.
  const reviewsDue = [];
  const reviewChapters = activeGoals.length > 0
    ? activeGoals.flatMap(g => g.chapters)
    : chapterViews;
  const seenReviewPaths = new Set();
  for (const cv of reviewChapters) {
    if (seenReviewPaths.has(cv.chapterPath)) continue;
    seenReviewPaths.add(cv.chapterPath);
    try {
      const tracker = await loadConceptTracker(cv.chapterPath);
      if (!tracker) continue;
      const due = getReviewDue(tracker, now);
      if (due.length === 0) continue;
      // Check degraded: skippedLines > 50% of totalLines
      const diag = tracker.diagnostics;
      const degraded = diag.totalLines > 0 &&
        diag.skippedLines / diag.totalLines > 0.5;
      reviewsDue.push({
        chapter: cv.chapter,
        chapterPath: cv.chapterPath,
        count: due.length,
        degraded,
      });
    } catch {
      // Swallow — the dashboard degrades, never crashes on a bad tracker.
    }
  }

  const model = {
    kind,
    registryError: false,
    activeSession,
    goals: activeGoals,
    allGoals,
    chapters: chapterViews,
    menu: [],
    profile,
    profileError,
    reviewsDue,
    streakDisplay,
    newUnlocks: [],
  };
  model.menu = buildMenu(model);
  return model;
}

/**
 * Enrich a parsed goal with deadline math + per-chapter progress aggregation
 * (computed ON READ; never written to goals.md). Chapters referenced by the
 * goal but not present in the registry are surfaced in `missingChapters`
 * (Spec §3.3 chapter-reference validation) rather than crashing.
 * @param {string} subject
 * @param {string} course
 * @param {{name,date,chapters,status,notes}} g
 * @param {Map<string,object>} chapterByKey
 * @param {Date} now
 * @returns {object} GoalView
 */
function enrichGoal(subject, course, g, chapterByKey, now) {
  const present = [];
  const missing = [];
  for (const slug of g.chapters) {
    const cv = chapterByKey.get(`${subject} ${course} ${slug}`);
    if (cv) present.push(cv);
    else missing.push(slug);
  }

  const aggregate = present.reduce(
    (acc, c) => {
      acc.totalUnits += c.totalUnits;
      acc.completeUnits += c.completeUnits;
      return acc;
    },
    { totalUnits: 0, completeUnits: 0 },
  );

  let daysUntil = null;
  const dt = Date.parse(g.date);
  if (!Number.isNaN(dt)) {
    const target = new Date(dt);
    const tUtc = Date.UTC(
      target.getUTCFullYear(),
      target.getUTCMonth(),
      target.getUTCDate(),
    );
    daysUntil = Math.round(
      (tUtc - todayUtc(now).getTime()) / (24 * 60 * 60 * 1000),
    );
  }

  return {
    subject,
    course,
    name: g.name,
    date: g.date,
    status: g.status,
    notes: g.notes,
    daysUntil,
    chapters: present,
    missingChapters: missing,
    aggregate,
  };
}

// ─── Menu construction ────────────────────────────────────────────────────────

/**
 * Build the ordered, actionable menu (Spec §4.1 numbered list). The menu is
 * what bare numeric input resolves against in parseIntent.
 * @param {object} model
 * @returns {Array<object>} MenuItem[]
 */
function buildMenu(model) {
  const items = [];
  const push = (label, action, extra = {}) =>
    items.push({ index: items.length + 1, label, action, ...extra });

  if (model.kind === 'welcome' || model.kind === 'corrupt-registry') {
    return items; // no numbered actions; SKILL.md drives the recovery copy
  }

  if (model.kind === 'resume' && model.activeSession) {
    const a = model.activeSession;
    push(
      `Resume ${a.chapter}${a.unit ? ` (${a.unit})` : ''}`,
      'resume',
      {
        chapter: a.chapter,
        chapterPath: a.chapterPath,
        subject: a.subject,
        course: a.course,
        unit: a.unit,
      },
    );
  }

  // Chapters that participate: for a goal board, the union of the active
  // goals' present chapters (deadline order, de-duped); otherwise every
  // registry chapter.
  let chapterList;
  if (model.kind === 'goals') {
    const seen = new Set();
    chapterList = [];
    for (const g of model.goals) {
      for (const c of g.chapters) {
        const k = `${c.subject} ${c.course} ${c.chapter}`;
        if (seen.has(k)) continue;
        seen.add(k);
        chapterList.push(c);
      }
    }
    // include any chapters not bound to a goal too, so they stay reachable
    for (const c of model.chapters) {
      const k = `${c.subject} ${c.course} ${c.chapter}`;
      if (!seen.has(k)) {
        seen.add(k);
        chapterList.push(c);
      }
    }
  } else {
    chapterList = model.chapters;
  }

  for (const c of chapterList) {
    const verb = c.started ? 'Continue' : 'Start';
    const tail =
      c.started && c.nextUnit ? ` (${c.nextUnit})` : '';
    push(`${verb} ${c.chapter}${tail}`, 'learn', {
      chapter: c.chapter,
      chapterPath: c.chapterPath,
      subject: c.subject,
      course: c.course,
    });
  }

  // A test option for the first started chapter (Spec §4.1 example item 3).
  const firstStarted = chapterList.find((c) => c.started) || chapterList[0];
  if (firstStarted) {
    push(`Take a test on ${firstStarted.chapter}`, 'test', {
      chapter: firstStarted.chapter,
      chapterPath: firstStarted.chapterPath,
      subject: firstStarted.subject,
      course: firstStarted.course,
    });
  }

  push('Add new study material', 'ingest');
  push('Manage goals', 'manage-goals');
  return items;
}

// ─── renderDashboard ──────────────────────────────────────────────────────────

const BAR_WIDTH = 10;

/**
 * Render a 10-cell ASCII progress bar `[###-------]`.
 * @param {number} done
 * @param {number} total
 * @returns {string}
 */
function progressBar(done, total) {
  const filled =
    total > 0 ? Math.round((done / total) * BAR_WIDTH) : 0;
  const f = Math.max(0, Math.min(BAR_WIDTH, filled));
  return `[${'#'.repeat(f)}${'-'.repeat(BAR_WIDTH - f)}]`;
}

/** Human deadline phrase for a daysUntil integer. */
function deadlinePhrase(daysUntil) {
  if (daysUntil == null) return 'no date';
  if (daysUntil === 0) return 'today';
  if (daysUntil < 0) return `overdue by ${-daysUntil} days`;
  return `${daysUntil} days`;
}

/**
 * Render the dashboard MODEL to the Spec §4.1 plain-text layout. No emoji, no
 * line wider than 80 columns. SKILL.md prints this verbatim.
 * @param {object} model
 * @returns {string}
 */
export function renderDashboard(model) {
  const L = [];
  L.push('Study Assistant');
  L.push('===============');
  L.push('');

  // ── Personality greeting (v2) ──────────────────────────────────────────
  if (model.profile) {
    const tone = getToneContext(model.profile, 'greeting');
    const greeting = tone.coreReaction || 'Ready to study?';
    L.push(`${tone.agentName} here. ${greeting}`);
    L.push('');
  }

  if (model.kind === 'welcome') {
    L.push('No study material yet.');
    L.push('');
    L.push('Drop your study files (PDF or PPTX) to get started, or run');
    L.push('/study ingest <file> to import your first chapter.');
    return L.join('\n');
  }

  if (model.kind === 'corrupt-registry') {
    L.push('registry.md could not be parsed (it appears corrupt).');
    L.push('');
    L.push('I can rebuild it from a scan of your Brain directory.');
    L.push('Aborted/partial imports are skipped. Rebuild it?');
    return L.join('\n');
  }

  if (model.kind === 'resume' && model.activeSession) {
    const a = model.activeSession;
    L.push(
      `You were mid-unit on ${a.chapter}${
        a.unit ? ` (${a.unit})` : ''
      }.`,
    );
    L.push('Resume where you left off?');
    L.push('');
  } else if (model.kind === 'goals') {
    for (const g of model.goals) {
      L.push(`Upcoming: ${g.name} — ${g.date} (${deadlinePhrase(g.daysUntil)})`);
      for (const c of g.chapters) {
        L.push(formatChapterLine(c));
      }
      for (const m of g.missingChapters) {
        L.push(`  (!) references missing chapter ${m}`);
      }
      L.push('');
    }
  } else {
    // unguided
    L.push('Chapters (no goal set — you are studying unguided):');
    for (const c of model.chapters) {
      L.push(formatChapterLine(c));
    }
    L.push('');
    L.push('Tip: say "new goal" to track progress toward an exam.');
    L.push('');
  }

  // ── Streak display (v2) ──────────────────────────────────────────────────
  if (model.profile && model.streakDisplay) {
    const s = model.streakDisplay;
    if (s.active && s.count > 0 && !s.atRisk) {
      L.push(`Day ${s.count} streak`);
    } else if (s.atRisk && s.count > 0) {
      L.push('Keep your streak alive!');
    } else if (!s.active && s.count > 0) {
      L.push('Streak ended');
    }
    // count === 0 → no streak line at all
  }

  // ── Review-due nudge (v2) ──────────────────────────────────────────────
  if (model.profile && model.reviewsDue && model.reviewsDue.length > 0) {
    for (const rd of model.reviewsDue) {
      L.push(`${rd.count} concepts due for review in ${rd.chapter}`);
      if (rd.degraded) {
        L.push(`Some review data in ${rd.chapter} needs repair`);
      }
    }
  }

  if (L[L.length - 1] !== '') L.push('');

  L.push('What would you like to do?');
  for (const item of model.menu) {
    L.push(`  ${item.index}. ${item.label}`);
  }

  // Defensive: clamp any over-long line to 80 cols (the §4.1 hard rule).
  return L.map((line) =>
    line.length > 80 ? line.slice(0, 80) : line,
  ).join('\n');
}

/**
 * Format one chapter progress line, e.g.
 *   `  ch01-introduction    [###-------] 3/7 units  — last studied May 16`
 * The chapter label is padded to a fixed width; the whole line stays ≤80.
 * @param {object} c ChapterView
 * @returns {string}
 */
function formatChapterLine(c) {
  const label = c.chapter.padEnd(22).slice(0, 22);
  const bar = progressBar(c.completeUnits, c.totalUnits);
  const counts =
    c.totalUnits > 0
      ? `${c.completeUnits}/${c.totalUnits} units`
      : 'not started';
  let line = `  ${label} ${bar} ${counts}`;
  if (c.lastStudied) line += `  — last studied ${c.lastStudied}`;
  else if (c.lastTestPercent != null) {
    line += `  — last test ${c.lastTestPercent}%`;
  }
  return line.length > 80 ? line.slice(0, 80) : line;
}

// ─── parseIntent ──────────────────────────────────────────────────────────────

/**
 * Quoted-path matcher: a `"..."` or `'...'` span whose inner text ends in
 * `.pdf`/`.pptx` immediately before the closing quote. Group 2 is the inner
 * path captured verbatim (quotes stripped). `(?:(?!\1).)*?` walks char by
 * char with a negative lookahead — linear, no catastrophic backtracking.
 * @type {RegExp}
 */
const QUOTED_FILE_RE = /(["'])((?:(?!\1).)*?\.(?:pdf|pptx))\1/gi;

/**
 * Unquoted-path matcher (run AFTER quoted spans are removed).
 *
 * Group 1 = the leading separator (input start OR a whitespace / `,` / `;`
 * list boundary) — captured ONLY so the captured path's true start offset is
 * `index + group1.length`; it is never part of the path.
 *
 * Group 2 = the path, one of two unambiguous shapes, each of which MUST end
 * with `.pdf`/`.pptx` as the FINAL segment immediately followed by a real
 * boundary (end, whitespace, quote, `,`, `;`):
 *
 *   (a) LEAD-PREFIXED — begins with an explicit path lead (`C:\`, `\\`,
 *       `./`, `../`, `/`, `~/`). Only this shape may contain interior spaces
 *       (real names like `./Lecture 1.pdf`, `./docs/My Notes.pptx`), because
 *       the lead unambiguously separates the path from any preceding prose
 *       verb (`ingest ./Lecture 1.pdf` → the verb is before the separator and
 *       the path starts at `./`).
 *   (b) BARE — a lead-less filename token with NO spaces and NO path
 *       separators (`slides.pdf`). A lead-less token is NOT allowed interior
 *       spaces: `My Notes.pptx` with no lead is genuinely ambiguous with
 *       prose, so spaced lead-less names must be quoted (handled by
 *       QUOTED_FILE_RE) — this is what stops the body from swallowing a
 *       preceding word like `import a.pdf`.
 *
 * The terminal-extension + boundary lookahead makes `archive.pdf.bak` NOT
 * match (the `.pdf`/`.pptx` is followed by `.`, not a boundary, and no other
 * start within the token yields a valid terminal extension). Every quantifier
 * is bounded by a required suffix → linear time, no catastrophic
 * backtracking.
 * @type {RegExp}
 */
const UNQUOTED_FILE_RE = new RegExp(
  '(^|[\\s,;])(' +
    // (a) lead-prefixed; interior spaces allowed (but never " , ; or quote)
    '(?:[A-Za-z]:\\\\|\\\\\\\\|\\.{1,2}[/\\\\]|~/|[/\\\\])[^"\',;]*?\\.(?:pdf|pptx)' +
    '|' +
    // (b) bare filename token; no spaces, no path separators
    '[^\\s"\',;/\\\\]+\\.(?:pdf|pptx)' +
    ')(?=$|[\\s"\',;])',
  'gi',
);

/**
 * Extract all `.pdf`/`.pptx` file paths from a raw user line, robustly:
 *   1. quoted paths (single OR double) → captured verbatim, quotes stripped,
 *      spaces preserved;
 *   2. then unquoted paths from the text with quoted spans blanked out, so
 *      space-containing names survive intact and the extension must be the
 *      terminal segment.
 * Paths are returned in their left-to-right order of appearance in the
 * original input (quoted and unquoted interleaved by start offset). Only
 * `.pdf`/`.pptx` are recognized. Decision-only: no IO, no side effects.
 *
 * @param {string} raw The original (untrimmed) user input.
 * @returns {string[]} Matched paths, in input order; `[]` if none.
 */
function extractFilePaths(raw) {
  /** @type {Array<{start:number, value:string}>} */
  const hits = [];

  // (1) Quoted spans. Record start offsets; blank them out (preserving
  //     length & non-newline layout) so the unquoted pass cannot re-match
  //     inside or across a quoted path.
  let masked = raw;
  QUOTED_FILE_RE.lastIndex = 0;
  let qm;
  while ((qm = QUOTED_FILE_RE.exec(raw)) !== null) {
    hits.push({ start: qm.index, value: qm[2] });
    masked =
      masked.slice(0, qm.index) +
      ' '.repeat(qm[0].length) +
      masked.slice(qm.index + qm[0].length);
    if (qm[0].length === 0) QUOTED_FILE_RE.lastIndex++; // safety, unreachable
  }

  // (2) Unquoted paths from the masked text. Group 1 is the leading
  //     separator (possibly empty at input start); group 2 is the path
  //     itself, captured intact. The path's true start offset is
  //     `index + group1.length` — robust even if a separator char also
  //     occurs inside the path.
  UNQUOTED_FILE_RE.lastIndex = 0;
  let um;
  while ((um = UNQUOTED_FILE_RE.exec(masked)) !== null) {
    const sep = um[1] || '';
    const groupStart = um.index + sep.length;
    hits.push({ start: groupStart, value: um[2] });
    // The separator is zero-width only at input start; advance lastIndex so a
    // run of paths sharing a single separator char can't loop on the same
    // position.
    if (um[0].length === 0) UNQUOTED_FILE_RE.lastIndex++; // safety, unreachable
  }

  return hits
    .sort((a, b) => a.start - b.start)
    .map((h) => h.value.trim())
    .filter(Boolean);
}

/**
 * Parse a user line into a routing DECISION against the dashboard model.
 * Decision-only — performs NO IO and NO writes. SKILL.md invokes the actual
 * spoke skill based on `action`.
 *
 * Recognition order (first match wins):
 *   1. one or more `*.pdf`/`*.pptx` tokens → ingest (files listed)
 *   2. "new goal" / "add … goal"          → new-goal
 *   3. "manage goals"                      → manage-goals
 *   4. "resume" / "yes" (only on a resume board) → resume
 *   5. a bare integer                      → resolve against model.menu
 *   6. "test <chapter>"                    → test (chapter must be in registry)
 *   7. "study|learn|continue|start <chapter>" OR a bare known chapter slug
 *                                          → learn
 *   8. otherwise                           → unknown
 *
 * Chapters are matched ONLY against model.chapters (registry-authoritative,
 * contract #1) — a slug not in the registry yields `unknown`, never a route.
 *
 * @param {string} input
 * @param {object} model DashboardModel from buildDashboard.
 * @returns {object} routing decision (see module header).
 */
export function parseIntent(input, model) {
  const raw = String(input ?? '');
  const text = raw.trim();
  const lower = text.toLowerCase();

  // (1) File paths → ingest.
  const files = extractFilePaths(raw);
  if (files.length > 0) {
    return { action: 'ingest', files };
  }

  // (2) New goal.
  if (
    /\bnew goal\b/.test(lower) ||
    /\badd (a )?(new )?goal\b/.test(lower) ||
    /\bcreate (a )?(new )?goal\b/.test(lower)
  ) {
    return { action: 'new-goal' };
  }

  // (3) Manage goals.
  if (
    /\bmanage goals?\b/.test(lower) ||
    /\bgoal (management|status)\b/.test(lower) ||
    lower === 'goals'
  ) {
    return { action: 'manage-goals' };
  }

  // (3a) Review / spaced repetition (v2).
  if (
    /\breview concepts?\b/.test(lower) ||
    /\bspaced repetition\b/.test(lower) ||
    lower === 'review'
  ) {
    return { action: 'review' };
  }

  // (3b) Edit profile / change settings (v2).
  if (
    /\bedit profile\b/.test(lower) ||
    /\bchange (settings|personality)\b/.test(lower) ||
    /\brename\b/.test(lower)
  ) {
    return { action: 'edit-profile' };
  }

  const menu = model && Array.isArray(model.menu) ? model.menu : [];
  const chapters = (model && model.chapters) || [];

  // (4) Resume affirmations only mean "resume" on a resume board.
  if (
    model &&
    model.kind === 'resume' &&
    model.activeSession &&
    (/\bresume\b/.test(lower) ||
      lower === 'yes' ||
      lower === 'y' ||
      /\bcontinue\b/.test(lower))
  ) {
    const a = model.activeSession;
    return {
      action: 'resume',
      chapter: a.chapter,
      chapterPath: a.chapterPath,
      subject: a.subject,
      course: a.course,
      unit: a.unit,
    };
  }

  // (5) Bare integer → menu item.
  if (/^\d+$/.test(lower)) {
    const idx = parseInt(lower, 10);
    const item = menu.find((m) => m.index === idx);
    if (item) {
      const { index, label, ...rest } = item;
      return { ...rest, menuIndex: idx };
    }
    return { action: 'unknown', menuIndex: idx };
  }

  // Helper: find a registry chapter whose slug appears as a whole token in
  // the input (case-insensitive). Registry-authoritative.
  const findChapter = () => {
    for (const c of chapters) {
      const re = new RegExp(
        `(?:^|\\s)${c.chapter.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|\\s|[.,!?])`,
        'i',
      );
      if (re.test(text)) return c;
    }
    return null;
  };

  // (6) Test.
  if (/\btest\b/.test(lower) || /\bquiz\b/.test(lower)) {
    const c = findChapter();
    if (c) {
      return {
        action: 'test',
        chapter: c.chapter,
        chapterPath: c.chapterPath,
        subject: c.subject,
        course: c.course,
      };
    }
    return { action: 'unknown' };
  }

  // (7) Study / learn / continue / start, or a bare known chapter slug.
  //     NOTE: "review" without a chapter slug is caught by (3a) above as the
  //     v2 review-concepts action. "review <chapter>" still falls through here
  //     to the learn action for backward compat with v1 (the learn spoke
  //     handles review-mode internally).
  if (
    /\b(study|learn|continue|start|review|teach)\b/.test(lower) ||
    findChapter()
  ) {
    const c = findChapter();
    if (c) {
      return {
        action: 'learn',
        chapter: c.chapter,
        chapterPath: c.chapterPath,
        subject: c.subject,
        course: c.course,
      };
    }
    return { action: 'unknown' };
  }

  // (8) Unrecognised.
  return { action: 'unknown' };
}

// ─── Goal writers (lock-protected) ────────────────────────────────────────────

/**
 * Map an acquireLock failure reason to the spec-mandated user message
 * (Spec §5.3). brain.js returns "Another study session is active for X" or
 * "Lock contention — try again in a moment"; we normalise the fresh-lock case
 * to the §5.3 wording while preserving the contention case.
 * @param {string} reason
 * @returns {string}
 */
function lockReason(reason) {
  if (reason && /lock contention/i.test(reason)) {
    return 'Lock contention — try again in a moment';
  }
  return 'Another session is active. Close it first.';
}

/**
 * Run `fn(ownerId)` while holding the Brain lock; release in a `finally`.
 * Reading is NOT lock-protected — only this writer path is. On a failed
 * acquisition NOTHING is written and the structured reason is returned.
 * @param {string} basePath
 * @param {string} scope Lock "chapter" field (course/chapter scope label).
 * @param {(ownerId:string)=>Promise<void>} fn
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
async function withLock(basePath, scope, fn) {
  const lock = await acquireLock(basePath, 'hub', scope);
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

/**
 * Create/append a goal in `Brain/{subject}/{course}/goals.md`, lock-protected
 * and atomic. If goals.md does not exist yet it is seeded with the §3.3 H1
 * `# Goals — {course}` first so the file round-trips through parseGoals.
 *
 * @param {string} basePath
 * @param {string} subject
 * @param {string} course
 * @param {{ name:string, date:string, chapters:string[], status?:string,
 *           notes?:string|null }} goal
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
export async function addGoal(basePath, subject, course, goal) {
  const goalsPath = resolvePath(basePath, subject, course, 'goals.md');
  return withLock(basePath, course, async () => {
    const existing = await readMarkdown(goalsPath);
    const base =
      existing != null && existing.trim() !== ''
        ? existing
        : `# Goals — ${course}\n`;
    const updated = createGoal(base, {
      name: goal.name,
      date: goal.date,
      chapters: goal.chapters || [],
      status: goal.status || 'active',
      notes: goal.notes ?? null,
    });
    await writeMarkdownAtomic(goalsPath, updated);
  });
}

/**
 * Update an existing goal's status (active→completed/closed etc.),
 * lock-protected and atomic. No-op-safe if the goal name is absent (the
 * Task-3 serializer simply returns the content unchanged); the write still
 * goes through atomically.
 *
 * @param {string} basePath
 * @param {string} subject
 * @param {string} course
 * @param {string} goalName
 * @param {string} status One of active|in-progress|completed|closed.
 * @returns {Promise<{ok:true}|{ok:false,reason:string}>}
 */
export async function setGoalStatus(
  basePath,
  subject,
  course,
  goalName,
  status,
) {
  const goalsPath = resolvePath(basePath, subject, course, 'goals.md');
  return withLock(basePath, course, async () => {
    const existing = await readMarkdown(goalsPath);
    if (existing == null) return; // nothing to update; write nothing
    const updated = updateGoalStatus(existing, goalName, status);
    await writeMarkdownAtomic(goalsPath, updated);
  });
}

// ─── rebuildRegistry (contract #2) ────────────────────────────────────────────

/**
 * Whether a chapter directory has REAL promoted content. Per contract #2 a
 * chapter is real iff it has `units/` OR `progress.md`. An `.importing/`-only
 * dir (aborted/in-progress import) or a `.backup-*` dir has neither and MUST
 * NOT be resurrected into the registry. (`scanBrain` already strips
 * `.importing/`/`.backup-*` *as directory names*, so a `.backup-*`
 * masquerading as a chapter never even reaches here — but we still verify
 * real content so an empty/partial chapter dir is excluded too.)
 * @param {string} chapterPath
 * @returns {Promise<boolean>}
 */
async function chapterHasRealContent(chapterPath) {
  if (await pathExists(resolvePath(chapterPath, 'progress.md'))) return true;
  if (await pathExists(resolvePath(chapterPath, 'units'))) return true;
  return false;
}

/**
 * Rebuild a corrupt/missing registry.md purely from a disk scan (Spec §5.3,
 * contract #2). Lock-protected and atomic. Only chapters with real content
 * are included; aborted-import / backup dirs are skipped. The rebuilt file is
 * serialized with the Task-3 registry serializer (`addRegistryEntry`) so it
 * round-trips through `parseRegistry` with zero errors.
 *
 * `Added`/`Last session` cannot be recovered from disk (they live only in the
 * lost registry) — they are set to today's date as a best-effort placeholder
 * (the schema requires them; this keeps the rebuilt file valid).
 *
 * @param {string} basePath Brain root.
 * @returns {Promise<{ok:true,chaptersRecovered:number}
 *                  | {ok:false,reason:string}>}
 */
export async function rebuildRegistry(basePath) {
  const lock = await acquireLock(basePath, 'hub', 'registry-rebuild');
  if (!lock.success) {
    return { ok: false, reason: lockReason(lock.reason) };
  }
  try {
    const index = await scanBrain(basePath);
    const today = new Date().toISOString().slice(0, 10);

    let content = '# Study Registry\n';
    let chaptersRecovered = 0;

    for (const subject of index.subjects) {
      for (const course of subject.courses) {
        const realChapters = [];
        for (const chapter of course.chapters) {
          const chapterPath = resolvePath(
            basePath,
            subject.name,
            course.name,
            chapter,
          );
          if (await chapterHasRealContent(chapterPath)) {
            realChapters.push(chapter);
          }
        }
        if (realChapters.length === 0) continue; // skip content-less courses
        chaptersRecovered += realChapters.length;
        content = addRegistryEntry(content, {
          subject: subject.name,
          course: course.name,
          chapters: realChapters,
          added: today,
          lastSession: today,
        });
      }
    }

    await writeMarkdownAtomic(resolvePath(basePath, 'registry.md'), content);
    return { ok: true, chaptersRecovered };
  } finally {
    await releaseLock(basePath, lock.ownerId);
  }
}
