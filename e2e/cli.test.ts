/** Headless run of Folio's command line as a person reads it: help, errors, a running Folio's output, check. */

import assert from "node:assert/strict"
import { type ChildProcess, spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { CLI, context, ENV, freePort, until, writeIn } from "./harness.ts"

const ESCAPE = "\x1b["
const VERSION = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "../package.json"), "utf8"),
).version
const PIPED = { ...ENV, NO_COLOR: undefined, FORCE_COLOR: undefined }

function inTerminal(args: string[]): { stdout: string; status: number | null } {
  const command = [process.execPath, CLI, ...args].map((part) => `'${part}'`).join(" ")
  const result = spawnSync("script", ["-qec", command, "/dev/null"], {
    encoding: "utf8",
    env: { ...PIPED, TERM: "xterm-256color" },
  })

  return { stdout: result.stdout, status: result.status }
}

function folio(args: string[]) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env: PIPED })
}

test("Help, Command help, Version: answered with exit 0, coloured on a terminal only", () => {
  for (const args of [
    ["--help"],
    ["-h"],
    ["check", "--help"],
    ["lsp", "--help"],
    ["mcp", "--help"],
  ]) {
    const { stdout, status } = folio(args)

    assert.equal(status, 0, args.join(" "))
    assert.ok(stdout.length > 0, args.join(" "))
    assert.ok(!stdout.includes(ESCAPE), `${args.join(" ")} piped carries no colour`)
  }

  const coloured = inTerminal(["--help"])
  assert.equal(coloured.status, 0)
  assert.ok(coloured.stdout.includes(ESCAPE), "coloured on a terminal")

  const version = folio(["--version"])
  assert.equal(version.status, 0)
  assert.ok(version.stdout.includes(VERSION), version.stdout)
})

test("Bad option, Not a folder: one line naming what is wrong, after a bad option the usage; exit 2", () => {
  const bad = folio(["--prot", "9000"])
  const [first, usage] = bad.stderr.split("\n")

  assert.equal(bad.status, 2)
  assert.match(first, /--prot/)
  assert.match(usage, /^Usage: /)

  const missing = folio(["/nope-not-a-folder"])
  assert.equal(missing.status, 2)
  assert.match(missing.stderr, /\/nope-not-a-folder/)
})

test("a port another process holds ends the command with exit 1 naming that port, and the holder keeps answering", async () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "folio-e2e-cli-taken-"))
  const holder = http.createServer((_request, response) => response.end("held"))
  await new Promise((resolve) => holder.listen(0, "127.0.0.1", () => resolve(undefined)))
  const { port } = holder.address() as { port: number }

  try {
    const refused = folio([folder, "--port", String(port)])

    assert.equal(refused.status, 1)
    assert.ok(refused.stderr.includes(String(port)), refused.stderr)

    const answer = await fetch(`http://127.0.0.1:${port}/`)
    assert.equal(await answer.text(), "held")
  } finally {
    holder.closeAllConnections()
    holder.close()
    fs.rmSync(folder, { recursive: true, force: true })
  }
})

test("a components folder outside the served folder, or none at all, stops Folio before it starts; a check reads the folders it is given", () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folio-e2e-components-")))
  const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folio-e2e-outside-")))

  try {
    for (const command of [[], ["check"], ["lsp"]]) {
      const refused = folio([...command, folder, "--components", outside])

      assert.equal(refused.status, 2, command.join(" "))
      assert.ok(refused.stderr.includes(outside) && refused.stderr.includes(folder), refused.stderr)
    }

    const absent = folio([folder, "--components", path.join(folder, "absent")])
    assert.equal(absent.status, 2)
    assert.ok(absent.stderr.includes(path.join(folder, "absent")), absent.stderr)

    writeIn(folder, {
      "page.md": "# Page\n\n```component levels\n```\n",
      "comps/levels.js": "export default () => {}\n",
    })
    const unnamed = folio(["check", folder])
    assert.match(unnamed.stdout, /^page\.md:3 +- +component +.*\blevels\.js\b/m)
    const named = folio(["check", folder, "--components", path.join(folder, "comps")])
    assert.equal(named.status, 0)
    assert.ok(!named.stdout.includes("component"), named.stdout)
  } finally {
    fs.rmSync(folder, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test("a running Folio and folio check print what a person watching wants: a summary, each page opened, each problem on one aligned line, every request when asked, colour and a live line on a terminal only", async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folio-e2e-cli-")))
  writeIn(folder, {
    "a.md": "# A\n\nSee [b](b.md).\n",
    "b.md": "# B\n\nBack to [a](a.md), on to [gone](gone.md) or [the logo](logo.svg).\n",
    "logo.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
  })
  const started: ChildProcess[] = []
  const serve = async (...extra: string[]) => {
    for (const earlier of started.splice(0)) {
      const gone = new Promise((resolve) => earlier.once("exit", resolve))
      earlier.kill()
      await gone
    }

    const port = await freePort()
    const child = spawn(process.execPath, [CLI, folder, "--port", String(port), ...extra], {
      env: PIPED,
    })
    let said = ""
    started.push(child)
    child.stdout?.on("data", (chunk) => {
      said += chunk
    })
    await until(() => said.includes("documents in"))
    return { base: `http://localhost:${port}`, said: () => said }
  }
  const browse = async (base: string) => {
    const page = await context.newPage()
    await page.addInitScript(() => {
      const sockets: WebSocket[] = []
      const Socket = window.WebSocket
      ;(window as unknown as { sockets: WebSocket[] }).sockets = sockets
      window.WebSocket = class extends Socket {
        constructor(...args: ConstructorParameters<typeof WebSocket>) {
          super(...args)
          sockets.push(this)
        }
      }
    })
    await page.goto(`${base}/a.md`)
    await page.waitForSelector(".markdown-body > h1")
    await page.waitForTimeout(500)
    await page.evaluate(() => (window as unknown as { sockets: WebSocket[] }).sockets[0].close())
    await page.waitForFunction(
      () =>
        (window as unknown as { sockets: WebSocket[] }).sockets[1]?.readyState === WebSocket.OPEN,
    )
    await page.waitForTimeout(500)
    await page.click('.markdown-body a[href="b.md"]')
    await page.waitForSelector(".markdown-body > h1:text('B')")
    await page.waitForTimeout(500)
    await page.hover('.markdown-body a[href="gone.md"]')
    await page.waitForTimeout(500)
    await page.click('.markdown-body a[href="gone.md"]')
    await page.waitForSelector(".markdown-body > h1:text('Not found')")
    await page.waitForTimeout(500)
    await page.close()

    const image = await context.newPage()
    await image.goto(`${base}/b.md`)
    await image.waitForSelector(".markdown-body > h1")
    await image.waitForTimeout(500)
    await image.click('.markdown-body a[href="logo.svg"]')
    await image.waitForURL(`${base}/logo.svg`)
    await image.close()
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  const lines = (text: string) =>
    text
      .split("\n")
      .filter(Boolean)
      .map((line) => line.replace(/^\d\d:\d\d:\d\d /, "TIME "))

  try {
    const quiet = await serve()
    await browse(quiet.base)
    const said = lines(quiet.said())

    assert.ok(!quiet.said().includes(ESCAPE), "piped output carries no colour")
    assert.deepEqual(said.slice(0, 2), [`Folio serving ${folder}`, `  at ${quiet.base}/`])
    assert.match(said[2], /^TIME read 2 documents in \d+\.\d s$/)
    assert.deepEqual(said.slice(3), [
      "TIME opened /a.md",
      "TIME opened /b.md",
      "TIME GET /gone.md 404",
      "TIME opened /gone.md",
      "TIME opened /b.md",
    ])

    fs.mkdirSync(path.join(folder, "lib/components"), { recursive: true })
    const drawing = await serve("--components", path.join(folder, "lib/components"))
    assert.equal(lines(drawing.said())[2], "  components from lib/components")

    const verbose = await serve("--verbose")
    await browse(verbose.base)
    const all = lines(verbose.said())
    assert.ok(all.includes("TIME GET /a.md 200"), all.join("\n"))
    assert.ok(all.includes("TIME opened /b.md"))
    assert.ok(
      all.some((line) => /^TIME GET \/\?asset=page\.js 200$/.test(line)),
      "every request is printed",
    )
  } finally {
    for (const child of started) {
      child.kill()
    }

    fs.rmSync(folder, { recursive: true, force: true })
  }

  {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folio-e2e-cli-check-")))
    const state = fs.mkdtempSync(path.join(os.tmpdir(), "folio-e2e-cli-check-state-"))
    writeIn(folder, {
      "FOLIO.md":
        "# Rules\n\n```yaml folio\nrules:\n  no-draft:\n    message: '{path} is a draft'\n    query: select path from folio.documents where path like '%draft%'\n```\n",
      "notes/draft.md": "# Draft\n",
      "notes/long-name.md": "# Long\n\nSee [gone](gone.md).\n",
    })
    const env = { ...PIPED, XDG_STATE_HOME: state }

    try {
      const piped = spawnSync(process.execPath, [CLI, "check", folder, "--port", "1"], {
        encoding: "utf8",
        env,
      })
      assert.equal(piped.status, 1)
      assert.ok(!piped.stdout.includes(ESCAPE))
      assert.deepEqual(piped.stdout.split("\n").filter(Boolean), [
        "notes/long-name.md:3  -      link  Links to notes/gone.md, which is not there",
        "notes/draft.md:1      error  rule  notes/draft.md is a draft",
        "folio check: 1 error, 1 other problem",
      ])

      const command = [process.execPath, CLI, "check", folder, "--port", "1"]
        .map((part) => `'${part}'`)
        .join(" ")
      const terminal = spawnSync("script", ["-qec", command, "/dev/null"], {
        encoding: "utf8",
        env: { ...env, TERM: "xterm-256color" },
      })
      assert.equal(terminal.status, 1)
      assert.ok(terminal.stdout.includes(`${ESCAPE}31merror`), terminal.stdout)
      assert.ok(terminal.stdout.includes(`${ESCAPE}31mfolio check: 1 error`), terminal.stdout)
      const cleared = terminal.stdout.lastIndexOf(`\r${ESCAPE}2K`)
      const live = terminal.stdout.slice(0, cleared)
      assert.match(live, /reading the folder: \d+ documents/)
      assert.match(live, /checking health: \d+ of \d+ documents/)
      assert.ok(
        terminal.stdout.slice(cleared + 5).startsWith("notes/long-name.md:3  "),
        "the live line is gone and path:line comes first",
      )
    } finally {
      fs.rmSync(folder, { recursive: true, force: true })
      fs.rmSync(state, { recursive: true, force: true })
    }
  }

  {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folio-e2e-cli-tty-")))
    writeIn(
      folder,
      Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`n${i}.md`, `# Note ${i}\n`])),
    )
    const port = await freePort()
    const command = [process.execPath, CLI, folder, "--port", String(port)]
      .map((part) => `'${part}'`)
      .join(" ")
    const child = spawn("script", ["-qfec", command, "/dev/null"], {
      env: { ...PIPED, TERM: "xterm-256color" },
      detached: true,
    })
    let said = ""
    child.stdout?.on("data", (chunk) => {
      said += chunk
    })

    try {
      await until(() => said.includes("documents in"))
      assert.ok(said.includes(`${ESCAPE}1mFolio`), said)
      assert.match(said, /reading the folder: \d+ documents/)
      const cleared = said.indexOf(`\r${ESCAPE}2K`)
      assert.ok(cleared >= 0 && cleared < said.indexOf("read 50 documents in"), said)
    } finally {
      process.kill(-(child.pid as number), "SIGTERM")
      fs.rmSync(folder, { recursive: true, force: true })
    }
  }
})

test("Stop during a query, Nothing running: Folio exits at once on SIGTERM or Ctrl-C, even while a query runs", async () => {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "folio-e2e-cli-stop-")))
  const slow = "select sum(hash(a.range + b.range)) from range(1000000) a, range(1000000) b"
  writeIn(folder, { "note.md": "# Note\n" })

  for (const [signal, code, querying] of [
    ["SIGTERM", 143, true],
    ["SIGINT", 130, true],
    ["SIGTERM", 143, false],
  ] as const) {
    const port = await freePort()
    const child = spawn(process.execPath, [CLI, folder, "--port", String(port)], { env: PIPED })
    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve))
    let said = ""
    child.stdout?.on("data", (chunk) => {
      said += chunk
    })

    try {
      await until(() => said.includes("documents in"))

      if (querying) {
        void fetch(`http://localhost:${port}/?api=query&sql=${encodeURIComponent(slow)}`).catch(
          () => {},
        )
        await new Promise((resolve) => setTimeout(resolve, 1500))
      }

      child.kill(signal)
      const status = await Promise.race([
        exited,
        new Promise((resolve) => setTimeout(() => resolve("still running after 5 s"), 5000)),
      ])

      assert.equal(status, code, `${signal}${querying ? " during a query" : ""}`)
    } finally {
      child.kill("SIGKILL")
    }
  }

  fs.rmSync(folder, { recursive: true, force: true })
})
