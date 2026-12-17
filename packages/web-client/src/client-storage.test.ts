import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import {
  flushDeferredStorageWrites,
  isStorageAvailable,
  readStorageJson,
  readStorageString,
  removeStorageKey,
  writeStorageJson,
  writeStorageString,
  writeStorageStringDeferred,
} from './client-storage.ts'

test('isStorageAvailable detects local and session storage availability safely', () => {
  assert.equal(isStorageAvailable(), true)
  assert.equal(isStorageAvailable('local'), true)
  assert.equal(isStorageAvailable('session'), true)
})

test('client-storage reads/writes strings and JSON safely across local and session areas', () => {
  removeStorageKey('biu.test.global')
  removeStorageKey('biu.test.scoped')
  removeStorageKey('biu.test.sess', 'session')

  assert.equal(writeStorageString('biu.test.global', 'keep'), true)
  assert.equal(writeStorageJson('biu.test.scoped', { a: 1 }, { scope: 'workspace' }), true)
  assert.equal(writeStorageString('biu.test.sess', 'tmp', { area: 'session', scope: 'workspace' }), true)

  assert.equal(readStorageString('biu.test.global'), 'keep')
  assert.deepEqual(readStorageJson('biu.test.scoped', { a: 0 }), { a: 1 })
  assert.equal(readStorageString('biu.test.sess', 'session'), 'tmp')

  removeStorageKey('biu.test.scoped', { scope: 'workspace' })
  removeStorageKey('biu.test.sess', { area: 'session', scope: 'workspace' })
  assert.equal(readStorageString('biu.test.global'), 'keep')
  assert.equal(readStorageString('biu.test.scoped'), null)
  assert.equal(readStorageString('biu.test.sess', 'session'), null)

  removeStorageKey('biu.test.global')
})

test('client-storage namespaces workspace-scoped keys by active biu.workspaceId', () => {
  localStorage.clear()
  sessionStorage.clear()
  writeStorageString('biu.workspaceId', 'ws_alpha', { area: 'session' })
  assert.equal(writeStorageJson('fsdb.tags', ['a'], { scope: 'workspace' }), true)
  assert.deepEqual(readStorageJson('fsdb.tags', [], { scope: 'workspace' }), ['a'])

  // Switching workspace isolates reads and writes without leaking ws_alpha data
  writeStorageString('biu.workspaceId', 'ws_beta', { area: 'session' })
  assert.deepEqual(readStorageJson('fsdb.tags', [], { scope: 'workspace' }), [])
  assert.equal(writeStorageJson('fsdb.tags', ['b'], { scope: 'workspace' }), true)
  assert.deepEqual(readStorageJson('fsdb.tags', [], { scope: 'workspace' }), ['b'])

  // Switching back preserves ws_alpha's isolated state
  writeStorageString('biu.workspaceId', 'ws_alpha', { area: 'session' })
  assert.deepEqual(readStorageJson('fsdb.tags', [], { scope: 'workspace' }), ['a'])

  localStorage.clear()
  sessionStorage.clear()
})

test('writeStorageStringDeferred isolates local and session entries sharing the same key', () => {
  localStorage.clear()
  sessionStorage.clear()
  vi.useFakeTimers()
  try {
    writeStorageStringDeferred('biu.shared.key', 'local-val', { area: 'local', delayMs: 120 })
    writeStorageStringDeferred('biu.shared.key', 'session-val', { area: 'session', delayMs: 120 })

    assert.equal(readStorageString('biu.shared.key', 'local'), 'local-val')
    assert.equal(readStorageString('biu.shared.key', 'session'), 'session-val')

    flushDeferredStorageWrites()
    assert.equal(localStorage.getItem('biu.shared.key'), 'local-val')
    assert.equal(sessionStorage.getItem('biu.shared.key'), 'session-val')
  } finally {
    flushDeferredStorageWrites()
    vi.useRealTimers()
    localStorage.clear()
    sessionStorage.clear()
  }
})

test('writeStorageString skips redundant identical writes and writeStorageStringDeferred coalesces bursts', () => {
  removeStorageKey('biu.test.noop')
  removeStorageKey('biu.test.drag')
  const setSpy = vi.spyOn(Storage.prototype, 'setItem')
  try {
    assert.equal(writeStorageString('biu.test.noop', 'v1'), true)
    assert.equal(writeStorageString('biu.test.noop', 'v1'), true)
    assert.equal(setSpy.mock.calls.length, 1)
    assert.equal(writeStorageString('biu.test.noop', 'v2'), true)
    assert.equal(setSpy.mock.calls.length, 2)

    vi.useFakeTimers()
    setSpy.mockClear()
    for (let i = 0; i < 20; i += 1) {
      writeStorageStringDeferred('biu.test.drag', String(i), { delayMs: 120 })
    }
    assert.equal(setSpy.mock.calls.length, 0)
    assert.equal(readStorageString('biu.test.drag'), '19')
    vi.advanceTimersByTime(125)
    assert.equal(setSpy.mock.calls.length, 1)
    assert.equal(readStorageString('biu.test.drag'), '19')
  } finally {
    flushDeferredStorageWrites()
    vi.useRealTimers()
    setSpy.mockRestore()
    removeStorageKey('biu.test.noop')
    removeStorageKey('biu.test.drag')
  }
})
