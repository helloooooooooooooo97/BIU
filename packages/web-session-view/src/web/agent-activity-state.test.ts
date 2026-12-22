import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { Context } from 'cordis'
import {
  AGENT_REVIEWED_STORAGE_KEY,
  REVIEW_DWELL_MS,
  applyHostAgentState,
  clearAgentStatusesForTests,
  deriveAgentActivityState,
  deriveAgentStatesRecord,
  formatAgentActivitySummary,
  getAgentStatus,
  getAgentStatusesSnapshot,
  isCancelledTurnEndReason,
  isErrorTurnEndReason,
  readAgentReviewedAt,
  writeAgentReviewedAt,
  type HostAgentStateSnapshot,
} from '@biu/web-client/agent-status'
import { emitAppEvent } from '@biu/web-client/app-events'
import { resetWorkspaceClientCaches } from '@biu/web-client/cache'
import { SessionViewService, resetSessionsListGet } from './index.ts'

afterEach(() => {
  vi.useRealTimers()
  clearAgentStatusesForTests()
  resetWorkspaceClientCaches()
  resetSessionsListGet()
})

function hostSnap(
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

test('isErrorTurnEndReason distinguishes real errors from normal completions and user cancellations', () => {
  for (const reason of [
    'error',
    'ERROR',
    'llm-error',
    'failed',
    'rate_limit',
    'rate-limit',
    'interrupted',
    'timeout',
    'max-steps',
    'max_steps',
    'tool-loop-detected',
    'host-restart',
  ]) {
    assert.equal(isErrorTurnEndReason(reason), true, `expected ${reason} to be treated as error`)
    assert.equal(isCancelledTurnEndReason(reason), false, `expected ${reason} to NOT be treated as cancelled`)
  }

  for (const reason of ['cancelled', 'CANCELLED', 'canceled', 'aborted', 'user_cancelled', 'user-cancelled']) {
    assert.equal(isCancelledTurnEndReason(reason), true, `expected ${reason} to be treated as cancelled`)
    assert.equal(isErrorTurnEndReason(reason), false, `expected ${reason} to NOT be treated as error`)
  }

  for (const reason of ['complete', 'COMPLETE', 'end_turn', 'done', 'empty', 'stop', '', undefined, null]) {
    assert.equal(isErrorTurnEndReason(reason), false, `expected ${String(reason)} to NOT be treated as error`)
    assert.equal(isCancelledTurnEndReason(reason), false, `expected ${String(reason)} to NOT be treated as cancelled`)
  }
})

test('cancelled/aborted idle snapshots stay calm idle instead of error red or review green', () => {
  for (const reason of ['cancelled', 'aborted', 'user_cancelled']) {
    const id = `a-cancel-${reason}`
    applyHostAgentState(
      hostSnap(id, {
        revision: 2,
        state: 'idle',
        lastCompletedRevision: 2,
        lastTurnEndedAt: 123456,
        lastTurnEndReason: reason,
      }),
    )
    assert.equal(getAgentStatus(id)?.state, 'idle', `expected ${reason} to stay idle`)
    assert.equal(getAgentStatus(id)?.summary, undefined)
  }
})

test('deriveAgentActivityState enforces strict priority: waiting > working > error > review > idle', () => {
  assert.equal(deriveAgentActivityState({ hostState: 'waiting', hasUnreadReview: true }), 'waiting')
  assert.equal(deriveAgentActivityState({ hostState: 'working', hasUnreadReview: true }), 'working')
  assert.equal(deriveAgentActivityState({ hostState: 'error', hasUnreadReview: true }), 'error')
  assert.equal(deriveAgentActivityState({ hostState: 'error', errorReviewed: true, hasUnreadReview: true }), 'idle')
  assert.equal(deriveAgentActivityState({ hostState: 'idle', hasUnreadReview: true }), 'review')
  assert.equal(deriveAgentActivityState({ hostState: 'idle', hasUnreadReview: false }), 'idle')
})

test('deriveAgentStatesRecord and formatAgentActivitySummary produce accurate snapshots and omit idle agents', () => {
  applyHostAgentState(hostSnap('a-wait', { revision: 1, state: 'waiting', waitingCount: 2 }))
  applyHostAgentState(hostSnap('a-work', { revision: 1, state: 'working' }))
  applyHostAgentState(hostSnap('a-err', { revision: 1, state: 'error', errorReason: 'rate_limit' }))
  applyHostAgentState(
    hostSnap('a-rev', {
      revision: 2,
      state: 'idle',
      lastCompletedRevision: 2,
      lastTurnEndedAt: 123456,
      lastTurnEndReason: 'complete',
    }),
  )
  applyHostAgentState(hostSnap('a-idle', { revision: 1, state: 'idle' }))

  assert.equal(getAgentStatus('a-wait')?.summary, 'Waiting for 2 approvals')
  assert.equal(getAgentStatus('a-work')?.summary, 'Working')
  assert.equal(getAgentStatus('a-err')?.summary, 'Stopped (rate_limit)')
  assert.equal(getAgentStatus('a-rev')?.summary, 'Ready for review')
  assert.equal(formatAgentActivitySummary({ state: 'waiting', waitingCount: 1 }), 'Waiting for approval')
  assert.equal(formatAgentActivitySummary({ state: 'idle' }), undefined)

  assert.deepEqual(deriveAgentStatesRecord(), {
    'a-wait': 'waiting',
    'a-work': 'working',
    'a-err': 'error',
    'a-rev': 'review',
  })
})

test('readAgentReviewedAt / writeAgentReviewedAt safely persist and handle localStorage', () => {
  const orig = globalThis.localStorage
  try {
    const store = new Map<string, string>()
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v)
        },
        removeItem: (k: string) => {
          store.delete(k)
        },
      },
    })
    assert.equal(readAgentReviewedAt('a1'), undefined)
    writeAgentReviewedAt('a1', 555000)
    assert.equal(readAgentReviewedAt('a1'), 555000)
    clearAgentStatusesForTests()
    assert.equal(readAgentReviewedAt('a1'), undefined)
  } finally {
    if (orig === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage
    } else {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: orig })
    }
  }
})

function createMockSnapshot() {
  const handlers = new Map<string, Set<(payload: unknown) => void>>()
  return {
    onMessage(type: string, handler: (payload: unknown) => void) {
      let set = handlers.get(type)
      if (!set) {
        set = new Set()
        handlers.set(type, set)
      }
      set.add(handler)
      return () => {
        set!.delete(handler)
      }
    },
    emit(type: string, payload: unknown) {
      for (const fn of [...(handlers.get(type) ?? [])]) {
        fn(payload)
      }
    },
  }
}

function mockSessionFetch(sessions: Array<Record<string, unknown>>) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/approvals')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ mode: 'hold', pending: [] }),
      } as Response
    }
    if (url.includes('/api/agents/') && url.includes('/config')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true }),
      } as Response
    }
    if (url.includes('/api/agents/')) {
      const id = url.split('/api/agents/')[1]?.split('?')[0] ?? 'a1'
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id,
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ sessions }),
      } as Response
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response
  }) as typeof fetch
}

test('SessionViewService consumes Host agent/state with strict revision gating, title/mascot sync, and orthogonal review/error lifecycle', async () => {
  const sessions = [
    {
      id: 'a-focus',
      title: 'Focused Agent',
      eventCount: 2,
      updatedAt: 1000,
      agentState: hostSnap('a-focus', { revision: 1, state: 'idle' }),
      mascot: { shape: 'circle', color: '#38bdf8', eye: 1 },
    },
    {
      id: 'a-bg',
      title: 'Background Agent',
      eventCount: 2,
      updatedAt: 900,
      agentState: hostSnap('a-bg', { revision: 2, state: 'waiting', waitingCount: 1, waitingSource: 'approval' }),
      mascot: { shape: 'square', color: '#f59e0b', eye: 2 },
    },
  ]
  mockSessionFetch(sessions)

  const ctx = new Context()
  const snap = createMockSnapshot()
  ctx.provide('snapshot' as never)
  ctx.set('snapshot' as never, snap as never)
  const fork = ctx.plugin(SessionViewService)
  await fork
  const view = ctx.get('sessionView') as SessionViewService
  await view.refreshSessions({ refresh: true })
  await view.load('a-focus', { view: 'chat', wait: true })

  // Initial hydration from GET /api/agents
  assert.equal(view.get().agentStates['a-bg'], 'waiting')
  assert.equal(getAgentStatus('a-bg')?.state, 'waiting')
  assert.equal(getAgentStatus('a-bg')?.waitingCount, 1)
  assert.equal(getAgentStatus('a-bg')?.title, 'Background Agent')
  assert.deepEqual(getAgentStatus('a-bg')?.mascot, { shape: 'square', color: '#f59e0b', eye: 2 })
  assert.equal(getAgentStatus('a-focus')?.state, 'idle')
  assert.equal(getAgentStatus('a-focus')?.title, 'Focused Agent')

  // Stale revision is ignored
  snap.emit('agent/state', hostSnap('a-bg', { revision: 1, state: 'idle' }))
  assert.equal(view.get().agentStates['a-bg'], 'waiting')

  // Approval resolved -> Host emits working at revision 3
  snap.emit('agent/state', hostSnap('a-bg', { revision: 3, state: 'working', step: 1 }))
  assert.equal(view.get().agentStates['a-bg'], 'working')
  assert.equal(getAgentStatus('a-bg')?.state, 'working')

  // Background normal completion -> idle + lastCompletedRevision => review
  snap.emit(
    'agent/state',
    hostSnap('a-bg', {
      revision: 4,
      state: 'idle',
      lastCompletedRevision: 4,
      lastTurnEndedAt: 2000,
      lastTurnEndReason: 'complete',
    }),
  )
  assert.equal(view.get().agentStates['a-bg'], 'review')
  assert.equal(getAgentStatus('a-bg')?.state, 'review')

  // Focused normal completion -> auto-suppressed (stays idle, NOT review)
  snap.emit('agent/state', hostSnap('a-focus', { revision: 2, state: 'working' }))
  assert.equal(view.get().agentStates['a-focus'], 'working')
  snap.emit(
    'agent/state',
    hostSnap('a-focus', {
      revision: 3,
      state: 'idle',
      lastCompletedRevision: 3,
      lastTurnEndedAt: 2020,
      lastTurnEndReason: 'complete',
    }),
  )
  assert.equal(view.get().agentStates['a-focus'], undefined)
  assert.equal(getAgentStatus('a-focus')?.state, 'idle')

  // Background error -> error; next working turn immediately transitions to working
  snap.emit(
    'agent/state',
    hostSnap('a-bg', {
      revision: 5,
      state: 'error',
      errorReason: 'rate_limit',
      lastCompletedRevision: 5,
      lastTurnEndedAt: 2040,
      lastTurnEndReason: 'rate_limit',
    }),
  )
  assert.equal(view.get().agentStates['a-bg'], 'error')
  assert.equal(getAgentStatus('a-bg')?.state, 'error')

  snap.emit('agent/state', hostSnap('a-bg', { revision: 6, state: 'working' }))
  assert.equal(view.get().agentStates['a-bg'], 'working')

  // Renaming agent updates title in @biu/web-client/agent-status immediately
  await view.setSessionTitle('a-bg', 'Renamed BG')
  assert.equal(getAgentStatus('a-bg')?.title, 'Renamed BG')

  // Finish turn & mark reviewed
  snap.emit(
    'agent/state',
    hostSnap('a-bg', {
      revision: 7,
      state: 'idle',
      lastCompletedRevision: 7,
      lastTurnEndedAt: 2080,
      lastTurnEndReason: 'complete',
    }),
  )
  assert.equal(view.get().agentStates['a-bg'], 'review')
  view.markAgentReviewed('a-bg')
  assert.equal(view.get().agentStates['a-bg'], undefined)
  assert.equal(getAgentStatus('a-bg')?.state, 'idle')

  await fork.dispose()
})

test('500ms focus dwell timer clears review (never error) and biu:agent-reviewed clears both', async () => {
  vi.useFakeTimers()
  const origWindow = globalThis.window
  const fakeWindow = new EventTarget()
  if (origWindow === undefined) {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow })
  }
  const sessions = [
    { id: 'a-1', title: 'One', eventCount: 1, updatedAt: 1000, agentState: hostSnap('a-1', { revision: 1 }) },
    { id: 'a-2', title: 'Two', eventCount: 1, updatedAt: 900, agentState: hostSnap('a-2', { revision: 1 }) },
  ]
  mockSessionFetch(sessions)

  const ctx = new Context()
  const fork = ctx.plugin(SessionViewService)
  try {
    await fork
    const view = ctx.get('sessionView') as SessionViewService
    await view.refreshSessions({ refresh: true })
    await view.load('a-1', { view: 'chat', wait: true })

    // Mark a-2 as needing review
    view.applyAgentState(
      hostSnap('a-2', {
        revision: 2,
        state: 'idle',
        lastCompletedRevision: 2,
        lastTurnEndedAt: 200,
        lastTurnEndReason: 'complete',
      }),
    )
    assert.equal(view.get().agentStates['a-2'], 'review')

    // Focus a-2, then switch back to a-1 BEFORE 500ms -> review must NOT be cleared
    await view.load('a-2', { view: 'chat', wait: true })
    vi.advanceTimersByTime(REVIEW_DWELL_MS - 100)
    assert.equal(view.get().agentStates['a-2'], 'review')
    await view.load('a-1', { view: 'chat', wait: true })
    vi.advanceTimersByTime(REVIEW_DWELL_MS + 100)
    assert.equal(view.get().agentStates['a-2'], 'review')

    // Focus a-2 and stay for 500ms -> dwell timer clears review automatically
    await view.load('a-2', { view: 'chat', wait: true })
    vi.advanceTimersByTime(REVIEW_DWELL_MS)
    assert.equal(view.get().agentStates['a-2'], undefined)
    assert.equal(getAgentStatus('a-2')?.state, 'idle')

    // biu:agent-reviewed event clears error immediately
    view.applyAgentState(
      hostSnap('a-1', {
        revision: 2,
        state: 'error',
        errorReason: 'cancelled',
        lastCompletedRevision: 2,
        lastTurnEndedAt: 300,
        lastTurnEndReason: 'cancelled',
      }),
    )
    assert.equal(view.get().agentStates['a-1'], 'error')
    assert.equal(emitAppEvent('biu:agent-reviewed', { agentId: 'a-1' }), true)
    assert.equal(view.get().agentStates['a-1'], undefined)
    assert.equal(getAgentStatus('a-1')?.state, 'idle')
  } finally {
    await fork.dispose()
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    }
  }
})

test('workspace switch resets SessionViewService and @biu/web-client/agent-status cleanly without leaking stale workspace states', async () => {
  let releaseOldSessions!: () => void
  const oldSessionsGate = new Promise<void>((resolve) => {
    releaseOldSessions = resolve
  })
  let sessionsPhase: 'initial' | 'inflight-old' | 'new-ws' = 'initial'

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'hold', pending: [] }) } as Response
    }
    if (url.includes('/api/agents/')) {
      const id = url.split('/api/agents/')[1]?.split('?')[0] ?? 'old-focus'
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id,
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      if (sessionsPhase === 'inflight-old') {
        await oldSessionsGate
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sessions: [
              {
                id: 'old-wait',
                title: 'Old Waiting',
                eventCount: 2,
                updatedAt: 1000,
                agentState: hostSnap('old-wait', { revision: 3, state: 'waiting', waitingCount: 2 }),
              },
            ],
          }),
        } as Response
      }
      if (sessionsPhase === 'new-ws') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sessions: [
              {
                id: 'new-1',
                title: 'New Workspace Agent',
                eventCount: 1,
                updatedAt: 2000,
                agentState: hostSnap('new-1', { revision: 1, state: 'idle' }),
              },
            ],
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [
            { id: 'old-focus', title: 'Old Focus', eventCount: 1, updatedAt: 1000, agentState: hostSnap('old-focus') },
            {
              id: 'old-wait',
              title: 'Old Waiting',
              eventCount: 2,
              updatedAt: 900,
              agentState: hostSnap('old-wait', { revision: 2, state: 'waiting', waitingCount: 1 }),
            },
          ],
        }),
      } as Response
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  const fork = ctx.plugin(SessionViewService)
  try {
    await fork
    const view = ctx.get('sessionView') as SessionViewService
    await view.refreshSessions({ refresh: true })
    await view.load('old-focus', { view: 'chat', wait: true })
    assert.equal(getAgentStatus('old-wait')?.state, 'waiting')

    sessionsPhase = 'inflight-old'
    const staleRefresh = view.refreshSessions({ refresh: true })

    resetWorkspaceClientCaches()
    assert.equal(view.get().agentId, null)
    assert.deepEqual(view.get().sessions, [])
    assert.deepEqual(view.get().agentStates, {})
    assert.equal(getAgentStatusesSnapshot().size, 0)

    releaseOldSessions()
    await staleRefresh
    assert.deepEqual(view.get().sessions, [])
    assert.equal(getAgentStatus('old-wait'), null)

    sessionsPhase = 'new-ws'
    await view.refreshSessions({ refresh: true })
    assert.deepEqual(
      view.get().sessions.map((s) => s.id),
      ['new-1'],
    )
    assert.equal(getAgentStatus('new-1')?.state, 'idle')
    assert.equal(getAgentStatus('old-wait'), null)
  } finally {
    await fork.dispose()
  }
})

test('deleteSession rolls back session list and agent-status store snapshot on API failure', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method === 'DELETE' && url.includes('/api/agents/')) {
      return { ok: false, status: 500, json: async () => ({ error: 'delete failed' }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'hold', pending: [] }) } as Response
    }
    if (url.includes('/api/agents/')) {
      const id = url.split('/api/agents/')[1]?.split('?')[0] ?? 'a-active'
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id,
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [
            {
              id: 'a-active',
              title: 'Active',
              eventCount: 2,
              updatedAt: 2000,
              agentState: hostSnap('a-active', { revision: 2, state: 'waiting', waitingCount: 2 }),
            },
          ],
        }),
      } as Response
    }
    return { ok: true, status: 200, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  const fork = ctx.plugin(SessionViewService)
  try {
    await fork
    const view = ctx.get('sessionView') as SessionViewService
    await view.refreshSessions({ refresh: true })
    await view.load('a-active', { view: 'chat', wait: true })
    assert.equal(getAgentStatus('a-active')?.state, 'waiting')

    await assert.rejects(() => view.deleteSession('a-active'))
    assert.equal(view.get().agentId, 'a-active')
    assert.equal(view.get().sessions.length, 1)
    assert.equal(view.get().agentStates['a-active'], 'waiting')
    assert.equal(getAgentStatus('a-active')?.state, 'waiting')
  } finally {
    await fork.dispose()
  }
})

test('auto-review dwell timer pauses while document is hidden and cross-tab storage reconciles reviewed state', async () => {
  vi.useFakeTimers()
  const origDocument = globalThis.document
  const origStorage = globalThis.localStorage
  const origWindow = globalThis.window
  const visibilityTarget = new EventTarget()
  const fakeWindow = new EventTarget()
  const store = new Map<string, string>()
  let visibilityState: DocumentVisibilityState = 'hidden'

  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      get visibilityState() {
        return visibilityState
      },
      addEventListener: visibilityTarget.addEventListener.bind(visibilityTarget),
      removeEventListener: visibilityTarget.removeEventListener.bind(visibilityTarget),
    },
  })
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      },
    },
  })
  if (origWindow === undefined) {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow })
  }

  mockSessionFetch([
    { id: 'a-1', title: 'One', eventCount: 1, updatedAt: 1000, agentState: hostSnap('a-1') },
    { id: 'a-2', title: 'Two', eventCount: 1, updatedAt: 900, agentState: hostSnap('a-2') },
  ])

  const ctx = new Context()
  const fork = ctx.plugin(SessionViewService)
  try {
    await fork
    const view = ctx.get('sessionView') as SessionViewService
    await view.refreshSessions({ refresh: true })
    await view.load('a-1', { view: 'chat', wait: true })

    // Background completion while hidden -> review
    view.applyAgentState(
      hostSnap('a-2', {
        revision: 2,
        state: 'idle',
        lastCompletedRevision: 2,
        lastTurnEndedAt: 200,
        lastTurnEndReason: 'complete',
      }),
    )
    assert.equal(view.get().agentStates['a-2'], 'review')

    // Load a-2 while hidden -> dwell does NOT clear
    await view.load('a-2', { view: 'chat', wait: true })
    vi.advanceTimersByTime(REVIEW_DWELL_MS * 3)
    assert.equal(view.get().agentStates['a-2'], 'review')

    // Become visible -> full dwell clears review
    visibilityState = 'visible'
    visibilityTarget.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(REVIEW_DWELL_MS)
    assert.equal(view.get().agentStates['a-2'], undefined)

    // Cross-tab storage update reconciles review immediately
    view.applyAgentState(
      hostSnap('a-1', {
        revision: 3,
        state: 'idle',
        lastCompletedRevision: 3,
        lastTurnEndedAt: 500,
        lastTurnEndReason: 'complete',
      }),
    )
    assert.equal(view.get().agentStates['a-1'], 'review')
    store.set(AGENT_REVIEWED_STORAGE_KEY, JSON.stringify({ 'a-1': { rev: 3, at: 600 } }))
    const targetWin = origWindow ?? fakeWindow
    targetWin.dispatchEvent(Object.assign(new Event('storage'), { key: AGENT_REVIEWED_STORAGE_KEY }))
    assert.equal(view.get().agentStates['a-1'], undefined)
  } finally {
    await fork.dispose()
    if (origDocument === undefined) delete (globalThis as { document?: unknown }).document
    else Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument })
    if (origStorage === undefined) delete (globalThis as { localStorage?: unknown }).localStorage
    else Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
    if (origWindow === undefined) delete (globalThis as { window?: unknown }).window
    else Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
  }
})
