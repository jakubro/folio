/** What a change to a file would move: the documents that include it or read its data. */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, test } from 'vitest'
import { Data } from '../src/server/data.ts'
import { impactOf } from '../src/server/impact.ts'
import { Indexer } from '../src/server/indexer.ts'
import { Model } from '../src/server/model.ts'

const indexer = new Indexer(new URL('../src/server/index-worker.ts', import.meta.url))

afterAll(() => indexer.close())

test('what reaches a file is found through includes at any depth, and follows edits', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-store-'))
  const files: Record<string, string> = {
    'pumps.csv': 'n\n3\n',
    'parts/count.md': 'Pumps: {value: ../pumps.csv#0.n}.\n',
    'report.md': '# Report\n\n{include: parts/count.md}\n',
    'summary.md': '# Summary\n\n{include: /report.md#report}\n',
    'lonely.md': '# Lonely\n',
  }

  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
  }

  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)
  const impact = impactOf(model, data)

  try {
    await model.start()

    assert.deepEqual(await impact.dependents('pumps.csv'), [
      { source: 'parts/count.md', how: 'embeds' },
      { source: 'report.md', how: 'embeds' },
      { source: 'summary.md', how: 'embeds' },
    ])
    assert.deepEqual(await impact.dependents('parts/count.md'), [
      { source: 'report.md', how: 'includes' },
      { source: 'summary.md', how: 'includes' },
    ])
    assert.deepEqual(await impact.dependents('lonely.md'), [])
    assert.deepEqual(
      (await impact.dependencies('summary.md')).map(({ path: p, how }) => [p, how]),
      [
        ['report.md', 'includes'],
        ['parts/count.md', 'includes'],
        ['pumps.csv', 'embeds'],
      ],
    )

    fs.writeFileSync(path.join(root, 'report.md'), '# Report\n\nNothing included now.\n')
    await waitFor(async () => (await impact.dependents('parts/count.md')).length === 0)
    assert.deepEqual(await impact.dependents('pumps.csv'), [
      { source: 'parts/count.md', how: 'embeds' },
    ])
  } finally {
    model.close()
    await data.close()
  }
})

test('what reaches a file is answered while the folder keeps changing', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-store-'))
  fs.writeFileSync(path.join(root, 'pumps.csv'), 'n\n3\n')
  fs.writeFileSync(path.join(root, 'report.md'), 'Pumps: {value: pumps.csv#0.n}.\n')
  fs.writeFileSync(path.join(root, 'busy.md'), 'Busy 0: {value: pumps.csv#0.n}.\n')

  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)
  const reachOf = data.reachOf.bind(data)

  data.reachOf = async (file, references, sqls) => {
    await new Promise(resolve => setTimeout(resolve, 100))
    return reachOf(file, references, sqls)
  }

  const impact = impactOf(model, data)
  let writes = 0
  const writer = setInterval(() => {
    fs.writeFileSync(path.join(root, 'busy.md'), `Busy ${++writes}: {value: pumps.csv#0.n}.\n`)
  }, 60)

  try {
    await model.start()
    await waitFor(async () => writes > 3)

    const readers = await Promise.race([
      impact.dependents('pumps.csv'),
      new Promise<undefined>(resolve => setTimeout(resolve, 3000)),
    ])
    assert.deepEqual(
      readers?.map(({ source }) => source),
      ['busy.md', 'report.md'],
    )
  } finally {
    clearInterval(writer)
    model.close()
    await data.close()
  }
})

test("what reads a file follows files appearing and going where a document's reference or pattern points, in or beside a query file too", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-reach-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-reach-store-'))
  const files: Record<string, string> = {
    'report.md': '# Report\n\nNew: {value: data/new.csv#0.x}.\n',
    'logs.md': "# Logs\n\n```sql query\nselect count(*) as n from 'logs/*.csv'\n```\n",
    'gone.md':
      "# Gone\n\n{table: gone.csv}\n\n```sql query\nselect * from 'gone2.csv' join 'gone3.csv' using (x)\n```\n",
    'joined.md':
      "# Joined\n\n```sql query\nselect * from 'regions.csv' join 'sales.csv' using (x)\n```\n",
    'sales.csv': 'x\n1\n',
    'logs/a.csv': 'x\n1\n',
    'beside.md':
      "# Beside\n\n```sql query\nselect * from 'base.sql' join 'absent.csv' using (x)\n```\n",
    'base.sql': "select * from 'kept.csv'\n",
    'kept.csv': 'x\n1\n',
    'inside.md':
      "# Inside\n\n```sql query\nselect * from 'lacking.sql' join 'present.csv' using (x)\n```\n",
    'lacking.sql': "select * from 'lacked.csv'\n",
    'present.csv': 'x\n1\n',
    'empty.md':
      "# Empty\n\n```sql query\nselect * from 'counted.csv' join read_csv('none/*.csv') using (x)\n```\n",
    'counted.csv': 'x\n1\n',
    'none/.keep': '',
    'broken.md':
      "# Broken\n\n```sql query\nselect * from 'bad.sql' join 'lost.csv' using (x)\n```\n",
    'bad.sql': 'select * from (\n',
  }

  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
  }

  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)
  data.useFolders(model)
  const impact = impactOf(model, data)
  const readers = async (file: string) =>
    (await impact.dependents(file)).map(({ source, how }) => `${source} ${how}`)

  try {
    await model.start()
    assert.deepEqual(await readers('logs/a.csv'), ['logs.md embeds'])
    assert.deepEqual(await readers('gone.csv'), ['gone.md embeds'])
    assert.deepEqual(await readers('gone2.csv'), ['gone.md embeds'])
    assert.deepEqual(await readers('gone3.csv'), ['gone.md embeds'])
    assert.deepEqual(await readers('sales.csv'), ['joined.md embeds'])
    assert.deepEqual(await readers('regions.csv'), ['joined.md embeds'])
    assert.deepEqual(await readers('data/new.csv'), ['report.md embeds'])

    for (const [file, reader] of [
      ['base.sql', 'beside.md'],
      ['kept.csv', 'beside.md'],
      ['absent.csv', 'beside.md'],
      ['lacking.sql', 'inside.md'],
      ['lacked.csv', 'inside.md'],
      ['present.csv', 'inside.md'],
      ['counted.csv', 'empty.md'],
      ['bad.sql', 'broken.md'],
      ['lost.csv', 'broken.md'],
    ]) {
      assert.deepEqual(await readers(file), [`${reader} embeds`], file)
    }

    fs.mkdirSync(path.join(root, 'data'))
    fs.writeFileSync(path.join(root, 'data/new.csv'), 'x\n42\n')
    fs.writeFileSync(path.join(root, 'logs/b.csv'), 'x\n2\n')
    await waitFor(async () => (await readers('logs/b.csv')).length > 0)
    assert.deepEqual(await readers('logs/b.csv'), ['logs.md embeds'])
    assert.deepEqual(await readers('data/new.csv'), ['report.md embeds'])

    fs.rmSync(path.join(root, 'logs/a.csv'))
    await waitFor(async () => (await readers('logs/a.csv')).length === 0)
    assert.deepEqual(await readers('logs/b.csv'), ['logs.md embeds'])
  } finally {
    model.close()
    await data.close()
  }
})

test("a page's dependencies follow its includes, edited or deleted, while another document's reach is still being worked out", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-store-'))
  const files: Record<string, string> = {
    'pumps.csv': 'n\n3\n',
    'valves.csv': 'n\n5\n',
    'part.md': 'Pumps: {value: pumps.csv#0.n}.\n',
    'page.md': '# Page\n\n{include: part.md}\n',
    'stuck.md': 'Valves: {value: valves.csv#0.n}.\n',
  }

  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(root, name), text)
  }

  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)
  const reachOf = data.reachOf.bind(data)
  let release = () => {}
  const held = new Promise<void>(resolve => {
    release = resolve
  })

  data.reachOf = async (file, references, sqls) => {
    if (file.endsWith('stuck.md')) {
      await held
    }

    return reachOf(file, references, sqls)
  }

  const impact = impactOf(model, data)

  const dependencies = async () => {
    const found = await Promise.race([
      impact.dependencies('page.md'),
      new Promise<undefined>(resolve => setTimeout(resolve, 3000)),
    ])
    return found?.map(({ path: p, how }) => `${p} ${how}`)
  }

  try {
    await model.start()
    assert.deepEqual(await dependencies(), ['part.md includes', 'pumps.csv embeds'])

    fs.writeFileSync(path.join(root, 'part.md'), 'Valves: {value: valves.csv#0.n}.\n')
    await waitFor(
      async () => (await dependencies())?.join() === 'part.md includes,valves.csv embeds',
    )

    fs.rmSync(path.join(root, 'part.md'))
    await waitFor(async () => (await dependencies())?.length === 0)
  } finally {
    release()
    model.close()
    await data.close()
  }
})

async function waitFor(condition: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < 100 && !(await condition()); i++) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }

  assert.ok(await condition(), 'the condition never held')
}

test('an escaped include reaches nothing', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-store-'))
  fs.writeFileSync(path.join(root, 'part.md'), 'Part.\n')
  fs.writeFileSync(path.join(root, 'page.md'), 'Shown as text: \\{include: part.md}\n')
  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)

  try {
    await model.start()
    assert.deepEqual(await impactOf(model, data).dependents('part.md'), [])
  } finally {
    model.close()
    await data.close()
  }
})

test('a dependency saved after a read, before its hash is kept, is named', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-impact-store-'))
  fs.writeFileSync(path.join(root, 'pumps.csv'), 'n\n3\n')
  fs.writeFileSync(path.join(root, 'report.md'), '# Report\n\nPumps: {value: pumps.csv#0.n}.\n')
  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)
  const impact = impactOf(model, data)

  try {
    await model.start()
    const at = Date.now() - 60_000
    const hashes = await impact.hashes('report.md', at)

    assert.deepEqual(
      (await impact.upstream('report.md', { at, depended: { at, hashes } })).map(
        ({ path: p, how }) => [p, how],
      ),
      [['pumps.csv', 'embeds']],
    )
  } finally {
    model.close()
    await data.close()
  }
})
