/** The components pages draw: scripts in the folders named when Folio starts, each found by its name. */

import fs from 'node:fs'
import path from 'node:path'
import { codeOf } from '../checks.ts'
import { COMPONENT_NAME } from '../client/component.ts'
import { guarded } from './failures.ts'
import { formatOf, isInside, lstatOf } from './files.ts'
import type { Model } from './model.ts'
import { noShipped, type Reference, SHIPPED, Unreadable } from './queries.ts'
import { fileVersion } from './versions.ts'

export interface Found {
  drawn?: string
  holders: string[]
}

export interface Listed {
  path: string
  version: string
  shadowed?: string[]
}

interface Derived {
  places: string[]
  outside: string[]
  real: (string | undefined)[]
}

/** Used only under the watches it was worked out under: one opened again missed what changed meanwhile. */
interface Kept<T> {
  value: T
  stamps: Map<string, string>
}

interface Trace {
  dirs: Set<string>
  linked: boolean
}

const COMPONENTS = new WeakMap<Model, Components>()
const SHIPPED_KEPT = 256
/** Linux follows at most 40 links in one path. */
const LINK_HOPS = 40

export function componentsOf(model: Model): Components {
  let components = COMPONENTS.get(model)

  if (!components) {
    const made = new Components(model.root, dir => model.watches(dir))
    components = guarded('components', made)
    model.listenFolders(dir => made.heard(dir))
    COMPONENTS.set(model, components)
  }

  return components
}

/** Folders as written, never resolved, so a link on a path pointed elsewhere leads to the new folder. */
export function componentFolders(given: string[]): string[] {
  const seen = new Set<string>()
  const folders: string[] = []

  for (const written of given) {
    const real = fs.existsSync(written) ? fs.realpathSync(written) : ''

    if (!(real && fs.statSync(real).isDirectory())) {
      throw new Error(`Not a folder: ${written}`)
    }

    if (!seen.has(real)) {
      seen.add(real)
      folders.push(path.resolve(written))
    }
  }

  return folders
}

export class Components {
  readonly #root: string
  readonly #modelWatches: (dir: string) => boolean
  #opened: (dir: string) => number | undefined = () => undefined
  #folders: string[] = []
  #derived: Kept<Derived> | undefined
  readonly #shipped = new Map<string, Kept<Reference>>()

  constructor(root: string, modelWatches: (dir: string) => boolean = () => false) {
    this.#root = root
    this.#modelWatches = modelWatches
  }

  use(folders: string[]): void {
    this.#folders = [...folders]
    this.#derived = undefined
    this.#shipped.clear()
  }

  useWatches(opened: (dir: string) => number | undefined): void {
    this.#opened = opened
    this.#derived = undefined
    this.#shipped.clear()
  }

  heard(dir: string): void {
    if (this.#derived?.stamps.has(dir)) {
      this.#derived = undefined
    }

    for (const [name, kept] of this.#shipped) {
      if (kept.stamps.has(dir)) {
        this.#shipped.delete(name)
      }
    }
  }

  shipped(name: string): Reference {
    const kept = this.#shipped.get(name)

    if (kept && this.#current(kept.stamps)) {
      return kept.value
    }

    if (this.#folders.length === 0) {
      throw noShipped(name)
    }

    const asked = name.slice(SHIPPED.length)
    const hash = asked.lastIndexOf('#')
    const addresses =
      hash < 0
        ? [[asked, '']]
        : [
            [asked, ''],
            [asked.slice(0, hash), asked.slice(hash + 1)],
          ]
    const trace: Trace = { dirs: new Set(), linked: false }

    for (const [address, part] of addresses) {
      const found = this.#shippedFile(name, address, trace)

      if (found) {
        const reference: Reference = { ...found, format: 'sql', part }
        const stamps = trace.linked
          ? undefined
          : this.#stamped([...this.#derive().places, ...trace.dirs])

        if (stamps) {
          this.#shipped.set(name, { value: reference, stamps })

          for (const old of this.#shipped.keys()) {
            if (this.#shipped.size <= SHIPPED_KEPT) {
              break
            }

            this.#shipped.delete(old)
          }
        }

        return reference
      }
    }

    throw new Unreadable(`No data file at ${name}.`, {
      missing: path.join(this.#folders[0], addresses[0][0]),
    })
  }

  get folders(): string[] {
    return this.#folders
  }

  get foldersKey(): string {
    return this.#folders.map(folder => this.named(folder)).join('\n')
  }

  named(file: string): string {
    return isInside(this.#root, file) ? path.relative(this.#root, file) : file
  }

  hears(dir: string): boolean {
    const { places, real } = this.#derive()
    return places.includes(dir) || real.some(at => at !== undefined && isInside(at, dir))
  }

  places(): string[] {
    return [...this.#derive().outside]
  }

  candidates(name: string): string[] {
    return COMPONENT_NAME.test(name)
      ? this.#folders.map(folder => path.join(folder, `${name}.js`))
      : []
  }

  /** The folders a change to the name's script lands in: every components folder, and where its links lead. */
  watched(name: string): string[] {
    return [...new Set(this.through(name).map(realDir))]
  }

  /** The same folders as named on the way, each link's own place before it is followed. */
  through(name: string): string[] {
    const dirs = [...this.#folders, ...this.#derive().places]

    for (const candidate of this.candidates(name)) {
      let at = candidate

      for (let hop = 0; hop < LINK_HOPS; hop++) {
        try {
          at = path.resolve(path.dirname(at), fs.readlinkSync(at))
        } catch {
          break
        }

        dirs.push(path.dirname(at))
      }
    }

    return [...new Set(dirs)]
  }

  find(name: string): Found {
    const holders: string[] = []
    let drawn: string | undefined

    for (const [at, candidate] of this.candidates(name).entries()) {
      const real = this.#script(candidate, at)

      if (real) {
        drawn ??= real
        holders.push(this.#folders[at])
      }
    }

    return { ...(drawn && { drawn }), holders }
  }

  /** Carries the script's path, so a page hears when another folder's script takes over. */
  version(name: string): string | null {
    const { drawn } = this.find(name)
    const version = drawn && fileVersion(drawn)

    return version ? `${this.named(drawn)}:${version}` : null
  }

  list(): { folders: string[]; components: Record<string, Listed> } {
    const components = new Map<string, Listed>()

    for (const [at, folder] of this.#folders.entries()) {
      for (const entry of entriesOf(folder)) {
        const name = entry.slice(0, -'.js'.length)
        const real = entry.endsWith('.js') ? this.#script(path.join(folder, entry), at) : undefined
        const version = real && COMPONENT_NAME.test(name) ? fileVersion(real) : undefined

        if (!(real && version)) {
          continue
        }

        const held = components.get(name)

        if (held) {
          held.shadowed = [...(held.shadowed ?? []), this.named(real)]
        } else {
          components.set(name, { path: this.named(real), version })
        }
      }
    }

    return {
      folders: this.#folders.map(folder => this.named(folder) || '.'),
      components: Object.fromEntries(components),
    }
  }

  #script(candidate: string, at: number): string | undefined {
    try {
      const real = fs.realpathSync(candidate)
      const home = this.#derive().real[at]
      return home !== undefined &&
        (isInside(this.#root, real) || isInside(home, real)) &&
        fs.statSync(real).isFile()
        ? real
        : undefined
    } catch {
      return undefined
    }
  }

  #shippedFile(
    name: string,
    address: string,
    trace: Trace,
  ): { file: string; written: string } | undefined {
    const { real } = this.#derive()

    for (const [at, folder] of this.#folders.entries()) {
      const home = real[at]

      if (home === undefined) {
        continue
      }

      const target = path.resolve(home, address)
      const leads = new Unreadable(`${name} is outside the components folder.`)

      if (!isInside(home, target)) {
        throw leads
      }

      traceTo(home, target, trace)
      let file: string

      try {
        file = fs.realpathSync(target)
      } catch {
        continue
      }

      if (!isInside(home, file)) {
        throw leads
      }

      trace.linked ||= file !== target

      if (!fs.statSync(file).isFile()) {
        continue
      }

      if (formatOf(file) !== 'sql') {
        throw new Unreadable(`${name} is not a query: only .sql files ship in a components folder.`)
      }

      return { file, written: path.join(folder, path.relative(home, target)) }
    }

    return undefined
  }

  #derive(): Derived {
    if (this.#derived && this.#current(this.#derived.stamps)) {
      return this.#derived.value
    }

    const places = [
      ...new Set(
        this.#folders.flatMap(folder => {
          const real = realDir(folder)
          return [
            ...holdersOn(folder),
            real,
            ...(isInside(this.#root, real) ? [] : [realDir(path.dirname(folder))]),
          ]
        }),
      ),
    ]
    const value = {
      places,
      outside: places.filter(dir => !isInside(this.#root, dir)),
      real: this.#folders.map(realOf),
    }
    const stamps = this.#stamped(places)
    this.#derived = stamps && { value, stamps }

    return value
  }

  #stamped(dirs: Iterable<string>): Map<string, string> | undefined {
    const stamps = new Map<string, string>()

    for (const dir of dirs) {
      const stamp = this.#stampOf(dir)

      if (stamp === undefined) {
        return undefined
      }

      stamps.set(dir, stamp)
    }

    return stamps
  }

  #current(stamps: Map<string, string>): boolean {
    return [...stamps].every(([dir, stamp]) => this.#stampOf(dir) === stamp)
  }

  #stampOf(dir: string): string | undefined {
    const opened = this.#opened(dir)
    const model = this.#modelWatches(dir)

    return opened === undefined && !model ? undefined : `${opened ?? ''}:${model}`
  }
}

/** A link on the way flags the trace: a change at its target is heard in none of the folders traced. */
function traceTo(home: string, target: string, trace: Trace): void {
  let at = home
  trace.dirs.add(home)

  for (const segment of path.relative(home, path.dirname(target)).split(path.sep).filter(Boolean)) {
    at = path.join(at, segment)
    const stat = lstatOf(at)
    trace.linked ||= stat?.isSymbolicLink() ?? false

    if (!stat?.isDirectory()) {
      return
    }

    trace.dirs.add(at)
  }
}

/** Walks the path as the kernel does, since realpath names the target and never the folders holding the links. */
function holdersOn(written: string): string[] {
  const held: string[] = []
  const pending = path.resolve(written).split(path.sep).filter(Boolean)
  let at: string = path.sep
  let hops = 0

  for (let step = pending.shift(); step !== undefined; step = pending.shift()) {
    if (step === '..') {
      at = path.dirname(at)
      continue
    }

    const next = path.join(at, step)
    let target: string

    try {
      target = fs.readlinkSync(next)
    } catch {
      at = next
      continue
    }

    if (++hops > LINK_HOPS) {
      break
    }

    held.push(at)
    at = path.isAbsolute(target) ? path.sep : at
    pending.unshift(...target.split(path.sep).filter(Boolean))
  }

  return held
}

function realOf(dir: string): string | undefined {
  try {
    return fs.realpathSync(dir)
  } catch {
    return undefined
  }
}

/** A folder as the file system names it, through every link; one not there yet under its nearest real parent. */
function realDir(dir: string): string {
  try {
    return fs.realpathSync(dir)
  } catch {
    const parent = path.dirname(dir)
    return parent === dir ? dir : path.join(realDir(parent), path.basename(dir))
  }
}

function entriesOf(folder: string): string[] {
  try {
    return fs.readdirSync(folder).sort()
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes(codeOf(error) ?? '')) {
      return []
    }

    throw error
  }
}
