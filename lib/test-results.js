/**
 * test-results.js — tests/test-{YYYYMMDD}-{HHMMSS}.md parser/serializer.
 *
 * Spec §3.6 format:
 *   # Test Results — ch01-introduction — 2026-05-18
 *
 *   ## Pass 1 — Dress Rehearsal
 *   - **Score:** 14/20 (70%)
 *   - **Time:** ~18 minutes
 *   - **Per-unit breakdown:**
 *     - 01-what-is-marketing: 5/5 (100%)
 *     - 02-marketing-mix: 3/5 (60%) *
 *
 *   ### Question Detail
 *   1. [MC] What is the primary goal of marketing? → **Correct** (Unit 01)
 *   2. [SA] Name the 4Ps → **Incorrect** — wrote "..." — correct: "..." (Unit 02)
 *
 *   ## Pass 2 — Remediation
 *   - **Scope:** Units 02, 04 (scored < 70%)
 *   - **Score:** 7/8 (87.5%)
 *   - **Per-unit breakdown:**
 *     - 02-marketing-mix: 4/4 (100%)
 *
 *   ## Final Assessment
 *   - **Adjusted score:** 85%
 *   - **Weak areas remaining:** Customer value proposition definition
 *   - **Recommendation:** Review Unit 04 before exam
 *
 * Schema rules (Spec §3.6): H1 = `Test Results — {chapter-slug} — {date}`;
 * Pass 1 always present; Pass 2 only if triggered (overall < 80% OR any unit
 * < 70%); written by the Test spoke, read by Hub (goal-progress aggregation)
 * and Learn (future review priorities).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * PURE module — NO filesystem IO, NO lib/brain.js import (Task 3 parser-purity
 * constraint). parse* normalizes \r\n / \r → \n, NEVER throws, returns
 * { data, errors } with salvaged data. Serializers emit LF only.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API (HARD CONTRACT — Task 8 Test imports the writer; Hub reads):
 *
 *   PerUnit = { slug:string, score:string, percent:number|null,
 *               weak:boolean }            // weak = trailing " *" in the file
 *   QDetail = { num:number, format:string, text:string, result:string,
 *               unit:string|null, detail:string|null }
 *   Pass    = { score:string|null, percent:number|null, time:string|null,
 *               scope:string|null,        // Pass 2 only ("Scope:")
 *               perUnit:PerUnit[], questionDetail:QDetail[] }
 *
 *   parseTestResults(content)
 *     → { data: {
 *           chapter:string, date:string,
 *           pass1: Pass,
 *           pass2: Pass|null,             // null when not triggered
 *           finalAssessment: {
 *             adjustedScore:string|null,  // raw e.g. "85%"
 *             adjustedPercent:number|null,// numeric 85
 *             weakAreas:string|null,
 *             recommendation:string|null
 *           }
 *         },
 *         errors: Array<{field:string,message:string}> }
 *
 *   createTestResults({ chapter, date, pass1, pass2?, finalAssessment })
 *     → string  (LF Markdown; pass2 null/omitted ⇒ no "## Pass 2" section)
 *
 *   testResultsFilename(date = new Date())
 *     → 'test-YYYYMMDD-HHMMSS.md'  (UTC components, zero-padded)
 *
 * Aggregation note for Hub: the latest test-*.md per chapter (lexicographic
 * filename order == chronological, by construction) gives
 * data.finalAssessment.adjustedPercent as the "last test score".
 */

import { normalize, extractBulletField } from './_md-util.js';

// ─── Internal helpers ─────────────────────────────────────────────────────────

/**
 * Extract a percent number from a "{score} ({pct}%)" or "{pct}%" string.
 * @param {string} s
 * @returns {number|null}
 */
function pctOf(s) {
  const m = String(s).match(/(-?\d+(?:\.\d+)?)\s*%/);
  return m ? Number(m[1]) : null;
}

/**
 * Parse a "Score:" value like `14/20 (70%)`.
 * @param {string} value
 * @returns {{score:string|null, percent:number|null}}
 */
function parseScoreValue(value) {
  const m = String(value).match(/^\s*([0-9]+(?:\.[0-9]+)?\/[0-9]+(?:\.[0-9]+)?)/);
  return { score: m ? m[1] : null, percent: pctOf(value) };
}

/**
 * Parse one per-unit breakdown line:
 *   `  - 02-marketing-mix: 3/5 (60%) *`
 * The trailing ` *` marks a weak unit (< 70%).
 * @param {string} line
 * @returns {{slug:string,score:string,percent:number|null,weak:boolean}|null}
 */
function parsePerUnitLine(line) {
  const m = line.match(/^\s*-\s+(.+?):\s+(.+?)\s*$/);
  if (!m) return null;
  const slug = m[1].trim();
  let rest = m[2].trim();
  let weak = false;
  if (rest.endsWith('*')) {
    weak = true;
    rest = rest.replace(/\s*\*\s*$/, '').trim();
  }
  const scoreMatch = rest.match(/^([0-9]+(?:\.[0-9]+)?\/[0-9]+(?:\.[0-9]+)?)/);
  return {
    slug,
    score: scoreMatch ? scoreMatch[1] : rest,
    percent: pctOf(rest),
    weak,
  };
}

/** Serialize a per-unit breakdown line (2-space indented sub-bullet). */
function serializePerUnitLine(u) {
  const pct = u.percent == null ? '' : ` (${u.percent}%)`;
  const star = u.weak ? ' *' : '';
  return `  - ${u.slug}: ${u.score}${pct}${star}`;
}

/**
 * Parse a Question Detail line:
 *   `1. [MC] text → **Correct** (Unit 01)`
 *   `2. [SA] text → **Incorrect** — extra detail (Unit 02)`
 * Loss-tolerant: the `→ **Result**` anchor and trailing `(Unit X)` are
 * located structurally; everything between them is `detail`.
 * @param {string} line
 * @returns {{num:number,format:string,text:string,result:string,
 *            unit:string|null,detail:string|null}|null}
 */
function parseQuestionDetailLine(line) {
  const head = line.match(/^\s*(\d+)\.\s+\[([A-Z]+)\]\s+([\s\S]*)$/);
  if (!head) return null;
  const num = Number(head[1]);
  const format = head[2];
  let body = head[3];

  // Split on the LAST " → **" so question text may contain arrows.
  const arrowIdx = body.lastIndexOf(' → **');
  if (arrowIdx === -1) {
    return { num, format, text: body.trim(), result: '', unit: null, detail: null };
  }
  const text = body.slice(0, arrowIdx).trim();
  let after = body.slice(arrowIdx + ' → '.length); // starts at "**Result**"

  const resMatch = after.match(/^\*\*([^*]+)\*\*\s*([\s\S]*)$/);
  let result = '';
  let trailing = '';
  if (resMatch) {
    result = resMatch[1].trim();
    trailing = resMatch[2];
  } else {
    trailing = after;
  }

  // Trailing "(Unit NN)" — take the LAST parenthesised group.
  let unit = null;
  let detail = null;
  const unitMatch = trailing.match(/\(([^()]*)\)\s*$/);
  if (unitMatch) {
    unit = unitMatch[1].trim();
    detail = trailing.slice(0, trailing.length - unitMatch[0].length).trim();
  } else {
    detail = trailing.trim();
  }
  // Normalise the leading "— " separator the serializer adds before detail.
  detail = detail.replace(/^—\s*/, '').trim();
  return {
    num,
    format,
    text,
    result,
    unit: unit || null,
    detail: detail || null,
  };
}

/** Serialize a Question Detail line. */
function serializeQuestionDetailLine(q) {
  const parts = [`${q.num}. [${q.format}] ${q.text} → **${q.result}**`];
  if (q.detail) parts.push(`— ${q.detail}`);
  if (q.unit) parts.push(`(${q.unit})`);
  return parts.join(' ');
}

/**
 * Slice the lines of one `## ` / `### ` section by exact header text.
 * @param {string[]} lines
 * @param {string} header e.g. "## Pass 1 — Dress Rehearsal"
 * @returns {string[]|null} lines of the section body (header excluded), or
 *   null if the header is not present.
 */
function sectionBody(lines, headerStartsWith) {
  const start = lines.findIndex((l) => l.startsWith(headerStartsWith));
  if (start === -1) return null;
  const level = headerStartsWith.startsWith('### ') ? 3 : 2;
  const stop = (l) => {
    if (level === 2) return l.startsWith('## ');
    return l.startsWith('## ') || l.startsWith('### ');
  };
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (stop(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start + 1, end);
}

/**
 * Parse a Pass block (Pass 1 or Pass 2). `passLines` is the body between the
 * `## Pass N …` header and the next `## ` header (so it includes the nested
 * `### Question Detail`).
 * @param {string[]} passLines
 * @returns {{score:string|null,percent:number|null,time:string|null,
 *            scope:string|null,perUnit:Array,questionDetail:Array}}
 */
function parsePassBlock(passLines) {
  let score = null;
  let percent = null;
  let time = null;
  let scope = null;
  const perUnit = [];
  const questionDetail = [];

  // Header bullets live before the "Per-unit breakdown:" / "### Question
  // Detail" markers.
  let inPerUnit = false;
  let inQDetail = false;
  for (const line of passLines) {
    if (line.startsWith('### ')) {
      inQDetail = /question detail/i.test(line);
      inPerUnit = false;
      continue;
    }
    if (/^-\s+\*\*Per-unit breakdown:\*\*/.test(line)) {
      inPerUnit = true;
      continue;
    }

    if (inQDetail) {
      if (!line.trim()) continue;
      const q = parseQuestionDetailLine(line);
      if (q) questionDetail.push(q);
      continue;
    }

    if (inPerUnit) {
      if (!line.trim()) continue;
      // A top-level bullet ends the per-unit sub-list.
      if (/^-\s+\*\*/.test(line)) {
        inPerUnit = false;
      } else {
        const u = parsePerUnitLine(line);
        if (u) perUnit.push(u);
        continue;
      }
    }

    const sc = extractBulletField(line, 'Score');
    if (sc !== null) {
      const parsed = parseScoreValue(sc);
      score = parsed.score;
      percent = parsed.percent;
    }
    const tm = extractBulletField(line, 'Time');
    if (tm !== null) time = tm;
    const scp = extractBulletField(line, 'Scope');
    if (scp !== null) scope = scp;
  }

  return { score, percent, time, scope, perUnit, questionDetail };
}

/** Empty Pass shape (used for salvage when Pass 1 is missing/corrupt). */
function emptyPass() {
  return {
    score: null,
    percent: null,
    time: null,
    scope: null,
    perUnit: [],
    questionDetail: [],
  };
}

// ─── parseTestResults ─────────────────────────────────────────────────────────

/**
 * Parse a test-results Markdown content string. Never throws; malformed input
 * yields structured errors plus a safe, fully-shaped data object.
 *
 * @param {string} content
 * @returns {{ data: { chapter:string, date:string, pass1:object,
 *             pass2:object|null, finalAssessment:object },
 *             errors: Array<{field:string,message:string}> }}
 */
export function parseTestResults(content) {
  const lines = normalize(String(content ?? '')).split('\n');
  /** @type {Array<{field:string,message:string}>} */
  const errors = [];

  // H1: "# Test Results — {chapter-slug} — {date}"
  const h1Line = lines.find((l) => l.startsWith('# Test Results — '));
  let chapter = '';
  let date = '';
  if (!h1Line) {
    errors.push({
      field: 'h1',
      message:
        'Missing or invalid H1: expected "# Test Results — {chapter-slug} — {date}"',
    });
  } else {
    const rest = h1Line.slice('# Test Results — '.length);
    const sep = rest.lastIndexOf(' — ');
    if (sep === -1) {
      errors.push({
        field: 'h1',
        message:
          'H1 does not match "# Test Results — {chapter-slug} — {date}" (missing date)',
      });
      chapter = rest.trim();
    } else {
      chapter = rest.slice(0, sep).trim();
      date = rest.slice(sep + 3).trim();
    }
  }

  // Pass 1 (required).
  const p1Lines = sectionBody(lines, '## Pass 1');
  let pass1;
  if (!p1Lines) {
    errors.push({
      field: 'pass1',
      message: 'Missing required "## Pass 1" section',
    });
    pass1 = emptyPass();
  } else {
    pass1 = parsePassBlock(p1Lines);
  }

  // Pass 2 (optional — null when not triggered).
  const p2Lines = sectionBody(lines, '## Pass 2');
  const pass2 = p2Lines ? parsePassBlock(p2Lines) : null;

  // Final Assessment.
  const faLines = sectionBody(lines, '## Final Assessment');
  let adjustedScore = null;
  let adjustedPercent = null;
  let weakAreas = null;
  let recommendation = null;
  if (faLines) {
    for (const line of faLines) {
      const adj = extractBulletField(line, 'Adjusted score');
      if (adj !== null) {
        adjustedScore = adj;
        adjustedPercent = pctOf(adj);
      }
      const wa = extractBulletField(line, 'Weak areas remaining');
      if (wa !== null) weakAreas = wa;
      const rec = extractBulletField(line, 'Recommendation');
      if (rec !== null) recommendation = rec;
    }
  }

  return {
    data: {
      chapter,
      date,
      pass1,
      pass2,
      finalAssessment: {
        adjustedScore,
        adjustedPercent,
        weakAreas,
        recommendation,
      },
    },
    errors,
  };
}

// ─── createTestResults ────────────────────────────────────────────────────────

/**
 * Serialize a Pass block to Markdown lines (no surrounding blank lines).
 * @param {string} header e.g. "## Pass 1 — Dress Rehearsal"
 * @param {object} pass
 * @returns {string[]}
 */
function serializePassBlock(header, pass) {
  const out = [header];
  if (pass.scope != null) out.push(`- **Scope:** ${pass.scope}`);
  if (pass.score != null) {
    const pct = pass.percent == null ? '' : ` (${pass.percent}%)`;
    out.push(`- **Score:** ${pass.score}${pct}`);
  }
  if (pass.time != null) out.push(`- **Time:** ${pass.time}`);

  const perUnit = pass.perUnit || [];
  out.push('- **Per-unit breakdown:**');
  for (const u of perUnit) out.push(serializePerUnitLine(u));

  const qd = pass.questionDetail || [];
  if (qd.length > 0) {
    out.push('');
    out.push('### Question Detail');
    for (const q of qd) out.push(serializeQuestionDetailLine(q));
  }
  return out;
}

/**
 * Serialize a complete test-results document (LF only). `pass2` null/omitted
 * ⇒ no "## Pass 2" section (Spec §3.6: Pass 2 only if triggered).
 *
 * @param {{ chapter:string, date:string, pass1:object, pass2?:object|null,
 *           finalAssessment:object }} results
 * @returns {string}
 */
export function createTestResults(results = {}) {
  const {
    chapter = '',
    date = '',
    pass1 = emptyPass(),
    pass2 = null,
    finalAssessment = {},
  } = results;

  const blocks = [`# Test Results — ${chapter} — ${date}`, ''];

  blocks.push(...serializePassBlock('## Pass 1 — Dress Rehearsal', pass1));
  blocks.push('');

  if (pass2) {
    blocks.push(...serializePassBlock('## Pass 2 — Remediation', pass2));
    blocks.push('');
  }

  blocks.push('## Final Assessment');
  if (finalAssessment.adjustedScore != null) {
    blocks.push(`- **Adjusted score:** ${finalAssessment.adjustedScore}`);
  }
  if (finalAssessment.weakAreas != null) {
    blocks.push(
      `- **Weak areas remaining:** ${finalAssessment.weakAreas}`,
    );
  }
  if (finalAssessment.recommendation != null) {
    blocks.push(`- **Recommendation:** ${finalAssessment.recommendation}`);
  }

  return blocks.join('\n') + '\n';
}

// ─── testResultsFilename ──────────────────────────────────────────────────────

/**
 * Build the §3.6 artifact filename `test-{YYYYMMDD}-{HHMMSS}.md` from a Date
 * (UTC components — deterministic, lexicographically chronological so Hub can
 * pick the latest by filename sort).
 *
 * @param {Date} [date=new Date()]
 * @returns {string}
 */
export function testResultsFilename(date = new Date()) {
  const p2 = (n) => String(n).padStart(2, '0');
  const y = date.getUTCFullYear();
  const mo = p2(date.getUTCMonth() + 1);
  const d = p2(date.getUTCDate());
  const h = p2(date.getUTCHours());
  const mi = p2(date.getUTCMinutes());
  const s = p2(date.getUTCSeconds());
  return `test-${y}${mo}${d}-${h}${mi}${s}.md`;
}
