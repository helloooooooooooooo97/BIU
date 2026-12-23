/** @vitest-environment node */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context } from 'cordis'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import type { SqlMetricEvent } from '@biu/host-runtime/ports'
import { SESSION_FORMAT_VERSION, type SessionEvent, type SessionRecord } from '@biu/types/session'
import * as sessionStorePlugin from '../store/index.ts'
import { SessionEventPipeline } from './event-pipeline.ts'
import {
  WINDOW_MAX_EVENTS,
  isTruncatedToolDetail,
} from './record-helpers.ts'
import { SessionCacheStore } from './session-cache.ts'
import { SessionLifecycleController } from './session-lifecycle.ts'
import { SessionVisibilityController } from './workspace-visibility.ts'

const dirs: string[] = []

afterEach(() => {
  setSqliteObserver(null)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('SessionCacheStore sliding tail window (120 events), >4KB tool/result truncation, SQLite hydration, getMeta & getTail', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-session-window-'))
  dirs.push(dir)
  const dbPath = join(dir, 'biu.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStorePlugin, {
    driver: 'sqlite',
    sqlDriver: new SqliteAsyncDriver({ path: dbPath }),
    ownsSqlDriver: true,
  })
  const visibility = new SessionVisibilityController(ctx)
  let pinned = true
  const cacheStore = new SessionCacheStore({
    getSummaryScope: () => visibility.summaryCacheScopeKey(),
    isPinned: () => pinned,
    idleTtlMs: 5 * 60 * 1000,
  })
  let lifecycle!: SessionLifecycleController
  const pipeline = new SessionEventPipeline(
    ctx,
    cacheStore,
    {
      isDisposed: () => false,
      runWithObs: (_l, fn) => fn(),
      require: (id) => lifecycle.require(id),
      persist: (rec) => lifecycle.persist(rec),
    },
    { batchMs: 0 },
  )
  lifecycle = new SessionLifecycleController(ctx, {
    cacheStore,
    eventPipeline: pipeline,
    visibility,
    healOpenTurnsOnLoad: async (r) => r,
  })

  try {
    // Seed 150 events including a large (>4KB) persisted tool/result at seq=130
    const bigDetail = 'B'.repeat(8192)
    const events: SessionEvent[] = [{ seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION }]
    for (let seq = 1; seq < 150; seq += 1) {
      if (seq === 130) {
        events.push({ seq, ts: 1000 + seq, type: 'tool/result', id: 'big-1', name: 'bash', ok: true, detail: bigDetail })
      } else if (seq % 2 === 1) {
        events.push({ seq, ts: 1000 + seq, type: 'user/message', text: `msg-${seq}`, kind: 'wake' })
      } else {
        events.push({ seq, ts: 1000 + seq, type: 'assistant/message', text: `reply-${seq}` })
      }
    }
    const rec: SessionRecord = {
      id: 'sess-win',
      version: SESSION_FORMAT_VERSION,
      config: { title: 'Windowed Session', createdAt: 1000 },
      events,
    }
    await lifecycle.persist(rec)

    // After persist, pinned session was compacted to WINDOW_MAX_EVENTS=120 and big tool/result truncated in RAM
    const cached = cacheStore.peek('sess-win')!
    assert.equal(cached.events.length, WINDOW_MAX_EVENTS)
    assert.equal(cached.events[0]?.seq, 30)
    const bigInRam = cached.events.find((e) => e.seq === 130)
    assert.equal(bigInRam?.type, 'tool/result')
    assert.equal(isTruncatedToolDetail(bigInRam?.type === 'tool/result' ? bigInRam.detail : null), true)
    if (bigInRam?.type === 'tool/result' && isTruncatedToolDetail(bigInRam.detail)) {
      assert.equal(bigInRam.detail.bytes, 8192)
      assert.equal(bigInRam.detail.seq, 130)
    }

    // Appending a new event to the windowed session preserves ALL 151 events in SQLite (no head deletion!)
    await pipeline.append('sess-win', { type: 'user/message', text: 'after-window', kind: 'wake' })
    const rawDisk = await ctx.sessionStore.load('sess-win')
    assert.equal(rawDisk?.events.length, 151)
    assert.equal(rawDisk?.events[0]?.seq, 0)
    assert.equal((rawDisk?.events[130] as { detail?: string }).detail, bigDetail, 'truncated RAM placeholder must never overwrite SQLite')

    // getEvent transparently hydrates BOTH trimmed seq=1 and RAM-truncated seq=130 from SQLite
    const ev1 = await lifecycle.getEvent('sess-win', 1)
    assert.equal(ev1?.type === 'user/message' && ev1.text, 'msg-1')
    const ev130 = await lifecycle.getEvent('sess-win', 130)
    assert.equal(ev130?.type === 'tool/result' && ev130.detail, bigDetail)

    // getMeta returns metadata with 0 events queries even when cold
    pinned = false
    cacheStore.delete('sess-win')
    const sqlLog: SqlMetricEvent[] = []
    setSqliteObserver((ev) => sqlLog.push(ev))
    const meta = await lifecycle.getMeta('sess-win')
    setSqliteObserver(null)
    assert.equal(meta?.id, 'sess-win')
    assert.equal(meta?.eventCount, 151)
    assert.equal(sqlLog.filter((e) => /\bevents\b/i.test(e.sql)).length, 0, 'getMeta must not query events table')

    // getTail returns last 10 events cleanly with hasMore=true without loading all 151 events
    const tail = await lifecycle.getTail('sess-win', 10)
    assert.ok(tail)
    assert.equal(tail.events.length, 10)
    assert.equal(tail.events[0]?.seq, 141)
    assert.equal(tail.events[9]?.seq, 150)
    assert.equal(tail.hasMore, true)
    assert.equal(tail.totalEvents, 151)

    // Re-compact in RAM then call full lifecycle.get() -> transparently hydrates full 151 events
    pinned = true
    await lifecycle.persist(rawDisk!)
    assert.equal(cacheStore.peek('sess-win')?.events.length, WINDOW_MAX_EVENTS)
    const hydratedFull = await lifecycle.get('sess-win')
    assert.equal(hydratedFull?.events.length, 151)
    assert.equal((hydratedFull?.events[130] as { detail?: string }).detail, bigDetail)
  } finally {
    pipeline.flushAndDisposeTimers()
    await ctx.fiber.dispose()
  }
})

test('SessionCacheStore accounts for derivedCache bytes in totalCacheBytes, evicts idle unpinned entries after 5m TTL, and caches workspace scope on persist', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-cache-ttl-'))
  dirs.push(dir)
  const dbPath = join(dir, 'biu.sqlite')
  const ctx = new Context()
  await ctx.plugin(sessionStorePlugin, {
    driver: 'sqlite',
    sqlDriver: new SqliteAsyncDriver({ path: dbPath }),
    ownsSqlDriver: true,
  })
  const pinnedIds = new Set<string>(['pinned-1'])
  const visibility = new SessionVisibilityController(ctx)
  let scopeCalls = 0
  const origScope = visibility.summaryCacheScopeKeyAsync.bind(visibility)
  visibility.summaryCacheScopeKeyAsync = async () => {
    scopeCalls += 1
    return origScope()
  }

  const cacheStore = new SessionCacheStore({
    getSummaryScope: () => visibility.summaryCacheScopeKey(),
    isPinned: (id) => pinnedIds.has(id),
    idleTtlMs: 5 * 60 * 1000,
  })
  let lifecycle!: SessionLifecycleController
  const pipeline = new SessionEventPipeline(
    ctx,
    cacheStore,
    {
      isDisposed: () => false,
      runWithObs: (_l, fn) => fn(),
      require: (id) => lifecycle.require(id),
      persist: (rec) => lifecycle.persist(rec),
    },
    { batchMs: 0 },
  )
  lifecycle = new SessionLifecycleController(ctx, {
    cacheStore,
    eventPipeline: pipeline,
    visibility,
    healOpenTurnsOnLoad: async (r) => r,
  })

  try {
    const t0 = 5_000_000
    const pinnedRec: SessionRecord = {
      id: 'pinned-1',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: t0, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: t0 + 1, type: 'user/message', text: 'A'.repeat(2000), kind: 'wake' },
      ],
    }
    const idleRec: SessionRecord = {
      id: 'idle-1',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: t0, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: t0 + 1, type: 'user/message', text: 'B'.repeat(2000), kind: 'wake' },
      ],
    }

    // Repeated persist() on same record reuses cached workspace scope (only 1 call instead of 4)
    scopeCalls = 0
    await lifecycle.persist(pinnedRec)
    await lifecycle.persist(pinnedRec)
    await lifecycle.persist(pinnedRec)
    assert.equal(scopeCalls, 1, 'repeated persist() must reuse cached summary scope on record')

    cacheStore.set('pinned-1', pinnedRec, undefined, t0)
    cacheStore.set('idle-1', idleRec, undefined, t0)

    const bytesBeforeDerive = cacheStore.getTotalCacheBytes()
    cacheStore.deriveMessages('idle-1')
    const derivedBytes = cacheStore.getDerivedCacheBytes('idle-1')
    assert.ok(derivedBytes > 4000, `expected derivedCacheBytes > 4000, got ${derivedBytes}`)
    assert.equal(cacheStore.getTotalCacheBytes(), bytesBeforeDerive + derivedBytes)

    // 6 minutes later: evictIdle evicts unpinned idle-1 (and reclaims its derivedCacheBytes), keeps pinned-1
    const evicted = cacheStore.evictIdle(t0 + 6 * 60 * 1000)
    assert.equal(evicted, 1)
    assert.equal(cacheStore.has('idle-1'), false)
    assert.equal(cacheStore.has('pinned-1'), true)
    assert.equal(cacheStore.getDerivedCacheBytes('idle-1'), 0)
    assert.ok(cacheStore.getSummary('idle-1'), 'summary must be preserved after idle TTL eviction')
  } finally {
    pipeline.flushAndDisposeTimers()
    await ctx.fiber.dispose()
  }
})
