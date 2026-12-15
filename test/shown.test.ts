/** What Folio's own pages last showed: kept across a restart, and worked out once for any number of askers. */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, test } from 'vitest'
import { versionOf } from '../src/server/blocks.ts'
import { Data } from '../src/server/data.ts'
import { documentsOf } from '../src/server/documents.ts'
import { Indexer } from '../src/server/indexer.ts'
import { Model } from '../src/server/model.ts'
import { attentionNeeds, problemNeeds } from '../src/server/needs.ts'
import { shownChanges, shownHealth, shownNeeds, shownOf } from '../src/server/shown.ts'
import { staleOf } from '../src/server/stale.ts'
import { changesFiles, changesState } from '../src/server/versions.ts'
import { served } from './served.ts'

const indexer = new Indexer(new URL('../src/server/index-worker.ts', import.meta.url))

afterAll(() => indexer.close())

const FILES = {
  'FOLIO.md': `# Folder\n\n\`\`\`yaml folio\n${[
    'health:',
    "  - where: '**'",
    '    error: [link]',
    'attention:',
    '  due:',
    "    message: '{path} is due'",
    "    query: select path from 'due.csv'",
  ].join('\n')}\n\`\`\`\n`,
  'a.md': '# A\n\nSee [gone](gone.md).\n',
  'due.csv': 'path\na.md\n',
}

const listed = async (model: Model, data: Data) => {
  const { ready, needs } = await shownNeeds(model, data)
  return { ready, needs: needs.map(({ source, path: at }) => `${source} ${at}`) }
}

async function until(test: () => Promise<boolean>): Promise<void> {
  for (let tries = 0; !(await test()); tries++) {
    assert.ok(tries < 400, 'timed out')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

test('after a restart, what needs you and health answer at once with what they last showed, then each part as worked out again', async () => {
  const { root, store, model, data } = await served(indexer, FILES)

  try {
    await until(async () => (await listed(model, data)).needs.length === 2)
    assert.deepEqual(await listed(model, data), {
      ready: true,
      needs: ['error a.md', 'attention a.md'],
    })
    await shownOf(model).flush()
  } finally {
    model.close()
    await data.close()
  }

  fs.writeFileSync(path.join(root, 'a.md'), '# A\n\nSee [b](b.md).\n')
  fs.writeFileSync(path.join(root, 'b.md'), '# B\n')
  const again = new Model(root, store, indexer, () => {})
  const engine = new Data(root, store)
  engine.useBlocks((file, text) => again.blocksReady(file, text))
  engine.useDocuments(documentsOf(again))
  const starting = again.start()

  try {
    const asked = Date.now()
    const early = await listed(again, engine)
    const health = await shownHealth(again, engine)

    assert.ok(Date.now() - asked < 1000, `answered after ${Date.now() - asked} ms`)
    assert.equal(again.ready, false)
    assert.deepEqual(early, { ready: true, needs: ['error a.md', 'attention a.md'] })
    assert.deepEqual(
      health.problems.map(({ kind, path: at }) => `${kind} ${at}`),
      ['link a.md'],
    )

    await starting
    await until(async () => (await listed(again, engine)).needs.length === 1)
    assert.deepEqual(await listed(again, engine), { ready: true, needs: ['attention a.md'] })
    assert.deepEqual((await shownHealth(again, engine)).problems, [])
  } finally {
    again.close()
    await engine.close()
  }
})

test('on a first start nothing is kept: the parts not known yet leave what needs you unready', async () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'folio-shown-')),
  )
  const store = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'folio-shown-store-'))

  for (const [name, text] of Object.entries(FILES)) {
    fs.writeFileSync(path.join(root, name), text)
  }

  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)
  data.useBlocks((file, text) => model.blocksReady(file, text))
  data.useDocuments(documentsOf(model))
  const starting = model.start()

  try {
    assert.deepEqual(await listed(model, data), { ready: false, needs: [] })
    assert.equal((await shownHealth(model, data)).ready, false)
    await starting
    await until(async () => (await listed(model, data)).ready)
    assert.deepEqual((await listed(model, data)).needs, ['error a.md', 'attention a.md'])
  } finally {
    model.close()
    await data.close()
  }
})

async function readWithEmbeds(model: Model, data: Data, page: string, reference: string) {
  const { version } = await data.embedReference(path.join(model.root, page), reference)
  await model.reads.read(
    page,
    (model.held(page) ?? []).map(block => ({
      id: block.id,
      version: versionOf(block),
      embeds: { [`${page}\n${reference}`]: version },
    })),
  )
}

async function counted(files: Record<string, string>, prepare: (root: string) => void = () => {}) {
  const asked = {
    reads: 0,
    read: (_reference: string) => {},
    holding: '',
    queried: () => {},
    released: Promise.resolve(),
  }

  class Probed extends Data {
    override async reads(from: string, reference: string) {
      asked.reads++
      const found = await super.reads(from, reference)
      asked.read(reference)
      return found
    }

    override async embedQuery(sql: string, folder: string, version: string, part: string) {
      const embedded = await super.embedQuery(sql, folder, version, part)

      if (sql === asked.holding) {
        asked.queried()
        await asked.released
      }

      return embedded
    }
  }

  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'folio-shared-')),
  )
  const store = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'folio-shared-store-'))

  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
  }

  prepare(root)
  const model = new Model(root, store, indexer, () => {})
  const data = new Probed(root, store)
  data.useBlocks((file, text) => model.blocksReady(file, text))
  data.useDocuments(documentsOf(model))
  await model.start()
  return { root, model, data, asked }
}

test('the catch-up list, what needs you and the outlived documents are worked out once for any number of askers', async () => {
  const { root, model, data, asked } = await counted({
    'page.md': '# Page\n\n{table: rows.csv}\n',
    'rows.csv': 'n\n1\n',
  })

  try {
    await readWithEmbeds(model, data, 'page.md', 'rows.csv')
    const everything = () =>
      Promise.all([
        shownChanges(model, data),
        shownNeeds(model, data),
        staleOf(model, data),
        changesFiles(model, data),
      ])

    await everything()
    const once = asked.reads
    await Promise.all(Array.from({ length: 12 }, everything))
    assert.equal(asked.reads, once, 'twelve more askers worked nothing out again')

    fs.writeFileSync(path.join(root, 'rows.csv'), 'n\n2\n')
    await until(async () => (await shownChanges(model, data)).documents.length === 1)
    const moved = asked.reads
    await Promise.all(Array.from({ length: 12 }, everything))
    await shownOf(model).flush()
    assert.ok(asked.reads - moved <= once, 'a change costs one more run, not one per asker')
    assert.deepEqual(
      (await shownChanges(model, data)).documents.map(({ path: at }) => at),
      ['page.md'],
    )
  } finally {
    model.close()
    await data.close()
  }
})

test('a data file in a folder the model does not watch moves the list at the next ask with no tab open', async () => {
  const { root, model, data } = await counted({
    'page.md': '# Page\n\n{table: .data/rows.csv}\n',
    '.data/rows.csv': 'n\n1\n',
  })

  try {
    await readWithEmbeds(model, data, 'page.md', '.data/rows.csv')
    assert.deepEqual((await shownChanges(model, data)).documents, [])
    assert.equal(model.watches(path.join(root, '.data')), false)
    assert.deepEqual((await shownNeeds(model, data)).needs, [])

    fs.writeFileSync(path.join(root, '.data/rows.csv'), 'n\n1\n2\n')
    await until(async () => (await shownChanges(model, data)).documents.length === 1)
    await until(async () =>
      (await shownNeeds(model, data)).needs.some(({ source }) => source === 'changed'),
    )
  } finally {
    model.close()
    await data.close()
  }
})

test('a block showing a query is changed since read when its rows differ, not when a file it reads is saved alike', async () => {
  const { root, model, data } = await counted({
    'page.md': '# Page\n\n{table: rows.sql}\n',
    'rows.sql': "select n from 'rows.csv'",
    'rows.csv': 'n\n1\n',
  })

  try {
    await readWithEmbeds(model, data, 'page.md', 'rows.sql')
    assert.deepEqual((await shownChanges(model, data)).documents, [])

    fs.writeFileSync(path.join(root, 'rows.csv'), 'n\n1\n')
    await model.settled()
    assert.deepEqual((await shownChanges(model, data)).documents, [])

    fs.writeFileSync(path.join(root, 'rows.csv'), 'n\n1\n2\n')
    await until(async () => (await shownChanges(model, data)).documents.length === 1)
  } finally {
    model.close()
    await data.close()
  }
})

test('a file written a moment ago moves the catch-up list, what needs you and the outlived list before the model has heard it', async () => {
  const due = "select path from 'due.csv'"
  const later = Date.now() + 2 * 365 * 86_400_000
  const { root, model, data, asked } = await counted({
    'FOLIO.md': `# Folder\n\n\`\`\`yaml folio\n${[
      'health:',
      "  - where: '**'",
      '    error: [link]',
      'attention:',
      '  due:',
      "    message: '{path} is due'",
      `    query: ${due}`,
      'stale:',
      "  query: select path from 'old.csv'",
    ].join('\n')}\n\`\`\`\n`,
    'page.md': '# Page\n\n{table: rows.csv}\n',
    'a.md': '# A\n',
    'rows.csv': 'n\n1\n',
    'due.csv': 'path\npage.md\n',
    'old.csv': 'path\npage.md\n',
  })
  const paths = (found?: { path: string }[]) => (found ?? []).map(({ path: at }) => at)

  // Asked together: awaited in turn, the problems' wait for the model would rerun the later lists.
  const lists = async () => {
    const [changed, problems, attention, outlived] = await Promise.all([
      shownChanges(model, data),
      problemNeeds(model, data),
      attentionNeeds(model, data),
      staleOf(model, data, later),
    ])

    return {
      changed: paths(changed.documents),
      problems: paths(problems?.needs),
      attention: paths(attention?.needs),
      outlived: paths(outlived.documents).sort(),
    }
  }

  try {
    await readWithEmbeds(model, data, 'page.md', 'rows.csv')
    await until(async () => (await problemNeeds(model, data)) !== undefined)
    assert.deepEqual(await lists(), {
      changed: [],
      problems: [],
      attention: ['page.md'],
      outlived: ['page.md'],
    })

    fs.writeFileSync(path.join(root, 'rows.csv'), 'n\n1\n2\n')
    fs.writeFileSync(path.join(root, 'a.md'), '# A\n\nSee [gone](gone.md).\n')
    fs.writeFileSync(path.join(root, 'due.csv'), 'path\npage.md\na.md\n')
    fs.writeFileSync(path.join(root, 'old.csv'), 'path\npage.md\na.md\n')
    assert.deepEqual(await lists(), {
      changed: ['page.md'],
      problems: ['a.md'],
      attention: ['page.md', 'a.md'],
      outlived: ['a.md', 'page.md'],
    })

    const queried = new Promise<void>(resolve => {
      asked.queried = resolve
    })
    let release = () => {}
    asked.released = new Promise(resolve => {
      release = resolve
    })
    fs.writeFileSync(path.join(root, 'due.csv'), 'path\na.md\n')
    await model.settled()
    asked.holding = due
    const before = attentionNeeds(model, data)
    await queried
    fs.writeFileSync(path.join(root, 'due.csv'), 'path\npage.md\n')
    const after = attentionNeeds(model, data)
    asked.holding = ''
    release()
    assert.deepEqual(paths((await before)?.needs), ['a.md'])
    assert.deepEqual(paths((await after)?.needs), ['page.md'])

    await readWithEmbeds(model, data, 'page.md', 'rows.csv')
    let during: ReturnType<typeof changesState> | undefined

    asked.read = reference => {
      if (reference === 'rows.csv') {
        asked.read = () => {}
        fs.writeFileSync(path.join(root, 'rows.csv'), 'n\n1\n2\n3\n')
        during = changesState(root, model, data)
      }
    }

    await changesState(root, model, data)
    assert.deepEqual(paths((await during)?.documents), ['page.md'])
  } finally {
    model.close()
    await data.close()
  }
})

test('the outlived list follows the clock: a document passing its year later in the day joins it', async () => {
  const day = 86_400_000
  const hour = 3_600_000
  const at = Date.now()
  const changed = (at - 365 * day + 3 * hour) / 1000
  const { model, data } = await counted({ 'old.md': '# Old\n' }, root =>
    fs.utimesSync(path.join(root, 'old.md'), changed, changed),
  )

  try {
    await until(async () => (await staleOf(model, data, at + 4 * hour)).documents.length === 1)
    const listed = async (now: number) =>
      (await staleOf(model, data, now)).documents.map(({ path: found }) => found)

    assert.deepEqual(await listed(at + 1 * hour), [])
    assert.deepEqual(await listed(at + 5 * hour), ['old.md'])
    assert.deepEqual(await listed(at + 2 * hour), [])
  } finally {
    model.close()
    await data.close()
  }
})
