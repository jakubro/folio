/** Playwright projects: the e2e journeys, the page screenshots, and the pictures the documentation embeds. */

import { defineConfig } from '@playwright/test'
import { toHaveScreenshot } from './harness/goldens.mts'

const PORT = 8650

export default defineConfig({
  testDir: 'visual',
  outputDir: '/tmp/folio--snapshots',
  workers: '20%',
  fullyParallel: true,
  reporter: [['list']],
  forbidOnly: true,
  use: {
    baseURL: `http://localhost:${PORT}`,
    viewport: { width: 1400, height: 800 },
    deviceScaleFactor: 1,
    colorScheme: 'light',
    locale: 'en-US',
    timezoneId: 'UTC',
  },
  expect: { toHaveScreenshot },
  projects: [
    {
      name: 'visual',
      testMatch: 'pages.spec.ts',
      snapshotPathTemplate: 'visual/snapshots/{arg}{ext}',
    },
    {
      name: 'journeys',
      testDir: 'e2e',
      outputDir: '/tmp/folio--journeys',
      fullyParallel: false,
      timeout: 60_000,
      use: {
        viewport: { width: 1400, height: 800 },
        actionTimeout: 30_000,
        navigationTimeout: 30_000,
      },
    },
    // The pictures the documentation embeds are recorded straight into docs/, so none goes stale unseen.
    { name: 'docs', testMatch: 'pictures.spec.ts', snapshotPathTemplate: 'docs/{arg}{ext}' },
  ],
  webServer: {
    // A fresh state each run: what an earlier run read would otherwise show as marks on its pages.
    command: `rm -rf /tmp/folio--snapshots-state && node dist/cli.js visual/station --port ${PORT}`,
    env: { XDG_STATE_HOME: '/tmp/folio--snapshots-state' },
    url: `http://localhost:${PORT}/`,
    reuseExistingServer: false,
  },
})
