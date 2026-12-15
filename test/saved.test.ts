/** Saved views: the results written into markdown and kept current. */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, test } from 'vitest'
import { Data } from '../src/server/data.ts'
import { documentsOf } from '../src/server/documents.ts'
import { healthOf } from '../src/server/health.ts'
import { Indexer } from '../src/server/indexer.ts'
import { Model } from '../src/server/model.ts'
import { Saved, savedOf } from '../src/server/saved.ts'
import { heldForWriting } from '../src/server/writers.ts'
import { served as servedFolder } from './served.ts'

const indexer = new Indexer(new URL('../src/server/index-worker.ts', import.meta.url))

afterAll(() => indexer.close())

/** Only root can give a file to another owner. */
const ROOT = process.getuid?.() === 0
const fence = (body: string) => `\`\`\`yaml folio\n${body}\n\`\`\``
const LOOP = [
  '# Loop',
  '',
  '<!-- folio view: #n -->',
  '<!-- /folio view -->',
  '',
  '```sql query n',
  "select coalesce(sum(try_cast(x.cells[1] as integer)), 0) + 1 as n from folio.tables x where x.path = 'loop.md'",
  '```',
  '',
].join('\n')
const PLAN = [
  '# Rota',
  '',
  'Kept by hand.',
  '',
  '<!-- folio view: #open -->',
  '<!-- /folio view -->',
  '',
  'Also by hand.',
  '',
  '```sql query open',
  "select name, size from 'tasks.csv' where not done order by name",
  '```',
  '',
].join('\n')

/** On the test's own thread, so a test rewriting what /proc answers reaches the check. */
const onThisThread = (file: string, stat: fs.Stats) => Promise.resolve(heldForWriting(file, stat))

async function served(
  files: Record<string, string>,
  held?: typeof onThisThread,
  prepare?: (root: string) => void,
) {
  const { root, model, data } = await servedFolder(indexer, files, prepare)
  const saved = held ? new Saved(model, data, undefined, undefined, held) : savedOf(model, data)
  saved.start()
  const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8')
  const write = (name: string, text: string) => fs.writeFileSync(path.join(root, name), text)

  const until = async (test: () => boolean) => {
    for (let tries = 0; !test(); tries++) {
      assert.ok(tries < 200, 'timed out')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    await saved.settled()
  }

  return { root, model, data, saved, read, write, until }
}

function rewritingFdinfo(held: [number | undefined, string][], rewrite: (info: string) => string) {
  const readFile = fs.readFileSync
  fs.readFileSync = ((at: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    const info = (readFile as (...all: unknown[]) => unknown)(at, ...rest)
    const [, pid, descriptor] = String(at).match(/^\/proc\/(\d+)\/fdinfo\/(\d+)$/) ?? []
    const file = held.find(([writer]) => String(writer) === pid)?.[1]

    return file && fs.readlinkSync(`/proc/${pid}/fd/${descriptor}`) === file
      ? rewrite(String(info))
      : info
  }) as typeof fs.readFileSync

  return () => {
    fs.readFileSync = readFile
  }
}

async function killedWhileWriting(root: string, store: string, ...at: string[]) {
  const killed = spawn(process.execPath, [
    new URL('./killed-writer.ts', import.meta.url).pathname,
    root,
    store,
    ...at,
  ])
  return new Promise(resolve => killed.once('exit', (_, how) => resolve(how)))
}

async function restarted(root: string, store: string) {
  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)
  data.useBlocks((at, text) => model.blocksReady(at, text))
  await model.start()

  const close = async () => {
    model.close()
    await data.close()
  }

  return { ...clocked(root, new Saved(model, data, 0)), close }
}

test('a marked view is written as markdown and rewritten as its result moves, nothing else touched', async () => {
  const { model, data, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: jobs/*.md')}\n`,
    'jobs/rota.md': PLAN,
    'jobs/tasks.csv': 'name,size,done\nwire,3,false\npaint,5,true\n',
    'notes/same.md': PLAN.replace('tasks.csv', '../jobs/tasks.csv'),
  })

  try {
    await until(() => read('jobs/rota.md').includes('| wire | 3 |'))
    assert.equal(
      read('jobs/rota.md'),
      PLAN.replace(
        '<!-- folio view: #open -->\n',
        '<!-- folio view: #open -->\n\n| name | size |\n| --- | --- |\n| wire | 3 |\n\n',
      ),
    )
    assert.equal(read('notes/same.md'), PLAN.replace('tasks.csv', '../jobs/tasks.csv'))

    write('jobs/tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\npaint,5,true\n')
    await until(() => read('jobs/rota.md').includes('| seal | 1 |'))
    const now = read('jobs/rota.md')
    assert.equal(now.split('<!-- folio view')[0], PLAN.split('<!-- folio view')[0])
    assert.equal(now.split('<!-- /folio view -->')[1], PLAN.split('<!-- /folio view -->')[1])
    assert.deepEqual(fs.readdirSync(path.dirname(path.join(model.root, 'jobs/rota.md'))).sort(), [
      'rota.md',
      'tasks.csv',
    ])
    assert.deepEqual((await healthOf(model, data).state()).problems, [])
  } finally {
    model.close()
    await data.close()
  }
})

test('a view of a result cut short says so after its table, and stops saying it once whole', async () => {
  const many = (rows: number) => `n\n${Array.from({ length: rows }, (_, at) => at).join('\n')}\n`
  const { model, data, saved, read, write } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: views/**')}\n`,
    'views/rows.md':
      "# Rows\n\n<!-- folio view: #all -->\n<!-- /folio view -->\n\n```sql query all\nselect n from 'big.csv'\n```\n",
    'views/big.csv': many(25_000),
  })
  const names = ['views/rows.md']
  const tail = (name: string) =>
    read(name).split('<!-- /folio view -->')[0].trimEnd().split('\n').at(-1)
  const tableRows = (name: string) =>
    read(name)
      .split('\n')
      .filter(line => line.startsWith('| ') && !line.startsWith('| --')).length - 1

  try {
    for (let tries = 0; !names.every(name => read(name).includes('| ---')); tries++) {
      assert.ok(
        tries < 1200,
        JSON.stringify(names.map(name => [name, read(name).length, saved.problems(name)])),
      )
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    await saved.settled()
    assert.equal(tableRows('views/rows.md'), 10_000)
    assert.equal(tail('views/rows.md'), 'The first 10000 rows of a longer result.')

    write('views/big.csv', many(3))

    for (let tries = 0; tableRows('views/rows.md') !== 3; tries++) {
      assert.ok(tries < 1200, `${tableRows('views/rows.md')} rows`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    await saved.settled()
    assert.equal(tail('views/rows.md'), '| 2 |')
    assert.deepEqual(saved.problems('views/rows.md'), [])
  } finally {
    model.close()
    await data.close()
  }
})

test('a hand edit of a view is replaced and reported until the document next changes; a broken view is left as it was', async () => {
  const { model, data, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '**'")}\n`,
    'rota.md': PLAN,
    'tasks.csv': 'name,size,done\nwire,3,false\n',
  })
  const views = async () =>
    (await healthOf(model, data).state()).problems
      .filter(({ kind }) => kind === 'view')
      .map(({ path: at, line, what }) => `${at}:${line} ${what}`)

  try {
    await until(() => read('rota.md').includes('| wire | 3 |'))
    const written = read('rota.md')

    write('rota.md', written.replace('| wire | 3 |', '| wire | 300 |'))
    await until(() => read('rota.md') === written)
    assert.deepEqual(await views(), [
      "rota.md:5 A hand edit of the view #open was replaced; the edit is kept in the document's history.",
    ])
    assert.ok(
      (await model.history.versions('rota.md')).length >= 3,
      "the hand-edited text is one of the document's versions",
    )

    write('rota.md', read('rota.md').replace('Also by hand.', 'Also by hand, edited.'))
    await until(() => read('rota.md').includes('edited.'))
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.deepEqual(await views(), [])

    const broken = read('rota.md').replace("from 'tasks.csv'", "from 'missing.csv'")
    write('rota.md', broken)
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.equal(read('rota.md'), broken)
    assert.deepEqual(await views(), [
      'rota.md:5 The view #open cannot be written: No data file at missing.csv.',
    ])
  } finally {
    model.close()
    await data.close()
  }
})

test("a region another program kept replacing is written again once it holds Folio's text", async () => {
  const { model, data, saved, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '**'")}\n`,
    'rota.md': PLAN,
    'tasks.csv': 'name,size,done\nwire,3,false\n',
  })
  const stopped = () =>
    saved.problems('rota.md').some(({ what }) => what.startsWith('Another program keeps replacing'))

  try {
    await until(() => read('rota.md').includes('| wire | 3 |'))
    const written = read('rota.md')

    for (const size of [301, 302, 303, 304]) {
      write('rota.md', written.replace('| wire | 3 |', `| wire | ${size} |`))
      await until(() => read('rota.md') === written || stopped())
    }

    assert.ok(stopped())
    write('rota.md', written)
    await until(() => !stopped())
    write('tasks.csv', 'name,size,done\nwire,4,false\n')
    await until(() => read('rota.md').includes('| wire | 4 |'))
  } finally {
    model.close()
    await data.close()
  }
})

test('a view over a pattern that leaves a file out is left as it was and names the file, then written once the file reads', async () => {
  const { model, data, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '**'")}\n`,
    'rota.md': PLAN.replace("'tasks.csv'", "'tasks/*.json'").replace(
      'where not done order by name',
      'order by name',
    ),
    'tasks/a.json': '[{"name": "wire", "size": 3}]',
    'tasks/b.json': '[{"name": "bolt", "size": 2}]',
  })
  const views = async () =>
    (await healthOf(model, data).state()).problems
      .filter(({ kind }) => kind === 'view')
      .map(({ what }) => what)

  try {
    await until(() => read('rota.md').includes('| bolt | 2 |'))
    const written = read('rota.md')

    write('tasks/b.json', '[{"name":')
    await new Promise(resolve => setTimeout(resolve, 500))
    assert.equal(read('rota.md'), written)
    assert.deepEqual(
      (await views()).map(what => what.includes('tasks/b.json')),
      [true],
    )

    write('tasks/b.json', '[{"name": "bolt", "size": 5}]')
    await until(() => read('rota.md').includes('| bolt | 5 |'))
    assert.deepEqual(await views(), [])
  } finally {
    model.close()
    await data.close()
  }
})

test('a document no declaration saves is never written, and an unclosed view is reported', async () => {
  const { model, data, read, until, saved } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: kept/*.md')}\n`,
    'rota.md': PLAN,
    'kept/open.md': '# Open\n\n<!-- folio view: ../tasks.csv -->\n\nNo end.\n',
    'tasks.csv': 'name,size,done\nwire,3,false\n',
  })

  try {
    await until(() => saved.problems('kept/open.md').length > 0)
    assert.equal(read('rota.md'), PLAN)
    assert.equal(read('kept/open.md'), '# Open\n\n<!-- folio view: ../tasks.csv -->\n\nNo end.\n')
    assert.match(saved.problems('kept/open.md')[0].what, /no closing <!-- \/folio view --> line/)
  } finally {
    model.close()
    await data.close()
  }
})

test("an edit landing while a view's result is worked out is never written over", async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-saved-race-')))
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-saved-race-store-'))
  const file = path.join(root, 'rota.md')
  fs.writeFileSync(path.join(root, 'FOLIO.md'), `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`)
  fs.writeFileSync(path.join(root, 'tasks.csv'), 'name,size,done\nwire,3,false\n')
  fs.writeFileSync(file, PLAN)
  const model = new Model(root, store, indexer, () => {})
  const data = new Data(root, store)
  data.useBlocks((at, text) => model.blocksReady(at, text))
  let edits = 0
  const embedReference = data.embedReference.bind(data)

  data.embedReference = async (from: string, reference: string) => {
    if (edits++ === 0) {
      fs.writeFileSync(file, PLAN.replace('Kept by hand.', 'Edited meanwhile.'))
    }

    return embedReference(from, reference)
  }

  await model.start()
  const saved = savedOf(model, data)
  saved.start()

  try {
    for (let tries = 0; !fs.readFileSync(file, 'utf8').includes('| wire | 3 |'); tries++) {
      assert.ok(tries < 200, 'timed out')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    await saved.settled()
    assert.match(fs.readFileSync(file, 'utf8'), /Edited meanwhile\./)
    assert.ok(edits >= 2, 'the view was worked out again on the edited text')
  } finally {
    model.close()
    await data.close()
  }
})

test('a declared digest is written into the folder and kept current, a new period starting a new one or moving the declared one on; a folder that declares none has none written', async () => {
  const { root, model, data } = await servedFolder(indexer, {
    'FOLIO.md': `# Digests\n\n${fence('digests:\n  - path: digests/{week}.md\n    period: week\n  - path: today.md\n    period: day')}\n`,
    'notes/a.md': '# A\n\nFirst.\n',
  })
  let now = new Date(2026, 9, 14, 12).getTime()
  const { saved, read, until } = clocked(root, new Saved(model, data, 0, () => now))

  try {
    await until(() => fs.existsSync(path.join(root, 'digests/2026-W42.md')))
    await until(() => read('digests/2026-W42.md').includes('Nothing has changed yet.'))
    assert.match(
      read('digests/2026-W42.md'),
      /^# Digest\n[\s\S]*Changes in the week of 2026-10-12\./,
    )
    assert.match(read('today.md'), /Changes on 2026-10-14\./)

    now = Date.now()
    fs.writeFileSync(path.join(root, 'notes/a.md'), '# A\n\nSecond.\n')
    const week = (() => {
      const monday = new Date(now)
      monday.setHours(0, 0, 0, 0)
      monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7))
      return monday
    })()
    const thursday = new Date(week.getTime() + 3 * 86_400_000)
    const first = new Date(thursday.getFullYear(), 0, 1).getTime()
    const label = `${thursday.getFullYear()}-W${String(Math.floor((thursday.getTime() - first) / (7 * 86_400_000)) + 1).padStart(2, '0')}`
    await until(
      () =>
        fs.existsSync(path.join(root, `digests/${label}.md`)) &&
        read(`digests/${label}.md`).includes('[a.md](../notes/a.md) - '),
    )
    assert.ok(fs.existsSync(path.join(root, 'digests/2026-W42.md')), "the old week's digest stays")
    await until(() => read('today.md').includes('[a.md](notes/a.md) - '))
    assert.doesNotMatch(read('today.md'), /digests\/|today\.md\]/)

    const written = read('today.md')
    fs.writeFileSync(path.join(root, 'today.md'), written.replace('[a.md]', '[edited by hand]'))
    await until(() => read('today.md') === written)
    assert.match(
      saved.problems('today.md')[0]?.what ?? '',
      /A hand edit of the view digest was replaced/,
    )
  } finally {
    model.close()
    await data.close()
  }

  {
    const { root, model, data } = await servedFolder(indexer, {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '**'")}\n`,
      'notes/a.md': '# A\n\n<!-- folio view: digest -->\n<!-- /folio view -->\n',
    })
    const saved = new Saved(model, data, 0)
    saved.start()

    try {
      const before = (fs.readdirSync(root, { recursive: true }) as string[]).sort()
      await new Promise(resolve => setTimeout(resolve, 300))
      await saved.settled()
      assert.deepEqual((fs.readdirSync(root, { recursive: true }) as string[]).sort(), before)
      assert.match(
        saved.problems('notes/a.md')[0]?.what ?? '',
        /written only into a document declared under digests/,
      )
    } finally {
      model.close()
      await data.close()
    }
  }
})

test('a digest path starting with a slash is read from the served folder, declared at the root or below it', async () => {
  const day = (() => {
    const today = new Date()
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  })()

  for (const declared of ['FOLIO.md', 'notes/FOLIO.md']) {
    const { root, model, data } = await servedFolder(indexer, {
      'FOLIO.md': '# Root\n',
      [declared]: `# Digests\n\n${fence('digests:\n  - path: /abs/{day}.md\n    period: day')}\n`,
      'notes/a.md': '# A\n\nFirst.\n',
    })
    const { read, until } = clocked(root, new Saved(model, data, 0))
    const digest = `abs/${day}.md`

    try {
      await until(
        () =>
          fs.existsSync(path.join(root, digest)) &&
          read(digest).includes('[a.md](../notes/a.md) - '),
      )
      assert.doesNotMatch(
        read(digest),
        new RegExp(`\\[${day}\\.md\\]`),
        `${declared}: lists itself`,
      )
      assert.doesNotMatch(read(digest), /\]\(\.\.\/\.\./, `${declared}: a link climbs out`)
      assert.deepEqual(
        (await healthOf(model, data).state()).problems.filter(({ path: at }) => at === digest),
        [],
      )
    } finally {
      model.close()
      await data.close()
    }
  }
})

test('no digest lists another digest or itself, whatever link leads to it', async () => {
  const day = (() => {
    const today = new Date()
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`
  })()
  const { root, model, data } = await servedFolder(
    indexer,
    {
      'FOLIO.md': `# Digests\n\n${fence('digests:\n  - path: linkdir/{day}.md\n    period: day\n  - path: other/{day}.md\n    period: day\n  - path: today.md\n    period: day')}\n`,
      'realdir/kept.md': '# Kept\n',
      'notes/a.md': '# A\n\nFirst.\n',
      'notes/digest.md': '# Digest\n\n<!-- folio view: digest -->\n<!-- /folio view -->\n',
      [`other/${day}.md`]: '# Digest\n\n<!-- folio view: digest -->\n<!-- /folio view -->\n',
    },
    at => {
      fs.symlinkSync('realdir', path.join(at, 'linkdir'))
      fs.symlinkSync('notes/digest.md', path.join(at, 'today.md'))
      fs.symlinkSync(`other/${day}.md`, path.join(at, 'latest.md'))
    },
  )
  const { read, until } = clocked(root, new Saved(model, data, 0))

  try {
    await until(
      () =>
        fs.existsSync(path.join(root, `realdir/${day}.md`)) &&
        fs.existsSync(path.join(root, `other/${day}.md`)) &&
        read(`realdir/${day}.md`).includes('[a.md]') &&
        read(`other/${day}.md`).includes('[a.md]') &&
        read('notes/digest.md').includes('[a.md]'),
    )
    await new Promise(resolve => setTimeout(resolve, 500))
    await until(() => true)

    for (const digest of [`realdir/${day}.md`, `other/${day}.md`, 'notes/digest.md']) {
      assert.doesNotMatch(
        read(digest),
        new RegExp(`\\[(?:${day}|latest|today|digest)\\.md\\]`),
        `${digest} lists a digest`,
      )
    }
  } finally {
    model.close()
    await data.close()
  }
})

test('a marker inside a code fence is an example, and a symlinked saved document stays a link', async () => {
  const example = '```markdown\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n```\n'
  const { root, model, data } = await servedFolder(indexer, {
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '**'")}\n`,
    'how.md': `# How\n\n${example}`,
    'real/rota.md': '# Rota\n\n<!-- folio view: ../tasks.csv -->\n<!-- /folio view -->\n',
    'tasks.csv': 'name\nwire\n',
  })
  fs.symlinkSync(path.join(root, 'real/rota.md'), path.join(root, 'rota.md'))
  const saved = new Saved(model, data, 0)
  saved.start()

  try {
    for (
      let tries = 0;
      !fs.readFileSync(path.join(root, 'real/rota.md'), 'utf8').includes('| wire |');
      tries++
    ) {
      assert.ok(tries < 200, 'timed out')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    await saved.settled()
    assert.equal(fs.readFileSync(path.join(root, 'how.md'), 'utf8'), `# How\n\n${example}`)
    assert.ok(fs.lstatSync(path.join(root, 'rota.md')).isSymbolicLink())
  } finally {
    model.close()
    await data.close()
  }
})

test('digest weeks are ISO weeks in summer time too; a day just over is written once more; past digests rest', async () => {
  const zone = process.env.TZ
  process.env.TZ = 'Europe/Lisbon'
  const { root, model, data } = await servedFolder(indexer, {
    'FOLIO.md': `# Digests\n\n${fence("save:\n  - where: '**'\ndigests:\n  - path: weeks/{week}.md\n    period: week\n  - path: days/{day}.md\n    period: day")}\n`,
    'days/2026-03-01.md':
      '# Digest\n\n<!-- folio view: digest -->\nlong ago\n<!-- /folio view -->\n',
    'notes/a.md': '# A\n',
  })
  let now = new Date(2026, 2, 30, 23, 59).getTime()
  const { saved, read, until } = clocked(root, new Saved(model, data, 3_600_000, () => now))

  try {
    await until(() => fs.existsSync(path.join(root, 'weeks/2026-W14.md')))
    assert.equal(fs.existsSync(path.join(root, 'weeks/2026-W13.md')), false)
    assert.match(read('days/2026-03-01.md'), /long ago/)
    assert.deepEqual(saved.problems('days/2026-03-01.md'), [])

    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const day = (at: Date) =>
      `days/${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}.md`
    now = Date.now()
    fs.writeFileSync(path.join(root, 'notes/tick.md'), '# Tick\n')
    await until(() => fs.existsSync(path.join(root, day(today))))
    const before = read(day(today))
    const tomorrow = new Date(today)
    tomorrow.setDate(tomorrow.getDate() + 1)
    now = tomorrow.getTime() + 60_000
    fs.writeFileSync(path.join(root, 'notes/late.md'), '# Late\n')
    await until(() => fs.existsSync(path.join(root, day(tomorrow))))
    await until(() => read(day(today)) !== before)
    assert.match(read(day(today)), /\[late\.md\]\(\.\.\/notes\/late\.md\)/)
  } finally {
    process.env.TZ = zone
    model.close()
    await data.close()
  }
})

test("a day digest's week is the ISO week of that day, across a whole week and a year's end", async () => {
  const { root, model, data } = await servedFolder(indexer, {
    'FOLIO.md': `# Digests\n\n${fence('digests:\n  - path: digests/{week}/{day}.md\n    period: day\n  - path: weeks/{week}.md\n    period: week')}\n`,
    'notes/a.md': '# A\n',
  })
  let now = new Date(2024, 0, 1, 12).getTime()
  const { until } = clocked(root, new Saved(model, data, 0, () => now))
  const filed: Record<string, string> = {
    '2024-01-01': '2024-W01',
    '2024-01-02': '2024-W01',
    '2024-01-03': '2024-W01',
    '2024-01-04': '2024-W01',
    '2024-01-05': '2024-W01',
    '2024-01-06': '2024-W01',
    '2024-01-07': '2024-W01',
    '2024-12-29': '2024-W52',
    '2025-12-31': '2026-W01',
    '2027-01-02': '2026-W53',
  }

  const filedAs = (day: string) =>
    fs.existsSync(path.join(root, 'digests'))
      ? fs
          .readdirSync(path.join(root, 'digests'), { recursive: true })
          .map(String)
          .filter(found => found.endsWith(`/${day}.md`))
      : []

  try {
    for (const day of Object.keys(filed)) {
      const [year, month, date] = day.split('-').map(Number)
      now = new Date(year, month - 1, date, 12).getTime()
      fs.writeFileSync(path.join(root, 'notes/a.md'), `# A\n\n${day}\n`)
      await until(() => filedAs(day).length > 0)
    }

    assert.deepEqual(
      Object.keys(filed).map(filedAs),
      Object.entries(filed).map(([day, week]) => [`${week}/${day}.md`]),
    )
    assert.deepEqual(
      ['2024-W01.md', '2024-W52.md', '2026-W01.md', '2026-W53.md'].filter(
        week => !fs.existsSync(path.join(root, 'weeks', week)),
      ),
      [],
    )
  } finally {
    model.close()
    await data.close()
  }
})

function clocked(root: string, saved: Saved) {
  saved.start()
  return {
    saved,
    read: (name: string) => fs.readFileSync(path.join(root, name), 'utf8'),
    until: async (test: () => boolean) => {
      for (let tries = 0; !test(); tries++) {
        assert.ok(tries < 200, 'timed out')
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      await saved.settled()
    },
  }
}

test('a view whose result moves with each of its own writes is stopped and reported, not rewritten forever - though each flush to disk is slow, other files keep changing, or a link to the document sits beside it', async () => {
  const { root, model, data } = await servedFolder(indexer, {
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`,
    'loop.md': LOOP,
  })
  const saved = new Saved(model, data, 0)
  saved.start()

  try {
    for (let tries = 0; saved.problems('loop.md').length === 0; tries++) {
      assert.ok(tries < 400, 'the view never stopped')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    assert.match(saved.problems('loop.md')[0].what, /changes with every write into this document/)
    const stopped = fs.readFileSync(path.join(root, 'loop.md'), 'utf8')
    await new Promise(resolve => setTimeout(resolve, 1000))
    await saved.settled()
    assert.equal(fs.readFileSync(path.join(root, 'loop.md'), 'utf8'), stopped)
  } finally {
    model.close()
    await data.close()
  }

  {
    const { root, model, data } = await servedFolder(indexer, {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`,
      'loop.md': LOOP,
    })
    fs.symlinkSync('loop.md', path.join(root, 'loop.txt'))
    const saved = new Saved(model, data, 0)
    saved.start()

    try {
      for (let tries = 0; saved.problems('loop.md').length === 0; tries++) {
        assert.ok(
          tries < 400,
          `the view never stopped: ${fs.readFileSync(path.join(root, 'loop.md'), 'utf8').match(/\| (\d+) \|/)?.[1]}`,
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      assert.match(saved.problems('loop.md')[0].what, /changes with every write into this document/)
    } finally {
      model.close()
      await data.close()
    }
  }

  {
    const { root, model, data } = await servedFolder(indexer, {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: 'v/*.md'")}\n`,
      'v/loop.md': LOOP.replace("x.path = 'loop.md'", "x.path = 'v/loop.md'"),
      'busy.md': '# Busy\n\nChange 0.\n',
      'busy.txt': '0\n',
    })
    const saved = new Saved(model, data, 0)
    let ticks = 0
    const busy = setInterval(() => {
      ticks++
      fs.writeFileSync(path.join(root, 'busy.md'), `# Busy\n\nChange ${ticks}.\n`)
      fs.writeFileSync(path.join(root, 'busy.txt'), `${ticks}\n`)
    }, 700)
    saved.start()

    try {
      for (let tries = 0; saved.problems('v/loop.md').length === 0; tries++) {
        assert.ok(
          tries < 1200,
          `the view never stopped: ${fs.readFileSync(path.join(root, 'v/loop.md'), 'utf8').match(/\| (\d+) \|/)?.[1]}`,
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      assert.match(
        saved.problems('v/loop.md')[0].what,
        /changes with every write into this document/,
      )
      const stopped = fs.readFileSync(path.join(root, 'v/loop.md'), 'utf8')
      assert.ok(Number(stopped.match(/\| (\d+) \|/)?.[1]) <= 4, stopped)
      await new Promise(resolve => setTimeout(resolve, 2000))
      assert.equal(fs.readFileSync(path.join(root, 'v/loop.md'), 'utf8'), stopped)
    } finally {
      clearInterval(busy)
      model.close()
      await data.close()
    }
  }

  {
    const { model, data } = await servedFolder(indexer, {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`,
      'loop.md': LOOP,
    })
    const probe = await fs.promises.open(path.join(model.root, 'loop.md'), 'r')
    const handles = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
    await probe.close()
    const flush = handles.sync

    handles.sync = async function (this: unknown) {
      await new Promise(resolve => setTimeout(resolve, 150))
      return flush.call(this)
    }

    const saved = new Saved(model, data, 0)
    saved.start()

    try {
      for (let tries = 0; saved.problems('loop.md').length === 0; tries++) {
        assert.ok(tries < 600, 'the view never stopped')
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      assert.match(saved.problems('loop.md')[0].what, /changes with every write into this document/)
    } finally {
      handles.sync = flush
      model.close()
      await data.close()
    }
  }
})

test('a view of a data file that keeps changing in a busy folder is rewritten each time, never stopped', async () => {
  const { model, data, saved, read, write } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
    'rota.md': '# Rota\n\n<!-- folio view: tick.csv -->\n<!-- /folio view -->\n',
    'tick.csv': 'n\n0\n',
    'busy.md': '# Busy\n',
  })
  let ticks = 0
  const busy = setInterval(() => write('busy.md', `# Busy\n\nChange ${++ticks}.\n`), 300)

  try {
    for (let n = 1; n <= 4; n++) {
      write('tick.csv', `n\n${n}\n`)

      for (let tries = 0; !read('rota.md').includes(`| ${n} |`); tries++) {
        assert.ok(tries < 400, `${n} never written: ${JSON.stringify(saved.problems('rota.md'))}`)
        await new Promise(resolve => setTimeout(resolve, 25))
      }
    }

    assert.deepEqual(saved.problems('rota.md'), [])
  } finally {
    clearInterval(busy)
    model.close()
    await data.close()
  }
})

test('two Folios serving a folder and its subfolder stop trading one view for good, and the one replaced lists it', async () => {
  const index =
    '# Index\n\n<!-- folio view: #paths -->\n<!-- /folio view -->\n\n```sql query paths\nselect path from folio.documents order by path\n```\n'
  const outer = await servedFolder(indexer, {
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '**/*.md'")}\n`,
    'sub/FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`,
    'sub/index.md': index,
    'sub/notes.md': '# Notes\n',
  })
  const store = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-saved-inner-'))
  const innerRoot = path.join(outer.root, 'sub')
  const innerModel = new Model(innerRoot, store, indexer, () => {})
  const innerData = new Data(innerRoot, store)
  innerData.useBlocks((at, text) => innerModel.blocksReady(at, text))
  innerData.useDocuments(documentsOf(innerModel))
  await innerModel.start()
  const outerSaved = new Saved(outer.model, outer.data, 0)
  const innerSaved = new Saved(innerModel, innerData, 0)
  const file = path.join(innerRoot, 'index.md')
  const clock = Date.now
  let last = fs.readFileSync(file, 'utf8')
  let writes = 0
  const watching = setInterval(() => {
    const now = fs.readFileSync(file, 'utf8')
    writes += now === last ? 0 : 1
    last = now
  }, 10)
  outerSaved.start()
  innerSaved.start()
  const listed = () =>
    [...outerSaved.problems('sub/index.md'), ...innerSaved.problems('index.md')].filter(
      ({ what }) => /Another program keeps replacing the view #paths/.test(what),
    )

  try {
    for (let tries = 0; listed().length === 0; tries++) {
      assert.ok(tries < 1200, `never stopped after ${writes} writes`)
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    const stopped = fs.readFileSync(file, 'utf8')
    await new Promise(resolve => setTimeout(resolve, 3000))
    assert.equal(fs.readFileSync(file, 'utf8'), stopped)
    assert.ok(writes <= 8, `${writes} writes`)

    const settled = writes
    Date.now = () => clock() + 60_000

    for (const step of [1, 2, 3, 4]) {
      fs.writeFileSync(path.join(innerRoot, 'notes.md'), `# Notes\n\n${step}\n`)
      await new Promise(resolve => setTimeout(resolve, 500))
    }

    assert.equal(writes, settled)
  } finally {
    Date.now = clock
    clearInterval(watching)
    outer.model.close()
    await outer.data.close()
    innerModel.close()
    await innerData.close()
  }
})

test('a view stopped for moving with its own writes is written again once its query no longer reads the document', async () => {
  const { root, model, data } = await servedFolder(indexer, {
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`,
    'loop.md': LOOP,
  })
  const saved = new Saved(model, data, 0)
  const file = path.join(root, 'loop.md')
  saved.start()

  try {
    for (let tries = 0; saved.problems('loop.md').length === 0; tries++) {
      assert.ok(tries < 400, 'the view never stopped')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    fs.writeFileSync(
      file,
      fs.readFileSync(file, 'utf8').replace(/select coalesce.*$/m, 'select 41 + 1 as n'),
    )

    for (let tries = 0; !fs.readFileSync(file, 'utf8').includes('| 42 |'); tries++) {
      assert.ok(tries < 400, JSON.stringify(saved.problems('loop.md')))
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    await saved.settled()
    assert.deepEqual(saved.problems('loop.md'), [])
  } finally {
    model.close()
    await data.close()
  }
})

test('a region is found where the page reads one: never inside code, always outside it, in any line ending', async () => {
  const tabbed = '# Code\n\n```\n\t```\n<!-- folio view: t.csv -->\n<!-- /folio view -->\n```\n'
  const ticked = '# Ticked\n\n```a`b\n\n<!-- folio view: t.csv -->\n<!-- /folio view -->\n'
  const returns =
    '# Returns\r\rBy hand.\r\r<!-- folio view: t.csv -->\r<!-- /folio view -->\r\rAfter.\r'
  const { model, data, saved, read, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: 'v/*.md'")}\n`,
    'v/tabbed.md': tabbed,
    'v/ticked.md': ticked,
    'v/returns.md': returns,
    'v/t.csv': 'name\nwire\n',
  })

  try {
    await until(
      () => read('v/ticked.md').includes('| wire |') && read('v/returns.md').includes('| wire |'),
    )
    assert.equal(read('v/tabbed.md'), tabbed)
    assert.equal(
      read('v/ticked.md'),
      ticked.replace('t.csv -->\n', 't.csv -->\n\n| name |\n| --- |\n| wire |\n\n'),
    )
    assert.equal(
      read('v/returns.md'),
      returns.replace('t.csv -->\r', 't.csv -->\r\r| name |\r| --- |\r| wire |\r\r'),
    )

    for (const name of ['v/tabbed.md', 'v/ticked.md', 'v/returns.md']) {
      assert.deepEqual(saved.problems(name), [])
    }
  } finally {
    model.close()
    await data.close()
  }
})

test("a result holding a view's own markers, a fence, a marker across a line separator or an opening HTML comment is written escaped, stays inside its region, and the file never grows", async () => {
  const doc = [
    '# Odd',
    '',
    '<!-- folio view: odd.json#close -->',
    '<!-- /folio view -->',
    '',
    '<!-- folio view: odd.json#fence -->',
    '<!-- /folio view -->',
    '',
    'Tail.',
    '',
  ].join('\n')
  const { root, model, data, saved, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: odd.md')}\n`,
    'odd.md': doc,
    'odd.json': JSON.stringify({
      close: '<!-- /folio view -->',
      fence: '```\n<!-- folio view: odd.json#close -->',
    }),
  })

  try {
    await until(() => read('odd.md').includes('Tail.') && read('odd.md') !== doc)
    const written = read('odd.md')
    assert.equal(
      written,
      doc
        .replace('#close -->\n', '#close -->\n\n\\<!-- /folio view -->\n\n')
        .replace('#fence -->\n', '#fence -->\n\n\\```\n\\<!-- folio view: odd.json#close -->\n\n'),
    )

    for (const name of ['one.md', 'two.md', 'three.md']) {
      write(name, `# ${name}\n`)
      await until(() => model.hashOf(name) !== undefined)
    }

    assert.equal(read('odd.md'), written)
    assert.deepEqual(saved.problems('odd.md'), [])
    assert.ok(fs.statSync(path.join(root, 'odd.md')).size === Buffer.byteLength(written))
  } finally {
    model.close()
    await data.close()
  }

  {
    const doc =
      '# Odd\n\n<!-- folio view: odd.json#separated -->\n<!-- /folio view -->\n\n<!-- folio view: odd.json#comment -->\n<!-- /folio view -->\n\nTail.\n'
    const { model, data, saved, read, write, until } = await served({
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: odd.md')}\n`,
      'odd.md': doc,
      'odd.json': JSON.stringify({
        separated: '<!-- folio view: a\u2028b -->',
        comment: '<!-- a note left open',
      }),
    })

    try {
      await until(() => read('odd.md') !== doc)
      const written = read('odd.md')
      assert.equal(
        written,
        doc
          .replace('#separated -->\n', '#separated -->\n\n\\<!-- folio view: a\u2028b -->\n\n')
          .replace('#comment -->\n', '#comment -->\n\n\\<!-- a note left open\n\n'),
      )

      for (const name of ['one.md', 'two.md']) {
        write(name, `# ${name}\n`)
        await until(() => model.hashOf(name) !== undefined)
      }

      assert.equal(read('odd.md'), written)
      assert.deepEqual(saved.problems('odd.md'), [])
    } finally {
      model.close()
      await data.close()
    }
  }
})

test('a file another program is still writing is written only once it is done, never cut short', async () => {
  const { root, model, data, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
    'rota.md': PLAN,
    'tasks.csv': 'name,size,done\nwire,3,false\n',
  })
  const long = Array.from({ length: 60 }, (_, at) => `Line ${at} written slowly by hand.`).join(
    '\n',
  )
  const typed = `${PLAN}\n${long}\n`

  try {
    await until(() => read('rota.md').includes('| wire | 3 |'))
    const writer = spawn(process.execPath, [
      '-e',
      `const fs = require("node:fs");
       const text = process.argv[1];
       const handle = fs.openSync(process.argv[2], "w");
       const pieces = text.match(/[\\s\\S]{1,400}/g);
       let at = 0;
       const next = () => {
         if (at === pieces.length) { fs.closeSync(handle); return; }
         fs.writeSync(handle, pieces[at++]);
         setTimeout(next, 150);
       };
       next();`,
      typed,
      path.join(root, 'rota.md'),
    ])
    await new Promise(resolve => setTimeout(resolve, 200))
    write('tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\n')
    await new Promise(resolve => writer.once('exit', resolve))
    await until(() => read('rota.md').includes('| seal | 1 |'))

    assert.equal(
      read('rota.md'),
      typed.replace(
        '<!-- folio view: #open -->\n',
        '<!-- folio view: #open -->\n\n| name | size |\n| --- | --- |\n| seal | 1 |\n| wire | 3 |\n\n',
      ),
    )
  } finally {
    model.close()
    await data.close()
  }
})

test("a write keeps the bytes outside the region, the file's mode and owner", async () => {
  const odd = Buffer.concat([
    Buffer.from('# Rota\n\nLatin-1 by hand: caf'),
    Buffer.from([0xe9, 0xff, 0xfe]),
    Buffer.from('.\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n\nAfter: '),
    Buffer.from([0x80, 0x81]),
    Buffer.from('\n'),
  ])
  const { root, model, data, read, until } = await servedFolder(
    indexer,
    {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`,
      'private.md': '# Private\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
      'script.md': '# Script\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
      'tasks.csv': 'name\nwire\n',
    },
    at => {
      fs.writeFileSync(path.join(at, 'odd.md'), odd)
      fs.chmodSync(path.join(at, 'private.md'), 0o600)
      fs.chmodSync(path.join(at, 'script.md'), 0o755)

      if (ROOT) {
        fs.chownSync(path.join(at, 'private.md'), 4321, 4321)
      }
    },
  ).then(({ root, model, data }) => {
    const saved = new Saved(model, data, 0)
    saved.start()
    return { ...clocked(root, saved), root, model, data }
  })

  try {
    for (const name of ['odd.md', 'private.md', 'script.md']) {
      await until(() => read(name).includes('| wire |'))
    }

    const bytes = fs.readFileSync(path.join(root, 'odd.md'))
    assert.equal(
      bytes.subarray(0, bytes.indexOf('<!--')).compare(odd.subarray(0, odd.indexOf('<!--'))),
      0,
    )
    assert.deepEqual([...bytes.subarray(bytes.indexOf('After: ') + 7)], [0x80, 0x81, 0x0a])

    const mode = (name: string) => (fs.statSync(path.join(root, name)).mode & 0o777).toString(8)
    assert.equal(mode('private.md'), '600')
    assert.equal(mode('script.md'), '755')
    assert.equal(fs.statSync(path.join(root, 'private.md')).uid, ROOT ? 4321 : process.getuid?.())
  } finally {
    model.close()
    await data.close()
  }
})

test('a document with another hard link, or an owner Folio cannot give a new file, is left as it is and listed', async () => {
  const view = '# Linked\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n'
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-saved-linked-'))
  const { root, model, data } = await servedFolder(
    indexer,
    {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`,
      'inside.md': view,
      'outside.md': view,
      'owned.md': view,
      'plain.md': view,
      'tasks.csv': 'name\nwire\n',
    },
    at => {
      fs.linkSync(path.join(at, 'inside.md'), path.join(at, 'inside.keep'))
      fs.linkSync(path.join(at, 'outside.md'), path.join(outside, 'outside.md'))

      if (ROOT) {
        fs.chownSync(path.join(at, 'owned.md'), 4321, 4321)
      }
    },
  )
  const probe = await fs.promises.open(path.join(root, 'plain.md'), 'r')
  const handles = Object.getPrototypeOf(probe) as {
    chown: (uid: number, gid: number) => Promise<void>
  }
  await probe.close()
  const chown = handles.chown
  handles.chown = () =>
    Promise.reject(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }))
  const { saved, read, until } = clocked(root, savedOf(model, data))
  const left = ['inside.md', 'outside.md', ...(ROOT ? ['owned.md'] : [])]

  try {
    await until(
      () =>
        read('plain.md').includes('| wire |') &&
        left.every(name => saved.problems(name).length > 0),
    )

    for (const name of left) {
      assert.equal(read(name), view)
    }

    assert.equal(fs.readFileSync(path.join(root, 'inside.keep'), 'utf8'), view)
    assert.equal(fs.readFileSync(path.join(outside, 'outside.md'), 'utf8'), view)
    assert.equal(fs.statSync(path.join(root, 'inside.md')).nlink, 2)
    assert.deepEqual(
      (await healthOf(model, data).state()).problems
        .filter(({ kind }) => kind === 'view')
        .map(({ path: at, line, what }) => `${at}:${line} ${what}`)
        .sort(),
      [
        'inside.md:3 The views are not written into this document: it has another hard link.',
        'outside.md:3 The views are not written into this document: it has another hard link.',
        ...(ROOT
          ? [
              'owned.md:3 The views are not written into this document: Folio cannot give a new file its owner.',
            ]
          : []),
      ],
    )
    assert.deepEqual(
      fs.readdirSync(root).filter(name => name.endsWith('.folio')),
      [],
    )
  } finally {
    handles.chown = chown
    model.close()
    await data.close()
  }
})

test("a copy of a private document is readable by Folio's user alone from the moment it holds the text", async () => {
  const { root, model, data, read, until } = await servedFolder(
    indexer,
    {
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: secret.md')}\n`,
      'secret.md': '# Secret\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
      'tasks.csv': 'name\nwire\n',
    },
    at => fs.chmodSync(path.join(at, 'secret.md'), 0o600),
  ).then(({ root, model, data }) => ({
    ...clocked(root, new Saved(model, data, 0)),
    root,
    model,
    data,
  }))
  const probe = await fs.promises.open(path.join(root, 'secret.md'), 'r')
  const handles = Object.getPrototypeOf(probe) as {
    writeFile: (...all: unknown[]) => Promise<void>
  }
  await probe.close()
  const writeFile = handles.writeFile
  const modes: number[] = []

  handles.writeFile = async function (this: unknown, ...all: unknown[]) {
    await writeFile.apply(this, all)

    for (const name of fs.readdirSync(root).filter(found => found.endsWith('.folio'))) {
      modes.push(fs.statSync(path.join(root, name)).mode & 0o777)
    }
  }

  const mask = process.umask(0o022)

  try {
    await until(() => read('secret.md').includes('| wire |'))
    assert.ok(modes.length > 0, 'a copy was written')
    assert.deepEqual(
      modes.filter(mode => (mode & 0o077) !== 0),
      [],
    )
  } finally {
    process.umask(mask)
    handles.writeFile = writeFile
    model.close()
    await data.close()
  }
})

test('a save renamed over the document while Folio prepares its text is kept, and the view is written on top', async () => {
  const doc = '# Rota\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n'
  const theirs =
    '# Rota\n\nSaved by an editor.\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n'

  for (const moment of ['writeFile', 'sync'] as const) {
    const { root, model, data, read, write, until } = await served({
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
      'rota.md': doc,
      'tasks.csv': 'name\nwire\n',
    })
    const probe = await fs.promises.open(path.join(root, 'rota.md'), 'r')
    const handles = Object.getPrototypeOf(probe) as Record<
      typeof moment,
      (...all: unknown[]) => Promise<void>
    >
    await probe.close()
    const original = handles[moment]
    let saved = false

    try {
      await until(() => read('rota.md').includes('| wire |'))

      handles[moment] = async function (this: unknown, ...all: unknown[]) {
        await original.apply(this, all)

        if (!saved) {
          saved = true
          const temporary = path.join(root, 'rota.md.tmp')
          fs.writeFileSync(temporary, theirs)
          fs.renameSync(temporary, path.join(root, 'rota.md'))
        }
      }

      write('tasks.csv', 'name\nseal\n')
      await until(() => saved && read('rota.md').includes('| seal |'))
      assert.equal(
        read('rota.md'),
        theirs.replace(
          '<!-- folio view: tasks.csv -->\n',
          '<!-- folio view: tasks.csv -->\n\n| name |\n| --- |\n| seal |\n\n',
        ),
        `saved at ${moment}`,
      )
    } finally {
      handles[moment] = original
      model.close()
      await data.close()
    }
  }
})

test('a program writing the document in place as Folio swaps in its view keeps exactly what it wrote', async () => {
  const doc = '# Rota\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n'
  const theirs = '# Rota\n\nRewritten in place by another program.\n'
  const programs = [
    { flags: 'w', pieces: [theirs], kept: () => theirs },
    { flags: 'a', pieces: ['Appended.\n'], kept: (before: string) => `${before}Appended.\n` },
    { flags: 'w', pieces: [theirs.slice(0, 20), theirs.slice(20)], kept: () => theirs },
  ]

  for (const { flags, pieces, kept } of programs) {
    const { root, model, data, read, write, until } = await served({
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
      'rota.md': doc,
      'tasks.csv': 'name\nwire\n',
    })
    const file = path.join(root, 'rota.md')
    const opened = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'folio-saved-opened-')),
      'opened',
    )
    const rename = fs.renameSync
    let before: string | undefined

    try {
      await until(() => read('rota.md').includes('| wire |'))

      fs.renameSync = (from, to) => {
        if (before === undefined && String(from).endsWith('.folio') && String(to) === file) {
          before = fs.readFileSync(file, 'utf8')
          spawn(process.execPath, [
            '-e',
            `const fs = require("node:fs");
             const [file, opened, pieces, flags] = process.argv.slice(1);
             const handle = fs.openSync(file, flags);
             fs.writeFileSync(opened, "");
             const parts = JSON.parse(pieces);
             let at = 0;
             const next = () => {
               if (at === parts.length) { fs.closeSync(handle); return; }
               fs.writeSync(handle, parts[at++]);
               setTimeout(next, 300);
             };
             setTimeout(next, 50);`,
            file,
            opened,
            JSON.stringify(pieces),
            flags,
          ])

          for (const until = Date.now() + 5000; !fs.existsSync(opened) && Date.now() < until; ) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
          }
        }

        rename(from, to)
      }

      write('tasks.csv', 'name\nseal\n')
      await until(() => before !== undefined && read('rota.md') === kept(before))
      assert.deepEqual(
        fs.readdirSync(root).filter(name => name.endsWith('.folio')),
        [],
      )
    } finally {
      fs.renameSync = rename
      model.close()
      await data.close()
    }
  }
})

test("a file written at a digest's path while Folio creates the digest there is kept as written", async () => {
  const { root, model, data } = await servedFolder(indexer, {
    'FOLIO.md': `# Saved\n\n${fence('digests:\n  - path: today.md\n    period: day')}\n`,
    'notes.md': '# Notes\n',
  })
  const probe = await fs.promises.open(path.join(root, 'notes.md'), 'r')
  const handles = Object.getPrototypeOf(probe) as {
    writeFile: (...all: unknown[]) => Promise<void>
  }
  await probe.close()
  const writeFile = handles.writeFile
  const open = fs.promises.open
  const copies = new WeakSet<object>()
  const mine = '# Mine\n\nWritten here first.\n'
  let created = false
  fs.promises.open = (async (at: fs.PathLike, ...rest: unknown[]) => {
    const handle = await (open as (...all: unknown[]) => Promise<fs.promises.FileHandle>)(
      at,
      ...rest,
    )

    if (path.dirname(String(at)) === root && String(at).endsWith('.folio')) {
      copies.add(handle)
    }

    return handle
  }) as typeof fs.promises.open

  handles.writeFile = async function (this: object, ...all: unknown[]) {
    if (!created && copies.has(this)) {
      created = true
      fs.writeFileSync(path.join(root, 'today.md'), mine)
    }

    return writeFile.apply(this, all)
  }

  const { saved, read, until } = clocked(root, new Saved(model, data, 0))

  try {
    await until(() => created)
    await saved.settled()
    await new Promise(resolve => setTimeout(resolve, 300))
    await saved.settled()
    assert.equal(read('today.md'), mine)
    assert.deepEqual(
      fs.readdirSync(root).filter(name => name.endsWith('.folio')),
      [],
    )
  } finally {
    fs.promises.open = open
    handles.writeFile = writeFile
    model.close()
    await data.close()
  }
})

test('nothing outside the folder is written through a digest or document that links out', async () => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'folio-saved-outside-'))
  const theirs = '# Theirs\n\n<!-- folio view: digest -->\n<!-- /folio view -->\n'
  fs.writeFileSync(path.join(outside, 'today.md'), theirs)
  fs.writeFileSync(path.join(outside, 'doc.md'), theirs.replace('digest', 'tasks.csv'))
  const { root, model, data } = await servedFolder(
    indexer,
    {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '**'\ndigests:\n  - path: today.md\n    period: day")}\n`,
      'tasks.csv': 'name\nwire\n',
    },
    at => {
      fs.symlinkSync(path.join(outside, 'today.md'), path.join(at, 'today.md'))
      fs.symlinkSync(path.join(outside, 'doc.md'), path.join(at, 'doc.md'))
    },
  )
  const { saved, until } = clocked(root, new Saved(model, data, 0))

  try {
    await until(() => saved.problems('FOLIO.md').length > 0)
    assert.match(
      saved.problems('FOLIO.md')[0].what,
      /today\.md is not written: its path is a link that leads nowhere inside/,
    )
    assert.equal(fs.readFileSync(path.join(outside, 'today.md'), 'utf8'), theirs)
    assert.equal(
      fs.readFileSync(path.join(outside, 'doc.md'), 'utf8'),
      theirs.replace('digest', 'tasks.csv'),
    )
    assert.deepEqual(fs.readdirSync(outside).sort(), ['doc.md', 'today.md'])
  } finally {
    model.close()
    await data.close()
  }
})

test("a stocktake reading the folder's documents ends complete after fifty parts arrive in quick succession", async () => {
  const stocktake = [
    '# Stocktake',
    '',
    '<!-- folio view: #open -->',
    '<!-- /folio view -->',
    '',
    '```sql query open',
    'select count(*) as parts from kind.part p',
    '```',
    '',
  ].join('\n')
  const { model, data, saved, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: stocktake.md\nkinds:\n  part:\n    where: parts/*.md')}\n`,
    'stocktake.md': stocktake,
    'parts/gear-0.md': '# gear-0\n',
  })

  try {
    await until(() => read('stocktake.md').includes('| 1 |'))

    for (let at = 1; at < 50; at++) {
      write(`parts/gear-${at}.md`, `# gear-${at}\n`)
      await new Promise(resolve => setTimeout(resolve, 150))
    }

    await until(() => read('stocktake.md').includes('| 50 |'))
    assert.deepEqual(saved.problems('stocktake.md'), [])
  } finally {
    model.close()
    await data.close()
  }
})

test('a file turned to CRLF is no hand edit and its region is written in CRLF; a carriage return inside a result is a line break written once', async () => {
  const { model, data, saved, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
    'rota.md': PLAN,
    'tasks.csv': 'name,size,done\nwire,3,false\n',
  })

  try {
    await until(() => read('rota.md').includes('| wire | 3 |'))
    write('rota.md', read('rota.md').replaceAll('\n', '\r\n'))
    await until(() => model.hashOf('rota.md') !== undefined && read('rota.md').includes('\r\n'))
    await new Promise(resolve => setTimeout(resolve, 1500))
    await saved.settled()
    assert.deepEqual(saved.problems('rota.md'), [])

    write('tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\n')
    await until(() => read('rota.md').includes('| seal | 1 |'))
    assert.doesNotMatch(read('rota.md'), /[^\r]\n/)
    assert.deepEqual(saved.problems('rota.md'), [])
  } finally {
    model.close()
    await data.close()
  }

  {
    const doc =
      '# Odd\n\n<!-- folio view: odd.json#crlf -->\n<!-- /folio view -->\n\n<!-- folio view: odd.json#cr -->\n<!-- /folio view -->\n'
    const { root, model, data, saved, read, write, until } = await served({
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: odd.md')}\n`,
      'odd.md': doc,
      'odd.json': JSON.stringify({ crlf: 'first\r\nsecond', cr: 'x\r```' }),
    })

    try {
      await until(() => read('odd.md') !== doc)
      const written = read('odd.md')
      assert.equal(
        written,
        doc
          .replace('#crlf -->\n', '#crlf -->\n\nfirst\nsecond\n\n')
          .replace('#cr -->\n', '#cr -->\n\nx\n\\```\n\n'),
      )
      const { mtimeMs } = fs.statSync(path.join(root, 'odd.md'))

      write('other.md', '# Other\n')
      await until(() => model.hashOf('other.md') !== undefined)
      await new Promise(resolve => setTimeout(resolve, 1500))
      await saved.settled()
      assert.equal(fs.statSync(path.join(root, 'odd.md')).mtimeMs, mtimeMs, 'not written again')
      assert.deepEqual(saved.problems('odd.md'), [])
    } finally {
      model.close()
      await data.close()
    }
  }
})

test('a Folio killed at any moment of a write leaves the document whole and no copy in the folder, and keeps an edit made since', async () => {
  const doc =
    '# Rota\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n\nLast line, kept by hand.\n'
  const filled = (text: string) =>
    text.includes('| wire |')
      ? text
      : text.replace(
          '<!-- folio view: tasks.csv -->\n',
          '<!-- folio view: tasks.csv -->\n\n| name |\n| --- |\n| wire |\n\n',
        )
  const appended = 'Appended by another program.\n'

  for (const at of [undefined, 'swapped', 'edited']) {
    for (const trimmed of [false, true]) {
      const { root, store, model, data } = await servedFolder(
        indexer,
        {
          'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
          'rota.md': doc,
          'tasks.csv': 'name\nwire\n',
        },
        folder => fs.chmodSync(path.join(folder, 'rota.md'), 0o600),
      )
      model.close()
      await data.close()
      assert.equal(await killedWhileWriting(root, store, ...(at ? [at] : [])), 'SIGKILL')
      const file = path.join(root, 'rota.md')
      const copies = () => fs.readdirSync(root).filter(name => name.endsWith('.folio'))
      const killed = fs.readFileSync(file, 'utf8')
      assert.ok(copies().length > 0, 'the killed Folio left its copies')
      assert.ok(killed === doc || killed === filled(doc), `whole: ${JSON.stringify(killed)}`)

      for (const name of copies()) {
        assert.equal(fs.statSync(path.join(root, name)).mode & 0o077, 0, `${name} is private`)
      }

      if (trimmed) {
        fs.writeFileSync(file, killed.replace('Last line, kept by hand.\n', ''))
      }

      const kept = trimmed
        ? killed.replace('Last line, kept by hand.\n', '')
        : at === 'edited'
          ? `${doc}${appended}`
          : killed
      const { read, until, close } = await restarted(root, store)

      try {
        await until(() => read('rota.md') === filled(kept))
        assert.deepEqual(copies(), [])
      } finally {
        await close()
      }
    }
  }
})

test('an empty region that cannot be written is left empty, a marker after a BOM works, and no digest goes into a dot-folder', async () => {
  const { root, model, data, read, until } = await servedFolder(indexer, {
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'\ndigests:\n  - path: .digests/{day}.md\n    period: day")}\n`,
    'rota.md':
      '# Rota\n\n<!-- folio view: missing.csv -->\n<!-- /folio view -->\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
    'first.md': '\uFEFF<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
    'tasks.csv': 'name\nwire\n',
  }).then(({ root, model, data }) => ({
    ...clocked(root, new Saved(model, data, 0)),
    root,
    model,
    data,
  }))

  try {
    await until(() => read('rota.md').includes('| wire |') && read('first.md').includes('| wire |'))
    assert.match(read('rota.md'), /<!-- folio view: missing\.csv -->\n<!-- \/folio view -->\n/)
    assert.ok(read('first.md').startsWith('\uFEFF<!-- folio view: tasks.csv -->\n\n| name |'))
    assert.equal(fs.existsSync(path.join(root, '.digests')), false)
    const problems = (await healthOf(model, data).state()).problems.map(({ what }) => what)
    assert.ok(
      problems.some(what => /never under a dot-name/.test(what)),
      problems.join('\n'),
    )
  } finally {
    model.close()
    await data.close()
  }
})

test("a change beside or under a view is no echo of Folio's own write: a data file changing beside a view of the documents, or a change landing while Folio checks for writers", async () => {
  const doc = [
    '# Status',
    '',
    '<!-- folio view: #status -->',
    '<!-- /folio view -->',
    '',
    '```sql query status',
    "select (select count(*) from folio.documents d) * 1000 + (select max(n) from 'tick.csv' t) as total",
    '```',
    '',
  ].join('\n')
  const { root, model, data } = await servedFolder(indexer, {
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: status.md')}\n`,
    'status.md': doc,
    'tick.csv': 'n\n0\n',
  })
  const saved = new Saved(model, data, 0)
  const read = () => fs.readFileSync(path.join(root, 'status.md'), 'utf8')
  saved.start()

  try {
    for (let tries = 0; !read().includes('| 2000 |'); tries++) {
      assert.ok(tries < 200, 'timed out')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    for (let at = 1; at <= 12; at++) {
      fs.writeFileSync(path.join(root, 'tick.csv'), `n\n${at}\n`)
      await new Promise(resolve => setTimeout(resolve, 120))
    }

    await new Promise(resolve => setTimeout(resolve, 800))
    await saved.settled()
    assert.match(read(), /\| 2012 \|/)
    assert.deepEqual(saved.problems('status.md'), [])
  } finally {
    model.close()
    await data.close()
  }

  {
    const doc = [
      '# Status',
      '',
      '<!-- folio view: #status -->',
      '<!-- /folio view -->',
      '',
      '```sql query status',
      "select (select count(*) from folio.documents d) * 1000 + (select max(n) from 'tick.csv' t) as total",
      '```',
      '',
    ].join('\n')
    const { root, model, data } = await servedFolder(indexer, {
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: status.md')}\n`,
      'status.md': doc,
      'tick.csv': 'n\n0\n',
    })
    const readdir = fs.readdirSync
    let ticks = 0
    // Another program saves the CSV while each write's scan for writers runs, as on a busy host.
    fs.readdirSync = ((at: fs.PathLike, ...rest: unknown[]) => {
      if (String(at) === '/proc' && ticks < 12) {
        ticks++
        fs.writeFileSync(path.join(root, 'tick.csv'), `n\n${ticks}\n`)
      }

      return (readdir as (...all: unknown[]) => unknown)(at, ...rest)
    }) as typeof fs.readdirSync
    const saved = new Saved(model, data, 0, Date.now, onThisThread)
    const read = () => fs.readFileSync(path.join(root, 'status.md'), 'utf8')
    saved.start()

    try {
      for (let tries = 0; !read().includes('| 2012 |'); tries++) {
        assert.ok(
          tries < 400,
          `stopped at ${read().match(/\| (\d+) \|/)?.[1]}: ${JSON.stringify(saved.problems('status.md'))}`,
        )
        await new Promise(resolve => setTimeout(resolve, 25))
      }

      await saved.settled()
      assert.deepEqual(saved.problems('status.md'), [])
    } finally {
      fs.readdirSync = readdir
      model.close()
      await data.close()
    }
  }
})

test('a program holding a file open to append is waited for, even when Folio wrote the file last, and on a kernel naming no inode', async () => {
  const { root, model, data, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
    'rota.md': PLAN,
    'tasks.csv': 'name,size,done\nwire,3,false\n',
  })

  try {
    await until(() => read('rota.md').includes('| wire | 3 |'))
    const writer = spawn(process.execPath, [
      '-e',
      `const fs = require("node:fs");
       const handle = fs.openSync(process.argv[1], "a");
       setTimeout(() => { fs.writeSync(handle, "Appended late.\\n"); fs.closeSync(handle); }, 2500);`,
      path.join(root, 'rota.md'),
    ])
    await new Promise(resolve => setTimeout(resolve, 300))
    write('tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\n')
    await new Promise(resolve => writer.once('exit', resolve))
    await until(() => read('rota.md').includes('| seal | 1 |'))
    assert.match(read('rota.md'), /Appended late\.\n$/)
  } finally {
    model.close()
    await data.close()
  }

  {
    const { root, model, data, read, write, until } = await served(
      {
        'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
        'rota.md': PLAN,
        'tasks.csv': 'name,size,done\nwire,3,false\n',
      },
      onThisThread,
    )
    const file = path.join(root, 'rota.md')

    try {
      await until(() => read('rota.md').includes('| wire | 3 |'))
      const started = Date.now()
      const writer = spawn(process.execPath, [
        '-e',
        `const fs = require("node:fs");
       const handle = fs.openSync(process.argv[1], "a");
       setTimeout(() => { fs.writeSync(handle, "Appended late.\\n"); fs.closeSync(handle); }, 2500);`,
        file,
      ])
      const restore = rewritingFdinfo([[writer.pid, file]], info => info.replace(/^ino:.*\n/m, ''))

      try {
        await new Promise(resolve => setTimeout(resolve, 300))
        write('tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\n')
        await until(() => read('rota.md').includes('| seal | 1 |'))
        assert.ok(Date.now() - started >= 2500, `written ${Date.now() - started} ms in, while held`)
        assert.match(read('rota.md'), /Appended late\.\n/)
      } finally {
        restore()
        writer.kill()
      }
    } finally {
      model.close()
      await data.close()
    }
  }
})

test("a program writing another file that shares the document's inode number holds no write", async () => {
  const { root, model, data, read, write, until } = await served(
    {
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
      'rota.md': PLAN,
      'tasks.csv': 'name,size,done\nwire,3,false\n',
    },
    onThisThread,
  )
  const others = [
    path.join(fs.mkdtempSync('/dev/shm/folio-'), 'log'),
    path.join(root, 'beside.log'),
  ]
  const writers = others.map(other =>
    spawn(process.execPath, [
      '-e',
      `require("node:fs").openSync(process.argv[1], "w"); setTimeout(() => {}, 6000);`,
      other,
    ]),
  )
  // Inode numbers repeat across filesystems and across btrfs subvolumes of one; each writer's is made to collide.
  const restore = rewritingFdinfo(
    writers.map((writer, n) => [writer.pid, others[n]]),
    info => info.replace(/^ino:.*$/m, `ino:\t${fs.statSync(path.join(root, 'rota.md')).ino}`),
  )

  try {
    await until(() => read('rota.md').includes('| wire | 3 |'))
    await new Promise(resolve => setTimeout(resolve, 300))
    write('tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\n')
    await until(() => read('rota.md').includes('| seal | 1 |'))
    assert.deepEqual(
      writers.map(writer => writer.exitCode),
      [null, null],
    )
  } finally {
    restore()

    for (const writer of writers) {
      writer.kill()
    }

    model.close()
    await data.close()
    fs.rmSync(path.dirname(others[0]), { recursive: true, force: true })
  }
})

test('a file dated in the future is still written; a document Folio cannot write, or a digest it cannot create, is reported without stopping the others', async () => {
  const { root, model, data, saved, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '*.md'")}\n`,
    'ahead.md': '# Ahead\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
    'locked.md': '# Locked\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
    'z-after.md': '# After\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
    [`${'n'.repeat(230)}.md`]: '# Long\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
    'tasks.csv': 'name\nwire\n',
  })
  const later = new Date(Date.now() + 86_400_000)
  const rename = fs.renameSync

  try {
    await until(() => read('z-after.md').includes('| wire |'))
    assert.match(read(`${'n'.repeat(230)}.md`), /\| wire \|/)
    fs.utimesSync(path.join(root, 'ahead.md'), later, later)

    fs.renameSync = (from, to) => {
      if (String(to).endsWith('locked.md')) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }

      rename(from, to)
    }

    write('tasks.csv', 'name\nseal\n')
    await until(
      () => read('ahead.md').includes('| seal |') && read('z-after.md').includes('| seal |'),
    )
    assert.match(read('locked.md'), /\| wire \|/)
    assert.match(
      saved.problems('locked.md')[0]?.what ?? '',
      /cannot be written into this document: EACCES/,
    )
    assert.deepEqual(
      fs.readdirSync(root).filter(name => name.endsWith('.folio')),
      [],
      'the copy of the document Folio could not write is gone',
    )
  } finally {
    fs.renameSync = rename
    model.close()
    await data.close()
  }

  {
    const { root, model, data } = await servedFolder(indexer, {
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md\ndigests:\n  - path: notes.txt/{day}.md\n    period: day\n  - path: taken.md\n    period: day')}\n`,
      'notes.txt': "a plain file where the digest's folder would be\n",
      'taken.md/kept.txt': 'a folder where the digest would be\n',
      'rota.md': '# Rota\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
      'tasks.csv': 'name\nwire\n',
    })
    const { saved, read, until } = clocked(root, new Saved(model, data, 0))

    try {
      await until(() => read('rota.md').includes('| wire |'))
      await until(() => saved.problems('FOLIO.md').length === 2)
      assert.deepEqual(
        saved.problems('FOLIO.md').map(({ what }) => what.replace(/\d{4}-\d\d-\d\d/, 'DAY')),
        [
          'The digest notes.txt/DAY.md cannot be created: EEXIST.',
          'The digest taken.md cannot be created: EISDIR.',
        ],
      )
    } finally {
      model.close()
      await data.close()
    }
  }
})

test('a view is worked out as soon as the change it shows is heard', async () => {
  const checked: number[] = []
  const { model, data, read, write, until } = await served(
    {
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
      'rota.md': PLAN,
      'tasks.csv': 'name,size,done\nwire,3,false\n',
    },
    () => {
      checked.push(Date.now())
      return Promise.resolve(false)
    },
  )
  const heard: number[] = []
  model.listenFolders(() => heard.push(Date.now()))

  try {
    await until(() => read('rota.md').includes('| wire | 3 |'))
    await new Promise(resolve => setTimeout(resolve, 300))
    const saved = Date.now()
    write('tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\n')
    await until(() => read('rota.md').includes('| seal | 1 |'))
    const waited =
      (checked.find(at => at >= saved) ?? Number.NaN) -
      (heard.find(at => at >= saved) ?? Number.NaN)
    assert.ok(waited < 80, `the view was ready to write ${waited} ms after its change was heard`)
  } finally {
    model.close()
    await data.close()
  }
})

test("a slow flush to disk never holds Folio's thread while a view is written", async () => {
  const { model, data, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: rota.md')}\n`,
    'rota.md': PLAN,
    'tasks.csv': 'name,size,done\nwire,3,false\n',
  })
  const probe = await fs.promises.open(path.join(model.root, 'rota.md'), 'r')
  const handles = Object.getPrototypeOf(probe) as { sync: () => Promise<void> }
  await probe.close()
  const flush = handles.sync
  const flushSync = fs.fsyncSync
  let longest = 0
  let last = performance.now()
  const ticks = setInterval(() => {
    longest = Math.max(longest, performance.now() - last)
    last = performance.now()
  }, 5)

  try {
    await until(() => read('rota.md').includes('| wire | 3 |'))

    handles.sync = async function (this: unknown) {
      await new Promise(resolve => setTimeout(resolve, 300))
      return flush.call(this)
    }

    fs.fsyncSync = descriptor => {
      for (const until = performance.now() + 300; performance.now() < until; ) {}
      flushSync(descriptor)
    }

    last = performance.now()
    longest = 0
    write('tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\n')
    await until(() => read('rota.md').includes('| seal | 1 |'))
    assert.ok(
      longest < 150,
      `the thread was held ${Math.round(longest)} ms while the view was written`,
    )
  } finally {
    clearInterval(ticks)
    handles.sync = flush
    fs.fsyncSync = flushSync
    model.close()
    await data.close()
  }
})

test('a pass writes only the files a save entry names, each once, one a link reaches in a skipped folder too, and none whose mode forbids writing it', async () => {
  const view = (name: string) => `# ${name}\n\n<!-- folio view: t.csv -->\n<!-- /folio view -->\n`
  const { root, model, data } = await servedFolder(
    indexer,
    {
      'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: views/**')}\n`,
      'views/plain.md': view('Plain'),
      'views/t.csv': 'n\nplain\n',
      'private/secret.md': view('Secret'),
      'private/t.csv': 'n\nprivate\n',
      'views/a/t.csv': 'n\nthrough the link\n',
      'views/b/doc.md': view('Doc'),
      'views/b/t.csv': 'n\nas itself\n',
      'views/ro.md': view('Read only'),
      'views/.drafts/notes.md':
        '# Notes\n\n<!-- folio view: ../data/n.csv -->\n<!-- /folio view -->\n',
      'data/n.csv': 'n\nfirst\n',
    },
    at => {
      fs.symlinkSync('../private/secret.md', path.join(at, 'views/link.md'))
      fs.symlinkSync('.drafts/notes.md', path.join(at, 'views/notes.md'))
      fs.symlinkSync('../b/doc.md', path.join(at, 'views/a/link.md'))
      fs.chmodSync(path.join(at, 'views/ro.md'), 0o444)
    },
  )
  const { saved, read, until } = clocked(root, new Saved(model, data, 0))

  try {
    await until(
      () =>
        read('views/plain.md').includes('| plain |') &&
        read('views/b/doc.md').includes('| as itself |') &&
        read('views/.drafts/notes.md').includes('| first |') &&
        saved.problems('views/ro.md').length > 0,
    )

    for (const unrelated of ['one', 'two', 'three']) {
      fs.writeFileSync(path.join(root, 'views/other.md'), `# Other\n\n${unrelated}\n`)
      await new Promise(resolve => setTimeout(resolve, 150))
      await saved.settled()
    }

    fs.writeFileSync(path.join(root, 'data/n.csv'), 'n\nsecond\n')
    await until(() => read('views/.drafts/notes.md').includes('| second |'))
    fs.appendFileSync(path.join(root, 'views/.drafts/notes.md'), '\nEdited by hand.\n')
    await new Promise(resolve => setTimeout(resolve, 300))
    fs.writeFileSync(path.join(root, 'data/n.csv'), 'n\nthird\n')
    await until(() => read('views/.drafts/notes.md').includes('| third |'))

    assert.equal(read('private/secret.md'), view('Secret'))
    assert.equal(read('views/ro.md'), view('Read only'))
    assert.ok(read('views/b/doc.md').includes('| as itself |'))
    assert.ok(!read('views/b/doc.md').includes('| through the link |'))
    assert.deepEqual(
      ['views/b/doc.md', 'views/a/link.md', 'views/link.md', 'views/notes.md', 'views/ro.md'].map(
        at => saved.problems(at).map(({ what }) => what),
      ),
      [
        [],
        [],
        [],
        [],
        ['The views are not written into this document: its mode forbids writing it.'],
      ],
    )
  } finally {
    model.close()
    await data.close()
  }
})

test.skipIf(!ROOT)(
  "a copy of a group-readable document takes its owner while still readable by Folio's user alone",
  async () => {
    const { root, model, data } = await servedFolder(
      indexer,
      {
        'FOLIO.md': `# Saved\n\n${fence('save:\n  - where: shared.md')}\n`,
        'shared.md': '# Shared\n\n<!-- folio view: tasks.csv -->\n<!-- /folio view -->\n',
        'tasks.csv': 'name\nwire\n',
      },
      at => {
        fs.chownSync(path.join(at, 'shared.md'), 0, 4321)
        fs.chmodSync(path.join(at, 'shared.md'), 0o640)
      },
    )
    const probe = await fs.promises.open(path.join(root, 'shared.md'), 'r')
    const handles = Object.getPrototypeOf(probe) as {
      chown: (this: fs.promises.FileHandle, ...all: unknown[]) => Promise<void>
    }
    await probe.close()
    const chown = handles.chown
    const modes: number[] = []

    handles.chown = async function (this: fs.promises.FileHandle, ...all: unknown[]) {
      modes.push((await this.stat()).mode & 0o777)
      return chown.apply(this, all)
    }

    const { read, until } = clocked(root, new Saved(model, data, 0))

    try {
      await until(() => read('shared.md').includes('| wire |'))
      assert.deepEqual(modes, [0o600])
      assert.equal(fs.statSync(path.join(root, 'shared.md')).mode & 0o777, 0o640)
    } finally {
      handles.chown = chown
      model.close()
      await data.close()
    }
  },
)

test('a pass resolves no document holding no view, and a change no view reads works out no view, beside or above a file a view reads or while a pass runs', async () => {
  const plain = Object.fromEntries(
    Array.from({ length: 30 }, (_, at) => [`docs/p${at}.md`, `# Plain ${at}\n\nText.\n`]),
  )
  const { model, data, saved, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: '**'")}\n`,
    'jobs/rota.md': PLAN,
    'jobs/tasks.csv': 'name,size,done\nwire,3,false\n',
    'other/notes.md': '# Notes\n\n1\n',
    ...plain,
  })
  const resolved: string[] = []
  const realpath = fs.realpathSync
  let worked = 0
  let slow = 0
  const embedReference = data.embedReference.bind(data)

  data.embedReference = async (from, reference) => {
    worked++
    await new Promise(resolve => setTimeout(resolve, slow))
    return embedReference(from, reference)
  }

  const quiet = async () => {
    await new Promise(resolve => setTimeout(resolve, 300))
    await model.settled()
    await saved.settled()
  }

  try {
    await until(() => read('jobs/rota.md').includes('| wire | 3 |'))
    fs.realpathSync = ((at: fs.PathLike, ...rest: unknown[]) => {
      resolved.push(String(at))
      return (realpath as (...all: unknown[]) => string)(at, ...rest)
    }) as typeof fs.realpathSync

    write('jobs/tasks.csv', 'name,size,done\nwire,3,false\nseal,1,false\n')
    await until(() => read('jobs/rota.md').includes('| seal | 1 |'))
    fs.realpathSync = realpath
    assert.deepEqual(
      resolved.filter(at => /\/docs\/p\d+\.md$/.test(at)),
      [],
    )

    await quiet()
    const before = worked
    write('other/build.log', '1\n')
    write('other/notes.md', '# Notes\n\n2\n')
    write('out.log', '1\n')
    write('jobs/out.log', '1\n')
    await new Promise(resolve => setTimeout(resolve, 500))
    await model.settled()
    assert.equal(worked, before)

    write('jobs/tasks.csv', 'name,size,done\nseal,1,false\n')
    await until(() => !read('jobs/rota.md').includes('| wire | 3 |'))
    assert.ok(worked > before)

    slow = 300
    await quiet()
    let from = worked
    write('jobs/tasks.csv', 'name,size,done\nseal,1,false\nmoss,2,false\n')
    await until(() => read('jobs/rota.md').includes('| moss | 2 |'))
    await quiet()
    const lone = worked - from
    from = worked
    write('jobs/tasks.csv', 'name,size,done\nseal,1,false\nmoss,2,false\nfern,4,false\n')

    for (let at = 0; at < 12; at++) {
      write('other/build.log', `${at}\n`)
      await new Promise(resolve => setTimeout(resolve, 100))
    }

    await until(() => read('jobs/rota.md').includes('| fern | 4 |'))
    await quiet()
    assert.equal(worked - from, lone)
  } finally {
    fs.realpathSync = realpath
    model.close()
    await data.close()
  }
})

test('a view is written once a document gains its marker, an entry begins to name it, a document it counts appears, or the folder it reads is moved into place', async () => {
  const COUNT = [
    '# Count',
    '',
    '<!-- folio view: #n -->',
    '<!-- /folio view -->',
    '',
    '```sql query n',
    "select count(1) as n from folio.documents x where x.path like 'more/%'",
    '```',
    '',
  ].join('\n')
  const { model, data, read, write, until } = await served({
    'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: 'jobs/*.md'")}\n`,
    'jobs/later.md': '# Later\n\nNo view yet.\n',
    'jobs/stock.md': PLAN.replace("'tasks.csv'", "'../stock/items.csv'"),
    'named/rota.md': PLAN,
    'count.md': COUNT,
    'jobs/tasks.csv': 'name,size,done\nwire,3,false\n',
    'named/tasks.csv': 'name,size,done\nwire,3,false\n',
  })

  try {
    await new Promise(resolve => setTimeout(resolve, 500))
    await model.settled()
    assert.equal(read('named/rota.md'), PLAN)

    write('jobs/later.md', PLAN.replace('# Rota', '# Later'))
    await until(() => read('jobs/later.md').includes('| wire | 3 |'))

    write('FOLIO.md', `# Saved\n\n${fence("save:\n  - where: '**/*.md'")}\n`)
    await until(() => read('named/rota.md').includes('| wire | 3 |'))
    await until(() => read('count.md').includes('| 0 |'))

    fs.mkdirSync(path.join(model.root, 'more'))
    write('more/one.md', '# One\n')
    await until(() => read('count.md').includes('| 1 |'))

    fs.mkdirSync(path.join(model.root, 'staging'))
    write('staging/items.csv', 'name,size,done\nbolt,2,false\n')
    fs.renameSync(path.join(model.root, 'staging'), path.join(model.root, 'stock'))
    await until(() => read('jobs/stock.md').includes('| bolt | 2 |'))
  } finally {
    model.close()
    await data.close()
  }
})

test('a view whose query fence includes another file is written again when that file changes, or a link on the way to it leads elsewhere', async () => {
  const { root, model, data, read, write, until } = await served(
    {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: 'jobs/*.md'")}\n`,
      'jobs/rota.md': [
        '# Rota',
        '',
        '<!-- folio view: #open -->',
        '<!-- /folio view -->',
        '',
        '<!-- folio view: #linked -->',
        '<!-- /folio view -->',
        '',
        '<!-- folio view: #nested -->',
        '<!-- /folio view -->',
        '',
        '```sql query open',
        '{include: ../shared/q.sql}',
        '```',
        '',
        '```sql query linked',
        '{include: ../link/q.sql}',
        '```',
        '',
        '```sql query nested',
        '{include: ../outer/inner/q.sql}',
        '```',
        '',
      ].join('\n'),
      'shared/q.sql': "select name from '../jobs/tasks.csv' order by name\n",
      'other/q.sql': "select size from '../jobs/tasks.csv' where name = 'wire'\n",
      'lib/keep.txt': '',
      'jobs/tasks.csv': 'name,size,done\nwire,3,false\nseal,1,false\n',
    },
    undefined,
    folder => {
      fs.symlinkSync('shared', path.join(folder, 'link'))
      fs.symlinkSync('lib', path.join(folder, 'outer'))
      fs.symlinkSync('../shared', path.join(folder, 'lib/inner'))
    },
  )

  try {
    await until(() => read('jobs/rota.md').split('| wire |').length === 4)
    await new Promise(resolve => setTimeout(resolve, 300))
    write(
      'shared/q.sql',
      "select name from '../jobs/tasks.csv' where name = 'seal' order by name\n",
    )
    await until(() => !read('jobs/rota.md').includes('| wire |'))
    assert.equal(read('jobs/rota.md').split('| seal |').length, 4)

    await new Promise(resolve => setTimeout(resolve, 300))
    fs.unlinkSync(path.join(root, 'link'))
    fs.symlinkSync('other', path.join(root, 'link'))
    await until(() => read('jobs/rota.md').includes('| 3 |'))
    assert.equal(read('jobs/rota.md').split('| seal |').length, 3)

    await new Promise(resolve => setTimeout(resolve, 300))
    fs.unlinkSync(path.join(root, 'lib/inner'))
    fs.symlinkSync('../other', path.join(root, 'lib/inner'))
    await until(() => read('jobs/rota.md').split('| 3 |').length === 3)
    assert.equal(read('jobs/rota.md').split('| seal |').length, 2)
  } finally {
    model.close()
    await data.close()
  }
})

test("a file only a view's prose or another query includes starts no pass, and a target its own query includes, not there yet, does once made, through a linked folder too", async () => {
  const { model, data, saved, read, write, until } = await served(
    {
      'FOLIO.md': `# Saved\n\n${fence("save:\n  - where: 'jobs/*.md'")}\n`,
      'jobs/rota.md': [
        '# Rota',
        '',
        '<!-- folio view: #open -->',
        '<!-- /folio view -->',
        '',
        '<!-- folio view: #later -->',
        '<!-- /folio view -->',
        '',
        '<!-- folio view: #linked -->',
        '<!-- /folio view -->',
        '',
        '{include: ../prose/note.md}',
        '',
        '```sql query open',
        '{include: ../shared/q.sql}',
        '```',
        '',
        '```sql query later',
        '{include: ../shared/later.sql}',
        '```',
        '',
        '```sql query linked',
        '{include: ../link/linked.sql}',
        '```',
        '',
        '```sql query spare',
        '{include: ../spare/spare.sql}',
        '```',
        '',
      ].join('\n'),
      'shared/q.sql': "select name from '../jobs/tasks.csv' order by name\n",
      'spare/spare.sql': 'select 1 as n\n',
      'prose/note.md': 'Note.\n',
      'jobs/tasks.csv': 'name,size,done\nwire,3,false\n',
      'lib/notes.txt': 'Kept.\n',
    },
    undefined,
    root => fs.symlinkSync('lib', path.join(root, 'link')),
  )
  let worked = 0
  const embedReference = data.embedReference.bind(data)

  data.embedReference = (from, reference) => {
    worked++
    return embedReference(from, reference)
  }

  try {
    await until(() => read('jobs/rota.md').includes('| wire |'))
    await new Promise(resolve => setTimeout(resolve, 500))
    await model.settled()
    const before = worked
    write('prose/note.md', 'Note, changed.\n')
    write('spare/spare.sql', 'select 2 as n\n')
    await new Promise(resolve => setTimeout(resolve, 600))
    await model.settled()
    assert.equal(worked, before)

    write('shared/later.sql', "select name from '../jobs/tasks.csv' order by name\n")
    await until(() => read('jobs/rota.md').split('| wire |').length === 3)
    assert.ok(worked > before)
    await new Promise(resolve => setTimeout(resolve, 500))
    await model.settled()
    await saved.settled()

    write('lib/linked.sql', "select name from '../jobs/tasks.csv' order by name\n")
    await until(() => read('jobs/rota.md').split('| wire |').length === 4)
  } finally {
    model.close()
    await data.close()
  }
})
