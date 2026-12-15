/** Data files read as pages: tables, nested documents and databases, through an engine that only reads. */

import { AsyncLocalStorage } from 'node:async_hooks'
import { fork } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'
import { messageOf, must } from '../checks.ts'
import { entryOf } from '../client/component.ts'
import { CATEGORIES, numberOf, type Wanted, wanted } from '../client/tableviews.ts'
import type { DocumentTable, Standing, TableChanges } from './documents.ts'
import { type QueryFence, queriesIn, queriesOf, referencesIn } from './embeds.ts'
import { partOf } from './failures.ts'
import { type Format, formatOf, isInside, openRegular, readRegularText } from './files.ts'
import { type BlocksOf, expand, expandText } from './includes.ts'
import { alive, startOf } from './processes.ts'
import {
  BATCH,
  type Matched,
  plan,
  RAW_JSON,
  type Readers,
  type Reference,
  type Runner,
  resolve,
  SHIPPED,
  type Shipped,
  Unreadable,
  Walks,
} from './queries.ts'
import { fileVersion, stampOf } from './versions.ts'

export type Cell = string | number | boolean | null

interface PlannedFiles {
  files: string[]
  documents: string[]
  dirs: string[]
  linked: boolean
  written: string[]
  used: Record<string, unknown>
}

interface Plan {
  heard: number
  read: string[]
  done: Promise<PlannedFiles>
  folders?: string[]
}

interface Column {
  name: string
  type: string
}

interface Lane {
  urgent: boolean
  shown?: true
  waits?: Set<Lane>
}

export interface Grid {
  columns: Column[]
  rows: Cell[][]
  /** How many rows the whole holds, when known. */
  total?: number
  partial: boolean
}

export interface DataTable {
  name: string
  columns: Column[]
  total: number
  first: Grid
  /** Why this one table could not be read; the database's other tables still show. */
  error?: string
}

export interface LeftOut {
  path: string
  reason: string
}

/** What a document embeds: a file's rows, or the value a part of it names. */
export interface Embedded {
  version: string
  grid?: Grid
  value?: unknown
  error?: string
  waiting?: string
  leftOut?: LeftOut[]
}

export interface DataPage {
  format: Format
  size: number
  version: string
  error?: string
  grid?: Grid
  value?: unknown
  /** The start of a nested document too large to read whole, or one that does not parse. */
  text?: string
  /** The keys down to each whole number the value holds as text, as it is too large for a double. */
  exact?: string[][]
  /** What the page leaves out of a file that is otherwise read, and why. */
  note?: string
  tables?: DataTable[]
  table?: string
  /** The rows of the whole file or table, whatever a filter keeps of them. */
  count?: number
  /** The file is still being copied to be counted: its first rows are read straight from it. */
  counting?: boolean
}

const ROWS = 5000
const PAGE_ROWS = 200
const STAT_BINS = 20
const STAT_TOP = 8
const TAILS = [0.5, 0.75, 0.9]
/** Past this many distinct values a column's values are not counted one by one. */
const STAT_DISTINCT = 5000
const COMPARED_GROUPS = 8
const FIXED = 0.9
const ALIKE = 0.03
const EMBED_ROWS = 100_000
const QUERY_ROWS = 10_000
const SHARED_KEPT = 64
/** Below the number of embeds a read record names, every catch-up would run queries again. */
const ANSWER_VERSIONS_KEPT = 20_000
const FIRST_ROWS = 10
const QUERY_MS = 10_000
const COPY_WAIT_MS = 1000
const NESTING = 5
const PLANNED_KEPT = 256
const FENCES_KEPT = 256
const WRITE_CLOCK_SLACK_MS = 100
const PLANNING = 2
const COPY_BATCH = 5000
/** Below Node's four worker threads, so one is always free to carry a running query's interruption. */
const RUNNING = 3
/** Work no tab waits on leaves one engine job free, so a page's own read never waits behind it. */
const BACKGROUND = RUNNING - 1
const LANE = new AsyncLocalStorage<Lane>()
const URGENT: Lane = { urgent: true }
const SHOWN: Lane = { urgent: true, shown: true }
const INTERRUPT_AGAIN_MS = 250
const CLOSE_POLL_MS = 50
/** An engine interruption lands within milliseconds; what is still running by then is no engine work. */
const CLOSE_WAIT_MS = 2000
const MISSING = 'missing'
const READING = 'Folio is still reading the folder.'
const TREE_BYTES = 20 * 1024 * 1024
const DEPTH = 1000
const YAML_BYTES = 2 * 1024 * 1024
const YAML_MS = 10_000
/** Enough for compose and CI files, which reuse anchors freely; the thread's memory ceiling stops a blow-up. */
const ALIASES = 10_000
const YAML_MEMORY_MB = 1024
const YAML_RUNNING = 2
const YAML_KEPT = 8
const YAML_PARSED = new Map<string, Promise<{ json?: string; error?: string }>>()
const yamlWaiting: (() => void)[] = []
const yamlIdle: Worker[] = []
let yamlRunning = 0
const YAML_WORKER = new URL(
  import.meta.url.endsWith('.ts') ? './yaml-worker.ts' : './yaml-worker.js',
  import.meta.url,
)
const SQLITE_READER = new URL(
  import.meta.url.endsWith('.ts') ? './sqlite-reader.ts' : './sqlite-reader.js',
  import.meta.url,
)
const GRID_BYTES = 16 * 1024 * 1024
const CELL_CHARS = 20_000
const CELL_MIN_CHARS = 1000
/** A data page draws a nested value as keys and values and opens it whole, so it is cut only this long. */
const NESTED_CHARS = 100_000
const ROW_CHARS = 200_000
/** Shared by every engine job; joins and sorts past it spill to disk, a single value past it fails. */
const MEMORY_LIMIT = '1GB'
const START_BYTES = 64 * 1024
const SQLITE_MAGIC = 'SQLite format 3\0'
const DELIMITERS = [',', ';', '\t', '|']
const UNEVEN = 'null_padding = true, strict_mode = false'

/**
 * A pattern's CSV buffer, one held per file and thread, is sized to its largest file, whose lines cannot
 * outgrow it, and never past the longest line the engine reads by default, 2 MiB.
 */
const SMALL_BUFFER = 64 * 1024
const LINE_BUFFER = 2 * 1024 * 1024 + 1024
const THREADS = Math.min(os.availableParallelism(), 8)
const KEYWORDS = new Set<string>()

/**
 * The engine holds 32 MiB for each JSON reader until its statement ends: a query keeps twelve, leaving room for
 * a reader of its own, and the rest are read into tables sixteen to a statement.
 */
const JSON_READERS = 12
const JSON_FILLED = 16
const DUCKDB_MAGIC = 'DUCK'
/** JavaScript's whitespace, which the page trims and allows between digit groups: `\s` is ASCII. */
const SPACE =
  '\\t\\n\\x{0B}\\f\\r \\x{A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}'
const CURRENCY = '$\\x{20AC}\\x{A3}\\x{A5}'

type Instance = Awaited<ReturnType<typeof import('@duckdb/node-api').DuckDBInstance.create>>
type Connection = Awaited<ReturnType<Instance['connect']>>

/** The folder's documents as tables, and a version that moves whenever any of them may have changed. */
export interface DocumentTables {
  readonly ready: boolean
  versionOf(tables: readonly string[]): string
  standing(tables: readonly string[]): Standing
  table(schema: 'folio' | 'kind', name: string): DocumentTable | undefined
  changes(table: string, since: Standing): TableChanges | undefined
}

interface Loaded {
  table: string
  ready: Promise<void>
}

type Shape = { columns: DocumentTable['columns']; empty: boolean }

interface Patch {
  from: string
  base: Loaded
  changes: TableChanges
}

export interface Order {
  column: number
  descending: boolean
}

/** Dates are epoch milliseconds; `last` takes a range's upper end in, as a last bin holds its highest value. */
export type Filter =
  { field: string; eq: string } | { field: string; from: number; to: number; last?: boolean }

/**
 * A table view's filters as the page reads them: a term's column `-1` is any shown column, and binds
 * before or; a list of records' `literal` search finds each text as written in any column.
 */
export interface Search {
  terms: [number, string][]
  joins: ('and' | 'or')[]
  hidden: number[]
  literal?: boolean
}

export interface Refinement {
  order?: Order[]
  filter?: Filter
  search?: Search
}

export interface ColumnStats {
  name: string
  kind: 'number' | 'date' | 'boolean' | 'text' | 'nested' | 'empty'
  filled: number
  distinct?: number
  low?: number
  high?: number
  median?: number
  /** Whole numbers few enough to take a bin each. */
  whole?: boolean
  /** Bins are even steps of ln(1 + (value - low) / unit) when set, as a long tail needs. */
  unit?: number
  bins?: number[]
  top?: [string, number][]
  lengths?: [number, number]
}

export interface DataStats {
  version: string
  total: number
  where?: string
  columns: ColumnStats[]
  error?: string
}

/** By a field, its values' records within the filter; without one, the filter's records against the rest. */
export interface Compared {
  by?: string
  filter?: Filter
}

export interface FieldComparison {
  name: string
  kind: ColumnStats['kind']
  /** The largest total variation between two sets' spreads: 0 spread alike, 1 sharing no value. */
  distance: number
  /** Fixed: one value holds nearly all of each set the filter or grouping makes, restating it. */
  standing: 'apart' | 'alike' | 'fixed'
  /** The widest gap between the sets in one share: of a value, or of the values above the whole file's median. */
  gap: number
  /** Each value's share of all of a set's records, empty ones included; the values set most apart first. */
  values?: { label: string; shares: number[] }[]
  medians?: (number | null)[]
  bins?: number[][]
}

export interface Comparison {
  version: string
  sets: { label: string; count: number }[]
  fields: FieldComparison[]
  query?: string
  error?: string
}

export type SqliteProgress = { names: string[] } | { table: DataTable }

export type SqliteRequest =
  | { kind: 'read'; file: string; table?: string; limit: number; order?: Order[]; offset?: number }
  | { kind: 'export'; file: string; table: string; target?: string }

interface Run {
  connection: Connection
  deadline: number
  attached: string[]
  files: Set<string>
  held: string[]
  /** Each view made for a file the query names, by its place in the folder, so no error shows the view. */
  views: Map<string, string>
  readers: number
  leftOut: Map<string, string>
  jsonFiles: Map<string, string>
  stacks: Map<string, JsonPart[]>
  shapes: Map<string, Map<string, string>>
  loose: Map<string, Set<string>>
  filled: Map<string, string>
  clash?: unknown
  values?: Record<string, unknown>
}

interface JsonPart {
  path: string
  body: string
}

interface Typed {
  key: string
  nested: boolean
  onePerType: JsonPart[]
}

/** Whether an error says only that a read or a query ran out of time, which a later try may not. */
export function timedOut(error: string): boolean {
  return / ran longer than [\d.]+ s and was stopped\.$| took longer than [\d.]+ s to read\.$/.test(
    error,
  )
}

/** Run work a tab waits on, such as the read state of a page: its engine jobs go before background work. */
export function urgently<T>(work: () => T): T {
  return LANE.run(URGENT, work)
}

/** Run work a tab waits on to show a save, such as the rows of a data page: its engine jobs go first. */
export function shown<T>(work: () => T): T {
  return LANE.run(SHOWN, work)
}

export class Reading extends Error {}

class ReadFailed extends Error {
  leftOut: LeftOut[]

  constructor(message: string, leftOut: LeftOut[]) {
    super(message)
    this.leftOut = leftOut
  }
}

interface ComponentFolders {
  shipped: Shipped
  places(): string[]
}

/** Reads a served folder's data files; the engine starts on first use. */
export class Data {
  readonly #root: string
  #blocksOf: BlocksOf | undefined
  #documents: DocumentTables | undefined
  #walks: Walks | undefined
  #watches: (dir: string) => boolean = () => false
  #components: ComponentFolders | undefined
  #shipped: Shipped | undefined
  #heardCount = 0
  readonly #fences = new Map<string, { queries: QueryFence[]; stamps: string[]; files: string[] }>()
  readonly #heardIn = new Map<string, number>()
  readonly #planned = new Map<string, Plan>()
  #planning = 0
  readonly #planQueue: (() => void)[] = []
  readonly #parser: Runner = {
    runAndReadAll: (text, values) =>
      this.#with(connection => connection.runAndReadAll(text, values)),
  }
  /** This process's own folder for spill files and copies; another process serving the folder has its own. */
  readonly #own: string
  readonly #copies = new Map<string, { source: string; holders: number; stale: boolean }>()
  /** The copies made for queries, by the source they copy, read from their folder once. */
  #versions: Map<string, Set<string>> | undefined
  readonly #converting = new Map<string, Promise<void>>()
  readonly #shapes = new Map<string, Shape>()
  /** A document table's copy as read into the engine, and the engine's tables of retired copies. */
  readonly #loaded = new Map<string, Loaded>()
  readonly #dropping: string[] = []
  readonly #lineage = new Map<string, { target: string; standing: Standing }>()
  /** The last run of each query, by folder and text, the most recently asked last. */
  readonly #queries = new Map<
    string,
    { version: string; run: Promise<{ grid: Grid; files: string[]; leftOut: LeftOut[] }> }
  >()
  readonly #answers = new Map<string, { input: string; answer: Promise<Embedded> }>()
  readonly #answerVersions = new Map<string, { input: string; version: string }>()
  readonly #gridPrints = new WeakMap<Grid, string>()
  #instance: Promise<Instance> | undefined
  #attached = 0
  #views = 0
  readonly #queryMs: number
  readonly #copyWaitMs: number
  #running = 0
  readonly #waiting: { start: () => void; lane: Lane | undefined }[] = []
  readonly #lanes = new WeakMap<Promise<unknown>, Lane>()
  readonly #connections = new Set<Connection>()
  #closing = false
  readonly #stats = new Map<string, Promise<DataStats>>()
  readonly #comparisons = new Map<string, Promise<Comparison>>()

  /** `scratch` takes the engine's spill files, so it must lie outside the served folder. */
  constructor(root: string, scratch: string, queryMs = QUERY_MS, copyWaitMs = COPY_WAIT_MS) {
    this.#root = root
    this.#own = path.join(scratch, 'engine', `${process.pid}-${startOf('self')}`)
    this.#queryMs = queryMs
    this.#copyWaitMs = copyWaitMs
  }

  async page(
    file: string,
    version: string,
    table?: string,
    read: Refinement & { rows?: number; offset?: number } = {},
  ): Promise<DataPage> {
    const format = await sniff(file)
    const size = fs.statSync(file).size
    const base = { format, size, version }
    const rows = Number.isFinite(read.rows)
      ? Math.min(Math.max(1, Math.floor(read.rows as number)), ROWS)
      : PAGE_ROWS
    const offset = Number.isFinite(read.offset) ? Math.max(0, Math.floor(read.offset as number)) : 0
    const refinement = { order: read.order, filter: read.filter, search: read.search, offset }

    try {
      switch (format) {
        case 'json':
        case 'yaml':
          return { ...base, ...(await nested(file, format, size)) }
        case 'sqlite':
          return {
            ...base,
            ...((read.filter || read.search) && table !== undefined
              ? await this.#queried(file, table, refinement, rows)
              : await this.#readSqlite(file, table, rows, read.order, offset)),
          }
        case 'duckdb':
          return { ...base, ...(await this.#database(file, table, rows, refinement)) }

        case 'sql': {
          const text = readRegularText(file)
          const ran = await this.query(text, path.dirname(file), { limit: QUERY_ROWS }).catch(
            (error: unknown) => error,
          )
          return ran instanceof Error || !('grid' in (ran as object))
            ? { ...base, text, error: this.#message(ran) }
            : { ...base, text, grid: (ran as { grid: Grid }).grid }
        }

        default:
          return { ...base, ...(await this.#tabular(file, format, rows, refinement)) }
      }
    } catch (error) {
      return { ...base, error: this.#message(error) }
    }
  }

  stats(file: string, version: string, table?: string, filter?: Filter): Promise<DataStats> {
    const key = JSON.stringify([file, version, table ?? null, filter ?? null])
    let held = this.#stats.get(key)

    if (!held) {
      const counting: Promise<DataStats> = this.#statsOf(file, table, filter).then(
        stats => ({ version, ...stats }),
        (error: unknown) => ({ version, total: 0, columns: [], error: this.#message(error) }),
      )
      held = counting
      this.#stats.set(key, counting)
      void counting.then(({ error }) => {
        if (error && timedOut(error) && this.#stats.get(key) === counting) {
          this.#stats.delete(key)
        }
      })

      for (const oldest of [...this.#stats.keys()].slice(0, -SHARED_KEPT)) {
        this.#stats.delete(oldest)
      }
    }

    return held
  }

  compare(
    file: string,
    version: string,
    table: string | undefined,
    spec: Compared,
  ): Promise<Comparison> {
    const key = JSON.stringify([file, version, table ?? null, spec])
    let held = this.#comparisons.get(key)

    if (!held) {
      const comparing: Promise<Comparison> = this.#compared(file, version, table, spec).catch(
        (error: unknown) => ({ version, sets: [], fields: [], error: this.#message(error) }),
      )
      held = comparing
      this.#comparisons.set(key, comparing)
      void comparing.then(({ error }) => {
        if (error && timedOut(error) && this.#comparisons.get(key) === comparing) {
          this.#comparisons.delete(key)
        }
      })

      for (const oldest of [...this.#comparisons.keys()].slice(0, -SHARED_KEPT)) {
        this.#comparisons.delete(oldest)
      }
    }

    return held
  }

  /**
   * A column's values among the records a filter and search keep, told apart as quotes match them, most
   * common first with their counts; one value past the list's length marks a column holding more.
   */
  async values(
    file: string,
    table: string | undefined,
    refinement: Refinement,
    column: number,
  ): Promise<{ values?: [string, number][]; error?: string }> {
    try {
      const values = await this.#over(file, table, async (source, run) => {
        const all = `select * from ${source}`
        const { columns } = await run(all, 0)

        if (!columns[column]) {
          throw new Error(`There is no column ${column + 1} to count.`)
        }

        const where = conditionsOf(columns, refinement)
        const trimmed = `regexp_replace(coalesce(${shownText(columns[column])}, ''), '^[${SPACE}]+|[${SPACE}]+$', '', 'g')`
        const counted = `select mode(folio_value) as folio_shown, count(*) as folio_count from (select ${trimmed} as folio_value from (${all}) folio_refined${where ? ` where ${where}` : ''}) folio_values where folio_value <> '' group by lower(folio_value)`
        const grid = await run(
          `select * from (${counted}) folio_counted order by folio_count desc, ${numeric('folio_shown')} nulls last, folio_shown collate nocase`,
          CATEGORIES + 1,
        )

        return grid.rows.map(([value, count]): [string, number] => [String(value), Number(count)])
      })

      return { values }
    } catch (error) {
      return { error: this.#message(error) }
    }
  }

  /**
   * Read what a part of a data file names: a database's table, or a path into a file's value - a
   * tabular file being its list of records - whose dotted steps are keys or list positions.
   */
  async embed(
    file: string,
    version: string,
    part: string,
    values?: Record<string, unknown>,
  ): Promise<Embedded> {
    try {
      const format = await sniff(file)

      if (format === 'sqlite' || format === 'duckdb') {
        if (!part) {
          return { version, error: "Name one of the database's tables after a #." }
        }

        const read =
          format === 'sqlite'
            ? await this.#readSqlite(file, part, EMBED_ROWS)
            : await this.#database(file, part, EMBED_ROWS)
        return { version, ...(read.error ? { error: read.error } : { grid: read.grid }) }
      }

      if (format === 'sql') {
        return this.embedQuery(readRegularText(file), path.dirname(file), version, part, values)
      }

      if (format === 'json' || format === 'yaml') {
        const read = await nested(file, format, fs.statSync(file).size)

        if (read.error || read.value === undefined) {
          return { version, error: read.error ?? 'The file is too large to embed.' }
        }

        return { version, value: walk(read.value, part) }
      }

      const read = await this.#tabular(file, format, EMBED_ROWS)

      if (read.error || !read.grid) {
        return { version, error: read.error ?? 'The file holds no rows.' }
      }

      return part
        ? { version, value: walk(records(read.grid), part) }
        : { version, grid: read.grid }
    } catch (error) {
      return error instanceof Reading
        ? { version, waiting: READING }
        : { version, error: this.#message(error) }
    }
  }

  /** Embed a query's result, or the value a part of it names, as a file's rows are embedded. */
  async embedQuery(
    sql: string,
    folder: string,
    version: string,
    part: string,
    values?: Record<string, unknown>,
  ): Promise<Embedded> {
    const read = (leftOut: LeftOut[] = []) => ({ version, ...(leftOut.length > 0 && { leftOut }) })

    try {
      const { grid, leftOut } = await this.#shared(sql, folder, version, values)
      return part
        ? { ...read(leftOut), value: walk(records(grid), part) }
        : { ...read(leftOut), grid }
    } catch (error) {
      return error instanceof Reading
        ? { version, waiting: READING }
        : {
            ...read(error instanceof ReadFailed ? error.leftOut : undefined),
            error: this.#message(error),
          }
    }
  }

  /** Run work several callers wait on in a lane of its own, so an urgent caller can raise it with `joined`. */
  apart<T>(work: () => Promise<T>): Promise<T> {
    const caller = LANE.getStore()
    const lane: Lane = {
      urgent: caller?.urgent === true,
      ...(caller?.shown && { shown: true }),
      waits: new Set(),
    }
    const done = LANE.run(lane, work)
    this.#lanes.set(done, lane)
    caller?.waits?.add(lane)
    return done
  }

  /**
   * Wait on work run `apart`; from an urgent caller its engine jobs, queued ones too, go first from now on.
   * Work run `apart` that waits on other such work raises it too, now and whenever it is raised later.
   */
  joined<T>(done: Promise<T>): Promise<T> {
    const lane = this.#lanes.get(done)
    const caller = LANE.getStore()

    if (lane) {
      caller?.waits?.add(lane)
      this.#raise(lane, caller)
    }

    return done
  }

  #raise(lane: Lane, by: Lane | undefined): void {
    const shown = by?.shown === true && !lane.shown
    const urgent = by?.urgent === true && !lane.urgent

    if (shown) {
      lane.shown = true
    }

    if (urgent) {
      lane.urgent = true

      for (
        let at = this.#waiting.findIndex(waiting => waiting.lane === lane);
        at >= 0 && this.#running < RUNNING;
        at = this.#waiting.findIndex(waiting => waiting.lane === lane)
      ) {
        this.#running++
        this.#waiting.splice(at, 1)[0].start()
      }
    }

    if (shown || urgent) {
      for (const inner of lane.waits ?? []) {
        this.#raise(inner, by)
      }
    }
  }

  /**
   * Run one SELECT whose file references resolve against `folder`, stopping it after 10 s and
   * keeping the first `limit` rows; it reads only the served folder. Names the files it read, and
   * those a pattern matched and left out as unreadable, on a failure too.
   * `absolute` also takes a quoted path starting with the served folder's own path.
   */
  async query(
    sql: string,
    folder: string,
    {
      limit = ROWS,
      whole = false,
      absolute = false,
      values,
    }: {
      limit?: number
      whole?: boolean
      absolute?: boolean
      values?: Record<string, unknown>
    } = {},
  ): Promise<{ grid: Grid; files: string[]; leftOut: LeftOut[] }> {
    return this.#with(async (connection, deadline) => {
      const run = runOn(connection, deadline)
      run.values = values
      const leftOut = () => [...run.leftOut].map(([at, reason]) => ({ path: at, reason }))

      try {
        for (;;) {
          try {
            run.readers = 0
            run.stacks.clear()
            const planned = await this.#plan(run, sql, folder, [], absolute)
            const grid = await gridOf(connection, planned, limit, false, whole)
            return { grid, files: [...run.files], leftOut: leftOut() }
          } catch (error) {
            if (!(await this.#readsPast(run, error))) {
              throw run.clash !== undefined && /^(Conversion|Binder) Error/.test(message(error))
                ? run.clash
                : error
            }

            if (Date.now() >= run.deadline) {
              throw new Error(this.#stopped('The query'))
            }
          }
        }
      } catch (error) {
        // The part an error escaped is kept against the error object, which a new Error would lose.
        if (
          partOf(error) !== undefined ||
          error instanceof Unreadable ||
          error instanceof Reading
        ) {
          throw error
        }

        let text = message(error)

        // Longest first, so a view numbered 1 never eats into one numbered 10.
        for (const [view, name] of [...run.views].sort(([a], [b]) => b.length - a.length)) {
          text = text.replaceAll(view, name)
        }

        throw new ReadFailed(this.#placed(text), leftOut())
      } finally {
        for (const alias of run.attached) {
          await connection.run(`detach ${alias}`).catch(() => {})
        }

        this.#release(run.held)
      }
    }, 'The query')
  }

  useComponents(components: ComponentFolders): void {
    this.#components = components
    this.#shipped = name => components.shipped(name)
  }

  resolve(reference: string, folder: string): Reference {
    return resolve(reference, this.#root, folder, false, this.#shipped)
  }

  /** Lend the folder model's blocks, so a document's part includes expand as its page shows them. */
  useBlocks(blocksOf: BlocksOf): void {
    this.#blocksOf = blocksOf
  }

  /** Names the state of the document tables given: it moves only when a change reaches one of them. */
  documentsVersion(tables: readonly string[]): string {
    return this.#documents?.versionOf(tables) ?? ''
  }

  /** Lend the folder's documents as tables, so queries read `folio.<name>` and `kind.<name>`. */
  useDocuments(documents: DocumentTables): void {
    this.#documents = documents
  }

  /** Lend the folders the model watches, so a pattern's walk is kept until a change in its folders is heard. */
  useFolders(folders: {
    watches(dir: string): boolean
    listenFolders(listener: (dir: string) => void): void
  }): void {
    this.#watches = dir => folders.watches(dir)
    this.#walks = new Walks(this.#watches)
    folders.listenFolders(dir => this.heard(dir))
  }

  /** Hear a folder in which a file changed before the model does, so no walk or plan through it is reused. */
  heard(dir: string): void {
    this.#walks?.heard(dir)
    this.#heardIn.set(dir, ++this.#heardCount)
  }

  /** A piece of a document's text as its page shows it, includes expanded. */
  shown(file: string, text: string): string {
    return expandText(this.#root, file, text, this.#blocksOf).text
  }

  /** A document's queries as its page shows and runs them, includes expanded. */
  documentQueries(file: string): QueryFence[] {
    const held = this.#fences.get(file)

    if (held?.files.every((read, at) => stampOf(read) === held.stamps[at])) {
      return held.queries
    }

    const began = Date.now()
    const expansion = expand(this.#root, file, this.#blocksOf)
    const queries = queriesOf(expansion)
    const files = [...new Set([file, ...expansion.files, ...expansion.through])]
    this.#fences.delete(file)

    // Such an expansion changes with no file stamp moving: blocks arrive later, a rewrite ends,
    // a file written after expand read it and before it is stamped.
    if (
      !expansion.partial &&
      expansion.emptyIncludes.length === 0 &&
      files.every(read => changedAt(read) < began - WRITE_CLOCK_SLACK_MS)
    ) {
      this.#fences.set(file, { queries, files, stamps: files.map(stampOf) })

      for (const oldest of [...this.#fences.keys()].slice(0, -FENCES_KEPT)) {
        this.#fences.delete(oldest)
      }
    }

    return queries
  }

  /** Only that query's includes, as named and as resolved; a target not there yet counts. */
  fenceIncludes(file: string, reference: string): string[] {
    const fence = this.#fenceOf(file, reference.slice(1).split('#')[0])
    const own = fence && queriesIn(readRegularText(file)).find(({ line }) => line === fence.line)

    if (!own) {
      return []
    }

    const { files, through } = expandText(this.#root, file, own.sql, this.#blocksOf)
    return [...files, ...through]
  }

  /** The data files a document's embeds, charts and queries read, as paths in the folder. */
  async dependencies(file: string): Promise<string[]> {
    const text = readRegularText(file)
    return this.dependenciesFrom(
      file,
      referencesIn(text, true),
      this.documentQueries(file).map(({ sql }) => sql),
    )
  }

  /** The data files a document's embeds and queries read, from what they name, already parsed. */
  async dependenciesFrom(file: string, references: string[], sqls: string[]): Promise<string[]> {
    return (await this.reachOf(file, references, sqls)).files
  }

  async reachOf(
    file: string,
    references: string[],
    sqls: string[],
  ): Promise<{ files: string[]; missing: string[]; walked: string[] }> {
    const folder = path.dirname(file)
    const found = new Set<string>()
    const missing = new Set<string>()
    const dirs = new Set<string>()
    const queries: { sql: string; folder: string; values?: Record<string, unknown> }[] = sqls.map(
      sql => ({ sql, folder }),
    )

    const absent = (error: unknown) => {
      if (!(error instanceof Unreadable)) {
        return
      }

      const { missing: first, unresolved, files = [], dirs: walked = [] } = error

      for (const at of unresolved ?? (first === undefined ? [] : [first])) {
        if (isInside(this.#root, at)) {
          missing.add(this.#relative(at))
        }
      }

      for (const read of files) {
        found.add(read)
      }

      for (const dir of walked) {
        dirs.add(dir)
      }
    }

    for (const key of references) {
      try {
        const { reference, options } = entryOf(key)

        if (reference.startsWith('#')) {
          const fence = options && this.#fenceOf(file, reference.slice(1).split('#')[0])

          if (fence) {
            queries.push({ sql: fence.sql, folder, values: options })
          }

          continue
        }

        const { file: read, format } = this.resolve(reference, folder)
        found.add(this.#relative(read))

        if (format === 'sql') {
          queries.push({ sql: readRegularText(read), folder: path.dirname(read), values: options })
        }
      } catch (error) {
        absent(error)
      }
    }

    for (const { sql, folder: from, values } of queries) {
      const planned = await this.#queryFiles(sql, from, [], undefined, values).catch(
        (error: unknown) => {
          absent(error)
          return { files: [], dirs: [] }
        },
      )

      for (const read of planned.files) {
        found.add(read)
      }

      for (const dir of planned.dirs) {
        dirs.add(dir)
      }
    }

    return { files: [...found].sort(), missing: [...missing].sort(), walked: [...dirs].sort() }
  }

  /**
   * Embed what a reference written in the document `from` names - a data file, a `.sql` file, or
   * `#<name>` for one of the document's own queries.
   * A file's version moves with every file it reads, a query's with its answer alone.
   */
  async embedReference(
    from: string,
    key: string,
    read?: Awaited<ReturnType<Data['reads']>>,
  ): Promise<Embedded> {
    const reading = read ?? (await this.reads(from, key))

    if (!reading.query) {
      return this.#embedOf(from, key, reading)
    }

    const memo = `${from}\0${key}`
    const held = this.#answers.get(memo)

    if (held?.input === reading.version) {
      this.#answers.delete(memo)
      this.#answers.set(memo, held)
      return this.joined(held.answer)
    }

    const answer = this.apart(async () => {
      const embedded = await this.#embedOf(from, key, reading)
      return { ...embedded, version: this.#answerVersion(embedded) }
    })
    const current = () => this.#answers.get(memo)?.answer ?? answer
    this.#answers.delete(memo)
    this.#answers.set(memo, { input: reading.version, answer })

    for (const oldest of [...this.#answers.keys()].slice(0, -SHARED_KEPT)) {
      this.#answers.delete(oldest)
    }

    void answer.then(
      ({ version, waiting, error }) => {
        // A timed-out version is kept so catch-up runs it once, its answer not, so a page's fetch tries again.
        const stopped = error !== undefined && timedOut(error)

        if ((waiting !== undefined || stopped) && this.#answers.get(memo)?.answer === answer) {
          this.#answers.delete(memo)
        }

        if (waiting === undefined && current() === answer) {
          this.#answerVersions.delete(memo)
          this.#answerVersions.set(memo, { input: reading.version, version })

          for (const oldest of [...this.#answerVersions.keys()].slice(0, -ANSWER_VERSIONS_KEPT)) {
            this.#answerVersions.delete(oldest)
          }
        }
      },
      () => {
        if (this.#answers.get(memo)?.answer === answer) {
          this.#answers.delete(memo)
        }
      },
    )

    return answer
  }

  /** The version `embedReference` answers, which runs a query's answer unless what it reads is unmoved. */
  async embedVersion(
    from: string,
    key: string,
    read: Awaited<ReturnType<Data['reads']>>,
  ): Promise<string> {
    return (
      this.heldEmbedVersion(from, key, read) ?? (await this.embedReference(from, key, read)).version
    )
  }

  /** The version `embedReference` answers when known without running a query; undefined when not. */
  heldEmbedVersion(
    from: string,
    key: string,
    read: Awaited<ReturnType<Data['reads']>>,
  ): string | undefined {
    if (!read.query) {
      return read.version
    }

    const memo = `${from}\0${key}`
    const held = this.#answerVersions.get(memo)

    if (held?.input !== read.version) {
      return undefined
    }

    this.#answerVersions.delete(memo)
    this.#answerVersions.set(memo, held)
    return held.version
  }

  async #embedOf(
    from: string,
    key: string,
    { version, used }: Awaited<ReturnType<Data['reads']>>,
  ): Promise<Embedded> {
    const folder = path.dirname(from)
    const { reference, options } = entryOf(key)
    const values = used ?? options

    if (reference.startsWith('#')) {
      const [name, ...part] = reference.slice(1).split('#')
      const fence = this.#fenceOf(from, name)

      return fence
        ? {
            ...(await this.embedQuery(fence.sql, folder, version, part.join('#'), values)),
            version,
          }
        : { version, error: `No query named ${name} in this document.` }
    }

    try {
      const { file, part } = this.resolve(reference, folder)
      return { ...(await this.embed(file, version, part, values)), version }
    } catch (error) {
      return { version, error: messageOf(error) }
    }
  }

  #answerVersion({ grid, value, error, waiting }: Embedded): string {
    const shown = grid
      ? { grid: this.#gridPrint(grid) }
      : error !== undefined
        ? { error }
        : waiting !== undefined
          ? { waiting }
          : { value }

    return createHash('sha1')
      .update(JSON.stringify(shown) ?? '')
      .digest('hex')
      .slice(0, 16)
  }

  #gridPrint(grid: Grid): string {
    const held = this.#gridPrints.get(grid)

    if (held !== undefined) {
      return held
    }

    const print = createHash('sha1').update(JSON.stringify(grid)).digest('hex')
    this.#gridPrints.set(grid, print)
    return print
  }

  /**
   * The files a reference in the document `from` reads, through its queries, and a missing one; its
   * version moves with each of them and, for one of the document's own queries, with that query's text.
   */
  async reads(
    from: string,
    key: string,
    seen?: Map<string, string | undefined>,
  ): Promise<{
    files: string[]
    version: string
    /** Each file's version as the version was worked out from it, its path for one not there. */
    stamps: string[]
    missing?: string
    tables?: string[]
    dirs?: string[]
    /** The files read through a link on the way, as the reference or query names them. */
    written?: string[]
    used?: Record<string, unknown>
    query?: true
  }> {
    const read: string[] = []
    let reference = key

    try {
      const entry = entryOf(key)
      reference = entry.reference
      const { files, written, sql, documents, dirs, used, query } = await this.#readsOf(
        from,
        reference,
        read,
        entry.options,
      )
      // While the folder is read the tables move with every document; what reads them moves once it is whole.
      const tables =
        this.#documents?.ready === false ? READING : this.#documents?.versionOf(documents)
      const moved = documents.length > 0 ? `${sql}\0${tables}` : sql
      const named = Object.keys(used).length > 0 ? `${moved}\0${JSON.stringify(used)}` : moved
      const reached = [...dirs, ...this.#placesOf(reference, files)]
      return {
        files,
        ...versioned(files, named, seen),
        ...(written.length > 0 && { written }),
        used,
        ...(documents.length > 0 && { tables: documents }),
        ...(reached.length > 0 && { dirs: reached }),
        ...(query && { query }),
      }
    } catch (error) {
      const unreadable = error instanceof Unreadable ? error : undefined

      // Asked again on any change to the documents, so the end of the folder's first reading is heard.
      if (error instanceof Reading) {
        return {
          files: read,
          ...versioned(read, READING, seen),
          tables: [],
          ...(querying(reference, read) && { query: true as const }),
        }
      }

      // A query file that fails stays read, so fixing it is heard and moves the version.
      const reached = [...(unreadable?.dirs ?? []), ...this.#placesOf(reference, read)]
      return {
        files: read,
        ...(read.length > 0 ? versioned(read, MISSING, seen) : { version: MISSING, stamps: [] }),
        ...(unreadable?.missing && { missing: unreadable.missing }),
        ...(reached.length > 0 && { dirs: reached }),
        ...(querying(reference, read) && { query: true as const }),
      }
    }
  }

  #placesOf(reference: string, files: string[]): string[] {
    return reference.startsWith(SHIPPED) || files.some(file => !isInside(this.#root, file))
      ? (this.#components?.places() ?? [])
      : []
  }

  /**
   * Stop the engine: running jobs are interrupted, queued ones never start, and none of them answers.
   * Node's exit waits for the engine's running work, which no timer interrupts once exit has begun.
   */
  async close(): Promise<void> {
    this.#closing = true
    const until = Date.now() + CLOSE_WAIT_MS

    while (this.#running > 0 && Date.now() < until) {
      for (const connection of this.#connections) {
        connection.interrupt()
      }

      await new Promise(resolve => setTimeout(resolve, CLOSE_POLL_MS))
    }

    const instance = await this.#instance
    instance?.closeSync()
  }

  /**
   * Embeds sharing a query share its run at one version of all it reads: asked while it runs or after,
   * until that version moves, the query runs once for all of them. Without a version nothing is shared.
   */
  #shared(
    sql: string,
    folder: string,
    version: string,
    values?: Record<string, unknown>,
  ): Promise<{ grid: Grid; files: string[]; leftOut: LeftOut[] }> {
    if (!version) {
      return this.query(sql, folder, { limit: QUERY_ROWS, values })
    }

    const key =
      values && Object.keys(values).length > 0
        ? `${folder}\0${sql}\0${JSON.stringify(values)}`
        : `${folder}\0${sql}`
    const held = this.#queries.get(key)

    if (held?.version === version) {
      this.#queries.delete(key)
      this.#queries.set(key, held)
      return this.joined(held.run)
    }

    const run = this.apart(() => this.query(sql, folder, { limit: QUERY_ROWS, values }))
    this.#queries.delete(key)
    this.#queries.set(key, { version, run })
    run.catch(() => {
      if (this.#queries.get(key)?.run === run) {
        this.#queries.delete(key)
      }
    })

    for (const oldest of [...this.#queries.keys()].slice(0, -SHARED_KEPT)) {
      this.#queries.delete(oldest)
    }

    return run
  }

  /**
   * A malformed file is read again leniently, so the page shows what parses beside the whole of what went
   * wrong and how many rows it had to leave out.
   */
  async #tabular(
    file: string,
    format: Format,
    limit: number,
    paged?: Refinement & { offset: number },
  ): Promise<Partial<DataPage>> {
    const { read, stamp } = this.#readable(file, format)
    const note =
      stamp === undefined ? {} : { note: 'The last line is not complete yet, so it is left out.' }

    try {
      if (!paged) {
        return { grid: await this.#grid(scan(read, format, false), limit, false), ...note }
      }

      const copy = format === 'parquet' ? undefined : this.#columnar(file, read, format, stamp)
      const claimed = copy ? this.#claim(copy.target) : []

      try {
        if (
          copy &&
          !paged.order?.length &&
          !paged.filter &&
          !paged.search &&
          paged.offset === 0 &&
          !(await settledWithin(copy.made, Math.min(this.#copyWaitMs, this.#queryMs)))
        ) {
          const grid = await this.#grid(scan(read, format, false), limit, false)
          return { grid, counting: true, ...note }
        }

        await copy?.made

        const found = await this.#with(connection =>
          pageOf(
            connection,
            `select * from read_parquet(${literal(copy?.target ?? read)})`,
            paged,
            limit,
          ),
        )

        return { ...found, ...note }
      } finally {
        this.#release(claimed)
      }
    } catch (error) {
      if (format === 'parquet') {
        throw error
      }

      const offset = paged?.offset ?? 0
      const lenient = await this.#with(async connection => {
        const all = `select * from ${scan(read, format, true)}`
        const sql = paged
          ? refinedSql(all, await columnsOf(connection, all), paged, undefined, offset)
          : all
        const grid = await gridOf(connection, sql, limit, true, paged !== undefined)
        const dropped =
          format === 'jsonl'
            ? 0
            : Number(
                (
                  await connection.runAndReadAll('select count(*) from reject_errors')
                ).getRowsJS()[0][0],
              )
        const total = (grid.total ?? 0) + offset
        return { grid: { ...grid, total, partial: offset + grid.rows.length < total }, dropped }
      }).catch(() => undefined)
      const left = lenient?.dropped
        ? `\n\n${lenient.dropped} ${lenient.dropped === 1 ? 'row' : 'rows'} could not be read and ${lenient.dropped === 1 ? 'is' : 'are'} left out.`
        : ''

      return {
        error: `${this.#message(error, true)}${left}`,
        ...(lenient && { grid: lenient.grid }),
        ...note,
      }
    }
  }

  /**
   * Copied once per version: a read of the copy takes the columns it needs, not every line's text.
   * Copying is an engine job of its own without the time limit, so a file of any size is copied.
   */
  #columnar(
    file: string,
    read: string,
    format: Format,
    stamp?: string,
  ): { target: string; made: Promise<void> } {
    const target = this.#copyName(file, 'parquet', undefined, stamp)
    let made = this.#converting.get(target)

    if (!made) {
      made = this.apart(() =>
        (fs.existsSync(target)
          ? Promise.resolve()
          : this.#with(
              async connection => {
                const written = `${target}.${randomUUID()}.tmp`

                try {
                  await connection.run(
                    `copy (select * from ${scan(read, format, false)}) to ${literal(written)} (format parquet)`,
                  )
                  fs.renameSync(written, target)

                  // A newer version retired it while it was being made.
                  if (!this.#copies.has(target)) {
                    fs.rmSync(target, { force: true })
                  }
                } finally {
                  fs.rmSync(written, { force: true })
                }
              },
              'The copy',
              false,
            )
        ).finally(() => this.#converting.delete(target)),
      )
      made.catch(() => {})
      this.#converting.set(target, made)
    }

    return { target, made: this.joined(made) }
  }

  #readable(file: string, format: Format): { read: string; stamp?: string } {
    const cut = format === 'jsonl' ? unfinished(file) : undefined
    return cut
      ? { read: this.#cut(file, cut), stamp: `${fileVersion(file)}\0${cut.bytes}` }
      : { read: file }
  }

  /**
   * Two reads of the rows counted: the first finds each column's fill, distinct values and range, the
   * second bins numbers and dates across that range and counts the values of the other columns.
   */
  async #statsOf(
    file: string,
    table: string | undefined,
    filter: Filter | undefined,
  ): Promise<Omit<DataStats, 'version'>> {
    return this.#over(file, table, async (source, run) => {
      const columns = (await run(`select * from ${source}`, 0)).columns
      const where = filter && whereOf(filter, columns)
      const rows = `${source}${where ? ` where ${where}` : ''}`
      const kinds = columns.map(({ type }) => kindOf(type))
      const asked = ['count(*)']
      const places: number[][] = []

      for (const [index, kind] of kinds.entries()) {
        const named = identifier(columns[index].name)
        const parts = firstParts(kind, named, columns[index].type)

        places.push(parts.map((_, offset) => asked.length + offset))
        asked.push(...parts)
      }

      const first = (
        await run(
          `select ${asked.map((part, at) => `${part} as s${at}`).join(', ')} from ${rows}`,
          1,
        )
      ).rows[0]
      const number = (at: number) => (first[at] === null ? undefined : Number(first[at]))
      const pivots = new Map<ColumnStats, number>()
      const found: ColumnStats[] = columns.map(({ name, type }, index) => {
        const [filledAt, ...more] = places[index]
        const filled = number(filledAt) ?? 0
        const kind = filled === 0 ? 'empty' : kinds[index]
        const stats: ColumnStats = { name, kind, filled }

        if (kind === 'number' || kind === 'date') {
          Object.assign(stats, {
            distinct: number(more[0]),
            low: number(more[1]),
            high: number(more[2]),
            median: number(more[3]),
            whole: kind === 'number' && /INT/.test(type),
          })

          // A mass at the lowest value makes it the median: a higher share shows the tail.
          const pivot = more
            .slice(3)
            .map(number)
            .find(share => share !== undefined && share > (stats.low ?? 0))

          if (kind === 'number' && pivot !== undefined) {
            pivots.set(stats, pivot)
          }
        } else if (kind === 'boolean' || kind === 'text') {
          stats.distinct = number(more[0])
        } else if (kind === 'nested' && more.length === 2) {
          stats.lengths = [number(more[0]) ?? 0, number(more[1]) ?? 0]
        }

        return stats
      })
      const spreads: string[] = []
      const reads: ((counts: Record<string, number>) => void)[] = []

      // Only the commonest values leave the engine: counts of thousands of values get cut short.
      const commonest = (stats: ColumnStats, named: string) => {
        spreads.push(
          `list_slice(list_sort(list_transform(map_entries(histogram(${named}::varchar)), lambda e: {'n': -(e.value::bigint), 'k': e.key})), 1, ${STAT_TOP})`,
        )
        reads.push(counts => {
          stats.top = (counts as unknown as { n: number; k: string }[]).map(({ n, k }) => [k, -n])
        })
      }

      for (const [index, stats] of found.entries()) {
        const named = identifier(columns[index].name)

        if (
          (stats.kind === 'number' || stats.kind === 'date') &&
          stats.low !== undefined &&
          stats.high !== undefined &&
          stats.high > stats.low
        ) {
          const value =
            stats.kind === 'date' ? epochOf(named, columns[index].type) : `${named}::double`
          const { sql, count } = binning(stats, value, pivots.get(stats))

          spreads.push(`histogram(${sql})`)
          reads.push(counts => {
            stats.bins = Array.from({ length: count }, (_, bin) => Number(counts[bin] ?? 0))
          })

          // A number of few values also names them: a comparison by it groups by its values.
          if (stats.kind === 'number' && (stats.distinct ?? 0) <= COMPARED_GROUPS) {
            commonest(stats, named)
          }
        } else if (
          (stats.kind === 'boolean' || stats.kind === 'text') &&
          (stats.distinct ?? 0) <= STAT_DISTINCT
        ) {
          commonest(stats, named)
        }
      }

      if (spreads.length > 0) {
        const second = (
          await run(
            `select ${spreads.map((part, at) => `${part} as h${at}`).join(', ')} from ${rows}`,
            1,
            true,
          )
        ).rows[0]

        for (const [index, read] of reads.entries()) {
          const cell = second[index]

          // Values too long to keep whole lose their column's commonest, not the file's counts.
          try {
            read(typeof cell === 'string' ? JSON.parse(cell) : {})
          } catch (error) {
            if (!(error instanceof SyntaxError)) {
              throw error
            }
          }
        }
      }

      return { total: number(0) ?? 0, columns: found, ...(where && { where }) }
    })
  }

  /** Only numbers leave the engine, a count per value or bin: a histogram's map is cut at the cell limit. */
  async #compared(
    file: string,
    version: string,
    table: string | undefined,
    spec: Compared,
  ): Promise<Comparison> {
    // Counted before taking a place: counted inside one, it could wait for a place it never gets.
    const whole = await this.stats(file, version, table)
    const counted = spec.filter ? await this.stats(file, version, table, spec.filter) : whole

    if (whole.error || counted.error) {
      throw new Error(whole.error ?? counted.error)
    }

    return this.#over(file, table, async (source, run) => {
      const columns = (await run(`select * from ${source}`, 0)).columns
      const within = spec.filter && whereOf(spec.filter, columns)
      const own = [spec.by, spec.filter?.field]
      let sets: { label: string; where: string }[]

      if (spec.by === undefined) {
        if (!within) {
          throw new Error('Name a filter or a field to compare by.')
        }

        sets = [
          { label: 'here', where: within },
          { label: 'elsewhere', where: `not coalesce((${within}), false)` },
        ]
      } else {
        const named = spec.by
        const by = counted.columns.find(({ name }) => name === named)

        if (!by?.top || by.top.length < 2 || (by.distinct ?? 0) > COMPARED_GROUPS) {
          throw new Error(`Records compare by a field of 2 to ${COMPARED_GROUPS} values.`)
        }

        sets = by.top.map(([label]) => {
          const where = whereOf({ field: named, eq: label }, columns)
          return { label, where: within ? `${within} and ${where}` : where }
        })
      }

      const binned: string[] = []
      const asked = ['count(*)']
      const reads: ((
        at: (index: number) => number[],
      ) => Omit<FieldComparison, 'standing'> & { lead: { share: number; at: number }[] })[] = []

      for (const stats of whole.columns) {
        const named = identifier(stats.name)
        const start = asked.length

        if (own.includes(stats.name)) {
          continue
        }

        if ((stats.kind === 'boolean' || stats.kind === 'text') && stats.top) {
          const commonest = counted.columns.find(({ name }) => name === stats.name)?.top ?? []
          const labels = [...new Set([...stats.top, ...commonest].map(([label]) => label))]
          asked.push(
            `count(${named})`,
            ...labels.map(
              label =>
                `count(*) filter (where ${whereOf({ field: stats.name, eq: label }, columns)})`,
            ),
          )
          reads.push(at => {
            const counts = at(0)
            const filled = at(start)
            const each = labels.map((_, index) => at(start + 1 + index))
            const share = (ns: number[]) => ns.map((n, set) => n / Math.max(1, counts[set]))
            const values = [
              ...labels.map((label, index) => ({ label, shares: share(each[index]) })),
              { label: '(empty)', shares: share(counts.map((n, set) => n - filled[set])) },
            ]
            const other = share(
              filled.map((n, set) => n - each.reduce((sum, ns) => sum + ns[set], 0)),
            )

            return {
              name: stats.name,
              kind: stats.kind,
              distance: farthest([...values.map(({ shares }) => shares), other]),
              lead: sets.map((_, set) => leading(values.map(({ shares }) => shares[set]))),
              gap: Math.max(...values.map(({ shares }) => apart(shares))),
              values: values
                .map((found, index) => ({ ...found, index }))
                .filter(({ shares }) => shares.some(n => n > 0))
                .sort((x, y) => near(apart(y.shares)) - near(apart(x.shares)) || y.index - x.index)
                .slice(0, 4)
                .map(({ label, shares }) => ({ label, shares })),
            }
          })
        } else if (
          (stats.kind === 'number' || stats.kind === 'date') &&
          stats.bins &&
          stats.median !== undefined
        ) {
          const type = columns.find(({ name }) => name === stats.name)?.type ?? ''
          const value = stats.kind === 'date' ? epochOf(named, type) : `${named}::double`
          const bin = `folio_bin_${binned.length}`
          const count = stats.bins.length

          binned.push(`${binning({ ...stats }, value).sql} as ${bin}`)
          asked.push(
            `count(${value})`,
            `median(${value})`,
            `count(*) filter (where ${value} > ${stats.median})`,
            ...Array.from(
              { length: count },
              (_, index) => `count(*) filter (where ${bin} = ${index})`,
            ),
          )
          reads.push(at => {
            const counts = at(0)
            const filled = at(start)
            const bins = Array.from({ length: count }, (_, index) => at(start + 3 + index))
            const above = at(start + 2).map((n, set) => n / Math.max(1, filled[set]))
            const share = (ns: number[]) => ns.map((n, set) => n / Math.max(1, counts[set]))
            const spread = [...bins.map(share), share(counts.map((n, set) => n - filled[set]))]

            return {
              name: stats.name,
              kind: stats.kind,
              distance: farthest(spread),
              lead: sets.map((_, set) => leading(spread.map(shares => shares[set]))),
              gap: apart(above),
              medians: sets.map((_, set) => (filled[set] > 0 ? at(start + 1)[set] : null)),
              bins: sets.map((_, set) => bins.map(ns => ns[set])),
            }
          })
        }
      }

      const placed = `case ${sets.map(({ where }, index) => `when coalesce((${where}), false) then ${index}`).join(' ')} end`
      const grid = await run(
        `select folio_set, ${asked.map((part, index) => `${part} as c${index}`).join(', ')}
         from (select *, ${[`${placed} as folio_set`, ...binned].join(', ')} from ${source})
         where folio_set is not null group by folio_set`,
        sets.length,
      )
      const rows = sets.map((_, index) => grid.rows.find(row => Number(row[0]) === index))
      const at = (index: number) => rows.map(row => Number(row?.[index + 1] ?? 0))
      const fields = reads
        .map(read => read(at))
        .map(({ lead, ...found }) => ({
          ...found,
          standing: standingOf(found.distance, spec.by === undefined ? lead.slice(0, 1) : lead),
        }))
        .sort((x, y) => y.gap - x.gap)

      return {
        version,
        sets: sets.map(({ label }, index) => ({ label, count: at(0)[index] })),
        fields,
        ...(spec.by !== undefined && {
          query: groupedQuery(this.#rooted(file, table), spec.by, within, fields, columns),
        }),
      }
    })
  }

  #rooted(file: string, table: string | undefined): string {
    return `/${path.relative(this.#root, file).split(path.sep).join('/')}${table === undefined ? '' : `#${table}`}`
  }

  /** A text file's rows are read through its Parquet copy, many times faster than through its text. */
  async #over<T>(
    file: string,
    table: string | undefined,
    work: (
      source: string,
      run: (sql: string, limit: number, whole?: boolean) => Promise<Grid>,
    ) => Promise<T>,
  ): Promise<T> {
    const format = await sniff(file)

    if (format === 'sqlite' || format === 'duckdb') {
      if (table === undefined) {
        throw new Error("Name one of the database's tables.")
      }

      return work(
        literal(`${path.basename(file)}#${table}`),
        async (sql, limit, whole) =>
          (await this.query(sql, path.dirname(file), { limit, whole })).grid,
      )
    }

    if (format !== 'csv' && format !== 'tsv' && format !== 'jsonl' && format !== 'parquet') {
      throw new Error("Only a table's rows are counted.")
    }

    const { read, stamp } = this.#readable(file, format)
    const copy = format === 'parquet' ? undefined : this.#columnar(file, read, format, stamp)
    const claimed = copy ? this.#claim(copy.target) : []

    try {
      // Waited for outside the count's own place, which would otherwise wait on a place of its own.
      await copy?.made

      return await this.#with(
        connection =>
          work(`read_parquet(${literal(copy?.target ?? read)})`, (sql, limit, whole) =>
            gridOf(connection, sql, limit, false, whole),
          ),
        'The count',
      )
    } finally {
      this.#release(claimed)
    }
  }

  /** A SQLite table read through the engine when filtered or searched: the conditions are written in its SQL. */
  async #queried(
    file: string,
    table: string,
    refinement: Refinement & { offset: number },
    limit: number,
  ): Promise<Partial<DataPage>> {
    return this.#over(file, table, async (source, run) => {
      const all = `select * from ${source}`
      const { columns } = await run(all, 0)
      const grid = await run(refinedSql(all, columns, refinement, limit, refinement.offset), limit)
      const [matching, count] = await Promise.all(
        [countSql(all, columns, refinement), `select count(*) from ${source}`].map(async sql =>
          Number((await run(sql, 1)).rows[0][0]),
        ),
      )
      return { table, count, grid: paged(grid, matching, refinement.offset) }
    })
  }

  /** A file's complete lines, copied once per version beside the spill files, the older copies removed. */
  #cut(file: string, { bytes, mtimeMs }: { bytes: number; mtimeMs: number }): string {
    const stem = createHash('sha1').update(file).digest('hex').slice(0, 16)
    const folder = path.join(this.#own, 'cut')
    const version = fileVersion(file) ?? String(mtimeMs)
    const target = path.join(folder, `${stem}-${version}-${bytes}.jsonl`)

    fs.mkdirSync(folder, { recursive: true })

    if (!fs.existsSync(target)) {
      const written = `${target}.${randomUUID()}.tmp`
      const handle = openRegular(file)
      const buffer = Buffer.alloc(bytes)

      try {
        fs.readSync(handle, buffer, 0, bytes, 0)
      } finally {
        fs.closeSync(handle)
      }

      fs.writeFileSync(written, buffer)
      fs.renameSync(written, target)
    }

    for (const old of fs.readdirSync(folder)) {
      const copy = path.join(folder, old)

      if (old.startsWith(`${stem}-`) && copy !== target && !old.endsWith('.tmp')) {
        fs.rmSync(copy, { force: true })
        this.#copies.delete(copy)
      }
    }

    this.#copies.set(target, { source: this.#relative(file), holders: 0, stale: false })
    return target
  }

  /** The engine names files by their absolute path; the reader knows them by their place in the folder. */
  #message(error: unknown, whole = false): string {
    const text = error instanceof Error ? error.message : `${error}`

    if (/^INTERRUPT Error/.test(text)) {
      return this.#stopped('The read')
    }

    return this.#placed(whole ? text.trim() : message(error))
  }

  #placed(text: string): string {
    let shown = text

    for (const [copy, { source }] of this.#copies) {
      shown = shown.replaceAll(copy, source)
    }

    return shown
      .replaceAll(`${this.#own}${path.sep}`, '')
      .replaceAll(`${this.#root}${path.sep}`, '')
  }

  async #grid(source: string, limit: number, whole: boolean): Promise<Grid> {
    return this.#with(connection =>
      gridOf(connection, `select * from ${source}`, limit, false, whole),
    )
  }

  async #database(
    file: string,
    table?: string,
    limit = ROWS,
    paged?: Refinement & { offset: number },
  ): Promise<Partial<DataPage>> {
    return this.#with(async connection => {
      const alias = `folio_${++this.#attached}`

      await connection.run(`attach ${literal(file)} as ${alias} (read_only)`)

      try {
        const found = (
          await connection.runAndReadAll(
            `select schema_name, table_name from duckdb_tables() where database_name = ${literal(alias)}
             union select schema_name, view_name from duckdb_views() where database_name = ${literal(alias)} and not internal`,
          )
        )
          .getRowsJS()
          .map(([schema, name]) => ({ schema: String(schema), name: String(name) }))
        // A table outside the main schema is named with its schema, as a query names it.
        const named = new Map(
          found.map(({ schema, name }) => [
            schema === 'main' ? name : `${schema}.${name}`,
            { schema, name },
          ]),
        )
        const names = [...named.keys()].sort()

        const qualified = (name: string) => {
          const { schema, name: bare } = must(named.get(name), `the table ${name}`)
          return `${alias}.${identifier(schema)}.${identifier(bare)}`
        }

        const read = async (name: string, limit: number, whole = false): Promise<DataTable> => {
          const first = await gridOf(
            connection,
            `select * from ${qualified(name)}`,
            limit,
            false,
            whole,
          )
          const counted = await connection.runAndReadAll(`select count(*) from ${qualified(name)}`)
          const total = Number(counted.getRowsJS()[0][0])

          return { name, columns: first.columns, total, first: { ...first, total } }
        }

        if (table !== undefined) {
          if (!names.includes(table)) {
            return { table, error: `No table named ${table} in this database.` }
          }

          const all = `select * from ${qualified(table)}`
          const one = paged
            ? await pageOf(connection, all, paged, limit).catch((error: unknown) => ({
                error: this.#message(error),
              }))
            : await read(table, limit).then(
                ({ first }) => ({ grid: first }),
                (error: unknown) => ({ error: this.#message(error) }),
              )
          return { table, ...one }
        }

        const tables: DataTable[] = []

        for (const name of names) {
          tables.push(
            await read(name, FIRST_ROWS, true).catch((error: unknown) =>
              broken(name, this.#message(error)),
            ),
          )
        }

        return { tables }
      } finally {
        await connection.run(`detach ${alias}`)
      }
    })
  }

  async #readsOf(
    from: string,
    reference: string,
    read: string[],
    values?: Record<string, unknown>,
  ): Promise<{
    files: string[]
    written: string[]
    sql: string
    documents: string[]
    dirs: string[]
    used: Record<string, unknown>
    query: boolean
  }> {
    const folder = path.dirname(from)
    const absolute = (files: string[]) => files.map(file => path.join(this.#root, file))

    if (reference.startsWith('#')) {
      const fence = this.#fenceOf(from, reference.slice(1).split('#')[0])

      if (!fence) {
        return { files: [], written: [], sql: '', documents: [], dirs: [], used: {}, query: true }
      }

      const { files, written, documents, dirs, used } = await this.#queryFiles(
        fence.sql,
        folder,
        [],
        read,
        values,
      )
      return {
        files: absolute(files),
        written,
        sql: fence.sql,
        documents,
        dirs,
        used,
        query: true,
      }
    }

    const { file, written, format } = this.resolve(reference, folder)

    if (format !== 'sql') {
      return {
        files: [file],
        written: [written],
        sql: '',
        documents: [],
        dirs: [],
        used: {},
        query: false,
      }
    }

    const text = readRegularText(file)
    read.push(file)
    const {
      files,
      written: within,
      documents,
      dirs,
      used,
    } = await this.#queryFiles(text, path.dirname(file), [file], read, values)
    return {
      files: [file, ...absolute(files)],
      written: [written, ...within],
      sql: '',
      documents,
      dirs,
      used,
      query: true,
    }
  }

  /** The files a query in the document `file` reads, and the one it names that is not there. */
  async queryReads(
    file: string,
    sql: string,
  ): Promise<{ files: string[]; missing?: string; tables?: string[]; dirs?: string[] }> {
    try {
      const { files, documents, dirs } = await this.#queryFiles(sql, path.dirname(file), [])
      return {
        files,
        ...(documents.length > 0 && { tables: documents }),
        ...(dirs.length > 0 && { dirs }),
      }
    } catch (error) {
      const unreadable = error instanceof Unreadable ? error : undefined
      return {
        files: [],
        ...(unreadable?.missing && { missing: unreadable.missing }),
        ...(unreadable?.dirs && { dirs: unreadable.dirs }),
      }
    }
  }

  #fenceOf(from: string, key: string): QueryFence | undefined {
    return this.documentQueries(from).find(query =>
      key.startsWith('@') ? `@${query.line}` === key : query.name === key,
    )
  }

  /**
   * Callers asking alike before another folder change is heard share one plan.
   * One whose folders were all watched is kept until a change is heard in one of them.
   * At most two run at once, so a burst of them never starves the folder model.
   */
  async #queryFiles(
    sql: string,
    folder: string,
    nesting: string[],
    read: string[] = [],
    values?: Record<string, unknown>,
  ): Promise<PlannedFiles> {
    const key = `${folder}\0${nesting.join('\0')}\0${sql}\0${values ? JSON.stringify(values) : ''}`
    let held = this.#planned.get(key)

    if (!(held && this.#planHolds(held.heard, held.folders))) {
      const planned: string[] = []
      const planning: Plan = {
        heard: this.#heardCount,
        read: planned,
        done: this.#planSlot(() =>
          this.#filesOf(this.#parser, sql, folder, nesting, planned, values),
        ),
      }
      held = planning
      this.#planned.delete(key)
      this.#planned.set(key, planning)
      planning.done.then(
        planned => {
          const read = [...planned.files.map(file => path.join(this.#root, file)), ...planning.read]
          const watched =
            !planned.linked &&
            planned.dirs.every(dir => this.#watches(dir)) &&
            read.every(file => this.#watches(path.dirname(file)))

          if (!watched && this.#planned.get(key) === planning) {
            this.#planned.delete(key)
          } else {
            planning.folders = this.#foldersOf([
              ...planned.dirs,
              ...read.map(file => path.dirname(file)),
              folder,
            ])
          }
        },
        () => {
          if (this.#planned.get(key) === planning) {
            this.#planned.delete(key)
          }
        },
      )

      for (const old of this.#planned.keys()) {
        if (this.#planned.size <= PLANNED_KEPT) {
          break
        }

        this.#planned.delete(old)
      }
    }

    try {
      return await held.done
    } finally {
      read.push(...held.read)
    }
  }

  #planHolds(count: number, folders?: string[]): boolean {
    return folders
      ? folders.every(dir => (this.#heardIn.get(dir) ?? 0) <= count)
      : count === this.#heardCount
  }

  #foldersOf(dirs: string[]): string[] {
    const found = new Set<string>()

    for (const dir of dirs) {
      for (let at = dir; !found.has(at) && (at === this.#root || isInside(this.#root, at)); ) {
        found.add(at)
        at = path.dirname(at)
      }
    }

    return [...found]
  }

  async #planSlot<T>(work: () => Promise<T>): Promise<T> {
    if (this.#planning >= PLANNING) {
      await new Promise<void>(start => this.#planQueue.push(start))
    } else {
      this.#planning++
    }

    try {
      return await work()
    } finally {
      const next = this.#planQueue.shift()

      if (next) {
        next()
      } else {
        this.#planning--
      }
    }
  }

  /** Only a parse takes an engine place, and only while it runs, so nested planning never waits on itself. */
  async #filesOf(
    parser: Runner,
    sql: string,
    folder: string,
    nesting: string[],
    read: string[],
    values?: Record<string, unknown>,
  ): Promise<PlannedFiles> {
    const nested: PlannedFiles = {
      files: [],
      documents: [],
      dirs: [],
      linked: false,
      written: [],
      used: {},
    }
    const unresolved: string[] = []

    const merged = (error: unknown) => {
      if (!(error instanceof Unreadable) || error.unresolved === undefined) {
        throw error
      }

      error.unresolved = [...error.unresolved, ...unresolved]
      error.files = [...(error.files ?? []), ...nested.files]
      error.dirs = [...(error.dirs ?? []), ...nested.dirs]

      return error
    }

    const planned = await plan(
      parser,
      sql,
      this.#root,
      folder,
      async reference => {
        const { file, format } =
          Array.isArray(reference) || 'readers' in reference ? { file: '', format: '' } : reference

        if (format === 'sql' && !nesting.includes(file) && nesting.length < NESTING) {
          read.push(file)
          const text = readRegularText(file)
          const inner = await this.#filesOf(
            parser,
            text,
            path.dirname(file),
            [...nesting, file],
            read,
            values,
          ).catch(error => {
            // A query file that cannot be planned reads nothing more; the query's own files still count.
            if (!(error instanceof Unreadable) || error.unresolved === undefined) {
              return { files: [], documents: [], dirs: [], linked: false, written: [], used: {} }
            }

            unresolved.push(...error.unresolved)
            return {
              files: error.files ?? [],
              documents: [],
              dirs: error.dirs ?? [],
              linked: false,
              written: [],
              used: {},
            }
          })
          nested.files.push(...inner.files)
          nested.written.push(...inner.written)
          nested.documents.push(...inner.documents)
          nested.dirs.push(...inner.dirs)
          nested.linked ||= inner.linked
          Object.assign(nested.used, inner.used)
        }

        return 'folio_unread'
      },
      {
        documents: this.#documents && (async () => 'folio_unread'),
        walks: this.#walks,
        filesOnly: true,
        shipped: this.#shipped,
        values,
      },
    ).catch(error => {
      throw merged(error)
    })

    if (unresolved.length > 0) {
      throw new Unreadable(`No data file at ${unresolved[0]}.`, {
        missing: unresolved[0],
        unresolved,
        files: [...planned.files, ...nested.files],
        dirs: [...planned.dirs, ...nested.dirs],
      })
    }

    return {
      files: [...planned.files, ...nested.files],
      documents: [...planned.documents, ...nested.documents],
      dirs: [...planned.dirs, ...nested.dirs],
      linked: planned.linked || nested.linked,
      written: [...planned.written, ...nested.written],
      used: { ...planned.used, ...nested.used },
    }
  }

  #stopped(what: string): string {
    return `${what} ran longer than ${this.#queryMs / 1000} s and was stopped.`
  }

  #relative(file: string): string {
    return path.relative(this.#root, file).split(path.sep).join('/')
  }

  async #plan(
    run: Run,
    sql: string,
    folder: string,
    nesting: string[],
    absolute = false,
  ): Promise<string> {
    const planned = await plan(
      run.connection,
      sql,
      this.#root,
      folder,
      (reference, written) => this.#source(run, reference, nesting, written),
      {
        documents: this.#documents && ((schema, name) => this.#documentView(run, schema, name)),
        reserve: readers => {
          run.readers += readers
        },
        absolute,
        walks: this.#walks,
        shipped: this.#shipped,
        values: run.values,
      },
    )

    for (const file of planned.files) {
      run.files.add(file)
    }

    return planned.sql
  }

  /**
   * Built once per version of the table: written whole and read with its columns named, so an empty table
   * keeps them, or patched from the earlier version's engine table with only the rows that changed.
   */
  async #documentView(run: Run, schema: 'folio' | 'kind', name: string): Promise<string> {
    const documents = this.#documents as DocumentTables

    // Until the folder is read whole a table lacks documents, and a kind may lack its declaration.
    if (!documents.ready) {
      throw new Reading(READING)
    }

    await this.#drop(run.connection)
    const key = `${schema}.${name}`
    const folder = path.join(this.#own, 'documents')
    const stem = `${key}@`
    const target = path.join(folder, `${stem}${documents.versionOf([key])}.jsonl`)
    let shape = this.#shapes.get(target)
    let patch: Patch | undefined

    if (!(shape && (this.#loaded.has(target) || fs.existsSync(target)))) {
      const standing = documents.standing([key])
      const lineage = this.#lineage.get(key)
      const earlier = lineage?.target === target ? undefined : lineage
      const base = earlier && !this.#loaded.has(target) && this.#loaded.get(earlier.target)
      const changes = earlier && base && documents.changes(key, earlier.standing)
      const before = earlier && this.#shapes.get(earlier.target)

      fs.mkdirSync(folder, { recursive: true })

      if (
        earlier &&
        base &&
        changes &&
        before &&
        sameColumns(before.columns, changes.columns) &&
        this.#claim(earlier.target).length
      ) {
        patch = { from: earlier.target, base, changes }
        shape = { columns: changes.columns, empty: false }
      } else {
        const table = documents.table(schema, name)

        if (!table) {
          throw new Error(
            schema === 'kind'
              ? `No kind is named ${name}: a declaration names the kinds a query reads.`
              : `No table is named folio.${name}: folio has documents, headings, links, tasks, frontmatter and tables.`,
          )
        }

        const written = `${target}.${randomUUID()}.tmp`
        fs.writeFileSync(written, table.rows.map(row => `${JSON.stringify(row)}\n`).join(''))
        fs.renameSync(written, target)
        shape = { columns: table.columns, empty: table.rows.length === 0 }
      }

      this.#shapes.set(target, shape)
      this.#lineage.set(key, { target, standing })

      for (const old of fs.readdirSync(folder)) {
        const copy = path.join(folder, old)

        if (old.startsWith(stem) && copy !== target && !old.endsWith('.tmp')) {
          this.#shapes.delete(copy)
          this.#retire(copy)
        }
      }

      if (earlier) {
        this.#shapes.delete(earlier.target)
        this.#retire(earlier.target)
      }
    }

    this.#copies.set(target, {
      source: key,
      holders: (this.#copies.get(target)?.holders ?? 0) + 1,
      stale: false,
    })
    run.held.push(target)

    const view = `folio_view_${++this.#views}`
    // Each version becomes one engine table, loaded from its copy or patched from the earlier one.
    const loaded = this.#loaded.get(target) ?? this.#load(run, target, shape as Shape, patch)

    await loaded.ready
    await run.connection.run(`create temp view ${view} as select * from ${loaded.table}`)
    run.views.set(view, key)
    run.views.set(loaded.table, key)
    return view
  }

  #load(run: Run, target: string, shape: Shape, patch?: Patch): Loaded {
    const table = `folio_documents_${++this.#views}`
    const once: Loaded = { table, ready: this.#create(run.connection, table, target, shape, patch) }
    once.ready.catch(() => {
      if (this.#loaded.get(target) === once) {
        this.#loaded.delete(target)
      }
    })
    this.#loaded.set(target, once)
    return once
  }

  async #create(
    connection: Connection,
    table: string,
    target: string,
    shape: Shape,
    patch?: Patch,
  ): Promise<void> {
    const columns = shape.columns.map(({ name, type }) => `${literal(name)}: ${literal(type)}`)
    const reading = (file: string) =>
      `select * from read_json(${literal(file)}, format = 'newline_delimited', columns = {${columns.join(', ')}})`

    if (!patch) {
      const body = shape.empty
        ? `select ${shape.columns.map(column => `null::${column.type} as ${identifier(column.name)}`).join(', ')} where false`
        : reading(target)
      await connection.run(`create table ${table} as ${body}`)
      return
    }

    const { from, base, changes } = patch
    const delta = `${target}.${randomUUID()}.tmp`

    try {
      await base.ready
      fs.writeFileSync(delta, changes.rows.map(row => `${JSON.stringify(row)}\n`).join(''))
      const kept = `select * from ${base.table} where path not in (${changes.paths.map(literal).join(', ')})`
      const moved = changes.rows.length ? ` union all by name ${reading(delta)}` : ''
      await connection.run(`create table ${table} as select * from (${kept}${moved}) order by path`)
    } finally {
      fs.rmSync(delta, { force: true })
      this.#release([from])
    }
  }

  async #drop(connection: Connection): Promise<void> {
    for (const table of this.#dropping.splice(0)) {
      await connection.run(`drop table if exists ${table}`)
    }
  }

  /**
   * CSV, TSV and Parquet matches read alike go through one reader over a hundred of them, as a reader per
   * file holds its buffers and soon passes the memory limit; a JSON or YAML file is read on its own, since
   * one reader over several makes every file's rows take the shape of the least regular one.
   */
  async #matched(run: Run, found: Matched[], nesting: string[], written: string): Promise<string> {
    const groups = new Map<string, Matched[]>()
    const parts: { body: string; json: boolean }[] = []
    // How often each file is already in a group: one a file reaches twice, by a link, goes into another.
    const placed = new Map<string, number>()
    const yaml = found.filter(({ format }) => format === 'yaml')
    const copies = new Map(
      (await this.#convertedAll(run, yaml)).map((copy, at) => [yaml[at], copy] as const),
    )
    const stack: JsonPart[] = []

    for (const match of found) {
      const { format, file, path: at, part } = match

      if (format === 'sqlite' || format === 'duckdb') {
        if (!part) {
          throw new Error(
            `${written} matches ${at}, a database: name one of its tables after a #, or narrow the pattern.`,
          )
        }

        parts.push({ body: named(at, await this.#source(run, match, nesting)), json: false })
      } else if (format === 'json' || format === 'yaml' || format === 'jsonl') {
        const copy = copies.get(match)

        if (copy instanceof Error) {
          run.leftOut.set(at, this.#placed(message(copy)))
          continue
        }

        if (run.leftOut.has(at)) {
          continue
        }

        const body = named(
          at,
          format === 'jsonl' ? scan(file, format, false) : `read_json(${literal(copy ?? file)})`,
        )
        run.jsonFiles.set(file, at)
        stack.push({ path: at, body })
        parts.push({ body: this.#loosened(run, written, body), json: true })
      } else {
        const times = placed.get(file) ?? 0
        const key = `${format}\0${format === 'csv' ? JSON.stringify(layoutOf(file)) : ''}\0${times}`
        const group = groups.get(key) ?? []
        group.push(match)
        groups.set(key, group)
        placed.set(file, times + 1)
      }
    }

    run.stacks.set(written, [...(run.stacks.get(written) ?? []), ...stack])
    const bodies = await this.#lazy(run, parts, `'${written}'`)

    for (const matches of groups.values()) {
      for (let at = 0; at < matches.length; at += BATCH) {
        bodies.push(this.#stacked(matches.slice(at, at + BATCH)))
      }
    }

    return this.#stack(run, bodies, written)
  }

  /** Readers past a query's share are read into tables run by run in place, so columns keep their order. */
  async #lazy(
    run: Run,
    parts: { body: string; json: boolean }[],
    shown: string,
  ): Promise<string[]> {
    const readers = parts.filter(({ json }) => json).length

    if (run.readers + readers <= JSON_READERS) {
      run.readers += readers
      return parts.map(({ body }) => body)
    }

    const bodies: string[] = []

    for (let at = 0; at < parts.length; ) {
      if (!parts[at].json) {
        bodies.push(parts[at++].body)
        continue
      }

      const filled: string[] = []

      while (at < parts.length && parts[at].json && filled.length < JSON_FILLED) {
        filled.push(parts[at++].body)
      }

      const read = `select * from (${filled.join(' union all by name ')})`
      let table = run.filled.get(read)

      if (!table) {
        table = `folio_view_${++this.#views}`
        await run.connection.run(`create temp table ${table} as ${read}`)
        run.filled.set(read, table)
        run.views.set(table, shown)
      }

      bodies.push(`select * from ${table}`)
    }

    return bodies
  }

  /**
   * Whether another try may answer: a JSON file that did not parse is left out, and a key that did not
   * stack reads as JSON - the one the failure names, or, when it names none, each nested key typed apart
   * that fails to stack.
   */
  async #readsPast(run: Run, error: unknown): Promise<boolean> {
    const text = error instanceof Error ? error.message : ''

    if (this.#leftOut(run, text)) {
      return true
    }

    if (!text.startsWith('Conversion Error')) {
      return false
    }

    const apart = new Map<string, Typed[]>()

    try {
      for (const [written, parts] of run.stacks) {
        apart.set(written, await this.#typedApart(run, parts))
      }
    } catch (unread) {
      return this.#leftOut(run, unread instanceof Error ? unread.message : '')
    }

    const named = /when casting from source column (.+)$/m.exec(text)?.[1]
    const pending = [...apart].flatMap(([written, keys]) => {
      const loose = run.loose.get(written) ?? new Set<string>()
      run.loose.set(written, loose)

      return keys.filter(({ key }) => !loose.has(key)).map(typed => ({ written, typed, loose }))
    })

    const loosen = (found: typeof pending) => {
      for (const { typed, loose } of found) {
        loose.add(typed.key)
      }

      return found.length > 0
    }

    run.clash ??= error

    if (loosen(pending.filter(({ typed }) => typed.key === named))) {
      return true
    }

    if (named !== undefined) {
      return false
    }

    const failing: typeof pending = []

    for (const found of pending.filter(({ typed }) => typed.nested)) {
      if (Date.now() >= run.deadline) {
        return true
      }

      const failure = await this.#stackFailure(run, found.written, found.typed)

      if (failure === undefined) {
        continue
      }

      if (this.#leftOut(run, failure)) {
        return true
      }

      if (failure.startsWith('INTERRUPT Error')) {
        return false
      }

      failing.push(found)
    }

    return loosen(failing)
  }

  /** The engine's failure to stack a key, tried on one part of each type: a clash by value alone goes unseen. */
  async #stackFailure(
    run: Run,
    written: string,
    { key, onePerType }: Typed,
  ): Promise<string | undefined> {
    run.readers = 0

    try {
      const bodies = await this.#lazy(
        run,
        onePerType.map(({ body }) => ({
          body: `select ${identifier(key)} from (${body})`,
          json: true,
        })),
        `'${written}'`,
      )
      const view = await this.#stack(run, bodies, written)
      await run.connection.run(`select count(${identifier(key)}) from ${view}`)
      return undefined
    } catch (failure) {
      const reason = failure instanceof Error ? failure.message : ''

      if (!/^[A-Za-z ]+ Error: /.test(reason)) {
        throw failure
      }

      return reason
    }
  }

  #leftOut(run: Run, failure: string): boolean {
    const [, file, where] =
      /^Invalid Input Error: Malformed JSON in file "(.+)", (at byte \d+ in .+)/.exec(failure) ?? []
    const at = run.jsonFiles.get(file)

    if (at === undefined || run.leftOut.has(at)) {
      return false
    }

    run.leftOut.set(at, `Malformed JSON ${where.trim()}`)
    return true
  }

  async #typedApart(run: Run, parts: JsonPart[]): Promise<Typed[]> {
    const unread = parts.filter(({ body }) => !run.shapes.has(body))

    for (let at = 0; at < unread.length; at += JSON_FILLED) {
      const batch = unread.slice(at, at + JSON_FILLED)
      const described = await run.connection.runAndReadAll(
        batch
          .map(
            ({ body }, part) =>
              `select ${part} as part, column_name, column_type from (describe ${body})`,
          )
          .join(' union all '),
      )

      for (const { body } of batch) {
        run.shapes.set(body, new Map())
      }

      for (const [part, column, type] of described.getRowsJS()) {
        run.shapes.get(batch[Number(part)].body)?.set(String(column), String(type))
      }
    }

    const types = new Map<string, Map<string, JsonPart>>()

    for (const part of parts) {
      for (const [column, type] of run.shapes.get(part.body) ?? []) {
        const seen = types.get(column) ?? new Map<string, JsonPart>()
        types.set(column, seen.has(type) ? seen : seen.set(type, part))
      }
    }

    return [...types]
      .filter(([column, seen]) => column !== 'filename' && seen.size > 1)
      .map(([column, seen]) => ({
        key: column,
        nested: [...seen.keys()].some(type => /^(?:STRUCT|MAP|UNION)\(|\]$|^JSON$/.test(type)),
        onePerType: [...seen.values()],
      }))
  }

  #loosened(run: Run, written: string, body: string): string {
    const columns = run.shapes.get(body)
    const keys = [...(run.loose.get(written) ?? [])].filter(key => columns?.has(key))

    return keys.length === 0
      ? body
      : `select * replace (${keys.map(key => `to_json(${identifier(key)}) as ${identifier(key)}`).join(', ')}) from (${body})`
  }

  /** One view over every part, in nests of a hundred so no statement grows too deep to parse. */
  async #stack(run: Run, bodies: string[], written: string): Promise<string> {
    let parts = bodies

    while (parts.length > BATCH) {
      const nests: string[] = []

      for (let at = 0; at < parts.length; at += BATCH) {
        nests.push(`select * from (${parts.slice(at, at + BATCH).join(' union all by name ')})`)
      }

      parts = nests
    }

    const view = `folio_view_${++this.#views}`
    await run.connection.run(
      `create temp view ${view} as ${parts.join(' union all by name ') || 'select null::varchar as filename where false'}`,
    )
    run.views.set(view, `'${written}'`)
    return view
  }

  /**
   * The reader names each row's file in a column of its own, renamed `filename`; a column of that name in
   * the files themselves then becomes `filename_1`, as the engine renames a name taken twice.
   */
  #stacked(matches: Matched[]): string {
    const { format } = matches[0]
    const column = identifier(`folio_file_${++this.#views}`)
    const files = `[${matches.map(({ file }) => literal(file)).join(', ')}]`
    const stacking = `union_by_name = true, filename = ${literal(column.slice(1, -1))}`
    let source: string

    if (format === 'csv' || format === 'tsv') {
      const { delimiter, skip } =
        format === 'csv' ? layoutOf(matches[0].file) : { delimiter: '\t', skip: 0 }
      const largest = Math.max(...matches.map(({ file }) => fs.statSync(file).size))
      const buffer = Math.min(Math.max(largest + 1, SMALL_BUFFER), LINE_BUFFER)
      source = `read_csv(${files}, delim = ${literal(delimiter)}, ${skip > 0 ? `skip = ${skip}, ` : ''}${UNEVEN}, buffer_size = ${buffer}, ${stacking})`
    } else {
      source = `read_parquet(${files}, ${stacking})`
    }

    // A match reached through a link is read at its target, which only a lookup ties back to its path.
    const direct = matches.every(({ file, path: at }) => file === path.join(this.#root, at))
    const name = direct
      ? `substr(${column}, length(${literal(this.#root + path.sep)}) + 1)`
      : `map {${matches.map(({ file, path: at }) => `${literal(file)}: ${literal(at)}`).join(', ')}}[${column}]`

    return `select * from (select ${name} as filename, * exclude (${column}) from ${source})`
  }

  /**
   * The engine's interruption cannot stop a conversion, so the query stops at its deadline instead, and
   * the conversions go on to be kept for the next run.
   */
  async #convertedAll(run: Run, matches: Matched[]): Promise<(string | Error)[]> {
    const converted = Promise.all(
      matches.map(({ file, path: at }) =>
        this.#converted(run, file).catch((error: Error) => {
          if (timedOut(error.message)) {
            throw new Error(`${at}: ${error.message}`)
          }

          return error
        }),
      ),
    )
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(this.#stopped('The query'))),
        Math.max(0, run.deadline - Date.now()),
      )
    })

    converted.catch(() => {})

    try {
      return await Promise.race([converted, late])
    } finally {
      clearTimeout(timer)
    }
  }

  /** Every file a query names becomes a view on the query's own connection, gone when it closes. */
  async #source(
    run: Run,
    reference: Reference | Matched[] | Readers,
    nesting: string[],
    written = '',
  ): Promise<string> {
    if (Array.isArray(reference)) {
      return this.#matched(run, reference, nesting, written)
    }

    if ('readers' in reference) {
      const bodies = reference.readers.map(reader => ({
        body: `select * from (${reader})`,
        json: reference.json,
      }))
      return this.#stack(run, await this.#lazy(run, bodies, `'${written}'`), written)
    }

    const { file, format, part } = reference
    const { connection } = run
    const view = `folio_view_${++this.#views}`
    let body: string

    if ((format === 'sqlite' || format === 'duckdb') && !part) {
      throw new Error(`Name one of ${path.basename(file)}'s tables after a #.`)
    }

    if (format === 'sqlite') {
      body = await this.#exported(run, file, part)
    } else if (format === 'duckdb') {
      const alias = `folio_${++this.#attached}`
      await connection.run(`attach ${literal(file)} as ${alias} (read_only)`)
      run.attached.push(alias)
      const dot = part.indexOf('.')
      body =
        dot < 0
          ? `select * from ${alias}.${identifier(part)}`
          : `select * from ${alias}.${identifier(part.slice(0, dot))}.${identifier(part.slice(dot + 1))}`
    } else if (format === 'yaml') {
      body = `select * from read_json(${literal(await this.#converted(run, file))})`
    } else if (format === 'json') {
      body = `select * from read_json(${literal(file)})`
    } else if (format === 'sql') {
      if (nesting.includes(file) || nesting.length >= NESTING) {
        throw new Error(`${path.basename(file)} uses itself, or queries nest too deep.`)
      }

      const text = readRegularText(file)
      body = await this.#plan(run, text, path.dirname(file), [...nesting, file])
    } else {
      body = `select * from ${scan(file, format, false)}`
    }

    const shown = `'${this.#relative(file)}${part ? `#${part}` : ''}'`
    const json = ['sqlite', 'yaml', 'json', 'jsonl'].includes(format)
    const [bound] = await this.#lazy(run, [{ body, json }], shown)
    await connection.run(`create temp view ${view} as ${bound}`)
    run.views.set(view, shown)
    return view
  }

  /**
   * A YAML file is read as the JSON it holds, kept beside the engine's spill files per version.
   * Asked again while it is made - by a query run again after one stopped waiting - it is made once.
   */
  async #converted(run: Run, file: string): Promise<string> {
    const target = this.#copy(run, file, 'json')
    let making = this.#converting.get(target)

    if (!making) {
      making = this.#convert(file, target).finally(() => this.#converting.delete(target))
      this.#converting.set(target, making)
    }

    await making
    return target
  }

  async #convert(file: string, target: string): Promise<void> {
    if (!fs.existsSync(target)) {
      if (fs.statSync(file).size > YAML_BYTES) {
        throw new Error(`${path.basename(file)} is too large to query.`)
      }

      const { json, error } = await yamlJson(readRegularText(file))

      if (json === undefined || error) {
        throw new Error(error ?? 'The file holds no value.')
      }

      const written = `${target}.${randomUUID()}.tmp`
      fs.writeFileSync(written, json.startsWith('[') ? json : `[${json}]`)
      fs.renameSync(written, target)
    }
  }

  /** A SQLite table is copied out as JSON Lines, since only an immutable read writes nothing beside it. */
  async #exported(run: Run, file: string, table: string): Promise<string> {
    const target = this.#copy(run, file, 'jsonl', table)
    const written = fs.existsSync(target) ? undefined : `${target}.${randomUUID()}.tmp`

    try {
      const columns = await sqliteReader<Column[]>(
        { kind: 'export', file, table, target: written },
        run.deadline,
        this.#stopped('The query'),
      )

      if (written) {
        fs.renameSync(written, target)
      }

      return fs.statSync(target).size === 0
        ? `select ${columns.map(({ name }) => `null as ${identifier(name)}`).join(', ')} where false`
        : `select * from read_json(${literal(target)}, format = 'newline_delimited')`
    } finally {
      if (written) {
        fs.rmSync(written, { force: true })
      }
    }
  }

  /** A listing stopped part way keeps the tables it read; the one it was reading, and those after, say why. */
  async #readSqlite(
    file: string,
    table?: string,
    limit = ROWS,
    order?: Order[],
    offset = 0,
  ): Promise<Partial<DataPage>> {
    return this.#with(async (_, deadline) => {
      let names: string[] | undefined
      const read: DataTable[] = []

      try {
        return await sqliteReader<Partial<DataPage>>(
          { kind: 'read', file, table, limit, order, offset },
          deadline,
          this.#stopped('The read'),
          progress => {
            if ('names' in progress) {
              names = progress.names
            } else {
              read.push(progress.table)
            }
          },
        )
      } catch (error) {
        if (table !== undefined || names === undefined) {
          throw error
        }

        return {
          tables: names.map(
            (name, index) =>
              read[index] ??
              broken(
                name,
                index === read.length ? messageOf(error) : `Not read: ${messageOf(error)}`,
              ),
          ),
        }
      }
    })
  }

  /**
   * One copy per source and version, held by the query that reads it: naming a new version removes the
   * copies of older ones, each as soon as no running query holds it.
   */
  #copy(run: Run, file: string, extension: string, table?: string): string {
    const target = this.#copyName(file, extension, table)
    this.#hold(run, target)
    return target
  }

  /** Named by the file's version, or by its own stamp when copying a measured part of it. */
  #copyName(file: string, extension: string, table?: string, stamp?: string): string {
    const version = fileVersion(file) ?? String(fs.statSync(file).mtimeMs)
    const key = table === undefined ? file : `${file}#${table}`
    const hash = (text: string) => createHash('sha1').update(text).digest('hex').slice(0, 16)
    const stem = hash(key)
    const folder = path.join(this.#own, 'read')
    const target = path.join(folder, `${stem}-${hash(stamp ?? version)}.${extension}`)

    fs.mkdirSync(folder, { recursive: true })

    if (!this.#versions) {
      this.#versions = new Map()

      for (const old of fs.readdirSync(folder).filter(name => !name.endsWith('.tmp'))) {
        const of = old.slice(0, old.indexOf('-'))
        this.#versions.set(of, new Set([...(this.#versions.get(of) ?? []), path.join(folder, old)]))
      }
    }

    const versions = this.#versions.get(stem) ?? new Set<string>()

    for (const copy of versions) {
      if (copy !== target) {
        versions.delete(copy)
        this.#retire(copy)
      }
    }

    versions.add(target)
    this.#versions.set(stem, versions)
    this.#copies.set(target, {
      source: `${this.#relative(file)}${table === undefined ? '' : `#${table}`}`,
      holders: this.#copies.get(target)?.holders ?? 0,
      stale: false,
    })
    return target
  }

  #hold(run: Run, target: string): void {
    run.held.push(...this.#claim(target))
  }

  #claim(target: string): string[] {
    const entry = this.#copies.get(target)

    if (!entry) {
      return []
    }

    entry.holders++
    return [target]
  }

  #retire(copy: string): void {
    const held = this.#copies.get(copy)

    if (held?.holders) {
      held.stale = true
    } else {
      this.#copies.delete(copy)
      fs.rmSync(copy, { force: true })

      const loaded = this.#loaded.get(copy)

      if (loaded) {
        this.#loaded.delete(copy)
        this.#dropping.push(loaded.table)
      }
    }
  }

  #release(held: string[]): void {
    for (const copy of held) {
      const entry = this.#copies.get(copy)

      if (entry && --entry.holders === 0 && entry.stale) {
        this.#retire(copy)
      }
    }
  }

  /**
   * Every engine job is stopped at the time limit, counted from when its turn comes, so time queued behind
   * slow jobs is never its own; it is interrupted again until it ends, as an early interruption is lost.
   */
  async #with<T>(
    work: (connection: Connection, deadline: number) => Promise<T>,
    what = 'The read',
    limited = true,
  ): Promise<T> {
    const lane = LANE.getStore()

    if (this.#running < (lane?.urgent ? RUNNING : BACKGROUND)) {
      this.#running++
    } else {
      await new Promise<void>(start => this.#waiting.push({ start, lane }))
    }

    try {
      if (this.#closing) {
        return unanswered()
      }

      const connection = await (await this.#engine()).connect()
      this.#connections.add(connection)
      const deadline = limited ? Date.now() + this.#queryMs : Number.POSITIVE_INFINITY
      let timer: NodeJS.Timeout | undefined
      let stopped = false

      const stop = () => {
        stopped = true
        connection.interrupt()
        timer = setTimeout(stop, INTERRUPT_AGAIN_MS)
      }

      if (limited) {
        timer = setTimeout(stop, this.#queryMs)
      }

      try {
        const answer = this.#closing ? unanswered() : await work(connection, deadline)
        return this.#closing ? unanswered() : answer
      } catch (error) {
        if (this.#closing) {
          return unanswered()
        }

        throw stopped ? new Error(this.#stopped(what)) : error
      } finally {
        clearTimeout(timer)
        this.#connections.delete(connection)
        connection.closeSync()
      }
    } finally {
      const first = this.#waiting.findIndex(({ lane }) => lane?.shown)
      const urgent = first >= 0 ? first : this.#waiting.findIndex(({ lane }) => lane?.urgent)
      const next = urgent >= 0 ? urgent : this.#running <= BACKGROUND ? 0 : -1

      if (next >= 0 && next < this.#waiting.length) {
        this.#waiting.splice(next, 1)[0].start()
      } else {
        this.#running--
      }
    }
  }

  /** A start that failed is tried again on the next request; only the start that failed is forgotten. */
  #engine(): Promise<Instance> {
    if (!this.#instance) {
      const starting = this.#start()

      this.#instance = starting
      starting.catch(() => {
        if (this.#instance === starting) {
          this.#instance = undefined
        }
      })
    }

    return this.#instance
  }

  /**
   * Confined before any query runs: only the served folder is readable, nothing is writable through
   * a setting, and the settings are locked so no later statement can widen them.
   */
  async #start(): Promise<Instance> {
    const { DuckDBInstance } = await import('@duckdb/node-api')
    const spill = this.#own
    const engines = path.dirname(spill)

    // Folders of processes that have stopped hold copies of files that may since have changed or gone.
    // A folder names its process by id and start time, as a stopped process's id may be taken again.
    fs.mkdirSync(engines, { recursive: true })

    for (const entry of fs.readdirSync(engines)) {
      const [, pid, start] = /^(\d+)-(\d+)$/.exec(entry) ?? []
      const live = pid !== undefined && alive(Number(pid), start)

      if (path.join(engines, entry) !== spill && !live) {
        fs.rmSync(path.join(engines, entry), { recursive: true, force: true })
      }
    }

    fs.mkdirSync(spill, { recursive: true })
    const instance = await DuckDBInstance.create(':memory:', {
      temp_directory: spill,
      memory_limit: MEMORY_LIMIT,
      threads: String(THREADS),
      autoinstall_known_extensions: 'false',
      autoload_known_extensions: 'false',
    })

    try {
      const connection = await instance.connect()

      try {
        await connection.run(
          `set allowed_directories = [${literal(this.#root + path.sep)}, ${literal(spill + path.sep)}]`,
        )
        await connection.run('set enable_external_access = false')
        await connection.run('set lock_configuration = true')

        for (const [word] of (
          await connection.runAndReadAll(
            "select keyword_name from duckdb_keywords() where keyword_category <> 'unreserved'",
          )
        ).getRows()) {
          KEYWORDS.add(String(word))
        }
      } finally {
        connection.closeSync()
      }
    } catch (error) {
      instance.closeSync()
      throw error
    }

    return instance
  }
}

/** When a JSON Lines file's last line is cut short: its complete lines' bytes and its time. */
function unfinished(file: string): { bytes: number; mtimeMs: number } | undefined {
  const { size, mtimeMs } = fs.statSync(file)
  const handle = openRegular(file)
  const chunks: Buffer[] = []
  let newline = -1

  try {
    for (let at = size; at > 0 && newline < 0; ) {
      const length = Math.min(at, START_BYTES)
      const chunk = Buffer.alloc(length)

      at -= length
      fs.readSync(handle, chunk, 0, length, at)
      const found = chunk.lastIndexOf(10)
      newline = found < 0 ? -1 : at + found
      chunks.unshift(found < 0 ? chunk : chunk.subarray(found + 1))
    }
  } finally {
    fs.closeSync(handle)
  }

  const last = Buffer.concat(chunks).toString('utf8')

  if (!last.trim() || newline < 0) {
    return undefined
  }

  try {
    JSON.parse(last)
    return undefined
  } catch {
    return { bytes: newline + 1, mtimeMs }
  }
}

/** `.db` names SQLite files as often as anything else, so a database is told apart by its first bytes. */
async function sniff(file: string): Promise<Format> {
  const format = formatOf(file) as Format

  if (format !== 'sqlite' && format !== 'duckdb') {
    return format
  }

  const head = Buffer.alloc(16)
  const handle = await fs.promises.open(file, 'r')

  try {
    await handle.read(head, 0, 16, 0)
  } finally {
    await handle.close()
  }

  if (head.toString('latin1', 0, 16) === SQLITE_MAGIC) {
    return 'sqlite'
  }

  return head.toString('latin1', 8, 12) === DUCKDB_MAGIC ? 'duckdb' : format
}

/** A match's rows beside its path; a column of the file's own named `filename` becomes `filename_1`. */
function named(at: string, source: string): string {
  return `select * from (select ${literal(at)} as filename, * from ${source})`
}

/**
 * Uneven rows are kept, padded or widened, rather than dropped; only a lenient read drops a row, and it
 * records each in the connection's reject tables.
 */
function scan(file: string, format: Format, lenient: boolean): string {
  const rejected = lenient ? ', ignore_errors = true, store_rejects = true' : ''

  switch (format) {
    case 'csv': {
      const { delimiter, skip } = layoutOf(file)
      return `read_csv(${literal(file)}, delim = ${literal(delimiter)}, ${skip > 0 ? `skip = ${skip}, ` : ''}${UNEVEN}${rejected})`
    }

    case 'tsv':
      return `read_csv(${literal(file)}, delim = '\t', ${UNEVEN}${rejected})`
    case 'jsonl':
      return `read_json(${literal(file)}, format = 'newline_delimited'${lenient ? ', ignore_errors = true' : ''})`
    default:
      return `read_parquet(${literal(file)})`
  }
}

/**
 * Told from the header line, outside quotes: the engine's own guess turns a file with one ragged row into
 * a single column. Lines before the header are skipped: a spreadsheet's `sep=` line, which names the
 * delimiter, and comment lines starting with `#`.
 */
function layoutOf(file: string): { delimiter: string; skip: number } {
  const head = Buffer.alloc(START_BYTES)
  const handle = openRegular(file)
  let read: number

  try {
    read = fs.readSync(handle, head, 0, START_BYTES, 0)
  } finally {
    fs.closeSync(handle)
  }

  const lines = head.toString('utf8', 0, read).split('\n')
  const named = /^sep=(.)\r?$/i.exec(lines[0] ?? '')?.[1]
  let skip = named === undefined ? 0 : 1

  while (skip < lines.length - 1 && lines[skip].startsWith('#')) {
    skip++
  }

  if (named !== undefined) {
    return { delimiter: named, skip }
  }

  const counts = new Map(DELIMITERS.map(candidate => [candidate, 0]))
  let quoted = false

  for (const character of lines.slice(skip).join('\n')) {
    if (character === '"') {
      quoted = !quoted
    } else if (!quoted && character === '\n') {
      break
    } else if (!quoted && counts.has(character)) {
      counts.set(character, (counts.get(character) ?? 0) + 1)
    }
  }

  return {
    delimiter: [...counts].reduce((best, next) => (next[1] > best[1] ? next : best))[0],
    skip,
  }
}

async function nested(file: string, format: Format, size: number): Promise<Partial<DataPage>> {
  if (size > (format === 'yaml' ? YAML_BYTES : TREE_BYTES)) {
    const head = Buffer.alloc(START_BYTES)
    const handle = openRegular(file)

    try {
      fs.readSync(handle, head, 0, START_BYTES, 0)
    } finally {
      fs.closeSync(handle)
    }

    return { text: head.toString('utf8').replace(/(?<!\uFFFD)\uFFFD*$/, '') }
  }

  const text = readRegularText(file)
  let read: Partial<DataPage>

  if (format === 'json') {
    try {
      read = exactly(text)
    } catch (error) {
      return { error: message(error), text: text.slice(0, START_BYTES) }
    }
  } else {
    const { json, error } = await yamlJson(text)
    read =
      json === undefined || error?.startsWith('The file refers to itself')
        ? { error: error ?? 'The file holds no value.', text: text.slice(0, START_BYTES) }
        : { ...exactly(json), ...(error && { error }) }
  }

  // A value nested past the limit could not be answered or drawn: each step down costs a call.
  return deeperThan(read.value, DEPTH)
    ? {
        error: `The file nests deeper than ${DEPTH.toLocaleString('en')} levels, too deep to show.`,
        text: text.slice(0, START_BYTES),
      }
    : read
}

function deeperThan(value: unknown, limit: number): boolean {
  const pending: [unknown, number][] = [[value, 0]]

  for (let next = pending.pop(); next; next = pending.pop()) {
    const [node, depth] = next

    if (node !== null && typeof node === 'object') {
      if (depth >= limit) {
        return true
      }

      for (const child of Object.values(node)) {
        pending.push([child, depth + 1])
      }
    }
  }

  return false
}

function exactly(text: string): { value: unknown; exact?: string[][] } {
  if (!/\d{16}/.test(text)) {
    return { value: JSON.parse(text) }
  }

  const value = JSON.parse(text, (_, parsed, context?: { source?: string }) =>
    typeof parsed === 'number' &&
    !Number.isSafeInteger(parsed) &&
    /^-?\d+$/.test(context?.source ?? '')
      ? context?.source
      : parsed,
  )
  const exact: string[][] = []

  const walk = (kept: unknown, double: unknown, keys: string[]) => {
    if (typeof kept === 'string' && typeof double === 'number') {
      exact.push(keys)
    } else if (kept !== null && typeof kept === 'object') {
      for (const [key, item] of Object.entries(kept)) {
        walk(item, (double as Record<string, unknown>)[key], [...keys, key])
      }
    }
  }

  walk(value, JSON.parse(text), [])

  return { value, ...(exact.length > 0 && { exact }) }
}

/** Parsed once per text, however many pages, embeds and queries ask at once. */
function yamlJson(text: string): Promise<{ json?: string; error?: string }> {
  const key = createHash('sha1').update(text).digest('hex')
  let parsed = YAML_PARSED.get(key)

  if (!parsed) {
    parsed = yamlQueued(text)
    YAML_PARSED.set(key, parsed)

    if (YAML_PARSED.size > YAML_KEPT) {
      YAML_PARSED.delete(YAML_PARSED.keys().next().value as string)
    }
  }

  return parsed
}

/** A few parses at a time: each takes a thread and up to a gigabyte, and its time limit starts when it does. */
async function yamlQueued(text: string): Promise<{ json?: string; error?: string }> {
  if (yamlRunning < YAML_RUNNING) {
    yamlRunning++
  } else {
    await new Promise<void>(resolve => yamlWaiting.push(resolve))
  }

  try {
    return await yaml(text)
  } finally {
    const next = yamlWaiting.shift()

    if (next) {
      next()
    } else {
      yamlRunning--
    }
  }
}

/**
 * YAML parses many times slower than JSON and can expand aliases without end, so it runs on a thread
 * of its own with a memory ceiling and a time limit; the server meanwhile answers everything else. A
 * thread that answered is kept for the next parse, as starting one takes longer than a small file does.
 */
function yaml(text: string): Promise<{ json?: string; error?: string }> {
  const worker =
    yamlIdle.pop() ??
    new Worker(YAML_WORKER, { resourceLimits: { maxOldGenerationSizeMb: YAML_MEMORY_MB } })

  worker.ref()

  return new Promise(resolve => {
    const answered = (answer: { json?: string; error?: string }) => {
      clearTimeout(timer)
      worker.off('error', failed)
      worker.unref()
      yamlIdle.push(worker)
      resolve(answer)
    }

    const failed = (error: Error) => {
      clearTimeout(timer)
      worker.off('message', answered)
      void worker.terminate()
      resolve({ error: `The file could not be read: ${message(error)}` })
    }

    const timer = setTimeout(() => {
      worker.off('message', answered)
      worker.off('error', failed)
      void worker.terminate()
      resolve({ error: `The file took longer than ${YAML_MS / 1000} s to read.` })
    }, YAML_MS)

    worker.once('message', answered)
    worker.once('error', failed)
    worker.postMessage({ text, aliases: ALIASES, bytes: TREE_BYTES })
  })
}

/**
 * Read a SQLite file's tables, or one table, as a data page shows them; runs in the SQLite reader's process.
 * A listing reports its names, then each table as it is read.
 */
export function readSqlite(
  file: string,
  table?: string,
  limit = ROWS,
  report: (progress: SqliteProgress) => void = () => {},
  order?: Order[],
  offset = 0,
): Partial<DataPage> {
  const db = openSqlite(file)

  try {
    const names = db
      .prepare(
        "select name from sqlite_schema where type in ('table', 'view') and name not like 'sqlite_%' order by name",
      )
      .all()
      .map(row => String(row.name))

    const readTable = (name: string, limit: number, order: Order[] = []): DataTable => {
      const quoted = identifier(name)
      const columns = db
        .prepare(`pragma table_info(${quoted})`)
        .all()
        .map(row => ({ name: String(row.name), type: String(row.type || 'ANY') }))
      const total = Number(db.prepare(`select count(*) as n from ${quoted}`).get()?.n ?? 0)
      const rows: Cell[][] = []
      let bytes = 0

      const levels = order.map(({ column, descending }) => {
        if (!columns[column]) {
          throw new Error(`${name} has no column ${column + 1} to sort by.`)
        }

        const named = identifier(columns[column].name)
        const direction = descending ? 'desc nulls first' : 'asc nulls last'
        return `(${named} is null or trim(${named}) = ''), folio_number(${named}) ${direction}, ${named} collate nocase ${direction}`
      })
      // Equal values order by every column, so each page of a sort takes up where the last ended.
      const by =
        levels.length > 0
          ? ` order by ${levels.join(', ')}, ${columns.map((_, at) => at + 1).join(', ')}`
          : ''

      for (const row of db
        .prepare(`select * from ${quoted}${by} limit ${limit} offset ${offset}`)
        .iterate()) {
        const shown = columns.map(({ name: column }) => shortened(row[column]))
        bytes += JSON.stringify(shown).length

        if (bytes > GRID_BYTES) {
          break
        }

        rows.push(shown)
      }

      return {
        name,
        columns,
        total,
        first: { columns, rows, total, partial: total > offset + rows.length },
      }
    }

    if (table !== undefined) {
      if (!names.includes(table)) {
        return { table, error: `No table named ${table} in this database.` }
      }

      const found = unreadable(table, () => readTable(table, limit, order))
      return found.error
        ? { table, error: found.error }
        : { table, grid: found.first, count: found.total }
    }

    report({ names })

    return {
      tables: names.map(name => {
        const read = unreadable(name, () => readTable(name, FIRST_ROWS))
        report({ table: read })
        return read
      }),
    }
  } finally {
    db.close()
  }
}

/**
 * Name a SQLite table's columns and, given a target, copy its rows there as JSON Lines; runs in the SQLite
 * reader's process.
 */
export function exportSqlite(file: string, table: string, target?: string): Column[] {
  const db = openSqlite(file)

  try {
    const columns = db
      .prepare(`pragma table_info(${identifier(table)})`)
      .all()
      .map(row => ({ name: String(row.name), type: String(row.type || 'VARCHAR') }))

    if (columns.length === 0) {
      throw new Error(`No table named ${table} in this database.`)
    }

    if (target) {
      const out = fs.openSync(target, 'w')
      let lines: string[] = []

      try {
        for (const row of db.prepare(`select * from ${identifier(table)}`).iterate()) {
          lines.push(
            JSON.stringify(
              Object.fromEntries(columns.map(({ name }) => [name, copied(row[name])])),
            ),
          )

          if (lines.length === COPY_BATCH) {
            fs.writeSync(out, `${lines.join('\n')}\n`)
            lines = []
          }
        }

        fs.writeSync(out, lines.length > 0 ? `${lines.join('\n')}\n` : '')
      } finally {
        fs.closeSync(out)
      }
    }

    return columns
  } finally {
    db.close()
  }
}

/** A whole number goes into the copy as written, so the engine reads one too large for a double as BIGINT. */
function copied(value: unknown): unknown {
  return typeof value === 'bigint' ? RAW_JSON.rawJSON(String(value)) : cell(value)
}

/**
 * Opened immutable: SQLite then writes nothing beside the file, not even the journal a reader of a
 * write-ahead-logged database would otherwise create.
 */
function openSqlite(file: string): import('node:sqlite').DatabaseSync {
  // Loaded on use: importing it warns on every start where it is still experimental.
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(`${pathToFileURL(file).href}?immutable=1`, {
    readOnly: true,
    readBigInts: true,
  })

  db.function('folio_number', { deterministic: true, useBigIntArguments: true }, value =>
    typeof value === 'number' || typeof value === 'bigint'
      ? value
      : typeof value === 'string'
        ? (numberOf(value) ?? null)
        : null,
  )
  return db
}

/**
 * SQLite runs in a process of its own: a slow view holds its reader inside SQLite, where neither an
 * interruption nor ending a thread reaches it, and only ending the process stops it.
 */
function sqliteReader<T>(
  request: SqliteRequest,
  deadline: number,
  stopped: string,
  onProgress: (progress: SqliteProgress) => void = () => {},
): Promise<T> {
  return new Promise((resolve, reject) => {
    const child = fork(SQLITE_READER, [], {
      execArgv: [...process.execArgv, '--disable-warning=ExperimentalWarning'],
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    const timer = setTimeout(
      () => {
        child.kill('SIGKILL')
        reject(new Error(stopped))
      },
      Math.max(0, deadline - Date.now()),
    )

    child.on('message', (answer: { progress?: SqliteProgress; value?: T; error?: string }) => {
      if (answer.progress) {
        onProgress(answer.progress)
        return
      }

      clearTimeout(timer)

      if (answer.error === undefined) {
        resolve(answer.value as T)
      } else {
        reject(new Error(answer.error))
      }
    })
    child.once('exit', (code, signal) => {
      clearTimeout(timer)
      reject(new Error(`The SQLite reader stopped (${signal ?? code}).`))
    })
    child.send(request)
  })
}

function unreadable(name: string, read: () => DataTable): DataTable {
  try {
    return read()
  } catch (error) {
    return broken(name, message(error))
  }
}

function broken(name: string, error: string): DataTable {
  return { name, columns: [], total: 0, first: { columns: [], rows: [], partial: false }, error }
}

function querying(reference: string, read: string[]): boolean {
  return reference.startsWith('#') || read.length > 0
}

function versioned(
  files: string[],
  sql: string,
  seen?: Map<string, string | undefined>,
): { version: string; stamps: string[] } {
  const versions = new Map(
    files.map(file => {
      if (!seen?.has(file)) {
        seen?.set(file, fileVersion(file))
      }

      return [file, seen ? seen.get(file) : fileVersion(file)]
    }),
  )
  const lines = [...versions.keys()].sort().map(file => `${file}\0${versions.get(file) ?? '-'}`)
  const version = createHash('sha1')
    .update(`${sql}\0${lines.join('\n')}`)
    .digest('hex')
    .slice(0, 16)

  return { version, stamps: files.map(file => versions.get(file) ?? file) }
}

function records({ columns, rows }: Grid): Record<string, Cell>[] {
  return rows.map(row => Object.fromEntries(columns.map(({ name }, index) => [name, row[index]])))
}

/** A step may itself hold dots, so the longest run of steps naming a key is taken first. */
function walk(value: unknown, part: string): unknown {
  const steps = part ? part.split('.') : []
  let found = value

  for (let at = 0; at < steps.length; ) {
    let taken = 0

    if (Array.isArray(found) && /^\d+$/.test(steps[at]) && Number(steps[at]) < found.length) {
      found = found[Number(steps[at])]
      taken = 1
    } else if (found !== null && typeof found === 'object' && !Array.isArray(found)) {
      for (let end = steps.length; end > at && !taken; end--) {
        const key = steps.slice(at, end).join('.')

        if (Object.hasOwn(found as object, key)) {
          found = (found as Record<string, unknown>)[key]
          taken = end - at
        }
      }
    }

    if (!taken) {
      throw new Error(`Nothing at ${steps.slice(0, at + 1).join('.')}.`)
    }

    at += taken
  }

  return found
}

/**
 * Read streaming and kept while rows fit both the row limit and a size the browser can take. Long values
 * are cut short in the engine, before a chunk of 2,048 rows reaches JavaScript: text and nested values to
 * a length that shrinks as columns multiply - a page's nested values to 100,000 characters - a blob to its
 * size. A date is written out there too: in JavaScript it is a midnight UTC time. Drained, the rest is read
 * without being kept, which counts the whole and lets a lenient read record every row it rejects.
 */
async function gridOf(
  connection: Connection,
  sql: string,
  limit: number,
  drain = false,
  whole = false,
): Promise<Grid> {
  const { DuckDBTypeId, JSDuckDBValueConverter } = await import('@duckdb/node-api')
  const prepared = await connection.prepare(sql)
  const columns = Array.from({ length: prepared.columnCount }, (_, index) => {
    const type = prepared.columnType(index)
    return {
      name: prepared.columnName(index),
      type: type.alias === 'JSON' ? 'JSON' : String(type),
      id: prepared.columnTypeId(index),
    }
  })
  prepared.destroySync()
  const cap = Math.max(CELL_MIN_CHARS, Math.min(CELL_CHARS, Math.floor(ROW_CHARS / columns.length)))
  const nested = [
    DuckDBTypeId.LIST,
    DuckDBTypeId.STRUCT,
    DuckDBTypeId.MAP,
    DuckDBTypeId.ARRAY,
    DuckDBTypeId.UNION,
  ]
  // As the engine writes them: the JavaScript converter gives a time as microseconds, an interval as an object.
  const written = [
    DuckDBTypeId.DATE,
    DuckDBTypeId.TIME,
    DuckDBTypeId.TIME_NS,
    DuckDBTypeId.TIME_TZ,
    DuckDBTypeId.INTERVAL,
  ]
  const caps = columns.map(({ id, type }) =>
    whole && (nested.includes(id) || type === 'JSON') ? NESTED_CHARS : cap,
  )
  const capped = columns.map(({ name, id, type }, index) => {
    const at = `#${index + 1}`
    const value =
      type === 'JSON'
        ? `left(${at}::varchar, ${caps[index] + 1})`
        : id === DuckDBTypeId.VARCHAR || id === DuckDBTypeId.BIT
          ? `left(${at}::varchar, ${cap + 1})`
          : written.includes(id)
            ? `${at}::varchar`
            : id === DuckDBTypeId.BLOB
              ? `octet_length(${at}) || ' bytes'`
              : nested.includes(id)
                ? `left(to_json(${at})::varchar, ${caps[index] + 1})`
                : at
    return `${value} as ${identifier(name)}`
  })
  // A chunk of whole nested values is held in JavaScript at once, so it holds no more rows than are kept.
  const result = await connection.stream(
    `select ${capped.join(', ') || '*'} from (${sql}) folio_capped${whole && !drain ? ` limit ${limit + 1}` : ''}`,
  )
  const rows: Cell[][] = []
  let bytes = 0
  let partial = false
  let seen = 0

  try {
    reading: for (let chunk = await result.fetchChunk(); chunk && chunk.rowCount > 0; ) {
      for (const raw of partial ? [] : chunk.convertRows(JSDuckDBValueConverter)) {
        const row = raw.map((value, index) => shortened(value, caps[index]))
        bytes += JSON.stringify(row).length

        if (rows.length === limit || bytes > GRID_BYTES) {
          partial = true

          if (!drain) {
            break reading
          }

          break
        }

        rows.push(row)
      }

      seen += chunk.rowCount
      chunk = await result.fetchChunk()
    }
  } finally {
    result.closeSync()
  }

  const total = drain ? seen : partial ? undefined : rows.length

  return {
    columns: columns.map(({ name, type }) => ({ name, type })),
    rows,
    ...(total !== undefined && { total }),
    partial,
  }
}

function shortened(value: unknown, cap = CELL_CHARS): Cell {
  const shown = cell(value)
  return typeof shown === 'string' && shown.length > cap ? `${shown.slice(0, cap)}\u2026` : shown
}

/** Whole numbers too large for a double stay exact as text; nested values show as JSON. */
function cell(value: unknown): Cell {
  if (value === null || value === undefined) {
    return null
  }

  if (typeof value === 'bigint') {
    return Number.isSafeInteger(Number(value)) ? Number(value) : String(value)
  }

  if (typeof value === 'number' || typeof value === 'string' || typeof value === 'boolean') {
    return value
  }

  if (value instanceof Date) {
    return value.toISOString()
  }

  if (value instanceof Uint8Array) {
    return `${value.byteLength} bytes`
  }

  return JSON.stringify(value, (_, nested) =>
    typeof nested === 'bigint' ? String(nested) : nested,
  )
}

/** Whether a promise settles in time; a rejection settles it too, for the caller to await. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<false>(resolve => {
    timer = setTimeout(() => resolve(false), ms)
  })

  try {
    return await Promise.race([
      promise.then(
        () => true,
        () => true,
      ),
      late,
    ])
  } finally {
    clearTimeout(timer)
  }
}

/** What a job gets once the engine stops: no answer, so nothing records the stop as a failure. */
function unanswered(): Promise<never> {
  return new Promise(() => {})
}

function runOn(connection: Connection, deadline: number): Run {
  return {
    connection,
    deadline,
    attached: [],
    files: new Set(),
    held: [],
    views: new Map(),
    readers: 0,
    leftOut: new Map(),
    jsonFiles: new Map(),
    stacks: new Map(),
    shapes: new Map(),
    loose: new Map(),
    filled: new Map(),
  }
}

async function pageOf(
  connection: Connection,
  all: string,
  refinement: Refinement & { offset: number },
  limit: number,
): Promise<{ grid: Grid; count: number }> {
  const columns = await columnsOf(connection, all)
  const grid = await gridOf(
    connection,
    refinedSql(all, columns, refinement, limit, refinement.offset),
    limit,
    false,
    true,
  )
  const counted = async (sql: string) =>
    Number((await connection.runAndReadAll(sql)).getRowsJS()[0][0])
  const count = await counted(`select count(*) from (${all}) folio_all`)
  const matching =
    refinement.filter || refinement.search
      ? await counted(countSql(all, columns, refinement))
      : count

  return { grid: paged(grid, matching, refinement.offset), count }
}

function paged(grid: Grid, matching: number, offset: number): Grid {
  return { ...grid, total: matching, partial: grid.partial || offset + grid.rows.length < matching }
}

async function columnsOf(connection: Connection, sql: string): Promise<Column[]> {
  const prepared = await connection.prepare(sql)
  const columns = Array.from({ length: prepared.columnCount }, (_, index) => ({
    name: prepared.columnName(index),
    type: String(prepared.columnType(index)),
  }))

  prepared.destroySync()
  return columns
}

function countSql(sql: string, columns: Column[], refinement: Refinement): string {
  const where = conditionsOf(columns, refinement)
  return `select count(*) from (${sql}) folio_refined${where ? ` where ${where}` : ''}`
}

/** Blanks come last both ways, and text sorts without regard to case, as the page's own sort orders them. */
function refinedSql(
  sql: string,
  columns: Column[],
  refinement: Refinement,
  limit?: number,
  offset = 0,
): string {
  const levels = (refinement.order ?? []).map(({ column, descending }) => {
    const sorted = columns[column]

    if (!sorted) {
      throw new Error(`There is no column ${column + 1} to sort by.`)
    }

    const named = identifier(sorted.name)
    const direction = descending ? 'desc nulls first' : 'asc nulls last'

    return sorted.type === 'VARCHAR'
      ? `coalesce(trim(${named}), '') = '', ${numeric(named)} ${direction}, ${named} collate nocase ${direction}`
      : `${named} is null, ${named} ${direction}`
  })
  let rank = 'folio_row'

  while (columns.some(({ name }) => name.toLowerCase() === rank)) {
    rank = `${rank}_`
  }

  // Equal values keep the file's order, so each page of a sort takes up where the last ended.
  const by = levels.length > 0 ? ` order by ${levels.join(', ')}, ${rank}` : ''
  const where = conditionsOf(columns, refinement)
  const source = by
    ? `select * exclude (${rank}) from (select *, row_number() over () as ${rank} from (${sql}) folio_numbered) folio_refined`
    : `select * from (${sql}) folio_refined`

  return `${source}${where ? ` where ${where}` : ''}${by}${limit === undefined ? '' : ` limit ${limit}`}${offset > 0 ? ` offset ${offset}` : ''}`
}

/** Text matches a value as the page writes it: a time as UTC to the millisecond, nested as JSON. */
function conditionsOf(columns: Column[], { filter, search }: Refinement): string {
  const within = (index: number, text: string) =>
    `contains(lower(${shownText(columns[index])}), ${literal(text.toLowerCase())})`

  const found = (index: number, typed: string) => {
    const values = wanted(typed)
    const trimmed = `lower(regexp_replace(coalesce(${shownText(columns[index])}, ''), '^[${SPACE}]+|[${SPACE}]+$', '', 'g'))`
    const each = values.map(({ pieces, whole }) =>
      !whole
        ? within(index, String(pieces[0]))
        : pieces.every(piece => typeof piece === 'string')
          ? `${trimmed} = ${literal(pieces.join('').toLowerCase())}`
          : `${trimmed} like ${literal(likeOf(pieces))} escape '\\'`,
    )

    return each.length > 0 ? `(${each.join(' or ')})` : 'true'
  }

  const parts = filter ? [whereOf(filter, columns)] : []

  const term = ([index, text]: [number, string]) => {
    if (index !== -1 && !columns[index]) {
      throw new Error(`There is no column ${index + 1} to filter.`)
    }

    const shown =
      index !== -1 ? [index] : columns.flatMap((_, at) => (search?.hidden.includes(at) ? [] : [at]))
    return `(${shown.map(at => (search?.literal ? within(at, text) : found(at, text))).join(' or ') || 'false'})`
  }

  const groups: string[][] = []

  for (const [at, pair] of (search?.terms ?? []).entries()) {
    if (at === 0 || search?.joins[at - 1] === 'or') {
      groups.push([])
    }

    groups[groups.length - 1].push(term(pair))
  }

  if (groups.length > 0) {
    parts.push(`(${groups.map(group => `(${group.join(' and ')})`).join(' or ')})`)
  }

  return parts.join(' and ')
}

function likeOf(pieces: Wanted['pieces']): string {
  return pieces
    .map(piece =>
      typeof piece === 'string'
        ? piece.toLowerCase().replace(/[\\%_]/g, '\\$&')
        : piece.wild === '*'
          ? '%'
          : '_',
    )
    .join('')
}

function shownText({ name, type }: Column): string {
  const named = identifier(name)

  if (type.startsWith('TIMESTAMP')) {
    const utc = /TIME ZONE/.test(type) ? `timezone('UTC', ${named})` : named
    return `strftime(${utc}, '%Y-%m-%dT%H:%M:%S.%gZ')`
  }

  if (/^(FLOAT|DOUBLE|REAL|DECIMAL\(\d+,\s*\d+\))$/.test(type)) {
    return javascriptNumber(`${named}::double`)
  }

  return kindOf(type) === 'nested' && type !== 'BLOB'
    ? `to_json(${named})::varchar`
    : `${named}::varchar`
}

/** A double's text as JavaScript writes it: plain between 1e-7 and 1e21, else `1.5e-7`, `1e+21`. */
function javascriptNumber(double: string): string {
  const parts = `regexp_extract(${double}::varchar, '^(-?)(\\d)(?:\\.(\\d+))?e([-+])(\\d+)$', ['m', 'a', 'b', 'g', 'x'])`
  const digits = "{'d': p.a || p.b, 'n': (case when p.g = '-' then -1 else 1 end) * p.x::int}"
  const written = `p.m || case
      when q.n >= 21 or q.n <= -7 then substr(q.d, 1, 1) || case when length(q.d) > 1 then '.' || substr(q.d, 2) else '' end || 'e' || case when q.n < 0 then '-' else '+' end || abs(q.n)::varchar
      when q.n < 0 then '0.' || repeat('0', -q.n - 1) || q.d
      when length(q.d) <= q.n + 1 then q.d || repeat('0', q.n + 1 - length(q.d))
      else substr(q.d, 1, q.n + 1) || '.' || substr(q.d, q.n + 2)
    end`

  return `case
    when ${double} = trunc(${double}) and abs(${double}) < 9007199254740992 then ${double}::hugeint::varchar
    when not contains(${double}::varchar, 'e') then regexp_replace(${double}::varchar, '\\.0$', '')
    else list_transform([${parts}], lambda p: list_transform([${digits}], lambda q: ${written})[1])[1]
  end`
}

function groupedQuery(
  rooted: string,
  by: string,
  within: string | undefined,
  fields: FieldComparison[],
  columns: Column[],
): string {
  const named = (name: string) =>
    /^[a-z_][a-z0-9_]*$/.test(name) && !KEYWORDS.has(name) ? name : identifier(name)
  const parts = fields
    .filter(({ standing }) => standing === 'apart')
    .map(field =>
      field.values
        ? `round(100.0 * count(*) filter (where ${field.values[0].label === '(empty)' ? `${named(field.name)} is null` : whereOf({ field: field.name, eq: field.values[0].label }, columns)}) / count(*), 1) as ${identifier(`${field.name} = ${field.values[0].label} %`)}`
        : `median(${named(field.name)}) as ${identifier(`median ${field.name}`)}`,
    )

  return `select ${named(by)}, count(*) as records,\n  ${parts.join(',\n  ')}\nfrom ${literal(rooted)}\nwhere ${within ? `${within} and ` : ''}${named(by)} is not null\ngroup by ${named(by)}\norder by records desc, ${named(by)}::varchar`
}

/**
 * Fixed: one value or histogram bar holds all but a few records of every set, and the sets differ.
 * By a field, the value leading every group must not be the same one: the grouping decides it.
 * Such a field restates the filter or grouping. Apart when far enough, else alike.
 */
function standingOf(
  distance: number,
  leads: { share: number; at: number }[],
): FieldComparison['standing'] {
  if (distance < ALIKE) {
    return 'alike'
  }

  const one = leads.length === 1
  return leads.every(({ share }) => share >= FIXED) &&
    distance >= (one ? FIXED : ALIKE) &&
    (one || leads.some(({ at }) => at !== leads[0].at))
    ? 'fixed'
    : 'apart'
}

function leading(shares: number[]): { share: number; at: number } {
  const share = Math.max(...shares)
  return { share, at: shares.indexOf(share) }
}

function farthest(spreads: number[][]): number {
  const sets = spreads[0]?.length ?? 0
  let most = 0

  for (let left = 0; left < sets; left++) {
    for (let right = left + 1; right < sets; right++) {
      most = Math.max(
        most,
        spreads.reduce((sum, shares) => sum + Math.abs(shares[left] - shares[right]), 0) / 2,
      )
    }
  }

  return most
}

/** Gaps equal but for rounding tie, so the rarer value - `true` beside `false` - leads, its own index higher. */
function near(gap: number): number {
  return Math.round(gap * 1e9)
}

function apart(shares: number[]): number {
  return Math.max(...shares) - Math.min(...shares)
}

/** The filter as a person would write the condition: a plain column name bare, a literal as its type reads. */
function whereOf(filter: Filter, columns: Column[]): string {
  const column = columns.find(({ name }) => name === filter.field)

  if (!column) {
    throw new Error(`There is no column named ${filter.field}.`)
  }

  const named =
    /^[a-z_][a-z0-9_]*$/.test(column.name) && !KEYWORDS.has(column.name)
      ? column.name
      : identifier(column.name)
  const kind = kindOf(column.type)

  if ('eq' in filter) {
    return kind === 'boolean' && /^(true|false)$/.test(filter.eq)
      ? `${named} = ${filter.eq}`
      : kind === 'number' && Number.isFinite(Number(filter.eq))
        ? `${named} = ${Number(filter.eq)}`
        : `${named} = ${literal(filter.eq)}`
  }

  if (!(Number.isFinite(filter.from) && Number.isFinite(filter.to))) {
    throw new Error('A range needs a number at each end.')
  }

  const below = filter.last ? '<=' : '<'

  if (kind === 'date') {
    const zoned = /TIME ZONE/.test(column.type)
    const moment = (ms: number) =>
      `${zoned ? 'timestamptz' : 'timestamp'} '${new Date(ms)
        .toISOString()
        .replace('T', ' ')
        .replace('Z', zoned ? '+00' : '')}'`
    return `${named} >= ${moment(filter.from)} and ${named} ${below} ${moment(filter.to)}`
  }

  return `${named} >= ${filter.from} and ${named} ${below} ${filter.to}`
}

/** A time's epoch in UTC: a zoned time cast to one without a zone moves to the host's clock. */
function epochOf(named: string, type: string): string {
  return /TIME ZONE/.test(type) ? `epoch_ms(${named})` : `epoch_ms(${named}::timestamp)`
}

function kindOf(type: string): ColumnStats['kind'] {
  if (/\]$|^(STRUCT|MAP|UNION)|^JSON$|^BLOB$/.test(type)) {
    return 'nested'
  }

  if (type === 'BOOLEAN') {
    return 'boolean'
  }

  if (/^(U?(TINY|SMALL|BIG|HUGE)?INT(EGER)?|FLOAT|DOUBLE|DECIMAL)/.test(type)) {
    return 'number'
  }

  if (/^(DATE|TIMESTAMP)/.test(type)) {
    return 'date'
  }

  return type === '"NULL"' || type === 'NULL' ? 'empty' : 'text'
}

/**
 * A bin per whole number when they span under twenty, else twenty even steps.
 * Steps go logarithmic when values above the pivot spread over five times those below them.
 * The pivot is the median, or a higher share above a mass at the least value.
 * A scale chosen once is kept.
 */
function binning(
  stats: ColumnStats,
  value: string,
  pivot?: number,
): { sql: string; count: number } {
  const { low = 0, high = 0 } = stats
  const whole = stats.whole === true && high - low < STAT_BINS

  stats.whole = whole

  if (whole) {
    return { sql: `(${value} - ${low})::bigint`, count: high - low + 1 }
  }

  if (stats.kind === 'number' && pivot !== undefined && high - pivot > 5 * (pivot - low)) {
    stats.unit = (pivot - low) / 4
  }

  if (stats.unit) {
    const unit = stats.unit
    const span = Math.log1p((high - low) / unit)

    return {
      sql: `least(floor(ln(1 + (${value} - ${low}) / ${unit}) / ${span} * ${STAT_BINS})::bigint, ${STAT_BINS - 1})`,
      count: STAT_BINS,
    }
  }

  return {
    sql: `least(floor((${value} - ${low}) / ${(high - low) / STAT_BINS})::bigint, ${STAT_BINS - 1})`,
    count: STAT_BINS,
  }
}

/** The page's `numberOf` in the engine's SQL, reading every text as it does; null for no number. */
function numeric(named: string): string {
  const separator = `[${SPACE},_]`
  const trimmed = [
    [`^[${SPACE}]+|[${SPACE}]+$`, '', ", 'g'"],
    ['^\\x{2212}', '-', ''],
    [`^([-+]?)[${SPACE}]*([${CURRENCY}]?)[${SPACE}]*`, '\\1\\2', ''],
    [`[${SPACE}]*%$`, '%', ''],
  ].reduce(
    (text, [pattern, by, flags]) => `regexp_replace(${text}, '${pattern}', '${by}'${flags})`,
    `${named}::varchar`,
  )
  const plain = `case
    when not regexp_matches(t, '${separator}') then t
    when regexp_full_match(t, '[-+]?[${CURRENCY}]?\\d{1,3}(?:${separator}\\d{3})+(?:\\.\\d+)?%?')
      and length(list_distinct(regexp_extract_all(t, '${separator}'))) = 1
      then regexp_replace(t, '${separator}', '', 'g')
  end`
  const value = `case
    when regexp_full_match(p, '[-+]?[${CURRENCY}]?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][-+]?\\d+)?%?')
      then try_cast(regexp_replace(p, '^([-+]?)[${CURRENCY}]?([^%]*)%?$', '\\1\\2') as double)
  end`

  return `list_transform([list_transform([${trimmed}], lambda t: ${plain})[1]], lambda p: ${value})[1]`
}

function sameColumns(a: Shape['columns'], b: Shape['columns']): boolean {
  return (
    a.length === b.length &&
    a.every(({ name, type }, at) => name === b[at].name && type === b[at].type)
  )
}

function literal(text: string): string {
  return `'${text.replaceAll("'", "''")}'`
}

function identifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * The engine follows its message with the statement it ran, rewritten, and carets under the fault;
 * the lines naming the fault are kept, the rewritten statement, which names Folio's own views, is not.
 */
function message(error: unknown): string {
  return (error instanceof Error ? error.message : `${error}`)
    .split('\n')
    .filter(line => line.trim() && !/^LINE \d+:/.test(line) && !/^\s*\^+\s*$/.test(line))
    .join(' ')
}

/** The first read's aggregates of one column: its fill, then what its kind asks. */
function firstParts(kind: ReturnType<typeof kindOf>, named: string, type: string): string[] {
  const parts = [`count(${named})`]

  if (kind === 'number') {
    parts.push(
      `count(distinct ${named})`,
      `min(${named})::double`,
      `max(${named})::double`,
      ...TAILS.map(share => `quantile_cont(${named}::double, ${share})`),
    )
  } else if (kind === 'date') {
    parts.push(
      `count(distinct ${named})`,
      `${epochOf(`min(${named})`, type)}::double`,
      `${epochOf(`max(${named})`, type)}::double`,
      `median(${epochOf(named, type)})::double`,
    )
  } else if (kind === 'boolean' || kind === 'text') {
    parts.push(`count(distinct ${named}::varchar)`)
  } else if (kind === 'nested' && type.endsWith(']')) {
    parts.push(`min(len(${named}))`, `max(len(${named}))`)
  }

  return parts
}

function changedAt(file: string): number {
  return fs.statSync(file, { throwIfNoEntry: false })?.ctimeMs ?? Number.POSITIVE_INFINITY
}
