/** Folder watches shared by every subscriber, opened by the first and closed by the last. */

import fs from 'node:fs'
import { statOf } from './files.ts'

export type Watch = (dir: string, onChange: (name?: string) => void) => { close(): void }

interface Held {
  count: number
  watcher?: { close(): void }
  serial?: number
  /** The folder's device and inode when watched: a folder made again under the name needs a watch of its own. */
  identity?: string
}

/**
 * A file is watched through its folder: a save that renames a temporary file over the original
 * detaches any watch held on the original itself.
 */
const watchFolder: Watch = (dir, onChange) => {
  const watcher = fs.watch(dir, { persistent: false }, (_, name) => onChange(name ?? undefined))
  watcher.on('error', () => watcher.close())
  return watcher
}

let opens = 0

export class WatchRegistry {
  readonly #held = new Map<string, Held>()
  readonly #onChange: (dir: string, name?: string) => void
  readonly #watch: Watch

  constructor(onChange: (dir: string, name?: string) => void, watch: Watch = watchFolder) {
    this.#onChange = onChange
    this.#watch = watch
  }

  get folders(): string[] {
    return [...this.#held.keys()]
  }

  opened(dir: string): number | undefined {
    return this.#held.get(dir)?.serial
  }

  acquire(dir: string): void {
    const held = this.#held.get(dir) ?? { count: 0 }
    held.count++
    this.#held.set(dir, held)

    if (held.count === 1 || held.identity !== identityOf(dir)) {
      this.#open(dir, held)
    }
  }

  release(dir: string): void {
    const held = this.#held.get(dir)

    if (!held) {
      return
    }

    if (--held.count === 0) {
      held.watcher?.close()
      this.#held.delete(dir)
    }
  }

  #open(dir: string, held: Held): void {
    held.watcher?.close()
    held.watcher = undefined
    held.serial = undefined
    held.identity = identityOf(dir)

    try {
      held.watcher = this.#watch(dir, name => {
        if (this.#held.get(dir) === held && held.identity !== identityOf(dir)) {
          this.#open(dir, held)
        }

        this.#onChange(dir, name)
      })
      held.serial = ++opens
    } catch {
      // A folder that does not exist yet has nothing to report; its count still balances release().
    }
  }
}

function identityOf(dir: string): string | undefined {
  const stat = statOf(dir)
  return stat && `${stat.dev}:${stat.ino}`
}
