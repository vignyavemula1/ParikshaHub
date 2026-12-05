import { defineConfig } from 'vitest/config';
// unit/ and property/*.pure.test.ts need nothing running.
// scenarios/ and property/*.live.test.ts run against the live platform (docker compose up).
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 1_800_000,
    hookTimeout: 600_000,
    fileParallelism: false,
    sequence: { concurrent: false },
    reporters: ['verbose'],
  },
});
