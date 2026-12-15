/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import type { RouteContext, RouteHandler } from '@biu/types/http'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { registerDatabaseHttpRoutes } from './http-routes.ts'
import { DatabaseService } from './index.ts'
import { SavedViewsStore } from './saved-views.ts'
import { FileSystemAssets } from './assets-store.ts'

test('legacy and current attachment routes share authorization, references and ETag conflicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'http-assets-'))
  const ctx = new Context()
  const handlers = new Map<string, RouteHandler>()
  const broadcasts: unknown[][] = []
  class Http extends Service {
    constructor() { super(ctx, 'http') }
    route(method: string, path: string, handler: RouteHandler) { handlers.set(`${method} ${path}`, handler) }
    broadcast(...args: unknown[]) { broadcasts.push(args) }
  }
  new Http()
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  db.register({
    id: 'pages', path: '/pages', schema: { fields: {} },
    list: () => [{ id: 'p1', title: 'Page' }],
    get: (id) => id === 'p1' ? { id, title: 'Page' } : null,
  })
  registerDatabaseHttpRoutes(ctx, db, {
    savedViews: new SavedViewsStore().setSqlDriver(driver), shares: db.shares, tags: db.tags,
    assets: new FileSystemAssets(root), activeDataLocation: () => 'device',
  })
  const request = async (method: string, prefix: string, body = '', etag = '', resource = '/pages/p1') => {
    const result = { status: 0, headers: {} as Record<string, string>, body: undefined as unknown }
    const route = {
      params: { name: 'drawing.json' }, query: new URLSearchParams(resource ? { path: resource } : {}),
      req: { headers: etag ? { 'if-match': `"${etag}"` } : {} },
      res: {
        writeHead(status: number, headers: Record<string, string>) { result.status = status; result.headers = headers },
        end(value: unknown) { result.body = value },
      },
      bytes: async () => Buffer.from(body),
      send(status: number, value: unknown) { result.status = status; result.body = value },
    } as unknown as RouteContext
    const handler = handlers.get(`${method} ${prefix}/:name`)
    assert.ok(handler)
    await handler(route)
    return result
  }
  try {
    assert.equal(handlers.get('GET /api/page/file/:name'), handlers.get('GET /api/db/file/:name'))
    assert.equal(handlers.has('PUT /api/page/file/:name'), false)
    assert.equal(handlers.has('PUT /api/doc/file/:name'), false)
    const created = await request('PUT', '/api/db/file', '{"a":1}')
    assert.equal(created.status, 200)
    const first = created.body as { etag: string }
    const current = await request('GET', '/api/db/file')
    assert.equal(current.status, 200)
    assert.equal(String(current.body), '{"a":1}')
    assert.equal(current.headers.etag, `"${first.etag}"`)
    assert.equal((await request('PUT', '/api/db/file', '{"a":2}')).status, 409)
    assert.equal((await request('PUT', '/api/db/file', '{"a":2}', 'stale')).status, 409)
    assert.equal((await request('PUT', '/api/db/file', '{"a":2}', first.etag)).status, 200)
    assert.equal(String((await request('GET', '/api/page/file')).body), '{"a":2}')
    assert.equal((await request('GET', '/api/page/file', '', '', '/pages/missing')).status, 404)
    assert.equal((await request('PUT', '/api/db/file', '{}', '', '')).status, 400)
    assert.equal(broadcasts.filter((args) => (args[1] as { scope?: string })?.scope === 'asset').length, 2)
    const attachment = await driver.queryOne<{ storage: string }>('SELECT storage FROM attachments WHERE name = ?', ['drawing.json'])
    assert.equal(attachment?.storage, 'name')
    const ref = await driver.queryOne('SELECT * FROM content_refs WHERE collection = ? AND record_id = ? AND name = ?', ['/pages', 'p1', 'drawing.json'])
    assert.ok(ref)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('private notifyContent and private asset uploads broadcast private:true with owner accountId; unreferenced asset reads are blocked for non-uploaders', async () => {
  const root = await mkdtemp(join(tmpdir(), 'http-assets-acl-'))
  const sqlite = openAndMigrateBiu(':memory:')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: sqlite, path: ':memory:', ownsDb: false, migrate: false }))
  const ada = await collab.registerAsync('Ada', Date.now(), 'secret1', 'ada-assets@example.com')
  const bob = await collab.registerAsync('Bob', Date.now(), 'secret1', 'bob-assets@example.com')
  const ws = await collab.createWorkspaceAsync(ada.id, 'Cloud WS')
  await collab.addMemberByEmailAsync(ada.id, ws.id, bob.email)

  const ctx = new Context()
  const handlers = new Map<string, RouteHandler>()
  const broadcasts: Array<{ type: string; payload: Record<string, unknown>; workspaceId?: string; accountId?: string }> = []
  class Http extends Service {
    constructor() {
      super(ctx, 'http')
    }
    route(method: string, path: string, handler: RouteHandler) {
      handlers.set(`${method} ${path}`, handler)
    }
    broadcast(type: string, payload: Record<string, unknown>, workspaceId?: string, accountId?: string) {
      broadcasts.push({ type, payload, workspaceId, accountId })
    }
  }
  new Http()
  ctx.provide('account')
  ctx.set('account', {
    store: collab,
    authorization: collab.authorization,
    workspaceLocation: () => 'cloud',
  } as never)

  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const pages = [
    { id: 'priv-ada', title: 'Ada Secret' },
    { id: 'ws-shared', title: 'Team Doc' },
    { id: 'priv-bob', title: 'Bob Own Page' },
  ]
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { fields: { id: { type: 'string' }, title: { type: 'string', writable: true } } },
    list: () => pages,
    get: (id) => pages.find((p) => p.id === id) ?? null,
  })

  await runWithAccount(ada.id, () =>
    runWithRequestWorkspace(ws.id, async () => {
      await collab.attachAsync(ws.id, '/pages', 'priv-ada', 1, { accessMode: 'private' })
      await collab.attachAsync(ws.id, '/pages', 'ws-shared', 2, { accessMode: 'members', memberDefaultRole: 'editor' })
    }),
  )
  await runWithAccount(bob.id, () =>
    runWithRequestWorkspace(ws.id, async () => {
      await collab.attachAsync(ws.id, '/pages', 'priv-bob', 3, { accessMode: 'private' })
    }),
  )

  const assets = new FileSystemAssets(root)
  registerDatabaseHttpRoutes(ctx, db, {
    savedViews: new SavedViewsStore().setSqlDriver(driver),
    shares: db.shares,
    tags: db.tags,
    assets,
    activeDataLocation: () => 'cloud',
  })

  const callAsset = async (
    accountId: string,
    method: string,
    routeKey: string,
    name: string,
    body = '',
    resource = '',
  ) => {
    const result = { status: 0, headers: {} as Record<string, string>, body: undefined as unknown }
    const route = {
      params: { name },
      query: new URLSearchParams(resource ? { path: resource } : {}),
      req: { headers: {} },
      res: {
        writeHead(status: number, headers: Record<string, string>) {
          result.status = status
          result.headers = headers
        },
        end(value: unknown) {
          result.body = value
        },
      },
      bytes: async () => Buffer.from(body),
      send(status: number, value: unknown) {
        result.status = status
        result.body = value
      },
    } as unknown as RouteContext
    const handler = handlers.get(`${method} ${routeKey}`)
    assert.ok(handler, `missing route ${method} ${routeKey}`)
    await runWithAccount(accountId, () => runWithRequestWorkspace(ws.id, () => handler(route)))
    return result
  }

  try {
    // 1. notifyContent on private page MUST carry private:true and Ada's accountId
    await runWithAccount(ada.id, () =>
      runWithRequestWorkspace(ws.id, async () => {
        await db.notifyContentAsync('/pages/priv-ada', 5)
        await db.notifyContentAsync('/pages/ws-shared', 2)
      }),
    )
    const contentEvents = broadcasts.filter((b) => b.payload.scope === 'content')
    assert.equal(contentEvents.length, 2)
    assert.equal(contentEvents[0]!.payload.path, '/pages/priv-ada')
    assert.equal(contentEvents[0]!.payload.private, true)
    assert.equal(contentEvents[0]!.accountId, ada.id)
    assert.equal(contentEvents[0]!.workspaceId, ws.id)
    assert.equal(contentEvents[1]!.payload.path, '/pages/ws-shared')
    assert.equal(contentEvents[1]!.payload.private, undefined)

    // 2. Asset uploads onto private page MUST broadcast private:true + Ada's accountId (both /file/:name and /file/hash/:name)
    const hashName = `${'ab'.repeat(32)}.png`
    const putPrivDoc = await callAsset(ada.id, 'PUT', '/api/db/file/:name', 'secret-doc.json', '{"secret":1}', '/pages/priv-ada')
    assert.equal(putPrivDoc.status, 200)
    const putPrivHash = await callAsset(ada.id, 'PUT', '/api/db/file/hash/:name', hashName, 'png-bytes', '/pages/priv-ada')
    assert.equal(putPrivHash.status, 200)
    const putWsDoc = await callAsset(ada.id, 'PUT', '/api/db/file/:name', 'team-doc.json', '{"team":1}', '/pages/ws-shared')
    assert.equal(putWsDoc.status, 200)

    const assetEvents = broadcasts.filter((b) => b.payload.scope === 'asset')
    assert.equal(assetEvents.length, 3)
    assert.equal(assetEvents[0]!.payload.private, true)
    assert.equal(assetEvents[0]!.accountId, ada.id)
    assert.equal(assetEvents[1]!.payload.private, true)
    assert.equal(assetEvents[1]!.accountId, ada.id)
    assert.equal(assetEvents[2]!.payload.private, undefined)

    // 3. Unreferenced orphan asset on disk CANNOT be read by Bob passing his own page ?path=/pages/priv-bob
    await assets.writeDoc('orphan-secret.json', Buffer.from('{"classified":true}'))
    const bobOrphanRead = await callAsset(bob.id, 'GET', '/api/db/file/:name', 'orphan-secret.json', '', '/pages/priv-bob')
    assert.equal(bobOrphanRead.status, 404, 'Bob must NOT read unreferenced orphan asset using his own page path')
    await assert.rejects(
      () =>
        runWithAccount(bob.id, () =>
          runWithRequestWorkspace(ws.id, () => db.requireAssetForPath('orphan-secret.json', '/pages/priv-bob', 'resource:read')),
        ),
      /permission denied/,
    )

    // 4. Freshly uploaded unreferenced asset by Ada (remembered as uploader) is readable by Ada, NOT by Bob
    await assets.writeDoc('ada-fresh.json', Buffer.from('{"fresh":1}'))
    runWithAccount(ada.id, () => runWithRequestWorkspace(ws.id, () => db.rememberAssetUploader('ada-fresh.json')))
    const adaFreshRead = await callAsset(ada.id, 'GET', '/api/db/file/:name', 'ada-fresh.json', '', '/pages/priv-ada')
    assert.equal(adaFreshRead.status, 200)
    assert.equal(String(adaFreshRead.body), '{"fresh":1}')
    const bobFreshRead = await callAsset(bob.id, 'GET', '/api/db/file/:name', 'ada-fresh.json', '', '/pages/priv-bob')
    assert.equal(bobFreshRead.status, 404, 'Bob must NOT read Ada freshly uploaded unreferenced asset')

    // 5. Workspace-shared linked asset IS readable by Bob via /pages/ws-shared
    const bobTeamRead = await callAsset(bob.id, 'GET', '/api/db/file/:name', 'team-doc.json', '', '/pages/ws-shared')
    assert.equal(bobTeamRead.status, 200)
    assert.equal(String(bobTeamRead.body), '{"team":1}')
  } finally {
    await ctx.fiber.dispose()
    sqlite.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('GET /api/db/shares skips unreadable shares without destructively revoking them from the store', async () => {
  const root = await mkdtemp(join(tmpdir(), 'http-shares-get-'))
  const ctx = new Context()
  const handlers = new Map<string, RouteHandler>()
  class Http extends Service {
    constructor() {
      super(ctx, 'http')
    }
    route(method: string, path: string, handler: RouteHandler) {
      handlers.set(`${method} ${path}`, handler)
    }
    broadcast() {}
  }
  new Http()

  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { fields: { id: { type: 'string' }, title: { type: 'string', writable: true } } },
    list: () => [{ id: 'p1', title: 'Doc 1' }],
    get: (id) => (id === 'p1' ? { id: 'p1', title: 'Doc 1' } : null),
  })
  registerDatabaseHttpRoutes(ctx, db, {
    savedViews: new SavedViewsStore().setSqlDriver(driver),
    shares: db.shares,
    tags: db.tags,
    assets: new FileSystemAssets(root),
    activeDataLocation: () => 'device',
  })

  try {
    const created = await db.shares.upsertAsync({ kind: 'record', collection: '/pages', recordId: 'p1', allowCopy: false })
    assert.ok(await db.shares.getAsync(created.token))

    // Simulate transient db.read failure during GET /api/db/shares
    const origRead = db.read.bind(db)
    db.read = (async () => {
      throw new Error('transient read error')
    }) as typeof db.read

    const sent: { status: number; body: unknown } = { status: 0, body: null }
    const handler = handlers.get('GET /api/db/shares')
    assert.ok(handler)
    await handler({
      params: {},
      query: new URLSearchParams(),
      req: { headers: { host: 'localhost:3000' } },
      res: {},
      send(status: number, body: unknown) {
        sent.status = status
        sent.body = body
      },
    } as unknown as RouteContext)

    assert.equal(sent.status, 200)
    assert.deepEqual(sent.body, { shares: [] })
    assert.ok(
      await db.shares.getAsync(created.token),
      'GET /api/db/shares MUST NOT destructively revoke persisted share tokens when db.read fails',
    )

    // Restore db.read and verify the share is still intact and listed
    db.read = origRead
    await handler({
      params: {},
      query: new URLSearchParams(),
      req: { headers: { host: 'localhost:3000' } },
      res: {},
      send(status: number, body: unknown) {
        sent.status = status
        sent.body = body
      },
    } as unknown as RouteContext)
    assert.equal(sent.status, 200)
    assert.equal((sent.body as { shares: Array<{ token: string }> }).shares.length, 1)
    assert.equal((sent.body as { shares: Array<{ token: string }> }).shares[0]!.token, created.token)
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})
