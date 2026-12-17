import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import type { BlobObjectMeta, BlobSignedTicket, BlobStorePort, SqlDriverPort, SqlTx } from '@biu/host-runtime/ports'
import { listCasAssetFiles, listDocAssetFiles, hashedAssetName, hashedAssetRel } from './asset-cas.ts'
import {
  ASSET_GC_CANDIDATE_MS,
  ASSET_GC_GRACE_MS,
  gcCasAssets,
  gcCasAssetsAsync,
  liveAssetNamesAsync,
  previewGcCasAssetsAsync,
} from './gc-assets.ts'
import { writeEditorContentAsync } from './editor-content.ts'

test('orphan files wait out the candidate window even after grace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-g12-'))
  const assetsDir = join(root, 'assets')
  const nameDir = join(assetsDir, 'name')
  mkdirSync(nameDir, { recursive: true })
  mkdirSync(join(assetsDir, 'hash'), { recursive: true })
  writeFileSync(join(nameDir, 'orphan.json'), '{}')
  const stale = Date.now() / 1000 - 2 * 24 * 60 * 60
  utimesSync(join(nameDir, 'orphan.json'), stale, stale)
  const sql = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  try {
    const now = Date.now()
    await gcCasAssets({ sql, assetsDir, now, fuseMin: 99 })
    assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
    const row = await sql.queryOne<{ first_seen: number }>('SELECT first_seen FROM gc_candidates WHERE name = ?', [
      'orphan.json',
    ])
    const first = Number(row!.first_seen)
    await gcCasAssets({ sql, assetsDir, now: first + ASSET_GC_CANDIDATE_MS - 1000, fuseMin: 99 })
    assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
    await gcCasAssets({ sql, assetsDir, now: first + ASSET_GC_CANDIDATE_MS + 1, fuseMin: 99 })
    assert.equal(existsSync(join(nameDir, 'orphan.json')), false)
  } finally {
    await sql.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('html fence images stay live from editor body without htmlFieldAssets', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gc-g10-'))
  const sql = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    await writeEditorContentAsync(
      sql,
      '/pages',
      'p1',
      `:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34}
<img src="/api/db/file/hero.png">
:::
`,
    )
    assert.equal((await liveAssetNamesAsync(sql)).has('hero.png'), true)
  } finally {
    await sql.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('preview does not delete orphans', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-preview-'))
  const assetsDir = join(root, 'assets')
  const nameDir = join(assetsDir, 'name')
  mkdirSync(nameDir, { recursive: true })
  mkdirSync(join(assetsDir, 'hash'), { recursive: true })
  writeFileSync(join(nameDir, 'orphan.json'), '{}')
  const stale = Date.now() / 1000 - 2 * 24 * 60 * 60
  utimesSync(join(nameDir, 'orphan.json'), stale, stale)
  const sql = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  try {
    const now = Date.now()
    await gcCasAssets({ sql, assetsDir, now, fuseMin: 99 })
    const preview = await previewGcCasAssetsAsync({ sql, assetsDir, now: now + ASSET_GC_CANDIDATE_MS + 1, fuseMin: 99 })
    assert.equal(preview.doomed.includes('orphan.json'), true)
    assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
  } finally {
    await sql.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('gcCasAssets batches gc_candidates writes in transactions and list*AssetFiles returns single-stat size/mtime', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-tx-'))
  const assetsDir = join(root, 'assets')
  const nameDir = join(assetsDir, 'name')
  const hashDir = join(assetsDir, 'hash')
  mkdirSync(nameDir, { recursive: true })
  mkdirSync(hashDir, { recursive: true })

  const casPayload = Buffer.from('cas-orphan-bytes')
  const casName = hashedAssetName(casPayload, 'orphan.bin')
  const casPath = join(hashDir, hashedAssetRel(casName))
  mkdirSync(join(casPath, '..'), { recursive: true })
  writeFileSync(casPath, casPayload)
  writeFileSync(join(nameDir, 'live.json'), '{"live":1}')
  for (let i = 0; i < 5; i += 1) {
    const f = join(nameDir, `orphan-${i}.json`)
    writeFileSync(f, `{"i":${i}}`)
    const stale = Date.now() / 1000 - 2 * 24 * 60 * 60
    utimesSync(f, stale, stale)
  }

  const casListed = listCasAssetFiles(hashDir)
  assert.equal(casListed.length, 1)
  assert.equal(casListed[0]!.size, casPayload.length)
  assert.ok(casListed[0]!.mtimeMs > 0)

  const docListed = listDocAssetFiles(nameDir)
  assert.equal(docListed.length, 6)
  assert.ok(docListed.every((f) => f.size > 0 && f.mtimeMs > 0))

  const baseDriver = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  await writeEditorContentAsync(baseDriver, '/pages', 'p-live', '[live](/api/db/file/live.json)')
  let txCount = 0
  let candidateDeleteRuns = 0
  let candidateUpsertRuns = 0
  const trackedDriver: SqlDriverPort = {
    driver: baseDriver.driver,
    dialect: baseDriver.dialect,
    isDistributed: baseDriver.isDistributed,
    query: (s, p) => baseDriver.query(s, p),
    queryOne: (s, p) => baseDriver.queryOne(s, p),
    execute: (s, p) => baseDriver.execute(s, p),
    execRaw: (s) => baseDriver.execRaw(s),
    transaction: async <T>(fn: (tx: SqlTx) => Promise<T>) => {
      txCount += 1
      return baseDriver.transaction(async (tx) => {
        const wrappedTx: SqlTx = {
          dialect: tx.dialect,
          query: (s, p) => tx.query(s, p),
          queryOne: (s, p) => tx.queryOne(s, p),
          execute: (s, p) => {
            if (s.includes('DELETE FROM gc_candidates')) candidateDeleteRuns += 1
            if (s.includes('INSERT INTO gc_candidates')) candidateUpsertRuns += 1
            return tx.execute(s, p)
          },
          execRaw: (s) => tx.execRaw(s),
        }
        return fn(wrappedTx)
      })
    },
    forWorkspace: (wsId) => baseDriver.forWorkspace(wsId),
    forEvents: (wsId) => baseDriver.forEvents(wsId),
    hasWorkspace: (wsId) => baseDriver.hasWorkspace(wsId),
    dropWorkspace: (wsId) => baseDriver.dropWorkspace(wsId),
    healthCheck: () => baseDriver.healthCheck(),
    close: () => baseDriver.close(),
  }

  try {
    const now = Date.now()
    await gcCasAssets({ sql: trackedDriver, assetsDir, now, fuseMin: 99 })
    assert.equal(txCount, 1, 'gc_candidates writes must be wrapped in a single transaction')
    assert.equal(candidateUpsertRuns, 1, 'all 6 candidates must be batched into one INSERT statement')
    assert.equal(candidateDeleteRuns, 0, 'live files not in gc_candidates must not issue DELETE writes')
  } finally {
    await baseDriver.close()
    rmSync(root, { recursive: true, force: true })
  }
})

function createMockS3BlobStore() {
  const objects = new Map<string, { data: Buffer; updatedAt: number }>()
  const deletedKeys: string[] = []
  let listCalls = 0
  let headCalls = 0

  const blob: BlobStorePort = {
    driver: 's3',
    isDistributed: true,
    async put(key, data) {
      const buf = typeof data === 'string' ? Buffer.from(data) : Buffer.from(data)
      const now = Date.now()
      objects.set(key, { data: buf, updatedAt: now })
      return { key, size: buf.length, updatedAt: now }
    },
    async get(key) {
      return objects.get(key)?.data ?? null
    },
    async head(key): Promise<BlobObjectMeta | null> {
      headCalls += 1
      const entry = objects.get(key)
      if (!entry) return null
      return { key, size: entry.data.length, updatedAt: entry.updatedAt }
    },
    async delete(key) {
      deletedKeys.push(key)
      return objects.delete(key)
    },
    async list(prefix = '') {
      listCalls += 1
      return [...objects.keys()].filter((k) => !prefix || k.startsWith(prefix)).sort()
    },
    async putCas(data) {
      const buf = Buffer.from(data)
      const name = hashedAssetName(buf, 'blob.bin')
      const key = hashedAssetRel(name).replace(/\\/g, '/')
      objects.set(key, { data: buf, updatedAt: Date.now() })
      return { hash: name.split('.')[0]!, name, size: buf.length }
    },
    async getCas(name) {
      return objects.get(hashedAssetRel(name).replace(/\\/g, '/'))?.data ?? null
    },
    signAssetTicket({ accountId, workspaceId }): BlobSignedTicket {
      return { uid: accountId, ws: workspaceId, exp: Date.now() + 60_000, sig: 'sig' }
    },
    verifyAssetTicket() {
      return null
    },
    resolveDownloadUrl(name) {
      return `/api/db/file/${name}`
    },
  }

  return {
    blob,
    objects,
    deletedKeys,
    stats: () => ({ listCalls, headCalls }),
  }
}

test('gcCasAssetsAsync lists and deletes unreferenced S3/BlobStorePort assets without touching local .biu/assets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-blob-s3-'))
  const sql = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  const store = createMockS3BlobStore()

  try {
    const now = Date.now()
    const liveBuf = Buffer.from('live-s3-cas-payload')
    const liveName = hashedAssetName(liveBuf, 'live.png')
    const liveKey = `hash/${hashedAssetRel(liveName).replace(/\\/g, '/')}`
    store.objects.set(liveKey, { data: liveBuf, updatedAt: now })
    await writeEditorContentAsync(sql, '/pages', 'p1', `![live](/api/db/file/${liveName})`)

    const orphanCasBuf = Buffer.from('orphan-s3-cas-payload')
    const orphanCasName = hashedAssetName(orphanCasBuf, 'orphan.png')
    const orphanCasKey = hashedAssetRel(orphanCasName).replace(/\\/g, '/')
    store.objects.set(orphanCasKey, { data: orphanCasBuf, updatedAt: now })

    const staleDocTime = now - ASSET_GC_GRACE_MS - 60_000
    store.objects.set('name/stale-doc.json', { data: Buffer.from('{}'), updatedAt: staleDocTime })
    store.objects.set('name/fresh-doc.json', { data: Buffer.from('{}'), updatedAt: now })

    // No assetsDir passed at all — proves zero dependency on local `.biu/assets` filesystem
    const pass1 = await gcCasAssetsAsync({ sql, blob: store.blob, now, fuseMin: 99 })
    assert.deepEqual(pass1.deleted, [])
    assert.equal(pass1.fused, false)
    assert.ok(pass1.pending.includes(orphanCasName))
    assert.ok(pass1.pending.includes('stale-doc.json'))
    assert.ok(!pass1.pending.includes('fresh-doc.json'), 'fresh doc blob must respect grace window')
    assert.ok(!pass1.pending.includes(liveName), 'live CAS blob must never be marked pending')

    // Preview via async blob-aware preview
    const preview = await previewGcCasAssetsAsync({
      sql,
      blob: store.blob,
      now: now + ASSET_GC_CANDIDATE_MS + 1,
      fuseMin: 99,
    })
    assert.equal(preview.files, 4)
    assert.deepEqual(preview.doomed, [orphanCasName, 'stale-doc.json'].sort())
    assert.equal(store.deletedKeys.length, 0, 'preview must not delete blobs')

    // Second pass after candidate window deletes only expired orphans via blob.delete()
    const pass2 = await gcCasAssets({
      sql,
      blob: store.blob,
      now: now + ASSET_GC_CANDIDATE_MS + 1,
      fuseMin: 99,
    })
    assert.deepEqual([...pass2.deleted].sort(), [orphanCasName, 'stale-doc.json'].sort())
    assert.equal(store.objects.has(liveKey), true, 'live CAS blob must remain in S3')
    assert.equal(store.objects.has('name/fresh-doc.json'), true, 'fresh doc blob must remain until candidate expires')
    assert.equal(store.objects.has(orphanCasKey), false, 'orphan CAS blob must be deleted from S3')
    assert.equal(store.objects.has('name/stale-doc.json'), false, 'stale doc blob must be deleted from S3')
    assert.deepEqual([...store.deletedKeys].sort(), [orphanCasKey, 'name/stale-doc.json'].sort())
  } finally {
    await sql.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('gcCasAssetsAsync honors fuse threshold when deleting from BlobStorePort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-blob-fuse-'))
  const sql = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  const store = createMockS3BlobStore()

  try {
    const now = Date.now()
    for (let i = 0; i < 4; i++) {
      const buf = Buffer.from(`orphan-${i}`)
      const name = hashedAssetName(buf, `o${i}.png`)
      store.objects.set(hashedAssetRel(name).replace(/\\/g, '/'), { data: buf, updatedAt: now })
    }
    await gcCasAssetsAsync({ sql, blob: store.blob, now, fuseMin: 4, fuseRatio: 0.2 })
    const res = await gcCasAssetsAsync({
      sql,
      blob: store.blob,
      now: now + ASSET_GC_CANDIDATE_MS + 100,
      fuseMin: 4,
      fuseRatio: 0.2,
    })
    assert.equal(res.fused, true)
    assert.deepEqual(res.deleted, [])
    assert.equal(store.deletedKeys.length, 0)
    assert.equal(store.objects.size, 4)
  } finally {
    await sql.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('B1(a): cross-shard GC from global DB or single workspace shard protects live assets across ALL workspace shards (local FS & S3)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-b1-shards-'))
  const assetsDir = join(root, 'assets')
  const hashDir = join(assetsDir, 'hash')
  mkdirSync(hashDir, { recursive: true })

  const globalDriver = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  const shardADriver = globalDriver.forWorkspace('ws_a')
  const shardBDriver = globalDriver.forWorkspace('ws_b')

  const assetABuf = Buffer.from('workspace-a-secret-image')
  const assetAName = hashedAssetName(assetABuf, 'a.png')
  const assetAPath = join(hashDir, hashedAssetRel(assetAName))
  mkdirSync(join(assetAPath, '..'), { recursive: true })
  writeFileSync(assetAPath, assetABuf)

  const assetBBuf = Buffer.from('workspace-b-secret-image')
  const assetBName = hashedAssetName(assetBBuf, 'b.png')
  const assetBPath = join(hashDir, hashedAssetRel(assetBName))
  mkdirSync(join(assetBPath, '..'), { recursive: true })
  writeFileSync(assetBPath, assetBBuf)

  const orphanBuf = Buffer.from('truly-unreferenced-asset')
  const orphanName = hashedAssetName(orphanBuf, 'dead.png')
  const orphanPath = join(hashDir, hashedAssetRel(orphanName))
  mkdirSync(join(orphanPath, '..'), { recursive: true })
  writeFileSync(orphanPath, orphanBuf)

  // Each shard references ONLY its own asset; global control-plane DB has ZERO business rows!
  await writeEditorContentAsync(shardADriver, '/pages', 'pa1', `![a](/api/db/file/${assetAName})`)
  await writeEditorContentAsync(shardBDriver, '/pages', 'pb1', `![b](/api/db/file/${assetBName})`)

  try {
    const now = Date.now()
    // 1. Timer/startup GC running against empty global control-plane DB must protect BOTH ws_a and ws_b assets
    const globalPass1 = await gcCasAssetsAsync({ sql: globalDriver, assetsDir, dataDir: root, now, fuseMin: 99 })
    assert.deepEqual(globalPass1.pending, [orphanName])
    const globalPass2 = await gcCasAssetsAsync({
      sql: globalDriver,
      assetsDir,
      dataDir: root,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })
    assert.deepEqual(globalPass2.deleted, [orphanName])
    assert.equal(existsSync(assetAPath), true, 'ws_a asset must survive global GC')
    assert.equal(existsSync(assetBPath), true, 'ws_b asset must survive global GC')
    assert.equal(existsSync(orphanPath), false, 'truly unreferenced asset must be deleted')

    // 2. Per-workspace GC invoked from ws_a (e.g. recycleAssets inside ws_a) against shared S3 blob store
    //    must NEVER delete ws_b's live asset!
    const s3 = createMockS3BlobStore()
    s3.objects.set(hashedAssetRel(assetAName).replace(/\\/g, '/'), { data: assetABuf, updatedAt: now })
    s3.objects.set(hashedAssetRel(assetBName).replace(/\\/g, '/'), { data: assetBBuf, updatedAt: now })
    s3.objects.set(hashedAssetRel(orphanName).replace(/\\/g, '/'), { data: orphanBuf, updatedAt: now })

    const wsAPass1 = await gcCasAssetsAsync({ sql: shardADriver, blob: s3.blob, now, fuseMin: 99 })
    assert.deepEqual(wsAPass1.pending, [orphanName])
    const wsAPass2 = await gcCasAssetsAsync({
      sql: shardADriver,
      blob: s3.blob,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })
    assert.deepEqual(wsAPass2.deleted, [orphanName])
    assert.equal(s3.objects.has(hashedAssetRel(assetBName).replace(/\\/g, '/')), true, 'ws_b S3 asset must survive ws_a GC')
  } finally {
    await globalDriver.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('B1(b): gcCasAssetsAsync re-checks live references before deleting each doomed file to prevent concurrent CAS re-upload TOCTOU', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-b1-toctou-'))
  const sql = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  const store = createMockS3BlobStore()

  try {
    const now = Date.now()
    const buf1 = Buffer.from('doomed-first-asset')
    const name1 = hashedAssetName(buf1, 'first.png')
    const key1 = hashedAssetRel(name1).replace(/\\/g, '/')
    const buf2 = Buffer.from('reuploaded-during-gc')
    const name2 = hashedAssetName(buf2, 'second.png')
    const key2 = hashedAssetRel(name2).replace(/\\/g, '/')

    store.objects.set(key1, { data: buf1, updatedAt: now })
    store.objects.set(key2, { data: buf2, updatedAt: now })

    // Pass 1 marks both as gc_candidates
    await gcCasAssetsAsync({ sql, blob: store.blob, now, fuseMin: 99 })

    // Wrap blob.delete so that while file #1 is being asynchronously deleted, a concurrent user
    // re-uploads file #2 (same CAS hash -> only inserts content_refs / editor_content) BEFORE file #2's turn!
    const origDelete = store.blob.delete.bind(store.blob)
    let triggeredConcurrentReupload = false
    const raceBlob: BlobStorePort = {
      ...store.blob,
      async delete(key, opts) {
        const res = await origDelete(key, opts)
        if (!triggeredConcurrentReupload) {
          triggeredConcurrentReupload = true
          // Simulate concurrent CAS re-upload referencing whichever asset wasn't just deleted
          const resurrectedName = key === key1 ? name2 : name1
          await writeEditorContentAsync(sql, '/pages', 'new-page', `![reup](/api/db/file/${resurrectedName})`)
        }
        return res
      },
    }

    const pass2 = await gcCasAssetsAsync({
      sql,
      blob: raceBlob,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })

    assert.equal(triggeredConcurrentReupload, true)
    assert.equal(pass2.deleted.length, 1, 'only the truly unreferenced file may be deleted')
    const survivingName = pass2.deleted[0] === name1 ? name2 : name1
    const survivingKey = survivingName === name1 ? key1 : key2
    assert.equal(store.objects.has(survivingKey), true, 'concurrently re-uploaded CAS asset must NEVER be deleted')
    const remainingCandidates = await sql.query<{ name: string }>('SELECT name FROM gc_candidates')
    assert.deepEqual(remainingCandidates, [], 'resurrected asset must be cleared from gc_candidates')
  } finally {
    await sql.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('B2: liveAssetNamesAsync extracts assets from delta-encoded page_revisions (body & doc_json) and banner_gallery / JSON image record_banners', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-b2-delta-'))
  const sql = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  try {
    // Shared 4-char prefix "abcd" AND shared "/api/db/file/" + ".png" so fast-diff folds both prefix and suffix!
    const h1 = `abcd${'1'.repeat(60)}.png`
    const h2 = `abcd${'2'.repeat(60)}.png`
    const docHash = `eeee${'9'.repeat(60)}.png`
    const bannerGalleryHash = `ffff${'7'.repeat(60)}.jpg`
    const recordBannerHash = `dddd${'5'.repeat(60)}.webp`

    const v1Body = `Intro\n![img](/api/db/file/${h1})\nFooter`
    const v1Doc = JSON.stringify({
      type: 'doc',
      content: [{ type: 'image', attrs: { src: `/api/db/file/${h1}` } }],
    })
    // v2Body replaces only the 60 middle chars of h1 with '2'.repeat(60) — prefix "/api/db/file/abcd" & suffix ".png" folded!
    const prefixLen = v1Body.indexOf('1'.repeat(60))
    const suffixLen = v1Body.length - prefixLen - 60
    const v2BodyDiff = JSON.stringify([prefixLen, -60, '2'.repeat(60), suffixLen])

    // v2Doc replaces h1 with docHash via compact diff (no "/api/" literal in the JSON diff array!)
    const docPrefixLen = v1Doc.indexOf(h1)
    const docSuffixLen = v1Doc.length - docPrefixLen - h1.length
    const v2DocDiff = JSON.stringify([docPrefixLen, -h1.length, docHash, docSuffixLen])

    await sql.execute(
      `INSERT INTO page_revisions (record_id, version, op, body, body_encoding, doc_json, doc_encoding, created_at, updated_at)
       VALUES ('p-hist', 1, 'create', ?, 'full', ?, 'full', 1000, 1000)`,
      [v1Body, v1Doc],
    )
    await sql.execute(
      `INSERT INTO page_revisions (record_id, version, op, body, body_encoding, doc_json, doc_encoding, created_at, updated_at)
       VALUES ('p-hist', 2, 'content', ?, 'diff', ?, 'diff', 2000, 2000)`,
      [v2BodyDiff, v2DocDiff],
    )
    // v3 removes the images completely — h1, h2, docHash are ONLY reachable in v1/v2 history!
    await sql.execute(
      `INSERT INTO page_revisions (record_id, version, op, body, body_encoding, doc_json, doc_encoding, created_at, updated_at)
       VALUES ('p-hist', 3, 'content', 'clean text', 'full', '{"type":"doc","content":[]}', 'full', 3000, 3000)`,
    )

    // banner_gallery custom uploaded image (JSON payload)
    await sql.execute(
      `INSERT INTO banner_gallery (id, kind, style, title, html, created_at)
       VALUES ('custom-1', 'image', 'mine', 'My Banner', ?, 1000)`,
      [JSON.stringify({ url: `/api/db/file/${bannerGalleryHash}`, positionY: 50 })],
    )

    // record_banners image banner (JSON payload)
    await sql.execute(
      `INSERT INTO record_banners (collection, record_id, kind, html)
       VALUES ('/pages', 'p-hist', 'image', ?)`,
      [JSON.stringify({ url: `/api/db/file/${recordBannerHash}`, positionY: 40 })],
    )

    const live = await liveAssetNamesAsync(sql)
    assert.equal(live.has(h1), true, 'v1 full revision asset must be live')
    assert.equal(live.has(h2), true, 'v2 prefix/suffix-folded diff body asset must be live')
    assert.equal(live.has(docHash), true, 'v2 diff doc_json asset must be live')
    assert.equal(live.has(bannerGalleryHash), true, 'banner_gallery custom image must be live')
    assert.equal(live.has(recordBannerHash), true, 'record_banners JSON image must be live')
  } finally {
    await sql.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('PG mode: liveAssetNamesAsync and gcCasAssetsAsync scan all ws_% and public schemas (excluding %_events) and detect concurrent writes via pg_stat_database fingerprint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-pg-cross-schema-'))
  const wsADriver = new SqliteAsyncDriver({ path: join(root, 'ws_a.sqlite') })
  const wsBDriver = new SqliteAsyncDriver({ path: join(root, 'ws_b.sqlite') })
  const publicDriver = new SqliteAsyncDriver({ path: join(root, 'public.sqlite') })

  try {
    const assetA = hashedAssetName(Buffer.from('pg-ws-a'), 'a.png')
    const assetBEditor = hashedAssetName(Buffer.from('pg-ws-b-editor'), 'b1.png')
    const assetBChannel = hashedAssetName(Buffer.from('pg-ws-b-channel'), 'b2.png')
    const assetPublic = hashedAssetName(Buffer.from('pg-public'), 'pub.png')
    const orphan1 = hashedAssetName(Buffer.from('pg-orphan-1'), 'o1.png')
    const orphan2Reup = hashedAssetName(Buffer.from('pg-orphan-2-reup'), 'o2.png')

    await writeEditorContentAsync(wsADriver, '/pages', 'pa1', `![a](/api/db/file/${assetA})`)
    await writeEditorContentAsync(wsBDriver, '/pages', 'pb1', `![b](/api/db/file/${assetBEditor})`)
    await wsBDriver.execute(
      `INSERT INTO channel_messages (id, channel_id, seq, sender_type, sender_id, text, attachments_json, created_at)
       VALUES ('m1', 'ch1', 1, 'user', 'u1', ?, '[]', 1000)`,
      [`see ![ch](/api/db/file/${assetBChannel})`],
    )
    await publicDriver.execute(
      `INSERT INTO content_refs (collection, record_id, name, source) VALUES ('/pages', 'p0', ?, 'body')`,
      [assetPublic],
    )

    const schemaDrivers: Record<string, SqliteAsyncDriver> = {
      ws_a: wsADriver,
      ws_b: wsBDriver,
      public: publicDriver,
    }
    let pgXactCommit = 10
    let pgTupInserted = 5

    // Minimal simulated PG SqlDriverPort wrapping wsADriver with pg_catalog.* & cross-schema qualified query routing
    const pgDriver: SqlDriverPort = {
      driver: 'postgres',
      dialect: 'postgres',
      isDistributed: true,
      async query<T>(sql: string, params?: readonly unknown[]): Promise<T[]> {
        if (sql.includes('pg_catalog.pg_attribute')) {
          const schema = String(params?.[0] ?? '')
          const table = String(params?.[1] ?? '')
          const sdrv = schemaDrivers[schema]
          if (!sdrv) return []
          const rows = await sdrv.query<{ name: string }>(`PRAGMA table_info(${table})`)
          return rows.map((r) => ({ name: r.name })) as T[]
        }
        if (sql.includes('pg_catalog.pg_namespace')) {
          return [{ nspname: 'public' }, { nspname: 'ws_a' }, { nspname: 'ws_b' }] as T[]
        }
        if (sql.includes('pg_catalog.pg_tables')) {
          const schema = String(params?.[0] ?? '')
          const sdrv = schemaDrivers[schema]
          if (!sdrv) return []
          return sdrv.query<T>(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
        }
        if (sql.includes('pg_catalog.pg_stat_database')) {
          return [{ xacts: pgXactCommit, tups: pgTupInserted }] as T[]
        }
        const qMatch = /FROM\s+"([^"]+)"\."([^"]+)"/.exec(sql)
        if (qMatch && qMatch[1] && schemaDrivers[qMatch[1]]) {
          const rewritten = sql.replace(`"${qMatch[1]}"."${qMatch[2]}"`, qMatch[2]!)
          return schemaDrivers[qMatch[1]]!.query<T>(rewritten, params)
        }
        return wsADriver.query<T>(sql, params)
      },
      async queryOne<T>(sql: string, params?: readonly unknown[]): Promise<T | null> {
        const rows = await pgDriver.query<T>(sql, params)
        return rows[0] ?? null
      },
      execute: (sql, params) => wsADriver.execute(sql, params),
      execRaw: (sql) => wsADriver.execRaw(sql.replace(/\bBIGINT\b/gi, 'INTEGER')),
      transaction: (fn) => wsADriver.transaction(fn),
      forWorkspace: () => pgDriver,
      forEvents: () => pgDriver,
      hasWorkspace: async () => true,
      dropWorkspace: async () => undefined,
      healthCheck: () => wsADriver.healthCheck(),
      close: async () => undefined,
    }

    // 1. liveAssetNamesAsync from ws_a PG driver protects ws_a, ws_b (editor + channel_messages), and public assets
    const live = await liveAssetNamesAsync(pgDriver)
    assert.equal(live.has(assetA), true)
    assert.equal(live.has(assetBEditor), true)
    assert.equal(live.has(assetBChannel), true)
    assert.equal(live.has(assetPublic), true)

    // 2. S3 GC from ws_a protects other PG schemas AND detects concurrent write via pg_stat_database during delete loop
    const s3 = createMockS3BlobStore()
    const now = Date.now()
    for (const name of [assetA, assetBEditor, assetBChannel, assetPublic, orphan1, orphan2Reup]) {
      s3.objects.set(`hash/${hashedAssetRel(name).replace(/\\/g, '/')}`, { data: Buffer.from(name), updatedAt: now })
    }
    const pass1 = await gcCasAssetsAsync({ sql: pgDriver, blob: s3.blob, now, fuseMin: 99 })
    assert.deepEqual([...pass1.pending].sort(), [orphan1, orphan2Reup].sort())

    // Simulate concurrent upload into ws_b while deleting the first doomed orphan
    const origDelete = s3.blob.delete.bind(s3.blob)
    let triggered = false
    const raceBlob: BlobStorePort = {
      ...s3.blob,
      async delete(key, opts) {
        const res = await origDelete(key, opts)
        if (!triggered) {
          triggered = true
          const survivor = key.endsWith(orphan1) ? orphan2Reup : orphan1
          await writeEditorContentAsync(wsBDriver, '/pages', 'pb-new', `![reup](/api/db/file/${survivor})`)
          pgXactCommit += 1
          pgTupInserted += 1
        }
        return res
      },
    }

    const pass2 = await gcCasAssetsAsync({
      sql: pgDriver,
      blob: raceBlob,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })
    assert.equal(triggered, true)
    assert.equal(pass2.deleted.length, 1, 'concurrently re-uploaded asset in ws_b must be spared via pg_stat_database fingerprint')
    for (const liveName of [assetA, assetBEditor, assetBChannel, assetPublic]) {
      assert.equal(s3.objects.has(`hash/${hashedAssetRel(liveName).replace(/\\/g, '/')}`), true)
    }
  } finally {
    await wsADriver.close()
    await wsBDriver.close()
    await publicDriver.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('gcCasAssetsAsync skips channel-uploads, artifacts, skills, and plugins namespaces on distributed BlobStorePort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-blob-ns-guard-'))
  const sql = new SqliteAsyncDriver({ path: join(root, 'biu.sqlite') })
  const store = createMockS3BlobStore()
  const now = Date.now()
  const stale = now - ASSET_GC_GRACE_MS - 60_000
  try {
    store.objects.set('name/orphan.json', { data: Buffer.from('{}'), updatedAt: stale })
    store.objects.set('channel-uploads/ch_1/shot.png', { data: Buffer.from('img'), updatedAt: stale })
    store.objects.set('artifacts/sess_1/clip.png', { data: Buffer.from('img'), updatedAt: stale })
    store.objects.set('skills/ws_1/demo.md', { data: Buffer.from('md'), updatedAt: stale })
    store.objects.set('plugins/p1/index.json', { data: Buffer.from('{}'), updatedAt: stale })

    const pass1 = await gcCasAssetsAsync({ sql, assetsDir: join(root, 'pod-local-assets'), blob: store.blob, now, fuseMin: 99 })
    assert.deepEqual(pass1.pending, ['orphan.json'])

    const pass2 = await gcCasAssetsAsync({
      sql,
      assetsDir: join(root, 'pod-local-assets'),
      blob: store.blob,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })
    assert.deepEqual(pass2.deleted, ['orphan.json'])
    assert.equal(store.objects.has('name/orphan.json'), false)
    assert.equal(store.objects.has('channel-uploads/ch_1/shot.png'), true)
    assert.equal(store.objects.has('artifacts/sess_1/clip.png'), true)
    assert.equal(store.objects.has('skills/ws_1/demo.md'), true)
    assert.equal(store.objects.has('plugins/p1/index.json'), true)
  } finally {
    await sql.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('liveAssetNamesAsync scans skill markdown files and plugin READMEs asynchronously without failing on non-files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-async-skills-plugins-'))
  const dataDir = join(root, '.biu')
  const skillDir = join(dataDir, 'skill')
  const pluginDevDir = join(root, '.plugin-dev', 'demo-dev')
  const pluginDir = join(root, '.plugin', 'demo-prod')
  mkdirSync(skillDir, { recursive: true })
  mkdirSync(join(skillDir, 'nested.md'), { recursive: true }) // directory with .md suffix must be skipped
  mkdirSync(pluginDevDir, { recursive: true })
  mkdirSync(pluginDir, { recursive: true })

  const skillAsset = hashedAssetName(Buffer.from('skill-img'), 'skill.png')
  const devPluginAsset = hashedAssetName(Buffer.from('dev-plugin-img'), 'dev.png')
  const prodPluginAsset = hashedAssetName(Buffer.from('prod-plugin-img'), 'prod.png')

  writeFileSync(
    join(skillDir, 'guide.md'),
    `---\nname: guide\n---\nSee ![skill](/api/db/file/${skillAsset})\n`,
  )
  writeFileSync(join(skillDir, 'ignored.txt'), `/api/db/file/ignored.png`)
  writeFileSync(join(pluginDevDir, 'README.md'), `Dev ![dev](/api/db/file/${devPluginAsset})`)
  writeFileSync(join(pluginDir, 'README.md'), `Prod ![prod](/api/db/file/${prodPluginAsset})`)
  writeFileSync(join(root, '.plugin', 'stray-file.txt'), 'not a plugin directory')

  const sql = new SqliteAsyncDriver({ path: join(dataDir, 'biu.sqlite') })
  try {
    const live = await liveAssetNamesAsync(sql, { dataDir, workspace: root })
    assert.equal(live.has(skillAsset), true, 'skill markdown asset must be preserved')
    assert.equal(live.has(devPluginAsset), true, '.plugin-dev README asset must be preserved')
    assert.equal(live.has(prodPluginAsset), true, '.plugin README asset must be preserved')
    assert.equal(live.has('ignored.png'), false, 'non-.md file in skill/ must be ignored')
  } finally {
    await sql.close()
    rmSync(root, { recursive: true, force: true })
  }
})
