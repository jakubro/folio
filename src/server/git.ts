/** Git, read only: what the repository a file belongs to knows of it. */

import { execFile } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { isInside, lstatOf, readRegularText, statOf } from "./files.ts"

const TIMEOUT_MS = 10_000
const MAX_BUFFER = 256 * 1024 * 1024
/**
 * No command Folio runs may write to a repository: optional locks off, no prompts, no pager; every
 * path is literal, so no name Folio passes is read as a pattern or a magic pathspec.
 */
const ENV = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  GIT_LITERAL_PATHSPECS: "1",
  LC_ALL: "C",
}
/**
 * A repository's own config may name programs to run; each key that can is overridden, as a
 * command-line setting outranks every config file.
 */
const SAFE = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "core.pager=cat",
  "core.untrackedCache=false",
  "core.sshCommand=false",
  "core.askPass=false",
  "credential.helper=",
  "log.showSignature=false",
  "gpg.program=false",
  "gpg.ssh.program=false",
  "gpg.x509.program=false",
  "diff.external=",
  "protocol.allow=never",
].flatMap((setting) => ["-c", setting])

export interface Commit {
  /** The file's blob at the commit; forty zeros where the commit removed it. */
  blob: string
  /** The start of the second git timed it to. */
  at: number
  by: string
}

const COMMITS = 2000
const LOGGED = 50_000
const marked = new Map<string, Promise<string | undefined>>()
const gitDirs = new Map<string, { pointer: string; named: Promise<string | undefined> }>()
const trust = new Map<string, { stamp: string; trusted: boolean }>()
const logs = new Map<string, { key: string; files: Promise<Map<string, Commit[]>> }>()

/**
 * The commits touching a file, newest first, at most 2,000; none outside a repository Folio may
 * read. Each repository's log is read once, whole, and read again only once a commit has moved its
 * HEAD.
 */
export async function commits(file: string, root: string): Promise<Commit[]> {
  const repository = await repositoryOf(placed(file).cwd, root)
  return repository ? ((await logOf(repository)).get(file) ?? []).slice(0, COMMITS) : []
}

/**
 * The top folder of the repository a folder belongs to, if Folio may read it: its git directory
 * lies inside the served folder, or is the `.git` of the served folder or a folder above it. A
 * `.git` file pointing anywhere else - another repository's objects - is refused.
 */
export async function repositoryOf(dir: string, root: string): Promise<string | undefined> {
  const top = await topLevel(dir)
  return top && (await trustedTop(top, root)) ? top : undefined
}

/** Git is asked from the nearest folder holding a `.git`, once for every folder below it. */
function topLevel(dir: string): Promise<string | undefined> {
  let mark = dir

  while (!fs.existsSync(path.join(mark, ".git")) && path.dirname(mark) !== mark) {
    mark = path.dirname(mark)
  }

  let found = marked.get(mark)

  if (!found) {
    found = git(mark, ["rev-parse", "--show-toplevel"]).then((out) => out?.trim() || undefined)
    marked.set(mark, found)
  }

  return found
}

/** Checked again whenever what it rests on moves, since a pointer may be added to a git directory later. */
async function trustedTop(top: string, root: string): Promise<boolean> {
  // A `.git` file may be pointed elsewhere at any time, so its git directory is asked again when it moves.
  const pointer = pointerOf(path.join(top, ".git"))
  let asked = gitDirs.get(top)

  if (asked?.pointer !== pointer) {
    asked = {
      pointer,
      named: git(top, ["rev-parse", "--absolute-git-dir"]).then((out) => {
        const dir = out?.trim()
        return dir && fs.existsSync(dir) ? fs.realpathSync.native(dir) : undefined
      }),
    }
    gitDirs.set(top, asked)
  }

  const real = await asked.named

  if (real === undefined || !trusted(real, root) || !(isInside(root, top) || isInside(top, root))) {
    return false
  }

  // A folder above the served folder is the reader's own; one inside could point anywhere.
  if (!isInside(root, real)) {
    return true
  }

  const key = `${root}\0${real}`
  const stamp = stampOf(real)
  const held = trust.get(key)

  if (held?.stamp === stamp) {
    return held.trusted
  }

  const found = pointsWithin(real, root)
  trust.set(key, { stamp, trusted: found })
  return found
}

function trusted(gitDir: string, root: string): boolean {
  if (isInside(root, gitDir)) {
    return true
  }

  for (let dir = root; ; dir = path.dirname(dir)) {
    if (isInside(path.join(dir, ".git"), gitDir)) {
      return true
    }

    if (path.dirname(dir) === dir) {
      return false
    }
  }
}

/** Every file a repository's commits touched in a period, in milliseconds, as absolute paths. */
export async function touched(top: string, from: number, to: number): Promise<string[]> {
  const output = await git(top, [
    "-c",
    "core.quotePath=false",
    "log",
    `--since=@${Math.floor(from / 1000)}`,
    `--until=@${Math.floor(to / 1000)}`,
    "--no-renames",
    "--no-show-signature",
    "--name-only",
    "--format=",
  ])

  return [...new Set((output ?? "").split("\n").filter(Boolean))].map((file) =>
    path.join(top, file),
  )
}

export function gitText(file: string, blob: string): Promise<string | undefined> {
  return git(placed(file).cwd, ["cat-file", "blob", blob])
}

/** Every file a repository tracks, as absolute paths. */
export async function tracked(top: string): Promise<Set<string>> {
  const output = await git(top, ["ls-files", "-z"])
  return new Set(
    (output ?? "")
      .split("\0")
      .filter(Boolean)
      .map((file) => path.join(top, file)),
  )
}

/**
 * A repository's HEAD moves with every commit, and its reflog with it: their sizes and times are the
 * key, so no process runs to learn the log is still current.
 */
async function logOf(top: string): Promise<Map<string, Commit[]>> {
  const key = await headOf(top)
  const held = logs.get(top)

  if (held?.key === key) {
    return held.files
  }

  const files = git(top, [
    "-c",
    "core.quotePath=false",
    "log",
    `-n${LOGGED}`,
    "--no-renames",
    "--no-show-signature",
    "--no-ext-diff",
    "--no-textconv",
    "--raw",
    "--no-abbrev",
    "--format=%x01%ct%x00%an",
  ]).then((output) => {
    const found = new Map<string, Commit[]>()

    for (const record of (output ?? "").split("\x01")) {
      const [head, ...rest] = record.split("\n")
      const [time, by] = head.split("\0")

      for (const line of rest) {
        const [fields, name] = line.split("\t")

        if (line.startsWith(":") && name !== undefined) {
          const file = path.join(top, name)
          const blob = fields.split(" ")[3]
          const commit = { blob, at: Number(time) * 1000, by }
          const held = found.get(file)

          if (held) {
            held.push(commit)
          } else {
            found.set(file, [commit])
          }
        }
      }
    }

    return found
  })

  logs.set(top, { key, files })
  return files
}

async function headOf(top: string): Promise<string> {
  const dir = path.join(top, ".git")
  const stamp = ["logs/HEAD", "HEAD", "packed-refs"].map((name) => {
    const stat = statOf(path.join(dir, name))
    return stat ? `${stat.mtimeMs}:${stat.size}` : ""
  })

  return stamp[0] ? stamp.join("|") : ((await git(top, ["rev-parse", "HEAD"])) ?? "")
}

/** Run git in a folder; undefined when git is missing, the folder is in no repository, or it fails. */
function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["--no-pager", ...SAFE, ...args],
      { cwd, env: ENV, timeout: TIMEOUT_MS, maxBuffer: MAX_BUFFER, encoding: "utf8" },
      (error, stdout) => resolve(error ? undefined : stdout),
    )
  })
}

/** A removed file's folder may be gone too: git is asked from the nearest folder still there. */
function placed(file: string): { cwd: string; spec: string } {
  let cwd = path.dirname(file)

  while (!fs.existsSync(cwd) && path.dirname(cwd) !== cwd) {
    cwd = path.dirname(cwd)
  }

  return { cwd, spec: path.relative(cwd, file) }
}

/**
 * Whether everything a git directory inside the served folder reads lies inside it too: its common
 * directory, the objects, refs and logs of both, every object store an alternates file names, at any
 * depth, and every symlink among the objects and refs. Each pointer is resolved as git resolves it,
 * through links before `..`; a quoted alternate or a config including another file is refused outright.
 */
function pointsWithin(gitDir: string, root: string): boolean {
  if (irregular(path.join(gitDir, "commondir"))) {
    return false
  }

  const pointer = textOf(path.join(gitDir, "commondir"))?.trim()
  const common = pointer ? realOf(under(gitDir, pointer)) : gitDir

  if (common === undefined || !isInside(root, common)) {
    return false
  }

  for (const dir of new Set([gitDir, common])) {
    for (const name of ["objects", "refs", "packed-refs", "HEAD", "logs", "info", "config"]) {
      const found = realOf(path.join(dir, name))

      if (found !== undefined && !isInside(root, found)) {
        return false
      }
    }

    for (const name of ["config", "config.worktree"]) {
      const config = path.join(dir, name)

      // Anywhere, not only at a line's start: git honours `[core][include]` and a byte-order mark before it.
      if (irregular(config) || /\[[ \t]*include/i.test(textOf(config) ?? "")) {
        return false
      }
    }
  }

  const stores = [realOf(path.join(common, "objects")) ?? path.join(common, "objects")]

  for (let at = 0; at < stores.length; at++) {
    if (!linksWithin(stores[at], root, 1)) {
      return false
    }

    const alternates = path.join(stores[at], "info", "alternates")

    if (irregular(alternates)) {
      return false
    }

    for (const line of (textOf(alternates) ?? "").split("\n")) {
      const written = line.trim()

      if (!written || written.startsWith("#")) {
        continue
      }

      const store = written.startsWith('"') ? undefined : realOf(under(stores[at], written))

      if (store === undefined || !isInside(root, store)) {
        if (written.startsWith('"') || store !== undefined) {
          return false
        }

        continue
      }

      if (!stores.includes(store)) {
        stores.push(store)
      }
    }
  }

  return linksWithin(path.join(common, "refs"), root, Number.POSITIVE_INFINITY)
}

/** What a trust check reads, by time and inode, and where each alternate leads: any of them moving moves it. */
function stampOf(gitDir: string): string {
  const pointer = textOf(path.join(gitDir, "commondir"))?.trim()
  const common = (pointer && realOf(under(gitDir, pointer))) || gitDir
  const objects = path.join(common, "objects")
  const configs = [gitDir, common].flatMap((dir) =>
    ["config", "config.worktree"].map((name) => path.join(dir, name)),
  )
  const parts = [gitDir, common, path.join(gitDir, "commondir"), ...configs, objects]
    .concat(entriesOf(objects).map((name) => path.join(objects, name)))
    .concat([
      path.join(common, "refs"),
      ...entriesOf(path.join(common, "refs")).map((name) => path.join(common, "refs", name)),
    ])
  const stores = [realOf(objects) ?? objects]
  const led: string[] = []

  for (let at = 0; at < stores.length; at++) {
    const alternates = path.join(stores[at], "info", "alternates")
    parts.push(alternates)

    for (const line of (textOf(alternates) ?? "").split("\n").map((written) => written.trim())) {
      const store = line && !line.startsWith("#") ? realOf(under(stores[at], line)) : undefined
      led.push(store ?? `-${line}`)

      if (store !== undefined && !stores.includes(store)) {
        stores.push(store)
      }
    }
  }

  return parts
    .map((at) => {
      const stat = lstatOf(at)
      return stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}` : "-"
    })
    .concat(led)
    .join(",")
}

/** Joined as written, never normalised, so a `..` after a link climbs from where the link leads. */
function under(dir: string, written: string): string {
  return written.startsWith("/") ? written : `${dir}/${written}`
}

function realOf(at: string): string | undefined {
  try {
    return fs.realpathSync.native(at)
  } catch {
    return undefined
  }
}

function textOf(file: string): string | undefined {
  try {
    return readRegularText(file)
  } catch {
    return undefined
  }
}

/** A pipe or device where git reads a pointer would hold git, and Folio reading it, waiting. */
function irregular(file: string): boolean {
  const stat = statOf(file)
  return stat !== undefined && !stat.isFile()
}

/** A `.git` as it is and where it leads now, through a link on the way or the file's `gitdir:` line. */
function pointerOf(dotGit: string): string {
  const stat = lstatOf(dotGit)
  const text = stat?.isFile() ? textOf(dotGit) : undefined
  const named = text && /^gitdir:[ \t]*(.*?)[ \t]*$/m.exec(text)?.[1]
  const led = named ? realOf(path.resolve(path.dirname(dotGit), named)) : realOf(dotGit)

  return stat ? `${stat.ino}:${stat.mtimeMs}:${stat.size}:${text ?? ""}:${led ?? "-"}` : "-"
}

function entriesOf(dir: string): string[] {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

function linksWithin(dir: string, root: string, depth: number): boolean {
  let entries: fs.Dirent[]

  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return true
  }

  for (const entry of entries) {
    const at = path.join(dir, entry.name)

    if (entry.isSymbolicLink()) {
      const found = realOf(at)

      // A link leading nowhere reads nothing.
      if (found !== undefined && !isInside(root, found)) {
        return false
      }
    } else if (entry.isDirectory() && depth > 0 && !linksWithin(at, root, depth - 1)) {
      return false
    }
  }

  return true
}
