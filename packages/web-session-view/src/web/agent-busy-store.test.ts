import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  getAgentStatus,
  isAgentBusy,
  resetAgentBusyMap,
  resetAgentStatusMap,
  resolveAgentStatus,
  subscribeAgentBusy,
  subscribeAgentStatus,
  syncAgentBusyMap,
  syncAgentStatusMap,
  type AgentRingStatus,
} from './agent-busy-store.ts'
import {
  clearAgentAttentionPatch,
  computeAgentStatusMap,
  isErrorTurnEndReason,
} from './session-state-helpers.ts'

afterEach(() => {
  resetAgentBusyMap()
  resetAgentStatusMap()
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

test('resolveAgentStatus prioritizes waiting > error > working > unread > idle', () => {
  assert.equal(resolveAgentStatus({}), 'idle')
  assert.equal(resolveAgentStatus({ unread: true }), 'unread')
  assert.equal(resolveAgentStatus({ unread: true, working: true }), 'working')
  assert.equal(resolveAgentStatus({ unread: true, working: true, error: true }), 'error')
  assert.equal(resolveAgentStatus({ unread: true, working: true, error: true, waiting: true }), 'waiting')
})

test('computeAgentStatusMap merges approvals, errorAgents, busyAgents, and unreadAgents', () => {
  const map = computeAgentStatusMap({
    busyAgents: { a: true, b: true },
    approvals: [{ id: 'p1', name: 'bash', args: {}, agentId: 'b' }],
    unreadAgents: { a: true, c: true },
    errorAgents: { d: true, a: true },
  })
  assert.deepEqual(map, {
    a: 'error',
    b: 'waiting',
    c: 'unread',
    d: 'error',
  })
})

test('syncAgentStatusMap notifies only agents whose status actually changed', () => {
  let aCalls = 0
  let bCalls = 0
  const unsubA = subscribeAgentStatus('agent-a', () => {
    aCalls += 1
  })
  const unsubB = subscribeAgentStatus('agent-b', () => {
    bCalls += 1
  })

  try {
    const first: Record<string, AgentRingStatus> = { 'agent-a': 'working' }
    syncAgentStatusMap(first)
    assert.equal(getAgentStatus('agent-a'), 'working')
    assert.equal(getAgentStatus('agent-b'), 'idle')
    assert.equal(aCalls, 1)
    assert.equal(bCalls, 0)

    syncAgentStatusMap(first)
    assert.equal(aCalls, 1)
    assert.equal(bCalls, 0)

    syncAgentStatusMap({ 'agent-a': 'waiting', 'agent-b': 'unread' })
    assert.equal(getAgentStatus('agent-a'), 'waiting')
    assert.equal(getAgentStatus('agent-b'), 'unread')
    assert.equal(aCalls, 2)
    assert.equal(bCalls, 1)

    syncAgentStatusMap({ 'agent-a': 'waiting' })
    assert.equal(getAgentStatus('agent-a'), 'waiting')
    assert.equal(getAgentStatus('agent-b'), 'idle')
    assert.equal(aCalls, 2)
    assert.equal(bCalls, 2)
  } finally {
    unsubA()
    unsubB()
  }
})

test('isErrorTurnEndReason and clearAgentAttentionPatch classify and clear attention state', () => {
  assert.equal(isErrorTurnEndReason('error'), true)
  assert.equal(isErrorTurnEndReason('llm-error'), true)
  assert.equal(isErrorTurnEndReason('tool-loop-detected'), true)
  assert.equal(isErrorTurnEndReason('failed'), true)
  assert.equal(isErrorTurnEndReason('complete'), false)
  assert.equal(isErrorTurnEndReason('cancelled'), false)
  assert.equal(isErrorTurnEndReason(undefined), false)

  const patch = clearAgentAttentionPatch(
    { unreadAgents: { a: true, b: true }, errorAgents: { a: true } },
    'a',
  )
  assert.deepEqual(patch, { unreadAgents: { b: true }, errorAgents: {} })
})
