/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import {
  assetNoticeFiles,
  previewWorkspaceAssetGc,
  purgeLegacyAssetGcNotices,
  runWorkspaceAssetGc,
  type GcCasAssetsOpts,
} from './asset-gc-run.ts'

function createStubBlob(): BlobStorePort {
  return {
    driver: 's3-test',
    put: async (key) => ({ key, size: 0 }),
    get: async () => null,
    head: async () => null,
    delete: async () => true,
    list: async () => [],
    putCas: async () => ({ hash: '', name: '', size: 0 }),
    getCas: async () => null,
    signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
    verifyAssetTicket: () => null,
    resolveDownloadUrl: (name) => `https://s3.example.test/${name}`,
  }
}

test('asset notice files are cards, not summary text', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE attachments (name TEXT PRIMARY KEY, mime TEXT NOT NULL)`)
  db.prepare('INSERT INTO attachments (name, mime) VALUES (?, ?)').run('cover.png', 'image/png')
  const files = assetNoticeFiles(db, ['cover.png', 'notes.pdf'])
  assert.deepEqual(files, [
    { name: 'cover.png', href: '/api/db/file/cover.png', image: true },
    { name: 'notes.pdf', href: '/api/db/file/notes.pdf', image: false },
  ])
  db.close()
})

test('runWorkspaceAssetGc forwards blob to gcCasAssetsAsync when available and falls back to gcCasAssets', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE attachments (name TEXT PRIMARY KEY, mime TEXT NOT NULL)`)
  const blob = createStubBlob()
  const asyncCalls: GcCasAssetsOpts[] = []
  const syncCalls: GcCasAssetsOpts[] = []
  const pushed: Array<{ sourceKey: string; title: string }> = []

  const resAsync = await runWorkspaceAssetGc(
    {
      db,
      assetsDir: '/tmp/assets',
      sqlitePath: ':memory:',
      blob,
      notices: {
        push: (n) => {
          pushed.push({ sourceKey: n.sourceKey, title: n.title })
        },
      },
    },
    {
      now: 12345,
      gcModule: {
        gcCasAssets: async (opts) => {
          syncCalls.push(opts)
          return { deleted: [], fused: false, pending: [] }
        },
        gcCasAssetsAsync: async (opts) => {
          asyncCalls.push(opts)
          return { deleted: ['orphan.png'], fused: false, pending: [] }
        },
      },
    },
  )

  assert.equal(asyncCalls.length, 1)
  assert.equal(syncCalls.length, 0)
  assert.equal(asyncCalls[0]!.blob, blob)
  assert.equal(asyncCalls[0]!.now, 12345)
  assert.deepEqual(resAsync.deleted, ['orphan.png'])
  assert.deepEqual(pushed, [], 'background asset GC must not spam user notices')

  // Fallback when gcCasAssetsAsync is not present on module
  const resFallback = await runWorkspaceAssetGc(
    {
      db,
      assetsDir: '/tmp/assets',
      sqlitePath: ':memory:',
      blob,
    },
    {
      now: 67890,
      gcModule: {
        gcCasAssets: async (opts) => {
          syncCalls.push(opts)
          return { deleted: [], fused: false, pending: [] }
        },
      },
    },
  )

  assert.equal(syncCalls.length, 1)
  assert.equal(syncCalls[0]!.blob, blob)
  assert.equal(syncCalls[0]!.now, 67890)
  assert.deepEqual(resFallback.deleted, [])
  db.close()
})

test('runWorkspaceAssetGc never pushes candidate/deleted/fuse notices and purges legacy asset-gc notices', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE attachments (name TEXT PRIMARY KEY, mime TEXT NOT NULL);
    CREATE TABLE gc_candidates (name TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);
    CREATE TABLE notices (
      id TEXT PRIMARY KEY,
      source_key TEXT NOT NULL DEFAULT ''
    );
  `)
  db.prepare('INSERT INTO gc_candidates (name, first_seen, last_seen) VALUES (?, ?, ?)').run('unused-1.png', 1000, 1000)
  db.prepare('INSERT INTO notices (id, source_key) VALUES (?, ?)').run('n-gc-cand', 'asset-gc:candidates')
  db.prepare('INSERT INTO notices (id, source_key) VALUES (?, ?)').run('n-gc-del', 'asset-gc:deleted')
  db.prepare('INSERT INTO notices (id, source_key) VALUES (?, ?)').run('n-gc-fuse', 'asset-gc:fuse')
  db.prepare('INSERT INTO notices (id, source_key) VALUES (?, ?)').run('n-keep', 'channel:mention:1')

  const pushed: Array<{ sourceKey: string; title: string }> = []
  const res = await runWorkspaceAssetGc(
    {
      db,
      assetsDir: '/tmp/assets',
      sqlitePath: ':memory:',
      notices: {
        push: (n) => {
          pushed.push({ sourceKey: n.sourceKey, title: n.title })
        },
      },
    },
    {
      now: 2000,
      gcModule: {
        gcCasAssets: async () => ({ deleted: ['old.png'], fused: true, pending: ['unused-1.png'] }),
      },
    },
  )

  assert.equal(res.candidates.length, 1)
  assert.deepEqual(pushed, [])

  const remaining = db.prepare('SELECT id, source_key FROM notices ORDER BY id').all() as Array<{
    id: string
    source_key: string
  }>
  assert.deepEqual(
    remaining.map((row) => ({ id: row.id, source_key: row.source_key })),
    [{ id: 'n-keep', source_key: 'channel:mention:1' }],
  )
  assert.equal(purgeLegacyAssetGcNotices(db), 0)
  db.close()
})

test('previewWorkspaceAssetGc lists S3/BlobStorePort objects asynchronously instead of returning 0', async () => {
  const { hashedAssetName, hashedAssetRel } = await import('@biu/host-storage/cas')
  const { ASSET_GC_CANDIDATE_MS } = await import('@biu/host-storage/gc')
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE attachments (name TEXT PRIMARY KEY, mime TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'asset');
    CREATE TABLE gc_candidates (name TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL);
  `)
  const orphanName = hashedAssetName(Buffer.from('s3-preview-orphan'), 'o.png')
  const orphanKey = `hash/${hashedAssetRel(orphanName).replace(/\\/g, '/')}`
  const now = 1_700_000_000_000
  db.prepare('INSERT INTO gc_candidates (name, first_seen, last_seen) VALUES (?, ?, ?)').run(orphanName, now, now)

  const s3Blob: BlobStorePort = {
    ...createStubBlob(),
    driver: 's3',
    list: async () => [orphanKey],
  }

  const preview = await previewWorkspaceAssetGc(
    {
      db,
      assetsDir: '/nonexistent/pod/assets',
      sqlitePath: ':memory:',
      blob: s3Blob,
    },
    { now: now + ASSET_GC_CANDIDATE_MS + 1000 },
  )
  assert.equal(preview.files, 1)
  assert.deepEqual(preview.doomed, [orphanName])
  db.close()
})
