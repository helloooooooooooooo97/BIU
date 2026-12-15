import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, test } from 'vitest'
import { Context, Service } from 'cordis'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import type { ObservabilityPort, SqlMetricEvent } from '@biu/host-runtime/ports'
import { SESSION_FORMAT_VERSION } from '@biu/types/session'
import * as sessionStore from '@biu/host-sessions/store'
import * as sessions from './index.ts'
import * as agents from './agents/index.ts'

const dirs: string[] = []

afterEach(() => {
  setSqliteObserver(null)
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

class MockObservabilityService extends Service {
  readonly contextAls = new AsyncLocalStorage<string>()
  readonly contextLabels: string[] = []
  readonly cacheProviders = new Map<
    string,
    () => { size: number; maxSize: number; hits?: number; misses?: number }
  >()

  constructor(ctx: Context) {
    super(ctx, 'observability' as never)
  }

  runWithObsContext<T>(label: string, fn: () => T): T {
    this.contextLabels.push(label)
    return this.contextAls.run(label, fn)
  }

  currentObsContext(): string | null {
    return this.contextAls.getStore() ?? null
  }

  registerGauge(_name: string, _fn: () => Record<string, number>): () => void {
    return () => {}
  }

  registerCacheStat(
    name: string,
    fn: () => { size: number; maxSize: number; hits?: number; misses?: number },
  ): () => void {
    this.cacheProviders.set(name, fn)
    return () => {
      if (this.cacheProviders.get(name) === fn) this.cacheProviders.delete(name)
    }
  }
}

class StubAgentLoopService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'agentLoop' as never)
  }
  create() {
    return { run: async () => ({ text: 'ok', steps: [] }) }
  }
}

class StubToolsService extends Service {
  constructor(ctx: Context) {
    super(ctx, 'tools' as never)
  }
  register() {}
}

describe('boot N+1 elimination, obs attribution, and sessions.cache hit/miss stats', () => {
  test('boot with 38 healthy sessions executes zero per-agent loads and zero full event replays, attributed to boot:sessions/boot:agents', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-boot-healthy-'))
    dirs.push(dir)
    const biuPath = join(dir, 'biu.sqlite')
    const eventsPath = join(dir, 'events.sqlite')

    // Seed 38 healthy idle sessions in split SQLite
    const seedCtx = new Context()
    await seedCtx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    for (let i = 0; i < 38; i += 1) {
      await seedCtx.sessionStore.save({
        id: `sess-${i}`,
        version: SESSION_FORMAT_VERSION,
        config: { title: `Agent ${i}`, createdAt: 1000 + i },
        events: [
          { seq: 0, ts: 1000 + i, type: 'session/open', version: SESSION_FORMAT_VERSION },
          { seq: 1, ts: 1001 + i, type: 'user/message', text: `hi ${i}`, kind: 'wake' },
          { seq: 2, ts: 1002 + i, type: 'turn/start', turn: 1 },
          { seq: 3, ts: 1003 + i, type: 'step/start', turn: 1, step: 0 },
          { seq: 4, ts: 1004 + i, type: 'assistant/message', text: `reply ${i}` },
          { seq: 5, ts: 1005 + i, type: 'step/end', turn: 1, step: 0 },
          { seq: 6, ts: 1006 + i, type: 'turn/end', turn: 1, reason: 'complete' },
        ],
      })
    }
    await seedCtx.fiber.dispose()

    // Boot fresh context with observability & SQL observer
    const bootCtx = new Context()
    await bootCtx.plugin(MockObservabilityService)
    const obs = bootCtx.get('observability' as never) as unknown as MockObservabilityService

    const observedSql: Array<{ sql: string; op: SqlMetricEvent['op']; obsContext: string | null }> = []
    setSqliteObserver((ev) => {
      observedSql.push({ sql: ev.sql, op: ev.op, obsContext: obs.currentObsContext() })
    })

    await bootCtx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    await bootCtx.plugin(sessions)
    await bootCtx.plugin(StubAgentLoopService)
    await bootCtx.plugin(StubToolsService)
    await bootCtx.plugin(agents)

    // Clear store-open DDL queries and run explicit healPersistedLogs to measure boot healing SQL precisely
    const storeOpenUnattributed = observedSql.filter((item) => item.obsContext !== 'boot:sessions')
    assert.deepEqual(
      storeOpenUnattributed,
      [],
      `all session-store boot SQL must be attributed to boot:sessions, got: ${JSON.stringify(storeOpenUnattributed)}`,
    )

    observedSql.length = 0
    await bootCtx.sessions.healPersistedLogs()

    const perAgentSelects = observedSql.filter((item) =>
      /SELECT\s+id,\s*version,\s*project_json,\s*mascot_json,\s*config_json\s+FROM\s+agents\s+WHERE\s+id\s*=\s*\?/i.test(
        item.sql,
      ),
    )
    const perSessionEventReplays = observedSql.filter((item) =>
      /SELECT\s+event_json\s+FROM\s+(?:eventsdb\.)?events\s+WHERE\s+session_id\s*=\s*\?\s+ORDER\s+BY\s+seq\s+ASC/i.test(
        item.sql,
      ),
    )

    assert.equal(perAgentSelects.length, 0, 'boot must NOT run N+1 per-agent WHERE id = ? queries')
    assert.equal(perSessionEventReplays.length, 0, 'boot must NOT replay full event streams for healthy sessions')
    assert.equal(
      observedSql.length,
      1,
      `expected 1 lightweight candidate scan query on healthy boot, got ${observedSql.length}: ${JSON.stringify(observedSql)}`,
    )
    assert.equal(observedSql[0]?.obsContext, 'boot:sessions', 'boot heal SQL must be attributed to boot:sessions')
    assert.equal(obs.contextLabels.includes('boot:sessions'), true)
    assert.equal(obs.contextLabels.includes('boot:agents'), true)

    // Boot healing must NOT pollute sessions.cache size or misses
    const cacheProvider = obs.cacheProviders.get('sessions.cache')
    assert.ok(cacheProvider, 'sessions.cache must be registered on ObservabilityPort')
    assert.deepEqual(cacheProvider!(), {
      size: 0,
      maxSize: bootCtx.sessions.getCacheStats().maxSize,
      hits: 0,
      misses: 0,
    })

    await bootCtx.fiber.dispose()
  })

  test('boot heals only crashed sessions via batch loadMany while skipping healthy sessions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-boot-mixed-'))
    dirs.push(dir)
    const biuPath = join(dir, 'biu.sqlite')
    const eventsPath = join(dir, 'events.sqlite')

    const seedCtx = new Context()
    await seedCtx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    for (let i = 0; i < 35; i += 1) {
      await seedCtx.sessionStore.save({
        id: `idle-${i}`,
        version: SESSION_FORMAT_VERSION,
        events: [
          { seq: 0, ts: 1000 + i, type: 'session/open', version: SESSION_FORMAT_VERSION },
          { seq: 1, ts: 1001 + i, type: 'turn/start', turn: 1 },
          { seq: 2, ts: 1002 + i, type: 'turn/end', turn: 1, reason: 'complete' },
        ],
      })
    }
    // 3 crashed sessions
    await seedCtx.sessionStore.save({
      id: 'crash-turn',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 2000, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 2001, type: 'turn/start', turn: 1 },
        { seq: 2, ts: 2002, type: 'step/start', turn: 1, step: 0 },
      ],
    })
    await seedCtx.sessionStore.save({
      id: 'crash-partial',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 2100, type: 'session/open', version: SESSION_FORMAT_VERSION },
        { seq: 1, ts: 2101, type: 'turn/start', turn: 2 },
        {
          seq: 2,
          ts: 2102,
          type: 'assistant/message',
          text: '',
          tool_calls: [{ id: 'tc-partial', name: 'bash', arguments: '{}' }],
        },
        { seq: 3, ts: 2103, type: 'tool/result', id: 'tc-partial', name: 'bash', ok: true, detail: 'out', partial: true },
      ],
    })
    await seedCtx.sessionStore.save({
      id: 'crash-orphan',
      version: SESSION_FORMAT_VERSION,
      events: [
        { seq: 0, ts: 2200, type: 'session/open', version: SESSION_FORMAT_VERSION },
        {
          seq: 1,
          ts: 2201,
          type: 'assistant/message',
          text: '',
          tool_calls: [{ id: 'tc-orphan', name: 'read', arguments: '{}' }],
        },
      ],
    })
    await seedCtx.fiber.dispose()

    const bootCtx = new Context()
    await bootCtx.plugin(MockObservabilityService)
    const obs = bootCtx.get('observability' as never) as unknown as MockObservabilityService
    await bootCtx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })

    const observedSql: Array<{ sql: string; obsContext: string | null }> = []
    setSqliteObserver((ev) => {
      observedSql.push({ sql: ev.sql, obsContext: obs.currentObsContext() })
    })
    await bootCtx.plugin(sessions)
    await bootCtx.sessions.healPersistedLogs()
    setSqliteObserver(null)

    const singleAgentLoads = observedSql.filter((item) =>
      /SELECT\s+id,\s*version,\s*project_json,\s*mascot_json,\s*config_json\s+FROM\s+agents\s+WHERE\s+id\s*=\s*\?/i.test(
        item.sql,
      ),
    )
    const singleEventReplays = observedSql.filter((item) =>
      /SELECT\s+event_json\s+FROM\s+(?:eventsdb\.)?events\s+WHERE\s+session_id\s*=\s*\?\s+ORDER\s+BY\s+seq\s+ASC/i.test(
        item.sql,
      ),
    )
    const batchAgentLoads = observedSql.filter((item) =>
      /SELECT\s+id,\s*version,\s*project_json,\s*mascot_json,\s*config_json\s+FROM\s+agents\s+WHERE\s+id\s+IN/i.test(
        item.sql,
      ),
    )
    const batchEventLoads = observedSql.filter((item) => /FROM\s+(?:eventsdb\.)?events\s+WHERE\s+session_id\s+IN/i.test(item.sql))

    assert.equal(singleAgentLoads.length, 0, 'must not run N+1 single-agent load queries')
    assert.equal(singleEventReplays.length, 0, 'must not run N+1 single-session event replays')
    assert.equal(batchAgentLoads.length, 1, 'should load all 3 crashed agents in 1 batch query')
    assert.equal(batchEventLoads.length, 1, 'should load all 3 crashed event streams in 1 batch query')
    assert.equal(
      observedSql.every((item) => item.obsContext === 'boot:sessions'),
      true,
      'every SQL statement during boot heal must carry boot:sessions context',
    )

    // Verify all 3 crashed sessions were actually healed on disk
    const healedTurn = await bootCtx.sessions.get('crash-turn')
    assert.equal(healedTurn?.events.at(-1)?.type, 'turn/end')
    const healedPartial = await bootCtx.sessions.get('crash-partial')
    const partialRes = healedPartial?.events.find((e) => e.type === 'tool/result')
    assert.equal(partialRes?.type === 'tool/result' && partialRes.partial, undefined)
    assert.equal(partialRes?.type === 'tool/result' && partialRes.detail, 'out')
    const healedOrphan = await bootCtx.sessions.get('crash-orphan')
    assert.equal(healedOrphan?.events.some((e) => e.type === 'tool/result' && e.id === 'tc-orphan'), true)

    // Healthy session still hydrates lazily on demand
    const healthy = await bootCtx.sessions.get('idle-0')
    assert.equal(healthy?.events.length, 3)

    // Second heal pass finds 0 candidates -> 1 single SQL query
    observedSql.length = 0
    setSqliteObserver((ev) => {
      observedSql.push({ sql: ev.sql, obsContext: obs.currentObsContext() })
    })
    await bootCtx.sessions.healPersistedLogs()
    setSqliteObserver(null)
    assert.equal(observedSql.length, 1)

    await bootCtx.fiber.dispose()
  })

  test('sessions.cache reports accurate size, maxSize, hits, and misses via ObservabilityPort', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-cache-stats-'))
    dirs.push(dir)
    const biuPath = join(dir, 'biu.sqlite')
    const eventsPath = join(dir, 'events.sqlite')

    const ctx = new Context()
    await ctx.plugin(MockObservabilityService)
    const obs = ctx.get('observability' as never) as unknown as MockObservabilityService
    await ctx.plugin(sessionStore, { driver: 'sqlite', sqlDriver: new SqliteAsyncDriver({ path: biuPath }), ownsSqlDriver: true })
    await ctx.plugin(sessions)

    const statFn = obs.cacheProviders.get('sessions.cache')
    assert.ok(statFn, 'sessions.cache must be registered on ObservabilityPort')
    const readStats = () => statFn!() as ReturnType<ObservabilityPort['registerCacheStat'] extends (n: string, f: infer F) => unknown ? F : never>

    const summaryStatFn = obs.cacheProviders.get('sessions.summaryCache')
    assert.ok(summaryStatFn, 'sessions.summaryCache must be registered on ObservabilityPort')
    const readSummaryStats = () =>
      summaryStatFn!() as ReturnType<
        ObservabilityPort['registerCacheStat'] extends (n: string, f: infer F) => unknown ? F : never
      >

    // Create a session (populated into cache and summaryCache)
    const created = await ctx.sessions.create('cache-s1')
    await ctx.sessions.append(created.id, { type: 'user/message', text: 'hello', kind: 'wake' })

    // Create + append hit cache inside require(), let's snapshot baseline and verify exact deltas
    const base = readStats()
    const summaryBase = readSummaryStats()
    assert.equal(base.size, 1)
    assert.equal(base.maxSize, 256)
    assert.equal(summaryBase.size, 1)
    assert.equal(summaryBase.maxSize, 2048)
    assert.equal(typeof base.hits, 'number')
    assert.equal(typeof base.misses, 'number')

    // Warm reads -> hits increment, misses unchanged
    await ctx.sessions.get(created.id)
    assert.equal(readStats().hits, (base.hits ?? 0) + 1)
    assert.equal(readStats().misses, base.misses)

    await ctx.sessions.getEvent(created.id, 0)
    assert.equal(readStats().hits, (base.hits ?? 0) + 2)
    assert.equal(readStats().misses, base.misses)

    await ctx.sessions.getEventsAfter(created.id, 0)
    assert.equal(readStats().hits, (base.hits ?? 0) + 3)
    assert.equal(readStats().misses, base.misses)

    // peekSummary hits dedicated summaryCache without polluting sessions.cache hits/misses
    ctx.sessions.peekSummary(created.id)
    assert.equal(readSummaryStats().hits, (summaryBase.hits ?? 0) + 1)
    assert.equal(readSummaryStats().misses, summaryBase.misses)
    assert.equal(readStats().hits, (base.hits ?? 0) + 3)
    assert.equal(readStats().misses, base.misses)

    // Evict from memory -> cold reads increment misses on their respective caches
    ;(ctx.sessions as unknown as { deleteCache: (id: string) => void }).deleteCache(created.id)
    assert.equal(readStats().size, 0)
    assert.equal(readSummaryStats().size, 0)

    const coldSummary = ctx.sessions.peekSummary(created.id)
    assert.equal(coldSummary?.id, created.id)
    assert.equal(readSummaryStats().misses, (summaryBase.misses ?? 0) + 1)
    assert.equal(readSummaryStats().size, 1)
    // Subsequent peekSummary is a warm hit on summaryCache while sessions.cache remains untouched
    assert.equal(ctx.sessions.peekSummary(created.id)?.id, created.id)
    assert.equal(readSummaryStats().hits, (summaryBase.hits ?? 0) + 2)
    assert.equal(readStats().misses, base.misses)

    const coldEv = await ctx.sessions.getEvent(created.id, 0)
    assert.equal(coldEv?.type, 'session/open')
    assert.equal(readStats().misses, (base.misses ?? 0) + 1)

    const coldDelta = await ctx.sessions.getEventsAfter(created.id, 0)
    assert.equal(coldDelta?.events.length, 1)
    assert.equal(readStats().misses, (base.misses ?? 0) + 2)

    // Cold get() -> 1 miss and re-populates cache
    const reloaded = await ctx.sessions.get(created.id)
    assert.equal(reloaded?.id, created.id)
    assert.equal(readStats().misses, (base.misses ?? 0) + 3)
    assert.equal(readStats().size, 1)

    // Missing session -> 1 miss
    const missing = await ctx.sessions.get('does-not-exist')
    assert.equal(missing, undefined)
    assert.equal(readStats().misses, (base.misses ?? 0) + 4)

    // Subsequent warm get -> hit
    await ctx.sessions.get(created.id)
    assert.equal(readStats().hits, (base.hits ?? 0) + 4)

    await ctx.fiber.dispose()
  })
})
