/** History of a document: its git history merged with the saves Folio keeps, and the results each embed showed. */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import zlib from 'node:zlib'
import { type Block, type Part, versionOf } from './blocks.ts'
import type { Embedded } from './data.ts'
import { isInside } from './files.ts'
import { type Commit, commits, gitText, repositoryOf, tracked } from './git.ts'
import type { Log } from './http.ts'
import { storeFailed, storeWrote } from './store.ts'
import { writers } from './writers.ts'

export interface Version {
  /** The git blob id of the version's text, whichever way it was seen. */
  id: string
  /** When it was first seen: saved, committed, or the file's own time. */
  at: number
  seen: ('saved' | 'committed' | 'file')[]
  by?: string
  removed?: boolean
}

interface Save {
  at: number
  id: string
  removed?: boolean
  /** The text Folio kept when it first knew the document, which says nothing of when it was made. */
  first?: boolean
  /** The file's birth when it is later than the time a save keeps, as a copy's is. */
  born?: number
}

interface Head {
  /** Each stay at a place the document left, from when it began there to when it left. */
  eras: Era[]
  since?: number
}

interface Era {
  place: string
  from?: number
  until?: number
}

export interface Paired {
  status: 'same' | 'changed' | 'added' | 'removed'
  kind: string
  before?: string
  after?: string
}

export interface BlockVersion {
  /** The document version it was read from, and when that version was first seen. */
  version: string
  at: number
  /** Absent where the block was not in the document. */
  text?: string
}

export interface Splitter {
  split(text: string, kind: 'markdown' | 'mermaid', previous?: Block[]): Promise<Block[]>
  identify(parts: Part[], previous: Block[]): Promise<Block[]>
}

interface ValueLog {
  from: string
  reference: string
  results: ValueResult[]
}

interface Kept {
  size: number
  count: number
  last?: string
}

export interface ValueResult {
  at: number
  /** A scalar as shown, or a table as its columns, its first rows and how many it had. */
  value?: unknown
  table?: { columns: string[]; rows: unknown[][]; total: number }
  error?: string
}

const DAY_MS = 86_400_000
const KEEP_EVERY_MS = 30 * DAY_MS
const VALUE_ROWS = 200
const VALUES_KEPT = 1000
export const BLOCK_VERSIONS = 200
const COMPARED = 2000
const LOG = 'saves.log'
const PER_DOCUMENT = 500
const TOTAL_BYTES = 512 * 1024 * 1024
const REMOVED = '0'.repeat(40)
const NO_HEAD: Head = { eras: [] }
const gzip = promisify(zlib.gzip)
const gunzip = promisify(zlib.gunzip)

export class History {
  readonly #root: string
  readonly #dir: string
  readonly #log: Log
  readonly #splitter: Splitter
  readonly #budget: number
  readonly #compared = new Map<string, Paired[]>()
  readonly #parsed = new Map<string, Promise<Part[] | undefined>>()
  readonly #matched = new Map<string, Promise<Block[] | undefined>>()
  readonly #lines = new Map<string, number>()
  readonly #trackedFiles = new Map<string, Promise<Set<string>>>()
  readonly #kept = new Map<string, Kept>()
  #writes = Promise.resolve()

  /** `budget` bounds the bytes of text kept for all documents together. */
  constructor(root: string, store: string, log: Log, splitter: Splitter, budget = TOTAL_BYTES) {
    this.#root = root
    this.#dir = path.join(store, 'history')
    this.#log = log
    this.#splitter = splitter
    this.#budget = budget
  }

  /** Keep a document's new text; each save older than 30 days is thinned to the last of its day. */
  saved(urlPath: string, text: string, at = Date.now(), born?: number): Promise<void> {
    return this.#queue(() => this.#store(urlPath, text, at, false, born))
  }

  removed(urlPath: string, at = Date.now()): Promise<void> {
    return this.#queue(async () => {
      await this.#append(urlPath, { at, id: REMOVED, removed: true })
      this.#lines.delete(urlPath)
    })
  }

  /** Newest first. */
  async versions(urlPath: string): Promise<Version[]> {
    const file = this.#file(urlPath)

    if (!file) {
      return []
    }

    const log = await readLog(this.#folder(urlPath))
    const saves = log?.saves ?? []
    const events: Version[] = saves.map(({ at, id, removed }) => ({
      id,
      at,
      seen: ['saved'],
      ...(removed && { removed }),
    }))

    // git times a commit to the second.
    // A commit holding a save of that second comes right after it, so the two are one version.
    // Any other commit opens its second, before the saves made later in it.
    for (const commit of await this.#commits(file, log ?? NO_HEAD)) {
      const saved = saves.find(
        ({ id, at }) => id === commit.blob && at >= commit.at && at < commit.at + 1000,
      )

      events.push({
        id: commit.blob,
        at: saved ? saved.at + 0.5 : commit.at,
        seen: ['committed'],
        by: commit.by,
        ...(commit.blob === REMOVED && { removed: true }),
      })
    }

    const now = await writers.settled(file)

    // What is on disk is the newest version, whatever the clocks say.
    if (now !== undefined) {
      const newest = Math.max(now.at, ...events.map(({ at }) => at))
      events.push({ id: blobId(now.text), at: newest, seen: ['file'] })
    }

    return collapse(events).reverse()
  }

  async text(urlPath: string, id: string): Promise<string | undefined> {
    if (!/^[0-9a-f]{40}$/.test(id) || id === REMOVED) {
      return undefined
    }

    const saved = await fs.promises
      .readFile(path.join(this.#folder(urlPath), `${id}.gz`))
      .then(async bytes => (await gunzip(bytes)).toString('utf8'))
      .catch(() => undefined)

    if (saved !== undefined) {
      return saved
    }

    const file = this.#file(urlPath)

    if (!file) {
      return undefined
    }

    const now = (await writers.settled(file))?.text

    if (now !== undefined && blobId(now) === id) {
      return now
    }

    // Only a blob git lists for this file or a place it moved from, so no other file's text is read through it.
    const head = (await readLog(this.#folder(urlPath))) ?? NO_HEAD

    for (const { file: at, from, until } of [{ file }, ...this.#places(head)]) {
      const own = (await commits(at, this.#root)).filter(
        commit => commit.at > (from ?? head.since ?? -1) && commit.at <= (until ?? Infinity),
      )

      if (own.some(commit => commit.blob === id)) {
        return gitText(at, id)
      }
    }

    return undefined
  }

  async movedTo(urlPath: string): Promise<string | undefined> {
    const documents = path.join(this.#dir, 'documents')
    let latest: { path: string; at: number } | undefined

    for (const name of await fs.promises.readdir(documents).catch(() => [])) {
      const log = await readLog(path.join(documents, name))
      const at = Math.max(-1, ...(log?.saves ?? []).map(save => save.at))

      const was = log?.eras.some(({ place }) => place === urlPath) && log.path !== urlPath

      if (log && was && (!latest || at > latest.at)) {
        latest = { path: log.path, at }
      }
    }

    return latest?.path
  }

  /**
   * Carry a document's history to where it moved: its saves, the results its embeds showed, and the
   * place it was, whose commits stay part of it.
   */
  rename(from: string, to: string, at = Date.now()): Promise<void> {
    return this.#queue(async () => {
      const [old, held] = await Promise.all([
        readLog(this.#folder(from)),
        readLog(this.#folder(to)),
      ])
      // Back at a place it left, its stays there are kept as they were, and whatever lived there since is not it.
      const back = old?.eras.some(({ place }) => place === to) === true
      const there = back ? undefined : held
      const saves = [...(old?.saves ?? []).filter(save => !save.removed), ...(there?.saves ?? [])]
        .sort((a, b) => a.at - b.at)
        .filter(
          (save, index, all) =>
            index === 0 || save.at !== all[index - 1].at || save.id !== all[index - 1].id,
        )
      const left: Era = {
        place: from,
        ...(old?.since !== undefined && { from: old.since }),
        until: at,
      }
      const eras = [...(there?.eras ?? []), ...(old?.eras ?? []), left].filter(
        era => back || era.place !== to,
      )
      const source = this.#folder(from)
      const target = this.#folder(to)

      await fs.promises.mkdir(target, { recursive: true })

      for (const name of await fs.promises.readdir(source).catch(() => [])) {
        if (name.endsWith('.gz')) {
          await fs.promises.rename(path.join(source, name), path.join(target, name))
        }
      }

      await this.#write(to, saves, { eras, since: back ? at : held?.since })
      await fs.promises.rm(source, { recursive: true, force: true })
      // What is made at the old place later is another document, its history starting then.
      await this.#write(from, [], { eras: [], since: at })
      this.#lines.delete(from)

      const values = path.join(this.#dir, 'values', hash(from))
      const moved = path.join(this.#dir, 'values', hash(to))

      for (const name of await fs.promises.readdir(values).catch(() => [])) {
        const log = await readValues(path.join(values, name))

        if (log) {
          await fs.promises.mkdir(moved, { recursive: true })
          await writeValues(path.join(moved, name), to, log.reference, log.results)
        }

        this.#kept.delete(path.join(values, name))
        this.#kept.delete(path.join(moved, name))
      }

      await fs.promises.rm(values, { recursive: true, force: true })
    })
  }

  /** Two versions' blocks side by side, paired by identity as the model pairs them across an edit. */
  async compare(urlPath: string, from: string, to: string): Promise<Paired[] | undefined> {
    // Versions never change, so a comparison made once holds for every later digest and page.
    const key = `${urlPath}\0${from}\0${to}`
    const held = this.#compared.get(key)

    if (held) {
      return held
    }

    const pairs = await this.#compare(urlPath, from, to)

    if (pairs) {
      if (this.#compared.size >= COMPARED) {
        this.#compared.delete(this.#compared.keys().next().value as string)
      }

      this.#compared.set(key, pairs)
    }

    return pairs
  }

  async #compare(urlPath: string, from: string, to: string): Promise<Paired[] | undefined> {
    const [before, after] = await Promise.all([this.text(urlPath, from), this.text(urlPath, to)])

    if (before === undefined || after === undefined) {
      return undefined
    }

    const kind = kindOf(urlPath)
    const left = await this.#splitter.split(before, kind)
    const right = await this.#splitter.split(after, kind, left)
    const kept = new Set(right.map(block => block.id))
    const pairs: Paired[] = []
    let next = 0
    // A removed block follows the block it came after, or opens the list when nothing did.
    const flush = () => {
      for (; next < left.length && !kept.has(left[next].id); next++) {
        pairs.push({ status: 'removed', kind: left[next].kind, before: left[next].text })
      }
    }

    flush()

    for (const block of right) {
      const was = left.find(other => other.id === block.id)

      pairs.push(
        was
          ? {
              status: versionOf(was) === versionOf(block) ? 'same' : 'changed',
              kind: block.kind,
              before: was.text,
              after: block.text,
            }
          : { status: 'added', kind: block.kind, after: block.text },
      )

      if (was) {
        next = Math.max(next, left.indexOf(was) + 1)
        flush()
      }
    }

    return pairs
  }

  /**
   * Each text a block had, newest first. Identity is followed backwards from the model's blocks, so
   * the id asked for is the id the page shows; only the newest 200 versions are read.
   */
  async block(urlPath: string, id: string, current: Block[]): Promise<BlockVersion[]> {
    const found: BlockVersion[] = []

    for (const { version, blocks } of await this.#chain(urlPath, current)) {
      const block = blocks.find(other => other.id === id)
      const last = found.at(-1)

      if (!last || last.text !== block?.text) {
        found.push({ version: version.id, at: version.at, ...(block && { text: block.text }) })
      } else {
        Object.assign(last, { version: version.id, at: version.at })
      }
    }

    return found
  }

  /** Work out a document's block history before it is asked for; never rejects, a failure is logged. */
  prepare(urlPath: string, current: Block[]): Promise<void> {
    return this.#chain(urlPath, current).then(
      () => undefined,
      (error: Error) => this.#log(`history: ${error.message}`),
    )
  }

  /** Keep a result an embed showed, when it differs from the one before. */
  value(from: string, reference: string, embedded: Embedded, at = Date.now()): Promise<void> {
    const result = resultOf(embedded, at)
    const print = printOf(result)

    return this.#queue(async () => {
      const file = this.#valueFile(from, reference)
      let kept = this.#kept.get(file) ?? (await this.#open(file))

      if (kept?.last === print) {
        this.#kept.set(file, kept)
        return false
      }

      if (kept && (await fs.promises.stat(file).catch(() => undefined))?.size !== kept.size) {
        kept = await this.#open(file)

        if (kept?.last === print) {
          this.#kept.set(file, kept)
          return false
        }
      }

      if (kept) {
        const line = `\n${JSON.stringify(result)}`

        await fs.promises.appendFile(file, line)
        kept = { size: kept.size + Buffer.byteLength(line), count: kept.count + 1, last: print }
      } else {
        await fs.promises.mkdir(path.dirname(file), { recursive: true })
        kept = { size: await writeValues(file, from, reference, [result]), count: 1, last: print }
      }

      this.#kept.set(file, kept.count > 2 * VALUES_KEPT ? await cut(file, kept) : kept)
    })
  }

  async values(from: string, reference: string): Promise<ValueResult[]> {
    return (await readValues(this.#valueFile(from, reference)))?.results ?? []
  }

  async references(from: string): Promise<string[]> {
    const dir = path.join(this.#dir, 'values', hash(from))
    const found: string[] = []

    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      const header = await headerOf(path.join(dir, name))

      if (header?.reference !== undefined) {
        found.push(header.reference)
      }
    }

    return found.sort()
  }

  /**
   * Thin every document's saves: older than 30 days the last of each day, at most 500 a document,
   * and, past the budget of kept text in all, the oldest saves of any document but its newest.
   */
  async sweep(now = Date.now()): Promise<void> {
    const documents = path.join(this.#dir, 'documents')
    const held: { urlPath: string; saves: Save[]; sizes: Map<string, number>; head: Head }[] = []

    for (const name of await fs.promises.readdir(documents).catch(() => [])) {
      const dir = path.join(documents, name)
      const log = await readLog(dir)

      if (log) {
        const sizes = new Map<string, number>()

        for (const file of await fs.promises.readdir(dir)) {
          if (file.endsWith('.gz')) {
            sizes.set(file.slice(0, -3), (await fs.promises.stat(path.join(dir, file))).size)
          }
        }

        held.push({ urlPath: log.path, saves: bounded(log.saves, now), sizes, head: log })

        if (held.at(-1)?.saves.length !== log.saves.length) {
          await this.#queue(() => this.#write(log.path, bounded(log.saves, now), log))
        }
      }
    }

    const kept = (saves: Save[], sizes: Map<string, number>) =>
      [...new Set(saves.map(({ id }) => id))].reduce((sum, id) => sum + (sizes.get(id) ?? 0), 0)
    let total = held.reduce((sum, { saves, sizes }) => sum + kept(saves, sizes), 0)
    const oldest = held
      .flatMap(document => document.saves.slice(0, -1).map(save => ({ document, save })))
      .sort((a, b) => a.save.at - b.save.at)
    const touched = new Set<(typeof held)[number]>()

    for (const { document, save } of oldest) {
      if (total <= this.#budget) {
        break
      }

      const before = kept(document.saves, document.sizes)
      document.saves = document.saves.filter(other => other !== save)
      total -= before - kept(document.saves, document.sizes)
      touched.add(document)
    }

    for (const { urlPath, saves, head } of touched) {
      await this.#queue(() => this.#write(urlPath, saves, head))
    }
  }

  /**
   * Keep the text a document had when Folio first knew it, unless git tracks it or Folio already
   * keeps its saves: queued before any later save, so an edit soon after start never replaces it.
   */
  firstSeen(urlPath: string, text: string, at: number, born?: number): Promise<void> {
    const file = path.join(this.#root, urlPath)

    return this.#queue(async () => {
      if ((await this.#saves(urlPath)).length > 0 || (await this.#tracked(file))) {
        return false
      }

      await this.#store(urlPath, text, at, true, born)
    })
  }

  /** The birth each save recorded, by its id and time. */
  async births(urlPath: string): Promise<Map<string, number>> {
    return new Map(
      (await this.#saves(urlPath)).flatMap(({ id, at, born }) =>
        born === undefined ? [] : [[`${id}\0${at}`, born] as const],
      ),
    )
  }

  async firstKnown(urlPath: string): Promise<{ id: string; at: number } | undefined> {
    const first = (await this.#saves(urlPath)).find(save => save.first)
    return first && { id: first.id, at: first.at }
  }

  async lastDigest(): Promise<number | undefined> {
    return (await readJson<{ last: number }>(path.join(this.#dir, 'digest.json')))?.last
  }

  /** Record that the reader saw a digest ending at `to`: never later than now, never moving back. */
  markDigest(to: number, now = Date.now()): Promise<void> {
    const file = path.join(this.#dir, 'digest.json')

    return this.#queue(async () => {
      const last = Math.max(Math.min(to, now), (await this.lastDigest()) ?? 0)

      await fs.promises.mkdir(this.#dir, { recursive: true })
      await writeAtomic(file, JSON.stringify({ last }))
    })
  }

  /** The documents Folio saw saved or removed in a period, in milliseconds. */
  async savedIn(from: number, to: number): Promise<string[]> {
    const dir = path.join(this.#dir, 'documents')
    const found: string[] = []

    for (const name of await fs.promises.readdir(dir).catch(() => [])) {
      const log = await readLog(path.join(dir, name))

      if (log?.saves.some(({ at }) => from < at && at <= to)) {
        found.push(log.path)
      }
    }

    return found
  }

  async allValues(): Promise<ValueLog[]> {
    const dir = path.join(this.#dir, 'values')
    const found: ValueLog[] = []

    for (const folder of await fs.promises.readdir(dir).catch(() => [])) {
      for (const name of await fs.promises.readdir(path.join(dir, folder)).catch(() => [])) {
        const log = await readValues(path.join(dir, folder, name))

        if (log) {
          found.push(log)
        }
      }
    }

    return found
  }

  /**
   * Kept by version and the blocks it was matched against, so later asks read them back; on the first
   * miss every older version is parsed at once, and only the matching runs one version after another.
   */
  async #chain(
    urlPath: string,
    current: Block[],
  ): Promise<{ version: Version; blocks: Block[] }[]> {
    const kind = kindOf(urlPath)
    const versions = (await this.versions(urlPath))
      .slice(0, BLOCK_VERSIONS)
      .filter(version => !version.removed)
    const chain: { version: Version; blocks: Block[] }[] = []
    let newer = current.map(slim)
    let parts: Promise<Part[] | undefined>[] | undefined

    for (const [index, version] of versions.entries()) {
      const previous = newer
      const blocks = await kept(
        this.#matched,
        `${urlPath}\0${version.id}\0${fingerprint(previous)}`,
        () => {
          parts ??= versions.map((other, at) =>
            at < index ? Promise.resolve(undefined) : this.#parse(urlPath, other.id, kind),
          )
          return parts[index].then(
            async found => found && (await this.#splitter.identify(found, previous)).map(slim),
          )
        },
      )

      if (blocks) {
        chain.push({ version, blocks })
        newer = blocks
      }
    }

    return chain
  }

  #parse(urlPath: string, id: string, kind: 'markdown' | 'mermaid'): Promise<Part[] | undefined> {
    return kept(this.#parsed, `${urlPath}\0${id}`, async () => {
      const text = await this.text(urlPath, id)
      return text === undefined
        ? undefined
        : (await this.#splitter.split(text, kind)).map(block => ({
            kind: block.kind,
            lines: block.lines,
            text: block.text,
          }))
    })
  }

  async #saves(urlPath: string): Promise<Save[]> {
    return (await readLog(this.#folder(urlPath)))?.saves ?? []
  }

  /**
   * A save is one line added to the document's log; the log is written whole only when it has grown
   * to twice what a document keeps, or by the daily sweep.
   */
  async #append(urlPath: string, save: Save): Promise<void> {
    const log = path.join(this.#folder(urlPath), LOG)
    const line = `${JSON.stringify(save)}\n`

    if (!fs.existsSync(log)) {
      await fs.promises.writeFile(log, `${JSON.stringify({ path: urlPath })}\n${line}`)
      this.#lines.set(urlPath, 1)
      return
    }

    await fs.promises.appendFile(log, line)
    const lines = (this.#lines.get(urlPath) ?? (await this.#saves(urlPath)).length - 1) + 1
    this.#lines.set(urlPath, lines)

    if (lines > 2 * PER_DOCUMENT) {
      const log = await readLog(this.#folder(urlPath))
      await this.#write(urlPath, bounded(log?.saves ?? [], save.at), log ?? NO_HEAD)
    }
  }

  async #write(urlPath: string, saves: Save[], { eras, since }: Head): Promise<void> {
    const dir = this.#folder(urlPath)
    const kept = new Set(saves.map(({ id }) => `${id}.gz`))
    const head = {
      path: urlPath,
      ...(eras.length > 0 && { eras }),
      ...(since !== undefined && { since }),
    }
    const lines = [head, ...saves].map(line => `${JSON.stringify(line)}\n`)

    await fs.promises.mkdir(dir, { recursive: true })
    await writeAtomic(path.join(dir, LOG), lines.join(''))
    this.#lines.set(urlPath, saves.length)

    for (const name of await fs.promises.readdir(dir)) {
      if (name.endsWith('.gz') && !kept.has(name)) {
        await fs.promises.rm(path.join(dir, name), { force: true })
      }
    }
  }

  async #store(
    urlPath: string,
    text: string,
    at: number,
    first = false,
    born?: number,
  ): Promise<void> {
    const id = blobId(text)
    const dir = this.#folder(urlPath)
    const file = path.join(dir, `${id}.gz`)

    await fs.promises.mkdir(dir, { recursive: true })

    if (!fs.existsSync(file)) {
      await fs.promises.writeFile(file, await gzip(text))
    }

    await this.#append(urlPath, {
      at,
      id,
      ...(first && { first }),
      ...(born !== undefined && born > at && { born }),
    })
  }

  /** Each repository's tracked files are listed once, the first time a file in it is asked about. */
  async #tracked(file: string): Promise<boolean> {
    const repository = await repositoryOf(path.dirname(file), this.#root)

    if (!repository) {
      return false
    }

    let files = this.#trackedFiles.get(repository)

    if (!files) {
      files = tracked(repository)
      this.#trackedFiles.set(repository, files)
    }

    return (await files).has(file)
  }

  /** Work answering false wrote nothing, so it says nothing of whether the store can be written again. */
  #queue(work: () => Promise<unknown>): Promise<void> {
    this.#writes = this.#writes.then(work).then(
      wrote => {
        if (wrote !== false) {
          storeWrote(this.#log, this.#dir, 'history')
        }
      },
      (error: unknown) => storeFailed(this.#log, this.#dir, 'history', error),
    )
    return this.#writes
  }

  /** The document's own file, through any symlink, or where it was: never a file outside the folder. */
  #file(urlPath: string): string | undefined {
    const file = path.join(this.#root, urlPath)

    try {
      fs.lstatSync(file)
    } catch {
      let dir = path.dirname(file)

      while (!fs.existsSync(dir)) {
        dir = path.dirname(dir)
      }

      return isInside(this.#root, fs.realpathSync(dir)) ? file : undefined
    }

    try {
      const real = fs.realpathSync(file)
      return isInside(this.#root, real) ? real : undefined
    } catch {
      return undefined
    }
  }

  async #commits(file: string, head: Head): Promise<Commit[]> {
    const own = (await commits(file, this.#root)).filter(({ at }) => at > (head.since ?? -1))
    const first = Math.min(...own.filter(({ blob }) => blob !== REMOVED).map(({ at }) => at))
    // After a move away, the commit removing the old file from here is the move, not this document's.
    const found =
      head.since === undefined ? own : own.filter(({ blob, at }) => blob !== REMOVED || at > first)

    // The commit removing it from a place it moved from is the move, not the document's end.
    for (const { file: place, from, until } of this.#places(head)) {
      found.push(
        ...(await commits(place, this.#root)).filter(
          ({ blob, at }) => blob !== REMOVED && at > from && at <= until,
        ),
      )
    }

    return found
  }

  #places({ eras }: Head): { file: string; from: number; until: number }[] {
    return eras.flatMap(({ place, from, until }) => {
      const file = path.join(this.#root, place)
      return isInside(this.#root, file)
        ? [{ file, from: from ?? -1, until: until ?? Number.POSITIVE_INFINITY }]
        : []
    })
  }

  #folder(urlPath: string): string {
    return path.join(this.#dir, 'documents', hash(urlPath))
  }

  async #open(file: string): Promise<Kept | undefined> {
    const bytes = await fs.promises.readFile(file).catch(() => undefined)

    if (!bytes) {
      return undefined
    }

    const breaks = breaksOf(bytes)
    const header = parseLine(bytes.toString('utf8', 0, breaks[0] ?? bytes.length))

    if (header?.reference === undefined) {
      return undefined
    }

    if (header.results) {
      const log = (await readValues(file)) as ValueLog
      const size = await writeValues(file, log.from, log.reference, log.results)

      return { size, count: log.results.length, last: lastPrint(log.results) }
    }

    let last: string | undefined

    for (let at = breaks.length - 1; at >= 0 && last === undefined; at--) {
      const result = parseLine<ValueResult>(
        bytes.toString('utf8', breaks[at] + 1, breaks[at + 1] ?? bytes.length),
      )

      last = result?.at === undefined ? undefined : printOf(result)
    }

    return { size: bytes.length, count: breaks.length, last }
  }

  #valueFile(from: string, reference: string): string {
    return path.join(this.#dir, 'values', hash(from), `${hash(reference)}.json`)
  }
}

/** Kept or made under `key`, least recent out first; a failure or nothing found is not kept. */
function kept<T>(
  held: Map<string, Promise<T | undefined>>,
  key: string,
  make: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const found = held.get(key) ?? make()
  const drop = () => {
    if (held.get(key) === found) {
      held.delete(key)
    }
  }

  held.delete(key)
  held.set(key, found)
  found.then(value => value === undefined && drop(), drop)

  if (held.size > BLOCK_VERSIONS) {
    held.delete(held.keys().next().value as string)
  }

  return found
}

/** Matching reads a block's id, kind and text alone. */
function slim({ id, kind, lines, text }: Block): Block {
  return { id, kind, lines, text }
}

const FINGERPRINTS = new WeakMap<Block[], string>()

function fingerprint(blocks: Block[]): string {
  let found = FINGERPRINTS.get(blocks)

  if (found === undefined) {
    const hash = createHash('sha1')

    for (const { id, kind, text } of blocks) {
      hash.update(`${id}\0${kind}\0${text}\0`)
    }

    found = hash.digest('hex')
    FINGERPRINTS.set(blocks, found)
  }

  return found
}

function kindOf(urlPath: string): 'markdown' | 'mermaid' {
  return /\.(mermaid|mmd)$/i.test(urlPath) ? 'mermaid' : 'markdown'
}

/** The id git gives a text as a blob, so a save and a commit of the same text are one version. */
export function blobId(text: string): string {
  const bytes = Buffer.from(text, 'utf8')
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
}

/** In time order, a version seen again at once - saved, then committed minutes later - is one version. */
function collapse(events: Version[]): Version[] {
  const merged: Version[] = []

  for (const event of events.sort((a, b) => a.at - b.at)) {
    const last = merged.at(-1)

    if (last?.id === event.id) {
      last.seen = [...new Set([...last.seen, ...event.seen])]
      last.by ??= event.by
    } else {
      merged.push({ ...event })
    }
  }

  return merged
}

function bounded(saves: Save[], now: number): Save[] {
  return thin(saves, now).slice(-PER_DOCUMENT)
}

/** A document's log: its path, then one save a line; a line cut short by a crash is skipped. */
async function readLog(dir: string): Promise<({ path: string; saves: Save[] } & Head) | undefined> {
  const text = await fs.promises.readFile(path.join(dir, LOG), 'utf8').catch(() => undefined)
  const [head, ...lines] = (text ?? '').split('\n').filter(Boolean)
  const parse = (line: string) => {
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  }
  const header = head && parse(head)

  return header?.path === undefined
    ? undefined
    : {
        path: header.path,
        saves: lines.map(parse).filter(save => save?.id !== undefined),
        eras: header.eras ?? erasOf(header),
        ...(header.since !== undefined && { since: header.since }),
      }
}

/** The places a log kept before stays were listed, one stay at each. */
function erasOf({ was = [] }: { was?: string[] }): Era[] {
  return was.map(place => ({ place }))
}

function thin(saves: Save[], now: number): Save[] {
  const lastOfDay = new Map<string, Save>()

  for (const save of saves) {
    if (now - save.at > KEEP_EVERY_MS) {
      lastOfDay.set(new Date(save.at).toDateString(), save)
    }
  }

  const old = new Set(lastOfDay.values())
  return saves.filter(save => now - save.at <= KEEP_EVERY_MS || old.has(save))
}

function resultOf(embedded: Embedded, at: number): ValueResult {
  if (embedded.error) {
    return { at, error: embedded.error }
  }

  if (embedded.grid) {
    const { columns, rows, total } = embedded.grid
    return {
      at,
      table: {
        columns: columns.map(({ name }) => name),
        rows: rows.slice(0, VALUE_ROWS),
        total: total ?? rows.length,
      },
    }
  }

  return { at, value: embedded.value }
}

function printOf(result: ValueResult): string {
  const { at: _, ...shown } = result
  return createHash('sha1').update(JSON.stringify(shown)).digest('hex')
}

function lastPrint(results: (ValueResult | undefined)[]): string | undefined {
  const last = results.findLast(result => result !== undefined)
  return last && printOf(last)
}

function parseLine<T = Partial<ValueLog> & Partial<ValueResult>>(line: string): T | undefined {
  try {
    return JSON.parse(line) as T
  } catch {
    return undefined
  }
}

/**
 * A log has no trailing newline - each result's own leads it.
 * A header carrying `results` is an earlier build's file.
 */
async function readValues(file: string): Promise<ValueLog | undefined> {
  const text = await fs.promises.readFile(file, 'utf8').catch(() => undefined)
  const [head, ...lines] = (text ?? '').split('\n')
  const header = parseLine(head)

  if (header?.from === undefined || header.reference === undefined) {
    return undefined
  }

  const added = lines.flatMap(line => {
    const result = parseLine<ValueResult>(line)
    return result?.at === undefined ? [] : [result]
  })

  return {
    from: header.from,
    reference: header.reference,
    results: [...(header.results ?? []), ...added].slice(-VALUES_KEPT),
  }
}

async function headerOf(file: string): Promise<{ reference?: string } | undefined> {
  const handle = await fs.promises.open(file).catch(() => undefined)
  const chunks: Buffer[] = []

  if (!handle) {
    return undefined
  }

  try {
    for (let at = 0; ; ) {
      const { bytesRead, buffer } = await handle.read(Buffer.alloc(65_536), 0, 65_536, at)
      const end = buffer.subarray(0, bytesRead).indexOf(10)

      chunks.push(buffer.subarray(0, end < 0 ? bytesRead : end))

      if (end >= 0 || bytesRead === 0) {
        break
      }

      at += bytesRead
    }
  } finally {
    await handle.close()
  }

  return parseLine(Buffer.concat(chunks).toString('utf8'))
}

async function writeValues(
  file: string,
  from: string,
  reference: string,
  results: ValueResult[],
): Promise<number> {
  const text = [{ from, reference }, ...results].map(line => JSON.stringify(line)).join('\n')

  await writeAtomic(file, text)
  return Buffer.byteLength(text)
}

async function cut(file: string, kept: Kept): Promise<Kept> {
  const bytes = await fs.promises.readFile(file)
  const breaks = breaksOf(bytes)
  const text = Buffer.concat([
    bytes.subarray(0, breaks[0]),
    bytes.subarray(breaks.at(-VALUES_KEPT)),
  ])

  await writeAtomic(file, text)
  return { size: text.length, count: VALUES_KEPT, last: kept.last }
}

function breaksOf(bytes: Buffer): number[] {
  const found: number[] = []

  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10, at + 1)) {
    found.push(at)
  }

  return found
}

/** A file cut short by a crash reads as absent. */
async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch {
    return undefined
  }
}

async function writeAtomic(file: string, text: string | Buffer): Promise<void> {
  await fs.promises.writeFile(`${file}.tmp`, text)
  await fs.promises.rename(`${file}.tmp`, file)
}

function hash(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}
