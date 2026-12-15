/** Unexpected failures: the fixed answer naming the failing part. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { failure, guarded, within } from '../src/server/failures.ts'

const WHERE =
  "failed while answering this request. The reason is in Folio's log, in the terminal running it.\n"

class Gauge {
  #reading = 7

  read(): number {
    return this.#reading
  }

  break(): never {
    throw new Error(`stuck at ${this.#reading}`)
  }
}

test("a failure is named by the innermost part it escaped, thrown or rejected; a guarded object's methods keep its private fields; a thrown primitive is Folio's server", async () => {
  const caught = (work: () => unknown) => {
    try {
      work()
    } catch (error) {
      return error
    }
  }

  const gauge = guarded('data engine', new Gauge())

  assert.equal(gauge.read(), 7)
  assert.equal(
    failure(caught(() => within('health', () => within('history', () => gauge.break())))),
    `Folio's data engine ${WHERE}`,
  )
  const rejected = failure(
    await within('needs', () =>
      within('read record', () => Promise.reject(new Error('record locked'))),
    ).catch((error: unknown) => error),
  )
  const thrown = failure(
    caught(() =>
      within('declarations', () => {
        throw 'a plain string'
      }),
    ),
  )

  assert.match(rejected, /^Folio's read record /)
  assert.doesNotMatch(rejected, /record locked/)
  assert.match(thrown, /^Folio's server /)
  assert.doesNotMatch(thrown, /a plain string/)
})
