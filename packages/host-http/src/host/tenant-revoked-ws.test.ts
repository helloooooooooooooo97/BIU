import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import { HttpService } from './index.ts'

test('host-http disconnectTenantSockets closes only matching tenant sockets with 4403', () => {
  const ctx = new Context()
  const http = new HttpService(ctx, { port: 0 } as never)

  const closedCalls: Array<{ id: string; code: number; reason: string }> = []
  const makeSocket = (id: string) =>
    ({
      readyState: 1,
      OPEN: 1,
      close(code: number, reason: string) {
        closedCalls.push({ id, code, reason })
      },
      terminate() {
        closedCalls.push({ id, code: -1, reason: 'terminate' })
      },
    }) as never

  const sockA = makeSocket('sock-a')
  const sockB = makeSocket('sock-b')

  const internal = http as unknown as {
    registerSocket: (socket: unknown, meta: { accountId?: string; workspaceId?: string; token: string }) => void
  }
  internal.registerSocket(sockA, { accountId: 'acc-a', workspaceId: 'ws-a', token: 'tok-a' })
  internal.registerSocket(sockB, { accountId: 'acc-b', workspaceId: 'ws-b', token: 'tok-b' })

  const closed = http.disconnectTenantSockets(
    (meta) => meta.accountId === 'acc-a' && meta.workspaceId === 'ws-a',
    'tenant revoked',
  )
  assert.equal(closed, 1)
  assert.deepEqual(closedCalls, [{ id: 'sock-a', code: 4403, reason: 'tenant revoked' }])

  // Second call for ws-b closes sock-b
  const closed2 = http.disconnectTenantSockets((meta) => meta.workspaceId === 'ws-b', 'workspace deleted')
  assert.equal(closed2, 1)
  assert.equal(closedCalls.length, 2)
  assert.deepEqual(closedCalls[1], { id: 'sock-b', code: 4403, reason: 'workspace deleted' })
})

test('registerWsPath rejects duplicate path registration until disposed, and customSockets enforce maxWsPerAccount & sweep re-auth', async () => {
  const prevOnline = process.env.BIU_ONLINE
  const prevMaxWs = process.env.BIU_WS_MAX_PER_ACCOUNT
  process.env.BIU_ONLINE = '1'
  process.env.BIU_WS_MAX_PER_ACCOUNT = '2'
  const ctx = new Context()
  const http = new HttpService(ctx, { port: 0 } as never)
  try {
    // 1. Duplicate WS path registration is refused until disposed
    const dispose1 = http.ws('/ws/dup-check', () => {})
    assert.throws(() => http.ws('/ws/dup-check', () => {}), /already registered/)
    dispose1()
    const dispose2 = http.ws('/ws/dup-check', () => {})
    dispose2()

    // 2. customSockets enforces maxWsPerAccount cap and evicts oldest with 4429
    const closedEvents: Array<{ id: string; code: number; reason: string }> = []
    const makeSock = (id: string) => {
      const sock = {
        readyState: 1,
        OPEN: 1,
        ping(_d: unknown, _m: unknown, cb?: (err?: Error) => void) {
          cb?.()
        },
        close(code: number, reason: string) {
          closedEvents.push({ id, code, reason })
          sock.readyState = 3
        },
        terminate() {
          closedEvents.push({ id, code: -1, reason: 'terminate' })
          sock.readyState = 3
        },
      }
      return sock as never
    }

    const wsHub = (http as unknown as {
      wsHub: {
        registerCustomSocket: (socket: unknown, wss: unknown, meta: { accountId: string; workspaceId: string; token: string }) => void
        sweepSockets: (now?: number) => void
      }
    }).wsHub
    const fakeWss = {} as never
    const s1 = makeSock('c1')
    const s2 = makeSock('c2')
    const s3 = makeSock('c3')

    wsHub.registerCustomSocket(s1, fakeWss, { accountId: 'acc-1', workspaceId: 'ws-1', token: 'tok-1' })
    wsHub.registerCustomSocket(s2, fakeWss, { accountId: 'acc-1', workspaceId: 'ws-1', token: 'tok-1' })
    wsHub.registerCustomSocket(s3, fakeWss, { accountId: 'acc-1', workspaceId: 'ws-1', token: 'tok-1' })
    assert.deepEqual(closedEvents, [{ id: 'c1', code: 4429, reason: 'too many connections' }])

    // 3. sweepSockets re-validates customSockets token/membership and closes revoked ones with 4403
    let memberActive = false
    ctx.provide('account' as never)
    ctx.set('account' as never, {
      store: {
        accountByTokenAsync: async (t: string) => (t === 'tok-1' ? { id: 'acc-1' } : null),
        isMemberAsync: async () => memberActive,
      },
    } as never)
    await wsHub.sweepSockets(Date.now() + 200_000)
    assert.ok(
      closedEvents.some((e) => e.id === 'c2' && e.code === 4403),
      'expected c2 custom socket to be closed with 4403 when membership revoked',
    )
    assert.ok(
      closedEvents.some((e) => e.id === 'c3' && e.code === 4403),
      'expected c3 custom socket to be closed with 4403 when membership revoked',
    )
  } finally {
    await ctx.fiber.dispose()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevMaxWs === undefined) delete process.env.BIU_WS_MAX_PER_ACCOUNT
    else process.env.BIU_WS_MAX_PER_ACCOUNT = prevMaxWs
  }
})

test('emitTenantRevoked and emitWorkspaceDeleted bridge across distributed RealtimeBusPort to remote pods', async () => {
  const { emitTenantRevoked, emitWorkspaceDeleted, bindTenantLifecycleRealtime } = await import(
    '@biu/host-runtime/tenant-state'
  )
  type Handler = (msg: { channel: string; payload: unknown; originNodeId: string; ts: number }) => void
  const channels = new Map<string, Set<Handler>>()
  const makeBus = (nodeId: string) => ({
    driver: 'memory-dist',
    isDistributed: true,
    nodeId,
    publish(channel: string, payload: unknown) {
      for (const fn of [...(channels.get(channel) ?? [])]) {
        fn({ channel, payload, originNodeId: nodeId, ts: Date.now() })
      }
    },
    subscribe(channel: string, fn: Handler) {
      let set = channels.get(channel)
      if (!set) {
        set = new Set()
        channels.set(channel, set)
      }
      set.add(fn)
      return () => set?.delete(fn)
    },
  })

  const ctxA = new Context()
  const ctxB = new Context()
  ctxA.provide('realtime' as never)
  ctxA.set('realtime' as never, makeBus('pod-a') as never)
  ctxB.provide('realtime' as never)
  ctxB.set('realtime' as never, makeBus('pod-b') as never)

  bindTenantLifecycleRealtime(ctxA)
  bindTenantLifecycleRealtime(ctxB)

  const seenOnB: Array<{ type: string; payload: unknown }> = []
  ctxB.on('tenant/revoked', (p) => seenOnB.push({ type: 'tenant/revoked', payload: p }))
  ctxB.on('workspace/deleted', (p) => seenOnB.push({ type: 'workspace/deleted', payload: p }))

  try {
    emitTenantRevoked(ctxA, { accountId: 'acc-x', workspaceId: 'ws-x' })
    emitWorkspaceDeleted(ctxA, 'ws-y')
    assert.deepEqual(seenOnB, [
      { type: 'tenant/revoked', payload: { accountId: 'acc-x', workspaceId: 'ws-x' } },
      { type: 'workspace/deleted', payload: { workspaceId: 'ws-y' } },
    ])
  } finally {
    await ctxA.fiber.dispose()
    await ctxB.fiber.dispose()
  }
})
