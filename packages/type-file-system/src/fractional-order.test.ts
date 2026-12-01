import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  compareOrderKeys,
  generateOrderKeyBetween,
  generateOrderKeysBetween,
  normalizeOrderKey,
} from './fractional-order.ts'

test('generateOrderKeyBetween produces strictly ordered keys across repeated insertions', () => {
  const mid = generateOrderKeyBetween(null, null)
  assert.ok(mid.length > 0)

  // Insert at start repeatedly
  let cur = mid
  for (let i = 0; i < 40; i += 1) {
    const prev = generateOrderKeyBetween(null, cur)
    assert.equal(compareOrderKeys(prev, cur), -1, `${prev} should be < ${cur}`)
    assert.equal(prev.endsWith('0'), false)
    cur = prev
  }

  // Insert at end repeatedly
  cur = mid
  for (let i = 0; i < 40; i += 1) {
    const next = generateOrderKeyBetween(cur, null)
    assert.equal(compareOrderKeys(cur, next), -1, `${cur} should be < ${next}`)
    assert.equal(next.endsWith('0'), false)
    cur = next
  }

  // Insert between two adjacent keys repeatedly
  let left = generateOrderKeyBetween(null, null)
  let right = generateOrderKeyBetween(left, null)
  for (let i = 0; i < 40; i += 1) {
    const between = generateOrderKeyBetween(left, right)
    assert.equal(compareOrderKeys(left, between), -1, `${left} < ${between}`)
    assert.equal(compareOrderKeys(between, right), -1, `${between} < ${right}`)
    assert.equal(between.endsWith('0'), false)
    if (i % 2 === 0) left = between
    else right = between
  }
})

test('generateOrderKeysBetween generates sorted keys of requested length', () => {
  const keys = generateOrderKeysBetween(null, null, 25)
  assert.equal(keys.length, 25)
  for (let i = 1; i < keys.length; i += 1) {
    assert.equal(compareOrderKeys(keys[i - 1]!, keys[i]!), -1)
  }

  const bounded = generateOrderKeysBetween(keys[3], keys[4], 10)
  assert.equal(bounded.length, 10)
  assert.equal(compareOrderKeys(keys[3]!, bounded[0]!), -1)
  assert.equal(compareOrderKeys(bounded[9]!, keys[4]!), -1)
  for (let i = 1; i < bounded.length; i += 1) {
    assert.equal(compareOrderKeys(bounded[i - 1]!, bounded[i]!), -1)
  }
})

test('normalizeOrderKey strips invalid characters and trailing zeros', () => {
  assert.equal(normalizeOrderKey(' a0b00 '), 'a0b')
  assert.equal(normalizeOrderKey('000'), '')
  assert.equal(normalizeOrderKey(null), '')
})
