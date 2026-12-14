// @vitest-environment node
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, test } from 'vitest'
import { Context } from 'cordis'
import * as Y from 'yjs'
import { runWithAccount, runWithRequestWorkspace } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import type { SqlDriverPort } from '@biu/host-runtime/ports'
import { PostgresSqlDriver } from '@biu/host-drivers-cloud/pg-driver'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { readEditorDocRecordAsync } from '@biu/host-storage/editor-content'
import { YJS_DOC_FIELD, yDocToEditorDoc } from '@biu/host-storage/yjs-doc-codec'
import {
  YJS_WIRE_MSG,
  decodeYjsWireFrame,
  encodeYjsWireFrame,
  type YjsWireFrame,
} from '@biu/type-file-system/yjs-wire'
import type { CollectionSpec, DbRecord } from '@biu/type-file-system'
import { CommentsStore } from '../../../core-editor/src/host/comments-store.ts'
import { queryCommentsListPageAsync } from '../../../core-editor/src/host/comments-collection.ts'
import { DatabaseService } from './index.ts'
import { TagStore } from './tags-store.ts'
import { PageRevisionStore } from './page-revisions-store.ts'
import { RecordViewsStore } from './record-views.ts'
import { SavedViewsStore } from './saved-views.ts'
import { SharesStore } from './shares-store.ts'
import { ContentTurnStore } from './content-turn-store.ts'
import { createYjsWsGateway, type YjsGatewaySocket } from './yjs-ws-gateway.ts'

class MockWsSocket extends EventEmitter implements YjsGatewaySocket {
  readyState = 1
  readonly received: YjsWireFrame[] = []
  private readonly waiters: Array<{
    predicate: (frame: YjsWireFrame) => boolean
    resolve: (frame: YjsWireFrame) => void
  }> = []

  send(data: Uint8Array | Buffer | string): void {
    const bytes =
      typeof data === 'string'
        ? Buffer.from(data)
        : new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    const frame = decodeYjsWireFrame(bytes)
    assert.ok(frame)
    this.received.push(frame)
    for (let i = 0; i < this.waiters.length; i += 1) {
      const w = this.waiters[i]!
      if (w.predicate(frame)) {
        this.waiters.splice(i, 1)
        w.resolve(frame)
        break
      }
    }
  }

  sendFromClient(frame: YjsWireFrame): void {
    this.emit('message', Buffer.from(encodeYjsWireFrame(frame)), true)
  }

  waitForFrame(predicate: (frame: YjsWireFrame) => boolean, timeoutMs = 2000): Promise<YjsWireFrame> {
    for (const f of this.received) {
      if (predicate(f)) return Promise.resolve(f)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout waiting for Yjs frame')), timeoutMs)
      this.waiters.push({
        predicate,
        resolve: (frame) => {
          clearTimeout(timer)
          resolve(frame)
        },
      })
    })
  }
}

function makeInMemoryPagesSpec(): CollectionSpec {
  const rows = new Map<string, DbRecord>()
  return {
    id: 'pages',
    path: '/pages',
    label: '页面',
    records: { create: true, update: true, delete: true, allocateId: true },
    schema: {
      builtins: ['appearance', 'tag', 'order', 'audit', 'recordViews'],
      contentField: 'content',
      contentBackend: 'editorContent',
      labelField: 'title',
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        content: { type: 'file', label: '正文', writable: true },
        parentId: { type: 'string', label: '父级', writable: true },
        dependsOn: { type: 'multi-ref', label: '依赖', writable: true },
      },
    },
    list: async (q) => {
      const all = [...rows.values()]
      if (q?.ids?.length) {
        const set = new Set(q.ids)
        return all.filter((r) => set.has(r.id))
      }
      return all
    },
    get: async (id) => rows.get(id) ?? null,
    create: async (items) => {
      const now = Date.now()
      return items.map((item) => {
        const id = String(item.id || `p-${rows.size + 1}`)
        const rec: DbRecord = {
          id,
          title: String(item.title ?? 'Untitled'),
          parentId: String(item.parentId ?? ''),
          dependsOn: Array.isArray(item.dependsOn) ? item.dependsOn : [],
          createdAt: now,
          updatedAt: now,
        }
        rows.set(id, rec)
        return rec
      })
    },
    update: async (id, patch) => {
      const cur = rows.get(id)
      if (!cur) throw new Error(`unknown record: /pages/${id}`)
      const next = { ...cur, ...patch, updatedAt: Date.now() }
      rows.set(id, next)
      return next
    },
    remove: async (q) => {
      const ids = q?.ids ?? []
      for (const id of ids) rows.delete(id)
      return ids
    },
  }
}

async function runFullAsyncSuite(rootDriver: SqlDriverPort, workspaceId: string) {
  await runWithRequestWorkspace(workspaceId, async () => {
    const wsDriver = rootDriver.forWorkspace(workspaceId)

    // 1. TagStore + RecordMetaStore
    const tags = new TagStore()
    tags.setSqlDriver(rootDriver)
    const pack = await tags.upsertAsync(
      {
        id: 'task-meta',
        label: '任务属性',
        fields: [
          { key: 'status', label: '状态', type: 'select' },
          { key: 'labels', label: '分类', type: 'multi-select' },
          { key: 'score', label: '分值', type: 'number' },
        ],
      },
      'tag notes body',
    )
    assert.equal(pack.id, 'task-meta')
    assert.equal(await tags.notesAsync('task-meta'), 'tag notes body')
    assert.equal((await tags.listAsync()).length, 1)

    await tags.writeRecordTagAsync(
      '/pages',
      'p1',
      { tags: ['task-meta'], values: { 'task-meta': { status: 'open', labels: ['alpha', 'beta'], score: 42 } } },
      'Page 1',
    )
    await tags.writeRecordTagAsync(
      '/pages',
      'p2',
      { tags: ['task-meta'], values: { 'task-meta': { status: 'done', labels: ['beta'], score: 99 } } },
      'Page 2',
    )

    const groups = await tags.attributeGroupsAsync('/pages', 'tag::task-meta::labels', ['p1', 'p2', 'p3'])
    assert.ok(groups)
    assert.deepEqual(groups, [
      { key: 'alpha', total: 1 },
      { key: 'beta', total: 2 },
      { key: '', total: 1 },
    ])

    const observed = await tags.observedFieldOptionsAsync('task-meta')
    assert.deepEqual(observed.labels, ['beta', 'alpha'])
    assert.equal((await tags.filledFieldCountsAsync())['task-meta']?.status, 2)
    assert.equal((await tags.stampCountsAsync())['task-meta'], 2)
    assert.deepEqual([...(await tags.stampedIdsAsync('/pages', 'task-meta'))].sort(), ['p1', 'p2'])
    assert.equal((await tags.collectAsync('task-meta')).items.length, 2)

    await tags.writeRecordMetaAsync('/pages', 'p1', { emoji: '🚀', sortOrder: 'a0' })
    assert.equal((await tags.recordMetaAsync('/pages', 'p1'))?.emoji, '🚀')
    await tags.writeRecordBannerAsync('/pages', 'p1', { kind: 'image', url: 'https://example.com/b.png' })
    assert.equal((await tags.recordBannerAsync('/pages', 'p1'))?.kind, 'image')
    assert.equal((await tags.listBannerGalleryAsync()).length, 1)

    await tags.replaceAssetRefsAsync('/pages', 'p1', ['img-1.png', 'img-2.png'])
    assert.deepEqual(await tags.listedAttachmentNamesAsync('/pages', 'p1'), ['img-1.png', 'img-2.png'])
    assert.equal((await tags.recordsReferencingAssetAsync('img-1.png')).length, 1)

    await tags.markDeletedAsync('/pages', 'p2')
    assert.equal(await tags.isDeletedAsync('/pages', 'p2'), true)
    assert.equal((await tags.deletedIdsAsync('/pages')).has('p2'), true)
    await tags.restoreDeletedAsync('/pages', 'p2')
    assert.equal(await tags.isDeletedAsync('/pages', 'p2'), false)

    // 2. PageRevisionStore
    const revisions = new PageRevisionStore()
    const r1 = await revisions.recordAsync(wsDriver, {
      recordId: 'p1',
      op: 'create',
      actor: { kind: 'user', id: 'u1', name: 'Alice' },
      title: 'Title 1',
      body: 'line 1\nline 2',
      fields: { title: 'Title 1' },
      now: 1000,
    })
    assert.ok(r1 && r1.id > 0 && r1.version === 1)
    const r2 = await revisions.recordAsync(wsDriver, {
      recordId: 'p1',
      op: 'content',
      actor: { kind: 'user', id: 'u1', name: 'Alice' },
      title: 'Title 1',
      body: 'line 1\nline 2\nline 3',
      fields: { title: 'Title 1' },
      now: 1000 + 600_000,
    })
    assert.ok(r2 && r2.version === 2)
    const revList = await revisions.listAsync(wsDriver, 'p1')
    assert.equal(revList.total, 2)
    const revDetail = await revisions.getAsync(wsDriver, 'p1', r2.id)
    assert.equal(revDetail?.body, 'line 1\nline 2\nline 3')
    assert.equal(revDetail?.prevBody, 'line 1\nline 2')

    // 3. RecordViewsStore
    const recordViews = new RecordViewsStore()
    recordViews.setSqlDriver(rootDriver)
    await recordViews.writeAsync('/pages', 'p1', {
      views: [{ id: 'v1', name: 'Custom', kind: 'sandbox', file: 'v1.jsx' }],
    })
    const rv = await recordViews.readAsync('/pages', 'p1')
    assert.equal(rv.views.length, 1)
    assert.equal((await recordViews.readAllForCollectionAsync('/pages')).size, 1)

    // 4. SavedViewsStore
    const sv = new SavedViewsStore()
    sv.setWorkspaceResolver(() => workspaceId)
    sv.setSqlDriver(rootDriver)
    await sv.ensureWorkspaceHydratedAsync(workspaceId)
    sv.ensureSeedViews('/pages', { path: '/pages', label: '页面' }, workspaceId)
    sv.applyPatch('/pages', { upsert: [{ id: 'custom-v', name: 'Board View', mode: 'board' }] }, 'u1', workspaceId)
    await sv.flushAsync()
    const svReloaded = new SavedViewsStore()
    svReloaded.setWorkspaceResolver(() => workspaceId)
    svReloaded.setSqlDriver(rootDriver)
    await svReloaded.ensureWorkspaceHydratedAsync(workspaceId)
    assert.ok(svReloaded.viewsFor('/pages', 'u1', workspaceId).some((v) => v.id === 'custom-v'))

    // 5. SharesStore
    const shares = new SharesStore()
    shares.setSqlDriver(rootDriver)
    const share = await shares.upsertAsync({
      kind: 'record',
      collection: '/pages',
      recordId: 'p1',
      password: 'secret-pw',
      workspaceId,
      createdBy: 'u1',
    })
    assert.equal(share.hasPassword, true)
    assert.equal(await shares.verifyPasswordAsync(share.token, 'secret-pw'), true)
    assert.equal(await shares.verifyPasswordAsync(share.token, 'wrong'), false)
    assert.equal((await shares.getAsync(share.token))?.recordId, 'p1')
    assert.equal((await shares.findRecordAsync('/pages', 'p1', workspaceId))?.token, share.token)
    assert.equal((await shares.listRecordsAsync('/pages', workspaceId)).length, 1)
    await shares.revokeRecordAsync('/pages', 'p1', workspaceId)
    assert.equal(await shares.getAsync(share.token), null)

    // 6. ContentTurnStore
    const turns = new ContentTurnStore()
    turns.setSqlDriver(rootDriver)
    await turns.recordAsync({
      sessionId: 'sess-1',
      turn: 1,
      path: '/pages/p1',
      title: 'Page 1',
      before: 'hello',
      after: 'hello\nworld',
    })
    await turns.recordOpAsync('sess-1', 1, { op: 'update', path: '/pages/p1', title: 'Page 1' })
    assert.equal((await turns.summariesAsync('sess-1', 1)).length, 1)
    assert.equal((await turns.listOpsAsync('sess-1', 1)).length, 1)
    assert.equal((await turns.snapshotAsync('sess-1', 1, '/pages/p1'))?.after, 'hello\nworld')

    // 7. CommentsStore + queryCommentsListPageAsync (case-insensitive order, inListSql, no sqlite_master)
    const comments = new CommentsStore()
    comments.openSqlDriver(rootDriver)
    const c1 = await comments.createAsync({ body: 'Beta note', targetPath: '/pages/p1', author: 'bob', workspaceId })
    const c2 = await comments.createAsync({ body: 'alpha note', targetPath: '/pages/p1', author: 'Alice', workspaceId })
    const listedComments = await comments.listAsync('/pages/p1', { workspaceId })
    assert.equal(listedComments.length, 2)
    const pageRes = await queryCommentsListPageAsync(wsDriver, {
      ids: [c1.id, c2.id],
      q: 'note',
      sortField: 'author',
      sortDir: 'asc',
      limit: 10,
      offset: 0,
    })
    assert.ok(pageRes)
    assert.equal(pageRes.total, 2)
    assert.equal(pageRes.rows[0]?.author, 'Alice')
    assert.equal(pageRes.rows[1]?.author, 'bob')
    await comments.updateAsync(c1.id, { status: 'resolved' }, { workspaceId })
    assert.equal((await comments.getAsync(c1.id, { workspaceId }))?.status, 'resolved')
    assert.equal(await comments.removeAsync(c1.id, { workspaceId }), true)

    // 8. DatabaseService + YjsWsGateway end-to-end on ctx.sqlDriver
    const ctx = new Context()
    ctx.provide('sqlDriver' as never)
    ctx.set('sqlDriver' as never, rootDriver as never)
    const db = new DatabaseService(ctx)
    db.register(makeInMemoryPagesSpec())

    const created = await db.create('/pages', { id: 'doc-1', title: 'Collab Page', content: 'Initial paragraph' })
    assert.equal(created.kind, 'created')
    const contentBefore = await db.content('/pages/doc-1')
    assert.equal(contentBefore.value, 'Initial paragraph')

    const updatedContent = await db.writeContent('/pages/doc-1', 'Updated paragraph via async write')
    assert.equal(updatedContent.value, 'Updated paragraph via async write')
    assert.ok((updatedContent.version ?? 0) >= 2)

    const gateway = createYjsWsGateway({ ctx, db, tags: db.tags }, { mountHttpWs: false, projectDebounceMs: 10 })
    try {
      const sockA = new MockWsSocket()
      const sockB = new MockWsSocket()
      gateway.attachSocket(sockA, { accountId: 'u1', workspaceId })
      gateway.attachSocket(sockB, { accountId: 'u2', workspaceId })

      sockA.sendFromClient({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: '/pages/doc-1', stateVector: new Uint8Array(0) })
      const subA = await sockA.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)
      assert.equal(subA.type, YJS_WIRE_MSG.SUBSCRIBED)

      sockB.sendFromClient({ type: YJS_WIRE_MSG.SUBSCRIBE, docPath: '/pages/doc-1', stateVector: new Uint8Array(0) })
      await sockB.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)

      const clientDoc = new Y.Doc()
      Y.applyUpdate(clientDoc, subA.diffUpdate)
      const svBefore = Y.encodeStateVector(clientDoc)
      const rootFrag = clientDoc.getXmlFragment(YJS_DOC_FIELD)
      const para = new Y.XmlElement('paragraph')
      para.setAttribute('blockId', 'blk-yjs-1')
      para.insert(0, [new Y.XmlText('Hello from async Yjs!')])
      rootFrag.insert(rootFrag.length, [para])
      const delta = Y.encodeStateAsUpdate(clientDoc, svBefore)

      sockA.sendFromClient({ type: YJS_WIRE_MSG.SYNC_UPDATE, docPath: '/pages/doc-1', update: delta })
      const ack = await sockA.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_ACK)
      assert.equal(ack.type, YJS_WIRE_MSG.SYNC_ACK)
      const peerUpdate = await sockB.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_UPDATE)
      assert.equal(peerUpdate.type, YJS_WIRE_MSG.SYNC_UPDATE)

      await gateway.flushPendingProjectionsAsync()
      const projected = await readEditorDocRecordAsync(wsDriver, '/pages', 'doc-1')
      assert.ok(projected.body.includes('Hello from async Yjs!'))
      assert.ok(projected.doc && yDocToEditorDoc(clientDoc).content.length >= 2)
      clientDoc.destroy()
    } finally {
      gateway.dispose()
    }
    // 9. Cloud RBAC end-to-end: real CollabStore + AuthorizationService + DatabaseService + YjsWsGateway
    // Passing an unmigrated dummy ':memory:' DatabaseSync guarantees ANY sync DB access in CollabStore /
    // AuthorizationService explodes immediately (both SQLite and PostgreSQL!).
    const dummyDb = new DatabaseSync(':memory:')
    try {
    const collab = new CollabStore(dummyDb, rootDriver)
    await collab.ensureReadyAsync()
    const rbacEmail = `alice-${Date.now()}-${Math.random().toString(36).slice(2, 6)}@rbac-dual.test`
    const alice = await collab.registerAsync('Alice RBAC', Date.now(), 'pass123456', rbacEmail)
    const rbacWs = await collab.createWorkspaceAsync(alice.id, 'RBAC Parity WS')
    const rbacWsDriver = rootDriver.forWorkspace(rbacWs.id)

    const rbacCtx = new Context()
    rbacCtx.provide('sqlDriver' as never)
    rbacCtx.set('sqlDriver' as never, rootDriver as never)
    rbacCtx.provide('account' as never)
    rbacCtx.set(
      'account' as never,
      {
        store: collab,
        authorization: collab.authorization,
        workspaceLocation: () => 'cloud' as const,
      } as never,
    )
    const rbacDb = new DatabaseService(rbacCtx)
    rbacDb.register(makeInMemoryPagesSpec())

    await runWithAccount(alice.id, () =>
      runWithRequestWorkspace(rbacWs.id, async () => {
        await rbacDb.tags.upsertAsync({
          id: 'tag-rbac',
          label: '状态',
          fields: [{ key: 'stage', label: '阶段', type: 'select', enum: ['Todo', 'Done'] }],
        })
        await rbacDb.recordTagOwnershipAsync('tag-rbac')

        const createdRbac = await rbacDb.create('/pages', {
          id: 'rbac-p1',
          title: 'RBAC Page',
          content: 'Initial RBAC content',
          tag: { tags: ['tag-rbac'], values: { 'tag-rbac': { stage: 'Todo' } } },
        })
        assert.equal(createdRbac.kind, 'created')

        const listedAll = await rbacDb.list('/pages')
        assert.equal(listedAll.total, 1)
        const listedPersonal = await rbacDb.list('/pages', { $scope: 'personal' })
        assert.equal(listedPersonal.total, 1)

        const statRes = await rbacDb.stat('/pages/rbac-p1')
        assert.equal(statRes.kind, 'record')
        const readRes = await rbacDb.read('/pages/rbac-p1')
        assert.equal(readRes.kind, 'record')

        const updatedRbac = await rbacDb.update('/pages/rbac-p1', {
          title: 'RBAC Page Edited',
          tag: { tags: ['tag-rbac'], values: { 'tag-rbac': { stage: 'Done' } } },
        })
        assert.equal(updatedRbac.value.title, 'RBAC Page Edited')

        const grpRes = await rbacDb.attributeGroups('/pages', 'tag::tag-rbac::stage')
        assert.ok(grpRes.groups?.some((g) => g.key === 'Done' && g.total === 1))

        await rbacDb.remove('/pages', { ids: ['rbac-p1'] })
        const trashRes = await rbacDb.listTrash()
        assert.equal(trashRes.items.length, 1)
        await rbacDb.restore('/pages', { ids: ['rbac-p1'] })

        const rbacGateway = createYjsWsGateway(
          { ctx: rbacCtx, db: rbacDb, tags: rbacDb.tags },
          { mountHttpWs: false, projectDebounceMs: 10 },
        )
        try {
          const sock = new MockWsSocket()
          rbacGateway.attachSocket(sock, { accountId: alice.id, workspaceId: rbacWs.id })
          sock.sendFromClient({
            type: YJS_WIRE_MSG.SUBSCRIBE,
            docPath: '/pages/rbac-p1',
            stateVector: new Uint8Array(0),
          })
          const sub = await sock.waitForFrame((f) => f.type === YJS_WIRE_MSG.SUBSCRIBED)
          assert.equal(sub.type, YJS_WIRE_MSG.SUBSCRIBED)

          const doc = new Y.Doc()
          Y.applyUpdate(doc, sub.diffUpdate)
          const sv = Y.encodeStateVector(doc)
          const para = new Y.XmlElement('paragraph')
          para.setAttribute('blockId', 'blk-rbac-1')
          para.insert(0, [new Y.XmlText('RBAC Yjs edit')])
          doc.getXmlFragment(YJS_DOC_FIELD).insert(doc.getXmlFragment(YJS_DOC_FIELD).length, [para])
          sock.sendFromClient({
            type: YJS_WIRE_MSG.SYNC_UPDATE,
            docPath: '/pages/rbac-p1',
            update: Y.encodeStateAsUpdate(doc, sv),
          })
          await sock.waitForFrame((f) => f.type === YJS_WIRE_MSG.SYNC_ACK)
          await rbacGateway.flushPendingProjectionsAsync()
          const projected = await readEditorDocRecordAsync(rbacWsDriver, '/pages', 'rbac-p1')
          assert.ok(projected.body.includes('RBAC Yjs edit'))
          doc.destroy()
        } finally {
          rbacGateway.dispose()
        }
      }),
    )
    if (rootDriver.dropWorkspace) {
      await rootDriver.dropWorkspace(rbacWs.id).catch(() => undefined)
    }
    } finally {
      dummyDb.close()
    }
  })
}

function listSqliteFilesRecursively(rootDir: string): string[] {
  const found: string[] = []
  const stack = [rootDir]
  while (stack.length) {
    const dir = stack.pop()!
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (/\.(sqlite|sqlite-wal|sqlite-shm)$/i.test(entry.name)) found.push(full)
    }
  }
  return found
}

describe('Dual-engine native async stores & Yjs WS gateway (SQLite + PostgreSQL)', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!()
    }
  })

  test('SQLite (SqliteAsyncDriver): all stores, DatabaseService, Comments, and YjsWsGateway run natively async', async () => {
    const driver = new SqliteAsyncDriver({ path: ':memory:' })
    cleanups.push(() => driver.close())
    await runFullAsyncSuite(driver, 'ws_sqlite_parity')
  })

  test('Desktop Sharded SQLite: deletedIdsAsync merges legacy base soft-deletes, shard live rows override stale base, and restore clears both', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'biu-sqlite-shard-deleted-'))
    const prevSharding = process.env.BIU_WORKSPACE_SHARDS
    process.env.BIU_WORKSPACE_SHARDS = '1'
    const basePath = join(dir, 'biu.sqlite')
    const driver = new SqliteAsyncDriver({ path: basePath })
    cleanups.push(async () => {
      await driver.close()
      if (prevSharding === undefined) delete process.env.BIU_WORKSPACE_SHARDS
      else process.env.BIU_WORKSPACE_SHARDS = prevSharding
      rmSync(dir, { recursive: true, force: true })
    })

    const tags = new TagStore()
    tags.setSqlDriver(driver)

    // Seed soft-deleted rows in legacy base SQLite (no workspace ALS)
    await tags.markDeletedAsync('/agents', 'legacy-base-del', 1000)
    await tags.markDeletedAsync('/agents', 'override-live', 1000)

    const wsId = 'ws_sharded_agents'
    await runWithRequestWorkspace(wsId, async () => {
      // Soft-delete one agent in workspace shard; mark override-live as explicitly live (metadata row with deleted_at = NULL)
      await tags.markDeletedAsync('/agents', 'shard-del', 2000)
      await tags.writeRecordMetaAsync('/agents', 'override-live', { emoji: '🤖' })

      const deletedBefore = await tags.deletedIdsAsync('/agents')
      assert.equal(deletedBefore.has('legacy-base-del'), true, 'legacy base soft-delete must be hidden')
      assert.equal(deletedBefore.has('shard-del'), true, 'workspace shard soft-delete must be hidden')
      assert.equal(deletedBefore.has('override-live'), false, 'explicit live row in shard must override stale base marker')
      assert.equal(deletedBefore.has('live-1'), false)

      assert.equal(await tags.isDeletedAsync('/agents', 'legacy-base-del'), true)
      assert.equal(await tags.isDeletedAsync('/agents', 'override-live'), false)

      // Restore legacy-base-del from trash: must clear base deleted_at too so it does NOT stay permanently hidden!
      await tags.restoreDeletedAsync('/agents', 'legacy-base-del')
      const deletedAfterRestore = await tags.deletedIdsAsync('/agents')
      assert.equal(deletedAfterRestore.has('legacy-base-del'), false, 'restored legacy agent must reappear immediately')
      assert.equal(await tags.isDeletedAsync('/agents', 'legacy-base-del'), false)
      assert.equal(deletedAfterRestore.has('shard-del'), true)
    })
  })

  const pgUrl = process.env.BIU_TEST_PG_URL
  test.skipIf(!pgUrl)(
    'PostgreSQL 16 (PostgresSqlDriver): 100% parity, zero public-schema deleted leakage, and cross-pod cache invalidation',
    async () => {
      const prevHome = process.env.BIU_HOME
      const prevDbUrl = process.env.DATABASE_URL
      const pgHome = mkdtempSync(join(tmpdir(), 'biu-pg-dual-stores-'))
      process.env.BIU_HOME = pgHome
      process.env.DATABASE_URL = pgUrl!
      const driver = new PostgresSqlDriver(pgUrl!)
      const wsId = `ws_pg_editor_${Date.now()}`
      cleanups.push(async () => {
        try {
          await driver.executeNative?.(
            `DELETE FROM record_meta WHERE collection = $1 AND record_id = $2`,
            ['/agents', 'public-leaked-agent'],
          )
        } catch {
          /* ignore */
        }
        try {
          await driver.dropWorkspace(wsId)
        } catch {
          /* ignore */
        }
        await driver.close()
        if (prevHome === undefined) delete process.env.BIU_HOME
        else process.env.BIU_HOME = prevHome
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL
        else process.env.DATABASE_URL = prevDbUrl
        rmSync(pgHome, { recursive: true, force: true })
      })
      await runFullAsyncSuite(driver, wsId)

      // 1. Strict PG multi-tenant isolation: public.record_meta soft-deletes must NEVER leak into wsId
      const rootTags = new TagStore()
      rootTags.setSqlDriver(driver)
      await rootTags.markDeletedAsync('/agents', 'public-leaked-agent', Date.now())

      const tagsPodA = new TagStore()
      const tagsPodB = new TagStore()
      tagsPodA.setSqlDriver(driver)
      tagsPodB.setSqlDriver(driver)
      tagsPodA.setDeletedChangeHook(({ workspaceId, collection }) => {
        tagsPodB.invalidateDeletedCache(workspaceId, collection)
      })

      await runWithRequestWorkspace(wsId, async () => {
        const initial = await tagsPodB.deletedIdsAsync('/agents')
        assert.equal(initial.has('public-leaked-agent'), false, 'PG workspace must never read public.record_meta')
        assert.equal(await tagsPodB.isDeletedAsync('/agents', 'public-leaked-agent'), false)

        // 2. Cross-pod cache invalidation via hook (mirrors RealtimeBusPort broadcast)
        await tagsPodA.markDeletedAsync('/agents', 'pod-agent-1', Date.now())
        assert.equal(await tagsPodB.isDeletedAsync('/agents', 'pod-agent-1'), true)
        assert.equal((await tagsPodB.deletedIdsAsync('/agents')).has('pod-agent-1'), true)

        await tagsPodA.restoreDeletedAsync('/agents', 'pod-agent-1')
        assert.equal(await tagsPodB.isDeletedAsync('/agents', 'pod-agent-1'), false)
      })

      assert.deepEqual(
        listSqliteFilesRecursively(pgHome),
        [],
        'expected ZERO SQLite files created under BIU_HOME during PostgreSQL execution',
      )
    },
  )
})
