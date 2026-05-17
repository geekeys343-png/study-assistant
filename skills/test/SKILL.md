---
name: study-test
description: >
  Test spoke skill. Generates and administers chapter-level tests, scores answers,
  and writes test results to the Brain directory.
---

# Test Spoke

> **Implementation status:** Placeholder — full test logic implemented in Task 7.

This spoke handles the `/study test <chapter>` workflow:
1. Read all units for the chapter from the Brain directory.
2. Generate a set of test questions spanning all units.
3. Administer the test interactively, collecting answers.
4. Score answers and write test-results.md.
5. Update progress.md with the test outcome.
