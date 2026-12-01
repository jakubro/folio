/**
 * Views saved into the markdown: the region between `<!-- folio view: REF -->` and `<!-- /folio view -->`
 * in a document a declaration's `save` places holds REF's result as plain markdown, rewritten as it moves.
 */

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Block } from './blocks.ts'
import { conventionsOf, DECLARATION, type Digest } from './conventions.ts'
import type { Cell, Data, Embedded } from './data.ts'
import { digest } from './digest.ts'
import { documentsOf, type Standing } from './documents.ts'
import { confine, type Glob, isInside, readRegular, statOf, templateOf } from './files.ts'
import type { Model } from './model.ts'
import { alive, startOf } from './processes.ts'
import { storeFailed, storeWrote } from './store.ts'
import { fileVersion } from './versions.ts'
import { writers } from './writers.ts'

export interface ViewProblem {
  line: number
  what: string
}

interface Region {
  reference: string
  /** Lines of the markers, from 0. */
  start: number
  end: number
  body: string[]
  next?: string[]
}

interface DigestAsked {
  period: 'day' | 'week'
  from: number
  /** The end of a period already over; a current period runs to now. */
  to?: number
  /** Every declared digest path as a pattern, so no digest lists another. */
  digests: Glob
}

interface Swap {
  target: string
  readHash: string
  writtenHash: string
}

type Journal = Record<string, { pid: number; start: string; swap?: Swap }>

interface Inputs {
  itself: boolean
  files: Record<string, string>
  tables: Standing
}

interface Reach {
  paths: Read[]
  walked: Record<string, string | undefined>
  included: string[]
  tables: { names: string[]; version: string }[]
}

interface Read {
  named: string
  real: string | undefined
  version: string | undefined
  links: string[]
}

interface Lines {
  lines: string[]
  /** The line ending after each line but the last. */
  endings: string[]
}

interface Kept {
  writtenText?: string
  writtenBodies: Record<string, string>
  replaced: ViewProblem[]
}

const END = /^<!--\s*\/folio view\s*-->\s*$/
/** A line opening a code fence, or an HTML block that runs on past its own line, as a marker does. */
const OPENS =
  /^ {0,3}(?:`{3,}|~{3,}|<(?:script|pre|style|textarea)(?:[\s>]|$)|<!--|<\?|<![A-Za-z]|<!\[CDATA\[)/i
const MARK = '<!-- folio view:'
/** Copies an earlier Folio left carry their document's name before the id, and are swept as well. */
const TEMPORARY = /^\.(?:.+\.)?[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\.folio$/
const SETTLE_MS = 100
/** Longer than the pauses of a program writing a file in pieces, so its write is never cut short. */
const QUIET_MS = 1000
const SWAPPED_MS = 10_000
const OWN_MS = 5000
const ECHOES = 3
const REPLACED_MS = 10_000
const DIGEST_MS = 60_000
const DAY_MS = 86_400_000
const SAVED = new WeakMap<Model, Saved>()
const JOURNALS = new Map<string, Promise<void>>()

export function savedOf(model: Model, data: Data): Saved {
  let saved = SAVED.get(model)

  if (!saved) {
    saved = new Saved(model, data)
    SAVED.set(model, saved)
  }

  return saved
}

/**
 * A document is handled as its bytes, one character each, so bytes that are not UTF-8 pass through as
 * they were; a result is written as UTF-8.
 */
export class Saved {
  readonly #model: Model
  readonly #data: Data
  readonly #file: string
  readonly #journal: string
  readonly #listeners = new Set<(urlPath: string) => void>()
  readonly #writes = new Set<(file: string) => void>()
  readonly #failed = new Map<string, ViewProblem[]>()
  readonly #refused = new Map<string, ViewProblem[]>()
  readonly #echoes = new Map<string, number>()
  readonly #digested = new Map<string, { from: number; at: number; body: string }>()
  readonly #own = new Map<string, number>()
  readonly #readAt = new Map<string, Inputs>()
  readonly #replacements = new Map<string, number>()
  readonly #reread = new Map<string, string>()
  readonly #marked = new Set<string>()
  readonly #reading = new Map<string, Reach>()
  readonly #lastWrite = new Map<string, number>()
  readonly #wrote = new Map<string, string>()
  #later: NodeJS.Timeout | undefined
  #retry: NodeJS.Timeout | undefined
  #boundary: NodeJS.Timeout | undefined
  #digestPaths: Glob = { test: () => false }
  #kept: Record<string, Kept> | undefined
  #timer: NodeJS.Timeout | undefined
  #running: Promise<void> | undefined
  #swept: Promise<void> | undefined
  #again = false
  #digesting = false

  readonly #digestMs: number
  readonly #now: () => number
  readonly #held: (file: string, stat: fs.Stats) => Promise<boolean>

  constructor(
    model: Model,
    data: Data,
    digestMs = DIGEST_MS,
    now = Date.now,
    held = (file: string, stat: fs.Stats) => writers.held(file, stat),
  ) {
    this.#model = model
    this.#data = data
    this.#digestMs = digestMs
    this.#now = now
    this.#held = held
    this.#file = path.join(model.store, 'views.json')
    this.#journal = path.join(model.store, 'writing.json')
  }

  start(): void {
    this.#swept = this.#sweep()
    this.#mark(undefined)
    this.#model.listen(changed => {
      this.#heard(changed)

      if (this.#mark(changed) || this.#moves(changed)) {
        this.#schedule()
      }
    })
    this.#model.listenFolders(dir => {
      if (this.#reaches(dir)) {
        this.#schedule()
      }
    })
    this.#schedule()
  }

  listen(listener: (urlPath: string) => void): void {
    this.#listeners.add(listener)
  }

  listenWrites(listener: (file: string) => void): void {
    this.#writes.add(listener)
  }

  problems(urlPath: string): ViewProblem[] {
    return [
      ...(this.#refused.get(urlPath) ?? []),
      ...(this.#failed.get(urlPath) ?? []),
      ...(this.#kept?.[urlPath]?.replaced ?? []),
    ]
  }

  async settled(): Promise<void> {
    while (this.#timer || this.#running || this.#retry) {
      await (this.#running ?? new Promise(resolve => setTimeout(resolve, SETTLE_MS)))
    }
  }

  #schedule(): void {
    if (this.#running) {
      this.#again = true
      return
    }

    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      this.#running = this.#pass()
        .catch((error: Error) => this.#model.log(`views: ${error.message}`))
        .finally(() => {
          this.#running = undefined

          if (this.#again) {
            this.#again = false
            this.#schedule()
          }
        })
    })
  }

  #mark(changed: readonly string[] | undefined): boolean {
    let touched = false

    if (!changed) {
      this.#marked.clear()
    }

    for (const urlPath of changed ?? this.#model.paths()) {
      touched ||= this.#marked.has(urlPath)

      if (this.#model.held(urlPath)?.some(({ text }) => text.includes(MARK))) {
        this.#marked.add(urlPath)
        touched = true
      } else {
        this.#marked.delete(urlPath)
      }
    }

    return touched
  }

  #moves(changed: readonly string[] | undefined): boolean {
    return (
      changed === undefined ||
      this.#digesting ||
      changed.some(urlPath => path.posix.basename(urlPath) === DECLARATION) ||
      this.#included(changed) ||
      [...this.#reading.values()].some(({ tables }) =>
        tables.some(({ names, version }) => this.#data.documentsVersion(names) !== version),
      )
    )
  }

  #included(changed: readonly string[]): boolean {
    const files = changed.map(urlPath => path.join(this.#model.root, urlPath))
    return [...this.#reading.values()].some(({ included }) =>
      files.some(file => included.includes(file)),
    )
  }

  /**
   * A folder renamed or replaced is heard only in its parent, so a change counts in a walked folder
   * and at or above a path a view read, or a folder holding a link on its way, once that path moved
   * or leads elsewhere.
   */
  #reaches(dir: string): boolean {
    const root = this.#model.root
    const under = (at: string | undefined) =>
      at !== undefined && (at === dir || at.startsWith(`${dir}${path.sep}`))

    return [...this.#reading.values()].some(
      ({ paths, walked }) =>
        Object.entries(walked).some(
          ([at, version]) => at === dir || (under(at) && fileVersion(at) !== version),
        ) ||
        paths.some(
          ({ named, real, version, links }) =>
            (under(named) || under(real) || links.some(under)) &&
            (fileVersion(named) !== version || leadsTo(root, named) !== real),
        ),
    )
  }

  #heard(changed: readonly string[] | undefined): void {
    for (const urlPath of changed ?? []) {
      if ((this.#own.get(urlPath) ?? 0) >= Date.now()) {
        this.#own.delete(urlPath)
      }
    }
  }

  async #pass(): Promise<void> {
    await this.#swept

    if (!this.#model.ready) {
      return
    }

    this.#kept ??= await readKept(this.#file)
    const conventions = conventionsOf(this.#model)
    const seen = new Set<string>()
    const digests = await this.#digests(conventions.digests())

    const written = new Set<string>()

    this.#digesting = digests.size > 0

    for (const urlPath of new Set([...digests.keys(), ...this.#marked])) {
      const file = path.join(this.#model.root, urlPath)
      const real = realPathOf(this.#model.root, urlPath)
      // A link's target is written as itself when the model holds it, and only where an entry names it.
      const named =
        real !== undefined &&
        !written.has(real) &&
        (digests.has(urlPath) ||
          (real === urlPath
            ? conventions.saves(urlPath)
            : !this.#model.hashOf(real) && conventions.saves(real)))
      const text = named ? readRaw(file) : undefined

      if (real !== undefined && text?.includes(MARK)) {
        seen.add(urlPath)
        written.add(real)
        const held = this.#model.hashOf(real) ? real : urlPath
        const blocks = this.#model.heldFor(held, utf8(text))

        // A link into a folder the model leaves out is read again only as its own folder changes, so it is
        // asked to once for each text it does not hold: one that fails to index is never held.
        if (!blocks && held !== real && this.#reread.get(urlPath) !== hash(text)) {
          this.#reread.set(urlPath, hash(text))
          this.#model.reread(urlPath)
        }

        // Before the model reads Folio's own write, a view over the document tables sees the text before it.
        if (blocks && (this.#own.get(urlPath) ?? 0) < Date.now()) {
          await this.#document(urlPath, file, text, blocks, digests.get(urlPath))
        }
      }
    }

    for (const urlPath of this.#reread.keys()) {
      if (!seen.has(urlPath)) {
        this.#reread.delete(urlPath)
      }
    }

    for (const urlPath of this.#reading.keys()) {
      if (!seen.has(urlPath)) {
        this.#reading.delete(urlPath)
      }
    }

    for (const urlPath of [...this.#failed.keys(), ...Object.keys(this.#kept)]) {
      if (!seen.has(urlPath)) {
        this.#failed.delete(urlPath)
        delete this.#kept[urlPath]
        this.#tell(urlPath)
      }
    }
  }

  async #digests(declared: Digest[]): Promise<Map<string, DigestAsked>> {
    const found = new Map<string, DigestAsked>()
    const refused = new Map<string, ViewProblem[]>()
    const root = this.#model.root
    const templates = declared.flatMap(({ path: at }) => [at, realOf(root, at)]).map(templateOf)
    const all: Glob = { test: at => templates.some(template => template.test(at)) }

    const now = this.#now()
    let boundary = Number.POSITIVE_INFINITY
    this.#digestPaths = all

    for (const { path: at, period, declaredIn, line } of declared) {
      const from = periodStart(period, now)
      const named = (start: number) =>
        at.replaceAll('{day}', dayOf(start)).replaceAll('{week}', weekOf(start))
      const urlPath = named(from)
      const file = path.join(root, urlPath)
      const before = periodStart(period, from - 1)
      boundary = Math.min(boundary, nextStart(period, from))

      if (!(inside(root, path.dirname(file)) && placeable(root, urlPath))) {
        refused.set(declaredIn, [
          ...(refused.get(declaredIn) ?? []),
          {
            line,
            what: `The digest ${urlPath} is not written: its path is a link that leads nowhere inside the served folder.`,
          },
        ])
        continue
      }

      // The period just over is written once more after it ends, so its last changes are kept.
      if (named(before) !== urlPath && confine(root, named(before)) !== undefined) {
        found.set(named(before), { period, from: before, to: from, digests: all })
      }

      let failed: string | undefined

      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        const there = statOf(file)

        if (!there) {
          await this.#create(
            file,
            Buffer.from(`# Digest\n\n${MARK} digest -->\n<!-- /folio view -->\n`),
          )
        } else if (!there.isFile()) {
          failed = there.isDirectory() ? 'EISDIR' : 'EEXIST'
        }
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException
        failed = code ?? message
      }

      if (failed) {
        refused.set(declaredIn, [
          ...(refused.get(declaredIn) ?? []),
          { line, what: `The digest ${urlPath} cannot be created: ${failed}.` },
        ])
        continue
      }

      found.set(urlPath, { period, from, digests: all })
    }

    for (const urlPath of new Set([...this.#refused.keys(), ...refused.keys()])) {
      if (JSON.stringify(this.#refused.get(urlPath)) !== JSON.stringify(refused.get(urlPath))) {
        this.#tell(urlPath)
      }
    }

    this.#refused.clear()

    for (const [urlPath, problems] of refused) {
      this.#refused.set(urlPath, problems)
    }

    clearTimeout(this.#boundary)

    if (Number.isFinite(boundary)) {
      this.#boundary = setTimeout(() => this.#schedule(), Math.max(0, boundary - now) + 1000)
      this.#boundary.unref()
    }

    return found
  }

  async #digest(urlPath: string, asked: DigestAsked): Promise<string> {
    const held = this.#digested.get(urlPath)
    const now = this.#now()
    const to = Math.min(asked.to ?? now, now)
    const final = asked.to !== undefined && held?.at !== undefined && held.at >= asked.to

    if (held?.from === asked.from && final) {
      return held.body
    }

    if (held?.from === asked.from && asked.to === undefined && now - held.at < this.#digestMs) {
      clearTimeout(this.#later)
      this.#later = setTimeout(() => this.#schedule(), held.at + this.#digestMs - now)
      this.#later.unref()
      return held.body
    }

    const { documents, values } = await digest(this.#model.root, this.#model, asked.from, to)
    const folder = path.posix.dirname(urlPath)
    const link = (at: string) =>
      `[${path.posix.basename(at)}](${encodeURI(path.posix.relative(folder, at))})`
    const root = this.#model.root
    const digests = new Set(
      [urlPath, ...this.#model.paths().filter(at => asked.digests.test(at))].map(at =>
        realPathOf(root, at),
      ),
    )
    const listed = documents.filter(
      ({ path: at }) => !(asked.digests.test(at) || digests.has(realPathOf(root, at) ?? at)),
    )
    const lines = [
      '',
      `Changes ${asked.period === 'day' ? `on ${dayOf(asked.from)}` : `in the week of ${dayOf(asked.from)}`}.`,
      '',
    ]
    let heading = ''

    for (const { path: at, status } of listed.sort((a, b) => a.path.localeCompare(b.path))) {
      const dir = path.posix.dirname(at)

      if (dir !== heading) {
        heading = dir
        lines.push(`### ${dir === '.' ? '/' : `${dir}/`}`, '')
      }

      lines.push(`- ${link(at)} - ${status}`)
    }

    if (values.length > 0) {
      lines.push('', '### Values', '')

      for (const { document, reference, before, after } of values) {
        lines.push(`- \`${reference}\` in ${link(document)}: ${before} -> ${after}`)
      }
    }

    if (listed.length + values.length === 0) {
      lines.push('Nothing has changed yet.')
    }

    const body = [...lines, ''].join('\n')
    this.#digested.set(urlPath, { from: asked.from, at: now, body })
    return body
  }

  async #document(
    urlPath: string,
    file: string,
    text: string,
    blocks: Block[],
    asked?: DigestAsked,
  ): Promise<void> {
    const kept = this.#kept as Record<string, Kept>
    const was = kept[urlPath] ?? { writtenBodies: {}, replaced: [] }
    const before = JSON.stringify([this.problems(urlPath)])
    const lines = linesOf(text)
    const { regions, open } = regionsOf(lines.lines, blocks)
    this.#reading.set(urlPath, await this.#reach(file, regions))
    const failed: ViewProblem[] = open.map(line => ({
      line: line + 1,
      what: 'This view has no closing <!-- /folio view --> line, so Folio writes nothing into it.',
    }))
    const replaced: ViewProblem[] = []
    const written: Record<string, string> = {}
    let changed = false

    // The document changed since Folio last wrote it, without touching a view: earlier reports are spent.
    const spent = was.writtenText !== undefined && hash(text) !== was.writtenText
    const read = new Map<string, Inputs>()
    const overwritten = new Map<string, number>()

    for (const [index, region] of regions.entries()) {
      const key = `${index}\0${region.reference}`
      const now = region.body.join('\n')

      // A digest of an earlier period rests as it was last written.
      if (region.reference === 'digest' && !asked && this.#digestPaths.test(urlPath)) {
        written[key] = hash(now)
        continue
      }

      const { result, unread, body } = await this.#viewOf(urlPath, file, region.reference, asked)

      if (body === undefined) {
        failed.push({
          line: region.start + 1,
          what: `The view ${region.reference} cannot be written: ${result.error ?? (unread ? `${unread} cannot be read` : 'it holds nothing to write.')}`,
        })

        if (was.writtenBodies[key] !== undefined) {
          written[key] = was.writtenBodies[key]
        }

        continue
      }

      const next = raw(contained(body)).split('\n')
      const moved = next.join('\n') !== now

      const { echoed, inputs, echoes, replacedNow, replacements } = await this.#repeats(
        urlPath,
        file,
        key,
        region.reference,
        now,
        moved,
        was,
        spent,
      )

      if (echoes >= ECHOES || replacements >= ECHOES) {
        failed.push({
          line: region.start + 1,
          what:
            echoes >= ECHOES
              ? `The view ${region.reference} changes with every write into this document, which its query reads, so Folio stopped writing it.`
              : `Another program keeps replacing the view ${region.reference} with text of its own, so Folio stopped writing it.`,
        })

        if (was.writtenBodies[key] !== undefined) {
          written[key] = was.writtenBodies[key]
        }

        continue
      }

      if (inputs) {
        read.set(echoed, inputs)
      }

      if (moved) {
        overwritten.set(echoed, replacedNow ? replacements + 1 : 0)
      }

      if (replacedNow) {
        replaced.push({
          line: region.start + 1,
          what: `A hand edit of the view ${region.reference} was replaced; the edit is kept in the document's history.`,
        })
      }

      written[key] = hash(next.join('\n'))

      if (moved) {
        region.next = next
        changed = true
      }
    }

    if (changed) {
      const next = rebuild(lines, regions)

      let wrote: boolean | string

      try {
        wrote = await this.#write(urlPath, text, next)
      } catch (error) {
        const { code, message } = error as NodeJS.ErrnoException
        wrote = `The views cannot be written into this document: ${code ?? message}.`
      }

      if (typeof wrote === 'string') {
        failed.push({ line: regions[0].start + 1, what: wrote })
        this.#failed.set(urlPath, failed)

        if (JSON.stringify([this.problems(urlPath)]) !== before) {
          this.#tell(urlPath)
        }

        return
      }

      if (!wrote) {
        return
      }

      for (const [echoed, inputs] of read) {
        this.#readAt.set(echoed, inputs)
      }

      for (const [echoed, replacements] of overwritten) {
        this.#replacements.set(echoed, replacements)
      }

      this.#lastWrite.set(urlPath, Date.now())

      kept[urlPath] = {
        writtenText: hash(next),
        writtenBodies: written,
        replaced: [...replaced, ...was.replaced],
      }
    } else {
      kept[urlPath] = {
        writtenText: was.writtenText,
        writtenBodies: written,
        replaced: spent && replaced.length === 0 ? [] : [...replaced, ...was.replaced],
      }
    }

    this.#failed.set(urlPath, failed)
    await this.#stored(writeKept(this.#file, kept))

    if (JSON.stringify([this.problems(urlPath)]) !== before) {
      this.#tell(urlPath)
    }
  }

  async #reach(file: string, regions: Region[]): Promise<Reach> {
    const root = this.#model.root
    const reach: Reach = { paths: [], walked: {}, included: [], tables: [] }
    const reached = (named: string) => {
      const real = leadsTo(root, named)
      reach.paths.push({
        named,
        real,
        version: fileVersion(named),
        links: linkFolders(root, named),
      })
      return real
    }

    for (const { reference } of regions) {
      if (reference !== 'digest') {
        const {
          files,
          dirs = [],
          written = [],
          missing,
          tables,
        } = await this.#data.reads(file, reference)

        for (const named of [...files, ...written, ...(missing ? [missing] : [])]) {
          reached(named)
        }

        for (const dir of dirs) {
          reach.walked[dir] = fileVersion(dir)
        }

        if (reference.startsWith('#')) {
          for (const from of this.#data.fenceIncludes(file, reference)) {
            if (from !== file) {
              reach.included.push(from, reached(from) ?? from)
            }
          }
        }

        if (tables) {
          reach.tables.push({ names: tables, version: this.#data.documentsVersion(tables) })
        }
      }
    }

    return reach
  }

  async #viewOf(urlPath: string, file: string, reference: string, asked?: DigestAsked) {
    const result: Embedded =
      reference !== 'digest'
        ? await this.#data.embedReference(file, reference)
        : asked
          ? { version: '', value: await this.#digest(urlPath, asked) }
          : {
              version: '',
              error: 'a digest is written only into a document declared under digests.',
            }
    const unread = (result.leftOut ?? []).map(({ path: at }) => at).join(', ')
    const body =
      result.error !== undefined || unread
        ? undefined
        : reference === 'digest'
          ? String(result.value)
          : markdown(result)

    return { result, unread, body }
  }

  async #repeats(
    urlPath: string,
    file: string,
    key: string,
    reference: string,
    now: string,
    moved: boolean,
    was: Kept,
    spent: boolean,
  ) {
    // A view whose result moves with each of its own writes would rewrite its document forever.
    const echoed = `${urlPath}\0${key}`
    const inputs = reference === 'digest' ? undefined : await this.#inputs(file, reference)
    const echo =
      moved &&
      was.writtenText !== undefined &&
      !spent &&
      inputs?.itself === true &&
      this.#unmoved(this.#readAt.get(echoed), inputs, urlPath)
    const echoes = echo ? (this.#echoes.get(echoed) ?? 0) + 1 : 0
    const replacedNow = was.writtenBodies[key] !== undefined && hash(now) !== was.writtenBodies[key]
    // Another writer, such as an outer or inner Folio, would trade the region forever.
    // A replacement within REPLACED_MS of Folio's write counts; a later one is a hand edit.
    // A hand edit restarts the count, but with it at ECHOES any replacement stops the view.
    const quick = Date.now() - (this.#lastWrite.get(urlPath) ?? 0) < REPLACED_MS

    const stored = this.#replacements.get(echoed) ?? 0
    const replacements = replacedNow && (quick || stored >= ECHOES) ? stored : 0
    this.#echoes.set(echoed, echoes)

    return { echoed, inputs, echoes, replacedNow, replacements }
  }

  /**
   * Only a settled file is written - no other program holds it open to write, and it has been still for a
   * moment unless Folio wrote it last - so a write under way is never cut short. Says whether it wrote; a
   * file its time places in the future counts as still.
   */
  async #write(urlPath: string, text: string, next: string): Promise<boolean | string> {
    const root = this.#model.root
    const file = confine(root, urlPath)

    if (!file) {
      this.#model.log(
        `views: ${urlPath} now leads outside the served folder, so it is not written.`,
        'warning',
      )
      return false
    }

    const stat = fs.statSync(file)

    if (stat.nlink > 1) {
      return 'The views are not written into this document: it has another hard link.'
    }

    if (!writable(stat)) {
      return 'The views are not written into this document: its mode forbids writing it.'
    }

    const age = Date.now() - stat.mtimeMs
    const stirring = this.#wrote.get(file) !== stamp(stat) && age >= 0 && age < QUIET_MS

    if (stirring || (await this.#held(file, stat))) {
      this.#retryIn(stirring ? Math.max(SETTLE_MS, QUIET_MS - age) : QUIET_MS)
      return false
    }

    if (readRaw(file) !== text) {
      this.#schedule()
      return false
    }

    const until = Date.now() + OWN_MS
    const own = [urlPath, path.relative(root, file).split(path.sep).join('/')]
    let wrote: boolean | string = false

    for (const at of own) {
      this.#own.set(at, until)
    }

    try {
      wrote = await this.#replace(file, text, Buffer.from(next, 'latin1'), stat)

      if (wrote === false) {
        this.#schedule()
      }

      if (wrote !== true) {
        return wrote
      }

      for (const listener of this.#writes) {
        listener(file)
      }

      this.#wrote.set(file, stamp(fs.statSync(file)))
    } finally {
      if (wrote !== true) {
        for (const at of own) {
          this.#own.delete(at)
        }
      }
    }

    return true
  }

  #retryIn(ms: number): void {
    if (this.#retry) {
      return
    }

    this.#retry = setTimeout(() => {
      this.#retry = undefined
      this.#schedule()
    }, ms)
  }

  /**
   * The copy is readable by Folio's user alone until it takes the document's mode, and nothing is awaited between
   * the last look and the rename; the text swapped out stays linked until no program writes into it.
   */
  async #replace(
    file: string,
    read: string,
    bytes: Buffer,
    stat: fs.Stats,
  ): Promise<boolean | string> {
    const id = randomUUID()
    // Named apart from the document, so a document's name of any length leaves room for it.
    const copy = path.join(path.dirname(file), `.${id}.folio`)
    const aside = path.join(path.dirname(file), `.old.${id}.folio`)
    const swap = { target: file, readHash: hash(read), writtenHash: hash(bytes.toString('latin1')) }
    await this.#note({ [copy]: undefined, [aside]: swap })

    try {
      const swapped = await this.#swap(file, read, bytes, stat, copy, aside)
      return swapped === true ? await this.#settle(aside, swap) : swapped
    } finally {
      fs.rmSync(aside, { force: true })
      await this.#unnote([copy, aside])
    }
  }

  async #swap(
    file: string,
    read: string,
    bytes: Buffer,
    stat: fs.Stats,
    copy: string,
    aside: string,
  ): Promise<boolean | string> {
    let handle: fs.promises.FileHandle | undefined

    try {
      handle = await fs.promises.open(copy, 'wx', 0o600)
      await handle.writeFile(bytes)
      const made = await handle.stat()

      // Owned first and opened up after, so no other group reads it meanwhile, and no set-id bit is cleared.
      if (made.uid !== stat.uid || made.gid !== stat.gid) {
        try {
          await handle.chown(stat.uid, stat.gid)
        } catch {
          return 'The views are not written into this document: Folio cannot give a new file its owner.'
        }
      }

      await handle.chmod(stat.mode & 0o7777)

      await handle.sync()
      await handle.close()
      handle = undefined

      const now = statOf(file)

      if (now?.ino !== stat.ino || now.dev !== stat.dev || readRaw(file) !== read) {
        return false
      }

      fs.linkSync(file, aside)

      try {
        fs.renameSync(copy, file)
      } catch (error) {
        fs.rmSync(aside, { force: true })
        throw error
      }

      return true
    } finally {
      await handle?.close()
      await fs.promises.rm(copy, { force: true })
    }
  }

  async #settle(aside: string, swap: Swap): Promise<boolean> {
    const old = fs.statSync(aside)

    for (
      const until = Date.now() + SWAPPED_MS;
      Date.now() < until && (await this.#held(aside, old));
    ) {
      await new Promise(resolve => setTimeout(resolve, SETTLE_MS))
    }

    return !this.#putBack(aside, swap)
  }

  #putBack(aside: string, { target, readHash, writtenHash }: Swap): boolean {
    const replaced = readRaw(aside)
    const current = readRaw(target)

    if (
      replaced === undefined ||
      current === undefined ||
      hash(replaced) === readHash ||
      hash(current) !== writtenHash
    ) {
      return false
    }

    fs.renameSync(aside, target)
    this.#model.log(`views: ${target} was edited as Folio wrote it; the edit is kept.`, 'info')
    return true
  }

  /** Linked into place, which fails rather than replace a file another program made there meanwhile. */
  async #create(file: string, bytes: Buffer): Promise<void> {
    const copy = path.join(path.dirname(file), `.${randomUUID()}.folio`)
    await this.#note({ [copy]: undefined })

    try {
      await durably(copy, bytes)

      try {
        fs.linkSync(copy, file)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
          throw error
        }
      }
    } finally {
      await fs.promises.rm(copy, { force: true })
      await this.#unnote([copy])
    }
  }

  /** Noted before they are made, so a copy a killed Folio left is removed, not committed. */
  #note(made: Record<string, Swap | undefined>): Promise<void> {
    return this.#stored(
      journaled(
        this.#journal,
        noted => {
          for (const [temporary, swap] of Object.entries(made)) {
            noted[temporary] = { pid: process.pid, start: startOf('self'), ...(swap && { swap }) }
          }
        },
        true,
      ),
    )
  }

  /** Not flushed: a note a crash keeps names a file already gone. */
  #unnote(temporaries: string[]): Promise<void> {
    return this.#stored(
      journaled(
        this.#journal,
        noted => {
          for (const temporary of temporaries) {
            delete noted[temporary]
          }
        },
        false,
      ),
    )
  }

  #stored(written: Promise<void>): Promise<void> {
    return written.then(
      () => storeWrote(this.#model.log, this.#model.store, 'views'),
      (error: unknown) => storeFailed(this.#model.log, this.#model.store, 'views', error),
    )
  }

  async #sweep(): Promise<void> {
    const noted = await readJournal(this.#journal)
    const gone = Object.entries(noted).filter(([, { pid, start }]) => !alive(pid, start))

    for (const [aside, { swap }] of gone) {
      if (swap) {
        try {
          this.#putBack(aside, swap)
        } catch (error) {
          const { code, message } = error as NodeJS.ErrnoException
          this.#model.log(`views: ${swap.target} cannot be put back as edited: ${code ?? message}.`)
        }
      }
    }

    for (const [temporary] of gone) {
      if (TEMPORARY.test(path.basename(temporary))) {
        fs.rmSync(temporary, { force: true })
      }
    }

    await this.#stored(
      journaled(
        this.#journal,
        current => {
          for (const [temporary] of gone) {
            delete current[temporary]
          }
        },
        true,
      ),
    )
  }

  async #inputs(file: string, reference: string): Promise<Inputs> {
    const { files, tables = [] } = await this.#data.reads(file, reference)
    const own = fs.realpathSync(file)

    return {
      itself: tables.length > 0 || files.includes(own),
      files: Object.fromEntries(
        files.filter(read => read !== own).map(read => [read, fileVersion(read) ?? '']),
      ),
      tables: documentsOf(this.#model).standing(tables),
    }
  }

  #unmoved(then: Inputs | undefined, now: Inputs, urlPath: string): boolean {
    return (
      then !== undefined &&
      JSON.stringify(then.files) === JSON.stringify(now.files) &&
      JSON.stringify(Object.keys(then.tables.revisions)) ===
        JSON.stringify(Object.keys(now.tables.revisions)) &&
      documentsOf(this.#model).movedOnlyBy(then.tables, urlPath)
    )
  }

  #tell(urlPath: string): void {
    for (const listener of this.#listeners) {
      listener(urlPath)
    }
  }
}

function linesOf(text: string): Lines {
  const parts = text.split(/(\r\n|\r|\n)/)
  return {
    lines: parts.filter((_, at) => at % 2 === 0),
    endings: parts.filter((_, at) => at % 2 === 1),
  }
}

/** Markers are the HTML blocks the page reads them as, so one in code or in other text never is. */
function regionsOf(lines: string[], blocks: Block[]): { regions: Region[]; open: number[] } {
  const regions: Region[] = []
  const open: number[] = []
  const markers = blocks
    .filter(({ kind, lines: [first, last] }) => kind === 'html' && first === last)
    .map(({ lines: [line] }) => ({
      line: line - 1,
      text: utf8(lines[line - 1]).replace(/^\uFEFF/, ''),
    }))

  for (let at = 0; at < markers.length; at++) {
    const reference = viewOf(markers[at].text)

    if (reference === undefined) {
      continue
    }

    const start = markers[at].line
    const next = markers.findIndex(
      ({ text }, index) => index > at && (END.test(text) || viewOf(text) !== undefined),
    )

    if (next < 0 || !END.test(markers[next].text)) {
      open.push(start)
      continue
    }

    const end = markers[next].line
    regions.push({ reference, start, end, body: lines.slice(start + 1, end) })
    at = next
  }

  return { regions, open }
}

function rebuild({ lines, endings }: Lines, regions: Region[]): string {
  const out: string[] = []
  const write = (from: number, to: number) => {
    for (let at = from; at < to; at++) {
      out.push(lines[at], endings[at] ?? '')
    }
  }
  let from = 0

  for (const { start, end, next } of regions) {
    write(from, start + 1)

    if (next) {
      for (const line of next) {
        out.push(line, endings[start])
      }
    } else {
      write(start + 1, end)
    }

    from = end
  }

  write(from, lines.length)
  return out.join('')
}

/** Blank lines around the result keep it a block of its own between the two comment lines. */
function markdown({ grid, value }: Embedded): string | undefined {
  if (grid) {
    const row = (cells: string[]) => `| ${cells.join(' | ')} |`
    return [
      '',
      row(grid.columns.map(({ name }) => escaped(name))),
      row(grid.columns.map(() => '---')),
      ...grid.rows.map(cells => row(cells.map(cell => escaped(cell)))),
      '',
      ...(grid.partial ? [`The first ${grid.rows.length} rows of a longer result.`, ''] : []),
    ].join('\n')
  }

  return value === undefined
    ? undefined
    : [
        '',
        typeof value === 'object' && value !== null ? JSON.stringify(value) : String(value),
        '',
      ].join('\n')
}

function escaped(cell: Cell): string {
  return cell === null
    ? ''
    : String(cell)
        .replaceAll('|', '\\|')
        .replace(/\r\n|\r|\n/g, ' ')
}

/**
 * A result line opening a fence or an HTML block would hide the closing marker, and a marker would end the
 * region early; a backslash before it shows the same text and reads as neither. A carriage return alone
 * ends a line in markdown too, so every line break is one here.
 */
function contained(body: string): string {
  return body
    .split(/\r\n|\r|\n/)
    .map(line => (OPENS.test(line) ? line.replace(/^ {0,3}/, '$&\\') : line))
    .join('\n')
}

function stamp(stat: fs.Stats): string {
  return `${stat.ino}\0${stat.size}\0${stat.mtimeMs}`
}

function placeable(root: string, urlPath: string): boolean {
  try {
    fs.lstatSync(path.join(root, urlPath))
  } catch {
    return true
  }

  return confine(root, urlPath) !== undefined
}

function readRaw(file: string): string | undefined {
  try {
    return readRegular(file).toString('latin1')
  } catch {
    return undefined
  }
}

function raw(text: string): string {
  return Buffer.from(text, 'utf8').toString('latin1')
}

function utf8(bytes: string): string {
  return Buffer.from(bytes, 'latin1').toString('utf8')
}

async function readKept(file: string): Promise<Record<string, Kept>> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch {
    return {}
  }
}

async function writeKept(file: string, kept: Record<string, Kept>): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(kept))
  await fs.promises.rename(`${file}.tmp`, file)
}

/** One change at a time to each journal: two interleaved would read the same notes and lose one. */
function journaled(
  file: string,
  change: (noted: Journal) => void,
  flushed: boolean,
): Promise<void> {
  const run = (JOURNALS.get(file) ?? Promise.resolve()).then(async () => {
    const noted = await readJournal(file)
    change(noted)
    await writeJournal(file, noted, flushed)
  })

  JOURNALS.set(
    file,
    run.catch(() => {}),
  )
  return run
}

async function readJournal(file: string): Promise<Journal> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch {
    return {}
  }
}

async function writeJournal(file: string, noted: Journal, flushed: boolean): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(noted))
  await fs.promises.mkdir(path.dirname(file), { recursive: true })
  await (flushed ? durably(`${file}.tmp`, bytes, 'w') : fs.promises.writeFile(`${file}.tmp`, bytes))
  await fs.promises.rename(`${file}.tmp`, file)
}

async function durably(file: string, bytes: Buffer, flags = 'wx'): Promise<void> {
  const handle = await fs.promises.open(file, flags)

  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Over the bytes, so a hash kept from when a document was read as UTF-8 text still matches. */
function hash(bytes: string): string {
  return createHash('sha1').update(Buffer.from(bytes, 'latin1')).digest('hex').slice(0, 16)
}

function periodStart(period: 'day' | 'week', now: number): number {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)

  if (period === 'week') {
    start.setDate(start.getDate() - ((start.getDay() + 6) % 7))
  }

  return start.getTime()
}

function inside(root: string, dir: string): boolean {
  let at = dir

  while (!fs.existsSync(at)) {
    at = path.dirname(at)
  }

  return confine(root, path.relative(root, at)) !== undefined
}

function realPathOf(root: string, urlPath: string): string | undefined {
  const real = confine(root, urlPath)
  return real && path.relative(root, real).split(path.sep).join('/')
}

/** Where a path leads through the links on its way, the part not there yet kept as named. */
function leadsTo(root: string, named: string): string | undefined {
  for (let at = named; isInside(root, at); at = path.dirname(at)) {
    const real = confine(root, path.relative(root, at))

    if (real) {
      return path.join(real, path.relative(at, named))
    }
  }

  return undefined
}

/** The real folders holding each link met on the way to a path, a link's own target included. */
function linkFolders(root: string, named: string, seen = new Set<string>()): string[] {
  const parts = isInside(root, named) ? path.relative(root, named).split(path.sep) : []
  const found: string[] = []

  for (let at = 1; at <= parts.length; at++) {
    const holder = confine(root, parts.slice(0, at - 1).join('/'))
    const node = holder && path.join(holder, parts[at - 1])

    if (!node) {
      break
    }

    let target: string | undefined

    try {
      target = seen.has(node) ? undefined : fs.readlinkSync(node)
    } catch {
      // Not a link, or gone since: nothing to hear.
    }

    if (target !== undefined) {
      seen.add(node)
      found.push(holder, ...linkFolders(root, path.resolve(holder, target), seen))
    }
  }

  return found
}

function realOf(root: string, at: string): string {
  const fixed = at.split(/\{(?:day|week)\}/)[0]
  const dir = fixed.slice(0, Math.max(0, fixed.lastIndexOf('/')))
  const real = dir ? confine(root, dir) : undefined

  return real ? `${path.relative(root, real).split(path.sep).join('/')}${at.slice(dir.length)}` : at
}

function dayOf(at: number): string {
  const day = new Date(at)
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`
}

/** The ISO week: weeks start on Monday, and a year's first week holds its first Thursday. */
function weekOf(at: number): string {
  const local = new Date(at)
  const thursday = Date.UTC(
    local.getFullYear(),
    local.getMonth(),
    local.getDate() + 3 - ((local.getDay() + 6) % 7),
  )
  const year = new Date(thursday).getUTCFullYear()
  const week = Math.floor((thursday - Date.UTC(year, 0, 1)) / (7 * DAY_MS)) + 1

  return `${year}-W${String(week).padStart(2, '0')}`
}

function nextStart(period: 'day' | 'week', from: number): number {
  const next = new Date(from)
  next.setDate(next.getDate() + (period === 'day' ? 1 : 7))
  return next.getTime()
}

/** What a view's opening marker names, as `/^<!--\s*folio view:\s*(.+?)\s*-->\s*$/s` reads it. */
function viewOf(text: string): string | undefined {
  const opening = /^<!--\s*folio view:/.exec(text)
  const rest = opening ? text.slice(opening[0].length).trimEnd() : ''

  if (!(opening && rest.endsWith('-->'))) {
    return undefined
  }

  const inner = rest.slice(0, -3)
  const body = inner.trim()
  return body !== '' ? body : inner.length > 0 ? inner[inner.length - 1] : undefined
}

/** Whether a file's own mode lets Folio's user write it, root counted as its owner. */
function writable(stat: fs.Stats): boolean {
  const uid = process.getuid?.() ?? stat.uid
  const groups = process.getgroups?.() ?? []
  const bit = uid === 0 || stat.uid === uid ? 0o200 : groups.includes(stat.gid) ? 0o020 : 0o002
  return (stat.mode & bit) !== 0
}
