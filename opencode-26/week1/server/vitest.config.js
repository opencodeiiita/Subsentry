import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    // The tests import src/app.js only, never src/server.js, so no MongoDB
    // connection or .env file is needed.
    env: {
      NODE_ENV: 'test',
    },
  },
});
