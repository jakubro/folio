/** Headless Chromium journeys, one per visible behaviour: table views and data files opened as pages. */

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"
import { test } from "node:test"
import { DuckDBInstance } from "@duckdb/node-api"
import type { Page } from "playwright"
import {
  base,
  caption,
  cells,
  context,
  frameOf,
  keepFrame,
  LEDGER,
  open,
  openData,
  panel,
  pathOf,
  root,
  snapshotOf,
  sourced,
  waitFor,
  waitText,
  write,
  writeData,
} from "./harness.ts"

test("Sort, Small tables: a header click sorts numbers as numbers, again in reverse, then as written", async () => {
  write({ "tables/ledger.md": LEDGER })
  const page = await open("tables/ledger.md")
  const small = await page.$eval(".markdown-body table", (table) => ({
    html: table.innerHTML,
    height: table.getBoundingClientRect().height,
  }))

  assert.deepEqual(await cells(page, 1, 1), ["10", "9", "100", ""])
  await page.click(".markdown-body table >> nth=1 >> th >> nth=1")
  assert.deepEqual(await cells(page, 1, 1), ["9", "10", "100", ""])
  assert.equal(await caption(page, 1), "4 rows · sorted by Count")
  await page.click(".markdown-body table >> nth=1 >> th >> nth=1")
  assert.deepEqual(await cells(page, 1, 1), ["100", "10", "9", ""])
  await page.click(".markdown-body table >> nth=1 >> th >> nth=1")
  assert.deepEqual(await cells(page, 1, 1), ["10", "9", "100", ""])
  assert.equal(await caption(page, 1), null)
  assert.deepEqual(
    await page.$eval(".markdown-body table", (table) => ({
      html: table.innerHTML,
      height: table.getBoundingClientRect().height,
    })),
    small,
  )
  await page.close()
})

test("a header sorts on Enter with its order announced; the filter button follows the last header shown and shows on focus; a hidden column comes back from the keyboard, and Tab leaves the panel past the table", async () => {
  write({ "tables/ledger.md": LEDGER })
  const page = await open("tables/ledger.md")
  const focused = () =>
    page.evaluate(() => {
      const element = document.activeElement as HTMLElement
      return element.matches("th") ? `th:${element.textContent}` : element.className
    })

  await page.focus(".markdown-body table >> nth=1 >> th >> nth=1")
  await page.keyboard.press("Enter")
  assert.deepEqual(await cells(page, 1, 1), ["9", "10", "100", ""])
  assert.equal(
    await page.getAttribute(".markdown-body table >> nth=1 >> th >> nth=1", "aria-sort"),
    "ascending",
  )
  await page.keyboard.press(" ")
  assert.equal(
    await page.getAttribute(".markdown-body table >> nth=1 >> th >> nth=1", "aria-sort"),
    "descending",
  )
  assert.ok(await page.isVisible(".table-control"))

  const last = await page.$$eval(".markdown-body table >> nth=1 >> th", (cells) => cells.length)
  for (let index = 2; index < last; index++) {
    await page.keyboard.press("Tab")
  }
  assert.equal(await focused(), "th:Note")
  await page.keyboard.press("Tab")
  assert.equal(await focused(), "icon-button table-control")
  await page.keyboard.press("Enter")
  await page.waitForSelector(".table-panel:not([hidden])")
  await page.keyboard.type("r")
  await page.keyboard.press("Escape")
  assert.match((await caption(page, 1)) ?? "", /^\d of 4 rows/)
  assert.equal(await focused(), "th:Item")

  await page.focus(".markdown-body table >> nth=1 >> th >> nth=-1")
  await page.keyboard.press("Tab")
  await page.keyboard.press("Shift+Tab")
  assert.equal(await focused(), "th:Note")
  await page.close()

  {
    write({
      "tables/keys.md": [
        "# Keys",
        "",
        "| Item | Count | Note |",
        "|---|---|---|",
        "| pear | 10 | ripe |",
        "| fig | 9 | dried |",
        "",
        "[After the table](#keys)",
      ].join("\n"),
    })
    const page = await open("tables/keys.md")
    await sourced(page)
    const focused = () =>
      page.evaluate(() => {
        const element = document.activeElement as HTMLElement
        return element.matches("th")
          ? `th:${element.textContent}`
          : element.matches("input[type=checkbox]")
            ? `box:${element.parentElement?.textContent}`
            : element.textContent || element.className
      })

    await panel(page, 0)
    await page.click('.table-panel li:nth-child(3) input[type="checkbox"]')
    await page.keyboard.press("Escape")
    assert.equal(await page.isVisible(".markdown-body th >> nth=2"), false)

    await page.focus(".markdown-body th >> nth=0")
    await page.keyboard.press("Tab")
    assert.equal(await focused(), "th:Count")
    await page.keyboard.press("Tab")
    assert.equal(await focused(), "icon-button table-control")
    await page.keyboard.press("Enter")
    await page.waitForSelector(".table-panel:not([hidden])")

    for (let step = 0; step < 20 && (await focused()) !== "box:Note"; step++) {
      await page.keyboard.press("Tab")
    }
    await page.keyboard.press(" ")
    assert.equal(await focused(), "box:Note")
    assert.equal(await page.isVisible(".markdown-body th >> nth=2"), true)

    for (let step = 0; step < 20 && (await focused()) !== "Show as written"; step++) {
      await page.keyboard.press("Tab")
    }
    await page.keyboard.press("Tab")
    assert.equal(await focused(), "After the table")
    assert.equal(await page.isVisible(".table-panel"), false)
    await page.close()
  }
})

test("a table's filter and a column's narrow the rows with a count, a column hides and returns, and a table with no header row sorts and filters through the panel", async () => {
  write({ "tables/ledger.md": LEDGER })
  const page = await open("tables/ledger.md")

  await panel(page, 1)
  await page.fill('.table-panel input[aria-label="Filter rows"]', "r")
  assert.deepEqual(await cells(page, 1, 0), ["pear", "apple", "fig"])
  assert.equal(await caption(page, 1), "3 of 4 rows")
  await page.fill('.table-panel input[aria-label="Filter Note"]', "e")
  assert.deepEqual(await cells(page, 1, 0), ["pear", "apple", "fig"])
  await page.fill('.table-panel input[aria-label="Filter Note"]', "rip")
  assert.deepEqual(await cells(page, 1, 0), ["pear"])
  assert.equal(await caption(page, 1), "1 of 4 rows")
  await page.fill('.table-panel input[aria-label="Filter rows"]', "")
  await page.fill('.table-panel input[aria-label="Filter Note"]', "")

  const shown = () =>
    page.$$eval(".markdown-body table >> nth=1 >> th", (heads) =>
      heads.filter((th) => getComputedStyle(th).display !== "none").map((th) => th.textContent),
    )
  await page.click('.table-panel label:has-text("Count") input')
  assert.deepEqual(await shown(), ["Item", "Note"])
  assert.equal(await caption(page, 1), "4 rows · 1 hidden column")
  await page.click('.table-panel label:has-text("Count") input')
  assert.deepEqual(await shown(), ["Item", "Count", "Note"])
  assert.equal(await caption(page, 1), null)
  await page.keyboard.press("Escape")

  assert.deepEqual(await cells(page, 2, 0), ["loose", "other"])
  await panel(page, 2)
  await page.click('.table-panel button[aria-label="Sort by Column 2"]')
  assert.deepEqual(await cells(page, 2, 0), ["other", "loose"])
  await page.fill('.table-panel input[aria-label="Filter rows"]', "extra")
  assert.deepEqual(await cells(page, 2, 0), ["other"])
  await page.keyboard.press("Escape")

  await panel(page, 3)
  await page.click('.table-panel button[aria-label="Sort by 5"]')
  assert.deepEqual(await cells(page, 3, 0), ["6", "7"])
  await page.close()
})

test("Long table: the first rows of a long table show, with a way to show the rest", async () => {
  write({ "tables/ledger.md": LEDGER })
  const page = await open("tables/ledger.md")

  assert.equal((await cells(page, 4, 0)).length, 50)
  assert.equal((await cells(page, 4, 0))[49], "run-50")
  await page.click('.markdown-body button:has-text("Show all 300 rows")')
  assert.equal((await cells(page, 4, 0)).length, 300)
  await page.click('.markdown-body button:has-text("Show the first 50 rows")')
  assert.equal((await cells(page, 4, 0)).length, 50)
  await page.close()
})

test("a view is kept through saves: a sorted, filtered table keeps its view while the file and other tabs see it as written, and a data page keeps the view chosen, its rows loaded and its open records through a theme switch and a live change", async () => {
  write({ "tables/ledger.md": LEDGER })
  const page = await open("tables/ledger.md")

  await sourced(page)
  await page.click(".markdown-body table >> nth=1 >> th >> nth=1")
  await panel(page, 1)
  await page.click('.table-panel label:has-text("Note") input')
  await page.fill('.table-panel input[aria-label="Filter rows"]', "p")
  await page.keyboard.press("Escape")
  assert.deepEqual(await cells(page, 1, 0), ["apple", "pear"])

  const other = await open("tables/ledger.md")
  assert.deepEqual(await cells(other, 1, 0), ["pear", "apple", "fig", "kiwi"])
  assert.equal(fs.readFileSync(path.join(root, "tables/ledger.md"), "utf8"), LEDGER)
  await other.close()

  write({ "tables/ledger.md": LEDGER.replace("Above the tables.", "Above the tables, edited.") })
  await waitText(page, "edited")
  assert.deepEqual(await cells(page, 1, 0), ["apple", "pear"])

  write({
    "tables/ledger.md": LEDGER.replace("Above the tables.", "Above the tables, edited.").replace(
      "| fig | 100 | dried |",
      "| plum | 1 | soft |\n| fig | 100 | dried |",
    ),
  })
  await waitFor(async () => (await cells(page, 1, 0)).join() === "plum,apple,pear")
  assert.equal(await caption(page, 1), "3 of 5 rows · sorted by Count · 1 hidden column")
  await page.close()

  {
    const records = (count: number, changed: (n: number) => boolean = () => false) =>
      Array.from({ length: count }, (_, n) => ({
        n,
        kind: n === 0 && changed(n) ? "write" : ["read", "write", "scan"][n % 3],
        note: changed(n) ? `note ${n} changed` : `note ${n}`,
      }))
    const lines = (rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("")
    write({ "kept/rows.jsonl": lines(records(1000)), "kept/log.jsonl": lines(records(50)) })
    const page = await openData("kept/rows.jsonl")
    const chosen = () =>
      page.$eval('.data-switch[aria-pressed="true"]:not(:has-text("Statistics"))', (choice) =>
        (choice as HTMLElement).innerText.trim(),
      )
    const rows = (selector = ".data-page > table:not(.data-list)") =>
      page.$$eval(`${selector} > tbody > tr:not([data-follows])`, (found) => found.length)
    const bar = () =>
      page
        .$eval(".data-more-rows", (shown) =>
          (shown as HTMLElement).hidden ? "" : shown.textContent,
        )
        .catch(() => "")
    const switchTheme = async () => {
      const was = await page.evaluate(() => document.documentElement.dataset.theme)
      await page.click('button[title="Switch theme"]')
      await page.waitForFunction((t) => document.documentElement.dataset.theme !== t, was)
      await page.waitForTimeout(500)
    }
    const save = (changed: (n: number) => boolean) =>
      write({ "kept/rows.jsonl": lines(records(1000, changed)) })
    await page.waitForSelector(".data-page > table > tbody > tr")

    await page.click('.data-switch:has-text("Tree")')
    await switchTheme()
    assert.equal(await chosen(), "Tree")
    assert.equal(
      await page.$$eval(".data-page > .data-tree:not([hidden])", (trees) => trees.length),
      1,
    )

    await page.click('.outline .data-field:has(.data-field-name:text-is("kind"))')
    await page.click('.outline .data-compare-by:has-text("Compare every field by kind")')
    await page.waitForSelector(".data-compare")
    await switchTheme()
    assert.equal(await chosen(), "Compare")
    assert.equal(await page.$$eval(".data-compare:not([hidden])", (shown) => shown.length), 1)
    save((n) => n === 0)
    await waitFor(async () =>
      (
        await page.$$eval(".data-compare-table > thead th", (cells) =>
          cells.map((cell) => (cell as HTMLElement).innerText.replace(/\s+/g, " ").trim()),
        )
      ).includes("write 334 records"),
    )
    assert.equal(await chosen(), "Compare")

    await page.click('.data-switch:has-text("Table")')
    for (const count of [400, 600]) {
      await page.click(".data-more-rows button")
      await waitFor(async () => (await rows()) === count)
    }
    save((n) => n === 0 || n === 450)
    await waitFor(
      async () =>
        (
          await page.$$eval(
            ".data-page > table:not(.data-list) > tbody > tr:not([data-follows])",
            (found) => found.map((row) => (row as HTMLTableRowElement).cells[2]?.textContent),
          )
        )[450] === "note 450 changed",
    )
    assert.equal(await rows(), 600)
    assert.equal(await bar(), "600 of 1,000 shown Show 200 more")
    assert.equal(await chosen(), "Table")

    await page.click('.data-switch:has-text("Records")')
    await page.click(".data-page table.data-list > tbody > tr >> nth=2")
    await page.waitForSelector(".data-page table.data-list > tbody > tr.data-record")
    save((n) => n === 0 || n === 450 || n === 5)
    await waitFor(async () =>
      page.$$eval(".data-page table.data-list > tbody > tr", (found) =>
        found.some((row) => row.textContent?.includes("note 5 changed")),
      ),
    )
    assert.equal(await chosen(), "Records")
    assert.deepEqual(
      await page.$$eval(".data-page table.data-list > tbody > tr.data-record", (open) =>
        open.map((row) => row.previousElementSibling?.textContent?.includes("note 2")),
      ),
      [true],
    )

    await page.goto(`${base}/kept/rows.jsonl`)
    await page.waitForSelector(".data-page > table > tbody > tr")
    assert.equal(await chosen(), "Table")
    assert.equal(await rows(), 200)
    assert.equal(await bar(), "200 of 1,000 shown Show 200 more")

    await page.goto(`${base}/kept/log.jsonl`)
    await page.waitForSelector(".data-page > table > tbody > tr")
    await page.waitForTimeout(300)
    await page.click('.data-switch:has-text("Records")')
    for (const count of [51, 52, 53]) {
      fs.appendFileSync(
        path.join(root, "kept/log.jsonl"),
        lines([{ n: count - 1, kind: "read", note: "late" }]),
      )
      await waitFor(async () => (await rows(".data-page table.data-list")) === count)
      assert.equal(await chosen(), "Records")
    }

    const nested = (count: number) =>
      lines(records(count).map((record) => ({ ...record, meta: { from: "log" } })))
    write({ "kept/nested.jsonl": nested(20) })
    await page.goto(`${base}/kept/nested.jsonl`)
    await page.waitForSelector(".data-page .data-switch")
    await page.waitForTimeout(300)
    await page.click('.data-switch:has-text("Tree")')
    await page.click(
      ".data-page > .data-tree > .data-tree >> nth=3 >> details.data-tree >> summary",
    )
    write({ "kept/nested.jsonl": nested(21) })
    await waitFor(
      async () =>
        (await page.$$eval(".data-page > .data-tree > .data-tree", (items) => items.length)) === 21,
    )
    assert.equal(await chosen(), "Tree")
    assert.deepEqual(
      await page.$$eval(".data-page > .data-tree > .data-tree details.data-tree[open]", (open) =>
        open.map((branch) => (branch.parentElement as HTMLElement).dataset.key),
      ),
      ["3"],
    )
    await page.close()
  }
})

test("Tabular file, Nested file, Database: data files open as tables, trees and lists of tables", async () => {
  await writeData()
  const page = await openData("store/visits.csv")

  assert.equal(await page.$eval(".markdown-body h1", (h) => h.textContent), "visits.csv")
  assert.match(
    await page.$eval(".data-info", (p) => p.textContent ?? ""),
    /^CSV · \d+ bytes · 3 rows$/,
  )
  assert.deepEqual(
    await page.$$eval(".markdown-body th", (cells) => cells.map((cell) => cell.textContent)),
    ["city", "visits"],
  )
  assert.deepEqual(
    await page.$$eval(".markdown-body tbody td", (cells) => cells.map((cell) => cell.textContent)),
    ["Oslo", "1204", "Lima", "87", "Rome", "9"],
  )

  for (const [file, first] of [
    ["store/visits.jsonl", "Oslo"],
    ["store/visits.parquet", "0"],
    ["store/visits.tsv", "Oslo"],
  ]) {
    await page.goto(`${base}/${file}`)
    await page.waitForSelector(".markdown-body tbody td")
    assert.equal(
      await page.$eval(".markdown-body tbody td", (cell) => cell.textContent),
      first,
      file,
    )
  }

  await page.goto(`${base}/store/kit.json`)
  await page.waitForSelector(".data-tree")
  assert.equal(await page.$eval(".data-tree > summary", (s) => s.textContent), "{2}")
  assert.equal(await page.$eval(".data-tree", (d) => (d as HTMLDetailsElement).open), true)
  await page.click(".data-tree > summary")
  assert.equal(await page.$eval(".data-tree", (d) => (d as HTMLDetailsElement).open), false)

  write({ "store/ids.json": '{"id": 1234567890123456789, "code": "1234567890123456789"}' })
  await page.goto(`${base}/store/ids.json`)
  await page.waitForSelector(".data-leaf")
  assert.deepEqual(
    await page.$$eval(".data-leaf", (leaves) =>
      leaves.map((leaf) => `${leaf.querySelector("span")?.className} ${leaf.textContent}`),
    ),
    ["data-number id: 1234567890123456789", 'data-string code: "1234567890123456789"'],
  )
  write({ "store/big.json": "1234567890123456789" })
  await page.goto(`${base}/store/big.json`)
  await page.waitForSelector(".data-leaf")
  assert.equal(
    await page.$eval(
      ".data-leaf",
      (leaf) => `${leaf.querySelector("span")?.className} ${leaf.textContent}`,
    ),
    "data-number 1234567890123456789",
  )

  await page.goto(`${base}/store/people.yaml`)
  await page.waitForSelector(".markdown-body tbody td")
  assert.deepEqual(
    await page.$$eval(".markdown-body tbody td", (cells) => cells.map((cell) => cell.textContent)),
    ["ada", "36", "bob", ""],
  )
  await page.click('.data-switch:has-text("Tree")')
  assert.equal(await page.isVisible(".markdown-body table"), false)
  assert.equal(await page.isVisible(".data-tree"), true)

  await page.goto(`${base}/store/shop.sqlite`)
  await page.waitForSelector(".markdown-body h2")
  assert.deepEqual(
    await page.$$eval(".markdown-body h2", (headings) => headings.map((h) => h.textContent)),
    ["orders"],
  )
  assert.match(
    await page.$eval(".markdown-body h2 + .data-info", (p) => p.textContent ?? ""),
    /^12 rows · id INTEGER, item TEXT · Open the whole table$/,
  )
  assert.equal(await page.$$eval(".markdown-body tbody tr", (rows) => rows.length), 10)
  await page.click('a:has-text("Open the whole table")')
  await page.waitForSelector(".markdown-body h1:has-text('orders')")
  assert.equal(await page.$$eval(".markdown-body tbody tr", (rows) => rows.length), 12)
  assert.equal(new URL(page.url()).search, "?table=orders")

  await page.goto(`${base}/store/shop.duckdb`)
  await page.waitForSelector(".markdown-body h2")
  assert.deepEqual(
    await page.$$eval(".markdown-body h2", (headings) => headings.map((h) => h.textContent)),
    ["stock"],
  )
  await page.close()
})

test("Large file, Broken file: a large file shows its start and says so; a malformed one says what is wrong", async () => {
  await writeData()
  const item = `{"key": "${"x".repeat(1000)}"},`
  write({ "store/huge.json": `[${item.repeat(21 * 1024)}{}]` })

  const page = await openData("store/huge.json")
  assert.match(
    await page.$eval(".data-info", (p) => p.textContent ?? ""),
    /^JSON · 21 MB · too large to show whole; showing its start$/,
  )
  assert.ok(
    (await page.$eval(".markdown-body pre", (pre) => pre.textContent ?? "")).startsWith(`[${item}`),
  )

  await page.goto(`${base}/store/many.parquet`)
  await page.waitForSelector(".markdown-body tbody td")
  assert.match(
    await page.$eval(".data-info", (p) => p.textContent ?? ""),
    /^PARQUET · .+ · 6,000 rows$/,
  )

  await page.goto(`${base}/store/broken.csv`)
  await page.waitForSelector(".data-error")
  const error = await page.$eval(".data-error", (p) => p.textContent ?? "")
  assert.match(error, /store\/broken\.csv/)
  assert.match(error, /\n\n1 row could not be read and is left out\.$/)
  assert.deepEqual(
    await page.$$eval(".markdown-body tbody td", (cells) => cells.map((cell) => cell.textContent)),
    ["Oslo", "1204", "Rome", "9"],
  )
  await page.close()
})

test("Growing file: rows appended to an open data file appear as they arrive", async () => {
  await writeData()
  const page = await openData("store/visits.csv")

  fs.appendFileSync(path.join(root, "store/visits.csv"), "Kyiv,44\n")
  await page.waitForFunction(() =>
    document.querySelector(".markdown-body")?.textContent?.includes("Kyiv"),
  )
  fs.appendFileSync(path.join(root, "store/visits.csv"), "Baku,5\n")
  await page.waitForFunction(() =>
    document.querySelector(".markdown-body")?.textContent?.includes("Baku"),
  )
  assert.match(await page.$eval(".data-info", (p) => p.textContent ?? ""), /5 rows$/)
  await page.close()
})

test("Largest first, Smallest first, Text, As written, Every reader, A small file, Live: a data page's sort orders the whole file", async () => {
  const head = Array.from({ length: 5000 }, (_, i) => ({ ms: 1000 + i, name: `m-${i}` }))
  const tail = Array.from({ length: 1000 }, (_, i) => ({ ms: i * 7, name: `a-${i}` }))
  const lines = (records: { ms: number; name: string }[]) =>
    records.map((record) => `${JSON.stringify(record)}\n`).join("")
  write({
    "big/rows.jsonl": lines([...head, ...tail]),
    "big/rows.csv": `ms,name\n${[...head, ...tail].map(({ ms, name }) => `${ms},${name}`).join("\n")}\n`,
    "big/rows.tsv": `ms\tname\n${[...head, ...tail].map(({ ms, name }) => `${ms}\t${name}`).join("\n")}\n`,
    "big/small.csv": "ms,name\n5,b\n50,a\n7,c\n",
  })
  const sqlite = new DatabaseSync(path.join(root, "big/rows.sqlite"))
  sqlite.exec(
    `begin; create table spread (ms integer, name text); ${[...head, ...tail].map(({ ms, name }) => `insert into spread values (${ms}, '${name}');`).join(" ")} commit;`,
  )
  sqlite.close()
  const duck = await DuckDBInstance.create(path.join(root, "big/rows.duckdb"))
  const connection = await duck.connect()
  await connection.run(
    `create table spread as select * from read_json('${path.join(root, "big/rows.jsonl")}')`,
  )
  await connection.run(`copy spread to '${path.join(root, "big/rows.parquet")}' (format parquet)`)
  connection.closeSync()
  duck.closeSync()

  const page = await openData("big/rows.jsonl")
  const first = async (column: number, count = 3) => (await cells(page, 0, column)).slice(0, count)
  const sorted = async (column: number, wanted: string[]) => {
    await waitFor(
      async () => JSON.stringify(await first(column, wanted.length)) === JSON.stringify(wanted),
    )
  }

  assert.deepEqual(await first(0), ["1000", "1001", "1002"])
  await page.click(".markdown-body th >> nth=0")
  await sorted(0, ["0", "7", "14"])
  await page.click(".markdown-body th >> nth=0")
  await sorted(0, ["6993", "6986", "6979"])
  await page.click(".markdown-body th >> nth=0")
  await sorted(0, ["1000", "1001", "1002"])
  await page.click(".markdown-body th >> nth=1")
  await waitFor(async () => (await first(1, 1))[0] === "a-0")

  for (const [name, table] of [
    ["big/rows.csv", ""],
    ["big/rows.tsv", ""],
    ["big/rows.parquet", ""],
    ["big/rows.sqlite", "?table=spread"],
    ["big/rows.duckdb", "?table=spread"],
  ]) {
    await page.goto(`${base}/${name}${table}`)
    await page.waitForSelector(".markdown-body tbody td")
    await page.click(".markdown-body th >> nth=0")
    await page.click(".markdown-body th >> nth=0")
    await sorted(0, ["6993", "6986", "6979"])
  }

  await page.goto(`${base}/big/rows.sqlite`)
  await page.waitForSelector(".markdown-body tbody td")
  await page.click(".markdown-body th >> nth=0")
  await sorted(0, ["0", "7", "14"])

  await page.goto(`${base}/big/small.csv`)
  await page.waitForSelector(".markdown-body tbody td")
  await page.click(".markdown-body th >> nth=0")
  assert.deepEqual(await first(0), ["5", "7", "50"])

  await page.goto(`${base}/big/rows.jsonl`)
  await page.waitForSelector(".markdown-body tbody td")
  await page.click(".markdown-body th >> nth=0")
  await page.click(".markdown-body th >> nth=0")
  await sorted(0, ["6993", "6986", "6979"])
  fs.appendFileSync(path.join(root, "big/rows.jsonl"), lines([{ ms: 9000, name: "z-0" }]))
  await sorted(0, ["9000", "6993", "6986"])
  await page.close()
})

test("Linked, Tree toggle: a link to a data file opens it inside Folio; the tree lists data files only when asked", async () => {
  await writeData()
  const page = await open("store/index.md")

  assert.deepEqual(await treeNames(page, "store"), ["index.md"])
  await keepFrame(page)
  await page.click('a[href="visits.csv"]')
  await page.waitForSelector(".markdown-body tbody td")
  assert.equal((await frameOf(page)).kept, true)
  assert.equal(await pathOf(page), "store/visits.csv")

  await page.hover(".tree")
  await page.click(".tree-data")
  await waitFor(async () => (await treeNames(page, "store")).includes("visits.csv"))
  assert.ok((await treeNames(page, "store")).includes("shop.sqlite"))
  await page.click(".tree-data")
  await waitFor(async () => !(await treeNames(page, "store")).includes("visits.csv"))
  assert.deepEqual(await treeNames(page, "store"), ["index.md"])
  await page.close()
})

test("Records under a key, Records by key, Sections stay a tree, A nested cell, Cell width, Open a record, Sideways, Mixed records, Uniform records, Embeds, Theme: nested and mixed records read on a data page", async () => {
  const sentence = "A long remark about the pump that keeps going for many words. ".repeat(4)
  const incidents = Array.from({ length: 50 }, (_, i) => ({
    id: `I-${String(i).padStart(2, "0")}`,
    kind: ["drift", "gap", "spike"][i % 3],
    gauge: `tide.level_${i}`,
    since: "2026-03-01 onward",
    size: i * 3,
    cause: "a gauge reset",
    test: "count by day",
    remedy: "drop the reset days",
    owner: "harbour",
  }))
  const scores = Object.fromEntries(
    Array.from({ length: 54 }, (_, i) => [
      `p${i % 2}|calm|B${i % 6}`.concat(`|${i}`),
      {
        n: 100 + i,
        early: 0.5,
        late: 0.6,
        gap: -0.1,
        only_early: i,
        only_late: 2,
        shared: 40,
        missed: 3,
      },
    ]),
  )
  const checks = Array.from({ length: 22 }, (_, i) => ({
    id: `u-${String(i).padStart(3, "0")}`,
    checks: [
      {
        method: "manual",
        result: "fail",
        basis: null,
        cause: "counts the opening dial reading",
      },
      { method: "logged", result: "pass", basis: "trend", cause: "the window is right" },
    ],
    remarks: i % 2 ? null : "checked twice",
  }))
  const kinds = ["arrival", "departure", "inspection", "delay", "note"]
  const voyages = Array.from({ length: 46 }, (_, i) => ({
    voyage: "v-1",
    kind: kinds[i % 5],
    [`${kinds[i % 5]}_field`]: `value ${i}`,
    [`${kinds[i % 5]}_more`]: { at: i, by: kinds[i % 5] },
  }))
  const lines = (records: object[]) =>
    records.map((record) => `${JSON.stringify(record)}\n`).join("")
  write({
    "records/ledger.yaml": JSON.stringify({
      season: 7,
      shares: { north: 0.4, south: 0.6 },
      port: "harbour",
      incidents,
    }),
    "records/scores.json": JSON.stringify({ tallies: scores, meta: { season: 1 } }),
    "records/sections.json": JSON.stringify({
      server: { port: 80, hosts: ["a"] },
      logging: { level: "info" },
      features: { beta: true, gamma: false },
    }),
    "records/checks.jsonl": lines(checks),
    "records/voyages.jsonl": lines(voyages),
    "records/uniform.jsonl": lines(
      Array.from({ length: 30 }, (_, i) => ({ id: i, name: `n${i}`, size: i * 2 })),
    ),
    "records/embed.md": "# Embed\n\n{table: checks.jsonl}\n",
  })
  const duck = await DuckDBInstance.create()
  const connection = await duck.connect()
  await connection.run(
    `copy (select {'kind': 'pump', 'spare': null, 'size': 3} as part, [1, 2, 3] as levels, map {'north': 1, 'south': 2} as sites, '${sentence}' as words, '${"k".repeat(40)}' as code, ${Array.from({ length: 8 }, (_, i) => `'${sentence}' as wide_${i}`).join(", ")} from range(3)) to '${path.join(root, "records/shapes.parquet")}' (format parquet)`,
  )
  connection.closeSync()
  duck.closeSync()

  const page = await openData("records/ledger.yaml")
  const pressed = () =>
    page.$$eval(".data-switch[aria-pressed='true']", (buttons) =>
      buttons.map((b) => b.textContent).filter((label) => label !== "Statistics"),
    )
  await page.waitForSelector(".data-tree table")

  assert.equal(await page.$$eval(".data-tree table > tbody > tr", (rows) => rows.length), 50)
  assert.equal(await page.$eval(".data-tree table th", (th) => th.textContent), "id")
  assert.ok((await page.$eval(".data-page", (p) => p.textContent ?? "")).includes("season: 7"))

  await page.goto(`${base}/records/scores.json`)
  await page.waitForSelector(".data-tree table")
  assert.deepEqual(
    await page.$eval(".data-tree table > tbody > tr", (row) =>
      [...(row as HTMLTableRowElement).cells].slice(0, 2).map((cell) => cell.textContent),
    ),
    ["p0|calm|B0|0", "100"],
  )
  assert.equal(await page.$eval(".data-tree table th", (th) => th.textContent), "")

  await page.goto(`${base}/records/sections.json`)
  await page.waitForSelector(".data-tree")
  assert.equal(await page.$$eval(".data-page table", (tables) => tables.length), 0)

  await page.goto(`${base}/records/checks.jsonl`)
  await page.waitForSelector(".data-page table")
  assert.deepEqual(await pressed(), ["Table"])
  const nested = await page.$eval(
    ".data-page table > tbody > tr > td:nth-child(2) .data-cell",
    (cell) => cell.textContent ?? "",
  )
  assert.match(nested, /^2\{method manual result fail cause/)
  assert.doesNotMatch(nested, /["']|basis null/)

  await page.click(".data-page table > tbody > tr >> nth=0")
  const opened = ".data-page table > tbody > tr.data-record"
  await page.waitForSelector(opened)
  assert.deepEqual(
    await page.$$eval(`${opened} > td > .data-record-body > dl > dt`, (names) =>
      names.map((n) => n.textContent),
    ),
    ["id", "checks", "remarks"],
  )
  assert.equal(await page.$$eval(`${opened} table > tbody > tr`, (rows) => rows.length), 2)
  await page.click(`${opened} table > tbody > tr >> nth=0`)
  await page.waitForSelector(`${opened} tr.data-record`)
  assert.equal(
    await page.$eval(`${opened} tr.data-record .data-empty`, (empty) => empty.textContent),
    "Empty: basis",
  )
  await page.click(".data-page table > tbody > tr >> nth=0")
  assert.equal(await page.$$eval(opened, (rows) => rows.length), 0)
  await page.click(".data-page table > tbody > tr >> nth=1")
  await page.waitForSelector(opened)
  assert.ok(
    (await page.$eval(`${opened} .data-empty`, (empty) => empty.textContent))?.includes("remarks"),
  )

  await page.goto(`${base}/records/shapes.parquet`)
  await page.waitForSelector(".data-page table")
  const cell = (column: number) =>
    page.$eval(
      `.data-page table > tbody > tr > td:nth-child(${column}) .data-cell`,
      (shown) => shown.textContent?.trim() ?? "",
    )
  assert.equal(await cell(1), "kind pump size 3")
  assert.equal(await cell(2), "31, 2, 3")
  assert.equal(await cell(3), "north 1 south 2")

  const scrolled = await page.$eval(".data-page table", (table) => {
    table.scrollLeft = 600
    return table.scrollLeft
  })
  assert.ok(scrolled > 0, "the table does not scroll sideways")
  await page.click(".data-page table > tbody > tr >> nth=0", { position: { x: 650, y: 10 } })
  await page.waitForSelector(opened)
  const fits = await page.$eval(opened, (record) => {
    const table = record.closest("table") as HTMLTableElement
    const body = (record.querySelector(".data-record-body") as HTMLElement).getBoundingClientRect()
    const shown = table.getBoundingClientRect()
    return [Math.round(body.left - shown.left), Math.round(shown.right - body.right)]
  })
  assert.ok(fits[0] >= 0 && fits[1] >= 0, `record at ${fits} from the table's edges`)

  await page.goto(`${base}/records/voyages.jsonl`)
  await page.waitForSelector(".data-page table")
  assert.deepEqual(await pressed(), ["Records"])
  assert.match(
    await page.$eval(".data-shared", (shared) => shared.textContent ?? ""),
    /^Every record: voyage v-1/,
  )
  assert.equal(
    await page.$$eval(".data-page table.data-list > tbody > tr", (rows) => rows.length),
    46,
  )
  const first = await page.$eval(
    ".data-page table.data-list > tbody > tr",
    (row) => row.textContent ?? "",
  )
  assert.ok(
    first.includes("arrival_field") &&
      !first.includes("inspection_field") &&
      !first.includes("voyage"),
  )
  await page.click('.data-switch:has-text("Table")')
  assert.deepEqual(await pressed(), ["Table"])
  assert.ok(await page.isVisible(".data-page table:not(.data-list)"))
  await page.click('.data-switch:has-text("Tree")')
  assert.ok(await page.isVisible(".data-page > .data-tree"))

  await page.goto(`${base}/records/uniform.jsonl`)
  await page.waitForSelector(".data-page table")
  assert.deepEqual(await pressed(), ["Table"])

  await page.goto(`${base}/records/embed.md`)
  await page.waitForSelector(".embed-table table")
  const embedded = await page.$eval(
    ".embed-table table > tbody > tr > td:nth-child(2)",
    (td) => td.textContent ?? "",
  )
  assert.match(embedded, /method manual/)
  assert.doesNotMatch(embedded, /"/)
  await page.close()
})

test("Numbers and dates, Few values, One value, Free text, Gaps, Hover, Off, The panel, A field, Filter by a value, Filter by a range, As a query, Whole file, A document of keys, Theme: every column shows its spread, and the side panel lists the fields", async () => {
  const day = (n: number) =>
    new Date(Date.UTC(2026, 0, 1) + n * 86_400_000).toISOString().slice(0, 10)
  const runs = Array.from({ length: 6000 }, (_, i) => ({
    ms: Math.round(10 * Math.exp(i / 650)),
    at: day(Math.floor(i / 24)),
    kind: [
      "read",
      "read",
      "read",
      "read",
      "write",
      "write",
      "write",
      "scan",
      "scan",
      i % 20 < 10 ? "sort" : "join",
    ][i % 10],
    port: "harbour",
    note: `note ${i}`,
    tag: `t${i % 300}`,
    spare: i % 2 ? null : i,
    db: i < 5000 ? "alpha" : i % 2 ? "beta" : "gamma",
    ...(i < 5000 && { extra: `x${i % 7}` }),
  }))
  const crew = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `c-${i}`,
      shift: ["day", "night"][i % 2],
      hours: 6 + (i % 5),
    }))
  write({
    "stats/runs.jsonl": runs.map((run) => `${JSON.stringify(run)}\n`).join(""),
    "stats/crew.json": JSON.stringify(crew(30)),
    "stats/ledger.yaml": JSON.stringify({
      season: 7,
      owners: crew(3),
      log: Array.from({ length: 60 }, (_, i) => `entry ${i}`),
      port: "harbour",
      incidents: crew(30),
    }),
  })
  const sqlite = new DatabaseSync(path.join(root, "stats/crew.sqlite"))
  sqlite.exec(
    `begin; create table crew (id text, shift text, hours integer); ${crew(30)
      .map(({ id, shift, hours }) => `insert into crew values ('${id}', '${shift}', ${hours});`)
      .join(" ")} commit;`,
  )
  sqlite.close()

  const page = await openData("stats/runs.jsonl")
  const column = (name: string) => Object.keys(runs[0]).indexOf(name)
  const strip = (name: string) =>
    page.$eval(
      `.data-page table > thead > tr.data-stats > td:nth-child(${column(name) + 1})`,
      (cell) => cell.textContent ?? "",
    )
  const ends = (name: string) =>
    page.$eval(
      `.data-page table > thead > tr.data-stats > td:nth-child(${column(name) + 1}) .data-ends`,
      (shown) => shown.textContent ?? "",
    )
  const bins = (name: string) =>
    page.$$eval(
      `.data-page table > thead > tr.data-stats > td:nth-child(${column(name) + 1}) .data-chart title`,
      (titles) => titles.map((title) => title.textContent ?? ""),
    )
  const field = (name: string) =>
    page.locator(".outline .data-field", {
      has: page.locator(".data-field-name", { hasText: new RegExp(`^${name}$`) }),
    })
  const filtered = () => page.$eval(".data-filter", (bar) => bar.textContent ?? "").catch(() => "")
  const panelHead = () => page.$eval(".outline .data-panel-head", (head) => head.textContent ?? "")
  await page.waitForSelector(".data-page table > thead > tr.data-stats .data-chart")

  const spread = await bins("ms")
  assert.equal(spread.length, 20)
  assert.ok(
    spread.every((title) => /^\d[\d,]* · \S+ to \S+$/.test(title)),
    spread[0],
  )
  const counts = spread.map((title) => Number(title.split(" · ")[0].replaceAll(",", "")))
  assert.ok(
    Math.min(...counts) >= 150 && Math.max(...counts) < 1800,
    `a long tail on a linear scale: ${counts}`,
  )
  assert.equal(
    counts.reduce((sum, n) => sum + n, 0),
    6000,
  )
  assert.equal(await ends("ms"), "10101.91K")
  assert.equal(await ends("at"), "2026-01-012026-09-07")
  assert.equal(await strip("kind"), "read40%write30%scan20%2 more")
  assert.equal(await strip("port"), "all harbour")
  assert.equal(await strip("note"), "all 6,000 distinct")
  assert.equal(await strip("tag"), "300 distinct")
  assert.match(await strip("spare"), /50% missing$/)
  assert.equal(await strip("db"), "alpha83%beta8%gamma8%")

  await page.click('.data-switch:has-text("Statistics")')
  assert.equal(await page.isVisible(".data-page tr.data-stats"), false)
  await page.click('.data-switch:has-text("Statistics")')
  assert.equal(await page.isVisible(".data-page tr.data-stats"), true)

  assert.equal(await panelHead(), "6,000 records · 9 fields")
  assert.deepEqual(
    await page.$$eval(".outline .data-field-name", (names) => names.map((n) => n.textContent)),
    ["ms", "at", "kind", "port", "note", "tag", "spare", "db", "extra"],
  )
  assert.equal(await field("ms").locator("svg.data-chart").count(), 1)
  assert.equal(await field("kind").locator(".data-field-count").textContent(), "5")
  assert.deepEqual(
    await page.$$eval(".outline .data-field:has(.data-meter) .data-field-name", (names) =>
      names.map((n) => n.textContent),
    ),
    ["spare", "extra"],
  )

  await field("kind").click()
  assert.deepEqual(
    await page.$$eval(".outline .data-field-detail .data-top-line", (lines) =>
      lines.map((line) => line.textContent),
    ),
    ["read2,400", "write1,800", "scan1,200", "join300", "sort300"],
  )
  await page.waitForSelector(".data-page table > thead > tr > th.data-flash")
  assert.equal(await page.$eval("th.data-flash", (th) => th.textContent), "kind")
  await field("kind").click()
  await field("ms").click()
  assert.equal(
    await page.$eval(".outline .data-field-detail svg.data-chart", (svg) =>
      svg.getAttribute("width"),
    ),
    "196",
  )
  await page.click('.outline .data-field-detail button:has-text("Largest first")')
  await waitFor(async () => (await cells(page, 0, 0))[0] === "101907")
  await page.click('.outline .data-field-detail button:has-text("Smallest first")')
  await waitFor(async () => (await cells(page, 0, 0))[0] === "10")
  await field("ms").click()

  await field("kind").click()
  await page.click('.outline .data-field-detail .data-top-line:has-text("write")')
  await waitFor(async () => (await filtered()) === "kind = write · 1,800 of 6,000 records Clear")
  assert.match(await page.evaluate(() => location.search), /filter=/)
  await page.waitForSelector(".outline .data-panel-filter")
  assert.equal(await panelHead(), "1,800 records · 9 fields")
  assert.equal(await strip("kind"), "all write")
  assert.ok((await cells(page, 0, column("kind"))).every((kind) => kind === "write"))
  const query = await page.$eval(
    ".outline .data-panel-query code",
    (code) => code.textContent ?? "",
  )
  assert.equal(query, "select *\nfrom '/stats/runs.jsonl'\nwhere kind = 'write'")
  assert.equal(await page.locator(".outline .data-panel-query .code-copy").count(), 1)

  await page.goBack()
  await waitFor(async () => (await filtered()) === "")
  await waitFor(async () => (await panelHead()) === "6,000 records · 9 fields")

  await page.click(
    `.data-page tr.data-stats > td:nth-child(${column("db") + 1}) .data-top-line:has-text("beta")`,
  )
  await waitFor(async () => (await filtered()) === "db = beta · 500 of 6,000 records Clear")
  assert.equal(
    await page.isVisible(`.data-page table > thead > tr > th:nth-child(${column("extra") + 1})`),
    false,
  )
  assert.equal(
    await page.isVisible(`.data-page table > tbody > tr > td:nth-child(${column("extra") + 1})`),
    false,
  )
  assert.equal(await panelHead(), "500 records · 7 fields")
  assert.equal(
    await page.$eval(".outline .data-panel-empties summary", (summary) => summary.textContent),
    "2 fields empty in every record counted",
  )
  await page.click('.data-filter .data-switch:has-text("Clear")')
  await waitFor(async () => (await filtered()) === "")

  await page.waitForSelector(
    `.data-page tr.data-stats > td:nth-child(${column("at") + 1}) .data-pick`,
  )
  const range = await page.$eval(
    `.data-page tr.data-stats > td:nth-child(${column("at") + 1}) .data-pick title`,
    (title) => title.textContent ?? "",
  )
  const [inRange, label] = range.split(" · ")
  await page.click(
    `.data-page tr.data-stats > td:nth-child(${column("at") + 1}) .data-pick >> nth=0`,
  )
  await waitFor(
    async () => (await filtered()) === `at ${label} · ${inRange} of 6,000 records Clear`,
  )
  const [from, to] = label.split(" to ")
  assert.ok(
    (await cells(page, 0, column("at"))).every((at) => at >= from && at <= to),
    `the dates kept lie from ${from} to ${to}`,
  )

  write({ "stats/query.md": `# Query\n\n\`\`\`sql query\n${query}\n\`\`\`\n` })
  await page.goto(`${base}/stats/query.md`)
  await page.waitForSelector(".query-result table")
  assert.equal(await page.$$eval(".query-result table > tbody > tr", (rows) => rows.length), 1800)

  await page.goto(`${base}/stats/crew.sqlite?table=crew`)
  await page.waitForSelector(".data-page tr.data-stats .data-top-line")
  assert.equal(await panelHead(), "30 records · 3 fields")
  assert.match(
    await page.$eval(".outline .data-panel-query code", (code) => code.textContent ?? ""),
    /^select \*\nfrom '\/stats\/crew\.sqlite#crew'$/,
  )

  await page.goto(`${base}/stats/crew.json`)
  await page.click('.data-page tr.data-stats > td:nth-child(2) .data-top-line:has-text("night")')
  await waitFor(async () => (await filtered()) === "shift = night · 15 of 30 records Clear")
  await page.waitForSelector(".outline .data-panel-filter")
  const listed = await page.$eval(
    ".outline .data-panel-query code",
    (code) => code.textContent ?? "",
  )
  assert.equal(listed, `select *\nfrom '/stats/crew.json'\nwhere "shift" = 'night'`)
  write({ "stats/listed.md": `# Listed\n\n\`\`\`sql query\n${listed}\n\`\`\`\n` })
  await page.goto(`${base}/stats/listed.md`)
  await page.waitForSelector(".query-result table")
  assert.equal(await page.$$eval(".query-result table > tbody > tr", (rows) => rows.length), 15)

  await page.goto(`${base}/stats/ledger.yaml`)
  await page.waitForSelector(".outline .data-panel")
  assert.deepEqual(
    await page.$$eval(".outline .data-field-name", (names) => names.map((n) => n.textContent)),
    ["season", "owners", "log", "port", "incidents"],
  )
  const placed = () =>
    page.$eval(".data-page > .data-tree > [data-key='incidents']", (place) => {
      const top = place.getBoundingClientRect().top
      return (
        top >= (document.querySelector(".bar") as Element).getBoundingClientRect().bottom &&
        top < innerHeight / 2
      )
    })
  assert.equal(await placed(), false)
  await page.click('.outline .data-field:has-text("incidents")')
  await waitFor(placed)
  assert.equal(
    await page.$$eval("[data-key='incidents'] table tr.data-stats", (rows) => rows.length),
    1,
  )
  assert.equal(
    await page.$$eval("[data-key='owners'] table tr.data-stats", (rows) => rows.length),
    0,
  )

  await page.goto(`${base}/stats/runs.jsonl`)
  await page.waitForSelector(".data-page tr.data-stats .data-bar")
  const bar = () =>
    page
      .$eval(".data-page tr.data-stats .data-bar", (mark) => getComputedStyle(mark).fill)
      .catch(() => "")
  const lit = await bar()
  await page.click('button[title="Switch theme"]')
  await waitFor(async () => ![lit, ""].includes(await bar()))
  await page.click('button[title="Switch theme"]')
  await page.close()
})

test("a data page of any size opens on a page of its rows and loads more, in every reader; its Records view filters every record, what is open stays open as rows arrive, and a file still being counted says so", async () => {
  const records = Array.from({ length: 6000 }, (_, i) => ({
    n: i,
    size: (i * 7919) % 6000,
    kind: ["read", "write", "scan"][i % 3],
    note: `note ${i}`,
  }))
  const lines = (rows: object[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("")
  const delimited = (by: string) =>
    `n${by}size${by}kind${by}note\n${records.map((r) => [r.n, r.size, r.kind, r.note].join(by)).join("\n")}\n`
  write({
    "paged/rows.jsonl": lines(records),
    "paged/rows.csv": delimited(","),
    "paged/rows.tsv": delimited("\t"),
    "paged/small.csv": `n,kind\n${Array.from({ length: 150 }, (_, i) => `${i},k${i % 4}`).join("\n")}\n`,
  })
  const sqlite = new DatabaseSync(path.join(root, "paged/rows.sqlite"))
  sqlite.exec(
    `begin; create table spread (n integer, size integer, kind text, note text); ${records.map(({ n, size, kind, note }) => `insert into spread values (${n}, ${size}, '${kind}', '${note}');`).join(" ")} commit;`,
  )
  sqlite.close()
  const duck = await DuckDBInstance.create(path.join(root, "paged/rows.duckdb"))
  const connection = await duck.connect()
  await connection.run(
    `create table spread as select * from read_json('${path.join(root, "paged/rows.jsonl")}')`,
  )
  await connection.run(`copy spread to '${path.join(root, "paged/rows.parquet")}' (format parquet)`)
  connection.closeSync()
  duck.closeSync()

  const page = await openData("paged/rows.jsonl")
  const rows = (selector = ".data-page > table:not(.data-list)") =>
    page.$$eval(`${selector} > tbody > tr:not([data-follows])`, (found) => found.length)
  const bar = () =>
    page
      .$eval(".data-more-rows", (shown) => ((shown as HTMLElement).hidden ? "" : shown.textContent))
      .catch(() => "")
  const more = async (count: number, selector?: string) => {
    await page.click(".data-more-rows button")
    await waitFor(async () => (await rows(selector)) === count)
  }
  await page.waitForSelector(".data-page > table > tbody > tr")

  assert.equal(await rows(), 200)
  assert.match(
    await page.$eval(".data-info", (p) => p.textContent ?? ""),
    /^JSONL · .+ · 6,000 rows$/,
  )
  assert.equal(await bar(), "200 of 6,000 shown Show 200 more")

  await page.click(".data-page > table > tbody > tr >> nth=3")
  await page.waitForSelector(".data-page > table > tbody > tr.data-record")
  await more(400)
  assert.equal(await bar(), "400 of 6,000 shown Show 200 more")
  assert.equal(
    await page.$$eval(".data-page > table > tbody > tr.data-record", (open) => open.length),
    1,
  )
  assert.deepEqual((await cells(page, 0, 0)).slice(200, 202), ["199", "200"])

  await page.click('.data-switch:has-text("Records")')
  assert.equal(await rows(".data-page table.data-list"), 400)
  await page.click(".data-page table.data-list > tbody > tr >> nth=2")
  await page.waitForSelector(".data-page table.data-list > tbody > tr.data-record")
  await more(600, ".data-page table.data-list")
  assert.equal(
    await page.$$eval(".data-page table.data-list > tbody > tr.data-record", (open) => open.length),
    1,
  )
  await page.click('.data-switch:has-text("Tree")')
  assert.equal(
    await page.$$eval(".data-page > .data-tree > .data-tree", (items) => items.length),
    600,
  )
  await page.click('.data-switch:has-text("Table")')
  await waitFor(async () => (await rows()) === 600)

  await page.click(".data-page > table > thead > tr:first-child > th >> nth=1")
  await waitFor(
    async () => JSON.stringify((await cells(page, 0, 1)).slice(0, 3)) === '["0","1","2"]',
  )
  assert.equal(await rows(), 200)
  await more(400)
  assert.deepEqual((await cells(page, 0, 1)).slice(199, 202), ["199", "200", "201"])
  await page.click(".data-page > table > thead > tr:first-child > th >> nth=1")
  await waitFor(async () => (await cells(page, 0, 1))[0] === "5999")

  await panel(page, 0)
  await page.fill('.table-panel input[data-key="all"]', "NOTE 59")
  await waitFor(async () => (await rows()) === 111)
  assert.ok((await cells(page, 0, 3)).every((note) => note.startsWith("note 59")))
  assert.equal(await bar(), "")
  await page.fill('.table-panel input[data-key="all"]', "")
  await waitFor(async () => (await rows()) === 200)
  await page.keyboard.press("Escape")

  await page.click('.data-page tr.data-stats > td:nth-child(3) .data-top-line:has-text("write")')
  await waitFor(async () => (await bar()) === "200 of 2,000 shown Show 200 more")
  await more(400)
  assert.ok((await cells(page, 0, 2)).every((kind) => kind === "write"))

  for (const [name, table] of [
    ["paged/rows.csv", ""],
    ["paged/rows.tsv", ""],
    ["paged/rows.parquet", ""],
    ["paged/rows.sqlite", "?table=spread"],
    ["paged/rows.duckdb", "?table=spread"],
  ]) {
    await page.goto(`${base}/${name}${table}`)
    await page.waitForSelector(".data-page > table > tbody > tr")
    assert.equal(await rows(), 200, name)
    assert.equal(await bar(), "200 of 6,000 shown Show 200 more", name)
    await more(400)
    await page.click(".data-page > table > thead > tr:first-child > th >> nth=0")
    await page.click(".data-page > table > thead > tr:first-child > th >> nth=0")
    await waitFor(async () => (await cells(page, 0, 0))[0] === "5999")
  }

  await page.goto(`${base}/paged/small.csv`)
  await page.waitForSelector(".data-page > table > tbody > tr")
  assert.equal(await rows(), 150)
  assert.equal(await bar(), "")

  await page.goto(`${base}/paged/rows.jsonl`)
  await page.waitForSelector(".data-more-rows")
  fs.appendFileSync(
    path.join(root, "paged/rows.jsonl"),
    lines([{ n: 6000, size: 6000, kind: "read", note: "note 6000" }]),
  )
  await waitFor(async () => (await bar()) === "200 of 6,001 shown Show 200 more")
  await page.close()

  {
    const records = Array.from({ length: 6000 }, (_, i) => ({
      n: (i * 7919) % 6000,
      word: i % 150 === 0 ? "needle" : "hay",
      batch: i < 200 ? "early" : `late ${i}`,
      detail: { a: i },
    }))
    write({
      "ordered/rows.jsonl": records.map((record) => `${JSON.stringify(record)}\n`).join(""),
      "ordered/huge.csv": `n,word\n${records.map(({ n, word }) => `${n},${word}`).join("\n")}\n`,
    })
    const page = await context.newPage()
    const table = ".data-page > table:not(.data-list)"
    const list = ".data-page table.data-list"
    const rows = (selector: string) =>
      page.$$eval(
        `${selector} > tbody > tr:not([data-follows]):not([hidden])`,
        (found) => found.length,
      )
    const shown = (selector: string) =>
      page.$$eval(`${selector} > tbody > tr:not([data-follows]):not([hidden])`, (found) =>
        found.map((row) => (row as HTMLTableRowElement).cells[0].textContent),
      )

    await page.goto(`${base}/ordered/rows.jsonl`)
    await page.waitForSelector(`${table} > tbody > tr`)
    await page.click('.data-switch:has-text("Records")')
    await page.waitForSelector(`${list} > tbody > tr`)
    assert.equal(await page.locator(".data-page .data-shared").count(), 0)
    await page.hover(list)
    await page.click(".table-control")
    await page.fill('.table-panel input[aria-label="Filter rows"]', "needle")
    await waitFor(async () => (await rows(list)) === 40)

    const target = records.slice(0, 200).find(({ n }) => n >= 5600) as (typeof records)[0]
    const place = records.indexOf(target)
    await page.goto(`${base}/ordered/rows.jsonl`)
    await page.waitForSelector(`${table} > tbody > tr`)
    await page.click('.data-switch:has-text("Records")')
    await page.click(`${list} > tbody > tr >> nth=${place}`)
    await page.waitForSelector(`${list} > tbody > tr.data-record`)
    await page.click('.data-switch:has-text("Tree")')
    await page.click(
      `.data-page > .data-tree > .data-tree >> nth=${place} >> details.data-tree > summary:text-is("detail: {1}")`,
    )
    await page.click(".outline .data-field:has(.data-field-name:text-is('n'))")
    await page.click('.outline .data-field-detail button:has-text("Largest first")')
    await waitFor(async () => (await shown(table))[0] === "5999")
    await page.click(".data-more-rows button")
    await waitFor(async () => (await rows(table)) === 400)
    await page.click('.data-switch:has-text("Tree")')
    const opened = await page.$$eval(
      ".data-page > .data-tree details.data-tree[open] > summary",
      (summaries) =>
        summaries
          .filter((summary) => summary.textContent === "detail: {1}")
          .map((summary) =>
            [
              ...(summary
                .closest(".data-page > .data-tree > .data-tree")
                ?.querySelectorAll(":scope > .data-leaf") ?? []),
            ]
              .map((leaf) => leaf.textContent)
              .join("|"),
          ),
    )
    assert.equal(opened.length, 1)
    assert.ok(opened[0].split("|").includes(`n: ${target.n}`), opened[0])
    await page.click('.data-switch:has-text("Records")')
    await waitFor(async () => (await page.locator(`${list} > tbody > tr.open`).count()) === 1)
    assert.match(
      (await page.textContent(`${list} > tbody > tr.open`)) ?? "",
      new RegExp(`n ${target.n}\\b`),
    )

    let first = true
    await page.route(
      (url) => url.pathname.endsWith("/ordered/huge.csv") && url.search === "?data",
      async (route) => {
        if (!first) {
          return route.continue()
        }

        first = false
        const answer = await (await route.fetch()).json()
        answer.counting = true
        answer.grid.partial = true
        delete answer.grid.total
        delete answer.count
        await route.fulfill({ json: answer })
      },
    )
    await page.goto(`${base}/ordered/huge.csv`)
    await page.waitForSelector(`${table} > tbody > tr`)
    assert.match((await page.textContent(".data-page > .data-info")) ?? "", /still counting$/)
    await waitFor(async () =>
      /6,000 rows$/.test((await page.textContent(".data-page > .data-info")) ?? ""),
    )
    await page.close()
  }
})

test("A view first drawn after another's search, Records after a Table sort, More between two sorts: each view of a paged page shows its own rows, every one once", async () => {
  const lines = (records: object[]) =>
    records.map((record) => `${JSON.stringify(record)}\n`).join("")
  write({
    "between/rows.jsonl": lines(
      Array.from({ length: 6000 }, (_, n) => ({ n, word: n % 150 === 0 ? "needle" : "hay" })),
    ),
    "between/mixed.jsonl": lines(
      Array.from({ length: 6000 }, (_, n) => ({
        n,
        word: n % 150 === 0 ? "needle" : "hay",
        [`k${n % 5}`]: n,
      })),
    ),
  })
  const page = await context.newPage()
  const listed = ".data-page table.data-list > tbody > tr:not([data-follows])"
  const tabled = ".data-page > table:not(.data-list) > tbody > tr:not([data-follows]):not([hidden])"
  const count = (selector: string) => page.$$eval(selector, (found) => found.length)
  const firstOf = (selector: string) =>
    page.$eval(selector, (row) => row.textContent ?? "").catch(() => "")

  await page.goto(`${base}/between/mixed.jsonl`)
  await page.waitForSelector(listed)
  await page.hover(".data-page table.data-list")
  await page.click(".table-control")
  await page.fill('.table-panel input[aria-label="Filter rows"]', "needle")
  await waitFor(async () => (await count(listed)) === 40)
  await page.keyboard.press("Escape")
  await page.click('.data-switch:has-text("Table")')
  await waitFor(async () => (await count(tabled)) === 200)
  assert.equal(
    await page.$eval(tabled, (row) => (row as HTMLTableRowElement).cells[0].textContent),
    "0",
  )

  await page.goto(`${base}/between/rows.jsonl`)
  await page.waitForSelector(".data-page > table > tbody > tr")
  await page.click(".data-page > table > thead > tr:first-child > th >> nth=0")
  await page.click(".data-page > table > thead > tr:first-child > th >> nth=0")
  await waitFor(async () => (await cells(page, 0, 0))[0] === "5999")
  await page.click('.data-switch:has-text("Records")')
  await waitFor(async () => (await firstOf(listed)).includes("needle"))
  await page.click(".data-more-rows button")
  await waitFor(async () => (await count(listed)) === 400)

  await page.goto(`${base}/between/rows.jsonl`)
  await page.waitForSelector(".data-page > table > tbody > tr")
  await page.route(/between\/rows\.jsonl\?data/, async (route) => {
    const asked = new URL(route.request().url()).searchParams
    const wait = asked.has("offset") ? 2000 : asked.has("sort") ? 800 : 0
    await new Promise((resolve) => setTimeout(resolve, wait))
    await route.continue().catch(() => {})
  })
  await page.click(".data-page > table > thead > tr:first-child > th >> nth=0")
  await page.click(".data-more-rows button")
  await page.click(".data-page > table > thead > tr:first-child > th >> nth=0")
  await waitFor(async () => (await count(tabled)) === 400)
  assert.deepEqual((await cells(page, 0, 0)).slice(198, 203), [
    "5801",
    "5800",
    "5799",
    "5798",
    "5797",
  ])
  await page.unrouteAll()
  await page.close()
})

test("What sets them apart, Fixed by the filter, Follow a finding, Few records, Compare by a field, As a query, Theme: a filter shows what sets its records apart, and every field compares by another", async () => {
  const records = Array.from({ length: 6000 }, (_, i) => {
    const outcome = i % 10 < 3 ? "late" : "on time"
    return {
      outcome,
      logged: i % 50 === 0 ? (outcome === "late" ? "on time" : "late") : outcome,
      flagged: outcome === "late" ? i % 5 < 2 : i % 20 === 3,
      delay: outcome === "late" ? 20 + (i % 61) : i % 4 === 0 ? 25 + (i % 40) : 0,
      size: (outcome === "late" ? i % 20 < 9 : i % 25 < 16) ? "small" : "large",
      berth: `B${i % 6}`,
      berth_name: `berth ${i % 6}`,
      wait: (i % 6) * 10 + (i % 97),
      note: `note ${i}`,
    }
  })
  write({ "compared/runs.jsonl": records.map((record) => `${JSON.stringify(record)}\n`).join("") })
  const filtered = (field: string, eq: string) =>
    `${base}/compared/runs.jsonl?filter=${encodeURIComponent(JSON.stringify({ filter: { field, eq }, label: `${field} = ${eq}` }))}`
  const page = await context.newPage()
  const text = (selector: string) =>
    page.$eval(selector, (found) => (found as HTMLElement).innerText)

  await page.goto(filtered("outcome", "late"))
  await page.waitForSelector(".data-findings")
  assert.equal(
    await page.$eval(".data-findings-title", (title) => title.firstChild?.textContent),
    "What sets the 1,800 records where outcome = late apart from the other 4,200",
  )
  assert.deepEqual(
    await page.$$eval(".data-legend .data-swatch", (marks) => marks.map((mark) => mark.className)),
    ["data-swatch data-here", "data-swatch data-elsewhere"],
  )
  const findings = await page.$$eval(".data-finding", (lines) =>
    lines.map((line) => (line as HTMLElement).innerText.replace(/\s+/g, " ").trim()),
  )
  assert.ok(findings.length >= 3 && findings.length <= 6, findings.join(" | "))
  assert.ok(findings.includes("delay median 50 here, 0 elsewhere"), findings.join(" | "))
  assert.ok(
    findings.some((finding) => /^flagged true \d+% here, [\d.]+% elsewhere$/.test(finding)),
    findings.join(" | "),
  )
  assert.equal(
    await page.$$eval(".data-finding svg.data-mirrored", (charts) => charts.length > 0),
    true,
  )
  assert.equal(await page.$$eval(".data-finding .data-paired", (bars) => bars.length > 0), true)
  assert.equal(
    await text(".data-findings .data-findings-note"),
    "Fixed by the filter, so left out: logged",
  )
  assert.ok(!findings.some((finding) => finding.startsWith("logged")))

  await page.click('.data-finding:has-text("flagged")')
  await waitFor(async () =>
    (await page.$eval(".data-filter", (bar) => bar.textContent ?? "").catch(() => "")).startsWith(
      "flagged = true · ",
    ),
  )
  assert.match(await page.evaluate(() => location.search), /flagged/)

  await page.goto(filtered("note", "note 7"))
  await waitFor(async () =>
    (await page.$eval(".data-filter", (bar) => bar.textContent ?? "").catch(() => "")).includes(
      "1 of 6,000 records",
    ),
  )
  await page.waitForTimeout(500)
  assert.equal(await page.$$eval(".data-findings", (cards) => cards.length), 0)

  await page.goto(`${base}/compared/runs.jsonl`)
  await page.waitForSelector(".outline .data-field")
  await page.click('.outline .data-field:has(.data-field-name:text-is("berth"))')
  await page.click('.outline .data-compare-by:has-text("Compare every field by berth")')
  await page.waitForSelector(".data-compare")
  assert.deepEqual(
    await page.$$eval(".data-compare-table > thead th", (cells) =>
      cells.map((cell) => (cell as HTMLElement).innerText.replace(/\s+/g, " ").trim()),
    ),
    ["berth", ...["B0", "B1", "B2", "B3", "B4", "B5"].map((berth) => `${berth} 1,000 records`)],
  )
  assert.equal(
    await text('.data-switch[aria-pressed="true"]:not(:has-text("Statistics"))'),
    "Compare",
  )
  assert.equal(
    await text(".data-compare > .data-findings-note"),
    "Fixed by berth, so left out: berth_name",
  )
  const rows = await page.$$eval(".data-compare-table > tbody > tr", (lines) =>
    lines.map((line) =>
      [...(line as HTMLTableRowElement).cells].map((cell) =>
        (cell as HTMLElement).innerText.split("\n")[0].trim(),
      ),
    ),
  )
  const wait = rows.find(([label]) => label === "wait median")
  assert.ok(wait, JSON.stringify(rows))

  const query = await text(".data-compare pre code")
  assert.match(query, /^select berth, count\(\*\) as records,/)
  assert.equal(await page.locator(".data-compare pre .code-copy").count(), 1)
  write({ "compared/query.md": `# Query\n\n\`\`\`sql query\n${query}\n\`\`\`\n` })
  await page.goto(`${base}/compared/query.md`)
  await page.waitForSelector(".query-result table")
  const result = await page.$$eval(".query-result table > tbody > tr", (lines) =>
    lines.map((line) =>
      [...(line as HTMLTableRowElement).cells].map((cell) => cell.textContent ?? ""),
    ),
  )
  const header = await page.$$eval(".query-result table > thead th", (cells) =>
    cells.map((cell) => cell.textContent ?? ""),
  )
  assert.deepEqual(
    result.map((row) => [row[0], row[1]]),
    ["B0", "B1", "B2", "B3", "B4", "B5"].map((berth) => [berth, "1000"]),
  )
  assert.deepEqual(
    result.map((row) => row[header.indexOf("median wait")]),
    wait?.slice(1),
  )

  await page.goto(filtered("outcome", "late"))
  await page.waitForSelector(".data-findings")
  const swatch = () =>
    page.$eval(
      ".data-findings .data-swatch.data-here",
      (mark) => getComputedStyle(mark).backgroundColor,
    )
  const lit = await swatch()
  await page.click('button[title="Switch theme"]')
  await waitFor(async () => ![lit, ""].includes(await swatch().catch(() => "")))
  await page.click('button[title="Switch theme"]')
  await page.close()
})

test("Folder untouched: opening every kind of data file writes nothing into the folder", async () => {
  await writeData()
  const before = snapshotOf(path.join(root, "store"))
  const page = await openData("store/visits.csv")

  for (const file of [
    "store/shop.sqlite",
    "store/shop.duckdb",
    "store/visits.parquet",
    "store/kit.json",
    "store/people.yaml",
    "store/visits.jsonl",
    "store/shop.sqlite?table=orders",
  ]) {
    await page.goto(`${base}/${file}`)
    await page.waitForSelector(".markdown-body h1")
  }

  assert.deepEqual(snapshotOf(path.join(root, "store")), before)
  await page.close()
})

test("Merged cells: rows a cell spans down sort together, and a merged header narrows as its columns hide", async () => {
  write({
    "spans/table.md": [
      "# Spans",
      "",
      '<table><thead><tr><th colspan="2">Who</th><th>Score</th></tr></thead><tbody>',
      '<tr><td rowspan="2">Red</td><td>b</td><td>2</td></tr>',
      "<tr><td>c</td><td>9</td></tr>",
      "<tr><td>Blue</td><td>a</td><td>5</td></tr>",
      "</tbody></table>",
    ].join("\n"),
  })

  const page = await open("spans/table.md")
  await page.click("th:text-is('Score')")
  await page.click("th:text-is('Score')")
  assert.deepEqual(await cells(page, 0, 0), ["Blue", "Red", "c"], "Red's two rows stay together")
  await panel(page, 0)
  await page.uncheck(".table-panel label:has-text('Who') >> nth=1 >> input")
  assert.deepEqual(
    await page.$eval("th:text-is('Who')", (cell) => [
      (cell as HTMLTableCellElement).colSpan,
      (cell as HTMLElement).hidden,
    ]),
    [1, false],
    "the merged header spans the one column still shown",
  )
  assert.deepEqual(
    await page.$$eval(".markdown-body td", (all) =>
      all.flatMap((cell) => ((cell as HTMLElement).hidden ? [cell.textContent] : [])),
    ),
    ["a", "b", "c"],
  )
  await page.close()
})

async function treeNames(page: Page, folder: string): Promise<string[]> {
  return page.$$eval(`.tree li[data-path="${folder}"] > ul > li`, (items) =>
    items.map((item) => item.textContent ?? ""),
  )
}

const PIN_TOP = 48
const BORDER_DARKNESS = 765 - 209 - 217 - 224
const RUNS = Array.from({ length: 120 }, (_, i) => `| run-${i + 1} | ${(i * 7) % 120} |`)

function pinnedAt(top: number): boolean {
  return top > PIN_TOP - 0.01 && top < PIN_TOP + 1
}

function pinOf(page: Page, table: number) {
  return page.evaluate((at) => {
    const element = document.querySelectorAll<HTMLTableElement>(".markdown-body table")[at]
    const head = (element.tHead as HTMLTableSectionElement).getBoundingClientRect()
    const rows = [...element.tBodies[0].rows].filter((row) => !row.hidden)
    const cell = element.tHead?.rows[0].cells[0] as HTMLElement
    return {
      top: head.top,
      bottom: head.bottom,
      last: (rows.at(-1) as HTMLTableRowElement).getBoundingClientRect().bottom,
      transform: getComputedStyle(element.tHead as Element).transform,
      opaque: (() => {
        const canvas = document.createElement("canvas").getContext("2d") as CanvasRenderingContext2D
        canvas.fillStyle = getComputedStyle(cell).backgroundColor
        canvas.fillRect(0, 0, 1, 1)
        return canvas.getImageData(0, 0, 1, 1).data[3] === 255
      })(),
    }
  }, table)
}

function covered(page: Page, table: number): Promise<boolean[]> {
  return page.evaluate(
    ([at, line]) =>
      [
        ...(document.querySelectorAll<HTMLTableElement>(".markdown-body table")[at].tHead?.rows[0]
          .cells ?? []),
      ].map((cell) => {
        const box = cell.getBoundingClientRect()
        return !!document.elementFromPoint(box.left + box.width / 2, line + 5)?.closest("thead")
      }),
    [table, PIN_TOP],
  )
}

async function gapText(page: Page, table: number): Promise<number> {
  const box = await page.evaluate((at) => {
    const found = document.querySelectorAll(".markdown-body table")[at].getBoundingClientRect()
    return { x: found.left + 2, width: found.width - 4 }
  }, table)
  const pixels = await pixelsOf(page, {
    x: box.x,
    y: 44,
    width: box.width,
    height: PIN_TOP + 4 - 44,
  })

  return pixels.filter(([r, g, b]) => r + g + b < 600).length
}

async function edgesAtButton(page: Page, table: number) {
  const cell = await page.evaluate((at) => {
    const table = document.querySelectorAll(".markdown-body table")[at]
    const box = (table.querySelector("thead th") as HTMLElement).getBoundingClientRect()
    return { x: box.left + box.width / 2, y: box.top + box.height / 2 }
  }, table)
  await page.mouse.move(cell.x, cell.y)
  await page.waitForSelector(".table-control:not([hidden])")
  const box = await page.evaluate((at) => {
    const control = (
      document.querySelector(".table-control") as HTMLElement
    ).getBoundingClientRect()
    const table = document.querySelectorAll(".markdown-body table")[at]
    const head = (table.querySelector("thead") as HTMLElement).getBoundingClientRect()
    return {
      x: Math.floor(control.left) + 2,
      top: Math.floor(head.top) - 2,
      height: Math.ceil(head.height) + 4,
      control: [control.top, control.bottom],
    }
  }, table)
  const column = await pixelsOf(page, { x: box.x, y: box.top, width: 1, height: box.height })
  const lines = column.flatMap(([r, g, b], row) => {
    const darkness = 765 - r - g - b
    return darkness > BORDER_DARKNESS * 0.8 && darkness < BORDER_DARKNESS * 2 ? [box.top + row] : []
  })

  return { lines, control: box.control }
}

async function pixelsOf(
  page: Page,
  clip: { x: number; y: number; width: number; height: number },
): Promise<number[][]> {
  const shot = await page.screenshot({ clip })

  return page.evaluate(async (encoded) => {
    const image = new Image()
    image.src = `data:image/png;base64,${encoded}`
    await image.decode()
    const canvas = document.createElement("canvas")
    ;[canvas.width, canvas.height] = [image.width, image.height]
    const context = canvas.getContext("2d") as CanvasRenderingContext2D
    context.drawImage(image, 0, 0)
    const data = context.getImageData(0, 0, image.width, image.height).data
    return Array.from({ length: data.length / 4 }, (_, i) => [
      data[i * 4],
      data[i * 4 + 1],
      data[i * 4 + 2],
    ])
  }, shot.toString("base64"))
}

async function scrollPast(page: Page, table: number, past: number): Promise<void> {
  await page.evaluate(
    ([at, by, line]) => {
      const box = document.querySelectorAll(".markdown-body table")[at].getBoundingClientRect()
      scrollTo(0, Math.round(scrollY + box.top - line + by))
    },
    [table, past, PIN_TOP],
  )
  await page.waitForTimeout(150)
}

test("Pinned, Covers the rows, Leaves with its table, Back up, Sideways, No header, Layout: a long table's header stays just below the toolbar while its rows pass beneath", async () => {
  const wide = Array.from({ length: 30 }, (_, i) => `column ${i}`)
  write({
    "pinned/long.md": [
      "---\ntitle: Pinned\n---",
      "# Pinned",
      "Above.",
      `| Run | Value | Power |\n|---|---|---|\n${RUNS.map((row, i) => `${row} $x^{${i}}$ |`).join("\n")}`,
      Array.from({ length: 60 }, (_, i) => `| loose ${i} | ${i} |`).join("\n"),
      `| ${wide.join(" | ")} |\n|${"---|".repeat(30)}\n${Array.from({ length: 60 }, (_, r) => `| ${wide.map((_, c) => `r${r}c${c}`).join(" | ")} |`).join("\n")}`,
      "<table><tr><td><table><thead><tr><th>Inner</th></tr></thead><tbody><tr><td>x</td></tr></tbody></table></td></tr></table>",
      "Words fill the page. ".repeat(600),
    ].join("\n\n"),
  })
  const page = await open("pinned/long.md")
  const tables = await page.$$eval(".markdown-body table", (found) =>
    found.map((table) => [table.className, !!(table as HTMLTableElement).tHead]),
  )
  assert.deepEqual(tables, [
    ["viewed", true],
    ["", false],
    ["", true],
    ["", false],
    ["", true],
    ["frontmatter", false],
  ])

  const resting = await pinOf(page, 0)
  assert.equal(resting.transform, "none")
  assert.ok(resting.top > PIN_TOP, `${resting.top}`)

  await scrollPast(page, 0, 400)
  const pinned = await pinOf(page, 0)
  assert.ok(pinnedAt(pinned.top), `pinned at ${pinned.top}`)
  assert.ok(pinned.opaque, "the pinned header lets its rows show through")
  assert.deepEqual(
    await covered(page, 0),
    [true, true, true],
    "the header covers the rows, math too",
  )
  const leaks: string[] = []

  for (let past = 380; past <= 440; past++) {
    await page.evaluate(
      ([line, by]) => {
        const box = document.querySelectorAll(".markdown-body table")[0].getBoundingClientRect()
        scrollTo(0, Math.round(scrollY + box.top - line + by))
      },
      [PIN_TOP, past],
    )
    await page.waitForTimeout(30)
    const dark = await gapText(page, 0)

    if (dark > 0) {
      leaks.push(`${past}: ${dark}`)
    }
  }

  assert.deepEqual(leaks, [], "no row shows between the toolbar and the header's text")
  await page.emulateMedia({ media: "print" })
  assert.equal((await pinOf(page, 0)).transform, "none", "printed, the header stays in place")
  await page.emulateMedia({ media: "screen" })
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "dark"))
  assert.ok((await pinOf(page, 0)).opaque, "the pinned header lets its rows show through, dark")
  await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"))

  await page.evaluate((line) => {
    const rows = [
      ...document.querySelectorAll<HTMLTableElement>(".markdown-body table")[0].tBodies[0].rows,
    ].filter((row) => !row.hidden)
    scrollTo(0, scrollY + (rows.at(-1) as HTMLElement).getBoundingClientRect().bottom - line + 10)
  }, PIN_TOP)
  await page.waitForTimeout(150)
  const leaving = await pinOf(page, 0)
  assert.ok(Math.abs(leaving.bottom - leaving.last) < 0.6, `${leaving.bottom} ${leaving.last}`)
  assert.ok(leaving.top < PIN_TOP)

  await page.evaluate(() => scrollTo(0, 0))
  await page.waitForTimeout(150)
  assert.deepEqual(await pinOf(page, 0), resting)
  assert.equal(
    await page.$eval(
      ".markdown-body table >> nth=1",
      (table) => table.getAnimations({ subtree: true }).length,
    ),
    0,
  )
  assert.equal(
    await page.$eval(
      ".markdown-body table >> nth=4",
      (table) => table.getAnimations({ subtree: true }).length,
    ),
    0,
    "a table inside another does not pin",
  )

  const aligned = () =>
    page.evaluate(() => {
      const table = document.querySelectorAll<HTMLTableElement>(".markdown-body table")[2]
      const head = table.tHead as HTMLTableSectionElement
      const row = [...table.tBodies[0].rows].find(
        (one) => one.getBoundingClientRect().top > head.getBoundingClientRect().bottom,
      ) as HTMLTableRowElement
      return [5, 29].map((column) => {
        const [above, below] = [head.rows[0].cells[column], row.cells[column]].map((cell) =>
          cell.getBoundingClientRect(),
        )
        return Math.abs(above.left - below.left) + Math.abs(above.right - below.right)
      })
    })
  await page.evaluate(() => {
    const box = document.querySelectorAll(".markdown-body table")[2].getBoundingClientRect()
    scrollTo(0, Math.round(scrollY + box.top - 300))
  })
  await page.waitForTimeout(150)
  const atRest = await edgesAtButton(page, 2)
  await scrollPast(page, 2, 300)
  const pinnedEdges = await edgesAtButton(page, 2)
  assert.equal(atRest.lines.length, 2, JSON.stringify(atRest))
  assert.deepEqual(
    pinnedEdges.lines.map((row) => row - pinnedEdges.lines[0]),
    atRest.lines.map((row) => row - atRest.lines[0]),
    "pinned, the header is as tall as at rest",
  )
  assert.ok(
    pinnedEdges.control[0] >= pinnedEdges.lines[0] + 1 &&
      pinnedEdges.control[1] <= pinnedEdges.lines[1],
    `the button ${pinnedEdges.control} sits between the header's edges ${pinnedEdges.lines}`,
  )
  await page.$eval(".markdown-body", (body) => {
    body.style.paddingTop = "0.5px"
  })
  await scrollPast(page, 2, 300)
  const shifted = await edgesAtButton(page, 2)
  assert.deepEqual(
    shifted.lines.map((row) => row - shifted.lines[0]),
    atRest.lines.map((row) => row - atRest.lines[0]),
    "as sharp after the page above it grows by half a pixel",
  )
  await page.$eval(".markdown-body", (body) => {
    body.style.paddingTop = ""
  })
  await page.$eval(".markdown-body table >> nth=2", (table) => {
    table.scrollLeft = 600
  })
  await page.waitForTimeout(150)
  assert.ok(pinnedAt((await pinOf(page, 2)).top))
  assert.deepEqual(await aligned(), [0, 0])

  const toggles = ["Show or hide the file tree", "Show or hide the outline", "Full width"]

  for (const toggle of toggles) {
    await page.click(`button[title="${toggle}"]`)
    await page.waitForTimeout(200)
    await scrollPast(page, 2, 300)
    assert.ok(pinnedAt((await pinOf(page, 2)).top), toggle)
    assert.deepEqual(await aligned(), [0, 0], toggle)
  }

  // Each tab of the suite starts from the layout chosen last, so the next test gets it back.
  for (const toggle of toggles) {
    await page.click(`button[title="${toggle}"]`)
  }

  await page.close()
})

test("a column with few values offers them as you filter it: a pick keeps equal values only, a pick with Alt adds its value beside the others, by keyboard too, on a document's table, a data page and a frozen page", async () => {
  const rows = [
    ["Oslo", "open"],
    ["Lima", "closed"],
    ["Oslo", "waiting"],
    ["Rome", "open"],
    ["Oslo", "reopened"],
    ["Lima", "open"],
    ["Oslo", "closed"],
    ["Rome", "open"],
    ["Lima", "waiting"],
    ["Oslo", "open"],
    ["Rome", "closed"],
    ["Lima", "reopened"],
    ["Oslo", "open"],
    ["Rome", "waiting"],
  ]
  const few = (lines: string[][]) =>
    `# Few\n\n| city | status | code |\n|---|---|---|\n${lines.map(([city, status], i) => `| ${city} | ${status} | c${i + 1} |`).join("\n")}\n\n| mode |\n|---|\n| "auto" |\n| manual |\n| auto |\n| manual |\n`
  write({
    "values/few.md": few(rows),
    "values/kinds.csv": `n,kind\n${Array.from({ length: 6000 }, (_, i) => `${i},${i % 1000 === 999 ? "rare" : `k${i % 10}`}`).join("\n")}\n`,
  })
  const listed = (shown: Page) =>
    shown.evaluate(() => {
      const list = document.querySelector(".table-values") as HTMLElement | null
      return list && !list.hidden
        ? [...list.querySelectorAll(".table-value")].map((option) =>
            [...option.children].map((part) => part.textContent).join(" "),
          )
        : null
    })
  const opened = async (shown: Page) => {
    await waitFor(async () => (await listed(shown)) !== null)
    return listed(shown)
  }
  const none = async (shown: Page) => {
    await shown.waitForTimeout(400)
    return listed(shown)
  }
  const status = '.table-panel input[aria-label="Filter status"]'
  const city = '.table-panel input[aria-label="Filter city"]'
  const code = '.table-panel input[aria-label="Filter code"]'
  const seen: Record<string, unknown> = {}
  const page = await open("values/few.md")

  await panel(page, 0)
  await page.click('.table-panel input[aria-label="Filter rows"]')
  seen.filterRows = await none(page)
  await page.click(status)
  seen.few = [await opened(page), await page.getAttribute(status, "aria-expanded")]
  await page.click('.table-value:has-text("closed")')
  await waitFor(async () => (await page.inputValue(status)) === '"closed"')
  seen.pick = [await listed(page), await cells(page, 0, 0)]
  await page.fill(status, "")
  await page.click('.table-value:has-text("open") >> nth=0')
  await waitFor(async () => (await page.inputValue(status)) === '"open"')
  seen.equal = await cells(page, 0, 1)
  await page.click(status)
  await opened(page)
  await page.click('.table-value:has-text("closed")', { modifiers: ["Alt"] })
  await waitFor(async () => (await page.inputValue(status)) === '"open" | "closed"')
  await page.click('.table-value:has-text("closed")', { modifiers: ["Alt"] })
  await page.waitForTimeout(300)
  seen.altPick = [
    await page.inputValue(status),
    (await listed(page)) !== null,
    [...new Set(await cells(page, 0, 1))].sort(),
  ]
  await page.keyboard.press("Escape")
  await page.fill(status, "")
  await page.keyboard.type("cl")
  seen.narrowing = await opened(page)
  await page.fill(status, "")
  await opened(page)
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("ArrowDown")
  const second = await page.getAttribute(status, "aria-activedescendant")
  await page.keyboard.press("ArrowUp")
  const first = await page.getAttribute(status, "aria-activedescendant")
  await page.keyboard.press("Enter")
  await waitFor(async () => (await page.inputValue(status)) === '"open"')
  seen.keyboard = [second, first, await listed(page), (await cells(page, 0, 1)).length]
  await page.fill(status, "")
  await page.fill(city, '"Oslo"')
  await page.click(status)
  seen.others = await opened(page)
  await page.keyboard.press("Escape")
  await page.click(code)
  seen.fewerCodes = (await opened(page))?.length
  await page.fill(city, "")
  await page.click(code)
  seen.manyCodes = await none(page)
  await page.evaluate(() => {
    document.addEventListener(
      "keydown",
      (event) => {
        document.body.dataset.arrow = String(event.defaultPrevented)
      },
      { once: true },
    )
  })
  await page.keyboard.press("ArrowDown")
  seen.arrowKept = await page.evaluate(() => document.body.dataset.arrow)
  await page.click(status)
  await opened(page)
  await page.keyboard.press("Escape")
  seen.escape = [await listed(page), await page.isVisible(".table-panel")]
  await page.keyboard.press("Escape")
  seen.escape2 = await page.isVisible(".table-panel")
  await panel(page, 1)
  await page.click('.table-panel input[aria-label="Filter mode"]')
  seen.quoted = await opened(page)
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await panel(page, 0)
  await page.click(status)
  await opened(page)
  write({ "values/few.md": few([...rows, ["Oslo", "paused"]]) })
  await waitFor(async () => (await listed(page))?.includes("paused 1") === true)
  seen.saved = await listed(page)
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.click('button[title="Freeze this page into one HTML file"]'),
  ])
  const saved = path.join(path.dirname(root), `folio-values-${process.pid}.html`)
  await download.saveAs(saved)
  await page.close()
  const frozen = await context.newPage()
  await frozen.goto(`file://${saved}`)
  await frozen.waitForSelector(".markdown-body table")
  await panel(frozen, 0)
  await frozen.click(status)
  seen.frozen = await opened(frozen)
  await frozen.close()
  fs.rmSync(saved)

  const data = await openData("values/kinds.csv")
  await data.waitForSelector(".data-page > table > tbody > tr")
  await data.hover(".data-page > table")
  await data.click(".table-control")
  await data.click('.table-panel input[aria-label="Filter kind"]')
  seen.dataPage = await opened(data)
  await data.click('.table-value:has-text("rare")')
  await data.waitForSelector(".data-page > table caption:has-text('6 of 6000 rows')")
  await data.keyboard.press("Escape")
  await data.click('.data-switch:has-text("Records")')
  await data.hover(".data-page table.data-list")
  await data.click(".table-control")
  await data.click('.table-panel input[aria-label="Filter record"]')
  seen.records = await none(data)
  await data.close()

  assert.deepEqual(seen, {
    filterRows: null,
    few: [["open 6", "closed 3", "waiting 3", "reopened 2"], "true"],
    pick: [null, ["Lima", "Oslo", "Rome"]],
    equal: ["open", "open", "open", "open", "open", "open"],
    altPick: ['"open" | "closed"', true, ["closed", "open"]],
    narrowing: ["closed 3"],
    keyboard: ["table-value-1", "table-value-0", null, 6],
    others: ["open 3", "closed 1", "reopened 1", "waiting 1"],
    fewerCodes: 6,
    manyCodes: null,
    arrowKept: "false",
    escape: [null, true],
    escape2: false,
    quoted: ["manual 2", '"auto" 1', "auto 1"],
    saved: ["open 6", "closed 3", "waiting 3", "reopened 2", "paused 1"],
    frozen: ["open 6", "closed 3", "waiting 3", "reopened 2", "paused 1"],
    dataPage: [
      "k0 600",
      "k1 600",
      "k2 600",
      "k3 600",
      "k4 600",
      "k5 600",
      "k6 600",
      "k7 600",
      "k8 600",
      "k9 594",
      "rare 6",
    ],
    records: null,
  })
})

test("New sort, Reverse, then off, Replace, Add a level, A level reversed, A level leaves, A middle level leaves, Click on a level, Keyboard, Panel buttons, Side panel, Line above the table, Data page, Show as written, Address, Earlier address, Frozen page: a table sorts by several columns", async () => {
  write({
    "levels/daily.md":
      "# Daily\n\n| date | station | rain_mm |\n|---|---|---|\n| 2026-10-01 | north | 4 |\n| 2026-10-02 | south | 0 |\n| 2026-10-03 | north | 9 |\n| 2026-10-04 | south | 2 |\n| 2026-10-05 | north | 4 |\n",
    "levels/daily.csv": `n,station,date,rain_mm\n${Array.from({ length: 1000 }, (_, i) => `${i},${["north", "south", "east"][i % 3]},2026-10-${String((i % 28) + 1).padStart(2, "0")},${(i * 37) % 100}`).join("\n")}\n`,
  })
  const seen: Record<string, unknown> = {}
  const header = (name: string) => `.markdown-body table >> nth=0 >> th:has-text('${name}')`
  const state = async (page: Page) => ({
    dates: await cells(page, 0, 0),
    levels: await page.$$eval(".markdown-body table >> nth=0 >> thead th", (headers) =>
      headers.map((th) => (th as HTMLElement).dataset.level ?? ""),
    ),
    caption: await caption(page, 0),
  })
  const page = await open("levels/daily.md")

  await page.click(header("station"))
  seen.newSort = await state(page)
  await page.click(header("station"))
  seen.reverse = (await state(page)).dates
  await page.click(header("station"))
  seen.off = await state(page)
  await page.click(header("station"))
  await page.click(header("rain_mm"))
  seen.replace = await state(page)
  await page.click(header("station"))
  await page.click(header("rain_mm"), { modifiers: ["Alt"] })
  seen.addLevel = await state(page)
  await page.click(header("rain_mm"), { modifiers: ["Alt"] })
  seen.levelReversed = await state(page)

  const address = page.url()
  await page.click(header("rain_mm"), { modifiers: ["Alt"] })
  seen.levelLeaves = await state(page)
  await page.click(header("date"), { modifiers: ["Alt"] })
  await page.click(header("rain_mm"), { modifiers: ["Alt"] })
  await page.click(header("date"), { modifiers: ["Alt"] })
  await page.click(header("date"), { modifiers: ["Alt"] })
  seen.middleLeaves = await state(page)
  await page.click(header("rain_mm"))
  seen.clickOnLevel = await state(page)
  await page.click(header("station"))
  await page.focus(header("rain_mm"))
  await page.keyboard.press("Alt+Enter")
  seen.keyboard = await state(page)
  await page.click(header("station"))
  // Option+Space on a Mac types a no-break space, so its key is that and only its code is Space.
  await page.$eval(header("rain_mm"), (th) =>
    th.dispatchEvent(
      new KeyboardEvent("keydown", { key: "\u00a0", code: "Space", altKey: true, bubbles: true }),
    ),
  )
  seen.optionSpace = (await state(page)).levels
  await page.click(header("station"))
  await panel(page, 0)
  await page.click('.table-panel button[title="Sort by rain_mm"]', { modifiers: ["Alt"] })
  seen.panelButtons = await state(page)
  await page.click(".table-panel .table-reset")
  seen.showAsWritten = await state(page)
  await page.keyboard.press("Escape")

  const again = await context.newPage()
  await again.goto(address)
  await again.waitForSelector(".markdown-body table caption")
  seen.address = await state(again)
  const id = await again.$eval(
    ".markdown-body > table",
    (table) => (table as HTMLElement).dataset.folioId as string,
  )
  const earlier = {
    [`levels/daily.md#^${id}`]: {
      sort: { column: "rain_mm", descending: true },
      filter: "",
      columns: {},
      hidden: [],
      expanded: false,
    },
  }
  await again.goto(
    `${base}/levels/daily.md?view=${Buffer.from(JSON.stringify(earlier)).toString("base64url")}`,
  )
  await again.waitForSelector(".markdown-body table caption")
  seen.earlierAddress = await state(again)
  await again.close()

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.click('button[title="Freeze this page into one HTML file"]'),
  ])
  const saved = path.join(path.dirname(root), `folio-levels-${process.pid}.html`)
  await download.saveAs(saved)
  await page.close()
  const frozen = await context.newPage()
  await frozen.goto(`file://${saved}`)
  await frozen.waitForSelector(".markdown-body table")
  await frozen.click(header("station"))
  await frozen.click(header("rain_mm"), { modifiers: ["Alt"] })
  seen.frozen = await state(frozen)
  await frozen.close()
  fs.rmSync(saved)

  const data = await openData("levels/daily.csv")
  const first = () => cells(data, 0, 0).then((found) => found.slice(0, 3))
  const settle = async (want: string[]) => {
    for (let i = 0; i < 50 && JSON.stringify(await first()) !== JSON.stringify(want); i++) {
      await data.waitForTimeout(100)
    }
    return first()
  }
  await data.waitForSelector(".data-page > table > tbody > tr")
  await data.click(".data-page > table th:has-text('station')")
  await data.click(".data-page > table th:has-text('date')", { modifiers: ["Alt"] })
  seen.dataPage = await settle(["56", "140", "224"])
  const field = (name: string) =>
    data.click(`.outline .data-field:has(.data-field-name:text-is('${name}'))`)
  await field("station")
  await data.click('.outline .data-field-detail button:has-text("Smallest first")')
  await field("station")
  await field("rain_mm")
  await data.click('.outline .data-field-detail button:has-text("Largest first")', {
    modifiers: ["Alt"],
  })
  seen.sidePanel = [
    await settle(["227", "527", "827"]),
    await data.$eval(".data-page > table caption .table-count", (shown) => shown.textContent),
  ]
  await data.close()

  const plain = { levels: ["", "", ""], caption: null }
  assert.deepEqual(seen, {
    newSort: {
      dates: ["2026-10-01", "2026-10-03", "2026-10-05", "2026-10-02", "2026-10-04"],
      ...plain,
      caption: "5 rows · sorted by station",
    },
    reverse: ["2026-10-02", "2026-10-04", "2026-10-01", "2026-10-03", "2026-10-05"],
    off: {
      dates: ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05"],
      ...plain,
    },
    replace: {
      dates: ["2026-10-02", "2026-10-04", "2026-10-01", "2026-10-05", "2026-10-03"],
      ...plain,
      caption: "5 rows · sorted by rain_mm",
    },
    addLevel: {
      dates: ["2026-10-01", "2026-10-05", "2026-10-03", "2026-10-02", "2026-10-04"],
      levels: ["", "1", "2"],
      caption: "5 rows · sorted by station, then rain_mm",
    },
    levelReversed: {
      dates: ["2026-10-03", "2026-10-01", "2026-10-05", "2026-10-04", "2026-10-02"],
      levels: ["", "1", "2"],
      caption: "5 rows · sorted by station, then rain_mm, descending",
    },
    levelLeaves: {
      dates: ["2026-10-01", "2026-10-03", "2026-10-05", "2026-10-02", "2026-10-04"],
      ...plain,
      caption: "5 rows · sorted by station",
    },
    middleLeaves: {
      dates: ["2026-10-01", "2026-10-05", "2026-10-03", "2026-10-02", "2026-10-04"],
      levels: ["", "1", "2"],
      caption: "5 rows · sorted by station, then rain_mm",
    },
    clickOnLevel: {
      dates: ["2026-10-02", "2026-10-04", "2026-10-01", "2026-10-05", "2026-10-03"],
      ...plain,
      caption: "5 rows · sorted by rain_mm",
    },
    keyboard: {
      dates: ["2026-10-01", "2026-10-05", "2026-10-03", "2026-10-02", "2026-10-04"],
      levels: ["", "1", "2"],
      caption: "5 rows · sorted by station, then rain_mm",
    },
    optionSpace: ["", "1", "2"],
    panelButtons: {
      dates: ["2026-10-01", "2026-10-05", "2026-10-03", "2026-10-02", "2026-10-04"],
      levels: ["", "1", "2"],
      caption: "5 rows · sorted by station, then rain_mm",
    },
    showAsWritten: {
      dates: ["2026-10-01", "2026-10-02", "2026-10-03", "2026-10-04", "2026-10-05"],
      ...plain,
    },
    address: {
      dates: ["2026-10-03", "2026-10-01", "2026-10-05", "2026-10-04", "2026-10-02"],
      levels: ["", "1", "2"],
      caption: "5 rows · sorted by station, then rain_mm, descending",
    },
    earlierAddress: {
      dates: ["2026-10-03", "2026-10-01", "2026-10-05", "2026-10-04", "2026-10-02"],
      ...plain,
      caption: "5 rows · sorted by rain_mm, descending",
    },
    frozen: {
      dates: ["2026-10-01", "2026-10-05", "2026-10-03", "2026-10-02", "2026-10-04"],
      levels: ["", "1", "2"],
      caption: "5 rows · sorted by station, then rain_mm",
    },
    dataPage: ["56", "140", "224"],
    sidePanel: [["227", "527", "827"], "1000 rows · sorted by station, then rain_mm, descending"],
  })
})

test("The strip, And, Or, Column's list, And before or, Another badge, Edit a badge, Move, Remove, The panel's field, Any column, Show as written, No filter, Address, Earlier address, Frozen page, Data page, Records view: a table's filters combine with and and or on a strip above it", async () => {
  write({
    "strip/weather.md": [
      "# Weather",
      "| station | rain_mm | temp_c |\n|---|---|---|\n| north | 0 | 5 |\n| south | 3 | 7 |\n| north | 2 | 5 |\n| east | 0 | 9 |\n| south | 0 | 7 |",
      "| other |\n|---|\n| x |",
    ].join("\n\n"),
    "strip/stations.csv": `n,station\n${Array.from({ length: 1000 }, (_, i) => `${i},${["north", "south", "east"][i % 3]}`).join("\n")}\n`,
  })
  const line = (shown: Page, table = 0) =>
    shown.evaluate((t) => {
      const strip = document
        .querySelectorAll(".markdown-body table")
        [t].querySelector(":scope > caption .table-filters")
      return strip
        ? {
            badges: [...strip.querySelectorAll(".table-badge")].map((badge) => badge.textContent),
            words: [...strip.querySelectorAll(".table-join")].map((word) => word.textContent),
          }
        : null
    }, table)
  const state = async (shown: Page) => ({ ...(await line(shown)), rows: await cells(shown, 0, 0) })
  const listed = (shown: Page) =>
    shown.evaluate(() => {
      const list = document.querySelector(".table-values") as HTMLElement | null
      return list && !list.hidden
        ? [...list.querySelectorAll(".table-value")].map((option) =>
            [...option.children].map((part) => part.textContent).join(" "),
          )
        : null
    })
  const station = '.table-panel input[aria-label="Filter station"]'
  const seen: Record<string, unknown> = {}
  const page = await open("strip/weather.md")

  await panel(page, 0)
  await page.fill(station, "north")
  await page.keyboard.press("Escape")
  seen.strip = await state(page)
  await page.fill('.table-panel input[aria-label="Filter rain_mm"]', '"0"')
  await page.keyboard.press("Escape")
  seen.and = await state(page)
  await page.click(".table-join")
  seen.or = await state(page)
  await page.click('.table-panel input[aria-label="Filter temp_c"]')
  await waitFor(async () => (await listed(page)) !== null)
  seen.columnList = await listed(page)
  await page.keyboard.press("Escape")
  await page.click(".table-join")
  await page.click(".table-add")
  await page.click('.table-choice:text-is("station")')
  await page.keyboard.type("south")
  await page.keyboard.press("Enter")
  await page.click(".table-join >> nth=1")
  seen.andBeforeOr = { ...(await state(page)), field: await page.inputValue(station) }
  await page.click('.table-badge:has-text("station: south") .table-badge-edit')
  seen.edit = await page.inputValue(".table-badge input")
  await page.keyboard.press("Escape")
  await page.dragAndDrop(".table-badge >> nth=2", ".table-badge >> nth=0", {
    targetPosition: { x: 3, y: 5 },
  })
  seen.move = await state(page)
  const address = page.url()
  await page.click('.table-badge:has-text("station: north") .table-badge-remove')
  seen.remove = { ...(await state(page)), field: await page.inputValue(station) }
  await page.click('.table-badge:has-text("station: south") .table-badge-remove')
  seen.removeLast = { ...(await line(page)), field: await page.inputValue(station) }
  await page.fill('.table-panel input[aria-label="Filter rows"]', "north")
  seen.anyColumn = await line(page)
  await page.click(".table-panel .table-reset")
  seen.showAsWritten = await line(page)
  seen.noFilter = await line(page, 1)
  await page.keyboard.press("Escape")
  await page.close()

  const again = await context.newPage()
  await again.goto(address)
  await again.waitForSelector(".markdown-body table caption .table-filters")
  seen.address = await state(again)
  const id = await again.$eval(
    ".markdown-body > table",
    (table) => (table as HTMLElement).dataset.folioId as string,
  )
  const earlier = {
    [`strip/weather.md#^${id}`]: {
      filter: "",
      columns: { station: "north", rain_mm: '"0"' },
      hidden: [],
      expanded: false,
    },
  }
  await again.goto(
    `${base}/strip/weather.md?view=${Buffer.from(JSON.stringify(earlier)).toString("base64url")}`,
  )
  await again.waitForSelector(".markdown-body table caption .table-filters")
  seen.earlierAddress = await state(again)
  await again.goto(address)
  await again.waitForSelector(".markdown-body table caption .table-filters")
  const [download] = await Promise.all([
    again.waitForEvent("download"),
    again.click('button[title="Freeze this page into one HTML file"]'),
  ])
  const saved = path.join(path.dirname(root), `folio-strip-${process.pid}.html`)
  await download.saveAs(saved)
  await again.close()
  const frozen = await context.newPage()
  await frozen.goto(`file://${saved}`)
  await frozen.waitForSelector(".markdown-body table caption .table-filters")
  await frozen.click(".table-join")
  const flipped = await state(frozen)
  await frozen.click('.table-badge:has-text("rain_mm") .table-badge-remove')
  seen.frozen = [flipped, await state(frozen)]
  await frozen.close()
  fs.rmSync(saved)

  const data = await openData("strip/stations.csv")
  await data.waitForSelector(".data-page > table > tbody > tr")
  await data.hover(".data-page > table")
  await data.click(".table-control")
  await data.fill(station, '"north"')
  await data.keyboard.press("Escape")
  await data.click(".table-add")
  await data.click('.table-choice:text-is("station")')
  await data.keyboard.type('"south"')
  await data.keyboard.press("Enter")
  await data.click(".table-join")
  await data.waitForSelector(".data-page > table caption:has-text('667 of 1000 rows')")
  seen.dataPage = await data.$eval(
    ".data-page > table caption .table-count",
    (shown) => shown.textContent,
  )
  await data.keyboard.press("Escape")
  await data.click('.data-switch:has-text("Records")')
  await data.hover(".data-page table.data-list")
  await data.click(".table-control")
  await data.fill('.table-panel input[aria-label="Filter rows"]', "north")
  await data.waitForSelector(".data-page table.data-list caption .table-count")
  seen.records = await data.$$eval(
    ".data-page table.data-list caption .table-filters",
    (strips) => strips.length,
  )
  await data.close()

  assert.deepEqual(seen, {
    strip: { badges: ["station: north"], words: [], rows: ["north", "north"] },
    and: { badges: ["station: north", 'rain_mm: "0"'], words: ["and"], rows: ["north"] },
    or: {
      badges: ["station: north", 'rain_mm: "0"'],
      words: ["or"],
      rows: ["north", "north", "east", "south"],
    },
    columnList: ["5 2", "7 1", "9 1"],
    andBeforeOr: {
      badges: ["station: north", 'rain_mm: "0"', "station: south"],
      words: ["and", "or"],
      rows: ["north", "south", "south"],
      field: "north",
    },
    edit: "south",
    move: {
      badges: ["station: south", "station: north", 'rain_mm: "0"'],
      words: ["and", "or"],
      rows: ["north", "east", "south"],
    },
    remove: {
      badges: ["station: south", 'rain_mm: "0"'],
      words: ["or"],
      rows: ["north", "south", "east", "south"],
      field: "south",
    },
    removeLast: { badges: ['rain_mm: "0"'], words: [], field: "" },
    anyColumn: { badges: ['rain_mm: "0"', "Any column: north"], words: ["and"] },
    showAsWritten: null,
    noFilter: null,
    address: {
      badges: ["station: south", "station: north", 'rain_mm: "0"'],
      words: ["and", "or"],
      rows: ["north", "east", "south"],
    },
    earlierAddress: {
      badges: ["station: north", 'rain_mm: "0"'],
      words: ["and"],
      rows: ["north"],
    },
    frozen: [
      {
        badges: ["station: south", "station: north", 'rain_mm: "0"'],
        words: ["or", "or"],
        rows: ["north", "south", "north", "east", "south"],
      },
      {
        badges: ["station: south", "station: north"],
        words: ["or"],
        rows: ["north", "south", "north", "south"],
      },
    ],
    dataPage: "667 of 1000 rows",
    records: 0,
  })
})

test("The control, Headers, Filter to a value, Another value, Add a value, Other badges, A quote, A wildcard character, An empty cell, A link, A merged cell, Records view, Data page, Frozen page: a cell adds its value as a filter", async () => {
  write({
    "cells/weather.md": [
      "# Weather",
      '| station | rain_mm |\n|---|---|\n| north | 0 |\n| south | 3 |\n| say "hi" | 1 |\n| 5*3 | 2 |\n|  | 4 |\n| [east](other.md) | 5 |\n| north | 0 |',
      '<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td colspan="2">wide</td></tr><tr><td>x</td><td>y</td></tr></tbody></table>',
    ].join("\n\n"),
    "cells/other.md": "# Other",
    "cells/stations.csv": `n,station\n${Array.from({ length: 1000 }, (_, i) => `${i},${["north", "south", "east"][i % 3]}`).join("\n")}\n`,
  })
  const cell = (table: number, row: number, column: number) =>
    `.markdown-body table >> nth=${table} >> tbody tr >> nth=${row} >> td >> nth=${column}`
  const badges = (shown: Page, table = 0) =>
    shown.evaluate(
      (t) =>
        [
          ...document
            .querySelectorAll(".markdown-body table")
            [t].querySelectorAll(":scope > caption .table-badge"),
        ].map((badge) => badge.textContent),
      table,
    )
  const filterBy = async (shown: Page, selector: string, alt = false) => {
    await shown.hover(selector)
    await shown.click(".table-cell-filter", alt ? { modifiers: ["Alt"] } : {})
    await shown.waitForTimeout(200)
  }
  const reset = async (shown: Page, table = 0) => {
    await panel(shown, table)
    await shown.click(".table-panel .table-reset")
    await shown.keyboard.press("Escape")
  }
  const station = '.table-panel input[aria-label="Filter station"]'
  const seen: Record<string, unknown> = {}
  const page = await open("cells/weather.md")

  await page.hover(cell(0, 0, 0))
  seen.control = await page.evaluate(() => {
    const control = document.querySelector(".table-cell-filter") as HTMLElement
    const box = control.getBoundingClientRect()
    const shown = document
      .querySelector(".markdown-body table tbody td")
      ?.getBoundingClientRect() as DOMRect
    return {
      hidden: control.hidden,
      right: Math.round(shown.right - box.right),
      top: Math.round(box.top - shown.top),
    }
  })
  await page.hover(".markdown-body table >> nth=0 >> th >> nth=0")
  seen.headers = await page.$eval(
    ".table-cell-filter",
    (control) => (control as HTMLElement).hidden,
  )
  await filterBy(page, cell(0, 0, 0))
  seen.filter = [await badges(page), await cells(page, 0, 0)]
  await panel(page, 0)
  await page.fill(station, "o")
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await filterBy(page, cell(0, 1, 0))
  seen.another = [await badges(page), await cells(page, 0, 0)]
  await panel(page, 0)
  await page.fill(station, "o")
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await filterBy(page, cell(0, 0, 0), true)
  seen.add = [await badges(page), await cells(page, 0, 0)]
  await reset(page)
  await panel(page, 0)
  await page.fill('.table-panel input[aria-label="Filter rain_mm"]', '"0"')
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await filterBy(page, cell(0, 0, 0))
  seen.otherBadges = [await badges(page), await cells(page, 0, 0)]
  await reset(page)
  await filterBy(page, cell(0, 2, 0))
  seen.quote = [await badges(page), await cells(page, 0, 0)]
  await reset(page)
  await filterBy(page, cell(0, 3, 0))
  seen.wildcard = [await badges(page), await cells(page, 0, 0)]
  await reset(page)
  await filterBy(page, cell(0, 4, 0))
  seen.empty = [await badges(page), await cells(page, 0, 1)]
  await reset(page)
  await filterBy(page, cell(0, 5, 0))
  seen.link = [await pathOf(page), await badges(page), await cells(page, 0, 0)]
  await reset(page)
  await filterBy(page, cell(1, 0, 0))
  const merged = await badges(page, 1)
  await reset(page, 1)
  await panel(page, 1)
  await page.uncheck('.table-panel label:has-text("a") input')
  await page.keyboard.press("Escape")
  await filterBy(page, cell(1, 0, 0))
  seen.merged = [merged, await badges(page, 1)]
  await reset(page, 1)

  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.click('button[title="Freeze this page into one HTML file"]'),
  ])
  const saved = path.join(path.dirname(root), `folio-cells-${process.pid}.html`)
  await download.saveAs(saved)
  await page.close()
  const frozen = await context.newPage()
  await frozen.goto(`file://${saved}`)
  await frozen.waitForSelector(".markdown-body table")
  await filterBy(frozen, cell(0, 0, 0))
  seen.frozen = [await badges(frozen), await cells(frozen, 0, 0)]
  await frozen.close()
  fs.rmSync(saved)

  const data = await openData("cells/stations.csv")
  await data.waitForSelector(".data-page > table > tbody > tr")
  await data.hover(".data-page > table > tbody > tr >> nth=0 >> td >> nth=1")
  await data.click(".table-cell-filter")
  await data.waitForSelector(".data-page > table caption:has-text('of 1000 rows')")
  seen.dataPage = await data.$eval(
    ".data-page > table caption .table-count",
    (shown) => shown.textContent,
  )
  await data.click('.data-switch:has-text("Records")')
  await data.hover(".data-page table.data-list tbody td >> nth=0")
  seen.records = await data.$eval(
    ".table-cell-filter",
    (control) => (control as HTMLElement).hidden,
  )
  await data.close()

  assert.deepEqual(seen, {
    control: { hidden: false, right: 1, top: 1 },
    headers: true,
    filter: [['station: "north"'], ["north", "north"]],
    another: [['station: "south"'], ["south"]],
    add: [['station: o | "north"'], ["north", "south", "north"]],
    otherBadges: [
      ['rain_mm: "0"', 'station: "north"'],
      ["north", "north"],
    ],
    quote: [['station: "say \\"hi\\""'], ['say "hi"']],
    wildcard: [['station: "5\\*3"'], ["5*3"]],
    empty: [['station: ""'], ["4"]],
    link: ["cells/weather.md", ['station: "east"'], ["east"]],
    merged: [['a: "wide"'], ['b: "wide"']],
    frozen: [['station: "north"'], ["north", "north"]],
    dataPage: "334 of 1000 rows",
    records: true,
  })
})
