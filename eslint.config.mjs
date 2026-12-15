/** ESLint config: the base config in harness/, leaving the bundled ridge levels script unlinted. */

import base from './harness/eslint.base.mjs'

export default [...base, { ignores: ['visual/ridge/components/levels.js'] }]
