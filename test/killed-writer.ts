/**
 * A Folio that writes its saved views, killed the moment it is about to rename its copy over a document, or,
 * told `swapped`, just after, or told `edited`, just after another program wrote into the text swapped out.
 */

import fs from "node:fs"
import { Data } from "../src/server/data.ts"
import { documentsOf } from "../src/server/documents.ts"
import { Indexer } from "../src/server/indexer.ts"
import { Model } from "../src/server/model.ts"
import { savedOf } from "../src/server/saved.ts"

const [root, store, at] = process.argv.slice(2)
const rename = fs.renameSync
const link = fs.linkSync
let aside = ""

process.umask(0o022)

fs.linkSync = (from, to) => {
  aside = String(to)
  link(from, to)
}

fs.renameSync = (from, to) => {
  if (!String(from).endsWith(".folio") || String(from) === aside) {
    rename(from, to)
    return
  }

  if (at !== undefined) {
    rename(from, to)
  }

  if (at === "edited") {
    fs.appendFileSync(aside, "Appended by another program.\n")
  }

  process.kill(process.pid, "SIGKILL")
}

const indexer = new Indexer(new URL("../src/server/index-worker.ts", import.meta.url))
const model = new Model(root, store, indexer, () => {})
const data = new Data(root, store)
data.useBlocks((file, text) => model.blocksReady(file, text))
data.useDocuments(documentsOf(model))
await model.start()
savedOf(model, data).start()
