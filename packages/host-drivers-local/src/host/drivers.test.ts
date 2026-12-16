import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { hashedAssetName, hashedAssetRel } from '@biu/host-storage/cas'
import { currentAccountId, currentRequestWorkspaceId } from '@biu/host-runtime/data-paths'
import {
  getAgentDispatchPort,
  getBlobPort,
  getRealtimePort,
  toAsyncAccountStore,
  type AccountStorePort,
} from '@biu/host-runtime/ports'
import * as realtimePlugin from './realtime-memory.ts'
import * as blobPlugin from './blob-fs.ts'
import * as agentDispatchPlugin from './agent-dispatch-local.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('MemoryRealtimeDriver supports pub/sub, single-use WS tickets, rate limits, ephemeral KV, and locks', async () => {
  const ctx = new Context()
  await ctx.plugin(realtimePlugin, { nodeId: 'node-test-1' })
  const realtime = getRealtimePort(ctx)
  assert.ok(realtime)
  assert.equal(realtime.driver, 'memory')
  assert.equal(realtime.nodeId, 'node-test-1')

  const received: unknown[] = []
  const unsub = realtime.subscribe('biu:test', (msg) => {
    received.push({ payload: msg.payload, originNodeId: msg.originNodeId })
  })
  await realtime.publish('biu:test', { hello: 'world' })
  unsub()
  await realtime.publish('biu:test', { ignored: true })
  assert.deepEqual(received, [{ payload: { hello: 'world' }, originNodeId: 'node-test-1' }])

  const now = 1_700_000_000_000
  const issued = await realtime.issueWsTicket({
    accountId: 'acc-1',
    workspaceId: 'ws-1',
    sessionToken: 'tok-1',
    ttlMs: 10_000,
    now,
  })
  assert.equal(issued.workspaceId, 'ws-1')
  const consumed = await realtime.consumeWsTicket(issued.ticket, now + 1000)
  assert.deepEqual(consumed, { accountId: 'acc-1', workspaceId: 'ws-1', sessionToken: 'tok-1', exp: now + 10_000 })
  assert.equal(await realtime.consumeWsTicket(issued.ticket, now + 1000), null, 'ticket must be single-use')

  const r1 = await realtime.checkRateLimit('login:1.2.3.4', { windowMs: 60_000, maxAttempts: 2, now })
  const r2 = await realtime.checkRateLimit('login:1.2.3.4', { windowMs: 60_000, maxAttempts: 2, now: now + 100 })
  const r3 = await realtime.checkRateLimit('login:1.2.3.4', { windowMs: 60_000, maxAttempts: 2, now: now + 200 })
  assert.equal(r1.allowed, true)
  assert.equal(r2.allowed, true)
  assert.equal(r3.allowed, false)
  assert.ok(r3.retryAfterSec >= 1)

  await realtime.setEphemeral('presence:ws-1:u-1', 'online', 5_000)
  assert.equal(await realtime.getEphemeral('presence:ws-1:u-1'), 'online')
  await realtime.deleteEphemeral('presence:ws-1:u-1')
  assert.equal(await realtime.getEphemeral('presence:ws-1:u-1'), null)

  assert.equal(await realtime.acquireLock('edit:p1', 'user-a', 5_000), true)
  assert.equal(await realtime.acquireLock('edit:p1', 'user-b', 5_000), false)
  assert.equal(await realtime.releaseLock('edit:p1', 'user-b'), false)
  assert.equal(await realtime.releaseLock('edit:p1', 'user-a'), true)
  assert.equal(await realtime.acquireLock('edit:p1', 'user-b', 5_000), true)
})

test('LocalFsBlobDriver supports CRUD, CAS dedup, path traversal guard, and signed asset tickets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-blob-driver-'))
  dirs.push(dir)
  const ctx = new Context()
  await ctx.plugin(blobPlugin, { rootDir: dir })
  const blob = getBlobPort(ctx)
  assert.ok(blob)
  assert.equal(blob.driver, 'local-fs')
  assert.equal(blob.isDistributed, false)

  const meta = await blob.put('docs/hello.txt', 'hello biu')
  assert.equal(meta.key, 'docs/hello.txt')
  assert.equal(meta.size, 9)
  assert.equal((await blob.get('docs/hello.txt'))?.toString('utf8'), 'hello biu')
  assert.deepEqual(await blob.list('docs/'), ['docs/hello.txt'])

  await assert.rejects(() => blob.get('../etc/passwd'), /invalid blob key/)

  const cas1 = await blob.putCas(Buffer.from('same-bytes'), { ext: '.png' })
  const cas2 = await blob.putCas(Buffer.from('same-bytes'), { ext: '.png' })
  assert.equal(cas1.name, cas2.name)
  assert.equal(cas1.hash, cas2.hash)
  assert.equal((await blob.getCas(cas1.name))?.toString('utf8'), 'same-bytes')

  const now = 1_700_000_000_000
  const ticket = blob.signAssetTicket({ accountId: 'u1', workspaceId: 'ws1', ttlMs: 60_000, now })
  const url = blob.resolveDownloadUrl(cas1.name, ticket)
  const parsed = new URL(`http://localhost${url}`)
  assert.deepEqual(blob.verifyAssetTicket(parsed.searchParams, now + 1000), { accountId: 'u1', workspaceId: 'ws1' })
  assert.equal(blob.verifyAssetTicket(parsed.searchParams, now + 60_001), null)

  assert.equal(await blob.delete('docs/hello.txt'), true)
  assert.equal(await blob.head('docs/hello.txt'), null)
})

test('LocalFsBlobDriver CAS sharding, hint/extension parity, and named doc storage match asset-cas layout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-blob-cas-layout-'))
  dirs.push(dir)
  const ctx = new Context()
  await ctx.plugin(blobPlugin, { rootDir: dir })
  const driver = getBlobPort(ctx) as unknown as blobPlugin.LocalFsBlobDriver
  assert.ok(driver)

  const hashRoot = join(dir, 'hash')
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const stored = await driver.putCas(pngBytes, { ext: '.png', rootDir: hashRoot })
  assert.equal(stored.name, hashedAssetName(pngBytes, 'shot.png'))
  assert.deepEqual(readFileSync(join(hashRoot, hashedAssetRel(stored.name))), pngBytes)
  assert.deepEqual(await driver.getCas(stored.name, { rootDir: hashRoot }), pngBytes)

  // Extensionless hint produces raw sha256 filename (matching writeContentAddressed)
  const plainBytes = Buffer.from('plain-content')
  const noExt = await driver.putCas(plainBytes, { hint: 'README', rootDir: hashRoot })
  assert.equal(noExt.name, hashedAssetName(plainBytes, 'README'))
  assert.equal(noExt.name.includes('.'), false)
  assert.deepEqual(await driver.getCas(noExt.name, { rootDir: hashRoot }), plainBytes)

  // Invalid / traversal CAS names return null
  assert.equal(await driver.getCas('../escape.png', { rootDir: hashRoot }), null)
  assert.equal(await driver.getCas('not-a-hash.png', { rootDir: hashRoot }), null)

  // Named doc storage under name/ with atomic overwrite and no leftover temp files
  const first = await driver.put('name/画板-ab.json', '{"v":1}', { contentType: 'application/json', rootDir: dir })
  assert.equal(first.key, 'name/画板-ab.json')
  assert.equal(readFileSync(join(dir, 'name', '画板-ab.json'), 'utf8'), '{"v":1}')
  const second = await driver.put('name/画板-ab.json', '{"v":2}', { contentType: 'application/json', rootDir: dir })
  assert.notEqual(second.etag, first.etag)
  assert.equal((await driver.get('name/画板-ab.json', { rootDir: dir }))?.toString('utf8'), '{"v":2}')
  assert.ok(await driver.head('name/画板-ab.json', { rootDir: dir }))
  assert.deepEqual(readdirSync(join(dir, 'name')), ['画板-ab.json'])
  assert.equal(await driver.delete('name/画板-ab.json', { rootDir: dir }), true)
  assert.equal(await driver.get('name/画板-ab.json', { rootDir: dir }), null)

  // Namespace mapping: assets maps to root (with hash/ CAS layout), channel-uploads and artifacts map cleanly
  const casViaNs = await driver.putCas(pngBytes, { ext: '.png', namespace: 'assets', rootDir: dir })
  assert.deepEqual(readFileSync(join(dir, 'hash', hashedAssetRel(casViaNs.name))), pngBytes)
  assert.deepEqual(await driver.getCas(casViaNs.name, { namespace: 'assets', rootDir: dir }), pngBytes)

  await driver.put('ch_1/pic.png', pngBytes, { namespace: 'channel-uploads' })
  assert.deepEqual(readFileSync(join(dir, 'channel-uploads', 'ch_1', 'pic.png')), pngBytes)
  assert.deepEqual(await driver.get('ch_1/pic.png', { namespace: 'channel-uploads' }), pngBytes)

  await driver.put('shot.png', pngBytes, { namespace: 'artifacts/sess-1' })
  assert.deepEqual(readFileSync(join(dir, 'artifacts', 'sess-1', 'shot.png')), pngBytes)
  assert.deepEqual(await driver.list('', { namespace: 'artifacts/sess-1' }), ['shot.png'])

  await assert.rejects(() => driver.put('bad.txt', 'x', { namespace: '../escape' }), /invalid blob namespace/)
  await assert.rejects(() => driver.put('bad.txt', 'x', { namespace: '/abs' }), /invalid blob namespace/)
})

test('LocalAgentDispatchDriver dispatches turns via agents port with tenant scope and supports cancel', async () => {
  const ctx = new Context()
  await ctx.plugin(agentDispatchPlugin)
  const dispatch = getAgentDispatchPort(ctx)
  assert.ok(dispatch)
  assert.equal(dispatch.driver, 'in-process')
  assert.equal(dispatch.isDistributed, false)

  // Missing agents service fails cleanly
  await assert.rejects(
    () => dispatch.dispatchSessionTurn({ sessionId: 'sess-1', prompt: 'hello' }),
    /agents service is not available/,
  )
  assert.equal(dispatch.cancelSessionTurn?.('sess-1'), false)

  // Provide a lightweight mock agents service
  const seen: Array<{ sessionId: string; prompt: string; accountId: string; workspaceId: string }> = []
  let cancelledCount = 0
  const handles = new Map<string, {
    sessionId: string
    send: (text: string) => Promise<{ text: string; steps: unknown[] }>
    cancel: () => void
  }>()

  ctx.provide('agents' as never, {
    get: (id: string) => handles.get(id),
    create: async (id = 'sess-auto') => {
      const handle = {
        sessionId: id,
        send: async (prompt: string) => {
          seen.push({
            sessionId: id,
            prompt,
            accountId: currentAccountId(),
            workspaceId: currentRequestWorkspaceId(),
          })
          return { text: `echo:${prompt}`, steps: [{ step: 1 }, { step: 2 }] }
        },
        cancel: () => {
          cancelledCount += 1
        },
      }
      handles.set(id, handle)
      return handle
    },
  } as never)

  const res = await dispatch.dispatchSessionTurn({
    sessionId: 'sess-42',
    prompt: 'ping',
    accountId: 'acc-9',
    workspaceId: 'ws-7',
  })
  assert.deepEqual(res, { text: 'echo:ping', sessionId: 'sess-42', steps: 2 })
  assert.deepEqual(seen, [{ sessionId: 'sess-42', prompt: 'ping', accountId: 'acc-9', workspaceId: 'ws-7' }])

  assert.equal(dispatch.cancelSessionTurn?.('sess-42'), true)
  assert.equal(cancelledCount, 1)
  assert.equal(dispatch.cancelSessionTurn?.('sess-missing'), false)
  assert.equal(dispatch.cancelSessionTurn?.('   '), false)

  // Observability trace propagation (runWithTrace + traceId/clientRoute)
  const localTraces: Array<{
    method: string
    pattern: string
    workspaceId?: string
    parentTraceId?: string
    clientRoute?: string
    kind?: string
  }> = []
  ctx.provide('observability' as never, {
    currentTrace: () => ({ traceId: 'http-trace-99', clientRoute: '/w/:id/pages', kind: 'http' }),
    runWithTrace: (meta: (typeof localTraces)[number], fn: () => unknown) => {
      localTraces.push(meta)
      return fn()
    },
    registerGauge: () => () => {},
  } as never)

  const traced = await dispatch.dispatchSessionTurn({
    sessionId: 'sess-42',
    prompt: 'traced-ping',
    workspaceId: 'ws-7',
  })
  assert.equal(traced.text, 'echo:traced-ping')
  assert.deepEqual(localTraces, [
    {
      method: 'AGENT',
      pattern: 'agent:turn',
      workspaceId: 'ws-7',
      parentTraceId: 'http-trace-99',
      clientRoute: '/w/:id/pages',
      kind: 'agent',
    },
  ])
})

test('toAsyncAccountStore wraps AccountStorePort methods into Promises while preserving properties', async () => {
  class AsyncStore implements AccountStorePort {
    private prefix = 'ws'
    async isMemberAsync(accountId: string, workspaceId: string): Promise<boolean> {
      return accountId === 'u1' && workspaceId === `${this.prefix}-1`
    }
    async activeWorkspaceIdAsync(): Promise<string | null> {
      return `${this.prefix}-1`
    }
  }
  const asyncStore = toAsyncAccountStore(new AsyncStore())
  assert.equal(await asyncStore.isMemberAsync?.('u1', 'ws-1'), true)
  assert.equal(await asyncStore.isMemberAsync?.('u1', 'ws-2'), false)
  assert.equal(await asyncStore.activeWorkspaceIdAsync?.(), 'ws-1')
  assert.equal(asyncStore.isSuperAdminAsync, undefined)
})

test('LocalFsBlobDriver putCas handles concurrent writes atomically with zero temp-file leakage and Uint8Array support', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-blob-cas-concurrent-'))
  dirs.push(dir)
  const ctx = new Context()
  await ctx.plugin(blobPlugin, { rootDir: dir })
  const driver = getBlobPort(ctx) as unknown as blobPlugin.LocalFsBlobDriver

  const payload = Buffer.alloc(64 * 1024, 0xab)
  const view = new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength)
  const results = await Promise.all(
    Array.from({ length: 16 }, (_, i) => driver.putCas(i % 2 === 0 ? payload : view, { ext: '.bin', rootDir: dir })),
  )
  const expectedName = hashedAssetName(payload, 'blob.bin')
  for (const res of results) {
    assert.equal(res.name, expectedName)
    assert.equal(res.size, payload.length)
  }
  const stored = await driver.getCas(expectedName, { rootDir: dir })
  assert.ok(stored)
  assert.deepEqual(stored, payload)
  const listed = await driver.list('', { rootDir: dir })
  assert.deepEqual(listed, [hashedAssetRel(expectedName).replace(/\\/g, '/')])
})

test('MemoryRealtimeDriver bounds ephemeral, locks, and rateBuckets and preserves multi-window rate limits during pruning', async () => {
  const ctx = new Context()
  await ctx.plugin(realtimePlugin, {
    nodeId: 'node-bound-test',
    maxRateBuckets: 50,
    maxEphemeralEntries: 10,
    maxLockEntries: 5,
  })
  const realtime = getRealtimePort(ctx) as unknown as realtimePlugin.MemoryRealtimeDriver

  try {
    const t0 = 1_700_000_000_000
    // Ephemeral hard cap + expiration pruning
    for (let i = 0; i < 20; i += 1) {
      realtime.setEphemeral(`eph-${i}`, `v-${i}`, 60_000, t0 + i)
    }
    const ephMap = (realtime as unknown as { ephemeral: Map<string, unknown> }).ephemeral
    assert.equal(ephMap.size, 10, 'ephemeral map must be capped at maxEphemeralEntries')
    assert.equal(realtime.getEphemeral('eph-0', t0 + 25), null, 'oldest ephemeral entry should be evicted')
    assert.equal(realtime.getEphemeral('eph-19', t0 + 25), 'v-19')

    // Locks hard cap + fail-closed without stealing unexpired locks + reclaims expired locks
    for (let i = 0; i < 5; i += 1) {
      assert.equal(realtime.acquireLock(`lock-${i}`, 'owner-a', 1_000, t0), true)
    }
    assert.equal(realtime.acquireLock('lock-overflow', 'owner-b', 1_000, t0 + 100), false, 'must fail closed at hard cap when all locks active')
    assert.equal(realtime.acquireLock('lock-0', 'owner-b', 1_000, t0 + 100), false, 'active lock must not be stolen')
    // After expiry, expired locks are pruned and new lock succeeds
    assert.equal(realtime.acquireLock('lock-after-expiry', 'owner-b', 1_000, t0 + 2_000), true)

    // Multi-window rate-limit bug fix: short-window prune must NOT evict long-window bucket timestamps!
    const rLong1 = realtime.checkRateLimit('long-hour-key', { windowMs: 3_600_000, maxAttempts: 2, now: t0 })
    assert.equal(rLong1.allowed, true)
    // Fill > maxRateBuckets with short-window keys at t0 + 5_000 to force pruneRateBuckets(now)
    for (let i = 0; i < 60; i += 1) {
      realtime.checkRateLimit(`short-${i}`, { windowMs: 1_000, maxAttempts: 5, now: t0 + 5_000 })
    }
    // Re-touch long-hour-key at t0 + 5_000 (keep it alive against LRU if needed: use separate driver to test pure prune without LRU eviction)
    const ctx2 = new Context()
    await ctx2.plugin(realtimePlugin, { nodeId: 'node-window-test', maxRateBuckets: 5_000 })
    const rt2 = getRealtimePort(ctx2) as unknown as realtimePlugin.MemoryRealtimeDriver
    try {
      assert.equal(rt2.checkRateLimit('long-key', { windowMs: 3_600_000, maxAttempts: 2, now: t0 }).allowed, true)
      // Trigger prune via > 2000 short-window keys at t0 + 15_000 (past 1_000ms short window, still inside 3_600_000ms long window)
      for (let i = 0; i < 2050; i += 1) {
        rt2.checkRateLimit(`short-${i}`, { windowMs: 1_000, maxAttempts: 5, now: t0 + 15_000 })
      }
      // 2nd attempt on long-key allowed (remaining 0), 3rd MUST be rejected — proving t0 timestamp was NOT wiped!
      const second = rt2.checkRateLimit('long-key', { windowMs: 3_600_000, maxAttempts: 2, now: t0 + 15_100 })
      assert.equal(second.allowed, true)
      assert.equal(second.remaining, 0)
      const third = rt2.checkRateLimit('long-key', { windowMs: 3_600_000, maxAttempts: 2, now: t0 + 15_200 })
      assert.equal(third.allowed, false, 'long-window bucket timestamp must survive short-window pruning')
    } finally {
      await ctx2.fiber.dispose()
    }

    const rateMap = (realtime as unknown as { rateBuckets: Map<string, unknown> }).rateBuckets
    assert.ok(rateMap.size <= 50, 'rateBuckets must respect maxRateBuckets hard cap')
  } finally {
    await ctx.fiber.dispose()
  }
})
