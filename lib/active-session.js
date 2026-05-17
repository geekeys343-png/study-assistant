/**
 * active-session.js
 *
 * Responsibility: active-session.md lifecycle management.
 * - Create a new active-session.md when a learn or test session begins
 * - Append checkpoint questions and answers during the session
 * - Mark the session complete (move to session log) when the user finishes or exits
 * - Detect an interrupted session on hub startup and offer resume/discard
 * - Expose helpers: openSession(slug), appendCheckpoint(q, a), closeSession(outcome)
 *
 * Implemented in Task 3.
 */

export {};
