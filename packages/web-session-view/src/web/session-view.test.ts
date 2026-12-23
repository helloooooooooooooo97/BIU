import { test, afterEach } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import {
  clearAgentStatusesForTests,
  getAgentStatus,
  isAgentBusy,
  type HostAgentStateSnapshot,
} from '@biu/web-client/agent-status'
import { resetWorkspaceClientCaches } from '@biu/web-client/cache'
import { resetWorkspaceEndpoint, setWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import * as sessionView from './index.ts'
import { SessionViewService, resetSessionsListGet, type SessionListItem } from './index.ts'

afterEach(() => {
  clearAgentStatusesForTests()
  resetWorkspaceClientCaches()
  resetSessionsListGet()
})

function hostState(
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

function mockFetch(handlers: Record<string, (init?: RequestInit) => unknown>) {
  const calls: Array<{ url: string; init?: RequestInit }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const matches = Object.entries(handlers)
      .filter(([prefix]) => url.includes(prefix))
      .sort((a, b) => b[0].length - a[0].length)
    const hit = matches[0]
    if (hit) {
      const body = hit[1](init)
      return {
        ok: true,
        status: 200,
        json: async () => body,
      } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch
  return calls
}

import { sessionsEqual } from './session-state-helpers.ts'

test('sessionsEqual detects runtime and acp preset/model/configOptions changes', () => {
  const base = {
    id: 'agent-1',
    title: 'Test',
    eventCount: 2,
    updatedAt: 1000,
    busy: false,
    pinned: false,
  }
  assert.equal(sessionsEqual([base], [{ ...base }]), true)
  assert.equal(sessionsEqual([base], [{ ...base, runtime: 'acp', acp: { preset: 'agy', command: 'agy', args: ['acp'] } }]), false)
  assert.equal(
    sessionsEqual(
      [{ ...base, runtime: 'acp', acp: { preset: 'cursor', command: 'cursor-agent', args: ['acp'] } }],
      [{ ...base, runtime: 'acp', acp: { preset: 'claude-code', command: 'npx', args: ['-y', '@zed-industries/claude-code-acp'] } }],
    ),
    false,
  )
  assert.equal(
    sessionsEqual(
      [{ ...base, runtime: 'acp', acp: { preset: 'agy', command: 'agy', args: ['acp'], configOptions: { model: 'gemini-4-neon' } } }],
      [{ ...base, runtime: 'acp', acp: { preset: 'agy', command: 'agy', args: ['acp'], configOptions: { model: 'gemini-helium' } } }],
    ),
    false,
  )
  assert.equal(
    sessionsEqual(
      [{ ...base, runtime: 'acp', acp: { preset: 'agy', command: 'agy', args: ['acp'], configOptions: { model: 'gemini-helium' } } }],
      [{ ...base, runtime: 'acp', acp: { preset: 'agy', command: 'agy', args: ['acp'], configOptions: { model: 'gemini-helium' } } }],
    ),
    true,
  )
})

test('refreshSessions shares one in-flight GET /api/agents', async () => {
  resetSessionsListGet()
  let listHits = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (/\/api\/agents\/?$/.test(url) || url === '/api/agents') {
      listHits += 1
      await gate
      return {
        ok: true,
        status: 200,
        json: async () => ({ sessions: [{ id: 's1', title: 'a', eventCount: 1, updatedAt: 1 }] }),
      } as Response
    }
    if (url.includes('/api/agents/s1?turns=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  const pending = Promise.all([view.refreshSessions(), view.refreshSessions()])
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(listHits, 1)
  release()
  await pending
  assert.equal(listHits, 1)
  assert.equal(view.get().sessions[0]?.id, 's1')
})

test('home applyRoute waits on the constructor sessions GET', async () => {
  resetSessionsListGet()
  let listHits = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (/\/api\/agents\/?$/.test(url) || url === '/api/agents') {
      listHits += 1
      await gate
      return {
        ok: true,
        status: 200,
        json: async () => ({ sessions: [{ id: 's1', title: 'a', eventCount: 1, updatedAt: 1 }] }),
      } as Response
    }
    if (url.includes('/api/agents/s1?turns=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  const pending = view.applyRoute({ kind: 'home' })
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(listHits, 1)
  release()
  await pending
  assert.equal(listHits, 1)
  assert.equal(view.get().agentId, 's1')
})

test('leaveMissingSession does not deadlock on the list GET that discovered the gap', async () => {
  resetSessionsListGet()
  let listHits = 0
  let sessions: Array<{ id: string; title: string; eventCount: number; updatedAt: number }> = [
    { id: 's1', title: 'a', eventCount: 1, updatedAt: 1 },
  ]
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (/\/api\/agents\/?$/.test(url) || url === '/api/agents') {
      listHits += 1
      return { ok: true, status: 200, json: async () => ({ sessions }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  sessions = []
  const pending = view.refreshSessions({ refresh: true })
  await Promise.race([
    pending,
    new Promise((_, reject) => setTimeout(() => reject(new Error('leaveMissingSession deadlocked')), 1000)),
  ])
  assert.equal(view.get().agentId, null)
  assert.ok(listHits >= 2)
})

test('refreshApprovals rehydrates mode and pending', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({
      mode: 'hold',
      pending: [{ id: 'a1', name: 'bash', args: { command: 'ls' } }],
    }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshApprovals()
  assert.equal(view.get().approvalMode, 'hold')
  assert.equal(view.get().approvals[0]?.id, 'a1')
})

test('setApprovalMode posts and updates state', async () => {
  const calls = mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals/mode': () => ({ mode: 'hold' }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.setApprovalMode('hold')
  assert.equal(view.get().approvalMode, 'hold')
  assert.equal(
    calls.some((call) => call.url.includes('/api/approvals/mode') && call.init?.method === 'POST'),
    true,
  )
})

test('setSessionTitle patches config title', async () => {
  let listed = '旧名'
  const calls = mockFetch({
    '/api/agents/s1/config': () => ({ id: 's1' }),
    '/api/agents': () => ({ sessions: [{ id: 's1', title: listed, eventCount: 1, updatedAt: 1 }] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  listed = '新名称'
  await view.setSessionTitle('s1', '  新名称  ')
  const patch = calls.find((call) => call.url.includes('/config') && call.init?.method === 'PATCH')
  assert.ok(patch)
  assert.match(String(patch!.init?.body), /"title":"新名称"/)
  assert.equal(view.get().sessions[0]?.title, '新名称')
})

test('setSessionTitle empty sends null title', async () => {
  const calls = mockFetch({
    '/api/agents/s1/config': () => ({ id: 's1' }),
    '/api/agents': () => ({ sessions: [{ id: 's1', title: '旧名', eventCount: 1, updatedAt: 1 }] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  await view.setSessionTitle('s1', '   ')
  const patch = calls.find((call) => call.url.includes('/config') && call.init?.method === 'PATCH')
  assert.ok(patch)
  assert.match(String(patch!.init?.body), /"title":null/)
})

test('send inject posts kind without clearing active host agentState', async () => {
  const calls = mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
    '/api/agents/s1/messages': () => ({
      agentId: 's1',
      queued: true,
      agentState: hostState('s1', { revision: 2, state: 'working', step: 1 }),
    }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.applyAgentState(hostState('s1', { revision: 1, state: 'working', step: 1 }))
  await view.send('nudge', 'inject')
  const injectCall = calls.find((call) => call.url.includes('/messages'))
  assert.ok(injectCall)
  assert.match(String(injectCall!.init?.body), /"kind":"inject"/)
  assert.equal(view.get().agentStates.s1, 'working')
  assert.equal(isAgentBusy('s1'), true)
})

test('send wake applies returned agentState and transitions cleanly on Host agent/state', async () => {
  const calls = mockFetch({
    '/api/agents': () => ({
      sessions: [{ id: 's1', title: 'a', eventCount: 1, updatedAt: 1, agentState: hostState('s1', { revision: 1 }) }],
    }),
    '/api/agents/s1?turns=': () => ({
      id: 's1',
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
      hasMore: false,
      totalTurns: 0,
      agentState: hostState('s1', { revision: 1 }),
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
    '/api/agents/s1/messages': () => ({
      agentId: 's1',
      text: 'ok',
      queued: true,
      agentState: hostState('s1', { revision: 2, state: 'working', step: 0 }),
    }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  await view.send('hi')
  const post = calls.find((call) => call.url.includes('/messages'))
  assert.ok(post)
  assert.match(String(post!.init?.body), /"wait":false/)
  assert.equal(view.get().agentStates.s1, 'working')
  assert.equal(isAgentBusy('s1'), true)

  view.applyAgentState(hostState('s1', { revision: 3, state: 'idle', lastCompletedRevision: 3, lastTurnEndedAt: 2000 }))
  assert.equal(view.get().agentStates.s1, undefined)
  assert.equal(isAgentBusy('s1'), false)
})

test('strict monotonic revision gating drops stale agent/state frames and out-of-order session list snapshots', async () => {
  let listRev = 2
  mockFetch({
    '/api/agents': () => ({
      sessions: [
        {
          id: 's1',
          title: 'a',
          eventCount: 2,
          updatedAt: 1,
          agentState: hostState('s1', { revision: listRev, state: 'working' }),
        },
      ],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })

  view.applyAgentState(hostState('s1', { revision: 5, state: 'idle' }))
  assert.equal(view.get().agentStates.s1, undefined)

  // Stale WS frame (rev 4 <= 5) is ignored
  view.applyAgentState(hostState('s1', { revision: 4, state: 'working' }))
  assert.equal(view.get().agentStates.s1, undefined)

  // Stale GET /api/agents list (rev 2 <= 5) does not restore working
  await view.refreshSessions({ refresh: true })
  assert.equal(view.get().agentStates.s1, undefined)

  // Higher revision (rev 6 > 5) transitions to working cleanly
  listRev = 6
  await view.refreshSessions({ refresh: true })
  assert.equal(view.get().agentStates.s1, 'working')
})

test('controlGoal pause applies returned agentState and updates goal cleanly', async () => {
  mockFetch({
    '/api/agents': () => ({
      sessions: [
        {
          id: 's1',
          title: 'a',
          eventCount: 1,
          updatedAt: 1,
          agentState: hostState('s1', { revision: 1, state: 'working' }),
        },
      ],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
    '/api/agents/s1/goal': () => ({
      goal: { id: 'g1', objective: 'ship', status: 'paused', turns: 1 },
      agentState: hostState('s1', { revision: 2, state: 'idle' }),
    }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  await view.refreshSessions({ refresh: true })
  assert.equal(view.get().agentStates.s1, 'working')
  await view.controlGoal('pause')
  assert.equal(view.get().agentStates.s1, undefined)
  assert.equal(isAgentBusy('s1'), false)
  assert.equal(view.get().sessions.find((item) => item.id === 's1')?.goal?.status, 'paused')
})

test('send applies immediate idle agentState when server finishes synchronously (e.g. /goal slash command)', async () => {
  mockFetch({
    '/api/agents': () => ({
      sessions: [{ id: 's1', title: 'a', eventCount: 1, updatedAt: 1, agentState: hostState('s1', { revision: 1 }) }],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
    '/api/agents/s1/messages': () => ({
      agentId: 's1',
      text: '目标已暂停',
      queued: false,
      agentState: hostState('s1', { revision: 2, state: 'idle' }),
    }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  await view.send('/goal pause')
  assert.equal(view.get().agentStates.s1, undefined)
  assert.equal(isAgentBusy('s1'), false)
})

test('onSocketReconnect resets revision floor, prunes vanished agents, and reconciles restarted Host snapshots', async () => {
  mockFetch({
    '/api/agents': () => ({
      sessions: [
        {
          id: 's1',
          title: 'a',
          eventCount: 3,
          updatedAt: 3,
          // Restarted Host starts back at revision 1!
          agentState: hostState('s1', { revision: 1, state: 'idle' }),
        },
      ],
    }),
    '/api/agents/s1?turns=': () => ({
      id: 's1',
      agentState: hostState('s1', { revision: 1, state: 'idle' }),
      events: [
        { type: 'session/open', version: 1, seq: 0, ts: 1 },
        { type: 'turn/start', turn: 1, seq: 1, ts: 2 },
        { type: 'turn/end', turn: 1, reason: 'complete', seq: 2, ts: 3 },
      ],
      hasMore: false,
      totalTurns: 1,
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.applyAgentState(hostState('s1', { revision: 42, state: 'working' }))
  view.applyAgentState(hostState('ghost-deleted', { revision: 5, state: 'working' }))
  assert.equal(view.get().agentStates.s1, 'working')
  assert.equal(view.get().agentStates['ghost-deleted'], 'working')

  view.onSocketReconnect()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(view.get().agentStates.s1, undefined)
  assert.equal(view.get().agentStates['ghost-deleted'], undefined)
  assert.equal(getAgentStatus('ghost-deleted'), null)
})

test('404 leaveMissingSession removes vanished session from agent-status store', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/agents/gone-1')) {
      return { ok: false, status: 404, json: async () => ({ error: 'unknown session' }) } as Response
    }
    if (url.includes('/api/agents')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('gone-1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.applyAgentState(hostState('gone-1', { revision: 2, state: 'working' }))
  assert.equal(view.get().agentStates['gone-1'], 'working')
  await view.load('gone-1', { view: 'chat', wait: true })
  assert.equal(view.get().agentStates['gone-1'], undefined)
  assert.equal(getAgentStatus('gone-1'), null)
})

test('applyAgentState for background worker updates only that worker without affecting active agent', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('live-1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  assert.equal(view.get().agentId, 'live-1')
  view.applyAgentState(hostState('worker-2', { revision: 1, state: 'working' }))
  assert.equal(view.get().agentStates['live-1'], undefined)
  assert.equal(view.get().agentStates['worker-2'], 'working')
  view.applyAgentState(hostState('worker-2', { revision: 2, state: 'idle' }))
  assert.equal(view.get().agentStates['worker-2'], undefined)
})

test('inspectCall switches to trajectory with focus', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.inspectCall('c1')
  assert.equal(view.get().view, 'chat')
  assert.equal(view.get().focusCallId, 'c1')
  view.clearInspectCall()
  assert.equal(view.get().focusCallId, undefined)
})

test('ingest coalesces consecutive chunks and skips trajectory on chat view', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.ingest('s1', { type: 'user/message', text: 'hi', seq: 1, ts: 2 })
  const trajBefore = view.get().trajectory
  view.ingest('s1', { type: 'assistant/chunk', text: 'hel', seq: 2, ts: 3 })
  view.ingest('s1', { type: 'assistant/chunk', text: 'lo', seq: 3, ts: 4 })
  // get() must stay pure (no synchronous mutation during React 19 useSyncExternalStore render)
  const snapBeforeFlushA = view.get()
  const snapBeforeFlushB = view.get()
  assert.equal(snapBeforeFlushA, snapBeforeFlushB)
  assert.equal(snapBeforeFlushA.events.filter((event) => event.type === 'assistant/chunk').length, 0)
  view.flushPendingStreamEvents()
  assert.equal(view.get().events.filter((event) => event.type === 'assistant/chunk').length, 1)
  assert.equal(
    view.get().events.find((event) => event.type === 'assistant/chunk')?.type === 'assistant/chunk' &&
      (view.get().events.find((event) => event.type === 'assistant/chunk') as { text: string }).text,
    'hello',
  )
  assert.equal(view.get().trajectory, trajBefore)
  const assistant = view.get().nodes.find((node) => node.kind === 'reply')
  assert.equal(assistant?.kind === 'reply' && assistant.parts[0]?.kind === 'assistant' && assistant.parts[0].text, 'hello')
  assert.equal(assistant?.kind === 'reply' && assistant.streaming, true)

  view.ingest('s1', { type: 'assistant/message', text: 'hello', seq: 4, ts: 5 })
  assert.equal(view.get().events.some((event) => event.type === 'assistant/chunk'), false)
  // chat 视图不投影 trajectory
  assert.equal(view.get().trajectory.length, 0)
})

test('ingest keeps reasoning chunks separate from the answer', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.ingest('s1', { type: 'assistant/chunk', text: '想', channel: 'reasoning', seq: 1, ts: 2 })
  view.ingest('s1', { type: 'assistant/chunk', text: '答', seq: 2, ts: 3 })
  view.flushPendingStreamEvents()
  const chunks = view.get().events.filter((event) => event.type === 'assistant/chunk')
  assert.equal(chunks.length, 2)
  const reply = view.get().nodes.find((node) => node.kind === 'reply')
  assert.equal(reply?.kind === 'reply' && reply.parts[0]?.kind, 'think')
  assert.equal(reply?.kind === 'reply' && reply.parts[1]?.kind, 'assistant')
})

test('ingest updates live tool/result without duplicating the card', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.ingest('s1', { type: 'turn/start', turn: 1, seq: 1, ts: 2 })
  view.ingest('s1', { type: 'step/start', turn: 1, step: 0, seq: 2, ts: 3 })
  view.ingest('s1', { type: 'tool/call', id: 'c1', name: 'web_search', arguments: '{"query":"jay"}', seq: 3, ts: 4 })
  view.ingest('s1', {
    type: 'tool/result',
    id: 'c1',
    name: 'web_search',
    ok: true,
    detail: '{"sources":[]}',
    partial: true,
    seq: 4,
    ts: 5,
  })
  view.ingest('s1', {
    type: 'tool/result',
    id: 'c1',
    name: 'web_search',
    ok: true,
    detail: '{"sources":[{"url":"https://example.com"}]}',
    partial: true,
    seq: 4,
    ts: 6,
  })
  const reply = view.get().nodes.find((node) => node.kind === 'reply')
  assert.equal(reply?.kind === 'reply' && reply.parts.filter((part) => part.kind === 'tool').length, 1)
  const tool = reply?.kind === 'reply' ? reply.parts.find((part) => part.kind === 'tool') : undefined
  assert.equal(tool?.kind === 'tool' && tool.result?.streaming, true)
  assert.match(tool?.kind === 'tool' ? tool.result?.detail ?? '' : '', /example.com/)
})

test('ingest updates live tool/call arguments without duplicating the card', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.ingest('s1', { type: 'turn/start', turn: 1, seq: 1, ts: 2 })
  view.ingest('s1', { type: 'step/start', turn: 1, step: 0, seq: 2, ts: 3 })
  view.ingest('s1', { type: 'tool/call', id: 'c1', name: 'db_update', arguments: '{', seq: 3, ts: 4 })
  view.ingest('s1', { type: 'tool/call', id: 'c1', name: 'db_update', arguments: '{"title":"hi"}', seq: 3, ts: 5 })
  view.ingest('s1', { type: 'tool/call', id: 'c1', name: 'db_update', arguments: '{"title":"hello"}', seq: 9, ts: 6 })
  const reply = view.get().nodes.find((node) => node.kind === 'reply')
  assert.equal(reply?.kind === 'reply' && reply.parts.filter((part) => part.kind === 'tool').length, 1)
  const tool = reply?.kind === 'reply' ? reply.parts.find((part) => part.kind === 'tool') : undefined
  assert.equal(tool?.kind === 'tool' && tool.name, 'db_update')
  assert.equal(tool?.kind === 'tool' && tool.arguments, '{"title":"hello"}')
})

test('ingest merges live content/edits on the same seq so later files are not dropped', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.ingest('s1', { type: 'turn/start', turn: 1, seq: 1, ts: 2 })
  view.ingest('s1', { type: 'user/message', text: '五页你好', kind: 'wake', seq: 2, ts: 3 })
  view.ingest('s1', {
    type: 'content/edits',
    turn: 1,
    seq: 4,
    ts: 4,
    files: [{ path: '/pages/p1', title: '你好', added: 1, removed: 0, jump_line: 1 }],
  })
  view.ingest('s1', {
    type: 'content/edits',
    turn: 1,
    seq: 4,
    ts: 5,
    files: [
      { path: '/pages/p1', title: '你好', added: 1, removed: 0, jump_line: 1 },
      { path: '/pages/p2', title: '你好', added: 1, removed: 0, jump_line: 1 },
      { path: '/pages/p3', title: '你好', added: 1, removed: 0, jump_line: 1 },
      { path: '/pages/p4', title: '你好', added: 1, removed: 0, jump_line: 1 },
      { path: '/pages/p5', title: '你好', added: 1, removed: 0, jump_line: 1 },
    ],
  })
  view.ingest('s1', { type: 'assistant/message', text: '好了', seq: 5, ts: 6 })
  view.ingest('s1', { type: 'turn/end', turn: 1, reason: 'complete', seq: 6, ts: 7 })
  const reply = view.get().nodes.find((node) => node.kind === 'reply')
  assert.equal(reply?.kind, 'reply')
  if (reply?.kind !== 'reply') return
  assert.equal(reply.contentEdits?.length, 5)
  assert.deepEqual(
    reply.contentEdits?.map((file) => file.path),
    ['/pages/p1', '/pages/p2', '/pages/p3', '/pages/p4', '/pages/p5'],
  )
})

test('load fetches full session turns and skips trajectory until ensureTrajectory', async () => {
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.includes('/api/agents/s1/trajectory')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          rows: [{ id: 'tr-4', seq: 4, turn: 0, step: null, depth: 0, type: 'assistant/message', summary: 'ab' }],
          hasMore: false,
          totalTurns: 1,
        }),
      } as Response
    }
    if (url.includes('/api/agents/s1?turns=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          events: [
            { type: 'session/open', version: 1, seq: 0, ts: 1 },
            { type: 'user/message', text: 'hi', seq: 1, ts: 2 },
            { type: 'assistant/chunk', text: 'a', seq: 2, ts: 3 },
            { type: 'assistant/chunk', text: 'b', seq: 3, ts: 4 },
            { type: 'assistant/message', text: 'ab', seq: 4, ts: 5 },
          ],
          hasMore: false,
          totalTurns: 1,
        }),
      } as Response
    }
    if (url.includes('/api/agents') && !url.includes('/s1')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('s1', { view: 'chat', wait: true })
  assert.equal(calls.some((url) => url.includes('turns=100')), true)
  assert.equal(calls.some((url) => url.includes('dispatched-usage')), false)
  assert.equal(calls.some((url) => url.includes('turns=all')), false)
  assert.equal(view.get().events.some((event) => event.type === 'assistant/chunk'), false)
  assert.equal(view.get().trajectory.length, 0)
  assert.equal(
    view.get().nodes.some(
      (node) =>
        node.kind === 'reply' &&
        node.parts.some((part) => part.kind === 'assistant' && part.text === 'ab'),
    ),
    true,
  )
  await view.ensureTrajectory()
  assert.equal(calls.some((url) => url.includes('/trajectory?turns=')), true)
  assert.equal(view.get().trajectory.length, 1)
  assert.equal(calls.some((url) => url.includes('turns=24')), false)
})

test('load applies inspector bind from GET session, not the list cache', async () => {
  mockFetch({
    '/api/agents/s1': () => ({
      id: 's1',
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
      hasMore: false,
      totalTurns: 0,
      config: {
        inspector: {
          tab: 'database:/tasks',
          opened: ['database:/pages', 'database:/tasks'],
          dbPaths: { 'database:/tasks': '/database/tasks' },
        },
      },
    }),
    '/api/agents': () => ({
      sessions: [{ id: 's1', title: 'A', eventCount: 1, updatedAt: 1 }],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  assert.equal(view.get().inspectorReady, false)
  await view.load('s1', { view: 'chat', wait: true })
  assert.equal(view.get().inspectorReady, true)
  assert.equal(view.get().sessionInspector?.tab, 'database:/tasks')
  assert.deepEqual(view.get().sessionInspector?.opened, ['database:/pages', 'database:/tasks'])
})

test('fetchEventDetail and fetchEventRequest hit fine-grained APIs', async () => {
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    calls.push(url)
    if (url.endsWith('/api/agents/s1/events/4/request')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          seq: 4,
          messages: [{ role: 'user', content: 'hi' }],
          toolsTokens: 42,
        }),
      } as Response
    }
    if (url.endsWith('/api/agents/s1/events/4')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          event: { type: 'assistant/message', text: 'ab', seq: 4, ts: 5 },
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  const event = await view.fetchEventDetail(4)
  assert.equal(event?.type, 'assistant/message')
  const request = await view.fetchEventRequest(4)
  assert.equal(request.messages[0]?.content, 'hi')
  assert.equal(request.toolsTokens, 42)
  assert.equal(calls.some((url) => url.includes('/events/4/request')), true)
})

test('load keeps previous chat visible until new session fetch resolves', async () => {
  let release!: (value: unknown) => void
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let emptyFetchStarted = false
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/agents/empty?turns=')) {
      emptyFetchStarted = true
      await gate
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'empty',
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/agents/busy?turns=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'busy',
          events: [
            { type: 'session/open', version: 1, seq: 0, ts: 1 },
            { type: 'user/message', text: 'hi', seq: 1, ts: 2 },
            { type: 'assistant/message', text: 'yo', seq: 2, ts: 3 },
          ],
          hasMore: false,
          totalTurns: 1,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('busy', { view: 'chat', wait: true })
  assert.equal(view.get().nodes.length > 0, true)
  const prevNodes = view.get().nodes.length

  // 切到空会话：网络返回前不闪空；仍立刻换 agentId 并开始拉取
  await view.load('empty', { view: 'chat' })
  assert.equal(view.get().agentId, 'empty')
  assert.equal(view.get().switchingSession, true)
  assert.equal(view.get().nodes.length, prevNodes)
  assert.equal(emptyFetchStarted, true)
  release(undefined)
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(view.get().agentId, 'empty')
  assert.equal(view.get().switchingSession, false)
  assert.equal(view.get().nodes.some((node) => node.kind === 'user'), false)
})

test('second load of same session hits memory cache without waiting on fetch', async () => {
  let fetches = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/agents/s1?turns=')) {
      fetches += 1
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          events: [
            { type: 'session/open', version: 1, seq: 0, ts: 1 },
            { type: 'user/message', text: 'hi', seq: 1, ts: 2 },
          ],
          hasMore: false,
          totalTurns: 1,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('s1', { view: 'chat', wait: true })
  await view.load('s1', { view: 'chat' })
  // 首次 + 后台 revalidate；同步路径已用缓存，nodes 立刻可用
  assert.equal(view.get().nodes.some((node) => node.kind === 'user'), true)
  assert.equal(fetches >= 1, true)
})

test('loadOlder prepends earlier turns', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/agents/s1/events?beforeSeq=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          events: [
            { type: 'user/message', text: 'old', seq: 1, ts: 1 },
            { type: 'assistant/message', text: 'old-a', seq: 2, ts: 2 },
          ],
          hasMore: false,
          totalTurns: 2,
        }),
      } as Response
    }
    if (url.includes('/api/agents/s1?turns=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's1',
          events: [
            { type: 'user/message', text: 'new', seq: 3, ts: 3 },
            { type: 'assistant/message', text: 'new-a', seq: 4, ts: 4 },
          ],
          hasMore: true,
          totalTurns: 2,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('s1', { view: 'chat', wait: true })
  assert.equal(view.get().hasMoreOlder, true)
  await view.loadOlder()
  const first = view.get().nodes[0]
  assert.equal(first?.kind, 'user')
  assert.equal(first && first.kind === 'user' ? first.text : undefined, 'old')
  assert.equal(view.get().hasMoreOlder, false)
})

test('deleteSession clears active session when list empty', async () => {
  const calls: Array<{ url: string; method?: string }> = []
  let sessions: Array<{ id: string; title: string; eventCount: number; updatedAt: number }> = [
    { id: 's1', title: 'ping', eventCount: 2, updatedAt: 1 },
  ]
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({ url, method })
    if (url.endsWith('/api/agents') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ sessions }) } as Response
    }
    if (url.includes('/api/agents/s1') && method === 'DELETE') {
      sessions = []
      return { ok: true, status: 200, json: async () => ({ ok: true, id: 's1' }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  await view.refreshSessions()
  assert.equal(view.get().sessions.length, 1)
  await view.deleteSession('s1')
  assert.equal(calls.some((call) => call.method === 'DELETE'), true)
  assert.equal(view.get().agentId, null)
  assert.equal(view.get().sessions.length, 0)
})

test('deleteSession removes from list before DELETE resolves', async () => {
  let resolveDelete!: (value: Response) => void
  const deleteGate = new Promise<Response>((resolve) => {
    resolveDelete = resolve
  })
  let sessions: Array<{ id: string; title: string; eventCount: number; updatedAt: number }> = [
    { id: 's1', title: 'a', eventCount: 1, updatedAt: 2 },
    { id: 's2', title: 'b', eventCount: 1, updatedAt: 1 },
  ]
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.endsWith('/api/agents') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ sessions }) } as Response
    }
    if (url.includes('/api/agents/s1') && method === 'DELETE') {
      return deleteGate
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  const pending = view.deleteSession('s1')
  assert.equal(view.get().sessions.map((row) => row.id).join(','), 's2')
  sessions = [{ id: 's2', title: 'b', eventCount: 1, updatedAt: 1 }]
  resolveDelete({ ok: true, status: 200, json: async () => ({ ok: true, id: 's1' }) } as Response)
  await pending
  assert.equal(view.get().sessions.map((row) => row.id).join(','), 's2')
})

test('ensureTrajectory keeps live index on chat route after new session navigate', async () => {
  let trajRows: Array<{ id: string; seq: number; turn: number; step: null; depth: number; type: string; summary: string }> = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/trajectory')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 's-new', rows: trajRows, hasMore: false, totalTurns: trajRows.length ? 1 : 0 }),
      } as Response
    }
    if (url.includes('/api/agents/s-new?turns=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's-new',
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s-new', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  await view.ensureTrajectory()
  assert.equal(view.get().view, 'chat')
  assert.equal(view.get().trajectory.length, 0)

  // 新建会话后 navigate(`/agents/${id}`) 会 applyRoute chat，不应关掉轨迹订阅
  await view.applyRoute({ kind: 'session', agentId: 's-new', view: 'chat' })
  assert.equal(view.get().view, 'chat')

  trajRows = [{ id: 'tr-1', seq: 1, turn: 0, step: null, depth: 0, type: 'user/message', summary: 'hi' }]
  view.ingest('s-new', { type: 'user/message', text: 'hi', seq: 1, ts: 2 })
  await new Promise((resolve) => setTimeout(resolve, 0))
  assert.equal(view.get().trajectory.length, 1)
  assert.equal(view.get().view, 'chat')
})

test('forkCurrent inserts the child into the sidebar list and forwards upToSeq', async () => {
  let postedBody: string | undefined
  let sessions: Array<{
    id: string
    title: string
    eventCount: number
    updatedAt: number
    type?: string
    mascot?: { shape: string; color: string }
  }> = [{ id: 's1', title: '第一个', eventCount: 2, updatedAt: 1 }]
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.endsWith('/api/agents') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ sessions }) } as Response
    }
    if (url.includes('/api/agents/s1/fork') && method === 'POST') {
      postedBody = typeof init?.body === 'string' ? init.body : undefined
      sessions = [
        { id: 's2', title: '第一个的副本', eventCount: 2, updatedAt: 9, mascot: { shape: 'circle', color: '#111' } },
        { id: 's1', title: '第一个', eventCount: 2, updatedAt: 1 },
      ]
      return {
        ok: true,
        status: 201,
        json: async () => ({
          id: 's2',
          title: '第一个的副本',
          parentId: 's1',
          type: 'chat',
          mascot: { shape: 'circle', color: '#111' },
        }),
      } as Response
    }
    if (url.includes('/api/agents/s2')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's2',
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
        }),
      } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.ingest('s1', { type: 'user/message', text: '第一条', kind: 'wake', seq: 1, ts: 2 })
  view.ingest('s1', { type: 'turn/start', turn: 1, seq: 2, ts: 3 })
  view.ingest('s1', { type: 'assistant/message', text: '回复一', seq: 3, ts: 4 })
  view.ingest('s1', { type: 'turn/end', turn: 1, reason: 'complete', seq: 4, ts: 5 })
  view.ingest('s1', { type: 'user/message', text: '第二条', kind: 'wake', seq: 5, ts: 6 })
  view.ingest('s1', { type: 'turn/start', turn: 2, seq: 6, ts: 7 })
  view.ingest('s1', { type: 'assistant/message', text: '回复二', seq: 7, ts: 8 })
  view.ingest('s1', { type: 'turn/end', turn: 2, reason: 'complete', seq: 8, ts: 9 })

  const replies = view.get().nodes.filter((node) => node.kind === 'reply')
  assert.equal(replies.length, 2)
  assert.equal(replies[0]?.lastSeq, 4)
  assert.equal(replies[1]?.lastSeq, 8)

  await view.refreshSessions()
  const childId = await view.forkCurrent({ upToSeq: replies[0]?.lastSeq })
  assert.equal(childId, 's2')
  assert.equal(postedBody, JSON.stringify({ upToSeq: 4 }))
  assert.equal(view.get().agentId, 's2')
  assert.equal(view.get().sessions.find((item) => item.id === 's2')?.title, '第一个的副本')
})

test('home cold-start picks latest chat; opening pages or data does not switch session', async () => {
  mockFetch({
    '/api/agents': () => ({
      sessions: [
        { id: 'old', title: 'old', eventCount: 1, updatedAt: 1 },
        { id: 'new', title: 'new', eventCount: 1, updatedAt: 9 },
      ],
    }),
    '/api/agents/new?turns=': () => ({
      id: 'new',
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
      hasMore: false,
      totalTurns: 0,
    }),
    '/api/agents/old?turns=': () => ({
      id: 'old',
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
      hasMore: false,
      totalTurns: 0,
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  await view.applyRoute({ kind: 'home' })
  assert.equal(view.get().agentId, 'new')
  await view.load('old', { view: 'chat', wait: true })
  assert.equal(view.get().agentId, 'old')
  await view.applyRoute({ kind: 'module', moduleId: 'database', path: '/database' })
  assert.equal(view.get().agentId, 'old')
  await view.applyRoute({
    kind: 'record',
    moduleId: 'database',
    path: '/database',
    collection: '/pages',
    recordId: 'p1',
  })
  assert.equal(view.get().agentId, 'old')
  await view.applyRoute({
    kind: 'collection-view',
    moduleId: 'database',
    path: '/database',
    collection: '/pages',
    viewId: 'mine',
  })
  assert.equal(view.get().agentId, 'old')
})

test('database cold-start binds latest session without loading turns until overlay', async () => {
  const calls = mockFetch({
    '/api/agents': () => ({
      sessions: [
        { id: 'old', title: 'old', eventCount: 1, updatedAt: 1 },
        { id: 'new', title: 'new', eventCount: 1, updatedAt: 9 },
      ],
    }),
    '/api/agents/new?turns=': () => ({
      id: 'new',
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
      hasMore: false,
      totalTurns: 0,
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  await view.applyRoute({ kind: 'module', moduleId: 'database', path: '/database' })
  assert.equal(view.get().agentId, 'new')
  assert.equal(calls.some((row) => row.url.includes('turns=')), false)
  await view.ensureSessionThread()
  assert.equal(calls.some((row) => row.url.includes('/api/agents/new?turns=')), true)
})

test('returning to chat home loads the bound session thread without a refresh', async () => {
  const calls = mockFetch({
    '/api/agents': () => ({
      sessions: [
        { id: 'old', title: 'old', eventCount: 1, updatedAt: 1 },
        { id: 'new', title: 'new', eventCount: 1, updatedAt: 9 },
      ],
    }),
    '/api/agents/new?turns=': () => ({
      id: 'new',
      events: [
        { type: 'session/open', version: 1, seq: 0, ts: 1 },
        { type: 'user/message', text: 'hello', seq: 1, ts: 2 },
      ],
      hasMore: false,
      totalTurns: 1,
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  await view.applyRoute({ kind: 'module', moduleId: 'database', path: '/database' })
  assert.equal(view.get().agentId, 'new')
  assert.equal(view.get().events.length, 0)
  assert.equal(calls.some((row) => row.url.includes('turns=')), false)
  await view.applyRoute({ kind: 'home' })
  assert.equal(calls.some((row) => row.url.includes('/api/agents/new?turns=')), true)
  assert.ok(view.get().events.length)
  assert.ok(view.get().nodes.some((node) => node.kind === 'user'))
})

test('same session route still loads turns after a session/open with no chat nodes', async () => {
  const calls = mockFetch({
    '/api/agents': () => ({
      sessions: [{ id: 'new', title: 'new', eventCount: 1, updatedAt: 9 }],
    }),
    '/api/agents/new?turns=': () => ({
      id: 'new',
      events: [
        { type: 'session/open', version: 1, seq: 0, ts: 1 },
        { type: 'user/message', text: 'hello', seq: 1, ts: 2 },
      ],
      hasMore: false,
      totalTurns: 1,
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  await view.applyRoute({ kind: 'module', moduleId: 'database', path: '/database' })
  view.ingest('new', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  assert.equal(view.get().agentId, 'new')
  assert.ok(view.get().events.length)
  assert.equal(view.get().nodes.length, 0)
  await view.applyRoute({ kind: 'session', agentId: 'new', view: 'chat' })
  assert.equal(calls.some((row) => row.url.includes('/api/agents/new?turns=')), true)
  assert.ok(view.get().nodes.some((node) => node.kind === 'user'))
})

test('missing session route does not surface 404 and opens the latest chat', async () => {
  const gone: string[] = []
  const onMissing = (event: Event) => {
    gone.push(String((event as CustomEvent<{ agentId?: string }>).detail?.agentId ?? ''))
  }
  window.addEventListener('biu:agent-missing', onMissing)
  mockFetch({
    '/api/agents': () => ({
      sessions: [{ id: 'new', title: 'new', eventCount: 1, updatedAt: 9 }],
    }),
    '/api/agents/new?turns=': () => ({
      id: 'new',
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
      hasMore: false,
      totalTurns: 0,
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const innerFetch = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (/\/api\/agents\/gone(\?|$)/.test(url)) {
      return { ok: false, status: 404, json: async () => ({}) } as Response
    }
    return innerFetch(input, init)
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  await view.load('gone', { view: 'chat', wait: true })
  window.removeEventListener('biu:agent-missing', onMissing)
  assert.equal(view.get().error, undefined)
  assert.equal(view.get().agentId, 'new')
  assert.deepEqual(gone, ['gone'])
})

test('sessions record routes do not switch the live session', async () => {
  mockFetch({
    '/api/agents': () => ({
      sessions: [
        { id: 'old', title: 'old', eventCount: 1, updatedAt: 1 },
        { id: 'new', title: 'new', eventCount: 1, updatedAt: 9 },
      ],
    }),
    '/api/agents/new?turns=': () => ({
      id: 'new',
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
      hasMore: false,
      totalTurns: 0,
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()
  await view.applyRoute({ kind: 'home' })
  assert.equal(view.get().agentId, 'new')
  await view.applyRoute({
    kind: 'record',
    moduleId: 'database',
    path: '/database',
    collection: '/agents',
    recordId: 'old',
  })
  assert.equal(view.get().agentId, 'new')
})

test('send wake paints the user bubble before the host roundtrip', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [{ id: 's1', title: 'a', eventCount: 1, updatedAt: 1 }] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
    '/api/agents/s1/messages': () => ({ agentId: 's1', text: 'ok', queued: true }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  await view.send('立刻出现')
  assert.equal(
    view.get().nodes.some((node) => node.kind === 'user' && node.text === '立刻出现'),
    true,
  )
  view.ingest('s1', { type: 'user/message', text: '立刻出现', kind: 'wake', seq: 2, ts: 9 })
  assert.equal(view.get().nodes.filter((node) => node.kind === 'user' && node.text === '立刻出现').length, 1)
})

test('busy send appears in the wake inbox before messages HTTP returns', async () => {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/messages')) {
      await new Promise(() => undefined)
    }
    if (url.includes('/api/agents')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.applyAgentState(hostState('s1', { revision: 1, state: 'working', step: 1 }))
  void view.send('排队这句话')
  await Promise.resolve()
  assert.equal(view.get().inbox.some((item) => item.kind === 'wake' && item.text === '排队这句话'), true)
  assert.equal(view.get().nodes.some((node) => node.kind === 'user' && node.text === '排队这句话'), false)
})

test('empty switching session still ingests the outgoing user bubble', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/agents/empty?turns=': () => new Promise(() => undefined),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('empty', { view: 'chat' })
  assert.equal(view.get().switchingSession, true)
  view.ingest('empty', { type: 'user/message', text: 'hello', seq: 1, ts: 2 })
  assert.equal(
    view.get().nodes.some((node) => node.kind === 'user' && node.text === 'hello'),
    true,
  )
})

test('未登录不请求会话和审批，登录后再拉', async () => {
  localStorage.removeItem('biu.account.token')
  const calls = mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(calls.length, 0, '官网未登录不应打工作台接口')
  localStorage.setItem('biu.account.token', 'tok')
  window.dispatchEvent(new Event('biu:account-token'))
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(calls.some((call) => call.url.includes('/api/agents')), true)
  assert.equal(calls.some((call) => call.url.includes('/api/approvals')), true)
  localStorage.removeItem('biu.account.token')
})

test('trajectory refresh collapses a burst and skips an unchanged index', async () => {
  const row = { id: 'tr-1', seq: 1, turn: 0, step: null, depth: 0, type: 'user/message', summary: 'hi' }
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let held = false
  let trajHits = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/trajectory')) {
      trajHits += 1
      if (held) await gate
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 's-new', rows: [row], hasMore: false, totalTurns: 1 }),
      } as Response
    }
    if (url.includes('/api/agents/s-new?turns=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's-new',
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/agents')) {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s-new', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  await view.ensureTrajectory()
  trajHits = 0
  held = true
  const burst = Promise.all(Array.from({ length: 8 }, () => view.refreshTrajectoryIndex()))
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(trajHits, 1)
  release()
  await burst
  assert.equal(trajHits, 1)
  assert.equal(view.get().trajectory.length, 1)

  let notes = 0
  const stop = view.subscribe(() => {
    notes += 1
  })
  await view.refreshTrajectoryIndex()
  assert.equal(trajHits, 2)
  assert.equal(notes, 0)
  stop()

  view.releaseTrajectory()
  await view.refreshTrajectoryIndex()
  assert.equal(trajHits, 2)
})

test('releaseTrajectory during in-flight ensureTrajectory does not leave trajectoryLoading stuck', async () => {
  const fetchGate: { resolve: (() => void) | null } = { resolve: null }
  let hits = 0
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/agents/s-race/trajectory')) {
      hits += 1
      if (hits === 1) {
        await new Promise<void>((resolve) => {
          fetchGate.resolve = resolve
        })
      }
      return {
        ok: true,
        json: async () => ({
          rows: [{ seq: 1, type: 'user/message', ts: 100, turn: 1, summary: 'hi' }],
          hasMore: false,
          totalTurns: 1,
        }),
      } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s-race', { type: 'session/open', version: 1, seq: 0, ts: 1 })

  // 1) In chat view: releaseTrajectory cancels in-flight fetch and resets trajectoryLoading so retry succeeds.
  const first = view.ensureTrajectory()
  assert.equal(view.get().trajectoryLoading, true)
  view.releaseTrajectory()
  assert.equal(view.get().trajectoryLoading, false)
  fetchGate.resolve?.()
  await first
  await view.ensureTrajectory()
  assert.equal(view.get().trajectoryLoading, false)
  assert.equal(view.get().trajectory.length, 1)

  // 2) In debug (trajectory) view: inspector calling releaseTrajectory must not abort the main trajectory fetch.
  hits = 0
  fetchGate.resolve = null
  view.setView('debug')
  assert.equal(view.get().trajectoryLoading, true)
  view.releaseTrajectory()
  ;(fetchGate.resolve as (() => void) | null)?.()
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(view.get().trajectoryLoading, false)
  assert.equal(view.get().trajectory.length, 1)
})

test('optimistic user/message with negative seq stays at the bottom after persisted events', async () => {
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s-opt', { type: 'session/open', version: 1, seq: 0, ts: 1000 })
  view.ingest('s-opt', { type: 'user/message', text: 'first', kind: 'wake', seq: 1, ts: 1001 })
  view.ingest('s-opt', { type: 'assistant/message', text: 'reply 1', seq: 2, ts: 1002 })
  view.ingest('s-opt', { type: 'user/message', text: 'new optimistic', kind: 'wake', seq: -Date.now(), ts: Date.now() })
  const events = view.get().events
  assert.equal(events.at(-1)?.type, 'user/message')
  assert.equal((events.at(-1) as { text?: string })?.text, 'new optimistic')
})

test('newSession binds cloud project atomically and refreshes list before load without dropping into ungrouped', async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = []
  let sessions: Array<{
    id: string
    title: string
    eventCount: number
    updatedAt: number
    project?: { name: string; path: string; boundAt: number }
  }> = [{ id: 's-old', title: '旧会话', eventCount: 1, updatedAt: 1 }]

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method, url, body })
    if (url.endsWith('/api/agents') && method === 'POST') {
      const bound = { name: 'hello', path: '/workspace/hello', boundAt: 99 }
      sessions = [{ id: 's-proj', title: '新代理', eventCount: 1, updatedAt: 100, project: bound }, ...sessions]
      return { ok: true, status: 201, json: async () => ({ id: 's-proj', project: bound }) } as Response
    }
    if (url.endsWith('/api/agents') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ sessions }) } as Response
    }
    if (url.includes('/api/agents/s-proj?turns=')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 's-proj',
          project: { name: 'hello', path: '/workspace/hello', boundAt: 99 },
          events: [{ type: 'session/open', version: 1, seq: 0, ts: 100 }],
          hasMore: false,
          totalTurns: 0,
        }),
      } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  const id = await view.newSession({ projectPath: '/workspace/hello', createProject: true })
  assert.equal(id, 's-proj')
  assert.equal(view.get().agentId, 's-proj')
  assert.equal(view.get().project?.path, '/workspace/hello')
  assert.equal(view.get().sessions.find((s) => s.id === 's-proj')?.project?.path, '/workspace/hello')
  const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/api/agents'))
  assert.deepEqual(post?.body, { projectPath: '/workspace/hello', createProject: true })
  assert.equal(calls.some((c) => c.method === 'PUT' && c.url.includes('/project')), false)
})

test('newSession rolls back newly created session if legacy PUT project bind fails', async () => {
  const calls: Array<{ method: string; url: string; body?: unknown }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method, url, body })
    if (url.endsWith('/api/agents') && method === 'POST') {
      // Simulate older server that ignores projectPath on POST
      return { ok: true, status: 201, json: async () => ({ id: 's-orphan' }) } as Response
    }
    if (url.endsWith('/api/agents/s-orphan/project') && method === 'PUT') {
      return { ok: false, status: 400, json: async () => ({ error: 'invalid cloud path' }) } as Response
    }
    if (url.endsWith('/api/agents/s-orphan') && method === 'DELETE') {
      return { ok: true, status: 200, json: async () => ({ ok: true }) } as Response
    }
    if (url.endsWith('/api/agents') && method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ sessions: [] }) } as Response
    }
    if (url.includes('/api/approvals')) {
      return { ok: true, status: 200, json: async () => ({ mode: 'auto', pending: [] }) } as Response
    }
    return { ok: false, status: 404, json: async () => ({}) } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await assert.rejects(
    () => view.newSession({ projectPath: '/workspace/hello', createProject: true }),
    /invalid cloud path/,
  )
  assert.equal(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/api/agents/s-orphan')), true)
})

test('ingest ignores assistant/chunk events from other sessions without refetching /api/agents', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [{ id: 's-active', title: 'Active' }] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  const fiber = await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s-active', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  assert.equal(view.get().agentId, 's-active')
  // Wait for any timers queued by prior tests/boot (80ms detail bump + 200ms refresh debounce) to drain
  await new Promise((resolve) => setTimeout(resolve, 350))

  let refreshCalls = 0
  const origRefresh = view.refreshSessions.bind(view)
  view.refreshSessions = (async (opts) => {
    refreshCalls += 1
    return origRefresh(opts)
  }) as typeof view.refreshSessions

  for (let i = 0; i < 20; i += 1) {
    view.ingest('s-other', { type: 'assistant/chunk', seq: i, ts: Date.now(), text: 'tok' })
  }
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(refreshCalls, 0)
  await fiber.dispose()
})

test('ingest streams partial tool/call previews and seamlessly promotes authoritative tool/call without duplicating assistant text', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [{ id: 's-tool', title: 'Tool' }] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  const fiber = await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s-tool', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.ingest('s-tool', { type: 'turn/start', turn: 1, seq: 1, ts: 2 })
  view.ingest('s-tool', { type: 'user/message', text: 'write doc', kind: 'wake', seq: 2, ts: 3 })
  view.ingest('s-tool', { type: 'step/start', turn: 1, step: 0, seq: 3, ts: 4 })
  view.ingest('s-tool', { type: 'assistant/chunk', text: '好的，我来写入', seq: 4, ts: 5 })
  view.ingest('s-tool', {
    type: 'tool/call',
    id: 'c-1',
    name: 'db_content',
    arguments: '{"path":"/pages/1","value":"# 标题',
    partial: true,
    seq: -1,
    ts: 6,
  })
  await new Promise((resolve) => setTimeout(resolve, 30))

  let reply = view.get().nodes.find((n) => n.kind === 'reply')
  assert.ok(reply && reply.kind === 'reply')
  let toolParts = reply.parts.filter((p) => p.kind === 'tool')
  assert.equal(toolParts.length, 1)
  assert.equal(toolParts[0]!.streaming, true)
  assert.equal(toolParts[0]!.arguments, '{"path":"/pages/1","value":"# 标题')

  // 后续参数增量原地更新
  view.ingest('s-tool', {
    type: 'tool/call',
    id: 'c-1',
    name: 'db_content',
    arguments: '{"path":"/pages/1","value":"# 标题\\n正文"}',
    partial: true,
    seq: -1,
    ts: 7,
  })
  await new Promise((resolve) => setTimeout(resolve, 30))
  reply = view.get().nodes.find((n) => n.kind === 'reply')
  assert.ok(reply && reply.kind === 'reply')
  toolParts = reply.parts.filter((p) => p.kind === 'tool')
  assert.equal(toolParts.length, 1)
  assert.equal(toolParts[0]!.arguments, '{"path":"/pages/1","value":"# 标题\\n正文"}')

  // 权威 assistant/message 与 tool/call 到达：无重复文字气泡、工具卡片晋升为非 streaming
  view.ingest('s-tool', {
    type: 'assistant/message',
    text: '好的，我来写入',
    tool_calls: [{ id: 'c-1', name: 'db_content', arguments: '{"path":"/pages/1","value":"# 标题\\n正文"}' }],
    seq: 5,
    ts: 8,
  })
  view.ingest('s-tool', {
    type: 'tool/call',
    id: 'c-1',
    name: 'db_content',
    arguments: '{"path":"/pages/1","value":"# 标题\\n正文"}',
    seq: 6,
    ts: 9,
  })

  reply = view.get().nodes.find((n) => n.kind === 'reply')
  assert.ok(reply && reply.kind === 'reply')
  const assistantParts = reply.parts.filter((p) => p.kind === 'assistant')
  assert.equal(assistantParts.length, 1)
  assert.equal(assistantParts[0]!.text, '好的，我来写入')
  assert.equal(assistantParts[0]!.streaming, false)
  toolParts = reply.parts.filter((p) => p.kind === 'tool')
  assert.equal(toolParts.length, 1)
  assert.equal(Boolean(toolParts[0]!.streaming), false)
  const storedCall = view.get().events.find((e) => e.type === 'tool/call' && e.id === 'c-1')
  assert.equal(storedCall?.seq, 6)
  assert.equal(storedCall?.type === 'tool/call' ? storedCall.partial : undefined, undefined)

  // 中途取消/结束时清理残留的 partial 预览工具调用
  view.ingest('s-tool', {
    type: 'tool/call',
    id: 'c-orphan',
    name: 'bash',
    arguments: '{"command":"ls',
    partial: true,
    seq: -2,
    ts: 10,
  })
  view.ingest('s-tool', { type: 'turn/end', turn: 1, reason: 'cancelled', seq: 7, ts: 11 })
  assert.equal(view.get().events.some((e) => e.type === 'tool/call' && e.id === 'c-orphan'), false)
  await fiber.dispose()
})

test('ingest does not trigger refreshSessions on chunks or partial tool calls while switchingSession is true', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [{ id: 's-switch', title: 'Switch' }] }),
    '/api/agents/s-switch?turns=': () => new Promise(() => undefined),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  const fiber = await ctx.plugin(sessionView)
  try {
    const view = ctx.sessionView as SessionViewService
    await new Promise((resolve) => setTimeout(resolve, 50))
    await view.load('s-switch', { view: 'chat' })
    assert.equal(view.get().switchingSession, true)

    let refreshCalls = 0
    const origRefresh = view.refreshSessions.bind(view)
    view.refreshSessions = (async (opts) => {
      refreshCalls += 1
      return origRefresh(opts)
    }) as typeof view.refreshSessions

    for (let i = 0; i < 15; i += 1) {
      view.ingest('s-switch', { type: 'assistant/chunk', seq: i + 1, ts: Date.now(), text: 'tok' })
      view.ingest('s-switch', {
        type: 'tool/call',
        id: 'tc-1',
        name: 'fs_read',
        arguments: '{"path":"a"}',
        partial: true,
        seq: -(i + 1),
        ts: Date.now(),
      })
    }
    await new Promise((resolve) => setTimeout(resolve, 260))
    assert.equal(refreshCalls, 0)
  } finally {
    await fiber.dispose()
  }
})

test('ingest suppresses GET /api/agents refresh storm for intermediate step/tool/message events and self-emitted fsdb:change', async () => {
  const prevToken = localStorage.getItem('biu.account.token')
  localStorage.setItem('biu.account.token', 'tok-test')
  mockFetch({
    '/api/agents': () => ({ sessions: [{ id: 's-active', title: 'Active' }, { id: 's-bg', title: 'Bg' }] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  const fiber = await ctx.plugin(sessionView)
  try {
    const view = ctx.sessionView as SessionViewService
    view.ingest('s-active', { type: 'session/open', version: 1, seq: 0, ts: 1 })
    await new Promise((resolve) => setTimeout(resolve, 350))

    const refreshCalls: Array<{ refresh?: boolean } | undefined> = []
    const origRefresh = view.refreshSessions.bind(view)
    view.refreshSessions = (async (opts) => {
      refreshCalls.push(opts)
      return origRefresh(opts)
    }) as typeof view.refreshSessions

    // Intermediate events for both active and background sessions must NOT schedule GET /api/agents
    view.ingest('s-active', { type: 'system/prompt', text: 'sys', seq: 1, ts: 2 })
    view.ingest('s-active', { type: 'step/start', turn: 1, step: 0, seq: 2, ts: 3 })
    view.ingest('s-active', { type: 'tool/call', id: 'c1', name: 'fs_read', arguments: '{}', seq: 3, ts: 4 })
    view.ingest('s-active', { type: 'tool/result', id: 'c1', name: 'fs_read', ok: true, detail: 'ok', seq: 4, ts: 5 })
    view.ingest('s-active', { type: 'assistant/message', text: 'done', seq: 5, ts: 6 })
    view.ingest('s-active', { type: 'step/end', turn: 1, step: 0, seq: 6, ts: 7 })
    view.ingest('s-bg', { type: 'system/prompt', text: 'sys', seq: 1, ts: 2 })
    view.ingest('s-bg', { type: 'step/start', turn: 1, step: 0, seq: 2, ts: 3 })
    view.ingest('s-bg', { type: 'tool/call', id: 'c2', name: 'fs_read', arguments: '{}', seq: 3, ts: 4 })
    view.ingest('s-bg', { type: 'tool/result', id: 'c2', name: 'fs_read', ok: true, detail: 'ok', seq: 4, ts: 5 })
    view.ingest('s-bg', { type: 'assistant/message', text: 'bg done', seq: 5, ts: 6 })
    view.ingest('s-bg', { type: 'step/end', turn: 1, step: 0, seq: 6, ts: 7 })

    await new Promise((resolve) => setTimeout(resolve, 260))
    assert.equal(refreshCalls.length, 0)

    // user/message + turn/end trigger only a single debounced non-forced refresh (no self-amplified { refresh: true })
    view.ingest('s-active', { type: 'user/message', text: 'hi', seq: 7, ts: 8 })
    view.ingest('s-active', { type: 'turn/end', turn: 1, reason: 'complete', seq: 8, ts: 9 })
    await new Promise((resolve) => setTimeout(resolve, 300))
    assert.equal(refreshCalls.length, 1)
    assert.equal(refreshCalls[0]?.refresh, undefined)

    // External fsdb:change for /agents still triggers a forced refresh
    window.dispatchEvent(new CustomEvent('fsdb:change', { detail: { scope: 'records', path: '/agents' } }))
    await new Promise((resolve) => setTimeout(resolve, 260))
    assert.equal(refreshCalls.length, 2)
    assert.equal(refreshCalls[1]?.refresh, true)
  } finally {
    await fiber.dispose()
    if (prevToken === null) localStorage.removeItem('biu.account.token')
    else localStorage.setItem('biu.account.token', prevToken)
  }
})

test('sessionsEqual short-circuits undefined/same-reference inspector and goal without JSON.stringify', async () => {
  const { sessionsEqual } = await import('./session-state-helpers.ts')
  const origStringify = JSON.stringify
  let stringifyCalls = 0
  JSON.stringify = ((...args: Parameters<typeof JSON.stringify>) => {
    stringifyCalls += 1
    return origStringify(...args)
  }) as typeof JSON.stringify
  try {
    const sharedInspector = { kind: 'db', path: '/pages' } as unknown as SessionListItem['inspector']
    const sharedGoal = { status: 'pursuing', text: 'ship it' } as unknown as SessionListItem['goal']
    const a: SessionListItem[] = [
      { id: 's1', title: 'A', eventCount: 1, updatedAt: 10 },
      { id: 's2', title: 'B', eventCount: 2, updatedAt: 20, inspector: sharedInspector, goal: sharedGoal },
    ]
    const b: SessionListItem[] = [
      { id: 's1', title: 'A', eventCount: 1, updatedAt: 10 },
      { id: 's2', title: 'B', eventCount: 2, updatedAt: 20, inspector: sharedInspector, goal: sharedGoal },
    ]
    assert.equal(sessionsEqual(a, b), true)
    assert.equal(stringifyCalls, 0)

    const c: SessionListItem[] = [
      { id: 's1', title: 'A', eventCount: 1, updatedAt: 10, inspector: sharedInspector },
      { id: 's2', title: 'B', eventCount: 2, updatedAt: 20, inspector: sharedInspector, goal: sharedGoal },
    ]
    assert.equal(sessionsEqual(a, c), false)
    assert.equal(stringifyCalls, 0)
  } finally {
    JSON.stringify = origStringify
  }
})

test('revalidate and onSocketReconnect send afterSeq and merge incremental deltas with full-payload fallback', async () => {
  const seenUrls: string[] = []
  let mode: 'delta' | 'empty-delta' | 'legacy-full' = 'delta'
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    seenUrls.push(url)
    let body: unknown = {}
    if (url.includes('/api/agents/s-inc?turns=')) {
      if (!url.includes('afterSeq=')) {
        body = {
          id: 's-inc',
          busy: false,
          events: [
            { type: 'session/open', version: 1, seq: 0, ts: 1 },
            { type: 'user/message', text: 'first', seq: 1, ts: 2 },
            { type: 'assistant/message', text: 'reply-1', seq: 2, ts: 3 },
          ],
          hasMore: false,
          totalTurns: 1,
          totalEvents: 3,
        }
      } else if (mode === 'delta') {
        body = {
          id: 's-inc',
          busy: false,
          incremental: true,
          afterSeq: 2,
          events: [
            { type: 'user/message', text: 'second', seq: 3, ts: 4 },
            { type: 'assistant/message', text: 'reply-2', seq: 4, ts: 5 },
          ],
          totalTurns: 2,
          totalEvents: 5,
        }
      } else if (mode === 'empty-delta') {
        body = {
          id: 's-inc',
          busy: false,
          incremental: true,
          afterSeq: 4,
          events: [],
          totalTurns: 2,
          totalEvents: 5,
        }
      } else {
        body = {
          id: 's-inc',
          busy: false,
          events: [
            { type: 'session/open', version: 1, seq: 0, ts: 1 },
            { type: 'user/message', text: 'first', seq: 1, ts: 2 },
            { type: 'assistant/message', text: 'reply-1', seq: 2, ts: 3 },
            { type: 'user/message', text: 'second', seq: 3, ts: 4 },
            { type: 'assistant/message', text: 'reply-2', seq: 4, ts: 5 },
            { type: 'user/message', text: 'third', seq: 5, ts: 6 },
          ],
          hasMore: false,
          totalTurns: 3,
          totalEvents: 6,
        }
      }
    } else if (url.includes('/api/agents')) {
      body = {
        sessions: [{ id: 's-inc', title: 'inc', busy: false, eventCount: 4, updatedAt: 4 }],
      }
    } else if (url.includes('/api/approvals')) {
      body = { mode: 'auto', pending: [] }
    }
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as Response
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('s-inc', { wait: true })
  assert.equal(view.get().events.length, 3)

  // 1. Incremental catch-up on reconnect with afterSeq=2
  mode = 'delta'
  view.onSocketReconnect()
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(seenUrls.some((u) => u.includes('afterSeq=2')), `expected afterSeq=2 in ${JSON.stringify(seenUrls)}`)
  assert.equal(view.get().events.length, 5)
  assert.equal(view.get().events.at(-1)?.seq, 4)

  // 2. Empty incremental delta preserves exact nodes array reference (zero re-projection)
  const prevNodes = view.get().nodes
  mode = 'empty-delta'
  view.onSocketReconnect()
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(seenUrls.some((u) => u.includes('afterSeq=4')))
  assert.equal(view.get().nodes, prevNodes)

  // 3. Legacy backend ignoring afterSeq gracefully falls back to full payload
  mode = 'legacy-full'
  view.onSocketReconnect()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(view.get().events.length, 6)
  assert.equal(view.get().events.at(-1)?.seq, 5)
})

test('sending a message with pasted image replaces optimistic user/message even when server appends <pick> tag, keeping reply below user', async () => {
  mockFetch({
    '/api/agents/s-img/messages': () => ({ agentId: 's-img', queued: true, inbox: [] }),
    '/api/agents/s-img': () => ({
      id: 's-img',
      busy: false,
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
    }),
    '/api/agents': () => ({
      sessions: [{ id: 's-img', title: 'img', busy: false, eventCount: 1, updatedAt: 1 }],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('s-img', { wait: true })

  await view.send('你过一遍标签为pr的，谢谢', 'wake', [], [
    { name: 'shot.png', mime: 'image/png', url: 'data:image/png;base64,AAAA' },
  ])
  // Optimistic user/message (seq < 0) is painted immediately
  assert.equal(view.get().events.filter((e) => e.type === 'user/message').length, 1)
  assert.ok((view.get().events.find((e) => e.type === 'user/message')?.seq ?? 0) < 0)

  // Server persists user/message with appended pasted-image <pick> line + positive seq
  const serverText =
    '你过一遍标签为pr的，谢谢\n<pick>{"kind":"file","id":"file:paste:shot.png","label":"shot.png","title":"shot.png","path":"/tmp/shot.png"}</pick>'
  view.ingest('s-img', { type: 'turn/start', turn: 1, seq: 1, ts: 100 })
  view.ingest('s-img', {
    type: 'user/message',
    text: serverText,
    kind: 'wake',
    images: [{ name: 'shot.png', mime: 'image/png', url: '/api/agents/s-img/artifacts/shot.png' }],
    seq: 2,
    ts: 101,
  })
  view.ingest('s-img', { type: 'step/start', turn: 1, step: 0, seq: 3, ts: 102 })
  view.ingest('s-img', { type: 'assistant/chunk', text: '先查 PR 表', seq: -1_000_001, ts: 103 })
  view.flushPendingStreamEvents()
  view.ingest('s-img', {
    type: 'assistant/message',
    text: '先查 PR 表',
    tool_calls: [{ id: 'c1', name: 'db_list', arguments: '{}' }],
    seq: 4,
    ts: 104,
  })
  view.ingest('s-img', { type: 'tool/call', id: 'c1', name: 'db_list', arguments: '{}', seq: 5, ts: 105 })
  view.ingest('s-img', { type: 'tool/result', id: 'c1', name: 'db_list', ok: true, detail: '20 条', seq: 6, ts: 106 })
  view.ingest('s-img', { type: 'step/end', turn: 1, step: 0, seq: 7, ts: 107 })
  view.ingest('s-img', { type: 'step/start', turn: 1, step: 1, seq: 8, ts: 108 })
  view.ingest('s-img', { type: 'assistant/chunk', text: 'PR 表共 92 条', seq: -1_000_002, ts: 109 })
  view.flushPendingStreamEvents()

  // Optimistic user/message must be gone; only 1 user node followed by 1 reply node
  const userEvents = view.get().events.filter((e) => e.type === 'user/message')
  assert.equal(userEvents.length, 1)
  assert.equal(userEvents[0]?.seq, 2)

  const nodes = view.get().nodes
  assert.deepEqual(
    nodes.map((n) => n.kind),
    ['user', 'reply'],
  )
  const reply = nodes[1]
  assert.equal(reply?.kind, 'reply')
  // Step 1's transient chunk must NOT glue onto Step 2's streaming chunk
  const assistantTexts = reply.parts.filter((p) => p.kind === 'assistant').map((p) => p.text)
  assert.deepEqual(assistantTexts, ['先查 PR 表', 'PR 表共 92 条'])
  assert.equal(reply.parts.filter((p) => p.kind === 'tool').length, 1)
})

test('image-only optimistic message ("（图片）") is replaced when server sends <pick>-only user/message, and transient chunks drop when partial tool/call interleaves', async () => {
  mockFetch({
    '/api/agents/s-img2/messages': () => ({ agentId: 's-img2', queued: true, inbox: [] }),
    '/api/agents/s-img2': () => ({
      id: 's-img2',
      busy: false,
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
    }),
    '/api/agents': () => ({
      sessions: [{ id: 's-img2', title: 'img2', busy: false, eventCount: 1, updatedAt: 1 }],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('s-img2', { wait: true })

  await view.send('', 'wake', [], [
    { name: 'only.png', mime: 'image/png', url: 'data:image/png;base64,AAAA' },
  ])
  view.ingest('s-img2', { type: 'turn/start', turn: 1, seq: 1, ts: 100 })
  view.ingest('s-img2', {
    type: 'user/message',
    text: '<pick>{"kind":"file","id":"file:paste:only.png","label":"only.png","title":"only.png","path":"/tmp/only.png"}</pick>',
    kind: 'wake',
    images: [{ name: 'only.png', mime: 'image/png', url: '/api/agents/s-img2/artifacts/only.png' }],
    seq: 2,
    ts: 101,
  })
  view.ingest('s-img2', { type: 'step/start', turn: 1, step: 0, seq: 3, ts: 102 })
  view.ingest('s-img2', { type: 'assistant/chunk', text: '正在调用工具', seq: -1_000_001, ts: 103 })
  view.ingest('s-img2', { type: 'tool/call', id: 'c1', name: 'db_list', arguments: '{', partial: true, seq: -1, ts: 104 })
  view.flushPendingStreamEvents()
  // assistant/message arrives while partial tool/call sits at tail after the transient chunk
  view.ingest('s-img2', {
    type: 'assistant/message',
    text: '正在调用工具',
    tool_calls: [{ id: 'c1', name: 'db_list', arguments: '{}' }],
    seq: 4,
    ts: 105,
  })

  assert.equal(view.get().events.filter((e) => e.type === 'user/message').length, 1)
  assert.equal(view.get().events.some((e) => e.type === 'assistant/chunk' && e.seq < 0), false)
  assert.deepEqual(
    view.get().nodes.map((n) => n.kind),
    ['user', 'reply'],
  )
})

test('applyAgentState updates session runtime and acp immediately in memory from Host engine snapshot', async () => {
  mockFetch({
    '/api/agents': () => ({
      sessions: [{ id: 's-opt', title: 'opt', eventCount: 0, updatedAt: 1, agentState: hostState('s-opt', { revision: 1 }) }],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions()

  view.applyAgentState(
    hostState('s-opt', {
      revision: 2,
      state: 'idle',
      engine: { kind: 'acp', acp: { preset: 'agy', command: 'agy', args: ['acp'] } },
    }),
  )
  assert.equal(view.get().sessions[0]?.runtime, 'acp')
  assert.equal(view.get().sessions[0]?.acp?.preset, 'agy')

  view.applyAgentState(
    hostState('s-opt', {
      revision: 3,
      state: 'idle',
      engine: { kind: 'native' },
    }),
  )
  assert.equal(view.get().sessions[0]?.runtime, 'native')
  assert.equal(view.get().sessions[0]?.acp, undefined)
})

test('orphan negative-seq reasoning chunk never sticks below later completed turns or swallows new user messages', async () => {
  mockFetch({
    '/api/agents/s-think-stick/messages': () => ({ agentId: 's-think-stick', queued: true, inbox: [] }),
    '/api/agents/s-think-stick': () => ({
      id: 's-think-stick',
      busy: false,
      events: [{ type: 'session/open', version: 1, seq: 0, ts: 1 }],
    }),
    '/api/agents': () => ({
      sessions: [{ id: 's-think-stick', title: 'think', busy: false, eventCount: 1, updatedAt: 1 }],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('s-think-stick', { wait: true })

  // Turn 1 (goal continuation): browser only received a negative-seq reasoning delta before assistant/message + turn/end
  view.ingest('s-think-stick', { type: 'turn/start', turn: 1, seq: 1, ts: 100 })
  view.ingest('s-think-stick', { type: 'user/message', text: '继续', kind: 'wake', seq: 2, ts: 101 })
  view.ingest('s-think-stick', { type: 'step/start', turn: 1, step: 0, seq: 3, ts: 102 })
  view.ingest('s-think-stick', {
    type: 'assistant/chunk',
    channel: 'reasoning',
    text: '陈旧的思考内容',
    seq: -1_000_001,
    ts: 103,
  })
  view.flushPendingStreamEvents()
  view.ingest('s-think-stick', { type: 'assistant/message', text: '目标已推进', seq: 4, ts: 104 })
  view.ingest('s-think-stick', { type: 'step/end', turn: 1, step: 0, seq: 5, ts: 105 })
  view.ingest('s-think-stick', { type: 'turn/end', turn: 1, reason: 'complete', seq: 6, ts: 106 })

  // Turn 1's transient negative-seq reasoning must be dropped; no negative-seq events left
  assert.equal(view.get().events.some((e) => e.seq < 0), false)

  // Turn 2 (#9): persisted positive-seq reasoning + subsequent negative delta + reply + turn/end
  view.ingest('s-think-stick', { type: 'turn/start', turn: 2, seq: 7, ts: 200 })
  view.ingest('s-think-stick', { type: 'user/message', text: '继续排查', kind: 'wake', seq: 8, ts: 201 })
  view.ingest('s-think-stick', { type: 'step/start', turn: 2, step: 0, seq: 9, ts: 202 })
  view.ingest('s-think-stick', { type: 'assistant/chunk', channel: 'reasoning', text: '先查', seq: 10, ts: 203 })
  view.ingest('s-think-stick', { type: 'assistant/chunk', channel: 'reasoning', text: '日志', seq: -1_000_002, ts: 204 })
  view.flushPendingStreamEvents()
  view.ingest('s-think-stick', { type: 'assistant/message', text: '排查完成', seq: 11, ts: 205 })
  view.ingest('s-think-stick', { type: 'step/end', turn: 2, step: 0, seq: 12, ts: 206 })
  view.ingest('s-think-stick', { type: 'turn/end', turn: 2, reason: 'complete', seq: 13, ts: 207 })

  // Turn 2's persisted reasoning (seq=10) stays inside Turn 2's finished reply with streaming=false
  const afterTurn2Nodes = view.get().nodes
  assert.deepEqual(
    afterTurn2Nodes.map((n) => n.kind),
    ['user', 'reply', 'user', 'reply'],
  )
  const turn2Reply = afterTurn2Nodes[3]!
  assert.equal(turn2Reply.kind, 'reply')
  if (turn2Reply.kind === 'reply') {
    assert.equal(turn2Reply.finished, true)
    assert.equal(turn2Reply.streaming, false)
    assert.deepEqual(
      turn2Reply.parts.map((p) => p.kind),
      ['think', 'assistant'],
    )
    assert.equal(turn2Reply.parts[0]?.kind === 'think' && turn2Reply.parts[0].text, '先查日志')
    assert.equal(turn2Reply.parts[0]?.kind === 'think' && turn2Reply.parts[0].streaming, false)
  }

  // Simulate a late stray negative reasoning chunk arriving after Turn 2 ended, then user sends a new message
  view.ingest('s-think-stick', {
    type: 'assistant/chunk',
    channel: 'reasoning',
    text: '迟到的孤儿思考',
    seq: -1_000_003,
    ts: 250,
  })
  view.flushPendingStreamEvents()
  // Even before user sends, the finished Turn 2 reply must NOT be mutated/re-opened by patchStreamingNodes
  const nodesWithStray = view.get().nodes
  assert.equal(nodesWithStray[3]?.kind === 'reply' && nodesWithStray[3].finished, true)

  // Now user sends a new message -> stray negative-seq chunk must be purged and NOT swallow the new turn
  await view.send('为什么下面的思考不消失')
  view.ingest('s-think-stick', { type: 'turn/start', turn: 3, seq: 14, ts: 300 })
  view.ingest('s-think-stick', { type: 'user/message', text: '为什么下面的思考不消失', kind: 'wake', seq: 15, ts: 301 })
  view.ingest('s-think-stick', { type: 'step/start', turn: 3, step: 0, seq: 16, ts: 302 })
  view.ingest('s-think-stick', { type: 'assistant/chunk', channel: 'reasoning', text: '新一轮思考', seq: 17, ts: 303 })
  view.ingest('s-think-stick', { type: 'assistant/chunk', text: '已定位原因', seq: -1_000_004, ts: 304 })
  view.flushPendingStreamEvents()

  const finalNodes = view.get().nodes
  assert.deepEqual(
    finalNodes.map((n) => n.kind),
    ['user', 'reply', 'user', 'reply', 'user', 'reply'],
  )
  const turn3Reply = finalNodes[5]!
  assert.equal(turn3Reply.kind, 'reply')
  if (turn3Reply.kind === 'reply') {
    const thinkPart = turn3Reply.parts.find((p) => p.kind === 'think')
    assert.equal(thinkPart?.kind === 'think' && thinkPart.text, '新一轮思考')
    assert.equal(thinkPart?.kind === 'think' && thinkPart.text.includes('迟到的孤儿思考'), false)
    assert.equal(thinkPart?.kind === 'think' && thinkPart.text.includes('陈旧的思考内容'), false)
  }
})

test('afterSeq incremental sync upgrades dirtySeq reasoning chunks without duplication and prunes stale idle transients', async () => {
  let stage: 'initial' | 'reconnect_grown' | 'idle_empty' = 'initial'
  const calls = mockFetch({
    '/api/agents/s-inc-think': () => {
      if (stage === 'initial') {
        return {
          id: 's-inc-think',
          agentState: hostState('s-inc-think', { revision: 1, state: 'working' }),
          events: [
            { type: 'session/open', version: 1, seq: 0, ts: 1 },
            { type: 'turn/start', turn: 1, seq: 1, ts: 10 },
            { type: 'user/message', text: 'hello', kind: 'wake', seq: 2, ts: 11 },
            { type: 'step/start', turn: 1, step: 0, seq: 3, ts: 12 },
          ],
        }
      }
      if (stage === 'reconnect_grown') {
        return {
          id: 's-inc-think',
          agentState: hostState('s-inc-think', { revision: 2, state: 'idle' }),
          incremental: true,
          afterSeq: 3,
          events: [
            { type: 'assistant/chunk', channel: 'reasoning', text: '完整思考内容', seq: 4, ts: 30 },
            { type: 'assistant/message', text: '完整回答', seq: 5, ts: 31 },
            { type: 'step/end', turn: 1, step: 0, seq: 6, ts: 32 },
            { type: 'turn/end', turn: 1, reason: 'complete', seq: 7, ts: 33 },
          ],
        }
      }
      return {
        id: 's-inc-think',
        agentState: hostState('s-inc-think', { revision: 2, state: 'idle' }),
        incremental: true,
        afterSeq: 7,
        events: [],
      }
    },
    '/api/agents': () => ({
      sessions: [{ id: 's-inc-think', title: 'inc', busy: false, eventCount: 4, updatedAt: 1 }],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.load('s-inc-think', { wait: true })

  // Mid-stream WS received partial persisted reasoning chunk seq=4
  view.ingest('s-inc-think', { type: 'assistant/chunk', channel: 'reasoning', text: '完整', seq: 4, ts: 20 })
  view.flushPendingStreamEvents()

  // Reconnect triggers incremental sync with >2 events (hits mergeIncrementalSessionEvents fast path)
  stage = 'reconnect_grown'
  await view.load('s-inc-think', { wait: true })
  assert.equal(calls.some((c) => c.url.includes('/api/agents/s-inc-think') && c.url.includes('afterSeq=3')), true)

  const eventsAfterReconnect = view.get().events
  const reasoningEvents = eventsAfterReconnect.filter(
    (e) => e.type === 'assistant/chunk' && e.channel === 'reasoning',
  )
  assert.equal(reasoningEvents.length, 1)
  assert.equal(reasoningEvents[0]?.seq, 4)
  assert.equal(
    reasoningEvents[0]?.type === 'assistant/chunk' && reasoningEvents[0].text,
    '完整思考内容',
  )

  // Now simulate a stranded negative-seq reasoning chunk while session is already idle, then empty incremental revalidate
  view.ingest('s-inc-think', {
    type: 'assistant/chunk',
    channel: 'reasoning',
    text: '孤儿',
    seq: -1_000_009,
    ts: 50,
  })
  view.flushPendingStreamEvents()
  assert.equal(view.get().events.some((e) => e.seq < 0), true)

  stage = 'idle_empty'
  await view.load('s-inc-think', { wait: true })
  assert.equal(view.get().events.some((e) => e.seq < 0), false)
  const reply = view.get().nodes.at(-1)
  assert.equal(reply?.kind === 'reply' && reply.finished, true)
})

test('flushPendingStreamEvents replaces negative reasoning chunk when authoritative positive seq arrives in same frame without duplicating text', async () => {
  mockFetch({
    '/api/agents': () => ({ sessions: [] }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  view.ingest('s-batch', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.ingest('s-batch', { type: 'turn/start', turn: 1, seq: 1, ts: 2 })
  view.ingest('s-batch', { type: 'step/start', turn: 1, step: 0, seq: 2, ts: 3 })
  // Negative delta followed by authoritative positive chunk in the same animation frame
  view.ingest('s-batch', { type: 'assistant/chunk', channel: 'reasoning', text: '想', seq: -1_000_001, ts: 4 })
  view.ingest('s-batch', { type: 'assistant/chunk', channel: 'reasoning', text: '先想', seq: 3, ts: 5 })
  view.flushPendingStreamEvents()

  const chunks = view.get().events.filter((e) => e.type === 'assistant/chunk')
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0]?.seq, 3)
  assert.equal(chunks[0]?.type === 'assistant/chunk' && chunks[0].text, '先想')
  const reply = view.get().nodes.find((n) => n.kind === 'reply')
  assert.equal(reply?.kind === 'reply' && reply.parts[0]?.kind === 'think' && reply.parts[0].text, '先想')
})

test('back-to-back Host agent/state revisions transition cleanly between working, error, and idle while rejecting stale revisions', async () => {
  mockFetch({
    '/api/agents': () => ({
      sessions: [{ id: 's1', title: 'Main', eventCount: 3, updatedAt: 10, agentState: hostState('s1', { revision: 1 }) }],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService

  view.ingest('s1', { type: 'session/open', version: 1, seq: 0, ts: 1 })
  view.applyAgentState(hostState('s1', { revision: 2, state: 'working', step: 0 }))
  assert.equal(view.get().agentStates.s1, 'working')
  assert.equal(isAgentBusy('s1'), true)

  // Turn 1 ends in error -> error
  view.applyAgentState(
    hostState('s1', {
      revision: 3,
      state: 'error',
      errorReason: 'rate_limit',
      lastCompletedRevision: 3,
      lastTurnEndedAt: 4,
      lastTurnEndReason: 'rate_limit',
    }),
  )
  assert.equal(view.get().agentStates.s1, 'error')

  // Turn 2 starts -> immediately clears error and enters working
  view.applyAgentState(hostState('s1', { revision: 4, state: 'working', step: 0 }))
  assert.equal(view.get().agentStates.s1, 'working')
  assert.equal(isAgentBusy('s1'), true)

  // Stale revision (3 <= 4) is dropped
  view.applyAgentState(hostState('s1', { revision: 3, state: 'error', errorReason: 'rate_limit' }))
  assert.equal(view.get().agentStates.s1, 'working')

  // Newer idle revision (5 > 4) clears working
  view.applyAgentState(hostState('s1', { revision: 5, state: 'idle' }))
  assert.equal(view.get().agentStates.s1, undefined)
  assert.equal(isAgentBusy('s1'), false)
})

test('patchInspector coalesces rapid tab switches on the active session without cloning state.sessions', async () => {
  const patchCalls: Array<{ url: string; body: unknown }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method === 'PATCH' && url.includes('/api/agents/')) {
      patchCalls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null })
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (url.includes('/api/agents/s1')) {
      return new Response(
        JSON.stringify({ id: 's1', busy: false, events: [], config: { inspector: { tab: 'a', opened: ['a', 'b', 'c'] } } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/api/agents')) {
      return new Response(
        JSON.stringify({
          sessions: [
            { id: 's1', title: 'S1', eventCount: 0, updatedAt: 10 },
            { id: 's2', title: 'S2', eventCount: 0, updatedAt: 9 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ mode: 'auto', pending: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const ctx = new Context()
  await ctx.plugin(sessionView)
  const view = ctx.sessionView as SessionViewService
  await view.refreshSessions({ refresh: true })
  await view.load('s1', { wait: true })

  const sessionsBefore = view.get().sessions

  // Rapid tab switches on active session 's1' coalesce into a single debounced PATCH without cloning sessions
  const p1 = view.patchInspector('s1', { tab: 'b', opened: ['a', 'b', 'c'] })
  const p2 = view.patchInspector('s1', { tab: 'c', opened: ['a', 'b', 'c'] })
  assert.equal(view.get().sessions, sessionsBefore)
  assert.equal(patchCalls.length, 0)

  await Promise.all([p1, p2])
  assert.equal(view.get().sessions, sessionsBefore)
  assert.equal(patchCalls.length, 1)
  assert.equal((patchCalls[0]?.body as { inspector?: { tab?: string } })?.inspector?.tab, 'c')
  assert.equal(view.get().sessionInspector?.tab, 'c')

  // Patching a non-active session flushes immediately
  await view.patchInspector('s2', { tab: 'x', opened: ['x'] })
  assert.equal(view.get().sessions, sessionsBefore)
  assert.equal(patchCalls.length, 2)
  assert.equal(patchCalls[1]?.url.includes('/api/agents/s2'), true)
})

test('getSessionsList attaches active tab workspaceId and Bearer token during cold-boot seed before shell interceptors load', async () => {
  const { getSessionsList, resetSessionsListGet } = await import('./session-seed.ts')
  const { resetWorkspaceEndpoint } = await import('@biu/web-client/workspace-transport')
  resetWorkspaceEndpoint()
  resetSessionsListGet()
  const prevToken = window.localStorage.getItem('biu.account.token')
  const prevWs = window.sessionStorage.getItem('biu.workspaceId')
  const seen: Array<{ url: string; auth: string | null; ws: string | null }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const headers = new Headers(init?.headers)
    seen.push({
      url,
      auth: headers.get('authorization'),
      ws: headers.get('x-biu-workspace-id'),
    })
    const ws = headers.get('x-biu-workspace-id')
    const sessions =
      ws === 'ws_local_97'
        ? [{ id: 'ag-real', title: '控制中心', eventCount: 10, updatedAt: 20 }]
        : [{ id: 'ag-wrong', title: '墨云爱', eventCount: 1, updatedAt: 10 }]
    return new Response(JSON.stringify({ sessions }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  try {
    window.localStorage.setItem('biu.account.token', 'tok_boot_97')
    window.sessionStorage.setItem('biu.workspaceId', 'ws_local_97')
    const list1 = await getSessionsList<{ id: string; title: string }>()
    assert.equal(list1?.[0]?.id, 'ag-real')
    assert.deepEqual(seen, [{ url: '/api/agents', auth: 'Bearer tok_boot_97', ws: 'ws_local_97' }])

    // Changing workspace in storage uses a separate singleflight cache key instead of returning stale agents
    window.sessionStorage.setItem('biu.workspaceId', 'ws_other')
    const list2 = await getSessionsList<{ id: string; title: string }>()
    assert.equal(list2?.[0]?.id, 'ag-wrong')
    assert.equal(seen.length, 2)
    assert.equal(seen[1]?.ws, 'ws_other')
  } finally {
    if (prevToken === null) window.localStorage.removeItem('biu.account.token')
    else window.localStorage.setItem('biu.account.token', prevToken)
    if (prevWs === null) window.sessionStorage.removeItem('biu.workspaceId')
    else window.sessionStorage.setItem('biu.workspaceId', prevWs)
    resetSessionsListGet()
    resetWorkspaceEndpoint()
  }
})

test('selecting and revalidating a worktree agent preserves worktreeStatus, targetBranch, aheadCount, and raceId', async () => {
  const { groupSessionsByProject } = await import('./session-groups.ts')
  const { preserveWorktreeStatus } = await import('./session-state-helpers.ts')
  const wtPath = '/repo/biu/.worktrees/feat-keep-dot'
  const fullProject = {
    name: 'feat-keep-dot',
    path: wtPath,
    boundAt: 100,
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'feat-keep-dot',
    branch: 'feat/keep-dot',
    raceId: 'keep-dot-race',
    worktreeStatus: 'unmerged' as const,
    targetBranch: 'origin/main',
    aheadCount: 4,
  }
  const partialProject = {
    name: 'feat-keep-dot',
    path: wtPath,
    boundAt: 100,
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'feat-keep-dot',
    branch: 'feat/keep-dot',
  }

  // Unit check for preserveWorktreeStatus
  assert.deepEqual(preserveWorktreeStatus(fullProject, partialProject), fullProject)
  assert.equal(preserveWorktreeStatus(fullProject, undefined), undefined)
  assert.equal(
    preserveWorktreeStatus(fullProject, { name: 'other', path: '/repo/other', boundAt: 200 })?.worktreeStatus,
    undefined,
  )
  const mergedUpdate = preserveWorktreeStatus(fullProject, {
    ...partialProject,
    worktreeStatus: 'merged',
    targetBranch: 'origin/main',
  })
  assert.equal(mergedUpdate?.worktreeStatus, 'merged')
  assert.equal(mergedUpdate?.aheadCount, undefined)
  assert.equal(mergedUpdate?.raceId, 'keep-dot-race')

  let detailProject: Record<string, unknown> = partialProject
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/api/agents') {
      return new Response(
        JSON.stringify({
          sessions: [
            {
              id: 'wt-agent',
              title: 'Worktree Agent',
              eventCount: 1,
              updatedAt: 1000,
              project: fullProject,
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.startsWith('/api/agents/wt-agent?')) {
      return new Response(
        JSON.stringify({
          id: 'wt-agent',
          events: [{ seq: 1, type: 'user/message', text: 'hi', ts: 1000 }],
          hasMore: false,
          totalTurns: 1,
          project: detailProject,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  const ctx = new Context()
  const view = new SessionViewService(ctx)
  await view.refreshSessions({ refresh: true })

  // Click/select the agent when detail response omits delivery fields
  await view.load('wt-agent', { wait: true })
  assert.equal(view.get().project?.worktreeStatus, 'unmerged')
  assert.equal(view.get().project?.targetBranch, 'origin/main')
  assert.equal(view.get().project?.aheadCount, 4)
  assert.equal(view.get().project?.raceId, 'keep-dot-race')

  // Partial setProjectMeta (e.g. from projectView round-trip) must not strip delivery status
  view.setProjectMeta(partialProject)
  const afterPartial = view.get().sessions.find((s) => s.id === 'wt-agent')?.project
  assert.equal(afterPartial?.worktreeStatus, 'unmerged')
  assert.equal(afterPartial?.targetBranch, 'origin/main')
  assert.equal(afterPartial?.aheadCount, 4)
  assert.equal(afterPartial?.raceId, 'keep-dot-race')

  // Sidebar grouping still shows the status dot (raceId groups it under races[0].worktrees[0])
  const groups = groupSessionsByProject(view.get().sessions)
  const groupedWt = groups[0]?.races?.[0]?.worktrees?.[0]
  assert.equal(groupedWt?.worktreeStatus, 'unmerged')
  assert.equal(groupedWt?.targetBranch, 'origin/main')
  assert.equal(groupedWt?.aheadCount, 4)

  // Real status update (even with identical event tail) propagates and drops stale aheadCount
  detailProject = {
    ...partialProject,
    worktreeStatus: 'merged',
    targetBranch: 'origin/main',
  }
  await view.load('wt-agent', { wait: true })
  assert.equal(view.get().project?.worktreeStatus, 'merged')
  assert.equal(view.get().project?.targetBranch, 'origin/main')
  assert.equal(view.get().project?.aheadCount, undefined)
  assert.equal(view.get().sessions.find((s) => s.id === 'wt-agent')?.project?.worktreeStatus, 'merged')
})

test('refreshSessions preserves worktree delivery status across partial payloads, syncs active project, and shares sibling worktree status', async () => {
  const wtPath = '/repo/biu/.worktrees/feat-persist-status'
  const baseProject = {
    name: 'feat-persist-status',
    path: wtPath,
    boundAt: 100,
    repoRoot: '/repo/biu',
    isWorktree: true,
    worktreeName: 'feat-persist-status',
    branch: 'feat/persist-status',
  }
  let listPayload: Array<Record<string, unknown>> = [
    {
      id: 'wt-1',
      title: 'Agent 1',
      eventCount: 1,
      updatedAt: 1000,
      project: { ...baseProject, worktreeStatus: 'merged', targetBranch: 'origin/main' },
    },
    {
      id: 'wt-2',
      title: 'Agent 2',
      eventCount: 1,
      updatedAt: 900,
      project: { ...baseProject, worktreeStatus: 'merged', targetBranch: 'origin/main' },
    },
  ]

  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/api/agents') {
      return new Response(JSON.stringify({ sessions: listPayload }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.startsWith('/api/agents/wt-1?')) {
      return new Response(
        JSON.stringify({
          id: 'wt-1',
          events: [{ seq: 1, type: 'user/message', text: 'hello', ts: 1000 }],
          hasMore: false,
          totalTurns: 1,
          project: baseProject,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch

  const ctx = new Context()
  const view = new SessionViewService(ctx)
  await view.refreshSessions({ refresh: true })
  await view.load('wt-1', { wait: true })
  assert.equal(view.get().project?.worktreeStatus, 'merged')

  // 1. Subsequent /api/agents returns both sessions WITHOUT worktreeStatus -> must NOT wipe to undefined
  listPayload = [
    { id: 'wt-1', title: 'Agent 1', eventCount: 2, updatedAt: 2000, project: baseProject },
    { id: 'wt-2', title: 'Agent 2', eventCount: 1, updatedAt: 900, project: baseProject },
  ]
  await view.refreshSessions({ refresh: true })
  assert.equal(view.get().sessions.find((s) => s.id === 'wt-1')?.project?.worktreeStatus, 'merged')
  assert.equal(view.get().sessions.find((s) => s.id === 'wt-2')?.project?.worktreeStatus, 'merged')
  assert.equal(view.get().project?.worktreeStatus, 'merged')

  // 2. /api/agents returns fresh 'dirty' on wt-1 and omits worktreeStatus on wt-2 -> both + active project update to 'dirty'
  listPayload = [
    {
      id: 'wt-1',
      title: 'Agent 1',
      eventCount: 3,
      updatedAt: 3000,
      project: { ...baseProject, worktreeStatus: 'dirty', targetBranch: 'origin/main' },
    },
    { id: 'wt-2', title: 'Agent 2', eventCount: 1, updatedAt: 900, project: baseProject },
  ]
  await view.refreshSessions({ refresh: true })
  assert.equal(view.get().sessions.find((s) => s.id === 'wt-1')?.project?.worktreeStatus, 'dirty')
  assert.equal(view.get().sessions.find((s) => s.id === 'wt-2')?.project?.worktreeStatus, 'dirty')
  assert.equal(view.get().project?.worktreeStatus, 'dirty')
})

test('PERF-11: SessionViewService applyAgentState keeps sessions[] referentially stable on revision/state/step ticks and only clones on engine change', async () => {
  mockFetch({
    '/api/agents': () => ({
      sessions: [
        { id: 's-1', title: 'One', eventCount: 1, updatedAt: 100, runtime: 'native' },
        { id: 's-2', title: 'Two', eventCount: 1, updatedAt: 90, runtime: 'native' },
      ],
    }),
    '/api/approvals': () => ({ mode: 'auto', pending: [] }),
  })
  const ctx = new Context()
  const fiber = await ctx.plugin(sessionView)
  try {
    const view = ctx.sessionView as SessionViewService
    await view.refreshSessions({ refresh: true })
    const sessionsRef = view.get().sessions

    // High-frequency revision / state / step updates must NOT clone sessions[]
    view.applyAgentState({
      agentId: 's-1',
      revision: 1,
      state: 'working',
      step: 1,
      engine: { kind: 'native' },
      updatedAt: 200,
    })
    assert.equal(view.get().sessions, sessionsRef, 'working state tick must not clone sessions[]')

    view.applyAgentState({
      agentId: 's-1',
      revision: 2,
      state: 'working',
      step: 2,
      engine: { kind: 'native' },
      updatedAt: 300,
    })
    assert.equal(view.get().sessions, sessionsRef, 'step tick must not clone sessions[]')

    view.applyAgentState({
      agentId: 's-1',
      revision: 3,
      state: 'waiting',
      waitingCount: 1,
      engine: { kind: 'native' },
      updatedAt: 400,
    })
    assert.equal(view.get().sessions, sessionsRef, 'waiting transition without engine change must not clone sessions[]')

    // Structural engine change (native -> acp) DOES update sessions[] cleanly
    view.applyAgentState({
      agentId: 's-1',
      revision: 4,
      state: 'idle',
      engine: { kind: 'acp', acp: { preset: 'claude-code', command: 'claude' } },
      updatedAt: 500,
    })
    assert.notEqual(view.get().sessions, sessionsRef)
    assert.equal(view.get().sessions[0]?.runtime, 'acp')
    assert.equal(view.get().sessions[0]?.acp?.preset, 'claude-code')
    // Untouched sibling item preserves its object reference
    assert.equal(view.get().sessions[1], sessionsRef[1])
  } finally {
    await fiber.dispose()
  }
})

test('PERF-06: background session events skip GET /api/agents polling, active agent wires snapshot.subscribeAgent, and subscriptions/ack triggers afterSeq catch-up', async () => {
  const prevToken = localStorage.getItem('biu.account.token')
  localStorage.setItem('biu.account.token', 'tok-perf06')
  const fetchedUrls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input)
    fetchedUrls.push(url)
    if (url === '/api/agents') {
      return new Response(
        JSON.stringify({
          sessions: [
            { id: 's-active', title: 'Active', eventCount: 2, updatedAt: 200 },
            { id: 's-bg', title: 'Background', eventCount: 2, updatedAt: 100 },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url === '/api/approvals') {
      return new Response(JSON.stringify({ mode: 'auto', pending: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.startsWith('/api/agents/s-active?')) {
      const isIncremental = url.includes('afterSeq=5')
      return new Response(
        JSON.stringify({
          id: 's-active',
          incremental: isIncremental,
          afterSeq: isIncremental ? 5 : undefined,
          events: isIncremental
            ? [{ seq: 6, type: 'assistant/message', text: 'caught up', ts: 2000 }]
            : [{ seq: 5, type: 'user/message', text: 'hello', ts: 1000 }],
          hasMore: false,
          totalTurns: 1,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ inbox: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as typeof fetch

  const subEvents: string[] = []
  const bus = new Map<string, Set<(payload: unknown) => void>>()
  const ctx = new Context()
  ctx.provide('snapshot' as never)
  ctx.set(
    'snapshot' as never,
    {
      subscribeAgent: (agentId: string) => {
        subEvents.push(`+${agentId}`)
        return () => {
          subEvents.push(`-${agentId}`)
        }
      },
      onMessage: (type: string, handler: (payload: unknown) => void) => {
        let set = bus.get(type)
        if (!set) {
          set = new Set()
          bus.set(type, set)
        }
        set.add(handler)
        return () => set.delete(handler)
      },
    } as never,
  )

  const fiber = await ctx.plugin(sessionView)
  try {
    const view = ctx.sessionView as SessionViewService
    await view.load('s-active', { wait: true })
    assert.deepEqual(subEvents, ['+s-active'])

    // Background agent turn/end and user/message must NOT schedule GET /api/agents
    const agentListCallsBefore = fetchedUrls.filter((u) => u === '/api/agents').length
    view.ingest('s-bg', { type: 'user/message', text: 'bg hi', seq: 1, ts: 10 })
    view.ingest('s-bg', { type: 'turn/end', turn: 1, reason: 'complete', seq: 2, ts: 20 })
    await new Promise((resolve) => setTimeout(resolve, 260))
    const agentListCallsAfter = fetchedUrls.filter((u) => u === '/api/agents').length
    assert.equal(agentListCallsAfter, agentListCallsBefore, 'background session events must not poll /api/agents')

    // agent/state-batch updates background status in-place via snapshot bus
    for (const fn of bus.get('agent/state-batch') ?? []) {
      fn({ items: [{ agentId: 's-bg', revision: 9, state: 'waiting', waitingCount: 1 }] })
    }
    assert.equal(view.get().agentStates['s-bg'], 'waiting')

    // subscriptions/ack with higher headSeq triggers incremental afterSeq catch-up
    for (const fn of bus.get('subscriptions/ack') ?? []) {
      fn({ agents: ['s-active'], agentHeadSeqs: { 's-active': 6 } })
    }
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(
      fetchedUrls.some((u) => u.includes('/api/agents/s-active?') && u.includes('afterSeq=5')),
      true,
      'must catch up via incremental afterSeq when headSeq lags',
    )
    assert.equal(view.get().events.some((ev) => ev.seq === 6), true)
  } finally {
    await fiber.dispose()
    if (prevToken === null) localStorage.removeItem('biu.account.token')
    else localStorage.setItem('biu.account.token', prevToken)
  }
  assert.deepEqual(subEvents, ['+s-active', '-s-active'])
})

test('SessionViewService automatically re-fetches sessions when workspace endpoint scope changes mid-boot', async () => {
  const prevFetch = globalThis.fetch
  const prevToken = typeof localStorage !== 'undefined' ? localStorage.getItem('biu.account.token') : null
  if (typeof localStorage !== 'undefined') localStorage.setItem('biu.account.token', 'tok-boot-sync')
  const firstFetchDeferred: { resolve?: (res: Response) => void } = {}
  let agentsCalls = 0
  globalThis.fetch = ((input: RequestInfo | URL) => {
    const url = String(input)
    if (url === '/api/agents') {
      agentsCalls += 1
      if (agentsCalls === 1) {
        return new Promise<Response>((resolve) => {
          firstFetchDeferred.resolve = resolve
        })
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            sessions: [{ id: 's-after-sync', title: 'Synced Agent', eventCount: 1, updatedAt: 5000 }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    }
    return Promise.resolve(
      new Response(JSON.stringify({ approvalMode: 'confirm', approvals: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
  }) as typeof fetch

  const ctx = new Context()
  let fiber: { dispose: () => Promise<void> } | null = null
  try {
    resetWorkspaceEndpoint()
    fiber = await ctx.plugin(sessionView)
    const view = ctx.sessionView as SessionViewService
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(agentsCalls, 1)

    setWorkspaceEndpoint({ mode: 'local', origin: '', workspaceId: 'ws-boot-resolved' })

    firstFetchDeferred.resolve?.(
      new Response(
        JSON.stringify({
          sessions: [{ id: 's-stale', title: 'Stale', eventCount: 1, updatedAt: 1000 }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )

    for (let i = 0; i < 40; i += 1) {
      if (view.get().sessions.some((item) => item.id === 's-after-sync')) break
      await new Promise((r) => setTimeout(r, 10))
    }
    assert.deepEqual(
      view.get().sessions.map((item) => item.id),
      ['s-after-sync'],
    )
  } finally {
    await fiber?.dispose()
    resetWorkspaceEndpoint()
    if (typeof localStorage !== 'undefined') {
      if (prevToken === null) localStorage.removeItem('biu.account.token')
      else localStorage.setItem('biu.account.token', prevToken)
    }
    globalThis.fetch = prevFetch
  }
})

test('newSession inserts the created agent into sessions immediately without waiting for GET /api/agents', async () => {
  const prevFetch = globalThis.fetch
  const prevToken = typeof localStorage !== 'undefined' ? localStorage.getItem('biu.account.token') : null
  if (typeof localStorage !== 'undefined') localStorage.setItem('biu.account.token', 'tok-new-session')
  const listDeferred: { resolve?: (res: Response) => void } = {}
  let getListCalls = 0
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = (init?.method ?? 'GET').toUpperCase()
    if (url.endsWith('/api/agents') && method === 'POST') {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 's-instant',
            title: '新代理',
            project: {
              name: 'wt-1',
              path: '/repo/.worktrees/wt-1',
              repoRoot: '/repo',
              isWorktree: true,
              branch: 'feat/wt-1',
              boundAt: 200,
            },
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
      )
    }
    if (url.endsWith('/api/agents') && method === 'GET') {
      getListCalls += 1
      if (getListCalls === 1) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              sessions: [
                {
                  id: 's-existing',
                  title: 'Existing',
                  eventCount: 1,
                  updatedAt: 100,
                  project: {
                    name: 'wt-1',
                    path: '/repo/.worktrees/wt-1',
                    repoRoot: '/repo',
                    isWorktree: true,
                    branch: 'feat/wt-1',
                    worktreeStatus: 'dirty',
                    targetBranch: 'main',
                    boundAt: 100,
                  },
                },
              ],
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
      }
      // Deliberately hold the post-create GET /api/agents to prove UI renders without waiting on it
      return new Promise<Response>((resolve) => {
        listDeferred.resolve = resolve
      })
    }
    if (url.includes('/api/agents/s-instant?turns=')) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 's-instant',
            events: [{ type: 'session/open', version: 1, seq: 0, ts: 200 }],
            hasMore: false,
            totalTurns: 0,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
    }
    return Promise.resolve(
      new Response(JSON.stringify({ mode: 'auto', pending: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
  }) as typeof fetch

  const ctx = new Context()
  const fiber = await ctx.plugin(sessionView)
  try {
    const view = ctx.sessionView as SessionViewService
    await view.refreshSessions()
    assert.equal(view.get().sessions.length, 1)

    const id = await view.newSession({ projectPath: '/repo/.worktrees/wt-1' })
    assert.equal(id, 's-instant')
    // Must ALREADY appear in state.sessions (with sibling worktreeStatus preserved) while GET /api/agents is still pending
    const inserted = view.get().sessions.find((s) => s.id === 's-instant')
    assert.ok(inserted, 'newly created session must render immediately before GET /api/agents completes')
    assert.equal(inserted?.project?.worktreeStatus, 'dirty')
    assert.equal(view.get().agentId, 's-instant')

    listDeferred.resolve?.(
      new Response(JSON.stringify({ sessions: view.get().sessions }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    )
  } finally {
    await fiber.dispose()
    if (typeof localStorage !== 'undefined') {
      if (prevToken === null) localStorage.removeItem('biu.account.token')
      else localStorage.setItem('biu.account.token', prevToken)
    }
    globalThis.fetch = prevFetch
  }
})
