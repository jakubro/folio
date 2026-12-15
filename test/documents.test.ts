/** The document list: what is a document and what it holds. */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, test } from 'vitest'
import { documentsOf } from '../src/server/documents.ts'
import { Indexer } from '../src/server/indexer.ts'
import { kindDefinition } from '../src/server/kinds.ts'
import { served as servedFolder } from './served.ts'

const indexer = new Indexer(new URL('../src/server/index-worker.ts', import.meta.url))

afterAll(() => indexer.close())

const fence = (body: string) => `\`\`\`yaml folio\n${body}\n\`\`\``

const served = (files: Record<string, string>) => servedFolder(indexer, files)

const FOLDER = {
  'FOLIO.md': `# Conventions\n\n${fence(
    [
      'kinds:',
      '  part:',
      '    where: bins/**/gear-*.md',
      '    fields:',
      "      id: {from: name, pattern: '^([a-z]+-\\d+)'}",
      '      bin: {from: folder}',
      '      grams: {from: label, type: number}',
      '      fits: {from: label, type: list, of: link, to: part, empty: None}',
      '  memo:',
      '    where: memos/*.md',
    ].join('\n'),
  )}\n`,
  'bins/stock/gear-1_one.md':
    '# gear-1 One\n\n**Grams:** 3\n\n**Fits:** gear-2\n\n- [ ] weigh it\n- [x] cut it\n\nSee [two](../retired/gear-2_two.md#two).\n',
  'bins/retired/gear-2_two.md':
    '# gear-2 Two\n\n**Grams:** 5\n\n**Fits:** None\n\n| a | b |\n|---|---|\n| 1 | x \\| y |\n',
  'notes/plain.md': '---\nowner: ann\ntags: [x, y]\n---\n# Plain\n\n## Later\n\n- [ ] follow up\n',
  'limits.csv': 'id,limit\ngear-1,4\ngear-2,4\n',
}

test('a kind is a table with a row per document and a column per field, joined like any other, so no field is named path', async () => {
  const { root, model, data } = await served(FOLDER)

  try {
    const { grid } = await data.query(
      'select id, bin, grams, fits from kind.part order by id',
      root,
    )
    assert.deepEqual(
      grid.columns.map(({ name, type }) => `${name} ${type}`),
      ['id VARCHAR', 'bin VARCHAR', 'grams DOUBLE', 'fits VARCHAR[]'],
    )
    assert.deepEqual(grid.rows, [
      ['gear-1', 'stock', 3, '["bins/retired/gear-2_two.md"]'],
      ['gear-2', 'retired', 5, '[]'],
    ])

    const joined = await data.query(
      "select p.id from kind.part p join 'limits.csv' l on p.id = l.id where p.grams > l.limit",
      root,
    )
    assert.deepEqual(joined.grid.rows, [['gear-2']])

    const memos = await data.query('select * from kind.memo', root)
    assert.deepEqual(
      memos.grid.columns.map(({ name }) => name),
      ['path'],
    )
    assert.deepEqual(memos.grid.rows, [])

    await assert.rejects(data.query('select * from kind.nothing', root), /No kind is named nothing/)
  } finally {
    model.close()
    await data.close()
  }

  assert.match(
    String(kindDefinition('part', { where: '*.md', fields: { path: { from: 'name' } } })),
    /^part\.path\b/,
  )
})

test("every document's structure reads as tables without any declaration", async () => {
  const { root, model, data } = await served(FOLDER)
  const rows = async (sql: string) => (await data.query(sql, root)).grid.rows

  try {
    assert.deepEqual(
      await rows('select path, line, text from folio.tasks where not done order by path'),
      [
        ['bins/stock/gear-1_one.md', 7, 'weigh it'],
        ['notes/plain.md', 9, 'follow up'],
      ],
    )
    assert.deepEqual(
      await rows("select path, target, fragment from folio.links where target like '%gear-2%'"),
      [['bins/stock/gear-1_one.md', 'bins/retired/gear-2_two.md', 'two']],
    )
    assert.deepEqual(await rows('select key, value from folio.frontmatter order by key'), [
      ['owner', 'ann'],
      ['tags', '["x","y"]'],
    ])
    assert.deepEqual(
      await rows(
        "select level, text from folio.headings where path = 'notes/plain.md' order by line",
      ),
      [
        [1, 'Plain'],
        [2, 'Later'],
      ],
    )
    assert.deepEqual(await rows('select header, cells from folio.tables'), [
      ['["a","b"]', '["1","x | y"]'],
    ])
    assert.deepEqual(
      await rows('select path, kind from folio.documents where kind is not null order by path'),
      [
        ['bins/retired/gear-2_two.md', 'part'],
        ['bins/stock/gear-1_one.md', 'part'],
      ],
    )
  } finally {
    model.close()
    await data.close()
  }
})

test('a document whose frontmatter is not YAML has no folio.frontmatter rows, and one beside it reads', async () => {
  const { root, model, data } = await served({
    'a.md': '---\nowner: ann\nwhy: a: b\n---\n# A\n',
    'b.md': '---\nowner: bo\n---\n# B\n',
  })

  try {
    assert.deepEqual(
      (await data.query('select path, key, value from folio.frontmatter order by path', root)).grid
        .rows,
      [['b.md', 'owner', 'bo']],
    )
  } finally {
    model.close()
    await data.close()
  }
})

test('a query over documents is versioned by them, so it reads again when one changes', async () => {
  const { root, model, data } = await served({
    ...FOLDER,
    'report.md':
      '# Report\n\n```sql query open\nselect count(*) as n from folio.tasks where not done\n```\n',
  })
  const report = path.join(root, 'report.md')

  try {
    const before = await data.reads(report, '#open')
    assert.deepEqual(before.tables, ['folio.tasks'])

    fs.writeFileSync(path.join(root, 'notes/plain.md'), '# Plain\n\n- [x] follow up\n')

    for (let tries = 0; (await data.reads(report, '#open')).version === before.version; tries++) {
      assert.ok(tries < 200, 'the version never moved')
      await new Promise(resolve => setTimeout(resolve, 25))
    }

    assert.equal((await data.embedReference(report, '#open#0.n')).value, 1)
  } finally {
    model.close()
    await data.close()
  }
})

test("a kind's copy stays while another kind whose name it begins is read", async () => {
  const { root, store, model, data } = await served({
    'FOLIO.md': `# Kinds\n\n${fence('kinds:\n  a:\n    where: a/*.md\n  a-b:\n    where: b/*.md')}\n`,
    'a/one.md': '# One\n',
    'b/two.md': '# Two\n',
  })
  const copies = () =>
    fs
      .readdirSync(store, { recursive: true })
      .map(name => path.basename(String(name)))
      .filter(name => name.startsWith('kind.a-b') && name.endsWith('.jsonl'))

  try {
    await data.query('select * from kind."a-b"', root)

    for (const name of fs.readdirSync(store, { recursive: true }).map(String)) {
      fs.utimesSync(path.join(store, name), 0, 0)
    }

    await data.query('select * from kind.a', root)
    assert.equal(copies().length, 1)
  } finally {
    model.close()
    await data.close()
  }
})

test('a kind read after documents moved holds what a fresh read of the folder holds, built whole only when it must', async () => {
  const files: Record<string, string> = {
    'FOLIO.md': `# K\n\n${fence(
      [
        'kinds:',
        '  note:',
        '    where: notes/*.md',
        '    fields:',
        '      heading: {from: title}',
        '      n: {from: label, type: number}',
        '      when: {from: label, type: date}',
        '      tags: {from: label, type: list}',
        '  memo:',
        '    where: memos/*.md',
        '    fields:',
        "      id: {from: name, pattern: '^([a-z]+-\\d+)'}",
        '      after: {from: label, type: list, of: link, to: memo}',
      ].join('\n'),
    )}\n`,
    'notes/a.md': '# A\n\n**N:** 1\n\n**When:** 2026-10-16\n\n**Tags:** x, y\n',
    'notes/b.md': '# B\n\n**N:** 2\n',
    'memos/m-1.md': '# m-1\n',
  }
  const { root, store, model, data } = await served(files)
  const documents = documentsOf(model)
  const table = documents.table.bind(documents)
  let built = 0

  documents.table = (schema, name) => {
    built++
    return table(schema, name)
  }

  const write = async (name: string, text: string | undefined) => {
    const file = path.join(root, name)

    if (text === undefined) {
      fs.rmSync(file)
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }

    await model.settled()
  }

  const read = async (from: typeof data, kind: string) => {
    const { grid } = await from.query(`select * from kind.${kind}`, root)
    return { columns: grid.columns.map(({ name, type }) => `${name} ${type}`), rows: grid.rows }
  }

  const same = async (kind: string) => {
    const now = Object.fromEntries(
      fs
        .readdirSync(root, { recursive: true, withFileTypes: true })
        .filter(entry => entry.isFile())
        .map(entry => {
          const file = path.join(entry.parentPath, entry.name)
          return [path.relative(root, file), fs.readFileSync(file, 'utf8')]
        }),
    )
    const fresh = await served(now)

    try {
      assert.deepEqual(await read(data, kind), await read(fresh.data, kind))
    } finally {
      fresh.model.close()
      await fresh.data.close()
    }
  }

  const wholeBuilds = async (kind: string, change: () => Promise<void>) => {
    await read(data, kind)
    const before = built
    await change()
    await same(kind)
    return built - before
  }

  try {
    await same('note')
    await same('memo')

    assert.equal(
      await wholeBuilds('note', () => write('notes/a.md', '# A\n\n**N:** 9\n\n**Tags:** z\n')),
      0,
    )
    assert.equal(await wholeBuilds('note', () => write('notes/c.md', '# C\n\n**N:** 3\n')), 0)
    assert.equal(await wholeBuilds('note', () => write('notes/b.md', undefined)), 0)
    assert.equal(
      await wholeBuilds('note', async () => {
        await write('notes/\u{1F600}.md', '# Smile\n\n**N:** 4\n')
        await write('notes/\uFF21.md', '# Wide\n\n**N:** 5\n')
      }),
      0,
    )

    const racing = await Promise.all([read(data, 'note'), read(data, 'note')])
    assert.deepEqual(racing[0], racing[1])

    await write('notes/c.md', '# C\n\n**N:** 30\n')
    const both = await Promise.all([read(data, 'note'), read(data, 'note')])
    assert.deepEqual(both[0], both[1])
    await same('note')

    assert.equal(
      await wholeBuilds('note', () => write('notes/c.md', '# C\n\n**When:** 2026-10-16T10:30Z\n')),
      1,
    )
    assert.equal(await wholeBuilds('note', () => write('notes/c.md', '# C\n')), 1)
    assert.equal(await wholeBuilds('note', () => write('notes/c.md', '# C\n\n**N:** 31\n')), 0)
    assert.equal(
      await wholeBuilds('note', () => write('notes/c.md', '# C\n\n**When:** 2026-10-16T10:30Z\n')),
      1,
    )
    assert.equal(
      fs
        .readdirSync(store, { recursive: true })
        .filter(name => path.basename(String(name)).startsWith('kind.note@')).length,
      1,
    )
    assert.equal(
      await wholeBuilds('memo', () => write('memos/m-2.md', '# m-2\n\n**After:** m-1\n')),
      1,
    )
    assert.equal(
      await wholeBuilds('note', () =>
        write('FOLIO.md', files['FOLIO.md'].replace('      n: {from: label, type: number}\n', '')),
      ),
      1,
    )
  } finally {
    model.close()
    await data.close()
  }
})

test('a kind whose next version fails to build is built whole by the next query', async () => {
  const { root, model, data } = await served({
    'FOLIO.md': `# K\n\n${fence('kinds:\n  note:\n    where: notes/*.md\n    fields:\n      n: {from: label, type: number}')}\n`,
    'notes/a.md': '# A\n\n**N:** 1\n',
  })
  const documents = documentsOf(model)
  const changes = documents.changes.bind(documents)
  const read = async () => (await data.query('select n.n from kind.note n', root)).grid.rows

  try {
    assert.deepEqual(await read(), [[1]])

    documents.changes = (key, since) => {
      const found = changes(key, since)
      return found && { ...found, rows: found.rows.map(row => ({ ...row, n: 'two' })) }
    }

    fs.writeFileSync(path.join(root, 'notes/a.md'), '# A\n\n**N:** 2\n')
    await model.settled()
    await assert.rejects(read())
    documents.changes = changes

    assert.deepEqual(await read(), [[2]])
    assert.deepEqual(await read(), [[2]])
  } finally {
    model.close()
    await data.close()
  }
})

test("a quote's tasks, headings and tables are read like any other", async () => {
  const { root, model, data } = await served({
    'quoted.md':
      '# Quoted\n\n> ## Note\n>\n> - [ ] call back\n>\n> | a | b |\n> |---|---|\n> | 1 | 2 |\n\n## Note\n',
  })
  const rows = async (sql: string) => (await data.query(sql, root)).grid.rows

  try {
    assert.deepEqual(await rows('select line, text from folio.tasks'), [[5, 'call back']])
    assert.deepEqual(
      await rows('select line, level, text, anchor from folio.headings order by line'),
      [
        [1, 1, 'Quoted', 'quoted'],
        [3, 2, 'Note', 'note'],
        [11, 2, 'Note', 'note-1'],
      ],
    )
    assert.deepEqual(await rows('select line, header, cells from folio.tables'), [
      [7, '["a","b"]', '["1","2"]'],
    ])
  } finally {
    model.close()
    await data.close()
  }
})

test("a link's context never cuts a character in two, so the links table still reads", async () => {
  const { root, model, data } = await served({
    'emoji.md': `# Emoji\n\nx${'\u{1F600}'.repeat(50)} [link](a.md) ${'\u{1F600}'.repeat(50)}y\n`,
  })

  try {
    const [[context]] = (await data.query('select context from folio.links', root)).grid.rows
    assert.doesNotMatch(
      String(context),
      /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
    )
    assert.match(String(context), /^\.\.\.\u{1F600}+ link \u{1F600}+\.\.\.$/u)
  } finally {
    model.close()
    await data.close()
  }
})

test('headings in raw HTML are headings too, anchored as the page anchors them', async () => {
  const { root, model, data } = await served({
    'html.md': '# Top\n\n<div>\n<h2>Inside</h2>\n<h3 id="own">Named</h3>\n</div>\n\n## Inside\n',
  })

  try {
    assert.deepEqual(
      (await data.query('select line, level, text, anchor from folio.headings order by line', root))
        .grid.rows,
      [
        [1, 1, 'Top', 'top'],
        [4, 2, 'Inside', 'inside'],
        [5, 3, 'Named', 'own'],
        [8, 2, 'Inside', 'inside-1'],
      ],
    )
  } finally {
    model.close()
    await data.close()
  }
})

test("a kind's times keep their offsets as UTC, and a field a deeper declaration types apart reads per document", async () => {
  const { root, model, data } = await served({
    'FOLIO.md': `# K\n\n${fence(
      "kinds:\n  part:\n    where: '**/gear-*.md'\n    fields:\n      stocked: {from: label, type: date}\n      grams: {from: label, type: number}",
    )}\n`,
    'team/FOLIO.md': `# T\n\n${fence(
      "kinds:\n  part:\n    where: 'gear-*.md'\n    fields:\n      stocked: {from: label, type: date}\n      grams: {from: label}",
    )}\n`,
    'bins/gear-1.md': '# gear-1\n\n**Stocked:** 2026-10-16T10:30Z\n\n**Grams:** 3\n',
    'bins/gear-2.md': '# gear-2\n\n**Stocked:** 2026-10-16 10:30+02:00\n\n**Grams:** 5\n',
    'bins/gear-3.md': '# gear-3\n\n**Stocked:** 2026-10-16T09:15\n',
    'team/gear-4.md': '# gear-4\n\n**Stocked:** 2026-10-17\n\n**Grams:** heavy\n',
  })

  try {
    const { grid } = await data.query(
      "select path, strftime(stocked, '%Y-%m-%d %H:%M') as stocked, grams from kind.part order by path",
      root,
    )
    assert.deepEqual(grid.rows, [
      ['bins/gear-1.md', '2026-10-16 10:30', '3'],
      ['bins/gear-2.md', '2026-10-16 08:30', '5'],
      ['bins/gear-3.md', '2026-10-16 09:15', null],
      ['team/gear-4.md', '2026-10-17 00:00', 'heavy'],
    ])
  } finally {
    model.close()
    await data.close()
  }
})

test('a document table read again at the same version is not built again', async () => {
  const { root, model, data } = await served(FOLDER)
  const documents = documentsOf(model)
  const table = documents.table.bind(documents)
  let built = 0

  documents.table = (schema, name) => {
    built++
    return table(schema, name)
  }

  try {
    await data.query('select count(*) from kind.part', root)
    await data.query('select count(*) from kind.part', root)
    assert.equal(built, 1)
  } finally {
    model.close()
    await data.close()
  }
})

test('an id a list field names that is nowhere is a null in its list, not the text null', async () => {
  const { root, model, data } = await served({
    ...FOLDER,
    'bins/stock/gear-1_one.md': '# gear-1 One\n\n**Grams:** 3\n\n**Fits:** gear-2, gear-9\n',
  })

  try {
    const { grid } = await data.query(
      "select fits[1] as found, fits[2] is null as missing, len(fits) as n from kind.part where id = 'gear-1'",
      root,
    )
    assert.deepEqual(grid.rows, [['bins/retired/gear-2_two.md', true, 2]])
  } finally {
    model.close()
    await data.close()
  }
})

test('included headings, labels and tasks count in the file holding them, not in the page including them', async () => {
  const { root, model, data } = await served({
    ...FOLDER,
    'bins/stock/gear-3_three.md': '# gear-3 Three\n\n{include: ../../parts/part.md}\n',
    'parts/part.md': '## Brought in\n\n**Grams:** 9\n\n- [ ] included task\n',
  })
  const rows = async (sql: string) => (await data.query(sql, root)).grid.rows

  try {
    assert.deepEqual(
      await rows(
        "select path, text from folio.headings where path in ('bins/stock/gear-3_three.md', 'parts/part.md') order by path, line",
      ),
      [
        ['bins/stock/gear-3_three.md', 'gear-3 Three'],
        ['parts/part.md', 'Brought in'],
      ],
    )
    assert.deepEqual(await rows("select grams from kind.part where id = 'gear-3'"), [[null]])
    assert.deepEqual(await rows("select path from folio.tasks where text = 'included task'"), [
      ['parts/part.md'],
    ])
  } finally {
    model.close()
    await data.close()
  }
})

test("a document's title is its one h1, as the page shows it, and its filename its file's name", async () => {
  const { root, model, data } = await served({
    'one.md': '# The **north** station\n\nText.\n',
    'none.md': 'Just text.\n\n## Not the top\n',
    'two.md': '# First\n\n# Second\n',
    'empty.md': '#\n\nText.\n',
    'quoted.md': '> # Quoted top\n',
    'setext.md': 'Underlined\n===\n',
    'raw.md': '<h1>Raw top</h1>\n',
    'padded.md': '<h1 align="center">\n  Padded\n</h1>\n',
    'blank.md': '<h1> </h1>\n',
    'includes.md': '{include: parts/top.md}\n\nBody.\n',
    'parts/top.md': '# Included top\n',
  })

  try {
    assert.deepEqual(
      (await data.query('select path, filename, title from folio.documents order by path', root))
        .grid.rows,
      [
        ['blank.md', 'blank.md', null],
        ['empty.md', 'empty.md', null],
        ['includes.md', 'includes.md', null],
        ['none.md', 'none.md', null],
        ['one.md', 'one.md', 'The north station'],
        ['padded.md', 'padded.md', 'Padded'],
        ['parts/top.md', 'top.md', 'Included top'],
        ['quoted.md', 'quoted.md', 'Quoted top'],
        ['raw.md', 'raw.md', 'Raw top'],
        ['setext.md', 'setext.md', 'Underlined'],
        ['two.md', 'two.md', null],
      ],
    )
  } finally {
    model.close()
    await data.close()
  }

  {
    const { root, model, data } = await served({
      'folded.md':
        '# Smart plan\n\n<details><summary>Day 1</summary>\n\n# Day one\n\n</details>\n\n<details>\n\n# Day two\n\n</details>\n',
      'only.md': '<details><summary>All</summary>\n\n# Hidden top\n\n</details>\n',
      'nested.md': '# Outer top\n\n<details>\n<details>\n\n- > # Deep\n\n</details>\n</details>\n',
      'open.md': '# Open top\n\n<details open>\n\n<h1>Raw folded</h1>\n\n</details>\n',
      'summary.md': '# Summary top\n\n<details><summary><h1>In summary</h1></summary>x</details>\n',
      'loose.md': '# First\n\nText.\n\n# Second\n',
    })

    try {
      assert.deepEqual(
        (await data.query('select path, title from folio.documents order by path', root)).grid.rows,
        [
          ['folded.md', 'Smart plan'],
          ['loose.md', null],
          ['nested.md', 'Outer top'],
          ['only.md', null],
          ['open.md', 'Open top'],
          ['summary.md', 'Summary top'],
        ],
      )
      assert.deepEqual(
        (
          await data.query(
            'select path, text from folio.headings where level = 1 order by path, line',
            root,
          )
        ).grid.rows,
        [
          ['folded.md', 'Smart plan'],
          ['folded.md', 'Day one'],
          ['folded.md', 'Day two'],
          ['loose.md', 'First'],
          ['loose.md', 'Second'],
          ['nested.md', 'Outer top'],
          ['nested.md', 'Deep'],
          ['only.md', 'Hidden top'],
          ['open.md', 'Open top'],
          ['open.md', 'Raw folded'],
          ['summary.md', 'Summary top'],
          ['summary.md', 'In summary'],
        ],
      )
    } finally {
      model.close()
      await data.close()
    }
  }
})

test("a kind field read from the title holds the document's one h1 as text, and nothing without exactly one", async () => {
  const { root, model, data } = await served({
    'FOLIO.md': `# K\n\n${fence('kinds:\n  note:\n    where: notes/*.md\n    fields:\n      heading: {from: title}')}\n`,
    'notes/one.md': '# The **north** station\n\nText.\n',
    'notes/none.md': 'Just text.\n\n## Not the top\n',
    'notes/two.md': '# First\n\n# Second\n',
    'notes/padded.md': '<h1>  Padded  </h1>\n',
  })

  try {
    assert.deepEqual(
      (await data.query('select path, heading from kind.note order by path', root)).grid.rows,
      [
        ['notes/none.md', null],
        ['notes/one.md', 'The north station'],
        ['notes/padded.md', 'Padded'],
        ['notes/two.md', null],
      ],
    )
  } finally {
    model.close()
    await data.close()
  }
})

test("a kind's table moves with its documents' titles and not with documents made or deleted elsewhere", async () => {
  const { root, model, data } = await served({
    'FOLIO.md': `# K\n\n${fence('kinds:\n  note:\n    where: notes/*.md\n    fields:\n      heading: {from: title}')}\n`,
    'notes/one.md': '# First title\n',
    'other/x.md': '# Elsewhere\n',
  })
  const documents = documentsOf(model)
  const version = (table: string) => documents.versionOf([table])

  try {
    documents.table('kind', 'note')
    const [kind, structure] = [version('kind.note'), version('folio.documents')]

    fs.writeFileSync(path.join(root, 'other/y.md'), '# New elsewhere\n')
    fs.rmSync(path.join(root, 'other/x.md'))
    await model.settled()
    assert.notEqual(version('folio.documents'), structure)
    assert.equal(version('kind.note'), kind)

    fs.writeFileSync(path.join(root, 'notes/one.md'), '# Second title\n')
    await model.settled()
    assert.notEqual(version('kind.note'), kind)
    assert.deepEqual((await data.query('select heading from kind.note', root)).grid.rows, [
      ['Second title'],
    ])
  } finally {
    model.close()
    await data.close()
  }
})
