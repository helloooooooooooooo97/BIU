import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context } from 'cordis'
import { clearAgentStatusesForTests, getAgentCoarseState, getAgentStatus } from '@biu/web-client/agent-status'
import { resetWorkspaceEndpoint, setWorkspaceEndpoint } from '@biu/web-client/workspace-transport'
import * as snapshot from './index.ts'

class FakeSocket extends EventTarget {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  url: string
  readyState = FakeSocket.CONNECTING
  binaryType = 'blob'
  closed = false
  sent: string[] = []
  constructor(url: string, collector: FakeSocket[]) {
    super()
    this.url = url
    collector.push(this)
  }
  send(data: string) {
    this.sent.push(String(data))
  }
  emitOpen() {
    this.readyState = FakeSocket.OPEN
    this.dispatchEvent(new Event('open'))
  }
  emitMessage(data: string) {
    this.dispatchEvent(new MessageEvent('message', { data }))
  }
  emitClose(code = 1000, reason = '') {
    this.readyState = FakeSocket.CLOSED
    const ev = new Event('close') as Event & { code: number; reason: string }
    ev.code = code
    ev.reason = reason
    this.dispatchEvent(ev)
  }
  close() {
    this.closed = true
    this.readyState = FakeSocket.CLOSED
  }
}

test('未登录不请求 snapshot，登录后再拉', async () => {
  localStorage.removeItem('biu.account.token')
  const originalFetch = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(String(input))
    return {
      ok: true,
      status: 200,
      json: async () => ({ plugins: [], collections: [] }),
    } as Response
  }) as typeof fetch
  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(calls.some((url) => url.includes('/api/snapshot')), false)
    localStorage.setItem('biu.account.token', 'tok')
    window.dispatchEvent(new Event('biu:account-token'))
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(calls.some((url) => url.includes('/api/snapshot')), true)
  } finally {
    await fork.dispose()
    globalThis.fetch = originalFetch
    localStorage.removeItem('biu.account.token')
  }
})

test('snapshot fetch carries workspace and auth headers on boot and skips redundant pull on initial ws open', async () => {
  resetWorkspaceEndpoint()
  localStorage.setItem('biu.account.token', 'tok_boot_123')
  localStorage.setItem('biu.workspaceId', 'ws_boot_456')

  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  const requests: Array<{ url: string; workspaceId: string | null; authorization: string | null }> = []
  const sockets: FakeSocket[] = []

  class MockWebSocket extends FakeSocket {
    constructor(url: string) {
      super(url, sockets)
    }
  }

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    requests.push({
      url: String(input),
      workspaceId: headers.get('x-biu-workspace-id'),
      authorization: headers.get('authorization'),
    })
    return {
      ok: true,
      status: 200,
      json: async () => ({ seq: 10, plugins: [{ id: 'p-1' }], collections: [] }),
    } as Response
  }) as typeof fetch
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket

  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))

    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.url, '/api/snapshot')
    assert.equal(requests[0]?.workspaceId, 'ws_boot_456')
    assert.equal(requests[0]?.authorization, 'Bearer tok_boot_123')
    assert.equal(sockets.length, 1)

    // Initial ws.onopen right after bootGotSnapshot=true should not trigger a duplicate pull
    sockets[0]?.emitOpen()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(requests.length, 1)

    // Subsequent ws.onopen (e.g. reconnect) pulls fresh snapshot again
    sockets[0]?.emitOpen()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(requests.length, 2)
    assert.equal(requests[1]?.workspaceId, 'ws_boot_456')
  } finally {
    await fork.dispose()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWs
    localStorage.removeItem('biu.account.token')
    localStorage.removeItem('biu.workspaceId')
  }
})

test('switching workspace endpoint resets snapshot seq so lower-seq target host snapshots are accepted', async () => {
  resetWorkspaceEndpoint()
  localStorage.setItem('biu.account.token', 'tok')
  const originalFetch = globalThis.fetch
  let mode: 'cloud' | 'local' = 'cloud'
  setWorkspaceEndpoint({
    mode: 'cloud',
    origin: 'https://cloud.example.com',
    workspaceId: 'ws-cloud',
    token: 'tok-cloud',
  })
  globalThis.fetch = (async () => {
    const body =
      mode === 'cloud'
        ? { seq: 500, plugins: [{ id: 'cloud-plugin' }], collections: [] }
        : { seq: 5, plugins: [{ id: 'local-plugin' }], collections: [] }
    return {
      ok: true,
      status: 200,
      json: async () => body,
    } as Response
  }) as typeof fetch
  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))
    const svc = ctx.get('snapshot') as snapshot.SnapshotService
    assert.equal(svc.get().seq, 500)
    assert.equal(svc.get().plugins[0]?.id, 'cloud-plugin')

    // Switch to local desktop host whose seq (5) is lower than cloud host's seq (500).
    // Previous snapshot stays visible until new data arrives (no empty UI flash).
    mode = 'local'
    resetWorkspaceEndpoint()
    assert.equal(svc.get().plugins[0]?.id, 'cloud-plugin', 'must not flash empty plugins before new workspace data arrives')
    assert.ok(Array.isArray(svc.get().collections), 'snapshot must keep a stable collections array')
    assert.equal(svc.get().collections, svc.get().collections)
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(svc.get().seq, 5)
    assert.equal(svc.get().plugins[0]?.id, 'local-plugin')
  } finally {
    await fork.dispose()
    globalThis.fetch = originalFetch
    resetWorkspaceEndpoint()
    localStorage.removeItem('biu.account.token')
  }
})

test('tracks monotonic WS seq per workspace, passes ?afterSeq on reconnect, handles sync/reset, and stops on 4401/4403', async () => {
  resetWorkspaceEndpoint()
  localStorage.setItem('biu.account.token', 'tok_cursor')
  localStorage.setItem('biu.workspaceId', 'ws_cursor')

  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  const sockets: FakeSocket[] = []
  let snapshotPulls = 0

  class MockWebSocket extends FakeSocket {
    constructor(url: string) {
      super(url, sockets)
    }
  }

  globalThis.fetch = (async () => {
    snapshotPulls += 1
    return {
      ok: true,
      status: 200,
      json: async () => ({ seq: snapshotPulls, plugins: [{ id: 'p-1' }], collections: [] }),
    } as Response
  }) as typeof fetch
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket

  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  const reconnectEvents: unknown[] = []
  const windowReconnectEvents: unknown[] = []
  const onWindowReconnect = (e: Event) => {
    windowReconnectEvents.push((e as CustomEvent).detail)
  }
  window.addEventListener('ws/reconnect', onWindowReconnect)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))
    const svc = ctx.get('snapshot') as snapshot.SnapshotService
    const offMsg = svc.onMessage('ws/reconnect', (payload) => reconnectEvents.push(payload))

    assert.equal(sockets.length, 1)
    assert.equal(sockets[0]!.url.includes('afterSeq='), false)

    // Initial open + receive sequenced frames
    sockets[0]!.emitOpen()
    sockets[0]!.emitMessage(JSON.stringify({ type: 'database', seq: 41, payload: { path: '/pages' } }))
    sockets[0]!.emitMessage(JSON.stringify({ type: 'database', seq: 42, payload: { path: '/pages' } }))

    // Trigger reconnect via internal connect() -> must include ?afterSeq=42
    ;(svc as unknown as { connect: () => void }).connect()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(sockets.length, 2)
    assert.match(sockets[1]!.url, /[?&]afterSeq=42\b/)

    // Reconnect onopen emits ws/reconnect on both SnapshotService bus and window
    sockets[1]!.emitOpen()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(reconnectEvents.length, 1)
    assert.equal(windowReconnectEvents.length, 1)

    // Receiving sync/reset clears cursor, pulls snapshot, and emits ws/reconnect(sync-reset)
    const pullsBeforeReset = snapshotPulls
    sockets[1]!.emitMessage(JSON.stringify({ type: 'sync/reset', payload: {} }))
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(snapshotPulls, pullsBeforeReset + 1)
    assert.equal(reconnectEvents.length, 2)
    assert.equal((reconnectEvents[1] as { reason?: string }).reason, 'sync-reset')

    // Next connect after sync/reset should omit afterSeq
    ;(svc as unknown as { connect: () => void }).connect()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(sockets.length, 3)
    assert.equal(sockets[2]!.url.includes('afterSeq='), false)

    // Closing with 4401 stops reconnection permanently
    sockets[2]!.emitOpen()
    sockets[2]!.emitClose(4401, 'unauthorized')
    ;(svc as unknown as { connect: () => void }).connect()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(sockets.length, 3)

    offMsg()
  } finally {
    window.removeEventListener('ws/reconnect', onWindowReconnect)
    await fork.dispose()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWs
    localStorage.removeItem('biu.account.token')
    localStorage.removeItem('biu.workspaceId')
  }
})

test('seedSnapshotFetch pre-fetches /api/snapshot and SnapshotService consumes it without duplicate HTTP requests', async () => {
  resetWorkspaceEndpoint()
  snapshot.resetSnapshotSeed()
  localStorage.setItem('biu.account.token', 'tok_seed_1')
  localStorage.setItem('biu.workspaceId', 'ws_seed_1')

  const originalFetch = globalThis.fetch
  const calls: Array<{ url: string; workspaceId: string | null; auth: string | null }> = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers)
    calls.push({
      url: String(input),
      workspaceId: headers.get('x-biu-workspace-id'),
      auth: headers.get('authorization'),
    })
    return {
      ok: true,
      status: 200,
      json: async () => ({ seq: 77, plugins: [{ id: 'seeded-plugin' }], collections: [] }),
    } as Response
  }) as typeof fetch

  snapshot.seedSnapshotFetch()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, '/api/snapshot')
  assert.equal(calls[0]?.workspaceId, 'ws_seed_1')
  assert.equal(calls[0]?.auth, 'Bearer tok_seed_1')

  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))
    const svc = ctx.get('snapshot') as snapshot.SnapshotService
    assert.equal(svc.get().seq, 77)
    assert.equal(svc.get().plugins[0]?.id, 'seeded-plugin')
    assert.equal(calls.length, 1, 'SnapshotService must consume seeded fetch instead of re-fetching')
  } finally {
    await fork.dispose()
    snapshot.resetSnapshotSeed()
    globalThis.fetch = originalFetch
    localStorage.removeItem('biu.account.token')
    localStorage.removeItem('biu.workspaceId')
  }
})

test('SnapshotService ignores seeded fetch when workspace scope changed before boot', async () => {
  resetWorkspaceEndpoint()
  snapshot.resetSnapshotSeed()
  localStorage.setItem('biu.account.token', 'tok_seed_2')
  localStorage.setItem('biu.workspaceId', 'ws_old')

  const originalFetch = globalThis.fetch
  const requestedWorkspaces: Array<string | null> = []
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const ws = new Headers(init?.headers).get('x-biu-workspace-id')
    requestedWorkspaces.push(ws)
    return {
      ok: true,
      status: 200,
      json: async () => ({ seq: ws === 'ws_new' ? 88 : 11, plugins: [{ id: `plugin-${ws}` }], collections: [] }),
    } as Response
  }) as typeof fetch

  snapshot.seedSnapshotFetch()
  assert.deepEqual(requestedWorkspaces, ['ws_old'])

  // Switch workspace before SnapshotService boots
  localStorage.setItem('biu.workspaceId', 'ws_new')

  const ctx = new Context()
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))
    const svc = ctx.get('snapshot') as snapshot.SnapshotService
    assert.deepEqual(requestedWorkspaces, ['ws_old', 'ws_new'])
    assert.equal(svc.get().seq, 88)
    assert.equal(svc.get().plugins[0]?.id, 'plugin-ws_new')
  } finally {
    await fork.dispose()
    snapshot.resetSnapshotSeed()
    globalThis.fetch = originalFetch
    localStorage.removeItem('biu.account.token')
    localStorage.removeItem('biu.workspaceId')
  }
})

test('WS approval frames dispatch once via onMessage with agentId intact and never call sessionView.upsertApproval directly', async () => {
  resetWorkspaceEndpoint()
  localStorage.setItem('biu.account.token', 'tok_approval')
  localStorage.setItem('biu.workspaceId', 'ws_approval')

  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  const sockets: FakeSocket[] = []

  class MockWebSocket extends FakeSocket {
    constructor(url: string) {
      super(url, sockets)
    }
  }

  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ seq: 1, plugins: [], collections: [] }),
  }) as Response) as typeof fetch
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket

  const ctx = new Context()
  const directUpsertCalls: unknown[] = []
  ctx.provide('sessionView' as never)
  ctx.set(
    'sessionView' as never,
    {
      upsertApproval: (item: unknown) => {
        directUpsertCalls.push(item)
      },
    } as never,
  )
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))
    const svc = ctx.get('snapshot') as snapshot.SnapshotService
    const busPayloads: unknown[] = []
    const off = svc.onMessage('approval', (payload) => busPayloads.push(payload))

    assert.equal(sockets.length, 1)
    sockets[0]!.emitOpen()
    sockets[0]!.emitMessage(
      JSON.stringify({
        type: 'approval',
        payload: { id: 'ap-bg-1', name: 'bash', args: { command: 'ls' }, agentId: 'agent-bg' },
      }),
    )

    assert.equal(directUpsertCalls.length, 0, 'legacy direct sessionView.upsertApproval must not run')
    assert.deepEqual(busPayloads, [
      { id: 'ap-bg-1', name: 'bash', args: { command: 'ls' }, agentId: 'agent-bg' },
    ])
    off()
  } finally {
    await fork.dispose()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWs
    localStorage.removeItem('biu.account.token')
    localStorage.removeItem('biu.workspaceId')
  }
})

test('WS terminal/session-exit emits biu:terminal-session-exit app event and dispatches via onMessage', async () => {
  resetWorkspaceEndpoint()
  localStorage.setItem('biu.account.token', 'tok_term_exit')
  localStorage.setItem('biu.workspaceId', 'ws_term_exit')

  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  const sockets: FakeSocket[] = []

  class MockWebSocket extends FakeSocket {
    constructor(url: string) {
      super(url, sockets)
    }
  }

  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ seq: 1, plugins: [], collections: [] }),
  }) as Response) as typeof fetch
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket

  const appEvents: unknown[] = []
  const onAppExit = (ev: Event) => {
    appEvents.push((ev as CustomEvent).detail)
  }
  window.addEventListener('biu:terminal-session-exit', onAppExit)

  const ctx = new Context()
  const stateCalls: unknown[] = []
  ctx.provide('sessionView' as never)
  ctx.set(
    'sessionView' as never,
    {
      applyAgentState: (snap: unknown) => {
        stateCalls.push(snap)
      },
    } as never,
  )
  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))
    const svc = ctx.get('snapshot') as snapshot.SnapshotService
    const busPayloads: unknown[] = []
    const off = svc.onMessage('terminal/session-exit', (payload) => busPayloads.push(payload))

    assert.equal(sockets.length, 1)
    sockets[0]!.emitOpen()
    sockets[0]!.emitMessage(
      JSON.stringify({
        type: 'terminal/session-exit',
        payload: { sessionId: 'agent-ag-9', agentId: 'ag-9', exitCode: 0 },
      }),
    )

    assert.deepEqual(appEvents, [{ sessionId: 'agent-ag-9', agentId: 'ag-9', exitCode: 0 }])
    assert.deepEqual(busPayloads, [{ sessionId: 'agent-ag-9', agentId: 'ag-9', exitCode: 0 }])

    // PERF-05: `agent/state` dispatches once via onMessage bus and never double-calls direct view.applyAgentState
    const busAgentStates: unknown[] = []
    const offAgentState = svc.onMessage('agent/state', (payload) => busAgentStates.push(payload))
    const snapPayload = {
      agentId: 'ag-9',
      revision: 42,
      state: 'working',
      step: 0,
      engine: { kind: 'native' },
      updatedAt: 1000,
    }
    sockets[0]!.emitMessage(
      JSON.stringify({
        type: 'agent/state',
        payload: snapPayload,
      }),
    )
    assert.equal(stateCalls.length, 0, 'direct sessionView.applyAgentState must not be double-dispatched')
    assert.deepEqual(busAgentStates, [snapPayload])
    offAgentState()
    off()
  } finally {
    window.removeEventListener('biu:terminal-session-exit', onAppExit)
    await fork.dispose()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWs
    localStorage.removeItem('biu.account.token')
    localStorage.removeItem('biu.workspaceId')
  }
})

test('PERF-06: WS v2 protocol param, ref-counted subscribeAgent batching, reconnect re-send, subscriptions/ack, and agent/state-batch', async () => {
  resetWorkspaceEndpoint()
  clearAgentStatusesForTests()
  localStorage.setItem('biu.account.token', 'tok_v2')
  localStorage.setItem('biu.workspaceId', 'ws_v2')

  const originalFetch = globalThis.fetch
  const originalWs = globalThis.WebSocket
  const sockets: FakeSocket[] = []

  class MockWebSocket extends FakeSocket {
    constructor(url: string) {
      super(url, sockets)
    }
  }

  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    json: async () => ({ seq: 1, plugins: [], collections: [] }),
  }) as Response) as typeof fetch
  globalThis.WebSocket = MockWebSocket as unknown as typeof WebSocket

  const ackHeadSeqsCalls: Array<Record<string, number>> = []
  const ctx = new Context()
  ctx.provide('sessionView' as never)
  ctx.set(
    'sessionView' as never,
    {
      reconcileAgentHeadSeqs: (headSeqs: Record<string, number>) => {
        ackHeadSeqsCalls.push(headSeqs)
      },
    } as never,
  )

  const fork = ctx.plugin(snapshot)
  try {
    await fork
    await new Promise((resolve) => setTimeout(resolve, 40))
    const svc = ctx.get('snapshot') as snapshot.SnapshotService

    assert.equal(sockets.length, 1)
    assert.match(sockets[0]!.url, /[?&]protocol=v2\b/)

    // sendControl returns false before socket opens
    assert.equal(svc.sendControl({ type: 'ping' }), false)

    // Subscribe twice to same agent + once to another agent before open
    const unsubA1 = svc.subscribeAgent('ag-a')
    const unsubA2 = svc.subscribeAgent('ag-a')
    const unsubB = svc.subscribeAgent('ag-b')
    assert.deepEqual(svc.getSubscribedAgents(), ['ag-a', 'ag-b'])

    // Opening WS immediately sends subscriptions/set with current agents + stateBatch capability
    sockets[0]!.emitOpen()
    assert.equal(sockets[0]!.sent.length, 1)
    assert.deepEqual(JSON.parse(sockets[0]!.sent[0]!), {
      type: 'subscriptions/set',
      payload: {
        agents: ['ag-a', 'ag-b'],
        stateSummary: true,
        capabilities: { stateBatch: true },
      },
    })

    // Releasing one ref on ag-a keeps ag-a subscribed (no extra control frame sent)
    unsubA1()
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(sockets[0]!.sent.length, 1)
    assert.deepEqual(svc.getSubscribedAgents(), ['ag-a', 'ag-b'])

    // Rapid unsubscribe ag-b + subscribe ag-c coalesces into ONE subscriptions/set control frame
    unsubB()
    const unsubC = svc.subscribeAgent('ag-c')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(sockets[0]!.sent.length, 2)
    assert.deepEqual(JSON.parse(sockets[0]!.sent[1]!), {
      type: 'subscriptions/set',
      payload: {
        agents: ['ag-a', 'ag-c'],
        stateSummary: true,
        capabilities: { stateBatch: true },
      },
    })

    // subscriptions/ack forwards agentHeadSeqs and records workspaceSeq
    sockets[0]!.emitMessage(
      JSON.stringify({
        type: 'subscriptions/ack',
        payload: {
          agents: ['ag-a', 'ag-c'],
          agentHeadSeqs: { 'ag-a': 120, 'ag-c': 55 },
          workspaceSeq: 900,
        },
      }),
    )
    assert.deepEqual(ackHeadSeqsCalls, [{ 'ag-a': 120, 'ag-c': 55 }])

    // agent/state-batch applies all coarse items in one pass to atomic agent-status store
    sockets[0]!.emitMessage(
      JSON.stringify({
        type: 'agent/state-batch',
        payload: {
          items: [
            { agentId: 'ag-a', revision: 4, state: 'working' },
            { agentId: 'ag-c', revision: 7, state: 'waiting', waitingCount: 3 },
          ],
        },
      }),
    )
    assert.equal(getAgentStatus('ag-a')?.state, 'working')
    assert.equal(getAgentCoarseState('ag-c')?.state, 'waiting')
    assert.equal(getAgentCoarseState('ag-c')?.summary, 'Waiting for 3 approvals')

    // Reconnect re-sends current subscriptions automatically on new socket open
    ;(svc as unknown as { connect: () => void }).connect()
    await new Promise((resolve) => setTimeout(resolve, 25))
    assert.equal(sockets.length, 2)
    assert.match(sockets[1]!.url, /[?&]afterSeq=900\b/)
    sockets[1]!.emitOpen()
    assert.equal(sockets[1]!.sent.length, 1)
    assert.deepEqual(JSON.parse(sockets[1]!.sent[0]!), {
      type: 'subscriptions/set',
      payload: {
        agents: ['ag-a', 'ag-c'],
        stateSummary: true,
        capabilities: { stateBatch: true },
      },
    })

    unsubA2()
    unsubC()
  } finally {
    await fork.dispose()
    clearAgentStatusesForTests()
    globalThis.fetch = originalFetch
    globalThis.WebSocket = originalWs
    localStorage.removeItem('biu.account.token')
    localStorage.removeItem('biu.workspaceId')
  }
})
