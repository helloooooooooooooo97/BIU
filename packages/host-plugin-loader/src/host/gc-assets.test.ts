import { test } from 'vitest'
import assert from 'node:assert/strict'
import { mkdirSync, utimesSync, writeFileSync, existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openAndMigrateBiu } from './biu-migrate.ts'
import { listCasAssetFiles, listDocAssetFiles } from './adopt-cas-assets.ts'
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
import type { BlobObjectMeta, BlobSignedTicket, BlobStorePort } from './ports.ts'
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
