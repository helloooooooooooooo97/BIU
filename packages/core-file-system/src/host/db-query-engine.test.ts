import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { currentRequestWorkspaceId, runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { CollabStore } from '@biu/host-account/store'
import { DatabaseService } from './index.ts'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('B4: concurrent list/scan/match queries across different workspaces never coalesce or poison visibleCache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-b4-inflight-'))
  dirs.push(dir)
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const collabPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(collabPath), path: collabPath, ownsDb: false, migrate: false }))

  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const alice = await collab.registerAsync('Alice', Date.now(), 'pass1234', 'alice@example.com')
  const bob = await collab.registerAsync('Bob', Date.now(), 'pass1234', 'bob@example.com')
  const wsA = await collab.createWorkspaceAsync(alice.id, 'Workspace A')
  const wsB = await collab.createWorkspaceAsync(bob.id, 'Workspace B')
  await collab.setActiveAsync(alice.id, wsA.id)
  await collab.setActiveAsync(bob.id, wsB.id)

  // Workspace-sharded in-memory collection where both workspaces happen to have a record with id 'p1'
  // plus distinct workspace-specific records.
  const shardRows = new Map<string, DbRecord[]>([
    [
      wsA.id,
      [
        { id: 'p1', title: 'SECRET FROM WORKSPACE A' },
        { id: 'a-only', title: 'Alice Only' },
      ],
    ],
    [
      wsB.id,
      [
        { id: 'p1', title: 'Bob Page in Workspace B' },
        { id: 'b-only', title: 'Bob Only' },
      ],
    ],
  ])

  const listCallsByWs: string[] = []
  const spec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: false, update: false, delete: false },
    list: async () => {
      const ws = currentRequestWorkspaceId()
      listCallsByWs.push(ws)
      await new Promise((res) => setTimeout(res, 15))
      return (shardRows.get(ws) ?? []).map((r) => ({ ...r }))
    },
    get: (id) => {
      const ws = currentRequestWorkspaceId()
      return (shardRows.get(ws) ?? []).find((r) => r.id === id) ?? null
    },
  }
  db.register(spec)

  await collab.attachAsAsync(wsA.id, '/pages', 'p1', alice.id, { accessMode: 'private' })
  await collab.attachAsAsync(wsA.id, '/pages', 'a-only', alice.id, { accessMode: 'private' })
  await collab.attachAsAsync(wsB.id, '/pages', 'p1', bob.id, { accessMode: 'private' })
  await collab.attachAsAsync(wsB.id, '/pages', 'b-only', bob.id, { accessMode: 'private' })

  try {
    // Launch concurrent queries for wsA and wsB in the EXACT same event loop tick!
    const [resA, resB] = await Promise.all([
      runWithAccount(alice.id, () => runWithRequestWorkspace(wsA.id, () => db.list('/pages'))),
      runWithAccount(bob.id, () => runWithRequestWorkspace(wsB.id, () => db.list('/pages'))),
    ])

    assert.equal(resA.kind, 'collection')
    assert.equal(resB.kind, 'collection')

    // Both workspaces MUST have executed their own underlying scan (never coalesced across workspaces)
    assert.deepEqual([...listCallsByWs].sort(), [wsA.id, wsB.id].sort())

    // wsA sees only wsA's rows
    assert.deepEqual(
      resA.items.map((r) => ({ id: r.id, title: r.title })).sort((x, y) => x.id.localeCompare(y.id)),
      [
        { id: 'a-only', title: 'Alice Only' },
        { id: 'p1', title: 'SECRET FROM WORKSPACE A' },
      ],
    )

    // wsB MUST see wsB's rows (never wsA's 'SECRET FROM WORKSPACE A' and never empty!)
    assert.deepEqual(
      resB.items.map((r) => ({ id: r.id, title: r.title })).sort((x, y) => x.id.localeCompare(y.id)),
      [
        { id: 'b-only', title: 'Bob Only' },
        { id: 'p1', title: 'Bob Page in Workspace B' },
      ],
    )

    // Subsequent cached read in wsB must also be unpoisoned
    const resBAgain = await runWithAccount(bob.id, () => runWithRequestWorkspace(wsB.id, () => db.list('/pages')))
    assert.equal(resBAgain.kind, 'collection')
    assert.deepEqual(
      resBAgain.items.map((r) => ({ id: r.id, title: r.title })).sort((x, y) => x.id.localeCompare(y.id)),
      [
        { id: 'b-only', title: 'Bob Only' },
        { id: 'p1', title: 'Bob Page in Workspace B' },
      ],
    )

    // Verify visibleCache hit/miss tracking: 2 cold misses (wsA + wsB) + 1 warm hit (wsB)
    const queryEngine = (db as unknown as {
      queryEngine: {
        getVisibleCacheStats: () => { size: number; maxSize: number; hits: number; misses: number }
        clearVisibleCaches: (targetPath?: string, workspaceId?: string) => void
      }
    }).queryEngine
    const statsBeforeInvalidate = queryEngine.getVisibleCacheStats()
    assert.equal(statsBeforeInvalidate.size, 2)
    assert.equal(statsBeforeInvalidate.misses, 2)
    assert.equal(statsBeforeInvalidate.hits, 1)

    // Another warm read in wsA increments hits to 2
    await runWithAccount(alice.id, () => runWithRequestWorkspace(wsA.id, () => db.list('/pages')))
    assert.equal(queryEngine.getVisibleCacheStats().hits, 2)
    assert.equal(queryEngine.getVisibleCacheStats().misses, 2)

    // Invalidating wsA causes next wsA read to miss while wsB remains cached
    queryEngine.clearVisibleCaches('/pages', wsA.id)
    await runWithAccount(alice.id, () => runWithRequestWorkspace(wsA.id, () => db.list('/pages')))
    await runWithAccount(bob.id, () => runWithRequestWorkspace(wsB.id, () => db.list('/pages')))
    const statsAfter = queryEngine.getVisibleCacheStats()
    assert.equal(statsAfter.misses, 3)
    assert.equal(statsAfter.hits, 3)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('matchCollectionRows and visibleSortedCollectionRowsNow preload CollectionScan before spec.list runs permission checks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-preload-before-scan-'))
  dirs.push(dir)
  const rawDb = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  const preparedSqls: string[] = []
  const trackedDb = new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql)
          return new Proxy(stmt, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === 'get' || sProp === 'all' || sProp === 'run') {
                return (...args: unknown[]) => {
                  preparedSqls.push(sql)
                  return (sTarget[sProp] as (...a: unknown[]) => unknown)(...args)
                }
              }
              const val = Reflect.get(sTarget, sProp, sReceiver)
              return typeof val === 'function' ? val.bind(sTarget) : val
            },
          })
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })

  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const collabPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: trackedDb, path: collabPath, ownsDb: false, migrate: false }))

  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const alice = await collab.registerAsync('Alice', Date.now(), 'pass1234', 'alice-scan@example.com')
  const ws = await collab.createWorkspaceAsync(alice.id, 'Scan Preload Space')
  await collab.setActiveAsync(alice.id, ws.id)

  const agentRows: DbRecord[] = Array.from({ length: 30 }, (_, idx) => ({
    id: `ag_${idx}`,
    title: `Agent ${idx}`,
  }))
  for (const row of agentRows) {
    await collab.attachAsAsync(ws.id, '/agents', String(row.id), alice.id, { accessMode: 'private' })
  }

  // Simulate /agents spec.list() which checks authorization.authorizeAsync() for each row during scanCollectionRows
  const agentsSpec: CollectionSpec = {
    id: 'agents',
    path: '/agents',
    label: '代理',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: false, update: false, delete: false },
    list: async () => {
      const actor = await collab.authorization.currentActorAsync()
      if (!actor) return agentRows
      const allowed: DbRecord[] = []
      for (const row of agentRows) {
        const dec = await collab.authorization.authorizeAsync(actor, 'resource:read', {
          type: 'record',
          workspaceId: actor.workspaceId,
          collection: '/agents',
          recordId: String(row.id),
        })
        if (dec.allowed) allowed.push(row)
      }
      return allowed
    },
    get: (id) => agentRows.find((r) => r.id === id) ?? null,
  }
  db.register(agentsSpec)

  try {
    const queryEngine = (db as unknown as {
      queryEngine: {
        matchCollectionRows: (
          spec: CollectionSpec,
          query: { q?: string; trash?: boolean },
          filter: Record<string, unknown> | undefined,
          q: string,
        ) => Promise<DbRecord[]>
      }
    }).queryEngine

    collab.clearCaches()
    preparedSqls.length = 0

    const matched = await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(ws.id, () => queryEngine.matchCollectionRows(agentsSpec, { q: '', trash: false }, undefined, '')),
    )
    assert.equal(matched.length, 30)

    const singlePolicyLookups = preparedSqls.filter(
      (sql) => sql.includes('FROM resource_policies') && sql.includes('AND record_id = ?'),
    ).length
    assert.equal(singlePolicyLookups, 0, 'scanCollectionRows must execute with active CollectionScan and 0 single-row policy SQLs')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('db.list gives actionable errors for /tags/<id>/fields and non-/tags filter.tagId', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const pagesSpec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        tag: { type: 'tag', writable: true },
      },
    },
    records: { create: false, update: false, delete: false },
    list: async () => [{ id: 'p1', title: 'Page 1' }],
    get: async (id) => (id === 'p1' ? { id: 'p1', title: 'Page 1' } : null),
  }
  db.register(pagesSpec)
  try {
    await assert.rejects(
      () => db.list('/tags/tag-19/fields'),
      /cannot list: \/tags\/tag-19\/fields is a virtual view; use db_read \/tags\/tag-19 to inspect fields/,
    )
    await assert.rejects(
      () => db.list('/other/a/b'),
      /cannot list: \/other\/a\/b$/,
    )
    await assert.rejects(
      () => db.list('/pages', { tagId: 'tag-19' }),
      /filter\.tagId is only supported on \/tags; on \/pages use filter=\{tag:"tag-19"\}/,
    )
    const emptyTagId = await db.list('/pages', { tagId: '' })
    assert.equal(emptyTagId.kind, 'collection')
    assert.equal(emptyTagId.total, 1)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('db.list rejects unknown filter keys and invalid tag::<id>::<field> filters with actionable errors', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const pagesSpec: CollectionSpec = {
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'select', writable: true, enum: ['open', 'done'] },
        tag: { type: 'tag', writable: true },
      },
    },
    records: { create: false, update: false, delete: false },
    list: async () => [{ id: 'p1', title: 'Page 1', status: 'open' }],
    get: async (id) => (id === 'p1' ? { id: 'p1', title: 'Page 1', status: 'open' } : null),
  }
  db.register(pagesSpec)
  await db.tags.upsertAsync({
    id: 'tag-19',
    label: '需求',
    fields: [
      { key: '类型', type: 'select', enum: ['功能', '缺陷'] },
      { key: '状态', type: 'select', enum: ['待办', '完成'] },
      { key: '已删字段', type: 'string', deleted: true },
    ],
  })
  try {
    // Unknown plain column key
    await assert.rejects(
      () => db.list('/pages', { bogusCol: 'x' }),
      /unknown filter key "bogusCol" on \/pages\. Available fields:.*status.*title/,
    )

    // Unknown tag in tag::<tagId>::<fieldKey>
    await assert.rejects(
      () => db.list('/pages', { 'tag::tag-missing::状态': 'x' }),
      /unknown tag in filter: tag-missing/,
    )

    // Unknown field (or deleted field) on existing tag
    await assert.rejects(
      () => db.list('/pages', { 'tag::tag-19::不存在的列': 'x' }),
      /unknown field "不存在的列" for tag "tag-19" in filter on \/pages\. Available fields: 类型, 状态/,
    )
    await assert.rejects(
      () => db.list('/pages', { 'tag::tag-19::已删字段': 'x' }),
      /unknown field "已删字段" for tag "tag-19" in filter on \/pages\. Available fields: 类型, 状态/,
    )

    // Malformed tag:: key
    await assert.rejects(
      () => db.list('/pages', { 'tag::onlyid': 'x' }),
      /invalid tag filter key "tag::onlyid" on \/pages; expected "tag::<tagId>::<fieldKey>"/,
    )

    // Valid schema field, built-in key, empty bogus value, and valid tag field all succeed
    const byStatus = await db.list('/pages', { status: 'open' })
    assert.equal(byStatus.kind, 'collection')
    assert.equal(byStatus.total, 1)

    const byEmptyBogus = await db.list('/pages', { bogusCol: '' })
    assert.equal(byEmptyBogus.kind, 'collection')
    assert.equal(byEmptyBogus.total, 1)

    const byValidTagField = await db.list('/pages', { 'tag::tag-19::状态': '完成' })
    assert.equal(byValidTagField.kind, 'collection')
    assert.equal(byValidTagField.total, 0)

    const byBuiltin = await db.list('/pages', { id: 'p1' })
    assert.equal(byBuiltin.kind, 'collection')
    assert.equal(byBuiltin.total, 1)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('/mcp and /skills bypass visibleCache so runtime enabled/builtin changes never return stale rows across sorts', async () => {
  const ctx = new Context()
  const db = new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const mcpState: DbRecord = {
    id: 'safety-agent-os',
    title: 'safety-agent-os',
    enabled: false,
    builtin: false,
    status: 'idle',
    ...{ createdAt: 1, updatedAt: 1 },
  }
  const skillRows: DbRecord[] = [
    {
      id: 'biu-orchestrate',
      title: 'BIU 多代理编排指南',
      enabled: true,
      builtin: true,
      ...{ createdAt: 1, updatedAt: 1 },
    },
    {
      id: 'custom-skill',
      title: '自定义技能',
      enabled: false,
      builtin: false,
      ...{ createdAt: 2, updatedAt: 2 },
    },
  ]
  const mcpSpec: CollectionSpec = {
    id: 'mcp',
    path: '/mcp',
    label: 'MCP',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        enabled: { type: 'boolean', writable: true },
        builtin: { type: 'boolean' },
        status: { type: 'select', enum: ['idle', 'connecting', 'ready', 'error'] },
      },
    },
    records: { create: false, update: true, delete: false },
    list: async () => [{ ...mcpState }],
    get: async (id) => (id === 'safety-agent-os' ? { ...mcpState } : null),
    update: async (_id, patch) => {
      Object.assign(mcpState, patch)
      return { ...mcpState }
    },
    actions: [
      {
        id: 'enable',
        label: '启用',
        when: { builtin: false, enabled: false },
        run: async () => {
          mcpState.enabled = true
          mcpState.status = 'error'
          throw new Error('fetch failed')
        },
      },
      {
        id: 'disable',
        label: '停用',
        when: { builtin: false, enabled: true },
        run: async () => {
          mcpState.enabled = false
          mcpState.status = 'idle'
          return { ...mcpState }
        },
      },
    ],
  }
  const skillsSpec: CollectionSpec = {
    id: 'skills',
    path: '/skills',
    label: '技能',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        enabled: { type: 'boolean', writable: true },
        builtin: { type: 'boolean' },
      },
    },
    records: { create: false, update: true, delete: false },
    list: async () => skillRows.map((row) => ({ ...row })),
    get: async (id) => skillRows.find((row) => row.id === id) ?? null,
    update: async (id, patch) => {
      const target = skillRows.find((row) => row.id === id)
      if (!target) throw new Error('not found')
      Object.assign(target, patch)
      return { ...target }
    },
    actions: [
      {
        id: 'enable',
        label: '启用',
        requiredAction: 'resource:read',
        when: { enabled: false, builtin: false },
        run: async (id) => {
          const target = skillRows.find((row) => row.id === id)
          if (target) target.enabled = true
          return target
        },
      },
      {
        id: 'disable',
        label: '停用',
        requiredAction: 'resource:read',
        when: { enabled: true, builtin: false },
        run: async (id) => {
          const target = skillRows.find((row) => row.id === id)
          if (target) target.enabled = false
          return target
        },
      },
    ],
  }
  db.register(mcpSpec)
  db.register(skillsSpec)
  try {
    const asCollection = (res: Awaited<ReturnType<typeof db.list>>) => {
      assert.equal(res.kind, 'collection')
      return res as { kind: 'collection'; items: Array<Record<string, unknown>> }
    }
    const viewSorts = [
      { field: 'sortOrder', dir: 'asc' as const },
      { field: 'updatedAt', dir: 'desc' as const },
    ]
    const beforeMcp = asCollection(await db.list('/mcp', undefined, { sorts: viewSorts }))
    assert.equal(beforeMcp.items[0]?.enabled, false)

    // Simulate MCP enable persisting enabled=true and status='error', then throwing fetch failed.
    const genBefore = db.cacheGeneration()
    await assert.rejects(() => db.action('/mcp/safety-agent-os', 'enable'), /fetch failed/)
    assert.ok(db.cacheGeneration() > genBefore, 'failed MCP enable/disable action must bump collection cache')

    const afterMcp = asCollection(await db.list('/mcp', undefined, { sorts: viewSorts }))
    assert.equal(afterMcp.items[0]?.enabled, true)
    assert.equal(afterMcp.items[0]?.status, 'error')
    assert.equal(afterMcp.items[0]?.builtin, false)

    // Calling enable again fails with action not available, while disable succeeds.
    await assert.rejects(() => db.action('/mcp/safety-agent-os', 'enable'), /action not available: enable/)
    await db.action('/mcp/safety-agent-os', 'disable')
    const afterDisable = asCollection(await db.list('/mcp', undefined, { sorts: viewSorts }))
    assert.equal(afterDisable.items[0]?.enabled, false)

    // Skills: bypass visibleCache for out-of-band state toggles, and protect builtin skill.
    const beforeSkills = asCollection(await db.list('/skills', undefined, { sorts: viewSorts }))
    assert.equal(beforeSkills.items.find((r) => r.id === 'biu-orchestrate')?.builtin, true)
    assert.equal(beforeSkills.items.find((r) => r.id === 'custom-skill')?.enabled, false)

    skillRows[1]!.enabled = true
    const afterSkills = asCollection(await db.list('/skills', undefined, { sorts: viewSorts }))
    assert.equal(afterSkills.items.find((r) => r.id === 'custom-skill')?.enabled, true)
    await assert.rejects(() => db.action('/skills/biu-orchestrate', 'disable'), /action not available: disable/)
  } finally {
    await ctx.fiber.dispose()
  }
})
