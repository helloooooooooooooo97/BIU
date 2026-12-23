import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { SESSION_CONTRACTS } from '@biu/types/api-contracts'
import {
  REVIEW_SYNC_DEBOUNCE_MS,
  applyHostAgentState,
  applyHostAgentStateBatch,
  clearAgentStatusesForTests,
  deriveAgentActivityState,
  deriveAgentStatesRecord,
  flushAgentReviewedSync,
  formatAgentActivitySummary,
  getAgentCoarseState,
  getAgentEngine,
  getAgentStatus,
  getAgentStatusesSnapshot,
  getAgentTerminalBinding,
  getWaitingAgentCount,
  hydrateHostAgentStates,
  isAgentBusy,
  markAgentReviewed,
  mergeAgentReviewedFromServer,
  readAgentReviewedAt,
  resetAgentStateRevisions,
  resetAgentStatuses,
  subscribeAgentCoarseState,
  subscribeAgentStatus,
  subscribeAgentStatuses,
  subscribeWaitingAgentCount,
  switchAgentEngine,
  type HostAgentStateSnapshot,
} from './agent-status.ts'

const { callApiResultMock } = vi.hoisted(() => ({
  callApiResultMock: vi.fn(),
}))

vi.mock('./typed-api.ts', () => ({
  callApiResult: callApiResultMock,
}))

afterEach(() => {
  clearAgentStatusesForTests()
  callApiResultMock.mockReset()
})

function makeHostState(
  agentId: string,
  overrides: Partial<HostAgentStateSnapshot> = {},
): HostAgentStateSnapshot {
  return {
    agentId,
    revision: 1,
    state: 'idle',
    engine: { kind: 'native' },
    updatedAt: 1000,
    ...overrides,
  }
}

test('deriveAgentActivityState enforces strict priority: waiting > working > error > review > idle', () => {
  assert.equal(deriveAgentActivityState({ hostState: 'waiting', hasUnreadReview: true }), 'waiting')
  assert.equal(deriveAgentActivityState({ hostState: 'working', hasUnreadReview: true }), 'working')
  assert.equal(deriveAgentActivityState({ hostState: 'error', hasUnreadReview: true }), 'error')
  assert.equal(deriveAgentActivityState({ hostState: 'error', errorReviewed: true, hasUnreadReview: true }), 'idle')
  assert.equal(deriveAgentActivityState({ hostState: 'idle', hasUnreadReview: true }), 'review')
  assert.equal(deriveAgentActivityState({ hostState: 'idle', hasUnreadReview: false }), 'idle')
})

test('applyHostAgentState enforces monotonic revision gating and notifies subscribers only on changes', () => {
  let calls = 0
  const unsub = subscribeAgentStatuses(() => {
    calls += 1
  })
  try {
    assert.equal(getAgentStatusesSnapshot().size, 0)
    assert.equal(getAgentStatus('a1'), null)

    assert.equal(
      applyHostAgentState(makeHostState('a1', { revision: 2, state: 'working', step: 1 }), {
        title: 'Research Bot',
        mascot: { shape: 'circle', color: '#38bdf8', eye: 2 },
      }),
      true,
    )
    assert.equal(calls, 1)
    assert.equal(getAgentStatus('a1')?.state, 'working')
    assert.equal(isAgentBusy('a1'), true)
    assert.equal(getAgentStatus('a1')?.title, 'Research Bot')

    // Stale revision (< 2) is dropped completely
    assert.equal(applyHostAgentState(makeHostState('a1', { revision: 1, state: 'idle' })), false)
    assert.equal(getAgentStatus('a1')?.state, 'working')
    assert.equal(calls, 1)

    // Equal revision (= 2) does NOT overwrite state/engine
    assert.equal(applyHostAgentState(makeHostState('a1', { revision: 2, state: 'idle' })), false)
    assert.equal(getAgentStatus('a1')?.state, 'working')
    assert.equal(calls, 1)

    // Equal revision with updated metadata refreshes title without overwriting state
    assert.equal(
      applyHostAgentState(makeHostState('a1', { revision: 2, state: 'idle' }), { title: 'Renamed Bot' }),
      true,
    )
    assert.equal(getAgentStatus('a1')?.state, 'working')
    assert.equal(getAgentStatus('a1')?.title, 'Renamed Bot')
    assert.equal(calls, 2)

    // Higher revision transitions to waiting (PTY terminal-prompt)
    assert.equal(
      applyHostAgentState(
        makeHostState('a1', {
          revision: 3,
          state: 'waiting',
          waitingCount: 1,
          waitingSource: 'terminal-prompt',
        }),
      ),
      true,
    )
    assert.equal(getAgentStatus('a1')?.state, 'waiting')
    assert.equal(getAgentStatus('a1')?.summary, 'Waiting for terminal input')
    assert.equal(isAgentBusy('a1'), true)
    assert.equal(calls, 3)

    // After WS reconnect, resetAgentStateRevisions allows restarted Host revision 1
    resetAgentStateRevisions()
    assert.equal(applyHostAgentState(makeHostState('a1', { revision: 1, state: 'idle' })), true)
    assert.equal(getAgentStatus('a1')?.state, 'idle')
    assert.equal(isAgentBusy('a1'), false)
  } finally {
    unsub()
  }
})

test('orthogonal local review derives from lastCompletedRevision and respects markAgentReviewed', () => {
  // Background agent finishes a turn -> idle + lastCompletedRevision => review
  applyHostAgentState(
    makeHostState('bg', {
      revision: 4,
      state: 'idle',
      lastCompletedRevision: 4,
      lastTurnEndedAt: 5000,
      lastTurnEndReason: 'complete',
    }),
  )
  assert.equal(getAgentStatus('bg')?.state, 'review')
  assert.equal(getAgentStatus('bg')?.summary, 'Ready for review')
  assert.deepEqual(deriveAgentStatesRecord(), { bg: 'review' })

  // Dwell review clears review
  markAgentReviewed('bg', { includeError: false })
  assert.equal(getAgentStatus('bg')?.state, 'idle')
  assert.deepEqual(deriveAgentStatesRecord(), {})

  // Error at revision 5 -> error; dwell (includeError: false) does NOT clear error
  applyHostAgentState(
    makeHostState('bg', {
      revision: 5,
      state: 'error',
      errorReason: 'rate_limit',
      lastCompletedRevision: 5,
      lastTurnEndedAt: 6000,
      lastTurnEndReason: 'rate_limit',
    }),
  )
  assert.equal(getAgentStatus('bg')?.state, 'error')
  assert.equal(formatAgentActivitySummary({ state: 'error', errorReason: 'rate_limit' }), 'Stopped (rate_limit)')
  markAgentReviewed('bg', { includeError: false })
  assert.equal(getAgentStatus('bg')?.state, 'error')

  // Explicit review clears error
  markAgentReviewed('bg', { includeError: true })
  assert.equal(getAgentStatus('bg')?.state, 'idle')

  // New working turn at revision 6 immediately shows working
  applyHostAgentState(makeHostState('bg', { revision: 6, state: 'working' }))
  assert.equal(getAgentStatus('bg')?.state, 'working')
})

test('hydrateHostAgentStates batches updates, prunes missing, and exposes engine/terminal binding', () => {
  const owner1 = {}
  const owner2 = {}
  let notifications = 0
  const unsub = subscribeAgentStatuses(() => {
    notifications += 1
  })
  try {
    hydrateHostAgentStates(
      [
        {
          id: 'a1',
          title: 'One',
          agentState: makeHostState('a1', {
            revision: 3,
            state: 'working',
            engine: {
              kind: 'terminal-cli',
              terminal: { cliId: 'agy', terminalSessionId: 'agent-a1', fallbackKind: 'native' },
            },
          }),
        },
        {
          id: 'a2',
          title: 'Two',
          agentState: makeHostState('a2', { revision: 1, state: 'idle' }),
        },
      ],
      { owner: owner1 },
    )
    assert.equal(notifications, 1)
    assert.equal(getAgentEngine('a1')?.kind, 'terminal-cli')
    assert.deepEqual(getAgentTerminalBinding('a1'), {
      cliId: 'agy',
      terminalSessionId: 'agent-a1',
      fallbackKind: 'native',
    })
    assert.equal(getAgentTerminalBinding('a2'), null)

    // Prune a2 in single batch
    hydrateHostAgentStates([{ id: 'a1', title: 'One' }], { pruneMissing: true, owner: owner2 })
    assert.equal(getAgentStatus('a2'), null)
    assert.equal(getAgentStatus('a1')?.state, 'working')

    // Stale owner1 dispose does not wipe owner2
    resetAgentStatuses(owner1)
    assert.equal(getAgentStatus('a1')?.state, 'working')
    resetAgentStatuses(owner2)
    assert.equal(getAgentStatusesSnapshot().size, 0)
  } finally {
    unsub()
  }
})

test('switchAgentEngine calls POST /api/agents/:id/engine and applies returned agentState immediately', async () => {
  const nextState = makeHostState('a1', {
    revision: 7,
    state: 'idle',
    engine: {
      kind: 'terminal-cli',
      terminal: { cliId: 'claude-code', terminalSessionId: 'agent-a1', fallbackKind: 'native' },
    },
  })
  callApiResultMock.mockResolvedValue({
    ok: true,
    status: 200,
    data: {
      ok: true,
      agentId: 'a1',
      agentState: nextState,
      config: null,
      terminalSessionId: 'agent-a1',
    },
  })

  const res = await switchAgentEngine('a1', { kind: 'terminal-cli', cliId: 'claude-code' })
  assert.equal(callApiResultMock.mock.calls[0]?.[0], SESSION_CONTRACTS.switchEngine)
  assert.equal(res.terminalSessionId, 'agent-a1')
  assert.equal(getAgentEngine('a1')?.kind, 'terminal-cli')
  assert.equal(getAgentTerminalBinding('a1')?.cliId, 'claude-code')
})

test('Host restart (revision dropping 50 -> 3) still surfaces brand-new review and error turns when lastTurnEndedAt advances', () => {
  // Agent reviewed at high revision (50) and timestamp T1=10_000 before Host restart
  applyHostAgentState(
    makeHostState('restart-review', {
      revision: 50,
      state: 'idle',
      lastCompletedRevision: 50,
      lastTurnEndedAt: 10_000,
      lastTurnEndReason: 'complete',
      updatedAt: 10_000,
    }),
  )
  assert.equal(getAgentStatus('restart-review')?.state, 'review')
  markAgentReviewed('restart-review', { includeError: true })
  assert.equal(getAgentStatus('restart-review')?.state, 'idle')

  applyHostAgentState(
    makeHostState('restart-err', {
      revision: 50,
      state: 'error',
      errorReason: 'old_err',
      lastCompletedRevision: 50,
      lastTurnEndedAt: 10_000,
      lastTurnEndReason: 'old_err',
      updatedAt: 10_000,
    }),
  )
  assert.equal(getAgentStatus('restart-err')?.state, 'error')
  markAgentReviewed('restart-err', { includeError: true })
  assert.equal(getAgentStatus('restart-err')?.state, 'idle')

  // Simulate full browser reload / Host restart without clearing localStorage reviewed watermarks:
  // Host revisions restart at 1, and new turns finish at rev=3 with T2=20_000 > T1=10_000.
  resetAgentStatuses()
  applyHostAgentState(
    makeHostState('restart-review', {
      revision: 3,
      state: 'idle',
      lastCompletedRevision: 3,
      lastTurnEndedAt: 20_000,
      lastTurnEndReason: 'complete',
      updatedAt: 20_000,
    }),
  )
  assert.equal(getAgentStatus('restart-review')?.state, 'review')

  applyHostAgentState(
    makeHostState('restart-err', {
      revision: 3,
      state: 'error',
      errorReason: 'new_err',
      lastCompletedRevision: 3,
      lastTurnEndedAt: 20_000,
      lastTurnEndReason: 'new_err',
      updatedAt: 20_000,
    }),
  )
  assert.equal(getAgentStatus('restart-err')?.state, 'error')

  // Live WS reconnect path: resetAgentStateRevisions strips rev/errorRev so
  // even an error without lastTurnEndedAt (e.g., PTY exit) at rev=2 surfaces cleanly.
  markAgentReviewed('restart-err', { includeError: true })
  assert.equal(getAgentStatus('restart-err')?.state, 'idle')
  resetAgentStateRevisions()
  applyHostAgentState(
    makeHostState('restart-err', {
      revision: 2,
      state: 'error',
      errorReason: 'pty_exit_1',
      updatedAt: 30_000,
    }),
  )
  assert.equal(getAgentStatus('restart-err')?.state, 'error')

  // Replaying an ALREADY-reviewed completion (same T1=10_000) after reset stays idle
  applyHostAgentState(
    makeHostState('restart-review', {
      revision: 1,
      state: 'idle',
      lastCompletedRevision: 1,
      lastTurnEndedAt: 10_000,
      lastTurnEndReason: 'complete',
      updatedAt: 10_000,
    }),
  )
  assert.equal(getAgentStatus('restart-review')?.state, 'idle')
})

test('server reviewedAt merges monotonically with localStorage and syncs debounced writes without clearing unreviewed errors on dwell', async () => {
  vi.useFakeTimers()
  try {
    callApiResultMock.mockResolvedValue({ ok: true, status: 200, data: { ok: true, agentId: 'sync-1', reviewedAt: 5000 } })

    // 1. Hydrating with server reviewedAt >= lastTurnEndedAt clears review immediately
    hydrateHostAgentStates([
      {
        id: 'sync-1',
        reviewedAt: 5000,
        agentState: makeHostState('sync-1', {
          revision: 2,
          state: 'idle',
          lastCompletedRevision: 2,
          lastTurnEndedAt: 4000,
          lastTurnEndReason: 'complete',
          updatedAt: 4000,
        }),
      },
    ])
    assert.equal(getAgentStatus('sync-1')?.state, 'idle')
    assert.equal(readAgentReviewedAt('sync-1'), 5000)
    // Server already had 5000; no redundant POST
    await vi.advanceTimersByTimeAsync(REVIEW_SYNC_DEBOUNCE_MS + 50)
    assert.equal(callApiResultMock.mock.calls.length, 0)

    // 2. Older server reviewedAt never regresses a newer local cursor
    assert.equal(mergeAgentReviewedFromServer('sync-1', 2000), false)
    assert.equal(readAgentReviewedAt('sync-1'), 5000)

    // 3. New turn completes -> review; markAgentReviewed updates optimistically and coalesces POST
    applyHostAgentState(
      makeHostState('sync-1', {
        revision: 3,
        state: 'idle',
        lastCompletedRevision: 3,
        lastTurnEndedAt: 8000,
        lastTurnEndReason: 'complete',
        updatedAt: 8000,
      }),
    )
    assert.equal(getAgentStatus('sync-1')?.state, 'review')
    markAgentReviewed('sync-1')
    markAgentReviewed('sync-1')
    assert.equal(getAgentStatus('sync-1')?.state, 'idle')
    assert.equal(callApiResultMock.mock.calls.length, 0)
    await vi.advanceTimersByTimeAsync(REVIEW_SYNC_DEBOUNCE_MS + 50)
    assert.equal(callApiResultMock.mock.calls.length, 1)
    assert.equal(callApiResultMock.mock.calls[0]?.[0], SESSION_CONTRACTS.markReviewed)
    assert.deepEqual(callApiResultMock.mock.calls[0]?.[1], {
      params: { id: 'sync-1' },
      body: { reviewedAt: 8000 },
    })

    // 4. Same-revision hydrate with higher server reviewedAt clears review from another device
    applyHostAgentState(
      makeHostState('sync-2', {
        revision: 1,
        state: 'idle',
        lastCompletedRevision: 1,
        lastTurnEndedAt: 9000,
        lastTurnEndReason: 'complete',
        updatedAt: 9000,
      }),
    )
    assert.equal(getAgentStatus('sync-2')?.state, 'review')
    hydrateHostAgentStates([
      {
        id: 'sync-2',
        reviewedAt: 9500,
        agentState: makeHostState('sync-2', {
          revision: 1,
          state: 'idle',
          lastCompletedRevision: 1,
          lastTurnEndedAt: 9000,
          lastTurnEndReason: 'complete',
          updatedAt: 9000,
        }),
      },
    ])
    assert.equal(getAgentStatus('sync-2')?.state, 'idle')

    // 5. Local cursor ahead of server on hydrate gets pushed back up
    callApiResultMock.mockClear()
    markAgentReviewed('sync-3', { includeError: true })
    flushAgentReviewedSync('sync-3')
    callApiResultMock.mockClear()
    applyHostAgentState(
      makeHostState('sync-4', {
        revision: 2,
        state: 'error',
        errorReason: 'rate_limit',
        lastTurnEndedAt: 10000,
        lastTurnEndReason: 'rate_limit',
        updatedAt: 10000,
      }),
    )
    // Dwell call with includeError: false must NOT push server cursor that would clear unreviewed error
    markAgentReviewed('sync-4', { includeError: false })
    await vi.advanceTimersByTimeAsync(REVIEW_SYNC_DEBOUNCE_MS + 50)
    assert.equal(callApiResultMock.mock.calls.length, 0)
  } finally {
    vi.useRealTimers()
  }
})

test('same-revision applyHostAgentState and hydrateHostAgentStates backfill missing lastTurnEndReason/lastTurnEndedAt without overwriting state', () => {
  // 1. applyHostAgentState path: rev=1 idle arrives without lastTurnEndReason (e.g., right after Host restart)
  applyHostAgentState(
    makeHostState('rev1-apply', {
      revision: 1,
      state: 'idle',
      updatedAt: 1000,
    }),
  )
  assert.equal(getAgentStatus('rev1-apply')?.lastTurnEndReason, undefined)

  // Later rev=1 idle arrives WITH lastTurnEndReason="complete" + lastTurnEndedAt -> must backfill!
  const changed = applyHostAgentState(
    makeHostState('rev1-apply', {
      revision: 1,
      state: 'idle',
      lastTurnEndReason: 'complete',
      lastTurnEndedAt: 2000,
      lastCompletedRevision: 1,
      updatedAt: 2000,
    }),
  )
  assert.equal(changed, true)
  assert.equal(getAgentStatus('rev1-apply')?.lastTurnEndReason, 'complete')
  assert.equal(getAgentStatus('rev1-apply')?.lastTurnEndedAt, 2000)

  // A subsequent rev=1 idle WITHOUT lastTurnEndReason must NOT wipe the backfilled metadata
  const regress = applyHostAgentState(
    makeHostState('rev1-apply', {
      revision: 1,
      state: 'idle',
      updatedAt: 2100,
    }),
  )
  assert.equal(regress, false)
  assert.equal(getAgentStatus('rev1-apply')?.lastTurnEndReason, 'complete')
  assert.equal(getAgentStatus('rev1-apply')?.lastTurnEndedAt, 2000)

  // A same-revision snapshot with a DIFFERENT host state (working) must NOT overwrite state
  const crossState = applyHostAgentState(
    makeHostState('rev1-apply', {
      revision: 1,
      state: 'working',
      lastTurnEndReason: 'error',
      lastTurnEndedAt: 3000,
      updatedAt: 3000,
    }),
  )
  assert.equal(crossState, false)
  assert.equal(getAgentStatus('rev1-apply')?.hostState, 'idle')
  assert.equal(getAgentStatus('rev1-apply')?.lastTurnEndReason, 'complete')

  // 2. hydrateHostAgentStates path: rev=1 idle stub followed by rev=1 hydrate carrying lastTurnEndReason="complete"
  hydrateHostAgentStates([
    {
      id: 'rev1-hydrate',
      agentState: makeHostState('rev1-hydrate', {
        revision: 1,
        state: 'idle',
        updatedAt: 1000,
      }),
    },
  ])
  assert.equal(getAgentStatus('rev1-hydrate')?.lastTurnEndReason, undefined)

  hydrateHostAgentStates([
    {
      id: 'rev1-hydrate',
      reviewedAt: 5000,
      agentState: makeHostState('rev1-hydrate', {
        revision: 1,
        state: 'idle',
        lastTurnEndReason: 'complete',
        lastTurnEndedAt: 4000,
        lastCompletedRevision: 1,
        updatedAt: 4000,
      }),
    },
  ])
  assert.equal(getAgentStatus('rev1-hydrate')?.lastTurnEndReason, 'complete')
  assert.equal(getAgentStatus('rev1-hydrate')?.lastTurnEndedAt, 4000)
  // Server reviewedAt (5000) >= lastTurnEndedAt (4000) keeps state idle while preserving completion metadata
  assert.equal(getAgentStatus('rev1-hydrate')?.state, 'idle')
})

test('PERF-11: per-agent atomic buckets, coarse subscriptions, waiting count, and batched state-batch ingestion', () => {
  let aFull = 0
  let bFull = 0
  let aCoarse = 0
  let bCoarse = 0
  let waitingCalls = 0
  let globalCalls = 0

  const offAFull = subscribeAgentStatus('a', () => {
    aFull += 1
  })
  const offBFull = subscribeAgentStatus('b', () => {
    bFull += 1
  })
  const offACoarse = subscribeAgentCoarseState('a', () => {
    aCoarse += 1
  })
  const offBCoarse = subscribeAgentCoarseState('b', () => {
    bCoarse += 1
  })
  const offWaiting = subscribeWaitingAgentCount(() => {
    waitingCalls += 1
  })
  const offGlobal = subscribeAgentStatuses(() => {
    globalCalls += 1
  })

  try {
    // Updating agent A must NOT notify agent B's buckets
    applyHostAgentState(makeHostState('a', { revision: 1, state: 'working', step: 1 }))
    assert.equal(aFull, 1)
    assert.equal(aCoarse, 1)
    assert.equal(bFull, 0)
    assert.equal(bCoarse, 0)
    assert.equal(waitingCalls, 0)
    assert.equal(getWaitingAgentCount(), 0)
    assert.equal(globalCalls, 1)

    // Step-only tick on agent A notifies full bucket, but NOT coarse bucket or waiting count
    const coarseBeforeStep = getAgentCoarseState('a')
    applyHostAgentState(makeHostState('a', { revision: 2, state: 'working', step: 2 }))
    assert.equal(aFull, 2)
    assert.equal(aCoarse, 1)
    assert.equal(getAgentCoarseState('a'), coarseBeforeStep, 'coarse snapshot must stay referentially stable on step tick')
    assert.equal(bFull, 0)
    assert.equal(bCoarse, 0)
    assert.equal(waitingCalls, 0)

    // Batch update of A (waiting) and B (waiting) emits ONE global & ONE waiting-count notification
    const changed = applyHostAgentStateBatch([
      { agentId: 'a', revision: 3, state: 'waiting', waitingCount: 2 },
      { agentId: 'b', revision: 1, state: 'waiting', waitingCount: 1 },
      { agentId: 'b', revision: 0, state: 'idle' }, // stale -> dropped
    ])
    assert.deepEqual(changed.sort(), ['a', 'b'])
    assert.equal(aFull, 3)
    assert.equal(aCoarse, 2)
    assert.equal(bFull, 1)
    assert.equal(bCoarse, 1)
    assert.equal(getWaitingAgentCount(), 2)
    assert.equal(waitingCalls, 1)
    assert.equal(globalCalls, 3)
    assert.equal(getAgentCoarseState('a')?.summary, 'Waiting for 2 approvals')
    assert.equal(getAgentStatus('a')?.engine.kind, 'native', 'batch item without engine preserves existing engine')

    // Transition B to error reduces waiting count to 1 and leaves A buckets untouched
    applyHostAgentStateBatch([{ agentId: 'b', revision: 2, state: 'error', errorReason: 'timeout' }])
    assert.equal(aFull, 3)
    assert.equal(aCoarse, 2)
    assert.equal(bFull, 2)
    assert.equal(bCoarse, 2)
    assert.equal(getWaitingAgentCount(), 1)
    assert.equal(waitingCalls, 2)
    assert.equal(getAgentCoarseState('b')?.summary, 'Stopped (timeout)')
  } finally {
    offAFull()
    offBFull()
    offACoarse()
    offBCoarse()
    offWaiting()
    offGlobal()
  }
})
