/** Tables as documents: rows, columns and cells read from markdown. */

import assert from 'node:assert/strict'
import rehypeStringify from 'rehype-stringify'
import remarkGfm from 'remark-gfm'
import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import remarkRehype from 'remark-rehype'
import { unified } from 'unified'
import { test } from 'vitest'
import { table, tables } from '../src/client/tables.ts'

const PROCESSOR = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkMath)
  .use(tables)
  .use(remarkRehype, { handlers: { table } })
  .use(rehypeStringify)

function html(markdown: string): string {
  return String(PROCESSOR.processSync(markdown)).replaceAll('>\n<', '><')
}

function shown(written: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(written).map(([name, markdown]) => [name, html(markdown)]),
  )
}

const AB_12 =
  '<table><tbody><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></tbody></table>'
const A_B_HEADED =
  '<table><thead><tr><th>a</th><th>b</th></tr></thead>' +
  '<tbody><tr><td>1</td><td>2</td></tr></tbody></table>'
const A_HEADED_WIDENED =
  '<table><thead><tr><th>a</th><th></th></tr></thead>' +
  '<tbody><tr><td>1</td><td>2</td></tr></tbody></table>'

test('a well-formed table renders as GFM renders it', () => {
  assert.equal(
    html('|a|b|\n|:-|-:|\n|1|2|'),
    '<table><thead><tr><th align="left">a</th><th align="right">b</th></tr></thead>' +
      '<tbody><tr><td align="left">1</td><td align="right">2</td></tr></tbody></table>',
  )
})

test('pipe lines form a table with no delimiter line, and with an edge pipe missing or after an escaped backslash', () => {
  assert.deepEqual(
    shown({
      noDelimiterLine: '|a|b|\n|1|2|',
      noTrailingPipe: '|a|b\n|1|2',
      noLeadingPipe: 'a|b|\n1|2|',
      noTrailingPipeUnderADelimiterLine: '|a|b\n|-|-\n|1|2',
      pipeAfterAnEscapedBackslash: 'x\\\\|\ny\\\\|',
    }),
    {
      noDelimiterLine: AB_12,
      noTrailingPipe: AB_12,
      noLeadingPipe: AB_12,
      noTrailingPipeUnderADelimiterLine: A_B_HEADED,
      pipeAfterAnEscapedBackslash:
        '<table><tbody><tr><td>x\\</td></tr><tr><td>y\\</td></tr></tbody></table>',
    },
  )
})

test("a table takes its widest row's width, missing cells blank, and a divider line of another width still separates the header", () => {
  assert.deepEqual(
    shown({
      rowWiderThanTheHeader: '|foo|\n|---|\n|baz|bar|',
      unevenRows: '|h|\n|-|\n|a|\n|b|c|d|\n|e|f|',
      noHeader: '|a|\n|1|2|',
      dividerWiderThanTheHeader: '|a|\n|---|---|\n|1|2|',
      dividerEndingInSpaces: '|a|\n|---|---|  \n|1|2|',
      dividerNarrowerThanTheHeader: '|a|b|\n|---|\n|1|2|',
      dividerAligning: '|a|\n|:-:|--:|\n|1|2|',
    }),
    {
      rowWiderThanTheHeader:
        '<table><thead><tr><th>foo</th><th></th></tr></thead>' +
        '<tbody><tr><td>baz</td><td>bar</td></tr></tbody></table>',
      unevenRows:
        '<table><thead><tr><th>h</th><th></th><th></th></tr></thead><tbody>' +
        '<tr><td>a</td><td></td><td></td></tr>' +
        '<tr><td>b</td><td>c</td><td>d</td></tr>' +
        '<tr><td>e</td><td>f</td><td></td></tr></tbody></table>',
      noHeader:
        '<table><tbody><tr><td>a</td><td></td></tr><tr><td>1</td><td>2</td></tr></tbody></table>',
      dividerWiderThanTheHeader: A_HEADED_WIDENED,
      dividerEndingInSpaces: A_HEADED_WIDENED,
      dividerNarrowerThanTheHeader: A_B_HEADED,
      dividerAligning:
        '<table><thead><tr><th align="center">a</th><th align="right"></th></tr></thead>' +
        '<tbody><tr><td align="center">1</td><td align="right">2</td></tr></tbody></table>',
    },
  )
})

test('pipes in prose, on a lone line, in code, math, a link or emphasis, and in a paragraph that would read as another block stay as written', () => {
  assert.deepEqual(
    shown({
      proseWithAPipe: 'pick x | y',
      proseLinesWithAPipe: 'pick x | y\nor a | b',
      lonePipeLine: 'before\n\n|a|b|\n\nafter',
      codeSpansOnEachLine: '`|a|` x\n`|b|` y',
      escapedPipes: 'x \\|\ny \\|',
      fencedCode: '```\n|a|b|\n|1|2|\n```',
      wouldReadAsAList: '|a|\n|b|\n2. x',
      codeAcrossLines: 'x `a\n|b|\n|c|` y',
      mathAcrossLines: '$a\n|b|\n|c|\nd$',
      linkAcrossLines: '[x\n|b|\n|c|](/u)',
      emphasisAcrossLines: '*a\n|b|\n|c|*',
    }),
    {
      proseWithAPipe: '<p>pick x | y</p>',
      proseLinesWithAPipe: '<p>pick x | y\nor a | b</p>',
      lonePipeLine: '<p>before</p><p>|a|b|</p><p>after</p>',
      codeSpansOnEachLine: '<p><code>|a|</code> x\n<code>|b|</code> y</p>',
      escapedPipes: '<p>x |\ny |</p>',
      fencedCode: '<pre><code>|a|b|\n|1|2|\n</code></pre>',
      wouldReadAsAList: '<p>|a|\n|b|\n2. x</p>',
      codeAcrossLines: '<p>x <code>a |b| |c|</code> y</p>',
      mathAcrossLines: '<p><code class="language-math math-inline">a\n|b|\n|c|\nd</code></p>',
      linkAcrossLines: '<p><a href="/u">x\n|b|\n|c|</a></p>',
      emphasisAcrossLines: '<p><em>a\n|b|\n|c|</em></p>',
    },
  )
})

test('pipe lines form a table under prose, its hard break kept, in a quote and in a list item', () => {
  assert.deepEqual(
    shown({
      betweenProse: 'Intro\n|a|b|\n|1|2|\nafter',
      underAHardBreak: 'foo  \nbar\n|a|b|\n|1|2|',
      inAQuote: '> |a|b|\n> |1|2|',
      inAListItem: '- |a|b|\n  |1|2|',
    }),
    {
      betweenProse: `<p>Intro</p>${AB_12}<p>after</p>`,
      underAHardBreak: `<p>foo<br>\nbar</p>${AB_12}`,
      inAQuote: `<blockquote>${AB_12}</blockquote>`,
      inAListItem: `<ul><li>${AB_12}</li></ul>`,
    },
  )
})

test("references in a headerless table resolve against the page's definitions", () => {
  assert.equal(
    html('|[x][r]|b|\n|1|2|\n\n[r]: /u'),
    '<table><tbody><tr><td><a href="/u">x</a></td><td>b</td></tr>' +
      '<tr><td>1</td><td>2</td></tr></tbody></table>',
  )
})
