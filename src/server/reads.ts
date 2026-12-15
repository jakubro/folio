/** What the reader has read: per document, the version of each block seen, kept beside the model. */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { type Block, blockVersion, versionOf } from './blocks.ts'
import { linkTarget } from './files.ts'
import type { Log } from './http.ts'
import { includedIn, section } from './includes.ts'
import { type Parts, partlyRead } from './parts.ts'
import { storeFailed, storeWrote } from './store.ts'

interface ReadEntry {
  version: string
  /** Absent for a block present at the document's first read but not read since. */
  at?: number
  text?: string
  /** The version of each embed's data seen in the block, keyed by its file and reference. */
  embeds?: Record<string, string>
  /** The version of each block the block links to when read, by the link's address. */
  links?: Record<string, string>
}

export interface ReadRecord {
  path: string
  at: number
  /** Block ids in document order, a read block that has since gone kept where it stood. */
  order: string[]
  blocks: Record<string, ReadEntry>
  /** Blocks of other files read on this page, by file: their changes are this page's too. */
  via?: Record<string, string[]>
  /** Its dependencies' hashes as of the read at `at`; stale once a later read moves the record's `at`. */
  depended?: { at: number; hashes: Record<string, string> }
}

export interface Mark {
  source: string
  id: string
  mark: 'new' | 'changed'
  /** For a changed block, its text as read and as it stands. */
  before?: string
  after?: string
  /** The embeds whose data changed since the block was read. */
  data?: string[]
  /** When the change happened, where known. */
  at?: number
  parts?: Parts
}

export interface LinkMark {
  source: string
  id: string
  url: string
  state: 'changed' | 'gone'
}

/**
 * Each embed's data version now, when its files last changed, those files and the folders walked.
 * Each file is stamped with the version the embed's version was worked out from.
 * Keyed as a read keeps it.
 */
export type EmbedVersions = Map<
  string,
  { version: string; at: number; files: string[]; dirs: string[]; stamps: string[] }
>

export interface Removed {
  source: string
  id: string
  text: string
  /** Ids of the nearest blocks still there on either side of where it stood. */
  after?: string
  before?: string
  at?: number
}

export interface Changed {
  path: string
  blocks: number
  read: number
  /** When the latest of its marked changes happened; 0 when none is known. */
  at: number
}

export interface Seen {
  id: string
  version: string
  embeds?: Record<string, string>
  /** Of a block marked part by part, the parts read - by their place now - and the removed ones, by key. */
  parts?: number[]
  gone?: string[]
}

type Hashes = Record<string, string> | (() => Promise<Record<string, string>>)

const WRITE_MS = 500
const PENDING_BLOCKS = 10_000
const INCLUDES_DEEP = 8
const GONE = 'gone'

export class Reads {
  readonly #dir: string
  readonly #held: (urlPath: string) => Block[] | undefined
  readonly #goneAt: (urlPath: string, id: string) => number | undefined
  readonly #log: Log
  readonly #records = new Map<string, ReadRecord>()
  readonly #pending = new Map<string, { seen: Seen[]; at: number; page?: string }[]>()
  readonly #dependedLater = new Map<string, { at: number; hashes: Hashes }>()
  #walked = false
  readonly #dirty = new Set<string>()
  readonly #listeners = new Set<(urlPath: string) => void>()
  #loaded: Promise<void> | undefined
  #timer: NodeJS.Timeout | undefined
  #writes = Promise.resolve()

  /** `goneAt` answers when a block left its document, where the model knows. */
  constructor(
    store: string,
    held: (urlPath: string) => Block[] | undefined,
    log: Log,
    goneAt: (urlPath: string, id: string) => number | undefined = () => undefined,
  ) {
    this.#dir = path.join(store, 'reads')
    this.#held = held
    this.#log = log
    this.#goneAt = goneAt
  }

  load(): Promise<void> {
    this.#loaded ??= (async () => {
      for (const name of await fs.promises.readdir(this.#dir).catch(() => [])) {
        try {
          const record: ReadRecord = JSON.parse(
            await fs.promises.readFile(path.join(this.#dir, name), 'utf8'),
          )
          this.#records.set(record.path, record)
        } catch {
          // A record cut short by a crash is a document read as if for the first time.
        }
      }
    })()
    return this.#loaded
  }

  get(urlPath: string): ReadRecord | undefined {
    return this.#records.get(urlPath)
  }

  /**
   * What is new to the reader on a page: blocks of documents read before that appeared or changed
   * since, and read blocks that have gone from beside blocks the page shows, or from its own file.
   */
  marks(
    page: { source: string; id: string; version: string }[],
    own: string,
    embeds: EmbedVersions = new Map(),
  ): { marks: Mark[]; removed: Removed[]; links: LinkMark[] } {
    const marks: Mark[] = []
    const removed: Removed[] = []
    const links: LinkMark[] = []
    const shown = new Set(page.map(({ source, id }) => `${source}\0${id}`))

    for (const { source, id, version } of page) {
      const entries = this.#records.get(source)?.blocks
      const entry = entries?.[id]

      if (!entries) {
        continue
      }

      const block = this.#held(source)?.find(found => found.id === id)

      if (!entry) {
        marks.push({ source, id, mark: 'new', ...(block?.seen && { at: block.seen }) })
        continue
      }

      if (entry.at === undefined) {
        continue
      }

      const moved = Object.entries(entry.embeds ?? {}).filter(
        ([key, seen]) => embeds.has(key) && embeds.get(key)?.version !== seen,
      )
      const data = moved.map(([key]) => key.slice(key.indexOf('\n') + 1))
      const reworded = entry.version !== version

      if (reworded || data.length > 0) {
        const at = Math.max(
          reworded ? (block?.seen ?? 0) : 0,
          ...moved.map(([key]) => embeds.get(key)?.at ?? 0),
        )
        marks.push({
          source,
          id,
          mark: 'changed',
          ...(reworded && { before: entry.text, after: block?.text }),
          ...(data.length > 0 && { data }),
          ...(at > 0 && { at }),
        })
      }

      for (const [url, seen] of Object.entries(entry.links ?? {})) {
        const now = this.#target(source, url)

        if (now !== seen) {
          links.push({ source, id, url, state: now === GONE ? 'gone' : 'changed' })
        }
      }
    }

    for (const source of new Set(page.map(block => block.source))) {
      const record = this.#records.get(source)
      const present = new Set(this.#held(source)?.map(block => block.id))

      for (const [index, id] of (record?.order ?? []).entries()) {
        const entry = record?.blocks[id]

        if (!(record && entry?.text) || entry.at === undefined || present.has(id)) {
          continue
        }

        const after = record.order.slice(0, index).findLast(other => present.has(other))
        const before = record.order.slice(index + 1).find(other => present.has(other))
        const near = [after, before].some(other => shown.has(`${source}\0${other}`))

        if (near || source === own) {
          const at = this.#goneAt(source, id)
          removed.push({ source, id, text: entry.text, after, before, ...(at && { at }) })
        }
      }
    }

    return { marks, removed, links }
  }

  /**
   * Every document read before with blocks changed since, with how many: its own blocks added,
   * changed or removed, and those of other files read on it, their embedded data included.
   */
  changed(embeds: EmbedVersions = new Map()): Changed[] {
    const found: Changed[] = []

    for (const record of this.#records.values()) {
      const current = this.#held(record.path)

      if (!current) {
        continue
      }

      const own = this.marks(this.#shown(record.path, current), record.path, embeds)
      const times = [...own.marks, ...own.removed].map(mark => mark.at ?? 0)
      let blocks = own.marks.length + own.removed.length

      const shownVia = this.#shownVia(record.path)

      for (const [source, ids] of Object.entries(record.via ?? {})) {
        const held = this.#held(source) ?? []
        const entries = this.#records.get(source)?.blocks ?? {}
        const shown = shownVia.get(source)
        const part = held.filter(block => shown?.has(block.id))
        const gone = shown
          ? ids.filter(id => entries[id]?.at !== undefined && !held.some(block => block.id === id))
          : []
        const marked = this.marks(this.#shown(source, part), record.path, embeds).marks

        blocks += marked.length + gone.length
        times.push(
          ...marked.map(mark => mark.at ?? 0),
          ...gone.map(id => this.#goneAt(source, id) ?? 0),
        )
      }

      if (blocks > 0) {
        found.push({ path: record.path, blocks, read: record.at, at: Math.max(...times) })
      }
    }

    return found.sort((a, b) => a.path.localeCompare(b.path))
  }

  /** Every document read under a folder, with when it was last read, newest first. */
  documents(folder = ''): { path: string; at: string }[] {
    return [...this.#records.values()]
      .filter(record => record.path.startsWith(folder))
      .map(record => ({
        path: record.path,
        at: Math.max(record.at, ...Object.values(record.blocks).map(entry => entry.at ?? 0)),
      }))
      .sort((a, b) => b.at - a.at || a.path.localeCompare(b.path))
      .map(({ path: at, at: when }) => ({ path: at, at: new Date(when).toISOString() }))
  }

  embedKeys(): string[] {
    return [
      ...new Set(
        [...this.#records.values()].flatMap(record =>
          Object.values(record.blocks).flatMap(entry => Object.keys(entry.embeds ?? {})),
        ),
      ),
    ]
  }

  listen(listener: (urlPath: string) => void): void {
    this.#listeners.add(listener)
  }

  /** A block whose version the model no longer holds was read before an edit not yet drawn: skipped. */
  async read(urlPath: string, seen: Seen[], at = Date.now(), page?: string): Promise<void> {
    await this.load()
    const current = this.#held(urlPath)

    if (!current) {
      if (!this.#walked) {
        const waiting = [...(this.#pending.get(urlPath) ?? []), { seen, at, page }]
        let count = waiting.reduce((sum, wait) => sum + wait.seen.length, 0)

        while (count > PENDING_BLOCKS) {
          count -= waiting.shift()?.seen.length ?? 0
        }

        this.#pending.set(urlPath, waiting)
      }

      return
    }

    const record = this.#records.get(urlPath) ?? baseline(urlPath, current, at)
    const before = this.#records.has(urlPath) ? JSON.stringify(record) : ''
    const read: string[] = []

    for (const { id, version, embeds, parts, gone } of seen) {
      const block = current.find(found => found.id === id)

      if (!block || versionOf(block) !== version) {
        continue
      }

      const held = record.blocks[id]
      const partly =
        (parts || gone) && held?.at !== undefined && held.text !== undefined
          ? partlyRead(held.text, block.text, block.kind, parts ?? [], gone ?? [])
          : undefined
      const shown = parts || gone ? { ...held?.embeds, ...embeds } : embeds
      const links = Object.fromEntries(
        (block.links ?? []).flatMap(({ url }) => {
          const target = this.#target(urlPath, url)
          return target === undefined ? [] : [[url, target]]
        }),
      )
      const whole = partly === undefined || blockVersion(partly, block.kind) === version
      const entry: ReadEntry = {
        version: whole ? version : blockVersion(partly, block.kind),
        at,
        text: whole ? block.text : partly,
        ...(shown && Object.keys(shown).length > 0 && { embeds: shown }),
        ...(whole
          ? Object.keys(links).length > 0 && { links }
          : held?.links && { links: held.links }),
      }

      read.push(id)

      if (!held?.at || JSON.stringify({ ...held, at }) !== JSON.stringify(entry)) {
        record.blocks[id] = entry
      }
    }

    record.order = merged(record, current)

    for (const id of Object.keys(record.blocks)) {
      if (record.blocks[id].at === undefined && !current.some(block => block.id === id)) {
        delete record.blocks[id]
      }
    }

    if (read.length > 0) {
      record.at = Math.max(record.at ?? at, at)
    }

    if (JSON.stringify(record) !== before) {
      this.#records.set(urlPath, record)
      this.#changed(urlPath)
    }

    if (page && page !== urlPath && read.length > 0) {
      this.#readVia(page, urlPath, read, at)
    }
  }

  /**
   * A read made before the model holds its document, as during Folio's first walk, counts once it does, for
   * the blocks shown at the version then held; once the walk has ended, none waits.
   */
  async heard(changed: readonly string[] | undefined, walked: boolean): Promise<void> {
    for (const urlPath of changed ?? [...this.#pending.keys()]) {
      const waiting = this.#pending.get(urlPath)

      if (waiting && this.#held(urlPath)) {
        this.#pending.delete(urlPath)

        for (const { seen, at, page } of waiting) {
          await this.read(urlPath, seen, at, page)
        }

        const later = this.#dependedLater.get(urlPath)
        this.#dependedLater.delete(urlPath)

        if (later) {
          await this.depended(urlPath, later.at, later.hashes)
        }
      }
    }

    if (walked) {
      this.#walked = true
      this.#pending.clear()
      this.#dependedLater.clear()
    }
  }

  /** What a read depended on, worked out once the read counts: a read waiting for its document waits too. */
  async depended(urlPath: string, at: number, hashes: Hashes): Promise<void> {
    await this.load()

    if (this.#pending.get(urlPath)?.some(wait => wait.at === at)) {
      this.#dependedLater.set(urlPath, { at, hashes })
      return
    }

    const found = typeof hashes === 'function' ? await hashes() : hashes
    const record = this.#records.get(urlPath)

    if (
      record?.at !== at ||
      JSON.stringify(record.depended) === JSON.stringify({ at, hashes: found })
    ) {
      return
    }

    record.depended = { at, hashes: found }
    this.#changed(urlPath)
  }

  #readVia(page: string, source: string, ids: string[], at: number): void {
    const current = this.#held(page)
    const record = this.#records.get(page) ?? (current && baseline(page, current, at))
    const held = record?.via?.[source] ?? []
    const via = [...new Set([...held, ...ids])]

    if (record && via.length > held.length) {
      record.via = { ...record.via, [source]: via }
      this.#records.set(page, record)
      this.#changed(page)
    }
  }

  /** What a link to a block or a heading points at now: its version, or gone; nothing for any other link. */
  #target(from: string, url: string): string | undefined {
    const target = linkTarget(from, url)

    if (!(target?.fragment && /\.(md|markdown|mermaid|mmd)$/i.test(target.path))) {
      return undefined
    }

    const held = this.#held(target.path) ?? []
    const { fragment } = target
    const stripped = fragment.replace(/^user-content-(?=.)/, '')
    // As landing does: the element id first - a slug, or an author's id under the prefix - then the slug.
    const block = fragment.startsWith('^')
      ? held.find(found => found.id === fragment.slice(1))
      : (held.find(
          found =>
            found.slug === fragment ||
            (stripped !== fragment && found.headings?.some(({ id }) => id === stripped)),
        ) ?? held.find(found => found.slug === stripped))

    return block ? versionOf(block) : GONE
  }

  #shownVia(page: string): Map<string, Set<string>> {
    const shown = new Map<string, Set<string>>()

    const walk = (from: string, blocks: Block[], depth: number) => {
      for (const block of depth < INCLUDES_DEEP ? blocks : []) {
        for (const written of includedIn(block.text)) {
          const hash = written.indexOf('#')
          const [target, fragment] =
            hash < 0 ? [written] : [written.slice(0, hash), written.slice(hash + 1)]
          const source = target.startsWith('/')
            ? path.posix.normalize(target.slice(1))
            : path.posix.join(path.posix.dirname(from), target)
          const held = this.#held(source)
          const lines = held && fragment ? section(held, Infinity, fragment) : undefined
          const part =
            held?.filter(
              found =>
                !fragment || (lines && found.lines[0] >= lines[0] && found.lines[1] <= lines[1]),
            ) ?? []

          shown.set(source, new Set([...(shown.get(source) ?? []), ...part.map(({ id }) => id)]))
          walk(source, part, depth + 1)
        }
      }
    }

    walk(page, this.#held(page) ?? [], 0)
    return shown
  }

  #shown(source: string, blocks: Block[]): { source: string; id: string; version: string }[] {
    return blocks.map(block => ({ source, id: block.id, version: versionOf(block) }))
  }

  /** Carry a document's record to where it moved, and every page's record of reading it there too. */
  async rename(from: string, to: string): Promise<void> {
    await this.load()
    const record = this.#records.get(from)

    if (record && !this.#records.has(to)) {
      this.#records.delete(from)
      this.#records.set(to, { ...record, path: to })
      this.#changed(from)
      this.#changed(to)
    }

    for (const [page, other] of this.#records) {
      if (other.via?.[from]) {
        const { [from]: ids, ...rest } = other.via
        other.via = { ...rest, [to]: ids }
        this.#changed(page)
      }
    }
  }

  async forget(urlPath: string, ids: string[]): Promise<void> {
    await this.load()
    const record = this.#records.get(urlPath)
    const current = new Set(this.#held(urlPath)?.map(block => block.id))
    const gone = ids.filter(id => record?.blocks[id] && !current.has(id))

    if (!record || gone.length === 0) {
      return
    }

    for (const id of gone) {
      delete record.blocks[id]
    }

    record.order = record.order.filter(id => !gone.includes(id))
    this.#changed(urlPath)
  }

  flush(): Promise<void> {
    clearTimeout(this.#timer)
    this.#timer = undefined
    const paths = [...this.#dirty]
    this.#dirty.clear()
    this.#writes = this.#writes.then(async () => {
      for (const urlPath of paths) {
        await this.#write(urlPath)
      }
    })
    return this.#writes
  }

  #changed(urlPath: string): void {
    this.#dirty.add(urlPath)
    this.#timer ??= setTimeout(() => void this.flush(), WRITE_MS)

    for (const listener of this.#listeners) {
      listener(urlPath)
    }
  }

  async #write(urlPath: string): Promise<void> {
    const record = this.#records.get(urlPath)
    const file = path.join(this.#dir, `${hash(urlPath)}.json`)

    try {
      await fs.promises.mkdir(this.#dir, { recursive: true })

      if (record) {
        await fs.promises.writeFile(`${file}.tmp`, JSON.stringify(record))
        await fs.promises.rename(`${file}.tmp`, file)
        storeWrote(this.#log, this.#dir, 'reads')
      } else {
        await fs.promises.rm(file, { force: true })
      }
    } catch (error) {
      storeFailed(this.#log, this.#dir, 'reads', error)
    }
  }
}

/** The blocks present when a document is first read: a block absent from them appeared since. */
function baseline(urlPath: string, current: Block[], at: number): ReadRecord {
  return {
    path: urlPath,
    at,
    order: current.map(block => block.id),
    blocks: Object.fromEntries(current.map(block => [block.id, { version: versionOf(block) }])),
  }
}

function merged(record: ReadRecord, current: Block[]): string[] {
  const order = current.map(block => block.id)
  const present = new Set(order)

  for (const [index, id] of record.order.entries()) {
    if (!present.has(id) && record.blocks[id]?.at !== undefined) {
      const before = record.order.slice(0, index).findLast(other => order.includes(other))
      order.splice(before === undefined ? 0 : order.indexOf(before) + 1, 0, id)
    }
  }

  return order
}

function hash(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}
