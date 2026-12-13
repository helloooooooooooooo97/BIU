import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { ReplyError, type Redis } from 'ioredis'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import { getAgentDispatchPort, getRealtimePort } from '@biu/host-runtime/ports'
import * as redisRealtimePlugin from './redis-realtime.ts'
import * as redisDispatchPlugin from './redis-agent-dispatch.ts'

class MockRedisBroker {
  readonly kv = new Map<string, { value: string; expiresAt: number | null }>()
  readonly zsets = new Map<string, Array<{ score: number; member: string }>>()
  readonly lists = new Map<string, string[]>()
  readonly subs = new Map<string, Set<MockRedisClient>>()
  readonly brpopWaiters: Array<{
    key: string
    client: MockRedisClient
    resolve: (v: [string, string] | null) => void
  }> = []
  disableGetDel = false

  getKv(key: string): string | null {
    const entry = this.kv.get(key)
    if (!entry) return null
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      this.kv.delete(key)
      return null
    }
    return entry.value
  }

  createClient = (): Redis => new MockRedisClient(this) as unknown as Redis
}

class MockRedisClient extends EventEmitter {
  private readonly broker: MockRedisBroker
  private readonly channels = new Set<string>()
  private closed = false

  constructor(broker: MockRedisBroker) {
    super()
    this.broker = broker
  }

  async set(key: string, value: string, pxToken?: string, px?: number, nx?: string): Promise<'OK' | null> {
    if (nx === 'NX' && this.broker.getKv(key) !== null) return null
    const expiresAt = pxToken === 'PX' && typeof px === 'number' ? Date.now() + px : null
    this.broker.kv.set(key, { value, expiresAt })
    return 'OK'
  }

  async get(key: string): Promise<string | null> {
    return this.broker.getKv(key)
  }

  async del(key: string): Promise<number> {
    return this.broker.kv.delete(key) ? 1 : 0
  }

  async getdel(key: string): Promise<string | null> {
    if (this.broker.disableGetDel) {
      throw new ReplyError("ERR unknown command 'GETDEL'")
    }
    const val = this.broker.getKv(key)
    this.broker.kv.delete(key)
    return val
  }

  async eval(script: string, _numKeys: number, key: string, ...argv: Array<string | number>): Promise<unknown> {
    if (script.includes('ZREMRANGEBYSCORE')) {
      const now = Number(argv[0])
      const windowMs = Number(argv[1])
      const limit = Number(argv[2])
      const member = String(argv[3])
      const entries = (this.broker.zsets.get(key) ?? [])
        .filter((e) => e.score > now - windowMs)
        .sort((a, b) => a.score - b.score)
      if (entries.length >= limit) {
        this.broker.zsets.set(key, entries)
        const oldest = entries[0]?.score ?? now
        const retryAfterSec = Math.max(1, Math.ceil(Math.max(1, oldest + windowMs - now) / 1000))
        return [0, 0, retryAfterSec]
      }
      entries.push({ score: now, member })
      this.broker.zsets.set(key, entries)
      return [1, Math.max(0, limit - entries.length), 0]
    }
    if (script.includes("redis.call('GET', KEYS[1]) == ARGV[1]")) {
      if (this.broker.getKv(key) === String(argv[0])) {
        this.broker.kv.delete(key)
        return 1
      }
      return 0
    }
    if (script.includes("redis.call('GET', KEYS[1])")) {
      const val = this.broker.getKv(key)
      if (val !== null) this.broker.kv.delete(key)
      return val
    }
    throw new ReplyError('ERR unsupported Lua script')
  }

  async subscribe(channel: string): Promise<number> {
    this.channels.add(channel)
    let set = this.broker.subs.get(channel)
    if (!set) {
      set = new Set()
      this.broker.subs.set(channel, set)
    }
    set.add(this)
    return this.channels.size
  }

  async unsubscribe(channel: string): Promise<number> {
    this.channels.delete(channel)
    this.broker.subs.get(channel)?.delete(this)
    return this.channels.size
  }

  async publish(channel: string, payload: string): Promise<number> {
    const targets = this.broker.subs.get(channel)
    if (!targets) return 0
    let count = 0
    for (const target of [...targets]) {
      if (!target.closed) {
        queueMicrotask(() => {
          if (!target.closed) target.emit('message', channel, payload)
        })
        count += 1
      }
    }
    return count
  }

  async lpush(key: string, value: string): Promise<number> {
    const idx = this.broker.brpopWaiters.findIndex((w) => w.key === key && !w.client.closed)
    if (idx !== -1) {
      const [waiter] = this.broker.brpopWaiters.splice(idx, 1)
      waiter!.resolve([key, value])
      return this.broker.lists.get(key)?.length ?? 0
    }
    let list = this.broker.lists.get(key)
    if (!list) {
      list = []
      this.broker.lists.set(key, list)
    }
    list.unshift(value)
    return list.length
  }

  async brpop(key: string): Promise<[string, string] | null> {
    if (this.closed) return null
    const list = this.broker.lists.get(key)
    if (list && list.length > 0) return [key, list.pop()!]
    return new Promise<[string, string] | null>((resolve) => {
      this.broker.brpopWaiters.push({ key, client: this, resolve })
    })
  }

  disconnect(): void {
    this.closed = true
    for (const ch of this.channels) this.broker.subs.get(ch)?.delete(this)
    this.channels.clear()
    for (let i = this.broker.brpopWaiters.length - 1; i >= 0; i -= 1) {
      if (this.broker.brpopWaiters[i]!.client === this) {
        const [waiter] = this.broker.brpopWaiters.splice(i, 1)
        waiter!.resolve(null)
      }
    }
  }
}

const cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

test('RedisRealtimeDriver handles cross-node pub/sub with echo suppression, WS tickets (GETDEL + Lua fallback), rate limits, ephemeral KV, and locks', async () => {
  const broker = new MockRedisBroker()
  const ctxA = new Context()
  const ctxB = new Context()
  await ctxA.plugin(redisRealtimePlugin, {
    url: 'redis://mock:6379',
    prefix: 'test:',
    nodeId: 'node-a',
    createClient: broker.createClient,
  })
  await ctxB.plugin(redisRealtimePlugin, {
    url: 'redis://mock:6379',
    prefix: 'test:',
    nodeId: 'node-b',
    createClient: broker.createClient,
  })
  cleanups.push(() => ctxA.fiber.dispose(), () => ctxB.fiber.dispose())

  const rtA = getRealtimePort(ctxA)!
  const rtB = getRealtimePort(ctxB)!
  assert.equal(rtA.driver, 'redis')
  assert.equal(rtA.isDistributed, true)

  // Cross-node pub/sub + echo suppression
  const receivedA: unknown[] = []
  const receivedB: unknown[] = []
  const unsubA = rtA.subscribe('biu:ws:broadcast', (msg) => receivedA.push(msg))
  const unsubB = rtB.subscribe('biu:ws:broadcast', (msg) => receivedB.push(msg))
  await Promise.resolve()

  await rtA.publish('biu:ws:broadcast', { kind: 'ping', seq: 1 })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(receivedA.length, 1, 'origin node delivers locally once without echo')
  assert.equal(receivedB.length, 1, 'peer node receives cross-node message')
  assert.equal((receivedB[0] as { originNodeId?: string }).originNodeId, 'node-a')

  unsubB()
  await Promise.resolve()
  await rtA.publish('biu:ws:broadcast', { kind: 'ping', seq: 2 })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(receivedA.length, 2)
  assert.equal(receivedB.length, 1)
  unsubA()

  // Single-use cross-node WS ticket
  const now = Date.now()
  const issued = await rtA.issueWsTicket({
    accountId: 'acc-1',
    workspaceId: 'ws-1',
    sessionToken: 'tok-1',
    ttlMs: 15_000,
    now,
  })
  assert.deepEqual(await rtB.consumeWsTicket(issued.ticket, now + 500), {
    accountId: 'acc-1',
    workspaceId: 'ws-1',
    sessionToken: 'tok-1',
    exp: now + 15_000,
  })
  assert.equal(await rtA.consumeWsTicket(issued.ticket, now + 500), null)

  // Redis <6.2 GETDEL Lua fallback
  broker.disableGetDel = true
  const tLegacy = await rtA.issueWsTicket({
    accountId: 'acc-legacy',
    workspaceId: 'ws-legacy',
    sessionToken: 'tok-legacy',
    ttlMs: 10_000,
    now,
  })
  assert.equal((await rtB.consumeWsTicket(tLegacy.ticket, now + 100))?.accountId, 'acc-legacy')
  assert.equal(await rtB.consumeWsTicket(tLegacy.ticket, now + 100), null)

  // Sliding-window rate limit
  assert.deepEqual(await rtA.checkRateLimit('auth:10.0.0.1', { windowMs: 60_000, maxAttempts: 2, now }), {
    allowed: true,
    remaining: 1,
    retryAfterSec: 0,
  })
  assert.deepEqual(await rtB.checkRateLimit('auth:10.0.0.1', { windowMs: 60_000, maxAttempts: 2, now: now + 100 }), {
    allowed: true,
    remaining: 0,
    retryAfterSec: 0,
  })
  const blocked = await rtA.checkRateLimit('auth:10.0.0.1', { windowMs: 60_000, maxAttempts: 2, now: now + 200 })
  assert.equal(blocked.allowed, false)
  assert.ok(blocked.retryAfterSec >= 1)

  // Ephemeral KV
  await rtA.setEphemeral('presence:u1', 'online', 5_000)
  assert.equal(await rtB.getEphemeral('presence:u1'), 'online')
  await rtB.deleteEphemeral('presence:u1')
  assert.equal(await rtA.getEphemeral('presence:u1'), null)

  // Owner-checked locks
  assert.equal(await rtA.acquireLock('doc:1', 'owner-a', 5_000), true)
  assert.equal(await rtB.acquireLock('doc:1', 'owner-b', 5_000), false)
  assert.equal(await rtB.releaseLock('doc:1', 'owner-b'), false)
  assert.equal(await rtA.releaseLock('doc:1', 'owner-a'), true)
  assert.equal(await rtB.acquireLock('doc:1', 'owner-b', 5_000), true)
})

test('RedisAgentDispatchDriver orchestrates cloud-api <-> cloud-worker execution, tenant scope, error propagation, and cross-node cancel', async () => {
  const broker = new MockRedisBroker()
  const apiCtx = new Context()
  await apiCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'cluster:',
    workerEnabled: false,
    dispatchTimeoutMs: 5_000,
    createClient: broker.createClient,
  })
  cleanups.push(() => apiCtx.fiber.dispose())

  const workerCtx = new Context()
  const observed: Array<{ sessionId: string; prompt: string; accountId: string; workspaceId: string }> = []
  let cancelCalledFor: string | null = null
  let resolveSlowTurn!: (v: { text: string; steps: unknown[] }) => void
  let slowTurnStarted!: () => void
  const slowTurnStartedPromise = new Promise<void>((r) => {
    slowTurnStarted = r
  })

  const handles = new Map<string, { sessionId: string; send: (p: string) => Promise<{ text: string; steps: unknown[] }>; cancel: () => void }>()
  workerCtx.provide('agents' as never, {
    get: (id: string) => handles.get(id),
    create: async (id = 'auto') => {
      const handle = {
        sessionId: id,
        send: async (prompt: string) => {
          observed.push({
            sessionId: id,
            prompt,
            accountId: currentAccountId(),
            workspaceId: currentRequestWorkspaceId(),
          })
          if (prompt === 'fail-now') throw new Error('simulated worker llm failure')
          if (prompt === 'slow-turn') {
            slowTurnStarted()
            return new Promise<{ text: string; steps: unknown[] }>((resolve) => {
              resolveSlowTurn = resolve
            })
          }
          return { text: `worker-reply:${prompt}`, steps: [{ n: 1 }, { n: 2 }] }
        },
        cancel: () => {
          cancelCalledFor = id
          resolveSlowTurn?.({ text: 'cancelled', steps: [] })
        },
      }
      handles.set(id, handle)
      return handle
    },
  } as never)

  await workerCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'cluster:',
    workerEnabled: true,
    workerConcurrency: 4,
    createClient: broker.createClient,
  })
  cleanups.push(() => workerCtx.fiber.dispose())

  const apiDispatch = getAgentDispatchPort(apiCtx)!
  assert.equal(apiDispatch.driver, 'redis')
  assert.equal(apiDispatch.isDistributed, true)

  const res = await apiDispatch.dispatchSessionTurn({
    sessionId: 'sess-101',
    prompt: 'hello worker',
    accountId: 'acc-42',
    workspaceId: 'ws-99',
  })
  assert.deepEqual(res, { text: 'worker-reply:hello worker', sessionId: 'sess-101', steps: 2 })
  assert.deepEqual(observed[0], {
    sessionId: 'sess-101',
    prompt: 'hello worker',
    accountId: 'acc-42',
    workspaceId: 'ws-99',
  })

  await assert.rejects(
    () => apiDispatch.dispatchSessionTurn({ sessionId: 'sess-101', prompt: 'fail-now' }),
    /simulated worker llm failure/,
  )

  const slowPending = apiDispatch.dispatchSessionTurn({ sessionId: 'sess-cancel', prompt: 'slow-turn' })
  await slowTurnStartedPromise
  assert.equal(await apiDispatch.cancelSessionTurn?.('sess-cancel'), true)
  assert.equal((await slowPending).text, 'cancelled')
  assert.equal(cancelCalledFor, 'sess-cancel')
})

test('RedisAgentDispatchDriver supports localFallback when worker is disabled and local agents exist', async () => {
  const broker = new MockRedisBroker()
  const ctx = new Context()
  ctx.provide('agents' as never, {
    get: () => undefined,
    create: async (id = 's') => ({
      sessionId: id,
      send: async (prompt: string) => ({ text: `local:${prompt}`, steps: [1] }),
    }),
  } as never)

  await ctx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    workerEnabled: false,
    localFallback: true,
    createClient: broker.createClient,
  })
  cleanups.push(() => ctx.fiber.dispose())

  const res = await getAgentDispatchPort(ctx)!.dispatchSessionTurn({ sessionId: 'sess-local', prompt: 'hi' })
  assert.deepEqual(res, { text: 'local:hi', sessionId: 'sess-local', steps: 1 })
})

test('RedisRealtimeDriver and RedisAgentDispatchDriver register observability gauges and dispose them cleanly', async () => {
  const broker = new MockRedisBroker()
  const createdRealtimeClients: MockRedisClient[] = []
  const createdDispatchClients: MockRedisClient[] = []
  let failNextPublish = false

  const makeMockObs = () => {
    const gauges = new Map<string, () => Record<string, number>>()
    return {
      gauges,
      port: {
        registerGauge(name: string, fn: () => Record<string, number>) {
          gauges.set(name, fn)
          return () => {
            if (gauges.get(name) === fn) gauges.delete(name)
          }
        },
      },
    }
  }

  // 1. RedisRealtimeDriver with late-provided observability via ctx.inject
  const rtObs = makeMockObs()
  const rtCtxA = new Context()
  const rtCtxB = new Context()
  await rtCtxA.plugin(redisRealtimePlugin, {
    url: 'redis://mock:6379',
    prefix: 'obs:',
    nodeId: 'obs-a',
    createClient: () => {
      const c = new MockRedisClient(broker)
      const origPublish = c.publish.bind(c)
      c.publish = async (ch: string, payload: string) => {
        if (failNextPublish) {
          failNextPublish = false
          throw new Error('simulated publish failure')
        }
        return origPublish(ch, payload)
      }
      createdRealtimeClients.push(c)
      return c as unknown as Redis
    },
  })
  await rtCtxB.plugin(redisRealtimePlugin, {
    url: 'redis://mock:6379',
    prefix: 'obs:',
    nodeId: 'obs-b',
    createClient: broker.createClient,
  })
  cleanups.push(() => rtCtxA.fiber.dispose(), () => rtCtxB.fiber.dispose())

  // Mount observability AFTER driver to verify ctx.inject(['observability'], ...)
  rtCtxA.provide('observability' as never, rtObs.port as never)
  await Promise.resolve()

  const readRt = () => rtObs.gauges.get('redisRealtime')?.()
  assert.ok(rtObs.gauges.has('redisRealtime'), 'redisRealtime gauge should be registered')
  assert.deepEqual(readRt(), {
    connected: 0,
    published: 0,
    publishErrors: 0,
    received: 0,
    subscribedChannels: 0,
    reconnects: 0,
  })

  // Simulate connect + reconnect events: both cmd and sub must be connected for connected=1
  createdRealtimeClients[0]!.emit('ready')
  assert.equal(readRt()?.connected, 0, 'only cmd connected must report connected=0 until sub is also ready')
  createdRealtimeClients[1]!.emit('ready')
  assert.equal(readRt()?.connected, 1)
  createdRealtimeClients[0]!.emit('reconnecting')
  assert.equal(readRt()?.connected, 0)
  assert.equal(readRt()?.reconnects, 1)
  createdRealtimeClients[0]!.emit('ready')
  assert.equal(readRt()?.connected, 1)

  const rtA = getRealtimePort(rtCtxA)!
  const rtB = getRealtimePort(rtCtxB)!
  const unsubA = rtA.subscribe('events', () => undefined)
  await Promise.resolve()
  assert.equal(readRt()?.subscribedChannels, 1)

  await rtA.publish('events', { ok: true })
  failNextPublish = true
  await rtA.publish('events', { ok: false })
  await rtB.publish('events', { from: 'b' })
  await new Promise((r) => setTimeout(r, 10))

  assert.deepEqual(readRt(), {
    connected: 1,
    published: 1,
    publishErrors: 1,
    received: 1,
    subscribedChannels: 1,
    reconnects: 1,
  })

  unsubA()
  assert.equal(readRt()?.subscribedChannels, 0)

  await rtCtxA.fiber.dispose()
  assert.equal(rtObs.gauges.has('redisRealtime'), false, 'redisRealtime gauge must unregister on dispose')

  // 2. RedisAgentDispatchDriver with pre-provided observability
  const apiObs = makeMockObs()
  const workerObs = makeMockObs()
  const apiCtx = new Context()
  apiCtx.provide('observability' as never, apiObs.port as never)
  await apiCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'obs-disp:',
    workerEnabled: false,
    dispatchTimeoutMs: 5_000,
    createClient: () => {
      const c = new MockRedisClient(broker)
      createdDispatchClients.push(c)
      return c as unknown as Redis
    },
  })
  cleanups.push(() => apiCtx.fiber.dispose())

  let releaseWorkerTurn!: () => void
  const workerTurnGate = new Promise<void>((r) => {
    releaseWorkerTurn = r
  })
  let turnEntered!: () => void
  const turnEnteredPromise = new Promise<void>((r) => {
    turnEntered = r
  })

  const workerCtx = new Context()
  workerCtx.provide('observability' as never, workerObs.port as never)
  workerCtx.provide('agents' as never, {
    get: () => undefined,
    create: async (id = 's') => ({
      sessionId: id,
      send: async (prompt: string) => {
        if (prompt === 'hold') {
          turnEntered()
          await workerTurnGate
          return { text: 'held-ok', steps: [] }
        }
        throw new Error('forced worker error')
      },
    }),
  } as never)
  await workerCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'obs-disp:',
    workerEnabled: true,
    createClient: () => {
      const c = new MockRedisClient(broker)
      c.emit('ready')
      return c as unknown as Redis
    },
  })
  cleanups.push(() => workerCtx.fiber.dispose())

  const readApiDisp = () => apiObs.gauges.get('redisDispatch')?.()
  const readWorkerDisp = () => workerObs.gauges.get('redisDispatch')?.()
  assert.ok(apiObs.gauges.has('redisDispatch'))
  assert.ok(workerObs.gauges.has('redisDispatch'))

  createdDispatchClients[0]!.emit('ready')
  assert.equal(readApiDisp()?.connected, 0, 'only cmd ready must report connected=0 until sub is also ready')
  createdDispatchClients[1]!.emit('ready')
  assert.equal(readApiDisp()?.connected, 1)

  const pending = getAgentDispatchPort(apiCtx)!.dispatchSessionTurn({ sessionId: 'obs-sess', prompt: 'hold' })
  await turnEnteredPromise
  assert.equal(readApiDisp()?.enqueued, 1)
  assert.equal(readWorkerDisp()?.dequeued, 1)
  assert.equal(readWorkerDisp()?.activeWorkers, 1)

  releaseWorkerTurn()
  assert.equal((await pending).text, 'held-ok')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(readWorkerDisp()?.activeWorkers, 0)

  await assert.rejects(
    () => getAgentDispatchPort(apiCtx)!.dispatchSessionTurn({ sessionId: 'obs-sess', prompt: 'boom' }),
    /forced worker error/,
  )
  assert.equal(readApiDisp()?.enqueued, 2)
  assert.ok((readApiDisp()?.errors ?? 0) >= 1)
  assert.equal(readWorkerDisp()?.dequeued, 2)
  assert.ok((readWorkerDisp()?.errors ?? 0) >= 1)

  await apiCtx.fiber.dispose()
  await workerCtx.fiber.dispose()
  assert.equal(apiObs.gauges.has('redisDispatch'), false, 'api redisDispatch gauge must unregister on dispose')
  assert.equal(workerObs.gauges.has('redisDispatch'), false, 'worker redisDispatch gauge must unregister on dispose')
})
