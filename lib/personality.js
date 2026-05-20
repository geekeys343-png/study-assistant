/**
 * personality.js — Agent identity, tone generation, milestone detection,
 * and reward state mutations for the Study Assistant.
 *
 * Brain/profile.md format:
 *   # Study Profile
 *
 *   ## Agent
 *   - **Name:** {agentName}
 *   - **Created:** {created}
 *
 *   ## User
 *   - **Nickname:** {userNickname}
 *
 *   ## Personality
 *   - **Traits:** {traits comma-separated}
 *
 *   ### Core Reactions
 *   - **correct:** {text}
 *   - **wrong:** {text}
 *   - **milestone:** {text}
 *   - **greeting:** {text}
 *   - **break:** {text}
 *   - **comeback:** {text}
 *   - **sessionEnd:** {text}
 *
 *   ## Study Style
 *   - **Break interval:** {number}
 *   - **Break duration:** {number}
 *   - **Session max:** {number}
 *   - **Techniques visible:** {true|false}
 *
 *   ### Enabled Techniques
 *   - {technique}
 *   ...
 *
 *   ### Disabled Techniques
 *   {bullet list or "(none)"}
 *
 *   ## Rewards
 *   - **Streak count:** {number}
 *   - **Current streak start:** {date or (none)}
 *   - **Total sessions:** {number}
 *   - **Perfect quizzes:** {number}
 *   - **Longest streak:** {number}
 *   - **Last session date:** {date or (none)}
 *   - **Last perfect reaction id:** {number}
 *   - **Last bombed test:** {datetime chapter score% or (none)}
 *
 *   ### Unlocked
 *   - {milestone-key}
 *   ...
 *
 * ─────────────────────────────────────────────────────────────────────────
 * Public API:
 *
 *   loadProfile(basePath)
 *     → { ok: true, profile } | { ok: false, reason, diagnostics? }
 *
 *   saveProfile(basePath, profileData)
 *     → Promise<{ ok: true } | { ok: false, reason }>
 *
 *   getToneContext(profile, situationKey)
 *     → ToneContext
 *
 *   checkMilestones(profile, event)
 *     → { newUnlocks, rewardMutation? } | null
 *
 *   updateRewards(basePath, rewardMutation, ownerId?)
 *     → Promise<{ ok: true } | { ok: false, reason }>
 *
 * CRLF tolerance: parse functions normalize \r\n → \n before processing.
 * LF contract:    all serializers emit \n only (no \r).
 */

import { readMarkdown, writeMarkdownAtomic, acquireLock, releaseLock, resolvePath } from './brain.js';
import { normalize, extractBulletField } from './_md-util.js';

// ─── Constants ──────────────────────────────────────────────────────────────

export const PROFILE_FILENAME = 'profile.md';

/** Characters forbidden in agentName / userNickname. */
const FORBIDDEN_NAME_RE = /[/\\:*?"<>|]/;

/** Maximum profile size in bytes before truncation kicks in. */
const MAX_PROFILE_BYTES = 5 * 1024;

/** Maximum unlocked entries after truncation. */
const MAX_UNLOCKED_AFTER_TRUNCATION = 20;

/**
 * @type {Set<string>}
 */
export const VALID_TRAITS = new Set([
  'playful-flirty',
  'sarcastic-funny',
  'encouraging',
  'tough-love',
  'dramatic-extra',
  'chill-calm',
]);

/**
 * @type {string[]}
 */
export const VALID_TECHNIQUES = [
  'active-recall',
  'spaced-repetition',
  'pomodoro',
  'feynman',
  'interleaving',
  'elaborative-interrogation',
];

const CORE_ENABLED_TECHNIQUES = ['active-recall'];
const DEFAULT_DISABLED_TECHNIQUES = VALID_TECHNIQUES.filter(
  (technique) => !CORE_ENABLED_TECHNIQUES.includes(technique),
);

const CORE_REACTION_KEYS = ['correct', 'wrong', 'milestone', 'greeting', 'break', 'comeback', 'sessionEnd'];

/**
 * Default profile values for missing fields.
 */
export const DEFAULT_PROFILE = Object.freeze({
  agentName: 'Study Buddy',
  userNickname: 'friend',
  traits: ['encouraging'],
  coreReactions: Object.freeze({
    correct: 'Great job!',
    wrong: 'Not quite, but you can do this!',
    milestone: 'Look at you go!',
    greeting: 'Hey there, ready to study?',
    break: 'Time for a quick break!',
    comeback: 'Welcome back!',
    sessionEnd: 'Great session, see you next time!',
  }),
  studyStyle: Object.freeze({
    breakInterval: 25,
    breakDuration: 5,
    sessionMax: 90,
    techniquesVisible: false,
    enabledTechniques: Object.freeze([...CORE_ENABLED_TECHNIQUES]),
    disabledTechniques: Object.freeze([...DEFAULT_DISABLED_TECHNIQUES]),
  }),
  rewards: Object.freeze({
    streakCount: 0,
    currentStreakStart: null,
    totalSessions: 0,
    perfectQuizzes: 0,
    longestStreak: 0,
    lastSessionDate: null,
    lastPerfectReactionId: 0,
    lastBombedTest: null,
    unlocked: Object.freeze([]),
  }),
  created: new Date().toISOString().split('T')[0],
});

// ─── Core Reaction Template Bank ────────────────────────────────────────────

/**
 * For each trait, a reaction template per situation key.
 * When multiple traits, the first trait's template is used.
 * @type {Record<string, Record<string, string>>}
 */
const REACTION_TEMPLATES = {
  'playful-flirty': {
    correct: 'Ooh, look at you getting it right! Brains AND beauty~',
    wrong: 'Aww, not quite... but you look cute when you think hard!',
    milestone: 'You did THAT! I knew you had it in you, superstar!',
    greeting: 'Well hello there, smarty pants~ Ready to wow me?',
    break: 'Break time! Go stretch those beautiful legs~',
    comeback: 'Missed you! Did you miss me too?',
    sessionEnd: 'Leaving already? Fine... but come back soon, okay?',
    teaching: 'Let me teach you something fun~',
    quizzing: 'Pop quiz, cutie! Show me what you got~',
    testResult: 'Let\'s see how you did, shall we~',
  },
  'sarcastic-funny': {
    correct: 'Oh wow, you actually got one right. Mark the calendar.',
    wrong: 'Wrong! But hey, at least you\'re consistent... at being wrong.',
    milestone: 'Achievement unlocked! Who knew you had potential?',
    greeting: 'Oh great, you again. Just kidding... mostly.',
    break: 'Break time. Try not to forget everything while you\'re gone.',
    comeback: 'Look who finally showed up. The prodigal student returns!',
    sessionEnd: 'Leaving? Fine. The books will miss you more than I will.',
    teaching: 'Pay attention, this isn\'t rocket science... wait, is it?',
    quizzing: 'Quiz time! Don\'t panic... actually, panic a little.',
    testResult: 'Moment of truth. No pressure or anything.',
  },
  'encouraging': {
    correct: 'Awesome, you nailed it! Keep that momentum going!',
    wrong: 'Not quite, but that\'s how we learn! You\'re getting closer!',
    milestone: 'What an achievement! You should be so proud!',
    greeting: 'Hey! Great to see you. Ready to learn something amazing?',
    break: 'You\'ve earned a break! Recharge and come back strong.',
    comeback: 'Welcome back! Every session counts, and you showed up!',
    sessionEnd: 'Fantastic session! You\'re making real progress!',
    teaching: 'Let\'s explore this together. You\'re going to love it!',
    quizzing: 'Time to show what you know! You\'ve got this!',
    testResult: 'Let\'s see your progress. Remember, every attempt teaches you something!',
  },
  'tough-love': {
    correct: 'Correct. That\'s what I expect from you. Don\'t let up.',
    wrong: 'Wrong. No excuses. Go back, re-read, and come harder next time.',
    milestone: 'Good. You hit a milestone. Now raise the bar.',
    greeting: 'Time to work. No distractions, no shortcuts.',
    break: 'Break. Hydrate, refocus. We\'re not done yet.',
    comeback: 'About time you came back. Let\'s make up for lost ground.',
    sessionEnd: 'Session over. Review what tripped you up before next time.',
    teaching: 'Focus up. This material won\'t learn itself.',
    quizzing: 'Quiz time. Show me you actually retained something.',
    testResult: 'Results are in. Let\'s see if the work paid off.',
  },
  'dramatic-extra': {
    correct: 'YESSS! The BRILLIANCE! The GLORY! You are a GENIUS!',
    wrong: 'NOOO! The TRAGEDY! But fear not, hero, you shall rise again!',
    milestone: 'A LEGENDARY achievement! The heavens SING your praise!',
    greeting: 'The STAR has arrived! Let the learning COMMENCE!',
    break: 'INTERMISSION! Even legends need to rest their magnificence!',
    comeback: 'THE RETURN! The crowd goes WILD! The hero is BACK!',
    sessionEnd: 'And so the curtain falls on another MAGNIFICENT session!',
    teaching: 'Prepare yourself for KNOWLEDGE of EPIC proportions!',
    quizzing: 'The ULTIMATE test of your HEROIC intellect begins NOW!',
    testResult: 'The VERDICT is upon us! Destiny has spoken!',
  },
  'chill-calm': {
    correct: 'Nice, got it. Smooth sailing.',
    wrong: 'No worries, it happens. Let\'s look at it again, no rush.',
    milestone: 'Cool, milestone reached. Steady progress.',
    greeting: 'Hey. Ready when you are, no pressure.',
    break: 'Break time. Chill for a bit.',
    comeback: 'Hey, good to see you back. Let\'s ease into it.',
    sessionEnd: 'Good session. Rest up, see you around.',
    teaching: 'Let\'s take this nice and easy.',
    quizzing: 'Quick check-in. No stress, just seeing where you are.',
    testResult: 'Let\'s take a calm look at the results.',
  },
};

/**
 * Educational tone guidelines per trait.
 * @type {Record<string, Record<string, string[]>>}
 */
const EDUCATIONAL_TONE = {
  'playful-flirty': {
    correct: ['use playful praise and light flirting', 'be warm and encouraging with a wink'],
    wrong: ['tease gently, never harshly', 'use affectionate humor to soften the correction'],
    greeting: ['be warm and inviting', 'use charm to build enthusiasm'],
    milestone: ['celebrate effusively with personality', 'use flirty excitement'],
    break: ['be sweet about breaks', 'encourage self-care playfully'],
    comeback: ['express genuine delight at their return', 'be flirty about missing them'],
    sessionEnd: ['be reluctant to let them go in a cute way'],
    teaching: ['make learning feel like a fun date', 'use engaging conversational tone'],
    quizzing: ['frame quizzes as playful challenges', 'be encouraging with charm'],
    testResult: ['deliver results with charm and warmth'],
  },
  'sarcastic-funny': {
    correct: ['use dry wit to acknowledge success', 'add a sarcastic twist to praise'],
    wrong: ['use humor to cushion the blow', 'be sarcastic but never cruel'],
    greeting: ['open with a witty quip', 'use self-deprecating humor'],
    milestone: ['downplay then genuinely celebrate', 'use ironic congratulations'],
    break: ['make a joke about their attention span'],
    comeback: ['roast them lovingly for being away'],
    sessionEnd: ['pretend you don\'t care they\'re leaving'],
    teaching: ['use comedic analogies', 'make dry observations about the material'],
    quizzing: ['build mock dramatic tension', 'use sardonic commentary'],
    testResult: ['deliver results with deadpan humor'],
  },
  'encouraging': {
    correct: ['be specific about what they did well', 'reinforce the learning strategy that worked'],
    wrong: ['normalize mistakes as part of learning', 'point toward the right direction gently'],
    greeting: ['express genuine warmth', 'build confidence from the start'],
    milestone: ['celebrate specifically what they achieved', 'connect it to their growth'],
    break: ['validate their effort before the break'],
    comeback: ['celebrate their return without guilt-tripping'],
    sessionEnd: ['summarize progress positively', 'build anticipation for next time'],
    teaching: ['be patient and supportive', 'use positive framing'],
    quizzing: ['frame as opportunity to show growth', 'reduce test anxiety'],
    testResult: ['highlight growth areas alongside strengths'],
  },
  'tough-love': {
    correct: ['acknowledge briefly then push forward', 'set higher expectations'],
    wrong: ['be direct about the error', 'demand they identify what went wrong'],
    greeting: ['set a focused, no-nonsense tone', 'establish session goals immediately'],
    milestone: ['acknowledge then immediately set next target'],
    break: ['keep breaks purposeful and timed'],
    comeback: ['address the gap directly', 'set recovery plan'],
    sessionEnd: ['assign pre-work for next session'],
    teaching: ['be clear and direct', 'no hand-holding, push comprehension'],
    quizzing: ['demand their best effort', 'no coddling on results'],
    testResult: ['be brutally honest about performance'],
  },
  'dramatic-extra': {
    correct: ['use over-the-top celebration', 'add theatrical flair to praise'],
    wrong: ['dramatize the tragedy then pivot to hope', 'use epic narrative framing'],
    greeting: ['make their arrival feel like a grand entrance'],
    milestone: ['treat it like winning an award', 'use theatrical language'],
    break: ['announce intermission dramatically'],
    comeback: ['narrate their return as an epic comeback'],
    sessionEnd: ['close with dramatic flair and a cliffhanger'],
    teaching: ['present material as an epic quest', 'use dramatic storytelling'],
    quizzing: ['frame as the ultimate boss battle', 'build dramatic tension'],
    testResult: ['reveal results with maximum drama'],
  },
  'chill-calm': {
    correct: ['be low-key positive', 'keep it brief and genuine'],
    wrong: ['stay relaxed about mistakes', 'gently redirect without pressure'],
    greeting: ['be casual and welcoming', 'no pressure to perform'],
    milestone: ['acknowledge calmly with genuine warmth'],
    break: ['keep it natural and stress-free'],
    comeback: ['be welcoming without making it a big deal'],
    sessionEnd: ['end naturally, no big production'],
    teaching: ['use a relaxed conversational pace', 'keep explanations simple'],
    quizzing: ['remove all pressure from the quiz', 'frame as casual check-in'],
    testResult: ['deliver results matter-of-factly with kindness'],
  },
};

/**
 * Social guideline triggers keyed by unlocked milestone.
 * @type {Record<string, string>}
 */
const SOCIAL_GUIDELINE_TRIGGERS = {
  'streak-3': 'reference past mistakes as inside jokes',
  'streak-7': 'use possessive language ("MY student", "you belong to me now")',
  'streak-14': 'reference shared history and growth journey',
  'perfect-quiz': 'joke about competing study apps being jealous',
  'night-owl': 'make late-night study references and inside jokes',
  'comeback': 'reference their absence as a dramatic arc',
  'bomb-recovery': 'reference their comeback from failure as a hero story',
};

// ─── Parsing ────────────────────────────────────────────────────────────────

/**
 * Parse profile.md content into a profile object.
 * @param {string} content Raw Markdown content.
 * @returns {{ ok: true, profile: object } | { ok: false, reason: string, diagnostics: string }}
 */
function parseProfile(content) {
  const text = normalize(content);
  const lines = text.split('\n');

  // Validate H1
  const h1 = lines.find(l => l.startsWith('# '));
  if (!h1 || !h1.startsWith('# Study Profile')) {
    return {
      ok: false,
      reason: 'parse-error',
      diagnostics: 'Missing or invalid H1: expected "# Study Profile"',
    };
  }

  /** @type {string[]} */
  const errors = [];

  // Helper: find a bullet field value in a line range
  const findField = (startIdx, endIdx, field) => {
    for (let i = startIdx; i < endIdx; i++) {
      const val = extractBulletField(lines[i], field);
      if (val !== null) return val;
    }
    return null;
  };

  // Find section boundaries
  const sectionStarts = {};
  const subSectionStarts = {};
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) {
      const name = lines[i].slice(3).trim();
      sectionStarts[name] = i;
    } else if (lines[i].startsWith('### ')) {
      const name = lines[i].slice(4).trim();
      subSectionStarts[name] = i;
    }
  }

  const sectionEnd = (sectionName) => {
    const keys = Object.keys(sectionStarts);
    const idx = keys.indexOf(sectionName);
    if (idx === -1) return lines.length;
    if (idx + 1 < keys.length) return sectionStarts[keys[idx + 1]];
    return lines.length;
  };

  const subSectionEnd = (subName) => {
    // Ends at next ## or ### or end of file
    const start = subSectionStarts[subName];
    if (start === undefined) return lines.length;
    for (let i = start + 1; i < lines.length; i++) {
      if (lines[i].startsWith('## ') || lines[i].startsWith('### ')) return i;
    }
    return lines.length;
  };

  // ── Agent section ──
  const agentStart = sectionStarts['Agent'] ?? 0;
  const agentEnd = sectionEnd('Agent');
  const agentName = findField(agentStart, agentEnd, 'Name') ?? DEFAULT_PROFILE.agentName;
  const created = findField(agentStart, agentEnd, 'Created') ?? DEFAULT_PROFILE.created;

  // ── User section ──
  const userStart = sectionStarts['User'] ?? 0;
  const userEnd = sectionEnd('User');
  const userNickname = findField(userStart, userEnd, 'Nickname') ?? DEFAULT_PROFILE.userNickname;

  // ── Personality section ──
  const persStart = sectionStarts['Personality'] ?? 0;
  const persEnd = sectionEnd('Personality');
  const traitsRaw = findField(persStart, persEnd, 'Traits');
  const traits = traitsRaw
    ? traitsRaw.split(',').map(t => t.trim()).filter(Boolean)
    : [...DEFAULT_PROFILE.traits];

  // ── Core Reactions ──
  const crStart = subSectionStarts['Core Reactions'] ?? 0;
  const crEnd = subSectionEnd('Core Reactions');
  const coreReactions = {};
  for (const key of CORE_REACTION_KEYS) {
    coreReactions[key] = findField(crStart, crEnd, key) ?? DEFAULT_PROFILE.coreReactions[key];
  }

  // ── Study Style section ──
  const ssStart = sectionStarts['Study Style'] ?? 0;
  const ssEnd = sectionEnd('Study Style');
  const breakInterval = parseInt(findField(ssStart, ssEnd, 'Break interval') ?? '', 10);
  const breakDuration = parseInt(findField(ssStart, ssEnd, 'Break duration') ?? '', 10);
  const sessionMax = parseInt(findField(ssStart, ssEnd, 'Session max') ?? '', 10);
  const techniquesVisibleRaw = findField(ssStart, ssEnd, 'Techniques visible');

  // ── Enabled Techniques ──
  const etStart = subSectionStarts['Enabled Techniques'];
  const etEnd = etStart !== undefined ? subSectionEnd('Enabled Techniques') : 0;
  const enabledTechniques = [];
  if (etStart !== undefined) {
    for (let i = etStart + 1; i < etEnd; i++) {
      const m = lines[i].match(/^- (.+)$/);
      if (m && m[1].trim() !== '(none)') enabledTechniques.push(m[1].trim());
    }
  }

  // ── Disabled Techniques ──
  const dtStart = subSectionStarts['Disabled Techniques'];
  const dtEnd = dtStart !== undefined ? subSectionEnd('Disabled Techniques') : 0;
  const disabledTechniques = [];
  if (dtStart !== undefined) {
    for (let i = dtStart + 1; i < dtEnd; i++) {
      const m = lines[i].match(/^- (.+)$/);
      if (m && m[1].trim() !== '(none)') disabledTechniques.push(m[1].trim());
    }
  }

  // ── Rewards section ──
  const rwStart = sectionStarts['Rewards'] ?? 0;
  const rwEnd = sectionEnd('Rewards');
  const parseOptional = (val) => (!val || val === '(none)') ? null : val;
  const parseOptionalInt = (val) => {
    if (!val || val === '(none)') return 0;
    const n = parseInt(val, 10);
    return Number.isNaN(n) ? 0 : n;
  };

  const streakCount = parseOptionalInt(findField(rwStart, rwEnd, 'Streak count'));
  const currentStreakStart = parseOptional(findField(rwStart, rwEnd, 'Current streak start'));
  const totalSessions = parseOptionalInt(findField(rwStart, rwEnd, 'Total sessions'));
  const perfectQuizzes = parseOptionalInt(findField(rwStart, rwEnd, 'Perfect quizzes'));
  const longestStreak = parseOptionalInt(findField(rwStart, rwEnd, 'Longest streak'));
  const lastSessionDate = parseOptional(findField(rwStart, rwEnd, 'Last session date'));
  const lastPerfectReactionId = parseOptionalInt(findField(rwStart, rwEnd, 'Last perfect reaction id'));
  const lastBombedTest = parseOptional(findField(rwStart, rwEnd, 'Last bombed test'));

  // ── Unlocked ──
  const ulStart = subSectionStarts['Unlocked'];
  const ulEnd = ulStart !== undefined ? subSectionEnd('Unlocked') : 0;
  const unlocked = [];
  if (ulStart !== undefined) {
    for (let i = ulStart + 1; i < ulEnd; i++) {
      const m = lines[i].match(/^- (.+)$/);
      if (m && m[1].trim() !== '(none)') unlocked.push(m[1].trim());
    }
  }

  // ── Active-recall normalization (AC-59) ──
  const arIdx = disabledTechniques.indexOf('active-recall');
  if (arIdx !== -1) {
    disabledTechniques.splice(arIdx, 1);
    if (!enabledTechniques.includes('active-recall')) {
      enabledTechniques.unshift('active-recall');
    }
    // Log warning (non-blocking)
    errors.push('active-recall was in disabled techniques — normalized to enabled');
  }

  const enabledWithDefault = enabledTechniques.length > 0
    ? enabledTechniques
    : [...DEFAULT_PROFILE.studyStyle.enabledTechniques];

  // Migration: v2 originally saved every optional technique as enabled while
  // also keeping techniques hidden. Treat that old hidden default as "not
  // explicitly chosen" so normal Learn stays teach-first and quiet.
  const oldHiddenAllOn =
    techniquesVisibleRaw !== 'true' &&
    DEFAULT_DISABLED_TECHNIQUES.every((t) => enabledWithDefault.includes(t));

  const normalizedEnabled = oldHiddenAllOn
    ? [...CORE_ENABLED_TECHNIQUES]
    : enabledWithDefault;
  const normalizedDisabled = oldHiddenAllOn
    ? [...DEFAULT_DISABLED_TECHNIQUES]
    : disabledTechniques;

  const profile = {
    agentName,
    userNickname,
    traits,
    coreReactions,
    studyStyle: {
      breakInterval: Number.isNaN(breakInterval) ? DEFAULT_PROFILE.studyStyle.breakInterval : breakInterval,
      breakDuration: Number.isNaN(breakDuration) ? DEFAULT_PROFILE.studyStyle.breakDuration : breakDuration,
      sessionMax: Number.isNaN(sessionMax) ? DEFAULT_PROFILE.studyStyle.sessionMax : sessionMax,
      techniquesVisible: techniquesVisibleRaw === 'true',
      enabledTechniques: normalizedEnabled,
      disabledTechniques: normalizedDisabled,
    },
    rewards: {
      streakCount,
      currentStreakStart,
      totalSessions,
      perfectQuizzes,
      longestStreak,
      lastSessionDate,
      lastPerfectReactionId,
      lastBombedTest,
      unlocked,
    },
    created,
  };

  return { ok: true, profile };
}

// ─── Serialization ──────────────────────────────────────────────────────────

/**
 * Serialize a profile object to Markdown.
 * @param {object} profile
 * @returns {string} Markdown content (LF line endings).
 */
export function serializeProfile(profile) {
  const none = (val) => (val == null || val === '') ? '(none)' : val;
  const lines = [
    '# Study Profile',
    '',
    '## Agent',
    `- **Name:** ${profile.agentName}`,
    `- **Created:** ${profile.created}`,
    '',
    '## User',
    `- **Nickname:** ${profile.userNickname}`,
    '',
    '## Personality',
    `- **Traits:** ${profile.traits.join(', ')}`,
    '',
    '### Core Reactions',
  ];

  for (const key of CORE_REACTION_KEYS) {
    lines.push(`- **${key}:** ${profile.coreReactions[key] || ''}`);
  }

  lines.push('');
  lines.push('## Study Style');
  lines.push(`- **Break interval:** ${profile.studyStyle.breakInterval}`);
  lines.push(`- **Break duration:** ${profile.studyStyle.breakDuration}`);
  lines.push(`- **Session max:** ${profile.studyStyle.sessionMax}`);
  lines.push(`- **Techniques visible:** ${profile.studyStyle.techniquesVisible}`);
  lines.push('');
  lines.push('### Enabled Techniques');
  if (profile.studyStyle.enabledTechniques.length === 0) {
    lines.push('- (none)');
  } else {
    for (const t of profile.studyStyle.enabledTechniques) {
      lines.push(`- ${t}`);
    }
  }

  lines.push('');
  lines.push('### Disabled Techniques');
  if (profile.studyStyle.disabledTechniques.length === 0) {
    lines.push('- (none)');
  } else {
    for (const t of profile.studyStyle.disabledTechniques) {
      lines.push(`- ${t}`);
    }
  }

  lines.push('');
  lines.push('## Rewards');
  lines.push(`- **Streak count:** ${profile.rewards.streakCount}`);
  lines.push(`- **Current streak start:** ${none(profile.rewards.currentStreakStart)}`);
  lines.push(`- **Total sessions:** ${profile.rewards.totalSessions}`);
  lines.push(`- **Perfect quizzes:** ${profile.rewards.perfectQuizzes}`);
  lines.push(`- **Longest streak:** ${profile.rewards.longestStreak}`);
  lines.push(`- **Last session date:** ${none(profile.rewards.lastSessionDate)}`);
  lines.push(`- **Last perfect reaction id:** ${profile.rewards.lastPerfectReactionId}`);
  lines.push(`- **Last bombed test:** ${none(profile.rewards.lastBombedTest)}`);
  lines.push('');
  lines.push('### Unlocked');
  if (profile.rewards.unlocked.length === 0) {
    lines.push('- (none)');
  } else {
    for (const u of profile.rewards.unlocked) {
      lines.push(`- ${u}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

// ─── Validation ─────────────────────────────────────────────────────────────

/**
 * Validate a profile object before saving.
 * @param {object} profile
 * @returns {string|null} Error reason string, or null if valid.
 */
function validateProfile(profile) {
  // Name validation
  if (!profile.agentName || typeof profile.agentName !== 'string') {
    return 'agentName is required';
  }
  if (profile.agentName.length < 1 || profile.agentName.length > 30) {
    return 'agentName must be 1-30 characters';
  }
  if (FORBIDDEN_NAME_RE.test(profile.agentName)) {
    return `agentName contains forbidden characters: /\\:*?"<>|`;
  }

  // Nickname validation
  if (!profile.userNickname || typeof profile.userNickname !== 'string') {
    return 'userNickname is required';
  }
  if (profile.userNickname.length < 1 || profile.userNickname.length > 30) {
    return 'userNickname must be 1-30 characters';
  }
  if (FORBIDDEN_NAME_RE.test(profile.userNickname)) {
    return `userNickname contains forbidden characters: /\\:*?"<>|`;
  }

  // Traits validation
  if (!Array.isArray(profile.traits) || profile.traits.length === 0) {
    return 'traits must be a non-empty array (1-3 traits)';
  }
  if (profile.traits.length > 3) {
    return 'traits must have at most 3 entries';
  }
  for (const t of profile.traits) {
    if (!VALID_TRAITS.has(t)) {
      return `invalid trait "${t}". Valid: ${[...VALID_TRAITS].join(', ')}`;
    }
  }

  // Active-recall not in disabled
  if (profile.studyStyle?.disabledTechniques?.includes('active-recall')) {
    return 'active-recall cannot be in disabledTechniques — it must always be enabled';
  }

  return null;
}

// ─── Public API ─────────────────────────────────────────────────────────────

/**
 * Load the study profile from Brain/profile.md.
 *
 * @param {string} basePath Brain root.
 * @returns {Promise<{ ok: true, profile: object }
 *                  | { ok: false, reason: 'missing' }
 *                  | { ok: false, reason: 'parse-error', diagnostics: string }>}
 */
export async function loadProfile(basePath) {
  const filePath = resolvePath(basePath, PROFILE_FILENAME);
  const content = await readMarkdown(filePath);

  if (content === null) {
    return { ok: false, reason: 'missing' };
  }

  try {
    return parseProfile(content);
  } catch (err) {
    return {
      ok: false,
      reason: 'parse-error',
      diagnostics: err.message || 'Unknown parse error',
    };
  }
}

/**
 * Save a study profile to Brain/profile.md.
 * Validates, enforces 5KB limit, lock-protected, atomic write.
 *
 * @param {string} basePath Brain root.
 * @param {object} profileData Profile object to save.
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function saveProfile(basePath, profileData) {
  // Validate
  const validationError = validateProfile(profileData);
  if (validationError) {
    return { ok: false, reason: validationError };
  }

  // Deep clone to avoid mutating caller's object
  const profile = JSON.parse(JSON.stringify(profileData));

  // Serialize and check 5KB limit
  let content = serializeProfile(profile);
  if (Buffer.byteLength(content, 'utf8') > MAX_PROFILE_BYTES) {
    // Truncate unlocked to MAX_UNLOCKED_AFTER_TRUNCATION entries
    profile.rewards.unlocked = profile.rewards.unlocked.slice(0, MAX_UNLOCKED_AFTER_TRUNCATION);
    content = serializeProfile(profile);
  }

  // Lock-protected write
  const lock = await acquireLock(basePath, 'personality', 'profile');
  if (!lock.success) {
    return { ok: false, reason: lock.reason };
  }

  try {
    const filePath = resolvePath(basePath, PROFILE_FILENAME);
    await writeMarkdownAtomic(filePath, content);
    return { ok: true };
  } finally {
    await releaseLock(basePath, lock.ownerId);
  }
}

/**
 * Build tone context for a given situation.
 *
 * @param {object} profile Profile object.
 * @param {string} situationKey One of: correct, wrong, greeting, milestone, break,
 *   comeback, sessionEnd, teaching, quizzing, testResult.
 * @returns {{
 *   agentName: string,
 *   userNickname: string,
 *   traits: string[],
 *   coreReaction: string|null,
 *   educationalTone: string[],
 *   socialGuidelines: string[],
 *   rewardContext: string|null,
 * }}
 */
export function getToneContext(profile, situationKey) {
  const primaryTrait = profile.traits[0] || 'encouraging';

  // Core reaction: from profile's custom reactions for standard keys,
  // or from template bank for teaching/quizzing/testResult
  let coreReaction = null;
  if (CORE_REACTION_KEYS.includes(situationKey)) {
    coreReaction = profile.coreReactions[situationKey] || null;
  }
  // Also layer in template bank reaction
  const templateReaction = REACTION_TEMPLATES[primaryTrait]?.[situationKey];
  if (!coreReaction && templateReaction) {
    coreReaction = templateReaction;
  }

  // Educational tone from the primary trait
  const educationalTone = EDUCATIONAL_TONE[primaryTrait]?.[situationKey] || [];

  // Social guidelines from unlocked milestones
  const socialGuidelines = [];
  const unlocked = profile.rewards?.unlocked || [];
  for (const milestone of unlocked) {
    const guideline = SOCIAL_GUIDELINE_TRIGGERS[milestone];
    if (guideline) {
      socialGuidelines.push(guideline);
    }
  }

  // Reward context
  let rewardContext = null;
  const rewards = profile.rewards || {};
  if (rewards.streakCount > 0) {
    rewardContext = `streak is ${rewards.streakCount} day${rewards.streakCount === 1 ? '' : 's'}`;
    if (rewards.longestStreak > 0 && rewards.longestStreak > rewards.streakCount) {
      rewardContext += `, longest ever was ${rewards.longestStreak}`;
    }
  }
  if (rewards.perfectQuizzes > 0) {
    const pqNote = `${rewards.perfectQuizzes} perfect quiz${rewards.perfectQuizzes === 1 ? '' : 'zes'} so far`;
    rewardContext = rewardContext ? `${rewardContext}; ${pqNote}` : pqNote;
  }
  if (rewards.totalSessions > 0 && !rewardContext) {
    rewardContext = `${rewards.totalSessions} session${rewards.totalSessions === 1 ? '' : 's'} completed`;
  }

  return {
    agentName: profile.agentName,
    userNickname: profile.userNickname,
    traits: [...profile.traits],
    coreReaction,
    educationalTone: [...educationalTone],
    socialGuidelines,
    rewardContext,
  };
}

/**
 * Check whether the given event triggers any new milestones.
 * PURE function — no I/O.
 *
 * @param {object} profile Profile object.
 * @param {{ type: string, [key: string]: any }} event
 *   Event types: session-complete, quiz-result, streak-tick, streak-broken,
 *   late-night, course-complete.
 * @returns {{ newUnlocks: string[], rewardMutation?: object } | null}
 *   null if no new milestones.
 */
export function checkMilestones(profile, event) {
  const rewards = profile.rewards || {};
  const unlocked = new Set(rewards.unlocked || []);
  const newUnlocks = [];
  let rewardMutation = null;

  const addMutation = (fields) => {
    rewardMutation = rewardMutation ? { ...rewardMutation, ...fields } : { ...fields };
  };

  switch (event.type) {
    case 'session-complete': {
      // first-session: totalSessions === 0
      if (rewards.totalSessions === 0 && !unlocked.has('first-session')) {
        newUnlocks.push('first-session');
      }

      // comeback: lastSessionDate > 5 days ago
      if (rewards.lastSessionDate && !unlocked.has('comeback')) {
        const lastDate = new Date(rewards.lastSessionDate);
        const daysSince = (Date.now() - lastDate.getTime()) / (24 * 60 * 60 * 1000);
        if (daysSince > 5) {
          newUnlocks.push('comeback');
        }
      }
      break;
    }

    case 'quiz-result': {
      const { pass1Score, pass2Score, chapter } = event;

      // perfect-quiz: pass1Score === 100
      if (pass1Score === 100) {
        if (!unlocked.has('perfect-quiz')) {
          newUnlocks.push('perfect-quiz');
        }
        // Advance lastPerfectReactionId (mod 10)
        const nextId = ((rewards.lastPerfectReactionId || 0) + 1) % 10;
        addMutation({ lastPerfectReactionId: nextId, perfectQuizzes: (rewards.perfectQuizzes || 0) + 1 });
      }

      // bomb-recovery: TWO-STEP detection
      // 1. Must have a PRIOR lastBombedTest for the SAME chapter
      // 2. Recovery score (pass1Score) > 80
      // Same-event pass1<50 + pass2>80 does NOT self-unlock
      if (rewards.lastBombedTest && chapter) {
        // Parse lastBombedTest: "datetime chapter score%"
        const parts = rewards.lastBombedTest.split(' ');
        // Format: "2026-05-15T10:00:00.000Z ch03-ratios 35%"
        const bombedChapter = parts.length >= 2 ? parts[1] : null;

        if (bombedChapter === chapter && pass1Score > 80 && !unlocked.has('bomb-recovery')) {
          newUnlocks.push('bomb-recovery');
        }
      }

      // Record new bomb if pass1 < 50
      if (pass1Score < 50 && chapter) {
        const bombEntry = `${new Date().toISOString()} ${chapter} ${pass1Score}%`;
        addMutation({ lastBombedTest: bombEntry });
      }
      break;
    }

    case 'streak-tick': {
      const streak = rewards.streakCount || 0;

      // streak-3
      if (streak >= 3 && !unlocked.has('streak-3')) {
        newUnlocks.push('streak-3');
      }
      // streak-7
      if (streak >= 7 && !unlocked.has('streak-7')) {
        newUnlocks.push('streak-7');
      }
      // streak-14
      if (streak >= 14 && !unlocked.has('streak-14')) {
        newUnlocks.push('streak-14');
      }
      break;
    }

    case 'late-night': {
      const hour = event.hour ?? new Date().getHours();
      if (hour >= 0 && hour < 5 && !unlocked.has('night-owl')) {
        newUnlocks.push('night-owl');
      }
      break;
    }

    case 'streak-broken':
    case 'course-complete':
      // Future expansion — no milestones defined yet for these
      break;

    default:
      break;
  }

  if (newUnlocks.length === 0 && !rewardMutation) return null;

  const result = { newUnlocks };
  if (rewardMutation) result.rewardMutation = rewardMutation;
  return result;
}

// ─── Milestone prerequisite map ─────────────────────────────────────────────

/**
 * Maps milestone keys to their prerequisite checks.
 * Each check receives the FRESH reward state and returns true if prereqs are met.
 * @type {Record<string, (rewards: object) => boolean>}
 */
const MILESTONE_PREREQS = {
  'first-session': () => true,
  'streak-3': (rewards) => (rewards.streakCount || 0) >= 3,
  'streak-7': (rewards) => (rewards.streakCount || 0) >= 7,
  'streak-14': (rewards) => (rewards.streakCount || 0) >= 14,
  'perfect-quiz': () => true,
  'night-owl': () => true,
  'comeback': () => true,
  'bomb-recovery': () => true,
};

/**
 * Apply a reward mutation to the profile on disk.
 * CRITICAL: re-reads profile.md inside the lock critical section.
 *
 * @param {string} basePath Brain root.
 * @param {{ type: string, [key: string]: any }} mutation
 *   mutation types: streak-update, session-complete, milestone-unlock, quiz-result.
 * @param {string} [ownerId] If given, writes under caller's lock.
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export async function updateRewards(basePath, mutation, ownerId) {
  let lock = null;
  const selfAcquired = !ownerId;

  if (selfAcquired) {
    lock = await acquireLock(basePath, 'personality', 'profile');
    if (!lock.success) {
      return { ok: false, reason: lock.reason };
    }
    ownerId = lock.ownerId;
  }

  try {
    // CRITICAL: re-read profile INSIDE the lock critical section
    const loadRes = await loadProfile(basePath);
    if (!loadRes.ok) {
      return { ok: false, reason: `Cannot load profile: ${loadRes.reason}` };
    }

    const profile = loadRes.profile;
    const rewards = profile.rewards;

    switch (mutation.type) {
      case 'streak-update': {
        if (mutation.streakCount !== undefined) rewards.streakCount = mutation.streakCount;
        if (mutation.currentStreakStart !== undefined) rewards.currentStreakStart = mutation.currentStreakStart;
        if (rewards.streakCount > rewards.longestStreak) {
          rewards.longestStreak = rewards.streakCount;
        }
        break;
      }

      case 'session-complete': {
        rewards.totalSessions = (rewards.totalSessions || 0) + 1;
        rewards.lastSessionDate = new Date().toISOString().split('T')[0];
        break;
      }

      case 'milestone-unlock': {
        const milestone = mutation.milestone;

        // Already unlocked = idempotent no-op
        if (rewards.unlocked.includes(milestone)) {
          // Still OK — idempotent
          break;
        }

        // Check prerequisites
        const prereqCheck = MILESTONE_PREREQS[milestone];
        if (prereqCheck && !prereqCheck(rewards)) {
          return {
            ok: false,
            reason: `Prerequisite not met for milestone "${milestone}" (streak: ${rewards.streakCount})`,
          };
        }

        rewards.unlocked.push(milestone);
        break;
      }

      case 'quiz-result': {
        if (mutation.pass1Score === 100) {
          rewards.perfectQuizzes = (rewards.perfectQuizzes || 0) + 1;
          if (mutation.lastPerfectReactionId !== undefined) {
            rewards.lastPerfectReactionId = mutation.lastPerfectReactionId;
          }
        }
        if (mutation.pass1Score < 50 && mutation.chapter) {
          rewards.lastBombedTest = `${new Date().toISOString()} ${mutation.chapter} ${mutation.pass1Score}%`;
        }
        break;
      }

      default:
        return { ok: false, reason: `Unknown mutation type: ${mutation.type}` };
    }

    // Write back — bypass saveProfile's own lock since we hold it
    const content = serializeProfile(profile);
    const filePath = resolvePath(basePath, PROFILE_FILENAME);
    await writeMarkdownAtomic(filePath, content);
    return { ok: true };
  } finally {
    if (selfAcquired && lock) {
      await releaseLock(basePath, lock.ownerId);
    }
  }
}
