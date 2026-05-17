---
name: study-ingest
description: >
  Ingest spoke skill. Converts PDF/PPTX study materials into structured Markdown
  units, updates the registry, and seeds progress tracking files in the Brain directory.
---

# Ingest Spoke

> **Implementation status:** Placeholder — full ingest logic implemented in Task 5.

This spoke handles the `/study ingest <file>` workflow:
1. Invoke file-converter to extract text from PDF or PPTX.
2. Apply quality gate (>= 200 words).
3. Decompose text into H2-bounded units.
4. Write units to Brain/<chapter-slug>/units/.
5. Update registry.md and initialise progress.md.
