/** The served folder's rules: which paths resolve inside it, which files render, and what a folder lists. */

import fs from "node:fs"
import path from "node:path"

export type Kind = "markdown" | "mermaid" | "image" | "data"

export type Format =
  | "csv"
  | "tsv"
  | "jsonl"
  | "parquet"
  | "json"
  | "yaml"
  | "sqlite"
  | "duckdb"
  | "sql"

export interface Glob {
  test(path: string): boolean
}

/** `folders` and `folder` are the two halves of `**` + `/`: nothing, or anything ending in a slash. */
type Step = "folders" | "folder" | "any" | "name" | "one" | { literal: string }

export interface Entry {
  name: string
  kind: Kind | "folder"
}

const KINDS: Record<string, Kind> = {
  ".md": "markdown",
  ".markdown": "markdown",
  ".mermaid": "mermaid",
  ".mmd": "mermaid",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".gif": "image",
  ".svg": "image",
  ".webp": "image",
  ".avif": "image",
  ".bmp": "image",
  ".ico": "image",
}
const FORMATS: Record<string, Format> = {
  ".csv": "csv",
  ".tsv": "tsv",
  ".jsonl": "jsonl",
  ".ndjson": "jsonl",
  ".parquet": "parquet",
  ".json": "json",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".sqlite": "sqlite",
  ".sqlite3": "sqlite",
  ".db": "sqlite",
  ".duckdb": "duckdb",
  ".sql": "sql",
}
const COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" })
const WALKED = new Map<string, { file: string } | { folders: [string, number | undefined][] }>()
const SETTLED_MS = 1000
const REGULAR = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK

function kindOf(name: string): Kind | undefined {
  return KINDS[path.extname(name).toLowerCase()] ?? (formatOf(name) && "data")
}

/** Whether a kind of file is a document: a page with text, blocks and includes. */
export function isDocument(kind: Kind | undefined): kind is "markdown" | "mermaid" {
  return kind === "markdown" || kind === "mermaid"
}

export function formatOf(name: string): Format | undefined {
  return FORMATS[path.extname(name).toLowerCase()]
}

/**
 * A path pattern: `**` crosses folders, `*` and `?` stay within one. It is matched by stepping every place
 * in the pattern a path could have reached at once, so no pattern costs more than its length a character.
 */
export function globOf(glob: string): Glob {
  const steps: Step[] = []

  for (let at = 0; at < glob.length; at++) {
    if (glob.startsWith("**/", at)) {
      steps.push("folders", "folder")
      at += 2
    } else if (glob.startsWith("**", at)) {
      steps.push("any")
      at += 1
    } else if (glob[at] === "*") {
      steps.push("name")
    } else if (glob[at] === "?") {
      steps.push("one")
    } else {
      steps.push({ literal: glob[at] })
    }
  }

  return { test: (text) => globbed(steps, text) }
}

/** A digest path whose `{day}` and `{week}` each stand for one or more name characters, matched as globOf does. */
export function templateOf(template: string): Glob {
  const steps: Step[] = []

  for (const [index, part] of template.split(/\{(?:day|week)\}/).entries()) {
    if (index > 0) {
      steps.push("one", "name")
    }

    for (let at = 0; at < part.length; at++) {
      steps.push({ literal: part[at] })
    }
  }

  return { test: (text) => globbed(steps, text) }
}

export function isPruned(name: string): boolean {
  return name.startsWith(".") || name === "node_modules"
}

export function isInside(root: string, target: string): boolean {
  return target === root || target.startsWith(root + path.sep)
}

export function belowRoot(root: string, written: string): string | undefined {
  const prefix = root.endsWith("/") ? root : `${root}/`

  return written === root
    ? ""
    : written.startsWith(prefix)
      ? written.slice(prefix.length)
      : undefined
}

/** Resolve a URL path through symlinks to an existing path inside root, which must itself be real. */
export function confine(root: string, urlPath: string): string | undefined {
  if (urlPath.includes("\0")) {
    return undefined
  }

  let real: string

  try {
    real = fs.realpathSync(path.join(root, urlPath))
  } catch {
    return undefined
  }

  return isInside(root, real) ? real : undefined
}

/**
 * Refused before it is opened, so a pipe's writer is never woken, and checked again once opened without
 * waiting, so a file swapped for a pipe meanwhile is refused too.
 */
export function openRegular(file: string): number {
  if (!fs.statSync(file).isFile()) {
    throw irregular(file)
  }

  const handle = fs.openSync(file, REGULAR)

  if (!fs.fstatSync(handle).isFile()) {
    fs.closeSync(handle)
    throw irregular(file)
  }

  return handle
}

export function readRegular(file: string): Buffer {
  const handle = openRegular(file)

  try {
    return fs.readFileSync(handle)
  } finally {
    fs.closeSync(handle)
  }
}

export function readRegularText(file: string): string {
  return readRegular(file).toString("utf8")
}

export async function readRegularOff(file: string): Promise<string> {
  if (!(await fs.promises.stat(file)).isFile()) {
    throw irregular(file)
  }

  const handle = await fs.promises.open(file, REGULAR)

  try {
    if (!(await handle.stat()).isFile()) {
      throw irregular(file)
    }

    return await handle.readFile("utf8")
  } finally {
    await handle.close()
  }
}

/** A pipe, a socket or a device: a folder is not counted. */
export function isIrregular(file: string): boolean {
  const stat = statOf(file)
  return stat !== undefined && !stat.isFile() && !stat.isDirectory()
}

/** What the file system says of a path, or undefined for any path it cannot look at - missing or not. */
export function statOf(file: string): fs.Stats | undefined {
  try {
    return fs.statSync(file)
  } catch {
    return undefined
  }
}

export function lstatOf(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file)
  } catch {
    return undefined
  }
}

/** Why a path cannot be looked at, worded to follow it in a sentence; undefined when it is only missing. */
export function unseenWhy(file: string): string | undefined {
  try {
    fs.statSync(file)
    return undefined
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    return code === "ELOOP"
      ? "whose links loop"
      : code === "ENAMETOOLONG"
        ? "whose name is too long for a file"
        : code === "EACCES" || code === "EPERM"
          ? "where Folio may not look"
          : file.includes("\0")
            ? "a path no file can have"
            : undefined
  }
}

/** Resolve a URL path to a renderable file inside root, judged by the extension of its real target. */
export function renderable(
  root: string,
  urlPath: string,
): { file: string; kind: Kind } | undefined {
  const file = confine(root, urlPath)
  const kind = file && kindOf(file)

  if (!file || !kind || !fs.statSync(file).isFile()) {
    return undefined
  }

  return { file, kind }
}

/** List one folder level: renderable files, data files only when asked, and the folders holding one. */
export function listing(root: string, urlPath: string, data = false): Entry[] | undefined {
  const dir = confine(root, urlPath)

  if (!dir || !fs.statSync(dir).isDirectory()) {
    return undefined
  }

  const entries: Entry[] = []

  for (const dirent of readdir(dir)) {
    const full = path.join(dir, dirent.name)

    if (dirent.isDirectory()) {
      if (hasRenderable(root, full, data)) {
        entries.push({ name: dirent.name, kind: "folder" })
      }
    } else {
      const kind = fileKind(root, full, dirent)

      if (kind && (data || kind !== "data")) {
        entries.push({ name: dirent.name, kind })
      }
    }
  }

  return entries.sort(
    (a, b) =>
      Number(b.kind === "folder") - Number(a.kind === "folder") ||
      (a.kind === "folder" ? COLLATOR.compare(a.name, b.name) : byStem(a.name, b.name)),
  )
}

/** Find the pages either side of a page in the order the tree lists them, across folders. */
export function neighbours(
  root: string,
  urlPath: string,
): { previous: string | null; next: string | null } | undefined {
  if (!isDocument(renderable(root, urlPath)?.kind)) {
    return undefined
  }

  return { previous: step(root, urlPath, -1), next: step(root, urlPath, 1) }
}

function step(root: string, urlPath: string, direction: 1 | -1): string | null {
  let child = urlPath

  while (child) {
    const folder = path.posix.dirname(child).replace(/^\.$/, "")
    const walk = ordered(listing(root, folder) ?? [], direction)
    const index = walk.findIndex((entry) => join(folder, entry.name) === child)

    if (index < 0) {
      return null
    }

    const found = firstPage(root, folder, walk.slice(index + 1), direction)

    if (found) {
      return found
    }

    child = folder
  }

  return null
}

function firstPage(root: string, folder: string, walk: Entry[], direction: 1 | -1): string | null {
  for (const entry of walk) {
    const entryPath = join(folder, entry.name)
    const found =
      entry.kind === "folder"
        ? firstPage(root, entryPath, ordered(listing(root, entryPath) ?? [], direction), direction)
        : isDocument(entry.kind)
          ? entryPath
          : null

    if (found) {
      return found
    }
  }

  return null
}

function ordered(entries: Entry[], direction: 1 | -1): Entry[] {
  return direction > 0 ? entries : [...entries].reverse()
}

function byStem(a: string, b: string): number {
  const [first, second] = [path.parse(a), path.parse(b)]
  return COLLATOR.compare(first.name, second.name) || COLLATOR.compare(first.ext, second.ext)
}

function join(folder: string, name: string): string {
  return folder ? `${folder}/${name}` : name
}

/**
 * A folder holding no page is walked to its bottom, so the answer is kept: one found holds while a walk would
 * still find that file, none while no folder walked has changed - kept only when each changed well before the
 * walk, as a folder's time moves in steps of milliseconds and a change in the same step would go unseen.
 */
function hasRenderable(root: string, dir: string, data: boolean): boolean {
  const key = `${data}\0${dir}`
  const held = WALKED.get(key)

  if (
    held &&
    ("file" in held
      ? stillServed(root, dir, held.file, data)
      : held.folders.every(([folder, changed]) => changedAt(folder) === changed))
  ) {
    return "file" in held
  }

  const pending = [dir]
  const folders: [string, number | undefined][] = []
  const walked = Date.now()
  let linked = false

  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    folders.push([current, changedAt(current)])

    for (const dirent of readdir(current)) {
      const full = path.join(current, dirent.name)
      linked ||= dirent.isSymbolicLink() && kindOf(dirent.name) !== undefined

      if (dirent.isDirectory()) {
        pending.push(full)
      } else {
        const kind = fileKind(root, full, dirent)

        if (kind && (data || kind !== "data")) {
          WALKED.set(key, { file: full })
          return true
        }
      }
    }
  }

  // A link's target may appear or move away with no folder walked changing.
  if (
    !linked &&
    folders.every(([, changed]) => changed !== undefined && changed < walked - SETTLED_MS)
  ) {
    WALKED.set(key, { folders })
  } else {
    WALKED.delete(key)
  }

  return false
}

function stillServed(root: string, dir: string, file: string, data: boolean): boolean {
  try {
    for (let folder = path.dirname(file); folder !== dir; folder = path.dirname(folder)) {
      if (!fs.lstatSync(folder).isDirectory() || folder === path.dirname(folder)) {
        return false
      }
    }

    const real = fs.realpathSync(file)
    const kind = isInside(root, real) && fs.statSync(real).isFile() ? kindOf(real) : undefined
    return kind !== undefined && (data || kind !== "data")
  } catch {
    return false
  }
}

function changedAt(folder: string): number | undefined {
  try {
    return fs.statSync(folder).ctimeMs
  } catch {
    return undefined
  }
}

/** The renderable files directly inside a real folder, judged as listings judge them. */
export function renderableFiles(root: string, dir: string): { name: string; kind: Kind }[] {
  return readdir(dir).flatMap((dirent) => {
    const kind = dirent.isDirectory()
      ? undefined
      : fileKind(root, path.join(dir, dirent.name), dirent)
    return kind ? [{ name: dirent.name, kind }] : []
  })
}

/** The unpruned folders directly inside a real folder, symlinks excluded. */
export function subfolders(dir: string): string[] {
  return readdir(dir)
    .filter((dirent) => dirent.isDirectory())
    .map((dirent) => path.join(dir, dirent.name))
}

/** Only links within the folder count: a scheme or a host leads outside it. */
export function linkTarget(
  from: string,
  url: string,
): { path: string; fragment: string } | undefined {
  if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(url)) {
    return undefined
  }

  const hash = url.indexOf("#")
  const unhashed = hash < 0 ? url : url.slice(0, hash)
  const query = unhashed.indexOf("?")
  const address = query < 0 ? unhashed : unhashed.slice(0, query)
  let decoded: string

  try {
    decoded = decodeURIComponent(address)
  } catch {
    return undefined
  }

  const target = !decoded
    ? from
    : decoded.startsWith("/")
      ? path.posix.normalize(decoded.slice(1))
      : path.posix.join(path.posix.dirname(from), decoded)

  try {
    return { path: target, fragment: hash < 0 ? "" : decodeURIComponent(url.slice(hash + 1)) }
  } catch {
    return undefined
  }
}

/** Symlinked folders are never followed, so walks cannot loop; a symlinked file counts if its target does. */
function fileKind(root: string, full: string, dirent: fs.Dirent): Kind | undefined {
  if (dirent.isFile()) {
    return kindOf(dirent.name)
  }

  if (!dirent.isSymbolicLink() || !kindOf(dirent.name)) {
    return undefined
  }

  try {
    const real = fs.realpathSync(full)
    return isInside(root, real) && fs.statSync(real).isFile() ? kindOf(real) : undefined
  } catch {
    return undefined
  }
}

/** An unreadable folder holds nothing Folio can serve, so it lists as empty rather than failing the walk. */
function readdir(dir: string): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((dirent) => !isPruned(dirent.name))
  } catch {
    return []
  }
}

function globbed(steps: Step[], text: string): boolean {
  let places = reached(steps, [0])

  for (let at = 0; at < text.length && places.size > 0; at++) {
    const character = text[at]
    const next: number[] = []

    for (const place of places) {
      const step = steps[place]

      // `**` crosses folders but not a line break.
      if (step === "folders" || step === "folder") {
        if (character !== "\n") {
          next.push(step === "folders" ? place + 1 : place)
        }

        if (character === "/") {
          next.push(step === "folders" ? place + 2 : place + 1)
        }
      } else if (step === "any") {
        if (character !== "\n") {
          next.push(place)
        }
      } else if (step === "name") {
        if (character !== "/") {
          next.push(place)
        }
      } else if (step === "one") {
        if (character !== "/") {
          next.push(place + 1)
        }
      } else if (step !== undefined && step.literal === character) {
        next.push(place + 1)
      }
    }

    places = reached(steps, next)
  }

  return places.has(steps.length)
}

function reached(steps: Step[], from: number[]): Set<number> {
  const places = new Set<number>()
  const queue = [...from]

  while (queue.length > 0) {
    const place = queue.pop() as number

    if (places.has(place)) {
      continue
    }

    places.add(place)
    const step = steps[place]

    if (step === "folders") {
      queue.push(place + 2)
    } else if (step === "any" || step === "name") {
      queue.push(place + 1)
    }
  }

  return places
}

function irregular(file: string): Error {
  return Object.assign(new Error(`${file} is not a regular file`), { code: "ENOTREG" })
}
