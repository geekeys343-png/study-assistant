/**
 * registry.js
 *
 * Responsibility: registry.md parsing and updating.
 * - Parse the flat Markdown table in Brain/registry.md into an in-memory array of chapter records
 * - Write updated records back to registry.md (sorted by chapter slug)
 * - Expose helpers: getChapter(slug), addChapter(record), updateChapter(slug, patch)
 * - Validate required fields (slug, title, source-file, status, unit-count, date-added)
 *
 * Implemented in Task 3.
 */

export {};
