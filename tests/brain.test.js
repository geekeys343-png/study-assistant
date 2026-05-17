/**
 * tests/brain.test.js
 *
 * Task 2 — Brain Library tests.
 *
 * Covers every bullet in the implementation plan's Tests list PLUS the
 * additional correctness cases mandated by the task brief:
 *   - PID-reuse owner-verification (releaseLock refuses when Owner token
 *     differs even if PID matches)
 *   - writeMarkdownAtomic overwriting an existing file (must pass on win32)
 *   - writeMarkdownAtomic creating missing parent dirs
 *   - scanBrain ignoring `.importing/` and `.backup-*` at every level
 *   - isLocked fresh vs stale
 *
 * Every test uses an isolated temp dir under os.tmpdir(); nothing ever
 * touches the real ./Brain/.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  initBrain,
  resolvePath,
  ensureDir,
  readMarkdown,
  writeMarkdownAtomic,
  acquireLock,
  releaseLock,
  isLocked,
  listChapters,
  scanBrain,
  LOCK_STALE_MS,
  LOCK_FILENAME,
} from '../lib/brain.js';

let tmpRoot;
let brainPath;

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'brain-test-'));
  brainPath = path.join(tmpRoot, 'Brain');
});

afterEach(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

/** Build the §3.9 lock-file body with an arbitrary timestamp/owner. */
function lockBody({
  spoke = 'learn',
  pid = process.pid,
  chapter = 'ch01-introduction',
  timestamp = new Date().toISOString(),
  owner = 'test-owner-token',
} = {}) {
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

const lockFilePath = () => path.join(brainPath, LOCK_FILENAME);

describe('initBrain', () => {
  it('creates the Brain root directory', async () => {
    expect(fs.existsSync(brainPath)).toBe(false);
    await initBrain(brainPath);
    expect(fs.existsSync(brainPath)).toBe(true);
    expect(fs.statSync(brainPath).isDirectory()).toBe(true);
  });

  it('is idempotent — no error if the directory already exists', async () => {
    await initBrain(brainPath);
    await expect(initBrain(brainPath)).resolves.not.toThrow();
    expect(fs.existsSync(brainPath)).toBe(true);
  });
});

describe('resolvePath', () => {
  it('resolves a Brain-root file (registry.md / brain.lock)', () => {
    const p = resolvePath(brainPath, 'registry.md');
    expect(p).toBe(path.join(brainPath, 'registry.md'));
  });

  it('resolves a subject directory', () => {
    const p = resolvePath(brainPath, 'Marketing');
    expect(p).toBe(path.join(brainPath, 'Marketing'));
  });

  it('resolves a course-level file (goals.md sits at course level)', () => {
    const p = resolvePath(
      brainPath,
      'Marketing',
      'Principles-of-Marketing-Dr-Ahmed',
      'goals.md',
    );
    expect(p).toBe(
      path.join(
        brainPath,
        'Marketing',
        'Principles-of-Marketing-Dr-Ahmed',
        'goals.md',
      ),
    );
  });

  it('resolves a chapter directory', () => {
    const p = resolvePath(
      brainPath,
      'Marketing',
      'Principles-of-Marketing-Dr-Ahmed',
      'ch01-introduction-to-marketing',
    );
    expect(p).toBe(
      path.join(
        brainPath,
        'Marketing',
        'Principles-of-Marketing-Dr-Ahmed',
        'ch01-introduction-to-marketing',
      ),
    );
  });

  it('resolves a deep unit file via ...rest segments', () => {
    const p = resolvePath(
      brainPath,
      'Financial Accounting',
      'Intro-to-Accounting-Dr-Sara',
      'ch02-balance-sheets',
      'units',
      '01-intro.md',
    );
    expect(p).toBe(
      path.join(
        brainPath,
        'Financial Accounting',
        'Intro-to-Accounting-Dr-Sara',
        'ch02-balance-sheets',
        'units',
        '01-intro.md',
      ),
    );
  });

  it('returns the base path itself when no extra segments are given', () => {
    expect(resolvePath(brainPath)).toBe(path.resolve(brainPath));
  });

  it('ignores null/undefined optional segments for ergonomic calling', () => {
    const p = resolvePath(brainPath, 'Marketing', null, undefined, 'goals.md');
    expect(p).toBe(path.join(brainPath, 'Marketing', 'goals.md'));
  });
});

describe('ensureDir', () => {
  it('recursively creates a nested directory', async () => {
    const deep = path.join(brainPath, 'a', 'b', 'c', 'd');
    await ensureDir(deep);
    expect(fs.existsSync(deep)).toBe(true);
    expect(fs.statSync(deep).isDirectory()).toBe(true);
  });

  it('is idempotent', async () => {
    const d = path.join(brainPath, 'x');
    await ensureDir(d);
    await expect(ensureDir(d)).resolves.not.toThrow();
  });
});

describe('readMarkdown', () => {
  it('returns null for a missing file (does NOT throw on ENOENT)', async () => {
    const missing = path.join(brainPath, 'does-not-exist.md');
    await expect(readMarkdown(missing)).resolves.toBeNull();
  });

  it('returns file content for an existing file', async () => {
    await ensureDir(brainPath);
    const f = path.join(brainPath, 'a.md');
    await fsp.writeFile(f, 'hello world', 'utf8');
    expect(await readMarkdown(f)).toBe('hello world');
  });

  it('returns null when the path is a directory parent that does not exist', async () => {
    const missing = path.join(brainPath, 'nope', 'deep', 'file.md');
    await expect(readMarkdown(missing)).resolves.toBeNull();
  });
});

describe('writeMarkdownAtomic', () => {
  it('creates missing parent directories and writes via a temp file', async () => {
    const target = path.join(brainPath, 'Sub', 'Course', 'ch01', 'progress.md');
    await writeMarkdownAtomic(target, 'progress content');
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('progress content');
    // The temp file must not survive a successful write.
    expect(fs.existsSync(`${target}.tmp`)).toBe(false);
  });

  it('overwrites an existing file (Windows rename-replace correctness)', async () => {
    const target = path.join(brainPath, 'overwrite.md');
    await writeMarkdownAtomic(target, 'first');
    expect(fs.readFileSync(target, 'utf8')).toBe('first');
    // This is the case that naive fs.rename fails on win32.
    await writeMarkdownAtomic(target, 'second');
    expect(fs.readFileSync(target, 'utf8')).toBe('second');
    expect(fs.existsSync(`${target}.tmp`)).toBe(false);
  });

  it('writes UTF-8 with no BOM', async () => {
    const target = path.join(brainPath, 'enc.md');
    await writeMarkdownAtomic(target, 'café — naïve');
    const buf = fs.readFileSync(target);
    // No UTF-8 BOM (EF BB BF) at the start.
    expect(buf[0]).not.toBe(0xef);
    expect(buf.toString('utf8')).toBe('café — naïve');
  });
});

describe('acquireLock / releaseLock', () => {
  it('acquireLock succeeds when no lock exists (exclusive-create)', async () => {
    const res = await acquireLock(brainPath, 'learn', 'ch01-introduction');
    expect(res.success).toBe(true);
    expect(typeof res.ownerId).toBe('string');
    expect(res.ownerId.length).toBeGreaterThan(0);
    expect(fs.existsSync(lockFilePath())).toBe(true);
    const body = fs.readFileSync(lockFilePath(), 'utf8');
    expect(body).toContain('# Brain Lock');
    expect(body).toContain('- **Spoke:** learn');
    expect(body).toContain('- **Chapter:** ch01-introduction');
    expect(body).toContain(`- **Owner:** ${res.ownerId}`);
    expect(body).toContain(`- **PID:** ${process.pid}`);
  });

  it('acquireLock fails when a fresh lock exists', async () => {
    await ensureDir(brainPath);
    await fsp.writeFile(
      lockFilePath(),
      lockBody({ timestamp: new Date().toISOString() }),
      'utf8',
    );
    const res = await acquireLock(brainPath, 'learn', 'ch01-introduction');
    expect(res.success).toBe(false);
    expect(res.reason).toMatch(/active/i);
    expect(res.reason).toContain('ch01-introduction');
  });

  it('acquireLock succeeds when a stale lock exists (>5min) and re-acquires', async () => {
    await ensureDir(brainPath);
    const old = new Date(Date.now() - (LOCK_STALE_MS + 60_000)).toISOString();
    await fsp.writeFile(
      lockFilePath(),
      lockBody({ timestamp: old, owner: 'dead-session-token' }),
      'utf8',
    );
    const res = await acquireLock(brainPath, 'test', 'ch02-stuff');
    expect(res.success).toBe(true);
    const body = fs.readFileSync(lockFilePath(), 'utf8');
    // The stale lock was replaced with our own.
    expect(body).toContain(`- **Owner:** ${res.ownerId}`);
    expect(body).not.toContain('dead-session-token');
    expect(body).toContain('- **Spoke:** test');
  });

  it('acquireLock stale re-acquire RACE: returns failure if re-create fails', async () => {
    await ensureDir(brainPath);
    const old = new Date(Date.now() - (LOCK_STALE_MS + 60_000)).toISOString();
    await fsp.writeFile(lockFilePath(), lockBody({ timestamp: old }), 'utf8');

    // Deterministically reproduce the documented §5.2 step-3c race using
    // ONLY real filesystem calls (no fs/module mocking): the acquireLock
    // test seam fires after our code removed the stale lock but before its
    // exclusive re-create. A "rival session" claims the lock right there
    // with a genuine `wx` write, so our re-create must fail with EEXIST and
    // we must refuse — no loop, no force-overwrite.
    let rivalOwner = null;
    let hookFired = 0;
    const res = await acquireLock(brainPath, 'learn', 'ch03-race', {
      _onAfterStaleDetected: async () => {
        hookFired += 1;
        rivalOwner = 'RIVAL-session-token';
        await fsp.writeFile(
          lockFilePath(),
          lockBody({
            spoke: 'ingest',
            timestamp: new Date().toISOString(),
            owner: rivalOwner,
          }),
          { encoding: 'utf8', flag: 'wx' },
        );
      },
    });

    expect(hookFired).toBe(1);
    expect(res.success).toBe(false);
    expect(res.reason).toMatch(/contention|claimed|try again/i);
    // The rival's lock must be intact and untouched — we did NOT
    // force-overwrite it (documented race resolution).
    expect(fs.existsSync(lockFilePath())).toBe(true);
    const body = fs.readFileSync(lockFilePath(), 'utf8');
    expect(body).toContain(`- **Owner:** ${rivalOwner}`);
    expect(body).toContain('- **Spoke:** ingest');
  });

  it('releaseLock with the correct ownerId deletes the lock', async () => {
    const res = await acquireLock(brainPath, 'learn', 'ch01');
    expect(res.success).toBe(true);
    const released = await releaseLock(brainPath, res.ownerId);
    expect(released).toBe(true);
    expect(fs.existsSync(lockFilePath())).toBe(false);
  });

  it('releaseLock with a wrong ownerId refuses and returns false', async () => {
    const res = await acquireLock(brainPath, 'learn', 'ch01');
    expect(res.success).toBe(true);
    const released = await releaseLock(brainPath, 'not-the-owner');
    expect(released).toBe(false);
    // Lock must survive an unauthorized release attempt.
    expect(fs.existsSync(lockFilePath())).toBe(true);
  });

  it('releaseLock returns false (no throw) when no lock exists', async () => {
    await expect(releaseLock(brainPath, 'whatever')).resolves.toBe(false);
  });

  it('PID-REUSE safety: releaseLock refuses when Owner token differs even if PID matches', async () => {
    await ensureDir(brainPath);
    // A stale lock left by a now-dead process whose PID got reused by THIS
    // process. PID matches process.pid exactly, but the Owner token is from
    // the old, unrelated session. Owner verification must NOT fall back to
    // bare PID equality.
    await fsp.writeFile(
      lockFilePath(),
      lockBody({
        pid: process.pid,
        owner: 'OLD-SESSION-collision-resistant-token',
        timestamp: new Date().toISOString(),
      }),
      'utf8',
    );
    const released = await releaseLock(brainPath, `${process.pid}`);
    expect(released).toBe(false);
    expect(fs.existsSync(lockFilePath())).toBe(true);

    // And the genuine owner token still works.
    const ok = await releaseLock(
      brainPath,
      'OLD-SESSION-collision-resistant-token',
    );
    expect(ok).toBe(true);
    expect(fs.existsSync(lockFilePath())).toBe(false);
  });

  it('acquireLock then releaseLock round-trips and a second acquire succeeds', async () => {
    const a = await acquireLock(brainPath, 'learn', 'ch01');
    expect(a.success).toBe(true);
    expect(await releaseLock(brainPath, a.ownerId)).toBe(true);
    const b = await acquireLock(brainPath, 'test', 'ch01');
    expect(b.success).toBe(true);
    expect(b.ownerId).not.toBe(a.ownerId);
  });
});

describe('isLocked', () => {
  it('returns false when no lock file exists', async () => {
    await ensureDir(brainPath);
    expect(await isLocked(brainPath)).toBe(false);
  });

  it('returns true when a fresh lock exists (<5min)', async () => {
    await ensureDir(brainPath);
    await fsp.writeFile(
      lockFilePath(),
      lockBody({ timestamp: new Date().toISOString() }),
      'utf8',
    );
    expect(await isLocked(brainPath)).toBe(true);
  });

  it('returns false when the lock is stale (>5min)', async () => {
    await ensureDir(brainPath);
    const old = new Date(Date.now() - (LOCK_STALE_MS + 60_000)).toISOString();
    await fsp.writeFile(lockFilePath(), lockBody({ timestamp: old }), 'utf8');
    expect(await isLocked(brainPath)).toBe(false);
  });
});

describe('CRLF lock-file tolerance (Windows-editor rewrite)', () => {
  // parseLock must extract fields from a brain.lock whose lines were
  // rewritten with \r\n (e.g. opened+saved by a Windows editor, or copied
  // across a CRLF-normalizing transport). This locks in that currently
  // load-bearing behavior so a future regex tightening can't silently
  // break Owner/Timestamp parsing on real-world Windows lock files.
  const crlfLockBody = (opts) => lockBody(opts).replace(/\n/g, '\r\n');

  it('a FRESH CRLF lock blocks acquisition (Timestamp parsed from CRLF)', async () => {
    await ensureDir(brainPath);
    await fsp.writeFile(
      lockFilePath(),
      crlfLockBody({ timestamp: new Date().toISOString() }),
      'utf8',
    );
    // Sanity: the on-disk lock really does use CRLF.
    expect(fs.readFileSync(lockFilePath(), 'utf8')).toContain('\r\n');

    const res = await acquireLock(brainPath, 'learn', 'ch01-introduction');
    expect(res.success).toBe(false);
    expect(res.reason).toMatch(/active/i);
    expect(res.reason).toContain('ch01-introduction');
    // isLocked must also read the CRLF timestamp as fresh.
    expect(await isLocked(brainPath)).toBe(true);
  });

  it('a STALE CRLF lock is treated stale and re-acquired', async () => {
    await ensureDir(brainPath);
    const old = new Date(Date.now() - (LOCK_STALE_MS + 60_000)).toISOString();
    await fsp.writeFile(
      lockFilePath(),
      crlfLockBody({ timestamp: old, owner: 'crlf-dead-token' }),
      'utf8',
    );
    expect(await isLocked(brainPath)).toBe(false);

    const res = await acquireLock(brainPath, 'test', 'ch02-stuff');
    expect(res.success).toBe(true);
    const body = fs.readFileSync(lockFilePath(), 'utf8');
    expect(body).toContain(`- **Owner:** ${res.ownerId}`);
    expect(body).not.toContain('crlf-dead-token');
  });

  it('releaseLock matches the Owner token parsed from CRLF content', async () => {
    await ensureDir(brainPath);
    const owner = 'CRLF-owner-token-12345';
    await fsp.writeFile(
      lockFilePath(),
      crlfLockBody({ owner, timestamp: new Date().toISOString() }),
      'utf8',
    );
    // Wrong owner is still refused even with CRLF content.
    expect(await releaseLock(brainPath, 'not-the-owner')).toBe(false);
    expect(fs.existsSync(lockFilePath())).toBe(true);
    // Correct owner, parsed out of CRLF body, releases the lock.
    expect(await releaseLock(brainPath, owner)).toBe(true);
    expect(fs.existsSync(lockFilePath())).toBe(false);
  });
});

describe('listChapters', () => {
  it('returns [] when the course directory does not exist', async () => {
    const chapters = await listChapters(
      brainPath,
      'Marketing',
      'Principles-of-Marketing-Dr-Ahmed',
    );
    expect(chapters).toEqual([]);
  });

  it('lists only chapter directories (not files), sorted', async () => {
    const course = resolvePath(brainPath, 'Marketing', 'Course-Prof');
    await ensureDir(path.join(course, 'ch02-second'));
    await ensureDir(path.join(course, 'ch01-first'));
    await ensureDir(path.join(course, 'ch03-third'));
    await fsp.writeFile(path.join(course, 'goals.md'), '# goals', 'utf8');
    const chapters = await listChapters(brainPath, 'Marketing', 'Course-Prof');
    expect(chapters).toEqual(['ch01-first', 'ch02-second', 'ch03-third']);
  });
});

describe('scanBrain', () => {
  it('returns an empty structure when the Brain dir is missing', async () => {
    const idx = await scanBrain(brainPath);
    expect(idx).toEqual({ subjects: [] });
  });

  it('returns the correct nested structure', async () => {
    const mk = (...p) => ensureDir(resolvePath(brainPath, ...p));
    await mk('Marketing', 'Principles-Dr-Ahmed', 'ch01-intro');
    await mk('Marketing', 'Principles-Dr-Ahmed', 'ch02-segmentation');
    await mk('Financial Accounting', 'Intro-Dr-Sara', 'ch01-balance');
    // Root + course-level files must not appear as subjects/chapters.
    await fsp.writeFile(
      resolvePath(brainPath, 'registry.md'),
      '# Study Registry',
      'utf8',
    );
    await fsp.writeFile(
      resolvePath(brainPath, 'Marketing', 'Principles-Dr-Ahmed', 'goals.md'),
      '# goals',
      'utf8',
    );

    const idx = await scanBrain(brainPath);
    idx.subjects.sort((a, b) => a.name.localeCompare(b.name));
    expect(idx.subjects.map((s) => s.name)).toEqual([
      'Financial Accounting',
      'Marketing',
    ]);

    const marketing = idx.subjects.find((s) => s.name === 'Marketing');
    expect(marketing.courses.map((c) => c.name)).toEqual([
      'Principles-Dr-Ahmed',
    ]);
    expect(marketing.courses[0].chapters.sort()).toEqual([
      'ch01-intro',
      'ch02-segmentation',
    ]);

    const fin = idx.subjects.find((s) => s.name === 'Financial Accounting');
    expect(fin.courses[0].chapters).toEqual(['ch01-balance']);
  });

  it('ignores .importing/ and .backup-* directories at every level', async () => {
    const mk = (...p) => ensureDir(resolvePath(brainPath, ...p));
    await mk('Marketing', 'Course-Prof', 'ch01-intro');
    // Staging / backup dirs at the Brain root.
    await mk('.importing');
    await mk('.backup-2026-05-16');
    // A .backup-* masquerading as a "subject".
    await mk('.backup-something', 'Course', 'ch01');
    // .importing / .backup-* nested at the course level (pretending to be a chapter).
    await mk('Marketing', 'Course-Prof', '.importing');
    await mk('Marketing', 'Course-Prof', '.backup-2026-05-16');
    // .backup-* pretending to be a course under a real subject.
    await mk('Marketing', '.backup-old-course', 'ch99');

    const idx = await scanBrain(brainPath);
    expect(idx.subjects.map((s) => s.name)).toEqual(['Marketing']);
    const marketing = idx.subjects[0];
    expect(marketing.courses.map((c) => c.name)).toEqual(['Course-Prof']);
    expect(marketing.courses[0].chapters).toEqual(['ch01-intro']);
  });
});
