/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import type { BlobStorePort } from '@biu/host-plugin-loader/ports'
import { assetNoticeFiles, runWorkspaceAssetGc, type GcCasAssetsOpts } from './asset-gc-run.ts'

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
  assert.ok(pushed.some((n) => n.sourceKey === 'asset-gc:deleted'))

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
