import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['test/db/**/*.test.ts'], fileParallelism: false, testTimeout: 30000, env: { TEST_DATABASE_URL: process.env['TEST_DATABASE_URL'] ?? 'postgres://pm:pm@localhost:5433/pm_test' } } });
