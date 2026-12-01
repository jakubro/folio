/** fast-check runs per FAST_CHECK_PROFILE: `check` seeded, `local` wider, `mutate` for Stryker. */

import fc from 'fast-check'

const PROFILES = {
  check: { numRuns: 100, seed: 42 },
  local: { numRuns: 2000 },
  mutate: { numRuns: 50, seed: 42 },
}

const name = process.env.FAST_CHECK_PROFILE ?? 'check'

if (!(name in PROFILES)) {
  throw new Error(`FAST_CHECK_PROFILE ${name} is none of ${Object.keys(PROFILES).join(', ')}`)
}

fc.configureGlobal(PROFILES[name as keyof typeof PROFILES])
