/** The plugin and server.json agree with the release they pin. */

import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { test } from "node:test"

const REPO = path.join(import.meta.dirname, "..")
const PACKAGE = read("package.json")
const PLUGIN = read("plugin/.claude-plugin/plugin.json")
const SERVER = read("server.json")

test("the plugin and server.json carry the package's version, and the plugin runs folio mcp of that release with its setting", () => {
  assert.equal(PLUGIN.version, PACKAGE.version)
  assert.deepEqual(
    [SERVER.version, ...SERVER.packages.map(({ version }: { version: string }) => version)],
    [PACKAGE.version, PACKAGE.version],
  )
  assert.deepEqual(PLUGIN.mcpServers, {
    folio: {
      command: "npx",
      // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code substitutes it, not JavaScript
      args: ["--yes", `@jakubro/folio@${PACKAGE.version}`, "mcp", "${user_config.folio}"],
    },
  })
  assert.equal(PACKAGE.name, "@jakubro/folio")
})

test("server.json's description fits the registry's 100 characters", () => {
  assert.ok(SERVER.description.length <= 100, `${SERVER.description.length} characters`)
})

function read(file: string) {
  return JSON.parse(fs.readFileSync(path.join(REPO, file), "utf8"))
}
