/** Versions of what a tab shows, so a reconnecting tab learns exactly what changed while it was away. */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type { Data } from './data.ts'
import { type Entry, listing, statOf } from './files.ts'
import { impactOf, type Upstream } from './impact.ts'
import { expand, expandText } from './includes.ts'
import type { Backlink, Model, PageBlock } from './model.ts'
import { drawnOf, partsOf } from './parts.ts'
import type { Changed, EmbedVersions, LinkMark, Mark, Removed } from './reads.ts'
import { sharedOf } from './shared.ts'
import { steadyRead, writers } from './writers.ts'

let revised = 0

export interface PageState {
  text: string
  files: string[]
  through: string[]
  /** Ends in `-partial` while some block sources are still being parsed. */
  version: string
  blocks: PageBlock[]
  layout: PageLayout
  emptyIncludes: string[]
}

export interface PageLayout {
  instances: { source: string; first: number; last: number; starts: number[]; ends: number[] }[]
  owners: number[]
}

export interface FolderState {
  entries: Entry[]
  version: string
}

export interface SettledPage {
  page: PageState
  own: { text: string } | undefined
}

/** The page once in-place rewrites of its file and its includes end; returned at once unless one reads empty. */
export function settledPage(
  root: string,
  file: string,
  model?: Model,
): SettledPage | Promise<SettledPage> {
  const steady = steadyRead(file)

  return steady?.text === ''
    ? writers.settled(file).then(own => withIncludes(root, file, model, own))
    : withIncludes(root, file, model, steady)
}

export function pageState(root: string, file: string, model?: Model, own?: string): PageState {
  const blocksOf = model && ((target: string, held: string) => model.blocksReady(target, held))
  const expansion =
    own === undefined ? expand(root, file, blocksOf) : expandText(root, file, own, blocksOf)
  const { text, files, through, instances, owners, emptyIncludes } = expansion
  const placed = model?.page(instances) ?? { blocks: [], partial: false }
  const partial = expansion.partial || placed.partial

  return {
    text,
    files,
    through,
    version: `${hash(text)}${partial ? '-partial' : ''}`,
    blocks: placed.blocks,
    layout: {
      instances: instances.map(({ file: source, first, last, starts, ends }) => ({
        source: path.relative(root, source).split(path.sep).join('/'),
        first,
        last,
        starts,
        ends,
      })),
      owners,
    },
    emptyIncludes,
  }
}

function withIncludes(
  root: string,
  file: string,
  model: Model | undefined,
  own: { text: string } | undefined,
): SettledPage | Promise<SettledPage> {
  const page = pageState(root, file, model, own?.text)

  return page.emptyIncludes.length === 0
    ? { page, own }
    : Promise.all(page.emptyIncludes.map(included => writers.settled(included))).then(() => ({
        page: pageState(root, file, model, own?.text),
        own,
      }))
}

export function linksState(
  model: Model,
  urlPath: string,
  page: PageBlock[],
): { links: Backlink[]; version: string } {
  const links = model.backlinks(urlPath, page)

  // Links are refused while the folder is read; the version holds until then, so a tab asks once.
  return { links, version: hash(JSON.stringify(model.ready ? [true, links] : [false])) }
}

/** Microseconds since the epoch, always rising: a tab keeps its revisions across a restart. */
export function revision(): number {
  revised = Math.max(revised + 1, Math.floor((performance.timeOrigin + performance.now()) * 1000))
  return revised
}

interface ReadBlock extends Omit<PageBlock, 'at'> {
  read: { version: string; at: string } | null
}

export interface ReadState {
  blocks: ReadBlock[]
  marks: Mark[]
  removed: Removed[]
  links: LinkMark[]
  /** What the page depends on that changed since it was last read. */
  upstream: Upstream[]
  version: string
}

export async function readState(
  model: Model,
  own: string,
  page: PageBlock[],
  data?: Data,
  heldOnly = false,
): Promise<ReadState> {
  await model.reads.load()
  const impact = data && impactOf(model, data)
  const keys = page.flatMap(({ source, id }) =>
    Object.keys(model.reads.get(source)?.blocks[id]?.embeds ?? {}),
  )
  const embeds = impact ? await impact.embeds([...new Set(keys)], heldOnly) : new Map()
  const found = model.reads.marks(page, own, embeds)
  const { removed, links } = found
  const marks = found.marks.map(mark => {
    const block = model.held(mark.source)?.find(({ id }) => id === mark.id)
    const drawn = block && drawnOf(block.text, block.kind)
    const parts =
      mark.before !== undefined && mark.after !== undefined
        ? block && partsOf(mark.before, mark.after, block.kind)
        : drawn !== undefined && { drawn, marked: [], gone: [] }
    return parts ? { ...mark, parts } : mark
  })
  const record = model.reads.get(own)
  const upstream = impact && record ? await impact.upstream(own, record) : []

  return {
    blocks: page.map(({ id, kind, source, lines, version }) => {
      const entry = model.reads.get(source)?.blocks[id]
      const seen =
        entry?.at === undefined
          ? null
          : { version: entry.version, at: new Date(entry.at).toISOString() }

      return { id, kind, source, lines, version, read: seen }
    }),
    marks,
    removed,
    links,
    upstream,
    version: hash(JSON.stringify([marks, removed, links, upstream])),
  }
}

export interface ChangedDocument {
  path: string
  blocks: number
  /** When the latest of its marked changes happened, as ISO time; the file's time when unknown. */
  at: string
}

export async function changesState(
  root: string,
  model: Model,
  data?: Data,
): Promise<{ documents: ChangedDocument[]; version: string }> {
  const { documents, version } = await changesRun(root, model, data)

  return { documents, version }
}

export async function changesFiles(model: Model, data: Data): Promise<string[]> {
  return (await changesRun(model.root, model, data)).files
}

function changesRun(root: string, model: Model, data?: Data) {
  const work = async () => {
    const { documents, version, files, dirs, stamps } = await changed(model, data)
    const found = documents.map(({ path: urlPath, blocks, read, at }) => {
      const when = at || (statOf(path.join(root, urlPath))?.mtimeMs ?? read)
      return { path: urlPath, blocks, at: new Date(when).toISOString() }
    })

    return {
      documents: found.sort((a, b) => b.at.localeCompare(a.at) || a.path.localeCompare(b.path)),
      version,
      files,
      watched: dirs,
      stamps,
    }
  }

  return data
    ? sharedOf(model).once(
        'changes',
        work,
        ({ watched }) => watched,
        ({ files, stamps }) => files.every((file, at) => stampOf(file) === stamps[at]),
      )
    : work()
}

export function folderState(root: string, urlPath: string, data = false): FolderState | undefined {
  const entries = listing(root, urlPath, data)

  return entries && { entries, version: hash(JSON.stringify(entries)) }
}

export function fileVersion(file: string): string | undefined {
  try {
    const stat = fs.statSync(file)
    return [stat.mtimeMs, stat.size, stat.ino, stat.ctimeMs]
      .map(part => part.toString(36))
      .join('-')
  } catch {
    return undefined
  }
}

export function stampOf(file: string): string {
  return fileVersion(file) ?? file
}

async function changed(
  model: Model,
  data?: Data,
): Promise<{
  documents: Changed[]
  version: string
  files: string[]
  dirs: string[]
  stamps: string[]
}> {
  await model.reads.load()
  const embeds: EmbedVersions = data
    ? await impactOf(model, data).embeds(model.reads.embedKeys())
    : new Map()
  const documents = model.reads.changed(embeds)
  const found = [...embeds.values()]
  // The embeds are read in turn, so a file's first stamp is the oldest any of them read.
  const stamped = new Map<string, string>()

  for (const { files, stamps } of found) {
    for (const [at, file] of files.entries()) {
      if (!stamped.has(file)) {
        stamped.set(file, stamps[at])
      }
    }
  }

  return {
    documents,
    version: hash(JSON.stringify(documents.map(({ path: p, blocks, at }) => [p, blocks, at]))),
    files: [...stamped.keys()],
    stamps: [...stamped.values()],
    dirs: [
      ...new Set(found.flatMap(({ files, dirs }) => [...files.map(f => path.dirname(f)), ...dirs])),
    ],
  }
}

function hash(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16)
}
