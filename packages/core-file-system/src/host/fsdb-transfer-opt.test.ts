/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { Context, Service } from 'cordis'
import { DATABASE_CHANNEL, REQUIRED_RECORD_FIELDS, type CollectionSchema, type DbRecord } from '@biu/type-file-system'
import type { EditorDoc } from '@biu/type-file-system/editor-doc'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import type { RouteContext, RouteHandler } from '@biu/types/http'
import { HttpService } from '@biu/host-http'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { DatabaseService } from './index.ts'
import { registerDatabaseHttpRoutes } from './http-routes.ts'
import { SavedViewsStore } from './saved-views.ts'
import { FileSystemAssets } from './assets-store.ts'
import { tagsCollection } from './tags-collection.ts'

async function startHttpDbServer() {
  const root = await mkdtemp(join(tmpdir(), 'fsdb-transfer-opt-'))
  const prevHome = process.env.BIU_HOME
  const prevPluginDir = process.env.BIU_PLUGIN_DIR
  process.env.BIU_HOME = root
  process.env.BIU_PLUGIN_DIR = join(root, 'plugins')

  const ctx = new Context()
  let readyPort = 0
  const ready = new Promise<number>((resolve) => {
    ctx.on('http/ready', ({ port }) => {
      readyPort = port
      resolve(port)
    })
  })
  const http = new HttpService(ctx, {
    port: 0,
    host: '127.0.0.1',
    publicDir: root,
    fallbackPort: true,
    sharePort: 0,
    shareHost: '127.0.0.1',
  })
  const broadcasts: Array<{ type: string; payload: Record<string, unknown> }> = []
  const origBroadcast = http.broadcast.bind(http)
  http.broadcast = ((type: string, payload: unknown, workspaceId?: string, accountId?: string) => {
    broadcasts.push({ type, payload: (payload ?? {}) as Record<string, unknown> })
    return origBroadcast(type, payload, workspaceId, accountId)
  }) as typeof http.broadcast

  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const pages = new Map<string, DbRecord>()

  const pageSchema: CollectionSchema = {
    labelField: 'title',
    contentField: 'notes',
    contentBackend: 'editorContent',
    records: { create: true, update: true, delete: true },
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string', label: '标题', writable: true },
      notes: { type: 'file', label: '正文', writable: true },
      status: { type: 'select', label: '状态', writable: true, enum: ['todo', 'doing', 'done'] },
    },
  }

  db.register({
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: pageSchema,
    records: { create: true, update: true, delete: true },
    list: () => [...pages.values()],
    get: (id) => pages.get(id) ?? null,
    create: (rows) =>
      rows.map((row) => {
        const rec = { ...row, id: String(row.id || `p-${pages.size + 1}`), updatedAt: Date.now() }
        pages.set(rec.id, rec)
        return rec
      }),
    update: (id, patch) => {
      const cur = pages.get(id)
      if (!cur) throw new Error(`unknown record: /pages/${id}`)
      const next = { ...cur, ...patch, updatedAt: Date.now() }
      pages.set(id, next)
      return next
    },
    remove: (query) => {
      const ids = Array.isArray(query.ids) ? query.ids : []
      for (const id of ids) pages.delete(id)
      return ids
    },
  })

  db.register(tagsCollection(db.tags, () => []))
  const assets = new FileSystemAssets(join(root, 'assets'))
  const savedViews = new SavedViewsStore().setSqlDriver(driver)
  registerDatabaseHttpRoutes(ctx, db, {
    savedViews,
    shares: db.shares,
    tags: db.tags,
    assets,
    activeDataLocation: () => 'device',
  })

  const port = readyPort || (await ready)
  const baseUrl = `http://127.0.0.1:${port}`

  return {
    root,
    ctx,
    db,
    pages,
    assets,
    savedViews,
    broadcasts,
    baseUrl,
    async close() {
      await ctx.root.fiber.dispose()
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
      if (prevPluginDir === undefined) delete process.env.BIU_PLUGIN_DIR
      else process.env.BIU_PLUGIN_DIR = prevPluginDir
      await rm(root, { recursive: true, force: true })
    },
  }
}

test('propagates X-Biu-Client-Id (originClientId) and content version into WS database broadcasts', async () => {
  const srv = await startHttpDbServer()
  try {
    srv.pages.set('p1', { id: 'p1', title: 'Initial', notes: '', status: 'todo', updatedAt: Date.now() })
    const doc: EditorDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { blockId: 'b1' }, content: [{ type: 'text', text: 'Hello world' }] }],
    }

    // 1. POST /api/db/content -> content broadcast carries originClientId & version
    const contentRes = await fetch(`${srv.baseUrl}/api/db/content`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Biu-Client-Id': 'tab-alpha' },
      body: JSON.stringify({ path: '/pages/p1', value: 'Hello world', doc, compact: true }),
    })
    assert.equal(contentRes.status, 200)
    const contentBody = (await contentRes.json()) as { version: number }
    const contentEvent = srv.broadcasts.find(
      (b) => b.type === DATABASE_CHANNEL && b.payload.scope === 'content' && b.payload.path === '/pages/p1',
    )
    assert.ok(contentEvent, 'expected content broadcast')
    assert.equal(contentEvent.payload.originClientId, 'tab-alpha')
    assert.equal(contentEvent.payload.version, contentBody.version)

    // 2. POST /api/db/update -> records broadcast carries originClientId
    srv.broadcasts.length = 0
    const updRes = await fetch(`${srv.baseUrl}/api/db/update`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Biu-Client-Id': 'tab-beta' },
      body: JSON.stringify({ path: '/pages/p1', content: { title: 'Renamed' } }),
    })
    assert.equal(updRes.status, 200)
    await new Promise((r) => setTimeout(r, 15))
    const updEvent = srv.broadcasts.find((b) => b.type === DATABASE_CHANNEL && b.payload.scope === 'records')
    assert.ok(updEvent, 'expected records broadcast on update')
    assert.equal(updEvent.payload.originClientId, 'tab-beta')

    // 3. POST /api/db/create & /api/db/delete -> records broadcasts carry originClientId
    srv.broadcasts.length = 0
    const createRes = await fetch(`${srv.baseUrl}/api/db/create`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Biu-Client-Id': 'tab-gamma' },
      body: JSON.stringify({ path: '/pages', records: [{ title: 'Created' }] }),
    })
    assert.equal(createRes.status, 200)
    const createdBody = (await createRes.json()) as { items?: Array<{ value?: { id?: string } }> }
    const createdId = String(createdBody.items?.[0]?.value?.id ?? '')
    assert.ok(createdId)
    await new Promise((r) => setTimeout(r, 15))
    assert.ok(
      srv.broadcasts.some(
        (b) => b.type === DATABASE_CHANNEL && b.payload.scope === 'records' && b.payload.originClientId === 'tab-gamma',
      ),
    )

    srv.broadcasts.length = 0
    const delRes = await fetch(`${srv.baseUrl}/api/db/delete`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Biu-Client-Id': 'tab-delta' },
      body: JSON.stringify({ path: '/pages', ids: [createdId] }),
    })
    assert.equal(delRes.status, 200)
    await new Promise((r) => setTimeout(r, 15))
    assert.ok(
      srv.broadcasts.some(
        (b) => b.type === DATABASE_CHANNEL && b.payload.scope === 'records' && b.payload.originClientId === 'tab-delta',
      ),
    )

    // 4. POST /api/db/saved-views -> views broadcast carries originClientId
    srv.broadcasts.length = 0
    const viewRes = await fetch(`${srv.baseUrl}/api/db/saved-views`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Biu-Client-Id': 'tab-views' },
      body: JSON.stringify({ path: '/pages', upsert: [{ id: 'v1', name: 'My View', columns: ['title'] }] }),
    })
    assert.equal(viewRes.status, 200)
    assert.ok(
      srv.broadcasts.some(
        (b) => b.type === DATABASE_CHANNEL && b.payload.scope === 'views' && b.payload.originClientId === 'tab-views',
      ),
    )

    // 5. POST /api/db/tags -> tags broadcast carries originClientId
    srv.broadcasts.length = 0
    const tagRes = await fetch(`${srv.baseUrl}/api/db/tags`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Biu-Client-Id': 'tab-tags' },
      body: JSON.stringify({ tags: [{ id: 't1', label: 'Tag 1', fields: [] }] }),
    })
    assert.equal(tagRes.status, 200)
    assert.ok(
      srv.broadcasts.some(
        (b) => b.type === DATABASE_CHANNEL && b.payload.scope === 'tags' && b.payload.originClientId === 'tab-tags',
      ),
    )
  } finally {
    await srv.close()
  }
})

test('GET /api/db/content returns CORS-safe 304 and omits value when includeBody=0 with doc', async () => {
  const srv = await startHttpDbServer()
  try {
    srv.pages.set('p1', { id: 'p1', title: 'Doc', notes: '', updatedAt: Date.now() })
    const doc: EditorDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { blockId: 'b1' }, content: [{ type: 'text', text: 'Structured body' }] }],
    }
    const writeRes = await fetch(`${srv.baseUrl}/api/db/content`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/pages/p1', value: 'Structured body', doc }),
    })
    assert.equal(writeRes.status, 200)

    const getRes = await fetch(`${srv.baseUrl}/api/db/content?path=/pages/p1&includeBody=0`, {
      headers: { origin: 'http://localhost:5173' },
    })
    assert.equal(getRes.status, 200)
    const etag = getRes.headers.get('etag')
    assert.ok(etag)
    const json = (await getRes.json()) as { value?: unknown; doc?: EditorDoc; version?: number }
    assert.equal(json.value, undefined)
    assert.ok(json.doc)
    assert.equal(json.version, 1)

    const notModified = await fetch(`${srv.baseUrl}/api/db/content?path=/pages/p1&includeBody=0`, {
      headers: { origin: 'http://localhost:5173', 'if-none-match': etag },
    })
    assert.equal(notModified.status, 304)
    assert.equal(
      notModified.headers.get('access-control-allow-origin'),
      getRes.headers.get('access-control-allow-origin'),
    )
    assert.ok(notModified.headers.get('access-control-allow-origin'))
    assert.equal(notModified.headers.get('etag'), etag)
    assert.equal(notModified.headers.get('cache-control'), 'private, no-cache')
    assert.equal((await notModified.text()).length, 0)
  } finally {
    await srv.close()
  }
})

test('POST /api/db/view-bootstrap omits duplicate schema on nested list and grouped payloads when stat includes schema', async () => {
  const srv = await startHttpDbServer()
  try {
    srv.pages.set('p1', { id: 'p1', title: 'A', status: 'todo', updatedAt: Date.now() })
    srv.pages.set('p2', { id: 'p2', title: 'B', status: 'done', updatedAt: Date.now() })

    const listBootRes = await fetch(`${srv.baseUrl}/api/db/view-bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: '/pages',
        list: { limit: 10, offset: 0, includeSchema: true },
      }),
    })
    assert.equal(listBootRes.status, 200)
    const listBoot = (await listBootRes.json()) as {
      stat?: { schema?: unknown }
      list?: { items: unknown[]; schema?: unknown }
    }
    assert.ok(listBoot.stat?.schema)
    assert.equal(listBoot.list?.schema, undefined)
    assert.equal(listBoot.list?.items.length, 2)

    const groupedBootRes = await fetch(`${srv.baseUrl}/api/db/view-bootstrap`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        path: '/pages',
        grouped: {
          includeSchema: true,
          groups: [
            { key: 'todo', filter: { status: 'todo' }, limit: 10, offset: 0 },
            { key: 'done', filter: { status: 'done' }, limit: 10, offset: 0 },
          ],
        },
      }),
    })
    assert.equal(groupedBootRes.status, 200)
    const groupedBoot = (await groupedBootRes.json()) as {
      stat?: { schema?: unknown }
      grouped?: { schema?: unknown; buckets: Array<{ key: string; total: number }> }
    }
    assert.ok(groupedBoot.stat?.schema)
    assert.equal(groupedBoot.grouped?.schema, undefined)
    assert.equal(groupedBoot.grouped?.buckets.length, 2)
  } finally {
    await srv.close()
  }
})

test('cloud blob driver short-circuits 304 before readAny for content-addressed files and destroys stream on early close', async () => {
  const root = await mkdtemp(join(tmpdir(), 'cloud-blob-304-'))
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
    schema: { fields: {} },
    list: () => [{ id: 'p1', title: 'Page' }],
    get: (id) => (id === 'p1' ? { id, title: 'Page' } : null),
  })

  const hashedName = `${'a'.repeat(64)}.json`
  let getCasCalls = 0
  const cloudBlob: BlobStorePort = {
    driver: 's3',
    async put() {
      return { key: '', size: 0, etag: '' }
    },
    async get() {
      return null
    },
    async head() {
      return null
    },
    async delete() {
      return false
    },
    async list() {
      return []
    },
    async putCas() {
      return { hash: 'a'.repeat(64), name: hashedName, size: 10 }
    },
    async getCas() {
      getCasCalls += 1
      return Buffer.from('{"ok":true}')
    },
    signAssetTicket() {
      return { uid: '', ws: '', exp: 0, sig: '' }
    },
    verifyAssetTicket() {
      return null
    },
    resolveDownloadUrl(name) {
      return `/api/db/file/${name}`
    },
  }
  const assets = new FileSystemAssets(root, cloudBlob)
  await db.tags.linkContentRefAsync('/pages', 'p1', hashedName, 'asset')

  registerDatabaseHttpRoutes(ctx, db, {
    savedViews: new SavedViewsStore().setSqlDriver(driver),
    shares: db.shares,
    tags: db.tags,
    assets,
    activeDataLocation: () => 'cloud',
  })

  try {
    const getHandler = handlers.get('GET /api/db/file/:name')!
    const res304 = { status: 0, headers: {} as Record<string, string>, ended: false }
    await getHandler({
      params: { name: hashedName },
      query: new URLSearchParams({ path: '/pages/p1' }),
      req: { headers: { 'if-none-match': `"${hashedName}"` } },
      res: {
        writeHead(status: number, headers: Record<string, string>) {
          res304.status = status
          res304.headers = headers
        },
        end() {
          res304.ended = true
        },
      },
      send() {},
    } as unknown as RouteContext)
    assert.equal(res304.status, 304)
    assert.equal(res304.headers.etag, `"${hashedName}"`)
    assert.equal(getCasCalls, 0, 'cloud blob getCas must NOT be called when If-None-Match matches hashed filename')

    // Verify stream.destroy() is called when route.res emits early 'close'
    const localAssets = new FileSystemAssets(root)
    const written = await localAssets.writeDoc('abort-test.bin', Buffer.alloc(4096, 0x42))
    let streamDestroyed = false
    const fakeStream = Object.assign(new EventEmitter(), {
      pipe() {
        return fakeRes
      },
      destroy() {
        streamDestroyed = true
      },
    })
    const fakeRes = Object.assign(new EventEmitter(), {
      writableEnded: false,
      writableFinished: false,
      writeHead() {},
      write() {
        return true
      },
      end() {},
      destroy() {},
    })
    const origOpenAny = assets.openAny.bind(assets)
    assets.openAny = async () => ({
      kind: 'file',
      filePath: join(root, 'name', written.name),
      size: 4096,
      type: 'application/octet-stream',
      etag: written.etag,
      storage: 'name',
      createStream: () => fakeStream as unknown as NodeJS.ReadableStream,
    })
    const pending = getHandler({
      params: { name: written.name },
      query: new URLSearchParams({ path: '/pages/p1' }),
      req: { headers: {} },
      res: fakeRes,
      send() {},
    } as unknown as RouteContext)
    await new Promise((r) => setTimeout(r, 10))
    fakeRes.emit('close')
    await pending
    assert.equal(streamDestroyed, true, 'underlying stream should be destroyed on aborted download')
    assets.openAny = origOpenAny
  } finally {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  }
})

test('compresses compressible assets (skipping Range) and compresses share plugin web.js with ETag & max-age=300', async () => {
  const srv = await startHttpDbServer()
  try {
    const bigJson = JSON.stringify({ items: Array.from({ length: 120 }, (_, i) => ({ id: i, text: `item-${i}-hello-world` })) })
    assert.ok(Buffer.byteLength(bigJson, 'utf8') >= 2048)
    srv.pages.set('p1', { id: 'p1', title: 'Asset Page', notes: '', updatedAt: Date.now() })
    const stored = await srv.assets.write('scene.json', bigJson)
    await srv.db.tags.linkContentRefAsync('/pages', 'p1', stored.name, 'asset')

    // Compressed full asset (use raw http to inspect content-encoding cleanly before fetch auto-decompression)
    const { request } = await import('node:http')
    const rawReq = (path: string, headers: Record<string, string>) =>
      new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }>((resolve, reject) => {
        const req = request(`${srv.baseUrl}${path}`, { headers }, (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c) => chunks.push(Buffer.from(c)))
          res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }))
        })
        req.on('error', reject)
        req.end()
      })

    const compressed = await rawReq(`/api/db/file/${encodeURIComponent(stored.name)}?path=/pages/p1`, {
      'accept-encoding': 'br, gzip',
    })
    assert.equal(compressed.status, 200)
    assert.equal(compressed.headers['content-encoding'], 'br')
    assert.match(String(compressed.headers.vary ?? ''), /Accept-Encoding/i)
    assert.ok(compressed.body.length < Buffer.byteLength(bigJson, 'utf8'))
    assert.equal(brotliDecompressSync(compressed.body).toString('utf8'), bigJson)

    // Range request must NOT compress
    const ranged = await rawReq(`/api/db/file/${encodeURIComponent(stored.name)}?path=/pages/p1`, {
      'accept-encoding': 'br, gzip',
      range: 'bytes=0-99',
    })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.headers['content-encoding'], undefined)
    assert.equal(ranged.body.length, 100)
    assert.equal(ranged.body.toString('utf8'), bigJson.slice(0, 100))

    // Share plugin web.js: compressed + ETag + Cache-Control: public, max-age=300 + 304
    const pluginId = 'demo-chart'
    const pluginDir = join(srv.root, 'plugins', pluginId)
    await mkdir(pluginDir, { recursive: true })
    const pluginJs = `export const name = "${pluginId}";\n` + `export const pad = "${'x'.repeat(2048)}";\n`
    await writeFile(pluginDir + '/web.js', pluginJs)
    srv.pages.set('p1', {
      id: 'p1',
      title: 'Shared Plugin Page',
      notes: ':::editor-block plugin=demo-chart\n:::',
      updatedAt: Date.now(),
    })
    await srv.db.writeContent('/pages/p1', ':::editor-block plugin=demo-chart\n:::')
    const share = await srv.db.shares.upsertAsync({
      kind: 'record',
      collection: '/pages',
      recordId: 'p1',
      sharePlugins: true,
    })

    const jsRes = await rawReq(`/api/share/${encodeURIComponent(share.token)}/plugin/${pluginId}/web.js`, {
      'accept-encoding': 'gzip',
    })
    assert.equal(jsRes.status, 200)
    assert.equal(jsRes.headers['content-encoding'], 'gzip')
    assert.equal(jsRes.headers['cache-control'], 'public, max-age=300')
    const jsEtag = String(jsRes.headers.etag ?? '')
    assert.ok(jsEtag.startsWith('"'))
    assert.equal(gunzipSync(jsRes.body).toString('utf8'), pluginJs)

    const js304 = await rawReq(`/api/share/${encodeURIComponent(share.token)}/plugin/${pluginId}/web.js`, {
      'if-none-match': jsEtag,
    })
    assert.equal(js304.status, 304)
    assert.equal(js304.headers['cache-control'], 'public, max-age=300')
    assert.equal(js304.body.length, 0)
  } finally {
    await srv.close()
  }
})

test('GET /api/db/member-views/:viewId/resolve converts large base64 avatars to /api/account/avatar URLs', async () => {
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
  const bigBase64Avatar = `data:image/png;base64,${'A'.repeat(400)}`
  class FakeAccount extends Service {
    store = {
      activeWorkspaceIdAsync: async () => 'ws-1',
      membersAsync: async () => [
        { id: 'u1', name: 'Alice', email: 'alice@example.com', role: 'admin', member_kind: 'member', avatar: bigBase64Avatar, created_at: 1 },
        { id: 'u2', name: 'Bob', email: 'bob@example.com', role: 'member', member_kind: 'member', avatar: 'https://cdn.example.com/bob.png', created_at: 2 },
      ],
    }
    constructor() {
      super(ctx, 'account')
    }
  }
  new Http()
  new FakeAccount()
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const savedViews = new SavedViewsStore().setSqlDriver(driver)
  savedViews.setWorkspaceResolver(() => 'ws-1')
  savedViews.applyPatch('/workspace-members', { upsert: [{ id: 'mv-all', name: 'All Members', columns: ['name'] }] }, 'u1', 'ws-1')
  await savedViews.flushAsync()

  registerDatabaseHttpRoutes(ctx, db, {
    savedViews,
    shares: db.shares,
    tags: db.tags,
    assets: db.assets,
    activeDataLocation: () => 'cloud',
  })

  try {
    const handler = handlers.get('GET /api/db/member-views/:viewId/resolve')!
    let status = 0
    let body: { members?: Array<{ id: string; avatar?: string }> } = {}
    await handler({
      params: { viewId: 'mv-all' },
      query: new URLSearchParams(),
      req: { headers: {} },
      res: {},
      send(s: number, b: unknown) {
        status = s
        body = b as typeof body
      },
    } as unknown as RouteContext)
    assert.equal(status, 200)
    const alice = body.members?.find((m) => m.id === 'u1')
    const bob = body.members?.find((m) => m.id === 'u2')
    assert.ok(alice?.avatar?.startsWith('/api/account/avatar/u1?ws=ws-1&v='), `got ${alice?.avatar}`)
    assert.equal(bob?.avatar, 'https://cdn.example.com/bob.png')
  } finally {
    await ctx.fiber.dispose()
  }
})
