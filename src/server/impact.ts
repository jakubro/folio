/** What depends on what: the files a document includes or reads data from, and the documents a file reaches. */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Data } from './data.ts'
import { entriesOf } from './embeds.ts'
import { isDocument, renderable, statOf } from './files.ts'
import { includedIn } from './includes.ts'
import type { Model } from './model.ts'
import type { EmbedVersions, ReadRecord } from './reads.ts'
import { fileVersion } from './versions.ts'

export interface Dependency {
  path: string
  how: 'includes' | 'embeds'
}

export interface Dependent {
  source: string
  how: Dependency['how']
}

export interface Upstream extends Dependency {
  at: string
}

/**
 * A document's own reach: the files its includes name and the data files its embeds and queries
 * read, with the version of every query file among them, whose edit can change what they read.
 */
interface Edges {
  hash: string
  heardCount: number
  includes: string[]
  data: string[]
  queries: Record<string, string>
  /** Folders where a file appearing or going moves what the document reads: a missing file's, a pattern's. */
  watched: string[]
}

/** Documents are read in slices this size between turns of the event loop. */
const SLICE = 100
/** Embeds are versioned this many at a time between turns, so requests and watches are heard meanwhile. */
const EMBED_SLICE = 8
const IMPACTS = new WeakMap<Model, Impact>()

/** The one impact of a model, so every caller shares what it has worked out. */
export function impactOf(model: Model, data: Data): Impact {
  let impact = IMPACTS.get(model)

  if (!impact) {
    impact = new Impact(model.root, model, data)
    IMPACTS.set(model, impact)
  }

  return impact
}

/**
 * Kept current in the background: every document's own reach is worked out when its text changes,
 * a slice at a time, and what reaches a file is a walk of that index rather than of the folder.
 */
export class Impact {
  readonly #root: string
  readonly #model: Model
  readonly #data: Data
  readonly #edges = new Map<string, Edges>()
  readonly #includedBy = new Map<string, Set<string>>()
  readonly #readBy = new Map<string, Set<string>>()
  readonly #contents = new Map<string, { state: string; hash: Promise<string | undefined> }>()
  readonly #heardIn = new Map<string, number>()
  readonly #reaching = new Map<string, Promise<void>>()
  #heardCount = 0
  #changes = 1
  #covered = 0
  #refreshing: Promise<void> | undefined

  constructor(root: string, model: Model, data: Data) {
    this.#root = root
    this.#model = model
    this.#data = data
    model.listen(() => {
      this.#changes++
    })
    model.listenFolders(dir => {
      this.#heardIn.set(dir, ++this.#heardCount)
      this.#changes++
    })
  }

  /** Bring the index up to every change heard before the ask. */
  async refresh(): Promise<void> {
    const asked = this.#changes

    while (this.#covered < asked) {
      this.#refreshing ??= this.#data.apart(() =>
        this.#pass().finally(() => {
          this.#refreshing = undefined
        }),
      )
      await this.#data.joined(this.#refreshing)
    }
  }

  /** The files a document includes, at any depth, and the data and query files its embeds read. */
  async dependencies(urlPath: string): Promise<Dependency[]> {
    const found = new Map<string, Dependency['how']>()
    const documents = [urlPath]

    for (let next = documents.shift(); next !== undefined; next = documents.shift()) {
      await this.#current(next)
      const edges = this.#edges.get(next)

      for (const included of edges?.includes ?? []) {
        if (!found.has(included) && included !== urlPath) {
          found.set(included, 'includes')
          documents.push(included)
        }
      }

      for (const read of edges?.data ?? []) {
        if (!found.has(read)) {
          found.set(read, 'embeds')
        }
      }
    }

    return [...found]
      .filter(([depended]) => fs.existsSync(path.join(this.#root, depended)))
      .map(([depended, how]) => ({ path: depended, how }))
  }

  /** The documents a file reaches: directly, or through documents including one that does. */
  async dependents(urlPath: string): Promise<Dependent[]> {
    await this.refresh()
    const found = new Map<string, Dependency['how']>()
    const reached: Dependent[] = [
      ...[...(this.#readBy.get(urlPath) ?? [])].map(source => ({
        source,
        how: 'embeds' as const,
      })),
      ...[...(this.#includedBy.get(urlPath) ?? [])].map(source => ({
        source,
        how: 'includes' as const,
      })),
    ]

    for (let next = reached.shift(); next !== undefined; next = reached.shift()) {
      if (found.has(next.source) || next.source === urlPath) {
        continue
      }

      found.set(next.source, next.how)

      for (const source of this.#includedBy.get(next.source) ?? []) {
        reached.push({ source, how: next.how })
      }
    }

    return [...found]
      .map(([source, how]) => ({ source, how }))
      .sort((a, b) => a.source.localeCompare(b.source))
  }

  /** A file changed since the read at `at` keeps no hash, so the note goes by its change time. */
  async hashes(urlPath: string, at: number): Promise<Record<string, string>> {
    const found: Record<string, string> = {}

    for (const { path: depended } of await this.dependencies(urlPath)) {
      const hash = await this.#content(depended)
      const changed = statOf(path.join(this.#root, depended))

      if (hash !== undefined && changed && changed.ctimeMs <= at) {
        found[depended] = hash
      }
    }

    return found
  }

  /**
   * Files are dated by their change time, not the modification time a restored file brings along.
   * A dependency the read holds no hash of - hashes not kept yet, or none for that file - goes by that time.
   */
  async upstream(urlPath: string, read: Pick<ReadRecord, 'at' | 'depended'>): Promise<Upstream[]> {
    const held = read.depended?.at === read.at ? read.depended.hashes : undefined
    const found: Upstream[] = []

    for (const dependency of await this.dependencies(urlPath)) {
      const stat = statOf(path.join(this.#root, dependency.path))
      const seen = held?.[dependency.path]

      if (
        stat &&
        (seen === undefined
          ? stat.ctimeMs > read.at
          : (await this.#content(dependency.path)) !== seen)
      ) {
        found.push({ ...dependency, at: new Date(stat.ctimeMs).toISOString() })
      }
    }

    return found.sort((a, b) => b.at.localeCompare(a.at))
  }

  async embeds(keys: string[], heldOnly = false): Promise<EmbedVersions> {
    const versions: EmbedVersions = new Map()
    const documents = new Map<string, ReturnType<typeof renderable>>()
    const stamped = new Map<string, string | undefined>()
    const modified = new Map<string, number>()

    const modifiedAt = (file: string) => {
      if (!modified.has(file)) {
        modified.set(file, statOf(file)?.mtimeMs ?? 0)
      }

      return modified.get(file) ?? 0
    }

    for (const [at, key] of keys.entries()) {
      if (at > 0 && at % EMBED_SLICE === 0) {
        await new Promise(resolve => setImmediate(resolve))
      }

      const [from, reference] = key.split('\n')

      if (!documents.has(from)) {
        documents.set(from, renderable(this.#root, from))
      }

      const document = documents.get(from)

      if (document && isDocument(document.kind) && reference !== undefined) {
        const read = await this.#data.reads(document.file, reference, stamped)
        const { files, dirs = [], stamps } = read
        const version = heldOnly
          ? this.#data.heldEmbedVersion(document.file, reference, read)
          : await this.#data.embedVersion(document.file, reference, read)

        if (version === undefined) {
          continue
        }

        const at = Math.max(0, ...files.map(modifiedAt))
        versions.set(key, { version, at, files, dirs, stamps })
      }
    }

    return versions
  }

  /** Any write moves a file's change time, so a file restored with its old modification time is read again. */
  #content(urlPath: string): Promise<string | undefined> {
    const file = path.join(this.#root, urlPath)
    const stat = statOf(file)

    if (!stat?.isFile()) {
      return Promise.resolve(undefined)
    }

    const state = `${stat.ino}-${stat.size}-${stat.mtimeMs}-${stat.ctimeMs}`
    const held = this.#contents.get(urlPath)

    if (held?.state === state) {
      return held.hash
    }

    const hash = new Promise<string | undefined>(resolve => {
      const digest = createHash('sha1')
      fs.createReadStream(file)
        .on('data', chunk => digest.update(chunk))
        .on('end', () => resolve(digest.digest('hex')))
        .on('error', () => resolve(undefined))
    })
    this.#contents.set(urlPath, { state, hash })
    return hash
  }

  async #pass(): Promise<void> {
    const changes = this.#changes
    await this.#index()
    this.#covered = changes
  }

  async #index(): Promise<void> {
    const paths = this.#model.paths()
    const present = new Set(paths)

    for (let start = 0; start < paths.length; start += SLICE) {
      await new Promise(resolve => setImmediate(resolve))

      for (const urlPath of paths.slice(start, start + SLICE)) {
        await this.#current(urlPath)
      }
    }

    for (const urlPath of [...this.#edges.keys()]) {
      if (!present.has(urlPath)) {
        this.#set(urlPath, undefined)
      }
    }
  }

  #current(urlPath: string): Promise<void> {
    const hash = this.#model.hashOf(urlPath)
    const held = this.#edges.get(urlPath)

    if (hash === undefined) {
      this.#set(urlPath, undefined)
      return Promise.resolve()
    }

    if (
      held?.hash === hash &&
      current(this.#root, held.queries) &&
      !held.watched.some(dir => (this.#heardIn.get(dir) ?? 0) > held.heardCount)
    ) {
      return Promise.resolve()
    }

    const key = `${urlPath}\0${hash}\0${this.#heardCount}`
    let reaching = this.#reaching.get(key)

    if (!reaching) {
      reaching = this.#reach(urlPath, hash, this.#heardCount)
        .then(edges => this.#set(urlPath, edges))
        .finally(() => this.#reaching.delete(key))
      this.#reaching.set(key, reaching)
    }

    return reaching
  }

  async #reach(urlPath: string, hash: string, heardCount: number): Promise<Edges> {
    const blocks = this.#model.held(urlPath) ?? []
    const texts = blocks.map(block => block.text)
    const includes = new Set<string>()

    for (const text of texts) {
      for (const written of includedIn(text)) {
        const hash = written.indexOf('#')
        const target = within(urlPath, hash < 0 ? written : written.slice(0, hash))

        if (target) {
          includes.add(target)
        }
      }
    }

    const references = blocks.flatMap(block => entriesOf(block))
    const sqls = blocks.some(block => block.queries)
      ? this.#data.documentQueries(path.join(this.#root, urlPath)).map(({ sql }) => sql)
      : []
    const { files, missing, walked } =
      references.length + sqls.length > 0
        ? await this.#data
            .reachOf(path.join(this.#root, urlPath), references, sqls)
            .catch(() => ({ files: [], missing: [], walked: [] }))
        : { files: [], missing: [], walked: [] }
    const data = [...files, ...missing]
    const queries = Object.fromEntries(
      data
        .filter(file => file.endsWith('.sql'))
        .map(file => [file, fileVersion(path.join(this.#root, file)) ?? '']),
    )

    const watched = [
      ...new Set([
        ...walked,
        ...missing.flatMap(file => folders(path.dirname(path.join(this.#root, file)))),
      ]),
    ]

    return { hash, heardCount, includes: [...includes], data, queries, watched }
  }

  #set(urlPath: string, edges: Edges | undefined): void {
    const held = this.#edges.get(urlPath)

    for (const target of held?.includes ?? []) {
      this.#includedBy.get(target)?.delete(urlPath)
    }

    for (const target of held?.data ?? []) {
      this.#readBy.get(target)?.delete(urlPath)
    }

    if (!edges) {
      this.#edges.delete(urlPath)
      return
    }

    this.#edges.set(urlPath, edges)

    for (const target of edges.includes) {
      this.#includedBy.set(target, (this.#includedBy.get(target) ?? new Set()).add(urlPath))
    }

    for (const target of edges.data) {
      this.#readBy.set(target, (this.#readBy.get(target) ?? new Set()).add(urlPath))
    }
  }
}

/** An include's path, relative to the document or, starting with a slash, to the folder. */
function within(from: string, written: string): string | undefined {
  if (!written) {
    return undefined
  }

  const target = written.startsWith('/')
    ? path.posix.normalize(written.slice(1))
    : path.posix.join(path.posix.dirname(from), written)

  return target.startsWith('../') || target === '..' ? undefined : target
}

function current(root: string, queries: Record<string, string>): boolean {
  return Object.entries(queries).every(
    ([file, version]) => (fileVersion(path.join(root, file)) ?? '') === version,
  )
}

/** A folder and, while it is missing, each one above it up to the first there, so its making is heard. */
function folders(dir: string): string[] {
  const found = [dir]

  for (let at = dir; !fs.existsSync(at) && path.dirname(at) !== at; at = path.dirname(at)) {
    found.push(path.dirname(at))
  }

  return found
}
