/** A frozen page's script: its tables sort, filter, narrow and fold, from the views it was frozen with. */

import { must } from '../checks.ts'
import { TableViews } from './tableviews.ts'
import { fitWhole } from './words.ts'

const main = must(document.querySelector('main'), 'the frozen page body')
const article = must(main.querySelector('article'), 'the frozen page text')
const views = JSON.parse(document.getElementById('folio-views')?.textContent ?? '{}')

new TableViews(main).restore(article, '', views)
fitWhole(article)
