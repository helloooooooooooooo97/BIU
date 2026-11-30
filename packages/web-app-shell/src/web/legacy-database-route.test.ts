import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'vitest'
import { isAgentSwitchHotkey, parseLegacyDatabaseReveal } from './index.tsx'
import { isAgentPagePath } from './chat-overlay.ts'

test('isAgentPagePath distinguishes agent pages from channels and other routes', () => {
  assert.equal(isAgentPagePath('/'), true)
  assert.equal(isAgentPagePath('/agents'), true)
  assert.equal(isAgentPagePath('/agents/abc'), true)
  assert.equal(isAgentPagePath('/channels/ch-1'), false)
  assert.equal(isAgentPagePath('/database'), false)
})

test('isAgentSwitchHotkey matches Cmd+L / Ctrl+L without extra modifiers', () => {
  assert.equal(isAgentSwitchHotkey({ key: 'l', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }), true)
  assert.equal(isAgentSwitchHotkey({ key: 'L', metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }), true)
  assert.equal(isAgentSwitchHotkey({ key: 'l', metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }), false)
  assert.equal(isAgentSwitchHotkey({ key: 'l', metaKey: true, ctrlKey: false, altKey: true, shiftKey: false }), false)
  assert.equal(isAgentSwitchHotkey({ key: 'k', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }), false)
})

test('parseLegacyDatabaseReveal maps /database routes to inspector reveal payloads', () => {
  assert.equal(parseLegacyDatabaseReveal('/'), null)
  assert.equal(parseLegacyDatabaseReveal('/agents/abc'), null)
  assert.equal(parseLegacyDatabaseReveal('/channels/ch1'), null)

  assert.deepEqual(parseLegacyDatabaseReveal('/database'), { collection: '/data', unique: true })
  assert.deepEqual(parseLegacyDatabaseReveal('/database/'), { collection: '/data', unique: true })
  assert.deepEqual(parseLegacyDatabaseReveal('/database/pages'), { collection: '/pages', unique: true })
  assert.deepEqual(parseLegacyDatabaseReveal('/database/pages/view/board'), {
    collection: '/pages',
    viewId: 'board',
    unique: true,
  })
  assert.deepEqual(parseLegacyDatabaseReveal('/database/pages/record/p%201'), {
    collection: '/pages',
    recordId: 'p 1',
    unique: true,
  })
  assert.deepEqual(parseLegacyDatabaseReveal('/database/pages/view/board/record/p1'), {
    collection: '/pages',
    viewId: 'board',
    recordId: 'p1',
    unique: true,
  })
  assert.deepEqual(parseLegacyDatabaseReveal('/database/mcp/github'), {
    collection: '/mcp',
    recordId: 'github',
    unique: true,
  })
})

test('core-file-system no longer mounts standalone /database page or module-sidebar', () => {
  const fsIndex = readFileSync(resolve(import.meta.dirname, '../../../core-file-system/src/web/index.tsx'), 'utf8')
  assert.doesNotMatch(fsIndex, /slots\.place\('module-sidebar',\s*DataSidebarSlot/)
  assert.doesNotMatch(fsIndex, /slots\.place\('app-modules',\s*CollectionPage/)
  assert.doesNotMatch(fsIndex, /appModules\.register\(/)
  assert.match(fsIndex, /syncInspectorOffers\(views\)/)
})
