/** Vitest settings for the unit suite in test/, on the coverage floor. */

import { defineConfig, mergeConfig } from 'vitest/config'
import { harness } from './harness/vitest.base.ts'
import { floor } from './harness/vitest.floor.ts'

// Vitest resolves the "development" export condition unless this is production.
// micromark's development build asserts on tokenizer states the shipped bundle never checks.
process.env.NODE_ENV = 'production'

export default mergeConfig(
  harness('folio', floor),
  defineConfig({
    test: {
      include: ['test/*.test.ts'],
      testTimeout: 120_000,
      hookTimeout: 120_000,
    },
  }),
)
