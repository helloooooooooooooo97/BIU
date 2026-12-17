import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  isSessionBusy,
  resetSessionBusyMap,
  subscribeSessionBusy,
  syncSessionBusyMap,
} from './session-busy-store.ts'

afterEach(() => {
  resetSessionBusyMap()
})

test('syncSessionBusyMap notifies only sessions whose busy state flipped', () => {
  let aCalls = 0
  let bCalls = 0
  const unsubA = subscribeSessionBusy('agent-a', () => {
    aCalls += 1
  })
  const unsubB = subscribeSessionBusy('agent-b', () => {
    bCalls += 1
  })

  try {
    const busyA: Record<string, true> = { 'agent-a': true }
    syncSessionBusyMap(busyA)
    assert.equal(isSessionBusy('agent-a'), true)
    assert.equal(isSessionBusy('agent-b'), false)
    assert.equal(aCalls, 1)
    assert.equal(bCalls, 0)

    // Pointer-identical map: zero notifications
    syncSessionBusyMap(busyA)
    assert.equal(aCalls, 1)
    assert.equal(bCalls, 0)

    // Adding agent-b only notifies agent-b, not agent-a
    syncSessionBusyMap({ 'agent-a': true, 'agent-b': true })
    assert.equal(isSessionBusy('agent-a'), true)
    assert.equal(isSessionBusy('agent-b'), true)
    assert.equal(aCalls, 1)
    assert.equal(bCalls, 1)

    // Clearing agent-a only notifies agent-a, not agent-b
    syncSessionBusyMap({ 'agent-b': true })
    assert.equal(isSessionBusy('agent-a'), false)
    assert.equal(isSessionBusy('agent-b'), true)
    assert.equal(aCalls, 2)
    assert.equal(bCalls, 1)
  } finally {
    unsubA()
    unsubB()
  }
})

test('resetSessionBusyMap respects owner guard so stale service dispose does not wipe active owner', () => {
  const owner1 = {}
  const owner2 = {}
  syncSessionBusyMap({ 'agent-1': true }, owner1)
  assert.equal(isSessionBusy('agent-1'), true)

  syncSessionBusyMap({ 'agent-2': true }, owner2)
  assert.equal(isSessionBusy('agent-1'), false)
  assert.equal(isSessionBusy('agent-2'), true)

  // Stale owner1 disposing must not clear owner2's state
  resetSessionBusyMap(owner1)
  assert.equal(isSessionBusy('agent-2'), true)

  // Active owner2 disposing clears state
  resetSessionBusyMap(owner2)
  assert.equal(isSessionBusy('agent-2'), false)
})
