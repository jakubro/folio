/** Digests: periods, paths and what each lists. */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'vitest'
import { digest } from '../src/server/digest.ts'
import { Indexer } from '../src/server/indexer.ts'
import { Model } from '../src/server/model.ts'

/** The digest's values come from the kept results alone; no document is parsed. */
const indexer = { split: async () => [], close: async () => {} } as unknown as Indexer
const DAY = 86_400_000

test('a table whose cells moved names the first cell that differs; one moved past the rows kept is left out', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-digest-')))
  const model = new Model(
    root,
    fs.mkdtempSync(path.join(os.tmpdir(), 'folio-digest-store-')),
    indexer,
    () => {},
  )
  const grid = (rows: (string | number)[][], total = rows.length) => ({
    version: '1',
    grid: {
      columns: [
        { name: 'pump', type: 'VARCHAR' },
        { name: 'hours', type: 'INTEGER' },
      ],
      rows,
      total,
      partial: total > rows.length,
    },
  })

  await model.history.value(
    'report.md',
    'hours.csv',
    grid([
      ['north', 3],
      ['south', 4],
    ]),
    1000,
  )
  await model.history.value(
    'report.md',
    'hours.csv',
    grid([
      ['north', 3],
      ['south', 5],
    ]),
    2000,
  )
  const many = Array.from({ length: 200 }, (_, i) => [`p${i}`, i])
  await model.history.value('report.md', 'long.csv', grid(many, 900), 1000)
  await model.history.value('report.md', 'long.csv', { ...grid(many, 900), version: '2' }, 2000)
  const { values } = await digest(root, model, 1500, 3000)

  assert.deepEqual(
    values.map(({ reference, before, after }) => [reference, before, after]),
    [['hours.csv', 'a table of 2 rows, row 2 hours: 4', 'a table of 2 rows, row 2 hours: 5']],
  )
  model.close()
})

test('a document copied in with an old file time is created the day it appeared, never the day its time names', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-digest-born-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-digest-born-store-'))
  const parsing = new Indexer(new URL('../src/server/index-worker.ts', import.meta.url))
  const old = new Date(Date.now() - 9 * DAY)
  fs.writeFileSync(path.join(root, 'old.md'), '# Old\n\nCopied in, its time kept.\n')
  fs.utimesSync(path.join(root, 'old.md'), old, old)
  const born = fs.statSync(path.join(root, 'old.md')).birthtimeMs
  const model = new Model(root, store, parsing, () => {})

  try {
    await model.start()

    for (let tries = 0; (await model.history.savedIn(0, Date.now())).length === 0; tries++) {
      assert.ok(tries < 200, 'the first text was never kept')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    const listed = async (from: number, to: number) =>
      (await digest(root, model, from, to)).documents.map(({ path: at, status }) => [at, status])

    assert.ok(born > old.getTime(), 'the file system keeps birth times')
    assert.deepEqual(await listed(old.getTime() - DAY, old.getTime() + DAY), [])
    assert.deepEqual(await listed(born - DAY, born - DAY / 2), [])
    assert.deepEqual(await listed(born - 1000, Date.now() + 1000), [['old.md', 'created']])
  } finally {
    model.close()
    await parsing.close()
  }
})

test('a document Folio knew from the start keeps its earlier changes in digests once a save replaces its file', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-digest-replaced-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-digest-replaced-store-'))
  const parsing = new Indexer(new URL('../src/server/index-worker.ts', import.meta.url))
  const file = path.join(root, 'notes.md')
  const old = new Date(Date.now() - 9 * DAY)
  fs.writeFileSync(file, '# Notes\n\nFirst known.\n')
  fs.utimesSync(file, old, old)
  const model = new Model(root, store, parsing, () => {})

  const saves = async (count: number) => {
    for (
      let tries = 0;
      (await model.history.savedIn(0, Date.now() + 1000)).length < count;
      tries++
    ) {
      assert.ok(tries < 200, `${count} saves were never kept`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }

  const pause = () => new Promise(resolve => setTimeout(resolve, 150))

  try {
    await model.start()
    await saves(1)
    const versions = async () => (await model.history.versions('notes.md')).length
    const known = await versions()
    await pause()
    const edited = Date.now()
    fs.writeFileSync(file, '# Notes\n\nEdited in place.\n')

    for (let tries = 0; (await versions()) <= known; tries++) {
      assert.ok(tries < 200, 'the edit was never kept')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    await pause()
    const replaced = Date.now()
    fs.writeFileSync(`${file}.tmp`, '# Notes\n\nSaved by renaming a new file over it.\n')
    fs.renameSync(`${file}.tmp`, file)

    for (let tries = 0; (await versions()) <= known + 1; tries++) {
      assert.ok(tries < 200, 'the replacing save was never kept')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    const listed = async (from: number, to: number) =>
      (await digest(root, model, from, to)).documents.map(({ path: at, status }) => [at, status])

    assert.deepEqual(await listed(edited - 50, replaced - 50), [['notes.md', 'changed']])
    assert.deepEqual(await listed(replaced - 50, Date.now() + 1000), [['notes.md', 'changed']])
  } finally {
    model.close()
    await parsing.close()
  }
})
