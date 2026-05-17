/**
 * file-converter.js
 *
 * Responsibility: PDF/PPTX → Markdown conversion + quality gate.
 *
 * PDF extraction:  uses `pdf-parse` (npm: pdf-parse)
 * PPTX extraction: uses `officeparser` (npm: officeparser)
 *   - officeparser chosen over alternatives because:
 *     a) Handles PDF, DOCX, PPTX, XLSX, ODP, ODT in one unified API
 *     b) Extracts slide text AND speaker notes from PPTX
 *     c) Actively maintained (last release 2024), zero native-addon deps
 *     d) Works on Windows without build toolchain (pure JS)
 *     e) mammoth = docx-only; officegen = generation not parsing;
 *        jszip+fast-xml-parser would require manual slide/notes XML traversal
 *
 * Quality gate: extracted text must be >= 200 words; throws QualityGateError otherwise.
 *
 * Expose:
 *   convertToMarkdown(filePath) → Promise<string>  — auto-detects .pdf / .pptx
 *   class QualityGateError extends Error
 *
 * Implemented in Task 4.
 */

export class QualityGateError extends Error {}

export {};
