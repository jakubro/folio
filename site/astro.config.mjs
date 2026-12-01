/** The Folio docs site: its sidebar and include-unescaping plugin over the scaffold. */

import { defineSite } from './harness/define-site.mjs'
import { unescapeIncludes } from './src/plugins/unescape-includes.mjs'

const GUIDE = ['reading', 'writing', 'data', 'keeping-up', 'trust', 'agents-editors-and-ci']
const REFERENCE = [
  'command-line',
  'addresses',
  'model-api',
  'editors',
  'keyboard-and-mouse',
  'files',
  'data-files',
  'embedded-data',
  'components',
  'queries',
  'reading',
  'history',
  'digests',
  'conventions',
  'saved-views',
  'markdown',
  'security-and-limits',
]

/**
 * The reading path: get running, see what Folio adds, look something up. The contributor documents
 * sit last under an internal label, so they are not read as a promise.
 */
const SIDEBAR = [
  { label: 'Start here', slug: 'index' },
  { label: 'Guide', items: GUIDE.map(page => ({ slug: `guide/${page}` })) },
  { label: 'Reference', items: REFERENCE.map(page => ({ slug: `reference/${page}` })) },
  {
    label: 'Internal',
    collapsed: true,
    items: [
      { label: 'Architecture', slug: 'architecture' },
      { label: 'Contributor guidelines', slug: 'guidelines' },
    ],
  },
]

export default defineSite({
  title: 'Folio',
  base: '/folio',
  repository: 'https://github.com/jakubro/folio',
  sidebar: SIDEBAR,
  remarkPlugins: [unescapeIncludes],
})
