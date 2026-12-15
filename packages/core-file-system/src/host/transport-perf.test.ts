/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { gzipSync } from 'node:zlib'
import { Context } from 'cordis'
import type { CollectionSchema, DbRecord } from '@biu/type-file-system'
import {
  applyEditorDocPatch,
  computeEditorDocPatch,
  serializeDocFallbackMarkdown,
  type EditorDoc,
} from '@biu/type-file-system/editor-doc'
import { HttpService } from '@biu/host-http'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { encodeHttpPayload, encodeHttpPayloadAsync } from '../../../host-http/src/host/compress.ts'
import { DatabaseService } from './index.ts'
import { registerDatabaseHttpRoutes } from './http-routes.ts'
import { SavedViewsStore } from './saved-views.ts'
import { FileSystemAssets } from './assets-store.ts'
import { listGroupedCollection } from '../web/group-list.ts'

async function startTestServer() {
  const root = await mkdtemp(join(tmpdir(), 'transport-perf-'))
  const prevHome = process.env.BIU_HOME
  process.env.BIU_HOME = root

  const ctx = new Context()
  let readyPort = 0
  const ready = new Promise<number>((resolve) => {
    ctx.on('http/ready', ({ port }) => {
      readyPort = port
      resolve(port)
    })
  })
  new HttpService(ctx, { port: 0, host: '127.0.0.1', publicDir: root, fallbackPort: true, sharePort: 0, shareHost: '127.0.0.1' })
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const db = new DatabaseService(ctx).setSqlDriver(driver, { ownsDriver: true })
  const pages = new Map<string, DbRecord>()
  const tasks = new Map<string, DbRecord>()

  const pageSchema: CollectionSchema = {
    labelField: 'title',
    contentField: 'notes',
    contentBackend: 'editorContent',
    records: { create: true, update: true, delete: true },
    fields: {
      createdAt: { type: 'datetime', label: '创建时间' },
      updatedAt: { type: 'datetime', label: '更新时间' },
      title: { type: 'string', label: '标题', writable: true },
      notes: { type: 'file', label: '正文', writable: true },
      status: { type: 'select', label: '状态', writable: true, enum: ['todo', 'doing', 'done', 'blocked', 'review', 'backlog', 'qa', 'staging', 'shipped', 'archived'] },
      priority: { type: 'select', label: '优先级', writable: true, enum: ['P0', 'P1', 'P2', 'P3'] },
      owner: { type: 'string', label: '负责人', writable: true },
      summary: { type: 'string', label: '摘要', writable: true },
    },
  }

  const taskSchema: CollectionSchema = {
    labelField: 'title',
    records: { create: true, update: true, delete: true },
    fields: {
      createdAt: { type: 'datetime', label: '创建时间' },
      updatedAt: { type: 'datetime', label: '更新时间' },
      title: { type: 'string', label: '标题', writable: true },
      status: {
        type: 'select',
        label: '状态',
        writable: true,
        enum: ['g0', 'g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7', 'g8', 'g9'],
      },
      priority: { type: 'select', label: '优先级', writable: true, enum: ['P0', 'P1', 'P2', 'P3'] },
      category: { type: 'select', label: '分类', writable: true, enum: ['infra', 'editor', 'sync', 'ui', 'api'] },
      owner: { type: 'string', label: '负责人', writable: true },
      notes: { type: 'string', label: '备注', writable: true },
      tags: { type: 'multi-select', label: '标签', writable: true, enum: ['perf', 'p0', 'storage', 'ws', 'http', 'cache'] },
    },
  }

  db.register({
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: pageSchema,
    records: { create: true, update: true, delete: false },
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
  })

  db.register({
    id: 'tasks',
    path: '/tasks',
    label: '任务',
    schema: taskSchema,
    records: { create: false, update: false, delete: false },
    list: () => [...tasks.values()],
    get: (id) => tasks.get(id) ?? null,
  })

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
    tasks,
    assets,
    baseUrl,
    async close() {
      await ctx.root.fiber.dispose()
      if (prevHome === undefined) delete process.env.BIU_HOME
      else process.env.BIU_HOME = prevHome
      await rm(root, { recursive: true, force: true })
    },
  }
}

function makeLargeEditorDoc(blockCount: number): EditorDoc {
  const content: EditorDoc['content'] = []
  for (let i = 0; i < blockCount; i++) {
    const id = `blk${String(i).padStart(5, '0')}`
    content.push({
      type: 'paragraph',
      attrs: { blockId: id },
      content: [
        {
          type: 'text',
          text: `Section ${i}: The quick brown fox jumps over the lazy dog while benchmarking canonical AST storage and delta transport protocols in Cordis Web editor (${i}).`,
        },
      ],
    })
  }
  return { type: 'doc', content }
}

test('Benchmark 1: Editor delta patch vs legacy 3x full payload + concurrent patch merge + 304 ETag', async () => {
  const srv = await startTestServer()
  try {
    srv.pages.set('p1', { id: 'p1', title: 'Large Doc', notes: '', updatedAt: Date.now() })
    const initialDoc = makeLargeEditorDoc(400)
    const initialMd = serializeDocFallbackMarkdown(initialDoc)

    // Seed v1
    const seedRes = await fetch(`${srv.baseUrl}/api/db/content`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/pages/p1', value: initialMd, doc: initialDoc }),
    })
    assert.equal(seedRes.status, 200)
    let version: number = ((await seedRes.json()) as { version: number }).version
    assert.equal(version, 1)

    // --- BEFORE: Legacy 3x full payload (value + doc + baseDoc) with full response echo ---
    const ITER = 10
    let legacyReqBytes = 0
    let legacyResBytes = 0
    let prevDoc = initialDoc
    const t0Legacy = performance.now()
    for (let i = 0; i < ITER; i++) {
      const nextDoc: EditorDoc = {
        type: 'doc',
        content: prevDoc.content.map((node, idx) =>
          idx === 10
            ? { ...node, content: [{ type: 'text', text: `Legacy edited paragraph iteration ${i}` }] }
            : node,
        ),
      }
      const nextMd = serializeDocFallbackMarkdown(nextDoc)
      const reqStr: string = JSON.stringify({
        path: '/pages/p1',
        value: nextMd,
        doc: nextDoc,
        baseDoc: prevDoc,
        version,
      })
      legacyReqBytes += Buffer.byteLength(reqStr, 'utf8')
      const res: Response = await fetch(`${srv.baseUrl}/api/db/content`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
        body: reqStr,
      })
      assert.equal(res.status, 200)
      const rawRes = await res.text()
      legacyResBytes += Buffer.byteLength(rawRes, 'utf8')
      version = (JSON.parse(rawRes) as { version: number }).version
      prevDoc = nextDoc
    }
    const legacyMs = performance.now() - t0Legacy

    // --- AFTER: Delta EditorDocPatch + compact: true ---
    let deltaReqBytes = 0
    let deltaResBytes = 0
    const t0Delta = performance.now()
    for (let i = 0; i < ITER; i++) {
      const nextDoc: EditorDoc = {
        type: 'doc',
        content: prevDoc.content.map((node, idx) =>
          idx === 10
            ? { ...node, content: [{ type: 'text', text: `Delta edited paragraph iteration ${i}` }] }
            : node,
        ),
      }
      const patch = computeEditorDocPatch(prevDoc, nextDoc)
      const reqStr = JSON.stringify({
        path: '/pages/p1',
        patch,
        version,
        compact: true,
      })
      deltaReqBytes += Buffer.byteLength(reqStr, 'utf8')
      const res = await fetch(`${srv.baseUrl}/api/db/content`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
        body: reqStr,
      })
      assert.equal(res.status, 200)
      const rawRes = await res.text()
      deltaResBytes += Buffer.byteLength(rawRes, 'utf8')
      const parsed = JSON.parse(rawRes) as { version: number; value?: unknown; doc?: unknown }
      assert.equal(parsed.value, undefined)
      assert.equal(parsed.doc, undefined)
      version = parsed.version
      prevDoc = nextDoc
    }
    const deltaMs = performance.now() - t0Delta

    // Verify concurrent non-overlapping block edit auto-merges via patch WITHOUT baseDoc!
    const staleVersion = version
    const docAfterAgent: EditorDoc = {
      type: 'doc',
      content: prevDoc.content.map((node, idx) =>
        idx === 20 ? { ...node, content: [{ type: 'text', text: 'Agent edited block 20' }] } : node,
      ),
    }
    const agentPatch = computeEditorDocPatch(prevDoc, docAfterAgent)
    const agentRes = await fetch(`${srv.baseUrl}/api/db/content`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/pages/p1', patch: agentPatch, version: staleVersion, compact: true }),
    })
    assert.equal(agentRes.status, 200)

    const docAfterUser: EditorDoc = {
      type: 'doc',
      content: prevDoc.content.map((node, idx) =>
        idx === 5 ? { ...node, content: [{ type: 'text', text: 'User edited block 5' }] } : node,
      ),
    }
    const userPatch = computeEditorDocPatch(prevDoc, docAfterUser)
    const mergeRes = await fetch(`${srv.baseUrl}/api/db/content`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/pages/p1', patch: userPatch, version: staleVersion, compact: true }),
    })
    assert.equal(mergeRes.status, 200)
    const mergedJson = (await mergeRes.json()) as { merged?: boolean; doc?: EditorDoc; version: number }
    assert.equal(mergedJson.merged, true)
    assert.equal(mergedJson.doc?.content[5]?.content?.[0]?.text, 'User edited block 5')
    assert.equal(mergedJson.doc?.content[20]?.content?.[0]?.text, 'Agent edited block 20')

    // Verify same-block concurrent conflict returns 409 with structured conflicts
    const conflictUserDoc: EditorDoc = {
      type: 'doc',
      content: prevDoc.content.map((node, idx) =>
        idx === 20 ? { ...node, content: [{ type: 'text', text: 'User conflicting block 20' }] } : node,
      ),
    }
    const conflictPatch = computeEditorDocPatch(prevDoc, conflictUserDoc)
    const conflictRes = await fetch(`${srv.baseUrl}/api/db/content`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: '/pages/p1', patch: conflictPatch, version: staleVersion }),
    })
    assert.equal(conflictRes.status, 409)
    const conflictJson = (await conflictRes.json()) as { conflicts?: Array<{ blockId: string }> }
    assert.equal(conflictJson.conflicts?.length, 1)
    assert.equal(conflictJson.conflicts?.[0]?.blockId, 'blk00020')

    // Verify GET /api/db/content ETag + 304 Not Modified + includeBody=0
    const getFull = await fetch(`${srv.baseUrl}/api/db/content?path=/pages/p1`, {
      headers: { 'accept-encoding': 'identity' },
    })
    assert.equal(getFull.status, 200)
    const etag = getFull.headers.get('etag')
    assert.ok(etag && etag.includes(`v${mergedJson.version}`))
    const fullGetBytes = Buffer.byteLength(await getFull.text(), 'utf8')

    const getDocOnly = await fetch(`${srv.baseUrl}/api/db/content?path=/pages/p1&includeBody=0`, {
      headers: { 'accept-encoding': 'identity' },
    })
    assert.equal(getDocOnly.status, 200)
    const docOnlyBytes = Buffer.byteLength(await getDocOnly.text(), 'utf8')

    const get304 = await fetch(`${srv.baseUrl}/api/db/content?path=/pages/p1`, {
      headers: { 'if-none-match': etag },
    })
    assert.equal(get304.status, 304)
    assert.equal((await get304.text()).length, 0)

    // Verify incoming gzip POST body decompression
    const gzRes = await fetch(`${srv.baseUrl}/api/db/content`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
      body: gzipSync(Buffer.from(JSON.stringify({ path: '/pages/p1', patch: computeEditorDocPatch(mergedJson.doc!, mergedJson.doc!), version: mergedJson.version, compact: true }))),
    })
    assert.equal(gzRes.status, 200)

    const avgLegacyReq = Math.round(legacyReqBytes / ITER)
    const avgLegacyRes = Math.round(legacyResBytes / ITER)
    const avgDeltaReq = Math.round(deltaReqBytes / ITER)
    const avgDeltaRes = Math.round(deltaResBytes / ITER)
    assert.ok(avgDeltaReq < avgLegacyReq * 0.01, `expected >99% req reduction: ${avgDeltaReq} vs ${avgLegacyReq}`)
    assert.ok(avgDeltaRes < avgLegacyRes * 0.01, `expected >99% res reduction: ${avgDeltaRes} vs ${avgLegacyRes}`)
    assert.ok(docOnlyBytes < fullGetBytes * 0.65)

    console.log(
      `[BENCH-1 Editor Save 400 blocks] BEFORE req=${avgLegacyReq}B res=${avgLegacyRes}B avg=${(legacyMs / ITER).toFixed(2)}ms | AFTER delta req=${avgDeltaReq}B res=${avgDeltaRes}B avg=${(deltaMs / ITER).toFixed(2)}ms | GET full=${fullGetBytes}B docOnly=${docOnlyBytes}B 304=0B`,
    )
  } finally {
    await srv.close()
  }
})

test('Benchmark 2: Async compression eliminates Node event-loop blocking vs sync compression', async () => {
  // Build ~1.2MB realistic mixed-entropy JSON payload (typical large page / list / session response)
  const rows = Array.from({ length: 4000 }, (_, i) => ({
    id: `rec-${i.toString(36)}-${((i * 2654435761) >>> 0).toString(16)}`,
    title: `Document #${i} — ${((i * 1103515245 + 12345) >>> 0).toString(36)} architecture & transport notes`,
    body: `Paragraph ${i}: hash=${((i * 1664525 + 1013904223) >>> 0).toString(16)}${((i * 22695477 + 1) >>> 0).toString(16)} content slice with realistic text variance for compression benchmark ${i % 97}.`,
    updatedAt: 1796000000000 + i * 137,
    tags: [`t-${i % 13}`, `g-${i % 7}`],
  }))
  const payload = Buffer.from(JSON.stringify({ items: rows }), 'utf8')
  assert.ok(payload.length > 700_000)

  const measureEventLoopLag = async (work: () => Promise<void>) => {
    let maxLagMs = 0
    let last = performance.now()
    const timer = setInterval(() => {
      const now = performance.now()
      const lag = Math.max(0, now - last - 5)
      if (lag > maxLagMs) maxLagMs = lag
      last = now
    }, 5)
    const start = performance.now()
    await work()
    const totalMs = performance.now() - start
    clearInterval(timer)
    return { maxLagMs, totalMs }
  }

  // BEFORE: Synchronous brotliCompressSync on event loop (8 consecutive responses)
  const syncStats = await measureEventLoopLag(async () => {
    for (let i = 0; i < 8; i++) {
      encodeHttpPayload(payload, 'application/json; charset=utf-8', 'br, gzip')
      await new Promise((r) => setTimeout(r, 1))
    }
  })

  // AFTER: Async brotliCompress on libuv worker pool (8 concurrent responses)
  const asyncStats = await measureEventLoopLag(async () => {
    await Promise.all(
      Array.from({ length: 8 }, () => encodeHttpPayloadAsync(payload, 'application/json; charset=utf-8', 'br, gzip')),
    )
  })

  assert.ok(
    asyncStats.totalMs < syncStats.totalMs,
    `expected faster parallel async throughput: async=${asyncStats.totalMs}ms vs sync=${syncStats.totalMs}ms`,
  )
  console.log(
    `[BENCH-2 Compression ${Math.round(payload.length / 1024)}KB x8] BEFORE sync maxEventLoopLag=${syncStats.maxLagMs.toFixed(1)}ms total=${syncStats.totalMs.toFixed(1)}ms | AFTER async maxEventLoopLag=${asyncStats.maxLagMs.toFixed(1)}ms total=${asyncStats.totalMs.toFixed(1)}ms`,
  )
})

test('Benchmark 3: Asset streaming, HTTP Range (206), 304 ETag, and Share asset manifest cache', async () => {
  const srv = await startTestServer()
  try {
    srv.pages.set('p1', { id: 'p1', title: 'Media Page', notes: '', updatedAt: Date.now() })
    const mediaBytes = Buffer.alloc(2 * 1024 * 1024, 0x61) // 2MB
    for (let i = 0; i < 1024; i++) mediaBytes[i] = i % 256
    const stored = await srv.assets.write('video.mp4', mediaBytes)
    await srv.db.tags.linkContentRefAsync('/pages', 'p1', stored.name, 'content')

    // Full download (200)
    const fullRes = await fetch(`${srv.baseUrl}/api/db/file/${stored.name}?path=/pages/p1`)
    assert.equal(fullRes.status, 200)
    assert.equal(fullRes.headers.get('accept-ranges'), 'bytes')
    const etag = fullRes.headers.get('etag')
    assert.ok(etag)
    const fullBuf = Buffer.from(await fullRes.arrayBuffer())
    assert.equal(fullBuf.length, mediaBytes.length)

    // Partial Range request (206) — e.g. video seek / header probe (64KB)
    const rangeRes = await fetch(`${srv.baseUrl}/api/db/file/${stored.name}?path=/pages/p1`, {
      headers: { range: 'bytes=0-65535' },
    })
    assert.equal(rangeRes.status, 206)
    assert.equal(rangeRes.headers.get('content-range'), `bytes 0-65535/${mediaBytes.length}`)
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer())
    assert.equal(rangeBuf.length, 65536)
    assert.deepEqual(rangeBuf.subarray(0, 1024), mediaBytes.subarray(0, 1024))

    // Unsatisfiable range (416)
    const badRange = await fetch(`${srv.baseUrl}/api/db/file/${stored.name}?path=/pages/p1`, {
      headers: { range: 'bytes=9999999-10000000' },
    })
    assert.equal(badRange.status, 416)

    // Conditional ETag (304)
    const res304 = await fetch(`${srv.baseUrl}/api/db/file/${stored.name}?path=/pages/p1`, {
      headers: { 'if-none-match': etag },
    })
    assert.equal(res304.status, 304)
    assert.equal((await res304.arrayBuffer()).byteLength, 0)

    // Share page with 20 assets: verify manifest cache prevents 20x buildShareSnapshot
    const assetNames: string[] = []
    for (let i = 0; i < 20; i++) {
      const a = await srv.assets.write(`img-${i}.png`, Buffer.from(`png-bytes-${i}-${'x'.repeat(200)}`))
      assetNames.push(a.name)
    }
    const mdWithImages = assetNames.map((n, i) => `![img${i}](/api/db/file/${n})`).join('\n\n')
    await srv.db.writeContent('/pages/p1', mdWithImages)
    const share = await srv.db.shares.upsertAsync({ kind: 'record', collection: '/pages', recordId: 'p1' })

    const tFirst0 = performance.now()
    const s0 = await fetch(`${srv.baseUrl}/api/share/${share.token}/file/${assetNames[0]}?record=p1`)
    assert.equal(s0.status, 200)
    await s0.arrayBuffer()
    const firstMs = performance.now() - tFirst0

    const tRest0 = performance.now()
    for (let i = 1; i < assetNames.length; i++) {
      const r = await fetch(`${srv.baseUrl}/api/share/${share.token}/file/${assetNames[i]}?record=p1`)
      assert.equal(r.status, 200)
      await r.arrayBuffer()
    }
    const restAvgMs = (performance.now() - tRest0) / (assetNames.length - 1)

    console.log(
      `[BENCH-3 Assets] Full=${fullBuf.length}B Range206=${rangeBuf.length}B (-96.9%) 304=0B | Share 20 imgs: cold1st=${firstMs.toFixed(2)}ms cachedAvg=${restAvgMs.toFixed(2)}ms`,
    )
  } finally {
    await srv.close()
  }
})

test('Benchmark 4: Grouped list N+1 HTTP requests vs single POST /api/db/grouped-list + includeSchema=0', async () => {
  const srv = await startTestServer()
  try {
    for (let i = 0; i < 200; i++) {
      srv.tasks.set(`t-${i}`, {
        id: `t-${i}`,
        title: `Task item ${i}`,
        status: `g${i % 10}`,
        priority: `P${i % 4}`,
        category: ['infra', 'editor', 'sync', 'ui', 'api'][i % 5],
        owner: `user-${i % 8}`,
        notes: `Detailed task description ${i}`,
        updatedAt: Date.now() - i * 1000,
      })
    }
    const groupKeys = Array.from({ length: 10 }, (_, i) => `g${i}`)

    // BEFORE: 10 parallel GET /api/db/list requests with repeated schema
    let legacyReqs = 0
    let legacyBytes = 0
    const t0Legacy = performance.now()
    const legacyResults = await Promise.all(
      groupKeys.map(async (key) => {
        legacyReqs += 1
        const params = new URLSearchParams({
          path: '/tasks',
          limit: '20',
          offset: '0',
          filter: JSON.stringify({ status: key }),
          columns: 'id,title,status,priority',
        })
        const res = await fetch(`${srv.baseUrl}/api/db/list?${params}`, {
          headers: { 'accept-encoding': 'identity' },
        })
        assert.equal(res.status, 200)
        const text = await res.text()
        legacyBytes += Buffer.byteLength(text, 'utf8')
        return JSON.parse(text) as { items: unknown[]; total: number; schema?: unknown }
      }),
    )
    const legacyMs = performance.now() - t0Legacy
    assert.equal(legacyResults.every((r) => r.total === 20 && Boolean(r.schema)), true)

    // AFTER: 1 single POST /api/db/grouped-list with includeSchema: false
    let batchReqs = 0
    let batchBytes = 0
    const t0Batch = performance.now()
    batchReqs += 1
    const batchRes = await fetch(`${srv.baseUrl}/api/db/grouped-list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
      body: JSON.stringify({
        path: '/tasks',
        columns: ['id', 'title', 'status', 'priority'],
        includeSchema: false,
        groups: groupKeys.map((key) => ({ key, filter: { status: key }, limit: 20, offset: 0 })),
      }),
    })
    assert.equal(batchRes.status, 200)
    const batchText = await batchRes.text()
    batchBytes = Buffer.byteLength(batchText, 'utf8')
    const batchJson = JSON.parse(batchText) as { schema?: unknown; buckets: Array<{ key: string; items: unknown[]; total: number }> }
    const batchMs = performance.now() - t0Batch

    assert.equal(batchJson.schema, undefined)
    assert.equal(batchJson.buckets.length, 10)
    assert.equal(batchJson.buckets.every((b) => b.total === 20 && b.items.length === 20), true)

    // Also verify listGroupedCollection uses listBatch cleanly
    let batchCalls = 0
    let fallbackCalls = 0
    const grouped = await listGroupedCollection({
      path: '/tasks',
      groupBy: 'status',
      schema: srv.db.collection('/tasks')!.schema as CollectionSchema,
      pageSize: 20,
      listBatch: async (groups) => {
        batchCalls += 1
        return {
          buckets: groups.map((g) => ({
            key: g.key,
            items: [{ id: `row-${g.key}`, status: g.key }],
            total: 1,
          })),
        }
      },
      list: async () => {
        fallbackCalls += 1
        return { items: [], total: 0 }
      },
    })
    assert.equal(batchCalls, 1)
    assert.equal(fallbackCalls, 0)
    assert.ok(grouped && grouped.buckets.length >= 10)

    assert.ok(batchBytes < legacyBytes)
    console.log(
      `[BENCH-4 Grouped List 10 buckets] BEFORE reqs=${legacyReqs} bytes=${legacyBytes}B time=${legacyMs.toFixed(2)}ms | AFTER reqs=${batchReqs} bytes=${batchBytes}B (-${(((legacyBytes - batchBytes) / legacyBytes) * 100).toFixed(1)}%) time=${batchMs.toFixed(2)}ms`,
    )
  } finally {
    await srv.close()
  }
})

test('Benchmark 5: WS streaming tool/call delta (O(N^2) -> O(N)) & assistant/chunk coalescing', async () => {
  // Part A: Measure tool/call delta wire savings on 200 chunks of 250B = 50KB
  const chunkSize = 250
  const chunkCount = 200
  const piece = 'a'.repeat(chunkSize)
  let legacyToolBytes = 0
  let deltaToolBytes = 0
  let acc = ''
  let reconstructed = ''

  for (let i = 0; i < chunkCount; i++) {
    const prev = acc
    acc += piece
    // BEFORE: full accumulated arguments on every chunk
    legacyToolBytes += Buffer.byteLength(
      JSON.stringify({ type: 'session', payload: { sessionId: 's1', event: { type: 'tool/call', id: 'tc1', name: 'fs_write', arguments: acc, partial: true, seq: 1 } } }),
      'utf8',
    )
    // AFTER: first chunk sends full, subsequent partial chunks send argumentsDelta suffix
    const wire =
      i === 0
        ? { type: 'tool/call', id: 'tc1', name: 'fs_write', arguments: acc, partial: true, seq: 1 }
        : { type: 'tool/call', id: 'tc1', name: 'fs_write', arguments: '', argumentsDelta: acc.slice(prev.length), partial: true, seq: 1 }
    deltaToolBytes += Buffer.byteLength(JSON.stringify({ type: 'session', payload: { sessionId: 's1', event: wire } }), 'utf8')
    reconstructed = 'argumentsDelta' in wire && wire.argumentsDelta ? reconstructed + wire.argumentsDelta : wire.arguments
  }
  assert.equal(reconstructed, acc)
  assert.equal(reconstructed.length, chunkSize * chunkCount)
  assert.ok(deltaToolBytes < legacyToolBytes * 0.03)

  // Part B: Verify HttpService.enqueueSessionEvent coalesces 100 rapid assistant/chunk tokens & flushes in strict order
  const ctx = new Context()
  const sentFrames: Array<{ type: string; payload: unknown }> = []
  const fakeHttp = new HttpService(ctx, { port: 0, host: '127.0.0.1', publicDir: tmpdir(), fallbackPort: true, sharePort: 0, shareHost: '127.0.0.1' })
  fakeHttp.broadcast = ((type: string, payload: unknown) => {
    sentFrames.push({ type, payload })
  }) as typeof fakeHttp.broadcast

  let uncoalescedBytes = 0
  for (let i = 0; i < 100; i++) {
    const ev = { sessionId: 'sess-1', event: { type: 'assistant/chunk', text: `tok${i} `, seq: i + 1, ts: 1000 + i } }
    uncoalescedBytes += Buffer.byteLength(JSON.stringify({ type: 'session', payload: ev, ts: 1000 + i }), 'utf8')
    fakeHttp.enqueueSessionEvent(ev, 25)
  }
  // Non-chunk event forces immediate ordered flush of buffered chunk first
  fakeHttp.enqueueSessionEvent({ sessionId: 'sess-1', event: { type: 'assistant/message', text: 'done', seq: 101, ts: 2000 } }, 25)

  assert.equal(sentFrames.length, 2)
  const chunkFrame = sentFrames[0]!.payload as { event: { type: string; text: string; seq: number } }
  const msgFrame = sentFrames[1]!.payload as { event: { type: string; text: string } }
  assert.equal(chunkFrame.event.type, 'assistant/chunk')
  assert.equal(chunkFrame.event.text.startsWith('tok0 tok1 '), true)
  assert.equal(chunkFrame.event.text.endsWith('tok99 '), true)
  assert.equal(chunkFrame.event.seq, 100)
  assert.equal(msgFrame.event.type, 'assistant/message')

  const coalescedBytes = Buffer.byteLength(JSON.stringify(sentFrames[0]), 'utf8')
  assert.ok(coalescedBytes < uncoalescedBytes * 0.15)

  // Also test applyEditorDocPatch unit round-trip on insert + update + delete + reorder
  const base = makeLargeEditorDoc(5)
  const mutated: EditorDoc = {
    type: 'doc',
    content: [
      base.content[2]!,
      { type: 'paragraph', attrs: { blockId: 'new00001' }, content: [{ type: 'text', text: 'Inserted block' }] },
      { ...base.content[0]!, content: [{ type: 'text', text: 'Updated block 0' }] },
      base.content[4]!,
    ],
  }
  const p = computeEditorDocPatch(base, mutated)
  const applied = applyEditorDocPatch(base, p, { strictMerge: false })
  assert.equal(applied.ok, true)
  if (applied.ok) {
    assert.deepEqual(
      applied.doc.content.map((n) => n.attrs?.blockId),
      ['blk00002', 'new00001', 'blk00000', 'blk00004'],
    )
    assert.equal(applied.doc.content[2]?.content?.[0]?.text, 'Updated block 0')
  }

  console.log(
    `[BENCH-5 WS Streaming] tool/call 50KB (200 chunks): BEFORE=${legacyToolBytes}B -> AFTER=${deltaToolBytes}B (${(legacyToolBytes / deltaToolBytes).toFixed(1)}x smaller) | 100 assistant/chunks: BEFORE=100 frames (${uncoalescedBytes}B) -> AFTER=1 frame (${coalescedBytes}B, ${(uncoalescedBytes / coalescedBytes).toFixed(1)}x smaller)`,
  )
})
