import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Run tests from the tests/ directory
    include: ['tests/**/*.test.js'],
  },
});
