/** @vitest-environment node */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { Context } from 'cordis'
import type { AuthorizationPort, SqlDriverPort } from '@biu/host-runtime/ports'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { DatabaseService } from './index.ts'
import { registerDatabaseHttpRoutes } from './http-routes.ts'
import { SavedViewsStore } from './saved-views.ts'
import { FileSystemAssets } from './assets-store.ts'
import { tagsCollection } from './tags-collection.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function wrapCountingSqlDriver(inner: SqliteAsyncDriver) {
  const queries: string[] = []
  const intercepted = new Set<string | symbol>([
    'query',
    'queryOne',
    'execute',
    'queryNative',
    'queryOneNative',
    'executeNative',
  ])
  const proxy = new Proxy(inner as unknown as SqlDriverPort & Record<string, unknown>, {
    get(target, prop, receiver) {
      if (intercepted.has(prop)) {
        const orig = Reflect.get(target, prop, receiver) as (sql: string, params?: unknown[]) => Promise<unknown>
        if (typeof orig === 'function') {
          return (sql: string, params?: unknown[]) => {
            queries.push(sql.replace(/\s+/g, ' ').trim())
            return orig.call(target, sql, params)
          }
        }
      }
      if (prop === 'forWorkspace') {
        return () => proxy
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })
  return {
    driver: proxy as unknown as SqlDriverPort,
    queries,
    reset() {
      queries.length = 0
    },
  }
}

async function createAgentsGroupedListFixture() {
  const root = await mkdtemp(join(tmpdir(), 'biu-grouped-list-perf-'))
  const rawDriver = new SqliteAsyncDriver({ path: ':memory:' })

  const states = ['running', 'waiting', 'error', 'unread', 'idle'] as const
  const seedRows: Array<{ id: string; title: string; activityState: string; eventCount: number; updatedAt: number }> = []
  for (let i = 0; i < 15; i += 1) {
    const state = states[i % states.length]!
    const row = {
      id: `ag_${String(i + 1).padStart(2, '0')}`,
      title: `Agent ${i + 1} (${state})`,
      activityState: state,
      eventCount: i + 1,
      updatedAt: 1_700_000_000_000 + i * 1000,
    }
    seedRows.push(row)
    await rawDriver.execute(
      `INSERT INTO agents (id, version, config_json, event_count, title, updated_at) VALUES (?, 1, ?, ?, ?, ?)`,
      [row.id, JSON.stringify({ testActivityState: row.activityState }), row.eventCount, row.title, row.updatedAt],
    )
  }

  const counted = wrapCountingSqlDriver(rawDriver)
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(counted.driver, { ownsDriver: false })

  // Pre-create tag/meta tables during setup (just like host startup)
  await db.tags.ensureListCachedAsync()
  await db.tags.recordMetasBatchAsync('/agents', ['ag_01'])
  await db.tags.deletedIdsAsync('/agents')

  // Simulate realistic `/agents` collection:
  // - `listPage` rejects computed `activityState` filter with 0 SQL (like PERF-09 `queryAgentsListPageAsync`)
  // - `list` runs a single `SELECT ... FROM agents`
  let specListCalls = 0
  let listPageCalls = 0
  const agentsSpec: CollectionSpec = {
    id: 'agents',
    path: '/agents',
    label: '代理',
    schema: {
      builtins: ['appearance', 'tag', 'audit'],
      columns: ['title', 'activityState', 'tag', 'eventCount', 'updatedAt'],
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        activityState: {
          type: 'select',
          label: '状态',
          enum: [...states],
          computed: true,
          writable: false,
          sortable: true,
        },
        eventCount: { type: 'number', label: '事件数', computed: true, sortable: true },
        updatedAt: { type: 'datetime', label: '更新时间', sortable: true },
      },
    },
    list: async () => {
      specListCalls += 1
      const rows = await counted.driver.query<{
        id: string
        title: string
        config_json: string
        event_count: number
        updated_at: number
      }>(`SELECT id, title, config_json, event_count, updated_at FROM agents`)
      return rows.map((r) => {
        const cfg = JSON.parse(r.config_json || '{}') as { testActivityState?: string }
        return {
          id: r.id,
          title: r.title,
          activityState: cfg.testActivityState ?? 'idle',
          eventCount: r.event_count,
          updatedAt: r.updated_at,
        }
      })
    },
    listPage: async (query) => {
      listPageCalls += 1
      if (query.filter && 'activityState' in query.filter) return null
      if (query.sortField === 'activityState') return null
      return null
    },
    get: async (id) => {
      const hit = seedRows.find((r) => r.id === id)
      return hit ? ({ ...hit } as DbRecord) : null
    },
  }
  db.register(agentsSpec)
  db.register(tagsCollection(db.tags, () => []))

  return {
    root,
    ctx,
    db,
    rawDriver,
    counted,
    states,
    getSpecListCalls: () => specListCalls,
    getListPageCalls: () => listPageCalls,
    resetCounters() {
      specListCalls = 0
      listPageCalls = 0
      counted.reset()
    },
    async cleanup() {
      await rawDriver.close()
      await rm(root, { recursive: true, force: true }).catch(() => undefined)
    },
  }
}

test('PERF-09: 5-group /agents grouped-list executes <= 6 SQL queries via single-scan + overlay dedup and matches legacy output', async () => {
  const fx = await createAgentsGroupedListFixture()
  try {
    const groups = fx.states.map((state) => ({
      key: state,
      filter: { activityState: state },
      limit: 2,
      offset: 0,
    }))

    // Clear caches so even deletedIds / tags list are measured cold if queried
    fx.db.tags.invalidateDeletedCache()
    fx.resetCounters()

    const singleScanRes = await fx.db.groupedList('/agents', groups, {
      sortField: 'updatedAt',
      sortDir: 'desc',
      columns: ['title', 'activityState', 'tag', 'eventCount', 'updatedAt', 'createdBy'],
      includeSchema: true,
    })

    const singleScanSql = [...fx.counted.queries]
    const singleScanListCalls = fx.getSpecListCalls()
    const singleScanListPageCalls = fx.getListPageCalls()

    // Core PERF-09 assertions:
    assert.equal(singleScanListCalls, 1, 'collection must be scanned ONCE across all 5 groups')
    assert.equal(singleScanListPageCalls, 1, 'pushdown must stop retrying after group 0 declines')
    assert.ok(
      singleScanSql.length <= 6,
      `expected <= 6 SQL queries for 5-group /agents grouped-list, got ${singleScanSql.length}:\n${singleScanSql.join('\n')}`,
    )
    const metaQueries = singleScanSql.filter((sql) => /FROM record_meta WHERE collection = .* AND record_id /i.test(sql))
    const tagQueries = singleScanSql.filter((sql) => /FROM tag_record_values WHERE/i.test(sql))
    assert.equal(metaQueries.length, 1, 'record_meta batch prefetch must be deduplicated into 1 query')
    assert.equal(tagQueries.length, 1, 'tag_record_values batch prefetch must be deduplicated into 1 query')

    // Verify exact bucket contents & totals
    assert.equal(singleScanRes.kind, 'grouped')
    assert.equal(singleScanRes.path, '/agents')
    assert.ok(singleScanRes.schema)
    assert.equal(singleScanRes.buckets.length, 5)
    for (const bucket of singleScanRes.buckets) {
      assert.equal(bucket.total, 3)
      assert.equal(bucket.items.length, 2)
      for (const item of bucket.items) {
        assert.equal(item.activityState, bucket.key)
      }
      assert.ok(Number(bucket.items[0]!.updatedAt) > Number(bucket.items[1]!.updatedAt))
    }

    // Compare against rollback mode BIU_GROUPED_LIST_SINGLE_SCAN=0 for 100% output parity
    const prevEnv = process.env.BIU_GROUPED_LIST_SINGLE_SCAN
    process.env.BIU_GROUPED_LIST_SINGLE_SCAN = '0'
    try {
      fx.resetCounters()
      const legacyRes = await fx.db.groupedList('/agents', groups, {
        sortField: 'updatedAt',
        sortDir: 'desc',
        columns: ['title', 'activityState', 'tag', 'eventCount', 'updatedAt', 'createdBy'],
        includeSchema: true,
      })
      assert.equal(fx.getSpecListCalls(), 5, 'rollback mode scans once per group')
      assert.ok(fx.counted.queries.length > singleScanSql.length, 'single-scan executes strictly fewer SQL queries than legacy rollback')
      assert.deepEqual(singleScanRes.buckets, legacyRes.buckets)
      assert.deepEqual(singleScanRes.schema, legacyRes.schema)
    } finally {
      if (prevEnv === undefined) delete process.env.BIU_GROUPED_LIST_SINGLE_SCAN
      else process.env.BIU_GROUPED_LIST_SINGLE_SCAN = prevEnv
    }
  } finally {
    await fx.cleanup()
  }
})

test('PERF-09: groupedList holds 1 outer auth.preloadCollectionAsync and computes schemaForCurrentAsync once across all groups', async () => {
  const fx = await createAgentsGroupedListFixture()
  try {
    let preloadDepth = 0
    let maxOuterPreloads = 0
    let outerPreloadStarts = 0
    let releaseCalls = 0
    const fakeAuth: AuthorizationPort = {
      currentActorAsync: async () => ({
        workspaceId: 'ws-1',
        accountId: 'acc-1',
        role: 'owner',
        kind: 'user',
      }) as any,
      preloadCollectionAsync: async () => {
        if (preloadDepth === 0) outerPreloadStarts += 1
        preloadDepth += 1
        if (preloadDepth > maxOuterPreloads) maxOuterPreloads = preloadDepth
      },
      releaseCollection: () => {
        preloadDepth -= 1
        releaseCalls += 1
      },
      authorizeAsync: async () => ({ allowed: true }) as any,
      authorize: () => ({ allowed: true }) as any,
      isExternalCollaboratorAsync: async () => false,
    } as unknown as AuthorizationPort

    // Spy on schemaForCurrentAsync and bind fake authorization
    const qe = (fx.db as any).queryEngine
    const origAuth = qe.host.authorization
    const origSchemaAsync = qe.host.schemaForCurrentAsync
    let schemaComputeCalls = 0
    qe.host.authorization = () => fakeAuth
    qe.host.schemaForCurrentAsync = async (spec: CollectionSpec, schema: any) => {
      schemaComputeCalls += 1
      return origSchemaAsync ? origSchemaAsync(spec, schema) : schema
    }

    try {
      const groups = fx.states.map((state) => ({
        key: state,
        filter: { activityState: state },
        limit: 5,
      }))
      const res = await fx.db.groupedList('/agents', groups, {
        sortField: 'updatedAt',
        sortDir: 'desc',
        includeSchema: true,
      })
      assert.equal(res.buckets.length, 5)
      assert.equal(outerPreloadStarts, 1, 'outer preloadCollectionAsync must stay active across all 5 groups')
      assert.equal(preloadDepth, 0, 'preloadCollectionAsync / releaseCollection must be balanced')
      assert.ok(releaseCalls >= 1)
      assert.equal(schemaComputeCalls, 1, 'schemaForCurrentAsync must be computed exactly once across all 5 groups')
    } finally {
      qe.host.authorization = origAuth
      qe.host.schemaForCurrentAsync = origSchemaAsync
    }
  } finally {
    await fx.cleanup()
  }
})

test('PERF-09: POST /api/db/grouped-list route delegates to single-scan db.groupedList', async () => {
  const fx = await createAgentsGroupedListFixture()
  try {
    const routes = new Map<string, (route: any) => Promise<void>>()
    const routeCtx = {
      ...fx.ctx,
      http: {
        route: (method: string, path: string, handler: (route: any) => Promise<void>) => {
          routes.set(`${method} ${path}`, handler)
        },
      },
      get: () => undefined,
    } as unknown as Context
    const savedViews = new SavedViewsStore().setSqlDriver(fx.counted.driver)
    const assets = new FileSystemAssets(join(fx.root, 'assets'))
    registerDatabaseHttpRoutes(routeCtx, fx.db, {
      savedViews,
      shares: fx.db.shares,
      tags: fx.db.tags,
      assets,
      activeDataLocation: () => 'device',
    })

    const handler = routes.get('POST /api/db/grouped-list')
    assert.ok(handler, 'POST /api/db/grouped-list must be registered')

    fx.resetCounters()
    let status = 0
    let body: any = null
    await handler({
      params: {},
      query: new URLSearchParams(),
      req: { headers: {} },
      json: async () => ({
        path: '/agents',
        sort: 'updatedAt',
        dir: 'desc',
        groups: fx.states.map((s) => ({ key: s, filter: { activityState: s }, limit: 2 })),
      }),
      send: (s: number, b: unknown) => {
        status = s
        body = b
      },
    })

    assert.equal(status, 200)
    assert.equal(body?.kind, 'grouped')
    assert.equal(body?.buckets?.length, 5)
    assert.equal(fx.getSpecListCalls(), 1)
    assert.ok(
      fx.counted.queries.length <= 6,
      `expected <= 6 SQL via HTTP route, got ${fx.counted.queries.length}:\n${fx.counted.queries.join('\n')}`,
    )
  } finally {
    await fx.cleanup()
  }
})
