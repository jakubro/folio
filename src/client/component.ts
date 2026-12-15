/** A component fence as page and server read it alike: the name after `component`, and its YAML. */

import { parse as parseYaml } from 'yaml'
import { messageOf } from '../checks.ts'
import { cycleIn } from './cycles.ts'

export interface ComponentFence {
  data: Record<string, string>
  options: Record<string, unknown>
}

export const COMPONENT_NAME = /^[A-Za-z0-9_-]+$/

export function componentName(meta: string): string {
  const name = meta.trim()

  if (!name) {
    throw new Error('A component fence names its component after the word component.')
  }

  if (!COMPONENT_NAME.test(name)) {
    throw new Error(`A component's name is letters, digits, _ and -, not ${name}.`)
  }

  return name
}

export function missingComponent(name: string, folders: number): string {
  return folders > 0
    ? `No components folder holds ${name}.js.`
    : `No components folder holds ${name}.js: none was named with --components.`
}

export function readComponent(source: string): ComponentFence {
  let read: unknown

  try {
    read = parseYaml(source) ?? {}
  } catch (error) {
    throw new Error(`The fence is not YAML: ${messageOf(error)}`)
  }

  if (typeof read !== 'object' || read === null || Array.isArray(read)) {
    throw new Error('A component fence holds a YAML map of its data and options.')
  }

  const loop = cycleIn(read)

  if (loop !== undefined) {
    throw new Error(`The fence refers to itself at ${loop}.`)
  }

  const { data, ...options } = read as Record<string, unknown>
  const entries = data ?? {}

  if (
    typeof entries !== 'object' ||
    Array.isArray(entries) ||
    Object.values(entries).some(reference => typeof reference !== 'string' || !reference.trim())
  ) {
    throw new Error('data names each entry and the reference it reads, as name: path.')
  }

  return { data: entries as Record<string, string>, options }
}

/** The options follow a NUL and are JSON, so a key holds no line break, which subscription keys split on. */
export function entryKey(reference: string, options: Record<string, unknown>): string {
  return Object.keys(options).length === 0
    ? reference
    : `${reference}\0${JSON.stringify(inKeyOrder(options))}`
}

export function entryOf(key: string): { reference: string; options?: Record<string, unknown> } {
  const at = key.indexOf('\0')

  if (at < 0) {
    return { reference: key }
  }

  let options: unknown

  try {
    options = JSON.parse(key.slice(at + 1))
  } catch {
    options = undefined
  }

  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error(`${key.slice(0, at)} is followed by something that is no fence's options.`)
  }

  return { reference: key.slice(0, at), options: options as Record<string, unknown> }
}

export function entryShown(key: string): string {
  const at = key.indexOf('\0')
  return at < 0 ? key : `${key.slice(0, at)} with ${key.slice(at + 1)}`
}

function inKeyOrder(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(inKeyOrder)
  }

  return value !== null && typeof value === 'object'
    ? Object.fromEntries(
        Object.entries(value)
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([name, held]) => [name, inKeyOrder(held)]),
      )
    : value
}
