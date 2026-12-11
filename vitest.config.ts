import { defineConfig } from 'vitest/config';

// Every test builds a fresh in-memory Postgres and runs all migrations (77 files), which on a busy CI runner
// can pass vitest's 5 second default. A slow start is not a failing test, so the limits are wider.
export default defineConfig({
  test: {
    testTimeout: 30_000,
    hookTimeout: 60_000,
  },
});
