import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import { Context } from 'cordis'
import { clearAgentStatusesForTests, getAgentStatus } from '@biu/web-client/agent-status'
import { emitAppEvent } from '@biu/web-client/app-events'
import { resetWorkspaceClientCaches } from '@biu/web-client/cache'
import {
  REVIEW_DWELL_MS,
  buildAgentStatusMap,
  clearAgentReviewedAtForTests,
  deriveAgentActivityState,
  deriveAgentStatesRecord,
  formatAgentActivitySummary,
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

  // WS approval request for background agent (simulating snapshot direct call without agentId + bus dispatch with agentId)
  view.upsertApproval({ id: 'ap-2', name: 'bash', args: { command: 'ls' } })
  snap.emit('approval', { id: 'ap-2', name: 'bash', args: { command: 'ls' }, agentId: 'a-bg' })
  assert.equal(view.get().waitingAgents['a-focus'], undefined)
  assert.equal(view.get().waitingAgents['a-bg'], 1)
  assert.equal(view.get().agentStates['a-bg'], 'waiting')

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
