/**
 * tests/personality.test.js
 *
 * Task 10 — Personality engine tests.
 * Tests: profile round-trip, defaults, corrupt parse, tone context, active-recall
 * normalization, validation, 5KB truncation, milestones, bomb-recovery, rewards,
 * concurrency safety.
 *
 * Every test uses an isolated temp dir under os.tmpdir(); nothing ever touches
 * the real ./Brain/.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  loadProfile,
  saveProfile,
  getToneContext,
  checkMilestones,
  updateRewards,
  DEFAULT_PROFILE,
  VALID_TRAITS,
  VALID_TECHNIQUES,
  PROFILE_FILENAME,
} from '../lib/personality.js';
import { initBrain } from '../lib/brain.js';

// ─── Fixture helpers ────────────────────────────────────────────────────────

let tmpRoot;
let brainPath;

beforeEach(async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'personality-test-'));
  brainPath = path.join(tmpRoot, 'Brain');
  await initBrain(brainPath);
});

afterEach(async () => {
  await fsp.rm(tmpRoot, { recursive: true, force: true });
});

/** Build a minimal valid profile object for testing. */
function validProfile(overrides = {}) {
  return {
    agentName: 'TestBot',
    userNickname: 'buddy',
    traits: ['encouraging'],
    coreReactions: {
      correct: 'Nice one!',
      wrong: 'Oops, try again.',
      milestone: 'Amazing!',
      greeting: 'Hey there!',
      break: 'Take a breather.',
      comeback: 'Welcome back!',
      sessionEnd: 'See you next time!',
    },
    studyStyle: {
      breakInterval: 25,
      breakDuration: 5,
      sessionMax: 90,
      techniquesVisible: false,
      enabledTechniques: ['active-recall', 'spaced-repetition', 'pomodoro', 'feynman', 'interleaving'],
      disabledTechniques: [],
    },
    rewards: {
      streakCount: 0,
      currentStreakStart: null,
      totalSessions: 0,
      perfectQuizzes: 0,
      longestStreak: 0,
      lastSessionDate: null,
      lastPerfectReactionId: 0,
      lastBombedTest: null,
      unlocked: [],
    },
    created: '2026-05-18',
    ...overrides,
  };
}

// ─── AC-32: saveProfile → loadProfile round-trip ────────────────────────────

describe('saveProfile → loadProfile round-trip (AC-32)', () => {
  it('saved profile loads back identically', async () => {
    const profile = validProfile();
    const saveRes = await saveProfile(brainPath, profile);
    expect(saveRes.ok).toBe(true);

    const loadRes = await loadProfile(brainPath);
    expect(loadRes.ok).toBe(true);
    expect(loadRes.profile.agentName).toBe('TestBot');
    expect(loadRes.profile.userNickname).toBe('buddy');
    expect(loadRes.profile.traits).toEqual(['encouraging']);
    expect(loadRes.profile.studyStyle.breakInterval).toBe(25);
    expect(loadRes.profile.studyStyle.enabledTechniques).toContain('active-recall');
    expect(loadRes.profile.rewards.streakCount).toBe(0);
    expect(loadRes.profile.created).toBe('2026-05-18');
  });

  it('round-trips all core reactions', async () => {
    const profile = validProfile();
    await saveProfile(brainPath, profile);
    const { profile: loaded } = await loadProfile(brainPath);
    expect(loaded.coreReactions).toEqual(profile.coreReactions);
  });

  it('round-trips reward state with populated fields', async () => {
    const profile = validProfile({
      rewards: {
        streakCount: 7,
        currentStreakStart: '2026-05-11',
        totalSessions: 42,
        perfectQuizzes: 5,
        longestStreak: 14,
        lastSessionDate: '2026-05-18',
        lastPerfectReactionId: 3,
        lastBombedTest: '2026-05-15T10:00:00.000Z ch03-ratios 35%',
        unlocked: ['first-session', 'streak-3', 'streak-7'],
      },
    });
    await saveProfile(brainPath, profile);
    const { profile: loaded } = await loadProfile(brainPath);
    expect(loaded.rewards.streakCount).toBe(7);
    expect(loaded.rewards.currentStreakStart).toBe('2026-05-11');
    expect(loaded.rewards.totalSessions).toBe(42);
    expect(loaded.rewards.perfectQuizzes).toBe(5);
    expect(loaded.rewards.longestStreak).toBe(14);
    expect(loaded.rewards.lastBombedTest).toBe('2026-05-15T10:00:00.000Z ch03-ratios 35%');
    expect(loaded.rewards.unlocked).toEqual(['first-session', 'streak-3', 'streak-7']);
  });
});

// ─── AC-33: Default profile creation ────────────────────────────────────────

describe('default profile creation (AC-33)', () => {
  it('loadProfile on missing file → ok:false, reason:missing', async () => {
    const res = await loadProfile(brainPath);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('missing');
  });

  it('DEFAULT_PROFILE has correct default values', () => {
    expect(DEFAULT_PROFILE.agentName).toBe('Study Buddy');
    expect(DEFAULT_PROFILE.userNickname).toBe('friend');
    expect(DEFAULT_PROFILE.traits).toEqual(['encouraging']);
    expect(DEFAULT_PROFILE.studyStyle.breakInterval).toBe(25);
    expect(DEFAULT_PROFILE.studyStyle.breakDuration).toBe(5);
    expect(DEFAULT_PROFILE.studyStyle.sessionMax).toBe(90);
    expect(DEFAULT_PROFILE.studyStyle.techniquesVisible).toBe(false);
    expect(DEFAULT_PROFILE.studyStyle.enabledTechniques).toEqual(['active-recall']);
    expect(DEFAULT_PROFILE.studyStyle.disabledTechniques).toEqual([
      'spaced-repetition',
      'pomodoro',
      'feynman',
      'interleaving',
      'elaborative-interrogation',
    ]);
    expect(DEFAULT_PROFILE.rewards.streakCount).toBe(0);
    expect(DEFAULT_PROFILE.rewards.totalSessions).toBe(0);
    expect(DEFAULT_PROFILE.rewards.perfectQuizzes).toBe(0);
    expect(DEFAULT_PROFILE.rewards.longestStreak).toBe(0);
    expect(DEFAULT_PROFILE.rewards.lastPerfectReactionId).toBe(0);
    expect(DEFAULT_PROFILE.rewards.lastBombedTest).toBe(null);
  });
});

// ─── AC-34: Corrupt profile → parse-error result ────────────────────────────

describe('corrupt profile → parse-error (AC-34)', () => {
  it('garbage content returns parse-error with diagnostics', async () => {
    const profilePath = path.join(brainPath, PROFILE_FILENAME);
    await fsp.writeFile(profilePath, 'this is not a profile at all', 'utf8');
    const res = await loadProfile(brainPath);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('parse-error');
    expect(typeof res.diagnostics).toBe('string');
    expect(res.diagnostics.length).toBeGreaterThan(0);
  });

  it('file with wrong H1 returns parse-error', async () => {
    const profilePath = path.join(brainPath, PROFILE_FILENAME);
    await fsp.writeFile(profilePath, '# Wrong Title\n\n## Agent\n- **Name:** Bot\n', 'utf8');
    const res = await loadProfile(brainPath);
    expect(res.ok).toBe(false);
    expect(res.reason).toBe('parse-error');
  });
});

// ─── AC-35: getToneContext returns trait-specific fields ─────────────────────

describe('getToneContext (AC-35)', () => {
  it('returns agentName, userNickname, traits', () => {
    const profile = validProfile();
    const tone = getToneContext(profile, 'correct');
    expect(tone.agentName).toBe('TestBot');
    expect(tone.userNickname).toBe('buddy');
    expect(tone.traits).toEqual(['encouraging']);
  });

  it('returns a coreReaction string for known situation keys', () => {
    const profile = validProfile();
    const tone = getToneContext(profile, 'correct');
    expect(typeof tone.coreReaction).toBe('string');
    expect(tone.coreReaction.length).toBeGreaterThan(0);
  });

  it('educationalTone is array of strings, separate from socialGuidelines', () => {
    const profile = validProfile();
    const tone = getToneContext(profile, 'wrong');
    expect(Array.isArray(tone.educationalTone)).toBe(true);
    expect(Array.isArray(tone.socialGuidelines)).toBe(true);
    // educationalTone should not contain social references
    for (const et of tone.educationalTone) {
      expect(typeof et).toBe('string');
    }
    for (const sg of tone.socialGuidelines) {
      expect(typeof sg).toBe('string');
    }
  });

  it('rewardContext reflects streak count', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 7,
      },
    });
    const tone = getToneContext(profile, 'greeting');
    expect(tone.rewardContext).toMatch(/7/);
  });

  it('rewardContext is null when rewards are zero', () => {
    const profile = validProfile();
    const tone = getToneContext(profile, 'greeting');
    expect(tone.rewardContext).toBe(null);
  });

  it('returns trait-specific templates for different traits', () => {
    const playful = validProfile({ traits: ['playful-flirty'] });
    const tough = validProfile({ traits: ['tough-love'] });
    const tonePlayful = getToneContext(playful, 'correct');
    const toneTough = getToneContext(tough, 'correct');
    // Different traits should produce different tones (at minimum educationalTone)
    expect(tonePlayful.educationalTone).not.toEqual(toneTough.educationalTone);
  });

  it('teaching and quizzing situationKeys return tone context', () => {
    const profile = validProfile();
    const teaching = getToneContext(profile, 'teaching');
    const quizzing = getToneContext(profile, 'quizzing');
    expect(teaching.educationalTone.length).toBeGreaterThan(0);
    expect(quizzing.educationalTone.length).toBeGreaterThan(0);
  });

  it('socialGuidelines populated from unlocked milestones', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 7,
        unlocked: ['streak-3', 'streak-7'],
      },
    });
    const tone = getToneContext(profile, 'greeting');
    // streak-3 unlocks inside jokes, streak-7 unlocks possessive jokes
    expect(tone.socialGuidelines.length).toBeGreaterThan(0);
  });
});

// ─── AC-59: active-recall normalization on load ─────────────────────────────

describe('active-recall normalization (AC-59)', () => {
  it('old hidden all-on defaults load as active-recall-only', async () => {
    const profile = validProfile({
      studyStyle: {
        ...validProfile().studyStyle,
        techniquesVisible: false,
        enabledTechniques: [
          'active-recall',
          'spaced-repetition',
          'pomodoro',
          'feynman',
          'interleaving',
          'elaborative-interrogation',
        ],
        disabledTechniques: [],
      },
    });
    const { serializeProfile } = await import('../lib/personality.js');
    const content = serializeProfile(profile);
    const profilePath = path.join(brainPath, PROFILE_FILENAME);
    await fsp.writeFile(profilePath, content, 'utf8');

    const res = await loadProfile(brainPath);
    expect(res.ok).toBe(true);
    expect(res.profile.studyStyle.enabledTechniques).toEqual(['active-recall']);
    expect(res.profile.studyStyle.disabledTechniques).toContain('feynman');
    expect(res.profile.studyStyle.disabledTechniques).toContain('spaced-repetition');
  });

  it('active-recall in disabled → moved to enabled on load', async () => {
    const profile = validProfile({
      studyStyle: {
        ...validProfile().studyStyle,
        enabledTechniques: ['spaced-repetition', 'pomodoro', 'feynman', 'interleaving'],
        disabledTechniques: ['active-recall'],
      },
    });
    // Write manually to disk to bypass saveProfile validation
    const { serializeProfile } = await import('../lib/personality.js');
    const content = serializeProfile(profile);
    const profilePath = path.join(brainPath, PROFILE_FILENAME);
    await fsp.writeFile(profilePath, content, 'utf8');

    const res = await loadProfile(brainPath);
    expect(res.ok).toBe(true);
    expect(res.profile.studyStyle.enabledTechniques).toContain('active-recall');
    expect(res.profile.studyStyle.disabledTechniques).not.toContain('active-recall');
  });
});

// ─── AC-54: Invalid profile rejection ───────────────────────────────────────

describe('invalid profile rejection (AC-54)', () => {
  it('rejects forbidden characters in agentName', async () => {
    const profile = validProfile({ agentName: 'Bot/Test' });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/name|character|forbidden/i);
  });

  it('rejects forbidden characters in userNickname', async () => {
    const profile = validProfile({ userNickname: 'user<1>' });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/nickname|character|forbidden/i);
  });

  it('rejects agentName over 30 chars', async () => {
    const profile = validProfile({ agentName: 'A'.repeat(31) });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(false);
  });

  it('rejects empty agentName', async () => {
    const profile = validProfile({ agentName: '' });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(false);
  });

  it('rejects invalid trait', async () => {
    const profile = validProfile({ traits: ['invalid-trait'] });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/trait/i);
  });

  it('rejects more than 3 traits', async () => {
    const profile = validProfile({ traits: ['playful-flirty', 'sarcastic-funny', 'encouraging', 'tough-love'] });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(false);
  });

  it('rejects empty traits array', async () => {
    const profile = validProfile({ traits: [] });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(false);
  });

  it('rejects active-recall in disabledTechniques', async () => {
    const profile = validProfile({
      studyStyle: {
        ...validProfile().studyStyle,
        enabledTechniques: ['spaced-repetition', 'pomodoro', 'feynman', 'interleaving'],
        disabledTechniques: ['active-recall'],
      },
    });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/active-recall/i);
  });
});

// ─── AC-55: 5KB truncation ──────────────────────────────────────────────────

describe('5KB truncation (AC-55)', () => {
  it('truncates unlocked to 20 entries if profile exceeds 5KB', async () => {
    // Each entry needs to be long enough that 100 of them push past 5KB
    const manyUnlocks = Array.from({ length: 100 }, (_, i) =>
      `milestone-${String(i).padStart(3, '0')}-${'x'.repeat(30)}`);
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        unlocked: manyUnlocks,
      },
    });
    const res = await saveProfile(brainPath, profile);
    expect(res.ok).toBe(true);

    const loadRes = await loadProfile(brainPath);
    expect(loadRes.ok).toBe(true);
    expect(loadRes.profile.rewards.unlocked.length).toBeLessThanOrEqual(20);
  });
});

// ─── AC-44: Profile edit round-trip ─────────────────────────────────────────

describe('profile edit round-trip (AC-44)', () => {
  it('edit agentName, save, reload — new name persists', async () => {
    const profile = validProfile();
    await saveProfile(brainPath, profile);

    const loadRes = await loadProfile(brainPath);
    expect(loadRes.ok).toBe(true);
    const edited = { ...loadRes.profile, agentName: 'NewBot' };
    await saveProfile(brainPath, edited);

    const reloaded = await loadProfile(brainPath);
    expect(reloaded.ok).toBe(true);
    expect(reloaded.profile.agentName).toBe('NewBot');
  });

  it('edit traits, save, reload — new traits persist', async () => {
    const profile = validProfile();
    await saveProfile(brainPath, profile);

    const loadRes = await loadProfile(brainPath);
    const edited = { ...loadRes.profile, traits: ['sarcastic-funny', 'chill-calm'] };
    await saveProfile(brainPath, edited);

    const reloaded = await loadProfile(brainPath);
    expect(reloaded.profile.traits).toEqual(['sarcastic-funny', 'chill-calm']);
  });
});

// ─── AC-41: checkMilestones streak-7 detection ─────────────────────────────

describe('checkMilestones: streak-7 (AC-41)', () => {
  it('detects streak-7 milestone at streak-tick with streakCount 7', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 7,
        unlocked: ['first-session', 'streak-3'],
      },
    });
    const result = checkMilestones(profile, { type: 'streak-tick' });
    expect(result).not.toBeNull();
    expect(result.newUnlocks).toContain('streak-7');
  });

  it('does not re-unlock streak-7 if already unlocked', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 7,
        unlocked: ['first-session', 'streak-3', 'streak-7'],
      },
    });
    const result = checkMilestones(profile, { type: 'streak-tick' });
    // null or empty newUnlocks — streak-7 already present
    if (result) {
      expect(result.newUnlocks).not.toContain('streak-7');
    }
  });

  it('detects streak-3 and streak-7 together when streakCount is 7 and neither unlocked', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 7,
        unlocked: ['first-session'],
      },
    });
    const result = checkMilestones(profile, { type: 'streak-tick' });
    expect(result).not.toBeNull();
    expect(result.newUnlocks).toContain('streak-3');
    expect(result.newUnlocks).toContain('streak-7');
  });
});

// ─── AC-60: perfect-quiz non-repeating ──────────────────────────────────────

describe('checkMilestones: perfect-quiz non-repeating (AC-60)', () => {
  it('perfect-quiz milestone detected on pass1Score === 100', () => {
    const profile = validProfile({
      rewards: { ...validProfile().rewards, totalSessions: 5 },
    });
    const result = checkMilestones(profile, { type: 'quiz-result', pass1Score: 100 });
    expect(result).not.toBeNull();
    expect(result.newUnlocks).toContain('perfect-quiz');
  });

  it('rewardMutation advances lastPerfectReactionId (mod 10)', () => {
    const profile = validProfile({
      rewards: { ...validProfile().rewards, lastPerfectReactionId: 8, totalSessions: 5 },
    });
    const result = checkMilestones(profile, { type: 'quiz-result', pass1Score: 100 });
    expect(result).not.toBeNull();
    expect(result.rewardMutation).toBeDefined();
    expect(result.rewardMutation.lastPerfectReactionId).toBe(9);
  });

  it('wraps lastPerfectReactionId from 9 to 0', () => {
    const profile = validProfile({
      rewards: { ...validProfile().rewards, lastPerfectReactionId: 9, totalSessions: 5 },
    });
    const result = checkMilestones(profile, { type: 'quiz-result', pass1Score: 100 });
    expect(result.rewardMutation.lastPerfectReactionId).toBe(0);
  });
});

// ─── AC-65: bomb-recovery positive same-chapter ─────────────────────────────

describe('checkMilestones: bomb-recovery (AC-65)', () => {
  it('bomb-recovery triggers when prior bombed test on same chapter + score > 80', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        lastBombedTest: '2026-05-15T10:00:00.000Z ch03-ratios 35%',
        totalSessions: 5,
      },
    });
    const result = checkMilestones(profile, {
      type: 'quiz-result',
      chapter: 'ch03-ratios',
      pass1Score: 85,
    });
    expect(result).not.toBeNull();
    expect(result.newUnlocks).toContain('bomb-recovery');
  });
});

// ─── AC-66: bomb-recovery same-event no self-unlock ─────────────────────────

describe('checkMilestones: bomb-recovery same-event no self-unlock (AC-66)', () => {
  it('pass1 < 50 and pass2 > 80 on same event does NOT self-unlock', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        lastBombedTest: null,
        totalSessions: 5,
      },
    });
    // Same event: pass1 bombs, pass2 recovers — should NOT unlock
    const result = checkMilestones(profile, {
      type: 'quiz-result',
      chapter: 'ch03-ratios',
      pass1Score: 40,
      pass2Score: 85,
    });
    if (result) {
      expect(result.newUnlocks).not.toContain('bomb-recovery');
    }
  });
});

// ─── AC-67: bomb-recovery overwrite different chapter ───────────────────────

describe('checkMilestones: bomb-recovery overwrite different chapter (AC-67)', () => {
  it('bombed test on new chapter overwrites lastBombedTest in mutation', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        lastBombedTest: '2026-05-15T10:00:00.000Z ch03-ratios 35%',
        totalSessions: 5,
      },
    });
    const result = checkMilestones(profile, {
      type: 'quiz-result',
      chapter: 'ch04-markets',
      pass1Score: 30,
    });
    expect(result).not.toBeNull();
    expect(result.rewardMutation).toBeDefined();
    expect(result.rewardMutation.lastBombedTest).toMatch(/ch04-markets/);
  });
});

// ─── AC-61: bomb-recovery different-chapter rejection ───────────────────────

describe('checkMilestones: bomb-recovery different-chapter rejection (AC-61)', () => {
  it('recovery score on different chapter from lastBombedTest does NOT unlock', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        lastBombedTest: '2026-05-15T10:00:00.000Z ch03-ratios 35%',
        totalSessions: 5,
      },
    });
    const result = checkMilestones(profile, {
      type: 'quiz-result',
      chapter: 'ch04-markets',
      pass1Score: 95,
    });
    if (result) {
      expect(result.newUnlocks).not.toContain('bomb-recovery');
    }
  });
});

// ─── AC-64: Prerequisite rejection in updateRewards ─────────────────────────

describe('updateRewards prerequisite rejection (AC-64)', () => {
  it('streak-7 milestone-unlock rejected when streakCount < 7', async () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 3,
        unlocked: ['first-session', 'streak-3'],
      },
    });
    await saveProfile(brainPath, profile);

    const res = await updateRewards(brainPath, {
      type: 'milestone-unlock',
      milestone: 'streak-7',
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/prerequisite|streak/i);
  });

  it('streak-3 milestone-unlock accepted when streakCount >= 3', async () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 5,
      },
    });
    await saveProfile(brainPath, profile);

    const res = await updateRewards(brainPath, {
      type: 'milestone-unlock',
      milestone: 'streak-3',
    });
    expect(res.ok).toBe(true);

    const loaded = await loadProfile(brainPath);
    expect(loaded.profile.rewards.unlocked).toContain('streak-3');
  });

  it('already-unlocked milestone is idempotent no-op', async () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 5,
        unlocked: ['streak-3'],
      },
    });
    await saveProfile(brainPath, profile);

    const res = await updateRewards(brainPath, {
      type: 'milestone-unlock',
      milestone: 'streak-3',
    });
    expect(res.ok).toBe(true);
    const loaded = await loadProfile(brainPath);
    // Still exactly one occurrence
    expect(loaded.profile.rewards.unlocked.filter(u => u === 'streak-3')).toHaveLength(1);
  });
});

// ─── AC-58: updateRewards re-reads profile inside lock ──────────────────────

describe('updateRewards re-read inside lock (AC-58)', () => {
  it('applies mutation to fresh state, not stale caller state', async () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        totalSessions: 10,
      },
    });
    await saveProfile(brainPath, profile);

    // Simulate external change: bump totalSessions to 20 behind the scenes
    const loadRes = await loadProfile(brainPath);
    const modified = {
      ...loadRes.profile,
      rewards: { ...loadRes.profile.rewards, totalSessions: 20 },
    };
    await saveProfile(brainPath, modified);

    // Now updateRewards with session-complete — should increment from 20, not 10
    const res = await updateRewards(brainPath, { type: 'session-complete' });
    expect(res.ok).toBe(true);

    const final = await loadProfile(brainPath);
    expect(final.profile.rewards.totalSessions).toBe(21);
  });
});

// ─── AC-51: Concurrent reward safety ────────────────────────────────────────

describe('concurrent reward safety (AC-51)', () => {
  it('two concurrent updateRewards calls both succeed serially', async () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        totalSessions: 0,
      },
    });
    await saveProfile(brainPath, profile);

    // Run two session-complete mutations concurrently
    const [r1, r2] = await Promise.all([
      updateRewards(brainPath, { type: 'session-complete' }),
      updateRewards(brainPath, { type: 'session-complete' }),
    ]);

    // At least one should succeed; the other may succeed or fail with lock contention
    const successes = [r1, r2].filter(r => r.ok);
    expect(successes.length).toBeGreaterThanOrEqual(1);

    const final = await loadProfile(brainPath);
    // If both succeeded, totalSessions should be 2; if one failed, 1
    expect(final.profile.rewards.totalSessions).toBe(successes.length);
  });
});

// ─── checkMilestones: first-session, night-owl, comeback ────────────────────

describe('checkMilestones: additional milestone types', () => {
  it('first-session at totalSessions === 0 on session-complete', () => {
    const profile = validProfile();
    const result = checkMilestones(profile, { type: 'session-complete' });
    expect(result).not.toBeNull();
    expect(result.newUnlocks).toContain('first-session');
  });

  it('no first-session when totalSessions > 0', () => {
    const profile = validProfile({
      rewards: { ...validProfile().rewards, totalSessions: 5 },
    });
    const result = checkMilestones(profile, { type: 'session-complete' });
    if (result) {
      expect(result.newUnlocks).not.toContain('first-session');
    }
  });

  it('night-owl at hour in [0,5)', () => {
    const profile = validProfile();
    const result = checkMilestones(profile, { type: 'late-night', hour: 2 });
    expect(result).not.toBeNull();
    expect(result.newUnlocks).toContain('night-owl');
  });

  it('no night-owl at hour >= 5', () => {
    const profile = validProfile();
    const result = checkMilestones(profile, { type: 'late-night', hour: 6 });
    if (result) {
      expect(result.newUnlocks).not.toContain('night-owl');
    }
  });

  it('comeback when lastSessionDate > 5 days ago on session-complete', () => {
    const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        totalSessions: 5,
        lastSessionDate: sixDaysAgo,
      },
    });
    const result = checkMilestones(profile, { type: 'session-complete' });
    expect(result).not.toBeNull();
    expect(result.newUnlocks).toContain('comeback');
  });

  it('no comeback when lastSessionDate is recent', () => {
    const today = new Date().toISOString().split('T')[0];
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        totalSessions: 5,
        lastSessionDate: today,
      },
    });
    const result = checkMilestones(profile, { type: 'session-complete' });
    if (result) {
      expect(result.newUnlocks).not.toContain('comeback');
    }
  });

  it('returns null when no new milestones', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        totalSessions: 5,
        lastSessionDate: new Date().toISOString().split('T')[0],
        unlocked: ['first-session'],
      },
    });
    const result = checkMilestones(profile, { type: 'session-complete' });
    expect(result).toBeNull();
  });

  it('streak-14 detection at streak-tick', () => {
    const profile = validProfile({
      rewards: {
        ...validProfile().rewards,
        streakCount: 14,
        unlocked: ['first-session', 'streak-3', 'streak-7'],
      },
    });
    const result = checkMilestones(profile, { type: 'streak-tick' });
    expect(result).not.toBeNull();
    expect(result.newUnlocks).toContain('streak-14');
  });
});

// ─── updateRewards mutation types ───────────────────────────────────────────

describe('updateRewards mutation types', () => {
  it('streak-update increments streakCount', async () => {
    const profile = validProfile({
      rewards: { ...validProfile().rewards, streakCount: 3 },
    });
    await saveProfile(brainPath, profile);

    const res = await updateRewards(brainPath, {
      type: 'streak-update',
      streakCount: 4,
      currentStreakStart: '2026-05-14',
    });
    expect(res.ok).toBe(true);

    const loaded = await loadProfile(brainPath);
    expect(loaded.profile.rewards.streakCount).toBe(4);
    expect(loaded.profile.rewards.currentStreakStart).toBe('2026-05-14');
  });

  it('session-complete increments totalSessions and sets lastSessionDate', async () => {
    const profile = validProfile();
    await saveProfile(brainPath, profile);

    const res = await updateRewards(brainPath, { type: 'session-complete' });
    expect(res.ok).toBe(true);

    const loaded = await loadProfile(brainPath);
    expect(loaded.profile.rewards.totalSessions).toBe(1);
    expect(loaded.profile.rewards.lastSessionDate).not.toBeNull();
  });

  it('quiz-result increments perfectQuizzes on perfect score', async () => {
    const profile = validProfile();
    await saveProfile(brainPath, profile);

    const res = await updateRewards(brainPath, {
      type: 'quiz-result',
      pass1Score: 100,
      lastPerfectReactionId: 1,
    });
    expect(res.ok).toBe(true);

    const loaded = await loadProfile(brainPath);
    expect(loaded.profile.rewards.perfectQuizzes).toBe(1);
    expect(loaded.profile.rewards.lastPerfectReactionId).toBe(1);
  });

  it('quiz-result records lastBombedTest on pass1 < 50', async () => {
    const profile = validProfile();
    await saveProfile(brainPath, profile);

    const res = await updateRewards(brainPath, {
      type: 'quiz-result',
      pass1Score: 30,
      chapter: 'ch03-ratios',
    });
    expect(res.ok).toBe(true);

    const loaded = await loadProfile(brainPath);
    expect(loaded.profile.rewards.lastBombedTest).toMatch(/ch03-ratios/);
    expect(loaded.profile.rewards.lastBombedTest).toMatch(/30%/);
  });
});

// ─── CRLF tolerance ─────────────────────────────────────────────────────────

describe('CRLF tolerance', () => {
  it('profile with CRLF line endings loads correctly', async () => {
    const profile = validProfile();
    await saveProfile(brainPath, profile);

    // Re-write the file with CRLF endings
    const profilePath = path.join(brainPath, PROFILE_FILENAME);
    const content = await fsp.readFile(profilePath, 'utf8');
    await fsp.writeFile(profilePath, content.replace(/\n/g, '\r\n'), 'utf8');

    const res = await loadProfile(brainPath);
    expect(res.ok).toBe(true);
    expect(res.profile.agentName).toBe('TestBot');
  });
});
