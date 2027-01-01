import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    // Tests never reach the internet (the live price list included): only local addresses.
    setupFiles: ['test/setup.ts'],
    // Postgres tests share one database (TEST_DATABASE_URL) and recreate its tables: run test files one at a time.
    fileParallelism: !process.env.TEST_DATABASE_URL,
  },
});
