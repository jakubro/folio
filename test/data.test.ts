/** The data engine over DuckDB and SQLite readers: queries, files and limits. */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { DuckDBInstance } from '@duckdb/node-api'
import { afterAll, beforeAll, test, vi } from 'vitest'
import { entryKey } from '../src/client/component.ts'
import { numberOf } from '../src/client/tableviews.ts'
import { type Comparison, Data, type Search, urgently } from '../src/server/data.ts'

const slow = new Data(
  fs.realpathSync(os.tmpdir()),
  fs.mkdtempSync(path.join(os.tmpdir(), 'folio-slow-')),
  300,
)

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-data-')))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-data-scratch-'))
const data = new Data(root, scratch)
const file = (name: string) => path.join(root, name)

beforeAll(async () => {
  for (const [name, content] of Object.entries({
    'rows.csv': 'city,visits\nOslo,1204\nLima,87\n',
    'rows.tsv': 'city\tvisits\nOslo\t1204\n',
    'rows.jsonl': '{"city":"Oslo","visits":1204,"tags":["a"]}\n{"city":"Lima","visits":87}\n',
    'ragged.csv': 'city,visits\nOslo,1204\nLima,87,extra,cells\nRome\n',
    'semicolons.csv': 'city;visits;note\nOslo;1204;"a;b"\nLima;87;c\n',
    'anchors.yaml': `base: &base {image: app, restart: always}\nservices:\n${Array.from({ length: 150 }, (_, i) => `  s${i}: {<<: *base, port: ${i}}`).join('\n')}\n`,
    'broken.jsonl': '{"city":"Oslo"}\n{"city":\n{"city":"Rome"}\n',
    'tree.json': '{"name":"kit","parts":[{"id":1},{"id":2}],"big":12345678901234567890}',
    'broken.json': '{"name": "kit", "parts": [1, 2,',
    'docs.yaml': 'name: first\n---\nname: second\n',
    'not-a-database.db': 'plain text',
    'queries/total.sql': "select sum(visits) as total from '../rows.csv'",
    'queries/twice.sql': "select total * 2 as twice from 'total.sql'",
    'queries/loop.sql': "select * from 'loop.sql'",
    'report.md':
      "{table: rows.csv}\n\n{value: queries/twice.sql#0.twice}\n\n```sql query\nselect * from 'rows.jsonl' join 'docs.yaml' on true\n```\n\n```vega-lite\ndata: {url: tree.json#parts}\n```\n",
    'keys.json': '{"model|clean|A2.A0": {"acc": 0.5}, "list": [10, 20]}',
  })) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true })
    fs.writeFileSync(file(name), content)
  }

  const sqlite = new DatabaseSync(file('shop.sqlite'))
  sqlite.exec(
    "pragma journal_mode = wal; create table orders (id integer, item text); insert into orders values (1, 'pen'), (2, 'ink'); create view cheap as select * from orders where id = 1;",
  )
  sqlite.close()

  const duck = await DuckDBInstance.create(file('shop.duckdb'))
  const connection = await duck.connect()
  await connection.run(
    "create table stock as select range as id, 'item ' || range as item from range(25)",
  )
  await connection.run(
    `copy (select range as n, range * 2 as twice from range(6000)) to '${file('many.parquet')}' (format parquet)`,
  )
  connection.closeSync()
  duck.closeSync()
})

afterAll(async () => {
  await data.close()
  await slow.close()
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(scratch, { recursive: true, force: true })
})

test('tabular files read as their columns and rows, numbers as numbers', async () => {
  const csv = await data.page(file('rows.csv'), 'v1')
  const tsv = await data.page(file('rows.tsv'), 'v1')
  const jsonl = await data.page(file('rows.jsonl'), 'v1')

  assert.equal(csv.format, 'csv')
  assert.deepEqual(
    csv.grid?.columns.map(({ name }) => name),
    ['city', 'visits'],
  )
  assert.deepEqual(csv.grid?.rows, [
    ['Oslo', 1204],
    ['Lima', 87],
  ])
  assert.equal(csv.grid?.total, 2)
  assert.equal(csv.grid?.partial, false)
  assert.equal(csv.size, 30)
  assert.deepEqual(tsv.grid?.rows, [['Oslo', 1204]])
  assert.deepEqual(jsonl.grid?.rows, [
    ['Oslo', 1204, '["a"]'],
    ['Lima', 87, null],
  ])
})

test('a long file shows a page of its first 200 rows, counts them all, and pages on from where asked', async () => {
  const page = await data.page(file('many.parquet'), 'v1')
  const last = await data.page(file('many.parquet'), 'v1', undefined, { offset: 5900 })
  const asked = await data.page(file('many.parquet'), 'v1', undefined, { rows: 5000 })

  assert.equal(page.format, 'parquet')
  assert.equal(page.grid?.rows.length, 200)
  assert.equal(page.grid?.partial, true)
  assert.equal(page.grid?.total, 6000)
  assert.equal(page.count, 6000)
  assert.deepEqual(page.grid?.rows[199], [199, 398])
  assert.equal(last.grid?.rows.length, 100)
  assert.deepEqual(last.grid?.rows[0], [5900, 11800])
  assert.equal(last.grid?.partial, false)
  assert.equal(asked.grid?.rows.length, 5000)
})

test('a malformed tabular file names all of what is wrong, the rows left out, and the rows that read, however long the file', async () => {
  fs.writeFileSync(
    file('broken.csv'),
    Buffer.from('city,visits\nOslo,1204\nL\xffma,87\nRome,9\n', 'latin1'),
  )
  const csv = await data.page(file('broken.csv'), 'v1')
  const jsonl = await data.page(file('broken.jsonl'), 'v1')

  assert.match(csv.error ?? '', /not utf-8 encoded\.\n[\s\S]*broken\.csv/)
  assert.match(csv.error ?? '', /\n\n1 row could not be read and is left out\.$/)
  assert.doesNotMatch(csv.error ?? '', new RegExp(root))
  assert.deepEqual(csv.grid?.rows, [
    ['Oslo', 1204],
    ['Rome', 9],
  ])
  assert.ok(jsonl.error)

  {
    let rows = 'city,visits\n'

    for (let i = 0; i < 6000; i++) {
      rows += `c${i},${i}\n`
    }

    fs.writeFileSync(
      file('long-broken.csv'),
      Buffer.concat([Buffer.from(rows), Buffer.from('L\xffma,87\nR\xffme,9\nlast,1\n', 'latin1')]),
    )
    const page = await data.page(file('long-broken.csv'), 'v1')
    fs.rmSync(file('long-broken.csv'))

    assert.match(page.error ?? '', /\n\n2 rows could not be read and are left out\.$/)
    assert.equal(page.grid?.rows.length, 200)
    assert.equal(page.grid?.partial, true)
    assert.equal(page.grid?.total, 6001)
    assert.deepEqual(page.grid?.rows[0], ['c0', 0])
  }
})

test('a delimited file keeps its uneven rows and is split on the delimiter its header uses, read past a comment line or from a sep= line', async () => {
  const ragged = await data.page(file('ragged.csv'), 'v1')
  const semicolons = await data.page(file('semicolons.csv'), 'v1')

  assert.equal(ragged.error, undefined)
  assert.deepEqual(ragged.grid?.rows, [
    ['Oslo', 1204, null, null],
    ['Lima', 87, 'extra', 'cells'],
    ['Rome', null, null, null],
  ])
  assert.deepEqual(
    semicolons.grid?.columns.map(({ name }) => name),
    ['city', 'visits', 'note'],
  )
  assert.deepEqual(semicolons.grid?.rows, [
    ['Oslo', 1204, 'a;b'],
    ['Lima', 87, 'c'],
  ])

  {
    fs.writeFileSync(file('commented.csv'), '# exported; by hand; checked\ncity,visits\nOslo,1\n')
    fs.writeFileSync(file('named.csv'), 'sep=;\ncity;visits\nOslo;1\n')
    const commented = await data.page(file('commented.csv'), 'v1')
    const named = await data.page(file('named.csv'), 'v1')
    fs.rmSync(file('commented.csv'))
    fs.rmSync(file('named.csv'))

    for (const page of [commented, named]) {
      assert.equal(page.error, undefined)
      assert.deepEqual(
        page.grid?.columns.map(({ name }) => name),
        ['city', 'visits'],
      )
      assert.deepEqual(page.grid?.rows, [['Oslo', 1]])
    }
  }
})

test('YAML that reuses anchors freely reads whole, with merge keys merged', async () => {
  const page = await data.page(file('anchors.yaml'), 'v1')
  const services = (page.value as { services: Record<string, unknown> }).services

  assert.equal(page.error, undefined)
  assert.equal(Object.keys(services).length, 150)
  assert.deepEqual(services.s149, { image: 'app', restart: 'always', port: 149 })
})

test('nested files read as their values, sets listed and binary sized; a malformed one names its error beside its text, and one nested too deep is refused', async () => {
  const json = await data.page(file('tree.json'), 'v1')
  const yaml = await data.page(file('docs.yaml'), 'v1')
  const broken = await data.page(file('broken.json'), 'v1')

  assert.deepEqual(json.value, {
    name: 'kit',
    parts: [{ id: 1 }, { id: 2 }],
    big: '12345678901234567890',
  })
  assert.deepEqual(yaml.value, [{ name: 'first' }, { name: 'second' }])
  assert.match(broken.error ?? '', /JSON/)
  assert.equal(broken.text, '{"name": "kit", "parts": [1, 2,')

  {
    fs.writeFileSync(file('deep.json'), `${'['.repeat(20_000)}${']'.repeat(20_000)}`)
    fs.writeFileSync(file('kinds.yaml'), 'members: !!set {a, b}\nblob: !!binary aGVsbG8=\n')

    const deep = await data.page(file('deep.json'), 'v1')
    assert.match(deep.error ?? '', /nests deeper than 1,000 levels/)
    assert.equal(deep.value, undefined)
    assert.ok(JSON.stringify(deep).length > 0, 'the answer can be sent')

    assert.deepEqual((await data.page(file('kinds.yaml'), 'v1')).value, {
      members: ['a', 'b'],
      blob: '5 bytes',
    })
  }
})

test('a nested file too large to read whole shows its start', async () => {
  const name = 'huge.json'
  const item = `{"key": "${'x'.repeat(1000)}"},`
  fs.writeFileSync(file(name), `[${item.repeat(21 * 1024)}{}]`)

  const page = await data.page(file(name), 'v1')

  assert.equal(page.value, undefined)
  assert.equal(page.text?.length, 64 * 1024)
  assert.ok(page.text?.startsWith(`[${item}`))
  assert.ok(page.size > 20 * 1024 * 1024)
})

test('a SQLite database lists its tables and views with their first rows, writing nothing beside it', async () => {
  const before = fs.readdirSync(root).sort()
  const page = await data.page(file('shop.sqlite'), 'v1')
  const one = await data.page(file('shop.sqlite'), 'v1', 'orders')
  const missing = await data.page(file('shop.sqlite'), 'v1', 'absent')

  assert.equal(page.format, 'sqlite')
  assert.deepEqual(
    page.tables?.map(({ name, total, columns }) => [name, total, columns.map(c => c.name)]),
    [
      ['cheap', 1, ['id', 'item']],
      ['orders', 2, ['id', 'item']],
    ],
  )
  assert.deepEqual(one.grid?.rows, [
    [1, 'pen'],
    [2, 'ink'],
  ])
  assert.equal(one.table, 'orders')
  assert.equal(missing.error, 'No table named absent in this database.')
  assert.deepEqual(fs.readdirSync(root).sort(), before)
})

test('a DuckDB database lists its tables, the first ten rows of each, and opens one whole', async () => {
  const page = await data.page(file('shop.duckdb'), 'v1')
  const one = await data.page(file('shop.duckdb'), 'v1', 'stock')

  assert.equal(page.format, 'duckdb')
  assert.equal(page.tables?.[0].name, 'stock')
  assert.equal(page.tables?.[0].total, 25)
  assert.equal(page.tables?.[0].first.rows.length, 10)
  assert.equal(page.tables?.[0].first.partial, true)
  assert.equal(one.grid?.rows.length, 25)
  assert.deepEqual(one.grid?.rows[24], [24, 'item 24'])
})

test('a sort orders a whole file or table of every reader, as many rows as asked, and pages through repeated values once each', async () => {
  const folder = await spread('sorted')

  for (const [name, table] of [
    ['many.csv'],
    ['many.tsv'],
    ['many.jsonl'],
    ['many.parquet'],
    ['many.duckdb', 'spread'],
    ['many.sqlite', 'spread'],
  ]) {
    const largest = await data.page(path.join(folder, name), 'v1', table, {
      order: [{ column: 0, descending: true }],
      rows: 5000,
    })
    const smallest = await data.page(path.join(folder, name), 'v1', table, {
      order: [{ column: 0, descending: false }],
      rows: 3,
    })

    assert.equal(largest.grid?.rows.length, 5000, name)
    assert.deepEqual(
      largest.grid?.rows.slice(0, 3).map(row => row[0]),
      [6006, 6005, 6004],
      name,
    )
    assert.equal(largest.grid?.rows[4999][0], 1007, name)
    assert.deepEqual(
      smallest.grid?.rows.map(row => row[0]),
      [0, 1, 2],
      name,
    )
  }

  {
    const folder = file('repeated')
    fs.mkdirSync(folder, { recursive: true })
    const rows = Array.from({ length: 6000 }, (_, i) => ({ id: i, kind: ['b', 'c', 'a'][i % 3] }))
    fs.writeFileSync(
      path.join(folder, 'rows.csv'),
      `id,kind\n${rows.map(({ id, kind }) => `${id},${kind}`).join('\n')}\n`,
    )
    fs.writeFileSync(
      path.join(folder, 'rows.jsonl'),
      rows.map(row => `${JSON.stringify(row)}\n`).join(''),
    )
    const duck = await DuckDBInstance.create(path.join(folder, 'rows.duckdb'))
    const connection = await duck.connect()
    await connection.run(
      `create table spread as select * from read_json('${path.join(folder, 'rows.jsonl')}')`,
    )
    await connection.run(`copy spread to '${path.join(folder, 'rows.parquet')}' (format parquet)`)
    connection.closeSync()
    duck.closeSync()
    const sqlite = new DatabaseSync(path.join(folder, 'rows.sqlite'))
    sqlite.exec(
      `begin; create table spread (id integer, kind text); ${rows.map(({ id, kind }) => `insert into spread values (${id}, '${kind}');`).join(' ')} commit;`,
    )
    sqlite.close()

    for (const [name, table] of [
      ['rows.csv'],
      ['rows.jsonl'],
      ['rows.parquet'],
      ['rows.duckdb', 'spread'],
      ['rows.sqlite', 'spread'],
    ]) {
      const seen: [number, string][] = []

      for (let offset = 0; offset < 6000; offset += 200) {
        const page = await data.page(path.join(folder, name), 'v1', table, {
          order: [{ column: 1, descending: false }],
          offset,
        })
        seen.push(...((page.grid?.rows ?? []) as [number, string][]))
      }

      assert.equal(new Set(seen.map(([id]) => id)).size, 6000, name)
      assert.deepEqual(
        seen.map(([, kind]) => kind),
        [...seen.map(([, kind]) => kind)].sort(),
        name,
      )
    }
  }
})

test('a page of every reader pages on from where asked and finds text in the whole file, sorted or not', async () => {
  const folder = await spread('paged')
  const words = Array.from({ length: 6007 }, (_, i) => `w${i}`)
  const ones = words.filter(word => word.includes('1')).length

  for (const [name, table] of [
    ['many.csv'],
    ['many.tsv'],
    ['many.jsonl'],
    ['many.parquet'],
    ['many.duckdb', 'spread'],
    ['many.sqlite', 'spread'],
  ]) {
    const page = (read: Parameters<Data['page']>[3]) =>
      data.page(path.join(folder, name), 'v1', table, read)
    const second = await page({ offset: 200 })
    const sorted = await page({ order: [{ column: 0, descending: true }], offset: 200 })
    const found = await page({ search: searchOf('W12') })
    const column = await page({ search: searchOf('', [[0, '600']]) })
    const shown = await page({ search: searchOf('1', [], [0]), rows: 5000 })

    assert.equal(second.grid?.rows.length, 200, name)
    assert.deepEqual(second.grid?.rows[0], [(200 * 7919) % 6007, 'w200'], name)
    assert.equal(second.grid?.total, 6007, name)
    assert.equal(sorted.grid?.rows[0][0], 5806, name)
    assert.equal(found.grid?.total, 111, name)
    assert.equal(found.count, 6007, name)
    assert.ok(
      found.grid?.rows.every(([, word]) => String(word).startsWith('w12')),
      name,
    )
    assert.equal(column.grid?.total, 13, name)
    assert.equal(shown.grid?.total, ones, name)
    assert.equal(shown.grid?.partial, false, name)
  }
})

test('a sort by several columns orders a whole file or table of every reader by each level in turn', async () => {
  const folder = file('levels')
  fs.mkdirSync(folder, { recursive: true })
  const rows = Array.from({ length: 900 }, (_, i) => ({
    id: i,
    kind: ['b', 'c', 'a'][i % 3],
    size: ['10', '9', '', '100'][i % 4],
  }))
  fs.writeFileSync(
    path.join(folder, 'rows.jsonl'),
    rows.map(row => `${JSON.stringify(row)}\n`).join(''),
  )
  const duck = await DuckDBInstance.create(path.join(folder, 'rows.duckdb'))
  const connection = await duck.connect()
  await connection.run(
    `create table spread as select * from read_json('${path.join(folder, 'rows.jsonl')}', columns = {id: 'integer', kind: 'varchar', size: 'varchar'})`,
  )
  await connection.run(`copy spread to '${path.join(folder, 'rows.csv')}' (format csv, header)`)
  await connection.run(`copy spread to '${path.join(folder, 'rows.parquet')}' (format parquet)`)
  connection.closeSync()
  duck.closeSync()
  const sqlite = new DatabaseSync(path.join(folder, 'rows.sqlite'))
  sqlite.exec(
    `begin; create table spread (id integer, kind text, size text); ${rows.map(({ id, kind, size }) => `insert into spread values (${id}, '${kind}', '${size}');`).join(' ')} commit;`,
  )
  sqlite.close()
  const wanted = [...rows]
    .sort(
      (a, b) =>
        a.kind.localeCompare(b.kind) ||
        Number(a.size === '') - Number(b.size === '') ||
        Number(b.size) - Number(a.size) ||
        a.id - b.id,
    )
    .map(({ id }) => id)

  for (const [name, table] of [
    ['rows.csv'],
    ['rows.jsonl'],
    ['rows.parquet'],
    ['rows.duckdb', 'spread'],
    ['rows.sqlite', 'spread'],
  ]) {
    const seen: number[] = []

    for (let offset = 0; offset < 900; offset += 200) {
      const page = await data.page(path.join(folder, name), 'v1', table, {
        order: [
          { column: 1, descending: false },
          { column: 2, descending: true },
        ],
        offset,
      })
      seen.push(...(page.grid?.rows ?? []).map(([id]) => Number(id)))
    }

    assert.deepEqual(seen, wanted, name)
  }
})

test('text in quotes keeps the values equal to it as the page writes them, in every reader, but not in a list of records; a search finds a time as its cell shows it and a nested value by its JSON', async () => {
  const folder = await spread('quoted')

  for (const [name, table] of [
    ['many.csv'],
    ['many.tsv'],
    ['many.jsonl'],
    ['many.parquet'],
    ['many.duckdb', 'spread'],
    ['many.sqlite', 'spread'],
  ]) {
    const total = async (text: string, columns: [number, string][] = [], literal = false) =>
      (
        await data.page(path.join(folder, name), 'v1', table, {
          search: { ...searchOf(text, columns), literal },
        })
      ).grid?.total

    assert.deepEqual(
      [
        await total('"w12"'),
        await total(' "W12 " '),
        await total('"w12'),
        await total('', [[1, '"w600"']]),
        await total('', [[0, '"600"']]),
        await total('', [[0, '600']]),
        await total('"w12"', [[0, '"5"']]),
        await total('', [[-1, '"w12"']], true),
      ],
      [1, 1, 111, 1, 1, 13, 0, 0],
      name,
    )
  }

  {
    const folder = file('shown')
    fs.mkdirSync(folder, { recursive: true })
    const duck = await DuckDBInstance.create()
    const connection = await duck.connect()
    await connection.run(
      `copy (select range as id, timestamp '2024-01-01 08:00:00' + to_hours(range % 6) as at, timestamptz '2024-01-01 09:00:00+00' + to_hours(range % 6) as zoned, {'tag': 'k' || (range % 9)} as meta from range(6000)) to '${path.join(folder, 'times.parquet')}' (format parquet)`,
    )
    connection.closeSync()
    duck.closeSync()
    const found = async (text: string) =>
      (
        await data.page(path.join(folder, 'times.parquet'), 'v1', undefined, {
          search: searchOf(text),
        })
      ).grid?.total

    assert.equal(await found('T10:00'), 2000)
    assert.equal(await found('2024-01-01T09:00:00.000Z'), 2000)
    assert.equal(await found('"tag":"k3"'), 667)
  }
})

test('a filter reads escapes, wildcards and values parted by bars, in every reader', async () => {
  const folder = file('patterns')
  fs.mkdirSync(folder, { recursive: true })
  const stations = ['north', 'south', 'east', 'ninth', 'month']
  const statuses = ['open', 'review', 'closed', 'reopened']
  // A CSV or TSV page reads a doubled quote inside a quoted field as two quotes, so its filter asks for two.
  const notes = ['say "hi"', '5*3', 'a|b', 'C:\\Users', 'a\\b', '"open"', '"id": 1', '50%_off']
  const rows = stations.flatMap(station =>
    statuses.flatMap(status => notes.map(note => [station, status, note])),
  )
  fs.writeFileSync(
    path.join(folder, 'rows.jsonl'),
    rows
      .map(([station, status, note]) => `${JSON.stringify({ station, status, note })}\n`)
      .join(''),
  )
  const duck = await DuckDBInstance.create(path.join(folder, 'rows.duckdb'))
  const connection = await duck.connect()
  await connection.run(
    `create table spread as select * from read_json('${path.join(folder, 'rows.jsonl')}')`,
  )

  for (const [name, options] of [
    ['rows.csv', 'format csv, header'],
    ['rows.tsv', "format csv, header, delimiter '\t'"],
    ['rows.parquet', 'format parquet'],
  ]) {
    await connection.run(`copy spread to '${path.join(folder, name)}' (${options})`)
  }

  connection.closeSync()
  duck.closeSync()
  const sqlite = new DatabaseSync(path.join(folder, 'rows.sqlite'))
  sqlite.exec('create table spread (station text, status text, note text)')
  const insert = sqlite.prepare('insert into spread values (?, ?, ?)')

  for (const row of rows) {
    insert.run(...row)
  }

  sqlite.close()

  for (const [name, table] of [
    ['rows.csv'],
    ['rows.tsv'],
    ['rows.jsonl'],
    ['rows.parquet'],
    ['rows.duckdb', 'spread'],
    ['rows.sqlite', 'spread'],
  ]) {
    const total = async (text: string, columns: [number, string][] = [], literal = false) => {
      const page = await data.page(path.join(folder, name), 'v1', table, {
        search: { ...searchOf(text, columns), literal },
      })
      return page.error ?? page.grid?.total
    }

    assert.deepEqual(
      {
        pattern: await total('', [[0, 'n*th']]),
        startsWith: await total('', [[0, 'no*']]),
        endsWith: await total('', [[0, '*th']]),
        oneCharacter: await total('', [[0, 's?uth']]),
        caseOf: await total('', [[0, 'NO*']]),
        quotedStar: await total('', [[0, '"no*"']]),
        severalValues: await total('', [[1, '"open" | "review"']]),
        patternsAsValues: await total('', [[1, 'op* | rev*']]),
        mixed: await total('', [[1, '"open" | clo']]),
        quoteAtStart: await total('', [[2, '\\"id']]),
        equalQuotesInside: await total('', [
          [2, /\.[ct]sv$/.test(name) ? '"say \\"\\"hi\\"\\""' : '"say \\"hi\\""'],
        ]),
        quotesKept: await total('', [[2, '\\"open\\"']]),
        backslash: await total('', [[2, 'C:\\Users']]),
        literalBackslash: await total('', [[2, 'a\\\\b']]),
        literalStar: await total('', [[2, '5\\*3']]),
        literalBar: await total('', [[2, 'a\\|b']]),
        percentAndUnderscore: await total('', [[2, '50%?off | 50_*']]),
        anyColumn: await total('"north" | "south"'),
        records: await total('', [[-1, '"open"']], true),
      },
      {
        pattern: 64,
        startsWith: 32,
        endsWith: 128,
        oneCharacter: 32,
        caseOf: 32,
        quotedStar: 0,
        severalValues: 80,
        patternsAsValues: 80,
        mixed: 80,
        quoteAtStart: 20,
        equalQuotesInside: 20,
        quotesKept: 20,
        backslash: 20,
        literalBackslash: 20,
        literalStar: 20,
        literalBar: 20,
        percentAndUnderscore: 20,
        anyColumn: 64,
        records: 20,
      },
      name,
    )
  }
})

test("a search's terms join by and and or, and binding first, in every reader", async () => {
  const folder = file('joined')
  fs.mkdirSync(folder, { recursive: true })
  const rows = ['north', 'south', 'east'].flatMap(station =>
    ['open', 'closed'].flatMap(status => ['0', '1', '2'].map(rain => [station, status, rain])),
  )
  fs.writeFileSync(
    path.join(folder, 'rows.csv'),
    `station,status,rain\n${rows.map(row => row.join(',')).join('\n')}\n`,
  )
  const duck = await DuckDBInstance.create(path.join(folder, 'rows.duckdb'))
  const connection = await duck.connect()
  await connection.run(
    `create table spread as select * from read_csv('${path.join(folder, 'rows.csv')}', all_varchar = true)`,
  )
  await connection.run(`copy spread to '${path.join(folder, 'rows.parquet')}' (format parquet)`)
  await connection.run(`copy spread to '${path.join(folder, 'rows.jsonl')}' (format json)`)
  connection.closeSync()
  duck.closeSync()
  const sqlite = new DatabaseSync(path.join(folder, 'rows.sqlite'))
  sqlite.exec('create table spread (station text, status text, rain text)')
  const insert = sqlite.prepare('insert into spread values (?, ?, ?)')

  for (const row of rows) {
    insert.run(...row)
  }

  sqlite.close()

  for (const [name, table] of [
    ['rows.csv'],
    ['rows.jsonl'],
    ['rows.parquet'],
    ['rows.duckdb', 'spread'],
    ['rows.sqlite', 'spread'],
  ]) {
    const total = async (search: Search) =>
      (await data.page(path.join(folder, name), 'v1', table, { search })).grid?.total
    const terms: [number, string][] = [
      [0, '"north"'],
      [2, '"0"'],
      [1, '"open"'],
    ]

    assert.deepEqual(
      {
        andThenOr: await total({ terms, joins: ['and', 'or'], hidden: [] }),
        orThenAnd: await total({ terms, joins: ['or', 'and'], hidden: [] }),
        allAnd: await total({ terms, joins: ['and', 'and'], hidden: [] }),
        allOr: await total({ terms, joins: ['or', 'or'], hidden: [] }),
        anyColumn: await total({ terms: [[-1, '"open"']], joins: [], hidden: [] }),
        anyShownColumn: await total({ terms: [[-1, '"open"']], joins: [], hidden: [1] }),
      },
      { andThenOr: 10, orThenAnd: 8, allAnd: 1, allOr: 14, anyColumn: 9, anyShownColumn: 0 },
      name,
    )
  }
})

test('a fraction is found as the page writes it, a whole one without its point, a tiny or huge one too; a list of numbers passes and a lone quote is no filter', async () => {
  const folder = file('fractions')
  fs.mkdirSync(folder, { recursive: true })
  const duck = await DuckDBInstance.create()
  const connection = await duck.connect()
  await connection.run(
    `copy (select range / 2 as half, (range / 4)::decimal(9, 2) as quarter from range(6000)) to '${path.join(folder, 'halves.parquet')}' (format parquet)`,
  )
  connection.closeSync()
  duck.closeSync()
  const total = async (columns: [number, string][]) =>
    (
      await data.page(path.join(folder, 'halves.parquet'), 'v1', undefined, {
        search: searchOf('', columns),
      })
    ).grid?.total

  assert.deepEqual(
    [
      await total([[0, '"1"']]),
      await total([[0, '"1.5"']]),
      await total([[0, '1.0']]),
      await total([[1, '"0.25"']]),
      await total([[1, '"2"']]),
    ],
    [1, 1, 0, 1, 1],
  )

  {
    const folder = file('written')
    fs.mkdirSync(folder, { recursive: true })
    const duck = await DuckDBInstance.create()
    const connection = await duck.connect()
    await connection.run(
      `copy (select * from (values (0.00001::double, [1.5, 2.0]::double[], 'a'), (0.000015, [3.0], null), (1e-7, [], 'b'), (1152921504606846976::double, [4.25], null), (2.5, null, 'c')) t(x, sizes, tag)) to '${path.join(folder, 'numbers.parquet')}' (format parquet)`,
    )
    connection.closeSync()
    duck.closeSync()

    const total = async (text: string, columns: [number, string][] = [], literal = false) => {
      const page = await data.page(path.join(folder, 'numbers.parquet'), 'v1', undefined, {
        search: { ...searchOf(text, columns), literal },
      })
      return page.error ?? page.grid?.total
    }

    assert.deepEqual(
      [
        await total('', [[0, '"0.00001"']]),
        await total('', [[0, '"0.000015"']]),
        await total('', [[0, '"1e-7"']]),
        await total('', [[0, '"1152921504606847000"']]),
        await total('zzz'),
        await total('"2.5"'),
        await total('', [[-1, '4.25']], true),
        await total('', [[2, '"']]),
        await total('"'),
      ],
      [1, 1, 1, 1, 0, 1, 1, 5, 5],
    )
  }
})

test("a column's values count every record a filter and search keep, told apart as quotes match them, in every reader", async () => {
  const folder = file('values')
  fs.mkdirSync(folder, { recursive: true })
  const duck = await DuckDBInstance.create(path.join(folder, 'few.duckdb'))
  const connection = await duck.connect()
  const rows = `select range as n, ['Oslo', 'Lima'][range % 2 + 1] as city, ['open', 'closed', 'open', 'waiting', 'Open', ' OPEN '][range % 6 + 1] as status, (range % 3) / 2 as half from range(6000)`

  for (const [name, options] of [
    ['few.csv', 'format csv, header'],
    ['few.jsonl', 'format json'],
    ['few.parquet', 'format parquet'],
  ]) {
    await connection.run(`copy (${rows}) to '${path.join(folder, name)}' (${options})`)
  }

  await connection.run(`create table few as ${rows}`)
  connection.closeSync()
  duck.closeSync()
  const sqlite = new DatabaseSync(path.join(folder, 'few.sqlite'))
  sqlite.exec(
    `begin; create table few (n integer, city text, status text, half real); ${Array.from({ length: 6000 }, (_, i) => `insert into few values (${i}, '${['Oslo', 'Lima'][i % 2]}', '${['open', 'closed', 'open', 'waiting', 'Open', ' OPEN '][i % 6]}', ${(i % 3) / 2});`).join(' ')} commit;`,
  )
  sqlite.close()

  for (const [name, table] of [
    ['few.csv'],
    ['few.jsonl'],
    ['few.parquet'],
    ['few.duckdb', 'few'],
    ['few.sqlite', 'few'],
  ]) {
    const values = (column: number, refinement: Parameters<Data['values']>[2] = {}) =>
      data.values(path.join(folder, name), table, refinement, column)

    assert.deepEqual(
      await values(2),
      {
        values: [
          ['open', 4000],
          ['closed', 1000],
          ['waiting', 1000],
        ],
      },
      name,
    )
    assert.deepEqual(
      await values(2, { search: searchOf('', [[1, '"oslo"']]) }),
      { values: [['open', 3000]] },
      name,
    )
    assert.deepEqual(
      await values(1, { filter: { field: 'status', eq: 'waiting' } }),
      { values: [['Lima', 1000]] },
      name,
    )
    assert.deepEqual(
      await values(3),
      {
        values: [
          ['0', 2000],
          ['0.5', 2000],
          ['1', 2000],
        ],
      },
      name,
    )
    assert.equal((await values(0)).values?.length, 13, name)
    assert.match((await values(9)).error ?? '', /no column 10/, name)
  }
})

test('a text file whose copy is slow shows its first rows and is counted once copied, however long the copy', async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-large-')))
  const scratch = () => fs.mkdtempSync(path.join(os.tmpdir(), 'folio-large-scratch-'))
  const waiting = new Data(folder, scratch(), 10_000, 0)
  const limited = new Data(folder, scratch(), 100)
  const big = path.join(folder, 'big.csv')
  const out = fs.openSync(big, 'w')
  fs.writeSync(out, 'id,word,size\n')

  for (let at = 0; at < 1_500_000; at += 100_000) {
    fs.writeSync(
      out,
      Array.from(
        { length: 100_000 },
        (_, i) => `${at + i},w${(at + i) % 97},${(at + i) * 3}\n`,
      ).join(''),
    )
  }

  fs.closeSync(out)

  try {
    const first = await waiting.page(big, 'v1')

    assert.equal(first.error, undefined)
    assert.equal(first.counting, true)
    assert.equal(first.grid?.rows.length, 200)
    assert.deepEqual(first.grid?.rows[0], [0, 'w0', 0])

    for (let tries = 0; tries < 100 && (await waiting.page(big, 'v1')).counting; tries++) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    assert.equal((await waiting.page(big, 'v1')).grid?.total, 1_500_000)

    const later = await limited.page(big, 'v1', undefined, { offset: 200 })
    assert.equal(later.error, undefined)
    assert.equal(later.grid?.total, 1_500_000)
    assert.deepEqual(later.grid?.rows[0], [200, 'w6', 600])
  } finally {
    await waiting.close()
    await limited.close()
  }
})

test('a page waiting on a copy reads it though the file changes while it is made', async () => {
  const folder = file('held')
  fs.mkdirSync(folder, { recursive: true })
  const big = path.join(folder, 'big.csv')
  const out = fs.openSync(big, 'w')
  fs.writeSync(out, 'id,word\n')

  for (let at = 0; at < 400_000; at += 100_000) {
    fs.writeSync(
      out,
      Array.from({ length: 100_000 }, (_, i) => `${at + i},w${(at + i) % 97}\n`).join(''),
    )
  }

  fs.closeSync(out)

  const waiting = data.page(big, 'v1', undefined, { offset: 200 })
  await new Promise(resolve => setTimeout(resolve, 30))
  fs.appendFileSync(big, '400000,w0\n')
  const newer = data.page(big, 'v2', undefined, { offset: 200 })
  const [first, second] = await Promise.all([waiting, newer])

  assert.equal(first.error, undefined)
  assert.deepEqual(first.grid?.rows[0], [200, 'w6'])
  assert.equal(second.grid?.total, 400_001)
})

test('a JSON Lines line finished while its page reads the file shows once the page reads it again', async () => {
  const folder = file('finished')
  fs.mkdirSync(folder, { recursive: true })
  const log = path.join(folder, 'log.jsonl')
  fs.writeFileSync(
    log,
    `${Array.from({ length: 300 }, (_, i) => JSON.stringify({ n: i })).join('\n')}\n{"n": 3`,
  )
  const close = fs.closeSync
  let finished = false
  vi.spyOn(fs, 'closeSync').mockImplementation((handle: number) => {
    close.call(fs, handle)

    // The line is finished just after the page measured the file, before it copied it.
    if (!finished) {
      finished = true
      fs.appendFileSync(log, '00}\n')
    }
  })

  try {
    const during = await data.page(log, 'v1', undefined, { offset: 0 })
    vi.restoreAllMocks()
    const after = await data.page(log, 'v2', undefined, { offset: 0 })

    assert.equal(during.grid?.total, 300)
    assert.equal(after.grid?.total, 301)
  } finally {
    vi.restoreAllMocks()
  }
})

test('a sort puts blanks last both ways and orders text without regard to case', async () => {
  fs.mkdirSync(file('sorted'), { recursive: true })
  fs.writeFileSync(file('sorted/words.csv'), 'word,n\nbeta,1\n,2\nAlpha,3\n  ,4\ngamma,5\nDelta,\n')
  const sorted = async (column: number, descending: boolean) =>
    (
      await data.page(file('sorted/words.csv'), 'v1', undefined, {
        order: [{ column, descending }],
        rows: 10,
      })
    ).grid?.rows.map(row => row[column])

  assert.deepEqual(await sorted(0, false), ['Alpha', 'beta', 'Delta', 'gamma', '  ', null])
  assert.deepEqual((await sorted(0, true))?.slice(0, 4), ['gamma', 'Delta', 'beta', 'Alpha'])
  assert.deepEqual(await sorted(1, true), [5, 4, 3, 2, 1, null])
  assert.match(
    (
      await data.page(file('sorted/words.csv'), 'v1', undefined, {
        order: [{ column: 7, descending: false }],
        rows: 10,
      })
    ).error ?? '',
    /no column 8 to sort by/,
  )
})

test('text written as a number sorts by its value before other text in every reader, both ways', async () => {
  const folder = file('written')
  const amounts = ['950', '1,200', '$30', 'n/a']
  const rows = Array.from({ length: 6000 }, (_, i) => ({ id: i, amount: amounts[i % 4] }))
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, 'amounts.csv'),
    `id,amount\n${rows.map(({ id, amount }) => `${id},"${amount}"`).join('\n')}\n`,
  )
  fs.writeFileSync(
    path.join(folder, 'amounts.jsonl'),
    rows.map(row => `${JSON.stringify(row)}\n`).join(''),
  )
  const sqlite = new DatabaseSync(path.join(folder, 'amounts.sqlite'))
  sqlite.exec(
    `begin; create table amounts (id integer, amount text); ${rows.map(({ id, amount }) => `insert into amounts values (${id}, '${amount}');`).join(' ')} commit;`,
  )
  sqlite.close()
  const duck = await DuckDBInstance.create(path.join(folder, 'amounts.duckdb'))
  const connection = await duck.connect()
  await connection.run(
    `create table amounts as select * from read_json('${path.join(folder, 'amounts.jsonl')}')`,
  )
  connection.closeSync()
  duck.closeSync()

  for (const [name, table] of [
    ['amounts.csv'],
    ['amounts.jsonl'],
    ['amounts.sqlite', 'amounts'],
    ['amounts.duckdb', 'amounts'],
  ]) {
    const order = async (descending: boolean) =>
      (
        await data.page(path.join(folder, name), 'v1', table, {
          order: [{ column: 1, descending }],
          rows: 5000,
        })
      ).grid?.rows
        .map(row => row[1])
        .filter((amount, index, all) => amount !== all[index - 1])

    assert.deepEqual(await order(false), ['$30', '950', '1,200', 'n/a'], name)
    assert.deepEqual(await order(true), ['n/a', '1,200', '950', '$30'], name)
  }
})

test('the server reads every text as a number exactly when the page does', async () => {
  let seed = 20261029

  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }

  const pieces = [
    ...'0123456789,,  _..-+$%eEa\t',
    '\u2212',
    '\u20ac',
    '\u00a0',
    '\u202f',
    '1,234',
    '12,345',
    '1 000',
    '999',
  ]
  const texts = new Set<string>()

  while (texts.size < 4000) {
    const length = 1 + Math.floor(random() * 8)
    const text = Array.from({ length }, () => pieces[Math.floor(random() * pieces.length)]).join('')

    // A cell blank to the page but not to the engine's trim sorts apart for another reason.
    if (text.trim() !== '' || text.trim() === text.replaceAll(' ', '')) {
      texts.add(text)
    }
  }

  fs.writeFileSync(
    file('written/texts.jsonl'),
    [...texts].map(text => `${JSON.stringify({ text })}\n`).join(''),
  )
  const sorted = (
    await data.page(file('written/texts.jsonl'), 'v1', undefined, {
      order: [{ column: 0, descending: false }],
      rows: 5000,
    })
  ).grid?.rows.map(row => String(row[0] ?? '')) as string[]
  const numbers = sorted.flatMap(text => {
    const number = numberOf(text)
    return number === undefined ? [] : [number]
  })

  assert.equal(sorted.length, texts.size)
  assert.ok(numbers.length > 100, `${numbers.length} numbers`)
  assert.ok(
    sorted.slice(0, numbers.length).every(text => numberOf(text) !== undefined),
    'every number sorts before every other text',
  )
  assert.deepEqual(
    numbers,
    [...numbers].sort((a, b) => a - b),
  )
})

test("an embed reads a file's rows, a part of its value, or a database table", async () => {
  assert.deepEqual((await data.embed(file('rows.csv'), 'v1', '')).grid?.rows, [
    ['Oslo', 1204],
    ['Lima', 87],
  ])
  assert.equal((await data.embed(file('rows.csv'), 'v1', '1.visits')).value, 87)
  assert.deepEqual((await data.embed(file('tree.json'), 'v1', 'parts.1')).value, { id: 2 })
  assert.equal((await data.embed(file('keys.json'), 'v1', 'model|clean|A2.A0.acc')).value, 0.5)
  assert.equal((await data.embed(file('keys.json'), 'v1', 'list.1')).value, 20)
  assert.equal((await data.embed(file('docs.yaml'), 'v1', '1.name')).value, 'second')
  assert.equal((await data.embed(file('shop.sqlite'), 'v1', 'orders')).grid?.rows.length, 2)
  assert.equal((await data.embed(file('shop.duckdb'), 'v1', 'stock')).grid?.rows.length, 25)
})

test('an embed of a part that is not there, of a whole database, or a .db file that is no database says why', async () => {
  assert.equal((await data.embed(file('tree.json'), 'v1', 'parts.7')).error, 'Nothing at parts.7.')
  assert.equal((await data.embed(file('rows.csv'), 'v1', '0.absent')).error, 'Nothing at 0.absent.')
  assert.equal(
    (await data.embed(file('shop.sqlite'), 'v1', '')).error,
    "Name one of the database's tables after a #.",
  )
  assert.equal(
    (await data.embed(file('shop.duckdb'), 'v1', 'absent')).error,
    'No table named absent in this database.',
  )

  {
    const page = await data.page(file('not-a-database.db'), 'v1')

    assert.equal(page.format, 'sqlite')
    assert.ok(page.error)
  }
})

test("a query joins files of different formats, each resolved against the query's folder", async () => {
  const { grid, files } = await data.query(
    "select r.city, d.name from 'rows.csv' r join 'docs.yaml' d on r.visits > 100 order by 2",
    root,
  )

  assert.deepEqual(grid.rows, [
    ['Oslo', 'first'],
    ['Oslo', 'second'],
  ])
  assert.deepEqual(files.sort(), ['docs.yaml', 'rows.csv'])
})

test('a query reads database tables, JSON Lines, Parquet and other queries by name', async () => {
  const run = async (sql: string, folder = root) => (await data.query(sql, folder)).grid.rows

  assert.deepEqual(await run("select count(*) from 'shop.sqlite#orders'"), [[2]])
  assert.deepEqual(await run("select max(id) from 'shop.duckdb#stock'"), [[24]])
  assert.deepEqual(await run("select sum(visits) from read_json('rows.jsonl')"), [[1291]])
  assert.deepEqual(await run("select count(*) from 'many.parquet'"), [[6000]])
  assert.deepEqual(await run("select * from 'queries/twice.sql'"), [[2582]])
  assert.deepEqual(await run("select * from 'twice.sql'", file('queries')), [[2582]])
})

test('a query that is not one SELECT, or reads outside the folder, is refused before it runs', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-outside-'))
  fs.writeFileSync(path.join(outside, 'secret.csv'), 'a\n1\n')
  fs.symlinkSync(path.join(outside, 'secret.csv'), file('escape.csv'))

  const refusal = async (sql: string) => {
    try {
      await data.query(sql, root)
      return 'ran'
    } catch (error) {
      return (error as Error).message
    }
  }

  const before = fs.readdirSync(root).sort()

  for (const sql of [
    "copy (select 1) to 'written.csv'",
    "attach 'new.duckdb'",
    'select 1; select 2',
    'create table t as select 1',
  ]) {
    assert.equal(
      await refusal(sql),
      'Only one SELECT statement runs in a query; PIVOT and statements that change anything do not.',
      sql,
    )
  }

  assert.equal(
    await refusal("select * from 'escape.csv'"),
    'escape.csv is outside the served folder.',
  )
  assert.equal(
    await refusal(`select * from '../${path.basename(outside)}/secret.csv'`),
    `../${path.basename(outside)}/secret.csv is outside the served folder.`,
  )
  assert.equal(
    await refusal("select * from read_csv('https://example.com/a.csv')"),
    "Only the served folder's files can be read, not https://example.com/a.csv.",
  )
  assert.equal(await refusal("select * from query('select 1')"), 'A query may not call query.')
  assert.equal(await refusal("select * from 'absent.csv'"), 'No data file at absent.csv.')
  assert.equal(
    await refusal("select * from 'queries/loop.sql'"),
    'loop.sql uses itself, or queries nest too deep.',
  )
  assert.deepEqual(fs.readdirSync(root).sort(), before)
  fs.rmSync(file('escape.csv'))
})

test("a query names many files by a pattern, each match confined, stacked by name with its path; a reader stacks its matches alike; a matched file's own filename column is kept as filename_1, and a database among the matches is named", async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-outside-'))
  fs.writeFileSync(path.join(outside, 'roster.yaml'), '- {name: secret}\n')

  for (const [name, content] of Object.entries({
    'stations/a/logs/roster.yaml': '- {name: one, lane: x}\n',
    'stations/b/logs/roster.yaml': '- {name: two, size: 3}\n',
    'stations/b/logs/other.yaml': '- {name: no}\n',
    'stations/.hidden/logs/roster.yaml': '- {name: hidden}\n',
    'deep/one/t.csv': 'n\n1\n',
    'deep/one/two/t.csv': 'n\n2\n',
  })) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true })
    fs.writeFileSync(file(name), content)
  }

  fs.mkdirSync(file('stations/out/logs'), { recursive: true })
  fs.symlinkSync(path.join(outside, 'roster.yaml'), file('stations/out/logs/roster.yaml'))
  const run = async (sql: string, folder = root) => (await data.query(sql, folder)).grid

  try {
    const rosters = await run(
      "select filename, name, lane, size from 'stations/*/logs/roster.yaml' order by filename",
    )
    assert.deepEqual(rosters.rows, [
      ['stations/a/logs/roster.yaml', 'one', 'x', null],
      ['stations/b/logs/roster.yaml', 'two', null, 3],
    ])
    assert.deepEqual(
      (await run("select filename, n from '**/t.csv' order by n", file('deep'))).rows,
      [
        ['deep/one/t.csv', 1],
        ['deep/one/two/t.csv', 2],
      ],
    )
    assert.deepEqual((await run("select sum(n) from read_csv('deep/*/t.csv')")).rows, [[1]])
    assert.deepEqual((await run("select count(*) from 'nowhere/*.csv'")).rows, [[0]])

    const { files, dirs = [] } = await data.queryReads(
      file('report.md'),
      "select * from 'stations/*/logs/roster.yaml'",
    )
    assert.deepEqual(files.sort(), ['stations/a/logs/roster.yaml', 'stations/b/logs/roster.yaml'])
    assert.ok(
      dirs.includes(file('stations')),
      "a new station's folder is watched through stations/",
    )

    fs.mkdirSync(file('stations/c/logs'), { recursive: true })
    fs.writeFileSync(file('stations/c/logs/roster.yaml'), '- {name: three}\n')
    assert.deepEqual(
      (await run("select name from 'stations/*/logs/roster.yaml' order by name")).rows,
      [['one'], ['three'], ['two']],
    )
    assert.notEqual(
      (await data.queryReads(file('report.md'), "select * from 'stations/*/logs/roster.yaml'"))
        .files.length,
      files.length,
    )
  } finally {
    fs.rmSync(file('stations'), { recursive: true, force: true })
    fs.rmSync(file('deep'), { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }

  fs.mkdirSync(file('swapped'), { recursive: true })
  fs.writeFileSync(file('swapped/a.csv'), 'x,y\n1,2\n')
  fs.writeFileSync(file('swapped/b.csv'), 'y,x\n4,3\n')

  try {
    assert.deepEqual(
      (await data.query("select x, y from read_csv('swapped/*.csv') order by x", root)).grid.rows,
      [
        [1, 2],
        [3, 4],
      ],
    )

    const empty = await data.queryReads(file('report.md'), "select * from read_csv('later/*.csv')")
    assert.deepEqual(empty.files, [])
    assert.deepEqual(empty.dirs, [root])
    const absent = await data.queryReads(file('report.md'), "select * from 'later/deep/*.csv'")
    assert.deepEqual(absent.dirs, [root])
  } finally {
    fs.rmSync(file('swapped'), { recursive: true, force: true })
  }

  fs.mkdirSync(file('own'), { recursive: true })
  fs.writeFileSync(file('own/a.csv'), 'filename,b\nmine,1\n')
  fs.writeFileSync(file('own/b.csv'), 'b\n2\n')
  fs.mkdirSync(file('mixed'), { recursive: true })
  fs.writeFileSync(file('mixed/a.csv'), 'id\n9\n')
  fs.copyFileSync(file('shop.sqlite'), file('mixed/shop.sqlite'))

  try {
    assert.deepEqual(
      (await data.query("select filename, filename_1, b from 'own/*' order by b", root)).grid.rows,
      [
        ['own/a.csv', 'mine', 1],
        ['own/b.csv', null, 2],
      ],
    )
    await assert.rejects(
      data.query("select * from 'mixed/*'", root),
      /mixed\/\* matches mixed\/shop\.sqlite, a database: name one of its tables after a #, or narrow the pattern\./,
    )
    assert.deepEqual(
      (await data.query("select filename, item from 'mixed/*.sqlite#orders' order by id", root))
        .grid.rows,
      [
        ['mixed/shop.sqlite', 'pen'],
        ['mixed/shop.sqlite', 'ink'],
      ],
    )
  } finally {
    fs.rmSync(file('own'), { recursive: true, force: true })
    fs.rmSync(file('mixed'), { recursive: true, force: true })
  }
})

test('a read a tab waits on starts at once while slow work no tab waits on fills the engine', async () => {
  const busy = new Data(root, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-busy-')), 4000)
  const slow = 'select sum(hash(a.range + b.range)) from range(200000) a, range(200000) b'
  const background = [1, 2, 3].map(() => busy.query(slow, root).catch((error: Error) => error))

  try {
    await new Promise(resolve => setTimeout(resolve, 300))
    const started = Date.now()
    const { grid } = await urgently(() => busy.query('select 42 as answer', root))

    assert.deepEqual(grid.rows, [[42]])
    assert.ok(Date.now() - started < 2000, `the urgent read waited ${Date.now() - started} ms`)
  } finally {
    await Promise.all(background)
    await busy.close()
  }
})

test('a query embed a background caller is working out goes first once a tab waits on it too', async () => {
  const busy = new Data(root, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-joined-')), 4000)
  const page = file('lanes/page.md')
  fs.mkdirSync(file('lanes'), { recursive: true })
  fs.writeFileSync(file('lanes/n.csv'), 'n\n1\n2\n')
  fs.writeFileSync(file('lanes/n.sql'), "select sum(n) as total from 'n.csv'")
  fs.writeFileSync(page, '{value: n.sql#0.total}\n')
  const read = await busy.reads(page, 'n.sql#0.total')
  const slow = 'select sum(hash(a.range + b.range)) from range(200000) a, range(200000) b'
  const background = [1, 2, 3].map(() => busy.query(slow, root).catch((error: Error) => error))

  try {
    await new Promise(resolve => setTimeout(resolve, 300))
    const behind = busy.embedReference(page, 'n.sql#0.total', read)
    await new Promise(resolve => setTimeout(resolve, 100))
    const started = Date.now()
    const { value } = await urgently(() => busy.embedReference(page, 'n.sql#0.total', read))

    assert.equal(value, 3)
    assert.ok(Date.now() - started < 2000, `the tab waited ${Date.now() - started} ms`)
    assert.equal(
      (await behind).version,
      (await busy.embedReference(page, 'n.sql#0.total', read)).version,
    )
  } finally {
    await Promise.all(background)
    await busy.close()
  }
})

test('a query embed that ran out of time is run again by a fetch, not by asking its version at the same input', async () => {
  const own = new Data(root, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-stopped-')))
  const page = file('stopped/page.md')
  fs.mkdirSync(file('stopped'), { recursive: true })
  fs.writeFileSync(file('stopped/n.csv'), 'n\n1\n2\n')
  fs.writeFileSync(file('stopped/n.sql'), "select n from 'n.csv'")
  fs.writeFileSync(page, '{table: n.sql}\n')
  const read = await own.reads(page, 'n.sql')
  const run = vi.spyOn(own, 'query').mockImplementationOnce(async () => {
    throw new Error('The query ran longer than 10 s and was stopped.')
  })

  try {
    const stopped = await own.embedReference(page, 'n.sql', read)
    assert.match(stopped.error ?? '', /ran longer than/)
    assert.equal(await own.embedVersion(page, 'n.sql', read), stopped.version)
    assert.equal(run.mock.calls.length, 1, 'asking the version ran the query again')

    const again = await own.embedReference(page, 'n.sql', read)
    assert.deepEqual(again.grid?.rows, [[1], [2]])
    assert.equal(await own.embedVersion(page, 'n.sql', read), again.version)
    assert.notEqual(again.version, stopped.version)
  } finally {
    run.mockRestore()
    await own.close()
  }
})

test("a pattern's walk is kept until a change in a folder it walked is heard, an unwatched folder is read each time, and two walks at once both see every match", async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-walks-')))

  const write = (name: string, text: string) => {
    fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true })
    fs.writeFileSync(path.join(folder, name), text)
  }

  write('logs/a/x.csv', 'n\n1\n')
  write('logs/b/deep/y.csv', 'n\n2\n')
  write('logs/b/notes.txt', 'not data')
  const watched = new Set<string>()
  const listeners: ((dir: string) => void)[] = []
  const walking = new Data(folder, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-walks-data-')))
  walking.useFolders({
    watches: dir => watched.has(dir),
    listenFolders: listener => listeners.push(listener),
  })
  const reads = new Map<string, number>()
  const readdir = fs.promises.readdir
  const counting = vi.spyOn(fs.promises, 'readdir').mockImplementation(((
    dir: string,
    options: never,
  ) => {
    reads.set(dir, (reads.get(dir) ?? 0) + 1)
    return readdir(dir, options)
  }) as never)
  const matched = async () =>
    (await walking.queryReads(path.join(folder, 'q.md'), "select * from 'logs/**/*.csv'")).files

  const heard = (dir: string) => {
    for (const listener of listeners) {
      listener(path.join(folder, dir))
    }
  }

  try {
    assert.deepEqual(await matched(), ['logs/a/x.csv', 'logs/b/deep/y.csv'])

    for (const dir of ['logs', 'logs/a', 'logs/b', 'logs/b/deep']) {
      watched.add(path.join(folder, dir))
    }

    assert.deepEqual(await matched(), ['logs/a/x.csv', 'logs/b/deep/y.csv'])
    reads.clear()

    assert.deepEqual(await matched(), ['logs/a/x.csv', 'logs/b/deep/y.csv'])
    assert.deepEqual([...reads.keys()], [], 'nothing is read again while nothing is heard')

    write('logs/c/z.csv', 'n\n3\n')
    assert.deepEqual(await matched(), ['logs/a/x.csv', 'logs/b/deep/y.csv'], 'not heard yet')
    heard('logs')
    assert.deepEqual(await matched(), ['logs/a/x.csv', 'logs/b/deep/y.csv', 'logs/c/z.csv'])
    assert.deepEqual(
      [...reads.keys()].map(dir => path.relative(folder, dir)),
      ['logs', 'logs/c'],
      'only the folder heard, and the folder new in it, are read',
    )

    reads.clear()
    assert.deepEqual(await matched(), ['logs/a/x.csv', 'logs/b/deep/y.csv', 'logs/c/z.csv'])
    assert.deepEqual(
      [...reads.keys()].map(dir => path.relative(folder, dir)),
      ['logs/c'],
      'a folder read before the model watched it is read each time',
    )

    fs.rmSync(path.join(folder, 'logs/b'), { recursive: true })
    heard('logs')
    assert.deepEqual(await matched(), ['logs/a/x.csv', 'logs/c/z.csv'])
  } finally {
    counting.mockRestore()
    await walking.close()
  }

  {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-walks-twice-')))

    for (let n = 0; n < 200; n++) {
      fs.mkdirSync(path.join(folder, `code/pkg${n % 10}/mod${n}`), { recursive: true })
      fs.writeFileSync(path.join(folder, `code/pkg${n % 10}/mod${n}/index.ts`), 'x')
    }

    for (let n = 0; n < 6; n++) {
      fs.mkdirSync(path.join(folder, `code/team${n}`), { recursive: true })
      fs.writeFileSync(path.join(folder, `code/team${n}/rows.csv`), 'n\n1\n')
    }

    const listeners: ((dir: string) => void)[] = []
    const walking = new Data(
      folder,
      fs.mkdtempSync(path.join(os.tmpdir(), 'folio-walks-twice-data-')),
    )
    walking.useFolders({
      watches: () => true,
      listenFolders: listener => listeners.push(listener),
    })
    const twice = async () =>
      (
        await Promise.all(
          ["select * from 'code/**/rows.csv'", "select count(*) from 'code/**/rows.csv'"].map(
            async sql => (await walking.queryReads(path.join(folder, 'q.md'), sql)).files.length,
          ),
        )
      ).join(' and ')

    try {
      assert.equal(await twice(), '6 and 6')
      fs.writeFileSync(path.join(folder, 'code/team3/rows.csv'), 'n\n2\n')

      for (const listener of listeners) {
        listener(path.join(folder, 'code/team3'))
      }

      assert.equal(await twice(), '6 and 6')
    } finally {
      await walking.close()
    }
  }
})

test("a pattern's match reached through a link is read again once its target's folder is heard", async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-walks-linked-')))
  fs.mkdirSync(path.join(folder, 'logs'))
  fs.mkdirSync(path.join(folder, 'archive'))
  fs.writeFileSync(path.join(folder, 'logs/a.csv'), 'n\n1\n')
  fs.writeFileSync(path.join(folder, 'archive/x.csv'), 'n\n2\n')
  fs.symlinkSync(path.join(folder, 'archive/x.csv'), path.join(folder, 'logs/x.csv'))
  const listeners: ((dir: string) => void)[] = []
  const walking = new Data(
    folder,
    fs.mkdtempSync(path.join(os.tmpdir(), 'folio-walks-linked-data-')),
  )
  walking.useFolders({ watches: () => true, listenFolders: listener => listeners.push(listener) })
  const read = async () =>
    (await walking.queryReads(path.join(folder, 'q.md'), "select * from 'logs/*.csv'")).files

  try {
    assert.deepEqual(await read(), ['logs/a.csv', 'archive/x.csv'])
    fs.rmSync(path.join(folder, 'archive/x.csv'))

    for (const listener of listeners) {
      listener(path.join(folder, 'archive'))
    }

    assert.deepEqual(await read(), ['logs/a.csv'])
  } finally {
    await walking.close()
  }
})

test('a query is stopped once it runs too long, and a long result keeps its first rows', async () => {
  await assert.rejects(
    slow.query(
      'select sum(hash(a.range + b.range)) from range(200000) a, range(200000) b',
      os.tmpdir(),
    ),
    { message: 'The query ran longer than 0.3 s and was stopped.' },
  )

  const { grid } = await data.query('select * from range(3000000)', root)
  assert.equal(grid.rows.length, 5000)
  assert.equal(grid.partial, true)
})

test("a .sql file's page shows its text and its result; an embed runs it", async () => {
  const page = await data.page(file('queries/total.sql'), 'v1')

  assert.equal(page.format, 'sql')
  assert.equal(page.text, "select sum(visits) as total from '../rows.csv'")
  assert.deepEqual(page.grid?.rows, [[1291]])
  assert.equal((await data.embed(file('queries/twice.sql'), 'v1', '0.twice')).value, 2582)
})

test("a document's dependencies are every data file its embeds, charts and queries read", async () => {
  assert.deepEqual(await data.dependencies(file('report.md')), [
    'docs.yaml',
    'queries/total.sql',
    'queries/twice.sql',
    'rows.csv',
    'rows.jsonl',
    'tree.json',
  ])
})

test('a query refused part-way through binding its files neither crashes nor leaves work running', async () => {
  const unhandled: unknown[] = []
  const listener = (reason: unknown) => unhandled.push(reason)
  process.on('unhandledRejection', listener)

  await assert.rejects(
    data.query("select * from 'shop.sqlite' a join 'absent.csv' b on true", root),
    /absent\.csv/,
  )
  await assert.rejects(
    data.query("select * from 'shop.sqlite', query('select 1')", root),
    /may not call query/,
  )
  await new Promise(resolve => setTimeout(resolve, 100))
  process.off('unhandledRejection', listener)

  assert.deepEqual(unhandled, [])
})

test('eight slow queries at once all stop at the time limit, and the engine answers afterwards', async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-burst-')))
  const burst = new Data(
    folder,
    fs.mkdtempSync(path.join(os.tmpdir(), 'folio-burst-scratch-')),
    1000,
  )
  const slowSql = 'select sum(hash(a.range + b.range)) from range(1000000) a, range(1000000) b'
  const started = Date.now()
  const settled = Promise.allSettled(Array.from({ length: 8 }, () => burst.query(slowSql, folder)))
  const outcome = await Promise.race([
    settled,
    new Promise<'wedged'>(resolve => setTimeout(() => resolve('wedged'), 15_000)),
  ])

  assert.notEqual(outcome, 'wedged', 'the engine wedged')
  assert.ok(Date.now() - started < 5000, `the burst took ${Date.now() - started} ms`)

  for (const result of outcome as PromiseSettledResult<unknown>[]) {
    assert.equal(result.status, 'rejected')
    assert.match((result as PromiseRejectedResult).reason.message, /ran longer than 1 s/)
  }

  assert.deepEqual((await burst.query('select 42', folder)).grid.rows, [[42]])
  await burst.close()
})

test('a query of very long values stays within a gigabyte or two, cut short in the engine', async () => {
  const before = process.memoryUsage().rss
  let peak = before
  const sampler = setInterval(() => {
    peak = Math.max(peak, process.memoryUsage().rss)
  }, 10)
  const { grid } = await data
    .query("select repeat('a', 3000000) as long from range(3000)", root)
    .finally(() => clearInterval(sampler))

  assert.ok(peak - before < 2e9, `memory grew by ${Math.round((peak - before) / 1e6)} MB`)
  assert.equal(grid.partial, true)
  assert.equal(grid.rows[0][0], `${'a'.repeat(20_000)}\u2026`)
})

test('a SQLite read stops at the limit and the server works meanwhile: a view that never finishes, and a large table copied for a query', async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-endless-')))
  const db = new DatabaseSync(path.join(folder, 'endless.sqlite'))
  db.exec(
    'create table a (n integer); insert into a values (1); create table t (n integer); create view endless as with recursive r(i) as (select 1 union all select i + 1 from r) select count(*) as c from r;',
  )
  db.close()
  const limited = new Data(
    folder,
    fs.mkdtempSync(path.join(os.tmpdir(), 'folio-endless-scratch-')),
    1000,
  )
  let ticks = 0
  const ticker = setInterval(() => ticks++, 50)
  const started = Date.now()
  const [listing, embedded, queried] = await Promise.all([
    limited.page(path.join(folder, 'endless.sqlite'), 'v1'),
    limited.embed(path.join(folder, 'endless.sqlite'), 'v1', 'endless'),
    limited.embedQuery("select * from 'endless.sqlite#endless'", folder, 'v1', ''),
  ]).finally(() => clearInterval(ticker))

  assert.ok(Date.now() - started < 5000, `the reads took ${Date.now() - started} ms`)
  assert.ok(ticks >= 10, `other work ran ${ticks} times`)
  assert.deepEqual(
    listing.tables?.map(({ name, error }) => [name, error]),
    [
      ['a', undefined],
      ['endless', 'The read ran longer than 1 s and was stopped.'],
      ['t', 'Not read: The read ran longer than 1 s and was stopped.'],
    ],
  )
  assert.match(embedded.error ?? '', /ran longer than 1 s/)
  assert.match(queried.error ?? '', /ran longer than 1 s/)
  assert.deepEqual(
    (await limited.page(path.join(folder, 'endless.sqlite'), 'v1', 'a')).grid?.rows,
    [[1]],
  )
  await limited.close()
  fs.rmSync(folder, { recursive: true, force: true })

  {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-big-')))
    const big = new DatabaseSync(path.join(folder, 'big.sqlite'))
    big.exec(
      "create table big (x integer, label text); with recursive c(x) as (select 1 union all select x + 1 from c where x < 1500000) insert into big select x, 'row ' || x from c;",
    )
    big.close()
    const limited = new Data(
      folder,
      fs.mkdtempSync(path.join(os.tmpdir(), 'folio-big-scratch-')),
      300,
    )
    let ticks = 0
    const ticker = setInterval(() => ticks++, 20)

    try {
      await assert.rejects(
        limited.query("select count(*) from 'big.sqlite#big'", folder),
        /ran longer than 0\.3 s/,
      )
    } finally {
      clearInterval(ticker)
      await limited.close()
    }

    assert.ok(ticks >= 5, `other work ran ${ticks} times during the copy`)
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

test('a large YAML file is read without holding up other work, and one past 2 MB shows its start', async () => {
  const entry = (i: number) =>
    `- id: ${i}\n  name: item ${i}\n  tags: [a, b, c]\n  nested: {x: 1, y: two}\n`

  const lines = (bytes: number) => {
    let text = ''

    for (let i = 0; text.length < bytes; i++) {
      text += entry(i)
    }

    return text
  }

  fs.writeFileSync(file('large.yaml'), lines(1.8 * 1024 * 1024))
  fs.writeFileSync(file('larger.yaml'), lines(2.2 * 1024 * 1024))
  let ticks = 0
  const ticker = setInterval(() => ticks++, 20)

  try {
    const read = await data.page(file('large.yaml'), 'v1')
    assert.ok(Array.isArray(read.value))
    assert.ok(ticks >= 10, `other work ran ${ticks} times while it parsed`)
  } finally {
    clearInterval(ticker)
  }

  const larger = await data.page(file('larger.yaml'), 'v1')
  assert.equal(larger.value, undefined)
  assert.ok(larger.text?.startsWith('- id: 0\n'))
})

test('a YAML file read empty just before its write ends is parsed again once written, in an embed and a query', async () => {
  const writtenAfterRead = (name: string, text: string) => {
    const readFile = fs.readFileSync
    fs.writeFileSync(file(name), '')
    fs.readFileSync = ((at: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      const read = (readFile as (...args: unknown[]) => unknown)(at, ...rest)

      if (typeof at === 'number' && fs.readlinkSync(`/proc/self/fd/${at}`) === file(name)) {
        fs.readFileSync = readFile
        fs.writeFileSync(file(name), text)
      }

      return read
    }) as typeof fs.readFileSync
  }

  writtenAfterRead('lanes.yaml', '- {lane: doing, n: 2}\n')
  assert.equal((await data.embed(file('lanes.yaml'), 'v1', '0.n')).error, 'Nothing at 0.')
  assert.equal((await data.embed(file('lanes.yaml'), 'v1', '0.n')).value, 2)

  writtenAfterRead('rota.yaml', '- {name: ada, n: 3}\n')
  await assert.rejects(data.query("select n from 'rota.yaml'", root))
  assert.deepEqual((await data.query("select n from 'rota.yaml'", root)).grid.rows, [[3]])
  fs.rmSync(file('lanes.yaml'))
  fs.rmSync(file('rota.yaml'))
})

test('a query over documents waits while the folder is read, its version held still, then answers once', async () => {
  const reading = new Data(root, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-data-reading-')))
  let ready = false
  let revision = 0
  reading.useDocuments({
    get ready() {
      return ready
    },
    versionOf: () => String(revision),
    standing: () => ({ all: 0, revisions: {} }),
    changes: () => undefined,
    table: (schema, name) =>
      schema === 'kind' && name === 'station'
        ? { columns: [{ name: 'path', type: 'VARCHAR' }], rows: [{ path: 'stations/north.md' }] }
        : undefined,
  })
  fs.writeFileSync(
    file('stations.md'),
    '# Stations\n\n```sql query open\nselect path from kind.station\n```\n',
  )

  try {
    const first = await reading.reads(file('stations.md'), '#open')
    revision++
    assert.equal((await reading.reads(file('stations.md'), '#open')).version, first.version)
    assert.ok(first.tables, 'it is asked again when the documents change')
    const waiting = await reading.embedReference(file('stations.md'), '#open')
    assert.equal(waiting.waiting, 'Folio is still reading the folder.')
    assert.equal(waiting.grid, undefined)

    ready = true
    const read = await reading.embedReference(file('stations.md'), '#open')
    assert.notEqual(read.version, waiting.version)
    assert.deepEqual(read.grid?.rows, [['stations/north.md']])
  } finally {
    fs.rmSync(file('stations.md'))
    await reading.close()
  }
})

test('ten embeds of one large YAML file all read, through one parse', async () => {
  let text = ''

  for (let i = 0; text.length < 1.9 * 1024 * 1024; i++) {
    text += `- id: ${i}\n  name: item ${i}\n  tags: [a, b, c]\n  nested: {x: 1, y: two}\n`
  }

  fs.writeFileSync(file('shared.yaml'), text)
  const embeds = await Promise.all(
    Array.from({ length: 10 }, () => data.embed(file('shared.yaml'), 'v1', '')),
  )
  fs.rmSync(file('shared.yaml'))

  assert.deepEqual(
    embeds.map(({ error }) => error),
    Array(10).fill(undefined),
  )
  assert.ok(embeds.every(({ value }) => Array.isArray(value) && value.length > 20_000))
})

test('YAML whose aliases expand past 20 MB is refused, in the page, an embed and a query', async () => {
  const items = Array.from({ length: 1000 }, () => 'x'.repeat(1000)).join(', ')
  const refs = Array.from({ length: 30 }, () => '*a').join(', ')
  fs.writeFileSync(file('expanding.yaml'), `a: &a [${items}]\nb: [${refs}]\n`)
  let ticks = 0
  const ticker = setInterval(() => ticks++, 20)
  const [page, embedded, queried] = await Promise.all([
    data.page(file('expanding.yaml'), 'v1'),
    data.embed(file('expanding.yaml'), 'v1', 'a'),
    data.embedQuery("select count(*) from 'expanding.yaml'", root, 'v1', ''),
  ]).finally(() => clearInterval(ticker))
  fs.rmSync(file('expanding.yaml'))

  for (const error of [page.error, embedded.error, queried.error]) {
    assert.equal(error, 'The file expands to more than 20 MB.')
  }

  assert.ok(ticks >= 1, `other work ran ${ticks} times`)
})

test("whole numbers too large for a double stay exact - in databases, in a sort, in a query, from JSON, YAML and CSV; databases show every schema's tables, and a broken table without blanking the rest", async () => {
  const lite = new DatabaseSync(file('mixed.sqlite'))
  lite.exec(
    "create table big (x integer); insert into big values (9007199254740993); create table fine (a text); insert into fine values ('ok'); create table gone (a); create view broken as select * from gone; drop table gone;",
  )
  lite.close()
  const duck = await DuckDBInstance.create(file('mixed.duckdb'))
  const connection = await duck.connect()
  await connection.run(
    "create schema other; create table other.t as select 1 as n; create table main.gone as select 1 as n; create view main.broken as select * from main.gone; drop table main.gone; create table main.fine as select 'ok' as a;",
  )
  connection.closeSync()
  duck.closeSync()

  const sqlitePage = await data.page(file('mixed.sqlite'), 'v1')
  const byName = new Map(sqlitePage.tables?.map(table => [table.name, table]))

  assert.equal(sqlitePage.error, undefined)
  assert.deepEqual(byName.get('big')?.first.rows, [['9007199254740993']])
  assert.deepEqual(byName.get('fine')?.first.rows, [['ok']])
  assert.match(byName.get('broken')?.error ?? '', /gone/)

  const duckPage = await data.page(file('mixed.duckdb'), 'v1')
  const duckNames = new Map(duckPage.tables?.map(table => [table.name, table]))

  assert.equal(duckPage.error, undefined)
  assert.deepEqual(duckNames.get('other.t')?.first.rows, [[1]])
  assert.deepEqual(duckNames.get('fine')?.first.rows, [['ok']])
  assert.match(duckNames.get('broken')?.error ?? '', /gone/i)
  assert.deepEqual((await data.page(file('mixed.duckdb'), 'v1', 'other.t')).grid?.rows, [[1]])
  assert.deepEqual((await data.query("select n from 'mixed.duckdb#other.t'", root)).grid.rows, [
    [1],
  ])

  {
    const folder = file('bigints')
    fs.mkdirSync(folder, { recursive: true })
    const sqlite = new DatabaseSync(path.join(folder, 'big.sqlite'))
    sqlite.exec(
      `begin; create table big (n integer); ${Array.from({ length: 6000 }, (_, i) => `insert into big values (${9007199254740993n + BigInt((i * 7) % 6000)});`).join(' ')} commit;`,
    )
    sqlite.close()

    for (const descending of [false, true]) {
      const page = await data.page(path.join(folder, 'big.sqlite'), 'v1', 'big', {
        order: [{ column: 0, descending }],
        rows: 5000,
      })

      assert.equal(page.error, undefined)
      assert.deepEqual(
        page.grid?.rows.slice(0, 2).map(row => String(row[0])),
        descending
          ? ['9007199254746992', '9007199254746991']
          : ['9007199254740993', '9007199254740994'],
      )
    }
  }

  {
    const db = new DatabaseSync(file('large.sqlite'))
    db.exec('create table t (n integer); insert into t values (1), (9007199254740993);')
    db.close()
    const { grid } = await data.query(
      "select typeof(n) as kind, n + 1 as next, n = 9007199254740993 as same from 'large.sqlite#t' where n > 1",
      root,
    )
    fs.rmSync(file('large.sqlite'))

    assert.deepEqual(grid.rows, [['BIGINT', '9007199254740994', true]])
    assert.deepEqual((await data.query('select 9007199254740993 as written', root)).grid.rows, [
      ['9007199254740993'],
    ])
  }

  fs.writeFileSync(
    file('ids.json'),
    '{"orders": [{"id": 1234567890123456789, "share": 0.25, "n": 42}]}',
  )
  fs.writeFileSync(
    file('ids.yaml'),
    'orders:\n  - id: 1234567890123456789\n    share: 0.25\n    n: 42\n',
  )
  fs.writeFileSync(file('ids.csv'), 'id,share,n\n1234567890123456789,0.25,42\n')

  for (const name of ['ids.json', 'ids.yaml']) {
    assert.equal((await data.embed(file(name), 'v1', 'orders.0.id')).value, '1234567890123456789')
    assert.equal((await data.embed(file(name), 'v1', 'orders.0.share')).value, 0.25)
    assert.equal((await data.embed(file(name), 'v1', 'orders.0.n')).value, 42)
  }

  assert.equal((await data.embed(file('ids.csv'), 'v1', '0.id')).value, '1234567890123456789')
  assert.deepEqual(
    (await data.query("select o.id from (select unnest(orders) as o from 'ids.yaml')", root)).grid
      .rows,
    [['1234567890123456789']],
  )
})

test('an engine that failed to start, or whose settings failed after it was created, is started afresh on the next request', async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-retry-')))
  const scratch = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-retry-scratch-')), 'state')
  fs.writeFileSync(scratch, "a file where the engine's folder should go")
  const retried = new Data(folder, scratch)

  await assert.rejects(retried.query('select 1', folder))
  fs.rmSync(scratch)
  assert.deepEqual((await retried.query('select 1 as n', folder)).grid.rows, [[1]])
  await retried.close()

  {
    const { DuckDBInstance } = await import('@duckdb/node-api')
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-closed-')))
    const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-closed-scratch-'))
    const created: { closed: boolean }[] = []
    const real = DuckDBInstance.create.bind(DuckDBInstance)
    const create = vi.spyOn(DuckDBInstance, 'create').mockImplementation((async (
      ...args: Parameters<typeof real>
    ) => {
      const instance = await real(...args)
      const record = { closed: false }
      const close = instance.closeSync.bind(instance)

      created.push(record)

      instance.closeSync = () => {
        record.closed = true
        close()
      }

      if (created.length === 1) {
        instance.connect = async () => {
          throw new Error('settings refused')
        }
      }

      return instance
    }) as never)
    const fresh = new Data(folder, store)

    try {
      await assert.rejects(fresh.query('select 1', folder), /settings refused/)
      assert.deepEqual((await fresh.query('select 1 as n', folder)).grid.rows, [[1]])
      assert.deepEqual(
        created.map(({ closed }) => closed),
        [true, false],
      )
    } finally {
      create.mockRestore()
      await fresh.close()
    }
  }
})

test('a date shows as the date it is, and a time of day, an offset, a fraction and an interval as the engine writes them, on a page, in an embed and in a query', async () => {
  fs.writeFileSync(
    file('days.csv'),
    'day,read_at\n2026-10-01,2026-10-01 00:00:00\n2026-10-02,2026-10-02 14:30:00\n',
  )
  const nested = await data.query(
    "select [date '2026-10-03'] as days, {day: date '2026-10-04'} as entry",
    root,
  )

  assert.deepEqual((await data.page(file('days.csv'), 'v1')).grid?.rows, [
    ['2026-10-01', '2026-10-01T00:00:00.000Z'],
    ['2026-10-02', '2026-10-02T14:30:00.000Z'],
  ])
  assert.equal((await data.embed(file('days.csv'), 'v1', '0.day')).value, '2026-10-01')
  assert.deepEqual(
    (
      await data.query(
        "select date '2026-10-01' as day, timestamp '2026-10-01 00:00' as at, current_date as today",
        root,
      )
    ).grid.rows.map(([day, at, today]) => [day, at, /^\d{4}-\d{2}-\d{2}$/.test(String(today))]),
    [['2026-10-01', '2026-10-01T00:00:00.000Z', true]],
  )
  assert.deepEqual(nested.grid.rows, [['["2026-10-03"]', '{"day":"2026-10-04"}']])

  {
    fs.writeFileSync(file('times.csv'), 'event,at\nopen,09:30:00\nclose,17:45:00\n')
    const { grid } = await data.query(
      "select time '09:30' as t, '09:30:00+02'::timetz as tz, '09:30:00.123456'::time as micro, '09:30:00.5'::time_ns as nano, interval 90 minute as i, interval '1 month 2 days' as span, 42 as n",
      root,
    )

    assert.deepEqual(grid.rows, [
      [
        '09:30:00',
        '09:30:00+02',
        '09:30:00.123456',
        '09:30:00.5',
        '01:30:00',
        '1 month 2 days',
        42,
      ],
    ])
    assert.deepEqual((await data.page(file('times.csv'), 'v1')).grid?.rows, [
      ['open', '09:30:00'],
      ['close', '17:45:00'],
    ])
    assert.equal((await data.embed(file('times.csv'), 'v1', '0.at')).value, '09:30:00')
  }
})

test("query copies keep one version per source; a stopped process's are cleared, a running one's kept", async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-copies-'))
  const stopped = spawnSync(process.execPath, ['-e', '']).pid
  const startOf = (pid: number) =>
    fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].split(' ')[19]
  const leftover = path.join(store, 'engine', `${stopped}-1`, 'read', 'old.json')
  const started = `${process.ppid}-${startOf(process.ppid)}`
  const current = path.join(store, 'engine', started, 'read', 'current.json')
  // The parent's id, recorded with a start time it never had: a process that stopped, its id taken again.
  const reused = path.join(store, 'engine', `${process.ppid}-1`, 'read', 'stale.json')

  for (const copy of [leftover, current, reused]) {
    fs.mkdirSync(path.dirname(copy), { recursive: true })
    fs.writeFileSync(copy, '[]')
  }

  const own = new Data(root, store)

  fs.writeFileSync(file('copied.yaml'), '- n: 1\n')
  await own.query("select * from 'copied.yaml'", root)
  fs.writeFileSync(file('copied.yaml'), '- n: 1\n- n: 2\n')
  const { grid } = await own.query("select count(*) from 'copied.yaml'", root)
  await own.close()
  fs.rmSync(file('copied.yaml'))

  assert.deepEqual(grid.rows, [[2]])
  const mine = fs
    .readdirSync(path.join(store, 'engine'))
    .find(entry => entry.startsWith(`${process.pid}-`))
  assert.equal(fs.readdirSync(path.join(store, 'engine', String(mine), 'read')).length, 1)
  assert.equal(fs.existsSync(path.dirname(path.dirname(leftover))), false)
  assert.equal(fs.existsSync(current), true)
  assert.equal(fs.existsSync(path.dirname(path.dirname(reused))), false, 'a reused id clears')
  fs.rmSync(store, { recursive: true, force: true })
})

test('a running query keeps its copy when a newer version of the file arrives', async () => {
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-held-'))
  const big = new DatabaseSync(file('held.sqlite'))
  big.exec(
    'create table t (n integer); insert into t with recursive r(i) as (select 1 union all select i + 1 from r where i < 300000) select i from r;',
  )
  big.close()
  fs.writeFileSync(file('held.yaml'), '- n: 1\n')
  const own = new Data(root, store)
  const copies = () =>
    fs
      .readdirSync(store, { recursive: true, encoding: 'utf8' })
      .filter(name => name.endsWith('.json'))
  const running = own.query(
    "select (select count(*) from 'held.yaml') as y, (select count(*) from 'held.sqlite#t') as t",
    root,
  )

  while (copies().length === 0) {
    await new Promise(resolve => setTimeout(resolve, 5))
  }

  fs.writeFileSync(file('held.yaml'), '- n: 1\n- n: 2\n')
  const newer = await own.query("select count(*) as y from 'held.yaml'", root)
  const older = await running.then(
    ({ grid }) => grid.rows,
    (error: Error) => error.message,
  )
  await own.close()
  fs.rmSync(file('held.yaml'))
  fs.rmSync(file('held.sqlite'))
  fs.rmSync(store, { recursive: true, force: true })

  assert.deepEqual(newer.grid.rows, [[2]])
  assert.deepEqual(older, [[1, 300000]])
})

test("an embed of a document's own query moves with the query's text, not only with what it reads", async () => {
  const own = file('own-query.md')
  fs.writeFileSync(own, "```sql query q\nselect count(*) as n from 'rows.csv'\n```\n")
  const before = await data.reads(own, '#q#0.n')
  fs.writeFileSync(own, "```sql query q\nselect max(visits) as n from 'rows.csv'\n```\n")
  const after = await data.reads(own, '#q#0.n')

  assert.deepEqual(after.files, before.files)
  assert.notEqual(after.version, before.version)
})

test('a query asked for again while it runs or after, at the same version of what it reads, runs once', async () => {
  const sql = "select count(*) as n from 'shared.csv'"
  const runs: string[] = []
  const counted = new (class extends Data {
    override query(query: string, folder: string, options?: { limit?: number }) {
      runs.push(query)
      return super.query(query, folder, options)
    }
  })(root, scratch)
  fs.writeFileSync(file('shared.csv'), 'n\n1\n2\n')

  try {
    const [first, second] = await Promise.all([
      counted.embedQuery(sql, root, 'v1', '0.n'),
      counted.embedQuery(sql, root, 'v1', ''),
    ])
    assert.equal(first.value, 2)
    assert.deepEqual(second.grid?.rows, [[2]])
    assert.equal(runs.length, 1, 'one run for both')
    assert.equal((await counted.embedQuery(sql, root, 'v1', '0.n')).value, 2)
    assert.equal(
      runs.length,
      1,
      'asked again once it ran, at the same version, it does not run again',
    )

    const stale = counted.embedQuery(sql, root, 'v2', '0.n')
    fs.writeFileSync(file('shared.csv'), 'n\n1\n')
    const fresh = await counted.embedQuery(sql, root, 'v3', '0.n')
    await stale
    assert.equal(fresh.value, 1, "a newer version never takes an older run's result")
    assert.equal(runs.length, 3)
  } finally {
    await counted.close()
  }
})

test('a JSON Lines file with a bad line and a last line still being written shows what parses', async () => {
  fs.writeFileSync(file('mixed.jsonl'), '{"n":1}\n{bad\n{"n":3}\n{"n":')
  const page = await data.page(file('mixed.jsonl'), 'v1')

  assert.ok(page.error, 'the bad line is named')
  assert.deepEqual(
    page.grid?.rows.filter(([n]) => n !== null),
    [[1], [3]],
  )
  assert.match(page.note ?? '', /last line is not complete/)
})

test("a pattern reads three thousand small files of each format, within the engine's memory and time", async () => {
  const shapes: Record<string, (at: number) => string> = {
    csv: at => `n,label\n${at},x${at}\n`,
    tsv: at => `n\tlabel\n${at}\tx${at}\n`,
    jsonl: at => `{"n":${at},"label":"x${at}"}\n`,
    json: at => `[{"n":${at},"label":"x${at}"}]`,
    yaml: at => `- n: ${at}\n  label: x${at}\n`,
  }

  for (const [format, shape] of Object.entries(shapes)) {
    fs.mkdirSync(file(`many/${format}`), { recursive: true })

    for (let at = 0; at < 3000; at++) {
      fs.writeFileSync(file(`many/${format}/f${String(at).padStart(4, '0')}.${format}`), shape(at))
    }
  }

  try {
    for (const format of Object.keys(shapes)) {
      const { rows } = (
        await data.query(
          `select count(*), count(distinct filename), min(filename), sum(n) from 'many/${format}/*'`,
          root,
        )
      ).grid
      assert.deepEqual(rows, [[3000, 3000, `many/${format}/f0000.${format}`, 4498500]], format)
    }

    assert.deepEqual(
      (await data.query("select count(*) from read_csv('many/csv/*')", root)).grid.rows,
      [[3000]],
    )
    assert.deepEqual(
      (await data.query("select count(*) from read_json('many/json/*')", root)).grid.rows,
      [[3000]],
    )
  } finally {
    fs.rmSync(file('many'), { recursive: true, force: true })
  }
})

test("a pattern keeps each JSON file's own shape, reads links and linked folders as readily, and a reader's own options hold", async () => {
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true })
    fs.writeFileSync(file(name), content)
  }

  for (let at = 0; at < 5; at++) {
    write(`shapes/r${at}.json`, `[{"n":${at},"label":"x${at}"}]`)
    write(`shapes/y${at}.yaml`, `- n: ${at + 10}\n`)
  }

  write('shapes/tags.json', '["a","b"]')
  write('shapes/words.yaml', '- a\n- b\n')

  for (let at = 0; at < 300; at++) {
    write(`runs/r1/f${String(at).padStart(3, '0')}.csv`, `n\n${at}\n`)
  }

  fs.symlinkSync(file('runs/r1'), file('current'))
  fs.mkdirSync(file('dup/links'), { recursive: true })

  for (let at = 0; at < 20; at++) {
    write(`dup/f${at}.csv`, `n\n${at}\n`)
    fs.symlinkSync(file(`dup/f${at}.csv`), file(`dup/links/f${at}.csv`))
  }

  fs.mkdirSync(file('links'))

  for (let at = 0; at < 50; at++) {
    fs.symlinkSync(file(`runs/r1/f${String(at).padStart(3, '0')}.csv`), file(`links/f${at}.csv`))
  }

  for (let at = 0; at < 150; at++) {
    write(`ord/f${String(at).padStart(3, '0')}.csv`, at < 100 ? 'a,b\n1,2\n' : 'b,a\n2,1\n')
    write(`pos/f${String(at).padStart(3, '0')}.csv`, at < 100 ? 'a,b\n1,2\n' : 'c,d\n3,4\n')
  }

  const rows = async (sql: string) => (await data.query(sql, root)).grid.rows

  try {
    assert.deepEqual(await rows("select n, label from 'shapes/*' where n is not null order by n"), [
      [0, 'x0'],
      [1, 'x1'],
      [2, 'x2'],
      [3, 'x3'],
      [4, 'x4'],
      [10, null],
      [11, null],
      [12, null],
      [13, null],
      [14, null],
    ])
    assert.deepEqual(await rows("select count(json) from 'shapes/*'"), [[4]])
    assert.deepEqual(await rows("select count(*), min(filename), sum(n) from 'current/*.csv'"), [
      [300, 'current/f000.csv', 44850],
    ])
    assert.deepEqual(await rows("select count(*), min(filename), sum(n) from 'links/*.csv'"), [
      [50, 'links/f0.csv', 1225],
    ])
    assert.deepEqual(await rows("select sum(x), sum(y) from read_csv('ord/*') t(x, y)"), [
      [150, 300],
    ])
    assert.deepEqual(
      await rows("select count(*) from (select * from read_csv('ord/*') tablesample 10 rows)"),
      [[10]],
    )
    assert.deepEqual(await rows("select count(*), sum(n) from 'dup/**/*.csv'"), [[40, 380]])
    await assert.rejects(
      data.query("select count(a) from read_csv('pos/*', union_by_name = false)", root),
      /Schema mismatch/,
    )
    await assert.rejects(
      data.query("select count(a) from read_csv('pos/*', union_by_name := false)", root),
      /Schema mismatch/,
    )
    assert.deepEqual(
      await rows("select max(ordinality), count(*) from read_csv('ord/*') with ordinality"),
      [[150, 150]],
    )
    assert.deepEqual(await rows("select count(a), count(c) from read_csv('pos/*')"), [[100, 50]])
    fs.copyFileSync(file('shop.sqlite'), file('ord/shop.sqlite'))
    await assert.rejects(
      data.query("select * from read_csv('ord/*')", root),
      /read_csv reads ord\/\*, which matches ord\/shop\.sqlite, a database: narrow the pattern\./,
    )
  } finally {
    for (const name of ['shapes', 'runs', 'current', 'links', 'ord', 'pos', 'dup']) {
      fs.rmSync(file(name), { recursive: true, force: true })
    }
  }
})

test('a pattern reads past a JSON, JSON Lines or YAML file it cannot read, naming it with the reason; a key shaped differently in two files reads as JSON in every row while the keys beside it keep their types, among few files or many; a file named on its own still fails', async () => {
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true })
    fs.writeFileSync(file(name), content)
  }

  const read = async (sql: string) => {
    const { grid, leftOut } = await data.query(sql, root)
    return {
      rows: grid.rows,
      types: grid.columns.map(({ name, type }) => `${name} ${type}`),
      leftOut: Object.fromEntries(leftOut.map(({ path: at, reason }) => [at, reason])),
    }
  }

  const steps = "select name, steps from 'plans/**/*.yaml' order by name"

  write('plans/a.yaml', 'name: a\nsteps: [draft]\n')
  write('plans/b.yaml', 'name: b\nsteps: [draft, ship]\n')
  write('plans/c.yaml', 'name: c\n<<<<<<< ours\nsteps: [x]\n=======\nsteps: [y]\n>>>>>>> theirs\n')
  write('plans/d.json', '[{"name": "d"}')
  write('plans/e.jsonl', '{"name": "e"}\n{"name": \n')

  try {
    const past = await read("select filename, name from 'plans/*' order by filename")
    assert.deepEqual(past.rows, [
      ['plans/a.yaml', 'a'],
      ['plans/b.yaml', 'b'],
    ])
    assert.deepEqual(Object.keys(past.leftOut).sort(), [
      'plans/c.yaml',
      'plans/d.json',
      'plans/e.jsonl',
    ])
    assert.match(past.leftOut['plans/c.yaml'], /at line 2, column 1/)
    assert.match(past.leftOut['plans/d.json'], /^Malformed JSON at byte \d+/)
    assert.match(past.leftOut['plans/e.jsonl'], /^Malformed JSON at byte \d+ in line \d+/)

    write('plans/c.yaml', 'name: c\nsteps: [x]\n')
    assert.deepEqual(await read(steps), {
      rows: [
        ['a', '["draft"]'],
        ['b', '["draft","ship"]'],
        ['c', '["x"]'],
      ],
      types: ['name VARCHAR', 'steps VARCHAR[]'],
      leftOut: {},
    })

    write('plans/c.yaml', 'name: c\nsteps: "all at once"\n')
    const shaped = {
      rows: [
        ['a', '["draft"]'],
        ['b', '["draft","ship"]'],
        ['c', '"all at once"'],
      ],
      types: ['name VARCHAR', 'steps JSON'],
      leftOut: {},
    }
    assert.deepEqual(await read(steps), shaped)

    for (let at = 0; at < 20; at++) {
      write(`plans/more/z${at}.yaml`, `name: z${at}\nsteps: [draft]\n`)
    }

    const many = await read(steps)
    assert.deepEqual(
      { ...many, rows: many.rows.slice(0, 3) },
      shaped,
      'more files than a query keeps readers for',
    )
    assert.equal(many.rows.length, 23)

    write('loose/a.json', '[{"n": 9, "tags": [], "x": {"a": 9}, "m": {"p": 1}}]')
    write('loose/b.json', '[{"n": 100.5, "tags": ["t"], "x": {"a": 100.5}, "m": {"q": 2}}]')
    assert.deepEqual(
      await read("select n, tags, x.a as a, m.p, m.q from 'loose/*.json' order by x.a"),
      {
        rows: [
          [9, '[]', 9, 1, null],
          [100.5, '["t"]', 100.5, null, 2],
        ],
        types: ['n DOUBLE', 'tags JSON', 'a DOUBLE', 'p BIGINT', 'q BIGINT'],
        leftOut: {},
      },
    )

    for (let at = 0; at < 20; at++) {
      write(`loose/z${at}.json`, '[{"n": 9, "tags": [], "x": {"a": 9}, "m": {"p": 1}}]')
    }

    assert.deepEqual(
      await read("select max(x.a) as top, count(tags) as c, max(m.q) as q from 'loose/*.json'"),
      {
        rows: [[100.5, 22, 2]],
        types: ['top DOUBLE', 'c BIGINT', 'q BIGINT'],
        leftOut: {},
      },
      'more files than a query keeps readers for',
    )

    const lines = (count: number, line: string) =>
      `${Array.from({ length: count }, () => line).join('\n')}\n`
    write('tail/a.jsonl', lines(100, '{"x": {"a": 9}, "k": ["t"]}'))
    write('tail/b.jsonl', `${lines(30000, '{"x": {"a": 100.5}, "k": [{"w": 1}]}')}{"x": {"a":\n`)
    write('tail/c.jsonl', lines(10, '{"x": {"a": 100.5}, "k": [{"w": 1}]}'))
    const tail = await read("select max(x.a) as top, count(k) as c from 'tail/*.jsonl'")
    assert.deepEqual(
      [tail.rows, tail.types, Object.keys(tail.leftOut)],
      [[[100.5, 110]], ['top DOUBLE', 'c BIGINT'], ['tail/b.jsonl']],
      'a file malformed past the lines the engine samples is left out beside a clash that names no column',
    )
    assert.match(tail.leftOut['tail/b.jsonl'], /^Malformed JSON at byte \d+ in line \d+/)

    for (const [dir, row] of [
      ['past/yk', (y: string) => `{"y": {"a": ${y}}, "k": ["t"]}`],
      ['past/ky', (y: string) => `{"k": ["t"], "y": {"a": ${y}}}`],
    ] as const) {
      write(`${dir}/a.jsonl`, `${lines(21000, row('1'))}${row('"t"')}\n`)
      write(`${dir}/b.jsonl`, lines(5, row('"s"').replace('["t"]', '[{"w": 1}]')))
      assert.deepEqual(
        await read(`select count(k) as c from '${dir}/*.jsonl'`),
        { rows: [[21006]], types: ['c BIGINT'], leftOut: {} },
        'a probe for a key that fails for any other reason leaves the key beside it to be found, whichever comes first',
      )
    }

    write('void/a.yaml', 'a: [\n')
    write('void/b.json', '[{')
    const none = await read("select * from 'void/*'")
    assert.deepEqual(
      [none.rows, Object.keys(none.leftOut).sort()],
      [[], ['void/a.yaml', 'void/b.json']],
    )
    await assert.rejects(data.query("select * from 'void/b.json'", root), /void\/b\.json/)
    await assert.rejects(data.query("select * from 'void/a.yaml'", root))
  } finally {
    for (const name of ['plans', 'void', 'loose', 'tail', 'past']) {
      fs.rmSync(file(name), { recursive: true, force: true })
    }
  }
})

test('a query reading many JSON files at once, by several patterns, one by one or through readers of its own, answers', async () => {
  const write = (name: string, content: string) => {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true })
    fs.writeFileSync(file(name), content)
  }

  const two = (at: number) => String(at).padStart(2, '0')

  for (const set of ['a', 'b', 'c']) {
    for (let at = 0; at < 12; at++) {
      write(`trio/${set}/f${two(at)}.json`, `[{"n":${at}}]`)
    }
  }

  for (let at = 0; at < 30; at++) {
    write(`single/f${two(at)}.json`, `[{"n":${at}}]`)
  }

  for (let at = 0; at < 20; at++) {
    write(`wide/f${two(at)}.json`, `[{"n":${at}}]`)
  }

  for (let at = 0; at < 13; at++) {
    write(`named/f${two(at)}.json`, `[{"n":${at}}]`)
  }

  const rows = async (sql: string) => (await data.query(sql, root)).grid.rows
  const singles = Array.from({ length: 30 }, (_, at) => `select n from 'single/f${two(at)}.json'`)
  const readers = Array.from(
    { length: 18 },
    (_, at) => `select n from read_json('single/f${two(at)}.json')`,
  )

  try {
    assert.deepEqual(
      await rows(
        "select count(*), sum(n) from (select n from 'trio/a/*' union all select n from 'trio/b/*' union all select n from 'trio/c/*')",
      ),
      [[36, 198]],
    )
    assert.deepEqual(await rows(`select count(*), sum(n) from (${singles.join(' union all ')})`), [
      [30, 435],
    ])
    assert.deepEqual(
      await rows(
        `select count(*), sum(n) from (select n from 'trio/a/*' union all ${readers.join(' union all ')})`,
      ),
      [[30, 219]],
    )
    assert.deepEqual(
      await rows(
        "select count(*), sum(n) from (select n from 'trio/a/*' union all select n from read_json('wide/*', union_by_name := false))",
      ),
      [[32, 256]],
    )
    assert.deepEqual(
      await rows("select count(*) from read_json_objects('wide/*', union_by_name := false)"),
      [[20]],
    )
    assert.deepEqual(await rows("select count(distinct filename) from read_json('named/*')"), [
      [13],
    ])
  } finally {
    for (const name of ['trio', 'single', 'wide', 'named']) {
      fs.rmSync(file(name), { recursive: true, force: true })
    }
  }
})

test('statistics count every column of the whole file, and of the records a filter keeps', async () => {
  const folder = file('counted')
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, 'runs.jsonl'),
    Array.from({ length: 6000 }, (_, i) =>
      JSON.stringify({
        db: ['north', 'south', 'east'][i % 3],
        ms: i < 5000 ? 100 + (i % 50) : 100 + i,
        ok: i % 4 !== 0,
        note: i % 10 === 0 ? null : `note ${i}`,
        at: `2026-03-${String(1 + (i % 28)).padStart(2, '0')}T00:00:00Z`,
        tags: Array.from({ length: i % 3 }, () => 't'),
      }),
    ).join('\n'),
  )
  const stats = await data.stats(path.join(folder, 'runs.jsonl'), 'v1')
  const column = (name: string) => stats.columns.find(found => found.name === name)

  assert.equal(stats.error, undefined)
  assert.equal(stats.total, 6000)
  assert.deepEqual(column('db')?.top, [
    ['east', 2000],
    ['north', 2000],
    ['south', 2000],
  ])
  assert.equal(column('db')?.distinct, 3)
  assert.equal(column('ms')?.kind, 'number')
  assert.equal(column('ms')?.high, 6099)
  assert.ok(column('ms')?.unit !== undefined, 'a long tail is binned on a log scale')
  assert.equal(
    column('ms')?.bins?.reduce((sum, n) => sum + n, 0),
    6000,
  )
  assert.equal(column('ok')?.kind, 'boolean')
  assert.equal(column('note')?.filled, 5400)
  assert.equal(column('at')?.kind, 'date')
  assert.deepEqual(column('tags')?.lengths, [0, 2])

  const north = await data.stats(path.join(folder, 'runs.jsonl'), 'v1', undefined, {
    field: 'db',
    eq: 'north',
  })
  assert.equal(north.total, 2000)
  assert.equal(north.where, "db = 'north'")
  assert.deepEqual(north.columns.find(found => found.name === 'db')?.top, [['north', 2000]])

  const tail = await data.stats(path.join(folder, 'runs.jsonl'), 'v1', undefined, {
    field: 'ms',
    from: 5100,
    to: 6099,
    last: true,
  })
  assert.equal(tail.total, 1000)
  assert.equal(tail.where, 'ms >= 5100 and ms <= 6099')

  const early = await data.stats(path.join(folder, 'runs.jsonl'), 'v1', undefined, {
    field: 'at',
    from: Date.UTC(2026, 2, 1),
    to: Date.UTC(2026, 2, 3),
  })
  assert.equal(early.error, undefined)
  assert.equal(early.total, 430)
  assert.match(early.where ?? '', /^"at" >= timestamp/)

  const rows = await data.page(path.join(folder, 'runs.jsonl'), 'v1', undefined, {
    filter: { field: 'db', eq: 'east' },
    order: [{ column: 1, descending: true }],
    rows: 3,
  })
  assert.deepEqual(
    rows.grid?.rows.map(row => [row[0], row[1]]),
    [
      ['east', 6099],
      ['east', 6096],
      ['east', 6093],
    ],
  )
})

test('a column mostly of zeros with a long tail bins on a log scale from zero to its largest value', async () => {
  fs.mkdirSync(file('counted'), { recursive: true })
  fs.writeFileSync(
    file('counted/zeros.jsonl'),
    Array.from({ length: 1000 }, (_, i) =>
      JSON.stringify({ wait: i < 700 ? 0 : Math.round(1.03 ** (i - 700)) }),
    ).join('\n'),
  )
  const wait = (await data.stats(file('counted/zeros.jsonl'), 'v1')).columns[0]

  assert.equal(wait.low, 0)
  assert.equal(wait.high, Math.round(1.03 ** 299))
  assert.ok(wait.unit !== undefined, 'binned on a linear scale')
  assert.equal(
    wait.bins?.reduce((sum, n) => sum + n, 0),
    1000,
  )
})

test('a count or a comparison the time limit stopped runs again when next asked', async () => {
  const own = new Data(root, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-recount-')))
  fs.mkdirSync(file('counted'), { recursive: true })
  const duck = await DuckDBInstance.create(file('counted/recount.duckdb'))
  const connection = await duck.connect()
  await connection.run('create table t as select range as n from range(10)')
  connection.closeSync()
  duck.closeSync()
  vi.spyOn(own, 'query').mockImplementationOnce(async () => {
    throw new Error('The query ran longer than 10 s and was stopped.')
  })

  try {
    const stopped = await own.stats(file('counted/recount.duckdb'), 'v1', 't')
    const again = await own.stats(file('counted/recount.duckdb'), 'v1', 't')

    assert.match(stopped.error ?? '', /ran longer than/)
    assert.equal(again.error, undefined)
    assert.equal(again.total, 10)
  } finally {
    await own.close()
  }

  {
    const own = new Data(root, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-recompare-')))
    fs.mkdirSync(file('three'), { recursive: true })
    const duck = await DuckDBInstance.create(file('three/compare.duckdb'))
    const connection = await duck.connect()
    await connection.run(
      "create table t as select ['a', 'b'][range % 2 + 1] as kind, range % 7 as n from range(100)",
    )
    connection.closeSync()
    duck.closeSync()
    const target = file('three/compare.duckdb')
    await own.stats(target, 'v1', 't')
    vi.spyOn(own, 'query').mockImplementationOnce(async () => {
      throw new Error('The query ran longer than 10 s and was stopped.')
    })

    try {
      const stopped = await own.compare(target, 'v1', 't', { by: 'kind' })
      const again = await own.compare(target, 'v1', 't', { by: 'kind' })

      assert.match(stopped.error ?? '', /ran longer than/)
      assert.equal(again.error, undefined)
      assert.deepEqual(
        again.sets.map(({ count }) => count),
        [50, 50],
      )
    } finally {
      await own.close()
    }
  }
})

test("a zoned time's bars hold exactly the records each bar's filter keeps, on a host east of UTC", async () => {
  const folder = file('zoned')
  fs.mkdirSync(folder, { recursive: true })
  const duck = await DuckDBInstance.create()
  const connection = await duck.connect()
  await connection.run(
    `copy (select timestamptz '2024-01-01 10:00:00+00' + to_hours(h) as at from (select unnest([0, 1, 1, 2, 2, 2]) as h)) to '${path.join(folder, 'times.parquet')}' (format parquet)`,
  )
  connection.closeSync()
  duck.closeSync()
  const script = path.join(folder, 'check.ts')
  fs.writeFileSync(
    script,
    `import { Data } from ${JSON.stringify(path.join(import.meta.dirname, '../src/server/data.ts'))}
const data = new Data(${JSON.stringify(root)}, ${JSON.stringify(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-zoned-')))})
const file = ${JSON.stringify(path.join(folder, 'times.parquet'))}
const at = (await data.stats(file, "v1")).columns[0]
const width = (at.high - at.low) / at.bins.length
const kept = []
for (const [bin, count] of at.bins.entries()) {
  if (count > 0) {
    const last = bin === at.bins.length - 1
    const filter = { field: "at", from: at.low + bin * width, to: last ? at.high : at.low + (bin + 1) * width, ...(last && { last }) }
    kept.push([count, (await data.stats(file, "v1", undefined, filter)).total])
  }
}
console.log(JSON.stringify({ low: at.low, kept }))
await data.close()
`,
  )
  const ran = spawnSync(process.execPath, [script], {
    env: { ...process.env, TZ: 'Europe/Bratislava' },
    encoding: 'utf8',
  })
  const { low, kept } = JSON.parse(ran.stdout.trim().split('\n').at(-1) ?? '{}')

  assert.equal(low, Date.UTC(2024, 0, 1, 10), ran.stderr)
  assert.deepEqual(kept, [
    [1, 1],
    [2, 2],
    [3, 3],
  ])
})

test("a comparison sets a filter's records against the rest, or every field by one, in one held read", async () => {
  const folder = file('compared')
  const records = Array.from({ length: 6000 }, (_, i) => {
    const outcome = i % 10 < 3 ? 'late' : 'on time'
    return {
      outcome,
      logged: i % 50 === 0 ? (outcome === 'late' ? 'on time' : 'late') : outcome,
      flagged: outcome === 'late' ? i % 5 < 2 : i % 20 === 0,
      delay: outcome === 'late' ? 20 + (i % 61) : 0,
      size: (outcome === 'late' ? i % 20 < 9 : i % 25 < 16) ? 'small' : 'large',
      berth: `B${i % 6}`,
      wait: (i % 6) * 10 + (i % 97),
      note: `note ${i}`,
    }
  })
  const share = (kept: typeof records, test: (record: (typeof records)[0]) => boolean) =>
    kept.filter(test).length / kept.length
  const late = records.filter(({ outcome }) => outcome === 'late')
  const punctual = records.filter(({ outcome }) => outcome === 'on time')
  fs.mkdirSync(folder, { recursive: true })
  fs.writeFileSync(
    path.join(folder, 'runs.jsonl'),
    records.map(record => `${JSON.stringify(record)}\n`).join(''),
  )
  const runs = path.join(folder, 'runs.jsonl')
  const apart = await data.compare(runs, 'v1', undefined, {
    filter: { field: 'outcome', eq: 'late' },
  })
  const field = (name: string) => apart.fields.find(found => found.name === name)

  assert.equal(apart.error, undefined)
  assert.deepEqual(apart.sets, [
    { label: 'here', count: 1800 },
    { label: 'elsewhere', count: 4200 },
  ])
  assert.equal(field('outcome'), undefined)
  assert.ok((field('logged')?.distance ?? 0) >= 0.9)
  assert.equal(field('flagged')?.values?.[0].label, 'true')
  assert.deepEqual(field('flagged')?.values?.[0].shares, [
    share(late, ({ flagged }) => flagged),
    share(punctual, ({ flagged }) => flagged),
  ])
  assert.deepEqual(field('delay')?.medians, [50, 0])
  assert.equal(field('note'), undefined)
  assert.ok(apart.fields.every((found, at) => at === 0 || apart.fields[at - 1].gap >= found.gap))
  assert.equal(
    await data.compare(runs, 'v1', undefined, { filter: { field: 'outcome', eq: 'late' } }),
    apart,
  )

  const byBerth = await data.compare(runs, 'v1', undefined, { by: 'berth' })
  assert.equal(byBerth.error, undefined)
  assert.deepEqual(
    byBerth.sets.map(({ label, count }) => [label, count]),
    ['B0', 'B1', 'B2', 'B3', 'B4', 'B5'].map(label => [label, 1000]),
  )
  const ran = await data.query(byBerth.query ?? '', folder)
  const columnOf = (name: string) => ran.grid.columns.findIndex(column => column.name === name)
  const apartFields = byBerth.fields.filter(({ standing }) => standing === 'apart')
  assert.ok(apartFields.some(({ medians }) => medians) && apartFields.some(({ values }) => values))
  assert.deepEqual(
    ran.grid.rows.map(row => [row[0], row[1]]),
    byBerth.sets.map(({ label, count }) => [label, count]),
  )

  for (const { name, values, medians } of apartFields) {
    assert.deepEqual(
      ran.grid.rows.map(
        row => row[columnOf(values ? `${name} = ${values[0].label} %` : `median ${name}`)],
      ),
      values ? values[0].shares.map(n => Math.round(1000 * n) / 10) : medians,
      name,
    )
  }

  const within = await data.compare(runs, 'v1', undefined, {
    by: 'berth',
    filter: { field: 'outcome', eq: 'late' },
  })
  const counts = ['B0', 'B1', 'B2', 'B3', 'B4', 'B5'].map(
    berth => [berth, late.filter(record => record.berth === berth).length] as [string, number],
  )
  assert.deepEqual(
    within.sets.map(({ label, count }) => [label, count]),
    counts.sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0])),
  )
  assert.equal(
    within.fields.find(({ name }) => name === 'outcome'),
    undefined,
  )
  assert.deepEqual(
    (await data.query(within.query ?? '', folder)).grid.rows.map(row => [row[0], row[1]]),
    within.sets.map(({ label, count }) => [label, count]),
  )

  assert.match(
    (await data.compare(runs, 'v1', undefined, { by: 'note' })).error ?? '',
    /compare by a field of 2 to 8 values/,
  )
})

test('a comparison sets apart only what a filter or grouping fixes, names rare values, and lists every field in its query', async () => {
  const folder = file('fixing')
  fs.mkdirSync(folder, { recursive: true })
  const causes = [...['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map(c => `common ${c}`), 'rare x']
  const records = Array.from({ length: 6000 }, (_, i) => {
    const outcome = i % 10 < 3 ? 'late' : 'on time'
    const level = 1 + (i % 5)
    return {
      outcome,
      logged: i % 50 === 0 ? (outcome === 'late' ? 'on time' : 'late') : outcome,
      delay: outcome === 'late' ? 20 + (i % 61) : 0,
      cause: outcome === 'late' && i % 3 === 0 ? 'rare x' : causes[i % 8],
      level,
      tilt: level === 1 ? 'up' : level === 2 ? 'down' : ['up', 'down'][i % 2],
      active: !(level >= 3 && i % 50 < 5),
      zone: level <= 2 ? 'low' : 'high',
      ...Object.fromEntries(
        Array.from({ length: 20 }, (_, f) => [`f${f}`, (i % 5) * (f + 1) + (i % 7)]),
      ),
    }
  })
  const runs = path.join(folder, 'runs.jsonl')
  fs.writeFileSync(runs, records.map(record => `${JSON.stringify(record)}\n`).join(''))
  const late = await data.compare(runs, 'v1', undefined, {
    filter: { field: 'outcome', eq: 'late' },
  })
  const standing = (comparison: Comparison, name: string) =>
    comparison.fields.find(found => found.name === name)?.standing

  assert.equal(late.error, undefined)
  assert.equal(standing(late, 'delay'), 'apart')
  assert.equal(standing(late, 'logged'), 'fixed')
  assert.equal(late.fields.find(({ name }) => name === 'cause')?.values?.[0].label, 'rare x')

  const byLevel = await data.compare(runs, 'v1', undefined, { by: 'level' })
  const shown = byLevel.fields.filter(({ standing }) => standing === 'apart')

  assert.equal(byLevel.error, undefined)
  assert.deepEqual(byLevel.sets.map(({ label }) => label).sort(), ['1', '2', '3', '4', '5'])
  assert.equal(standing(byLevel, 'tilt'), 'apart')
  assert.equal(standing(byLevel, 'active'), 'apart')
  assert.equal(standing(byLevel, 'zone'), 'fixed')
  assert.ok(shown.length > 12, `${shown.length} fields set apart`)
  assert.equal(
    (await data.query(byLevel.query ?? '', folder)).grid.columns.length,
    2 + shown.length,
  )
})

test('comparisons by a field under a filter, asked three at once before any count, all answer', async () => {
  const folder = file('three')
  fs.mkdirSync(folder, { recursive: true })
  const lines = Array.from({ length: 3000 }, (_, i) =>
    JSON.stringify({ kind: ['a', 'b', 'c'][i % 3], group: `g${i % 4}`, n: i % 11 }),
  ).join('\n')
  const own = new Data(root, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-three-')))
  const files = ['one', 'two', 'three'].map(name => {
    fs.writeFileSync(path.join(folder, `${name}.jsonl`), lines)
    return path.join(folder, `${name}.jsonl`)
  })
  let timer: NodeJS.Timeout | undefined
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('the comparisons never answered')), 30_000)
  })

  try {
    const answered = await Promise.race([
      Promise.all(
        files.map(runs =>
          own.compare(runs, 'v1', undefined, { by: 'group', filter: { field: 'kind', eq: 'a' } }),
        ),
      ),
      stalled,
    ])

    assert.deepEqual(
      answered.map(({ error, sets }) => [error, sets.length]),
      files.map(() => [undefined, 4]),
    )
  } finally {
    clearTimeout(timer)
    await own.close()
  }
})

test('a database table counts and filters through the engine, and a filter naming no column says so', async () => {
  const table = await data.stats(file('shop.duckdb'), 'v1', 'stock', {
    field: 'id',
    from: 0,
    to: 10,
  })
  const sqlite = await data.page(file('shop.sqlite'), 'v1', 'orders', {
    filter: { field: 'item', eq: 'ink' },
  })
  const missing = await data.stats(file('rows.csv'), 'v1', undefined, { field: 'nowhere', eq: 'x' })

  assert.equal(table.total, 10)
  assert.deepEqual(sqlite.grid?.rows, [[2, 'ink']])
  assert.match(missing.error ?? '', /no column named nowhere/)
})

/** Six readers' copies of one table: `n` holds every number below 6,007 once, as 7919 and 6007 share no factor. */
async function spread(name: string): Promise<string> {
  const folder = file(name)
  fs.mkdirSync(folder, { recursive: true })
  const duck = await DuckDBInstance.create(path.join(folder, 'many.duckdb'))
  const connection = await duck.connect()
  const rows = "select (range * 7919) % 6007 as n, 'w' || range as word from range(6007)"

  for (const [name, options] of [
    ['many.csv', 'format csv, header'],
    ['many.tsv', "format csv, header, delimiter '\t'"],
    ['many.jsonl', 'format json'],
    ['many.parquet', 'format parquet'],
  ]) {
    await connection.run(`copy (${rows}) to '${path.join(folder, name)}' (${options})`)
  }

  await connection.run(`create table spread as ${rows}`)
  connection.closeSync()
  duck.closeSync()
  const sqlite = new DatabaseSync(path.join(folder, 'many.sqlite'))
  sqlite.exec(
    `begin; create table spread (n integer, word text); ${Array.from({ length: 6007 }, (_, i) => `insert into spread values (${(i * 7919) % 6007}, 'w${i}');`).join(' ')} commit;`,
  )
  sqlite.close()
  return folder
}

test('closing the engine stops a running query at once and lets a database read go unanswered, never as a read that ran too long', {
  timeout: 20_000,
}, async () => {
  const own = new Data(root, fs.mkdtempSync(path.join(os.tmpdir(), 'folio-data-close-')), 60_000)
  let answered = false
  void own
    .query('select sum(hash(a.range + b.range)) from range(1000000) a, range(1000000) b', root)
    .then(
      () => {
        answered = true
      },
      () => {
        answered = true
      },
    )
  await new Promise(resolve => setTimeout(resolve, 1000))

  const asked = Date.now()
  await own.close()

  assert.ok(Date.now() - asked < 3000, `closed in ${Date.now() - asked} ms`)
  await new Promise(resolve => setTimeout(resolve, 300))
  const before = process.cpuUsage()
  await new Promise(resolve => setTimeout(resolve, 1000))
  const spent = process.cpuUsage(before)

  assert.ok(
    spent.user + spent.system < 300_000,
    `${(spent.user + spent.system) / 1000} ms of CPU after closing`,
  )
  assert.equal(answered, false)

  {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-close-read-')))
    const duck = await DuckDBInstance.create(path.join(folder, 'slow.duckdb'))
    const connection = await duck.connect()
    await connection.run(
      'create view slow as select sum(hash(a.range + b.range)) as s from range(1000000) a, range(1000000) b',
    )
    connection.closeSync()
    duck.closeSync()
    const own = new Data(
      folder,
      fs.mkdtempSync(path.join(os.tmpdir(), 'folio-close-read-scratch-')),
      60_000,
    )
    let answer: unknown
    void own.embed(path.join(folder, 'slow.duckdb'), 'v1', 'slow').then(embedded => {
      answer = embedded
    })
    await new Promise(resolve => setTimeout(resolve, 1000))

    await own.close()
    await new Promise(resolve => setTimeout(resolve, 500))

    assert.equal(answer, undefined)
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

function searchOf(text: string, columns: [number, string][] = [], hidden: number[] = []): Search {
  const terms: [number, string][] = [...(text ? [[-1, text] as [number, string]] : []), ...columns]
  return { terms, joins: terms.slice(1).map(() => 'and'), hidden }
}

test('a JSON Lines file cut short, replaced by one of the same time and size, shows the new lines', async () => {
  const kept = file('kept-time')
  fs.writeFileSync(file('cut.jsonl'), '{"x":1}\n{"x":')
  fs.writeFileSync(kept, '')
  spawnSync('touch', ['-r', file('cut.jsonl'), kept])
  assert.equal((await data.embed(file('cut.jsonl'), 'v1', '0.x')).value, 1)

  fs.writeFileSync(`${file('cut.jsonl')}.next`, '{"x":2}\n{"x":')
  fs.renameSync(`${file('cut.jsonl')}.next`, file('cut.jsonl'))
  spawnSync('touch', ['-r', kept, file('cut.jsonl')])
  assert.equal((await data.embed(file('cut.jsonl'), 'v2', '0.x')).value, 2)
  fs.rmSync(file('cut.jsonl'))
  fs.rmSync(kept)
})

test("a component entry's query reads the fence's options through {option} in a file name, and only the files they name move its version", async () => {
  for (const [name, content] of Object.entries({
    'ones/rows.csv': 'n\n1\n',
    'twos/rows.csv': 'n\n2\n',
    'fenced.md':
      "# Fenced\n\n```sql query rows\nselect *, random() as r from '/{board}rows.csv'\n```\n\n```sql query plain\nselect random() as r\n```\n",
  })) {
    fs.mkdirSync(path.dirname(file(name)), { recursive: true })
    fs.writeFileSync(file(name), content)
  }

  const entry = (options: Record<string, unknown>) => entryKey('#rows', options)
  const read = async (options: Record<string, unknown>) =>
    (await data.embedReference(file('fenced.md'), entry(options))).grid

  const numbers = async (options: Record<string, unknown>) => {
    const grid = await read(options)
    const at = grid?.columns.findIndex(({ name }) => name === 'n') ?? -1
    return grid?.rows.map(row => row[at])
  }

  try {
    assert.deepEqual(await numbers({ board: 'ones/' }), [1])
    assert.deepEqual((await numbers({ board: ['ones/', 'twos/'] }))?.sort(), [1, 2])

    for (const options of [{}, { board: null }, { board: [] }, { other: 'ones/' }]) {
      assert.deepEqual(await numbers(options), [], JSON.stringify(options))
    }

    const refused = await data.embedReference(file('fenced.md'), entry({ board: { x: 1 } }))
    assert.match(refused.error ?? '', /\bboard\b/)

    for (const board of ['../', ['ones/', '../']]) {
      const outside = await data.embedReference(file('fenced.md'), entry({ board }))
      assert.ok(outside.error, JSON.stringify(board))
    }

    const before = (await data.reads(file('fenced.md'), entry({ board: 'ones/' }))).version
    fs.writeFileSync(file('twos/rows.csv'), 'n\n22\n')
    assert.equal((await data.reads(file('fenced.md'), entry({ board: 'ones/' }))).version, before)
    fs.writeFileSync(file('ones/rows.csv'), 'n\n11\n')
    assert.notEqual(
      (await data.reads(file('fenced.md'), entry({ board: 'ones/' }))).version,
      before,
    )

    const first = await read({ board: 'ones/', unrelated: 1 })
    const second = await read({ board: 'ones/', unrelated: 2 })
    assert.equal(first?.rows[0].at(-1), second?.rows[0].at(-1))

    const plain = await Promise.all(
      [{ title: 'a' }, { title: 'b' }, {}].map(
        async options =>
          (await data.embedReference(file('fenced.md'), entryKey('#plain', options))).grid
            ?.rows[0][0],
      ),
    )
    assert.equal(new Set(plain).size, 1, JSON.stringify(plain))
  } finally {
    fs.rmSync(file('ones'), { recursive: true })
    fs.rmSync(file('twos'), { recursive: true })
    fs.rmSync(file('fenced.md'))
  }
})
