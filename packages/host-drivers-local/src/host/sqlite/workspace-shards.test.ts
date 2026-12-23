/** @vitest-environment node */
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  currentRequestWorkspaceId,
  runWithAccount,
  runWithRequestWorkspace,
  runWithWorkspace,
} from '@biu/host-runtime/data-paths'
import {
  biuSqlitePath,
  eventsSqlitePath,
  scopedBiuSqlitePath,
  scopedEventsSqlitePath,
  workspaceBiuSqlitePath,
  workspaceDataDir,
  workspaceEventsSqlitePath,
} from '@biu/host-storage/data-dir'
import {
  DEFAULT_MAX_WORKSPACE_SHARDS_CLOUD,
  DEFAULT_MAX_WORKSPACE_SHARDS_DESKTOP,
  WorkspaceShardLruCache,
  deleteWorkspaceShardForBase,
  maxOpenWorkspaceShards,
  openWorkspaceBiuForBase,
  resetWorkspaceShardSeedCache,
  safeWorkspaceDirName,
} from './workspace-shards.ts'
import { closeAllSharedBiuConnections, openAndMigrateBiu } from './biu-migrate.ts'
import { openAndMigrateEvents } from './events-migrate.ts'
import { sharedWorkspaceShardCount } from './sqlite-pool.ts'
import { readEditorContentAsync, writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { CollabStore } from '../../../../host-account/src/host/store.ts'
import { AsyncSqlSessionStore } from '../../../../host-sessions/src/host/store/sql-session-store.ts'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { TagStore } from '../../../../core-file-system/src/host/tags-store.ts'
import { SavedViewsStore } from '../../../../core-file-system/src/host/saved-views.ts'
import { NoticesStore } from '../../../../core-notices/src/host/notices-store.ts'

function withTempHome<T>(fn: (root: string) => Promise<T> | T): Promise<T> {
  const root = mkdtempSync(join(tmpdir(), 'biu-ws-shard-'))
  resetWorkspaceShardSeedCache()
  return Promise.resolve()
    .then(() => runWithWorkspace({ id: 'test-home', root }, () => fn(root)))
    .finally(() => {
      closeAllSharedBiuConnections()
      resetWorkspaceShardSeedCache()
      rmSync(root, { recursive: true, force: true })
    })
}

test('safeWorkspaceDirName prevents traversal and avoids collisions', () => {
  assert.equal(safeWorkspaceDirName('ws_alpha-1'), 'ws_alpha-1')
  const a = safeWorkspaceDirName('../escape/a')
  const b = safeWorkspaceDirName('../escape/b')
  assert.equal(a.includes('/') || a.includes('..'), false)
  assert.equal(b.includes('/') || b.includes('..'), false)
  assert.notEqual(a, b)
})

test('both local (BIU_ONLINE=0) and cloud (BIU_ONLINE=1) isolate workspaces into separate SQLite shards', async () => {
  for (const mode of ['0', '1'] as const) {
    const prevOnline = process.env.BIU_ONLINE
    process.env.BIU_ONLINE = mode
    try {
      await withTempHome(async (root) => {
        const globalPath = biuSqlitePath(root)
        const globalEvents = eventsSqlitePath(root)

        // Two workspaces resolve to distinct physical SQLite files
        const alphaPath = workspaceBiuSqlitePath('ws-alpha', root)
        const betaPath = workspaceBiuSqlitePath('ws-beta', root)
        const alphaEvents = workspaceEventsSqlitePath('ws-alpha', root)
        const betaEvents = workspaceEventsSqlitePath('ws-beta', root)
        assert.notEqual(alphaPath, globalPath)
        assert.notEqual(betaPath, globalPath)
        assert.notEqual(alphaPath, betaPath)
        assert.notEqual(alphaEvents, betaEvents)
        assert.equal(runWithRequestWorkspace('ws-alpha', () => scopedBiuSqlitePath()), alphaPath)
        assert.equal(runWithRequestWorkspace('ws-beta', () => scopedEventsSqlitePath()), betaEvents)

        // TagStore + SavedViewsStore + NoticesStore + AsyncSqlSessionStore all physically isolate by workspace
        const tags = new TagStore().setSqlDriver(new SqliteAsyncDriver({ path: globalPath }), { ownsDriver: true })
        const views = new SavedViewsStore().setSqlDriver(new SqliteAsyncDriver({ path: globalPath }), { ownsDriver: true })
        views.setWorkspaceResolver(() => currentRequestWorkspaceId())
        const notices = new NoticesStore().attachSqlDriver(new SqliteAsyncDriver({ path: globalPath }), {
          ownsDriver: true,
        })
        const sessions = new AsyncSqlSessionStore(new SqliteAsyncDriver({ path: globalPath }), true)
        await sessions.prepare()

        try {
          await runWithRequestWorkspace('ws-alpha', async () => {
            await tags.upsertAsync({ id: 'tag-a', label: 'AlphaTag', fields: [] })
            views.replace('/pages', [{ id: 'v-a', name: 'AlphaView', mode: 'table' }], 'u1')
            await views.flushAsync()
            await notices.pushAsync({ kind: 'system', title: 'AlphaNotice', sourceKey: 'src-a', accountId: 'u1', workspaceId: 'ws-alpha' })
            await sessions.save({
              id: 'sess-alpha',
              version: 1,
              events: [{ type: 'user/message', seq: 0, ts: 1000, text: 'hello alpha', kind: 'wake' }],
            })
          })

          await runWithRequestWorkspace('ws-beta', async () => {
            await tags.upsertAsync({ id: 'tag-b', label: 'BetaTag', fields: [] })
            views.replace('/pages', [{ id: 'v-b', name: 'BetaView', mode: 'table' }], 'u1')
            await views.flushAsync()
            await notices.pushAsync({ kind: 'system', title: 'BetaNotice', sourceKey: 'src-b', accountId: 'u1', workspaceId: 'ws-beta' })
            await sessions.save({
              id: 'sess-beta',
              version: 1,
              events: [{ type: 'user/message', seq: 0, ts: 2000, text: 'hello beta', kind: 'wake' }],
            })
          })

          // Physical files exist on disk under .biu/workspaces/<wsId>/
          assert.equal(existsSync(alphaPath), true)
          assert.equal(existsSync(betaPath), true)
          assert.equal(existsSync(alphaEvents), true)
          assert.equal(existsSync(betaEvents), true)

          // Verify strict physical isolation inside each SQLite file
          const rawAlpha = openAndMigrateBiu(alphaPath)
          const rawBeta = openAndMigrateBiu(betaPath)
          try {
            const alphaTagIds = (rawAlpha.prepare('SELECT id FROM tags').all() as Array<{ id: string }>).map((r) => r.id)
            const betaTagIds = (rawBeta.prepare('SELECT id FROM tags').all() as Array<{ id: string }>).map((r) => r.id)
            assert.deepEqual(alphaTagIds, ['tag-a'])
            assert.deepEqual(betaTagIds, ['tag-b'])

            const alphaAgentIds = (rawAlpha.prepare('SELECT id FROM agents').all() as Array<{ id: string }>).map((r) => r.id)
            const betaAgentIds = (rawBeta.prepare('SELECT id FROM agents').all() as Array<{ id: string }>).map((r) => r.id)
            assert.deepEqual(alphaAgentIds, ['sess-alpha'])
            assert.deepEqual(betaAgentIds, ['sess-beta'])
          } finally {
            rawAlpha.close()
            rawBeta.close()
          }

          // Store reads under each workspace scope only see their own shard
          assert.deepEqual(
            (await runWithRequestWorkspace('ws-alpha', () => tags.listAsync())).map((t) => t.id),
            ['tag-a'],
          )
          assert.deepEqual(
            (await runWithRequestWorkspace('ws-beta', () => tags.listAsync())).map((t) => t.id),
            ['tag-b'],
          )
          assert.deepEqual(
            (await sessions.listSummaries({ workspaceId: 'ws-alpha' })).map((s) => s.id),
            ['sess-alpha'],
          )
          assert.deepEqual(
            (await sessions.listSummaries({ workspaceId: 'ws-beta' })).map((s) => s.id),
            ['sess-beta'],
          )
          assert.equal(
            (await runWithAccount('u1', () => runWithRequestWorkspace('ws-alpha', () => notices.listAsync()))).length,
            1,
          )
          assert.equal(
            (await runWithAccount('u1', () => runWithRequestWorkspace('ws-alpha', () => notices.listAsync())))[0]?.title,
            'AlphaNotice',
          )
        } finally {
          sessions.close()
          notices.dispose()
        }
      })
    } finally {
      if (prevOnline === undefined) delete process.env.BIU_ONLINE
      else process.env.BIU_ONLINE = prevOnline
    }
  }
})

test('automatically migrates legacy single-DB workspace rows losslessly into per-workspace shards', async () => {
  await withTempHome(async (root) => {
    const legacyPath = biuSqlitePath(root)
    const legacyEventsPath = eventsSqlitePath(root)
    mkdirSync(join(root, '.biu'), { recursive: true })

    // Seed legacy single-DB with 2 workspaces
    const legacyDb = openAndMigrateBiu(legacyPath, { foreignKeys: false })
    const legacyEventsDb = openAndMigrateEvents(legacyEventsPath)
    const storeDriver = new SqliteAsyncDriver({ path: legacyPath })
    try {
      const store = new CollabStore(storeDriver)
      const alice = await store.registerAsync('Alice', Date.now(), 'pass123456', 'alice@example.com')
      const wsA = await store.createWorkspaceAsync(alice.id, 'Legacy A')
      const wsB = await store.createWorkspaceAsync(alice.id, 'Legacy B')

      // Pages + editor content + page_revisions + record_banners + banner_gallery
      legacyDb
        .prepare('INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('p-a', 'Page A', null, '[]', '', 100, 100)
      legacyDb
        .prepare('INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('p-b', 'Page B', null, '[]', '', 200, 200)
      await writeEditorContentAsync(storeDriver, '/pages', 'p-a', 'Body of A')
      await writeEditorContentAsync(storeDriver, '/pages', 'p-b', 'Body of B')
      await store.attachAsAsync(wsA.id, '/pages', 'p-a', alice.id)
      await store.attachAsAsync(wsB.id, '/pages', 'p-b', alice.id)
      legacyDb
        .prepare(
          `INSERT INTO page_revisions (record_id, version, op, title, body, body_encoding, doc_json, doc_encoding, created_at, updated_at)
           VALUES (?, 1, 'create', ?, ?, 'full', ?, 'full', 100, 100)`,
        )
        .run('p-a', 'Page A', 'Body of A', '{"type":"doc","content":[]}')
      legacyDb
        .prepare(
          `INSERT INTO page_revisions (record_id, version, op, title, body, body_encoding, doc_json, doc_encoding, created_at, updated_at)
           VALUES (?, 1, 'create', ?, ?, 'full', ?, 'full', 200, 200)`,
        )
        .run('p-b', 'Page B', 'Body of B', '{"type":"doc","content":[]}')
      legacyDb
        .prepare(`INSERT INTO record_banners (collection, record_id, kind, html) VALUES ('/pages', 'p-a', 'image', ?)`)
        .run('{"url":"/api/db/file/banner-a.png","positionY":50}')
      legacyDb
        .prepare(`INSERT INTO record_banners (collection, record_id, kind, html) VALUES ('/pages', 'p-b', 'image', ?)`)
        .run('{"url":"/api/db/file/banner-b.png","positionY":50}')
      legacyDb
        .prepare(`INSERT INTO banner_gallery (id, kind, style, title, html, created_at) VALUES ('bg-1', 'image', 'mine', 'Custom', ?, 100)`)
        .run('{"url":"/api/db/file/gallery-custom.png","positionY":50}')

      // Agents + events
      legacyDb
        .prepare('INSERT INTO agents (id, version, event_count, title, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('ag-a', 1, 1, 'Agent A', 100)
      legacyDb
        .prepare('INSERT INTO agents (id, version, event_count, title, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('ag-b', 1, 1, 'Agent B', 200)
      await store.attachAsAsync(wsA.id, '/agents', 'ag-a', alice.id)
      await store.attachAsAsync(wsB.id, '/agents', 'ag-b', alice.id)
      legacyEventsDb
        .prepare('INSERT INTO events (agent_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)')
        .run('ag-a', 0, 100, 'user/message', JSON.stringify({ type: 'user/message', seq: 0, ts: 100, text: 'hi A', kind: 'wake' }))
      legacyEventsDb
        .prepare('INSERT INTO events (agent_id, seq, ts, type, event_json) VALUES (?, ?, ?, ?, ?)')
        .run('ag-b', 0, 200, 'user/message', JSON.stringify({ type: 'user/message', seq: 0, ts: 200, text: 'hi B', kind: 'wake' }))

      // Channels
      legacyDb
        .prepare(
          `INSERT INTO channels (id, workspace_id, name, kind, access_mode, created_by, created_at, updated_at)
           VALUES (?, ?, ?, 'channel', 'workspace', ?, 100, 100)`,
        )
        .run('ch-a', wsA.id, 'Chan A', alice.id)
      legacyDb
        .prepare(
          `INSERT INTO channel_members (channel_id, member_type, member_id, role, added_at)
           VALUES (?, 'account', ?, 'owner', 100)`,
        )
        .run('ch-a', alice.id)

      // Open workspace A shard -> triggers lossless legacy migration for wsA only
      const shardA = openWorkspaceBiuForBase(legacyPath, wsA.id, { foreignKeys: false })
      const shardADriver = new SqliteAsyncDriver({ db: shardA, path: ':memory:', ownsDb: false, migrate: false })
      try {
        const pagesA = (shardA.prepare('SELECT id, title FROM pages').all() as Array<{ id: string; title: string }>).map(
          (r) => ({ ...r }),
        )
        assert.deepEqual(pagesA, [{ id: 'p-a', title: 'Page A' }])
        assert.equal(await readEditorContentAsync(shardADriver, '/pages', 'p-a'), 'Body of A')
        assert.equal(await readEditorContentAsync(shardADriver, '/pages', 'p-b'), '')

        const chsA = (shardA.prepare('SELECT id FROM channels').all() as Array<{ id: string }>).map((r) => r.id)
        assert.deepEqual(chsA, ['ch-a'])

        // B5: page_revisions (including encoding columns), record_banners, and banner_gallery migrated cleanly
        const revsA = shardA
          .prepare('SELECT record_id, body_encoding, doc_json, doc_encoding FROM page_revisions')
          .all() as Array<{ record_id: string; body_encoding: string; doc_json: string; doc_encoding: string }>
        assert.equal(revsA.length, 1)
        assert.equal(revsA[0]?.record_id, 'p-a')
        assert.equal(revsA[0]?.body_encoding, 'full')
        assert.equal(revsA[0]?.doc_json, '{"type":"doc","content":[]}')
        assert.equal(revsA[0]?.doc_encoding, 'full')

        const bannersA = (
          shardA.prepare('SELECT record_id, html FROM record_banners').all() as Array<{ record_id: string; html: string }>
        ).map((r) => r.record_id)
        assert.deepEqual(bannersA, ['p-a'])

        const galleryA = (shardA.prepare('SELECT id FROM banner_gallery').all() as Array<{ id: string }>).map((r) => r.id)
        assert.deepEqual(galleryA, ['bg-1'])
      } finally {
        shardA.close()
      }

      // Open sessions via AsyncSqlSessionStore -> triggers legacy events migration too
      const sessions = new AsyncSqlSessionStore(new SqliteAsyncDriver({ path: legacyPath }), true)
      await sessions.prepare()
      try {
        const recA = await runWithRequestWorkspace(wsA.id, () => sessions.load('ag-a'))
        const recBInA = await runWithRequestWorkspace(wsA.id, () => sessions.load('ag-b'))
        assert.equal(recA?.events.length, 1)
        assert.equal(recA?.events[0]?.type === 'user/message' ? recA.events[0].text : '', 'hi A')
        assert.equal(recBInA, undefined)

        const recB = await runWithRequestWorkspace(wsB.id, () => sessions.load('ag-b'))
        assert.equal(recB?.events.length, 1)
        assert.equal(recB?.events[0]?.type === 'user/message' ? recB.events[0].text : '', 'hi B')
      } finally {
        sessions.close()
      }

      // CollabStore channel authorization reads from workspace shard seamlessly
      assert.equal(await store.authorization.matchesChannelAsync(wsA.id, 'ch-a', alice.id), true)
      assert.equal((await store.listGrantableChannelsAsync(alice.id, wsA.id)).some((c) => c.id === 'ch-a'), true)

      // Deleting workspace physically removes its shard directory
      const wsBDir = workspaceDataDir(wsB.id, root)
      assert.equal(existsSync(wsBDir), true)
      await store.deleteWorkspaceAsync(alice.id, wsB.id, 'Legacy B')
      assert.equal(existsSync(wsBDir), false)
    } finally {
      await storeDriver.close()
      legacyEventsDb.close()
      legacyDb.close()
    }
  })
})

test('WorkspaceShardLruCache evicts least-recently-used entry and triggers onEvict', () => {
  const evicted: string[] = []
  const cache = new WorkspaceShardLruCache<string>(
    (_val, key) => evicted.push(key),
    () => 2,
  )
  cache.getOrCreate('a', () => 'val-a')
  cache.getOrCreate('b', () => 'val-b')
  assert.equal(cache.get('a'), 'val-a')
  cache.getOrCreate('c', () => 'val-c')
  assert.deepEqual(evicted, ['b'])
  assert.equal(cache.size, 2)
  assert.equal(cache.delete('a'), true)
  assert.deepEqual(evicted, ['b', 'a'])
  cache.clear()
  assert.deepEqual(evicted, ['b', 'a', 'c'])
  assert.equal(cache.size, 0)
})

test('WorkspaceShardLruCache evicts oldest shards and BIU_WORKSPACE_SHARDING=0 falls back cleanly', async () => {
  await withTempHome(async (root) => {
    const basePath = biuSqlitePath(root)
    const evicted: string[] = []
    const cache = new WorkspaceShardLruCache<{ close: () => void }>(
      (val, key) => {
        evicted.push(key)
        val.close()
      },
      () => 2,
    )
    const open = (ws: string) => cache.getOrCreate(ws, () => openWorkspaceBiuForBase(basePath, ws))
    open('ws-1')
    open('ws-2')
    open('ws-1') // touch ws-1 so ws-2 becomes LRU
    open('ws-3') // evicts ws-2
    assert.deepEqual(evicted, ['ws-2'])
    assert.equal(cache.size, 2)
    assert.equal(sharedWorkspaceShardCount(), 2)
    cache.clear()
    assert.equal(sharedWorkspaceShardCount(), 0)
    assert.equal(deleteWorkspaceShardForBase(basePath, 'ws-1'), true)
    assert.equal(existsSync(workspaceDataDir('ws-1', root)), false)

    // Rollback toggle BIU_WORKSPACE_SHARDING=0
    const prev = process.env.BIU_WORKSPACE_SHARDING
    process.env.BIU_WORKSPACE_SHARDING = '0'
    try {
      assert.equal(runWithRequestWorkspace('ws-1', () => scopedBiuSqlitePath()), biuSqlitePath(root))
    } finally {
      if (prev === undefined) delete process.env.BIU_WORKSPACE_SHARDING
      else process.env.BIU_WORKSPACE_SHARDING = prev
    }
  })
})

test('ensureWorkspaceShardSeeded copies Yjs CRDT + page_block_index/cover tables and deleteWorkspaceShard does not evict prefix-matching siblings (ws_1 vs ws_10)', async () => {
  await withTempHome(async (root) => {
    const legacyPath = biuSqlitePath(root)
    mkdirSync(join(root, '.biu'), { recursive: true })
    const legacyDb = openAndMigrateBiu(legacyPath, { foreignKeys: false })
    try {
      const collab = new CollabStore(new SqliteAsyncDriver({ path: legacyPath, db: legacyDb, ownsDb: false, migrate: false }))
      const alice = await collab.registerAsync('Alice', Date.now(), 'pass123456', 'alice-yjs@example.com')

      // Seed page + Yjs snapshot/update + page_block_index + page_block_cover for ws_1 and ws_10
      for (const [wsId, pageId] of [
        ['ws_1', 'p-1'],
        ['ws_10', 'p-10'],
      ] as const) {
        legacyDb
          .prepare('INSERT INTO workspaces (id, name, owner_id, created_at) VALUES (?, ?, ?, 100)')
          .run(wsId, `WS ${wsId}`, alice.id)
        legacyDb
          .prepare('INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(pageId, `Title ${wsId}`, null, '[]', '', 100, 100)
        await collab.attachAsAsync(wsId, '/pages', pageId, alice.id)
        legacyDb
          .prepare(
            `INSERT INTO editor_yjs_snapshots (collection, record_id, snapshot_blob, head_seq, compacted_seq, projected_seq, updated_at)
             VALUES ('/pages', ?, ?, 2, 1, 2, 1000)`,
          )
          .run(pageId, Buffer.from(`snap-${wsId}`))
        legacyDb
          .prepare(
            `INSERT INTO editor_yjs_updates (collection, record_id, doc_seq, origin, update_blob, created_at)
             VALUES ('/pages', ?, 2, 'edit', ?, 1000)`,
          )
          .run(pageId, Buffer.from(`upd-${wsId}`))
        legacyDb
          .prepare(
            `INSERT INTO page_block_index (collection, page_id, block_id, kind, plugin, title, page_title, data_json, page_created_at, page_updated_at)
             VALUES ('/pages', ?, 'blk-1', 'sandbox', '', 'Blk', 'Title', '{}', 100, 100)`,
          )
          .run(pageId)
        legacyDb
          .prepare(`INSERT INTO page_block_cover (collection, page_id, page_updated_at) VALUES ('/pages', ?, 100)`)
          .run(pageId)
      }

      const shard1 = openWorkspaceBiuForBase(legacyPath, 'ws_1', { foreignKeys: false })
      const shard10 = openWorkspaceBiuForBase(legacyPath, 'ws_10', { foreignKeys: false })
      try {
        const snap1 = shard1.prepare(`SELECT record_id, snapshot_blob FROM editor_yjs_snapshots`).all() as Array<{
          record_id: string
          snapshot_blob: Uint8Array
        }>
        assert.equal(snap1.length, 1)
        assert.equal(snap1[0]?.record_id, 'p-1')
        assert.equal(Buffer.from(snap1[0]!.snapshot_blob).toString('utf8'), 'snap-ws_1')

        const upd1 = shard1.prepare(`SELECT record_id, doc_seq FROM editor_yjs_updates`).all() as Array<{
          record_id: string
          doc_seq: number
        }>
        assert.equal(upd1.length, 1)
        assert.equal(upd1[0]?.record_id, 'p-1')

        const blk1 = shard1.prepare(`SELECT page_id, block_id FROM page_block_index`).all() as Array<{
          page_id: string
          block_id: string
        }>
        assert.deepEqual(blk1.map((r) => ({ ...r })), [{ page_id: 'p-1', block_id: 'blk-1' }])

        const cov1 = shard1.prepare(`SELECT page_id FROM page_block_cover`).all() as Array<{ page_id: string }>
        assert.deepEqual(cov1.map((r) => r.page_id), ['p-1'])

        // Deleting ws_1 must NOT evict ws_10's open handle or seed cache
        assert.equal(deleteWorkspaceShardForBase(legacyPath, 'ws_1'), true)
        assert.equal(existsSync(workspaceDataDir('ws_1', root)), false)
        assert.equal(existsSync(workspaceDataDir('ws_10', root)), true)
        const snap10 = shard10.prepare(`SELECT record_id FROM editor_yjs_snapshots`).all() as Array<{ record_id: string }>
        assert.deepEqual(snap10.map((r) => r.record_id), ['p-10'])
      } finally {
        try {
          shard1.close()
        } catch {
          /* already closed by deleteWorkspaceShard */
        }
        shard10.close()
      }
    } finally {
      legacyDb.close()
    }
  })
})

test('maxOpenWorkspaceShards defaults to 32 (desktop) / 128 (cloud) and WorkspaceShardLruCache evicts idle shards with WAL TRUNCATE', async () => {
  const prevPoolMax = process.env.BIU_SQLITE_POOL_MAX
  const prevOnline = process.env.BIU_ONLINE
  const prevMode = process.env.BIU_DEPLOYMENT_MODE
  delete process.env.BIU_SQLITE_POOL_MAX
  delete process.env.BIU_ONLINE
  delete process.env.BIU_DEPLOYMENT_MODE
  try {
    assert.equal(DEFAULT_MAX_WORKSPACE_SHARDS_DESKTOP, 32)
    assert.equal(DEFAULT_MAX_WORKSPACE_SHARDS_CLOUD, 128)
    assert.equal(maxOpenWorkspaceShards(), 32)
    process.env.BIU_ONLINE = '1'
    assert.equal(maxOpenWorkspaceShards(), 128)
    process.env.BIU_SQLITE_POOL_MAX = '64'
    assert.equal(maxOpenWorkspaceShards(), 64)
  } finally {
    if (prevPoolMax === undefined) delete process.env.BIU_SQLITE_POOL_MAX
    else process.env.BIU_SQLITE_POOL_MAX = prevPoolMax
    if (prevOnline === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = prevOnline
    if (prevMode === undefined) delete process.env.BIU_DEPLOYMENT_MODE
    else process.env.BIU_DEPLOYMENT_MODE = prevMode
  }

  await withTempHome(async (root) => {
    const basePath = biuSqlitePath(root)
    const evicted: string[] = []
    const cache = new WorkspaceShardLruCache<import('node:sqlite').DatabaseSync>(
      (db, key) => {
        evicted.push(key)
        db.close()
      },
      () => 32,
      { idleTtlMs: 10 * 60 * 1000, sweepIntervalMs: 60_000 },
    )
    try {
      const t0 = 1_000_000
      const shardA = cache.getOrCreate('ws-idle-a', () => openWorkspaceBiuForBase(basePath, 'ws-idle-a'), t0)
      const shardB = cache.getOrCreate('ws-active-b', () => openWorkspaceBiuForBase(basePath, 'ws-active-b'), t0)
      shardA
        .prepare('INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('p1', 'Idle Page', null, '[]', '', t0, t0)
      shardB
        .prepare('INSERT INTO pages (id, title, parent_id, depends_on_json, emoji, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('p2', 'Active Page', null, '[]', '', t0, t0)

      // Touch shardB at t0 + 9m so only shardA exceeds 10m idle TTL at t0 + 11m
      cache.get('ws-active-b', t0 + 9 * 60 * 1000)
      const count = cache.evictIdle(t0 + 11 * 60 * 1000)
      assert.equal(count, 1)
      assert.deepEqual(evicted, ['ws-idle-a'])
      assert.equal(cache.size, 1)
      assert.equal(sharedWorkspaceShardCount(), 1)
    } finally {
      cache.dispose()
    }
  })
})
