/** @vitest-environment node */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { describe, test } from 'vitest'
import * as Y from 'yjs'
import { runWithWorkspace } from '@biu/host-runtime/data-paths'
import { SQLITE_DESKTOP_ONLY_ERROR } from '@biu/host-runtime/env'
import {
  assetsRootPath,
  biuSqlitePath,
  dataDir,
  eventsSqlitePath,
  invalidateDataDirCache,
} from '@biu/host-storage/data-dir'
import { openAndMigrateBiu, openAndMigrateEvents } from '@biu/host-drivers-local/sqlite-migrate'
import { openWorkspaceBiuForBase } from '@biu/host-drivers-local/sqlite-shards'
import { readEditorDocRecordAsync, writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { SqliteReadPool } from '@biu/host-drivers-local/sqlite-read-pool'
import {
  appendYjsUpdateAsync,
  compactYjsDocAsync,
  ensureYjsGenesisAsync,
  loadYjsDocStateAsync,
  markYjsProjectedAsync,
} from '@biu/host-storage/yjs-storage'
import { getPgPoolStatsSnapshot } from '@biu/host-storage/sql-observer'
import { safeWorkspaceDirName } from '@biu/host-storage/workspace-name'
import { YJS_DOC_FIELD, yDocToEditorDoc } from '@biu/host-storage/yjs-doc-codec'
import { PG_TYPES, PostgresSqlDriver } from './pg-driver.ts'
import { LATEST_PG_SCHEMA_VERSION, ensurePgCoreMigrations } from './pg-migrate.ts'
import { pgWorkspaceSchemaName, resolvePgSchemasForSqlitePath } from './pg-schema.ts'

const TEST_PG_URL = String(process.env.BIU_TEST_PG_URL ?? '').trim()

function listAllSqliteFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const found: string[] = []
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, ent.name)
    if (ent.isDirectory()) {
      found.push(...listAllSqliteFiles(full))
    } else if (ent.name.includes('.sqlite')) {
      found.push(full)
    }
  }
  return found
}

describe('PostgreSQL 16 Full-Stack Async Storage Engine & Hard Cloud/Desktop Separation', () => {
  test('maps workspace paths to collision-free lowercase PostgreSQL schemas (wsA vs wsa)', () => {
    const base = resolvePgSchemasForSqlitePath('/data/.biu/biu.sqlite')
    assert.equal(base.mainSchema, 'public')
    assert.equal(base.eventsSchema, 'events')
    assert.equal(base.isWorkspaceShard, false)

    const baseEv = resolvePgSchemasForSqlitePath('/data/.biu/events.sqlite')
    assert.equal(baseEv.mainSchema, 'events')
    assert.equal(baseEv.isEventsOnly, true)

    const wsUpper = resolvePgSchemasForSqlitePath('/data/.biu/workspaces/wsA/biu.sqlite')
    const wsLower = resolvePgSchemasForSqlitePath('/data/.biu/workspaces/wsa/biu.sqlite')
    assert.equal(wsUpper.isWorkspaceShard, true)
    assert.equal(wsLower.isWorkspaceShard, true)
    assert.ok(wsUpper.mainSchema.startsWith('ws_'))
    assert.ok(wsLower.mainSchema.startsWith('ws_'))
    assert.notEqual(wsUpper.mainSchema, wsLower.mainSchema, 'wsA and wsa must not collide in PostgreSQL')
    assert.equal(wsUpper.eventsSchema, `${wsUpper.mainSchema}_events`)
  })

  test('fails fast when SQLite openers or SqliteReadPool are invoked under PostgreSQL or cloud profile', () => {
    const root = mkdtempSync(join(tmpdir(), 'biu-cloud-sqlite-guard-'))
    const prevDbUrl = process.env.BIU_DATABASE_URL
    const prevProfile = process.env.BIU_PROFILE
    const prevOnline = process.env.BIU_ONLINE
    invalidateDataDirCache()

    try {
      // 1. PostgreSQL URL active -> all SQLite openers must fail fast; dataDir/assetsRootPath must NOT create .sqlite files
      process.env.BIU_DATABASE_URL = 'postgres://biu:secret@127.0.0.1:5432/biu'
      process.env.BIU_ONLINE = '1'
      assert.equal(existsSync(dataDir(root)), true)
      assert.equal(assetsRootPath(root), join(root, '.biu', 'assets'))
      assert.deepEqual(listAllSqliteFiles(root), [])

      assert.throws(() => openAndMigrateBiu(biuSqlitePath(root)), new RegExp(SQLITE_DESKTOP_ONLY_ERROR.replace(/[()]/g, '\\$&')))
      assert.throws(() => openAndMigrateEvents(eventsSqlitePath(root)), new RegExp(SQLITE_DESKTOP_ONLY_ERROR.replace(/[()]/g, '\\$&')))
      assert.throws(() => openWorkspaceBiuForBase(biuSqlitePath(root), 'wsA'), new RegExp(SQLITE_DESKTOP_ONLY_ERROR.replace(/[()]/g, '\\$&')))
      assert.throws(() => new SqliteReadPool({ minThreads: 1, maxThreads: 1 }), new RegExp(SQLITE_DESKTOP_ONLY_ERROR.replace(/[()]/g, '\\$&')))
      assert.deepEqual(listAllSqliteFiles(root), [])

      // 2. Explicit cloud profile without PG URL -> still refuses SQLite
      delete process.env.BIU_DATABASE_URL
      process.env.BIU_PROFILE = 'cloud-api'
      assert.throws(() => openAndMigrateBiu(biuSqlitePath(root)), new RegExp(SQLITE_DESKTOP_ONLY_ERROR.replace(/[()]/g, '\\$&')))
      assert.throws(() => openWorkspaceBiuForBase(biuSqlitePath(root), 'wsA'), new RegExp(SQLITE_DESKTOP_ONLY_ERROR.replace(/[()]/g, '\\$&')))
      assert.throws(() => new SqliteReadPool({ minThreads: 1, maxThreads: 1 }), new RegExp(SQLITE_DESKTOP_ONLY_ERROR.replace(/[()]/g, '\\$&')))
      assert.deepEqual(listAllSqliteFiles(root), [])
    } finally {
      invalidateDataDirCache()
      if (prevDbUrl === undefined) delete process.env.BIU_DATABASE_URL
      else process.env.BIU_DATABASE_URL = prevDbUrl
      if (prevProfile === undefined) delete process.env.BIU_PROFILE
      else process.env.BIU_PROFILE = prevProfile
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
      rmSync(root, { recursive: true, force: true })
    }
  })

  test.skipIf(!TEST_PG_URL)(
    'runs full BIU async storage stack natively on PostgreSQL 16 with per-workspace schema isolation, BYTEA Yjs, transactions, and ZERO .sqlite files',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'biu-pg16-fullstack-'))
      const prevDbUrl = process.env.BIU_DATABASE_URL
      const prevOnline = process.env.BIU_ONLINE
      process.env.BIU_DATABASE_URL = TEST_PG_URL
      process.env.BIU_ONLINE = '1'
      invalidateDataDirCache()

      const adminPool = new Pool({ connectionString: TEST_PG_URL, types: PG_TYPES })
      const pgDriver = new PostgresSqlDriver(TEST_PG_URL, { max: 8 })
      const wsAId = `wsA_${Date.now()}`
      const wsBId = `wsB_${Date.now()}`

      try {
        await runWithWorkspace({ id: 'pg-test-home', root }, async () => {
          // 1. Healthcheck & control-plane schema initialization
          const health = await pgDriver.healthCheck()
          assert.equal(health.ok, true)
          assert.equal(health.dialect, 'postgres')
          assert.equal(pgDriver.isDistributed, true)

          // 2. Per-workspace schema isolation (wsA vs wsB)
          const wsA = pgDriver.forWorkspace(wsAId)
          const wsB = pgDriver.forWorkspace(wsBId)
          const evA = pgDriver.forEvents(wsAId)
          const evB = pgDriver.forEvents(wsBId)

          const now = Date.now()
          await wsA.execute(
            'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            ['page-1', 'Alpha Architecture', null, '[]', '🚀', now, now],
          )
          await wsB.execute(
            'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7)',
            ['page-1', 'Bob Secret Roadmap', null, '[]', '🔒', now, now],
          )

          assert.equal(await pgDriver.hasWorkspace(wsAId), true)
          assert.equal(await pgDriver.hasWorkspace(wsBId), true)

          const rowA = await wsA.queryOne<{ title: string }>('SELECT title FROM pages WHERE id = $1', ['page-1'])
          const rowB = await wsB.queryOne<{ title: string }>('SELECT title FROM pages WHERE id = $1', ['page-1'])
          assert.equal(rowA?.title, 'Alpha Architecture')
          assert.equal(rowB?.title, 'Bob Secret Roadmap')

          // 3. Verify separate PostgreSQL schemas exist in pg_namespace
          const nsRes = await adminPool.query<{ nspname: string }>(
            "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname LIKE 'ws_%' ORDER BY nspname",
          )
          assert.ok(nsRes.rows.length >= 2)

          // 4. Async editor content & Yjs BYTEA snapshots + compaction
          await writeEditorContentAsync(wsA, '/pages', 'page-1', '# Hello PostgreSQL 16\n\nPure async SqlDriverPort!')
          const rec = await readEditorDocRecordAsync(wsA, '/pages', 'page-1')
          assert.equal(rec.body, '# Hello PostgreSQL 16\n\nPure async SqlDriverPort!')

          const genesis = await ensureYjsGenesisAsync(wsA, '/pages', 'page-1')
          assert.equal(genesis.created, true)
          assert.ok(genesis.snapshotBlob.byteLength > 0)

          const loaded1 = await loadYjsDocStateAsync(wsA, '/pages', 'page-1')
          let deltaUpdate: Uint8Array
          try {
            const svBefore = Y.encodeStateVector(loaded1.ydoc)
            const xml = loaded1.ydoc.getXmlFragment(YJS_DOC_FIELD)
            const p = new Y.XmlElement('paragraph')
            const t = new Y.XmlText()
            t.insert(0, 'Collaborative Yjs over PG BYTEA')
            p.insert(0, [t])
            xml.insert(xml.length, [p])
            deltaUpdate = Y.encodeStateAsUpdate(loaded1.ydoc, svBefore)
          } finally {
            loaded1.ydoc.destroy()
          }
          const appended = await appendYjsUpdateAsync(wsA, '/pages', 'page-1', deltaUpdate, 'ws-client-1')
          assert.equal(appended.docSeq, 1)
          assert.equal(await markYjsProjectedAsync(wsA, '/pages', 'page-1', 1), true)

          const compacted = await compactYjsDocAsync(wsA, '/pages', 'page-1')
          assert.equal(compacted.compacted, true)
          assert.equal(compacted.compactedSeq, 1)

          const reloaded = await loadYjsDocStateAsync(wsA, '/pages', 'page-1')
          try {
            const doc = yDocToEditorDoc(reloaded.ydoc)
            assert.ok(JSON.stringify(doc).includes('Collaborative Yjs over PG BYTEA'))
          } finally {
            reloaded.ydoc.destroy()
          }

          // 5. Events schema isolation
          await evA.execute(
            'INSERT INTO events (session_id, seq, ts, type, event_json) VALUES ($1, $2, $3, $4, $5)',
            ['sess-1', 0, now, 'user/message', JSON.stringify({ text: 'hello from wsA' })],
          )
          const evRowsA = await evA.query<{ session_id: string }>('SELECT session_id FROM events WHERE session_id = $1', ['sess-1'])
          const evRowsB = await evB.query<{ session_id: string }>('SELECT session_id FROM events WHERE session_id = $1', ['sess-1'])
          assert.equal(evRowsA.length, 1)
          assert.equal(evRowsB.length, 0)

          // 6. Transaction commit & rollback on PostgresSqlDriver
          await assert.rejects(
            () =>
              wsA.transaction(async (tx) => {
                await tx.execute(
                  'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES ($1, $2, null, $3, $4, 1, 1)',
                  ['page-rolled-back', 'Should Rollback', '[]', ''],
                )
                throw new Error('intentional rollback')
              }),
            /intentional rollback/,
          )
          const rolledBack = await wsA.queryOne('SELECT id FROM pages WHERE id = $1', ['page-rolled-back'])
          assert.equal(rolledBack, null)

          // 7. Verify Migration v6 pg_trgm extension + GIN trigram indexes in pg_indexes, and live pg.Pool stats
          const extRes = await adminPool.query<{ extname: string; nspname: string }>(
            `SELECT e.extname, n.nspname
             FROM pg_extension e
             JOIN pg_namespace n ON n.oid = e.extnamespace
             WHERE e.extname = 'pg_trgm'`,
          )
          assert.equal(extRes.rows.length, 1)
          assert.equal(extRes.rows[0]?.nspname, 'public', 'pg_trgm must be installed in public, not an ephemeral workspace schema')

          const wsASchema = pgWorkspaceSchemaName(safeWorkspaceDirName(wsAId))
          const idxRes = await adminPool.query<{ indexname: string; indexdef: string }>(
            `SELECT indexname, indexdef
             FROM pg_indexes
             WHERE schemaname = $1
               AND indexname IN (
                 'pages_title_trgm_idx',
                 'editor_content_body_trgm_idx',
                 'channel_messages_text_trgm_idx',
                 'channel_messages_attachments_trgm_idx'
               )
             ORDER BY indexname`,
            [wsASchema],
          )
          assert.deepEqual(
            idxRes.rows.map((r) => r.indexname),
            [
              'channel_messages_attachments_trgm_idx',
              'channel_messages_text_trgm_idx',
              'editor_content_body_trgm_idx',
              'pages_title_trgm_idx',
            ],
          )
          for (const row of idxRes.rows) {
            assert.match(row.indexdef, /USING gin/i)
            assert.match(row.indexdef, /gin_trgm_ops/i)
          }

          // Re-running ensurePgCoreMigrations on wsA is an idempotent no-op
          const migRetry = await ensurePgCoreMigrations(adminPool, wsASchema)
          assert.equal(migRetry.fromVersion, LATEST_PG_SCHEMA_VERSION)
          assert.equal(migRetry.toVersion, LATEST_PG_SCHEMA_VERSION)
          assert.deepEqual(migRetry.appliedVersions, [])

          // Live pg.Pool stats provider reflects active pool while open
          const poolStats = getPgPoolStatsSnapshot()
          assert.ok(poolStats !== null)
          assert.equal(poolStats.max, 8)
          assert.ok(poolStats.totalCount >= 1)

          // 8. Workspace drop cleans PG schemas cleanly without dropping public pg_trgm
          await pgDriver.dropWorkspace(wsBId)
          assert.equal(await pgDriver.hasWorkspace(wsBId), false)
          const extAfterDrop = await adminPool.query("SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm'")
          assert.equal(extAfterDrop.rows.length, 1)

          // 9. CRITICAL: dataDir() works without creating any .sqlite files on disk
          dataDir(root)
          assert.deepEqual(listAllSqliteFiles(root), [])
        })
      } finally {
        await pgDriver.dropWorkspace(wsAId).catch(() => undefined)
        await pgDriver.dropWorkspace(wsBId).catch(() => undefined)
        await pgDriver.close().catch(() => undefined)
        assert.equal(getPgPoolStatsSnapshot(), null)
        await adminPool.end().catch(() => undefined)
        invalidateDataDirCache()
        if (prevDbUrl === undefined) delete process.env.BIU_DATABASE_URL
        else process.env.BIU_DATABASE_URL = prevDbUrl
        if (prevOnline === undefined) delete process.env.BIU_ONLINE
        else process.env.BIU_ONLINE = prevOnline
        rmSync(root, { recursive: true, force: true })
      }
    },
    30_000,
  )
})
