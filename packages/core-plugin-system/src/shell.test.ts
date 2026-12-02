import { test } from 'vitest'
import assert from 'node:assert/strict'
import { listingIsHeadless } from './shell.ts'

test('listingIsHeadless reads flattened /plugins rows', () => {
  assert.equal(listingIsHeadless({ headless: true }), true)
  assert.equal(listingIsHeadless({ id: 'x', headless: false }), false)
  assert.equal(listingIsHeadless({ id: 'x' }), false)
  assert.equal(listingIsHeadless(undefined), false)
})
