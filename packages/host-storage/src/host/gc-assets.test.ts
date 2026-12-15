import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { listCasAssetFiles, listDocAssetFiles } from './asset-cas.ts'
import { hashedAssetName, hashedAssetRel } from './asset-cas.ts'
import {
  ASSET_GC_CANDIDATE_MS,
  ASSET_GC_GRACE_MS,
  gcCasAssets,
  gcCasAssetsAsync,
  liveAssetNames,
  previewGcCasAssets,
  previewGcCasAssetsAsync,
} from './gc-assets.ts'
import type { BlobObjectMeta, BlobSignedTicket, BlobStorePort } from '@biu/host-runtime/ports'
import { writeEditorContent } from './editor-content.ts'

test('orphan files wait out the candidate window even after grace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-g12-'))
  const assetsDir = join(root, 'assets')
  const nameDir = join(assetsDir, 'name')
  mkdirSync(nameDir, { recursive: true })
  mkdirSync(join(assetsDir, 'hash'), { recursive: true })
  writeFileSync(join(nameDir, 'orphan.json'), '{}')
  const stale = Date.now() / 1000 - 2 * 24 * 60 * 60
  utimesSync(join(nameDir, 'orphan.json'), stale, stale)
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
  const now = Date.now()
  await gcCasAssets({ db, assetsDir, now, fuseMin: 99 })
  assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
  const first = (
    db.prepare('SELECT first_seen FROM gc_candidates WHERE name = ?').get('orphan.json') as { first_seen: number }
  ).first_seen
  await gcCasAssets({ db, assetsDir, now: first + ASSET_GC_CANDIDATE_MS - 1000, fuseMin: 99 })
  assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
  await gcCasAssets({ db, assetsDir, now: first + ASSET_GC_CANDIDATE_MS + 1, fuseMin: 99 })
  assert.equal(existsSync(join(nameDir, 'orphan.json')), false)
  db.close()
})

test('html fence images stay live from editor body without htmlFieldAssets', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gc-g10-'))
  const db = openAndMigrateBiu(join(dir, 'biu.sqlite'))
  writeEditorContent(
    db,
    '/pages',
    'p1',
    `:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34}
<img src="/api/db/file/hero.png">
:::
`,
  )
  assert.equal(liveAssetNames(db).has('hero.png'), true)
  db.close()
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
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
  const now = Date.now()
  await gcCasAssets({ db, assetsDir, now, fuseMin: 99 })
  const preview = previewGcCasAssets({ db, assetsDir, now: now + ASSET_GC_CANDIDATE_MS + 1, fuseMin: 99 })
  assert.equal(preview.doomed.includes('orphan.json'), true)
  assert.equal(existsSync(join(nameDir, 'orphan.json')), true)
  db.close()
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

  const rawDb = openAndMigrateBiu(join(root, 'biu.sqlite'))
  writeEditorContent(rawDb, '/pages', 'p-live', '[live](/api/db/file/live.json)')
  const execLog: string[] = []
  let candidateDeleteRuns = 0
  const trackedDb = new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === 'exec') {
        return (sql: string) => {
          execLog.push(sql)
          return target.exec(sql)
        }
      }
      if (prop === 'prepare') {
        return (sql: string) => {
          const stmt = target.prepare(sql)
          if (sql.includes('DELETE FROM gc_candidates')) {
            return new Proxy(stmt, {
              get(sTarget, sProp, sReceiver) {
                if (sProp === 'run') {
                  return (...args: unknown[]) => {
                    candidateDeleteRuns += 1
                    return sTarget.run(...(args as Parameters<typeof sTarget.run>))
                  }
                }
                const val = Reflect.get(sTarget, sProp, sReceiver)
                return typeof val === 'function' ? val.bind(sTarget) : val
              },
            })
          }
          return stmt
        }
      }
      const val = Reflect.get(target, prop, receiver)
      return typeof val === 'function' ? val.bind(target) : val
    },
  })

  try {
    const now = Date.now()
    await gcCasAssets({ db: trackedDb, assetsDir, now, fuseMin: 99 })
    assert.ok(execLog.includes('BEGIN IMMEDIATE'), 'gc_candidates writes must be wrapped in BEGIN IMMEDIATE')
    assert.ok(execLog.includes('COMMIT'), 'gc_candidates transaction must commit')
    assert.equal(candidateDeleteRuns, 0, 'live files not in gc_candidates must not issue DELETE writes')
  } finally {
    rawDb.close()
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
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
  const store = createMockS3BlobStore()

  try {
    const now = Date.now()
    const liveBuf = Buffer.from('live-s3-cas-payload')
    const liveName = hashedAssetName(liveBuf, 'live.png')
    const liveKey = `hash/${hashedAssetRel(liveName).replace(/\\/g, '/')}`
    store.objects.set(liveKey, { data: liveBuf, updatedAt: now })
    writeEditorContent(db, '/pages', 'p1', `![live](/api/db/file/${liveName})`)

    const orphanCasBuf = Buffer.from('orphan-s3-cas-payload')
    const orphanCasName = hashedAssetName(orphanCasBuf, 'orphan.png')
    const orphanCasKey = hashedAssetRel(orphanCasName).replace(/\\/g, '/')
    store.objects.set(orphanCasKey, { data: orphanCasBuf, updatedAt: now })

    const staleDocTime = now - ASSET_GC_GRACE_MS - 60_000
    store.objects.set('name/stale-doc.json', { data: Buffer.from('{}'), updatedAt: staleDocTime })
    store.objects.set('name/fresh-doc.json', { data: Buffer.from('{}'), updatedAt: now })

    // No assetsDir passed at all — proves zero dependency on local `.biu/assets` filesystem
    const pass1 = await gcCasAssetsAsync({ db, blob: store.blob, now, fuseMin: 99 })
    assert.deepEqual(pass1.deleted, [])
    assert.equal(pass1.fused, false)
    assert.ok(pass1.pending.includes(orphanCasName))
    assert.ok(pass1.pending.includes('stale-doc.json'))
    assert.ok(!pass1.pending.includes('fresh-doc.json'), 'fresh doc blob must respect grace window')
    assert.ok(!pass1.pending.includes(liveName), 'live CAS blob must never be marked pending')

    // Preview via async blob-aware preview
    const preview = await previewGcCasAssetsAsync({
      db,
      blob: store.blob,
      now: now + ASSET_GC_CANDIDATE_MS + 1,
      fuseMin: 99,
    })
    assert.equal(preview.files, 4)
    assert.deepEqual(preview.doomed, [orphanCasName, 'stale-doc.json'].sort())
    assert.equal(store.deletedKeys.length, 0, 'preview must not delete blobs')

    // Second pass after candidate window deletes only expired orphans via blob.delete()
    const pass2 = await gcCasAssets({
      db,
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
    db.close()
  }
})

test('gcCasAssetsAsync honors fuse threshold when deleting from BlobStorePort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-blob-fuse-'))
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
  const store = createMockS3BlobStore()

  try {
    const now = Date.now()
    for (let i = 0; i < 4; i++) {
      const buf = Buffer.from(`orphan-${i}`)
      const name = hashedAssetName(buf, `o${i}.png`)
      store.objects.set(hashedAssetRel(name).replace(/\\/g, '/'), { data: buf, updatedAt: now })
    }
    await gcCasAssetsAsync({ db, blob: store.blob, now, fuseMin: 4, fuseRatio: 0.2 })
    const res = await gcCasAssetsAsync({
      db,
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
    db.close()
  }
})

test('B1(a): cross-shard GC from global DB or single workspace shard protects live assets across ALL workspace shards (local FS & S3)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-b1-shards-'))
  const assetsDir = join(root, 'assets')
  const hashDir = join(assetsDir, 'hash')
  mkdirSync(hashDir, { recursive: true })
  mkdirSync(join(root, 'workspaces', 'ws_a'), { recursive: true })
  mkdirSync(join(root, 'workspaces', 'ws_b'), { recursive: true })

  const globalDb = openAndMigrateBiu(join(root, 'biu.sqlite'))
  const shardADb = openAndMigrateBiu(join(root, 'workspaces', 'ws_a', 'biu.sqlite'))
  const shardBDb = openAndMigrateBiu(join(root, 'workspaces', 'ws_b', 'biu.sqlite'))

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
  writeEditorContent(shardADb, '/pages', 'pa1', `![a](/api/db/file/${assetAName})`)
  writeEditorContent(shardBDb, '/pages', 'pb1', `![b](/api/db/file/${assetBName})`)

  try {
    const now = Date.now()
    // 1. Timer/startup GC running against empty global control-plane DB must protect BOTH ws_a and ws_b assets
    const globalPass1 = await gcCasAssetsAsync({ db: globalDb, assetsDir, dataDir: root, now, fuseMin: 99 })
    assert.deepEqual(globalPass1.pending, [orphanName])
    const globalPass2 = await gcCasAssetsAsync({
      db: globalDb,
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

    const wsAPass1 = await gcCasAssetsAsync({ db: shardADb, blob: s3.blob, now, fuseMin: 99 })
    assert.deepEqual(wsAPass1.pending, [orphanName])
    const wsAPass2 = await gcCasAssetsAsync({
      db: shardADb,
      blob: s3.blob,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })
    assert.deepEqual(wsAPass2.deleted, [orphanName])
    assert.equal(s3.objects.has(hashedAssetRel(assetBName).replace(/\\/g, '/')), true, 'ws_b S3 asset must survive ws_a GC')
  } finally {
    shardBDb.close()
    shardADb.close()
    globalDb.close()
  }
})

test('B1(b): gcCasAssetsAsync re-checks live references before deleting each doomed file to prevent concurrent CAS re-upload TOCTOU', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-b1-toctou-'))
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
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
    await gcCasAssetsAsync({ db, blob: store.blob, now, fuseMin: 99 })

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
          writeEditorContent(db, '/pages', 'new-page', `![reup](/api/db/file/${resurrectedName})`)
        }
        return res
      },
    }

    const pass2 = await gcCasAssetsAsync({
      db,
      blob: raceBlob,
      now: now + ASSET_GC_CANDIDATE_MS + 1000,
      fuseMin: 99,
    })

    assert.equal(triggeredConcurrentReupload, true)
    assert.equal(pass2.deleted.length, 1, 'only the truly unreferenced file may be deleted')
    const survivingName = pass2.deleted[0] === name1 ? name2 : name1
    const survivingKey = survivingName === name1 ? key1 : key2
    assert.equal(store.objects.has(survivingKey), true, 'concurrently re-uploaded CAS asset must NEVER be deleted')
    const remainingCandidates = db.prepare('SELECT name FROM gc_candidates').all() as Array<{ name: string }>
    assert.deepEqual(remainingCandidates, [], 'resurrected asset must be cleared from gc_candidates')
  } finally {
    db.close()
  }
})

test('B2: liveAssetNames extracts assets from delta-encoded page_revisions (body & doc_json) and banner_gallery / JSON image record_banners', () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-b2-delta-'))
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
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

    db.prepare(
      `INSERT INTO page_revisions (record_id, version, op, body, body_encoding, doc_json, doc_encoding, created_at, updated_at)
       VALUES ('p-hist', 1, 'create', ?, 'full', ?, 'full', 1000, 1000)`,
    ).run(v1Body, v1Doc)
    db.prepare(
      `INSERT INTO page_revisions (record_id, version, op, body, body_encoding, doc_json, doc_encoding, created_at, updated_at)
       VALUES ('p-hist', 2, 'content', ?, 'diff', ?, 'diff', 2000, 2000)`,
    ).run(v2BodyDiff, v2DocDiff)
    // v3 removes the images completely — h1, h2, docHash are ONLY reachable in v1/v2 history!
    db.prepare(
      `INSERT INTO page_revisions (record_id, version, op, body, body_encoding, doc_json, doc_encoding, created_at, updated_at)
       VALUES ('p-hist', 3, 'content', 'clean text', 'full', '{"type":"doc","content":[]}', 'full', 3000, 3000)`,
    ).run()

    // banner_gallery custom uploaded image (JSON payload)
    db.prepare(
      `INSERT INTO banner_gallery (id, kind, style, title, html, created_at)
       VALUES ('custom-1', 'image', 'mine', 'My Banner', ?, 1000)`,
    ).run(JSON.stringify({ url: `/api/db/file/${bannerGalleryHash}`, positionY: 50 }))

    // record_banners image banner (JSON payload)
    db.prepare(
      `INSERT INTO record_banners (collection, record_id, kind, html)
       VALUES ('/pages', 'p-hist', 'image', ?)`,
    ).run(JSON.stringify({ url: `/api/db/file/${recordBannerHash}`, positionY: 40 }))

    const live = liveAssetNames(db)
    assert.equal(live.has(h1), true, 'v1 full revision asset must be live')
    assert.equal(live.has(h2), true, 'v2 prefix/suffix-folded diff body asset must be live')
    assert.equal(live.has(docHash), true, 'v2 diff doc_json asset must be live')
    assert.equal(live.has(bannerGalleryHash), true, 'banner_gallery custom image must be live')
    assert.equal(live.has(recordBannerHash), true, 'record_banners JSON image must be live')
  } finally {
    db.close()
  }
})

test('PG mode: liveAssetNames and gcCasAssetsAsync scan all ws_% and public schemas (excluding %_events) and detect concurrent writes via pg_stat_database fingerprint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-pg-cross-schema-'))
  const wsADb = openAndMigrateBiu(join(root, 'ws_a.sqlite'))
  const wsBDb = openAndMigrateBiu(join(root, 'ws_b.sqlite'))
  const publicDb = openAndMigrateBiu(join(root, 'public.sqlite'))

  try {
    const assetA = hashedAssetName(Buffer.from('pg-ws-a'), 'a.png')
    const assetBEditor = hashedAssetName(Buffer.from('pg-ws-b-editor'), 'b1.png')
    const assetBChannel = hashedAssetName(Buffer.from('pg-ws-b-channel'), 'b2.png')
    const assetPublic = hashedAssetName(Buffer.from('pg-public'), 'pub.png')
    const orphan1 = hashedAssetName(Buffer.from('pg-orphan-1'), 'o1.png')
    const orphan2Reup = hashedAssetName(Buffer.from('pg-orphan-2-reup'), 'o2.png')

    writeEditorContent(wsADb, '/pages', 'pa1', `![a](/api/db/file/${assetA})`)
    writeEditorContent(wsBDb, '/pages', 'pb1', `![b](/api/db/file/${assetBEditor})`)
    wsBDb
      .prepare(
        `INSERT INTO channel_messages (id, channel_id, seq, sender_type, sender_id, text, attachments_json, created_at)
         VALUES ('m1', 'ch1', 1, 'user', 'u1', ?, '[]', 1000)`,
      )
      .run(`see ![ch](/api/db/file/${assetBChannel})`)
    publicDb
      .prepare(`INSERT INTO content_refs (collection, record_id, name, source) VALUES ('/pages', 'p0', ?, 'body')`)
      .run(assetPublic)

    const schemaDbs: Record<string, ReturnType<typeof openAndMigrateBiu>> = {
      ws_a: wsADb,
      ws_b: wsBDb,
      public: publicDb,
    }
    let pgXactCommit = 10
    let pgTupInserted = 5

    // Minimal simulated PG handle wrapping wsADb with pg_catalog.* & cross-schema qualified query routing
    const pgDb = new Proxy(wsADb, {
      get(target, prop, receiver) {
        if (typeof prop === 'symbol') return undefined
        if (prop === 'isPostgres') return true
        if (prop === 'mainSchema') return 'ws_a'
        if (prop === 'prepare') {
          return (sql: string) => {
            if (sql.includes('pg_catalog.pg_attribute')) {
              return {
                all: (schema: string, table: string) => {
                  const sdb = schemaDbs[schema]
                  if (!sdb) return []
                  return (sdb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((r) => ({
                    name: r.name,
                  }))
                },
              }
            }
            if (sql.includes('pg_catalog.pg_namespace')) {
              const rows = [{ nspname: 'public' }, { nspname: 'ws_a' }, { nspname: 'ws_b' }]
              return { all: () => rows, get: () => rows[0], iterate: () => rows[Symbol.iterator]() }
            }
            if (sql.includes('pg_catalog.pg_tables')) {
              return {
                all: (schema: string) => {
                  const sdb = schemaDbs[schema]
                  if (!sdb) return []
                  return sdb
                    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`)
                    .all()
                },
              }
            }
            if (sql.includes('pg_catalog.pg_stat_database')) {
              return {
                get: () => ({ xacts: pgXactCommit, tups: pgTupInserted }),
              }
            }
            // Route schema-qualified `"ws_b"."table"` / `"public"."table"` queries to their corresponding shard DB
            const qMatch = /FROM\s+"([^"]+)"\."([^"]+)"/.exec(sql)
            if (qMatch && qMatch[1] && schemaDbs[qMatch[1]]) {
              const rewritten = sql.replace(`"${qMatch[1]}"."${qMatch[2]}"`, qMatch[2]!)
              return schemaDbs[qMatch[1]]!.prepare(rewritten)
            }
            return target.prepare(sql)
          }
        }
        const val = Reflect.get(target, prop, receiver)
        return typeof val === 'function' ? val.bind(target) : val
      },
    })

    // 1. liveAssetNames from ws_a PG handle protects ws_a, ws_b (editor + channel_messages), and public assets
    const live = liveAssetNames(pgDb)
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
    const pass1 = await gcCasAssetsAsync({ db: pgDb, blob: s3.blob, now, fuseMin: 99 })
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
          writeEditorContent(wsBDb, '/pages', 'pb-new', `![reup](/api/db/file/${survivor})`)
          pgXactCommit += 1
          pgTupInserted += 1
        }
        return res
      },
    }

    const pass2 = await gcCasAssetsAsync({
      db: pgDb,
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
    wsADb.close()
    wsBDb.close()
    publicDb.close()
  }
})

test('gcCasAssetsAsync skips channel-uploads, artifacts, skills, and plugins namespaces on distributed BlobStorePort', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gc-blob-ns-guard-'))
  const db = openAndMigrateBiu(join(root, 'biu.sqlite'))
  const store = createMockS3BlobStore()
  const now = Date.now()
  const stale = now - ASSET_GC_GRACE_MS - 60_000
  try {
    store.objects.set('name/orphan.json', { data: Buffer.from('{}'), updatedAt: stale })
    store.objects.set('channel-uploads/ch_1/shot.png', { data: Buffer.from('img'), updatedAt: stale })
    store.objects.set('artifacts/sess_1/clip.png', { data: Buffer.from('img'), updatedAt: stale })
    store.objects.set('skills/ws_1/demo.md', { data: Buffer.from('md'), updatedAt: stale })
    store.objects.set('plugins/p1/index.json', { data: Buffer.from('{}'), updatedAt: stale })

    const pass1 = await gcCasAssetsAsync({ db, assetsDir: join(root, 'pod-local-assets'), blob: store.blob, now, fuseMin: 99 })
    assert.deepEqual(pass1.pending, ['orphan.json'])

    const pass2 = await gcCasAssetsAsync({
      db,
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
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
})
