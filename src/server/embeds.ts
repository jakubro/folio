/** What a document reads from the folder's data: its embeds, charts, components and queries. */

import type { Code, Nodes, Root } from 'mdast'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { parse as parseYaml } from 'yaml'
import { entryKey, readComponent } from '../client/component.ts'
import { cycleIn } from '../client/cycles.ts'
import { MARKED, unmarked } from '../client/unresolved.ts'
import { gfm } from './gfm.ts'
import type { Expansion } from './includes.ts'

export interface Claim {
  reference: string
  figure: string
}

export interface QueryFence {
  name?: string
  /** The line its fence opens on: an unnamed query's address, `#@<line>`. */
  line: number
  sql: string
}

const MARKDOWN = unified().use(remarkParse).use(gfm)
const WHITE = /\s/
const QUERY = /^query(?:\s+(\S+))?\s*$/
const COMPONENT = /(?:`{3,}|~{3,})[ \t]*component\b/
const CLAIM_CLOSE = /^<\/data\s*>$/i
const CODES = new Map<string, Code[]>()
const CODES_KEPT = 32

export function queriesIn(text: string): QueryFence[] {
  return codesOf(text).flatMap(code => {
    const match = code.lang === 'sql' ? QUERY.exec(code.meta ?? '') : null

    return match
      ? [
          {
            ...(match[1] && { name: match[1] }),
            line: code.position?.start.line ?? 0,
            sql: code.value,
          },
        ]
      : []
  })
}

export interface Fence {
  lang: string
  meta: string
  /** The line of the document's own file the fence opens on. */
  line: number
  /** What the fence shows, includes expanded and any that resolved to nothing as written. */
  text: string
  unresolved: boolean
}

/** The fences a document shows of its own text, as its page shows them once includes are expanded. */
export function fencesOf({ text, instances, owners }: Expansion): Fence[] {
  const own = instances[0]

  return codesOf(text).flatMap(code => {
    const at = code.position?.start.line ?? 0
    const index = own && owners[at] === 0 ? own.starts.indexOf(at) : -1

    return index < 0
      ? []
      : [
          {
            lang: code.lang ?? '',
            meta: code.meta ?? '',
            line: own.first + index,
            text: unmarked(code.value),
            unresolved: code.value.includes(MARKED),
          },
        ]
  })
}

/**
 * A text's code blocks, kept for the texts read last: a document rechecked for what it reads, its own
 * text unchanged, is not parsed again.
 */
function codesOf(text: string): Code[] {
  const held = CODES.get(text)

  if (held) {
    CODES.delete(text)
    CODES.set(text, held)
    return held
  }

  const codes = codeIn(MARKDOWN.parse(text))
  CODES.set(text, codes)

  for (const oldest of [...CODES.keys()].slice(0, -CODES_KEPT)) {
    CODES.delete(oldest)
  }

  return codes
}

/** A document's queries as its page shows and runs them, includes expanded and escapes undone. */
export function queriesOf(expansion: Expansion): QueryFence[] {
  return queryFences(fencesOf(expansion))
}

export function queryFences(fences: Fence[]): QueryFence[] {
  return fences.flatMap(({ lang, meta, line, text }) => {
    const match = lang === 'sql' ? QUERY.exec(meta) : null
    return match ? [{ ...(match[1] && { name: match[1] }), line, sql: text }] : []
  })
}

export function claimsIn(text: string): Claim[] {
  return claimsOf(MARKDOWN.parse(text))
}

export function referencesIn(text: string, keyed = false): string[] {
  const tree = MARKDOWN.parse(text)
  const found: string[] = claimsOf(tree).map(({ reference }) => reference)

  const visit = (node: Nodes) => {
    if (
      node.type === 'paragraph' &&
      node.children.length === 1 &&
      node.children[0].type === 'text'
    ) {
      const table = tableIn(node.children[0].value)

      if (table !== undefined) {
        found.push(table)
        return
      }
    }

    if (node.type === 'text') {
      for (const match of valuesIn(node.value)) {
        found.push(match[1])
      }
    }

    if ('children' in node) {
      node.children.forEach(visit)
    }
  }

  visit(tree)

  for (const code of codeIn(tree)) {
    if (code.lang === 'vega-lite') {
      found.push(...chartUrls(code.value))
    }

    if (code.lang === 'component') {
      found.push(...componentData(code.value, keyed))
    }
  }

  return found
}

/** The opening and closing tags of an inline element parse as separate HTML nodes around its text. */
function claimsOf(tree: Root): Claim[] {
  const found: Claim[] = []

  const visit = (node: Nodes) => {
    if (!('children' in node)) {
      return
    }

    let open: { reference: string; figure: string } | undefined

    for (const child of node.children as Nodes[]) {
      const opening = child.type === 'html' ? claimOpening(child.value.trim()) : undefined

      if (opening !== undefined) {
        open = { reference: opening.trim(), figure: '' }
      } else if (open && child.type === 'html' && CLAIM_CLOSE.test(child.value.trim())) {
        found.push({ reference: open.reference, figure: open.figure.trim() })
        open = undefined
      } else if (open) {
        open.figure += plain(child)
      } else {
        visit(child)
      }
    }
  }

  visit(tree)
  return found.filter(({ reference, figure }) => reference && figure)
}

function plain(node: Nodes): string {
  return 'value' in node && node.type !== 'html'
    ? node.value
    : 'children' in node
      ? (node.children as Nodes[]).map(plain).join('')
      : ''
}

function codeIn(tree: Root): Code[] {
  const found: Code[] = []

  const visit = (node: Nodes) => {
    if (node.type === 'code') {
      found.push(node)
    } else if ('children' in node) {
      node.children.forEach(visit)
    }
  }

  visit(tree)
  return found
}

export function componentData(source: string, keyed = false): string[] {
  try {
    const { data, options } = readComponent(source)
    return Object.values(data).map(reference => (keyed ? entryKey(reference, options) : reference))
  } catch {
    return []
  }
}

/** A block's references with component entries keyed by their fence's options, which stored references omit. */
export function entriesOf({ text, references }: { text: string; references?: string[] }): string[] {
  return references && COMPONENT.test(text) ? referencesIn(text, true) : (references ?? [])
}

function chartUrls(source: string): string[] {
  let spec: unknown

  try {
    spec = JSON.parse(source)
  } catch {
    try {
      spec = parseYaml(source)
    } catch {
      return []
    }
  }

  if (cycleIn(spec) !== undefined) {
    return []
  }

  const found: string[] = []

  const visit = (node: unknown) => {
    if (node === null || typeof node !== 'object') {
      return
    }

    const url = (node as { data?: { url?: unknown } }).data?.url

    if (typeof url === 'string') {
      found.push(url)
    }

    Object.values(node).forEach(visit)
  }

  visit(spec)
  return found
}

export function withValuesAs(text: string, shown: string): string {
  let out = ''
  let at = 0

  for (const match of valuesIn(text)) {
    out += text.slice(at, match.index) + shown
    at = (match.index ?? 0) + match[0].length
  }

  return out + text.slice(at)
}

/**
 * Each `{value: reference}` or `{value: reference | format}` of a text as
 * `/\{value:\s*([^}\n]+?)(?:\s+\|\s+[^}\n]*?)?\s*\}/g` finds them, read from tables built once per `}` for
 * every start before it, where the expression's lazy group backtracks over long runs of white space.
 */
function valuesIn(text: string): RegExpMatchArray[] {
  const found: RegExpMatchArray[] = []
  let region: Region | undefined

  for (let start = text.indexOf('{value:'); start >= 0; ) {
    const close = text.indexOf('}', start + 7)

    if (close < 0) {
      break
    }

    if (region?.close !== close) {
      region = regionOf(text, close)
    }

    const reference = referenceAt(text, region, start + 7)

    if (reference !== undefined) {
      found.push(
        Object.assign([text.slice(start, close + 1), reference], {
          index: start,
          input: text,
        }) as unknown as RegExpMatchArray,
      )
    }

    start = text.indexOf('{value:', reference === undefined ? start + 1 : close + 1)
  }

  return found
}

interface Region {
  close: number
  /** The first place at or after each where the reference may end: only white space, or ` | format`, follows. */
  ending: Int32Array
  breaks: Int32Array
  solid: Int32Array
}

/** A paragraph that is only `{table: reference}`, as `/^\s*\{table:\s*([^}\n]+?)\s*\}\s*$/` reads it. */
function tableIn(text: string): string | undefined {
  const opening = /^\s*\{table:/.exec(text)
  const close = opening ? text.indexOf('}', opening[0].length) : -1

  if (!opening || close < 0 || text.slice(close + 1).trim() !== '') {
    return undefined
  }

  const inner = text.slice(opening[0].length, close)
  const body = inner.trim()

  if (body !== '') {
    return body.includes('\n') ? undefined : body
  }

  for (let at = inner.length - 1; at >= 0; at--) {
    if (inner[at] !== '\n') {
      return inner[at]
    }
  }

  return undefined
}

function regionOf(text: string, close: number): Region {
  let first = close

  while (first > 0 && text[first - 1] !== '}') {
    first--
  }

  const size = close + 1
  const breaks = new Int32Array(size).fill(close)
  const solid = new Int32Array(size).fill(close)
  const ending = new Int32Array(size).fill(close)
  let last = first

  for (let at = close - 1; at >= first; at--) {
    breaks[at] = text[at] === '\n' ? at : breaks[at + 1]
    solid[at] = WHITE.test(text[at]) ? solid[at + 1] : at

    if (last === first && !WHITE.test(text[at])) {
      last = at + 1
    }
  }

  for (let at = close - 1; at >= first; at--) {
    const bar = solid[at]
    const after = bar + 1 < close && WHITE.test(text[bar + 1]) ? solid[bar + 1] : -1
    const formatted =
      WHITE.test(text[at]) &&
      text[bar] === '|' &&
      after >= 0 &&
      (after >= last || breaks[after] >= last)
    ending[at] = solid[at] === close || formatted ? at : ending[at + 1]
  }

  return { close, ending, breaks, solid }
}

function referenceAt(
  text: string,
  { close, ending, breaks, solid }: Region,
  from: number,
): string | undefined {
  for (let start = solid[from]; start >= from; start--) {
    const end = start < close ? ending[start + 1] : close + 1

    if (end <= breaks[start] && end <= close) {
      return text.slice(start, end)
    }
  }

  return undefined
}

/**
 * The value a figure's opening tag names, as `/^<data\b[^>]*?\svalue\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>$/i`
 * reads it: the first `value=` before the tag's first `>` whose value leaves no `>` but the closing one,
 * found from tables of the next `>` and quote and of each bare value's end, so a long tag is read a
 * bounded number of times.
 */
function claimOpening(text: string): string | undefined {
  const length = text.length

  if (!/^<data(?![A-Za-z0-9_])/i.test(text) || text[length - 1] !== '>') {
    return undefined
  }

  const next = (pattern: RegExp) => {
    const found = new Int32Array(length + 2).fill(-1)

    for (let at = length - 1; at >= 0; at--) {
      found[at] = pattern.test(text[at]) ? at : found[at + 1]
    }

    return found
  }

  const [closes, doubles, singles, bare] = [next(/>/), next(/"/), next(/'/), next(/[\s"'=<>`]/)]
  const tag = closes[5]

  for (let at = 5; at < tag; at++) {
    if (!WHITE.test(text[at]) || text.slice(at + 1, at + 6).toLowerCase() !== 'value') {
      continue
    }

    let sign = at + 6

    while (sign < length && WHITE.test(text[sign])) {
      sign++
    }

    if (text[sign] !== '=') {
      continue
    }

    let value = sign + 1

    while (value < length && WHITE.test(text[value])) {
      value++
    }

    const quote = text[value] === '"' ? doubles : text[value] === "'" ? singles : undefined
    const end = quote ? quote[value + 1] + 1 : bare[value] < 0 ? length : bare[value]

    if ((quote ? quote[value + 1] >= 0 : end > value) && closes[end] === length - 1) {
      return quote ? text.slice(value + 1, end - 1) : text.slice(value, end)
    }
  }

  return undefined
}
