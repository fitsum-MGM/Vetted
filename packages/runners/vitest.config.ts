import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Docker test files assert zero leftover grader.sandbox=1 containers in afterEach.
    fileParallelism: false,
  },
});
