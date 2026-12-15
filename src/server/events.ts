/** Per-tab update sockets: each tab subscribes to what it shows and hears only when that changes. */

import type http from 'node:http'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import { type WebSocket, WebSocketServer } from 'ws'
import { componentsOf } from './components.ts'
import { type Data, urgently } from './data.ts'
import { confine, isDocument, isInside, lstatOf, renderable, subfolders } from './files.ts'
import { healthOf } from './health.ts'
import { isLocal, type Log } from './http.ts'
import { impactOf } from './impact.ts'
import type { Model } from './model.ts'
import { presenceOf } from './presence.ts'
import type { Seen } from './reads.ts'
import { relatedOf } from './related.ts'
import { savedOf } from './saved.ts'
import { sharedOf } from './shared.ts'
import { shownChanges, shownHealth, shownNeeds, shownOf } from './shown.ts'
import { staleOf } from './stale.ts'
import {
  changesFiles,
  fileVersion,
  folderState,
  linksState,
  pageState,
  readState,
  revision,
  settledPage,
} from './versions.ts'
import { WatchRegistry } from './watch.ts'

type Kind =
  | 'page'
  | 'image'
  | 'folder'
  | 'links'
  | 'data'
  | 'embed'
  | 'component'
  | 'reads'
  | 'changes'
  | 'health'
  | 'needs'
  | 'stale'
  | 'related'

/** What a tab shows, each item keyed by its URL path and mapped to the version the tab holds. */
export interface Subscription {
  page?: Record<string, string | null>
  images?: Record<string, string | null>
  folders?: Record<string, string | null>
  links?: Record<string, string | null>
  reads?: Record<string, string | null>
  /** The folder's catch-up list, under the key "". */
  changes?: Record<string, string | null>
  /** The folder's health, under the key "". */
  health?: Record<string, string | null>
  /** What needs the reader, under the key "". */
  needs?: Record<string, string | null>
  /** Documents that have outlived their use, under the key "". */
  stale?: Record<string, string | null>
  related?: Record<string, string | null>
  data?: Record<string, string | null>
  /** Embeds, each keyed by the document holding it and its reference, a line break between. */
  embeds?: Record<string, string | null>
  /** The scripts of the components a page draws, keyed by name rather than path. */
  components?: Record<string, string | null>
  withData?: boolean
  /** How many changes the tab had received when it sent this: later ones are still on their way. */
  seen?: number
}

interface Item {
  kind: Kind
  urlPath: string
  version: string | null
  dirs: string[]
  /** The folders on the way to what it shows, each heard as its parent tells of it going or coming. */
  above: string[]
  moved?: string
  withData: boolean
  /** The document tables what it shows reads, and their version when last worked out. */
  tables?: { names: string[]; version: string }
  /** Counts refreshes, so one overtaken by a later refresh or a release lands nowhere. */
  refreshes: number
  /** One refresh runs at a time; those asked for meanwhile become one more, run once it ends. */
  running?: boolean
  again?: boolean
  /** Its last refresh failed, so a subscription naming it again works it out again. */
  failed?: boolean
  seq?: number
}

interface State {
  version: string | null
  dirs: string[]
  tables?: Item['tables']
  /** Where it reads, as written: a folder above one of these going or coming moves it too. */
  paths?: string[]
  moved?: string
}

interface Tab {
  id: number
  socket: WebSocket
  items: Map<string, Item>
  pending: Set<string>
  sent: number
  alive: boolean
  timer?: NodeJS.Timeout
}

const KINDS: Record<Exclude<keyof Subscription, 'withData' | 'seen'>, Kind> = {
  page: 'page',
  images: 'image',
  folders: 'folder',
  links: 'links',
  reads: 'reads',
  changes: 'changes',
  health: 'health',
  needs: 'needs',
  stale: 'stale',
  related: 'related',
  data: 'data',
  embeds: 'embed',
  components: 'component',
}
const DEBOUNCE_MS = 50
const MAX_MESSAGE = 1 << 20
const MAX_READ = 10_000
const REMEMBERED_TABS = 1000

/**
 * A WebSocket rather than an event stream: browsers allow six HTTP connections per host, so six
 * tabs each holding a stream would leave no connection for loading a page.
 */
export class Hub {
  readonly registry: WatchRegistry
  readonly #root: string
  readonly #build: string
  readonly #log: Log
  readonly #tabs = new Set<Tab>()
  readonly #server = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE })
  #next = 0
  /** The page each tab last said it shows, so a reconnect or a return to the tab never opens it again. */
  readonly #shown = new Map<string, string>()
  #model: Model | undefined
  #data: Data | undefined
  #unwatched: { dirs: string[]; watches: number; found: string[] } | undefined

  constructor(root: string, build: string, log: Log, heartbeatMs = 30_000) {
    this.#root = root
    this.#build = build
    this.#log = log
    this.registry = new WatchRegistry((dir, name) => this.#changed(dir, name))
    setInterval(() => this.#heartbeat(), heartbeatMs).unref()
  }

  /** Tell tabs when the links into their page, its block sources or what is new on it change. */
  follow(model: Model): void {
    this.#model = model
    componentsOf(model).useWatches(dir => this.registry.opened(dir))
    model.listen(() =>
      this.#refreshKinds(['links', 'reads', 'changes', 'health', 'needs', 'stale'], true),
    )
    model.reads.listen(() => this.#refreshKinds(['reads', 'changes', 'needs', 'stale']))
    // An item worked out between a change and the model hearing it read the walk before the change.
    model.listenFolders(dir => this.#touched(dir))
    relatedOf(model).listen(() => this.#refreshKinds(['related']))
    presenceOf(model).listen(paused => {
      for (const tab of this.#tabs) {
        this.#emit(tab, { type: 'sharing', paused })
      }
    })
  }

  /** Answer embed subscriptions by the files each embed reads, and health by what moves it. */
  read(data: Data): void {
    this.#data = data

    if (this.#model) {
      healthOf(this.#model, data).listen(() => this.#refreshKinds(['health', 'needs']))
      shownOf(this.#model).listen(part =>
        this.#refreshKinds([
          part === 'health' ? 'health' : part === 'changes' ? 'changes' : 'needs',
        ]),
      )
      savedOf(this.#model, data).listenWrites(file => this.#written(path.dirname(file)))
    }
  }

  #refreshKinds(kinds: Kind[], documents = false): void {
    const data = this.#data
    // Tables move with every document read until the folder is read, and again when it is, which refreshes them.
    const moved = (item: Item) =>
      documents &&
      this.#model?.ready === true &&
      item.tables !== undefined &&
      data?.documentsVersion(item.tables.names) !== item.tables.version

    for (const tab of this.#tabs) {
      for (const [key, item] of tab.items) {
        if (
          kinds.includes(item.kind) ||
          item.version?.endsWith('-partial') ||
          moved(item) ||
          (documents && item.kind === 'page' && item.version === null)
        ) {
          tab.pending.add(key)
        }
      }

      this.#schedule(tab)
    }
  }

  attach(server: http.Server): void {
    server.on('upgrade', (request: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      const query = new URL(request.url ?? '/', 'http://localhost').searchParams

      // Any web page can open a WebSocket to localhost; only Folio's own pages may open this one.
      if (
        !(query.has('events') && isLocal(request.headers.host) && isLocal(request.headers.origin))
      ) {
        this.#log(`GET ${request.url} 403`, 'warning')
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }

      this.#server.handleUpgrade(request, socket, head, ws => {
        this.#log(`GET ${request.url} 101`, 'request')
        this.#open(ws)
      })
    })
  }

  #open(socket: WebSocket): void {
    const tab: Tab = {
      id: ++this.#next,
      socket,
      items: new Map(),
      pending: new Set(),
      sent: 0,
      alive: true,
    }

    this.#tabs.add(tab)
    socket.on('pong', () => {
      tab.alive = true
    })
    socket.on('message', data => this.#message(tab, String(data)))
    socket.on('close', () => this.#close(tab))
    socket.on('error', () => socket.terminate())
    this.#emit(tab, { type: 'hello', build: this.#build })

    if (this.#model) {
      this.#emit(tab, { type: 'sharing', paused: presenceOf(this.#model).paused })
    }
  }

  #close(tab: Tab): void {
    clearTimeout(tab.timer)
    this.#tabs.delete(tab)

    if (this.#model) {
      presenceOf(this.#model).look(tab.id, undefined)
    }

    for (const item of tab.items.values()) {
      this.#release(item)
    }
  }

  #message(tab: Tab, data: string): void {
    let message: { type?: string } & Subscription

    try {
      message = JSON.parse(data)
    } catch {
      tab.socket.close(1003, 'Bad subscription')
      return
    }

    if (message.type === 'subscribe') {
      this.#replace(tab, message)
    } else if (message.type === 'read') {
      const { blocks, page } = message as { blocks?: unknown; page?: unknown }
      this.#read(blocks, page)
    } else if (message.type === 'digested') {
      const { to } = message as { to?: unknown }

      if (typeof to === 'number' && Number.isFinite(to)) {
        void this.#model?.history.markDigest(to)
      }
    } else if (message.type === 'presence' && this.#model) {
      const {
        page,
        source,
        id,
        view,
        tab: from,
      } = message as {
        page?: unknown
        source?: unknown
        id?: unknown
        view?: unknown
        tab?: unknown
      }

      if (typeof page === 'string' && typeof from === 'string') {
        this.#opened(from, `/${page}${typeof view === 'string' ? `?${view}` : ''}`)
      }

      presenceOf(this.#model).look(
        tab.id,
        typeof page === 'string'
          ? {
              page,
              ...(typeof source === 'string' &&
                typeof id === 'string' && { block: { source, id } }),
              at: new Date().toISOString(),
            }
          : undefined,
      )
    } else if (message.type === 'share' && this.#model) {
      const { paused } = message as { paused?: unknown }

      if (typeof paused === 'boolean') {
        presenceOf(this.#model).pause(paused)
      }
    } else if (message.type === 'forget') {
      const { source, ids } = message as { source?: unknown; ids?: unknown }

      if (typeof source === 'string' && Array.isArray(ids)) {
        void this.#model?.reads.forget(
          source,
          ids.filter(id => typeof id === 'string'),
        )
      }
    }
  }

  #opened(tab: string, address: string): void {
    if (this.#shown.get(tab) !== address) {
      this.#shown.delete(tab)
      this.#shown.set(tab, address)
      this.#log(`opened ${address}`, 'opened')

      if (this.#shown.size > REMEMBERED_TABS) {
        this.#shown.delete(this.#shown.keys().next().value as string)
      }
    }
  }

  #read(blocks: unknown, page: unknown): void {
    const reads = this.#model?.reads
    const bySource = new Map<string, Seen[]>()

    if (!(reads && Array.isArray(blocks))) {
      return
    }

    for (const block of blocks.slice(0, MAX_READ)) {
      const { source, id, version, embeds, parts, gone } = (block ?? {}) as Record<string, unknown>

      if (typeof source === 'string' && typeof id === 'string' && typeof version === 'string') {
        const seen: Seen = {
          id,
          version,
          ...(isVersions(embeds) && { embeds }),
          ...(Array.isArray(parts) && {
            parts: parts.filter(at => Number.isInteger(at) && at >= 0),
          }),
          ...(Array.isArray(gone) && { gone: gone.filter(key => typeof key === 'string') }),
        }
        bySource.set(source, [...(bySource.get(source) ?? []), seen])
      }
    }

    for (const [source, seen] of bySource) {
      const at = Date.now()

      reads
        .read(source, seen, at, typeof page === 'string' ? page : undefined)
        .then(async () => {
          if (this.#model && this.#data) {
            const impact = impactOf(this.#model, this.#data)
            await reads.depended(source, at, () => impact.hashes(source, at))
          }
        })
        .catch((error: Error) => this.#log(`reads: ${source}: ${error.message}`))
    }
  }

  /** A tab that never answered the last ping died without closing, as it does when a machine sleeps. */
  #heartbeat(): void {
    for (const tab of this.#tabs) {
      if (!tab.alive) {
        tab.socket.terminate()
        continue
      }

      tab.alive = false
      tab.socket.ping()
      this.#emit(tab, { type: 'ping' })
    }
  }

  /**
   * Swaps the tab's whole subscription, then answers every item whose version moved since the tab
   * fetched it - which is how a tab catches up after a suspend or a dropped connection.
   */
  #replace(tab: Tab, subscription: Subscription): void {
    const previous = tab.items
    tab.items = new Map()

    // An item named again keeps its watches until its refresh lands, so no save falls in between.
    for (const [field, kind] of Object.entries(KINDS) as [keyof typeof KINDS, Kind][]) {
      for (const [urlPath, version] of Object.entries(subscription[field] ?? {})) {
        const key = `${kind}:${urlPath}`
        const held = previous.get(key)
        const withData = kind === 'folder' && subscription.withData === true

        // Named at the version last sent, or before the tab received it, it is current: not resent.
        const onItsWay =
          held?.seq !== undefined && held.seq > (subscription.seen ?? Number.POSITIVE_INFINITY)

        if (
          held &&
          !held.failed &&
          (held.version === version || onItsWay) &&
          held.withData === withData
        ) {
          previous.delete(key)
          tab.items.set(key, held)
          continue
        }

        const item: Item = {
          kind,
          urlPath,
          version,
          dirs: held?.dirs ?? [],
          above: held?.above ?? [],
          withData,
          refreshes: 0,
        }

        if (held) {
          held.dirs = []
          held.above = []
        }

        tab.items.set(key, item)

        // A tab resubscribes while it still fetches a change, so an item it held waits for the subscription after.
        if (held) {
          tab.pending.add(key)
        } else {
          this.#refresh(tab, item)
        }
      }
    }

    for (const item of previous.values()) {
      this.#release(item)
    }

    this.#schedule(tab)
  }

  #changed(dir: string, name?: string): void {
    this.#heard(dir)
    this.#touched(dir, name)
  }

  /** Folio writes a document whole, so no burst of saves is waited out before telling its tabs. */
  #written(dir: string): void {
    this.#heard(dir)

    for (const tab of this.#tabs) {
      const keys = [...tab.items].filter(([, item]) => item.dirs.includes(dir)).map(([key]) => key)

      for (const key of keys) {
        tab.pending.delete(key)
      }

      void this.#refreshInTurn(tab, keys)
    }
  }

  #heard(dir: string): void {
    this.#data?.heard(dir)

    if (this.#model) {
      componentsOf(this.#model).heard(dir)
      sharedOf(this.#model).moved()
    }

    if (this.#model && this.#data) {
      healthOf(this.#model, this.#data).heard(dir)
    }
  }

  #touched(dir: string, name?: string): void {
    const entry = name === undefined ? undefined : path.join(dir, name)

    for (const tab of this.#tabs) {
      for (const [key, item] of tab.items) {
        if (item.dirs.includes(dir) || (entry !== undefined && item.above.includes(entry))) {
          tab.pending.add(key)
        }
      }

      this.#schedule(tab)
    }
  }

  #schedule(tab: Tab): void {
    if (tab.pending.size > 0 && !tab.timer) {
      tab.timer = setTimeout(() => this.#flush(tab), DEBOUNCE_MS)
    }
  }

  /** Editors save in bursts - a temporary file, a rename, a chmod - so changes settle before checking. */
  #flush(tab: Tab): void {
    tab.timer = undefined
    const keys = [...tab.pending]

    tab.pending.clear()
    void this.#refreshInTurn(tab, keys)
  }

  /** A turn per item, not a microtask: its change goes out in a promise reaction, first. */
  async #refreshInTurn(tab: Tab, keys: string[]): Promise<void> {
    const shown = (key: string) => key.startsWith('page:') || key.startsWith('data:')

    for (const key of [...keys.filter(shown), ...keys.filter(key => !shown(key))]) {
      const item = tab.items.get(key)

      if (item && this.#tabs.has(tab)) {
        this.#refresh(tab, item)
      }

      await new Promise(resolve => setImmediate(resolve))
    }
  }

  /** Each item lands on its own, so a page never waits for the folder's health to be worked out again. */
  #refresh(tab: Tab, item: Item): void {
    if (item.running) {
      item.again = true
      return
    }

    const refresh = ++item.refreshes
    item.running = true

    this.#state(item)
      .then(landed => {
        item.failed = false

        if (refresh === item.refreshes && this.#tabs.has(tab)) {
          this.#apply(tab, item, landed)
        }
      })
      .catch((error: Error) => {
        item.failed = true
        this.#log(`update ${item.kind} /${item.urlPath}: ${error.message}`)
      })
      .finally(() => {
        item.running = false

        if (item.again) {
          item.again = false
          this.#refresh(tab, item)
        }
      })
  }

  #apply(tab: Tab, item: Item, { version, dirs, tables, paths, moved }: State): void {
    const previous = watchedBy(item)

    item.dirs = dirs
    item.above = paths ? foldersAbove(this.#root, [...dirs, ...paths]) : []
    item.tables = tables

    for (const dir of watchedBy(item)) {
      this.registry.acquire(dir)
    }

    for (const dir of previous) {
      this.registry.release(dir)
    }

    if (version !== item.version || moved !== item.moved) {
      item.version = version
      item.moved = moved
      item.seq = ++tab.sent
      this.#emit(tab, {
        type: 'change',
        kind: item.kind,
        path: item.urlPath,
        version,
        revision: revision(),
        ...(moved && { moved }),
      })
      this.#log(`update ${item.kind} /${item.urlPath} -> tab ${tab.id}`, 'update')
    }
  }

  async #state(item: Item): Promise<State> {
    const root = this.#root
    const lexicalDir = path.dirname(path.join(root, item.urlPath))

    // Related lists and links are refused for a path that is no document, so a tab hears of none.
    if (item.kind === 'related' || item.kind === 'links') {
      const model = this.#model
      const page = model && renderable(root, item.urlPath)

      if (!(model && page && isDocument(page.kind))) {
        return { version: null, dirs: [] }
      }

      return {
        version:
          item.kind === 'related'
            ? relatedOf(model).version(item.urlPath)
            : linksState(model, item.urlPath, pageState(root, page.file, model).blocks).version,
        dirs: [],
      }
    }

    // The list changes with the data a read embed shows, so the folders of that data are watched.
    if (item.kind === 'changes') {
      const model = this.#model
      const data = this.#data

      if (!(model && data)) {
        return { version: null, dirs: [] }
      }

      const { version } = await shownChanges(model, data)
      const files = await changesFiles(model, data)

      return {
        version,
        dirs: [...new Set(files.map(file => watchable(root, path.dirname(file), this.#model)))],
      }
    }

    if (item.kind === 'health') {
      if (!(this.#model && this.#data)) {
        return { version: null, dirs: [] }
      }

      // The model watches every folder but pruned ones; a tab on health watches those its documents reach.
      const model = this.#model
      const health = healthOf(model, this.#data)
      const { version } = await shownHealth(model, this.#data)
      const { dirs } = health

      // Worked out again only when health reaches other folders or the model watches others.
      if (this.#unwatched?.dirs !== dirs || this.#unwatched.watches !== model.watchesVersion) {
        const unwatched = dirs.filter(dir => !model.watches(dir))
        this.#unwatched = {
          dirs,
          watches: model.watchesVersion,
          found: [...new Set(unwatched.map(dir => this.#watchable(dir)))],
        }
      }

      return { version, dirs: this.#unwatched.found }
    }

    if (item.kind === 'needs' || item.kind === 'stale') {
      if (!(this.#model && this.#data)) {
        return { version: null, dirs: [] }
      }

      const { version, watched } = await (item.kind === 'needs' ? shownNeeds : staleOf)(
        this.#model,
        this.#data,
      )
      return { version, dirs: [...new Set(watched.map(dir => watchable(root, dir)))] }
    }

    if (item.kind === 'reads') {
      const page = this.#model && renderable(root, item.urlPath)

      if (!(this.#model && page && isDocument(page.kind))) {
        return { version: null, dirs: [] }
      }

      const model = this.#model
      const blocks = pageState(root, page.file, model).blocks
      const state = await urgently(() => readState(model, item.urlPath, blocks, this.#data))
      return { version: state.version, dirs: [] }
    }

    if (item.kind === 'embed') {
      return this.#embedState(item.urlPath)
    }

    if (item.kind === 'component') {
      const components = this.#model && componentsOf(this.#model)
      const watched = components?.watched(item.urlPath) ?? []
      return {
        version: components?.version(item.urlPath) ?? null,
        dirs: [...new Set(watched.map(dir => this.#watchable(dir)))],
        paths: components?.through(item.urlPath) ?? [],
      }
    }

    // A folder lists a subfolder only while it holds something renderable, so its subfolders are watched too.
    // The first file saved into a new subfolder then shows in the listing.
    if (item.kind === 'folder') {
      const dir = confine(root, item.urlPath)
      const dirs = dir
        ? [dir, ...subfolders(dir)]
        : [watchable(root, path.join(root, item.urlPath))]
      return {
        version: folderState(root, item.urlPath, item.withData)?.version ?? null,
        dirs,
        paths: [path.join(root, item.urlPath)],
      }
    }

    const target = renderable(root, item.urlPath)
    const fits = item.kind === 'page' ? isDocument(target?.kind) : target?.kind === item.kind

    if (!(target && fits)) {
      return {
        version: null,
        dirs: [watchable(root, lexicalDir)],
        paths: [lexicalDir],
        moved: item.kind === 'page' ? this.#model?.movedTo(item.urlPath) : undefined,
      }
    }

    if (item.kind === 'image' || item.kind === 'data') {
      return {
        version: fileVersion(target.file) ?? null,
        dirs: [path.dirname(target.file)],
        paths: [lexicalDir],
      }
    }

    const settled = settledPage(root, target.file, this.#model)
    // Awaited only when it waits, so a page's change goes out as soon as it is read, as other items' do.
    const { page } = settled instanceof Promise ? await settled : settled
    const dirs = new Set([
      lexicalDir,
      ...page.files.map(file => path.dirname(file)),
      ...linkHolders(root, lexicalDir),
    ])
    return {
      version: page.version,
      dirs: [...dirs].map(dir => watchable(root, dir, this.#model)),
      paths: [...dirs, ...page.through.map(file => path.dirname(file))],
    }
  }

  /** A reference that names nothing yet is watched where its file would appear. */
  async #embedState(key: string): Promise<State> {
    const root = this.#root
    const data = this.#data
    const [from, reference] = key.split('\n')
    const document = renderable(root, from)

    if (!(document && isDocument(document.kind)) || reference === undefined || !data) {
      return { version: null, dirs: [watchable(root, path.dirname(path.join(root, from)))] }
    }

    const read = await urgently(() => data.reads(document.file, reference))
    const { files, missing, tables, written, dirs: matched = [] } = read
    const version = await urgently(() => data.embedVersion(document.file, reference, read))
    const dirs = new Set([
      ...files.map(file => this.#watchable(path.dirname(file))),
      ...matched.map(dir => this.#watchable(dir)),
      ...(missing && isInside(root, missing) ? [watchable(root, path.dirname(missing))] : []),
      // One of the document's own queries moves with the document's text, as nothing else it reads does.
      ...((files.length === 0 && !missing) || reference.startsWith('#')
        ? [watchable(root, path.dirname(document.file))]
        : []),
    ])

    return {
      version,
      dirs: [...dirs],
      paths: [
        path.dirname(document.file),
        ...[...files, ...(written ?? []), ...(missing ? [missing] : [])].map(file =>
          path.dirname(file),
        ),
      ],
      ...(tables && { tables: { names: tables, version: data.documentsVersion(tables) } }),
    }
  }

  /** A folder outside the served one is watched only as a place a components folder is reached through. */
  #watchable(dir: string): string {
    const model = this.#model

    if (model && !isInside(this.#root, dir) && componentsOf(model).hears(dir)) {
      return dir
    }

    return watchable(this.#root, dir, model)
  }

  #release(item: Item): void {
    item.refreshes++
    item.again = false

    for (const dir of watchedBy(item)) {
      this.registry.release(dir)
    }

    item.dirs = []
    item.above = []
  }

  #emit(tab: Tab, message: object): void {
    tab.socket.send(JSON.stringify(message))
  }
}

function isVersions(value: unknown): value is Record<string, string> {
  return (
    value !== null &&
    typeof value === 'object' &&
    Object.values(value).every(version => typeof version === 'string')
  )
}

/**
 * The nearest existing folder inside root at or above a path. A missing folder is watched through
 * its parent, so creating it is heard, and nothing outside root is ever watched.
 */
function watchable(root: string, target: string, watched?: Model): string {
  if (watched?.watches(target)) {
    return target
  }

  for (let dir = target; isInside(root, dir); dir = path.dirname(dir)) {
    const real = confine(root, path.relative(root, dir))

    if (real) {
      return real
    }
  }

  return root
}

function foldersAbove(root: string, dirs: string[]): string[] {
  const found = new Set<string>()

  for (const dir of dirs) {
    for (let at = dir; at !== root && isInside(root, at); at = path.dirname(at)) {
      found.add(at)
    }
  }

  return [...found]
}

function watchedBy(item: Item): string[] {
  return [...item.dirs, ...item.above.map(dir => path.dirname(dir))]
}

/** The folder holding each link on the way to a folder: pointing a link elsewhere is heard there. */
function linkHolders(root: string, dir: string): string[] {
  const found: string[] = []

  for (let at = dir; at !== root && isInside(root, at); at = path.dirname(at)) {
    if (lstatOf(at)?.isSymbolicLink()) {
      found.push(path.dirname(at))
    }
  }

  return found
}
