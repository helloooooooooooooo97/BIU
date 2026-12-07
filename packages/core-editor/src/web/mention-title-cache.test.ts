import { test } from 'vitest'
import assert from 'node:assert/strict'
import { getRegisteredWorkspaceCaches, resetWorkspaceClientCaches } from '@biu/web-client/cache'
import { invalidateMentionTitlesForChange, peekMentionTitle, rememberMentionTitle } from './mention-title-cache.ts'

test('mention title cache remembers current titles by id and clears via unified workspace cache registry', () => {
  assert.ok(getRegisteredWorkspaceCaches().includes('mention-title-cache'))
  rememberMentionTitle('page/p053', '现在的标题')
  assert.equal(peekMentionTitle('page/p053'), '现在的标题')
  resetWorkspaceClientCaches()
  assert.equal(peekMentionTitle('page/p053'), undefined)
})

test('mention title cache surgically invalidates only matching fsdb:change entries', () => {
  resetWorkspaceClientCaches()
  rememberMentionTitle('page/p001', '页面一')
  rememberMentionTitle('page/p002', '页面二')
  rememberMentionTitle('tag/t001', '标签一')

  // Unrelated collection change leaves all mention titles intact
  invalidateMentionTitlesForChange({ path: '/tasks/task-1' })
  assert.equal(peekMentionTitle('page/p001'), '页面一')
  assert.equal(peekMentionTitle('page/p002'), '页面二')
  assert.equal(peekMentionTitle('tag/t001'), '标签一')

  // Specific record path only evicts that single record
  invalidateMentionTitlesForChange({ path: '/pages/p001' })
  assert.equal(peekMentionTitle('page/p001'), undefined)
  assert.equal(peekMentionTitle('page/p002'), '页面二')
  assert.equal(peekMentionTitle('tag/t001'), '标签一')

  // Collection-level path only evicts that kind
  invalidateMentionTitlesForChange({ path: '/pages' })
  assert.equal(peekMentionTitle('page/p002'), undefined)
  assert.equal(peekMentionTitle('tag/t001'), '标签一')

  // Missing path & id falls back to full clear
  invalidateMentionTitlesForChange({ scope: 'records' })
  assert.equal(peekMentionTitle('tag/t001'), undefined)
})
