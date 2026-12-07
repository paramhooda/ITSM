import { defineConfig } from 'vitest/config';
import path from 'node:path';

/**
 * The web test harness: pure modules only (the next-action table, the attention rules, the words helpers), run in
 * node with the `@` alias the app uses. No DOM: a component is pinned through the function it renders, not a render.
 */
export default defineConfig({
  resolve: { alias: { '@': path.resolve(import.meta.dirname, 'src') } },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    testTimeout: 15000,
  },
});
