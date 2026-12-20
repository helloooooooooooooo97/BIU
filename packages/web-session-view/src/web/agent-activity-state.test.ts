import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { Context } from 'cordis'
import {
  clearAgentStatusesForTests,
  getAgentStatus,
  getAgentStatusesSnapshot,
} from '@biu/web-client/agent-status'
import { emitAppEvent } from '@biu/web-client/app-events'
import { resetWorkspaceClientCaches } from '@biu/web-client/cache'
import {
  AGENT_REVIEWED_AT_STORAGE_KEY,
  REVIEW_DWELL_MS,
  buildAgentStatusMap,
  clearAgentReviewedAtForTests,
  deriveAgentActivityState,
  deriveAgentStatesRecord,
  filterUnreviewedAgents,
  formatAgentActivitySummary,
  isAgentReviewSuppressed,
  isErrorEndReason,
  readAgentReviewedAt,
  writeAgentReviewedAt,
} from './agent-activity-state.ts'
import { SessionViewService, resetSessionsListGet } from './index.ts'

afterEach(() => {
  vi.useRealTimers()
  clearAgentReviewedAtForTests()
  clearAgentStatusesForTests()
  resetWorkspaceClientCaches()
  resetSessionsListGet()
})

test('isErrorEndReason distinguishes error/cancelled endings from normal completions', () => {
  for (const reason of [
    'error',
    'ERROR',
    'llm-error',
    'failed',
    'cancelled',
    'canceled',
    'aborted',
    'rate_limit',
    'rate-limit',
    'interrupted',
    'max-steps',
    'tool-loop-detected',
    'host-restart',
  ]) {
    assert.equal(isErrorEndReason(reason), true, `expected ${reason} to be treated as error`)
  }

  for (const reason of ['complete', 'COMPLETE', 'end_turn', 'done', 'empty', 'stop', '', undefined, null]) {
    assert.equal(isErrorEndReason(reason), false, `expected ${String(reason)} to NOT be treated as error`)
  }
})

test('deriveAgentActivityState enforces strict priority: waiting > error > working > review > idle', () => {
  // All signals active -> waiting wins
  assert.equal(
    deriveAgentActivityState({
      waitingCount: 2,
      errorReason: 'error',
      busy: true,
      hasUnreadReview: true,
    }),
    'waiting',
  )

  // No waiting -> error beats working & review
  assert.equal(
    deriveAgentActivityState({
      waitingCount: 0,
      errorReason: 'cancelled',
      busy: true,
      hasUnreadReview: true,
    }),
    'error',
  )

  // No waiting or error -> working beats review
  assert.equal(
    deriveAgentActivityState({
      waitingCount: 0,
      errorReason: '',
      busy: true,
      hasUnreadReview: true,
    }),
    'working',
  )

  // Only unread review -> review
  assert.equal(
    deriveAgentActivityState({
      busy: false,
      hasUnreadReview: true,
    }),
    'review',
  )

  // Nothing active -> idle
  assert.equal(deriveAgentActivityState({}), 'idle')
})

test('buildAgentStatusMap and formatAgentActivitySummary produce accurate snapshots and omit idle agents', () => {
  const map = buildAgentStatusMap({
    busyAgents: { 'a-work': true, 'a-wait': true },
    waitingAgents: { 'a-wait': 2, 'a-zero': 0 },
    errorAgents: { 'a-err': 'rate_limit' },
    reviewAgents: { 'a-rev': 123456 },
    agentIds: ['a-idle'],
    now: 999999,
  })

  assert.equal(map.has('a-idle'), false)
  assert.equal(map.has('a-zero'), false)
  assert.deepEqual(map.get('a-wait'), {
    state: 'waiting',
    waitingCount: 2,
    summary: 'Waiting for 2 approvals',
    updatedAt: 999999,
  })
  assert.deepEqual(map.get('a-work'), {
    state: 'working',
    summary: 'Working',
    updatedAt: 999999,
  })
  assert.deepEqual(map.get('a-err'), {
    state: 'error',
    summary: 'Stopped (rate_limit)',
    updatedAt: 999999,
  })
  assert.deepEqual(map.get('a-rev'), {
    state: 'review',
    summary: 'Ready for review',
    updatedAt: 123456,
  })

  assert.equal(formatAgentActivitySummary({ state: 'waiting', waitingCount: 1 }), 'Waiting for approval')
  assert.equal(formatAgentActivitySummary({ state: 'idle' }), undefined)

  const record = deriveAgentStatesRecord({
    busyAgents: { 'a-work': true, 'a-wait': true },
    waitingAgents: { 'a-wait': 1 },
    errorAgents: { 'a-err': 'failed' },
    reviewAgents: { 'a-rev': 100 },
  })
  assert.deepEqual(record, {
    'a-wait': 'waiting',
    'a-work': 'working',
    'a-err': 'error',
    'a-rev': 'review',
  })
})

test('readAgentReviewedAt / writeAgentReviewedAt safely persist and handle missing localStorage', () => {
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
    clearAgentReviewedAtForTests()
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
          busy: false,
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

test('SessionViewService syncs 5-state pipeline, waitingApprovals, WS approval events, title/mascot, and review/error lifecycle', async () => {
  const sessions = [
    {
      id: 'a-focus',
      title: 'Focused Agent',
      eventCount: 2,
      updatedAt: 1000,
      busy: false,
      mascot: { shape: 'circle', color: '#38bdf8', eye: 1 },
    },
    {
      id: 'a-bg',
      title: 'Background Agent',
      eventCount: 2,
      updatedAt: 900,
      busy: true,
      waitingApprovals: 1,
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

  // Initial sync from GET /api/agents: a-bg is waiting (priority over busy), a-focus is idle with title/mascot
  assert.equal(view.get().waitingAgents['a-bg'], 1)
  assert.equal(view.get().agentStates['a-bg'], 'waiting')
  assert.equal(getAgentStatus('a-bg')?.state, 'waiting')
  assert.equal(getAgentStatus('a-bg')?.waitingCount, 1)
  assert.equal(getAgentStatus('a-bg')?.title, 'Background Agent')
  assert.deepEqual(getAgentStatus('a-bg')?.mascot, { shape: 'square', color: '#f59e0b', eye: 2 })
  assert.equal(getAgentStatus('a-focus')?.state, 'idle')
  assert.equal(getAgentStatus('a-focus')?.title, 'Focused Agent')

  // WS approval/resolved drops waitingCount to 0 -> a-bg falls back to working (still busy)
  snap.emit('approval/resolved', { id: 'ap-1', agentId: 'a-bg', count: 0, allow: true })
  assert.equal(view.get().waitingAgents['a-bg'], undefined)
  assert.equal(view.get().agentStates['a-bg'], 'working')
  assert.equal(getAgentStatus('a-bg')?.state, 'working')

  // WS approval request for background agent must attribute strictly to a-bg and NEVER flash waiting on a-focus
  const observedFocusStates: Array<string | undefined> = []
  const observedFocusWaiting: Array<number | undefined> = []
  const unsub = view.subscribe(() => {
    observedFocusStates.push(view.get().agentStates['a-focus'])
    observedFocusWaiting.push(view.get().waitingAgents['a-focus'])
  })
  snap.emit('approval', { id: 'ap-2', name: 'bash', args: { command: 'ls' }, agentId: 'a-bg' })
  unsub()
  assert.equal(observedFocusStates.includes('waiting'), false, 'focused agent must never flash waiting')
  assert.equal(
    observedFocusWaiting.some((count) => typeof count === 'number' && count > 0),
    false,
    'focused agent must never receive transient waiting count',
  )
  assert.equal(view.get().waitingAgents['a-focus'], undefined)
  assert.equal(view.get().waitingAgents['a-bg'], 1)
  assert.equal(view.get().agentStates['a-bg'], 'waiting')
  assert.equal(getAgentStatus('a-focus')?.state, 'idle')
  assert.equal(getAgentStatus('a-bg')?.state, 'waiting')

  // WS agent/approvals clears waiting count
  snap.emit('agent/approvals', { agentId: 'a-bg', count: 0 })
  assert.equal(view.get().waitingAgents['a-bg'], undefined)
  assert.equal(view.get().agentStates['a-bg'], 'working')

  // Background turn/end normal -> review
  view.ingest('a-bg', { type: 'turn/end', turn: 1, reason: 'complete', seq: 10, ts: 2000 })
  assert.equal(view.get().agentStates['a-bg'], 'review')
  assert.equal(getAgentStatus('a-bg')?.state, 'review')

  // Focused turn/end normal -> stays idle (NOT review)
  view.ingest('a-focus', { type: 'turn/start', turn: 1, seq: 11, ts: 2010 })
  assert.equal(view.get().agentStates['a-focus'], 'working')
  view.ingest('a-focus', { type: 'turn/end', turn: 1, reason: 'complete', seq: 12, ts: 2020 })
  assert.equal(view.get().agentStates['a-focus'], undefined)
  assert.equal(getAgentStatus('a-focus')?.state, 'idle')

  // Background turn/end error -> error (clears review)
  view.ingest('a-bg', { type: 'turn/start', turn: 2, seq: 13, ts: 2030 })
  assert.equal(view.get().agentStates['a-bg'], 'working')
  assert.equal(view.get().reviewAgents['a-bg'], undefined)
  view.ingest('a-bg', { type: 'turn/end', turn: 2, reason: 'rate_limit', seq: 14, ts: 2040 })
  assert.equal(view.get().agentStates['a-bg'], 'error')
  assert.equal(view.get().errorAgents['a-bg'], 'rate_limit')
  assert.equal(getAgentStatus('a-bg')?.state, 'error')

  // turn/start ALWAYS clears error & review
  view.ingest('a-bg', { type: 'turn/start', turn: 3, seq: 15, ts: 2050 })
  assert.equal(view.get().errorAgents['a-bg'], undefined)
  assert.equal(view.get().agentStates['a-bg'], 'working')

  // agent/status busy -> idle fallback without turn/end marks background agent for review
  view.setAgentStatus('idle', undefined, 'a-bg')
  assert.equal(view.get().agentStates['a-bg'], 'review')
  assert.equal(getAgentStatus('a-bg')?.state, 'review')

  // Renaming agent updates title in @biu/web-client/agent-status immediately
  await view.setSessionTitle('a-bg', 'Renamed BG')
  assert.equal(getAgentStatus('a-bg')?.title, 'Renamed BG')

  // Explicit markAgentReviewed clears review
  view.markAgentReviewed('a-bg')
  assert.equal(view.get().reviewAgents['a-bg'], undefined)
  assert.equal(view.get().agentStates['a-bg'], undefined)
  assert.equal(getAgentStatus('a-bg')?.state, 'idle')

  await fork.dispose()
})

test('500ms focus dwell timer and biu:agent-reviewed event clear review/error states', async () => {
  vi.useFakeTimers()
  const origWindow = globalThis.window
  const fakeWindow = new EventTarget()
  if (origWindow === undefined) {
    Object.defineProperty(globalThis, 'window', { configurable: true, value: fakeWindow })
  }
  const sessions = [
    { id: 'a-1', title: 'One', eventCount: 1, updatedAt: 1000, busy: false },
    { id: 'a-2', title: 'Two', eventCount: 1, updatedAt: 900, busy: false },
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
    view.ingest('a-2', { type: 'turn/start', turn: 1, seq: 1, ts: 100 })
    view.ingest('a-2', { type: 'turn/end', turn: 1, reason: 'complete', seq: 2, ts: 200 })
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

    // biu:agent-reviewed event clears error/review immediately via real event bus
    view.ingest('a-1', { type: 'turn/end', turn: 2, reason: 'cancelled', seq: 3, ts: 300 })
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

test('P0 #5: workspace switch resets SessionViewService state and prevents parallel refreshApprovals/stale refreshSessions from leaking old workspace statuses', async () => {
  let releaseOldSessions!: () => void
  const oldSessionsGate = new Promise<void>((resolve) => {
    releaseOldSessions = resolve
  })
  let sessionsPhase: 'initial' | 'inflight-old' | 'new-ws' = 'initial'
  let approvalsPending: Array<{ id: string; name: string; args: Record<string, unknown>; agentId?: string }> = [
    { id: 'ap-old', name: 'bash', args: { command: 'ls' }, agentId: 'old-wait' },
  ]

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/approvals')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ mode: 'hold', pending: approvalsPending }),
      } as Response
    }
    if (url.includes('/api/agents/')) {
      const id = url.split('/api/agents/')[1]?.split('?')[0] ?? 'old-focus'
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id,
          busy: false,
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
              { id: 'old-wait', title: 'Old Waiting', eventCount: 2, updatedAt: 1000, busy: true, waitingApprovals: 2 },
            ],
          }),
        } as Response
      }
      if (sessionsPhase === 'new-ws') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            sessions: [{ id: 'new-1', title: 'New Workspace Agent', eventCount: 1, updatedAt: 2000, busy: false }],
          }),
        } as Response
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [
            { id: 'old-focus', title: 'Old Focus', eventCount: 1, updatedAt: 1000, busy: false },
            { id: 'old-wait', title: 'Old Waiting', eventCount: 2, updatedAt: 900, busy: true, waitingApprovals: 1 },
            { id: 'old-err', title: 'Old Error', eventCount: 2, updatedAt: 800, busy: false },
            { id: 'old-rev', title: 'Old Review', eventCount: 2, updatedAt: 700, busy: false },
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
    await view.refreshApprovals()
    await view.load('old-focus', { view: 'chat', wait: true })
    view.ingest('old-err', { type: 'turn/end', turn: 1, reason: 'failed', seq: 2, ts: 100 })
    view.ingest('old-rev', { type: 'turn/end', turn: 1, reason: 'complete', seq: 2, ts: 100 })

    assert.equal(view.get().agentId, 'old-focus')
    assert.equal(view.get().waitingAgents['old-wait'], 1)
    assert.equal(view.get().agentStates['old-err'], 'error')
    assert.equal(view.get().agentStates['old-rev'], 'review')
    assert.equal(getAgentStatus('old-wait')?.state, 'waiting')

    // Start a slow in-flight refreshSessions from the old workspace, then switch workspaces
    sessionsPhase = 'inflight-old'
    const staleRefresh = view.refreshSessions({ refresh: true })

    approvalsPending = []
    resetWorkspaceClientCaches()

    // Immediately after reset, internal state and shared store are completely wiped
    assert.equal(view.get().agentId, null)
    assert.deepEqual(view.get().sessions, [])
    assert.deepEqual(view.get().approvals, [])
    assert.deepEqual(view.get().busyAgents, {})
    assert.deepEqual(view.get().waitingAgents, {})
    assert.deepEqual(view.get().errorAgents, {})
    assert.deepEqual(view.get().reviewAgents, {})
    assert.deepEqual(view.get().agentStates, {})
    assert.equal(getAgentStatusesSnapshot().size, 0)

    // Parallel refreshApprovals in the new workspace must NOT re-publish old workspace states
    await view.refreshApprovals()
    assert.equal(getAgentStatus('old-wait'), null)
    assert.equal(getAgentStatus('old-err'), null)
    assert.equal(getAgentStatus('old-rev'), null)
    assert.equal(getAgentStatusesSnapshot().size, 0)

    // Stale in-flight refreshSessions from old workspace resolving late is discarded
    releaseOldSessions()
    await staleRefresh
    assert.deepEqual(view.get().sessions, [])
    assert.equal(getAgentStatus('old-wait'), null)

    // New workspace refreshSessions populates only new workspace agents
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

test('P0 #6: onSocketReconnect refreshes approvals and refreshSessions prunes stale approvals when server waitingApprovals is 0', async () => {
  let approvalsHits = 0
  let serverPending: Array<{ id: string; name: string; args: Record<string, unknown>; agentId?: string }> = [
    { id: 'ap-1', name: 'bash', args: { command: 'rm -rf' }, agentId: 'a-1' },
  ]
  let serverSessions: Array<Record<string, unknown>> = [
    { id: 'a-1', title: 'Agent One', eventCount: 2, updatedAt: 1000, busy: true, waitingApprovals: 1 },
  ]

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/approvals')) {
      approvalsHits += 1
      return {
        ok: true,
        status: 200,
        json: async () => ({ mode: 'hold', pending: serverPending }),
      } as Response
    }
    if (url.includes('/api/agents/a-1')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'a-1',
          busy: false,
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
        json: async () => ({ sessions: serverSessions }),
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
    await view.refreshApprovals()

    assert.equal(view.get().approvals.length, 1)
    assert.equal(view.get().waitingAgents['a-1'], 1)
    assert.equal(view.get().agentStates['a-1'], 'waiting')

    // Case 1: approval resolved while WS was disconnected -> refreshSessions alone reports waitingApprovals=0 (omitted)
    // Stale entry in state.approvals must be pruned so Math.max(serverCounts, fromApprovals) never traps waiting ring.
    serverSessions = [{ id: 'a-1', title: 'Agent One', eventCount: 3, updatedAt: 2000, busy: false }]
    await view.refreshSessions({ refresh: true })
    assert.deepEqual(view.get().approvals, [])
    assert.equal(view.get().waitingAgents['a-1'], undefined)
    assert.equal(view.get().agentStates['a-1'], undefined)
    assert.equal(getAgentStatus('a-1')?.state, 'idle')

    // Case 2: onSocketReconnect invokes refreshApprovals() so pending approvals re-hydrate on reconnect
    serverPending = [{ id: 'ap-2', name: 'bash', args: { command: 'ls' }, agentId: 'a-1' }]
    serverSessions = [{ id: 'a-1', title: 'Agent One', eventCount: 4, updatedAt: 3000, busy: true, waitingApprovals: 1 }]
    const hitsBefore = approvalsHits
    view.onSocketReconnect()
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(approvalsHits > hitsBefore, 'onSocketReconnect must trigger GET /api/approvals')
    assert.equal(view.get().approvals[0]?.id, 'ap-2')
    assert.equal(view.get().agentStates['a-1'], 'waiting')
  } finally {
    await fork.dispose()
  }
})

test('P1 #15: deleteSession rolls back activity maps, serverWaitingCounts, agentStates, and active session on API failure', async () => {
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
          busy: id === 'a-active',
          events: [
            { type: 'session/open', version: 1, seq: 0, ts: 1 },
            { type: 'user/message', text: 'hello', kind: 'wake', seq: 1, ts: 2 },
          ],
          hasMore: false,
          totalTurns: 1,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          sessions: [
            { id: 'a-active', title: 'Active', eventCount: 2, updatedAt: 2000, busy: true, waitingApprovals: 2 },
            { id: 'a-bg', title: 'Background', eventCount: 2, updatedAt: 1000, busy: false },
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
    view.ingest('a-bg', { type: 'turn/end', turn: 1, reason: 'rate_limit', seq: 3, ts: 10 })

    assert.equal(view.get().agentId, 'a-active')
    assert.equal(view.get().busyAgents['a-active'], true)
    assert.equal(view.get().waitingAgents['a-active'], 2)
    assert.equal(view.get().agentStates['a-active'], 'waiting')
    assert.equal(view.get().errorAgents['a-bg'], 'rate_limit')
    assert.equal(view.get().events.length, 2)

    // Rollback active session deletion failure
    await assert.rejects(() => view.deleteSession('a-active'))
    assert.equal(view.get().agentId, 'a-active')
    assert.equal(view.get().sessions.length, 2)
    assert.equal(view.get().busyAgents['a-active'], true)
    assert.equal(view.get().waitingAgents['a-active'], 2)
    assert.equal(view.get().agentStates['a-active'], 'waiting')
    assert.equal(view.get().events.length, 2)
    assert.equal(getAgentStatus('a-active')?.state, 'waiting')

    // serverWaitingCounts must also have been restored (refreshApprovals with empty pending keeps server count = 2)
    await view.refreshApprovals()
    assert.equal(view.get().waitingAgents['a-active'], 2)

    // Rollback background session deletion failure
    await assert.rejects(() => view.deleteSession('a-bg'))
    assert.equal(view.get().errorAgents['a-bg'], 'rate_limit')
    assert.equal(view.get().agentStates['a-bg'], 'error')
    assert.equal(view.get().agentId, 'a-active')
  } finally {
    await fork.dispose()
  }
})

test('P1 #11: auto-review dwell timer skips clearing review/error while browser tab is hidden and clears once visible', async () => {
  vi.useFakeTimers()
  const origDocument = globalThis.document
  const visibilityTarget = new EventTarget()
  let visibilityState: DocumentVisibilityState = 'hidden'
  const fakeDocument = {
    get visibilityState() {
      return visibilityState
    },
    addEventListener: visibilityTarget.addEventListener.bind(visibilityTarget),
    removeEventListener: visibilityTarget.removeEventListener.bind(visibilityTarget),
  }
  Object.defineProperty(globalThis, 'document', { configurable: true, value: fakeDocument })

  const sessions = [
    { id: 'a-1', title: 'One', eventCount: 1, updatedAt: 1000, busy: false },
    { id: 'a-2', title: 'Two', eventCount: 1, updatedAt: 900, busy: false },
  ]
  mockSessionFetch(sessions)

  const ctx = new Context()
  const fork = ctx.plugin(SessionViewService)
  try {
    await fork
    const view = ctx.get('sessionView') as SessionViewService
    await view.refreshSessions({ refresh: true })
    await view.load('a-1', { view: 'chat', wait: true })

    // Background a-2 finishes while tab is hidden -> review ring appears
    view.ingest('a-2', { type: 'turn/start', turn: 1, seq: 1, ts: 100 })
    view.ingest('a-2', { type: 'turn/end', turn: 1, reason: 'complete', seq: 2, ts: 200 })
    assert.equal(view.get().agentStates['a-2'], 'review')

    // Navigating to a-2 while hidden must NOT wipe review even past REVIEW_DWELL_MS
    await view.load('a-2', { view: 'chat', wait: true })
    vi.advanceTimersByTime(REVIEW_DWELL_MS * 3)
    assert.equal(view.get().agentStates['a-2'], 'review')
    assert.equal(getAgentStatus('a-2')?.state, 'review')

    // Become visible -> starts dwell timer; hiding again mid-dwell cancels clearing
    visibilityState = 'visible'
    visibilityTarget.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(REVIEW_DWELL_MS - 100)
    assert.equal(view.get().agentStates['a-2'], 'review')

    visibilityState = 'hidden'
    visibilityTarget.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(REVIEW_DWELL_MS * 2)
    assert.equal(view.get().agentStates['a-2'], 'review')

    // Return to visible tab and dwell full REVIEW_DWELL_MS -> review clears
    visibilityState = 'visible'
    visibilityTarget.dispatchEvent(new Event('visibilitychange'))
    vi.advanceTimersByTime(REVIEW_DWELL_MS)
    assert.equal(view.get().agentStates['a-2'], undefined)
    assert.equal(getAgentStatus('a-2')?.state, 'idle')
  } finally {
    await fork.dispose()
    if (origDocument === undefined) {
      delete (globalThis as { document?: unknown }).document
    } else {
      Object.defineProperty(globalThis, 'document', { configurable: true, value: origDocument })
    }
  }
})

test('readAgentReviewedAt suppresses stale replayed reviews across reloads and reconciles cross-tab storage updates', async () => {
  const origStorage = globalThis.localStorage
  const origWindow = globalThis.window
  const store = new Map<string, string>()
  const fakeWindow = new EventTarget()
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

  const sessions = [
    { id: 'a-focus', title: 'Focus', eventCount: 2, updatedAt: 1000, busy: false },
    { id: 'a-bg', title: 'Background', eventCount: 2, updatedAt: 2000, busy: false },
  ]
  mockSessionFetch(sessions)

  // Pure helper contract checks
  writeAgentReviewedAt('a-bg', 5000)
  assert.equal(isAgentReviewSuppressed('a-bg', 4000), true)
  assert.equal(isAgentReviewSuppressed('a-bg', 5000), true)
  assert.equal(isAgentReviewSuppressed('a-bg', 5001), false)
  assert.deepEqual(filterUnreviewedAgents({ 'a-bg': 4000, 'a-other': 1000 }), { 'a-other': 1000 })

  const ctx1 = new Context()
  const fork1 = ctx1.plugin(SessionViewService)
  try {
    await fork1
    const view1 = ctx1.get('sessionView') as SessionViewService
    await view1.refreshSessions({ refresh: true })
    await view1.load('a-focus', { view: 'chat', wait: true })

    // Replayed turn/end older than persisted reviewedAt (5000) must NOT flash review
    const seenBgStates: Array<string | undefined> = []
    const unsub = view1.subscribe(() => {
      seenBgStates.push(view1.get().agentStates['a-bg'])
    })
    view1.ingest('a-bg', { type: 'turn/end', turn: 1, reason: 'complete', seq: 10, ts: 4500 })
    unsub()
    assert.equal(seenBgStates.includes('review'), false, 'stale replayed turn/end must never flash review')
    assert.equal(view1.get().reviewAgents['a-bg'], undefined)
    assert.equal(getAgentStatus('a-bg')?.state, 'idle')

    // Newer turn/end strictly after reviewedAt DOES enter review
    const newerTs = Date.now() + 60_000
    view1.ingest('a-bg', { type: 'turn/end', turn: 2, reason: 'complete', seq: 11, ts: newerTs })
    assert.equal(view1.get().reviewAgents['a-bg'], newerTs)
    assert.equal(view1.get().agentStates['a-bg'], 'review')
    assert.equal(getAgentStatus('a-bg')?.state, 'review')

    // Marking reviewed persists a timestamp >= newerTs so reload suppresses replay of newerTs too
    view1.markAgentReviewed('a-bg')
    assert.ok((readAgentReviewedAt('a-bg') ?? 0) >= newerTs)
    assert.equal(view1.get().agentStates['a-bg'], undefined)

    await fork1.dispose()

    // Simulate reload: fresh SessionViewService hydrates with persisted localStorage
    const ctx2 = new Context()
    const fork2 = ctx2.plugin(SessionViewService)
    try {
      await fork2
      const view2 = ctx2.get('sessionView') as SessionViewService
      await view2.refreshSessions({ refresh: true })
      await view2.load('a-focus', { view: 'chat', wait: true })

      // Replaying the already-reviewed turn/end on reload stays idle
      view2.ingest('a-bg', { type: 'turn/end', turn: 2, reason: 'complete', seq: 11, ts: newerTs })
      assert.equal(view2.get().reviewAgents['a-bg'], undefined)
      assert.equal(view2.get().agentStates['a-bg'], undefined)

      // Even newer turn enters review, then another tab writes reviewedAt and fires storage event
      const evenNewerTs = newerTs + 5000
      view2.ingest('a-bg', { type: 'turn/end', turn: 3, reason: 'complete', seq: 12, ts: evenNewerTs })
      assert.equal(view2.get().agentStates['a-bg'], 'review')

      writeAgentReviewedAt('a-bg', evenNewerTs + 100)
      const storageEv = new Event('storage') as Event & { key: string | null }
      storageEv.key = AGENT_REVIEWED_AT_STORAGE_KEY
      window.dispatchEvent(storageEv)
      assert.equal(view2.get().reviewAgents['a-bg'], undefined)
      assert.equal(view2.get().agentStates['a-bg'], undefined)
      assert.equal(getAgentStatus('a-bg')?.state, 'idle')
    } finally {
      await fork2.dispose()
    }
  } finally {
    await fork1.dispose()
    if (origStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage
    } else {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
    }
    if (origWindow === undefined) {
      delete (globalThis as { window?: unknown }).window
    } else {
      Object.defineProperty(globalThis, 'window', { configurable: true, value: origWindow })
    }
  }
})

test('Host GET /api/agents lastTurnEndedAt & lastTurnEndReason hydrate review and error rings across page reload while respecting readAgentReviewedAt', async () => {
  vi.useFakeTimers()
  const origStorage = globalThis.localStorage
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

  const futureBase = Date.now() + 100_000
  // Pre-mark `a-already-reviewed` as reviewed at futureBase + 500
  writeAgentReviewedAt('a-already-reviewed', futureBase + 500)
  // Pre-mark `a-err-old` as reviewed AFTER its error timestamp
  writeAgentReviewedAt('a-err-old', futureBase + 800)

  const serverSessions = [
    {
      id: 'a-focus',
      title: 'Focused Agent',
      eventCount: 2,
      updatedAt: futureBase,
      busy: false,
      lastTurnEndedAt: futureBase + 100,
      lastTurnEndReason: 'complete',
    },
    {
      id: 'a-bg-review',
      title: 'Unread Review Agent',
      eventCount: 2,
      updatedAt: futureBase + 200,
      busy: false,
      lastTurnEndedAt: futureBase + 200,
      lastTurnEndReason: 'complete',
    },
    {
      id: 'a-already-reviewed',
      title: 'Already Reviewed Agent',
      eventCount: 2,
      updatedAt: futureBase + 300,
      busy: false,
      lastTurnEndedAt: futureBase + 300,
      lastTurnEndReason: 'complete',
    },
    {
      id: 'a-err-unread',
      title: 'Errored Agent',
      eventCount: 2,
      updatedAt: futureBase + 400,
      busy: false,
      lastTurnEndedAt: futureBase + 400,
      lastTurnEndReason: 'rate_limit',
    },
    {
      id: 'a-err-old',
      title: 'Acknowledged Error Agent',
      eventCount: 2,
      updatedAt: futureBase + 600,
      busy: false,
      lastTurnEndedAt: futureBase + 600,
      lastTurnEndReason: 'failed',
    },
  ]
  mockSessionFetch(serverSessions)

  const ctx = new Context()
  const fork = ctx.plugin(SessionViewService)
  try {
    await fork
    const view = ctx.get('sessionView') as SessionViewService
    await view.load('a-focus', { view: 'chat', wait: true })
    await view.refreshSessions({ refresh: true })

    // Active normal completion does NOT enter review; unread background completion DOES enter review
    assert.equal(view.get().agentStates['a-focus'], undefined)
    assert.equal(view.get().reviewAgents['a-bg-review'], futureBase + 200)
    assert.equal(view.get().agentStates['a-bg-review'], 'review')
    assert.equal(getAgentStatus('a-bg-review')?.state, 'review')

    // Already-reviewed normal completion and already-acknowledged error stay idle
    assert.equal(view.get().reviewAgents['a-already-reviewed'], undefined)
    assert.equal(view.get().agentStates['a-already-reviewed'], undefined)
    assert.equal(view.get().errorAgents['a-err-old'], undefined)
    assert.equal(view.get().agentStates['a-err-old'], undefined)

    // Unread error hydrates across reload
    assert.equal(view.get().errorAgents['a-err-unread'], 'rate_limit')
    assert.equal(view.get().agentStates['a-err-unread'], 'error')
    assert.equal(getAgentStatus('a-err-unread')?.state, 'error')

    // Focusing an errored agent must NOT auto-clear error after 500ms dwell!
    await view.load('a-err-unread', { view: 'chat', wait: true })
    vi.advanceTimersByTime(REVIEW_DWELL_MS * 4)
    assert.equal(view.get().errorAgents['a-err-unread'], 'rate_limit')
    assert.equal(view.get().agentStates['a-err-unread'], 'error')

    // Explicit acknowledgement clears error and writes reviewedAt >= lastTurnEndedAt so reload stays idle
    view.markAgentReviewed('a-err-unread')
    assert.equal(view.get().errorAgents['a-err-unread'], undefined)
    assert.ok((readAgentReviewedAt('a-err-unread') ?? 0) >= futureBase + 400)

    await view.refreshSessions({ refresh: true })
    assert.equal(view.get().errorAgents['a-err-unread'], undefined)
    assert.equal(view.get().agentStates['a-err-unread'], undefined)
  } finally {
    await fork.dispose()
    if (origStorage === undefined) {
      delete (globalThis as { localStorage?: unknown }).localStorage
    } else {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: origStorage })
    }
  }
})
