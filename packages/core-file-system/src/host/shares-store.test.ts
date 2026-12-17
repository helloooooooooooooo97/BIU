import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { buildShareSnapshot, computeViewPublicStats } from './share-payload.ts'
import { SharesStore } from './shares-store.ts'

function openShares(path = ':memory:'): SharesStore {
  return new SharesStore().setSqlDriver(new SqliteAsyncDriver({ path }), { ownsDriver: true })
}

test('shares persist workspaceId and createdBy and support creator revocation', async () => {
  const store = openShares()
  const recShare = await store.upsertAsync({
    kind: 'record',
    collection: '/pages',
    recordId: 'p-1',
    workspaceId: 'ws-1',
    createdBy: 'alice',
  })
  assert.equal(recShare.workspaceId, 'ws-1')
  assert.equal(recShare.createdBy, 'alice')

  // Updating flags does not overwrite original createdBy
  const updated = await store.upsertAsync({
    kind: 'record',
    collection: '/pages',
    recordId: 'p-1',
    allowCopy: false,
    workspaceId: 'ws-1',
    createdBy: 'bob',
  })
  assert.equal(updated.createdBy, 'alice')
  assert.equal(updated.allowCopy, false)

  // Revoking by creator removes Alice's shares in ws-1
  await store.revokeByCreatorAsync('ws-1', 'alice')
  assert.equal(await store.getAsync(recShare.token), null)

  // Legacy view and rule shares are rejected
  await assert.rejects(
    () => store.upsertAsync({ kind: 'view' as never, collection: '/pages', viewId: 'v-team' }),
    /invalid share kind/,
  )
  await assert.rejects(
    () => store.upsertAsync({ kind: 'rule' as never, collection: '/pages', recordId: 'rule_abc' }),
    /invalid share kind/,
  )
})

test('buildShareSnapshot includes active inheriting descendants for record shares and excludes detached subpages', async () => {
  const store = openShares()
  const share = await store.upsertAsync({
    kind: 'record',
    collection: '/pages',
    recordId: 'root',
    workspaceId: 'ws-1',
    createdBy: 'ada',
  })
  const rows: Record<string, { id: string; title: string; parentId?: string }> = {
    root: { id: 'root', title: '项目总览' },
    'child-pub': { id: 'child-pub', title: '需求文档', parentId: 'root' },
    'grand-pub': { id: 'grand-pub', title: '登录页', parentId: 'child-pub' },
    'child-secret': { id: 'child-secret', title: '内部报价', parentId: 'root' },
  }
  const bodies: Record<string, string> = {
    root: '# 项目总览正文',
    'child-pub': '# 需求文档正文',
    'grand-pub': '# 登录页正文',
    'child-secret': '# 机密报价',
  }
  const db = {
    stat: async () => ({
      kind: 'collection',
      label: '页面',
      schema: {
        labelField: 'title',
        parentField: 'parentId',
        fields: {
          title: { type: 'text', label: '标题' },
          parentId: { type: 'text', label: '上级' },
        },
      },
    }),
    list: async () => ({ items: Object.values(rows), total: Object.keys(rows).length }),
    read: async (path: string) => {
      const id = path.split('/').pop() ?? ''
      if (!rows[id]) throw new Error(`unknown record: ${path}`)
      return { value: rows[id] }
    },
    content: async (path: string) => {
      const id = path.split('/').pop() ?? ''
      return { value: bodies[id] ?? null }
    },
  }
  const collabStore = {
    collectInheritingDescendants: (_wsId: string, collection: string, rootId: string) =>
      rootId === 'root'
        ? [
            { collection, recordId: 'child-pub', parentCollection: collection, parentRecordId: 'root' },
            { collection, recordId: 'grand-pub', parentCollection: collection, parentRecordId: 'child-pub' },
          ]
        : [],
  }

  // Initial load: root + inheriting descendants included; detached child-secret strictly absent; only root body loaded by default
  const initial = await buildShareSnapshot(db as never, {} as never, share, {
    shares: store,
    collabStore,
    workspaceId: 'ws-1',
  })
  assert.deepEqual(
    initial.records.map((r) => r.id),
    ['root', 'child-pub', 'grand-pub'],
  )
  assert.equal(initial.records.some((r) => r.id === 'child-secret'), false)
  assert.equal(initial.contents.root, '# 项目总览正文')
  assert.equal(initial.contents['child-pub'], undefined)

  // Opening a subpage loads its content on demand
  const withChild = await buildShareSnapshot(db as never, {} as never, share, {
    contentIds: ['child-pub'],
    shares: store,
    collabStore,
    workspaceId: 'ws-1',
  })
  assert.equal(withChild.contents['child-pub'], '# 需求文档正文')
})

test('local LAN view share includes all matching view rows across pages without per-record public links while cloud keeps zero-leak', async () => {
  const store = openShares()
  const viewShare = await store.upsertAsync({
    kind: 'record',
    collection: '/views',
    recordId: 'pages::v-all',
    workspaceId: 'ws-local',
    createdBy: 'local-owner',
  })
  // 250 matching rows (> MAX_PAGE_SIZE=200) and only 1 individually shared
  const allRows = Array.from({ length: 250 }, (_, idx) => ({
    id: `p-${idx + 1}`,
    title: `页面 ${idx + 1}`,
    status: 'done',
  }))
  await store.upsertAsync({
    kind: 'record',
    collection: '/pages',
    recordId: 'p-1',
    workspaceId: 'ws-local',
    createdBy: 'local-owner',
  })
  const db = {
    stat: async () => ({
      kind: 'collection',
      label: '页面',
      schema: {
        labelField: 'title',
        fields: {
          title: { type: 'text', label: '标题' },
          status: { type: 'text', label: '状态' },
        },
      },
    }),
    list: async (_path: string, filter?: Record<string, unknown>, page?: { limit?: number; offset?: number }) => {
      const filtered = filter?.status ? allRows.filter((r) => r.status === filter.status) : allRows
      const limit = Math.min(200, page?.limit ?? 20)
      const offset = page?.offset ?? 0
      return { items: filtered.slice(offset, offset + limit), total: filtered.length }
    },
    read: async (path: string) => {
      const id = path.split('/').pop() ?? ''
      const hit = allRows.find((r) => r.id === id)
      if (!hit) throw new Error(`unknown record: ${path}`)
      return { value: hit }
    },
    content: async (path: string) => ({ value: `正文:${path}` }),
  }
  const savedViews = {
    viewsFor: () => [
      {
        id: 'v-all',
        name: '已完成页面',
        mode: 'table',
        sortField: 'title',
        sortDir: 'asc',
        filters: { status: 'done' },
        columns: ['title'],
      },
    ],
  }

  // Local LAN mode: all 250 rows across both pages are included
  const localStats = await computeViewPublicStats(
    db as never,
    savedViews as never,
    store,
    'pages::v-all',
    'local-owner',
    'ws-local',
    undefined,
    true,
  )
  assert.deepEqual(localStats, { matchedCount: 250, publicCount: 250 })

  const localSnap = await buildShareSnapshot(db as never, savedViews as never, viewShare, {
    shares: store,
    workspaceId: 'ws-local',
    includeAllViewRecords: true,
    contentIds: ['p-250'],
  })
  assert.equal(localSnap.kind, 'view')
  assert.equal(localSnap.records.length, 250)
  assert.equal(localSnap.contents['p-250'], '正文:/pages/p-250')

  // Cloud mode (default includeAllViewRecords=false): still strictly zero-leak (only p-1)
  const cloudStats = await computeViewPublicStats(
    db as never,
    savedViews as never,
    store,
    'pages::v-all',
    'local-owner',
    'ws-local',
    undefined,
    false,
  )
  assert.deepEqual(cloudStats, { matchedCount: 250, publicCount: 1 })

  const cloudSnap = await buildShareSnapshot(db as never, savedViews as never, viewShare, {
    shares: store,
    workspaceId: 'ws-local',
    includeAllViewRecords: false,
  })
  assert.deepEqual(cloudSnap.records.map((r) => r.id), ['p-1'])
})

test('computeViewPublicStats avoids full pagination when local or when no public records exist', async () => {
  const store = openShares()
  const calls: Array<{ limit?: number; offset?: number; columns?: string[] }> = []
  const allRows = Array.from({ length: 1200 }, (_, i) => ({ id: `p-${i + 1}`, title: `Page ${i + 1}` }))
  const db = {
    stat: async () => ({ kind: 'collection', schema: { fields: { title: { type: 'string' } } } }),
    list: async (_path: string, _filter?: Record<string, unknown>, page?: { limit?: number; offset?: number; columns?: string[] }) => {
      calls.push({ limit: page?.limit, offset: page?.offset, columns: page?.columns })
      const limit = Math.min(200, page?.limit ?? 20)
      const offset = page?.offset ?? 0
      return { items: allRows.slice(offset, offset + limit), total: allRows.length }
    },
  }
  const savedViews = {
    viewsFor: () => [{ id: 'all', name: '全部', mode: 'table', sortField: 'title', sortDir: 'asc', filters: {}, columns: ['title'] }],
  }

  const cloudZero = await computeViewPublicStats(db as never, savedViews as never, store, 'pages::all', 'u1', 'ws1', undefined, false)
  assert.deepEqual(cloudZero, { matchedCount: 1200, publicCount: 0 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.limit, 1)
  assert.deepEqual(calls[0]!.columns, ['id'])

  calls.length = 0
  const localAll = await computeViewPublicStats(db as never, savedViews as never, store, 'pages::all', 'u1', 'ws1', undefined, true)
  assert.deepEqual(localAll, { matchedCount: 1200, publicCount: 1200 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.limit, 1)
  assert.deepEqual(calls[0]!.columns, ['id'])

  // When 1 public share exists in first page, stops scanning immediately after finding it
  await store.upsertAsync({ kind: 'record', collection: '/pages', recordId: 'p-5', workspaceId: 'ws1', createdBy: 'u1' })
  calls.length = 0
  const cloudOne = await computeViewPublicStats(db as never, savedViews as never, store, 'pages::all', 'u1', 'ws1', undefined, false)
  assert.deepEqual(cloudOne, { matchedCount: 1200, publicCount: 1 })
  assert.equal(calls.length, 2) // 1 head call + 1 page call (early exit, not 6 pages)
  assert.deepEqual(calls[1]!.columns, ['id'])
})

test('SharesStore.verifyPasswordAsync runs async scrypt, caches verified digests, and clears on revoke', async () => {
  const store = openShares()
  const created = await store.upsertAsync({
    kind: 'record',
    collection: '/pages',
    recordId: 'p-async',
    password: 'secret-pass',
  })
  assert.equal(created.hasPassword, true)
  assert.equal(await store.verifyPasswordAsync(created.token, 'wrong'), false)
  assert.equal(await store.verifyPasswordAsync(created.token, 'secret-pass'), true)
  // Second verification hits the verified digest cache immediately (<2ms even under repeated calls)
  const t0 = performance.now()
  for (let i = 0; i < 50; i += 1) {
    assert.equal(await store.verifyPasswordAsync(created.token, 'secret-pass'), true)
  }
  assert.ok(performance.now() - t0 < 50, 'cached password verifications must avoid repeated scrypt')
  await store.revokeAsync(created.token)
  assert.equal(await store.verifyPasswordAsync(created.token, 'secret-pass'), false)
})

test('SharesStore.verifyPasswordAsync coalesces concurrent cold-cache checks and tracks mutationVersion', async () => {
  const store = openShares()
  const v0 = store.mutationVersion()
  const created = await store.upsertAsync({
    kind: 'record',
    collection: '/pages',
    recordId: 'p-burst',
    password: 'burst-password',
  })
  assert.ok(store.mutationVersion() > v0)
  // 25 simultaneous cold-cache opens coalesce onto a single async scrypt computation
  const results = await Promise.all(
    Array.from({ length: 25 }, () => store.verifyPasswordAsync(created.token, 'burst-password')),
  )
  assert.equal(results.every((ok) => ok === true), true)
  const v1 = store.mutationVersion()
  await store.revokeRecordAsync('/pages', 'p-burst')
  assert.ok(store.mutationVersion() > v1)
  assert.equal(await store.verifyPasswordAsync(created.token, 'burst-password'), false)
})

test('SharesStore.verifyPassword delegates asynchronously to async scrypt', async () => {
  const store = openShares()
  const created = await store.upsertAsync({
    kind: 'record',
    collection: '/pages',
    recordId: 'p-async-alias',
    password: 'non-blocking-password',
  })
  const pending = store.verifyPassword(created.token, 'non-blocking-password')
  assert.equal(typeof pending?.then, 'function', 'verifyPassword must return a Promise (async scrypt)')
  assert.equal(await pending, true)
  assert.equal(await store.verifyPassword(created.token, 'wrong'), false)
})

test('A1: SharesStore isolates deterministic recordIds across workspaces and migrates legacy shares_target index', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-shares-a1-'))
  const dbPath = join(dir, 'biu.sqlite')
  try {
    // Seed a legacy v80 database with the pre-fix 5-column unique index (missing workspace_id)
    const legacyDb = openAndMigrateBiu(dbPath)
    legacyDb.exec(`
      DROP INDEX IF EXISTS shares_target;
      CREATE UNIQUE INDEX shares_target ON shares(kind, collection, view_id, record_id, rule_id);
      PRAGMA user_version = 80;
    `)
    legacyDb.close()

    const store = openShares(dbPath)

    // 1. Alice creates a password-protected share for deterministic /views/pages::all in ws-a
    const aliceShare = await store.upsertAsync({
      kind: 'record',
      collection: '/views',
      recordId: 'pages::all',
      password: 'alice-secret-password',
      workspaceId: 'ws-a',
      createdBy: 'alice',
    })
    assert.equal(aliceShare.workspaceId, 'ws-a')
    assert.equal(aliceShare.createdBy, 'alice')
    assert.equal(aliceShare.hasPassword, true)

    // 2. Bob in ws-b cannot read Alice's share via findRecordAsync, findAsync, listAsync, or listRecordsAsync
    assert.equal(await store.findRecordAsync('/views', 'pages::all', 'ws-b'), null)
    assert.equal(await store.findAsync('record', '/views', '', 'pages::all', 'ws-b'), null)
    await runWithRequestWorkspace('ws-b', async () => {
      assert.equal(await store.findRecordAsync('/views', 'pages::all'), null)
      assert.deepEqual(await store.listAsync(), [])
      assert.deepEqual(await store.listRecordsAsync('/views'), [])
    })

    // 3. Bob upserting /views/pages::all with password: null in ws-b creates an isolated row; Alice's row & password stay intact
    const bobShare = await store.upsertAsync({
      kind: 'record',
      collection: '/views',
      recordId: 'pages::all',
      password: null,
      workspaceId: 'ws-b',
      createdBy: 'bob',
    })
    assert.notEqual(bobShare.token, aliceShare.token)
    assert.equal(bobShare.workspaceId, 'ws-b')
    assert.equal(bobShare.createdBy, 'bob')
    assert.equal(bobShare.hasPassword, false)

    const aliceAfterBobUpsert = await store.getAsync(aliceShare.token)
    assert.ok(aliceAfterBobUpsert)
    assert.equal(aliceAfterBobUpsert.workspaceId, 'ws-a')
    assert.equal(aliceAfterBobUpsert.createdBy, 'alice')
    assert.equal(aliceAfterBobUpsert.hasPassword, true)
    assert.equal(await store.verifyPasswordAsync(aliceShare.token, 'alice-secret-password'), true)
    assert.equal(await store.verifyPasswordAsync(aliceShare.token, ''), false)

    // 4. Bob revoking /views/pages::all in ws-b only removes Bob's row, never Alice's
    await runWithRequestWorkspace('ws-b', async () => {
      await store.revokeRecordAsync('/views', 'pages::all')
    })
    assert.equal(await store.getAsync(bobShare.token), null)
    assert.equal((await store.getAsync(aliceShare.token))?.token, aliceShare.token)
    assert.equal((await store.findRecordAsync('/views', 'pages::all', 'ws-a'))?.token, aliceShare.token)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('computeViewPublicStats skips multi-page scans on /data in cloud mode and reuses head items when matchedCount <= 1', async () => {
  const store = openShares()
  await store.upsertAsync({ kind: 'record', collection: '/pages', recordId: 'p-1', workspaceId: 'ws1', createdBy: 'u1' })
  let listCalls = 0
  const db = {
    stat: async () => ({ kind: 'collection', schema: { fields: { title: { type: 'string' } } } }),
    list: async (path: string) => {
      listCalls += 1
      if (path === '/data') return { items: [{ id: 'pages::p-1' }], total: 500 }
      return { items: [{ id: 'p-1' }], total: 1 }
    },
  }
  const savedViews = {
    viewsFor: () => [{ id: 'all', name: '全部', mode: 'table', sortField: 'title', sortDir: 'asc', filters: {}, columns: ['title'] }],
  }

  const dataStats = await computeViewPublicStats(db as never, savedViews as never, store, 'data::all', 'u1', 'ws1', undefined, false)
  assert.deepEqual(dataStats, { matchedCount: 500, publicCount: 0 })
  assert.equal(listCalls, 1)

  listCalls = 0
  const singlePageStats = await computeViewPublicStats(db as never, savedViews as never, store, 'pages::all', 'u1', 'ws1', undefined, false)
  assert.deepEqual(singlePageStats, { matchedCount: 1, publicCount: 1 })
  assert.equal(listCalls, 1)
})

test('GET /api/db/shares skips computeViewPublicStats on unshared views unless includeStats=1 is requested', async () => {
  const { registerDatabaseShareAndAssetRoutes } = await import('./http-routes-shares-assets.ts')
  const handlers = new Map<string, (route: unknown) => Promise<void>>()
  const ctx = {
    http: {
      route: (method: string, path: string, handler: (route: unknown) => Promise<void>) => {
        handlers.set(`${method} ${path}`, handler)
      },
    },
    get: () => undefined,
  }
  const shares = openShares()
  let listCalls = 0
  const fakeDb = {
    requirePath: async () => {},
    stat: async () => ({ kind: 'collection', schema: { fields: { title: { type: 'string' } } } }),
    list: async () => {
      listCalls += 1
      return { items: [{ id: 'pages::p-1' }], total: 42 }
    },
  }
  const savedViews = {
    viewsFor: () => [{ id: 'all', name: '全部数据', mode: 'table', sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: ['title'] }],
  }
  registerDatabaseShareAndAssetRoutes({
    ctx: ctx as never,
    db: fakeDb as never,
    tags: {} as never,
    savedViews: savedViews as never,
    shares,
    assets: {} as never,
    activeDataLocation: () => 'cloud',
    ensureSeedsForPath: () => {},
    requireSavedViewsPath: async () => {},
  })
  const getShares = handlers.get('GET /api/db/shares')
  assert.ok(getShares)

  const callGet = async (qs: string) => {
    let status = 0
    let body: Record<string, unknown> = {}
    await getShares({
      query: new URLSearchParams(qs),
      req: { headers: { host: '127.0.0.1:3000' } },
      send: (code: number, payload: Record<string, unknown>) => {
        status = code
        body = payload
      },
    })
    return { status, body }
  }

  // 1. Passive toolbar check on unshared view: 0 db.list calls!
  const passive = await callGet('kind=record&collection=%2Fviews&recordId=data%3A%3Aall')
  assert.equal(passive.status, 200)
  assert.equal(passive.body.share, null)
  assert.equal(passive.body.viewPublicStats, undefined)
  assert.equal(listCalls, 0)

  // 2. Explicit includeStats=1 (SharePanel public tab opened): computes stats
  const explicit = await callGet('kind=record&collection=%2Fviews&recordId=data%3A%3Aall&includeStats=1')
  assert.equal(explicit.status, 200)
  assert.deepEqual(explicit.body.viewPublicStats, { matchedCount: 42, publicCount: 0 })
  assert.equal(listCalls, 1)

  // 3. Once share is enabled, GET without includeStats=1 still returns viewPublicStats
  await shares.upsertAsync({ kind: 'record', collection: '/views', recordId: 'data::all' })
  listCalls = 0
  const active = await callGet('kind=record&collection=%2Fviews&recordId=data%3A%3Aall')
  assert.equal(active.status, 200)
  assert.ok(active.body.share)
  assert.deepEqual(active.body.viewPublicStats, { matchedCount: 42, publicCount: 0 })
  assert.equal(listCalls, 1)
})
