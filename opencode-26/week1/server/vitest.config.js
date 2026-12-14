import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    // Tests must never need a live MongoDB or Google account.
    env: { NODE_ENV: 'test' },
    restoreMocks: true,
  },
});
