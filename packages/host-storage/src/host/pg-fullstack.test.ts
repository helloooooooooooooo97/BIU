/** @vitest-environment node */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Pool } from 'pg'
import { describe, test } from 'vitest'
import * as Y from 'yjs'
import {
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
  runWithWorkspace,
} from '@biu/host-runtime/data-paths'
import {
  biuSqlitePath,
  deleteWorkspaceShard,
  eventsSqlitePath,
  invalidateDataDirCache,
  openWorkspaceBiu,
  workspaceShardExists,
} from './data-dir.ts'
import { closeAllSharedBiuConnections, openAndMigrateBiu } from './biu-migrate.ts'
import { openAndMigrateEvents } from './events-migrate.ts'
import { readEditorContent, writeEditorContent } from './editor-content.ts'
import { PG_TYPES, resolvePgSchemasForSqlitePath } from './sql-driver.ts'
import { SqliteReadPool } from './sqlite-read-pool.ts'
import { resetWorkspaceShardSeedCache } from './workspace-shards.ts'
import {
  appendYjsUpdate,
  compactYjsDoc,
  ensureYjsGenesis,
  loadYjsDocState,
  markYjsProjected,
} from './yjs-storage.ts'
import { YJS_DOC_FIELD, yDocToEditorDoc } from './yjs-doc-codec.ts'
import { CollabStore } from '../../../host-account/src/host/store.ts'
import { ensureSqliteSessionStore } from '../../../host-sessions/src/host/store/sqlite-session-store.ts'
import { TagStore } from '../../../core-file-system/src/host/tags-store.ts'
import { SavedViewsStore } from '../../../core-file-system/src/host/saved-views.ts'
import { PageRevisionStore } from '../../../core-file-system/src/host/page-revisions-store.ts'
import { NoticesStore } from '../../../core-notices/src/host/notices-store.ts'
import { queryPagesGroupPage, queryPagesListPage } from '../../../core-page/src/host/sql-query.ts'
import { ChannelDbHandle, ensureChannelMessagesFts, hasChannelMessagesFts } from '../../../core-channels/src/host/channel-db.ts'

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

describe('PostgreSQL 16 Full-Stack Storage Engine Integration', () => {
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

  test.skipIf(!TEST_PG_URL)(
    'runs full BIU host storage stack natively on PostgreSQL 16 with per-workspace schema isolation, BYTEA Yjs, SqliteReadPool PG bypass, and ZERO .sqlite files',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'biu-pg16-fullstack-'))
      const prevDbUrl = process.env.BIU_DATABASE_URL
      const prevOnline = process.env.BIU_ONLINE
      process.env.BIU_DATABASE_URL = TEST_PG_URL
      process.env.BIU_ONLINE = '1'
      invalidateDataDirCache()
      resetWorkspaceShardSeedCache()

      const adminPool = new Pool({ connectionString: TEST_PG_URL, types: PG_TYPES })

      try {
        await runWithWorkspace({ id: 'pg-test-home', root }, async () => {
          const globalPath = biuSqlitePath(root)
          const globalEventsPath = eventsSqlitePath(root)

          // 1. Open & migrate control-plane DB -> PG `public` + `events` schemas
          const controlDb = openAndMigrateBiu(globalPath)
          const eventsDb = openAndMigrateEvents(globalEventsPath)

          // Verify sqlite_master excludes pages_fts & channel_messages_fts so non-FTS SQL path is selected
          const ftsCheck = controlDb
            .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name IN ('pages_fts', 'channel_messages_fts')")
            .all()
          assert.deepEqual(ftsCheck, [])

          // Verify PRAGMA user_version, PRAGMA table_info, PRAGMA index_info, PRAGMA database_list
          const uv = controlDb.prepare('PRAGMA user_version').get() as { user_version: number }
          assert.ok(uv.user_version >= 77)
          const pageCols = (controlDb.prepare('PRAGMA table_info(pages)').all() as Array<{ name: string }>).map(
            (r) => r.name,
          )
          assert.ok(pageCols.includes('depends_on_json'))
          const shareIdxCols = (
            controlDb.prepare("PRAGMA index_info('shares_target')").all() as Array<{ name: string }>
          ).map((r) => r.name)
          assert.ok(shareIdxCols.includes('workspace_id'))
          assert.ok(shareIdxCols.includes('rule_id'))
          const dbList = controlDb.prepare('PRAGMA database_list').all() as Array<{ name: string; file: string }>
          assert.equal(dbList[0]?.name, 'main')
          assert.equal(dbList[0]?.file, globalPath)

          // 2. Host-Account CollabStore: register 2 users & 2 workspaces (`wsA`, `wsB` mixed case)
          const collab = new CollabStore(controlDb)
          const alice = collab.register('Alice', Date.now(), 'passAlice123', 'alice-pg@example.com')
          const bob = collab.register('Bob', Date.now(), 'passBob12345', 'bob-pg@example.com')
          const wsA = collab.createWorkspace(alice.id, 'Workspace A')
          const wsB = collab.createWorkspace(bob.id, 'Workspace B')

          // Also verify mixed-case workspace IDs ('wsA' and 'wsB') isolate cleanly
          const shardWsA = openWorkspaceBiu('wsA', { parent: root })
          const shardWsB = openWorkspaceBiu('wsB', { parent: root })
          assert.equal(workspaceShardExists('wsA', root), true)
          assert.equal(workspaceShardExists('wsB', root), true)

          // Verify separate PostgreSQL schemas exist in pg_namespace
          const nsRes = await adminPool.query<{ nspname: string }>(
            "SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname LIKE 'ws_%' ORDER BY nspname",
          )
          const wsSchemas = nsRes.rows.map((r) => r.nspname)
          assert.ok(wsSchemas.length >= 4, `expected workspace + events schemas in pg_namespace, got: ${wsSchemas.join(', ')}`)

          // 3. Multi-workspace tenant isolation across Pages, Tags, SavedViews, Notices, Revisions, Editor, Yjs, Channels, Sessions
          const tags = new TagStore().open(globalPath)
          const views = new SavedViewsStore().open(globalPath)
          views.setWorkspaceResolver(() => currentRequestWorkspaceId())
          const notices = new NoticesStore().open(globalPath)
          const revisions = new PageRevisionStore()
          const sessions = await ensureSqliteSessionStore(globalPath, globalEventsPath)
          const channelHandle = new ChannelDbHandle(null)
          const readPool = new SqliteReadPool({ minThreads: 1, maxThreads: 2 })

          try {
            // Write identical page IDs & tag IDs into wsA and wsB and verify strict isolation
            await runWithRequestWorkspace(wsA.id, async () => {
              const dbA = openWorkspaceBiu(wsA.id, { parent: root })
              tags.upsert({
                id: 'tag-10',
                label: '交付记录',
                fields: [
                  { key: '类型', type: 'select', enum: ['功能需求', '缺陷修复', '功能优化'] },
                  { key: '优先级', type: 'multi-select', enum: ['P0', 'P1', 'P2'] },
                  { key: '+', type: 'number' },
                ],
              })
              dbA
                .prepare(
                  'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                )
                .run('page-1', 'Alpha Architecture', null, '[]', '🚀', 1760000001000, 1760000002000)
              dbA
                .prepare(
                  'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                )
                .run('page-2', 'beta guide', null, '["page-1"]', '📘', 1760000003000, 1760000004000)

              tags.writeRecordTag(
                '/pages',
                'page-1',
                {
                  tags: ['tag-10'],
                  values: { 'tag-10': { 类型: '功能需求', 优先级: ['P0', 'P1'], '+': 250 } },
                },
                'Alpha Architecture',
              )
              tags.writeRecordTag(
                '/pages',
                'page-2',
                {
                  tags: ['tag-10'],
                  values: { 'tag-10': { 类型: '功能优化', 优先级: ['P1'], '+': 80 } },
                },
                'beta guide',
              )
              tags.ensureGroupIndex('/pages', 'tag::tag-10::优先级')

              // Test core-page SQL pushdown: COLLATE NOCASE, numeric gt filter, multi-select tag_group_values filter, >250 IDs json_each, and groupPage!
              const sortedAsc = queryPagesListPage(dbA, {
                sortField: 'title',
                sortDir: 'asc',
                offset: 0,
                limit: 10,
              })
              assert.ok(sortedAsc)
              assert.deepEqual(
                sortedAsc.rows.map((r) => r.id),
                ['page-1', 'page-2'],
              )

              const filteredP0 = queryPagesListPage(dbA, {
                sortField: 'updatedAt',
                sortDir: 'desc',
                offset: 0,
                limit: 10,
                filter: {
                  'tag::tag-10::优先级': 'P0',
                  $tree: {
                    kind: 'group',
                    combinator: 'and',
                    children: [{ kind: 'rule', field: 'tag::tag-10::+', op: 'gt', value: '100' }],
                  },
                },
              })
              assert.ok(filteredP0)
              assert.deepEqual(
                filteredP0.rows.map((r) => r.id),
                ['page-1'],
              )

              const bigIds = ['page-1', ...Array.from({ length: 300 }, (_, idx) => ` filler-${idx} `.trim())]
              const bigIdPage = queryPagesListPage(dbA, {
                ids: bigIds,
                sortField: 'updatedAt',
                sortDir: 'desc',
                offset: 0,
                limit: 10,
              })
              assert.ok(bigIdPage)
              assert.deepEqual(
                bigIdPage.rows.map((r) => r.id),
                ['page-1'],
              )

              const grouped = queryPagesGroupPage(dbA, { field: 'tag::tag-10::优先级' })
              assert.ok(grouped)
              const byKey = Object.fromEntries(grouped.map((b) => [b.key, b.count]))
              assert.equal(byKey.P1, 2)
              assert.equal(byKey.P0, 1)

              // TagStore attributeGroups (exercises `FROM json_each(?) a CROSS JOIN tag_group_values v ON ...`)
              const attrGroups = tags.attributeGroups('/pages', 'tag::tag-10::优先级', ['page-1', 'page-2'])
              assert.ok(attrGroups)
              assert.equal(attrGroups.find((g) => g.key === 'P1')?.total, 2)

              // Editor content + PageRevisionStore (`BIGSERIAL` lastInsertRowid!)
              writeEditorContent(dbA, '/pages', 'page-1', '# Hello PostgreSQL\n\nFull stack works!')
              assert.equal(readEditorContent(dbA, '/pages', 'page-1'), '# Hello PostgreSQL\n\nFull stack works!')
              const rev1 = revisions.record(dbA, {
                recordId: 'page-1',
                op: 'create',
                title: 'Alpha Architecture',
                body: '# Hello PostgreSQL',
                fields: {},
                actor: { kind: 'user', id: alice.id, name: 'Alice' },
              })
              assert.ok(rev1 && Number.isInteger(rev1.id) && rev1.id >= 1, `expected valid BIGSERIAL revision id, got ${rev1?.id}`)

              // Yjs binary (`BYTEA`) snapshots + incremental updates + compaction
              const genesis = ensureYjsGenesis(dbA, '/pages', 'page-1')
              assert.equal(genesis.created, true)
              assert.ok(genesis.snapshotBlob.byteLength > 0)

              const loaded1 = loadYjsDocState(dbA, '/pages', 'page-1')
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
              const appended = appendYjsUpdate(dbA, '/pages', 'page-1', deltaUpdate, 'ws-client-1')
              assert.equal(appended.docSeq, 1)
              assert.equal(markYjsProjected(dbA, '/pages', 'page-1', 1), true)

              const compacted = compactYjsDoc(dbA, '/pages', 'page-1')
              assert.equal(compacted.compacted, true)
              assert.equal(compacted.compactedSeq, 1)

              const reloaded = loadYjsDocState(dbA, '/pages', 'page-1')
              try {
                const doc = yDocToEditorDoc(reloaded.ydoc)
                assert.ok(JSON.stringify(doc).includes('Collaborative Yjs over PG BYTEA'))
              } finally {
                reloaded.ydoc.destroy()
              }

              // Channels (`ChannelDbHandle` without FTS5) + messages + reactions
              const chDb = channelHandle.db()
              assert.equal(ensureChannelMessagesFts(chDb), false)
              assert.equal(hasChannelMessagesFts(chDb), false)
              chDb
                .prepare(
                  `INSERT INTO channels (id, workspace_id, kind, name, access_mode, config_json, created_by, created_at, updated_at)
                   VALUES (?, ?, 'channel', 'general', 'workspace', '{}', ?, ?, ?)`,
                )
                .run('ch-1', wsA.id, alice.id, 1760000005000, 1760000005000)
              chDb
                .prepare(
                  `INSERT INTO channel_messages (id, channel_id, seq, sender_type, sender_id, text, created_at)
                   VALUES (?, 'ch-1', 1, 'account', ?, 'Ship Postgres 16!', ?)`,
                )
                .run('msg-1', alice.id, 1760000006000)

              // Agent Sessions + Events (`ATTACH DATABASE ... AS eventsdb` -> wsA_events schema)
              await sessions.save({
                id: 'sess-1',
                version: 1,
                config: { provider: 'openai', model: 'gpt-5', createdAt: 1760000007000 } as never,
                events: [
                  { type: 'user/message', seq: 0, ts: 1760000007000, text: 'hello from wsA', kind: 'wake' },
                ],
              })
              const healIds = await sessions.findHealCandidateIds()
              assert.ok(Array.isArray(healIds))
              dbA.close()
            })

            // Workspace B writes same IDs ('page-1', 'tag-10') with completely separate tenant data
            await runWithRequestWorkspace(wsB.id, async () => {
              const dbB = openWorkspaceBiu(wsB.id, { parent: root })
              tags.upsert({ id: 'tag-10', label: 'Workspace B Tag', fields: [] })
              dbB
                .prepare(
                  'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
                )
                .run('page-1', 'Bob Secret Roadmap', null, '[]', '🔒', 1760000010000, 1760000010000)
              await sessions.save({
                id: 'sess-b1',
                version: 1,
                events: [{ type: 'user/message', seq: 0, ts: 1760000011000, text: 'hello from wsB', kind: 'wake' }],
              })
              dbB.close()
            })

            // Verify zero cross-workspace leakage via both sync handles and async SqliteReadPool PG bypass!
            const wsAPath = join(root, '.biu', 'workspaces', wsA.id, 'biu.sqlite')
            const wsBPath = join(root, '.biu', 'workspaces', wsB.id, 'biu.sqlite')

            const [rowsA, rowsB, batchA] = await Promise.all([
              readPool.queryAll<{ id: string; title: string }>(wsAPath, 'SELECT id, title FROM pages ORDER BY id'),
              readPool.queryAll<{ id: string; title: string }>(wsBPath, 'SELECT id, title FROM pages ORDER BY id'),
              readPool.queryBatch(wsAPath, [
                { sql: 'SELECT COUNT(*) AS cnt FROM pages', single: true },
                { sql: 'SELECT text FROM channel_messages WHERE channel_id = ?', params: ['ch-1'], single: true },
              ]),
            ])
            assert.equal(readPool.stats().threads, 0, 'SqliteReadPool must bypass Piscina workers in Postgres mode')
            assert.ok(readPool.stats().completed >= 3)
            assert.equal(rowsA.length, 2)
            assert.equal(rowsA[0]?.title, 'Alpha Architecture')
            assert.deepEqual(rowsB, [{ id: 'page-1', title: 'Bob Secret Roadmap' }])
            assert.deepEqual(batchA[0], { cnt: 2 })
            assert.deepEqual(batchA[1], { text: 'Ship Postgres 16!' })

            // Verify session & events isolation
            const loadedSessAInB = await runWithRequestWorkspace(wsB.id, () => sessions.load('sess-1'))
            assert.equal(loadedSessAInB, undefined)
            const loadedManyA = await runWithRequestWorkspace(wsA.id, () => sessions.loadMany(['sess-1']))
            assert.equal(loadedManyA.get('sess-1')?.events.length, 1)

            // Verify transaction rollback & nested savepoints on PgDatabaseSync
            const txDb = openWorkspaceBiu(wsA.id, { parent: root })
            try {
              txDb.exec('BEGIN IMMEDIATE')
              assert.equal(txDb.isTransaction, true)
              txDb
                .prepare(
                  'INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, null, ?, ?, 1, 1)',
                )
                .run('page-rolled-back', 'Should Rollback', '[]', '')
              txDb.exec('ROLLBACK')
              assert.equal(txDb.isTransaction, false)
              assert.equal(txDb.prepare('SELECT id FROM pages WHERE id = ?').get('page-rolled-back'), undefined)
            } finally {
              txDb.close()
            }

            // 4. Verify workspace shard deletion drops PostgreSQL schemas cleanly
            shardWsA.close()
            shardWsB.close()
            assert.equal(deleteWorkspaceShard('wsB', root), true)
            assert.equal(workspaceShardExists('wsB', root), false)

            // 5. CRITICAL: ZERO `.sqlite` files exist anywhere under BIU_HOME (`root`)!
            const sqliteFiles = listAllSqliteFiles(root)
            assert.deepEqual(sqliteFiles, [], `Expected ZERO .sqlite files on disk, found: ${sqliteFiles.join(', ')}`)
          } finally {
            await readPool.destroy()
            channelHandle.dispose()
            sessions.close()
            notices.dispose()
            controlDb.close()
            eventsDb.close()
          }
        })
      } finally {
        closeAllSharedBiuConnections()
        resetWorkspaceShardSeedCache()
        invalidateDataDirCache()
        await adminPool.end().catch(() => undefined)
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
