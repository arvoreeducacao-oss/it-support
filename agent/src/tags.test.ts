import assert from 'node:assert/strict'
import { test } from 'node:test'
import { numberedTag, tagPrefix } from './tags.ts'

test('asset tags take the configured prefix, IT when none is set, and bare numbers get it', () => {
  assert.equal(tagPrefix(undefined), 'IT')
  assert.equal(tagPrefix(' nw '), 'NW')
  assert.equal(tagPrefix('a-b'), 'AB')
  assert.equal(numberedTag('108', 'IT'), 'IT-0108')
  assert.equal(numberedTag('it 108', 'IT'), 'IT-0108')
  assert.equal(numberedTag('NW-0108', 'NW'), 'NW-0108')
  assert.equal(numberedTag('NB-01', 'NW'), null)
})
