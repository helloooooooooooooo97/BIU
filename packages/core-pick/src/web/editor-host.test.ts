import { test } from 'vitest'
import assert from 'node:assert/strict'
import { bindEditorTextHost } from './editor-host.ts'
import { textPickFromSelection } from './types.ts'

test('text pick from a bound editor includes markdown source lines', () => {
  const root = document.createElement('div')
  const leaf = document.createTextNode('第一段')
  root.append(leaf)
  document.body.append(root)
  bindEditorTextHost(root, {
    path: '/pages/home',
    title: '主页',
    locusFromSelection: () => ({ start_line: 5, end_line: 5, text: 'UNIQUESEL', selection: '第一段' }),
    locusFromElement: () => null,
  })
  const fake = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => '第一段',
    anchorNode: leaf,
  }
  const ref = textPickFromSelection('/pages/home', fake)
  assert.ok(ref)
  assert.equal(ref.start_line, 5)
  assert.equal(ref.end_line, 5)
  assert.equal(ref.text, 'UNIQUESEL')
  assert.equal(ref.selection, '第一段')
  assert.equal(ref.path, '/pages/home')
  assert.equal(ref.title, '主页')
  bindEditorTextHost(root, null)
  root.remove()
})

test('text pick from a bound editor forwards block_id and parent_block_id', () => {
  const root = document.createElement('div')
  const leaf = document.createTextNode('栏内文案')
  root.append(leaf)
  document.body.append(root)
  bindEditorTextHost(root, {
    path: '/pages/cols',
    title: '分栏页',
    locusFromSelection: () => ({
      start_line: 3,
      end_line: 3,
      text: '栏内文案',
      selection: '栏内文案',
      block_id: 'p1234567',
      parent_block_id: 'c7654321',
    }),
    locusFromElement: () => null,
  })
  const fake = {
    isCollapsed: false,
    rangeCount: 1,
    toString: () => '栏内文案',
    anchorNode: leaf,
  }
  const ref = textPickFromSelection('/pages/cols', fake)
  assert.ok(ref)
  assert.equal(ref.block_id, 'p1234567')
  assert.equal(ref.parent_block_id, 'c7654321')
  assert.equal(ref.start_line, 3)
  assert.equal(ref.path, '/pages/cols')
  bindEditorTextHost(root, null)
  root.remove()
})
