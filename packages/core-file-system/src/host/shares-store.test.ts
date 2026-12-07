import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'vitest'
import { openAndMigrateBiu } from '@biu/host-storage/migrate'
import { runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { buildShareSnapshot, computeViewPublicStats } from './share-payload.ts'
import { SharesStore } from './shares-store.ts'

test('shares persist workspaceId and createdBy and support creator revocation', () => {
  const store = new SharesStore().open(':memory:')
  const recShare = store.upsert({
    kind: 'record',
    collection: '/pages',
    recordId: 'p-1',
    workspaceId: 'ws-1',
    createdBy: 'alice',
  })
  assert.equal(recShare.workspaceId, 'ws-1')
  assert.equal(recShare.createdBy, 'alice')

  // Updating flags does not overwrite original createdBy
  const updated = store.upsert({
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
  store.revokeByCreator('ws-1', 'alice')
  assert.equal(store.get(recShare.token), null)

  // Legacy view and rule shares are rejected
  assert.throws(
    () => store.upsert({ kind: 'view' as never, collection: '/pages', viewId: 'v-team' }),
    /invalid share kind/,
  )
  assert.throws(
    () => store.upsert({ kind: 'rule' as never, collection: '/pages', recordId: 'rule_abc' }),
    /invalid share kind/,
  )
})

test('buildShareSnapshot includes active inheriting descendants for record shares and excludes detached subpages', async () => {
  const store = new SharesStore().open(':memory:')
  const share = store.upsert({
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
  const store = new SharesStore().open(':memory:')
  const viewShare = store.upsert({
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
  store.upsert({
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
  const store = new SharesStore()
  store.open(':memory:')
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
  store.upsert({ kind: 'record', collection: '/pages', recordId: 'p-5', workspaceId: 'ws1', createdBy: 'u1' })
  calls.length = 0
  const cloudOne = await computeViewPublicStats(db as never, savedViews as never, store, 'pages::all', 'u1', 'ws1', undefined, false)
  assert.deepEqual(cloudOne, { matchedCount: 1200, publicCount: 1 })
  assert.equal(calls.length, 2) // 1 head call + 1 page call (early exit, not 6 pages)
  assert.deepEqual(calls[1]!.columns, ['id'])
})

test('SharesStore.verifyPasswordAsync runs async scrypt, caches verified digests, and clears on revoke', async () => {
  const store = new SharesStore().open(':memory:')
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
  store.revoke(created.token)
  assert.equal(await store.verifyPasswordAsync(created.token, 'secret-pass'), false)
})

test('SharesStore.verifyPasswordAsync coalesces concurrent cold-cache checks and tracks mutationVersion', async () => {
  const store = new SharesStore().open(':memory:')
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
  store.revokeRecord('/pages', 'p-burst')
  assert.ok(store.mutationVersion() > v1)
  assert.equal(await store.verifyPasswordAsync(created.token, 'burst-password'), false)
})

test('SharesStore.verifyPassword delegates asynchronously and sync upsert rejects plaintext passwords', async () => {
  const store = new SharesStore().open(':memory:')
  assert.throws(
    () =>
      store.upsert({
        kind: 'record',
        collection: '/pages',
        recordId: 'p-sync-reject',
        password: 'blocking-password',
      }),
    /upsertAsync/,
  )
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
    // Seed a legacy database with the pre-fix 5-column unique index (missing workspace_id)
    const legacyDb = openAndMigrateBiu(dbPath)
    legacyDb.exec(`
      DROP INDEX IF EXISTS shares_target;
      CREATE UNIQUE INDEX shares_target ON shares(kind, collection, view_id, record_id, rule_id);
    `)
    legacyDb.close()

    const store = new SharesStore().open(dbPath)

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

    // 2. Bob in ws-b cannot read Alice's share via findRecord, find, list, or listRecords
    assert.equal(store.findRecord('/views', 'pages::all', 'ws-b'), null)
    assert.equal(store.find('record', '/views', '', 'pages::all', 'ws-b'), null)
    runWithRequestWorkspace('ws-b', () => {
      assert.equal(store.findRecord('/views', 'pages::all'), null)
      assert.deepEqual(store.list(), [])
      assert.deepEqual(store.listRecords('/views'), [])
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

    const aliceAfterBobUpsert = store.get(aliceShare.token)
    assert.ok(aliceAfterBobUpsert)
    assert.equal(aliceAfterBobUpsert.workspaceId, 'ws-a')
    assert.equal(aliceAfterBobUpsert.createdBy, 'alice')
    assert.equal(aliceAfterBobUpsert.hasPassword, true)
    assert.equal(await store.verifyPasswordAsync(aliceShare.token, 'alice-secret-password'), true)
    assert.equal(await store.verifyPasswordAsync(aliceShare.token, ''), false)

    // 4. Bob revoking /views/pages::all in ws-b only removes Bob's row, never Alice's
    runWithRequestWorkspace('ws-b', () => {
      store.revokeRecord('/views', 'pages::all')
    })
    assert.equal(store.get(bobShare.token), null)
    assert.equal(store.get(aliceShare.token)?.token, aliceShare.token)
    assert.equal(store.findRecord('/views', 'pages::all', 'ws-a')?.token, aliceShare.token)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
