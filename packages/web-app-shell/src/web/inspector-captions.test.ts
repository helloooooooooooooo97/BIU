import { test } from 'vitest'
import assert from 'node:assert/strict'
import { emitAppEvent } from '@biu/web-client/app-events'
import { getInspectorCaption, reportInspectorCaption, subscribeInspectorCaptions } from './inspector-captions.ts'

test('inspector captions remember leaf labels per pane', async () => {
  let hits = 0
  const off = subscribeInspectorCaptions(() => {
    hits += 1
  })
  reportInspectorCaption('database::a', { label: '新视图', kind: 'view', mode: 'queue' })
  await Promise.resolve()
  assert.equal(getInspectorCaption('database::a')?.label, '新视图')
  assert.equal(getInspectorCaption('database::a')?.mode, 'queue')
  assert.equal(hits, 1)
  reportInspectorCaption('database::a', { label: '新视图', kind: 'view', mode: 'queue' })
  reportInspectorCaption('database::a', { label: '新视图', kind: 'view', mode: 'queue' })
  await Promise.resolve()
  assert.equal(hits, 1)
  reportInspectorCaption('database::a', { label: '另一条', kind: 'record' })
  await Promise.resolve()
  assert.equal(hits, 2)
  reportInspectorCaption('database::a', null)
  off()
})

test('inspector captions validate statusDot and trim subtitle', async () => {
  let hits = 0
  const off = subscribeInspectorCaptions(() => {
    hits += 1
  })

  emitAppEvent('biu:inspector-caption', {
    id: 'terminal::t1',
    label: 'zsh',
    statusDot: 'connected',
    subtitle: '  /Users/dev/app  ',
  })
  await Promise.resolve()
  assert.equal(getInspectorCaption('terminal::t1')?.statusDot, 'connected')
  assert.equal(getInspectorCaption('terminal::t1')?.subtitle, '/Users/dev/app')
  assert.equal(hits, 1)

  // Identical payload should not trigger subscribers again
  emitAppEvent('biu:inspector-caption', {
    id: 'terminal::t1',
    label: 'zsh',
    statusDot: 'connected',
    subtitle: '/Users/dev/app',
  })
  await Promise.resolve()
  assert.equal(hits, 1)

  // Updating statusDot or subtitle triggers subscriber
  emitAppEvent('biu:inspector-caption', {
    id: 'terminal::t1',
    label: 'zsh',
    statusDot: 'reconnecting',
    subtitle: '/Users/dev/app',
  })
  await Promise.resolve()
  assert.equal(getInspectorCaption('terminal::t1')?.statusDot, 'reconnecting')
  assert.equal(hits, 2)

  // Invalid statusDot and empty/whitespace subtitle normalize to undefined
  emitAppEvent('biu:inspector-caption', {
    id: 'terminal::t1',
    label: 'zsh',
    statusDot: 'bogus' as never,
    subtitle: '   ',
  })
  await Promise.resolve()
  assert.equal(getInspectorCaption('terminal::t1')?.statusDot, undefined)
  assert.equal(getInspectorCaption('terminal::t1')?.subtitle, undefined)
  assert.equal(hits, 3)

  reportInspectorCaption('terminal::t1', null)
  off()
})
