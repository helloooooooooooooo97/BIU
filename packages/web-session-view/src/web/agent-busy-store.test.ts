import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  isAgentBusy,
  resetAgentBusyMap,
  subscribeAgentBusy,
  syncAgentBusyMap,
} from './agent-busy-store.ts'

afterEach(() => {
  resetAgentBusyMap()
})

test('syncAgentBusyMap notifies only agents whose busy state flipped', () => {
  let aCalls = 0
  let bCalls = 0
  const unsubA = subscribeAgentBusy('agent-a', () => {
    aCalls += 1
  })
  const unsubB = subscribeAgentBusy('agent-b', () => {
    bCalls += 1
  })

  try {
    const busyA: Record<string, true> = { 'agent-a': true }
    syncAgentBusyMap(busyA)
    assert.equal(isAgentBusy('agent-a'), true)
    assert.equal(isAgentBusy('agent-b'), false)
    assert.equal(aCalls, 1)
    assert.equal(bCalls, 0)

    // Pointer-identical map: zero notifications
    syncAgentBusyMap(busyA)
    assert.equal(aCalls, 1)
    assert.equal(bCalls, 0)

    // Adding agent-b only notifies agent-b, not agent-a
    syncAgentBusyMap({ 'agent-a': true, 'agent-b': true })
    assert.equal(isAgentBusy('agent-a'), true)
    assert.equal(isAgentBusy('agent-b'), true)
    assert.equal(aCalls, 1)
    assert.equal(bCalls, 1)

    // Clearing agent-a only notifies agent-a, not agent-b
    syncAgentBusyMap({ 'agent-b': true })
    assert.equal(isAgentBusy('agent-a'), false)
    assert.equal(isAgentBusy('agent-b'), true)
    assert.equal(aCalls, 2)
    assert.equal(bCalls, 1)
  } finally {
    unsubA()
    unsubB()
  }
})

test('resetAgentBusyMap respects owner guard so stale service dispose does not wipe active owner', () => {
  const owner1 = {}
  const owner2 = {}
  syncAgentBusyMap({ 'agent-1': true }, owner1)
  assert.equal(isAgentBusy('agent-1'), true)

  syncAgentBusyMap({ 'agent-2': true }, owner2)
  assert.equal(isAgentBusy('agent-1'), false)
  assert.equal(isAgentBusy('agent-2'), true)

  // Stale owner1 disposing must not clear owner2's state
  resetAgentBusyMap(owner1)
  assert.equal(isAgentBusy('agent-2'), true)

  // Active owner2 disposing clears state
  resetAgentBusyMap(owner2)
  assert.equal(isAgentBusy('agent-2'), false)
})
