// @vitest-environment node
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, test } from 'vitest'
import { Context, Service } from 'cordis'
import * as http from '@biu/host-http'
import * as tools from '@biu/host-tools'
import * as account from '@biu/host-account'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import * as database from './index.ts'
import type { DatabaseService } from './index.ts'
import { TagStore } from './tags-store.ts'

const dirs: string[] = []

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

/**
 * Wraps an in-memory SqliteAsyncDriver and exposes `dialect: 'postgres'` so that
 * `AccountService` injects the real `createPostgresSyncGuardDb()` (which throws
 * `PG_SYNC_DISABLED_ERROR` on any sync `db.prepare()` / `db.exec()`), while
 * allowing async `SqlDriverPort` queries to execute deterministically in-process.
 */
function createPgGuardTestDrivers(backingPath: string): {
  accountPgDriver: SqlDriverPort
  fsAsyncDriver: SqlDriverPort
  close: () => void
} {
  // Seed full workspace/control-plane tables in the backing SQLite file (simulating PG_SCHEMA_DDL + PG_CORE_TABLES_DDL)
  const seedTags = new TagStore().open(backingPath)
  seedTags.close()
  const backingDb = openAndMigrateBiu(backingPath, { foreignKeys: false })
  backingDb.exec(`
    CREATE TABLE IF NOT EXISTS workspace_permission_policies (
      workspace_id TEXT PRIMARY KEY,
      policy_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      via TEXT NOT NULL DEFAULT 'user',
      category TEXT NOT NULL,
      action TEXT NOT NULL,
      collection TEXT NOT NULL DEFAULT '',
      record_id TEXT NOT NULL DEFAULT '',
      record_title TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT '',
      count INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
  const sqliteDriver = new SqliteAsyncDriver({ db: backingDb, path: backingPath, ownsDb: false })

  const toSqliteSql = (sql: string) => sql.replace(/\$\d+/g, '?')

  const wrapPg = (inner: SqlDriverPort): SqlDriverPort => ({
    dialect: 'postgres',
    driver: 'pg',
    isDistributed: true,
    query: (sql, params) => inner.query(toSqliteSql(sql), params),
    queryOne: (sql, params) => inner.queryOne(toSqliteSql(sql), params),
    execute: (sql, params) => inner.execute(toSqliteSql(sql), params),
    execRaw: async (sql: string) => {
      try {
        backingDb.exec(sql)
      } catch {
        /* ignore PG-specific ALTER TABLE IF NOT EXISTS DDL on SQLite backing DB */
      }
    },
    transaction: (fn) =>
      inner.transaction((tx) =>
        fn({
          dialect: 'postgres',
          query: (sql, params) => tx.query(toSqliteSql(sql), params),
          queryOne: (sql, params) => tx.queryOne(toSqliteSql(sql), params),
          execute: (sql, params) => tx.execute(toSqliteSql(sql), params),
          execRaw: async (sql: string) => {
            try {
              backingDb.exec(sql)
            } catch {
              /* ignore PG-specific DDL */
            }
          },
        }),
      ),
    forWorkspace: () => wrapPg(sqliteDriver),
    forEvents: () => wrapPg(sqliteDriver),
    hasWorkspace: async () => true,
    dropWorkspace: async () => {},
    healthCheck: async () => ({ ok: true, dialect: 'postgres', latencyMs: 0 }),
    close: async () => {},
  })

  const wrapFs = (inner: SqlDriverPort): SqlDriverPort => ({
    dialect: 'sqlite',
    driver: 'sqlite',
    isDistributed: false,
    query: (sql, params) => inner.query(sql, params),
    queryOne: (sql, params) => inner.queryOne(sql, params),
    execute: (sql, params) => inner.execute(sql, params),
    execRaw: (sql) => inner.execRaw!(sql),
    transaction: (fn) => inner.transaction(fn),
    forWorkspace: () => wrapFs(sqliteDriver),
    forEvents: () => wrapFs(sqliteDriver),
    hasWorkspace: async () => true,
    dropWorkspace: async () => {},
    healthCheck: async () => ({ ok: true, dialect: 'sqlite', latencyMs: 0 }),
    close: async () => {},
  })

  return {
    accountPgDriver: wrapPg(sqliteDriver),
    fsAsyncDriver: wrapFs(sqliteDriver),
    close: () => {
      try {
        backingDb.close()
      } catch {
        /* ignore */
      }
    },
  }
}

function makeInMemoryPagesSpec(): CollectionSpec {
  const rows = new Map<string, DbRecord>()
  return {
    id: 'pages',
    path: '/pages',
    label: '页面',
    records: { create: true, update: true, delete: true, allocateId: true },
    schema: {
      builtins: ['appearance', 'tag', 'order', 'audit', 'recordViews'],
      contentField: 'content',
      contentBackend: 'editorContent',
      labelField: 'title',
      parentField: 'parentId',
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        content: { type: 'file', label: '正文', writable: true },
        parentId: { type: 'string', label: '父级', writable: true },
      },
    },
    list: async (q) => {
      const all = [...rows.values()]
      if (q?.ids?.length) {
        const set = new Set(q.ids)
        return all.filter((r) => set.has(r.id))
      }
      return all
    },
    get: async (id) => rows.get(id) ?? null,
    create: async (items) => {
      const now = Date.now()
      return items.map((item) => {
        const id = String(item.id || `p-${rows.size + 1}`)
        const rec: DbRecord = {
          id,
          title: String(item.title ?? 'Untitled'),
          parentId: String(item.parentId ?? ''),
          createdAt: now,
          updatedAt: now,
        }
        rows.set(id, rec)
        return rec
      })
    },
    update: async (id, patch) => {
      const cur = rows.get(id)
      if (!cur) throw new Error(`unknown record: /pages/${id}`)
      const next = { ...cur, ...patch, updatedAt: Date.now() }
      rows.set(id, next)
      return next
    },
    remove: async (q) => {
      const ids = q?.ids ?? []
      for (const id of ids) rows.delete(id)
      return ids
    },
  }
}

function makeInMemoryPluginsSpec(): CollectionSpec {
  const rows = new Map<string, DbRecord>([
    ['custom-plug', { id: 'custom-plug', title: 'Custom Plugin', createdAt: 1, updatedAt: 1 }],
  ])
  return {
    id: 'plugins',
    path: '/plugins',
    label: '插件',
    records: { create: false, update: false, delete: true, allocateId: false },
    schema: {
      labelField: 'title',
      fields: {
        title: { type: 'string', label: '名称', writable: true },
      },
    },
    list: async () => [...rows.values()],
    get: async (id) => rows.get(id) ?? null,
    remove: async (q) => {
      const ids = q?.ids ?? []
      for (const id of ids) rows.delete(id)
      return ids
    },
  }
}

test('Cloud PG sync-guard: zero sync authorize() or SQLite handle calls across CRUD, SavedViews, member-views, batch permissions, shares, plugins, and assets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biu-pg-sync-guard-authz-'))
  dirs.push(dir)
  const publicDir = join(dir, 'public')
  mkdirSync(publicDir, { recursive: true })
  writeFileSync(join(publicDir, 'index.html'), '<html></html>')

  const prevOnline = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'

  const { accountPgDriver, fsAsyncDriver, close: closeBacking } = createPgGuardTestDrivers(join(dir, 'pg-backing.sqlite'))
  class AsyncDriverBridge extends Service {
    constructor(c: Context) {
      super(c, 'sqlDriver' as never)
      return Object.assign(this, fsAsyncDriver)
    }
  }
  const ctx = new Context()
  const ready = new Promise<number>((resolve) => ctx.on('http/ready', ({ port }) => resolve(port)))
  await ctx.plugin(AsyncDriverBridge)
  await ctx.plugin(tools)
  await ctx.plugin(http, { port: 0, host: '127.0.0.1', publicDir, sharePort: 0 })
  await ctx.plugin(account, { sqlDriver: accountPgDriver })
  await ctx.plugin(database)
  const port = await ready
  const origin = `http://127.0.0.1:${port}`

  const accountSvc = ctx.get('account') as account.AccountService
  const db = ctx.get('database') as DatabaseService
  db.register(makeInMemoryPagesSpec())
  db.register(makeInMemoryPluginsSpec())

  // Trap sync authorization.authorize(...) so ANY accidental cloud-reachable sync call fails loudly!
  accountSvc.authorization.authorize = (() => {
    throw new Error('SYNC_AUTHORIZE_CALLED_IN_PG_MODE')
  }) as typeof accountSvc.authorization.authorize

  try {
    await accountSvc.store.ensureReadyAsync()

    // Setup accounts & workspace asynchronously (AccountService holds real createPostgresSyncGuardDb!)
    const alice = await accountSvc.store.registerAsync('Alice', Date.now(), 'alicePass123', 'pg-alice@example.com')
    const bob = await accountSvc.store.registerAsync('Bob', Date.now(), 'bobPass123', 'pg-bob@example.com')
    const ws = await accountSvc.store.createWorkspaceAsync(alice.id, 'PG Guard Team')
    await accountSvc.store.addMemberByEmailAsync(alice.id, ws.id, 'pg-bob@example.com')
    const aliceLogin = await accountSvc.store.loginAsync('pg-alice@example.com', 'alicePass123', 'browser')
    const bobLogin = await accountSvc.store.loginAsync('pg-bob@example.com', 'bobPass123', 'browser')

    const aliceHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${aliceLogin.token}`,
      'x-biu-workspace-id': ws.id,
    }
    const bobHeaders = {
      'content-type': 'application/json',
      authorization: `Bearer ${bobLogin.token}`,
      'x-biu-workspace-id': ws.id,
    }

    const asAlice = <T>(fn: () => Promise<T>): Promise<T> =>
      runWithAccount(alice.id, () => runWithRequestWorkspace(ws.id, fn))
    const asBob = <T>(fn: () => Promise<T>): Promise<T> =>
      runWithAccount(bob.id, () => runWithRequestWorkspace(ws.id, fn))

    // 1. Collection CRUD, parent/child inheritance, content + block mutation (mutateContentBlock), trash/restore
    const createdParent = await asAlice(() =>
      db.create('/pages', [{ id: 'pg-root', title: 'Root Doc' }], { scope: 'personal' }),
    )
    assert.equal(createdParent.items.length, 1)

    await asAlice(() =>
      db.create('/pages', [{ id: 'pg-child', title: 'Child Doc', parentId: 'pg-root' }], { scope: 'personal' }),
    )

    await asAlice(() => db.writeContent('/pages/pg-root', '# Hello PG\n\nParagraph one'))
    const blocks = await asAlice(() => db.listContentBlocks('/pages/pg-root'))
    assert.ok(blocks.length >= 1)
    // mutateContentBlock previously called sync host.assertLiveRecord!
    await asAlice(() =>
      db.mutateContentBlock('/pages/pg-root', {
        op: 'insert_block',
        markdown: 'Appended block',
      }),
    )

    const listedAlice = await asAlice(() => db.list('/pages', { $scope: 'personal' }))
    assert.equal(listedAlice.kind, 'collection')
    assert.equal(listedAlice.items.length, 2)

    const statCol = await asAlice(() => db.stat('/pages'))
    assert.equal(statCol.kind, 'collection')
    const statRec = await asAlice(() => db.stat('/pages/pg-root'))
    assert.equal(statRec.kind, 'record')

    // 2. SavedViews seeding, creation, and view_id filter resolution (HTTP + batchUpdate)
    const getViewsRes = await fetch(`${origin}/api/db/saved-views?path=/pages`, { headers: aliceHeaders })
    assert.equal(getViewsRes.status, 200, await getViewsRes.clone().text())
    const getViewsJson = (await getViewsRes.json()) as { views: Array<{ id: string }> }
    assert.ok(getViewsJson.views.length >= 1)

    const createViewRes = await fetch(`${origin}/api/db/saved-views`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        path: '/pages',
        upsert: [{ id: 'v_custom', name: 'Custom PG View', mode: 'table', filters: {} }],
      }),
    })
    assert.equal(createViewRes.status, 200, await createViewRes.clone().text())

    // GET /api/db/list?view_id=... exercises resolveViewFilterAsync
    const listByViewRes = await fetch(`${origin}/api/db/list?path=/pages&view_id=v_custom`, { headers: aliceHeaders })
    assert.equal(listByViewRes.status, 200, await listByViewRes.clone().text())

    // batchUpdate with viewId also exercises resolveViewFilterAsync
    const batchUpd = await asAlice(() =>
      db.batchUpdate('/pages', { viewId: 'v_custom', fields: { title: 'Updated Root' }, dryRun: true }),
    )
    assert.equal(batchUpd.ok, true)

    // 3. Locked /workspace-members view + dynamic member_view grant + async matcher + member-views HTTP routes
    const createMemberViewRes = await fetch(`${origin}/api/db/saved-views`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        path: '/workspace-members',
        upsert: [{ id: 'mv_team', name: 'All Members', mode: 'table', locked: true, filters: {} }],
      }),
    })
    assert.equal(createMemberViewRes.status, 200, await createMemberViewRes.clone().text())

    // Grant pg-root to the locked member_view via async API (exercises isLockedMemberViewAsync)
    await asAlice(() => accountSvc.store.grantMemberViewAsync(alice.id, '/pages', 'pg-root', 'mv_team', 'editor'))

    // Bob reading /pages/pg-root via member_view grant exercises setMemberViewMatcherAsync (NO sync memberById/tags.list!)
    const bobRead = await asBob(() => db.read('/pages/pg-root'))
    assert.equal(bobRead.kind, 'record')
    const bobList = await asBob(() => db.list('/pages'))
    assert.equal(bobList.kind, 'collection')
    assert.ok(bobList.items.some((item) => item.id === 'pg-root'))

    // GET /api/db/member-views & /resolve
    const mvListRes = await fetch(`${origin}/api/db/member-views`, { headers: aliceHeaders })
    assert.equal(mvListRes.status, 200, await mvListRes.clone().text())
    const mvListJson = (await mvListRes.json()) as { views: Array<{ id: string; grantCount: number }> }
    const mvEntry = mvListJson.views.find((v) => v.id === 'mv_team')
    assert.ok(mvEntry)
    assert.equal(mvEntry.grantCount, 1)

    const mvResolveRes = await fetch(`${origin}/api/db/member-views/mv_team/resolve`, { headers: aliceHeaders })
    assert.equal(mvResolveRes.status, 200, await mvResolveRes.clone().text())
    const mvResolveJson = (await mvResolveRes.json()) as { members: Array<{ id: string }> }
    assert.ok(mvResolveJson.members.some((m) => m.id === bob.id))

    // POST /api/db/member-views/:viewId/release (freeze & unlock)
    const mvReleaseRes = await fetch(`${origin}/api/db/member-views/mv_team/release`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ action: 'unlock', mode: 'freeze' }),
    })
    assert.equal(mvReleaseRes.status, 200, await mvReleaseRes.clone().text())
    const mvReleaseJson = (await mvReleaseRes.json()) as { ok: boolean; frozenRecords: number }
    assert.equal(mvReleaseJson.ok, true)
    assert.equal(mvReleaseJson.frozenRecords, 1)

    // 4. Batch permissions HTTP routes (preview + apply)
    const batchPreviewRes = await fetch(`${origin}/api/db/batch-permissions/preview`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ collection: '/pages', recordIds: ['pg-root', 'pg-child'] }),
    })
    assert.equal(batchPreviewRes.status, 200, await batchPreviewRes.clone().text())
    const batchPreview = (await batchPreviewRes.json()) as { manageableCount: number }
    assert.equal(batchPreview.manageableCount, 2)

    const batchApplyRes = await fetch(`${origin}/api/db/batch-permissions/apply`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({
        collection: '/pages',
        recordIds: ['pg-root'],
        mode: 'grant',
        subjects: [{ subjectType: 'account', subjectId: bob.id }],
        role: 'viewer',
      }),
    })
    assert.equal(batchApplyRes.status, 200, await batchApplyRes.clone().text())
    const batchApply = (await batchApplyRes.json()) as { updatedCount: number }
    assert.equal(batchApply.updatedCount, 1)

    // 5. Public shares + inheritance + descendants + view share snapshot
    const createShareRes = await fetch(`${origin}/api/db/shares`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ kind: 'record', collection: '/pages', recordId: 'pg-root', enabled: true }),
    })
    assert.equal(createShareRes.status, 200, await createShareRes.clone().text())
    const createShareJson = (await createShareRes.json()) as { share: { token: string } }
    assert.ok(createShareJson.share.token)

    // GET /api/db/shares for child record exercises recordInheritanceAsync & isExternalShareAllowedAsync
    const childShareInfoRes = await fetch(
      `${origin}/api/db/shares?kind=record&collection=/pages&recordId=pg-child`,
      { headers: aliceHeaders },
    )
    assert.equal(childShareInfoRes.status, 200, await childShareInfoRes.clone().text())
    const childShareInfo = (await childShareInfoRes.json()) as { inheritedShare: { token: string } | null }
    assert.equal(childShareInfo.inheritedShare?.token, createShareJson.share.token)

    // GET /api/share/:token exercises collectInheritingDescendantsAsync
    const shareSnapRes = await fetch(`${origin}/api/share/${encodeURIComponent(createShareJson.share.token)}`)
    assert.equal(shareSnapRes.status, 200, await shareSnapRes.clone().text())
    const shareSnap = (await shareSnapRes.json()) as { records: Array<{ id: string }> }
    assert.ok(shareSnap.records.some((r) => r.id === 'pg-root'))
    assert.ok(shareSnap.records.some((r) => r.id === 'pg-child'))

    // 5b. Public view share + snapshot (exercises savedViews.runWithWarmedPolicyAsync in share-payload.ts)
    const createViewShareRes = await fetch(`${origin}/api/db/shares`, {
      method: 'POST',
      headers: aliceHeaders,
      body: JSON.stringify({ kind: 'record', collection: '/views', recordId: 'pages::v_custom', enabled: true }),
    })
    assert.equal(createViewShareRes.status, 200, await createViewShareRes.clone().text())
    const createViewShareJson = (await createViewShareRes.json()) as { share: { token: string } }
    const viewSnapRes = await fetch(`${origin}/api/share/${encodeURIComponent(createViewShareJson.share.token)}`)
    assert.equal(viewSnapRes.status, 200, await viewSnapRes.clone().text())

    // 5c. Access explanation HTTP route
    const explainRes = await fetch(
      `${origin}/api/db/access-explain?collection=/pages&recordId=pg-child`,
      { headers: aliceHeaders },
    )
    assert.equal(explainRes.status, 200, await explainRes.clone().text())

    // 6. Asset authz via db.requireAsset (called with `await` by host-http presigned download route)
    await asAlice(() => db.tags.replaceAssetRefsAsync('/pages', 'pg-root', ['diagram.png']))
    await asAlice(() => Promise.resolve(db.requireAsset('diagram.png', 'resource:read')))
    await asBob(() => Promise.resolve(db.requireAsset('diagram.png', 'resource:read')))

    // 7. Plugins listing, read, and soft-delete (isPluginTakenDownAsync / hasUserPluginInstallAsync / isPublicPluginAsync)
    await asAlice(() => accountSvc.store.attachAsync(ws.id, '/plugins', 'custom-plug'))
    const plugList = await asAlice(() => db.list('/plugins'))
    assert.equal(plugList.kind, 'collection')
    const plugDel = await asAlice(() => db.remove('/plugins', { ids: ['custom-plug'] }))
    assert.deepEqual(plugDel.ids, ['custom-plug'])

    // 8. Soft-delete, listTrash, restore, and hard-delete a /views record
    await asAlice(() => db.create('/pages', [{ id: 'pg-secret', title: 'Secret' }], { scope: 'personal' }))
    await assert.rejects(() => asBob(() => db.read('/pages/pg-secret')), /unknown record/)
    const bobListRes = await fetch(`${origin}/api/db/list?path=/pages`, { headers: bobHeaders })
    assert.equal(bobListRes.status, 200)
    const bobListJson = (await bobListRes.json()) as { items: Array<{ id: string }> }
    assert.equal(bobListJson.items.some((r) => r.id === 'pg-secret'), false)

    await asAlice(() => db.remove('/pages', { ids: ['pg-secret'] }))
    const trash = await asAlice(() => db.listTrash())
    assert.ok(trash.items.some((i) => i.id === 'pg-secret'))
    await asAlice(() => db.restore('/pages', { ids: ['pg-secret'] }))
    const restored = await asAlice(() => db.read('/pages/pg-secret'))
    assert.equal(restored.kind, 'record')

    // Hard-delete custom view via /views collection (exercises runWithWarmedPolicyAsync around viewCatalog.remove)
    const removedView = await asAlice(() => db.remove('/views', { ids: ['pages::v_custom'] }))
    assert.deepEqual(removedView.ids, ['pages::v_custom'])
  } finally {
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    await ctx.fiber.dispose()
    closeBacking()
  }
})
