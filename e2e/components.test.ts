/** Headless Chromium run of component fences: drawn by scripts from the folders Folio started with. */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { Page } from '@playwright/test'
import {
  base,
  browser,
  context,
  open,
  root,
  serveFolder,
  test,
  waitFor,
  write,
  writeIn,
} from './harness.ts'

const FIRST = path.join(root, 'components/first')
const SECOND = path.join(root, 'components/second')
const LEVELS = (drawn: string) => `
const log = (globalThis.levelsLog ??= [])

export default function levels(element, context) {
  log.push("draw " + context.theme)
  const made = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent })
  const gauges = made("ul", "gauges", "")
  const open = made("button", "open", "open")
  const days = made("p", "days", "days")
  const status = made("p", "status", "")
  const flag = (className, details) => {
    const button = made("button", className, className)
    button.addEventListener("click", () => {
      status.textContent = "asked"
      context.act("flag", details).then(
        () => { status.textContent = "Flagged" },
        (error) => { status.textContent = error.message },
      )
    })
    return button
  }
  const show = (rows) =>
    gauges.replaceChildren(...rows.map((row) => made("li", "", row.station + " " + row.rain_mm)))

  days.hidden = true
  open.addEventListener("click", () => { days.hidden = !days.hidden })
  show(context.data.readings)
  element.append(
    made("style", "", "h3 { color: var(--accent) }"),
    made("h3", "title", "${drawn} " + context.options.title),
    gauges,
    open,
    days,
    flag("flag", { station: "north", day: { date: "2026-10-09", rain_mm: 12.4 } }),
    flag("flag-dry", { station: "east", day: { date: "2026-10-03", rain_mm: 0 } }),
    status,
  )

  return {
    update(next) {
      log.push("update")
      show(next.data.readings)
    },
    destroy() {
      log.push("destroy")
    },
  }
}
`
const PAGE = [
  '# Rain',
  '',
  '```component levels',
  'data:',
  '  readings: readings.csv',
  'title: Rain by station',
  '```',
  '',
  '{table: readings.csv}',
].join('\n')
const READINGS = 'date,station,rain_mm\n2026-10-01,north,0.7\n2026-10-01,east,0.0\n'
const HANDLER = `
document.addEventListener("folio:action", (event) => {
  const { id, component, action, details } = event.detail

  if (component !== "levels" || action !== "flag") {
    return
  }

  event.preventDefault()
  const { station, day } = details
  const answer = (detail) => document.dispatchEvent(new CustomEvent("folio:answer", { detail }))

  if (!day.rain_mm) {
    answer({ id, reason: "No rain fell at " + station + " on " + day.date + "." })
    return
  }

  navigator.clipboard.writeText(day.date + "," + station + "," + day.rain_mm).then(
    () => answer({ id }),
    (error) => answer({ id, reason: error.message }),
  )
})
`

const FIRST_FILES: Record<string, string> = {
  'components/first/levels.js': LEVELS('first'),
  'components/first/broken.js': "export default () => { throw new Error('broken on purpose') }\n",
  'components/second/levels.js': LEVELS('second'),
  'components/second/list.js':
    'export default (element, { data, options }) => { element.textContent = JSON.stringify([data.items, options]) }\n',
  'comp/readings.csv': READINGS,
  'comp/items.yaml': 'a: 1\nb: [x, y]\n',
  'components/second/pair.js': [
    'export default function pair(element, context) {',
    "  const show = ({ data }) => { element.textContent = data.readings.length + ' readings, ' + data.stations.splice(0).length + ' stations' }",
    '  show(context)',
    '  return { update: show }',
    '}',
  ].join('\n'),
  'comp/pair.md':
    '# Pair\n\n```component pair\ndata:\n  readings: readings.csv\n  stations: stations.csv\n```\n',
  'comp/stations.csv': 'station\nnorth\neast\n',
  'comp/leave.md':
    '# Leave\n\n```component pair\ndata:\n  readings: leave.csv\n  stations: stations.csv\n```\n',
  'comp/leave.csv': 'date,station,rain_mm\n2026-10-01,north,0.7\n',
  'components/second/hold.js': [
    'export default function hold(element, context) {',
    '  const show = ({ data }) => {',
    '    ;(globalThis.holdLog ??= []).push(data.n)',
    "    element.textContent = 'n ' + data.n",
    '  }',
    '  show(context)',
    "  return { update: (next) => (show(next), next.act('hold')) }",
    '}',
  ].join('\n'),
  'comp/hold.md':
    '# Hold\n\nCount {value: hold.csv#0.n}.\n\n```component hold\ndata:\n  n: hold.csv#0.n\n```\n',
  'comp/hold.csv': 'n\n0\n',
  'comp/page.md': PAGE,
  'comp/list.md': '# List\n\n```component list\ndata:\n  items: items.yaml\nshow: all\n```\n',
  'comp/missing.md':
    '# Missing\n\n```component nowhere\ntitle: Gone\n```\n\n```component toString\n```\n\n```component later\ndata:\n  rows: absent.csv\n```\n',
  'components/first/form.js': [
    'customElements.get("form-badge") || customElements.define("form-badge", class extends HTMLElement {',
    '  constructor() {',
    '    super()',
    '    this.attachShadow({ mode: "open" }).innerHTML = \'<b class="badge">badge</b>\'',
    '  }',
    '})',
    '',
    'export default function form(element) {',
    '  element.innerHTML =',
    '    \'<input class="text" value="start"><textarea class="area"></textarea>\' +',
    '    \'<select class="pick"><option>one</option><option>two</option></select><form-badge></form-badge>\' +',
    '    \'<div class="fold">its own fold</div><a class="link-changed" title="mine" href="#mine">its link</a>\' +',
    '    \'<template class="tpl"><i>inside</i></template>\'',
    '}',
  ].join('\n'),
  'comp/form.md': '# Form\n\n```component form\n```\n',
  'comp/broken.md': [
    '# Broken',
    '',
    '```component broken',
    '```',
    '',
    '```component list',
    'data:',
    '  items: absent.csv',
    '```',
  ].join('\n'),
}

const NOT_READ = 'Markdown from a component takes no includes, data references or queries.'
const DIAGRAM = ['```mermaid', 'flowchart LR', '  A --> B', '```']

const SECOND_FILES: Record<string, string> = {
  'components/first/said.js': [
    'export default () => [',
    "  'Hello **World**!',",
    "].join('\\n')",
  ].join('\n'),
  'components/first/diagram.js': [
    'export default () => [',
    "  '```mermaid',",
    "  'flowchart LR',",
    "  '  A --> B',",
    "  '```',",
    "].join('\\n')",
  ].join('\n'),
  'components/first/failing.js': [
    'export default () => [',
    "  '```mermaid',",
    "  'this is not a diagram',",
    "  '```',",
    "].join('\\n')",
  ].join('\n'),
  'components/first/lines.js':
    "export default (element, { data }) => data.lines.map((row) => row.text).join('\\n\\n')\n",
  'components/first/asked.js': [
    'export default async function asked(element, context) {',
    '  const make = (tag, className, textContent) => Object.assign(document.createElement(tag), { className, textContent })',
    "  const toggle = make('button', 'toggle', 'toggle')",
    "  const holder = make('div', 'holder', '')",
    "  const status = make('p', 'status', '')",
    '  const show = async ({ data, markdown }) => {',
    "    const edges = data.edges.map((row) => '  ' + row.from + ' --> ' + row.to)",
    "    const drawing = await markdown(['```mermaid', 'flowchart LR', ...edges, '```'].join('\\n'))",
    "    drawing.addEventListener('click', (event) => {",
    "      status.textContent = 'clicked ' + event.target.closest('.node')?.id",
    '    })',
    '    holder.replaceChildren(drawing)',
    '  }',
    "  toggle.addEventListener('click', () => { holder.hidden = !holder.hidden })",
    '  element.append(toggle, holder, status)',
    '  await show(context)',
    '  return { update: show }',
    '}',
  ].join('\n'),
  'components/first/bound.js': [
    'export default () => [',
    "  'Before {value: readings.csv#0.rain_mm} after.',",
    "  '',",
    "  '{table: readings.csv}',",
    "  '',",
    "  '{include: said.md}',",
    "  '',",
    "  '```sql query',",
    "  'select 1 as one',",
    "  '```',",
    "  '',",
    "  '```vega-lite',",
    '  \'{"data": {"url": "readings.csv"}, "mark": "bar", "encoding": {"x": {"field": "station"}}}\',',
    "  '```',",
    "].join('\\n')",
  ].join('\n'),
  'components/first/browser.js': [
    'export default () => [',
    "  '| Station | Rain |',",
    "  '|---|---|',",
    "  '| north | 0.7 |',",
    "  '',",
    "  '```js',",
    "  'const rain = 0.7',",
    "  '```',",
    "  '',",
    "  '$$x^2$$',",
    "  '',",
    "  '```vega-lite',",
    '  \'{"data": {"values": [{"station": "north", "mm": 0.7}]}, "mark": "bar", "encoding": {"x": {"field": "station"}, "y": {"field": "mm", "type": "quantitative"}}}\',',
    "  '```',",
    "  '',",
    "  '```geojson',",
    '  \'{"type": "Point", "coordinates": [14.4, 50.1]}\',',
    "  '```',",
    "  '',",
    "  '```stl',",
    "  'solid gauge',",
    "  'facet normal 0 0 1',",
    "  'outer loop',",
    "  'vertex 0 0 0',",
    "  'vertex 1 0 0',",
    "  'vertex 0 1 0',",
    "  'endloop',",
    "  'endfacet',",
    "  'endsolid gauge',",
    "  '```',",
    "].join('\\n')",
  ].join('\n'),
  'comp/said.md': [
    '# Said',
    '',
    '```component said',
    '```',
    '',
    'Hello **World**!',
    '',
    '```component diagram',
    '```',
    '',
    ...DIAGRAM,
    '',
    '```component failing',
    '```',
    '',
    '```mermaid',
    'this is not a diagram',
    '```',
  ].join('\n'),
  'comp/lines.csv': 'text\nFirst line\n',
  'comp/lines.md': '# Lines\n\n```component lines\ndata:\n  lines: lines.csv\n```\n',
  'comp/edges.csv': 'from,to\nA,B\n',
  'comp/asked.md': '# Asked\n\n```component asked\ndata:\n  edges: edges.csv\n```\n',
  'comp/bound.md': '# Bound\n\n```component bound\n```\n',
  'components/first/boards.js':
    "export default (element, { data, options }) => { element.textContent = options.note + ': ' + data.rows.map((row) => row.n).sort().join(',') }\n",
  'comp/boards/one/rows.csv': 'n\n1\n',
  'comp/boards/two/rows.csv': 'n\n2\n',
  'comp/boards/rows.sql': "select * from '/comp/boards/{board}/rows.csv'",
  'comp/boards.md': [
    '# Boards',
    '',
    '```component boards',
    'data:',
    '  rows: boards/rows.sql',
    'board: one',
    'note: first',
    '```',
    '',
    '```component boards',
    'data:',
    '  rows: boards/rows.sql',
    'board: two',
    'note: second',
    '```',
    '',
    '```component boards',
    'data:',
    '  rows: boards/rows.sql',
    'board: [one, two]',
    'note: both',
    '```',
  ].join('\n'),
  'comp/browser.md': [
    '# Browser',
    '',
    '```component browser',
    '```',
    '',
    '| Station | Rain |',
    '|---|---|',
    '| north | 0.7 |',
  ].join('\n'),
}

test.use({
  serveArgs: ['--components', FIRST, '--components', SECOND],
  seed: { ...FIRST_FILES, ...SECOND_FILES },
})

function handed(page: Page, selector: string) {
  return page.locator(`.embed-component folio-component > .component-markdown ${selector}`)
}

function styleOf(page: Page, selector: string, properties: string[]) {
  return page.$eval(
    selector,
    (element, names) => names.map(name => getComputedStyle(element).getPropertyValue(name)),
    properties,
  )
}

async function drawn(urlPath: string): Promise<Page> {
  const page = await open(urlPath)
  await page.waitForSelector('.embed-component.drawn folio-component .title')
  return page
}

function shown(page: Page, selector: string): Promise<string[]> {
  return page.locator(`.embed-component folio-component ${selector}`).allTextContents()
}

function levelsLog(page: Page): Promise<string[]> {
  return page.evaluate(() => [...((globalThis as { levelsLog?: string[] }).levelsLog ?? [])])
}

async function problems(urlPath: string): Promise<[string, number, string][]> {
  for (;;) {
    const state = await (await fetch(`${base}/?health-data`)).json()

    if (state.ready) {
      return state.problems
        .filter((problem: { path: string }) => problem.path === urlPath)
        .map(({ kind, line, what }: { kind: string; line: number; what: string }) => [
          kind,
          line,
          what,
        ])
    }

    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

test("a component draws from its fence's data and options, a name from the first folder holding it, and health names the clash", async () => {
  const page = await drawn('comp/page.md')

  assert.deepEqual(await shown(page, '.title'), ['first Rain by station'])
  assert.deepEqual(await shown(page, '.gauges li'), ['north 0.7', 'east 0'])
  assert.equal(await page.isVisible('.embed-component > pre'), false, 'the YAML gives way')
  assert.equal(
    await page.$eval(
      '.embed-component folio-component .title',
      title => getComputedStyle(title).color,
    ),
    await page.evaluate(() => getComputedStyle(document.querySelector('a') as Element).color),
    "the page's colours reach the component",
  )
  assert.deepEqual(
    (await problems('comp/page.md')).map(([kind, line, what]) => [
      kind,
      line,
      /levels\.js\b.*components\/first.*components\/second/.test(String(what)),
    ]),
    [['component', 3, true]],
  )

  await page.click('button[title="Switch theme"]')
  await page.waitForFunction(() =>
    (globalThis as { levelsLog?: string[] }).levelsLog?.includes('destroy'),
  )
  assert.deepEqual((await levelsLog(page)).sort(), ['destroy', 'draw dark', 'draw light'])
  await page.click('button[title="Switch theme"]')
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light')
  await page.close()

  const list = await open('comp/list.md')
  await list.waitForSelector('.embed-component.drawn folio-component')
  assert.deepEqual(
    JSON.parse(
      await list.$eval(
        '.embed-component folio-component',
        host => host.shadowRoot?.textContent ?? '',
      ),
    ),
    [{ a: 1, b: ['x', 'y'] }, { show: 'all' }],
  )
  await list.close()
})

test('new data reaches the component as fast as an embed redraws, and it keeps its own state', async () => {
  const page = await drawn('comp/page.md')

  await page.click('.embed-component folio-component .open')
  assert.equal(await page.isVisible('.embed-component folio-component .days'), true)
  await page.evaluate(() => {
    ;(document.querySelector('folio-component') as HTMLElement & { kept?: boolean }).kept = true
  })

  const saved = Date.now()
  write({ 'comp/readings.csv': `${READINGS}2026-10-02,north,1.4\n` })
  const [component, embed] = await Promise.all([
    page
      .waitForFunction(() =>
        document.querySelector('folio-component')?.shadowRoot?.textContent?.includes('north 1.4'),
      )
      .then(() => Date.now() - saved),
    page
      .waitForFunction(() =>
        document.querySelector('[data-embed="table"]')?.textContent?.includes('1.4'),
      )
      .then(() => Date.now() - saved),
  ])

  assert.ok(component < embed + 500, `component ${component} ms, embed ${embed} ms`)
  assert.deepEqual(await shown(page, '.gauges li'), ['north 0.7', 'east 0', 'north 1.4'])
  assert.equal(await page.isVisible('.embed-component folio-component .days'), true, 'still open')
  assert.equal(
    await page.evaluate(
      () => (document.querySelector('folio-component') as HTMLElement & { kept?: boolean }).kept,
    ),
    true,
    'the same element',
  )
  assert.deepEqual(await levelsLog(page), ['draw light', 'update'])
  write({ 'comp/readings.csv': READINGS })
  await page.close()
})

test('a script saved while its page is open draws the page again with the new code', async () => {
  const page = await drawn('comp/page.md')

  try {
    write({ 'components/first/levels.js': LEVELS('saved') })
    await page.waitForFunction(() =>
      document
        .querySelector('folio-component')
        ?.shadowRoot?.textContent?.includes('saved Rain by station'),
    )
    assert.deepEqual(await levelsLog(page), ['draw light', 'destroy', 'draw light'])
  } finally {
    write({ 'components/first/levels.js': LEVELS('first') })
    await page.close()
  }
})

test("a component's action reaches a handler in a content script's world of its own, the reader's click still held, and is answered done or with a reason; with no handler it fails at once", async () => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  const page = await drawn('comp/page.md')

  await page.click('.embed-component folio-component .flag')
  assert.deepEqual(await shown(page, '.status'), ['Nothing on this page carries out flag.'])

  const cdp = await page.context().newCDPSession(page)
  const { frameTree } = await cdp.send('Page.getFrameTree')
  const { executionContextId } = await cdp.send('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'content-script',
  })
  await cdp.send('Runtime.evaluate', {
    contextId: executionContextId,
    expression: `{
      const write = navigator.clipboard.writeText.bind(navigator.clipboard)
      navigator.clipboard.writeText = (text) => new Promise((done) => setTimeout(done, 300)).then(() => write(text))
    }
    ${HANDLER}
    document.addEventListener("folio:action", (event) => {
      const { component, action, details } = event.detail
      document.body.dataset.scriptSaw = JSON.stringify({
        component, action, details,
        block: event.target.closest("[data-folio-id]").dataset.folioSource,
        gesture: navigator.userActivation.isActive,
        taken: event.defaultPrevented,
      })
    })`,
  })

  await page.click('.embed-component folio-component .flag')
  assert.deepEqual(
    await shown(page, '.status'),
    ['asked'],
    "the flag waits for the handler's answer",
  )
  await page.waitForFunction(() =>
    document.querySelector('folio-component')?.shadowRoot?.textContent?.includes('Flagged'),
  )
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), '2026-10-09,north,12.4')
  assert.deepEqual(JSON.parse(await page.$eval('body', body => body.dataset.scriptSaw ?? '')), {
    component: 'levels',
    action: 'flag',
    details: { station: 'north', day: { date: '2026-10-09', rain_mm: 12.4 } },
    block: 'comp/page.md',
    gesture: true,
    taken: true,
  })

  await page.click('.embed-component folio-component .flag-dry')
  await page.waitForFunction(() =>
    document.querySelector('folio-component')?.shadowRoot?.textContent?.includes('No rain'),
  )
  assert.deepEqual(await shown(page, '.status'), ['No rain fell at east on 2026-10-03.'])
  await page.close()
})

test("a fence no folder's script draws shows its YAML under a note naming the component and draws once its script appears; a script that throws, or a data entry naming nothing, shows its reason in the fence's place; health lists each", async () => {
  const errors: string[] = []
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`${base}/comp/missing.md`)
  await page.waitForSelector('.tree .current')

  await page.waitForFunction(
    () =>
      document.querySelectorAll('.embed-component.embed-missing .component-reason').length === 3,
  )
  assert.equal(await page.isVisible('.embed-component > pre'), true)
  assert.equal(await page.textContent('.embed-component > pre code'), 'title: Gone\n')
  const missing = ['nowhere.js', 'toString.js', 'later.js']
  assert.deepEqual(
    (await page.locator('.embed-component .component-reason').allTextContents()).map(reason =>
      missing.findIndex(name => reason.includes(name)),
    ),
    [0, 1, 2],
  )
  assert.deepEqual(
    (await problems('comp/missing.md'))
      .filter(([kind]) => kind === 'component')
      .map(([kind, line, what]) => [
        kind,
        line,
        missing.findIndex(name => String(what).includes(name)),
      ]),
    [
      ['component', 3, 0],
      ['component', 7, 1],
      ['component', 10, 2],
    ],
  )

  try {
    write({
      'components/second/nowhere.js':
        'export default (element, { options }) => { element.textContent = options.title }\n',
    })
    await page.waitForSelector('.embed-component.drawn folio-component')
    assert.equal(
      await page.$eval('.embed-component folio-component', host => host.shadowRoot?.textContent),
      'Gone',
    )
    write({ 'components/second/later.js': 'export default () => {}\n' })
    await page.waitForFunction(() =>
      document
        .querySelectorAll('.embed-component')[2]
        ?.querySelector('.component-reason')
        ?.textContent?.startsWith('absent.csv: '),
    )
  } finally {
    fs.rmSync(path.join(SECOND, 'nowhere.js'))
    fs.rmSync(path.join(SECOND, 'later.js'), { force: true })
    await page.close()
    assert.deepEqual(errors, [], 'no error left unhandled')
  }

  {
    const page = await open('comp/broken.md')

    await page.waitForFunction(
      () =>
        document.querySelectorAll('.embed-component.embed-missing .component-reason').length === 2,
    )
    const reasons = await page.locator('.embed-component .component-reason').allTextContents()

    assert.equal(reasons[0], 'broken on purpose')
    assert.match(reasons[1], /^absent\.csv: /)
    assert.deepEqual(
      (await problems('comp/broken.md')).map(([kind, line, what]) => [
        kind,
        line,
        what.split(':')[0],
      ]),
      [['data', 6, 'absent.csv']],
    )
    await page.close()
  }
})

test("the corner switches to the source and copies it, the block copies as the fence, and a downloaded page keeps the drawing without behaviour, a component's fields as left, its shadow roots and what Folio drew for it", async () => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base })
  const page = await drawn('comp/page.md')
  const component = page.locator('.embed-component')
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText())

  await component.hover()
  await component.locator('.source-switch').click()
  assert.equal(await page.isVisible('.embed-component > pre'), true)
  assert.equal(await page.isVisible('.embed-component folio-component'), false)
  await component.locator('.source-switch').click()
  assert.equal(await page.isVisible('.embed-component folio-component .title'), true)

  await component.hover()
  await component.locator('.source-copy').click()
  assert.equal(await clipboard(), 'data:\n  readings: readings.csv\ntitle: Rain by station')

  await component.hover()
  await page.waitForSelector('.block-copy:not([hidden])')
  await page.click('.block-copy')
  assert.equal(
    await clipboard(),
    '```component levels\ndata:\n  readings: readings.csv\ntitle: Rain by station\n```',
  )

  await page.click('.embed-component folio-component .open')
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.click('button[title="Freeze this page into one HTML file"]'),
  ])
  const saved = path.join(os.tmpdir(), `folio-frozen-component-${process.pid}.html`)
  await download.saveAs(saved)
  await page.close()

  const html = fs.readFileSync(saved, 'utf8')
  assert.match(html, /<folio-component><template shadowrootmode="open"><div><style class="">h3/)
  assert.ok(!html.includes('levelsLog'), 'no script of the component travels')

  const offline = await browser.newContext({ offline: true })
  const frozen = await offline.newPage()
  await frozen.goto(`file://${saved}`)
  assert.deepEqual(await frozen.locator('folio-component .gauges li').allTextContents(), [
    'north 0.7',
    'east 0',
  ])
  assert.equal(await frozen.isVisible('folio-component .days'), true, 'as last shown')
  assert.equal(await frozen.isVisible('.embed-component > pre'), false)
  await frozen.click('folio-component .flag')
  assert.deepEqual(await frozen.locator('folio-component .status').allTextContents(), [''])
  await offline.close()
  fs.rmSync(saved)

  {
    const page = await open('comp/said.md')

    await handed(page, '.mermaid > svg').waitFor()
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.click('button[title="Freeze this page into one HTML file"]'),
    ])
    const saved = path.join(os.tmpdir(), `folio-frozen-handed-${process.pid}.html`)
    await download.saveAs(saved)
    await page.close()

    const offline = await browser.newContext({ offline: true })
    const frozen = await offline.newPage()
    await frozen.goto(`file://${saved}`)
    assert.equal(await frozen.locator('folio-component strong').first().isVisible(), true)
    assert.equal(await frozen.locator('folio-component strong').first().textContent(), 'World')
    assert.equal(await frozen.locator('folio-component .mermaid > svg').first().isVisible(), true)
    await offline.close()
    fs.rmSync(saved)
  }

  {
    const form = await open('comp/form.md')

    await form.waitForSelector('.embed-component.drawn folio-component .text')
    await form.fill('.embed-component folio-component .area', 'typed here')
    await form.selectOption('.embed-component folio-component .pick', 'two')
    const [download] = await Promise.all([
      form.waitForEvent('download'),
      form.click('button[title="Freeze this page into one HTML file"]'),
    ])
    const saved = path.join(os.tmpdir(), `folio-frozen-form-${process.pid}.html`)
    await download.saveAs(saved)
    await form.close()

    const offline = await browser.newContext({ offline: true })
    const frozen = await offline.newPage()
    await frozen.goto(`file://${saved}`)
    assert.deepEqual(
      await frozen.$eval('folio-component', host => {
        const root = host.shadowRoot as ShadowRoot
        return {
          area: (root.querySelector('.area') as HTMLTextAreaElement).value,
          pick: (root.querySelector('.pick') as HTMLSelectElement).value,
          text: (root.querySelector('.text') as HTMLInputElement).value,
          badge: root.querySelector('form-badge')?.shadowRoot?.textContent,
          fold: root.querySelector('.fold')?.textContent,
          link: [
            root.querySelector('a')?.className,
            root.querySelector('a')?.getAttribute('title'),
          ],
          template: (root.querySelector('.tpl') as HTMLTemplateElement).content.textContent,
        }
      }),
      {
        area: 'typed here',
        pick: 'two',
        text: 'start',
        badge: 'badge',
        fold: 'its own fold',
        link: ['link-changed', 'mine'],
        template: 'inside',
      },
    )
    await offline.close()
    fs.rmSync(saved)
  }
})

test('a component whose data changed since its block was read is marked as an embed whose data changed', async () => {
  write({
    'comp/read-readings.csv': READINGS,
    'comp/read.md':
      '# Read\n\n```component levels\ndata:\n  readings: read-readings.csv\ntitle: Read\n```\n',
  })
  const page = await drawn('comp/read.md')
  const block = await page.$eval(
    '.embed-component',
    element => (element as HTMLElement).dataset.folioId,
  )
  const read = async () =>
    (await (await fetch(`${base}/comp/read.md?read`)).json()).blocks.find(
      ({ id }: { id: string }) => id === block,
    )?.read

  for (let tries = 0; !(await read()) && tries < 40; tries++) {
    await page.waitForTimeout(250)
  }

  assert.ok(await read(), "the component's block was read")
  await page.close()

  write({ 'comp/read-readings.csv': `${READINGS}2026-10-02,east,3.1\n` })
  const again = await drawn('comp/read.md')
  await again.waitForSelector('.read-mark.mark-changed')
  await again.click('.read-mark.mark-changed')
  assert.match(
    (await again.textContent('.mark-panel')) ?? '',
    /Its data changed since you read it: read-readings\.csv/,
  )
  await again.close()
})

test("arrows typed in a component's field step its caret, never the page, and Alt with an arrow toggles no panel", async () => {
  const form = await open('comp/form.md')

  await form.waitForSelector('.embed-component.drawn folio-component .text')
  await form.click('.embed-component folio-component .text')
  await form.keyboard.press('End')
  await form.keyboard.press('ArrowLeft')
  await form.keyboard.press('ArrowLeft')
  await form.waitForTimeout(300)
  assert.equal(new URL(form.url()).pathname, '/comp/form.md', 'the page did not step')
  const tree = () => form.evaluate(() => document.querySelector('.tree')?.checkVisibility())
  const shown = await tree()
  await form.keyboard.press('Alt+ArrowLeft')
  await form.waitForTimeout(300)
  assert.equal(await tree(), shown, 'Alt with an arrow opened or closed no panel')
  assert.equal(new URL(form.url()).pathname, '/comp/form.md', 'nor left the page')
  assert.equal(
    await form.$eval(
      'folio-component',
      host =>
        ((host.shadowRoot as ShadowRoot).querySelector('.text') as HTMLInputElement).selectionStart,
    ),
    3,
    'the caret stepped',
  )
  await form.close()
})

test("a component's returned markdown draws as the same markdown on the page", async () => {
  const page = await open('comp/said.md')
  const looks = ['font-size', 'line-height', 'color', 'margin-top', 'margin-bottom']

  await handed(page, '.mermaid > svg').waitFor()
  await handed(page, 'pre.diagram-failed').waitFor()
  assert.deepEqual(await handed(page, '> p').allTextContents(), ['Hello World!'])
  assert.deepEqual(await handed(page, '> p strong').allTextContents(), ['World'])
  assert.deepEqual(
    await styleOf(page, '.component-markdown > p', looks),
    await styleOf(page, '.markdown-body > p', looks),
    "the paragraph looks as the page's own",
  )
  assert.deepEqual(
    await styleOf(page, '.component-markdown > p strong', ['font-weight']),
    await styleOf(page, '.markdown-body > p strong', ['font-weight']),
  )
  assert.deepEqual(
    await styleOf(page, '.component-markdown .mermaid .node rect', ['fill', 'stroke']),
    await styleOf(page, '.markdown-body > .mermaid .node rect', ['fill', 'stroke']),
    "the diagram is drawn as the page's own",
  )
  assert.equal(await handed(page, '.mermaid > .drawn-toolbar .drawn-expand').count(), 1)
  assert.equal(
    await handed(page, 'pre.diagram-failed').getAttribute('title'),
    await page.locator('.markdown-body > pre.diagram-failed').getAttribute('title'),
    'a fence that does not parse fails as on the page',
  )
  assert.equal(
    await handed(page, 'pre.diagram-failed code').textContent(),
    'this is not a diagram\n',
  )
  await page.close()
})

test('a component places the drawing it asked for among its own elements, hears clicks on it, and new data redraws only the drawing', async () => {
  const page = await open('comp/asked.md')

  await handed(page, '.mermaid > svg').waitFor()
  const [button, drawing] = await Promise.all([
    page.locator('.embed-component folio-component .toggle').boundingBox(),
    handed(page, '.mermaid > svg').boundingBox(),
  ])
  assert.ok(
    button && drawing && drawing.y >= button.y + button.height,
    'the diagram sits under the button',
  )

  await handed(page, '.mermaid .node').first().click()
  assert.match(
    (await page.locator('.embed-component folio-component .status').textContent()) ?? '',
    /^clicked [\w-]*flowchart-A-/,
  )
  await page.evaluate(() => {
    const own = document.querySelector('folio-component')?.shadowRoot?.querySelector('.toggle')
    ;(own as HTMLElement & { kept?: boolean }).kept = true
  })

  write({ 'comp/edges.csv': 'from,to\nA,B\nB,C\n' })
  await page.waitForFunction(
    () =>
      document.querySelectorAll(
        '.embed-component folio-component > .component-markdown .mermaid .node',
      ).length === 3,
  )
  assert.equal(
    await page.evaluate(
      () =>
        (
          document.querySelector('folio-component')?.shadowRoot?.querySelector('.toggle') as
            | (HTMLElement & { kept?: boolean })
            | null
        )?.kept,
    ),
    true,
    "the component's own elements stay",
  )
  assert.match(
    (await page.locator('.embed-component folio-component .status').textContent()) ?? '',
    /^clicked [\w-]*flowchart-A-/,
  )
  write({ 'comp/edges.csv': 'from,to\nA,B\n' })
  await page.close()

  const lines = await open('comp/lines.md')
  await handed(lines, '> p').waitFor()
  write({ 'comp/lines.csv': 'text\nFirst line\nSecond line\n' })
  await lines.waitForFunction(
    () =>
      document.querySelectorAll('.embed-component folio-component > .component-markdown > p')
        .length === 2,
  )
  assert.deepEqual(await handed(lines, '> p').allTextContents(), ['First line', 'Second line'])
  write({ 'comp/lines.csv': 'text\nFirst line\n' })
  await lines.close()
})

test("what the page draws from a block's own text draws; includes, data references and queries read nothing and say so", async () => {
  const page = await open('comp/browser.md')

  await handed(page, '.embed-chart .chart svg').waitFor()
  await handed(page, '.stl-model, .drawing-failed').first().waitFor()
  assert.deepEqual(await handed(page, 'table td').allTextContents(), ['north', '0.7'])
  assert.deepEqual(
    await styleOf(page, '.component-markdown td', ['padding-left', 'border-top-color']),
    await styleOf(page, '.markdown-body > table td', ['padding-left', 'border-top-color']),
    "the table looks as the page's own",
  )
  assert.equal(await handed(page, 'pre code.language-js.hljs').count(), 1)
  assert.equal(await handed(page, '.katex').count(), 1)
  assert.equal(await handed(page, '.geo-map').count(), 1)
  assert.equal(await handed(page, '.stl-model').count(), 1)
  await page.close()

  const asked: string[] = []
  const bound = await context.newPage()
  bound.on('request', request => {
    if (new URL(request.url()).searchParams.has('embed')) {
      asked.push(request.url())
    }
  })
  await bound.goto(`${base}/comp/bound.md`)
  await handed(bound, '.chart-reason').waitFor()
  await handed(bound, '.query-result').waitFor()

  assert.equal(
    await handed(bound, '[data-embed="value"]').textContent(),
    `readings.csv#0.rain_mm: ${NOT_READ}`,
  )
  assert.equal(
    await handed(bound, '[data-embed="table"]').textContent(),
    `readings.csv: ${NOT_READ}`,
  )
  assert.equal(await handed(bound, '.include-missing').getAttribute('title'), NOT_READ)
  assert.equal(await handed(bound, '.include-missing').textContent(), '{include: said.md}')
  assert.equal(await handed(bound, '.query-result').textContent(), NOT_READ)
  assert.equal(await handed(bound, '.chart-reason').textContent(), NOT_READ)
  assert.deepEqual(asked, [], "nothing was read for the component's markdown")
  await bound.close()
})

test('a component whose data entry changed fetches that entry alone and keeps the others as they were', async () => {
  const page = await open('comp/pair.md')
  const asked: string[] = []

  await page.waitForFunction(
    () =>
      document.querySelector('folio-component')?.shadowRoot?.textContent ===
      '2 readings, 2 stations',
  )
  page.on('request', request => asked.push(request.url().slice(base.length)))
  write({ 'comp/readings.csv': `${READINGS}2026-10-02,north,1.4\n` })
  await page.waitForFunction(
    () =>
      document.querySelector('folio-component')?.shadowRoot?.textContent ===
      '3 readings, 2 stations',
  )
  await page.waitForTimeout(500)
  assert.deepEqual(
    asked.filter(url => /\?(embed=|components)/.test(url)),
    ['/comp/pair.md?embed=readings.csv'],
  )
  write({ 'comp/readings.csv': READINGS })
  await page.close()
})

test('two fences reading one query with different options each draw their own rows, and saving a file one names fetches the entries of the fences naming it alone', async () => {
  const page = await open('comp/boards.md')
  const texts = () =>
    page.evaluate(() =>
      [...document.querySelectorAll('folio-component')].map(host => host.shadowRoot?.textContent),
    )

  await page.waitForFunction(() => document.querySelectorAll('folio-component').length === 3)
  await page.waitForFunction(() =>
    [...document.querySelectorAll('folio-component')].every(host =>
      host.shadowRoot?.textContent?.includes(':'),
    ),
  )
  assert.deepEqual(await texts(), ['first: 1', 'second: 2', 'both: 1,2'])

  const asked: string[] = []
  page.on('request', request => asked.push(decodeURIComponent(request.url().slice(base.length))))
  write({ 'comp/boards/two/rows.csv': 'n\n22\n' })
  await page.waitForFunction(
    () => document.querySelectorAll('folio-component')[1]?.shadowRoot?.textContent === 'second: 22',
  )
  await page.waitForTimeout(500)
  assert.deepEqual(await texts(), ['first: 1', 'second: 22', 'both: 1,22'])
  assert.deepEqual(
    asked
      .filter(url => url.includes('?embed='))
      .map(url => url.slice(url.indexOf('?embed=') + 7).split('\0')[1])
      .sort(),
    ['{"board":"two","note":"second"}', '{"board":["one","two"],"note":"both"}'].sort(),
  )
  write({ 'comp/boards/two/rows.csv': 'n\n2\n' })
  await page.close()
})

test('a board whose block was replaced during its redraw draws again for the data that follows', async () => {
  const page = await open('comp/leave.md')
  let delay = 700
  const text = (rows: number) =>
    page.waitForFunction(
      want => document.querySelector('folio-component')?.shadowRoot?.textContent === want,
      `${rows} readings, 2 stations`,
      { timeout: 10_000 },
    )
  const csv = (rows: number) =>
    `date,station,rain_mm\n${Array.from({ length: rows }, (_, n) => `2026-10-0${n + 1},north,1`).join('\n')}\n`

  await text(1)
  await page.route(/\?embed=leave\.csv/, async route => {
    await new Promise(resolve => setTimeout(resolve, delay))
    await route.continue()
  })
  write({ 'comp/leave.csv': csv(2) })
  await page.waitForTimeout(150)
  write({
    'comp/leave.md':
      '# Leave\n\nMoved on.\n\n```component pair\ndata:\n  readings: leave.csv\n  stations: stations.csv\nnote: replaced\n```\n',
  })
  await text(2)
  delay = 0
  write({ 'comp/leave.csv': csv(3) })
  await text(3)
  await page.close()
})

test('a component whose update never settles holds up no other embed reading its data', async () => {
  const page = await open('comp/hold.md')
  const value = (n: number) =>
    page.waitForFunction(
      want => document.querySelector('.embed-value')?.textContent === want,
      String(n),
      { timeout: 10_000 },
    )
  const shown = (n: number) =>
    page.waitForFunction(
      want => document.querySelector('folio-component')?.shadowRoot?.textContent === want,
      `n ${n}`,
      { timeout: 10_000 },
    )

  await value(0)
  await shown(0)
  await page.evaluate(() => {
    const held: string[] = []

    Object.assign(globalThis, { held })
    document.addEventListener('folio:action', event => {
      event.preventDefault()
      held.push((event as CustomEvent<{ id: string }>).detail.id)
    })
  })

  write({ 'comp/hold.csv': 'n\n1\n' })
  await value(1)
  await page.waitForFunction(() => ((globalThis as { held?: string[] }).held ?? []).length > 0)

  for (const n of [2, 3]) {
    write({ 'comp/hold.csv': `n\n${n}\n` })
    await value(n)
  }

  const updates = await page.evaluate(() => {
    for (const id of (globalThis as { held?: string[] }).held ?? []) {
      document.dispatchEvent(new CustomEvent('folio:answer', { detail: { id } }))
    }

    return (globalThis as { holdLog?: number[] }).holdLog?.length ?? 0
  })
  await shown(3)
  assert.deepEqual(
    await page.evaluate(
      from => (globalThis as { holdLog?: number[] }).holdLog?.slice(from),
      updates,
    ),
    [3],
  )
  await page.close()
})

test('a published components folder outside the served one draws a board from its shipped query, follows a new publish, and health names a shipped query that is missing or leads out', async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-e2e-served-')))
  const published = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folio-e2e-published-')))
  const release = (name: string) => ({
    [`${name}/dist/shelf.js`]: `export default function shelf(element, context) {
  const list = document.createElement('ul')
  const show = (rows) =>
    list.replaceChildren(
      ...rows.map((row) => Object.assign(document.createElement('li'), { textContent: '${name} ' + row.release })),
    )

  show(context.data.rows)
  element.append(list)

  return { update(next) { show(next.data.rows) } }
}
`,
    [`${name}/dist/queries/rows.sql`]: `select '${name}' as release`,
  })
  const fence = (query: string) =>
    `\`\`\`component shelf\ndata:\n  rows: components:${query}\n\`\`\`\n`
  writeIn(published, { ...release('v1'), ...release('v2') })
  fs.symlinkSync('v1', path.join(published, 'current'))
  writeIn(folder, { 'board.md': `# Board\n\n${fence('queries/rows.sql')}` })
  const served = await serveFolder(folder, ['--components', path.join(published, 'current/dist')])
  const page = await context.newPage()
  const shown = () => page.locator('.embed-component folio-component li').allTextContents()

  const problemsOf = async () => {
    const state = await (await fetch(`${served.base}/?health-data`)).json()
    return state.ready
      ? state.problems.filter((problem: { path: string }) => problem.path === 'board.md')
      : undefined
  }

  try {
    await page.goto(`${served.base}/board.md`)
    await page.waitForSelector('.embed-component.drawn folio-component li')
    assert.deepEqual(await shown(), ['v1 v1'])
    await waitFor(async () => (await problemsOf())?.length === 0)

    fs.rmSync(path.join(published, 'current'))
    fs.symlinkSync('v2', path.join(published, 'current'))
    await waitFor(async () => (await shown()).join() === 'v2 v2')

    writeIn(folder, {
      'board.md': `# Board\n\n${fence('queries/absent.sql')}\n${fence('../../v1/dist/queries/rows.sql')}`,
    })
    await waitFor(async () => (await problemsOf())?.length === 2)
    const listed = await problemsOf()
    assert.deepEqual(
      listed.map((problem: { kind: string }) => problem.kind),
      ['query', 'query'],
    )
    assert.ok(listed[0].what.includes('components:queries/absent.sql'), listed[0].what)
    assert.ok(listed[1].what.includes('components:../../v1/dist/queries/rows.sql'), listed[1].what)
    await page.close()
  } finally {
    served.stop()
    fs.rmSync(folder, { recursive: true, force: true })
    fs.rmSync(published, { recursive: true, force: true })
  }
})
