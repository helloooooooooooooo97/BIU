/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from 'cordis'
import { closeAllSharedBiuConnections, openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import * as tools from '@biu/host-tools'
import * as accountPlugin from '@biu/host-account'
import * as fsPlugin from './index.ts'
import { queryPagesListPageAsync } from '../../../core-page/src/host/sql-query-async.ts'
import type { CollectionListPageQuery, CollectionSpec, DbRecord } from '@biu/type-file-system'

test('queryPagesListPageAsync supports >5000 RBAC ids without falling back to null', async () => {
  const db = openAndMigrateBiu(':memory:', { foreignKeys: false })
  const driver = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })
  try {
    const insert = db.prepare(
      'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    const allowedIds: string[] = []
    db.exec('BEGIN IMMEDIATE')
    for (let i = 0; i < 5500; i += 1) {
      const id = `pg-${String(i).padStart(5, '0')}`
      insert.run(id, `Page ${i}`, null, '[]', '', 1000 + i, 1000 + i)
      if (i < 5200) allowedIds.push(id)
    }
    db.exec('COMMIT')

    const res = await queryPagesListPageAsync(driver, {
      ids: allowedIds,
      sortField: 'updatedAt',
      sortDir: 'desc',
      limit: 20,
      offset: 10,
    })
    assert.ok(res, 'queryPagesListPageAsync must not return null when ids.length > 5000')
    assert.equal(res.total, 5200)
    assert.equal(res.rows.length, 20)
    assert.equal(res.rows[0]?.id, 'pg-05189')
    assert.equal(res.rows[19]?.id, 'pg-05170')
  } finally {
    await driver.close()
    db.close()
  }
})

test('$scope pushdown on /pages and Top-K pushdown on /data avoid full-table spec.list() scans', async () => {
  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const dir = mkdtempSync(join(tmpdir(), 'biu-sql-pushdown-'))
  try {
    const ctx = new Context()
    ctx.provide('sqlDriver')
    ;(ctx as unknown as Record<string, unknown>).sqlDriver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
    await ctx.plugin(tools)
    await ctx.plugin(accountPlugin)
    await ctx.plugin(fsPlugin)

    const store = ctx.account.store
    const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
    const bob = await store.registerAsync('Bob', Date.now(), 'pass123456', 'bob@example.com')
    const ws = await store.createWorkspaceAsync(alice.id, 'Pushdown WS')
    await store.addMemberByEmailAsync(alice.id, ws.id, 'bob@example.com')

    // Build an in-memory backed /pages spec that tracks list() vs listPage() calls
    const pagesRows: DbRecord[] = []
    for (let i = 0; i < 120; i += 1) {
      const id = `p-${String(i).padStart(3, '0')}`
      pagesRows.push({
        id,
        title: `Doc ${String(i).padStart(3, '0')}`,
        createdAt: 1000 + i,
        updatedAt: 2000 + i * 10,
      })
      if (i < 40) {
        // Alice personal
        await store.attachAsAsync(ws.id, '/pages', id, alice.id, { accessMode: 'private' })
      } else if (i < 90) {
        // Workspace visible
        await store.attachAsAsync(ws.id, '/pages', id, alice.id, { accessMode: 'members', memberDefaultRole: 'editor' })
      } else {
        // Bob private shared with Alice
        await store.attachAsAsync(ws.id, '/pages', id, bob.id, { accessMode: 'private' })
        await runWithAccount(bob.id, () =>
          runWithRequestWorkspace(ws.id, () =>
            store.shareWithAccountAsync(bob.id, '/pages', id, alice.id, 'viewer'),
          ),
        )
      }
    }

    let fullListCalls = 0
    const listPageCalls: CollectionListPageQuery[] = []

    const pagesSpec: CollectionSpec = {
      id: 'pages',
      path: '/pages',
      label: '页面',
      schema: {
        labelField: 'title',
        fields: {
          title: { type: 'string', label: '标题' },
          createdAt: { type: 'number', label: '创建时间' },
          updatedAt: { type: 'number', label: '更新时间' },
        },
      },
      list: async () => {
        fullListCalls += 1
        return [...pagesRows]
      },
      listPage: async (q) => {
        listPageCalls.push(q)
        const allow = q.ids ? new Set(q.ids) : null
        let filtered = allow ? pagesRows.filter((r) => allow.has(String(r.id))) : [...pagesRows]
        const dir = q.sortDir === 'desc' ? -1 : 1
        filtered.sort((a, b) => {
          if (q.sortField === 'updatedAt') return (Number(a.updatedAt) - Number(b.updatedAt)) * dir
          if (q.sortField === 'createdAt') return (Number(a.createdAt) - Number(b.createdAt)) * dir
          return String(a.title).localeCompare(String(b.title)) * dir
        })
        return {
          total: filtered.length,
          rows: filtered.slice(q.offset, q.offset + q.limit),
        }
      },
      get: async (id) => pagesRows.find((r) => r.id === id) ?? null,
    }

    // A small secondary collection WITHOUT listPage to verify hybrid Top-K merge in /data
    const notesRows: DbRecord[] = [
      { id: 'n-1', title: 'Note High', createdAt: 9999, updatedAt: 9999 },
      { id: 'n-2', title: 'Note Low', createdAt: 1, updatedAt: 1 },
    ]
    for (const r of notesRows) {
      await store.attachAsAsync(ws.id, '/notes', String(r.id), alice.id, { accessMode: 'members', memberDefaultRole: 'editor' })
    }
    const notesSpec: CollectionSpec = {
      id: 'notes',
      path: '/notes',
      label: '笔记',
      schema: {
        labelField: 'title',
        fields: {
          title: { type: 'string', label: '标题' },
          createdAt: { type: 'number', label: '创建时间' },
          updatedAt: { type: 'number', label: '更新时间' },
        },
      },
      list: async () => [...notesRows],
      get: async (id) => notesRows.find((r) => r.id === id) ?? null,
    }

    ctx.database.register(pagesSpec)
    ctx.database.register(notesSpec)

    type ListResult = { kind: 'collection'; total: number; items: DbRecord[] }
    const asAlice = (fn: () => Promise<unknown>) =>
      runWithAccount(alice.id, () => runWithRequestWorkspace(ws.id, fn)) as Promise<ListResult>

    // 1. $scope: personal / workspace / shared all take listPage SQL pushdown (0 full scans!)
    const personal = await asAlice(() =>
      ctx.database.list('/pages', { $scope: 'personal' }, { limit: 10, offset: 5, sortField: 'updatedAt', sortDir: 'desc' }),
    )
    assert.equal(personal.kind, 'collection')
    assert.equal(personal.total, 40)
    assert.equal(personal.items.length, 10)
    assert.equal(personal.items[0]?.id, 'p-034')

    const workspace = await asAlice(() =>
      ctx.database.list('/pages', { $scope: 'workspace' }, { limit: 10, offset: 0, sortField: 'updatedAt', sortDir: 'desc' }),
    )
    assert.equal(workspace.kind, 'collection')
    assert.equal(workspace.total, 50)
    assert.equal(workspace.items[0]?.id, 'p-089')

    const shared = await asAlice(() =>
      ctx.database.list('/pages', { $scope: 'shared' }, { limit: 10, offset: 0, sortField: 'updatedAt', sortDir: 'desc' }),
    )
    assert.equal(shared.kind, 'collection')
    assert.equal(shared.total, 30)
    assert.equal(shared.items[0]?.id, 'p-119')

    assert.equal(fullListCalls, 0, '$scope queries on /pages must never fall back to full spec.list()')

    // 2. /data multi-source Top-K pushdown merges /pages (pushed Top-K) + /notes (small non-pushed) accurately
    // Use timestamps newer than built-in seeded views/tags so Note High & Doc 089 rank at the very top
    const topBase = Date.now() + 10_000_000
    notesRows[0]!.updatedAt = topBase + 5000
    for (let i = 0; i < pagesRows.length; i += 1) {
      pagesRows[i]!.updatedAt = topBase + i * 10
    }
    listPageCalls.length = 0
    const overview = await asAlice(() =>
      ctx.database.list('/data', { $scope: 'workspace' }, { limit: 5, offset: 0, sortField: 'updatedAt', sortDir: 'desc' }),
    )
    assert.equal(overview.kind, 'collection')
    assert.ok(overview.total >= 52, `expected at least 52 workspace records, got ${overview.total}`)
    assert.equal(overview.items.length, 5)
    // Top row is Note High (topBase + 5000), followed by p-089..p-086
    assert.equal(overview.items[0]?.title, 'Note High')
    assert.equal(overview.items[1]?.title, 'Doc 089')
    assert.equal(fullListCalls, 0, '/data overview must push down /pages via listPage instead of full spec.list()')
    assert.equal(listPageCalls.length, 1)
    assert.equal(listPageCalls[0]?.limit, 5)
    assert.equal(listPageCalls[0]?.offset, 0)

    // 3. /data filtered to single table /pages pushes exact { limit, offset } directly to SQLite
    listPageCalls.length = 0
    const singleTable = await asAlice(() =>
      ctx.database.list(
        '/data',
        { tablePath: '/pages', $scope: 'workspace' },
        { limit: 5, offset: 10, sortField: 'updatedAt', sortDir: 'desc' },
      ),
    )
    assert.equal(singleTable.kind, 'collection')
    assert.equal(singleTable.total, 50)
    assert.equal(singleTable.items.length, 5)
    assert.equal(singleTable.items[0]?.title, 'Doc 079')
    assert.equal(fullListCalls, 0)
    assert.equal(listPageCalls[0]?.limit, 5)
    assert.equal(listPageCalls[0]?.offset, 10)

    // 3b. /data with $excludeTables skips excluded sources while preserving SQL pushdown
    listPageCalls.length = 0
    const withoutNotes = await asAlice(() =>
      ctx.database.list(
        '/data',
        { $excludeTables: ['/notes'], $scope: 'workspace' },
        { limit: 5, offset: 0, sortField: 'updatedAt', sortDir: 'desc' },
      ),
    )
    assert.equal(withoutNotes.kind, 'collection')
    assert.equal(withoutNotes.items.length, 5)
    assert.equal(withoutNotes.items[0]?.title, 'Doc 089')
    assert.equal(
      withoutNotes.items.some((item) => item.tablePath === '/notes'),
      false,
    )
    assert.equal(fullListCalls, 0, '$excludeTables must preserve SQL pushdown')

    // 4. Verify exact total parity against non-pushdown reference path (sortField: 'shareScope' forces pre-decorate)
    const refOverview = await asAlice(() =>
      ctx.database.list('/data', { $scope: 'workspace' }, { limit: 5, offset: 0, sortField: 'shareScope', sortDir: 'asc' }),
    )
    assert.equal(overview.total, refOverview.total)
    assert.ok(fullListCalls >= 1, 'reference path should exercise full spec.list()')
  } finally {
    closeAllSharedBiuConnections()
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    rmSync(dir, { recursive: true, force: true })
  }
})
