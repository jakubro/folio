/** The client side of a component: its fence and the data it is handed. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { componentName, missingComponent, readComponent } from '../src/client/component.ts'

test('a component fence reads its data entries apart from its options, an empty one as neither', () => {
  assert.deepEqual(
    readComponent(
      "data:\n  rows: data/rows.csv\n  total: '#totals'\ntitle: Rain by station\nstations: [north, east]\n",
    ),
    {
      data: { rows: 'data/rows.csv', total: '#totals' },
      options: { title: 'Rain by station', stations: ['north', 'east'] },
    },
  )
  assert.deepEqual(readComponent(''), { data: {}, options: {} })
  assert.deepEqual(readComponent('data:\n'), { data: {}, options: {} })
})

test('a component fence that is no map of data and options, or a name of anything but letters, digits, underscores and hyphens, is refused naming what is wrong', () => {
  assert.throws(() => readComponent('- a\n- b\n'), {
    message: 'A component fence holds a YAML map of its data and options.',
  })
  assert.throws(() => readComponent('data: rows.csv\n'), /\bdata\b/)
  assert.throws(() => readComponent('data:\n  rows: 3\n'), /\bdata\b/)
  assert.throws(() => readComponent('title: [\n'), /YAML/)
  assert.throws(() => readComponent('a: &x\n  b: *x\n'), /\ba\.b\b/)

  assert.equal(componentName(' levels-2_x '), 'levels-2_x')
  assert.throws(() => componentName(''), /\bcomponent\b/)
  assert.throws(() => componentName('../levels'), /\.\.\/levels/)
  assert.match(missingComponent('levels', 2), /\blevels\.js\b/)
  assert.match(missingComponent('levels', 0), /\blevels\.js\b.*--components/)
})
