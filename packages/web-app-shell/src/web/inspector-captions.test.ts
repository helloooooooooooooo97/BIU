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

test('inspector captions parse and validate agentId, agentStatus, agentMascot, and statusSummary', async () => {
  let hits = 0
  const off = subscribeInspectorCaptions(() => {
    hits += 1
  })

  emitAppEvent('biu:inspector-caption', {
    id: 'terminal::bound',
    label: '研发助手',
    agentId: '  agent-42  ',
    agentStatus: 'waiting',
    agentMascot: { shape: 'gem', color: 'mint', eye: 2 },
    statusSummary: '  等待审批  ',
  })
  await Promise.resolve()
  const cap = getInspectorCaption('terminal::bound')
  assert.equal(cap?.agentId, 'agent-42')
  assert.equal(cap?.agentStatus, 'waiting')
  assert.deepEqual(cap?.agentMascot, { shape: 'gem', color: 'mint', eye: 2 })
  assert.equal(cap?.statusSummary, '等待审批')
  assert.equal(hits, 1)

  // Identical payload does not re-notify
  emitAppEvent('biu:inspector-caption', {
    id: 'terminal::bound',
    label: '研发助手',
    agentId: 'agent-42',
    agentStatus: 'waiting',
    agentMascot: { shape: 'gem', color: 'mint', eye: 2 },
    statusSummary: '等待审批',
  })
  await Promise.resolve()
  assert.equal(hits, 1)

  // Updating agentStatus notifies subscribers
  for (const nextStatus of ['working', 'review', 'error', 'idle'] as const) {
    emitAppEvent('biu:inspector-caption', {
      id: 'terminal::bound',
      label: '研发助手',
      agentId: 'agent-42',
      agentStatus: nextStatus,
      agentMascot: { shape: 'gem', color: 'mint', eye: 2 },
      statusSummary: '等待审批',
    })
    await Promise.resolve()
    assert.equal(getInspectorCaption('terminal::bound')?.agentStatus, nextStatus)
  }
  assert.equal(hits, 5)

  // Invalid agentStatus / partial agentMascot / whitespace statusSummary normalize to undefined
  emitAppEvent('biu:inspector-caption', {
    id: 'terminal::bound',
    label: '研发助手',
    agentId: '   ',
    agentStatus: 'bogus' as never,
    agentMascot: { shape: 'gem', color: '' },
    statusSummary: '   ',
  })
  await Promise.resolve()
  const normalized = getInspectorCaption('terminal::bound')
  assert.equal(normalized?.agentId, undefined)
  assert.equal(normalized?.agentStatus, undefined)
  assert.equal(normalized?.agentMascot, undefined)
  assert.equal(normalized?.statusSummary, undefined)
  assert.equal(hits, 6)

  reportInspectorCaption('terminal::bound', null)
  off()
})
