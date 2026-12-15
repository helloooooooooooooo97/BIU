import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context, Service } from 'cordis'
import { CollabStore } from '@biu/host-account/store'
import {
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
} from '@biu/host-runtime/data-paths'
import { closeAllSharedBiuConnections } from '@biu/host-drivers-local/sqlite-migrate'
import { resetWorkspaceShardSeedCache } from '@biu/host-drivers-local/sqlite-shards'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import type { SqlMetricEvent } from '@biu/host-runtime/ports'
import {
  SESSION_FORMAT_VERSION,
  type SessionRecord,
  type SessionStore,
  type SessionSummary,
} from '@biu/types/session'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from './index.ts'
import { SessionsService } from './index.ts'

const dirs: string[] = []

afterEach(() => {
  setSqliteObserver(null)
  closeAllSharedBiuConnections()
  resetWorkspaceShardSeedCache()
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('host-sessions diagnostics fixes: mascot metadata patch, shard routing, auth preload & summaryCache', () => {
  test('1. listSummaries migrates legacy mascots via metadata-only patchMascot with ZERO event reads/rewrites and safe non-SQLite fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-mascot-patch-'))
    dirs.push(dir)
    const biuPath = join(dir, 'biu.sqlite')
    const eventsPath = join(dir, 'events.sqlite')

    // Seed legacy sessions with 150 events each: one without mascot, one with non-resting eye=0, one already valid
    const seedCtx = new Context()
    await seedCtx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    const makeEvents = (n: number) =>
      Array.from({ length: n }, (_, seq) => ({
        seq,
        ts: 1000 + seq,
        type: (seq === 0 ? 'session/open' : seq % 2 === 1 ? 'user/message' : 'assistant/message') as never,
        ...(seq === 0
          ? { version: SESSION_FORMAT_VERSION }
          : seq % 2 === 1
            ? { text: `u-${seq}`, kind: 'wake' }
            : { text: `a-${seq}` }),
      }))

    await seedCtx.sessionStore.save({
      id: 'legacy-no-mascot',
      version: SESSION_FORMAT_VERSION,
      events: makeEvents(150),
    })
    await seedCtx.sessionStore.save({
      id: 'legacy-bad-eye',
      version: SESSION_FORMAT_VERSION,
      mascot: { shape: 'blob', color: 'blue', eye: 0 },
      events: makeEvents(150),
    })
    await seedCtx.sessionStore.save({
      id: 'modern-valid',
      version: SESSION_FORMAT_VERSION,
      mascot: { shape: 'pebble', color: 'orange', eye: 1 },
      events: makeEvents(150),
    })
    await seedCtx.fiber.dispose()

    const ctx = new Context()
    await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    await ctx.plugin(sessions)

    const sqlLog: SqlMetricEvent[] = []
    setSqliteObserver((ev) => sqlLog.push(ev))
    const listed = await ctx.sessions.listSummaries()
    setSqliteObserver(null)

    assert.equal(listed.length, 3)
    const byId = new Map(listed.map((s) => [s.id, s]))
    assert.ok(byId.get('legacy-no-mascot')?.mascot?.eye)
    assert.notEqual(byId.get('legacy-bad-eye')?.mascot?.eye, 0)
    assert.deepEqual(byId.get('modern-valid')?.mascot, { shape: 'pebble', color: 'orange', eye: 1 })

    // ZERO queries against events / eventsdb.events!
    const eventQueries = sqlLog.filter((ev) => /\bevents\b/i.test(ev.sql))
    assert.deepEqual(
      eventQueries,
      [],
      `listSummaries must NOT read or rewrite events table, got: ${JSON.stringify(eventQueries)}`,
    )

    // Pure read path: ZERO UPDATE queries against agents table during listSummaries
    const mascotUpdates = sqlLog.filter((ev) => /UPDATE\s+agents/i.test(ev.sql))
    assert.equal(mascotUpdates.length, 0, 'listSummaries must run 0 mascot UPDATE queries')
    assert.equal(ctx.sessions.getCacheStats().size, 0, 'must not hydrate heavy SessionRecords into sessions.cache')
    assert.equal(ctx.sessions.getCacheStats().misses, 0, 'must not record sessions.cache misses')
    await ctx.fiber.dispose()

    // Fallback test: non-SQLite store without patchMascot where load('ghost-id') returns undefined
    const records = new Map<string, SessionRecord>([
      [
        'present-legacy',
        {
          id: 'present-legacy',
          version: SESSION_FORMAT_VERSION,
          events: [{ seq: 0, ts: 100, type: 'session/open', version: SESSION_FORMAT_VERSION }],
        },
      ],
    ])
    const customStore: SessionStore = {
      async load(id) {
        return records.get(id)
      },
      async save(rec) {
        records.set(rec.id, rec)
      },
      async list() {
        return ['present-legacy', 'ghost-legacy']
      },
      async listSummaries(): Promise<SessionSummary[]> {
        return [
          {
            id: 'present-legacy',
            version: SESSION_FORMAT_VERSION,
            eventCount: 1,
            title: 'present-',
            updatedAt: 100,
          },
          {
            id: 'ghost-legacy',
            version: SESSION_FORMAT_VERSION,
            eventCount: 1,
            title: 'ghost-le',
            updatedAt: 90,
          },
        ]
      },
      async delete(id) {
        return records.delete(id)
      },
    }
    const fallbackCtx = new Context()
    fallbackCtx.provide('sessionStore')
    fallbackCtx.set('sessionStore', customStore as never)
    const fallbackSessions = new SessionsService(fallbackCtx)
    const fallbackOut = await fallbackSessions.listSummaries()
    assert.equal(fallbackOut.length, 2)
    assert.ok(fallbackOut[0]?.mascot?.eye, 'present legacy session gets deterministic mascot on read')
    assert.equal(records.get('present-legacy')?.mascot, undefined, 'read-only listSummaries must not rewrite records')
    assert.ok(
      fallbackOut[1]?.mascot?.eye,
      'ghost session where get() returns undefined still gets in-memory mascot without throwing unknown session',
    )
  })

  test('2. background context shard routing + unclaimed legacy baseConn fallback preserve strict tenant isolation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-shard-bg-'))
    dirs.push(dir)
    const biuPath = join(dir, 'biu.sqlite')
    const eventsPath = join(dir, 'events.sqlite')

    // 1. Seed baseConn (legacy single-DB) with an unclaimed session and a session claimed by ws-other
    const legacySeed = await sessionStore.apply
    void legacySeed
    const preCtx = new Context()
    await preCtx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    await preCtx.sessionStore.save({
      id: 'sess-unclaimed',
      version: SESSION_FORMAT_VERSION,
      // omit mascot to verify background listSummaries patchMascot updates unclaimed baseConn row too!
      events: [
        { seq: 0, ts: 1000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 1001, type: 'user/message', text: 'from unclaimed legacy', kind: 'wake' },
      ],
    })
    await preCtx.sessionStore.save({
      id: 'sess-claimed-other',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 2000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 2001, type: 'user/message', text: 'secret other tenant', kind: 'wake' },
      ],
    })
    await preCtx.fiber.dispose()

    // 2. Wire CollabStore with local home workspace + secondary workspace ws-other claiming sess-claimed-other
    const collabDriver = new SqliteAsyncDriver({ path: biuPath })
    const collab = new CollabStore(collabDriver)
    const ada = await collab.registerAsync('Ada', Date.now(), 'secret123', 'ada-shard@example.com')
    await collab.enterAsync(ada.id)
    const homeWs = (await runWithAccount(ada.id, () => collab.activeWorkspaceIdAsync()))!
    assert.ok(homeWs)
    const otherWs = await collab.createWorkspaceAsync(ada.id, 'Other Workspace')
    await collab.attachAsAsync(otherWs.id, '/agents', 'sess-claimed-other', ada.id)
    // Switch local active workspace back to homeWs
    await collab.setActiveAsync(ada.id, homeWs)

    // Mock local non-strict desktop AccountService where background context (no ALS) resolves active=homeWs, strict=false
    let activeWs = homeWs
    const mine = new Set<string>()
    const any = new Set<string>(['/agents\tsess-claimed-other'])
    class LocalAccountMock extends Service {
      store = {
        peekActiveWorkspaceId: () => currentRequestWorkspaceId().trim() || activeWs,
        activeWorkspaceIdAsync: async () => currentRequestWorkspaceId().trim() || activeWs,
        homeWorkspaceIdAsync: async () => homeWs,
        membershipAsync: async () => ({
          active: currentRequestWorkspaceId().trim() || activeWs,
          home: homeWs,
          mine,
          any,
          strict: false,
        }),
        attachAsync: async (wsId: string, collection: string, recordId: string) => {
          const key = `${collection}\t${recordId}`
          any.add(key)
          if (wsId === activeWs) mine.add(key)
          await collab.attachAsAsync(wsId, collection, recordId, ada.id)
        },
      }
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }

    const ctx = new Context()
    await ctx.plugin(LocalAccountMock)
    await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    await ctx.plugin(sessions)

    // Create a new session inside homeWs shard during an HTTP request context
    const homeCreated = await runWithRequestWorkspace(homeWs, async () => {
      const rec = await ctx.sessions.create('sess-home-sharded', { title: 'Home Sharded' })
      await ctx.sessions.append(rec.id, { type: 'user/message', text: 'in home shard', kind: 'wake' })
      return rec
    })
    assert.equal(homeCreated.id, 'sess-home-sharded')

    // Evict in-memory caches to force cold reads in background context (currentRequestWorkspaceId() === '')
    ;(ctx.sessions as unknown as { deleteCache: (id: string) => void }).deleteCache('sess-home-sharded')
    ;(ctx.sessions as unknown as { deleteCache: (id: string) => void }).deleteCache('sess-unclaimed')
    assert.equal(currentRequestWorkspaceId(), '')

    // 3. Background listSummaries (no request workspace ALS!) finds BOTH sharded home session and unclaimed baseConn session,
    // patches legacy mascot on unclaimed row without throwing unknown session, and EXCLUDES sess-claimed-other!
    const bgList = await ctx.sessions.listSummaries()
    assert.deepEqual(
      new Set(bgList.map((s) => s.id)),
      new Set(['sess-home-sharded', 'sess-unclaimed']),
    )
    assert.ok(bgList.find((s) => s.id === 'sess-unclaimed')?.mascot?.eye)

    // Cold peekSummary / getEvent / getEventsAfter / get in background context
    ;(ctx.sessions as unknown as { deleteCache: (id: string) => void }).deleteCache('sess-home-sharded')
    ;(ctx.sessions as unknown as { deleteCache: (id: string) => void }).deleteCache('sess-unclaimed')

    assert.equal(ctx.sessions.peekSummary('sess-home-sharded')?.title, 'Home Sharded')
    assert.ok(ctx.sessions.peekSummary('sess-unclaimed')?.mascot?.eye)
    assert.equal(ctx.sessions.peekSummary('sess-claimed-other'), null, 'must NOT leak other workspace summary')

    const unclaimedEv1 = await ctx.sessions.getEvent('sess-unclaimed', 1)
    assert.equal(unclaimedEv1?.type === 'user/message' && unclaimedEv1.text, 'from unclaimed legacy')
    assert.equal(
      await ctx.sessions.getEvent('sess-claimed-other', 1),
      undefined,
      'must NOT leak events claimed by another workspace',
    )

    const unclaimedDelta = await ctx.sessions.getEventsAfter('sess-unclaimed', 0)
    assert.equal(unclaimedDelta?.events.length, 1)
    assert.equal(
      await ctx.sessions.getEventsAfter('sess-claimed-other', 0),
      undefined,
      'must NOT leak loadEventsAfter for session claimed by another workspace',
    )

    const homeLoaded = await ctx.sessions.get('sess-home-sharded')
    assert.equal(homeLoaded?.events.length, 2)
    assert.equal(
      await ctx.sessions.get('sess-claimed-other'),
      undefined,
      'must NOT load session claimed by another workspace',
    )

    // Switching active workspace to otherWs (non-home -> includeUnclaimed: false) isolates away sess-unclaimed & sess-home-sharded
    activeWs = otherWs.id
    ;(ctx.sessions as unknown as { deleteCache: (id: string) => void }).deleteCache('sess-home-sharded')
    ;(ctx.sessions as unknown as { deleteCache: (id: string) => void }).deleteCache('sess-unclaimed')
    assert.equal(ctx.sessions.peekSummary('sess-home-sharded'), null)
    assert.equal(ctx.sessions.peekSummary('sess-unclaimed'), null)
    assert.equal(await ctx.sessions.get('sess-home-sharded'), undefined)
    assert.equal(await ctx.sessions.get('sess-unclaimed'), undefined)

    await ctx.fiber.dispose()
    await collabDriver.close()
  })

  test('3. listSummaries preloads and releases /agents authorization collection scan to eliminate N+1 auth SQLs', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-auth-preload-'))
    dirs.push(dir)
    const biuPath = join(dir, 'biu.sqlite')
    const eventsPath = join(dir, 'events.sqlite')

    const collabDriver = new SqliteAsyncDriver({ path: biuPath })
    const collab = new CollabStore(collabDriver)
    const alice = await collab.registerAsync('Alice', Date.now(), 'secret123', 'alice-n1@example.com')
    const ws = await collab.createWorkspaceAsync(alice.id, 'Team Space')
    await collab.setActiveAsync(alice.id, ws.id)

    class FullAccountMock extends Service {
      store = collab
      authorization = collab.authorization
      constructor(inner: Context) {
        super(inner, 'account')
      }
    }

    const ctx = new Context()
    await ctx.plugin(FullAccountMock)
    await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    await ctx.plugin(sessions)

    // Create 25 sessions in Alice's workspace
    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        for (let i = 0; i < 25; i += 1) {
          await ctx.sessions.create(`team-sess-${i}`, { title: `Agent ${i}` })
        }
      }),
    )

    let preloadCalls = 0
    let releaseCalls = 0
    const origPreloadAsync = collab.authorization.preloadCollectionAsync.bind(collab.authorization)
    const origRelease = collab.authorization.releaseCollection.bind(collab.authorization)
    collab.authorization.preloadCollectionAsync = async (wsId, col, accId) => {
      preloadCalls += 1
      return origPreloadAsync(wsId, col, accId)
    }
    collab.authorization.releaseCollection = (wsId, col, accId) => {
      releaseCalls += 1
      return origRelease(wsId, col, accId)
    }

    const sqlLog: SqlMetricEvent[] = []
    setSqliteObserver((ev) => sqlLog.push(ev))
    const summaries = await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, () => ctx.sessions.listSummaries()),
    )
    setSqliteObserver(null)

    assert.equal(summaries.length, 25)
    assert.equal(preloadCalls, 1, 'preloadCollection must be called once before filtering')
    assert.equal(releaseCalls, 1, 'releaseCollection must be called once in finally')

    const perRowPolicyQueries = sqlLog.filter((ev) =>
      /FROM\s+resource_policies\s+WHERE\s+workspace_id\s*=\s*\?\s+AND\s+collection\s*=\s*\?\s+AND\s+record_id\s*=\s*\?/i.test(
        ev.sql,
      ),
    )
    assert.equal(
      perRowPolicyQueries.length,
      0,
      `expected 0 per-row resource_policies N+1 queries, got ${perRowPolicyQueries.length}`,
    )

    await ctx.fiber.dispose()
    await collabDriver.close()
  })

  test('4. dedicated lightweight summaryCache serves repeated peekSummary in O(1) without events, survives heavy record eviction, and invalidates cleanly', async () => {
    const prevBytes = process.env.BIU_SESSION_CACHE_MAX_BYTES
    process.env.BIU_SESSION_CACHE_MAX_BYTES = '4096'
    try {
      const dir = mkdtempSync(join(tmpdir(), 'biu-summary-cache-'))
      dirs.push(dir)
      const biuPath = join(dir, 'biu.sqlite')
      const eventsPath = join(dir, 'events.sqlite')
      const projDir = mkdtempSync(join(tmpdir(), 'biu-proj-'))
      dirs.push(projDir)

      const ctx = new Context()
      await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
      await ctx.plugin(sessions)

      // Default sessions.cache capacity raised to 256 so 64 sessions stay at 25% utilization (< 0.95)
      assert.equal(ctx.sessions.getCacheStats().maxSize, 256)
      assert.equal(ctx.sessions.getSummaryCacheStats().maxSize, 2048)

      // Create two heavy sessions so s1 is evicted from heavy sessions.cache under 4KB byte budget
      const s1 = await ctx.sessions.create('sum-1', { title: 'Initial 1' })
      await ctx.sessions.append(s1.id, {
        type: 'user/message',
        text: 'x'.repeat(2500),
        kind: 'wake',
      })
      const s2 = await ctx.sessions.create('sum-2', { title: 'Initial 2' })
      await ctx.sessions.append(s2.id, {
        type: 'user/message',
        text: 'y'.repeat(2500),
        kind: 'wake',
      })

      // Heavy s1 was evicted from sessions.cache, YET its lightweight summary remains in summaryCache!
      assert.equal(ctx.sessions.peek(s1.id), undefined)
      const sqlLog: SqlMetricEvent[] = []
      setSqliteObserver((ev) => sqlLog.push(ev))
      for (let i = 0; i < 50; i += 1) {
        const sum1 = ctx.sessions.peekSummary(s1.id)
        const sum2 = ctx.sessions.peekSummary(s2.id)
        assert.equal(sum1?.title, 'Initial 1')
        assert.equal(sum2?.title, 'Initial 2')
        assert.equal('events' in (sum1 as unknown as Record<string, unknown>), false)
      }
      setSqliteObserver(null)
      assert.equal(sqlLog.length, 0, '100 warm peekSummary calls must execute ZERO SQLite queries')
      assert.equal(ctx.sessions.getCacheStats().misses, 0, 'peekSummary must NOT increment sessions.cache misses')

      // patchConfig / rename, setProject, and replace keep summaryCache fresh immediately
      await ctx.sessions.patchConfig(s2.id, { title: 'Renamed 2' })
      assert.equal(ctx.sessions.peekSummary(s2.id)?.title, 'Renamed 2')

      await ctx.sessions.setProject(s2.id, { path: projDir })
      assert.ok(ctx.sessions.peekSummary(s2.id)?.project?.path)

      await ctx.sessions.replace({
        id: s2.id,
        version: SESSION_FORMAT_VERSION,
        config: { title: 'Replaced 2', createdAt: 5000 },
        events: [{ seq: 0, ts: 5000, type: 'session/open', version: SESSION_FORMAT_VERSION }],
      })
      assert.equal(ctx.sessions.peekSummary(s2.id)?.title, 'Replaced 2')
      assert.equal(ctx.sessions.peekSummary(s2.id)?.eventCount, 1)

      // evictDerivedCaches invalidates summaryCache entry; next peekSummaryAsync reloads once from SQLite and caches again
      ;(ctx.sessions as unknown as { evictDerivedCaches: (id: string) => void }).evictDerivedCaches(s1.id)
      sqlLog.length = 0
      setSqliteObserver((ev) => sqlLog.push(ev))
      assert.equal((await ctx.sessions.peekSummaryAsync(s1.id))?.title, 'Initial 1')
      assert.equal(ctx.sessions.peekSummary(s1.id)?.title, 'Initial 1')
      setSqliteObserver(null)
      assert.equal(sqlLog.length, 1, 'cold peekSummaryAsync after evictDerivedCaches hits SQLite once then serves from summaryCache')

      // delete() invalidates summaryCache and deletes from store
      await ctx.sessions.delete(s2.id)
      assert.equal(ctx.sessions.peekSummary(s2.id), null)

      await ctx.fiber.dispose()
    } finally {
      if (prevBytes === undefined) delete process.env.BIU_SESSION_CACHE_MAX_BYTES
      else process.env.BIU_SESSION_CACHE_MAX_BYTES = prevBytes
    }
  })
})
