import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Run tests from the tests/ directory
    include: ['tests/**/*.test.js'],
    // Disable watch mode (non-interactive CI-style run via `vitest run`)
    watch: false,
  },
});
