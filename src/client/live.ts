/** Live updates for one tab: a socket carrying what changed among the things the tab shows. */

import type { Subscription } from '../server/events.ts'

export type { Subscription }

export interface Change {
  kind:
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
  path: string
  version: string | null
  revision?: number
  moved?: string
}

/**
 * The server pings every 30 s; two missed pings mean the connection died without closing, as it
 * does when the machine sleeps, and the socket alone would never notice.
 */
const SILENCE_MS = 65_000
const WATCHDOG_MS = 5_000
const RETRY_MS = 2_000
const MISMATCH_MS = 100
const MISMATCH_MAX_MS = 2_000
const FIELDS: Record<Change['kind'], Exclude<keyof Subscription, 'withData' | 'seen'>> = {
  page: 'page',
  image: 'images',
  folder: 'folders',
  links: 'links',
  reads: 'reads',
  changes: 'changes',
  health: 'health',
  needs: 'needs',
  stale: 'stale',
  related: 'related',
  data: 'data',
  embed: 'embeds',
  component: 'components',
}

export function revisionOf(response: Response): number | undefined {
  const revision = Number(response.headers.get('X-Folio-Revision'))
  return revision > 0 ? revision : undefined
}

/** A change worked out before the request of the answer held arrived tells nothing newer. */
export function older(told: number | undefined, held: number | undefined): boolean {
  return told !== undefined && held !== undefined && told < held
}

export class Live {
  readonly #subscription: () => Subscription
  readonly #onChange: (change: Change) => Promise<void>
  readonly #onBuild: (build: string) => void
  #socket: WebSocket | undefined
  #heard = 0
  readonly #outbox: object[] = []
  readonly #handling = new Map<string, Change | undefined>()
  readonly #told = new Map<string, string | null>()
  readonly #strikes = new Map<string, number>()
  #epoch = 0
  #seen = 0
  onSharing: (paused: boolean) => void = () => {}

  constructor(
    subscription: () => Subscription,
    onChange: (change: Change) => Promise<void>,
    onBuild: (build: string) => void,
  ) {
    this.#subscription = subscription
    this.#onChange = onChange
    this.#onBuild = onBuild
    setInterval(() => this.#watchdog(), WATCHDOG_MS)
    document.addEventListener('visibilitychange', () => this.#watchdog())
    window.addEventListener('online', () => this.#watchdog())
  }

  get suspended(): boolean {
    return !this.#socket
  }

  start(): void {
    const socket = new WebSocket(`ws://${location.host}/?events`)

    this.#socket = socket
    this.#epoch++
    this.#seen = 0
    this.#handling.clear()
    this.#told.clear()
    this.#strikes.clear()
    this.#heard = Date.now()
    socket.addEventListener('open', () => {
      this.#drain()
      this.resubscribe()
    })
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data)
      this.#heard = Date.now()

      if (message.type === 'change') {
        this.#seen++
        this.#receive(message)
      } else if (message.type === 'hello') {
        this.#onBuild(message.build)
      } else if (message.type === 'sharing') {
        this.onSharing(message.paused)
      }
    })
    socket.addEventListener('close', () => {
      if (this.#socket === socket) {
        setTimeout(() => this.#socket === socket && this.#restart(), RETRY_MS)
      }
    })
  }

  stop(): void {
    const socket = this.#socket
    this.#socket = undefined
    socket?.close()
  }

  /** Send the tab's whole subscription; the server answers anything newer than the versions sent. */
  resubscribe(): void {
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(JSON.stringify({ type: 'subscribe', ...this.#named(), seen: this.#seen }))
    }
  }

  /** Send now, or once the socket reopens: a suspended tab sends nothing until resumed. */
  send(message: object): void {
    this.#outbox.push(message)
    this.#drain()
  }

  /** Send now if the socket is open, or never: what is stale by the time it reopens is dropped. */
  tell(message: object): void {
    if (this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(JSON.stringify(message))
    }
  }

  /** Resubscribe shortly, for a tab that failed to apply a change: the server answers it again. */
  retry(): void {
    setTimeout(() => this.resubscribe(), RETRY_MS)
  }

  /** One change of an item is handled at a time; those told meanwhile come down to the newest. */
  #receive(change: Change): void {
    const key = `${change.kind}:${change.path}`
    this.#told.set(key, change.version)

    if (this.#handling.has(key)) {
      this.#handling.set(key, change)
      return
    }

    this.#handling.set(key, undefined)
    void this.#handle(key, change)
  }

  async #handle(key: string, first: Change): Promise<void> {
    const epoch = this.#epoch

    try {
      for (
        let next: Change | undefined = first;
        next && epoch === this.#epoch;
        next = this.#handling.get(key)
      ) {
        this.#handling.set(key, undefined)
        await this.#onChange(next)
      }
    } catch {
      if (epoch === this.#epoch) {
        this.retry()
      }
    } finally {
      if (epoch === this.#epoch) {
        this.#handling.delete(key)
        this.#finish(key)
      }
    }
  }

  /** An item holding another version than told is named so, backing off while it stays so. */
  #finish(key: string): void {
    const told = this.#told.get(key)
    this.#told.delete(key)
    const kind = key.slice(0, key.indexOf(':')) as Change['kind']
    const held = this.#subscription()[FIELDS[kind]]
    const path = key.slice(kind.length + 1)

    if (!(held && Object.hasOwn(held, path)) || held[path] === told) {
      this.#strikes.delete(key)
      return
    }

    const strikes = this.#strikes.get(key) ?? 0
    const wait = strikes === 0 ? 0 : Math.min(MISMATCH_MAX_MS, MISMATCH_MS * 2 ** (strikes - 1))

    this.#strikes.set(key, strikes + 1)
    setTimeout(() => this.resubscribe(), wait)
  }

  /** The subscription, naming each item whose change is still being handled at the version told. */
  #named(): Subscription {
    const subscription = this.#subscription()

    for (const [key, version] of this.#told) {
      const kind = key.slice(0, key.indexOf(':')) as Change['kind']
      const held = subscription[FIELDS[kind]]
      const path = key.slice(kind.length + 1)

      if (held && Object.hasOwn(held, path)) {
        held[path] = version
      }
    }

    return subscription
  }

  #drain(): void {
    while (this.#outbox.length > 0 && this.#socket?.readyState === WebSocket.OPEN) {
      this.#socket.send(JSON.stringify(this.#outbox.shift()))
    }
  }

  #watchdog(): void {
    if (this.#socket && Date.now() - this.#heard > SILENCE_MS) {
      this.#restart()
    }
  }

  #restart(): void {
    this.stop()
    this.start()
  }
}
