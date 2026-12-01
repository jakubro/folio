/** Vitest settings: v8 coverage reported under /tmp, the fast-check profile, and the floor a config passes. */

import { defineConfig } from 'vitest/config'

type Floor = { statements: number; branches: number; functions: number; lines: number }

export function harness(name: string, floor?: Floor) {
  return defineConfig({
    test: {
      setupFiles: ['./harness/fast-check.setup.ts'],
      coverage: {
        provider: 'v8',
        reportsDirectory: `/tmp/${name}--coverage`,
        reporter: ['text', 'text-summary'],
        thresholds: floor,
      },
    },
  })
}
