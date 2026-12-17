import { test } from 'vitest'
import assert from 'node:assert/strict'
import { Context, Service } from 'cordis'
import * as tools from '@biu/host-tools'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseService, apply as applyFileSystem, databaseHttpFailure, listNeedsMatchOverlay, specListQuery } from './index.ts'
import { FileSystemAssets } from './assets-store.ts'
import type { CollectionSchema, CollectionSpec, DbRecord } from '@biu/type-file-system'
import { DATABASE_CHANNEL, isAllocatedRecordId, REQUIRED_RECORD_FIELDS } from '@biu/type-file-system'
import { dataCollection, isDataOverviewSource } from './data-collection.ts'
import { tagsCollection } from './tags-collection.ts'
import { SavedViewsStore, viewsCollection } from './saved-views.ts'
import { trashCollection } from './trash-collection.ts'
import { openAndMigrateBiu } from '@biu/host-drivers-local/sqlite-migrate'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { runWithAccount, runWithAgent } from '@biu/host-runtime/data-paths'
import { CollabStore } from '@biu/host-account/store'
import { workspaceMembersCollection } from '@biu/host-account/workspace-members-collection'
import { seedGroupRecord } from '../web/group-create.ts'
import { matchListFilterRecord } from '../query-logic.ts'
import { savedViewRecordPath } from '../paths.ts'

type CollectionListResult = Extract<Awaited<ReturnType<DatabaseService['list']>>, { kind: 'collection' }>
function asCollection(res: Awaited<ReturnType<DatabaseService['list']>>): CollectionListResult {
  assert.equal(res.kind, 'collection')
  return res as CollectionListResult
}

type ContentWriteResult = Extract<Awaited<ReturnType<DatabaseService['editContent']>>, { ok: true }>
function asContentWrite(res: Awaited<ReturnType<DatabaseService['editContent']>>): ContentWriteResult {
  assert.ok('ok' in res && res.ok)
  return res as ContentWriteResult
}

type DocWriteResult = Extract<Awaited<ReturnType<DatabaseService['editDoc']>>, { ok: true }>
function asDocWrite(res: Awaited<ReturnType<DatabaseService['editDoc']>>): DocWriteResult {
  assert.ok('ok' in res && res.ok)
  return res as DocWriteResult
}

type TagStamp = { tags: string[]; values: Record<string, Record<string, unknown>> }
function tagOf(record: DbRecord): TagStamp {
  return record.tag as TagStamp
}

function createTestDb(ctx: Context): DatabaseService {
  return new DatabaseService(ctx).setSqlDriver(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
}

function provideTestSqlDriver(ctx: Context): SqliteAsyncDriver {
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  ctx.provide('sqlDriver')
  ;(ctx as unknown as Record<string, unknown>).sqlDriver = driver
  return driver
}

function notesCollection(): CollectionSpec {
  const rows = new Map<string, { id: string; title: string; status: string; pinned: boolean }>()
  rows.set('n1', { id: 'n1', title: '草稿', status: 'open', pinned: false })
  rows.set('n2', { id: 'n2', title: '另一篇', status: 'open', pinned: false })
  return {
    id: 'notes',
    path: '/notes',
    label: '笔记',
    view: { moduleId: 'notes-2', route: '/notes-2', title: '笔记2号', order: 40 },
    schema: {
      labelField: 'title',
      builtins: ['all'],
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true, enum: ['open', 'done'] },
        pinned: { type: 'boolean' },
      },
    },
    records: { update: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    update: (id, patch) => {
      const current = rows.get(id)
      if (!current) throw new Error('unknown note')
      const next = { ...current, ...patch, id }
      rows.set(id, next)
      return next
    },
    actions: [
      {
        id: 'pin',
        label: '钉住',
        when: { pinned: false },
        run: (id) => {
          const current = rows.get(id)
          if (!current) throw new Error('unknown note')
          rows.set(id, { ...current, pinned: true })
        },
      },
    ],
  }
}

test('registration supplies public fields and builtin delete without placeholder handlers', async () => {
  const db = createTestDb(new Context())
  let removed = false
  db.register({
    id: 'minimal', path: '/minimal', schema: { fields: { title: { type: 'string', writable: true } } },
    records: { delete: true },
    list: () => [{ id: 'one', title: 'One' }],
    get: (id) => id === 'one' ? { id, title: 'One' } : null,
    remove: () => { removed = true },
    actions: [{ id: 'delete', label: '删除', requiredAction: 'resource:delete' }],
  })
  const stat = await db.stat('/minimal')
  if (stat.kind !== 'collection') throw new Error('expected collection')
  assert.equal(stat.schema.labelField, 'title')
  for (const key of Object.keys(REQUIRED_RECORD_FIELDS)) assert.ok(stat.schema.fields[key], key)
  await db.action('/minimal/one', 'delete')
  assert.equal((await db.listTrash()).items.length, 1)
  assert.equal(removed, false, 'builtin deletion must use the trash instead of hard deletion')
  assert.throws(() => db.register({
    id: 'invalid', path: '/invalid', schema: { fields: {} }, list: () => [], get: () => null,
    actions: [{ id: 'custom', label: 'Custom' }],
  } as unknown as CollectionSpec), /action has no handler: custom/)
})

test('database HTTP failures distinguish missing resources from bad requests', () => {
  assert.deepEqual(databaseHttpFailure(new Error('unknown record: /pages/p008')), {
    status: 404,
    body: { error: 'not found', code: 'NOT_FOUND' },
  })
  assert.deepEqual(databaseHttpFailure(new Error('permission denied: INSUFFICIENT_PERMISSION')), {
    status: 403,
    body: { error: 'permission denied', code: 'FORBIDDEN' },
  })
  assert.deepEqual(databaseHttpFailure(new Error('cannot read: /pages/p008/child')), {
    status: 400,
    body: { error: 'Error: cannot read: /pages/p008/child', code: 'BAD_REQUEST' },
  })
})

test('data overview lists each source record, includes tags, and skips other index/system tables', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const notes = notesCollection()
  db.register({ ...notes, view: { ...notes.view!, icon: 'document' } })
  db.register(dataCollection(() => db.collectionsList()))
  db.register(tagsCollection(db.tags, () => [{ id: 'notes', path: '/notes', label: '笔记' }]))
  const listed = await db.list('/data')
  assert.equal(listed.kind, 'collection')
  if (listed.kind !== 'collection') return
  assert.deepEqual(
    listed.items.map((item) => item.id).sort(),
    ['notes::n1', 'notes::n2'],
  )
  assert.equal(listed.items.find((item) => item.id === 'notes::n1')?.table, '笔记2号')
  assert.equal(listed.items.find((item) => item.id === 'notes::n1')?.tableIcon, 'document')
  assert.equal(listed.items.find((item) => item.id === 'notes::n1')?.sourceId, 'n1')
  assert.ok((listed.schema?.actions ?? []).some((action) => action.id === 'pin'))
  assert.ok(!(listed.schema?.actions ?? []).some((action) => action.id === 'open'))
  assert.deepEqual(listed.items.find((item) => item.id === 'notes::n1')?.actionIds, ['pin'])
  const published = db.collectionsList().map((item) => db.publishCollection(item)).find((item) => item.path === '/data')
  assert.equal(published?.view?.inspector, true)
  assert.equal(published?.view?.title, '数据')
  assert.equal(isDataOverviewSource('/tags'), true)
  assert.equal(isDataOverviewSource('/editor-blocks'), true)
  assert.equal(isDataOverviewSource('/views'), true)
  assert.equal(isDataOverviewSource('/notices'), true)
  assert.equal(isDataOverviewSource('/trash'), false)
  assert.equal(isDataOverviewSource('/workspace-members'), false)
  assert.equal(isDataOverviewSource('/data'), false)
  assert.equal(
    readFileSync(resolve(import.meta.dirname, './saved-views.ts'), 'utf8').includes('sidebar: false'),
    true,
  )
  assert.equal(
    readFileSync(resolve(import.meta.dirname, '../../../core-page/src/host/page-blocks-collection.ts'), 'utf8').includes('sidebar: false'),
    true,
  )
  assert.equal(
    readFileSync(resolve(import.meta.dirname, '../../../core-notices/src/host/notices-collection.ts'), 'utf8').includes('sidebar: false'),
    true,
  )
  assert.equal(listed.schema?.fields.title?.writable, true)
  assert.equal(listed.schema?.fields.table?.type, 'select')
  assert.ok((listed.schema?.fields.table?.enum ?? []).includes('笔记2号'))
  const byTable = await db.list('/data', { table: '笔记2号' })
  assert.equal(byTable.kind, 'collection')
  if (byTable.kind === 'collection') {
    assert.ok(byTable.items.length)
    assert.ok(byTable.items.every((item) => item.table === '笔记2号'))
  }
  const written = await db.update('/data/notes::n1', { title: '改了' })
  assert.equal(written.kind, 'record')
  assert.equal(written.path, '/data/notes::n1')
  assert.equal(written.value.id, 'notes::n1')
  assert.equal(written.value.title, '改了')
  assert.equal(written.value.tablePath, '/notes')
  assert.equal(written.value.sourceId, 'n1')
  const source = await db.read('/notes/n1')
  assert.equal(source.kind, 'record')
  if (source.kind === 'record') assert.equal(source.value.title, '改了')
  await db.action('/data/notes::n1', 'pin')
  const pinned = await db.read('/notes/n1')
  assert.equal(pinned.kind, 'record')
  if (pinned.kind === 'record') assert.equal(pinned.value.pinned, true)
})

test('data overview delete forwards to the source collection', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, { id: string; title: string }>([['p1', { id: 'p1', title: '一页' }]])
  db.register({
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { update: true, delete: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    update: (id, patch) => {
      const current = rows.get(id)
      if (!current) throw new Error('missing')
      const next = { ...current, ...patch, id }
      rows.set(id, next)
      return next
    },
    remove: async (query) => {
      for (const id of query.ids ?? []) rows.delete(String(id))
      return [...(query.ids ?? [])].map(String)
    },
  })
  db.register(dataCollection(() => db.collectionsList()))
  await db.remove('/data', { ids: ['pages::p1'], purge: true })
  assert.equal(rows.has('p1'), false)
})

test('root lists registered collections; record read/update follows schema', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())

  const root = await db.list('/')
  assert.equal(root.kind, 'root')
  assert.deepEqual(
    root.items.map((item) => item.path),
    ['/notes'],
  )
  assert.equal(root.items[0]?.view?.moduleId, 'notes-2')

  const listed = await db.list('/notes')
  assert.equal(listed.kind, 'collection')
  if (listed.kind !== 'collection') return
  assert.equal(listed.items.length, 2)
  assert.equal(listed.items[0]?.title, '草稿')

  const slim = await db.list('/notes', undefined, { columns: ['title'] })
  assert.equal(slim.kind, 'collection')
  if (slim.kind !== 'collection') return
  const row = slim.items[0]
  assert.equal(row?.id, 'n1')
  assert.equal(row?.title, '草稿')
  assert.equal(row?.path, '/notes/n1')
  assert.equal(row?.kind, 'record')
  assert.equal('status' in (row ?? {}), false)
  assert.equal(row?.pinned, false)
  const labeled = await db.list('/notes', undefined, { columns: ['label'] })
  assert.equal(labeled.kind, 'collection')
  if (labeled.kind !== 'collection') return
  assert.equal(labeled.items[0]?.title, '草稿')
  assert.equal('status' in (labeled.items[0] ?? {}), false)
  assert.equal(labeled.items[0]?.pinned, false)

  const read = await db.read('/notes/n1')
  assert.equal(read.kind, 'record')
  if (read.kind !== 'record') return
  assert.equal(read.value.status, 'open')

  const written = await db.update('/notes/n1', { status: 'done' })
  assert.equal(written.value.status, 'done')
  await assert.rejects(() => db.update('/notes/n1', { status: 'invalid' }), /value not in enum/)
  await assert.rejects(() => db.update('/notes/n1', { pinned: true }), /not writable/)
  await assert.rejects(() => db.update('/notes/n1', { nope: 1 }), /unknown field: nope\. writable: /)
})

test('html banner is stored by file system and never written as a table field', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const notes = notesCollection()
  const seen: Record<string, unknown>[] = []
  const innerUpdate = notes.update!
  notes.update = async (id, patch) => {
    seen.push({ ...patch })
    return innerUpdate(id, patch)
  }
  db.register(notes)
  const written = await db.update('/notes/n1', { banner: { kind: 'html', html: '<div>cover</div>' } })
  assert.deepEqual(written.value.banner, { kind: 'html', html: '<div>cover</div>' })
  assert.equal(seen.length, 0)
  const read = await db.read('/notes/n1')
  if (read.kind !== 'record') return
  assert.deepEqual(read.value.banner, { kind: 'html', html: '<div>cover</div>' })
  assert.equal('banner' in (await notes.get!('n1') ?? {}), false)
  const listed = await db.list('/notes')
  if (listed.kind !== 'collection') return
  assert.equal('banner' in (listed.items.find((row) => row.id === 'n1') ?? {}), false)
  await db.update('/notes/n1', { banner: null })
  const cleared = await db.read('/notes/n1')
  if (cleared.kind !== 'record') return
  assert.equal('banner' in cleared.value, false)
})

test('each view keeps its own html banner outside list rows', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const seen: Array<{ type: string; payload: Record<string, unknown> }> = []
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
    broadcast(type: string, payload: unknown) {
      seen.push({ type, payload: payload as Record<string, unknown> })
    }
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  const db = ctx.get('database') as DatabaseService
  db.register(notesCollection())
  const allPath = savedViewRecordPath('/notes', 'all')
  await db.update(allPath, { banner: { kind: 'html', html: '<div>all</div>' } })
  assert.ok(
    seen.some((row) => row.type === DATABASE_CHANNEL && row.payload.scope === 'content' && row.payload.path === allPath),
    'view banner update broadcasts content so the open view can subscribe',
  )
  const all = await db.read(allPath)
  if (all.kind !== 'record') return
  assert.deepEqual(all.value.banner, { kind: 'html', html: '<div>all</div>' })
  const created = await db.create('/views', [{ title: '看板', tablePath: '/notes', mode: 'graph' }])
  const boardPath = created.items[0]?.path
  assert.equal(typeof boardPath, 'string')
  await db.update(boardPath!, { banner: { kind: 'htmlframe', html: '<div>board</div>' } })
  const board = await db.read(boardPath!)
  if (board.kind !== 'record') return
  assert.deepEqual(board.value.banner, { kind: 'htmlframe', html: '<div>board</div>' })
  const again = await db.read(allPath)
  if (again.kind !== 'record') return
  assert.deepEqual(again.value.banner, { kind: 'html', html: '<div>all</div>' })
  const listed = await db.list('/views')
  if (listed.kind !== 'collection') return
  assert.ok(listed.items.every((row) => !('banner' in row)))
})

test('computed fields come from list and cannot be written', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register({
    id: 'stats',
    path: '/stats',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        score: { type: 'number', computed: true },
      },
    },
    list: () => [{ id: 'n1', title: 'a', score: 9 }],
    get: () => ({ id: 'n1', title: 'a', score: 9 }),
    records: { update: true },
    update: (id, patch) => ({ id, title: 'a', score: 9, ...patch }),
  })
  const listed = await db.list('/stats')
  assert.equal(listed.kind, 'collection')
  if (listed.kind !== 'collection') return
  assert.equal(listed.schema.fields.score?.computed, true)
  assert.equal(listed.schema.fields.score?.writable, false)
  assert.equal(listed.items[0]?.score, 9)
  await assert.rejects(() => db.update('/stats/n1', { score: 1 }), /not writable/)
})

test('stat returns schema; list can filter by any field', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const stat = await db.stat('/notes')
  assert.equal(stat.kind, 'collection')
  if (stat.kind !== 'collection') return
  assert.equal(stat.schema.fields.status?.enum?.[0], 'open')
  const filtered = await db.list('/notes', { status: 'open' })
  assert.equal(filtered.items.length, 2)
  const empty = await db.list('/notes', { status: 'done' })
  assert.equal(empty.items.length, 0)
})

test('every collection schema includes id, title, createdAt and updatedAt', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const stat = await db.stat('/notes')
  if (stat.kind !== 'collection') return
  assert.equal(stat.schema.labelField, 'title')
  assert.ok(stat.schema.fields.title)
  assert.equal(stat.schema.fields.id?.type, 'string')
  assert.equal(stat.schema.fields.id?.writable, false)
  assert.equal(stat.schema.fields.createdAt?.type, 'datetime')
  assert.equal(stat.schema.fields.updatedAt?.label, '更新时间')
  assert.equal(stat.schema.fields.content?.type, 'file')
  assert.equal(stat.schema.fields.emoji?.writable, true)
  assert.equal(stat.schema.fields.tags, undefined)
  assert.equal(stat.schema.fields.tag?.type, 'tag')
  assert.equal(stat.schema.fields.tag?.label, '标签')
  assert.equal(stat.schema.fields.tag?.writable, true)
  assert.equal(stat.schema.fields.parentId?.type, 'ref')
  assert.equal(stat.schema.fields.parentId?.writable, true)
  assert.equal(stat.schema.fields.parentId?.label, '父级')
  assert.equal(stat.schema.fields.dependsOn?.type, 'multi-ref')
  assert.equal(stat.schema.fields.dependsOn?.writable, true)
  assert.equal(stat.schema.fields.dependsOn?.label, '依赖')
  assert.equal(stat.schema.fields.createdBy?.type, 'person')
  assert.equal(stat.schema.fields.createdBy?.writable, false)
  assert.equal(stat.schema.fields.createdBy?.label, '创建人')
  assert.equal(stat.schema.fields.updatedBy?.type, 'person')
  assert.equal(stat.schema.fields.updatedBy?.writable, false)
  assert.equal(stat.schema.fields.updatedBy?.multiple, true)
  assert.equal(stat.schema.fields.updatedBy?.label, '编辑人')
  assert.equal(stat.schema.contentField, 'content')
  const tagged = await db.update('/notes/n1', { tag: { tags: ['dp'], values: { dp: { complexity: 'O(n)' } } } })
  assert.deepEqual(tagged.value.tag, { tags: ['dp'], values: { dp: { complexity: 'O(n)' } } })
  await db.tags.replaceAsync([{ id: 'dp', label: '动态规划', fields: [] }])
  const byLabel = await db.list('/notes', undefined, { q: '动态规划' })
  assert.equal(byLabel.items.length, 1)
  const byFilter = await db.list('/notes', { tag: 'dp' })
  assert.equal(byFilter.items.length, 1)
  await assert.rejects(() => db.update('/notes/n1', { createdAt: Date.now() }), /not writable/)
  await assert.rejects(() => db.update('/notes/n1', { createdBy: { kind: 'system', name: '系统' } }), /not writable/)
  await assert.rejects(() => db.update('/notes/n1', { updatedBy: { kind: 'system', name: '系统' } }), /not writable/)
  await assert.rejects(() => db.update('/notes/n1', { id: 'other' }), /not writable/)
})

test('parentId is a ref and dependsOn is a multi-ref within the same table', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const parented = await db.update('/notes/n1', { parentId: 'n2' })
  assert.equal(parented.value.parentId, 'n2')
  const deps = await db.update('/notes/n1', { dependsOn: ['n2'] })
  assert.deepEqual(deps.value.dependsOn, ['n2'])
  await assert.rejects(() => db.update('/notes/n1', { parentId: 'missing' }), /unknown record/)
  await assert.rejects(() => db.update('/notes/n1', { dependsOn: ['missing'] }), /unknown record/)
  await assert.rejects(() => db.update('/notes/n1', { parentId: 'n1' }), /itself/)
  await assert.rejects(() => db.update('/notes/n1', { dependsOn: ['n1'] }), /itself/)
})

test('custom ref fields also stay inside the same table', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['n1', { id: 'n1', title: 'a', related: '' }],
    ['n2', { id: 'n2', title: 'b', related: '' }],
  ])
  db.register({
    id: 'refs',
    path: '/notes',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        related: { type: 'ref', writable: true },
        also: { type: 'multi-ref', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const linked = await db.update('/notes/n1', { related: 'n2', also: ['n2'] })
  assert.equal(linked.value.related, 'n2')
  assert.deepEqual(linked.value.also, ['n2'])
  await assert.rejects(() => db.update('/notes/n1', { related: 'missing' }), /unknown record/)
})

test('stamps agent createdBy with the session title from /sessions', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const mascot = { shape: 'pebble', color: 'orange', eye: 1 }
  const sessions = new Map<string, { id: string; title: string; mascot: typeof mascot }>([
    ['sess-agent-1', { id: 'sess-agent-1', title: '蓝团爱', mascot }],
  ])
  db.register({
    id: 'sessions',
    path: '/agents',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    list: () => [...sessions.values()],
    get: (id) => sessions.get(id) ?? null,
    peek: (id: string) => sessions.get(id),
  } as CollectionSpec)
  const written = await runWithAgent('sess-agent-1', () => db.update('/notes/n1', { status: 'done' }))
  const actor = { kind: 'agent', name: '蓝团爱', agentId: 'sess-agent-1', mascot }
  assert.deepEqual(written.value.createdBy, actor)
  assert.deepEqual(written.value.updatedBy, [actor])
  sessions.set('sess-agent-1', { id: 'sess-agent-1', title: '蓝团爱改名', mascot: { shape: 'cube', color: 'blue', eye: 2 } })
  const listed = asCollection(await db.list('/notes', undefined, { columns: ['title', 'createdBy', 'updatedBy'] }))
  assert.deepEqual(listed.items[0]?.createdBy, {
    kind: 'agent',
    name: '蓝团爱改名',
    agentId: 'sess-agent-1',
    mascot: { shape: 'cube', color: 'blue', eye: 2 },
  })
})

test('updates stamp createdBy and updatedBy from the current actor', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const written = await db.update('/notes/n1', { status: 'done' })
  assert.deepEqual(written.value.createdBy, { kind: 'user', name: '用户' })
  assert.deepEqual(written.value.updatedBy, [{ kind: 'user', name: '用户' }])
  await assert.rejects(() => db.update('/notes/n1', { updatedBy: { kind: 'system', name: '系统' } }), /not writable/)
  const again = await db.update('/notes/n1', { status: 'open' })
  assert.deepEqual(again.value.createdBy, { kind: 'user', name: '用户' })
  assert.deepEqual(again.value.updatedBy, [{ kind: 'user', name: '用户' }])
})

test('later editors append to updatedBy and leave createdBy alone', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  db.register({
    id: 'sessions',
    path: '/agents',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    list: () => [{ id: 'sess-a', title: '甲' }],
    get: (id) => (id === 'sess-a' ? { id: 'sess-a', title: '甲' } : null),
    peek: (id: string) => (id === 'sess-a' ? { id: 'sess-a', title: '甲' } : undefined),
  } as CollectionSpec)
  await db.update('/notes/n1', { status: 'done' })
  const second = await runWithAgent('sess-a', () => db.update('/notes/n1', { status: 'open' }))
  assert.deepEqual(second.value.createdBy, { kind: 'user', name: '用户' })
  assert.deepEqual(second.value.updatedBy, [
    { kind: 'user', name: '用户' },
    { kind: 'agent', name: '甲', agentId: 'sess-a' },
  ])
})

test('person fields accept user system and agent values', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([['n1', { id: 'n1', title: 'a', owner: null }]])
  db.register({
    id: 'people',
    path: '/people',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        owner: { type: 'person', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const written = await db.update('/people/n1', { owner: { kind: 'agent', name: '指挥', agentId: 'sess-1' } })
  assert.deepEqual(written.value.owner, { kind: 'agent', name: '指挥', agentId: 'sess-1' })
  const system = await db.update('/people/n1', { owner: '系统' })
  assert.deepEqual(system.value.owner, { kind: 'system', name: '系统' })
})

test('update accepts url image and attachment values', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['n1', { id: 'n1', title: 'a', link: '', cover: '', file: '' }],
  ])
  db.register({
    id: 'media',
    path: '/media',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        link: { type: 'url', writable: true },
        cover: { type: 'image', writable: true },
        file: { type: 'attachment', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const written = await db.update('/media/n1', {
    link: 'https://example.com',
    cover: 'https://example.com/a.png',
    file: { name: 'a.pdf', href: 'https://example.com/a.pdf' },
  })
  assert.equal(written.value.link, 'https://example.com')
  const bare = await db.update('/media/n1', { link: 'example.com/x' })
  assert.equal(bare.value.link, 'https://example.com/x')
  const emptied = await db.update('/media/n1', { link: '' })
  assert.equal(emptied.value.link, '')
  assert.equal(written.value.cover, 'https://example.com/a.png')
  assert.equal((written.value.file as { name: string }).name, 'a.pdf')
  const local = await db.update('/media/n1', { cover: '/page-covers/red.png' })
  assert.equal(local.value.cover, '/page-covers/red.png')
  const many = await db.update('/media/n1', { cover: ['/page-covers/red.png', 'https://example.com/b.png'] })
  assert.deepEqual(many.value.cover, ['/page-covers/red.png', 'https://example.com/b.png'])
  const manyFiles = await db.update('/media/n1', {
    file: [
      { name: 'a.pdf', href: 'https://cdn.example/a.pdf' },
      { name: 'b.pdf', href: 'https://cdn.example/b.pdf' },
    ],
  })
  assert.equal(Array.isArray(manyFiles.value.file), true)
  const emptyPack = await db.update('/media/n1', { file: '' })
  assert.equal(emptyPack.value.file, '')
  await assert.rejects(() => db.update('/media/n1', { link: 'javascript:alert(1)' }), /expected url/)
  await assert.rejects(() => db.update('/media/n1', { cover: 'javascript:alert(1)' }), /expected image/)
  const hashed = `${'ab'.repeat(32)}.md`
  await db.update('/media/n1', { file: { name: '规划.md', href: `/api/db/file/${hashed}` } })
  assert.equal((await db.tags.recordsReferencingAssetAsync(hashed)).length, 1)
})

test('content is omitted from list/read and served on its own path', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['n1', { id: 'n1', title: 'a', content: { kind: 'note', body: { a: 1 } } }],
  ])
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        content: { type: 'file', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const listed = await db.list('/docs')
  assert.equal('content' in (listed as { items: Array<Record<string, unknown>> }).items[0]!, false)
  const read = await db.read('/docs/n1')
  assert.equal(read.kind, 'record')
  if (read.kind !== 'record') return
  assert.equal('content' in read.value, false)
  const body = await db.content('/docs/n1')
  assert.deepEqual(body.value, { kind: 'note', body: { a: 1 } })
  const written = await db.writeContent('/docs/n1', { kind: 'note', body: { a: 2 } })
  assert.deepEqual(written.value, { kind: 'note', body: { a: 2 } })
  const cleared = await db.writeContent('/docs/n1', '')
  assert.equal(cleared.value, '')
  assert.equal((await db.content('/docs/n1')).value, '')
})

test('editor content exposes a version and rejects stale writes', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const row = { id: 'p1', title: 'Page', content: '' }
  db.register({
    id: 'pages',
    path: '/pages',
    schema: {
      contentField: 'content',
      contentBackend: 'editorContent',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        content: { type: 'file', writable: true },
      },
    },
    list: () => [row],
    get: () => row,
    update: (_id, patch) => Object.assign(row, patch),
  })
  const initial = await db.content('/pages/p1')
  assert.equal(initial.version, 0)
  const first = await db.writeContent('/pages/p1', 'one', initial.version)
  assert.equal(first.version, 1)
  assert.ok(Number(first.updatedAt) > 0)
  await assert.rejects(() => db.writeContent('/pages/p1', 'stale', initial.version), /正文版本冲突/)
  const current = await db.content('/pages/p1')
  assert.equal(current.value, 'one')
  assert.equal(current.version, 1)
})

test('writeContent string fields keep JSON objects instead of [object Object]', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['b1', { id: 'b1', title: '块', data: '{"html":"old"}' }],
  ])
  db.register({
    id: 'editor-blocks',
    path: '/editor-blocks',
    schema: {
      contentField: 'data',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string' },
        data: { type: 'string', writable: true },
      },
    },
    records: { update: true },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const written = await db.writeContent('/editor-blocks/b1', { html: '<p>new</p>', deck: false })
  assert.equal(written.field, 'data')
  assert.equal(written.value, '{"html":"<p>new</p>","deck":false}')
  const updated = await db.update('/editor-blocks/b1', { data: { html: '<b>via update</b>' } })
  assert.equal(updated.value.data, '{"html":"<b>via update</b>"}')
})

test('page-block records whose id starts with / still read from /editor-blocks/', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const id = '/pages::p001::ab12cd34'
  const row = { id, title: '刊头', collection: '/pages', pageId: 'p001', blockId: 'ab12cd34' }
  db.register({
    id: 'editor-blocks',
    path: '/editor-blocks',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' } } },
    list: () => [row],
    get: (next) => (next === id ? row : undefined),
  })
  const got = await db.read(`/editor-blocks/${id}`)
  assert.equal(got.kind, 'record')
  assert.equal((got as { value?: { id?: string } }).value?.id, id)
})

test('editContent view/str_replace/replace_lines/insert/write', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['n1', { id: 'n1', title: 'a', content: 'one\ntwo\nthree\nfour' }],
  ])
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        content: { type: 'file', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const viewed = await db.editContent('/docs/n1', { command: 'view', view_range: [2, 3] })
  assert.equal(viewed.command, 'view')
  assert.equal(viewed.truncated, true)
  assert.match(String(viewed.text), /2\ttwo/)
  assert.equal('value' in viewed, false)
  const replaced = asContentWrite(await db.editContent('/docs/n1', { command: 'str_replace', old_str: 'two', new_str: 'TWO' }))
  assert.equal(replaced.ok, true)
  assert.equal(replaced.start_line, 2)
  assert.equal(replaced.end_line, 2)
  assert.equal('value' in replaced, false)
  assert.equal((await db.content('/docs/n1')).value, 'one\nTWO\nthree\nfour')
  const lined = asContentWrite(await db.editContent('/docs/n1', { command: 'replace_lines', start_line: 3, end_line: 4, new_str: 'C\nD' }))
  assert.equal(lined.start_line, 3)
  assert.equal(lined.end_line, 4)
  assert.equal((await db.content('/docs/n1')).value, 'one\nTWO\nC\nD')
  const inserted = asContentWrite(await db.editContent('/docs/n1', { command: 'insert', insert_line: 1, new_str: 'mid' }))
  assert.equal(inserted.start_line, 2)
  assert.equal((await db.content('/docs/n1')).value, 'one\nmid\nTWO\nC\nD')
  const written = asContentWrite(await db.editContent('/docs/n1', { command: 'write', value: 'done' }))
  assert.equal(written.start_line, 1)
  assert.equal((await db.content('/docs/n1')).value, 'done')
})

test('editContent view projects mention titles and writes drop labels', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const pages = new Map<string, Record<string, unknown>>([['p053', { id: 'p053', title: '现在的标题' }]])
  const docs = new Map<string, Record<string, unknown>>([
    ['n1', { id: 'n1', title: 'a', content: '见 [@ id="page/p053" label="未命名页面"]' }],
  ])
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    list: (query) => {
      const rows = [...pages.values()] as { id: string }[]
      return query?.ids?.length ? rows.filter((row) => query.ids!.includes(row.id)) : rows
    },
    get: (id) => pages.get(id) as { id: string } | undefined,
  })
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        content: { type: 'file', writable: true },
      },
    },
    list: () => [...docs.values()] as { id: string }[],
    get: (id) => docs.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...docs.get(id), ...patch, id }
      docs.set(id, next)
      return next as { id: string }
    },
  })
  const viewed = await db.editContent('/docs/n1', { command: 'view' })
  assert.match(String(viewed.text), /label="现在的标题"/)
  const replaced = asContentWrite(await db.editContent('/docs/n1', {
    command: 'str_replace',
    old_str: '见 [@ id="page/p053" label="现在的标题"]',
    new_str: '见 [@ id="page/p053" label="不要存"] 了',
  }))
  assert.equal(replaced.ok, true)
  assert.equal((await db.content('/docs/n1')).value, '见 [@ id="page/p053"] 了')
})

test('editContent find_replace supports unique, all and regex modes', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['n1', { id: 'n1', title: 'a', content: 'one two two\nthree two' }],
  ])
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        content: { type: 'file', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  // all=false still enforces uniqueness
  await assert.rejects(
    () => db.editContent('/docs/n1', { command: 'find_replace', old_str: 'two', new_str: 'X' }),
    /not unique/,
  )
  const all = asContentWrite(await db.editContent('/docs/n1', { command: 'find_replace', old_str: 'two', new_str: 'X', all: true }))
  assert.equal(all.ok, true)
  assert.equal(all.replaced, 3)
  assert.equal((await db.content('/docs/n1')).value, 'one X X\nthree X')
  const regex = asContentWrite(await db.editContent('/docs/n1', {
    command: 'find_replace',
    old_str: '\\s+',
    new_str: ' ',
    regex: true,
    all: true,
  }))
  assert.equal(regex.replaced, 4)
  assert.equal((await db.content('/docs/n1')).value, 'one X X three X')
})

test('editContent write accepts from a local file and rejects value+from together', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['n1', { id: 'n1', title: 'a', content: 'old' }],
  ])
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        content: { type: 'file', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const dir = await mkdtemp(join(tmpdir(), 'db-content-from-'))
  const file = join(dir, 'body.md')
  await writeFile(file, '# 来自文件\n\n正文内容\n')
  const written = asContentWrite(await db.editContent('/docs/n1', { command: 'write', from: file }))
  assert.equal(written.ok, true)
  assert.equal((await db.content('/docs/n1')).value, '# 来自文件\n\n正文内容\n')
  const both = asContentWrite(await db.editContent('/docs/n1', { command: 'write', from: file, value: 'x' }))
  assert.equal(both.ok, true)
  assert.equal((await db.content('/docs/n1')).value, '# 来自文件\n\n正文内容\n')
  await assert.rejects(() => db.editContent('/docs/n1', { command: 'write', from: join(dir, 'nope.md') }), /cannot read from/)
})

test('editContent insert/str_replace/replace_lines accept from in place of new_str', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['n1', { id: 'n1', title: 'a', content: 'one\ntwo\nthree' }],
  ])
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        content: { type: 'file', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const dir = await mkdtemp(join(tmpdir(), 'db-content-from-edit-'))
  const insertFile = join(dir, 'insert.md')
  const replaceFile = join(dir, 'replace.md')
  const linesFile = join(dir, 'lines.md')
  await writeFile(insertFile, 'mid-from-file')
  await writeFile(replaceFile, 'TWO')
  await writeFile(linesFile, 'C\nD')
  const inserted = asContentWrite(await db.editContent('/docs/n1', {
    command: 'insert',
    insert_line: 1,
    from: insertFile,
    new_str: 'ignored-short',
  }))
  assert.equal(inserted.ok, true)
  assert.equal((await db.content('/docs/n1')).value, 'one\nmid-from-file\ntwo\nthree')
  const replaced = await db.editContent('/docs/n1', { command: 'str_replace', old_str: 'two', from: replaceFile })
  assert.equal((await db.content('/docs/n1')).value, 'one\nmid-from-file\nTWO\nthree')
  const lined = asContentWrite(await db.editContent('/docs/n1', { command: 'replace_lines', start_line: 4, end_line: 4, from: linesFile }))
  assert.equal((await db.content('/docs/n1')).value, 'one\nmid-from-file\nTWO\nC\nD')
  assert.equal(lined.start_line, 4)
  assert.equal(lined.end_line, 5)
})

test('editAsset views and writes referenced attachments as content-addressed files', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.assets = new FileSystemAssets(await mkdtemp(join(tmpdir(), 'db-asset-')))
  const rows = new Map<string, Record<string, unknown>>([
    ['p1', { id: 'p1', title: '页', notes: '{"file":"assets/board.json"}' }],
  ])
  db.register({
    id: 'pages',
    path: '/pages',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        notes: { type: 'file', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const listed = await db.editAsset('/pages/p1', { command: 'view' })
  assert.equal(listed.command, 'view')
  const missing = (listed as { assets: Array<{ name: string; missing?: boolean }> }).assets
  assert.equal(missing[0]?.name, 'board.json')
  assert.equal(missing[0]?.missing, true)
  const written = await db.editAsset('/pages/p1', {
    command: 'write',
    name: 'board.json',
    value: '{"elements":[]}',
    block_id: 'e4945888',
    kind: 'core',
    source: 'block:e4945888:board',
  })
  assert.equal(written.ok, true)
  assert.match(String(written.name), /^[a-f0-9]{64}\.json$/)
  const viewed = await db.editAsset('/pages/p1', { command: 'view', name: written.name })
  assert.equal(viewed.etag, written.name)
  const dump = join(await mkdtemp(join(tmpdir(), 'db-asset-from-')), 'scene.json')
  await writeFile(dump, '{"elements":[{"id":"a"}]}')
  const fromFile = await db.editAsset('/pages/p1', {
    command: 'write',
    name: 'board.json',
    from: dump,
    block_id: 'e4945888',
    source: 'block:e4945888:board',
  })
  assert.notEqual(fromFile.name, written.name)
  const again = await db.editAsset('/pages/p1', { command: 'view', name: fromFile.name })
  assert.match(String((again as { text?: string }).text), /"id":"a"/)
  await assert.rejects(() => db.editAsset('/pages/p1', { command: 'write', name: 'board.json', etag: again.etag }), /value or from/)
  await assert.rejects(() => db.editAsset('/pages/p1', { command: 'view', name: 'nope.json' }), /not referenced/)
})

test('editAsset can create a new image then reference it from content', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.assets = new FileSystemAssets(await mkdtemp(join(tmpdir(), 'db-asset-img-')))
  const rows = new Map<string, Record<string, unknown>>([
    ['p1', { id: 'p1', title: '页', notes: 'hello' }],
  ])
  db.register({
    id: 'pages',
    path: '/pages',
    schema: {
      contentField: 'notes',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        notes: { type: 'file', writable: true },
      },
    },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => rows.get(id) as { id: string } | undefined,
    records: { update: true },
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const dump = join(await mkdtemp(join(tmpdir(), 'db-img-from-')), 'hero.png')
  await writeFile(dump, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
  const created = await db.editAsset('/pages/p1', {
    command: 'write',
    name: 'hero.png',
    from: dump,
  })
  assert.equal(created.ok, true)
  assert.match(String(created.name), /^[a-f0-9]{64}\.png$/)
  await db.editContent('/pages/p1', {
    command: 'insert',
    insert_line: 1,
    new_str: `![封面](/api/db/file/${created.name})`,
  })
  assert.match(String((await db.content('/pages/p1')).value), new RegExp(created.name.replace('.', '\\.')))
  const missingRef = asContentWrite(await db.editContent('/pages/p1', {
    command: 'insert',
    insert_line: 2,
    new_str: '![缺](/api/db/file/soon.png)',
  }))
  assert.equal(missingRef.ok, true)
  const viewed = await db.editAsset('/pages/p1', { command: 'view', name: 'soon.png' })
  assert.equal(viewed.missing, true)
  assert.equal(viewed.etag, '')
})

test('list paginates collection records and reports total', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, { id: string; title: string }>()
  for (let i = 0; i < 60; i++) rows.set(`n${i}`, { id: `n${i}`, title: `笔记 ${String(i).padStart(2, '0')}` })
  db.register({
    id: 'paged',
    path: '/paged',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
  })
  const first = await db.list('/paged')
  assert.equal(first.kind, 'collection')
  if (first.kind !== 'collection') return
  assert.equal(first.total, 60)
  assert.equal(first.limit, 20)
  assert.equal(first.offset, 0)
  assert.equal(first.items.length, 20)
  const second = await db.list('/paged', undefined, { limit: 20, offset: 50, sortField: 'title', sortDir: 'asc' })
  assert.equal(second.kind, 'collection')
  if (second.kind !== 'collection') return
  assert.equal(second.items.length, 10)
  assert.equal(second.total, 60)
  const found = await db.list('/paged', undefined, { q: '笔记 07', limit: 20 })
  assert.equal(found.kind, 'collection')
  if (found.kind !== 'collection') return
  assert.equal(found.total, 1)
  assert.equal(found.items[0]?.id, 'n7')
})

test('list defaults to title so start/stop cannot reshuffle the table', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register({
    id: 'plug',
    path: '/plug',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' } } },
    list: () => [
      { id: 'b', title: 'Beta', updatedAt: 9 },
      { id: 'a', title: 'Alpha', updatedAt: 1 },
    ],
    get: () => null,
  })
  const listed = await db.list('/plug')
  assert.equal(listed.kind, 'collection')
  if (listed.kind !== 'collection') return
  assert.deepEqual(
    listed.items.map((item) => item.id),
    ['a', 'b'],
  )
})

test('apply registers db_* tools', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  const names = ctx.tools.names()
  for (const name of ['db_list', 'db_read', 'db_update', 'db_create', 'db_delete', 'db_restore', 'db_stat', 'db_action', 'db_content', 'db_file', 'db_media']) {
    assert.equal(names.includes(name), true, name)
  }
  for (const name of ['db_list', 'db_read', 'db_stat']) {
    assert.equal(ctx.tools.executionMode(name), 'parallel', name)
  }
  assert.equal(ctx.tools.executionMode('db_update'), 'exclusive')
  assert.equal(ctx.tools.executionMode('db_content', { path: '/pages/p1', command: 'view' }), 'parallel')
  assert.equal(ctx.tools.executionMode('db_content', { path: '/pages/p1', command: 'write', value: 'x' }), 'exclusive')
  assert.equal(ctx.tools.executionMode('db_file', { path: '/pages/p1', command: 'view' }), 'parallel')
  assert.equal(ctx.tools.executionMode('db_media', { path: '/pages/p1', command: 'view' }), 'parallel')
  assert.equal(ctx.tools.executionMode('db_media', { path: '/pages/p1', command: 'write', value: 'x' }), 'exclusive')
  const listed = await ctx.tools.invoke('db_list', { path: '/' })
  assert.equal((listed as { kind: string }).kind, 'root')
  const items = ((listed as { items: Array<{ path: string; view?: { blurb?: string } }> }).items ?? [])
  const paths = items.map((item) => item.path)
  assert.equal(paths.includes('/views'), true)
  assert.equal(paths.includes('/tags'), true)
  assert.equal(paths.includes('/notices'), false)
  assert.equal(paths.includes('/asset-gc'), false)
  assert.equal(paths.includes('/trash'), true)
  const views = items.find((item) => item.path === '/views')
  assert.match(String(views?.view?.blurb ?? ''), /db_list \/views/)
  assert.match(String(views?.view?.blurb ?? ''), /filterTree/)
  assert.match(String(views?.view?.blurb ?? ''), /kind":"rule"/)
  const tags = items.find((item) => item.path === '/tags')
  assert.match(String(tags?.view?.blurb ?? ''), /db_list \/tags/)
})

test('db_create tool ignores empty companion records instead of creating blank rows', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  const received: Array<Record<string, unknown>> = []
  const db = ctx.get('database') as DatabaseService
  db.register({
    id: 'drafts',
    path: '/drafts',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true },
    list: () => [],
    get: () => null,
    create: (rows) => {
      received.push(...rows)
      return rows.map((row, index) => ({ id: `draft-${index}`, ...row }))
    },
  })

  await ctx.tools.invoke('db_create', {
    path: '/drafts',
    records: [{ title: '目标技能' }, {}],
  })

  assert.equal(received.length, 1)
  assert.equal(received[0]?.title, '目标技能')
  assert.ok(isAllocatedRecordId(String(received[0]?.id ?? '')))
  received.length = 0
  await db.create('/drafts', [{}, {}])
  assert.equal(received.length, 1)
  assert.ok(isAllocatedRecordId(String(received[0]?.id ?? '')))
})

test('db_create keeps requested id when unused; allocateId false does not stamp random ids', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  const db = ctx.get('database') as DatabaseService
  const notes: DbRecord[] = []
  db.register({
    id: 'draft-ids',
    path: '/draft-ids',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true },
    list: () => notes,
    get: (id) => notes.find((row) => row.id === id) ?? null,
    create: (rows) => {
      const created = rows.map((row) => ({ id: String(row.id), title: row.title }))
      notes.push(...created)
      return created
    },
  })
  const named = await db.create('/draft-ids', [{ id: 'keep-me', title: '指定' }])
  assert.equal(named.items[0]?.value.id, 'keep-me')
  const auto = await db.create('/draft-ids', [{ title: '随机' }])
  assert.ok(isAllocatedRecordId(String(auto.items[0]?.value.id ?? '')))

  const own: Array<Record<string, unknown>> = []
  db.register({
    id: 'own-ids',
    path: '/own-ids',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true, allocateId: false },
    list: () => [],
    get: () => null,
    create: (rows) => {
      own.push(...rows)
      return rows.map((row, index) => ({ id: String(row.id ?? `own-${index}`), ...row }))
    },
  })
  await db.create('/own-ids', [{ title: '标签式' }])
  assert.deepEqual(own, [{ title: '标签式' }])
})

test('title-only plugin list still returns action when flags', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = [
    { id: 'run', title: '运行中', installed: true, running: true, sandbox: true, builtin: true },
    { id: 'idle', title: '已装', installed: true, sandbox: true },
    { id: 'dev', title: '沙箱', sandbox: true },
  ]
  db.register({
    id: 'plugins',
    path: '/plugins',
    label: '插件',
    schema: {
      labelField: 'title',
      fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' }, builtin: { type: 'boolean' } },
    },
    list: () => rows,
    get: (id) => rows.find((row) => row.id === id) ?? null,
    actions: [
      { id: 'start', label: '运行', when: { installed: true, running: false }, run: async () => ({}) },
      { id: 'stop', label: '停止', when: { installed: true, running: true }, run: async () => ({}) },
      { id: 'pack', label: '安装', when: { sandbox: true, installed: false }, run: async () => ({}) },
      { id: 'uninstall', label: '卸载', when: { installed: true }, run: async () => ({}) },
    ],
  })
  const listed = await db.list('/plugins', undefined, { columns: ['title'] })
  assert.equal(listed.kind, 'collection')
  if (listed.kind !== 'collection') return
  const run = listed.items.find((row) => row.id === 'run')
  const idle = listed.items.find((row) => row.id === 'idle')
  const dev = listed.items.find((row) => row.id === 'dev')
  assert.equal(run?.title, '运行中')
  assert.equal(run?.installed, true)
  assert.equal(run?.running, true)
  assert.equal(run?.sandbox, true)
  assert.equal(run?.builtin, true)
  assert.equal(idle?.installed, true)
  assert.equal(idle?.sandbox, true)
  assert.equal(dev?.sandbox, true)
  assert.equal('status' in (run ?? {}), false)
})

test('db_list columns returns only those fields plus id', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  const db = ctx.get('database') as DatabaseService
  db.register(notesCollection())
  const listed = await ctx.tools.invoke('db_list', { path: '/notes', columns: ['label'] }) as {
    columns: string[]
    rows: unknown[][]
  }
  assert.deepEqual(listed.columns, ['id', 'title', 'pinned'])
  assert.deepEqual(listed.rows[0], ['n1', '草稿', false])
})

test('agent db_stat omits builtin fields; service stat and list still include them', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  const db = ctx.get('database') as DatabaseService
  db.register(notesCollection())
  const serviceStat = await db.stat('/notes')
  if (serviceStat.kind !== 'collection') return
  assert.equal(serviceStat.schema.fields.id?.type, 'string')
  assert.equal(serviceStat.schema.fields.tag?.type, 'tag')
  const listed = asCollection(await db.list('/notes'))
  assert.ok(listed.schema.fields.status)
  const agentStat = (await ctx.tools.invoke('db_stat', { path: '/notes' })) as {
    schema?: { fields?: Record<string, unknown>; records?: unknown }
    caps?: string[]
  }
  assert.equal(agentStat.schema?.fields && 'id' in agentStat.schema.fields, false)
  assert.equal((agentStat.schema?.fields as { tag?: { type?: string } } | undefined)?.tag?.type, 'tag')
  assert.ok(agentStat.schema?.fields && 'status' in agentStat.schema.fields)
  assert.equal(agentStat.schema?.records, undefined)
  assert.ok(agentStat.caps?.includes('list'))
  const agentList = (await ctx.tools.invoke('db_list', { path: '/notes' })) as {
    schema?: unknown
    columns?: string[]
    rows?: unknown[][]
    items?: unknown
  }
  assert.equal(agentList.schema, undefined)
  assert.equal(agentList.items, undefined)
  assert.ok(agentList.columns?.includes('id'))
  assert.ok(agentList.columns?.includes('title'))
  assert.equal(agentList.columns?.includes('path'), false)
  assert.ok((agentList.rows?.length ?? 0) >= 1)
  const updated = (await ctx.tools.invoke('db_update', { path: '/notes/n1', fields: { status: 'done' } })) as {
    ok?: boolean
    path?: string
    value?: unknown
  }
  assert.deepEqual(updated, { ok: true, path: '/notes/n1' })

  // Token-saving options: db_list count_only, db_read paths, db_stat include_tags
  const counted = (await ctx.tools.invoke('db_list', { path: '/notes', count_only: true })) as { path: string; total: number }
  assert.equal(counted.path, '/notes')
  assert.ok(counted.total >= 1)

  const batchRead = (await ctx.tools.invoke('db_read', { paths: ['/notes/n1'] })) as { items?: unknown[] }
  assert.equal(batchRead.items?.length, 1)

  const statWithTags = (await ctx.tools.invoke('db_stat', { path: '/notes', include_tags: true })) as {
    tags?: unknown[]
  }
  assert.ok(Array.isArray(statWithTags.tags))

  // On a writable-content collection (/docs): db_update body + db_read include_content + db_content outline & grep
  const docRow: DbRecord = { id: 'd1', title: '优化页', content: '' }
  db.register({
    id: 'docs',
    path: '/docs',
    label: '文档',
    schema: {
      contentField: 'content',
      fields: {
        title: { type: 'string', label: '标题', writable: true },
        content: { type: 'file', label: '正文', writable: true },
      },
    },
    records: { update: true },
    list: () => [docRow],
    get: (id) => (id === 'd1' ? docRow : undefined),
    update: (_id, patch) => {
      Object.assign(docRow, patch)
      return docRow
    },
  })
  await ctx.tools.invoke('db_update', {
    path: '/docs/d1',
    fields: { title: '优化页2' },
    content: '# 标题\n\n正文 foo\n\n## 第二节\n\n内容',
  })
  const readWithContent = (await ctx.tools.invoke('db_read', { path: '/docs/d1', include_content: true })) as {
    content?: { text?: string }
  }
  assert.match(readWithContent.content?.text ?? '', /正文 foo/)

  const outline = (await ctx.tools.invoke('db_content', { path: '/docs/d1', command: 'outline' })) as {
    headings?: Array<{ line: number; title: string }>
  }
  assert.equal(outline.headings?.length, 2)
  assert.equal(outline.headings?.[1]?.title, '第二节')

  const grepped = (await ctx.tools.invoke('db_content', { path: '/docs/d1', command: 'view', grep: 'foo' })) as {
    matched?: number
    text?: string
  }
  assert.equal(grepped.matched, 1)
  assert.match(grepped.text ?? '', /正文 foo/)

  // Strict schema & unified naming checks: no aliases, no unknown args, no silent fallback
  await assert.rejects(
    () => ctx.tools.invoke('db_update', { path: '/notes/n1', content: { status: 'done' } }),
    /invalid argument "content"/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_update', { path: '/notes/n1', fields: { status: 'done' }, markdown: '# hi' }),
    /unknown argument\(s\) for db_update: markdown/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_update', { path: '/notes/n1', fields: {} }),
    /fields must include at least one field to update/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_content', { path: '/notes/n1', mode: 'write', content: '# hi' }),
    /unknown argument\(s\) for db_content: mode, content/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_content', { path: '/notes/n1', old_str: 'a', new_str: 'b' }),
    /command is required/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_list', { path: '/notes', sortDir: 'DESC' }),
    /invalid argument "sortDir"/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_doc', { path: '/notes/n1' }),
    /unknown tool: db_doc/,
  )
  await assert.rejects(
    () => ctx.tools.invoke('db_asset', { path: '/notes/n1' }),
    /unknown tool: db_asset/,
  )
})


test('db_list on a table broadcasts inspector working then done', async () => {
  const seen: Array<{ type: string; payload: unknown }> = []
  const ctx = new Context()
  await ctx.plugin(tools)
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
    broadcast(type: string, payload: unknown) {
      seen.push({ type, payload })
    }
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  await runWithAgent('s1', () => ctx.tools.invoke('db_list', { path: '/views' }))
  const reveals = seen.filter((item) => {
    const payload = item.payload as { reveal?: { collection?: string }; phase?: string }
    return item.type === 'database' && payload?.reveal?.collection === '/views'
  })
  assert.equal((reveals[0]?.payload as { phase?: string; agentId?: string }).phase, 'working')
  assert.equal((reveals[0]?.payload as { agentId?: string }).agentId, 's1')
  assert.equal((reveals.at(-1)?.payload as { phase?: string; agentId?: string }).phase, 'done')
  assert.equal((reveals.at(-1)?.payload as { agentId?: string }).agentId, 's1')
  const before = seen.length
  await ctx.tools.invoke('db_list', { path: '/' })
  const extra = seen.slice(before).filter((item) => {
    const payload = item.payload as { reveal?: unknown }
    return item.type === 'database' && payload?.reveal
  })
  assert.equal(extra.length, 0)
})

test('db_create /views reveals the source table and view', async () => {
  const seen: Array<{ type: string; payload: unknown }> = []
  const ctx = new Context()
  await ctx.plugin(tools)
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
    broadcast(type: string, payload: unknown) {
      seen.push({ type, payload })
    }
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  const db = ctx.get('database') as DatabaseService
  db.register(notesCollection())
  const created = await runWithAgent('s1', () =>
    ctx.tools.invoke('db_create', {
      path: '/views',
      records: [{ tablePath: '/notes', title: '看板', mode: 'graph' }],
    }),
  ) as { ids?: string[] }
  const id = created.ids?.[0]
  assert.equal(typeof id, 'string')
  const viewId = String(id).split('::')[1]
  assert.equal(typeof viewId, 'string')
  const done = [...seen].reverse().find((item) => {
    const payload = item.payload as { phase?: string; reveal?: { collection?: string; viewId?: string } }
    return item.type === 'database' && payload?.phase === 'done' && payload.reveal?.collection === '/notes'
  })
  const payload = done?.payload as {
    agentId?: string
    reveal?: { collection?: string; viewId?: string }
    savedView?: { name?: string; mode?: string }
  }
  assert.equal(payload.agentId, 's1')
  assert.equal(payload.reveal?.viewId, viewId)
  assert.equal(payload.savedView?.name, '看板')
  assert.equal(payload.savedView?.mode, 'graph')
})

test('register rejects duplicate view route and nav title', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const dupRoute = notesCollection()
  dupRoute.id = 'notes-b'
  dupRoute.path = '/notes-b'
  dupRoute.view = { ...dupRoute.view!, moduleId: 'notes-b' }
  assert.throws(() => db.register(dupRoute), /路由重复/)
  const dupName = notesCollection()
  dupName.id = 'notes-c'
  dupName.path = '/notes-c'
  dupName.view = { moduleId: 'notes-c', route: '/notes-c', title: '笔记2号' }
  assert.throws(() => db.register(dupName), /名称重复/)
})

test('allowMissing actions can run before the record exists', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, { id: string; title: string }>()
  db.register({
    id: 'notes',
    path: '/notes',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' } } },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    actions: [
      {
        id: 'seed',
        label: 'seed',
        allowMissing: true,
        run: (id) => {
          rows.set(id, { id, title: 'seeded' })
          return { id }
        },
      },
    ],
  })
  const done = await db.action('/notes/n9', 'seed')
  assert.equal(done.kind, 'record')
  if (done.kind !== 'record') return
  assert.deepEqual(done.result, { id: 'n9' })
  assert.equal((await db.read('/notes/n9')).kind, 'record')
})

test('registered actions run when when-clause matches', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const stat = await db.stat('/notes')
  assert.equal(stat.kind, 'collection')
  if (stat.kind !== 'collection') return
  assert.equal(stat.schema.actions?.[0]?.id, 'pin')
  assert.equal('run' in (stat.schema.actions?.[0] ?? {}), false)
  const pinned = await db.action('/notes/n1', 'pin')
  assert.equal(pinned.kind, 'record')
  if (pinned.kind !== 'record') return
  assert.equal((pinned.value as unknown as { pinned: boolean }).pinned, true)
  await assert.rejects(() => db.action('/notes/n1', 'pin'), /not available/)
})

test('agent-only actions stay in schema but have empty placement', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register({
    ...notesCollection(),
    actions: [
      { id: 'pin', label: '钉住', when: { pinned: false }, run: async () => ({}) },
      { id: 'progress', label: '进度', for: 'agent', run: async () => ({}) },
    ],
  })
  const stat = await db.stat('/notes')
  if (stat.kind !== 'collection') return
  const progress = stat.schema.actions?.find((item) => item.id === 'progress')
  assert.equal(progress?.for, 'agent')
  assert.deepEqual(progress?.placement, [])
  assert.equal(JSON.parse(JSON.stringify(progress)).for, 'agent')
})

test('create and delete follow records caps declared at register', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, { id: string; title: string }>()
  rows.set('n1', { id: 'n1', title: '草稿' })
  db.register({
    id: 'notes',
    path: '/notes',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { create: true, delete: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (incoming) =>
      incoming.map((fields) => {
        const id = `n${rows.size + 1}`
        const row = { id, title: typeof fields.title === 'string' ? fields.title : '未命名' }
        rows.set(id, row)
        return row
      }),
    remove: (query) => {
      const ids = query.ids ?? []
      for (const id of ids) {
        if (!rows.delete(id)) throw new Error('unknown')
      }
      return ids
    },
  })
  const stat = await db.stat('/notes')
  assert.equal(stat.kind, 'collection')
  if (stat.kind !== 'collection') return
  assert.equal(stat.schema.records?.create, true)
  assert.equal(stat.schema.records?.delete, true)
  assert.equal((stat.caps as string[]).includes('create'), true)
  assert.equal((stat.caps as string[]).includes('delete'), true)
  const created = await db.create('/notes', [{ title: '新笔记' }, { title: '第二篇' }])
  assert.equal(created.items.length, 2)
  assert.equal(created.items[0]?.value.title, '新笔记')
  const listed = await db.list('/notes')
  if (listed.kind !== 'collection') return
  assert.equal(listed.items.length, 3)
  await db.remove('/notes', { ids: [String(created.items[0]?.value.id)] })
  const afterOne = await db.list('/notes')
  if (afterOne.kind !== 'collection') return
  assert.equal(afterOne.items.length, 2)
  await db.remove('/notes', { q: '第二篇' })
  const after = await db.list('/notes')
  if (after.kind !== 'collection') return
  assert.equal(after.items.length, 1)
  await assert.rejects(() => db.remove('/notes', {}), /delete requires/)
})

test('delete parks records in trash and restore puts them back', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, { id: string; title: string }>([['n1', { id: 'n1', title: '草稿' }]])
  db.register({
    id: 'notes',
    path: '/notes',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { create: true, delete: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: () => [],
    remove: (query) => {
      const ids = query.ids ?? []
      for (const id of ids) rows.delete(id)
      return ids
    },
  })
  const gone = await db.remove('/notes', { ids: ['n1'] })
  assert.equal((gone as { trash?: boolean }).trash, true)
  const listed = await db.list('/notes')
  if (listed.kind !== 'collection') return
  assert.equal(listed.items.length, 0)
  assert.equal(rows.has('n1'), true)
  await assert.rejects(() => db.read('/notes/n1'), /unknown record/)
  const bin = await db.listTrash()
  assert.equal(bin.items.length, 1)
  assert.equal(bin.items[0]?.title, '草稿')
  await db.restore('/notes', { ids: ['n1'] })
  const back = await db.list('/notes')
  if (back.kind !== 'collection') return
  assert.equal(back.items.length, 1)
  await db.remove('/notes', { ids: ['n1'], purge: true })
  assert.equal(rows.has('n1'), false)
})

test('sessions delete parks in trash until purge', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, { id: string; title: string }>([['s1', { id: 's1', title: '代理' }]])
  db.register({
    id: 'sessions',
    path: '/agents',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { create: true, delete: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: () => [],
    remove: (query) => {
      const ids = query.ids ?? []
      for (const id of ids) rows.delete(id)
      return ids
    },
  })
  const gone = await db.remove('/agents', { ids: ['s1'] })
  assert.equal((gone as { trash?: boolean }).trash, true)
  assert.equal(rows.has('s1'), true)
  const listed = await db.list('/agents')
  if (listed.kind !== 'collection') return
  assert.equal(listed.items.length, 0)
  await db.restore('/agents', { ids: ['s1'] })
  const back = await db.list('/agents')
  if (back.kind !== 'collection') return
  assert.equal(back.items.length, 1)
  await db.remove('/agents', { ids: ['s1'], purge: true })
  assert.equal(rows.has('s1'), false)
})

test('trash collection lists deleted rows and restore/delete actions', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, { id: string; title: string }>([['n1', { id: 'n1', title: '草稿' }]])
  db.register({
    id: 'notes',
    path: '/notes',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { create: true, delete: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: () => [],
    remove: (query) => {
      const ids = query.ids ?? []
      for (const id of ids) rows.delete(id)
      return ids
    },
  })
  db.register(trashCollection(db))
  await db.remove('/notes', { ids: ['n1'] })
  const listed = await db.list('/trash')
  if (listed.kind !== 'collection') return
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0]?.id, 'notes::n1')
  assert.equal(listed.items[0]?.title, '草稿')
  assert.equal(listed.items[0]?.table, 'notes')
  const actions = listed.schema.actions?.map((item) => item.id) ?? []
  assert.deepEqual(actions, ['restore', 'delete'])
  await db.action('/trash/notes::n1', 'restore')
  const live = await db.list('/notes')
  if (live.kind !== 'collection') return
  assert.equal(live.items.length, 1)
  const empty = await db.list('/trash')
  if (empty.kind !== 'collection') return
  assert.equal(empty.items.length, 0)
  await db.remove('/notes', { ids: ['n1'] })
  await db.action('/trash/notes::n1', 'delete')
  assert.equal(rows.has('n1'), false)
  const gone = await db.list('/trash')
  if (gone.kind !== 'collection') return
  assert.equal(gone.items.length, 0)
})

test('tag catalog is workspace-wide and collect uses sqlite stamps', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const pages = new Map<string, Record<string, unknown>>([['p1', { id: 'p1', title: '首页' }]])
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { builtins: ['tag'], fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { update: true },
    list: () => [...pages.values()] as { id: string }[],
    get: (id) => pages.get(id) as { id: string } | undefined,
    update: (id, patch) => {
      const next = { ...pages.get(id), ...patch, id }
      pages.set(id, next)
      return next as { id: string }
    },
  })
  await db.tags.replaceAsync([{ id: 'dp', label: '动态规划', fields: [] }])
  await db.update('/notes/n1', { tag: { tags: ['dp'], values: {} } })
  await db.update('/pages/p1', { tag: { tags: ['dp'], values: {} } })
  const collected = await db.collectTag('动态规划')
  assert.equal(collected.tag?.id, 'dp')
  assert.equal(collected.items.length, 2)
  assert.deepEqual(collected.items.map((item) => item.path).sort(), ['/notes/n1', '/pages/p1'])
})

test('listing /tags with tag filter returns stamped records as a table', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  db.register(tagsCollection(db.tags, () => [{ id: 'notes', path: '/notes', label: '笔记' }]))
  await db.tags.replaceAsync([{ id: 'dp', label: '动态规划', fields: [{ key: 'complexity', type: 'string', label: '复杂度' }] }])
  await db.update('/notes/n1', { tag: { tags: ['dp'], values: { dp: { 复杂度: 'O(n)' } } } })
  const listed = await db.list('/tags', { tagId: 'dp' })
  if (listed.kind !== 'collection') return
  assert.equal(listed.items.length, 1)
  assert.equal(listed.items[0]?.id, 'notes::n1')
  assert.equal(listed.items[0]?.table, '笔记')
  assert.equal(listed.items[0]?.sourceId, 'n1')
  assert.equal(listed.items[0]?.complexity, 'O(n)')
  assert.equal(listed.schema.fields.complexity?.label, '复杂度')
  assert.deepEqual(listed.schema.columns, ['title', 'table', 'complexity'])
})

test('tag list filter asks the collection only for stamped ids', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['a', { id: 'a', title: 'A' }],
    ['b', { id: 'b', title: 'B' }],
  ])
  let listed: string[] | undefined
  db.register({
    id: 'notes',
    path: '/notes',
    schema: { builtins: ['tag'], fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { update: true },
    list: (query) => {
      listed = query?.ids
      if (query?.ids) return query.ids.map((id) => rows.get(id)).filter(Boolean) as { id: string }[]
      return [...rows.values()] as { id: string }[]
    },
    get: (id) => rows.get(id) as { id: string } | undefined,
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
  })
  const empty = await db.list('/notes', { tag: 'dp' })
  if (empty.kind !== 'collection') return
  assert.equal(empty.items.length, 0)
  assert.equal(listed, undefined)
  await db.tags.replaceAsync([{ id: 'dp', label: '动态规划', fields: [] }])
  await db.update('/notes/a', { tag: { tags: ['dp'], values: {} } })
  listed = undefined
  const filtered = await db.list('/notes', { tag: 'dp' })
  if (filtered.kind !== 'collection') return
  assert.deepEqual(listed, ['a'])
  assert.equal(filtered.items.length, 1)
  assert.equal(filtered.items[0]?.id, 'a')
})

test('tag schema can be written on tables that cannot update other fields', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([['p1', { id: 'p1', title: 'Demo' }]])
  db.register({
    id: 'plugins',
    path: '/plugins',
    label: '插件',
    schema: { builtins: ['tag', 'appearance'], fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' } } },
    records: { update: false, delete: true },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => (rows.get(id) as { id: string } | undefined) ?? null,
    remove: (query) => query.ids ?? [],
  })
  await db.tags.replaceAsync([{ id: 'dp', label: '动态规划', fields: [{ key: 'complexity', type: 'string', label: '复杂度' }] }])
  await assert.rejects(() => db.update('/plugins/p1', { title: '改名' }), /cannot update/)
  const written = await db.update('/plugins/p1', { tag: { tags: ['dp'], values: { dp: { 复杂度: 'O(n)' } } } })
  assert.deepEqual((written.value as { tag?: { tags?: string[] } }).tag?.tags, ['dp'])
  const read = await db.read('/plugins/p1')
  if (read.kind !== 'record') return
  assert.equal((read.value.tag as { values?: { dp?: { complexity?: string } } }).values?.dp?.complexity, 'O(n)')
  const listed = await db.list('/plugins')
  if (listed.kind !== 'collection') return
  assert.deepEqual((listed.items[0]?.tag as { tags?: string[] })?.tags, ['dp'])
  const collected = await db.collectTag('dp')
  assert.equal(collected.items.length, 1)
  assert.equal(collected.items[0]?.path, '/plugins/p1')
  await db.update('/plugins/p1', { emoji: '🔌' })
  const withEmoji = await db.read('/plugins/p1')
  if (withEmoji.kind !== 'record') return
  assert.equal(withEmoji.value.emoji, '🔌')
  assert.deepEqual((withEmoji.value.tag as { tags?: string[] })?.tags, ['dp'])
  await db.update('/plugins/p1', { banner: { kind: 'htmlframe', html: '<script></script>' } })
  const withBanner = await db.read('/plugins/p1')
  if (withBanner.kind !== 'record') return
  assert.deepEqual(withBanner.value.banner, { kind: 'htmlframe', html: '<script></script>' })
  assert.equal(withBanner.value.emoji, '🔌')
})

test('writeContent can persist intro on tables that cannot update other fields', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([['p1', { id: 'p1', title: 'Demo', readme: '' }]])
  db.register({
    id: 'plugins',
    path: '/plugins',
    label: '插件',
    schema: {
      contentField: 'readme',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string' },
        readme: { type: 'file', label: '介绍', writable: true },
      },
    },
    records: { update: false, delete: true },
    list: () => [...rows.values()] as { id: string }[],
    get: (id) => (rows.get(id) as { id: string } | undefined) ?? null,
    update: async (id, patch) => {
      const extra = Object.keys(patch).filter((key) => key !== 'readme')
      if (extra.length) throw new Error(`plugin fields not writable: ${extra.join(', ')}`)
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as { id: string }
    },
    remove: (query) => query.ids ?? [],
  })
  await assert.rejects(() => db.update('/plugins/p1', { title: '改名' }), /cannot update/)
  const written = await db.writeContent('/plugins/p1', '# Demo\n')
  assert.equal(written.field, 'readme')
  assert.equal(written.value, '# Demo\n')
  const body = await db.content('/plugins/p1')
  assert.equal(body.value, '# Demo\n')
})

test('tag records can be read by title after catalog replace', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(tagsCollection(db.tags))
  await db.tags.replaceAsync([{ id: 'tag-3', label: '测试', fields: [] }])
  const byId = await db.read('/tags/tag-3')
  const byTitle = await db.read('/tags/测试')
  assert.equal(byId.kind, 'record')
  assert.equal(byTitle.kind, 'record')
  if (byId.kind === 'record') assert.equal(byId.value.title, '测试')
  if (byTitle.kind === 'record') assert.equal(byTitle.value.id, 'tag-3')
})

test('db_update /tags writes tag field packs', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(tagsCollection(db.tags))
  const created = await db.create('/tags', [{ title: '动态规划' }])
  const id = String(created.items[0]?.value.id)
  const asArray = await db.update(`/tags/${id}`, {
    fields: [{ key: 'complexity', type: 'string', label: '复杂度' }],
  })
  assert.equal(asArray.value.fieldCount, 1)
  assert.equal((await db.tags.getAsync(id))?.fields[0]?.key, 'complexity')
  assert.equal((await db.tags.getAsync(id))?.fields[0]?.label, '复杂度')
  const updated = await db.update(`/tags/${id}`, {
    fields: JSON.stringify([{ key: 'complexity', type: 'string', label: '复杂度' }]),
  })
  assert.equal(updated.value.fieldCount, 1)
  assert.equal((await db.tags.getAsync(id))?.fields[0]?.key, 'complexity')
  await assert.rejects(
    () => db.update(`/tags/${id}`, { fields: [{ key: 'oops', type: 'text' }] }),
    /unknown field type: text\. allowed: /,
  )
  await assert.rejects(
    () => db.update(`/tags/${id}`, { fields: [{ key: '1', type: 'string', label: '甲' }, { key: '2', type: 'number', label: '甲' }] }),
    /duplicate field name/,
  )
  const stat = await db.stat('/tags')
  if (stat.kind === 'collection') {
    assert.equal(stat.schema.fields.fields?.example, '[{"key":"类别","type":"string"}]')
    assert.match(String(stat.schema.fields.fields?.description), /tag::<本标签id>::<字段key>/)
  }
  const views = await db.update(`/tags/${id}`, {
    views: [{ id: '8fdbc4f8', name: '沙盒 1', kind: 'sandbox', file: `tag-view-${id}-8fdbc4f8.jsx`, dataFile: `tag-view-data-${id}-8fdbc4f8.json` }],
  })
  assert.equal((views.value.views as Array<{ id: string }>)[0]?.id, '8fdbc4f8')
  const written = asDocWrite(await db.editDoc(`/tags/${id}`, {
    command: 'write',
    name: `tag-view-${id}-8fdbc4f8.jsx`,
    value: 'export default function App(){return <p>标签沙盒</p>}',
  }))
  assert.equal(written.ok, true)
  const viewed = await db.editDoc(`/tags/${id}`, { name: `tag-view-${id}-8fdbc4f8.jsx` })
  if (viewed.kind === 'doc' && 'text' in viewed) assert.match(String(viewed.text), /标签沙盒/)
  const body = await db.writeContent(`/tags/${id}`, '# 标签说明')
  assert.equal(body.field, 'notes')
  assert.equal(body.value, '# 标签说明')
  const listed = await db.list('/tags')
  if (listed.kind !== 'collection') return
  assert.equal('notes' in listed.items[0]!, false)
  const read = await db.content(`/tags/${id}`)
  assert.equal(read.value, '# 标签说明')
})

test('db_update page tag stores flat property values on the stamp', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const pages = new Map<string, Record<string, unknown>>([['p1', { id: 'p1', title: '爱乐之城' }]])
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { builtins: ['tag'], fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { update: true },
    list: () => [...pages.values()] as { id: string }[],
    get: (id) => pages.get(id) as { id: string } | undefined,
    update: (id, patch) => {
      const next = { ...pages.get(id), ...patch, id }
      pages.set(id, next)
      return next as { id: string }
    },
  })
  db.register(tagsCollection(db.tags))
  const created = await db.create('/tags', [{ title: '电影' }])
  const id = String(created.items[0]?.value.id)
  await db.update(`/tags/${id}`, {
    fields: JSON.stringify([
      { key: 'director', type: 'string', label: '导演' },
      { key: 'year', type: 'number', label: '年份' },
      { key: 'score', type: 'number', label: '评分' },
    ]),
  })
  const tagged = await db.update('/pages/p1', {
    tag: { tags: [id], values: { 导演: '查泽雷', 年份: 2016, 评分: 8.6 } },
  })
  assert.deepEqual(tagged.value.tag, {
    tags: [id],
    values: { [id]: { director: '查泽雷', year: 2016, score: 8.6 } },
  })
  assert.equal((await db.tags.recordTagAsync('/pages', 'p1'))?.values[id]?.director, '查泽雷')
  const merged = await db.update('/pages/p1', { tag: { values: { 导演: 'Damien Chazelle' } } })
  assert.equal(tagOf(merged.value).values[id]?.director, 'Damien Chazelle')
  assert.equal(tagOf(merged.value).values[id]?.year, 2016)
  const cleared = await db.update('/pages/p1', { tag: { values: { 导演: '' } } })
  assert.equal(tagOf(cleared.value).values[id]?.director, '')
  assert.equal(tagOf(cleared.value).values[id]?.year, 2016)

  const awards = await db.create('/tags', [{ title: '奖项' }])
  const awardId = String(awards.items[0]?.value.id)
  await db.update(`/tags/${awardId}`, {
    fields: JSON.stringify([{ key: 'oscar', type: 'boolean', label: '奥斯卡' }]),
  })
  const both = await db.update('/pages/p1', {
    tag: {
      tags: [id, awardId],
      values: {
        [id]: { 导演: '查泽雷' },
        [awardId]: { 奥斯卡: true },
      },
    },
  })
  assert.deepEqual(tagOf(both.value).tags, [id, awardId])
  assert.equal(tagOf(both.value).values[id]?.director, '查泽雷')
  assert.equal(tagOf(both.value).values[id]?.year, 2016)
  assert.equal(tagOf(both.value).values[awardId]?.oscar, true)
  const onlyAward = await db.update('/pages/p1', { tag: { values: { [awardId]: { oscar: false } } } })
  assert.equal(tagOf(onlyAward.value).values[awardId]?.oscar, false)
  assert.equal(tagOf(onlyAward.value).values[id]?.director, '查泽雷')
  const col = `tag::${id}::director`
  const listed = await db.list('/pages', undefined, { columns: [col] })
  if (listed.kind !== 'collection') return
  assert.equal(listed.items[0]?.[col], '查泽雷')
})

test('sandbox patch writes only the current record and this tag', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const pages = new Map<string, Record<string, unknown>>([
    ['p1', { id: 'p1', title: '爱乐之城' }],
    ['p2', { id: 'p2', title: '另一页' }],
  ])
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { builtins: ['tag'], fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { update: true },
    list: () => [...pages.values()] as { id: string }[],
    get: (id) => pages.get(id) as { id: string } | undefined,
    update: (id, patch) => {
      const next = { ...pages.get(id), ...patch, id }
      pages.set(id, next)
      return next as { id: string }
    },
  })
  db.register(tagsCollection(db.tags))
  const movie = await db.create('/tags', [{ title: '电影' }])
  const movieId = String(movie.items[0]?.value.id)
  await db.update(`/tags/${movieId}`, {
    fields: JSON.stringify([
      { key: 'status', type: 'string', label: '状态' },
      { key: 'director', type: 'string', label: '导演' },
    ]),
  })
  const award = await db.create('/tags', [{ title: '奖项' }])
  const awardId = String(award.items[0]?.value.id)
  await db.update(`/tags/${awardId}`, {
    fields: JSON.stringify([{ key: 'oscar', type: 'boolean', label: '奥斯卡' }]),
  })
  await db.update('/pages/p1', {
    tag: { tags: [movieId, awardId], values: { [movieId]: { director: '查泽雷' }, [awardId]: { oscar: true } } },
  })
  const patched = await db.patchTagSandbox('/pages/p1', movieId, { 状态: '进行中' })
  assert.equal(tagOf(patched.value).values[movieId]?.status, '进行中')
  assert.equal(tagOf(patched.value).values[movieId]?.director, '查泽雷')
  assert.equal(tagOf(patched.value).values[awardId]?.oscar, true)
  assert.equal((await db.tags.recordTagAsync('/pages', 'p2'))?.values[movieId]?.status, undefined)
  await assert.rejects(() => db.patchTagSandbox('/pages/p1', movieId, { 奥斯卡: true }), /unknown tag field/)
  await db.update(`/tags/${movieId}`, {
    fields: JSON.stringify([
      { key: 'status', type: 'string', label: '状态' },
      { key: 'director', type: 'string', label: '导演' },
      { key: 'locked', type: 'string', label: '锁定', writable: false },
      { key: 'year', type: 'number', label: '年份' },
    ]),
  })
  await assert.rejects(() => db.patchTagSandbox('/pages/p1', movieId, { locked: 'x' }), /not writable/)
  await assert.rejects(() => db.patchTagSandbox('/pages/p1', movieId, { year: 'nope' }), /expected number/)
  await assert.rejects(() => db.patchTagSandbox('/pages', movieId, { 状态: '进行中' }), /current record/)
  await assert.rejects(() => db.patchTagSandbox(`/tags/${movieId}`, movieId, { 状态: '进行中' }), /no instance property values/)
})

test('db_update /views columns accepts array or JSON array and rejects fragments', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const store = new SavedViewsStore()
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    list: () => [],
    get: () => null,
  })
  db.register(
    viewsCollection(store, () => [
      { path: '/pages', id: 'pages', kind: 'collection', label: '页面', view: { moduleId: 'pages', route: '/pages', title: '页面' } },
    ]),
  )
  const created = await db.create('/views', [{ title: '需求', tablePath: '/pages', columns: ['title'] }])
  const id = String(created.items[0]?.value.id)
  const asArray = await db.update(`/views/${id}`, { columns: ['title', 'tag'] })
  assert.deepEqual(asArray.value.columns, ['title', 'tag'])
  const asJson = await db.update(`/views/${id}`, { columns: '["title","tag","tag::tag::category"]' })
  assert.deepEqual(asJson.value.columns, ['title', 'tag', 'tag::tag::category'])
  await assert.rejects(
    () => db.update(`/views/${id}`, { columns: '["title","tag"' }),
    /expected string list as JSON array/,
  )
  const read = await db.read(`/views/${id}`)
  if (read.kind !== 'record') return
  assert.deepEqual(read.value.columns, ['title', 'tag', 'tag::tag::category'])
  const stat = await db.stat('/views')
  if (stat.kind !== 'collection') return
  assert.deepEqual(stat.schema.fields.columns?.example, ['title', 'tag', 'tag::tag::category'])
})

test('tables without records.create/delete reject create and delete', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const stat = await db.stat('/notes')
  if (stat.kind !== 'collection') return
  assert.equal(stat.schema.records?.create, false)
  assert.equal(stat.schema.records?.delete, false)
  await assert.rejects(() => db.create('/notes'), /cannot create/)
  await assert.rejects(() => db.remove('/notes', { ids: ['n1'] }), /cannot delete/)
  assert.throws(
    () =>
      db.register({
        id: 'broken',
        path: '/broken',
        schema: { fields: { ...REQUIRED_RECORD_FIELDS } },
        records: { create: true },
        list: () => [],
        get: () => null,
      }),
    /必须提供 create/,
  )
})

test('db tools follow the same workspace boundary as the file-system UI', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  let active = 'ws-b'
  const home = 'ws-home'
  const mine = new Set<string>()
  const any = new Set(['/notes\tn1'])
  class FakeAccount extends Service {
    store = {
      activeWorkspaceId: () => active,
      homeWorkspaceId: () => home,
      membership: () => ({ active, home, mine, any }),
      attach() {},
    }
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(FakeAccount)

  const hidden = await db.list('/notes')
  assert.equal(hidden.kind, 'collection')
  if (hidden.kind === 'collection') assert.deepEqual(hidden.items.map((item) => item.id), [])
  for (const op of [
    () => db.read('/notes/n1'),
    () => db.update('/notes/n1', { status: 'done' }),
    () => db.stat('/notes/n1'),
    () => db.content('/notes/n1'),
    () => db.editContent('/notes/n1', { command: 'view' }),
    () => db.editAsset('/notes/n1'),
    () => db.editDoc('/notes/n1'),
    () => db.action('/notes/n1', 'pin'),
  ]) {
    await assert.rejects(op, /unknown record/)
  }
  mine.add('/notes\tn1')
  const own = await db.read('/notes/n1')
  assert.equal(own.kind, 'record')
  mine.delete('/notes\tn1')
  await db.tags.markDeletedAsync('/notes', 'n1')
  const restored = await db.restore('/notes', { ids: ['n1'] })
  assert.equal(restored.kind, 'restored')
  if (restored.kind === 'restored') assert.deepEqual(restored.ids, [])
  const bin = await db.listTrash()
  assert.deepEqual(bin.items.map((item) => item.id), [])

  active = home
  const homeList = await db.list('/notes')
  if (homeList.kind === 'collection') assert.deepEqual(homeList.items.map((item) => item.id), ['n2'])
})

test('file-system CRUD uses the unified account authorization decision', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-authz-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'ada@example.com')
  const bob = await collab.registerAsync('', Date.now(), 'secret1', 'bob@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Shared')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)
  await runWithAccount(ada.id, () => collab.attachAsync(workspace.id, '/notes', 'n1'))
  await runWithAccount(bob.id, () => collab.attachAsync(workspace.id, '/notes', 'n2'))
  await collab.saveWorkspaceProfileAsync(ada.id, { name: 'Ada 空间昵称', avatar: '' })

  const adaList = await runWithAccount(ada.id, () => db.list('/notes'))
  const bobList = await runWithAccount(bob.id, () => db.list('/notes'))
  if (adaList.kind === 'collection') assert.deepEqual(adaList.items.map((row) => row.id), ['n1'])
  if (bobList.kind === 'collection') assert.deepEqual(bobList.items.map((row) => row.id), ['n2'])
  await db.tags.upsertAsync({ id: 'private-groups', label: '私有分组', fields: [{ key: 'lane', type: 'select' }] })
  await db.tags.writeRecordTagAsync('/notes', 'n1', { tags: ['private-groups'], values: { 'private-groups': { lane: 'ada-only' } } }, 'A')
  await db.tags.writeRecordTagAsync('/notes', 'n2', { tags: ['private-groups'], values: { 'private-groups': { lane: 'bob-only' } } }, 'B')
  const field = 'tag::private-groups::lane'
  assert.deepEqual((await runWithAccount(ada.id, () => db.attributeGroups('/notes', field))).groups, [
    { key: 'ada-only', total: 1 }, { key: '', total: 0 },
  ])
  assert.deepEqual((await runWithAccount(bob.id, () => db.attributeGroups('/notes', field))).groups, [
    { key: 'bob-only', total: 1 }, { key: '', total: 0 },
  ])
  const stamped = await runWithAccount(ada.id, () => db.update('/notes/n1', { status: 'done' }))
  assert.deepEqual(stamped.value.createdBy, { kind: 'user', name: 'Ada 空间昵称', accountId: ada.id })
  assert.deepEqual(stamped.value.updatedBy, [{ kind: 'user', name: 'Ada 空间昵称', accountId: ada.id }])
  await assert.rejects(
    () => runWithAccount(bob.id, () => db.update('/notes/n1', { title: '偷改' })),
    /unknown record/,
  )
  await db.tags.replaceContentRefsAsync('/notes', 'n1', ['private.png'])
  await runWithAccount(ada.id, () => db.requireAsset('private.png', 'resource:read'))
  await assert.rejects(
    () => runWithAccount(bob.id, () => db.requireAsset('private.png', 'resource:read')),
    /permission denied/,
  )
  await collab.authorization.grantAsync(
    ada.id,
    { type: 'record', workspaceId: workspace.id, collection: '/notes', recordId: 'n1' },
    'account',
    bob.id,
    'viewer',
  )
  await runWithAccount(bob.id, () => db.requireAsset('private.png', 'resource:read'))
  await assert.rejects(
    () => runWithAccount(bob.id, () => db.requireAsset('private.png', 'resource:update')),
    /permission denied/,
  )
})

test('create scope separates personal and workspace records and viewers stay read-only', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, DbRecord>()
  let seq = 0
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true, update: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (records) => records.map((record) => {
      const row = { id: `d${++seq}`, title: String(record.title ?? `Doc ${seq}`) }
      rows.set(row.id, row)
      return row
    }),
    update: (id, patch) => {
      const row = { ...rows.get(id)!, ...patch, id }
      rows.set(id, row)
      return row
    },
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-create-scope-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'scope-ada@example.com')
  const bob = await collab.registerAsync('', Date.now(), 'secret1', 'scope-bob@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Scoped')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)
  collab.authorization.setMemberViewMatcherAsync(async (workspaceId, viewId, accountId) => {
    return (viewId === 'all' || viewId === 'member') && (await collab.isMemberAsync(accountId, workspaceId))
  })

  await runWithAccount(ada.id, () => db.create('/docs', [{ title: 'Private' }], { scope: 'personal' }))
  await runWithAccount(ada.id, () => db.create('/docs', [{ title: 'Shared' }], { scope: 'workspace' }))
  const personal = asCollection(await runWithAccount(ada.id, () => db.list('/docs', { $scope: 'personal' })))
  const shared = asCollection(await runWithAccount(ada.id, () => db.list('/docs', { $scope: 'workspace' })))
  assert.deepEqual(personal.items.map((row) => row.title), ['Private'])
  assert.deepEqual(shared.items.map((row) => row.title), ['Shared'])
  assert.deepEqual(asCollection(await runWithAccount(bob.id, () => db.list('/docs'))).items.map((row) => row.title), ['Shared'])
  const granted = await runWithAccount(ada.id, () => collab.recordAccessAsync(ada.id, '/docs', 'd2'))
  assert.equal(granted.accessMode, 'members')
  assert.equal(granted.memberDefaultRole, 'editor')
  assert.equal(asCollection(await runWithAccount(ada.id, () => db.list('/docs'))).items.find((row) => row.title === 'Shared')?.shareScope, '空间')
  const edited = await runWithAccount(bob.id, () => db.update('/docs/d2', { title: 'Shared edited' }))
  assert.equal(edited.kind, 'record')

  await collab.updateMemberRoleAsync(ada.id, workspace.id, bob.id, 'viewer')
  const viewerStat = await runWithAccount(bob.id, () => db.stat('/docs'))
  assert.equal(viewerStat.kind, 'collection')
  if (viewerStat.kind === 'collection') {
    assert.equal(viewerStat.schema.records?.create, false)
    assert.equal(viewerStat.schema.fields.title?.writable, false)
  }
  await assert.rejects(
    () => runWithAccount(bob.id, () => db.create('/docs', [{ title: 'Blocked' }], { scope: 'workspace' })),
    /permission denied/,
  )
  await assert.rejects(
    () => runWithAccount(bob.id, () => db.update('/docs/d2', { title: 'Blocked' })),
    /unknown record/,
  )
})

test('shared create is a public view link', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, DbRecord>()
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (records) => records.map((record) => {
      const row = { id: 'pub', title: String(record.title ?? 'Doc') }
      rows.set(row.id, row)
      return row
    }),
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-public-share-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'public-ada@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Public')
  await collab.setActiveAsync(ada.id, workspace.id)
  const created = await runWithAccount(ada.id, () => db.create('/docs', [{ title: '公开' }], { scope: 'shared' }))
  assert.equal(created.kind, 'created')
  if (created.kind !== 'created') return
  // Notion 对齐：公开链接正交于内部三态（hasExternal = true，不覆写内部私人状态）
  assert.equal(created.items[0]?.value.shareScope, '私人')
  assert.equal(created.items[0]?.value.hasExternal, true)
  const link = await db.shares.findAsync('record', '/docs', '', 'pub')
  assert.ok(link)
  assert.equal(link?.hasPassword, false)
  assert.equal(link?.allowCopy, false)
  const listed = asCollection(await runWithAccount(ada.id, () => db.list('/docs', { $scope: 'personal' })))
  assert.deepEqual(listed.items.map((row) => row.title), ['公开'])
  await db.shares.revokeRecordAsync('/docs', 'pub')
  db.notifyShareChange()
  const closed = asCollection(await runWithAccount(ada.id, () => db.list('/docs')))
  assert.equal(closed.items[0]?.shareScope, '私人')
  assert.equal(Boolean(closed.items[0]?.hasExternal), false)
})

test('device workspace share column is only personal or shared', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '0'
  try {
    const ctx = new Context()
    const db = createTestDb(ctx)
    const rows = new Map<string, DbRecord>()
    let seq = 0
    db.register({
      id: 'docs',
      path: '/docs',
      schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
      records: { create: true },
      list: () => [...rows.values()],
      get: (id) => rows.get(id) ?? null,
      create: (records) => records.map((record) => {
        const row = { id: `d${++seq}`, title: String(record.title ?? 'Doc') }
        rows.set(row.id, row)
        return row
      }),
    })
    const dir = mkdtempSync(join(tmpdir(), 'biu-db-local-owner-'))
    const dbPath = join(dir, 'biu.sqlite')
    const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
    const localIds = new Set<string>()
    class AccountBridge extends Service {
      store = collab
      authorization = collab.authorization
      workspaceLocation = () => 'device' as const
      constructor(inner: Context) {
        super(inner, 'account')
      }
      isLocal(_collection: string, id: string) {
        return localIds.has(id)
      }
      markLocal(_collection: string, id: string) {
        localIds.add(id)
      }
      async markLocalAsync(_collection: string, id: string) {
        localIds.add(id)
      }
    }
    await ctx.plugin(AccountBridge)
    const ada = await collab.registerAsync('', Date.now(), 'secret1', 'local-ada@example.com')
    const workspace = await collab.createWorkspaceAsync(ada.id, 'Local')
    await collab.setActiveAsync(ada.id, workspace.id)
    const personal = await runWithAccount(ada.id, () => db.create('/docs', [{ title: '私人' }], { scope: 'personal' }))
    const space = await runWithAccount(ada.id, () => db.create('/docs', [{ title: '空间' }], { scope: 'workspace' }))
    const local = await runWithAccount(ada.id, () => db.create('/docs', [{ title: '本机' }], { scope: 'local' }))
    assert.equal(personal.kind === 'created' && personal.items[0]?.value.shareScope, '私人')
    assert.equal(space.kind === 'created' && space.items[0]?.value.shareScope, '私人')
    assert.equal(local.kind === 'created' && local.items[0]?.value.shareScope, '私人')
    const listed = asCollection(await runWithAccount(ada.id, () => db.list('/docs')))
    assert.equal(listed.schema.fields.shareScope?.enum?.join(','), '私人,共享')
    assert.equal(listed.items.some((row) => row.shareScope === '空间'), false)
    const shared = await runWithAccount(ada.id, () => db.create('/docs', [{ title: '局域网' }], { scope: 'shared' }))
    assert.equal(shared.kind === 'created' && shared.items[0]?.value.shareScope, '共享')
    // Local (device) workspace has no multi-member workspace split: $scope: 'workspace' must still return all local records.
    const workspaceScoped = asCollection(await runWithAccount(ada.id, () => db.list('/docs', { $scope: 'workspace' })))
    assert.equal(workspaceScoped.total, 4)
    const personalScoped = asCollection(await runWithAccount(ada.id, () => db.list('/docs', { $scope: 'personal' })))
    assert.equal(personalScoped.total, 3)
    const sharedScoped = asCollection(await runWithAccount(ada.id, () => db.list('/docs', { $scope: 'shared' })))
    assert.equal(sharedScoped.total, 1)
    if (shared.kind === 'created') {
      const id = String(shared.items[0]?.value.id)
      assert.equal(localIds.has(id), true)
      assert.ok(await db.shares.findRecordAsync('/docs', id))
    }
    rows.set('side-created', { id: 'side-created', title: '旁路创建' })
    await runWithAccount(ada.id, () => db.touchActor('/docs', 'side-created'))
    assert.equal(localIds.has('side-created'), true)
    const owner = await collab.collectionRecordOwnersAsync(workspace.id, '/docs')
    if (local.kind === 'created') assert.equal(owner?.get(String(local.items[0]?.value.id)), ada.id)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('a builtin member view grant lets the other workspace member read personal records', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, DbRecord>()
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true, update: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (records) => records.map((record) => {
      const row = { id: 'inherited', title: String(record.title ?? 'Inherited') }
      rows.set(row.id, row)
      return row
    }),
    update: (id, patch) => {
      const row = { ...rows.get(id)!, ...patch, id }
      rows.set(id, row)
      return row
    },
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-view-inherit-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'inherit-ada@example.com')
  const bob = await collab.registerAsync('', Date.now(), 'secret1', 'inherit-bob@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Inherited')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)
  collab.authorization.setMemberViewLockChecker((_ws, viewId) => viewId === 'locked-members')
  collab.authorization.setMemberViewMatcherAsync(async (workspaceId, viewId, accountId) => {
    if (viewId !== 'locked-members') return false
    const member = (await collab.membersAsync(accountId, workspaceId)).find((item) => item.id === accountId)
    if (!member) return false
    return matchListFilterRecord(
      {
        id: member.id,
        title: member.name,
        name: member.name,
        email: member.email,
        role: member.role,
        membershipKind: member.member_kind,
        joinedAt: member.created_at,
      },
      { membershipKind: 'member' },
    )
  })
  const createdDoc = await runWithAccount(ada.id, () => db.create('/docs', [{ title: 'Ada private' }], { scope: 'personal' }))
  const docId = String(createdDoc.items[0]?.value.id ?? '')
  await runWithAccount(ada.id, () => collab.grantMemberViewAsync(ada.id, '/docs', docId, 'locked-members', 'editor'))
  const seen = asCollection(await runWithAccount(bob.id, () => db.list('/docs')))
  assert.deepEqual(seen.items.map((row) => row.title), ['Ada private'])
})

test('granting a locked member view to a private record shares it dynamically and preserves Notion 3-state', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, DbRecord>()
  let seq = 0
  db.register({
    id: 'pages',
    path: '/pages',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true, update: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (records) => records.map((record) => {
      const row = { id: `m${++seq}`, title: String(record.title ?? `Page ${seq}`) }
      rows.set(row.id, row)
      return row
    }),
    update: (id, patch) => {
      const row = { ...rows.get(id)!, ...patch, id }
      rows.set(id, row)
      return row
    },
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-all-members-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'all-members-ada@example.com')
  const bob = await collab.registerAsync('', Date.now(), 'secret1', 'all-members-bob@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'All members')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)
  collab.authorization.setMemberViewLockChecker((_ws, viewId) => viewId === 'mv-all-locked')
  collab.authorization.setMemberViewMatcherAsync(async (workspaceId, viewId, accountId) => {
    if (viewId !== 'mv-all-locked') return false
    const member = (await collab.membersAsync(accountId, workspaceId)).find((item) => item.id === accountId)
    return Boolean(member && member.member_kind === 'member')
  })
  await runWithAccount(ada.id, () => db.create('/pages', [{ title: 'A空间' }], { scope: 'workspace' }))
  await runWithAccount(ada.id, () => db.create('/pages', [{ title: 'A私人' }], { scope: 'personal' }))
  await runWithAccount(ada.id, () => collab.grantMemberViewAsync(ada.id, '/pages', 'm2', 'mv-all-locked', 'editor'))
  const bobList = asCollection(await runWithAccount(bob.id, () => db.list('/pages')))
  assert.deepEqual(bobList.items.map((row) => row.title).sort(), ['A私人', 'A空间'])
  assert.equal(bobList.items.find((row) => row.title === 'A私人')?.shareScope, '共享')
  assert.equal(bobList.items.find((row) => row.title === 'A私人')?.shareRole, '编辑')
  assert.equal(bobList.items.find((row) => row.title === 'A空间')?.shareRole, '编辑')
  const adaList = asCollection(await runWithAccount(ada.id, () => db.list('/pages')))
  assert.equal(adaList.items.find((row) => row.title === 'A私人')?.shareScope, '共享')
  assert.equal(adaList.items.find((row) => row.title === 'A私人')?.shareRole, '管理')
  assert.equal(adaList.schema.fields.shareRole?.label, '权限')
  assert.equal(adaList.schema.fields.shareRole?.enum?.join(','), '管理,编辑,评论,查看')
  const privateId = String(bobList.items.find((row) => row.title === 'A私人')?.id ?? '')
  const privateChain = (await runWithAccount(bob.id, () => collab.recordAccessAsync(bob.id, '/pages', privateId))).roleChain
  assert.equal(privateChain[0]?.source, 'member-view-grant')
  assert.equal(privateChain[0]?.role, 'editor')
  const ownChain = (await runWithAccount(ada.id, () => collab.recordAccessAsync(ada.id, '/pages', privateId))).roleChain
  assert.equal(ownChain[0]?.detail, '你是创建者')
  assert.equal(ownChain[0]?.role, 'owner')
  await db.tags.replaceContentRefsAsync('/pages', privateId, ['via-view.png'])
  await runWithAccount(bob.id, () => db.requireAsset('via-view.png', 'resource:read'))
})

test('batch static grant on one user records does not touch the other user private records', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, DbRecord>()
  let seq = 0
  db.register({
    id: 'pages',
    path: '/pages',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true, update: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (records) => records.map((record) => {
      const row = { id: `t${++seq}`, title: String(record.title ?? `Page ${seq}`) }
      rows.set(row.id, row)
      return row
    }),
    update: (id, patch) => {
      const row = { ...rows.get(id)!, ...patch, id }
      rows.set(id, row)
      return row
    },
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-all-view-owner-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'all-ada@example.com')
  const bob = await collab.registerAsync('', Date.now(), 'secret1', 'all-bob@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'All pages')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)
  collab.authorization.setMemberViewLockChecker((_ws, viewId) => viewId === 'mv-team')
  collab.authorization.setMemberViewMatcherAsync(async (workspaceId, viewId, accountId) => {
    if (viewId !== 'mv-team') return false
    const member = (await collab.membersAsync(accountId, workspaceId)).find((item) => item.id === accountId)
    return Boolean(member && member.member_kind === 'member')
  })

  await runWithAccount(ada.id, () => db.create('/pages', [{ title: 'A空间' }], { scope: 'workspace' }))
  await runWithAccount(ada.id, () => db.create('/pages', [{ title: 'A私人' }], { scope: 'personal' }))
  await runWithAccount(bob.id, () => db.create('/pages', [{ title: 'B空间' }], { scope: 'workspace' }))
  await runWithAccount(bob.id, () => db.create('/pages', [{ title: 'B私人' }], { scope: 'personal' }))
  // Bob runs batch grant over all 4 ids -> automatically updates only Bob-manageable ones (t3, t4), skipping Ada's (t1, t2)
  const res = await runWithAccount(bob.id, () =>
    collab.batchUpdateRecordPermissionsAsync(bob.id, {
      collection: '/pages',
      recordIds: ['t1', 't2', 't3', 't4'],
      mode: 'grant',
      subjects: [{ subjectType: 'member_view', subjectId: 'mv-team' }],
      role: 'editor',
    }),
  )
  assert.equal(res.updatedCount, 2)
  assert.equal(res.skippedCount, 2)

  const scopeOf = (items: DbRecord[], title: string) => items.find((row) => row.title === title)?.shareScope
  const adaList = asCollection(await runWithAccount(ada.id, () => db.list('/pages')))
  assert.deepEqual(adaList.items.map((row) => row.title).sort(), ['A私人', 'A空间', 'B私人', 'B空间'])
  assert.equal(scopeOf(adaList.items, 'A私人'), '私人')
  assert.equal(scopeOf(adaList.items, 'A空间'), '空间')
  assert.equal(scopeOf(adaList.items, 'B私人'), '共享')
  assert.equal(scopeOf(adaList.items, 'B空间'), '空间')

  const bobList = asCollection(await runWithAccount(bob.id, () => db.list('/pages')))
  assert.deepEqual(bobList.items.map((row) => row.title).sort(), ['A空间', 'B私人', 'B空间'])
  assert.equal(scopeOf(bobList.items, 'B私人'), '共享')
  assert.equal(bobList.items.some((row) => row.title === 'A私人'), false)
})

test('workspace member emoji overlay does not change role', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const dir = mkdtempSync(join(tmpdir(), 'biu-member-emoji-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  db.register(workspaceMembersCollection(collab))
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'ada-tags@example.com')
  const bob = await collab.registerAsync('', Date.now(), 'secret1', 'bob-tags@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Tags')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)

  const updated = await runWithAccount(ada.id, () =>
    db.update(`/workspace-members/${bob.id}`, { emoji: '👋' }),
  )
  assert.equal(updated.value.emoji, '👋')
  assert.equal('tags' in updated.value && updated.value.tags != null, false)
  assert.equal((await collab.membersAsync(ada.id, workspace.id)).find((row) => row.id === bob.id)?.role, 'member')
})

test('index rows follow the user records each person can read and omit share', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const pages = new Map<string, { id: string; title: string }>()
  const blocks: Array<{ id: string; title: string; collection: string; pageId: string }> = []
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { builtins: ['tag'], fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { create: true, update: true },
    list: () => [...pages.values()],
    get: (id) => pages.get(id) ?? null,
    create: (records) => records.map((record) => {
      const row = { id: `p${pages.size + 1}`, title: String(record.title ?? '') }
      pages.set(row.id, row)
      blocks.push({ id: `pages::${row.id}::b`, title: `${row.title}组件`, collection: '/pages', pageId: row.id })
      return row
    }),
    update: (id, patch) => {
      const row = { ...pages.get(id)!, ...patch, id }
      pages.set(id, row)
      return row
    },
  })
  db.register({
    id: 'editor-blocks',
    path: '/editor-blocks',
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' }, collection: { type: 'string' }, pageId: { type: 'string' } } },
    list: () => blocks,
    get: (id) => blocks.find((row) => row.id === id) ?? null,
  })
  db.register(tagsCollection(db.tags, () => [{ id: 'pages', path: '/pages', label: '页面' }]))
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-index-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'index-ada@example.com')
  const bob = await collab.registerAsync('', Date.now(), 'secret1', 'index-bob@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Index')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
  await collab.setActiveAsync(ada.id, workspace.id)
  await collab.setActiveAsync(bob.id, workspace.id)
  collab.authorization.setMemberViewMatcherAsync(async (workspaceId, viewId, accountId) => {
    return Boolean(viewId) && (await collab.isMemberAsync(accountId, workspaceId))
  })

  const personal = await runWithAccount(ada.id, () => db.create('/pages', [{ title: '私人' }], { scope: 'personal' }))
  const shared = await runWithAccount(ada.id, () => db.create('/pages', [{ title: '空间' }], { scope: 'workspace' }))
  const personalId = personal.items[0]!.value.id
  const sharedId = shared.items[0]!.value.id
  const hidden = await runWithAccount(ada.id, () => db.create('/tags', [{ title: '只贴私人' }]))
  const shown = await runWithAccount(ada.id, () => db.create('/tags', [{ title: '贴在空间' }]))
  const hiddenId = String(hidden.items[0]!.value.id)
  const shownId = String(shown.items[0]!.value.id)
  await runWithAccount(ada.id, () => db.update(`/pages/${personalId}`, { tag: { tags: [hiddenId], values: {} } }))
  await runWithAccount(ada.id, () => db.update(`/pages/${sharedId}`, { tag: { tags: [shownId], values: {} } }))

  const adaBlocks = asCollection(await runWithAccount(ada.id, () => db.list('/editor-blocks')))
  const bobBlocks = asCollection(await runWithAccount(bob.id, () => db.list('/editor-blocks')))
  assert.deepEqual(adaBlocks.items.map((row) => row.title).sort(), ['私人组件', '空间组件'])
  assert.deepEqual(bobBlocks.items.map((row) => row.title), ['空间组件'])
  assert.equal(adaBlocks.items[0]?.shareScope, undefined)
  const blockStat = await runWithAccount(ada.id, () => db.stat('/editor-blocks'))
  if (blockStat.kind === 'collection') assert.equal(blockStat.schema.fields.shareScope, undefined)

  const adaTags = await runWithAccount(ada.id, () => db.list('/tags'))
  const bobTags = await runWithAccount(bob.id, () => db.list('/tags'))
  assert.deepEqual(adaTags.items.map((row) => row.id).sort(), [hiddenId, shownId].sort())
  assert.deepEqual(bobTags.items.map((row) => row.id), [shownId])
  const bobStamps = await runWithAccount(bob.id, () => db.list('/tags', { tagId: hiddenId }))
  assert.equal(bobStamps.items.length, 0)
  const adaStamps = await runWithAccount(ada.id, () => db.list('/tags', { tagId: hiddenId }))
  assert.equal(adaStamps.items.length, 1)

  // Tags are first-class shareable public data: they expose shareScope/shareRole and can be shared directly even before stamping
  const tagStat = await runWithAccount(ada.id, () => db.stat('/tags'))
  if (tagStat.kind === 'collection') {
    assert.ok(tagStat.schema.fields.shareScope)
    assert.ok(tagStat.schema.fields.shareRole)
  }
  const directWorkspaceTag = await runWithAccount(ada.id, () =>
    db.create('/tags', [{ title: '直接空间标签' }], { scope: 'workspace' }),
  )
  const directWorkspaceTagId = String(directWorkspaceTag.items[0]!.value.id)
  const bobTagsAfterDirect = await runWithAccount(bob.id, () => db.list('/tags'))
  assert.deepEqual(bobTagsAfterDirect.items.map((row) => row.id).sort(), [shownId, directWorkspaceTagId].sort())
  const directTagRow = bobTagsAfterDirect.items.find((row) => row.id === directWorkspaceTagId) as Record<string, unknown> | undefined
  assert.equal(directTagRow?.shareScope, '空间')
  // Unshared tag stamped on a visible page stays read-only for Bob (cannot update)
  await assert.rejects(
    () => runWithAccount(bob.id, () => db.update(`/tags/${shownId}`, { title: '试图篡改' })),
    /unknown record|permission denied/i,
  )
})

test('comments follow target document permissions across viewer, commenter, editor, and owner roles', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const pages = new Map<string, { id: string; title: string }>()
  const comments = new Map<string, { id: string; title: string; body: string; targetPath: string; status: string }>()
  db.register({
    id: 'pages',
    path: '/pages',
    records: { create: true, update: true },
    schema: { fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    list: () => [...pages.values()],
    get: (id) => pages.get(id) ?? null,
    create: (records) =>
      records.map((record) => {
        const row = { id: `p${pages.size + 1}`, title: String(record.title ?? '') }
        pages.set(row.id, row)
        return row
      }),
    update: (id, patch) => {
      const row = { ...pages.get(id)!, ...patch, id }
      pages.set(id, row)
      return row
    },
  })
  db.register({
    id: 'comments',
    path: '/comments',
    records: { create: true, update: true, delete: true, allocateId: true },
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string' },
        body: { type: 'string', writable: true },
        targetPath: { type: 'string', writable: true },
        status: { type: 'select', writable: true, enum: ['open', 'resolved'] },
      },
    },
    list: () => [...comments.values()],
    get: (id) => comments.get(id) ?? null,
    create: (records) =>
      records.map((record) => {
        const id = String(record.id ?? `c${comments.size + 1}`)
        const body = String(record.body ?? '')
        const row = {
          id,
          title: body || '批注',
          body,
          targetPath: String(record.targetPath ?? ''),
          status: String(record.status ?? 'open'),
        }
        comments.set(id, row)
        return row
      }),
    update: (id, patch) => {
      const cur = comments.get(id)!
      const next = {
        ...cur,
        ...(patch.body !== undefined ? { body: String(patch.body), title: String(patch.body) } : {}),
        ...(patch.status !== undefined ? { status: String(patch.status) } : {}),
      }
      comments.set(id, next)
      return next
    },
    remove: (query) => {
      const ids = typeof query === 'string' ? [query] : (query?.ids ?? [])
      const removed: string[] = []
      for (const id of ids) {
        if (comments.delete(id)) removed.push(id)
      }
      return removed
    },
  })

  const dir = mkdtempSync(join(tmpdir(), 'biu-db-comments-authz-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)

  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'c-ada@example.com')
  const viewer = await collab.registerAsync('', Date.now(), 'secret1', 'c-viewer@example.com')
  const commenter = await collab.registerAsync('', Date.now(), 'secret1', 'c-commenter@example.com')
  const editor = await collab.registerAsync('', Date.now(), 'secret1', 'c-editor@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Comments')
  await collab.addMemberByEmailAsync(ada.id, workspace.id, viewer.email)
  await collab.addMemberByEmailAsync(ada.id, workspace.id, commenter.email)
  await collab.addMemberByEmailAsync(ada.id, workspace.id, editor.email)
  for (const user of [ada, viewer, commenter, editor]) await collab.setActiveAsync(user.id, workspace.id)

  const privPage = await runWithAccount(ada.id, () => db.create('/pages', [{ title: '私密文档' }], { scope: 'personal' }))
  const sharedPage = await runWithAccount(ada.id, () => db.create('/pages', [{ title: '协作文档' }], { scope: 'personal' }))
  const privId = String(privPage.items[0]!.value.id)
  const sharedId = String(sharedPage.items[0]!.value.id)

  await collab.shareWithEmailAsync(ada.id, '/pages', sharedId, viewer.email, 'viewer', 'internal')
  await collab.shareWithEmailAsync(ada.id, '/pages', sharedId, commenter.email, 'commenter', 'internal')
  await collab.shareWithEmailAsync(ada.id, '/pages', sharedId, editor.email, 'editor', 'internal')

  // /comments does not expose independent shareScope
  const commentStat = await runWithAccount(ada.id, () => db.stat('/comments'))
  if (commentStat.kind === 'collection') assert.equal(commentStat.schema.fields.shareScope, undefined)

  // Owner comments on both private and shared pages
  const privComment = await runWithAccount(ada.id, () =>
    db.create('/comments', [{ body: '私密批注', targetPath: `/pages/${privId}` }]),
  )
  const adaSharedComment = await runWithAccount(ada.id, () =>
    db.create('/comments', [{ body: '作者批注', targetPath: `/pages/${sharedId}` }]),
  )
  const privCommentId = String(privComment.items[0]!.value.id)
  const adaSharedCommentId = String(adaSharedComment.items[0]!.value.id)
  assert.equal(adaSharedComment.items[0]!.value.shareScope, undefined)

  // Viewer can read shared doc comments (and NOT private doc comments), but cannot create/update/delete
  const viewerList = asCollection(await runWithAccount(viewer.id, () => db.list('/comments')))
  assert.deepEqual(viewerList.items.map((row) => row.id), [adaSharedCommentId])
  await assert.rejects(() =>
    runWithAccount(viewer.id, () => db.create('/comments', [{ body: '越权批注', targetPath: `/pages/${sharedId}` }])),
  )
  await assert.rejects(() =>
    runWithAccount(viewer.id, () => db.update(`/comments/${adaSharedCommentId}`, { status: 'resolved' })),
  )

  // Commenter cannot comment on private doc, CAN comment on shared doc, CAN edit/delete own comment, CANNOT edit/delete others'
  await assert.rejects(() =>
    runWithAccount(commenter.id, () => db.create('/comments', [{ body: '偷看私密', targetPath: `/pages/${privId}` }])),
  )
  const commenterCreated = await runWithAccount(commenter.id, () =>
    db.create('/comments', [{ body: '协作批注', targetPath: `/pages/${sharedId}` }]),
  )
  const commenterCommentId = String(commenterCreated.items[0]!.value.id)

  // Everyone with read access on shared doc immediately sees commenter's comment
  const adaList = asCollection(await runWithAccount(ada.id, () => db.list('/comments')))
  assert.deepEqual(adaList.items.map((row) => row.id).sort(), [privCommentId, adaSharedCommentId, commenterCommentId].sort())
  const viewerListAfter = asCollection(await runWithAccount(viewer.id, () => db.list('/comments')))
  assert.deepEqual(viewerListAfter.items.map((row) => row.id).sort(), [adaSharedCommentId, commenterCommentId].sort())

  // Commenter can edit own comment, cannot edit Ada's comment
  await runWithAccount(commenter.id, () => db.update(`/comments/${commenterCommentId}`, { body: '已修改批注' }))
  await assert.rejects(() =>
    runWithAccount(commenter.id, () => db.update(`/comments/${adaSharedCommentId}`, { status: 'resolved' })),
  )

  // Editor can resolve Ada's comment, cannot delete Ada's comment
  await runWithAccount(editor.id, () => db.update(`/comments/${adaSharedCommentId}`, { status: 'resolved' }))
  const editorDelAda = await runWithAccount(editor.id, () => db.remove('/comments', { ids: [adaSharedCommentId], purge: true }))
  assert.deepEqual(editorDelAda.ids, [])

  // Commenter can delete own comment; owner can delete any comment on their doc
  const commenterDelOwn = await runWithAccount(commenter.id, () =>
    db.remove('/comments', { ids: [commenterCommentId], purge: true }),
  )
  assert.deepEqual(commenterDelOwn.ids, [commenterCommentId])

  const editorCreated = await runWithAccount(editor.id, () =>
    db.create('/comments', [{ body: '编辑者批注', targetPath: `/pages/${sharedId}` }]),
  )
  const editorCommentId = String(editorCreated.items[0]!.value.id)
  const ownerDelEditor = await runWithAccount(ada.id, () =>
    db.remove('/comments', { ids: [editorCommentId], purge: true }),
  )
  assert.deepEqual(ownerDelEditor.ids, [editorCommentId])

  // Independent sharing of /comments is rejected
  await assert.rejects(() => collab.setRecordAccessModeAsync(ada.id, '/comments', adaSharedCommentId, 'members'))

  // External collaborator with commenter role on the target doc can read & comment too
  const ext = await collab.registerAsync('', Date.now(), 'secret1', 'c-ext@example.com')
  await collab.shareWithEmailAsync(ada.id, '/pages', sharedId, ext.email, 'commenter', 'external')
  await collab.setActiveAsync(ext.id, workspace.id)
  const extCreated = await runWithAccount(ext.id, () =>
    db.create('/comments', [{ body: '外部协作者批注', targetPath: `/pages/${sharedId}` }]),
  )
  assert.equal(extCreated.items.length, 1)
  const extList = asCollection(await runWithAccount(ext.id, () => db.list('/comments')))
  assert.equal(extList.items.some((row) => row.id === extCreated.items[0]!.value.id), true)
})

test('builtin plugins stay visible in the workspace plugin list', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register({
    id: 'plugins',
    path: '/plugins',
    schema: {
      labelField: 'title',
      builtins: ['audit'],
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string' },
        builtin: { type: 'boolean' },
      },
    },
    list: () => [
      { id: 'api-playground', title: 'API 调试块', builtin: true, author: 'BIU官方' },
      { id: 'my-draft', title: '我的草稿', author: 'Ada' },
    ],
    get: (id) => (id === 'api-playground'
      ? { id, title: 'API 调试块', builtin: true }
      : null),
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-builtin-plugin-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  try {
    await ctx.plugin(AccountBridge)
    const ada = await collab.registerAsync('', Date.now(), 'secret1', 'plugin-ada@example.com')
    const bob = await collab.registerAsync('', Date.now(), 'secret1', 'plugin-bob@example.com')
    const workspace = await collab.createWorkspaceAsync(ada.id, 'Plugins')
    await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
    await collab.setActiveAsync(ada.id, workspace.id)
    await collab.setActiveAsync(bob.id, workspace.id)
    const bobList = asCollection(await runWithAccount(bob.id, () => db.list('/plugins')))
    assert.deepEqual(bobList.items.map((row) => row.id), ['api-playground'])
    assert.equal(bobList.items[0]?.shareScope, '共享')
    assert.equal(bobList.items[0]?.shareRole, '查看')
    assert.equal(bobList.items[0]?.createdBy && (bobList.items[0].createdBy as { name?: string }).name, 'BIU官方')
    assert.equal((bobList.items[0]?.createdBy as { url?: string }).url, 'https://github.com/helloooooooooooooo97/biu')
    assert.equal((bobList.items[0]?.updatedBy as Array<{ url?: string }>)[0]?.url, 'https://github.com/helloooooooooooooo97/biu')
    const read = await runWithAccount(bob.id, () => db.read('/plugins/api-playground'))
    assert.equal(read.kind === 'record' && read.value.id, 'api-playground')
    const sharedOnly = await runWithAccount(bob.id, () => db.list('/plugins', { $scope: 'shared' }))
    assert.deepEqual(sharedOnly.items.map((row) => row.id), ['api-playground'])
    await assert.rejects(
      () => runWithAccount(bob.id, () => db.update('/plugins/api-playground', { title: '改掉' })),
      /INSUFFICIENT_PERMISSION/,
    )
    await db.tags.markDeletedAsync('/plugins', 'api-playground')
    const stillListed = await runWithAccount(bob.id, () => db.list('/plugins'))
    assert.deepEqual(stillListed.items.map((item) => item.id), ['api-playground'])
    const stillRead = await runWithAccount(bob.id, () => db.read('/plugins/api-playground'))
    assert.equal(stillRead.kind === 'record' && stillRead.value.id, 'api-playground')
    const bin = await runWithAccount(bob.id, () => db.listTrash())
    assert.deepEqual(bin.items.map((item) => item.id), [])
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('reinstalling a builtin plugin does not claim another workspace record', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const ctx = new Context()
  const db = createTestDb(ctx)
  const packed: string[] = []
  db.register({
    id: 'plugins',
    path: '/plugins',
    schema: {
      labelField: 'title',
      fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' }, builtin: { type: 'boolean' } },
    },
    list: () => [{ id: 'page-sandbox', title: 'HTML', builtin: true }],
    get: (id) => (id === 'page-sandbox' ? { id, title: 'HTML', builtin: true } : null),
    actions: [
      {
        id: 'pack',
        label: '安装',
        requiredAction: 'resource:read',
        run: async (id) => {
          packed.push(id)
        },
      },
    ],
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-repack-builtin-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'device' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  try {
    await ctx.plugin(AccountBridge)
    const ada = await collab.registerAsync('', Date.now(), 'secret1', 'repack-ada@example.com')
    const adminId = 'acc_super'
    assert.equal(await collab.isSuperAdminAsync(adminId), true)
    const home = await collab.createWorkspaceAsync(ada.id, '先建的空间')
    const local = await collab.createWorkspaceAsync(adminId, '本机空间')
    await collab.setActiveAsync(ada.id, home.id)
    await runWithAccount(ada.id, () => collab.attachAsync(home.id, '/plugins', 'page-sandbox'))
    await collab.setActiveAsync(adminId, local.id)
    await assert.rejects(
      () => runWithAccount(ada.id, () => db.action('/plugins/page-sandbox', 'pack')),
      /INSUFFICIENT_PERMISSION/,
    )
    await runWithAccount(adminId, () => db.action('/plugins/page-sandbox', 'pack'))
    assert.deepEqual(packed, ['page-sandbox'])
    assert.equal((await collab.recordIdsAsync(local.id, '/plugins')).has('page-sandbox'), false)
    assert.equal((await collab.recordIdsAsync(home.id, '/plugins')).has('page-sandbox'), true)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('a member sandbox is private until the owner shares it, and start/pack/uninstall enforce read/update/delete', async () => {
  const previous = process.env.BIU_ONLINE
  process.env.BIU_ONLINE = '1'
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, { id: string; title: string; sandbox: boolean; installed?: boolean; running?: boolean; detached?: boolean }>()
  const started: string[] = []
  const uninstalled: string[] = []
  db.register({
    id: 'plugins',
    path: '/plugins',
    records: { update: false, create: false, delete: true },
    schema: {
      labelField: 'title',
      builtins: ['audit'],
      fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' }, sandbox: { type: 'boolean' }, installed: { type: 'boolean' }, running: { type: 'boolean' } },
    },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    remove: async (query) => {
      for (const id of query.ids ?? []) rows.delete(id)
      return query.ids ?? []
    },
    actions: [
      {
        id: 'sandbox',
        label: '开沙箱',
        allowMissing: true,
        requiredAction: 'resource:read',
        run: async (id) => {
          const prev = rows.get(id)
          rows.set(id, { id, title: id, sandbox: true, installed: prev?.installed ?? true, running: prev?.running ?? false })
        },
      },
      {
        id: 'start',
        label: '运行',
        requiredAction: 'resource:read',
        run: async (id) => {
          started.push(id)
          const prev = rows.get(id)
          if (prev) rows.set(id, { ...prev, running: true })
          return rows.get(id)
        },
      },
      {
        id: 'stop',
        label: '停止',
        requiredAction: 'resource:read',
        run: async (id) => {
          const prev = rows.get(id)
          if (prev) rows.set(id, { ...prev, running: false })
          return rows.get(id)
        },
      },
      {
        id: 'pack',
        label: '安装',
        requiredAction: 'resource:update',
        run: async (id) => rows.get(id),
      },
      {
        id: 'uninstall',
        label: '卸载',
        requiredAction: 'resource:delete',
        run: async (id) => {
          uninstalled.push(id)
          return rows.get(id)
        },
      },
    ],
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-private-plugin-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  try {
    await ctx.plugin(AccountBridge)
    const ada = await collab.registerAsync('', Date.now(), 'secret1', 'private-ada@example.com')
    const bob = await collab.registerAsync('', Date.now(), 'secret1', 'private-bob@example.com')
    const cara = await collab.registerAsync('', Date.now(), 'secret1', 'private-cara@example.com')
    const workspace = await collab.createWorkspaceAsync(ada.id, 'Plugins')
    const otherWorkspace = await collab.createWorkspaceAsync(bob.id, 'Other Plugins')
    await collab.addMemberByEmailAsync(ada.id, workspace.id, bob.email)
    await collab.addMemberByEmailAsync(ada.id, workspace.id, cara.email)
    await collab.updateMemberRoleAsync(ada.id, workspace.id, cara.id, 'viewer')
    await collab.setActiveAsync(ada.id, workspace.id)
    await collab.setActiveAsync(bob.id, workspace.id)
    await collab.setActiveAsync(cara.id, workspace.id)
    await runWithAccount(cara.id, () => db.action('/plugins/cara-plug', 'sandbox'))
    await runWithAccount(ada.id, () => db.action('/plugins/ada-plug', 'sandbox'))
    const adaList = asCollection(await runWithAccount(ada.id, () => db.list('/plugins')))
    assert.deepEqual(adaList.items.map((row) => row.id), ['ada-plug'])
    assert.equal(adaList.items[0]?.shareScope, '私人')
    assert.deepEqual(adaList.items[0]?.createdBy, { kind: 'user', name: ada.name, accountId: ada.id })
    assert.deepEqual(adaList.items[0]?.updatedBy, [{ kind: 'user', name: ada.name, accountId: ada.id }])
    const bobList = await runWithAccount(bob.id, () => db.list('/plugins'))
    assert.deepEqual(bobList.items.map((row) => row.id), [])
    // 未分享前，bob 不能启动、打包、覆写沙箱或卸载 ada 的私人插件
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'start')), /unknown record/)
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'pack')), /unknown record/)
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'sandbox')), /unknown record/)
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'uninstall')), /unknown record/)
    // 跨空间也不能劫持同名插件
    await collab.setActiveAsync(bob.id, otherWorkspace.id)
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'sandbox')), /unknown record/)
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'start')), /unknown record/)
    await collab.setActiveAsync(bob.id, workspace.id)
    // 授予 viewer 后：bob 可以查看并个人 start/stop，但不能 pack / sandbox / uninstall
    await collab.authorization.grantAsync(
      ada.id,
      { type: 'record', workspaceId: workspace.id, collection: '/plugins', recordId: 'ada-plug' },
      'account',
      bob.id,
      'viewer',
      Date.now(),
    )
    const shared = await runWithAccount(bob.id, () => db.list('/plugins'))
    assert.deepEqual(shared.items.map((row) => row.id), ['ada-plug'])
    await runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'start'))
    await runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'stop'))
    assert.deepEqual(started, ['ada-plug'])
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'pack')), /unknown record/)
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'sandbox')), /unknown record/)
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'uninstall')), /unknown record/)
    // 升为 editor 后：bob 可以 pack / sandbox，但仍不能 uninstall
    await collab.authorization.grantAsync(
      ada.id,
      { type: 'record', workspaceId: workspace.id, collection: '/plugins', recordId: 'ada-plug' },
      'account',
      bob.id,
      'editor',
      Date.now(),
    )
    await runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'pack'))
    await assert.rejects(() => runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'uninstall')), /unknown record/)
    const edited = asCollection(await runWithAccount(ada.id, () => db.list('/plugins')))
    assert.deepEqual(edited.items[0]?.createdBy, { kind: 'user', name: ada.name, accountId: ada.id })
    assert.deepEqual(edited.items[0]?.updatedBy, [
      { kind: 'user', name: ada.name, accountId: ada.id },
      { kind: 'user', name: bob.name, accountId: bob.id },
    ])
    // 升为 manager 后：bob 可以 uninstall
    await collab.authorization.grantAsync(
      ada.id,
      { type: 'record', workspaceId: workspace.id, collection: '/plugins', recordId: 'ada-plug' },
      'account',
      bob.id,
      'manager',
      Date.now(),
    )
    await runWithAccount(bob.id, () => db.action('/plugins/ada-plug', 'uninstall'))
    assert.deepEqual(uninstalled, ['ada-plug'])
    const caraList = await runWithAccount(cara.id, () => db.list('/plugins'))
    assert.deepEqual(caraList.items.map((row) => row.id), ['cara-plug'])
    await runWithAccount(ada.id, () => db.action('/plugins/ada-open', 'sandbox', { scope: 'shared' }))
    const openList = asCollection(await runWithAccount(bob.id, () => db.list('/plugins')))
    assert.equal(openList.items.find((row) => row.id === 'ada-open')?.shareScope, '空间')
    assert.equal(openList.items.find((row) => row.id === 'ada-open')?.hasExternal, true)
    assert.equal(openList.items.some((row) => row.id === 'ada-plug'), true)

    // 删除自己创建的且本人已安装锁定的插件：本人列表立刻移除并进回收站，不因本人 plugin_user_installs 复活；
    // 其他已锁定该插件的成员仍继续保留其副本。
    await collab.setUserPluginInstallAsync(ada.id, workspace.id, 'ada-plug', {
      versionHash: 'v1hash000001',
      versionLabel: 'v1',
      manifest: { id: 'ada-plug', name: 'Ada 插件' },
      enabled: true,
    })
    await collab.setUserPluginInstallAsync(bob.id, workspace.id, 'ada-plug', {
      versionHash: 'v1hash000001',
      versionLabel: 'v1',
      manifest: { id: 'ada-plug', name: 'Ada 插件' },
      enabled: true,
    })
    const removed = await runWithAccount(ada.id, () => db.remove('/plugins', { ids: ['ada-plug'] }))
    assert.deepEqual(removed.ids, ['ada-plug'])
    assert.equal(await collab.hasUserPluginInstallAsync(ada.id, workspace.id, 'ada-plug'), false)
    assert.equal(await collab.hasUserPluginInstallAsync(bob.id, workspace.id, 'ada-plug'), true)
    const adaAfterDelete = asCollection(await runWithAccount(ada.id, () => db.list('/plugins')))
    assert.equal(adaAfterDelete.items.some((row) => row.id === 'ada-plug'), false)
    const bobAfterDelete = asCollection(await runWithAccount(bob.id, () => db.list('/plugins')))
    assert.equal(bobAfterDelete.items.some((row) => row.id === 'ada-plug'), true)

    // 独立快照（原插件已删除且当前用户无 resource_policies 属主权限）：
    // 用户仍可通过 db.remove 移除自己的锁定副本，且不会在回收站残留。
    rows.set('ghost-factory', { id: 'ghost-factory', title: '代码工厂', sandbox: false, installed: true, detached: true })
    await collab.setUserPluginInstallAsync(bob.id, workspace.id, 'ghost-factory', {
      versionHash: 'v1ghost00001',
      versionLabel: 'v1',
      manifest: { id: 'ghost-factory', name: '代码工厂' },
      enabled: false,
    })
    db.bump('/plugins')
    const ghostVisible = asCollection(await runWithAccount(bob.id, () => db.list('/plugins')))
    assert.equal(ghostVisible.items.some((row) => row.id === 'ghost-factory'), true)
    const ghostRemoved = await runWithAccount(bob.id, () => db.remove('/plugins', { ids: ['ghost-factory'] }))
    assert.deepEqual(ghostRemoved.ids, ['ghost-factory'])
    assert.equal(ghostRemoved.trash, undefined)
    assert.equal(rows.has('ghost-factory'), false)
  } finally {
    if (previous === undefined) delete process.env.BIU_ONLINE
    else process.env.BIU_ONLINE = previous
  }
})

test('a lan record share marks the shared record without affecting other records', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, DbRecord>([
    ['open1', { id: 'open1', title: '进行中', status: 'open' }],
    ['done1', { id: 'done1', title: '已完成', status: 'done' }],
  ])
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true },
      },
    },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
  })
  const scopeOf = (items: DbRecord[], title: string) => items.find((row) => row.title === title)?.shareScope
  assert.equal(scopeOf((await db.list('/docs')).items, '进行中'), '私人')
  await db.shares.upsertAsync({ kind: 'record', collection: '/docs', recordId: 'done1' })
  const listed = await db.list('/docs')
  assert.equal(scopeOf(listed.items, '进行中'), '私人')
  assert.equal(scopeOf(listed.items, '已完成'), '共享')
  const roleOf = (items: DbRecord[], title: string) => items.find((row) => row.title === title)?.shareRole
  assert.equal(roleOf(listed.items, '进行中'), '管理')
  assert.equal(roleOf(listed.items, '已完成'), '管理')
  await db.shares.revokeRecordAsync('/docs', 'done1')
  assert.equal(scopeOf((await db.list('/docs')).items, '已完成'), '私人')
})

test('$scope packs follow shareScope labels for public and lan shares', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, DbRecord>()
  db.register({
    id: 'docs',
    path: '/docs',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true },
      },
    },
    records: { create: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    create: (records) => records.map((record) => {
      const row = {
        id: `d${rows.size + 1}`,
        title: String(record.title ?? 'Doc'),
        status: String(record.status ?? 'open'),
      }
      rows.set(row.id, row)
      return row
    }),
  })
  const dir = mkdtempSync(join(tmpdir(), 'biu-db-scope-share-'))
  const dbPath = join(dir, 'biu.sqlite')
  const collab = new CollabStore(new SqliteAsyncDriver({ db: openAndMigrateBiu(dbPath), path: dbPath, ownsDb: false, migrate: false }))
  class AccountBridge extends Service {
    store = collab
    authorization = collab.authorization
    workspaceLocation = () => 'cloud' as const
    constructor(inner: Context) {
      super(inner, 'account')
    }
  }
  await ctx.plugin(AccountBridge)
  const ada = await collab.registerAsync('', Date.now(), 'secret1', 'scope-share-ada@example.com')
  const workspace = await collab.createWorkspaceAsync(ada.id, 'Share pack')
  await collab.setActiveAsync(ada.id, workspace.id)

  await runWithAccount(ada.id, () => db.create('/docs', [{ title: '只私人' }], { scope: 'personal' }))
  await runWithAccount(ada.id, () => db.create('/docs', [{ title: '公开链接' }], { scope: 'personal' }))
  await db.shares.upsertAsync({ kind: 'record', collection: '/docs', recordId: 'd2' })
  db.notifyShareChange()

  const titles = (listed: { items: DbRecord[] }) => listed.items.map((row) => row.title).sort()
  const personal = asCollection(await runWithAccount(ada.id, () => db.list('/docs', { $scope: 'personal' })))
  const shared = asCollection(await runWithAccount(ada.id, () => db.list('/docs', { $scope: 'shared' })))
  assert.deepEqual(titles(personal), ['公开链接', '只私人'])
  assert.deepEqual(titles(shared), [])
  assert.equal(personal.items.find((row) => row.title === '只私人')?.shareScope, '私人')
  assert.equal(Boolean(personal.items.find((row) => row.title === '只私人')?.hasExternal), false)
  assert.equal(personal.items.find((row) => row.title === '公开链接')?.shareScope, '私人')
  assert.equal(personal.items.find((row) => row.title === '公开链接')?.hasExternal, true)
})

test('list match overlay is only loaded for overlay fields or tree filters', () => {
  assert.equal(listNeedsMatchOverlay(undefined, '', 'title'), false)
  assert.equal(listNeedsMatchOverlay({ status: 'open', $scope: 'personal' }, '', 'title'), false)
  assert.equal(listNeedsMatchOverlay({ shareScope: '私人' }, '', 'title'), false)
  assert.equal(listNeedsMatchOverlay(undefined, '笔记', 'title'), false)
  assert.equal(listNeedsMatchOverlay({ tags: 'host-ui' }, '', 'title'), false)
  assert.equal(listNeedsMatchOverlay(undefined, '', 'emoji'), true)
  assert.equal(listNeedsMatchOverlay(undefined, '', 'title', [{ field: 'createdBy', dir: 'asc' }]), true)
  assert.equal(listNeedsMatchOverlay({ $tree: { root: 'n1' } }, '', 'title'), true)
  assert.equal(listNeedsMatchOverlay(undefined, '', 'title', [{ field: 'tag::movie::导演', dir: 'asc' }]), true)
})

test('list with columns skips shareRole decorate', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = [{ id: 'n1', title: '笔记', status: 'open' }]
  db.register({
    id: 'notes',
    path: '/notes',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true },
      },
    },
    list: () => rows,
    get: (id) => rows.find((row) => row.id === id) ?? null,
  })
  const listed = await db.list('/notes', undefined, { limit: 20, columns: ['title', 'status'] })
  assert.equal(listed.kind, 'collection')
  if (listed.kind !== 'collection') return
  assert.equal(listed.items[0]?.title, '笔记')
  assert.equal(listed.items[0]?.shareRole, undefined)
  assert.equal(listed.items[0]?.status, 'open')
  const full = await db.list('/notes', undefined, { limit: 20 })
  assert.equal(full.kind, 'collection')
  if (full.kind !== 'collection') return
  assert.equal(full.items[0]?.shareRole, '管理')
})

test('spec.list query keeps tag and session filters and drops group filters', () => {
  assert.deepEqual(specListQuery({ q: 'hi', trash: true, ids: ['a'], filter: { status: 'open', $scope: 'personal' } }), {
    q: 'hi',
    trash: true,
    ids: ['a'],
  })
  assert.deepEqual(specListQuery({ filter: { tagId: 'work', status: 'open' } }), { filter: { tagId: 'work' } })
  assert.deepEqual(specListQuery({ filter: { agentId: 's1' } }), { filter: { agentId: 's1' } })
  assert.deepEqual(specListQuery({ filter: { sessionId: 's1' } }), { filter: { agentId: 's1' } })
})

test('concurrent lists share a scan even when spec.list is synchronous', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = Array.from({ length: 8 }, (_, index) => ({
    id: `n${index}`,
    title: `笔记${index}`,
    status: index % 2 ? 'open' : 'done',
  }))
  let lists = 0
  db.register({
    id: 'notes',
    path: '/notes',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true, enum: ['open', 'done'] },
      },
    },
    list: async () => {
      lists += 1
      return [...rows]
    },
    get: (id) => rows.find((row) => row.id === id) ?? null,
  })
  const [open, done, personal] = await Promise.all([
    db.list('/notes', { status: 'open' }, { limit: 20 }),
    db.list('/notes', { status: 'done' }, { limit: 20 }),
    db.list('/notes', { $scope: 'personal' }, { limit: 20 }),
  ])
  assert.equal(lists, 1)
  assert.equal(open.kind, 'collection')
  assert.equal(done.kind, 'collection')
  assert.equal(personal.kind, 'collection')
  if (open.kind !== 'collection' || done.kind !== 'collection' || personal.kind !== 'collection') return
  assert.equal(open.items.length, 4)
  assert.equal(done.items.length, 4)
  assert.equal(personal.items.length, 8)
})

test('concurrent lists of one collection share a single spec.list scan', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = Array.from({ length: 12 }, (_, index) => ({
    id: `n${index}`,
    title: `笔记${index}`,
    status: index % 2 ? 'open' : 'done',
  }))
  let lists = 0
  db.register({
    id: 'notes',
    path: '/notes',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        status: { type: 'string', writable: true, enum: ['open', 'done'] },
      },
    },
    list: async () => {
      lists += 1
      await new Promise((resolve) => setTimeout(resolve, 20))
      return [...rows]
    },
    get: (id) => rows.find((row) => row.id === id) ?? null,
  })
  const [open, done, again, personal, workspace] = await Promise.all([
    db.list('/notes', { status: 'open' }, { limit: 20 }),
    db.list('/notes', { status: 'done' }, { limit: 20 }),
    db.list('/notes', { status: 'open' }, { limit: 1 }),
    db.list('/notes', { $scope: 'personal' }, { limit: 20 }),
    db.list('/notes', { $scope: 'workspace' }, { limit: 20 }),
  ])
  assert.equal(lists, 1)
  assert.equal(open.kind, 'collection')
  assert.equal(done.kind, 'collection')
  assert.equal(again.kind, 'collection')
  assert.equal(personal.kind, 'collection')
  assert.equal(workspace.kind, 'collection')
  if (
    open.kind !== 'collection' ||
    done.kind !== 'collection' ||
    again.kind !== 'collection' ||
    personal.kind !== 'collection' ||
    workspace.kind !== 'collection'
  ) {
    return
  }
  assert.equal(open.items.length, 6)
  assert.equal(done.items.length, 6)
  assert.equal(again.items.length, 1)
  assert.equal(again.total, 6)
  assert.equal(personal.items.length, 12)
  assert.equal(workspace.items.length, 12)
})

test('db_content points agents at plugin intros for pageBlock fences', () => {
  const tools = readFileSync(resolve(import.meta.dirname, './agent-tools.ts'), 'utf8')
  assert.match(tools, /写 :::editorBlock 前先 db_content \/plugins\/<plugin> 读介绍里的「示例写法」/)
  assert.equal(tools.includes('kind=html 或 htmlframe'), false)
})

test('collection list preloads authorization scans and releases them', () => {
  const host = [
    './index.ts',
    './db-query-helpers.ts',
    './db-query-engine.ts',
    './db-mutation-engine.ts',
    './db-content-revisions.ts',
    './access-policy.ts',
    './share-payload.ts',
    './doc-asset-edit.ts',
    './http-routes-shares-assets.ts',
  ]
    .map((rel) => readFileSync(resolve(import.meta.dirname, rel), 'utf8'))
    .join('\n')
  assert.match(host, /auth\.preloadCollectionAsync\(actor\.workspaceId, spec\.path, actor\.accountId\)/)
  assert.match(host, /private inflightMatches/)
  assert.match(host, /private inflightScans/)
  assert.match(host, /private inflightVisible/)
  assert.match(host, /private visibleCache/)
  assert.match(host, /auth\.onInvalidate\(\(scope\) => this\.bump\(scope\?\.collection, undefined, \{ workspaceId: scope\?\.workspaceId \}\)\)/)
  assert.match(host, /visibleSortedCollectionRows/)
  assert.match(host, /partitionVisibleRows/)
  assert.match(host, /shareScopeLabel\(/)
  assert.match(host, /notifyShareChange\(\)/)
  assert.match(host, /notifyTagCatalog\(\)/)
  assert.match(host, /notifyViewCatalog\(/)
  assert.match(host, /notifyContent(?:Async)?!?\(`\$\{spec\.path\}\/\$\{record\.id\}`\)/)
  assert.match(host, /writeRecordBanner(?:Async)?\(spec\.path, record\.id, bannerPatch\.value\)\s*\n\s*(?:await this\.host\.notifyContentAsync!?|this\.notifyContent)\(`\$\{spec\.path\}\/\$\{record\.id\}`\)/)
  assert.match(host, /databaseChannelPayload\('tags'\)/)
  assert.match(host, /databaseChannelPayload\('views'/)
  assert.match(host, /databaseChannelPayload\('content'/)
  assert.match(host, /databaseChannelPayload\('records'\)/)
  assert.match(host, /databaseChannelPayload\('asset'/)
  assert.match(host, /if \(viewOnly\) this\.notifyViewCatalog\(`\$\{spec\.path\}\/\$\{record\.id\}`\)/)
  assert.doesNotMatch(host, /db\.bump\(\)\s*\n\s*route\.send\(200, \{ ok: true, tags: tags\.list\(\), filled:/)
  assert.match(host, /listRecords(?:Async|Cached)?\((?:collection|targetCollection)\)/)
  assert.match(host, /shareInflight/)
  assert.match(host, /queueMicrotask\(\(\) =>/)
  assert.match(host, /inflightVisible\.clear\(\)/)
  assert.match(host, /visibleCache\.clear\(\)/)
  assert.match(host, /specListQuery\(query\)/)
  assert.match(host, /listDecorateNeed/)
  assert.match(host, /decorateSlice(?:Async)?\(spec, sorted.slice\(offset, offset \+ limit\), columnKeys\)/)
  assert.match(
    host,
    /try \{\s*const overlay = listNeedsMatchOverlay\(liveFilter, q, sortField, page\?\.sorts\)[\s\S]*?\} finally \{\s*if \(auth && actor\) \{[\s\S]*?releaseCollection\(actor\.workspaceId, spec\.path, actor\.accountId\)/,
  )
})

test('sequential lists reuse the authorized collection pack until bump', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, DbRecord>([
    ['n1', { id: 'n1', title: '草稿', status: 'open' }],
    ['n2', { id: 'n2', title: '另一篇', status: 'open' }],
  ])
  let lists = 0
  db.register({
    id: 'notes',
    path: '/notes',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    records: { create: true },
    list: () => {
      lists += 1
      return [...rows.values()]
    },
    get: (id) => rows.get(id) ?? null,
    create: (records) =>
      records.map((record, index) => {
        const row = { id: `c${index}`, title: String(record.title ?? '新') }
        rows.set(row.id, row)
        return row
      }),
  })
  const first = await db.list('/notes', undefined, { limit: 20 })
  const again = await db.list('/notes', undefined, { limit: 20, offset: 0 })
  assert.equal(lists, 1)
  assert.equal(first.kind, 'collection')
  assert.equal(again.kind, 'collection')
  if (first.kind !== 'collection' || again.kind !== 'collection') return
  assert.equal(first.items.length, 2)
  assert.equal(again.items.length, 2)
  await db.create('/notes', [{ title: '第三篇' }])
  const after = await db.list('/notes', undefined, { limit: 20 })
  assert.equal(lists, 2)
  assert.equal(after.kind, 'collection')
  if (after.kind !== 'collection') return
  assert.equal(after.items.length, 3)
})

test('deleting a /views row is a hard delete and drops the stored view', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    route() {}
    broadcast() {}
  }
  new HttpStub(ctx)
  provideTestSqlDriver(ctx)
  await ctx.plugin({ inject: ['tools', 'http'], apply: applyFileSystem })
  const db = ctx.get('database') as DatabaseService
  db.register(notesCollection())
  await db.create('/views', [{ title: '保底视图', tablePath: '/notes', mode: 'table' }])
  const created = await db.create('/views', [{ title: '会被删掉', tablePath: '/notes', mode: 'table' }])
  const row = created.items[0]?.value as { id?: unknown; viewId?: unknown }
  const viewId = String(row.viewId ?? '')
  const listed = await db.list('/views')
  if (listed.kind !== 'collection') return
  assert.equal(listed.items.some((item) => item.viewId === viewId), true)

  const gone = await db.remove('/views', { ids: [String(row.id)] })
  assert.equal((gone as { trash?: boolean }).trash, undefined)
  // 硬删：不进回收站，行也不在列表里
  const after = await db.list('/views')
  if (after.kind !== 'collection') return
  assert.equal(after.items.some((item) => item.viewId === viewId), false)
  const bin = await db.listTrash()
  assert.equal(bin.items.some((item) => item.collection === '/views'), false)
  // 视图本体没了：再读应当未知，下次拉取也不会把它吐回来
  await assert.rejects(() => db.read(`/views/${String(row.id)}`), /unknown/)
  assert.deepEqual(
    db.viewCatalog!.viewsFor('/notes').map((view) => view.id).filter((id) => id === viewId),
    [],
  )
})

test('db_doc view/write uses record sandbox files as assets', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.assets = new FileSystemAssets(await mkdtemp(join(tmpdir(), 'db-doc-sandbox-')))
  const rows = new Map([['p194', { id: 'p194', title: '沙盒页' }]])
  db.register({
    id: 'pages',
    path: '/pages',
    schema: { labelField: 'title', builtins: ['recordViews'], fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } } },
    records: { update: true },
    list: () => [...rows.values()],
    get: (id) => rows.get(id) ?? null,
    update: (id, patch) => {
      const current = rows.get(id)
      if (!current) throw new Error('missing')
      const next = { ...current, ...patch }
      rows.set(id, next)
      return next
    },
  })
  await db.assets.writeDoc('view-p194-8fdbc4f8.jsx', 'export default function App(){return <p>你好</p>}\n')
  await db.update('/pages/p194', {
    views: [{ id: '8fdbc4f8', name: '沙盒 1', kind: 'sandbox', file: 'view-p194-8fdbc4f8.jsx' }],
  })
  const listed = await db.editDoc('/pages/p194')
  assert.equal(listed.kind, 'doc')
  if (listed.kind === 'doc' && 'assets' in listed) {
    assert.ok((listed.assets as Array<{ name: string }>).some((item) => item.name === 'view-p194-8fdbc4f8.jsx'))
  }
  const viewed = await db.editDoc('/pages/p194', { name: 'view-p194-8fdbc4f8.jsx' })
  assert.equal(viewed.kind, 'doc')
  if (viewed.kind === 'doc' && 'text' in viewed) {
    assert.match(String(viewed.text), /你好/)
    const written = asDocWrite(await db.editDoc('/pages/p194', {
      command: 'write',
      name: 'view-p194-8fdbc4f8.jsx',
      value: String(viewed.text).replace('你好', 'hello'),
      etag: viewed.etag,
    }))
    assert.equal(written.ok, true)
  }
  const again = await db.editDoc('/pages/p194', { name: 'view-p194-8fdbc4f8.jsx' })
  if (again.kind === 'doc' && 'text' in again) assert.match(String(again.text), /hello/)
  const patched = asDocWrite(await db.editDoc('/pages/p194', {
    command: 'str_replace',
    name: 'view-p194-8fdbc4f8.jsx',
    old_str: 'hello',
    new_str: 'hi',
  }))
  assert.equal(patched.ok, true)
  assert.equal(patched.command, 'str_replace')
  const afterPatch = await db.editDoc('/pages/p194', { name: 'view-p194-8fdbc4f8.jsx' })
  if (afterPatch.kind === 'doc' && 'text' in afterPatch) assert.match(String(afterPatch.text), /hi/)
  const lined = asDocWrite(await db.editDoc('/pages/p194', {
    command: 'replace_lines',
    name: 'view-p194-8fdbc4f8.jsx',
    start_line: 1,
    end_line: 1,
    new_str: 'export default function App(){return <p>ok</p>}',
  }))
  assert.equal(lined.ok, true)
  const inserted = asDocWrite(await db.editDoc('/pages/p194', {
    command: 'insert',
    name: 'view-p194-8fdbc4f8.jsx',
    insert_line: 1,
    new_str: '// note',
  }))
  assert.equal(inserted.ok, true)
})


test('indexed custom attribute groups respect filters, searches and empty records', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  db.register(notesCollection())
  await db.tags.upsertAsync({ id: 'security', label: '安全项目', fields: [{ key: 'lane', type: 'multi-select' }] })
  await db.update('/notes/n1', { tag: { tags: ['security'], values: { security: { lane: ['compute'] } } } })
  await db.update('/notes/n2', { tag: { tags: ['security'], values: { security: { lane: ['supply'] } } } })
  const field = 'tag::security::lane'
  assert.deepEqual((await db.attributeGroups('/notes', field)).groups, [
    { key: 'compute', total: 1 }, { key: 'supply', total: 1 }, { key: '', total: 0 },
  ])
  assert.deepEqual((await db.attributeGroups('/notes', field, { $ids: ['n1'] })).groups, [
    { key: 'compute', total: 1 }, { key: '', total: 0 },
  ])
  assert.deepEqual((await db.attributeGroups('/notes', field, undefined, '另一篇')).groups, [
    { key: 'supply', total: 1 }, { key: '', total: 0 },
  ])
  await db.update('/notes/n1', { tag: { tags: [], values: {} } })
  assert.deepEqual((await db.attributeGroups('/notes', field)).groups, [
    { key: 'supply', total: 1 }, { key: '', total: 1 },
  ])
})


test('group create persists the custom tag attribute through the real creation path', async () => {
  const db = createTestDb(new Context())
  const records = new Map<string, DbRecord>()
  db.register({ id: 'group-notes', path: '/group-notes',
    schema: { labelField: 'title', fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true }, tag: { type: 'tag', writable: true } } },
    records: { create: true }, list: () => [...records.values()], get: id => records.get(id) ?? null,
    create: rows => rows.map(row => { const record = { ...row, id: String(row.id) }; records.set(record.id, record); return record }),
  })
  const packs = [{ id: 'security', label: '安全项目', fields: [{ key: 'lane', type: 'multi-select' as const }] }]
  await db.tags.replaceAsync(packs)
  const stat = await db.stat('/group-notes')
  if (stat.kind !== 'collection') throw new Error('expected collection')
  const field = 'tag::security::lane'
  const seed = seedGroupRecord({ title: '新建项目' }, field, 'AI红队', stat.schema as CollectionSchema, packs)!
  await db.create('/group-notes', [seed])
  assert.deepEqual((await db.attributeGroups('/group-notes', field)).groups, [
    { key: 'AI红队', total: 1 }, { key: '', total: 0 },
  ])
  const listed = await db.list('/group-notes', { [field]: 'AI红队' })
  if (listed.kind !== 'collection') throw new Error('expected collection')
  assert.equal(listed.total, 1)
  assert.deepEqual((listed.items[0].tag as { tags: string[] }).tags, ['security'])
})

test('tag detail refreshes after emoji edits never re-index collected pages as tags', async () => {
  const db = createTestDb(new Context())
  const pages = Array.from({ length: 100 }, (_, i) => ({ id: `p${i}`, title: `页面 ${i}` }))
  let sourceReads = 0
  db.register({ id: 'pages', path: '/pages', schema: { fields: { ...REQUIRED_RECORD_FIELDS } },
    list: () => pages, get: id => { sourceReads++; return pages.find(row => row.id === id) ?? null },
  })
  db.register(tagsCollection(db.tags))
  await db.tags.upsertAsync({ id: 'stress', label: '性能压测', fields: [{ key: 'lane', type: 'string' }] })
  for (const row of pages) await db.tags.writeRecordTagAsync('/pages', row.id, {
    tags: ['stress'], values: { stress: { lane: 'test' } },
  }, row.title)
  for (const emoji of ['🔥', '🎯', '🚀']) {
    await db.update('/tags/stress', { emoji })
    const listed = await db.list('/tags', { tagId: 'stress' }, { limit: 20 })
    assert.equal(listed.kind, 'collection')
    if (listed.kind !== 'collection') continue
    assert.equal(listed.total, 100)
    assert.equal(listed.items[0]?.lane, 'test')
    assert.equal((await db.tags.collectAsync('stress')).items.length, 100, 'reads must not add synthetic stamp rows')
    assert.ok((await db.tags.collectAsync('stress')).items.every(row => row.collection === '/pages'))
    const tags = await db.list('/tags')
    assert.equal(tags.items.length, 1)
    assert.equal(tags.items[0]?.id, 'stress')
  }
  assert.equal(sourceReads, 0, 'indexed tag attributes do not load every page before pagination')
})

test('db_update and db_create validate tag attribute types and /tags enriches non-string field examples', async () => {
  const db = createTestDb(new Context())
  const pages = new Map<string, DbRecord>([['p1', { id: 'p1', title: '测试页' }]])
  db.register({
    id: 'pages',
    path: '/pages',
    schema: {
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        tag: { type: 'tag', writable: true },
      },
    },
    records: { create: true, update: true },
    list: () => [...pages.values()],
    get: (id) => pages.get(id) ?? null,
    create: (rows) =>
      rows.map((row) => {
        const rec = { ...row, id: String(row.id) }
        pages.set(rec.id, rec)
        return rec
      }),
    update: (id, patch) => {
      const next = { ...pages.get(id), ...patch, id }
      pages.set(id, next)
      return next
    },
  })
  db.register(tagsCollection(db.tags))
  await db.tags.upsertAsync({
    id: 'tag-10',
    label: '需求',
    fields: [
      { key: '提交时间', label: '提交时间', type: 'datetime', writable: true },
      { key: '完成', label: '完成', type: 'boolean', writable: true },
      { key: '+', label: '+', type: 'number', writable: true },
      { key: '状态', label: '状态', type: 'select', enum: ['待处理', '已完成'], writable: true },
      { key: '标签组', label: '标签组', type: 'multi-select', enum: ['A', 'B'], writable: true },
      { key: 'pr', label: 'pr', type: 'url', writable: true },
    ],
  })

  await assert.rejects(
    () =>
      db.update('/pages/p1', {
        tag: { tags: ['tag-10'], values: { 提交时间: '2026-11-20 10:57:14' } },
      }),
    /提交时间 期望 datetime（Unix 毫秒数，如 1795142384000），收到 string "2026-11-20 10:57:14"/,
  )
  await assert.rejects(
    () =>
      db.create('/pages', [
        { title: '新页', tag: { tags: ['tag-10'], values: { 提交时间: '2026-11-20 10:57:14' } } },
      ]),
    /提交时间 期望 datetime（Unix 毫秒数，如 1795142384000），收到 string "2026-11-20 10:57:14"/,
  )
  await assert.rejects(
    () => db.update('/pages/p1', { tag: { tags: ['tag-10'], values: { 完成: 'yes' } } }),
    /完成 期望 boolean（true 或 false），收到 string "yes"/,
  )
  await assert.rejects(
    () => db.update('/pages/p1', { tag: { tags: ['tag-10'], values: { '+': 'abc' } } }),
    /\+ 期望 number（数字，如 1），收到 string "abc"/,
  )
  await assert.rejects(
    () => db.update('/pages/p1', { tag: { tags: ['tag-10'], values: { 状态: '未知' } } }),
    /状态 期望 select（可选值: 待处理, 已完成），收到 string "未知"/,
  )
  await assert.rejects(
    () => db.update('/pages/p1', { tag: { tags: ['tag-10'], values: { 标签组: ['C'] } } }),
    /标签组 期望 multi-select（可选值: A, B），收到 array \["C"\]/,
  )
  await assert.rejects(
    () => db.update('/pages/p1', { tag: { tags: ['tag-10'], values: { pr: 'javascript:alert(1)' } } }),
    /pr 期望 url（如 "https:\/\/example\.com"），收到 string "javascript:alert\(1\)"/,
  )

  const ok = await db.update('/pages/p1', {
    tag: {
      tags: ['tag-10'],
      values: {
        提交时间: 1795142384000,
        完成: true,
        '+': 42,
        状态: '已完成',
        标签组: ['A'],
        pr: 'https://github.com/example/repo/commit/123',
      },
    },
  })
  assert.deepEqual((ok.value.tag as { values: Record<string, unknown> }).values['tag-10'], {
    提交时间: 1795142384000,
    完成: true,
    '+': 42,
    状态: '已完成',
    标签组: ['A'],
    pr: 'https://github.com/example/repo/commit/123',
  })

  const tagRecord = await db.stat('/tags/tag-10')
  assert.equal(tagRecord.kind, 'record')
  if (tagRecord.kind !== 'record') return
  const fields = JSON.parse(String(tagRecord.value.fields)) as Array<{ key: string; example?: unknown }>
  const byKey = new Map(fields.map((item) => [item.key, item.example]))
  assert.equal(byKey.get('提交时间'), 1795142384000)
  assert.equal(byKey.get('完成'), true)
  assert.equal(byKey.get('+'), 1)
  assert.equal(byKey.get('状态'), '待处理')
  assert.deepEqual(byKey.get('标签组'), ['A'])
  assert.equal(byKey.get('pr'), 'https://example.com')
})

test('list preserves schema kind field on /notices and update marks read + broadcasts notices/change', async () => {
  const ctx = new Context()
  const broadcasts: Array<{ type: string; payload: unknown }> = []
  class HttpStub extends Service {
    constructor(c: Context) {
      super(c, 'http')
    }
    broadcast(type: string, payload: unknown) {
      broadcasts.push({ type, payload })
    }
  }
  new HttpStub(ctx)
  const db = createTestDb(ctx)
  const rows = [
    { id: 'n1', title: '有 1 个附件没人用了', body: '残留文件', kind: 'system', read: false, href: '', createdAt: 100, updatedAt: 100 },
  ]
  db.register({
    id: 'notices',
    path: '/notices',
    records: { update: true, create: false, delete: false },
    schema: {
      columns: ['title', 'kind', 'read', 'body', 'href', 'updatedAt', 'createdAt'],
      fields: {
        title: { type: 'string' },
        body: { type: 'string' },
        kind: { type: 'select', enum: ['approval', 'task', 'session', 'channel', 'system'] },
        read: { type: 'boolean', writable: true },
        href: { type: 'string' },
      },
    },
    list: async () => [...rows],
    get: async (id) => rows.find((r) => r.id === id) ?? null,
    update: async (id, patch) => {
      const target = rows.find((r) => r.id === id)!
      if (patch.read !== undefined) target.read = Boolean(patch.read)
      return { ...target }
    },
  })

  const listed = await db.list('/notices', undefined, {
    limit: 20,
    columns: ['id', 'title', 'body', 'kind', 'read', 'href', 'createdAt', 'updatedAt'],
  })
  assert.equal(listed.kind, 'collection')
  if (listed.kind !== 'collection') return
  assert.equal(listed.items[0]?.kind, 'system')
  assert.equal(listed.items[0]?.read, false)

  const updated = await db.update('/notices/n1', { read: true })
  assert.equal(updated.value.read, true)
  await Promise.resolve()
  assert.equal(
    broadcasts.some((evt) => evt.type === 'notices/change'),
    true,
  )
})

test('list on /notices bypasses visibleCache so direct store mutations like read-all take effect immediately', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = [
    { id: 'n1', title: '97 在 97 中 @ 了你', body: '@lulu 你说呢?', kind: 'channel', read: false, href: '/channels/c1', createdAt: 100, updatedAt: 100 },
  ]
  db.register({
    id: 'notices',
    path: '/notices',
    records: { update: true, create: false, delete: false },
    schema: {
      columns: ['title', 'kind', 'read', 'body', 'href', 'updatedAt', 'createdAt'],
      fields: {
        title: { type: 'string' },
        body: { type: 'string' },
        kind: { type: 'select', enum: ['approval', 'task', 'session', 'channel', 'system'] },
        read: { type: 'boolean', writable: true },
        href: { type: 'string' },
      },
    },
    list: async () => rows.map((r) => ({ ...r })),
    get: async (id) => rows.find((r) => r.id === id) ?? null,
    update: async (id, patch) => {
      const target = rows.find((r) => r.id === id)!
      if (patch.read !== undefined) target.read = Boolean(patch.read)
      return { ...target }
    },
  })

  // 1. 首次读取 /notices（若走 visibleCache 会把 read: false 缓存住）
  const first = await db.list('/notices', undefined, {
    sortField: 'updatedAt',
    sortDir: 'desc',
    limit: 40,
    columns: ['id', 'title', 'body', 'kind', 'read', 'href', 'createdAt', 'updatedAt'],
  })
  assert.equal(first.kind, 'collection')
  if (first.kind !== 'collection') return
  assert.equal(first.items[0]?.read, false)

  // 2. 模拟 POST /api/db/notices/read-all 直接修改底层 NoticesStore（不经过 db.update）
  rows[0]!.read = true
  rows[0]!.updatedAt = 200

  // 3. 紧接着重新查询 /notices 必须立即读到 read: true，不能命中脏缓存闪回未读
  const second = await db.list('/notices', undefined, {
    sortField: 'updatedAt',
    sortDir: 'desc',
    limit: 40,
    columns: ['id', 'title', 'body', 'kind', 'read', 'href', 'createdAt', 'updatedAt'],
  })
  assert.equal(second.kind, 'collection')
  if (second.kind !== 'collection') return
  assert.equal(second.items[0]?.read, true)
})

test('list filters by createdBy person overlay instead of treating all records as empty', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows: DbRecord[] = [
    { id: 'p1', title: 'Page 1', createdAt: 100, updatedAt: 100 },
    { id: 'p2', title: 'Page 2', createdAt: 200, updatedAt: 200 },
    { id: 'p3', title: 'Page 3', createdAt: 300, updatedAt: 300 },
  ]
  db.register({
    id: 'pages',
    path: '/pages',
    label: '页面',
    schema: {
      labelField: 'title',
      columns: ['title', 'createdBy'],
      fields: {
        title: { type: 'string', label: '标题' },
        createdBy: { type: 'person', label: '创建人' },
        createdAt: { type: 'datetime' },
        updatedAt: { type: 'datetime' },
      },
    },
    list: async () => rows.map((r) => ({ ...r })),
    get: async (id) => rows.find((r) => r.id === id) ?? null,
  })
  await db.tags.writeRecordMetaAsync('/pages', 'p1', { createdBy: { kind: 'user', name: '97', accountId: 'acc_super' } })
  await db.tags.writeRecordMetaAsync('/pages', 'p2', { createdBy: { kind: 'user', name: 'zwx', accountId: 'acc_zwx' } })

  const bySuper = await db.list('/pages', { createdBy: 'user:acc_super' })
  assert.equal(bySuper.kind, 'collection')
  if (bySuper.kind !== 'collection') return
  assert.deepEqual(bySuper.items.map((row) => row.id), ['p1'])

  const byZwx = await db.list('/pages', { createdBy: 'user:acc_zwx' })
  assert.equal(byZwx.kind, 'collection')
  if (byZwx.kind !== 'collection') return
  assert.deepEqual(byZwx.items.map((row) => row.id), ['p2'])

  const empty = await db.list('/pages', {
    $tree: {
      kind: 'group',
      id: 'g1',
      combinator: 'and',
      children: [{ kind: 'rule', id: 'r1', field: 'createdBy', op: 'is_empty' }],
    },
  })
  assert.equal(empty.kind, 'collection')
  if (empty.kind !== 'collection') return
  assert.deepEqual(empty.items.map((row) => row.id), ['p3'])
})

test('minimal collection omits optional builtin fields by default and rejects writes to disabled builtins', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = new Map<string, Record<string, unknown>>([
    ['k1', { id: 'k1', title: 'Minimal row', code: 'A1', createdAt: 100, updatedAt: 100 }],
  ])
  db.register({
    id: 'keys',
    path: '/keys',
    label: '密钥',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        code: { type: 'string', writable: true },
      },
    },
    records: { update: true },
    list: () => [...rows.values()] as DbRecord[],
    get: (id) => (rows.get(id) as DbRecord | undefined) ?? null,
    update: (id, patch) => {
      const next = { ...rows.get(id), ...patch, id }
      rows.set(id, next)
      return next as DbRecord
    },
  })
  db.register({
    id: 'readonly-keys',
    path: '/readonly-keys',
    label: '只读密钥',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string' },
      },
    },
    records: { update: false },
    list: () => [{ id: 'r1', title: 'Readonly' }],
    get: (id) => (id === 'r1' ? { id: 'r1', title: 'Readonly' } : null),
  })

  const stat = await db.stat('/keys')
  assert.equal(stat.kind, 'collection')
  if (stat.kind !== 'collection') return
  assert.deepEqual(
    Object.keys(stat.schema.fields).sort(),
    ['code', 'createdAt', 'id', 'shareRole', 'shareScope', 'title', 'updatedAt'],
  )
  assert.equal(stat.schema.contentField, undefined)
  assert.equal(stat.caps.includes('content'), false)

  const read = await db.read('/keys/k1')
  assert.equal(read.kind, 'record')
  if (read.kind !== 'record') return
  assert.equal('tag' in read.value, false)
  assert.equal('emoji' in read.value, false)
  assert.equal('parentId' in read.value, false)
  assert.equal('sortOrder' in read.value, false)
  assert.equal('dependsOn' in read.value, false)
  assert.equal('createdBy' in read.value, false)
  assert.equal('updatedBy' in read.value, false)
  assert.equal('views' in read.value, false)
  assert.equal('propViews' in read.value, false)
  assert.equal('layouts' in read.value, false)

  await assert.rejects(() => db.update('/keys/k1', { emoji: '🔑' }), /unknown field|not writable/)
  await assert.rejects(() => db.update('/keys/k1', { tag: { tags: ['t1'], values: {} } }), /unknown field|not writable/)
  await assert.rejects(() => db.update('/keys/k1', { sortOrder: 1 }), /unknown field|not writable/)
  await assert.rejects(() => db.update('/readonly-keys/r1', { emoji: '🔑' }), /not writable|cannot update/)
  await assert.rejects(() => db.update('/readonly-keys/r1', { tag: { tags: ['t1'], values: {} } }), /not writable|cannot update/)
})

test('collections can opt into optional builtin fields by individual key, feature group, or boolean override object', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const items = new Map<string, Record<string, unknown>>([
    ['i1', { id: 'i1', title: 'Item 1', createdAt: 100, updatedAt: 100 }],
  ])
  db.register({
    id: 'single-opt',
    path: '/single-opt',
    schema: {
      labelField: 'title',
      builtins: ['emoji', 'tag'],
      fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } },
    },
    records: { update: true },
    list: () => [...items.values()] as DbRecord[],
    get: (id) => (items.get(id) as DbRecord | undefined) ?? null,
    update: (id, patch) => {
      const next = { ...items.get(id), ...patch, id }
      items.set(id, next)
      return next as DbRecord
    },
  })
  db.register({
    id: 'group-opt',
    path: '/group-opt',
    schema: {
      labelField: 'title',
      builtins: ['tree', 'deps', 'audit'],
      fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } },
    },
    list: () => [{ id: 'g1', title: 'Group 1' }],
    get: (id) => (id === 'g1' ? { id: 'g1', title: 'Group 1' } : null),
  })
  db.register({
    id: 'override-opt',
    path: '/override-opt',
    schema: {
      labelField: 'title',
      builtins: { document: true, parentId: false, content: true },
      fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string', writable: true } },
    },
    list: () => [{ id: 'o1', title: 'Override 1' }],
    get: (id) => (id === 'o1' ? { id: 'o1', title: 'Override 1' } : null),
  })

  const singleStat = await db.stat('/single-opt')
  assert.equal(singleStat.kind, 'collection')
  if (singleStat.kind !== 'collection') return
  assert.deepEqual(
    Object.keys(singleStat.schema.fields).sort(),
    ['createdAt', 'emoji', 'id', 'shareRole', 'shareScope', 'tag', 'title', 'updatedAt'],
  )
  await db.update('/single-opt/i1', { emoji: '✨' })
  const singleRead = await db.read('/single-opt/i1')
  assert.equal(singleRead.kind, 'record')
  if (singleRead.kind !== 'record') return
  assert.equal(singleRead.value.emoji, '✨')

  const groupStat = await db.stat('/group-opt')
  assert.equal(groupStat.kind, 'collection')
  if (groupStat.kind !== 'collection') return
  assert.deepEqual(
    Object.keys(groupStat.schema.fields).sort(),
    ['createdAt', 'createdBy', 'dependsOn', 'id', 'parentId', 'shareRole', 'shareScope', 'title', 'updatedAt', 'updatedBy'],
  )

  const overrideStat = await db.stat('/override-opt')
  assert.equal(overrideStat.kind, 'collection')
  if (overrideStat.kind !== 'collection') return
  assert.equal('parentId' in overrideStat.schema.fields, false)
  assert.equal('content' in overrideStat.schema.fields, true)
  assert.equal('emoji' in overrideStat.schema.fields, true)
  assert.equal('tag' in overrideStat.schema.fields, true)
  assert.equal('views' in overrideStat.schema.fields, true)
  assert.equal(overrideStat.schema.contentField, 'content')
  assert.equal(overrideStat.caps.includes('content'), true)
})

test('db.list includes banner only when explicitly requested via columns', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows = [{ id: 'p-banner', title: '带封面页', createdAt: 100, updatedAt: 200 }]
  db.register({
    id: 'pages',
    path: '/pages',
    records: { update: true, create: false, delete: false },
    schema: {
      labelField: 'title',
      builtins: ['appearance'],
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
      },
    },
    list: () => [...rows],
    get: (id) => rows.find((r) => r.id === id) ?? null,
    update: (id, patch) => {
      const target = rows.find((r) => r.id === id)!
      Object.assign(target, patch)
      return { ...target }
    },
  })

  await db.update('/pages/p-banner', {
    banner: { kind: 'image', url: '/api/db/file/home-cover.png', positionY: 35 },
  })

  const defaultList = await db.list('/pages')
  assert.equal(defaultList.kind, 'collection')
  if (defaultList.kind !== 'collection') return
  assert.equal('banner' in (defaultList.items[0] ?? {}), false)

  const withBannerList = await db.list('/pages', undefined, {
    columns: ['id', 'title', 'banner', 'updatedAt'],
  })
  assert.equal(withBannerList.kind, 'collection')
  if (withBannerList.kind !== 'collection') return
  assert.deepEqual(withBannerList.items[0]?.banner, {
    kind: 'image',
    url: '/api/db/file/home-cover.png',
    positionY: 35,
  })
})

test('attributeGroups returns null for datetime/grain tag fields, maps SQL groupPage count to total, and pre-warms tag_group_values for multi-select & person SQL pushdown', async () => {
  const ctx = new Context()
  const db = createTestDb(ctx)
  const rows: DbRecord[] = [
    { id: 'p1', title: 'Commit 1' },
    { id: 'p2', title: 'Commit 2' },
    { id: 'p3', title: 'No date' },
  ]
  const groupPageFields: string[] = []
  const listPageFields: string[] = []
  db.register({
    id: 'pages',
    path: '/pages',
    schema: {
      labelField: 'title',
      fields: {
        ...REQUIRED_RECORD_FIELDS,
        title: { type: 'string', writable: true },
        tag: { type: 'tag', writable: true },
      },
    },
    list: () => [...rows],
    get: (id) => rows.find((r) => r.id === id) ?? null,
    groupPage: async (q) => {
      groupPageFields.push(q.field)
      if (q.field === 'tag::tag-10::类型') {
        return [
          { key: '功能优化', count: 2 },
          { key: '', count: 1 },
        ]
      }
      if (q.field === 'tag::tag-10::模块') {
        // Verify tag_group_values index has been materialized before SQL groupPage runs
        const indexed = await db.tags.ensureDriver().query<{ key: string; count: number }>(
          `SELECT value AS key, COUNT(*) AS count FROM tag_group_values WHERE collection = '/pages' AND field = ? GROUP BY value ORDER BY value`,
          [q.field],
        )
        return [...indexed, { key: '', count: 1 }]
      }
      if (q.field === 'tag::tag-10::负责人') {
        const indexed = await db.tags.ensureDriver().query<{ key: string; count: number }>(
          `SELECT value AS key, COUNT(*) AS count FROM tag_group_values WHERE collection = '/pages' AND field = ? GROUP BY value ORDER BY value`,
          [q.field],
        )
        return [...indexed, { key: '', count: 1 }]
      }
      return null
    },
    listPage: async (q) => {
      for (const k of Object.keys(q.filter ?? {})) {
        if (k.startsWith('tag::')) listPageFields.push(k)
      }
      const wantPerson = q.filter?.['tag::tag-10::负责人']
      if (typeof wantPerson === 'string') {
        const hits = await db.tags.ensureDriver().query<{ record_id: string }>(
          `SELECT record_id FROM tag_group_values WHERE collection = '/pages' AND field = 'tag::tag-10::负责人' AND value = ? ORDER BY record_id`,
          [wantPerson],
        )
        const matched = hits.map((h) => rows.find((r) => r.id === h.record_id)!).filter(Boolean)
        return { rows: matched, total: matched.length }
      }
      return null
    },
  })

  await db.tags.upsertAsync({
    id: 'tag-10',
    label: '代码提交',
    fields: [
      { key: '类型', type: 'select' },
      { key: '提交时间', type: 'datetime' },
      { key: '模块', type: 'multi-select' },
      { key: '负责人', type: 'person' },
    ],
  })
  await db.tags.writeRecordTagAsync(
    '/pages',
    'p1',
    {
      tags: ['tag-10'],
      values: {
        'tag-10': {
          类型: '功能优化',
          提交时间: 1796909068000,
          模块: ['web', 'host'],
          负责人: [{ kind: 'user', accountId: 'acc_1', name: '97' }, { kind: 'agent', agentId: 's1', name: '小助手' }],
        },
      },
    },
    'Commit 1',
  )
  await db.tags.writeRecordTagAsync(
    '/pages',
    'p2',
    {
      tags: ['tag-10'],
      values: {
        'tag-10': {
          类型: '功能优化',
          提交时间: 1796809068000,
          模块: ['host'],
          负责人: [{ kind: 'user', accountId: 'acc_1', name: '97' }],
        },
      },
    },
    'Commit 2',
  )

  // 1. Datetime tag field (with or without ::day grain) must return { groups: null } without invoking spec.groupPage
  assert.deepEqual(await db.attributeGroups('/pages', 'tag::tag-10::提交时间::day'), { groups: null })
  assert.deepEqual(await db.attributeGroups('/pages', 'tag::tag-10::提交时间'), { groups: null })
  assert.deepEqual(groupPageFields, [])

  // 2. Single-value select tag field uses spec.groupPage and normalizes { count } -> { total }
  assert.deepEqual(await db.attributeGroups('/pages', 'tag::tag-10::类型'), {
    groups: [
      { key: '功能优化', total: 2 },
      { key: '', total: 1 },
    ],
  })

  // 3. Multi-select & person tag fields pre-warm tag_group_values and push down to spec.groupPage
  assert.deepEqual(await db.attributeGroups('/pages', 'tag::tag-10::模块'), {
    groups: [
      { key: 'host', total: 2 },
      { key: 'web', total: 1 },
      { key: '', total: 1 },
    ],
  })
  assert.deepEqual(await db.attributeGroups('/pages', 'tag::tag-10::负责人'), {
    groups: [
      { key: 's1', total: 1 },
      { key: 'user:acc_1', total: 2 },
      { key: '', total: 1 },
    ],
  })
  assert.deepEqual(groupPageFields, ['tag::tag-10::类型', 'tag::tag-10::模块', 'tag::tag-10::负责人'])

  // 4. db.list with person filter pre-warms tag_group_values and pushes down to spec.listPage
  const personList = await db.list('/pages', { 'tag::tag-10::负责人': 'user:acc_1' })
  assert.equal(personList.kind, 'collection')
  if (personList.kind !== 'collection') return
  assert.deepEqual(personList.items.map((r) => r.id), ['p1', 'p2'])
  assert.deepEqual(listPageFields, ['tag::tag-10::负责人'])
})
