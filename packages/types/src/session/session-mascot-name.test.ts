import { test } from 'vitest'
import assert from 'node:assert/strict'
import {
  isAutoSessionMascotName,
  localizeSessionMascotTitle,
  nameFromSessionMascot,
  sessionDisplayTitle,
} from './index.ts'

test('mascot names encode color, shape and eye', () => {
  assert.equal(nameFromSessionMascot({ shape: 'blob', color: 'blue', eye: 0 }), '蓝团爱')
  assert.equal(nameFromSessionMascot({ shape: 'cloud', color: 'cyan', eye: 2 }), '青云新')
  assert.match(nameFromSessionMascot({ shape: 'leaf', color: 'red', eye: 1 }), /^赤叶/)
})

test('untitled empty session uses the mascot name, not the id prefix', () => {
  const id = 'c51b7c1d-aaaa-bbbb-cccc-ddddeeeeffff'
  assert.equal(
    sessionDisplayTitle({
      id,
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
      mascot: { shape: 'pebble', color: 'orange', eye: 1 },
    }),
    '橙石美',
  )
})

test('mascot names support English locale and localize unrenamed titles while preserving custom names', () => {
  const mascot = { shape: 'leaf', color: 'gray', eye: 2 }
  assert.equal(nameFromSessionMascot(mascot, 'zh-CN'), '灰叶新')
  assert.equal(nameFromSessionMascot(mascot, 'en-US'), 'Mist Leaf Nova')
  assert.equal(isAutoSessionMascotName('灰叶新', mascot), true)
  assert.equal(isAutoSessionMascotName('Mist Leaf Nova', mascot), true)
  assert.equal(isAutoSessionMascotName('Custom Agent', mascot), false)
  assert.equal(localizeSessionMascotTitle('灰叶新', mascot, 'en-US'), 'Mist Leaf Nova')
  assert.equal(localizeSessionMascotTitle('Mist Leaf Nova', mascot, 'zh-CN'), '灰叶新')
  assert.equal(localizeSessionMascotTitle('Custom Agent', mascot, 'en-US'), 'Custom Agent')
})
