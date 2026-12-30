import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Postgres tests share one database (TEST_DATABASE_URL) and recreate its tables: run test files one at a time.
    fileParallelism: !process.env.TEST_DATABASE_URL,
  },
});
