import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  clearAgentStatusesForTests,
  getAgentStatus,
  getAgentStatusesSnapshot,
  resetAgentStatuses,
  setAgentStatuses,
  subscribeAgentStatuses,
  type AgentStatusSnapshot,
} from './agent-status.ts'

afterEach(() => {
  clearAgentStatusesForTests()
})

test('setAgentStatuses publishes snapshots, deduplicates identical updates, and notifies subscribers', () => {
  let calls = 0
  const unsub = subscribeAgentStatuses(() => {
    calls += 1
  })
  try {
    assert.equal(getAgentStatusesSnapshot().size, 0)
    assert.equal(getAgentStatus('a1'), null)
    assert.equal(getAgentStatus(''), null)
    assert.equal(getAgentStatus(null), null)

    const map1 = new Map<string, AgentStatusSnapshot>([
      ['a1', { state: 'working', summary: 'Working', updatedAt: 100 }],
      ['a2', { state: 'waiting', waitingCount: 2, summary: 'Waiting for 2 approvals', updatedAt: 100 }],
    ])
    setAgentStatuses(map1)
    assert.equal(calls, 1)
    assert.deepEqual(getAgentStatus('a1'), { state: 'working', summary: 'Working', updatedAt: 100 })
    assert.deepEqual(getAgentStatus('a2'), {
      state: 'waiting',
      waitingCount: 2,
      summary: 'Waiting for 2 approvals',
      updatedAt: 100,
    })

    // Semantically identical map (even with fresh Map instance and different updatedAt) does not trigger re-render
    setAgentStatuses(
      new Map<string, AgentStatusSnapshot>([
        ['a1', { state: 'working', summary: 'Working', updatedAt: 999 }],
        ['a2', { state: 'waiting', waitingCount: 2, summary: 'Waiting for 2 approvals', updatedAt: 999 }],
      ]),
    )
    assert.equal(calls, 1)

    // State transition triggers notification
    setAgentStatuses({
      a1: { state: 'review', summary: 'Ready for review', updatedAt: 200 },
    })
    assert.equal(calls, 2)
    assert.equal(getAgentStatus('a1')?.state, 'review')
    assert.equal(getAgentStatus('a2'), null)
  } finally {
    unsub()
  }
})

test('resetAgentStatuses respects owner guard and clearAgentStatusesForTests resets unconditionally', () => {
  const owner1 = {}
  const owner2 = {}
  setAgentStatuses({ a1: { state: 'working' } }, owner1)
  setAgentStatuses({ a2: { state: 'error', summary: 'Stopped (error)' } }, owner2)

  // Stale owner1 disposing does not clear owner2's state
  resetAgentStatuses(owner1)
  assert.equal(getAgentStatus('a2')?.state, 'error')

  // Active owner2 disposing clears state
  resetAgentStatuses(owner2)
  assert.equal(getAgentStatusesSnapshot().size, 0)

  setAgentStatuses({ a3: { state: 'waiting', waitingCount: 1 } }, owner2)
  clearAgentStatusesForTests()
  assert.equal(getAgentStatusesSnapshot().size, 0)
  assert.equal(getAgentStatus('a3'), null)
})

test('title and mascot metadata are preserved and notify subscribers when changed', () => {
  let calls = 0
  const unsub = subscribeAgentStatuses(() => {
    calls += 1
  })
  try {
    setAgentStatuses({
      a1: {
        state: 'idle',
        title: 'Research Bot',
        mascot: { shape: 'circle', color: '#38bdf8', eye: 2 },
      },
    })
    assert.equal(calls, 1)
    assert.deepEqual(getAgentStatus('a1'), {
      state: 'idle',
      title: 'Research Bot',
      mascot: { shape: 'circle', color: '#38bdf8', eye: 2 },
    })

    // Identical title + mascot does not re-notify
    setAgentStatuses({
      a1: {
        state: 'idle',
        title: 'Research Bot',
        mascot: { shape: 'circle', color: '#38bdf8', eye: 2 },
      },
    })
    assert.equal(calls, 1)

    // Renaming agent notifies subscribers
    setAgentStatuses({
      a1: {
        state: 'idle',
        title: 'Renamed Bot',
        mascot: { shape: 'circle', color: '#38bdf8', eye: 2 },
      },
    })
    assert.equal(calls, 2)
    assert.equal(getAgentStatus('a1')?.title, 'Renamed Bot')
  } finally {
    unsub()
  }
})
