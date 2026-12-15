/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Pool } from 'pg'
import type { BlobStorePort } from '@biu/host-runtime/ports'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import {
  assetNoticeFilesAsync,
  listWorkspaceGcCandidatesAsync,
  previewWorkspaceAssetGc,
  purgeLegacyAssetGcNoticesAsync,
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

test('asset notice files are cards, not summary text', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE attachments (name TEXT PRIMARY KEY, mime TEXT NOT NULL)`)
  db.prepare('INSERT INTO attachments (name, mime) VALUES (?, ?)').run('cover.png', 'image/png')
  const sql = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })
  const files = await assetNoticeFilesAsync(sql, ['cover.png', 'notes.pdf'])
  assert.deepEqual(files, [
    { name: 'cover.png', href: '/api/db/file/cover.png', image: true },
    { name: 'notes.pdf', href: '/api/db/file/notes.pdf', image: false },
  ])
  await sql.close()
  db.close()
})

test('runWorkspaceAssetGc forwards blob to gcCasAssetsAsync when available and falls back to gcCasAssets', async () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE attachments (name TEXT PRIMARY KEY, mime TEXT NOT NULL)`)
  const sql = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })
  const blob = createStubBlob()
  const asyncCalls: GcCasAssetsOpts[] = []
  const syncCalls: GcCasAssetsOpts[] = []
  const pushed: Array<{ sourceKey: string; title: string }> = []

  const resAsync = await runWorkspaceAssetGc(
    {
      sql,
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
      sql,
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
  await sql.close()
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
  const sql = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })

  const pushed: Array<{ sourceKey: string; title: string }> = []
  const res = await runWorkspaceAssetGc(
    {
      sql,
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
  assert.equal(await purgeLegacyAssetGcNoticesAsync(sql), 0)
  await sql.close()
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
  const sql = new SqliteAsyncDriver({ db, path: ':memory:', ownsDb: false })

  const s3Blob: BlobStorePort = {
    ...createStubBlob(),
    driver: 's3',
    list: async () => [orphanKey],
  }

  const preview = await previewWorkspaceAssetGc(
    {
      sql,
      assetsDir: '/nonexistent/pod/assets',
      sqlitePath: ':memory:',
      blob: s3Blob,
    },
    { now: now + ASSET_GC_CANDIDATE_MS + 1000 },
  )
  assert.equal(preview.files, 1)
  assert.deepEqual(preview.doomed, [orphanName])
  await sql.close()
  db.close()
})

const DOCKER_ENV = {
  ...process.env,
  PATH: `${process.env.PATH ?? ''}:/usr/local/bin:/opt/homebrew/bin`,
}

function resolveDockerBin(): string | null {
  if (process.env.BIU_SKIP_DOCKER_E2E === '1') return null
  for (const bin of ['/usr/local/bin/docker', 'docker']) {
    try {
      execFileSync(bin, ['info', '--format', '{{.ServerVersion}}'], {
        env: DOCKER_ENV,
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 5_000,
      })
      return bin
    } catch {
      /* try next */
    }
  }
  return null
}

async function waitForPostgres(pgUrl: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    const pool = new Pool({ connectionString: pgUrl, max: 1, connectionTimeoutMillis: 2_000 })
    try {
      await pool.query('SELECT 1 AS ok')
      await pool.end()
      return
    } catch (err) {
      lastErr = err
      await pool.end().catch(() => undefined)
      await new Promise((r) => setTimeout(r, 200))
    }
  }
  throw new Error(`PostgreSQL did not become ready within ${timeoutMs}ms: ${String(lastErr)}`)
}

test('runWorkspaceAssetGc & previewWorkspaceAssetGc run natively async via SqliteAsyncDriver + BlobStorePort and protect skills/plugins namespaces', async () => {
  const { hashedAssetName, hashedAssetRel } = await import('@biu/host-storage/cas')
  const { ASSET_GC_CANDIDATE_MS } = await import('@biu/host-storage/gc')
  const dir = mkdtempSync(join(tmpdir(), 'biu-gc-sqlite-async-'))
  const driver = new SqliteAsyncDriver({ path: join(dir, 'biu.sqlite') })
  try {
    const liveName = hashedAssetName(Buffer.from('live-asset-sqlite'), 'live.png')
    const orphanName = hashedAssetName(Buffer.from('orphan-asset-sqlite'), 'orphan.png')
    const liveKey = `hash/${hashedAssetRel(liveName).replace(/\\/g, '/')}`
    const orphanKey = `hash/${hashedAssetRel(orphanName).replace(/\\/g, '/')}`
    const objects = new Map<string, Buffer>([
      [liveKey, Buffer.from('live-asset-sqlite')],
      [orphanKey, Buffer.from('orphan-asset-sqlite')],
      ['skills/ws-1/demo.md', Buffer.from('# skill')],
      ['plugins/demo/index.json', Buffer.from('{}')],
    ])
    const s3Blob: BlobStorePort = {
      ...createStubBlob(),
      driver: 's3',
      list: async () => [...objects.keys()].sort(),
      delete: async (k) => objects.delete(k),
    }

    await driver.execute('INSERT INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)', [
      '/pages',
      'p1',
      liveName,
      'content',
    ])
    await driver.execute(
      'INSERT INTO attachments (name, etag, mime, bytes, kind, storage, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [liveName, 'etag-1', 'image/png', 17, 'asset', 'hash', 1],
    )
    const cards = await assetNoticeFilesAsync(driver, [liveName])
    assert.equal(cards[0]?.image, true)

    const t0 = 1_700_000_000_000
    // Pass 1 marks orphan as pending candidate
    const firstRun = await runWorkspaceAssetGc({ sql: driver, assetsDir: '/unused', blob: s3Blob }, { now: t0 })
    assert.deepEqual(firstRun.deleted, [])
    assert.deepEqual(firstRun.pending, [orphanName])
    assert.equal((await listWorkspaceGcCandidatesAsync({ sql: driver, assetsDir: '/unused' })).length, 1)

    // Pass 2 after candidate window deletes ONLY orphan; live asset + skills/ + plugins/ remain untouched!
    const t1 = t0 + ASSET_GC_CANDIDATE_MS + 5_000
    const preview = await previewWorkspaceAssetGc({ sql: driver, assetsDir: '/unused', blob: s3Blob }, { now: t1 })
    assert.deepEqual(preview.doomed, [orphanName])
    const secondRun = await runWorkspaceAssetGc({ sql: driver, assetsDir: '/unused', blob: s3Blob }, { now: t1 })
    assert.deepEqual(secondRun.deleted, [orphanName])
    assert.equal(objects.has(orphanKey), false)
    assert.equal(objects.has(liveKey), true)
    assert.equal(objects.has('skills/ws-1/demo.md'), true)
    assert.equal(objects.has('plugins/demo/index.json'), true)
  } finally {
    await driver.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

const dockerBin = resolveDockerBin()

test.skipIf(!dockerBin)(
  'runWorkspaceAssetGc runs natively async on PostgreSQL 16 + S3 BlobStorePort across workspace schemas without sync DatabaseSync',
  async () => {
    const { hashedAssetName, hashedAssetRel } = await import('@biu/host-storage/cas')
    const { ASSET_GC_CANDIDATE_MS } = await import('@biu/host-storage/gc')
    const containerId = execFileSync(
      dockerBin!,
      [
        'run',
        '-d',
        '--rm',
        '-e',
        'POSTGRES_USER=biu',
        '-e',
        'POSTGRES_PASSWORD=biu',
        '-e',
        'POSTGRES_DB=biu_asset_gc_test',
        '-p',
        '127.0.0.1::5432',
        'postgres:16-alpine',
      ],
      { env: DOCKER_ENV, encoding: 'utf8', timeout: 20_000 },
    ).trim()
    try {
      const portOut = execFileSync(dockerBin!, ['port', containerId, '5432/tcp'], {
        env: DOCKER_ENV,
        encoding: 'utf8',
        timeout: 5_000,
      }).trim()
      const port = Number(/:(\d+)\s*$/.exec(portOut.split(/\r?\n/)[0] ?? '')?.[1] ?? 0)
      const pgUrl = `postgres://biu:biu@127.0.0.1:${port}/biu_asset_gc_test`
      await waitForPostgres(pgUrl)

      const pgDriver = new PostgresSqlDriver(pgUrl, { max: 4 })
      try {
        const wsSql = pgDriver.forWorkspace('ws-gc-1')
        const liveName = hashedAssetName(Buffer.from('live-asset-pg'), 'live.png')
        const orphanName = hashedAssetName(Buffer.from('orphan-asset-pg'), 'orphan.png')
        const liveKey = `hash/${hashedAssetRel(liveName).replace(/\\/g, '/')}`
        const orphanKey = `hash/${hashedAssetRel(orphanName).replace(/\\/g, '/')}`
        const objects = new Map<string, Buffer>([
          [liveKey, Buffer.from('live-asset-pg')],
          [orphanKey, Buffer.from('orphan-asset-pg')],
          ['skills/ws-gc-1/helper.md', Buffer.from('# skill')],
          ['plugins/cloud-demo/index.json', Buffer.from('{}')],
        ])
        const s3Blob: BlobStorePort = {
          ...createStubBlob(),
          driver: 's3',
          list: async () => [...objects.keys()].sort(),
          delete: async (k) => objects.delete(k),
        }

        // Reference liveName inside ws-gc-1 schema (not public!)
        await wsSql.execute('INSERT INTO content_refs (collection, record_id, name, source) VALUES (?, ?, ?, ?)', [
          '/pages',
          'pg-1',
          liveName,
          'content',
        ])

        const t0 = 1_700_000_000_000
        const pass1 = await runWorkspaceAssetGc(
          { sql: pgDriver, workspaceId: 'ws-gc-1', assetsDir: '/unused', blob: s3Blob },
          { now: t0 },
        )
        assert.deepEqual(pass1.deleted, [])
        assert.deepEqual(pass1.pending, [orphanName])

        const t1 = t0 + ASSET_GC_CANDIDATE_MS + 5_000
        const pass2 = await runWorkspaceAssetGc(
          { sql: pgDriver, workspaceId: 'ws-gc-1', assetsDir: '/unused', blob: s3Blob },
          { now: t1 },
        )
        assert.deepEqual(pass2.deleted, [orphanName])
        assert.equal(objects.has(orphanKey), false)
        assert.equal(objects.has(liveKey), true)
        assert.equal(objects.has('skills/ws-gc-1/helper.md'), true)
        assert.equal(objects.has('plugins/cloud-demo/index.json'), true)
      } finally {
        await pgDriver.close()
      }
    } finally {
      try {
        execFileSync(dockerBin!, ['rm', '-f', containerId], { env: DOCKER_ENV, stdio: 'ignore', timeout: 10_000 })
      } catch {
        /* ignore */
      }
    }
  },
  60_000,
)
