/** Work every caller shares until what it reads moves: one run per change, however many ask. */

import type { Model } from './model.ts'

interface Run {
  revision: number
  run: Promise<unknown>
  settled: boolean
  watched: string[]
  result?: unknown
}

const SHARED = new WeakMap<Model, Shared>()

export function sharedOf(model: Model): Shared {
  let shared = SHARED.get(model)

  if (!shared) {
    shared = new Shared(model)
    SHARED.set(model, shared)
  }

  return shared
}

class Shared {
  readonly #model: Model
  readonly #runs = new Map<string, Run>()
  readonly #followed = new WeakSet<object>()
  #revision = 0

  constructor(model: Model) {
    this.#model = model
    model.listen(() => this.moved())
    model.reads.listen(() => this.moved())
    model.listenFolders(() => this.moved())
  }

  moved(): void {
    this.#revision++
  }

  follow(source: { listen(listener: () => void): void }): void {
    if (!this.#followed.has(source)) {
      this.#followed.add(source)
      source.listen(() => this.moved())
    }
  }

  /**
   * A finished run answers only while its folders are watched and `current` holds.
   * One under way answers if `current` holds once it ends, or else a run begun after the ask does.
   * A change the model has not heard yet, or one elsewhere, moves no revision.
   */
  once<T>(
    name: string,
    work: () => Promise<T>,
    watched: (result: T) => string[] = () => [],
    current: (result: T) => boolean = () => true,
  ): Promise<T> {
    const held = this.#runs.get(name)

    if (held?.revision === this.#revision && !held.settled) {
      return (held.run as Promise<T>).then(result =>
        current(result)
          ? result
          : (this.#reused(name, current) ?? this.#started(name, work, watched)),
      )
    }

    return this.#reused(name, current) ?? this.#started(name, work, watched)
  }

  #reused<T>(name: string, current: (result: T) => boolean): Promise<T> | undefined {
    const held = this.#runs.get(name)

    return held?.revision === this.#revision &&
      (!held.settled ||
        (held.watched.every(dir => this.#model.watches(dir)) && current(held.result as T)))
      ? (held.run as Promise<T>)
      : undefined
  }

  #started<T>(name: string, work: () => Promise<T>, watched: (result: T) => string[]): Promise<T> {
    const entry: Run = {
      revision: this.#revision,
      run: work(),
      settled: false,
      watched: [],
    }
    this.#runs.set(name, entry)
    entry.run.then(
      result => {
        entry.watched = watched(result as T)
        entry.result = result
        entry.settled = true
      },
      () => {
        if (this.#runs.get(name) === entry) {
          this.#runs.delete(name)
        }
      },
    )

    return entry.run as Promise<T>
  }
}
