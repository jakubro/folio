/** Checks on what the code relies on or catches: a missing value is named, a caught one is read as what it is. */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'vitest'
import { codeOf, messageOf, must } from '../src/checks.ts'

test('a missing value throws naming what is missing, and any other value passes through, falsy ones included', () => {
  assert.throws(() => must(null, 'the page icon'), { message: 'the page icon is missing' })
  assert.throws(() => must(undefined, 'the page icon'), { message: 'the page icon is missing' })

  for (const value of [0, '', false, 'text']) {
    assert.equal(must(value, 'a value'), value)
  }
})

test('a caught value reads as its message and its code whatever was thrown', () => {
  const failed = () => {
    try {
      fs.readFileSync('/nowhere/at/all')
    } catch (error) {
      return error
    }
  }

  assert.equal(codeOf(failed()), 'ENOENT')
  assert.match(messageOf(failed()), /no such file or directory/)

  assert.equal(messageOf(new Error('stuck')), 'stuck')
  assert.equal(codeOf(new Error('stuck')), undefined)

  assert.equal(messageOf('plain text'), 'plain text')
  assert.equal(messageOf(undefined), 'undefined')
})
