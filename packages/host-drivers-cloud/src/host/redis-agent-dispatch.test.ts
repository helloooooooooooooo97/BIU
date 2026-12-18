import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { afterEach, test, vi } from 'vitest'
import { Context } from 'cordis'
import { ReplyError, type Redis } from 'ioredis'
import { getAgentDispatchPort } from '@biu/host-runtime/ports'
import * as redisDispatchPlugin from './redis-agent-dispatch.ts'

class MockRedisBroker {
  readonly kv = new Map<string, { value: string; expiresAt: number | null }>()
  readonly lists = new Map<string, string[]>()
  readonly subs = new Map<string, Set<MockRedisClient>>()
  readonly brpopWaiters: Array<{
    key: string
    client: MockRedisClient
    resolve: (v: [string, string] | null) => void
  }> = []
  renewCalls = 0
  setCalls: Array<{ key: string; value: string; px?: number; nx?: string }> = []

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
    this.broker.setCalls.push({ key, value, px, nx })
    if (nx === 'NX' && this.broker.getKv(key) !== null) return null
    const expiresAt = pxToken === 'PX' && typeof px === 'number' ? Date.now() + px : null
    this.broker.kv.set(key, { value, expiresAt })
    return 'OK'
  }

  async get(key: string): Promise<string | null> {
    return this.broker.getKv(key)
  }

  async eval(script: string, _numKeys: number, key: string, ...argv: Array<string | number>): Promise<unknown> {
    if (script.includes('PEXPIRE')) {
      const owner = String(argv[0])
      const ttlMs = Number(argv[1])
      if (this.broker.getKv(key) === owner) {
        this.broker.kv.set(key, { value: owner, expiresAt: Date.now() + ttlMs })
        this.broker.renewCalls += 1
        return 1
      }
      return 0
    }
    if (script.includes("redis.call('GET', KEYS[1]) == ARGV[1]")) {
      if (this.broker.getKv(key) === String(argv[0])) {
        this.broker.kv.delete(key)
        return 1
      }
      return 0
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
  vi.useRealTimers()
  for (const fn of cleanups.splice(0).reverse()) await fn()
})

test('D3(a): cancel arriving while agents.create is pending skips handle.send immediately', async () => {
  const broker = new MockRedisBroker()
  const apiCtx = new Context()
  await apiCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'd3a:',
    workerEnabled: false,
    dispatchTimeoutMs: 5_000,
    createClient: broker.createClient,
  })
  cleanups.push(() => apiCtx.fiber.dispose())

  let createEntered!: () => void
  const createEnteredPromise = new Promise<void>((r) => {
    createEntered = r
  })
  let releaseCreate!: () => void
  const releaseCreatePromise = new Promise<void>((r) => {
    releaseCreate = r
  })
  let sendCalls = 0
  let cancelCalls = 0

  const workerCtx = new Context()
  workerCtx.provide('agents' as never, {
    get: () => undefined,
    create: async (id: string) => {
      createEntered()
      await releaseCreatePromise
      return {
        agentId: id,
        send: async () => {
          sendCalls += 1
          return { text: 'should-never-run', steps: [{ n: 1 }] }
        },
        cancel: () => {
          cancelCalls += 1
        },
      }
    },
  } as never)

  await workerCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'd3a:',
    workerEnabled: true,
    createClient: broker.createClient,
  })
  cleanups.push(() => workerCtx.fiber.dispose())

  const apiDispatch = getAgentDispatchPort(apiCtx)!
  const dispatchPromise = apiDispatch.dispatchSessionTurn({
    agentId: 'sess-cancel-before-start',
    prompt: 'do not run',
  })

  await createEnteredPromise
  await apiDispatch.cancelSessionTurn?.('sess-cancel-before-start')
  // Let pub/sub microtask deliver the cancel message to the worker before create resolves
  await new Promise((r) => setTimeout(r, 10))
  releaseCreate()

  const result = await dispatchPromise
  assert.equal(sendCalls, 0, 'handle.send must not be called when cancelled before start')
  assert.equal(cancelCalls, 1)
  assert.equal(result.text, '')
  assert.equal(result.steps, 0)
})

test('D3(b): lease renewal watchdog extends lock TTL across long turns and clears timer on completion', async () => {
  vi.useFakeTimers()
  const broker = new MockRedisBroker()
  const apiCtx = new Context()
  await apiCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'd3b:',
    workerEnabled: false,
    dispatchTimeoutMs: 30_000,
    lockTtlMs: 6_000,
    createClient: broker.createClient,
  })
  cleanups.push(() => apiCtx.fiber.dispose())

  let turnStarted!: () => void
  const turnStartedPromise = new Promise<void>((r) => {
    turnStarted = r
  })
  let finishTurn!: () => void
  const finishTurnPromise = new Promise<void>((r) => {
    finishTurn = r
  })

  const workerCtx = new Context()
  workerCtx.provide('agents' as never, {
    get: () => undefined,
    create: async (id: string) => ({
      agentId: id,
      send: async () => {
        turnStarted()
        await finishTurnPromise
        return { text: 'long-turn-ok', steps: [{ n: 1 }] }
      },
      cancel: () => {},
    }),
  } as never)

  await workerCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'd3b:',
    workerEnabled: true,
    dispatchTimeoutMs: 30_000,
    lockTtlMs: 6_000,
    createClient: broker.createClient,
  })
  cleanups.push(() => workerCtx.fiber.dispose())

  const apiDispatch = getAgentDispatchPort(apiCtx)!
  const turnPromise = apiDispatch.dispatchSessionTurn({
    agentId: 'sess-long-lease',
    prompt: 'multi-step',
  })

  await turnStartedPromise
  // Advance past original 6000ms TTL (renew runs every 2000ms)
  await vi.advanceTimersByTimeAsync(8_500)
  assert.ok(broker.renewCalls >= 4, `expected >= 4 lease renewals, got ${broker.renewCalls}`)
  assert.notEqual(
    broker.getKv('d3b:dispatch:lock:sess-long-lease'),
    null,
    'distributed lock must remain live past initial TTL due to watchdog renewal',
  )

  // A competing worker attempting NX acquisition must still fail
  const contender = broker.createClient()
  const stolen = await contender.set('d3b:dispatch:lock:sess-long-lease', 'other-worker', 'PX', 6_000, 'NX')
  assert.equal(stolen, null)

  finishTurn()
  const res = await turnPromise
  assert.equal(res.text, 'long-turn-ok')
  assert.equal(broker.getKv('d3b:dispatch:lock:sess-long-lease'), null, 'lock released after turn')

  const renewalsAfterFinish = broker.renewCalls
  await vi.advanceTimersByTimeAsync(6_000)
  assert.equal(broker.renewCalls, renewalsAfterFinish, 'renewal interval must be cleared in finally')
})

test('D3(b): localFallback acquires and releases Redis distributed lock when Redis is connected', async () => {
  const broker = new MockRedisBroker()
  const ctx = new Context()
  const observedLock: { value: string | null } = { value: null }

  ctx.provide('agents' as never, {
    get: () => undefined,
    create: async (id: string) => ({
      agentId: id,
      send: async () => {
        observedLock.value = broker.getKv(`d3c:dispatch:lock:${id}`)
        return { text: 'local-ok', steps: [] }
      },
      cancel: () => {},
    }),
  } as never)

  await ctx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'd3c:',
    workerEnabled: false,
    localFallback: true,
    dispatchTimeoutMs: 5_000,
    createClient: broker.createClient,
  })
  cleanups.push(() => ctx.fiber.dispose())

  const dispatch = getAgentDispatchPort(ctx)!
  const res = await dispatch.dispatchSessionTurn({
    agentId: 'sess-local-lock',
    prompt: 'hello local',
  })
  assert.equal(res.text, 'local-ok')
  assert.ok(observedLock.value?.startsWith('local:'), 'localFallback must hold Redis lock during execution')
  assert.equal(broker.getKv('d3c:dispatch:lock:sess-local-lock'), null, 'localFallback must release Redis lock')
})

test('propagates active traceId & clientRoute across Redis dispatch queue into worker agent trace context', async () => {
  const broker = new MockRedisBroker()
  const apiCtx = new Context()
  const workerCtx = new Context()

  // Provide minimal observability port on API side with an active HTTP trace
  apiCtx.provide('observability' as never, {
    currentTrace: () => ({
      traceId: 'api-req-trace-77',
      clientRoute: '/w/:id/chat',
      kind: 'http',
    }),
    registerGauge: () => () => {},
  } as never)

  const workerTraces: Array<{
    method: string
    pattern: string
    workspaceId?: string
    parentTraceId?: string
    clientRoute?: string
    kind?: string
  }> = []
  workerCtx.provide('observability' as never, {
    currentTrace: () => undefined,
    runWithTrace: (meta: (typeof workerTraces)[number], fn: () => unknown) => {
      workerTraces.push(meta)
      return fn()
    },
    registerGauge: () => () => {},
  } as never)

  workerCtx.provide('agents' as never, {
    get: () => undefined,
    create: async (id: string) => ({
      agentId: id,
      send: async () => ({ text: 'traced-worker-ok', steps: [1] }),
    }),
  } as never)

  await apiCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'tr:',
    workerEnabled: false,
    createClient: broker.createClient,
  })
  await workerCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'tr:',
    workerEnabled: true,
    createClient: broker.createClient,
  })
  cleanups.push(() => apiCtx.fiber.dispose())
  cleanups.push(() => workerCtx.fiber.dispose())

  const res = await getAgentDispatchPort(apiCtx)!.dispatchSessionTurn({
    agentId: 'sess-trace-prop',
    prompt: 'run with trace',
    workspaceId: 'ws-trace-1',
    accountId: 'acc-1',
  })
  assert.equal(res.text, 'traced-worker-ok')
  assert.equal(workerTraces.length, 1)
  assert.deepEqual(workerTraces[0], {
    method: 'AGENT',
    pattern: 'agent:turn',
    workspaceId: 'ws-trace-1',
    parentTraceId: 'api-req-trace-77',
    clientRoute: '/w/:id/chat',
    kind: 'agent',
  })
})

test('cancel arriving while job is queued or awaiting session lock aborts queued job without aborting a newer turn', async () => {
  const broker = new MockRedisBroker()
  const apiCtx = new Context()
  await apiCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'cancel-race:',
    workerEnabled: false,
    dispatchTimeoutMs: 5_000,
    createClient: broker.createClient,
  })
  cleanups.push(() => apiCtx.fiber.dispose())

  const sentPrompts: string[] = []
  const apiDispatch = getAgentDispatchPort(apiCtx)!

  // 1. Enqueue job BEFORE any worker is listening, then cancel while queued in Redis
  const queuedPromise = apiDispatch.dispatchSessionTurn({
    agentId: 'sess-queued-cancel',
    prompt: 'queued-do-not-run',
  })
  await new Promise((r) => setTimeout(r, 10))
  await apiDispatch.cancelSessionTurn?.('sess-queued-cancel')

  // Now start worker — it pops the already-cancelled job and must skip execution via dispatch:cancel-ts tombstone
  const workerCtx = new Context()
  workerCtx.provide('agents' as never, {
    get: () => undefined,
    create: async (id: string) => ({
      agentId: id,
      send: async (prompt: string) => {
        sentPrompts.push(prompt)
        return { text: `ran:${prompt}`, steps: [1] }
      },
      cancel: () => {},
    }),
  } as never)
  await workerCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'cancel-race:',
    workerEnabled: true,
    lockRetryMs: 10,
    createClient: broker.createClient,
  })
  cleanups.push(() => workerCtx.fiber.dispose())

  const cancelledRes = await queuedPromise
  assert.equal(cancelledRes.text, '')
  assert.equal(cancelledRes.steps, 0)
  assert.deepEqual(sentPrompts, [], 'cancelled queued job must never invoke handle.send')

  // 2. A newer turn dispatched AFTER the cancel must NOT be aborted by the stale cancel tombstone
  const newerRes = await apiDispatch.dispatchSessionTurn({
    agentId: 'sess-queued-cancel',
    prompt: 'fresh-turn-after-cancel',
  })
  assert.equal(newerRes.text, 'ran:fresh-turn-after-cancel')
  assert.deepEqual(sentPrompts, ['fresh-turn-after-cancel'])

  // 3. Cancel arriving while worker is blocked awaiting acquireSessionLock aborts the waiting job
  const holder = broker.createClient()
  await holder.set('cancel-race:dispatch:lock:sess-lock-wait', 'other-holder', 'PX', 10_000, 'NX')
  const lockWaitPromise = apiDispatch.dispatchSessionTurn({
    agentId: 'sess-lock-wait',
    prompt: 'blocked-on-lock',
  })
  await new Promise((r) => setTimeout(r, 25))
  await apiDispatch.cancelSessionTurn?.('sess-lock-wait')
  await new Promise((r) => setTimeout(r, 15))
  // Release external lock so worker acquires it and sees jobId cancellation
  broker.kv.delete('cancel-race:dispatch:lock:sess-lock-wait')

  const lockWaitRes = await lockWaitPromise
  assert.equal(lockWaitRes.text, '')
  assert.equal(lockWaitRes.steps, 0)
  assert.deepEqual(sentPrompts, ['fresh-turn-after-cancel'], 'job cancelled while awaiting lock must never run')
})

test('ignores Redis job payloads missing agentId (no legacy sessionId fallback) and processes canonical agentId jobs', async () => {
  const broker = new MockRedisBroker()
  const workerCtx = new Context()
  const seenAgentIds: string[] = []
  workerCtx.provide('agents' as never, {
    get: () => undefined,
    create: async (id: string) => ({
      agentId: id,
      send: async (prompt: string) => {
        seenAgentIds.push(id)
        return { text: `ok:${prompt}`, steps: [1] }
      },
      cancel: () => {},
    }),
  } as never)

  await workerCtx.plugin(redisDispatchPlugin, {
    url: 'redis://mock:6379',
    prefix: 'strict-agent:',
    workerEnabled: true,
    createClient: broker.createClient,
  })
  cleanups.push(() => workerCtx.fiber.dispose())

  const client = broker.createClient()
  const canonicalJobId = 'canonical-job-1'
  const replyCh = `strict-agent:dispatch:reply:${canonicalJobId}`
  const replyPromise = new Promise<string>((resolve) => {
    client.on('message', (ch: string, raw: string) => {
      if (ch === replyCh) resolve(raw)
    })
  })
  await client.subscribe(replyCh)
  // Push a payload with only legacy `sessionId` (must be skipped) followed by a canonical `agentId` job
  await client.lpush(
    'strict-agent:dispatch:queue',
    JSON.stringify({
      jobId: 'legacy-ignored-1',
      sessionId: 'agent-legacy-42',
      prompt: 'should be ignored',
      enqueuedAt: Date.now(),
    }),
  )
  await client.lpush(
    'strict-agent:dispatch:queue',
    JSON.stringify({
      jobId: canonicalJobId,
      agentId: 'agent-canonical-99',
      prompt: 'hello canonical',
      enqueuedAt: Date.now(),
    }),
  )

  const reply = JSON.parse(await replyPromise) as { ok: boolean; result?: { text: string; agentId: string; steps?: number } }
  assert.equal(reply.ok, true)
  assert.deepEqual(reply.result, { text: 'ok:hello canonical', agentId: 'agent-canonical-99', steps: 1 })
  assert.deepEqual(seenAgentIds, ['agent-canonical-99'])
})
