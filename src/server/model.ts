/** The folder model: every document as its blocks, kept current by watching the folder, stored outside it. */

import { createHash } from "node:crypto"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import GithubSlugger from "github-slugger"
import { type Block, titleOf, versionOf } from "./blocks.ts"
import { DECLARATION } from "./conventions.ts"
import { guarded } from "./failures.ts"
import {
  isDocument,
  isPruned,
  linkTarget,
  readRegularText,
  renderable,
  renderableFiles,
  statOf,
  subfolders,
} from "./files.ts"
import { History } from "./history.ts"
import type { Log } from "./http.ts"
import type { Instance } from "./includes.ts"
import { type Indexer, IndexerDown } from "./indexer.ts"
import { Reads } from "./reads.ts"
import { storeFailed, storeWrote } from "./store.ts"
import { readTime, writers } from "./writers.ts"

interface Document {
  path: string
  kind: "markdown" | "mermaid"
  hash: string
  blocks: Block[]
  /** When each block that has gone went, by id; the latest few hundred. */
  gone?: Record<string, number>
}

interface Stored extends Document {
  format?: number
}

export interface Backlink {
  source: string
  /** The block holding the link, so following it back lands there. */
  block: string
  context: string
  /** What the link points at when it names a heading or a block, as that part reads. */
  part?: string
  /** The linking document's one h1. */
  title?: string
}

export interface PageBlock {
  id: string
  kind: string
  source: string
  lines: [number, number]
  /** The lines it spans in the page's expanded text. */
  at: [number, number]
  version: string
}

const FORMAT = 19
const DEBOUNCE_MS = 50
const RETRY_MS = 10_000
const EXCERPT = 100
const SWEEP_MS = 86_400_000
const SWEEP_DELAY_MS = 60_000
const GONE_KEPT = 500
const MOVES_KEPT = 10_000
const APART_KEPT = 1000
const MOVE_MS = 10_000

/** Name the folder that keeps a served folder's model, under the user's state directory. */
export function modelStore(root: string, env: NodeJS.ProcessEnv = process.env): string {
  const xdg = env.XDG_STATE_HOME
  const state = xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), ".local", "state")
  return path.join(state, "folio", hash(root))
}

export class Model {
  readonly reads: Reads
  readonly history: History
  readonly root: string
  readonly store: string
  readonly log: Log
  readonly #root: string
  readonly #store: string
  readonly #indexer: Indexer
  readonly #documents = new Map<string, Document>()
  /** The documents held in each folder, by the folder's path on disk. */
  readonly #inFolder = new Map<string, Set<string>>()
  readonly #watches = new Map<string, fs.FSWatcher>()
  /** Folders whose watch heard the folder itself go: one made again under the name needs a new watch. */
  readonly #renewing = new Set<string>()
  readonly #identities = new Map<string, string | undefined>()
  #watchesMoved = 0
  readonly #changed = new Set<string>()
  #work = Promise.resolve()
  #writes = Promise.resolve()
  #marker: Promise<boolean> | undefined
  readonly #listeners = new Set<(changed?: readonly string[]) => void>()
  readonly #folderListeners = new Set<(dir: string) => void>()
  readonly #prepared = new Map<string, { hash: string; blocks: Block[] }>()
  /** Documents of folders the walk leaves out, parsed when a tool asks about them; never part of the model. */
  readonly #apart = new Map<string, Document>()
  readonly #preparing = new Set<string>()
  readonly #incoming = new Map<string, Set<string>>()
  readonly #outgoing = new Map<string, Set<string>>()
  /** The version of each document its last parse failed on, so that text is not parsed again. */
  readonly #failed = new Map<string, string>()
  readonly #parsing = new Map<string, Promise<void>>()
  readonly #unindexed = new Map<string, Document["kind"]>()
  readonly #byHash = new Map<string, Set<string>>()
  readonly #removed = new Map<string, { document: Document; at: number }>()
  #forgetting: NodeJS.Timeout | undefined
  #kept = new Map<string, Document>()
  #unreached: Map<string, Document> | undefined
  readonly #moves = new Map<string, { to: string; at: number }>()
  readonly #madeAt = new Map<string, number>()
  readonly #retryMs: number
  #downUntil = 0
  #timer: NodeJS.Timeout | undefined
  #gathering: Promise<void> = Promise.resolve()
  #retry: NodeJS.Timeout | undefined
  #ready = false
  #sweeping: NodeJS.Timeout | undefined

  constructor(root: string, store: string, indexer: Indexer, log: Log, retryMs = RETRY_MS) {
    this.#root = root
    this.#store = store
    this.#indexer = indexer
    this.log = log
    this.#retryMs = retryMs
    this.root = root
    this.store = store
    this.reads = guarded(
      "read record",
      new Reads(
        store,
        (urlPath) => this.#documents.get(urlPath)?.blocks,
        log,
        (urlPath, id) => this.#documents.get(urlPath)?.gone?.[id],
      ),
    )
    this.history = guarded("history", new History(root, store, log, indexer.beside))
  }

  /** Index the whole folder, reusing what the store holds for files unchanged since, then follow it. */
  start(): Promise<void> {
    return this.#queue(async () => {
      const started = Date.now()
      const stored = await this.#load()
      await this.reads.load()
      this.#kept = new Map([...stored.values()].map((document) => [document.hash, document]))
      this.#unreached = stored.size > 0 ? stored : undefined
      await this.#scan(this.#root, stored)
      this.#kept.clear()
      this.#unreached = undefined

      for (const document of stored.values()) {
        await this.#persist(document.path)
      }

      this.#ready = true
      this.#notify()
      this.#sweep()
      const seconds = ((Date.now() - started) / 1000).toFixed(1)
      this.log(`read ${this.#documents.size} documents in ${seconds} s`, "info")
    })
  }

  close(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    clearTimeout(this.#sweeping)
    clearInterval(this.#sweeping)
    clearTimeout(this.#retry)
    clearTimeout(this.#forgetting)

    for (const watcher of this.#watches.values()) {
      watcher.close()
    }

    this.#watches.clear()
    this.#watchesMoved++
  }

  /** Wait for every document already indexed to be kept in the store. */
  flush(): Promise<void> {
    return this.#writes
  }

  /** A document's blocks, each with its identity, kind, lines and the start of its text. */
  inspect(urlPath: string): object | undefined {
    const document = this.#documents.get(urlPath) ?? this.#apart.get(urlPath)
    const blocks = document?.blocks
    const kind = document?.kind

    if (!blocks || !isDocument(kind)) {
      return undefined
    }

    return {
      path: urlPath,
      kind,
      blocks: blocks.map(({ id, kind: blockKind, lines, text }) => ({
        id,
        kind: blockKind,
        lines,
        text: excerpt(text),
      })),
    }
  }

  /** Parse a document of a dot-folder or `node_modules` now, never into the model; `apart` then answers it. */
  async readApart(urlPath: string): Promise<void> {
    const target = urlPath.split("/").some(isPruned) ? renderable(this.#root, urlPath) : undefined

    if (!target || !isDocument(target.kind)) {
      this.#apart.delete(urlPath)
      return
    }

    const text = readRegularText(target.file)
    const version = hash(text)
    const previous = this.#apart.get(urlPath)

    if (previous?.hash === version) {
      return
    }

    try {
      await this.#blocksFor(urlPath, target.kind, text)
    } catch (error) {
      if (error instanceof IndexerDown) {
        return
      }

      this.log(`model: cannot index ${urlPath}: ${(error as Error).message}`)
      this.#keepApart(
        this.#dated({ path: urlPath, kind: target.kind, hash: version, blocks: [] }, previous),
      )
    }
  }

  /** A document of a folder the walk leaves out, as `readApart` last parsed it. */
  apart(urlPath: string): { hash: string; blocks: Block[] } | undefined {
    return this.#apart.get(urlPath)
  }

  /** The other documents linking to a document. */
  linkedFrom(urlPath: string): string[] {
    return [...(this.#incoming.get(urlPath) ?? [])].filter((source) => source !== urlPath)
  }

  /** Place the blocks of every file an expansion read onto its page; partial while some still parse. */
  page(instances: Instance[]): { blocks: PageBlock[]; partial: boolean } {
    const placed: PageBlock[] = []
    let partial = false

    for (const { file, text, first, last, starts, ends } of instances) {
      const source = this.#urlPath(file)
      const kind = renderable(this.#root, source)?.kind
      const found = kind === "markdown" || kind === "mermaid" ? this.blocksReady(file, text) : []

      partial ||= !found

      for (const block of found ?? []) {
        const { id, kind: blockKind, lines } = block

        if (lines[0] >= first && lines[1] <= last) {
          placed.push({
            id,
            kind: blockKind,
            source,
            lines,
            at: [starts[lines[0] - first], ends[lines[1] - first]],
            version: versionOf(block),
          })
        }
      }
    }

    return { blocks: placed.sort((a, b) => a.at[0] - b.at[0] || b.at[1] - a.at[1]), partial }
  }

  /**
   * Every link from another document of the folder to this one, in path and reading order, each
   * naming the part it points at as it reads on the page given.
   */
  backlinks(urlPath: string, page: PageBlock[]): Backlink[] {
    const found: Backlink[] = []
    const parts = this.#parts(page)

    for (const source of [...(this.#incoming.get(urlPath) ?? [])].sort()) {
      if (source === urlPath) {
        continue
      }

      const blocks = this.#documents.get(source)?.blocks ?? []
      const title = titleOf(blocks)

      for (const block of blocks) {
        for (const link of block.links ?? []) {
          const resolved = linkTarget(source, link.url)

          if (resolved?.path === urlPath) {
            const part = resolved.fragment && partOf(parts, resolved.fragment)
            found.push({
              source,
              block: block.id,
              context: link.context,
              ...(part && { part }),
              ...(title && { title }),
            })
          }
        }
      }
    }

    return found
  }

  /** Blocks for exactly this text, or undefined while they parse in the background; none if unparseable. */
  blocksReady(file: string, text: string): Block[] | undefined {
    const urlPath = this.#urlPath(file)
    const version = hash(text)
    const held = this.#documents.get(urlPath) ?? this.#apart.get(urlPath)
    const prepared = this.#prepared.get(urlPath)

    if (held?.hash === version) {
      return held.blocks
    }

    if (prepared?.hash === version) {
      return prepared.blocks
    }

    // An empty text may be a rewrite caught midway, so only indexing, which waits writes out, records one.
    if (text === "") {
      return []
    }

    this.#prepare(urlPath, text, version)
    return undefined
  }

  held(urlPath: string): Block[] | undefined {
    return this.#documents.get(urlPath)?.blocks
  }

  /** The blocks held for exactly this text, without asking for any to be parsed. */
  heldFor(urlPath: string, text: string): Block[] | undefined {
    const held = this.#documents.get(urlPath)
    return held?.hash === hash(text) ? held.blocks : undefined
  }

  /** Where a document seen moving since Folio started is held now, after every later move. */
  movedTo(urlPath: string): string | undefined {
    const first = this.#moves.get(urlPath)

    // A document made at the address since then is another's; each later step is a move made after arriving.
    if (!first || first.at <= (this.#madeAt.get(urlPath) ?? Number.NEGATIVE_INFINITY)) {
      return undefined
    }

    const passed = new Set([urlPath])
    let step = first

    for (let next = this.#moves.get(step.to); next !== undefined; next = this.#moves.get(step.to)) {
      if (next.at < step.at || passed.has(step.to)) {
        break
      }

      passed.add(step.to)
      step = next
    }

    return this.#documents.has(step.to) ? step.to : undefined
  }

  /** Read a document's folder again now, for a change landing where no watch of the model hears it. */
  reread(urlPath: string): void {
    this.#heard(path.dirname(path.join(this.#root, urlPath)))
  }

  /** Documents held plus, during the walk, those kept from the last run not yet reached; undefined if none. */
  knownPaths(): string[] | undefined {
    if (this.#ready) {
      return this.paths()
    }

    return this.#unreached && [...new Set([...this.#documents.keys(), ...this.#unreached.keys()])]
  }

  paths(): string[] {
    return [...this.#documents.keys()]
  }

  folders(): string[] {
    return [...this.#watches.keys()]
  }

  watches(dir: string): boolean {
    return this.#watches.has(dir)
  }

  /** Moves whenever a folder starts or stops being watched. */
  get watchesVersion(): number {
    return this.#watchesMoved
  }

  /** Whether the first walk of the folder has ended, so every document is known. */
  get ready(): boolean {
    return this.#ready
  }

  hashOf(urlPath: string): string | undefined {
    return this.#documents.get(urlPath)?.hash
  }

  /** Wait until the changes heard so far are taken in: a burst still gathering, or work queued. */
  async settled(): Promise<void> {
    // A change already reported is heard at the loop's next poll, which only a second turn reaches.
    for (let turn = 0; turn < 2; turn++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    await (this.#timer ? this.#gathering : this.#work)
  }

  /** Hear each change to the model, with the documents it changed; none named means any may have. */
  listen(listener: (changed?: readonly string[]) => void): void {
    this.#listeners.add(listener)
  }

  /** Hear each folder once read: a watched one where any file changed, or one watched in a moved one's place. */
  listenFolders(listener: (dir: string) => void): void {
    this.#folderListeners.add(listener)
  }

  /** How far the model has got, counting the documents under one folder. */
  status(folder: string): object {
    const prefix = folder ? `${folder.replace(/\/$/, "")}/` : ""

    return {
      ready: this.#ready,
      documents: [...this.#documents.keys()].filter((key) => key.startsWith(prefix)).length,
      folders: this.#watches.size,
      store: this.#store,
    }
  }

  #queue(work: () => Promise<void>): Promise<void> {
    this.#work = this.#work.then(work).catch((error: Error) => this.log(`model: ${error.message}`))
    return this.#work
  }

  async #scan(dir: string, stored = new Map<string, Document>()): Promise<void> {
    await turn()
    this.#watch(dir)

    const files = renderableFiles(this.#root, dir)
    const declarationsFirst = (name: string) => Number(name !== DECLARATION)

    // Declarations first, so a document answers its kind from the moment it is read.
    for (const { name, kind } of files.sort(
      (a, b) => declarationsFirst(a.name) - declarationsFirst(b.name),
    )) {
      if (isDocument(kind)) {
        const urlPath = this.#urlPath(path.join(dir, name))
        const previous = this.#documents.get(urlPath) ?? stored.get(urlPath)
        await this.#index(urlPath, kind, previous)
        stored.delete(urlPath)
      }
    }

    for (const sub of subfolders(dir)) {
      await this.#scan(sub, stored)
    }
  }

  /** A folder's event says only that something in it changed, so the whole folder is read again. */
  async #rescan(dir: string): Promise<string[]> {
    if (!fs.existsSync(dir)) {
      return this.#forget(dir)
    }

    if (this.#renewing.delete(dir)) {
      this.#watches.get(dir)?.close()
      this.#watches.delete(dir)
      this.#watch(dir)
    }

    const files = new Set<string>()

    for (const { name, kind } of renderableFiles(this.#root, dir)) {
      if (isDocument(kind)) {
        const urlPath = this.#urlPath(path.join(dir, name))
        files.add(urlPath)
        await this.#index(urlPath, kind, this.#documents.get(urlPath))
      }
    }

    for (const urlPath of [...(this.#inFolder.get(dir) ?? [])]) {
      if (!files.has(urlPath)) {
        await this.#remove(urlPath)
      }
    }

    const folders = new Set(subfolders(dir))
    const replaced: string[] = []
    const forgotten: string[] = []

    for (const sub of folders) {
      // A watch follows its folder when it is moved away, so one made under the name is not watched by it.
      if (this.#watches.has(sub) && this.#identities.get(sub) !== identityOf(sub)) {
        await this.#forget(sub)
        replaced.push(sub)
      }

      if (!this.#watches.has(sub)) {
        await this.#scan(sub)
      }
    }

    for (const watched of [...this.#watches.keys()]) {
      if (path.dirname(watched) === dir && !folders.has(watched)) {
        forgotten.push(...(await this.#forget(watched)))
      }
    }

    return [
      ...forgotten,
      ...[...this.#watches.keys()].filter((watched) =>
        replaced.some((sub) => watched === sub || watched.startsWith(sub + path.sep)),
      ),
    ]
  }

  async #forget(dir: string): Promise<string[]> {
    const forgotten: string[] = []

    for (const [watched, watcher] of this.#watches) {
      if (watched === dir || watched.startsWith(dir + path.sep)) {
        watcher.close()
        this.#watches.delete(watched)
        this.#identities.delete(watched)
        this.#watchesMoved++
        forgotten.push(watched)
      }
    }

    for (const urlPath of [...this.#documents.keys()]) {
      if (path.join(this.#root, urlPath).startsWith(dir + path.sep)) {
        await this.#remove(urlPath)
      }
    }

    return forgotten
  }

  /** Read inside the document's turn, so a page's parse of newer text never runs between read and put. */
  #index(urlPath: string, kind: Document["kind"], previous?: Document): Promise<void> {
    return this.#serially(urlPath, async () => {
      const read = await writers.settled(path.join(this.#root, urlPath))

      if (!read) {
        return this.#remove(urlPath)
      }

      const { text, at } = read

      const version = hash(text)
      const moved = (this.#documents.get(urlPath) ?? previous) ? undefined : this.#movedTo(version)
      const known = this.#documents.get(urlPath) ?? previous ?? moved

      if (!this.#ready) {
        void this.history.firstSeen(urlPath, text, at, birthOf(path.join(this.#root, urlPath)))
      }

      if (moved) {
        await this.#move(moved, urlPath)
      }

      if (known?.hash === version && known.kind === kind) {
        this.#put({ ...known, path: urlPath })

        if (moved) {
          this.#notify([moved.path, urlPath])
          await this.#persist(urlPath)
        }

        return
      }

      this.#saved(urlPath, text, known, at)

      if (this.#failed.get(urlPath) === version) {
        return
      }

      let split: Block[]

      try {
        split = await this.#indexer.split(text, kind, known?.blocks)
      } catch (error) {
        this.log(`model: cannot index ${urlPath}: ${(error as Error).message}`)
        return this.#failedIndex(urlPath, kind, version, error as Error)
      }

      this.#put(this.#dated({ path: urlPath, kind, hash: version, blocks: split }, known))
      this.#notify(moved ? [moved.path, urlPath] : [urlPath])
      await this.#persist(urlPath)
    })
  }

  /**
   * A page asks for the text it was served, which the folder's watch may not have reached yet; a
   * document not indexed yet this run starts from what the store kept, so its ids match the store's.
   */
  #blocksFor(urlPath: string, kind: Document["kind"], text: string): Promise<Block[]> {
    const version = hash(text)

    return this.#serially(urlPath, async () => {
      const apart = urlPath.split("/").some(isPruned)
      const held = this.#documents.get(urlPath)
      // A moved document asked for before its new place is indexed keeps its ids; indexing moves the rest.
      const known =
        (apart ? this.#apart.get(urlPath) : (held ?? (await this.#stored(urlPath)))) ??
        this.#movedTo(version)

      if (known?.hash === version && known.kind === kind) {
        return known.blocks
      }

      if (this.#failed.get(urlPath) === version) {
        return []
      }

      const split = await this.#indexer.split(text, kind, known?.blocks)

      if (apart) {
        this.#keepApart(this.#dated({ path: urlPath, kind, hash: version, blocks: split }, known))
      } else if (this.#documents.get(urlPath) === held) {
        const file = path.join(this.#root, urlPath)
        this.#saved(urlPath, text, known, readTime(file, text) ?? mtimeOf(file))
        this.#put(this.#dated({ path: urlPath, kind, hash: version, blocks: split }, known))
        this.#notify([urlPath])
        await this.#persist(urlPath)
      }

      return split
    })
  }

  /**
   * Parses of one document run one at a time, each from the blocks the last one left, so every
   * version's ids descend from the version before and a page is handed the ids the model keeps.
   */
  #serially<T>(urlPath: string, work: () => Promise<T>): Promise<T> {
    const run = (this.#parsing.get(urlPath) ?? Promise.resolve()).then(work)
    const settled = run.then(
      () => {},
      () => {},
    )

    this.#parsing.set(urlPath, settled)
    void settled.then(() => {
      if (this.#parsing.get(urlPath) === settled) {
        this.#parsing.delete(urlPath)
      }
    })

    return run
  }

  /**
   * A text that failed stays failed until it changes; a downed worker may come back, so that file is
   * indexed again after a pause.
   */
  #failedIndex(urlPath: string, kind: Document["kind"], version: string, error: Error): void {
    if (!(error instanceof IndexerDown)) {
      this.#failed.set(urlPath, version)
      return
    }

    this.#unindexed.set(urlPath, kind)
    this.#retry ??= setTimeout(() => {
      const unindexed = [...this.#unindexed]
      this.#retry = undefined
      this.#unindexed.clear()
      void this.#queue(async () => {
        for (const [later, laterKind] of unindexed) {
          await this.#index(later, laterKind, this.#documents.get(later))
        }
      })
    }, this.#retryMs)
    this.#retry.unref()
  }

  #prepare(urlPath: string, text: string, version: string): void {
    const key = `${urlPath}\0${version}`
    const kind = renderable(this.#root, urlPath)?.kind === "mermaid" ? "mermaid" : "markdown"

    if (this.#preparing.has(key) || Date.now() < this.#downUntil) {
      return
    }

    this.#preparing.add(key)
    this.#blocksFor(urlPath, kind, text)
      .then(
        (blocks) => {
          if (this.#documents.get(urlPath)?.hash !== version) {
            this.#prepared.set(urlPath, { hash: version, blocks })
          }
        },
        (error: Error) => {
          this.log(`model: cannot index ${urlPath}: ${error.message}`)

          // A worker that went down may come back, so the text is asked for again after a pause.
          if (error instanceof IndexerDown) {
            this.#downUntil = Date.now() + this.#retryMs
            setTimeout(() => this.#notify(), this.#retryMs).unref()
          } else {
            this.#failed.set(urlPath, version)
            this.#prepared.set(urlPath, { hash: version, blocks: [] })
          }
        },
      )
      .then(() => {
        this.#preparing.delete(key)
        this.#notify([urlPath])
      })
  }

  async #stored(urlPath: string): Promise<Document | undefined> {
    this.#marker ??= readJson<{ format: number; root: string }>(
      path.join(this.#store, "folder.json"),
    ).then((held) => held?.root === this.#root)

    return (await this.#marker) ? current(await readJson<Stored>(this.#file(urlPath))) : undefined
  }

  /** A block keeps the time it took its current text; one new or changed takes the file's time. */
  #dated(document: Document, previous: Document | undefined): Document {
    const at = mtimeOf(path.join(this.#root, document.path))
    const before = new Map(previous?.blocks.map((block) => [block.id, block]))
    const kept = new Set(document.blocks.map((block) => block.id))
    const gone = { ...previous?.gone }

    for (const block of document.blocks) {
      const was = before.get(block.id)
      block.seen = was && versionOf(was) === versionOf(block) ? (was.seen ?? at) : at
      delete gone[block.id]
    }

    for (const id of before.keys()) {
      if (!kept.has(id)) {
        gone[id] = at
      }
    }

    const latest = Object.entries(gone)
      .sort(([, a], [, b]) => b - a)
      .slice(0, GONE_KEPT)
    return { ...document, gone: Object.fromEntries(latest) }
  }

  #keepApart(document: Document): void {
    this.#apart.delete(document.path)
    this.#apart.set(document.path, document)

    for (const old of this.#apart.keys()) {
      if (this.#apart.size <= APART_KEPT) {
        break
      }

      this.#apart.delete(old)
    }
  }

  #put(document: Document): void {
    if (this.#moves.has(document.path)) {
      this.#madeAt.set(document.path, Date.now())
    }

    this.#drop(document.path)
    this.#prepared.delete(document.path)
    this.#documents.set(document.path, document)
    const folder = path.dirname(path.join(this.#root, document.path))
    this.#inFolder.set(folder, (this.#inFolder.get(folder) ?? new Set()).add(document.path))
    this.#byHash.set(
      document.hash,
      (this.#byHash.get(document.hash) ?? new Set()).add(document.path),
    )
    const targets = new Set(
      document.blocks.flatMap((block) =>
        (block.links ?? []).flatMap((link) => linkTarget(document.path, link.url)?.path ?? []),
      ),
    )
    this.#outgoing.set(document.path, targets)

    for (const target of targets) {
      this.#incoming.set(target, (this.#incoming.get(target) ?? new Set()).add(document.path))
    }
  }

  #drop(urlPath: string): boolean {
    const dir = path.dirname(path.join(this.#root, urlPath))
    this.#inFolder.get(dir)?.delete(urlPath)

    if (this.#inFolder.get(dir)?.size === 0) {
      this.#inFolder.delete(dir)
    }

    for (const target of this.#outgoing.get(urlPath) ?? []) {
      const incoming = this.#incoming.get(target)
      incoming?.delete(urlPath)

      if (incoming?.size === 0) {
        this.#incoming.delete(target)
      }
    }

    const version = this.#documents.get(urlPath)?.hash

    const same = version === undefined ? undefined : this.#byHash.get(version)
    same?.delete(urlPath)

    if (same?.size === 0) {
      this.#byHash.delete(version as string)
    }

    this.#outgoing.delete(urlPath)
    this.#prepared.delete(urlPath)
    return this.#documents.delete(urlPath)
  }

  /**
   * A heading's anchor is counted over the whole page, as the browser counts it, includes and all,
   * and keyed by the element id it gets: the first of several sharing one is where a link lands.
   */
  #parts(page: PageBlock[]): Map<string, string> {
    const slugger = new GithubSlugger()
    const parts = new Map<string, string>()

    for (const { id, source } of page) {
      const held =
        this.#documents.get(source) ?? this.#apart.get(source) ?? this.#prepared.get(source)
      const block = held?.blocks.find((found) => found.id === id)

      if (block) {
        parts.set(`^${id}`, excerpt(block.title ?? block.text))

        for (const { text, id: anchor } of block.headings ?? []) {
          const key = anchor === undefined ? slugger.slug(text) : `user-content-${anchor}`

          if (!parts.has(key)) {
            parts.set(key, excerpt(text))
          }
        }
      }
    }

    return parts
  }

  /** The same text whose file has gone, held, just removed or kept by the store from the last run, moved. */
  #movedTo(version: string): Document | undefined {
    const gone = (document: Document | undefined) =>
      document && !fs.existsSync(path.join(this.#root, document.path)) ? document : undefined
    const removed = this.#removed.get(version)

    for (const held of this.#byHash.get(version) ?? []) {
      const found = gone(this.#documents.get(held))

      if (found) {
        return found
      }
    }

    return (
      (removed && Date.now() - removed.at < MOVE_MS ? gone(removed.document) : undefined) ??
      gone(this.#kept.get(version))
    )
  }

  #forgetRemoved(): void {
    this.#forgetting = undefined

    for (const [hash, { at }] of this.#removed) {
      const age = Date.now() - at

      if (age < MOVE_MS) {
        this.#forgetting = setTimeout(() => this.#forgetRemoved(), MOVE_MS - age).unref()
        return
      }

      this.#removed.delete(hash)
    }
  }

  /** A moved document's read state and history follow it; its old place leaves the model unremoved. */
  async #move(moved: Document, to: string): Promise<void> {
    this.#removed.delete(moved.hash)
    this.#kept.delete(moved.hash)

    if (this.#drop(moved.path)) {
      await this.#persist(moved.path)
    }

    await this.reads.rename(moved.path, to)
    await this.history.rename(moved.path, to)
    this.#moves.delete(moved.path)
    this.#moves.set(moved.path, { to, at: Date.now() })
    this.#madeAt.delete(moved.path)

    for (const old of this.#moves.keys()) {
      if (this.#moves.size <= MOVES_KEPT) {
        break
      }

      this.#moves.delete(old)
      this.#madeAt.delete(old)
    }
  }

  #notify(changed?: readonly string[]): void {
    void this.reads.heard(changed, this.#ready)

    for (const listener of this.#listeners) {
      listener(changed)
    }
  }

  async #remove(urlPath: string): Promise<void> {
    const held = this.#documents.get(urlPath)
    this.#failed.delete(urlPath)

    if (held) {
      // Set anew, so the map stays in the order of removal that forgetting stops along.
      this.#removed.delete(held.hash)
      this.#removed.set(held.hash, { document: held, at: Date.now() })
      this.#forgetting ??= setTimeout(() => this.#forgetRemoved(), MOVE_MS).unref()
    }

    if (this.#drop(urlPath)) {
      void this.history.removed(urlPath)
      this.#notify([urlPath])
      await this.#persist(urlPath)
    }
  }

  /**
   * Old saves thin once a day too, not only when their document is saved again; the first sweep
   * waits a minute, so the pages opened as Folio starts never compete with it.
   */
  #sweep(): void {
    const sweep = () =>
      this.history.sweep().catch((error: Error) => this.log(`history: ${error.message}`))

    this.#sweeping = setTimeout(() => {
      void sweep()
      this.#sweeping = setInterval(sweep, SWEEP_MS)
      this.#sweeping.unref()
    }, SWEEP_DELAY_MS)
    this.#sweeping.unref()
  }

  /** A save is kept from the moment Folio first knew the document; the first walk knows them all. */
  #saved(urlPath: string, text: string, known: Document | undefined, at: number): void {
    if (known ? known.hash !== "" : this.#ready) {
      void this.history.saved(
        urlPath,
        text,
        at,
        known ? undefined : birthOf(path.join(this.#root, urlPath)),
      )
    }
  }

  #watch(dir: string): void {
    if (this.#watches.has(dir)) {
      return
    }

    try {
      const watcher = fs.watch(dir, { persistent: false }, (_, name) => {
        if (name === path.basename(dir)) {
          this.#renewing.add(dir)
        }

        this.#heard(dir)
      })
      watcher.on("error", () => {
        watcher.close()
        this.#watches.delete(dir)
        this.#watchesMoved++
      })
      this.#watches.set(dir, watcher)
      this.#identities.set(dir, identityOf(dir))
      this.#watchesMoved++
    } catch (error) {
      this.log(`model: cannot watch ${dir}: ${(error as NodeJS.ErrnoException).code}`, "warning")
    }
  }

  /** Saves arrive as bursts - a temporary file, a rename - so events gather for a fixed 50 ms, never longer. */
  #heard(dir: string): void {
    this.#changed.add(dir)

    if (this.#timer) {
      return
    }

    let taken = () => {}
    this.#gathering = new Promise((resolve) => {
      taken = resolve
    })
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      const dirs = [...this.#changed]
      this.#changed.clear()
      void this.#queue(async () => {
        for (const changed of dirs) {
          await turn()

          const alsoHeard = await this.#rescan(changed)

          for (const heard of [...alsoHeard, changed]) {
            for (const listener of this.#folderListeners) {
              listener(heard)
            }
          }
        }
      }).then(taken)
    }, DEBOUNCE_MS)
  }

  #urlPath(file: string): string {
    return path.relative(this.#root, file).split(path.sep).join("/")
  }

  async #load(): Promise<Map<string, Document>> {
    const documents = path.join(this.#store, "documents")
    const marker = path.join(this.#store, "folder.json")
    const found = new Map<string, Document>()
    const held = await readJson<{ format: number; root: string }>(marker)

    if (held?.root !== this.#root) {
      await fs.promises
        .rm(documents, { recursive: true, force: true })
        .catch((error) => storeFailed(this.log, this.#store, "model", error))
    }

    // A store of an older format is parsed again, its blocks lending their ids to the new ones.
    for (const name of await fs.promises.readdir(documents).catch(() => [])) {
      const document = current(await readJson<Stored>(path.join(documents, name)))

      if (document) {
        found.set(document.path, held?.format === FORMAT ? document : { ...document, hash: "" })
      }
    }

    if (held?.format !== FORMAT || held.root !== this.#root) {
      await fs.promises
        .mkdir(this.#store, { recursive: true })
        .then(() =>
          fs.promises.writeFile(marker, JSON.stringify({ format: FORMAT, root: this.#root })),
        )
        .catch((error) => storeFailed(this.log, this.#store, "model", error))
    }

    return found
  }

  /** Writes run one at a time and store what the model holds when each runs, so the last one wins. */
  #persist(urlPath: string): Promise<void> {
    this.#writes = this.#writes.then(async () => {
      const document = this.#documents.get(urlPath)
      const file = this.#file(urlPath)

      try {
        if (document) {
          await fs.promises.mkdir(path.dirname(file), { recursive: true })
          await fs.promises.writeFile(
            `${file}.tmp`,
            JSON.stringify({ ...document, format: FORMAT }),
          )
          await fs.promises.rename(`${file}.tmp`, file)
          // A store deleted while Folio runs loses its marker too, and a start without one keeps nothing.
          const marker = path.join(this.#store, "folder.json")

          if (!fs.existsSync(marker)) {
            await fs.promises.writeFile(
              marker,
              JSON.stringify({ format: FORMAT, root: this.#root }),
            )
          }

          storeWrote(this.log, this.#store, "model")
        } else {
          await fs.promises.rm(file, { force: true })
        }
      } catch (error) {
        storeFailed(this.log, this.#store, "model", error)
      }
    })
    return this.#writes
  }

  #file(urlPath: string): string {
    return path.join(this.#store, "documents", `${hash(urlPath)}.json`)
  }
}

/**
 * A document another format stored, one an upgrade cut short left or an older Folio wrote since, lends its
 * ids but is parsed again.
 */
function current(stored: Stored | undefined): Document | undefined {
  return stored && (stored.format === FORMAT ? stored : { ...stored, hash: "" })
}

function partOf(parts: Map<string, string>, fragment: string): string {
  return (
    parts.get(fragment) ??
    parts.get(`user-content-${fragment}`) ??
    parts.get(fragment.replace(/^user-content-(?=.)/, "")) ??
    (fragment.startsWith("^") ? "a block no longer on this page" : `#${fragment}`)
  )
}

/** A folder holding no document never awaits, so a walk would otherwise hold every request until it ends. */
function turn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}

async function readJson<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await fs.promises.readFile(file, "utf8"))
  } catch {
    return undefined
  }
}

function mtimeOf(file: string): number {
  return statOf(file)?.mtimeMs ?? Date.now()
}

function excerpt(text: string): string {
  const line = text.replace(/\s+/g, " ").trim()
  return line.length > EXCERPT ? `${line.slice(0, EXCERPT)}...` : line
}

function hash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16)
}

function identityOf(dir: string): string | undefined {
  const stat = statOf(dir)
  return stat && `${stat.dev}:${stat.ino}`
}

function birthOf(file: string): number | undefined {
  return statOf(file)?.birthtimeMs
}
