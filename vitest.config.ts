import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['engine/tests/**/*.test.ts'],
    // The engine is pure logic: no globals, no setup files, no mocking of time.
    // Every test injects its own Clock or explicit `now`.
    globals: false,
    clearMocks: true,
  },
});
