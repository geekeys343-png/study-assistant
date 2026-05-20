---
name: study
description: >
  Hub skill and `/study` entry point for the Study Assistant system. Reads the
  Brain state (registry, goals, active sessions, progress) and renders a plain
  dashboard, then parses the user's intent and routes to the Ingest, Learn, or
  Test spokes — or manages goals. All filesystem reads, the dashboard model,
  intent parsing, goal writes, and registry rebuild live in lib/hub.js; this
  document is the conversational wrapper. Invoke with /study.
---

# Study Assistant Hub

This skill is the `/study` entry point. The **deterministic dashboard,
routing, and goal-management logic lives in `lib/hub.js`** — this document is
the *conversational wrapper* that calls those functions and does the talking.
You (Claude) gather the user's typed input and confirmations; `lib/hub.js`
does every filesystem read, builds the dashboard model, decides routing, and
performs the only Brain writes (goal create/status, registry rebuild). Never
re-implement the Brain parsing, the locking, ingest, or the routing logic
here, and never write into the Brain yourself except through `lib/hub.js`'s
`addGoal` / `setGoalStatus` / `rebuildRegistry`.

The Brain root is `./Brain/` relative to the session working directory
(Spec §6). Pass that path as `basePath` to every `lib/hub.js` call.

## Step 0 — Profile check (personality)

After `buildDashboard` returns, check `model.profileError` before rendering:

- **`'missing'`** — the user has no `profile.md` yet. Run the onboarding flow
  (see below). For a **v1 migration** (registry.md exists): *"I've got a new
  feature — I can be your study companion now. Quick setup, or skip?"* For a
  **fresh Brain** (no registry): *"Hey! I'm about to become your study partner.
  Give me a name."*

- **`'parse-error'`** — the profile is corrupt. Offer three choices:
  *"Your profile seems corrupted. Reset to defaults, set up again, or skip?"*
  - **Reset** → call `saveProfile(basePath, DEFAULT_PROFILE)`, re-run
    `buildDashboard`, proceed.
  - **Set up again** → delete the corrupt `profile.md`, run onboarding.
  - **Skip** → proceed with v1 dashboard (no personality).

- **`null`** — no error (profile loaded, or was skipped). Proceed normally.

### Onboarding flow (when profileError === 'missing')

```js
import { saveProfile, DEFAULT_PROFILE, VALID_TRAITS, VALID_TECHNIQUES,
         getToneContext } from './lib/personality.js';
```

1. Ask for **agent name** (1-30 characters, no `/\:*?"<>|`). Validate and
   re-ask if invalid.
2. Ask for **user nickname** (same constraints).
3. Present the **trait menu** — user picks 1-3 from: Playful & Flirty
   (`playful-flirty`), Sarcastic & Funny (`sarcastic-funny`), Encouraging &
   Warm (`encouraging`), Tough Love Coach (`tough-love`), Dramatic & Extra
   (`dramatic-extra`), Chill & Calm (`chill-calm`).
4. **Study preferences**: break interval (15/25/45 min), session max (60/90/120
   min).
5. **Technique opt-in**: keep study techniques off by default for clarity.
   Tell the user: *"I'll keep the study flow simple: teach first, then
   practice questions. Extra techniques like Smart Review, Feynman, and
   interleaving are available later if you want them."* Only add optional
   techniques to `enabledTechniques` if the user explicitly asks for them.
6. Build the profile object and call `saveProfile(basePath, profile)`.
7. Reintroduce in character using `getToneContext(profile, 'greeting')`.
8. Continue to the normal dashboard flow (Step 1).

**Skip shortcut**: if the user says *"just let me study"* or *"skip"*, call
`saveProfile(basePath, DEFAULT_PROFILE)`, confirm defaults were applied, tell
them the extra study techniques are off for now and can be enabled later, and
proceed.

## Step 1 — Build and show the dashboard

```js
import {
  buildDashboard,
  renderDashboard,
  parseIntent,
  addGoal,
  setGoalStatus,
  rebuildRegistry,
} from './lib/hub.js';

const model = await buildDashboard(basePath);   // NO lock taken on read
console.log(renderDashboard(model));             // print verbatim
```

`renderDashboard(model)` is ready-to-print plain text (Spec §4.1 layout: no
tables wider than 80 columns, no emoji). Print it verbatim. Then branch on
`model.kind`:

- **`'welcome'`** — the Brain has no `registry.md` (first-time user, AC-23).
  Show the rendered welcome and invite the user to drop `.pdf`/`.pptx` files
  or run `/study ingest <file>`. Do not invent chapters or goals.

- **`'corrupt-registry'`** — `registry.md` could not be parsed (Spec §5.3).
  Show the rendered message and **ask the user** whether to rebuild the
  registry from a Brain directory scan. Only if they confirm, call
  `rebuildRegistry(basePath)` (Step 4). Do not rebuild without confirmation.

- **`'resume'`** — an `active-session.md` exists in a registered chapter
  (AC-15/16). The dashboard already says *"You were mid-unit on [X]. Resume?"*
  Ask for confirmation; on yes, route to **Learn** (Step 3) passing the
  `model.activeSession` context so Learn resumes at the exact position. Hub
  does **not** itself resume — Learn does.

- **`'goals'`** — there is at least one active goal. The dashboard lists
  goals sorted by deadline with per-goal progress and a numbered menu.

- **`'unguided'`** — chapters exist but no active goal (AC-18). The dashboard
  lists chapters with progress and suggests creating a goal.

In every non-welcome/corrupt case, end by asking *"What would you like to
do?"* (already in the rendered output) and wait for the user's line.

## Step 2 — Parse the user's intent

Pass the user's raw line and the model to `parseIntent`:

```js
const intent = parseIntent(userLine, model);
```

`parseIntent` returns a decision object with an `action`. It matches chapters
**only** against chapters that are in `registry.md` (a chapter present on disk
but not registered is invisible — never route to it). Branch on
`intent.action`:

| `action`        | What you do                                                        |
|-----------------|--------------------------------------------------------------------|
| `ingest`        | Route to the **Ingest** spoke with `intent.files`.                 |
| `learn`         | Route to the **Learn** spoke with the chapter context.             |
| `test`          | Route to the **Test** spoke with the chapter context.              |
| `resume`        | Route to the **Learn** spoke with the active-session context.      |
| `new-goal`      | Run the goal-create flow (Step 4).                                 |
| `manage-goals`  | Run the goal-management flow (Step 5).                              |
| `review`        | Route to **Learn** with `mode: 'review'` + `model.reviewsDue`.    |
| `edit-profile`  | Run the profile-edit flow (Step 7).                                |
| `unknown`       | Tell the user you did not understand; re-show the menu briefly.    |

For a bare number the user types, `parseIntent` resolves it against the
rendered menu and returns the corresponding action (with `menuIndex`). Treat
it exactly like the resolved action.

## Step 3 — Route to a spoke (pass context, do not re-implement)

You do not perform ingest/learn/test work here — you invoke the spoke skill
and hand it the context `parseIntent` resolved:

- **Ingest** (`skills/ingest/SKILL.md`): pass `intent.files` (the `.pdf` /
  `.pptx` paths). That spoke gathers classification, the overwrite
  confirmation, and the goal, then calls `lib/ingest.js`.
- **Learn** (`skills/learn/SKILL.md`): pass `intent.chapter`,
  `intent.chapterPath`, `intent.subject`, `intent.course`. For a `resume`
  action also pass `intent.unit` and the fact that an `active-session.md`
  exists so Learn restores the exact checkpoint.
- **Test** (`skills/test/SKILL.md`): pass `intent.chapter`,
  `intent.chapterPath`, `intent.subject`, `intent.course`.

The Learn and Test spokes acquire `brain.lock` themselves — the Hub does not
hold a lock while routing (reading/dashboard is lock-free).

## Step 4 — Goal-create flow ("new goal")

Gather the goal details conversationally, then write via `lib/hub.js`
(it takes the lock, seeds the `# Goals — {course}` H1 if `goals.md` is new,
appends the goal atomically, and releases the lock in a `finally`):

1. Ask which **course** the goal is for (subject + `Course-Professor`). If the
   Brain has exactly one course, propose it and confirm.
2. Ask the **goal name** (e.g. "Marketing Midterm").
3. Ask the **deadline date** (`YYYY-MM-DD`).
4. Ask **which chapters** the goal covers. Offer the registered chapters for
   that course (from `model.chapters`) so the user picks valid slugs.
5. Optionally ask for **notes**.
6. Call:

```js
const res = await addGoal(basePath, subject, course, {
  name, date, chapters, status: 'active', notes,
});
```

- `res.ok === true` → confirm the goal was saved; rebuild the dashboard
  (`buildDashboard`) and show it so the new goal appears with progress.
- `res.ok === false` → tell the user **`res.reason`** and that nothing was
  written. The two possible reasons are the Spec §5.3 lock messages:
  *"Another session is active. Close it first."* or *"Lock contention — try
  again in a moment"*. Do not retry automatically.

Goal progress is computed by `buildDashboard` **on read** from each chapter's
`progress.md` plus the latest `tests/test-*.md`; it is never stored in
`goals.md`. You never compute or persist it yourself.

## Step 5 — Goal-management flow ("manage goals")

`model.allGoals` is every goal (any status), deadline-sorted, each already
enriched with progress (`aggregate`, per-chapter `chapters`, `daysUntil`,
`missingChapters`). Show them with their status and progress. Then:

- If a goal references a chapter not in the registry, surface
  `goal.missingChapters` ("Goal references missing chapter [slug]") and offer
  to relink (the user picks a real chapter and you create a corrected goal via
  `addGoal`) or to close the goal.
- To change a goal's status (e.g. `active`/`in-progress` → `completed` or
  `closed` — goals never auto-transition), confirm with the user, then:

```js
const res = await setGoalStatus(basePath, subject, course, goalName, status);
```

Handle `res` exactly as in Step 4 (`ok` → confirm + re-show dashboard;
`!ok` → relay `res.reason`, nothing written, no auto-retry). Valid statuses:
`active`, `in-progress`, `completed`, `closed`.

## Step 6 — Registry rebuild ("corrupt-registry", on confirmation)

Only when `model.kind === 'corrupt-registry'` **and** the user confirmed:

```js
const res = await rebuildRegistry(basePath);
```

This scans the Brain and re-registers **only** chapters that have real content
(`units/` or `progress.md`); aborted imports (`.importing/`-only dirs) and
`.backup-*` dirs are skipped, so a half-finished import is never resurrected.
On `res.ok === true` rebuild and show the dashboard (the real chapters
reappear); `chaptersRecovered` says how many were restored. On
`res.ok === false` relay `res.reason` (a lock message) and do not retry.

## Step 7 — Profile-edit flow ("edit-profile")

When `parseIntent` returns `action === 'edit-profile'`:

1. Load the current profile with `loadProfile(basePath)`. If missing or
   corrupt, offer to set up from scratch (run onboarding, Step 0).
2. Show the current settings: agent name, user nickname, traits, study
   preferences, enabled/disabled techniques.
3. Ask which field(s) to change. Accept changes one at a time. Validate each
   (same rules as onboarding: name 1-30 chars, traits from `VALID_TRAITS`,
   techniques from `VALID_TECHNIQUES`). For techniques, explain that the
   default is the simple teach-first flow; optional techniques should be added
   only when the user chooses them.
4. Merge changes into the existing profile object.
5. Save via `saveProfile(basePath, updatedProfile)`.
6. Confirm the change and show the updated greeting via
   `getToneContext(updatedProfile, 'greeting')`.

## Invariants you must respect

- **Reads take no lock; writes always do.** `buildDashboard`/`parseIntent`
  never lock. `addGoal`/`setGoalStatus`/`rebuildRegistry` take the lock and
  release it in a `finally` — if acquisition fails they write **nothing** and
  return a structured reason; relay it verbatim and never auto-retry.
- **`registry.md` is authoritative for visibility.** Never list or route to a
  chapter that is not in the registry, even if its directory exists on disk.
- **Never re-implement** the Brain parsing/serializing, the locking, ingest,
  the dashboard model, or intent parsing — always call `lib/hub.js`.
- **Never auto-rebuild** a corrupt registry or auto-create/-close a goal —
  always confirm with the user first.
- **Print `renderDashboard` output verbatim** — it is already the Spec §4.1
  plain-text format (≤80 columns, no emoji); do not reformat or decorate it.
- Goal progress is computed on read; **never** write progress into
  `goals.md`.
