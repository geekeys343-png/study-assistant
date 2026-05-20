/**
 * tests/file-converter.test.js
 *
 * Task 4 — File Converter tests.
 *
 * Covers every plan Test bullet:
 *   - PDF conversion produces Markdown with headings preserved
 *   - PPTX conversion extracts slide content and speaker notes
 *   - decompose splits correctly on H2 boundaries
 *   - decompose handles no-heading documents
 *   - large-section splitting triggers at 2000-word threshold
 *   - unsupported file types rejected with clear error
 *   - encrypted PDF detected and rejected with message
 *   - scanned/image-only PDF detected (no extractable text) and rejected
 *   - page count > 200 rejected
 *   - decomposition producing > 30 units rejected
 *   - unit > 50KB triggers further splitting
 *   - validateExtraction quality gate
 *   - renderUnitFile format
 *   - generateUnitIndex round-trip via unit-index.js
 *
 * Structured-failure discriminability (failure codes):
 *   unsupported-type, encrypted-pdf, scanned-pdf, too-many-pages,
 *   quality-gate-fail, too-many-units, unsplittable-oversize
 */

import { describe, it, expect } from 'vitest';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';

import {
  convertPdf,
  convertPptx,
  convertFile,
  validatePdf,
  validateExtraction,
  decompose,
  generateUnitIndex,
  renderUnitFile,
  QualityGateError,
  ConversionError,
} from '../lib/file-converter.js';

import { parseUnitIndex } from '../lib/unit-index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES = path.join(__dirname, 'fixtures');
const SAMPLE_PDF = path.join(FIXTURES, 'sample.pdf');
const SAMPLE_PPTX = path.join(FIXTURES, 'sample.pptx');

// ─── Helper: count words in a string ─────────────────────────────────────────
function wordCount(s) {
  return s.split(/\s+/).filter(Boolean).length;
}

// ─── Helper: generate N words of lorem-ish text ──────────────────────────────
function words(n, seed = 'word') {
  const out = [];
  for (let i = 0; i < n; i++) out.push(`${seed}${i}`);
  return out.join(' ');
}

// ─── Helper: generate H2-sectioned markdown ──────────────────────────────────
function makeH2Doc(sections) {
  // sections: [{title, wordCount}]
  return sections
    .map(({ title, wordCount: wc }) => `## ${title}\n\n${words(wc, 'w')}\n`)
    .join('\n');
}

// ─── convertPdf ──────────────────────────────────────────────────────────────

describe('convertPdf', () => {
  it('uses MarkItDown markdown when a MarkItDown runner is available', async () => {
    const markitdownMarkdown = `# MarkItDown PDF\n\n## MarkItDown Heading\n\n${words(140, 'mdpdf')}\n`;
    const result = await convertPdf(SAMPLE_PDF, {
      markitdownRunner: async () => markitdownMarkdown,
    });

    expect(result.markdown).toContain('## MarkItDown Heading');
    expect(result.markdown).not.toContain('What Is a Market?');
    expect(result.metadata.title).toBe('MarkItDown PDF');
  });

  it('falls back to pdf-parse if MarkItDown conversion fails', async () => {
    const result = await convertPdf(SAMPLE_PDF, {
      markitdownRunner: async () => {
        throw new Error('markitdown is not installed');
      },
    });

    expect(result.markdown).toMatch(/What Is a Market\?/);
    expect(result.metadata.pages).toBeGreaterThan(0);
  });

  it('returns { markdown, metadata } with pages and title', async () => {
    const result = await convertPdf(SAMPLE_PDF);
    expect(result).toHaveProperty('markdown');
    expect(result).toHaveProperty('metadata');
    expect(result.metadata).toHaveProperty('pages');
    expect(result.metadata).toHaveProperty('title');
    expect(typeof result.markdown).toBe('string');
    expect(typeof result.metadata.pages).toBe('number');
  });

  it('preserves heading structure in PDF markdown', async () => {
    const { markdown } = await convertPdf(SAMPLE_PDF);
    // The fixture has 4 bold headings that pdf-parse surfaces as plain text lines
    // Our converter should detect and render them as ## headings
    expect(markdown).toMatch(/What Is a Market\?/);
    expect(markdown).toMatch(/Supply and Demand/);
    expect(markdown).toMatch(/Consumer Behaviour/);
    expect(markdown).toMatch(/Market Structures/);
  });

  it('emits LF line endings only', async () => {
    const { markdown } = await convertPdf(SAMPLE_PDF);
    expect(markdown).not.toMatch(/\r/);
  });

  it('contains substantial text (> 100 words)', async () => {
    const { markdown } = await convertPdf(SAMPLE_PDF);
    expect(wordCount(markdown)).toBeGreaterThan(100);
  });

  it('strips spurious repeated whitespace from PDF justification artifacts', async () => {
    const { markdown } = await convertPdf(SAMPLE_PDF);
    // pdf-parse produces aligned text with multiple spaces; we normalize
    expect(markdown).not.toMatch(/  {3,}/); // no 3+ consecutive spaces
  });

  it('has correct page count metadata', async () => {
    const { metadata } = await convertPdf(SAMPLE_PDF);
    expect(metadata.pages).toBeGreaterThan(0);
  });
});

// ─── convertPptx ─────────────────────────────────────────────────────────────

describe('convertPptx', () => {
  it('uses MarkItDown markdown when a MarkItDown runner is available', async () => {
    const markitdownMarkdown = `# MarkItDown Deck\n\n## MarkItDown Slide\n\n${words(140, 'mdpptx')}\n`;
    const result = await convertPptx(SAMPLE_PPTX, {
      markitdownRunner: async () => markitdownMarkdown,
    });

    expect(result.markdown).toContain('## MarkItDown Slide');
    expect(result.markdown).not.toContain('What Is a Market?');
    expect(result.metadata.title).toBe('MarkItDown Deck');
    expect(result.metadata.slides).toBe(1);
  });

  it('falls back to officeparser if MarkItDown conversion fails', async () => {
    const result = await convertPptx(SAMPLE_PPTX, {
      markitdownRunner: async () => {
        throw new Error('markitdown is not installed');
      },
    });

    expect(result.markdown).toMatch(/What Is a Market\?/);
    expect(result.metadata.slides).toBe(5);
  });

  it('returns { markdown, metadata } with slides and title', async () => {
    const result = await convertPptx(SAMPLE_PPTX);
    expect(result).toHaveProperty('markdown');
    expect(result).toHaveProperty('metadata');
    expect(result.metadata).toHaveProperty('slides');
    expect(result.metadata).toHaveProperty('title');
  });

  it('extracts all slide titles as headings', async () => {
    const { markdown } = await convertPptx(SAMPLE_PPTX);
    expect(markdown).toMatch(/What Is a Market\?/);
    expect(markdown).toMatch(/Supply and Demand/);
    expect(markdown).toMatch(/Consumer Behaviour/);
    expect(markdown).toMatch(/Market Structures/);
  });

  it('extracts speaker notes', async () => {
    const { markdown } = await convertPptx(SAMPLE_PPTX);
    // Slide 2 has notes: "Ask students for examples..."
    expect(markdown).toMatch(/Ask students for examples/);
    // Slide 3 has notes: "Draw the supply and demand diagram"
    expect(markdown).toMatch(/Draw the supply and demand diagram/);
    // Slide 5 has notes: "Cover monopoly last"
    expect(markdown).toMatch(/Cover monopoly last/);
  });

  it('handles missing speaker notes gracefully (slide 4 has no note)', async () => {
    const { markdown } = await convertPptx(SAMPLE_PPTX);
    // Should not throw; Consumer Behaviour content should be present
    expect(markdown).toMatch(/Consumer Behaviour/);
  });

  it('reports correct slide count', async () => {
    const { metadata } = await convertPptx(SAMPLE_PPTX);
    expect(metadata.slides).toBe(5);
  });

  it('emits LF line endings only', async () => {
    const { markdown } = await convertPptx(SAMPLE_PPTX);
    expect(markdown).not.toMatch(/\r/);
  });

  it('strips slide numbers (bare digit artifacts)', async () => {
    const { markdown } = await convertPptx(SAMPLE_PPTX);
    // officeparser emits slide numbers like "1\n", "2\n" etc.
    // We strip standalone numeric lines
    const lines = markdown.split('\n');
    const standalonedigit = lines.filter(l => /^\d+$/.test(l.trim()));
    expect(standalonedigit).toHaveLength(0);
  });
});

// ─── convertFile ─────────────────────────────────────────────────────────────

describe('convertFile', () => {
  it('dispatches to PDF converter for .pdf', async () => {
    const result = await convertFile(SAMPLE_PDF);
    expect(result).toHaveProperty('markdown');
    expect(result.metadata).toHaveProperty('pages');
  });

  it('dispatches to PPTX converter for .pptx', async () => {
    const result = await convertFile(SAMPLE_PPTX);
    expect(result).toHaveProperty('markdown');
    expect(result.metadata).toHaveProperty('slides');
  });

  it('rejects unsupported file types with ConversionError (unsupported-type)', async () => {
    await expect(convertFile('/tmp/lecture.docx')).rejects.toMatchObject({
      code: 'unsupported-type',
    });
  });

  it('rejects unsupported type with descriptive message', async () => {
    let err;
    try { await convertFile('/tmp/notes.txt'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConversionError);
    expect(err.message).toMatch(/unsupported/i);
  });
});

// ─── I3: library-throw containment (conversion-failed) ───────────────────────

describe('conversion-failed (I3 library-throw containment)', () => {
  it('convertPdf surfaces a pdf-parse throw as ConversionError code=conversion-failed', async () => {
    const { writeFile, unlink } = await import('node:fs/promises');
    const tmp = path.join(FIXTURES, '_corrupt_test.pdf');
    // Has %PDF header (so .pdf dispatch succeeds) but a structurally invalid body
    await writeFile(tmp, Buffer.from('%PDF-1.4\nthis is not a valid pdf at all\n%%EOF', 'utf8'));
    try {
      let err;
      try { await convertFile(tmp); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(ConversionError);
      expect(err.code).toBe('conversion-failed');
      expect(err.message).toMatch(/Failed to parse PDF/i);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  });

  it('convertPptx surfaces an officeparser throw as ConversionError code=conversion-failed', async () => {
    const { writeFile, unlink } = await import('node:fs/promises');
    const tmp = path.join(FIXTURES, '_corrupt_test.pptx');
    // Not a valid ZIP/PPTX — officeparser will throw
    await writeFile(tmp, Buffer.from('not a zip file', 'utf8'));
    try {
      let err;
      try { await convertFile(tmp); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(ConversionError);
      expect(err.code).toBe('conversion-failed');
      expect(err.message).toMatch(/Failed to parse PPTX/i);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  });

  it('convertFile(<missing>.pdf) throws ConversionError code=conversion-failed (no raw ENOENT escapes)', async () => {
    const missing = path.join(FIXTURES, '__definitely_missing__.pdf');
    let err;
    try { await convertFile(missing); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(ConversionError);
    expect(err.code).toBe('conversion-failed');
    // The raw fs error must NOT escape unwrapped
    expect(err.code).not.toBe('ENOENT');
    expect(err.message).toMatch(/Failed to parse PDF/i);
  });
});

// ─── validatePdf ─────────────────────────────────────────────────────────────

describe('validatePdf', () => {
  it('returns { ok: true } for valid sample.pdf', async () => {
    const result = await validatePdf(SAMPLE_PDF);
    expect(result.ok).toBe(true);
  });

  it('returns { ok:false, code:file-unreadable } for a missing file and does NOT throw', async () => {
    const missing = path.join(FIXTURES, '__definitely_missing__.pdf');
    let threw = false;
    let result;
    try {
      result = await validatePdf(missing);
    } catch {
      threw = true;
    }
    // validate* contract: never throws
    expect(threw).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.code).toBe('file-unreadable');
    expect(result.reason).toMatch(/Cannot read file/i);
  });

  it('rejects encrypted PDF with code encrypted-pdf', async () => {
    // Synthetic: craft a minimal buffer that triggers the "encrypted" path.
    // We test via seam: validatePdf(path) reads and inspects the buffer.
    // A truly encrypted PDF has /Encrypt in its cross-reference dictionary.
    // We pass a fabricated minimal PDF with /Encrypt present.
    // Build a minimal 1-page PDF with /Encrypt in the trailer using raw bytes.
    const encryptedPdfBytes = buildMinimalEncryptedPdf();
    const tmpPath = path.join(FIXTURES, '_enc_test.pdf');
    const { writeFile, unlink } = await import('node:fs/promises');
    await writeFile(tmpPath, encryptedPdfBytes);
    try {
      const result = await validatePdf(tmpPath);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('encrypted-pdf');
      expect(result.reason).toMatch(/decrypt/i);
    } finally {
      await unlink(tmpPath).catch(() => {});
    }
  });

  it('rejects scanned/image-only PDF (no extractable text)', async () => {
    // Build a minimal PDF with 0 text content
    const imagePdfBytes = buildMinimalImageOnlyPdf();
    const tmpPath = path.join(FIXTURES, '_scan_test.pdf');
    const { writeFile, unlink } = await import('node:fs/promises');
    await writeFile(tmpPath, imagePdfBytes);
    try {
      const result = await validatePdf(tmpPath);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('scanned-pdf');
      expect(result.reason).toMatch(/scanned|image-only/i);
    } finally {
      await unlink(tmpPath).catch(() => {});
    }
  });

  it('rejects PDF with > 200 pages', async () => {
    // We test this via a seam — pass a mock read function or test the logic
    // with a synthetic result by building a real fixture via pdfkit if available.
    // For now we test the logic directly: validatePdf with a synthetic large doc.
    // Build with pdfkit: 201 blank pages
    const bigPdfPath = await buildBigPdf(201);
    if (!bigPdfPath) return; // pdfkit not available in this env — skip
    try {
      const result = await validatePdf(bigPdfPath);
      expect(result.ok).toBe(false);
      expect(result.code).toBe('too-many-pages');
      expect(result.reason).toMatch(/200/);
    } finally {
      const { unlink } = await import('node:fs/promises');
      await unlink(bigPdfPath).catch(() => {});
    }
  });
});

// ─── validateExtraction ───────────────────────────────────────────────────────

describe('validateExtraction', () => {
  it('returns { ok:true } for adequate PDF markdown', async () => {
    const { markdown, metadata } = await convertPdf(SAMPLE_PDF);
    const result = validateExtraction(markdown, metadata);
    expect(result.ok).toBe(true);
  });

  it('returns { ok:true } for adequate PPTX markdown', async () => {
    const { markdown, metadata } = await convertPptx(SAMPLE_PPTX);
    const result = validateExtraction(markdown, metadata);
    expect(result.ok).toBe(true);
  });

  it('returns { ok:false, code:quality-gate-fail } when <= 100 words', () => {
    const result = validateExtraction('tiny text with few words here', { pages: 1 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('quality-gate-fail');
    expect(result.reason).toBeTruthy();
  });

  it('returns { ok:true, warnings } when PPTX avg < 50 words/slide (warn not abort)', () => {
    // 4 slides but only 120 words total = 30 words/slide → warn (< 50 avg)
    // 120 > 100 so total passes; but avg is 30 → warning
    const result = validateExtraction(words(120), { slides: 4 });
    // 120 words > 100 threshold → ok:true, but avg < 50 → warn
    expect(result.ok).toBe(true);
    expect(result.warnings).toBeDefined();
    expect(result.warnings.length).toBeGreaterThan(0);
  });

  it('returns ok:true with no warnings when PPTX avg >= 50 words/slide', () => {
    // 5 slides × 60 words = 300 words → 60 w/slide → no warn
    const result = validateExtraction(words(300), { slides: 5 });
    expect(result.ok).toBe(true);
    expect(result.warnings?.length ?? 0).toBe(0);
  });

  it('rejects <= 100 words even for PPTX (catches image-only decks)', () => {
    // 50 words, 2 slides → 25 w/slide, and total <= 100 → fail
    const result = validateExtraction(words(50), { slides: 2 });
    expect(result.ok).toBe(false);
    expect(result.code).toBe('quality-gate-fail');
  });
});

// ─── decompose ───────────────────────────────────────────────────────────────

describe('decompose', () => {
  it('splits on H2 boundaries', () => {
    const md = makeH2Doc([
      { title: 'What Is a Market', wordCount: 200 },
      { title: 'Supply and Demand', wordCount: 200 },
      { title: 'Consumer Behaviour', wordCount: 200 },
    ]);
    const units = decompose(md, { source: 'test.pdf' });
    expect(units).toHaveLength(3);
    expect(units[0].title).toBe('What Is a Market');
    expect(units[1].title).toBe('Supply and Demand');
    expect(units[2].title).toBe('Consumer Behaviour');
  });

  it('zero-pads unit slugs (01-, 02-, …)', () => {
    const md = makeH2Doc([
      { title: 'Section A', wordCount: 150 },
      { title: 'Section B', wordCount: 150 },
    ]);
    const units = decompose(md, { source: 'test.pdf' });
    expect(units[0].slug).toMatch(/^01-/);
    expect(units[1].slug).toMatch(/^02-/);
  });

  it('includes sourceRef in each unit', () => {
    const md = makeH2Doc([{ title: 'Section A', wordCount: 150 }]);
    const units = decompose(md, { source: 'lecture.pdf' });
    expect(units[0].sourceRef).toBeTruthy();
    expect(units[0].sourceRef).toMatch(/lecture\.pdf/);
  });

  it('handles no-heading documents (splits every ~1500 words at paragraph boundaries)', () => {
    // ~3200 words with clear paragraph breaks → expect 2-3 units
    const paragraphs = [];
    for (let i = 0; i < 10; i++) {
      paragraphs.push(words(320, `p${i}w`));
    }
    const md = paragraphs.join('\n\n');
    const units = decompose(md, { source: 'notes.pdf' });
    expect(units.length).toBeGreaterThanOrEqual(2);
    // No unit should exceed ~50KB
    for (const u of units) {
      expect(Buffer.byteLength(u.content, 'utf8')).toBeLessThan(50 * 1024);
    }
  });

  it('splits large H2 section (> 2000 words) on H3 boundaries', () => {
    // One H2 with 2200 words, split by 3 H3s
    const h3s = [
      `### Sub A\n\n${words(700, 'sa')}\n`,
      `### Sub B\n\n${words(700, 'sb')}\n`,
      `### Sub C\n\n${words(800, 'sc')}\n`,
    ].join('\n');
    const md = `## Big Section\n\n${h3s}`;
    const units = decompose(md, { source: 'big.pdf' });
    // Should produce 3 units (one per H3)
    expect(units.length).toBe(3);
  });

  it('falls back to paragraph splitting inside oversized H2 with no H3', () => {
    // One H2, ~3100 words, no H3 subheadings → should split at paragraph boundaries
    const paragraphs = [];
    for (let i = 0; i < 10; i++) {
      paragraphs.push(words(310, `pp${i}`));
    }
    const md = `## Giant Section\n\n${paragraphs.join('\n\n')}\n`;
    const units = decompose(md, { source: 'giant.pdf' });
    expect(units.length).toBeGreaterThanOrEqual(2);
  });

  // C1 regression — the test above uses 10 paragraphs and MASKS the
  // heading-only-stub bug; this one uses ONE giant single paragraph (no \n\n).
  it('C1: oversized H2 with ONE giant single paragraph (no \\n\\n) — no heading-only stub', () => {
    // > 2000 words, single paragraph, no internal blank lines
    const md = `## Big Section\n\n${words(2500, 'g')}`;
    const units = decompose(md, { source: 'x.pdf' });

    // (a) NO unit's content is just the heading line
    for (const u of units) {
      const stripped = u.content.replace(/^##\s+[^\n]*\n*/, '').trim();
      expect(stripped.length).toBeGreaterThan(0);
      expect(u.content.trim()).not.toBe('## Big Section');
    }
    // (b) the heading text appears in the FIRST real unit's content
    expect(units[0].content).toMatch(/## Big Section/);
    // (c) no off-by-one stub: a 2500-word single paragraph stays as 1 unit
    //     (it cannot be paragraph-split — there are no \n\n boundaries —
    //      and 2500 words is well under the 50KB hard cap)
    expect(units).toHaveLength(1);
    // (d) every unit has real body words (heading excluded)
    for (const u of units) {
      const bodyWords = u.content
        .replace(/^##\s+[^\n]*\n*/, '')
        .split(/\s+/)
        .filter(Boolean).length;
      expect(bodyWords).toBeGreaterThan(2000);
    }
  });

  // M2 — empty/whitespace-only section after heading stripping is skipped
  it('M2: drops empty-body H2 sections (no empty-section unit)', () => {
    const md = '## Empty\n\n## Real\n\nReal body words here.';
    const units = decompose(md, { source: 'x.pdf' });
    expect(units).toHaveLength(1);
    expect(units[0].title).toBe('Real');
    // The "Empty" heading produced no unit at all
    expect(units.some(u => u.title === 'Empty')).toBe(false);
    expect(units.some(u => /## Empty/.test(u.content))).toBe(false);
  });

  it('M2: keeps legitimately short but NON-empty sections', () => {
    // A 3-word body is short but real → must NOT be dropped
    const md = '## Tiny\n\nthree word body';
    const units = decompose(md, { source: 'x.pdf' });
    expect(units).toHaveLength(1);
    expect(units[0].title).toBe('Tiny');
  });

  // M1 — emptyable (punctuation-only) title → slug never bare `NN-`
  it('M1: punctuation-only title falls back to NN-section-{num} slug', () => {
    const md = '## !!!\n\nReal content words in the body here.';
    const units = decompose(md, { source: 'x.pdf' });
    expect(units).toHaveLength(1);
    // slug must NOT be a bare "01-"; falls back to section-{num}
    expect(units[0].slug).not.toMatch(/^\d{2}-$/);
    expect(units[0].slug).toBe('01-section-1');
  });

  it('produces content including the section title', () => {
    const md = makeH2Doc([
      { title: 'Marketing Mix', wordCount: 200 },
    ]);
    const units = decompose(md, { source: 'test.pdf' });
    expect(units[0].content).toMatch(/Marketing Mix/);
  });

  it('rejects when unit count > 30', () => {
    // Build 31 H2 sections
    const sections = Array.from({ length: 31 }, (_, i) => ({
      title: `Section ${i + 1}`,
      wordCount: 100,
    }));
    const md = makeH2Doc(sections);
    expect(() => decompose(md, { source: 'big.pdf' })).toThrow();
    try {
      decompose(md, { source: 'big.pdf' });
    } catch (e) {
      expect(e).toBeInstanceOf(ConversionError);
      expect(e.code).toBe('too-many-units');
      expect(e.message).toMatch(/split source into smaller chapters/i);
    }
  });

  it('splits further on units > 50KB before rejecting', () => {
    // One H2 with 3 H3 sections each ~6000 words (> 50KB per H3)
    // The ~6000-word H3 should be further split at paragraph boundaries
    const bigH3 = (tag) => {
      const paras = [];
      for (let i = 0; i < 20; i++) paras.push(words(300, `${tag}p${i}`));
      return `### Sub ${tag}\n\n${paras.join('\n\n')}\n`;
    };
    const md = `## Huge Section\n\n${bigH3('A')}${bigH3('B')}`;
    // Should not throw — should sub-split further
    const units = decompose(md, { source: 'huge.pdf' });
    for (const u of units) {
      expect(Buffer.byteLength(u.content, 'utf8')).toBeLessThan(50 * 1024);
    }
  });

  it('rejects with unsplittable-oversize when a single paragraph exceeds 50KB', () => {
    // One paragraph that is more than 50KB (a single word repeated)
    const bigPara = 'x '.repeat(30000); // ~60KB of 'x '
    const md = `## Section\n\n${bigPara}\n`;
    expect(() => decompose(md, { source: 'bad.pdf' })).toThrow();
    try {
      decompose(md, { source: 'bad.pdf' });
    } catch (e) {
      expect(e.code).toBe('unsplittable-oversize');
    }
  });

  it('returns array of {slug, title, content, sourceRef}', () => {
    const md = makeH2Doc([{ title: 'Test Section', wordCount: 200 }]);
    const units = decompose(md, { source: 'test.pdf' });
    const u = units[0];
    expect(u).toHaveProperty('slug');
    expect(u).toHaveProperty('title');
    expect(u).toHaveProperty('content');
    expect(u).toHaveProperty('sourceRef');
  });
});

// ─── renderUnitFile ───────────────────────────────────────────────────────────

describe('renderUnitFile', () => {
  it('produces H1 = "Unit NN — Title"', () => {
    const unit = {
      slug: '02-marketing-mix',
      title: 'The Marketing Mix',
      content: '### The Four Ps\n\nContent here.',
      sourceRef: 'lecture.pdf:15-28',
    };
    const rendered = renderUnitFile(unit, 2);
    expect(rendered).toMatch(/^# Unit 02 — The Marketing Mix/m);
  });

  it('includes ## Source section with file and location', () => {
    const unit = {
      slug: '01-intro',
      title: 'Introduction',
      content: 'Some content.',
      sourceRef: 'notes.pdf:1-5',
    };
    const rendered = renderUnitFile(unit, 1);
    expect(rendered).toMatch(/## Source/);
    expect(rendered).toMatch(/notes\.pdf/);
  });

  it('includes ## Content section', () => {
    const unit = {
      slug: '01-intro',
      title: 'Introduction',
      content: 'The learning material.',
      sourceRef: 'notes.pdf:1-5',
    };
    const rendered = renderUnitFile(unit, 1);
    expect(rendered).toMatch(/## Content/);
    expect(rendered).toMatch(/The learning material\./);
  });

  it('emits LF line endings only', () => {
    const unit = {
      slug: '01-intro',
      title: 'Introduction',
      content: 'Content.',
      sourceRef: 'notes.pdf:1-5',
    };
    const rendered = renderUnitFile(unit, 1);
    expect(rendered).not.toMatch(/\r/);
  });

  it('zero-pads unit number (single digit → 02)', () => {
    const unit = {
      slug: '02-demand',
      title: 'Demand',
      content: 'Content.',
      sourceRef: 'notes.pdf:6-10',
    };
    const rendered = renderUnitFile(unit, 2);
    expect(rendered).toMatch(/Unit 02/);
  });

  it('emits optional ## Key Terms section (after ## Content) when keyTerms present', () => {
    const unit = {
      slug: '02-marketing-mix',
      title: 'The Marketing Mix',
      content: '### The Four Ps\n\nProduct, price, place, promotion.',
      sourceRef: 'lecture.pdf:15-28',
      keyTerms: ['marketing mix', '4Ps', 'value proposition'],
    };
    const rendered = renderUnitFile(unit, 2);
    // Section header present
    expect(rendered).toMatch(/## Key Terms/);
    // Each term emitted as a bullet
    expect(rendered).toMatch(/- marketing mix/);
    expect(rendered).toMatch(/- 4Ps/);
    expect(rendered).toMatch(/- value proposition/);
    // §3.5 order: ## Key Terms comes AFTER ## Content
    const contentIdx = rendered.indexOf('## Content');
    const keyTermsIdx = rendered.indexOf('## Key Terms');
    expect(contentIdx).toBeGreaterThanOrEqual(0);
    expect(keyTermsIdx).toBeGreaterThan(contentIdx);
    // LF-only
    expect(rendered).not.toMatch(/\r/);
  });

  it('omits ## Key Terms header entirely when keyTerms absent', () => {
    const unit = {
      slug: '01-intro',
      title: 'Introduction',
      content: 'Some content.',
      sourceRef: 'notes.pdf:1-5',
    };
    const rendered = renderUnitFile(unit, 1);
    expect(rendered).not.toMatch(/## Key Terms/);
  });

  it('omits ## Key Terms header when keyTerms is an empty array', () => {
    const unit = {
      slug: '01-intro',
      title: 'Introduction',
      content: 'Some content.',
      sourceRef: 'notes.pdf:1-5',
      keyTerms: [],
    };
    const rendered = renderUnitFile(unit, 1);
    expect(rendered).not.toMatch(/## Key Terms/);
  });

  it('omits ## Key Terms when keyTerms contains only blank strings', () => {
    const unit = {
      slug: '01-intro',
      title: 'Introduction',
      content: 'Some content.',
      sourceRef: 'notes.pdf:1-5',
      keyTerms: ['', '   '],
    };
    const rendered = renderUnitFile(unit, 1);
    expect(rendered).not.toMatch(/## Key Terms/);
  });
});

// ─── index ↔ unit-file Key Terms consistency ─────────────────────────────────

describe('renderUnitFile ↔ generateUnitIndex Key Terms consistency', () => {
  it('terms in the unit file match the Key Terms cell in the unit-index for the same unit', () => {
    const keyTerms = ['marketing mix', '4Ps', 'value proposition'];
    const unit = {
      num: '02',
      slug: '02-marketing-mix',
      title: 'The Marketing Mix',
      content: '### The Four Ps\n\nProduct, price, place, promotion.',
      sourceRef: 'lecture.pdf:15-28',
      headings: ['The Four Ps'],
      keyTerms,
      words: 6,
      source: 'lecture.pdf:15-28',
    };

    // Unit file: extract the bullets under ## Key Terms
    const rendered = renderUnitFile(unit, 2);
    const ktSectionMatch = rendered.match(/## Key Terms\n([\s\S]*?)(?:\n## |\n*$)/);
    expect(ktSectionMatch).not.toBeNull();
    const unitFileTerms = ktSectionMatch[1]
      .split('\n')
      .map(l => l.replace(/^- /, '').trim())
      .filter(Boolean);

    // Unit index: parse back the Key Terms cell for this unit
    const idx = generateUnitIndex('ch01-intro', [unit]);
    const parsed = parseUnitIndex(idx);
    expect(parsed.errors).toHaveLength(0);
    const indexTerms = parsed.data.units[0].keyTerms;

    // Both must be derived from the SAME keyTerms array → identical
    expect(unitFileTerms).toEqual(keyTerms);
    expect(indexTerms).toEqual(keyTerms);
    expect(unitFileTerms).toEqual(indexTerms);
  });
});

// ─── generateUnitIndex ────────────────────────────────────────────────────────

describe('generateUnitIndex', () => {
  const sampleUnits = [
    {
      num: '01',
      slug: '01-what-is-a-market',
      title: 'What Is a Market',
      headings: ['Market Definition', 'Price Mechanism'],
      keyTerms: ['market', 'price mechanism'],
      words: 520,
      source: 'sample.pdf:1-5',
    },
    {
      num: '02',
      slug: '02-supply-and-demand',
      title: 'Supply and Demand',
      headings: ['Law of Demand', 'Equilibrium'],
      keyTerms: ['demand', 'supply', 'equilibrium'],
      words: 610,
      source: 'sample.pdf:6-10',
    },
  ];

  it('returns a string (delegates to unit-index.js createUnitIndex)', () => {
    const idx = generateUnitIndex('ch01-intro', sampleUnits);
    expect(typeof idx).toBe('string');
  });

  it('contains H1 with chapter slug', () => {
    const idx = generateUnitIndex('ch01-intro', sampleUnits);
    expect(idx).toMatch(/# Unit Index — ch01-intro/);
  });

  it('round-trips through parseUnitIndex', () => {
    const idx = generateUnitIndex('ch01-intro', sampleUnits);
    const parsed = parseUnitIndex(idx);
    expect(parsed.errors).toHaveLength(0);
    expect(parsed.data.chapter).toBe('ch01-intro');
    expect(parsed.data.units).toHaveLength(2);
    expect(parsed.data.units[0].slug).toBe('01-what-is-a-market');
    expect(parsed.data.units[0].words).toBe(520);
    expect(parsed.data.units[1].slug).toBe('02-supply-and-demand');
  });

  it('emits LF only', () => {
    const idx = generateUnitIndex('ch01-intro', sampleUnits);
    expect(idx).not.toMatch(/\r/);
  });
});

// ─── ConversionError discriminability ────────────────────────────────────────

describe('ConversionError failure codes', () => {
  it('all failure codes are string properties on thrown ConversionError', () => {
    const e = new ConversionError('test message', 'unsupported-type');
    expect(e).toBeInstanceOf(ConversionError);
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('unsupported-type');
    expect(e.message).toBe('test message');
  });

  it('QualityGateError is exported and extends Error', () => {
    const q = new QualityGateError('quality fail', 'quality-gate-fail');
    expect(q).toBeInstanceOf(Error);
    expect(q.code).toBe('quality-gate-fail');
  });
});

// ─── Integration: convertFile + validateExtraction + decompose ────────────────

describe('integration: convertFile → validateExtraction → decompose (PDF)', () => {
  it('full pipeline produces valid units', async () => {
    const { markdown, metadata } = await convertFile(SAMPLE_PDF);
    const vResult = validateExtraction(markdown, metadata);
    expect(vResult.ok).toBe(true);
    const units = decompose(markdown, { source: 'sample.pdf' });
    expect(units.length).toBeGreaterThan(0);
    expect(units.length).toBeLessThanOrEqual(30);
    for (const u of units) {
      expect(u.slug).toMatch(/^\d{2}-/);
      expect(Buffer.byteLength(u.content, 'utf8')).toBeLessThan(50 * 1024);
    }
  });
});

describe('integration: convertFile → validateExtraction → decompose (PPTX)', () => {
  it('full pipeline produces valid units', async () => {
    const { markdown, metadata } = await convertFile(SAMPLE_PPTX);
    const vResult = validateExtraction(markdown, metadata);
    expect(vResult.ok).toBe(true);
    const units = decompose(markdown, { source: 'sample.pptx' });
    expect(units.length).toBeGreaterThan(0);
    for (const u of units) {
      expect(u.sourceRef).toMatch(/sample\.pptx/);
    }
  });
});

// ─── Synthetic fixture builders ───────────────────────────────────────────────

/**
 * Build a minimal raw PDF bytes that appears "encrypted" (has /Encrypt in trailer).
 * This is a real but unencrypted-by-any-standard PDF — just with the /Encrypt dict key present.
 * pdf-parse's info.IsEncrypted or the raw bytes check should catch it.
 * We set the Encrypt flag in the PDF's info dictionary.
 */
function buildMinimalEncryptedPdf() {
  // Minimal valid PDF with /Encrypt in the header/trailer
  // pdf-parse sets result.info.IsEncrypted = true when the PDF has /Encrypt
  const body = [
    '%PDF-1.4',
    '1 0 obj',
    '<< /Type /Catalog /Pages 2 0 R >>',
    'endobj',
    '2 0 obj',
    '<< /Type /Pages /Kids [] /Count 0 >>',
    'endobj',
    '3 0 obj',
    '<< /Filter /Standard /R 2 /O (xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx) /U (xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx) /P -4 >>',
    'endobj',
    'xref',
    '0 4',
    '0000000000 65535 f ',
    '0000000009 00000 n ',
    '0000000062 00000 n ',
    '0000000120 00000 n ',
    'trailer',
    '<< /Size 4 /Root 1 0 R /Encrypt 3 0 R >>',
    'startxref',
    '248',
    '%%EOF',
  ].join('\n');
  return Buffer.from(body, 'utf8');
}

/**
 * Build a minimal 1-page PDF with NO text content (just graphics/image placeholder).
 * pdf-parse will extract empty string from this.
 */
function buildMinimalImageOnlyPdf() {
  // A minimal PDF with one page but zero text streams
  // pdf-parse returns empty string when there are no text operators
  const body = [
    '%PDF-1.4',
    '1 0 obj',
    '<< /Type /Catalog /Pages 2 0 R >>',
    'endobj',
    '2 0 obj',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    'endobj',
    '3 0 obj',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    'endobj',
    'xref',
    '0 4',
    '0000000000 65535 f ',
    '0000000009 00000 n ',
    '0000000062 00000 n ',
    '0000000120 00000 n ',
    'trailer',
    '<< /Size 4 /Root 1 0 R >>',
    'startxref',
    '200',
    '%%EOF',
  ].join('\n');
  return Buffer.from(body, 'utf8');
}

/**
 * Build a real multi-page PDF using pdfkit.
 * Returns the path (in FIXTURES temp area) or null if pdfkit is unavailable.
 */
async function buildBigPdf(pageCount) {
  try {
    const { default: PDFDocument } = await import('pdfkit');
    const { createWriteStream } = await import('node:fs');
    const outPath = path.join(FIXTURES, `_big_${pageCount}_pages.pdf`);
    const doc = new PDFDocument({ margin: 60 });
    const stream = createWriteStream(outPath);
    doc.pipe(stream);
    doc.text('Title Page');
    for (let i = 1; i < pageCount; i++) {
      doc.addPage().text(`Page ${i + 1}`);
    }
    doc.end();
    await new Promise((res, rej) => { stream.on('finish', res); stream.on('error', rej); });
    return outPath;
  } catch {
    return null;
  }
}
