import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Run tests from the tests/ directory
    include: ['tests/**/*.test.js'],

    // Serialize the test pool into a single worker process.
    //
    // Several suites drive the REAL conversion pipeline (lib/file-converter.js
    // → `pdf-parse` / `officeparser`) against the real PDF/PPTX fixtures:
    // file-converter (68), ingest (26), and — since Task 6 — hub (which drives
    // lib/ingest.js to get realistic Brain data). Those native parsers are
    // not robust to many *concurrent* invocations across vitest's default
    // multi-process pool: under that contention `officeparser` intermittently
    // returns a different failure code for the AC-28 image-only-PPTX fixture
    // (tests/ingest.test.js), making the FULL suite flaky (~1 run in 5) even
    // though every suite is 100% deterministic in isolation and single-fork.
    //
    // This is a test-infrastructure concern (native-lib concurrency), not a
    // product defect: lib/* logic is unchanged and correct. A single fork
    // makes `npm test` fully deterministic at a small wall-clock cost.
    pool: 'forks',
    env: {
      // Keep baseline ingest/converter fixtures on the JS fallback path even
      // when a developer already has the Python MarkItDown CLI installed.
      // Dedicated injected-runner tests cover the MarkItDown-first behavior.
      STUDY_ASSISTANT_DISABLE_MARKITDOWN: '1',
    },
    poolOptions: {
      forks: { singleFork: true },
    },
  },
});
