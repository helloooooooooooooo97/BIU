/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  isAgentSwitchHotkey,
  parseDirectCollectionReveal,
  parseDirectWorkbenchReveal,
  parseLegacyDatabaseReveal,
} from './index.tsx'
import { isAgentPagePath } from './chat-overlay.ts'

test('isAgentPagePath distinguishes agent pages from channels and other routes', () => {
  assert.equal(isAgentPagePath('/'), true)
  assert.equal(isAgentPagePath('/agents'), true)
  assert.equal(isAgentPagePath('/agents/abc'), true)
  assert.equal(isAgentPagePath('/channels/ch-1'), false)
  assert.equal(isAgentPagePath('/database'), false)
})

test('isAgentSwitchHotkey matches Cmd+L / Ctrl+L without extra modifiers', () => {
  assert.equal(isAgentSwitchHotkey(new KeyboardEvent('keydown', { key: 'l', metaKey: true })), true)
  assert.equal(isAgentSwitchHotkey(new KeyboardEvent('keydown', { key: 'L', ctrlKey: true })), true)
  assert.equal(isAgentSwitchHotkey(new KeyboardEvent('keydown', { key: 'l', metaKey: true, shiftKey: true })), false)
  assert.equal(isAgentSwitchHotkey(new KeyboardEvent('keydown', { key: 'l', metaKey: true, altKey: true })), false)
  assert.equal(isAgentSwitchHotkey(new KeyboardEvent('keydown', { key: 'k', metaKey: true })), false)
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
  assert.deepEqual(parseLegacyDatabaseReveal('/database/c/pages/v/board/r/p1'), {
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

test('parseLegacyDatabaseReveal normalizes collection paths with trailing slashes and encoded view ids', () => {
  assert.deepEqual(parseLegacyDatabaseReveal('/database/plugins/'), { collection: '/plugins', unique: true })
  assert.deepEqual(parseLegacyDatabaseReveal('/database/tags/view/my%20view'), {
    collection: '/tags',
    viewId: 'my view',
    unique: true,
  })
  assert.equal(parseLegacyDatabaseReveal('/settings/account'), null)
})

test('parseDirectCollectionReveal and parseDirectWorkbenchReveal support /pages/<id>, /comments/<id>, /automations/<id>, and custom collections while ignoring reserved routes', () => {
  assert.deepEqual(parseDirectCollectionReveal('/pages/p-123'), {
    collection: '/pages',
    recordId: 'p-123',
    unique: true,
  })
  assert.deepEqual(parseDirectCollectionReveal('/pages'), {
    collection: '/pages',
    unique: true,
  })
  assert.deepEqual(parseDirectCollectionReveal('/pages/view/all/record/p-123'), {
    collection: '/pages',
    viewId: 'all',
    recordId: 'p-123',
    unique: true,
  })
  assert.deepEqual(parseDirectCollectionReveal('/comments/cmt-7'), {
    collection: '/comments',
    recordId: 'cmt-7',
    unique: true,
  })
  assert.deepEqual(parseDirectCollectionReveal('/automations/auto-1'), {
    collection: '/automations',
    recordId: 'auto-1',
    unique: true,
  })
  assert.deepEqual(parseDirectCollectionReveal('/tasks/t-1', ['/tasks']), {
    collection: '/tasks',
    recordId: 't-1',
    unique: true,
  })
  assert.equal(parseDirectCollectionReveal('/tasks/t-1', []), null)
  assert.equal(
    parseDirectCollectionReveal('/tasks/t-1', ['/tasks'], [{ id: 'tasks', label: 'Tasks', path: '/tasks' }]),
    null,
  )

  for (const reserved of [
    '/',
    '/home',
    '/login',
    '/register',
    '/signup',
    '/share/tok',
    '/share/tok/r/p1',
    '/agents/a-1',
    '/channels/ch-1',
    '/w/default/home',
    '/settings/account',
    '/s/abc',
    '/api/db/stat',
    '/unregistered-plugin/item-42',
  ]) {
    assert.equal(parseDirectCollectionReveal(reserved, ['/pages', '/tasks']), null, `expected null for ${reserved}`)
  }

  assert.deepEqual(parseDirectWorkbenchReveal('/database/comments/record/c1'), {
    collection: '/comments',
    recordId: 'c1',
    unique: true,
  })
  assert.deepEqual(parseDirectWorkbenchReveal('/comments/c1'), {
    collection: '/comments',
    recordId: 'c1',
    unique: true,
  })
})
