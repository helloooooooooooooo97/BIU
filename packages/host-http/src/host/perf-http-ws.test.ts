/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { afterEach, describe, it, vi } from 'vitest'
import { Context } from 'cordis'
import { WebSocket } from 'ws'
import * as http from './index.ts'
import {
  DYNAMIC_COMPRESS_MIN_BYTES,
  encodeHttpPayloadAsync,
  getDynamicCompressStats,
  negotiateDynamicCompression,
  resetDynamicCompressStatsForTest,
  setLibuvQueueMsProvider,
} from './compress.ts'
import { isLoopbackHttpRequest } from './observability.ts'
import { SessionChunkCoalescer } from './ws-hub/chunk-coalescer.ts'
import { AgentStateSummaryCoalescer } from './ws-hub/state-summary-coalescer.ts'
import { MAX_SUBSCRIBED_AGENTS_PER_SOCKET, WS_MAX_CONTROL_FRAME_BYTES } from './ws-hub/types.ts'

async function rawGet(
  port: number,
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return await new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
    })
    req.on('error', reject)
    req.end()
  })
}

function makeFakeSocket(bufferedAmount = 0) {
  const sent: string[] = []
  return {
    OPEN: 1,
    readyState: 1,
    bufferedAmount,
    sent,
    send(data: string) {
      sent.push(data)
    },
    ping() {},
    close() {},
    terminate() {},
    on() {},
  }
}

const savedEnv = { ...process.env }

afterEach(() => {
  vi.useRealTimers()
  resetDynamicCompressStatsForTest()
  for (const key of [
    'BIU_HTTP_COMPRESS_LOOPBACK',
    'BIU_WS_DEFLATE_LOOPBACK',
    'BIU_WS_SUBSCRIPTION_FILTER',
    'UV_THREADPOOL_SIZE',
  ]) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
})

describe('PERF-01: loopback zero-compression, tiered remote compression & libuv load-shedding', () => {
  it('detects loopback only when socket is loopback and no non-loopback proxy headers exist', () => {
    assert.equal(isLoopbackHttpRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: {} }), true)
    assert.equal(isLoopbackHttpRequest({ socket: { remoteAddress: '::1' }, headers: {} }), true)
    assert.equal(isLoopbackHttpRequest({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: {} }), true)
    assert.equal(
      isLoopbackHttpRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '127.0.0.1' } }),
      true,
    )
    assert.equal(
      isLoopbackHttpRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.5' } }),
      false,
    )
    assert.equal(
      isLoopbackHttpRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'x-forwarded-for': '127.0.0.1, 198.51.100.2' },
      }),
      false,
    )
    assert.equal(
      isLoopbackHttpRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { 'cf-connecting-ip': '198.51.100.88' },
      }),
      false,
    )
    assert.equal(
      isLoopbackHttpRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { forwarded: 'for=203.0.113.43;proto=https' },
      }),
      false,
    )
    assert.equal(
      isLoopbackHttpRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { forwarded: 'for="[::1]:8080"' },
      }),
      true,
    )
    assert.equal(isLoopbackHttpRequest({ socket: { remoteAddress: '10.0.0.5' }, headers: {} }), false)
  })

  it('applies tiered remote dynamic compression thresholds (4KB min, 4-64KB gzip l1, >64KB br q2 / gzip l3)', async () => {
    assert.equal(DYNAMIC_COMPRESS_MIN_BYTES, 4096)

    // < 4KB dynamic -> skipped
    const small = Buffer.from(JSON.stringify({ msg: 'a'.repeat(3000) }))
    const resSmall = await encodeHttpPayloadAsync(small, 'application/json', 'gzip, br', { dynamic: true })
    assert.equal(resSmall.encoding, null)
    assert.equal(resSmall.body, small)

    // 4KB..64KB -> prefers gzip level 1
    assert.deepEqual(negotiateDynamicCompression('gzip, br', 10_000), { encoding: 'gzip', gzipLevel: 1 })
    assert.deepEqual(negotiateDynamicCompression('br', 10_000), { encoding: 'br', quality: 2 })
    const mid = Buffer.from(JSON.stringify({ items: Array.from({ length: 120 }, (_, i) => `row-${i}-${'x'.repeat(60)}`) }))
    assert.ok(mid.length >= 4096 && mid.length <= 65536)
    const resMid = await encodeHttpPayloadAsync(mid, 'application/json', 'gzip, br', { dynamic: true })
    assert.equal(resMid.encoding, 'gzip')
    assert.deepEqual(gunzipSync(resMid.body), mid)

    // > 64KB -> br quality 2 (when accepted) or gzip level 3
    assert.deepEqual(negotiateDynamicCompression('gzip, br', 80_000), { encoding: 'br', quality: 2 })
    assert.deepEqual(negotiateDynamicCompression('gzip', 80_000), { encoding: 'gzip', gzipLevel: 3 })
    const large = Buffer.from(JSON.stringify({ data: 'hello-world-'.repeat(7000) }))
    assert.ok(large.length > 65536)
    const resLargeBr = await encodeHttpPayloadAsync(large, 'application/json', 'gzip, br', { dynamic: true })
    assert.equal(resLargeBr.encoding, 'br')
    assert.deepEqual(brotliDecompressSync(resLargeBr.body), large)

    const resLargeGz = await encodeHttpPayloadAsync(large, 'application/json', 'gzip', { dynamic: true })
    assert.equal(resLargeGz.encoding, 'gzip')
    assert.deepEqual(gunzipSync(resLargeGz.body), large)
  })

  it('sheds dynamic compression when libuvQueueMs > 30ms or activeDynamicCompressCount hits concurrency cap', async () => {
    const payload = Buffer.from(JSON.stringify({ data: 'shed-test-'.repeat(800) }))

    // 1. libuvQueueMs > 30 via provider sheds immediately
    setLibuvQueueMsProvider(() => 35)
    const shedByQueue = await encodeHttpPayloadAsync(payload, 'application/json', 'gzip, br', { dynamic: true })
    assert.equal(shedByQueue.encoding, null)
    assert.equal(shedByQueue.shed, true)
    assert.equal(shedByQueue.body, payload)
    assert.equal(getDynamicCompressStats().shedCount, 1)

    // Normal queue <= 30 compresses cleanly
    setLibuvQueueMsProvider(() => 5)
    const okRes = await encodeHttpPayloadAsync(payload, 'application/json', 'gzip, br', { dynamic: true })
    assert.equal(okRes.encoding, 'gzip')

    // 2. Concurrency cap load-shedding: UV_THREADPOOL_SIZE=4 -> cap=2; fire 12 large parallel dynamic compressions
    process.env.UV_THREADPOOL_SIZE = '4'
    const huge = Buffer.from(JSON.stringify({ blob: 'abcdefghij0123456789'.repeat(10_000) }))
    const results = await Promise.all(
      Array.from({ length: 12 }, () => encodeHttpPayloadAsync(huge, 'application/json', 'gzip, br', { dynamic: true })),
    )
    const shedResults = results.filter((r) => r.shed === true)
    assert.ok(shedResults.length >= 1, 'excess concurrent dynamic compressions should be load-shed')
    for (const r of shedResults) {
      assert.equal(r.encoding, null)
      assert.equal(r.body, huge)
    }
    assert.equal(getDynamicCompressStats().active, 0, 'activeDynamicCompressCount must return to 0')
  })

  it('skips HTTP dynamic compression on loopback unless BIU_HTTP_COMPRESS_LOOPBACK=1 or remote proxy header present', async () => {
    const base = await mkdtemp(join(tmpdir(), 'http-perf01-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      ctx.http.route(
        'GET',
        '/api/big-mid',
        (route) => route.send(200, { pad: 'mid-payload-'.repeat(600) }),
        { scope: 'public' },
      )
      ctx.http.route(
        'GET',
        '/api/big-large',
        (route) => route.send(200, { pad: 'large-payload-'.repeat(6000) }),
        { scope: 'public' },
      )

      // Loopback default -> uncompressed
      delete process.env.BIU_HTTP_COMPRESS_LOOPBACK
      const lb = await rawGet(port, '/api/big-mid', { 'accept-encoding': 'gzip, br' })
      assert.equal(lb.status, 200)
      assert.equal(lb.headers['content-encoding'], undefined)

      // Remote X-Forwarded-For -> 4-64KB uses gzip, >64KB uses br
      const remMid = await rawGet(port, '/api/big-mid', {
        'accept-encoding': 'gzip, br',
        'x-forwarded-for': '203.0.113.9',
      })
      assert.equal(remMid.headers['content-encoding'], 'gzip')

      const remLarge = await rawGet(port, '/api/big-large', {
        'accept-encoding': 'gzip, br',
        forwarded: 'for=203.0.113.9',
      })
      assert.equal(remLarge.headers['content-encoding'], 'br')

      // BIU_HTTP_COMPRESS_LOOPBACK=1 re-enables loopback compression
      process.env.BIU_HTTP_COMPRESS_LOOPBACK = '1'
      const lbEnabled = await rawGet(port, '/api/big-mid', { 'accept-encoding': 'gzip, br' })
      assert.equal(lbEnabled.headers['content-encoding'], 'gzip')
    } finally {
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })
})

describe('PERF-06: WS subscriptions/set, inverted index, zero-sub short-circuit, agent/state-batch & seqRing slimming', () => {
  it('handles subscriptions/set, caps at 32 agents, rejects >16KB control frames, and routes Tier A only to subscribers', async () => {
    const base = await mkdtemp(join(tmpdir(), 'http-perf06-ws-'))
    const ctx = new Context()
    const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
    const fiber = await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir: base, sharePort: 0 })
    try {
      const port = await ready
      const httpSvc = ctx.get('http' as never) as unknown as http.HttpService

      // Seed a known head seq for agent-a before connecting
      httpSvc.broadcast('session', { agentId: 'agent-a', event: { type: 'user/message', seq: 17, text: 'hi' } })

      const wsV2 = new WebSocket(`ws://127.0.0.1:${port}/ws?protocol=v2`)
      const v2Messages: Array<{ type: string; payload?: Record<string, unknown>; seq?: number }> = []
      await new Promise<void>((resolve, reject) => {
        wsV2.on('message', (raw) => {
          const parsed = JSON.parse(String(raw)) as { type: string; payload?: Record<string, unknown>; seq?: number }
          v2Messages.push(parsed)
          if (parsed.type === 'hello') resolve()
        })
        wsV2.on('error', reject)
      })

      // 1. Oversized control frame (>16KB) is rejected with subscriptions/error
      const errPromise = new Promise<{ type: string; payload?: Record<string, unknown> }>((resolve) => {
        const onMsg = (raw: unknown) => {
          const m = JSON.parse(String(raw)) as { type: string; payload?: Record<string, unknown> }
          if (m.type === 'subscriptions/error') {
            wsV2.off('message', onMsg)
            resolve(m)
          }
        }
        wsV2.on('message', onMsg)
      })
      wsV2.send(JSON.stringify({ type: 'subscriptions/set', payload: { agents: ['x'.repeat(WS_MAX_CONTROL_FRAME_BYTES)] } }))
      const errFrame = await errPromise
      assert.equal(errFrame.payload?.code, 'PAYLOAD_TOO_LARGE')

      // 2. subscriptions/set caps agents at MAX_SUBSCRIBED_AGENTS_PER_SOCKET (32) and returns agentHeadSeqs + workspaceSeq
      const ackPromise = new Promise<{ type: string; payload?: Record<string, unknown> }>((resolve) => {
        const onMsg = (raw: unknown) => {
          const m = JSON.parse(String(raw)) as { type: string; payload?: Record<string, unknown> }
          if (m.type === 'subscriptions/ack') {
            wsV2.off('message', onMsg)
            resolve(m)
          }
        }
        wsV2.on('message', onMsg)
      })
      const tooManyAgents = ['agent-a', ...Array.from({ length: 40 }, (_, i) => `agent-${i}`)]
      wsV2.send(
        JSON.stringify({
          type: 'subscriptions/set',
          payload: { agents: tooManyAgents, stateSummary: true, capabilities: { stateBatch: true } },
        }),
      )
      const ack = await ackPromise
      const ackAgents = ack.payload?.agents as string[]
      assert.equal(ackAgents.length, MAX_SUBSCRIBED_AGENTS_PER_SOCKET)
      assert.equal(ackAgents[0], 'agent-a')
      assert.equal((ack.payload?.agentHeadSeqs as Record<string, number>)['agent-a'], 17)
      assert.equal(typeof ack.payload?.workspaceSeq, 'number')

      // 3. Tier A routing: agent-a is delivered; agent-unsubscribed is NOT delivered
      const receivedSession = new Promise<{ type: string; payload?: Record<string, unknown> }>((resolve) => {
        const onMsg = (raw: unknown) => {
          const m = JSON.parse(String(raw)) as { type: string; payload?: Record<string, unknown> }
          if (m.type === 'session') {
            wsV2.off('message', onMsg)
            resolve(m)
          }
        }
        wsV2.on('message', onMsg)
      })
      httpSvc.broadcast('session', { agentId: 'agent-unsubscribed', event: { type: 'assistant/chunk', text: 'drop' } })
      httpSvc.broadcast('session', { agentId: 'agent-a', event: { type: 'assistant/chunk', text: 'keep' } })
      const got = await receivedSession
      assert.equal(got.payload?.agentId, 'agent-a')
      assert.equal(
        v2Messages.some((m) => m.type === 'session' && m.payload?.agentId === 'agent-unsubscribed'),
        false,
      )

      // 4. Closing socket cleans up inverted index buckets
      wsV2.close()
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(httpSvc.getWsSubscriptionStats().subscribedAgents, 0)
      assert.equal(httpSvc.getWsSubscriptionStats().stateSummarySockets, 0)
    } finally {
      await fiber.dispose()
      await rm(base, { recursive: true, force: true })
    }
  })

  it('short-circuits JSON.stringify, WorkspaceSeqRing, and async RBAC when 0 sockets subscribe to an agent', async () => {
    const ctx = new Context()
    let rbacChecks = 0
    ctx.provide('account')
    ctx.set('account', {
      store: {
        canReadRecordAsync: async () => {
          rbacChecks += 1
          return true
        },
      },
    } as never)

    const httpSvc = new http.HttpService(ctx, {
      port: 0,
      host: '127.0.0.1',
      publicDir: '.',
      fallbackPort: false,
      sharePort: 0,
      shareHost: '127.0.0.1',
    })
    const reg = (httpSvc as unknown as { registerSocket: (s: unknown, m: unknown, o?: unknown) => void }).registerSocket.bind(httpSvc)
    const v2Sock = makeFakeSocket()
    reg(v2Sock, { accountId: 'acc-1', workspaceId: 'ws-1', token: 't1' }, { protocolV2: true })
    httpSvc.setSocketSubscriptions(v2Sock as never, { agents: ['agent-watched'], stateSummary: true, stateBatchCap: true })

    let stringifyCalls = 0
    const origStringify = JSON.stringify
    ;(JSON as unknown as { stringify: typeof JSON.stringify }).stringify = ((...args: Parameters<typeof JSON.stringify>) => {
      stringifyCalls += 1
      return origStringify(...args)
    }) as typeof JSON.stringify

    try {
      const seqBefore = httpSvc.getWorkspaceSeq('ws-1')
      // Unsubscribed agent: zero JSON.stringify, zero seqRing push, zero RBAC lookup
      httpSvc.broadcast('session', { agentId: 'agent-bg', event: { type: 'assistant/chunk', text: 'noise' } }, 'ws-1', 'acc-2')
      httpSvc.broadcast('inbox', { agentId: 'agent-bg', items: [] }, 'ws-1', 'acc-2')
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(stringifyCalls, 0)
      assert.equal(rbacChecks, 0)
      assert.equal(httpSvc.getWorkspaceSeq('ws-1'), seqBefore)
      assert.equal(v2Sock.sent.length, 0)

      // Rollback switch BIU_WS_SUBSCRIPTION_FILTER=0 disables filtering globally
      process.env.BIU_WS_SUBSCRIPTION_FILTER = '0'
      httpSvc.broadcast('session', { agentId: 'agent-bg', event: { type: 'assistant/chunk', text: 'rollback' } }, 'ws-1', 'acc-1')
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(v2Sock.sent.length, 1)
    } finally {
      JSON.stringify = origStringify
      await ctx.fiber.dispose()
    }
  })

  it('batches coarse agent/state into agent/state-batch (250ms normal, 50ms waiting/error), drops noisy step ticks, and keeps legacy v1 backward-compatible', async () => {
    vi.useFakeTimers()
    const flushed: Array<{ workspaceId: string; accountId: string; items: Array<{ agentId: string; state: string }> }> = []
    const coalescer = new AgentStateSummaryCoalescer((batch) => {
      flushed.push(batch)
    })

    // 1. Coarse change working -> schedules 250ms batch
    assert.equal(
      coalescer.ingest({ agentId: 'a1', state: 'working', revision: 1, step: 1, engine: { kind: 'native' } }, 'ws-1', 'acc-1'),
      true,
    )
    // Noisy same-state step/progressText ticks are ignored
    assert.equal(
      coalescer.ingest(
        { agentId: 'a1', state: 'working', revision: 2, step: 2, progressText: 'reading', engine: { kind: 'native' } },
        'ws-1',
        'acc-1',
      ),
      false,
    )
    assert.equal(
      coalescer.ingest(
        { agentId: 'a1', state: 'working', revision: 3, step: 3, progressText: 'writing', engine: { kind: 'native' } },
        'ws-1',
        'acc-1',
      ),
      false,
    )
    vi.advanceTimersByTime(100)
    assert.equal(flushed.length, 0, 'normal coarse transitions wait for 250ms window')

    vi.advanceTimersByTime(160)
    assert.equal(flushed.length, 1)
    assert.equal(flushed[0]!.items.length, 1)
    assert.equal(flushed[0]!.items[0]!.state, 'working')

    // 2. Urgent transition to waiting/error fast-flushes in 50ms even if 250ms timer is already scheduled
    assert.equal(coalescer.ingest({ agentId: 'a2', state: 'working', revision: 1 }, 'ws-1', 'acc-1'), true)
    assert.equal(coalescer.ingest({ agentId: 'a1', state: 'waiting', revision: 4, waitingCount: 1 }, 'ws-1', 'acc-1'), true)
    vi.advanceTimersByTime(55)
    assert.equal(flushed.length, 2, 'transition to waiting must fast-flush within 50ms')
    assert.equal(flushed[1]!.items.length, 2)
    assert.ok(flushed[1]!.items.some((i) => i.agentId === 'a1' && i.state === 'waiting'))
    assert.ok(flushed[1]!.items.some((i) => i.agentId === 'a2' && i.state === 'working'))

    coalescer.clear()

    // 3. End-to-end delivery through HttpService: v2 stateSummary socket gets agent/state-batch; legacy socket gets legacy agent/state
    const ctx = new Context()
    const httpSvc = new http.HttpService(ctx, {
      port: 0,
      host: '127.0.0.1',
      publicDir: '.',
      fallbackPort: false,
      sharePort: 0,
      shareHost: '127.0.0.1',
    })
    const reg = (httpSvc as unknown as { registerSocket: (s: unknown, m: unknown, o?: unknown) => void }).registerSocket.bind(httpSvc)
    const legacySock = makeFakeSocket()
    const v2SummarySock = makeFakeSocket()
    reg(legacySock, { accountId: 'acc-1', workspaceId: 'ws-1', token: 't1' })
    reg(v2SummarySock, { accountId: 'acc-1', workspaceId: 'ws-1', token: 't1' }, { protocolV2: true })
    httpSvc.setSocketSubscriptions(v2SummarySock as never, { agents: [], stateSummary: true, stateBatchCap: true })

    try {
      httpSvc.broadcast('agent/state', { agentId: 'a1', state: 'working', revision: 1, step: 1 }, 'ws-1', 'acc-1')
      httpSvc.broadcast('agent/state', { agentId: 'a1', state: 'working', revision: 2, step: 2 }, 'ws-1', 'acc-1')
      assert.equal(legacySock.sent.length, 2, 'legacy socket still receives every agent/state frame')
      assert.equal(v2SummarySock.sent.length, 0, 'v2 unsubscribed socket does not receive detailed agent/state')

      vi.advanceTimersByTime(260)
      assert.equal(v2SummarySock.sent.length, 1, 'v2 stateSummary socket receives one coalesced agent/state-batch')
      const batchFrame = JSON.parse(v2SummarySock.sent[0]!) as { type: string; seq?: number; payload: { items: Array<{ agentId: string; state: string }> } }
      assert.equal(batchFrame.type, 'agent/state-batch')
      assert.equal(typeof batchFrame.seq, 'number')
      assert.equal(batchFrame.payload.items.length, 1)
      assert.equal(batchFrame.payload.items[0]!.agentId, 'a1')
      assert.equal(legacySock.sent.length, 2, 'legacy socket does not receive agent/state-batch')
    } finally {
      vi.useRealTimers()
      await ctx.fiber.dispose()
    }
  })

  it('uses adaptive 50ms coalesce window in SessionChunkCoalescer when active buffer count > 5', () => {
    vi.useFakeTimers()
    const sent: Array<{ agentId: string; text: string }> = []
    const coalescer = new SessionChunkCoalescer((_type, payload) => {
      const rec = payload as { agentId: string; event: { text: string } }
      sent.push({ agentId: rec.agentId, text: rec.event.text })
    })

    // Enqueue 6 agents first (size becomes 6 -> > 5), then 7th agent gets 50ms adaptive window
    for (let i = 1; i <= 6; i += 1) {
      coalescer.enqueue({ agentId: `a${i}`, event: { type: 'assistant/chunk', text: 'x' } })
    }
    coalescer.enqueue({ agentId: 'a7', event: { type: 'assistant/chunk', text: 'first-' } })

    vi.advanceTimersByTime(30)
    // First 6 flushed at 25ms, 7th is still buffered because its window is 50ms!
    assert.equal(sent.some((s) => s.agentId === 'a7'), false)
    coalescer.enqueue({ agentId: 'a7', event: { type: 'assistant/chunk', text: 'second' } })

    vi.advanceTimersByTime(25)
    const a7 = sent.find((s) => s.agentId === 'a7')
    assert.ok(a7)
    assert.equal(a7.text, 'first-second')
  })

  it('excludes session frames from WorkspaceSeqRing so 100 streaming agents never evict Tier B/C frames', async () => {
    const ctx = new Context()
    const httpSvc = new http.HttpService(ctx, {
      port: 0,
      host: '127.0.0.1',
      publicDir: '.',
      fallbackPort: false,
      sharePort: 0,
      shareHost: '127.0.0.1',
    })
    const reg = (httpSvc as unknown as { registerSocket: (s: unknown, m: unknown) => void }).registerSocket.bind(httpSvc)
    const sock = makeFakeSocket()
    reg(sock, { accountId: 'acc-1', workspaceId: 'ws-stream', token: 't1' })
    try {
      httpSvc.broadcast('database', { scope: 'records', path: '/pages/1' }, 'ws-stream', '')
      const seqAfterDb = httpSvc.getWorkspaceSeq('ws-stream')
      assert.equal(seqAfterDb, 1)

      // Stream 3000 session frames across 100 concurrent agents
      for (let i = 0; i < 3000; i += 1) {
        httpSvc.broadcast(
          'session',
          { agentId: `agent-${i % 100}`, event: { type: 'assistant/chunk', text: 'tok' } },
          'ws-stream',
          'acc-1',
        )
      }

      // WorkspaceSeqRing seq must NOT have advanced and the database frame at seq=1 must NOT be evicted!
      assert.equal(httpSvc.getWorkspaceSeq('ws-stream'), 1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
