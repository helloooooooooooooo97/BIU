import { withBuiltinFields } from '@biu/type-file-system'
import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from 'cordis'
import type { CollectionSpec } from '@biu/type-file-system'
import { isAllocatedRecordId } from '@biu/type-file-system'
import * as tools from '@biu/host-tools'
import * as fsPlugin from '@biu/host-exec/fs'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { migrateDesktopDataDir } from '@biu/host-drivers-local'
import * as page from './index.ts'
import { stringify as stringifyYaml } from 'yaml'
import { splitMarkdown } from './markdown.ts'

const openDrivers: SqliteAsyncDriver[] = []

function createTestDriver(root: string): SqliteAsyncDriver {
  const driver = new SqliteAsyncDriver({ path: join(root, PAGE_DB) })
  openDrivers.push(driver)
  return driver
}

function mountTestSqlDriver(ctx: Context, root: string): SqliteAsyncDriver {
  const driver = createTestDriver(root)
  ctx.provide('sqlDriver')
  ctx.set('sqlDriver', driver as never)
  return driver
}

afterEach(async () => {
  while (openDrivers.length) {
    const d = openDrivers.pop()!
    await d.close().catch(() => undefined)
  }
})

function dumpMarkdown(matter: Record<string, unknown>, body: string): string {
  const yaml = stringifyYaml(matter, { lineWidth: 0 }).trimEnd()
  return `---\n${yaml}\n---\n${body}`
}
import { hashedAssetName, hashedAssetRel } from '@biu/host-storage/cas'
import { writeEditorContentAsync } from '@biu/host-storage/editor-content'
import { assetNamesFromBlock, collectAssetNames } from '@biu/type-file-system'
import { ASSET_GC_GRACE_MS, PAGE_DB, PAGE_ROOT, PageAssetConflictError, PagesStore } from './store.ts'
import { PageBlocksIndex } from './page-blocks-index.ts'
import { RecordViewsStore, wrapCollectionRecordViews } from '../../../core-file-system/src/host/record-views.ts'

test('markdown frontmatter roundtrips YAML properties and body', () => {
  const raw = dumpMarkdown({ title: '首页', tags: ['red', 'prod'] }, '正文第一段\n')
  assert.match(raw, /^---\n/)
  const { matter, body } = splitMarkdown(raw)
  assert.equal(matter.title, '首页')
  assert.deepEqual(matter.tags, ['red', 'prod'])
  assert.equal(body, '正文第一段\n')
})

test('markdown frontmatter preserves leading blank lines in the body', () => {
  const body = '\n\n第一段\n'
  const raw = dumpMarkdown({ title: '首页' }, body)
  assert.equal(splitMarkdown(raw).body, body)
})

test('page plugin stores pages in SQLite under .biu', async () => {
  const ctx = new Context()
  const registered: CollectionSpec[] = []
  class FakeDb extends Service {
    constructor(c: Context) {
      super(c, 'database')
    }
    register(spec: CollectionSpec) {
      registered.push(spec)
    }
  }
  new FakeDb(ctx)
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-md-'))
  const driver = mountTestSqlDriver(ctx, root)
  await ctx.plugin(fsPlugin, { root })
  await ctx.plugin(page)

  assert.equal(page.name, 'page')
  assert.equal(registered[0]?.path, '/pages')
  assert.equal(registered[0]?.view?.route, '/pages')
  assert.equal(registered[0]?.view?.moduleId, 'page')
  assert.equal(registered[0]?.view?.icon, 'document')
  assert.match(registered[0]?.view?.blurb ?? '', /\{tags:\["tag-2"\],values:\{"tag-2":\{导演:"查泽雷"\}\}\}/)
  assert.doesNotMatch(registered[0]?.view?.blurb ?? '', /values:\{导演:/)
  const fields = withBuiltinFields(
    registered[0]!.schema.fields,
    registered[0]!.schema.contentField,
    'title',
    registered[0]!.schema.builtins,
  )
  assert.equal(fields.blurb, undefined)
  assert.equal(fields.count, undefined)
  assert.equal(fields.enabled, undefined)
  assert.equal(fields.status, undefined)
  assert.equal(fields.aliases, undefined)
  assert.equal(fields.size, undefined)
  assert.equal(fields.publishedAt, undefined)
  assert.equal(fields.homepage, undefined)
  assert.equal(fields.cover, undefined)
  assert.equal(fields.pack, undefined)
  assert.equal(fields.tags, undefined)
  assert.equal(fields.score, undefined)
  assert.equal(fields.notes?.type, 'file')
  assert.equal(fields.views?.writable, true)
  assert.equal(fields.propViews?.writable, true)
  assert.equal(fields.layouts?.writable, true)
  assert.deepEqual(registered[0]?.schema.columns, ['title', 'tag', 'createdBy', 'updatedBy'])
  assert.deepEqual(registered[0]?.records, { update: true, create: true, delete: true, allocateId: true })
  assert.equal(registered[1]?.path, '/editor-blocks')
  assert.equal(registered[1]?.label, '组件')
  assert.equal(registered[1]?.view?.title, '组件')
  assert.equal(registered[1]?.view?.icon, 'rectangle-group')
  assert.equal(registered[1]?.view?.moduleId, 'editor-blocks')
  assert.equal(registered[1]?.view?.route, '/editor-blocks')
  assert.notEqual(registered[1]?.view?.moduleId, registered[0]?.view?.moduleId)
  assert.deepEqual(registered[1]?.records, { update: true })
  assert.equal(registered[1]?.schema.contentField, 'data')
  assert.equal(registered[1]?.schema.fields.title?.writable, true)
  assert.deepEqual(registered[1]?.schema.columns, ['title', 'blockKind', 'plugin', 'pageId'])
  assert.equal(registered[1]?.schema.fields.blockKind?.type, 'select')
  assert.equal(registered[1]?.schema.fields.plugin?.type, 'select')

  const spec = registered[0]!
  assert.equal((await spec.list()).length, 0)

  const created = await spec.create!([{
    title: '新页面',
    notes: '# 标题\n内容',
    tags: ['docs', 'wip'],
  }])
  assert.deepEqual(created[0]?.tags, [])
  assert.ok(isAllocatedRecordId(String(created[0]?.id ?? '')))
  assert.equal(created[0]?.title, '新页面')
  assert.equal(created[0]?.notes, '# 标题\n内容')
  const linked = await spec.update!(created[0]!.id, { parentId: 'p999', dependsOn: ['p001'] })
  assert.equal(linked.parentId, 'p999')
  assert.deepEqual(linked.dependsOn, ['p001'])
  assert.deepEqual((await spec.get!(created[0]!.id))?.dependsOn, ['p001'])
  const loaded = await spec.get!(created[0]!.id)
  assert.equal(loaded?.notes, '# 标题\n内容')
  assert.equal(loaded?.title, '新页面')
  const emptied = await spec.update!(created[0]!.id, { notes: '' })
  assert.equal(emptied.notes, '')
  assert.equal((await spec.get!(created[0]!.id))?.notes, '')
  const emptiedByNull = await spec.update!(created[0]!.id, { notes: null })
  assert.equal(emptiedByNull.notes, '')
  await spec.update!(created[0]!.id, { notes: '# 标题\n内容' })
  const sqlite = await readFile(join(root, '.biu/biu.sqlite'))
  assert.ok(sqlite.byteLength > 0)
  assert.equal(existsSync(join(root, `.biu/page/${created[0]!.id}.md`)), false)
  const againBody = await spec.get!(created[0]!.id)
  assert.match(String(againBody?.notes), /# 标题\n内容/)

  await spec.update!(created[0]!.id, {
    tag: { tags: ['dp'], values: { dp: { complexity: 'O(n)' } } },
  })
  const again = await spec.get!(created[0]!.id)
  assert.deepEqual(again?.tag, { tags: [], values: {} })

  await spec.remove!({ ids: [created[0]!.id] })
  assert.equal((await spec.list()).length, 0)

  const assetsDir = join(root, '.biu/assets')
  const unmounted = new PagesStore(ctx.fs.workspace as never, assetsDir)
  await assert.rejects(() => unmounted.list(), /PagesStore requires an injected SqlDriverPort/)
  const store = new PagesStore(ctx.fs.workspace as never, assetsDir, undefined, driver)
  const asset = await store.writeAsset('board.json', '{\n  "elements": []\n}\n')
  assert.equal(asset.name, 'board.json')
  const ledgers = await store.ensureDriverForWorkspace()
  const boardRow = (await ledgers.queryOne<{ storage: string; kind: string }>(
    'SELECT storage, kind FROM attachments WHERE name = ?',
    ['board.json'],
  ))!
  assert.equal(boardRow.storage, 'name')
  assert.equal(boardRow.kind, 'asset')
  const diskAsset = await readFile(join(assetsDir, 'name', 'board.json'), 'utf8')
  assert.match(diskAsset, /elements/)
  const read = await store.readAsset('board.json')
  assert.equal(read.type, 'application/json; charset=utf-8')
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  await store.writeAsset('shot.png', png)
  const shot = await store.readAsset('shot.png')
  assert.equal(shot.type, 'image/png')
  assert.deepEqual([...shot.bytes], [...png])
  await assert.rejects(() => store.writeAsset('../secret.json', '{}'), /invalid asset/)
  await assert.rejects(() => store.writeAsset('board.json', '{}'), (error) => error instanceof PageAssetConflictError)
  const overwritten = await store.writeAsset('board.json', '{}', { etag: asset.etag })
  assert.equal(overwritten.name, 'board.json')
  assert.notEqual(overwritten.etag, asset.etag)
})

test('page-blocks collection updates one fence by page::block id', async () => {
  const ctx = new Context()
  const registered: CollectionSpec[] = []
  class FakeDb extends Service {
    constructor(c: Context) {
      super(c, 'database')
    }
    register(spec: CollectionSpec) {
      registered.push(spec)
    }
  }
  new FakeDb(ctx)
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-blocks-'))
  mountTestSqlDriver(ctx, root)
  await ctx.plugin(fsPlugin, { root })
  await ctx.plugin(page)
  const pages = registered.find((item) => item.path === '/pages')!
  const blocks = registered.find((item) => item.path === '/editor-blocks')!
  const created = await pages.create!([{
    title: '海报',
    notes: `:::editorBlock {kind=sandbox plugin=page-sandbox id=ab12cd34 deck=true}
export default function App() { return <div>旧</div> }
:::
:::editorBlock {kind=excalidraw plugin=page-excalidraw id=edd9aaaa}
{"file":"assets/画板-edd9.json","title":"草图"}
:::
`,
  }])
  const pageId = created[0]!.id
  const listed = await blocks.list()
  assert.equal(listed.length, 2)
  const html = listed.find((item) => item.id === `/pages::${pageId}::ab12cd34`)
  assert.ok(html)
  assert.equal(html.blockKind, 'sandbox')
  assert.equal(html.pageTitle, '海报')
  assert.equal(html.title, '海报 sandbox')
  assert.match(String(html.data), /return <div>旧<\/div>/)
  const draw = listed.find((item) => item.id === `/pages::${pageId}::edd9aaaa`)
  assert.ok(draw)
  assert.match(String(draw.data), /画板-edd9\.json/)
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const sqlite = new DatabaseSync(join(root, PAGE_DB))
  const bref = sqlite.prepare('SELECT name, source FROM block_refs WHERE record_id = ? AND block_id = ?').get(pageId, 'edd9aaaa') as {
    name: string
    source: string
  }
  assert.equal(bref.name, '画板-edd9.json')
  assert.equal(bref.source, 'block:edd9aaaa:core')
  const sandboxRef = sqlite
    .prepare('SELECT name FROM block_refs WHERE record_id = ? AND block_id = ?')
    .get(pageId, 'ab12cd34') as { name: string } | undefined
  assert.equal(sandboxRef, undefined)
  const stored = sqlite.prepare('SELECT data_json FROM page_block_index WHERE block_id = ?').get('ab12cd34') as { data_json: string }
  assert.equal(stored.data_json.includes('<div>旧</div>'), false)
  assert.ok(Array.isArray(JSON.parse(stored.data_json).assets))
  sqlite.close()
  const renamed = await blocks.update!(`/pages::${pageId}::ab12cd34`, { title: '刊头' })
  assert.equal(renamed.title, '刊头')
  const updated = await blocks.update!(`/pages::${pageId}::ab12cd34`, {
    data: { source: 'export default function App() { return <div>新</div> }', deck: false },
  })
  assert.equal(updated.title, '刊头')
  const clobbered = await blocks.update!(`/pages::${pageId}::ab12cd34`, {
    data: { source: 'export default function App() { return <div>新</div> }', title: '旧名', deck: false },
  })
  assert.equal(clobbered.title, '刊头')
  const replaced = await blocks.update!(`/pages::${pageId}::ab12cd34`, {
    data: { source: 'export default function App() { return <div>新</div> }', title: '刊头' },
    replace: true,
  })
  assert.equal(replaced.title, '刊头')
  const payload = JSON.parse(String(updated.data)) as { source?: string; deck?: boolean }
  assert.equal(payload.deck, undefined)
  assert.match(String(payload.source), /<div>新<\/div>/)
  const after = new DatabaseSync(join(root, PAGE_DB))
  const slim = after.prepare('SELECT data_json FROM page_block_index WHERE block_id = ?').get('ab12cd34') as { data_json: string }
  assert.equal(slim.data_json.includes('<div>新</div>'), false)
  after.close()
  const row = await pages.get!(pageId)
  assert.match(String(row?.notes), /id=ab12cd34 title="刊头"/)
  assert.doesNotMatch(String(row?.notes), /\bdeck=/)
  assert.match(String(row?.notes), /<div>新<\/div>/)
  assert.match(String(row?.notes), /刊头/)
  assert.equal(blocks.create, undefined)
  assert.equal(blocks.remove, undefined)
})

test('page-blocks does not synthesize rows for plain paragraph block ids', async () => {
  const ctx = new Context()
  const registered: CollectionSpec[] = []
  class FakeDb extends Service {
    constructor(c: Context) {
      super(c, 'database')
    }
    register(spec: CollectionSpec) {
      registered.push(spec)
    }
  }
  new FakeDb(ctx)
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-block-no-synth-'))
  mountTestSqlDriver(ctx, root)
  await ctx.plugin(fsPlugin, { root })
  await ctx.plugin(page)
  const pages = registered.find((item) => item.path === '/pages')!
  const blocks = registered.find((item) => item.path === '/editor-blocks')!
  const created = await pages.create!([{ title: '一段', notes: '段落 <!-- biu:aabbcc11 -->' }])
  const pageId = created[0]!.id
  const id = `/pages::${pageId}::aabbcc11`
  assert.equal(await blocks.get!(id), null)
  await assert.rejects(async () => blocks.update!(id, { tag: { tags: ['需求'], values: {} } }), /unknown editorBlock/)
})

test('clearing the last pageBlock fence drops the index row immediately', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-block-last-'))
  await ctx.plugin(fsPlugin, { root })
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets/page'), undefined, createTestDriver(root))
  const index = new PageBlocksIndex(store, { hotWindowMs: 60_000, hotLimit: 0, warmLimit: 0 })
  const pages = page.pagesCollection(store, index)
  const fence = (id: string) => `:::editorBlock {kind=sandbox plugin=page-sandbox id=${id}}\n<div>${id}</div>\n:::\n`
  const created = await pages.create!([{ title: '一页', notes: fence('aaaaaa11') + fence('bbbbbb22') }])
  const id = created[0]!.id
  assert.equal((await index.list()).length, 2)
  await pages.update!(id, { notes: fence('aaaaaa11') })
  assert.equal((await index.list()).length, 1)
  await pages.update!(id, { notes: '只剩正文\n' })
  assert.equal((await index.list()).length, 0)
  const idle = await index.sync()
  assert.equal(idle.scanned, 0)
  assert.equal((await index.list()).length, 0)
})

test('pagesCollection can add a child page', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-add-child-'))
  await ctx.plugin(fsPlugin, { root })
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets/page'), undefined, createTestDriver(root))
  const index = new PageBlocksIndex(store, { hotWindowMs: 60_000, hotLimit: 0, warmLimit: 0 })
  const pages = page.pagesCollection(store, index)
  const addChild = pages.actions?.find((item) => item.id === 'add-child')
  assert.equal(addChild?.label, '添加')
  assert.deepEqual(addChild?.placement, ['row', 'detail'])
  assert.deepEqual(addChild?.parameters, {
    type: 'object',
    properties: {
      title: { type: 'string', description: '可选，子页面标题。缺省或空白时默认为「未命名页面」。' },
    },
  })
  assert.match(addChild?.description ?? '', /args\.title/)
  const trash = pages.actions?.find((item) => item.id === 'delete')
  assert.equal(trash?.label, '删除')
  assert.equal(trash?.tone, 'danger')
  assert.deepEqual(trash?.placement, ['row', 'detail'])
  const [parent] = await pages.create!([{ title: '父页' }])

  const childDefault = (await addChild!.run!(parent.id, parent)) as Record<string, unknown>
  assert.equal(childDefault.parentId, parent.id)
  assert.equal(childDefault.title, '未命名页面')
  assert.equal('tags' in childDefault, false)
  assert.deepEqual(childDefault.tag, { tags: [], values: {} })

  const childWhitespace = (await addChild!.run!(parent.id, parent, { title: '   ' })) as Record<string, unknown>
  assert.equal(childWhitespace.parentId, parent.id)
  assert.equal(childWhitespace.title, '未命名页面')
  assert.equal('tags' in childWhitespace, false)

  const childTitled = (await addChild!.run!(parent.id, parent, { title: '  __db_stress_child__  ' })) as Record<string, unknown>
  assert.equal(childTitled.parentId, parent.id)
  assert.equal(childTitled.title, '__db_stress_child__')
  assert.equal('tags' in childTitled, false)
  assert.deepEqual(childTitled.tag, { tags: [], values: {} })
  assert.equal((await store.get(String(childTitled.id)))?.title, '__db_stress_child__')
})

test('reindex rewrites duplicate pageBlock ids instead of crashing', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-block-dup-'))
  await ctx.plugin(fsPlugin, { root })
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets/page'), undefined, createTestDriver(root))
  const index = new PageBlocksIndex(store, { hotWindowMs: 60_000, hotLimit: 8, warmLimit: 8 })
  const fence = (id: string, body: string) => `:::editorBlock {kind=sandbox plugin=page-sandbox id=${id}}\n<div>${body}</div>\n:::\n`
  const created = await store.create({ title: '粘贴崩了', notes: fence('ab12cd34', 'a') + fence('ab12cd34', 'b') })
  await index.reindexPage(created)
  const listed = await index.list()
  assert.equal(listed.length, 2)
  const ids = listed.map((row) => String(row.blockId)).sort()
  assert.equal(new Set(ids).size, 2)
  assert.equal(ids.includes('ab12cd34'), true)
  const notes = String((await store.get(created.id))?.notes ?? '')
  const fences = notes.match(/id=([a-z0-9]+)/gi) ?? []
  assert.equal(fences.length, 2)
  assert.notEqual(fences[0], fences[1])
})

test('page-block index scans a hot batch instead of every page', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-block-index-'))
  await ctx.plugin(fsPlugin, { root })
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets/page'), undefined, createTestDriver(root))
  const index = new PageBlocksIndex(store, { hotWindowMs: 60_000, hotLimit: 1, warmLimit: 0 })
  const fence = (id: string) => `:::editorBlock {kind=sandbox plugin=page-sandbox id=${id}}\n<div>${id}</div>\n:::\n`
  await store.create({ title: 'a', notes: fence('aaaaaa11') })
  await store.create({ title: 'b', notes: fence('bbbbbb22') })
  await store.create({ title: 'c', notes: fence('cccccc33') })
  const first = await index.sync()
  assert.equal(first.scanned, 1)
  assert.equal(first.dirty, 3)
  assert.equal((await index.list()).length, 1)
  const second = await index.sync()
  assert.equal(second.scanned, 1)
  assert.equal((await index.list()).length, 2)
  await index.sync()
  assert.equal((await index.list()).length, 3)
  const idle = await index.sync()
  assert.equal(idle.scanned, 0)
  assert.equal(idle.dirty, 0)
  assert.ok((await index.lastRunAt()) > 0)
})

test('page-block index keeps non-page editor bodies', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-block-tasks-'))
  await ctx.plugin(fsPlugin, { root })
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets/page'), undefined, createTestDriver(root))
  const index = new PageBlocksIndex(store, { hotWindowMs: 60_000, hotLimit: 8, warmLimit: 8 })
  const driver = await store.ensureDriverForWorkspace()
  await writeEditorContentAsync(
    driver,
    '/skills',
    's1',
    ':::editorBlock {kind=sandbox plugin=page-sandbox id=skillblk1}\n<div>skill</div>\n:::\n',
  )
  await index.sync()
  const listed = await index.list()
  assert.equal(listed.some((row) => row.id === '/skills::s1::skillblk1'), true)
  await store.create({ title: 'page', notes: 'no blocks\n' })
  await index.sync()
  assert.equal((await index.list()).some((row) => row.id === '/skills::s1::skillblk1'), true)
})


test('pages sqlite keeps notes as the body, not markdown files', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-drop-notes-'))
  await ctx.plugin(fsPlugin, { root })
  await mkdir(join(root, PAGE_ROOT), { recursive: true })
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(join(root, PAGE_DB))
  db.exec(`
    CREATE TABLE pages (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      tags_json TEXT NOT NULL DEFAULT '[]',
      notes TEXT NOT NULL DEFAULT '',
      parent_id TEXT,
      depends_on_json TEXT NOT NULL DEFAULT '[]',
      facet_json TEXT NOT NULL DEFAULT '{}',
      emoji TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.prepare(`
    INSERT INTO pages (id, title, tags_json, notes, parent_id, depends_on_json, facet_json, emoji, created_at, updated_at)
    VALUES (?, ?, '[]', ?, NULL, '[]', '{}', '', 1, 2)
  `).run!('legacy', '旧页', '只在 sqlite 里的正文\n')
  db.close()
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets/page'), undefined, createTestDriver(root))
  const listed = await store.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0]?.id, 'legacy')
  assert.equal(listed[0]?.notes, '')
  const loaded = await store.get('legacy')
  assert.equal(loaded?.notes, '只在 sqlite 里的正文\n')
  const driver = await store.ensureDriverForWorkspace()
  const cols = (await driver.query<{ name: string }>('PRAGMA table_info(pages)')).map((col) => col.name)
  assert.equal(cols.includes('notes'), false)
  assert.equal(cols.includes('tags_json'), false)
  assert.equal(cols.includes('tag_json'), false)
  assert.equal(existsSync(join(root, PAGE_ROOT, 'legacy.md')), false)
})

test('PagesStore reads existing markdown files from .biu/page', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-store-'))
  await ctx.plugin(fsPlugin, { root })
  await mkdir(join(root, PAGE_ROOT), { recursive: true })
  await writeFile(
    join(root, PAGE_ROOT, 'home.md'),
    dumpMarkdown({ title: 'Home', parentId: null }, 'hello\n'),
    'utf8',
  )
  let reads = 0
  const inner = ctx.fs
  const store = new PagesStore(
    {
      resolve: (rel) => inner.resolve(rel),
      read: async (rel) => {
        reads += 1
        return inner.read(rel)
      },
      write: (rel, content) => inner.write(rel, content),
      list: (rel) => inner.list(rel),
    },
    join(root, '.biu/assets'),
    undefined,
    createTestDriver(root),
  )
  const listed = await store.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0]?.id, 'home')
  assert.equal(listed[0]?.title, 'Home')
  assert.equal(listed[0]?.notes, '')
  assert.equal(reads, 1)
  const afterListReads = reads
  await store.list()
  assert.equal(reads, afterListReads)
  const home = await store.get('home')
  assert.equal(home?.notes, 'hello\n')
  assert.equal(reads, afterListReads)
  await writeFile(join(root, PAGE_ROOT, 'other.md'), dumpMarkdown({ title: 'Other' }, ''), 'utf8')
  const onlyHome = await store.list(['home'])
  assert.equal(onlyHome.length, 1)
  assert.equal(onlyHome[0]?.id, 'home')
  assert.equal((await store.list()).map((row) => row.id).join(','), 'home')
  const imported = new PagesStore(
    {
      resolve: (rel) => inner.resolve(rel),
      read: (rel) => inner.read(rel),
      write: (rel, content) => inner.write(rel, content),
      list: (rel) => inner.list(rel),
    },
    join(root, '.biu/assets'),
    undefined,
    createTestDriver(root),
  )
  assert.equal((await imported.list()).map((row) => row.id).sort().join(','), 'home,other')
  assert.equal(existsSync(join(root, PAGE_ROOT, 'home.md')), false)
})

test('markdown and declared block fields pick asset pointers', () => {
  const names = collectAssetNames(
    '![cover](/api/db/file/hero.png)\n',
    { href: '/api/page/file/pack.zip' },
    { href: '/api/db/file/shared.bin' },
    { href: '/api/doc/file/note.json' },
  )
  assert.equal(names.has('hero.png'), true)
  assert.equal(names.has('pack.zip'), true)
  assert.equal(names.has('shared.bin'), true)
  assert.equal(names.has('note.json'), true)
  assert.equal(collectAssetNames('see .biu/assets/page').has('page'), false)
  assert.equal(assetNamesFromBlock('excalidraw', 'page-excalidraw', { file: 'assets/excalidraw-aa.json' }).has('excalidraw-aa.json'), true)
  assert.equal(ASSET_GC_GRACE_MS, 24 * 60 * 60 * 1000)
})

test('gcAssets keeps unreferenced files until the candidate window ends', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-gc-'))
  await ctx.plugin(fsPlugin, { root })
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets'), undefined, createTestDriver(root))
  await store.writeAsset('keep.json', '{"ok":1}')
  await store.writeAsset('drop.json', '{"ok":2}')
  await store.writeAsset('orphan.json', '{"ok":3}')
  const a = await store.create({
    title: 'A',
    notes: '![keep](/api/db/file/keep.json)\n',
  })
  await store.create({
    title: 'B',
    notes: '![drop](/api/db/file/drop.json)\n',
  })
  const stale = Date.now() / 1000 - 2 * 24 * 60 * 60
  await utimes(join(root, '.biu/assets/name', 'drop.json'), stale, stale)
  await utimes(join(root, '.biu/assets/name', 'orphan.json'), stale, stale)
  const b = (await store.list()).find((row) => row.title === 'B')!
  await store.update(b.id, { notes: 'gone\n' })
  const now = Date.now()
  await store.gcAssets({ now })

  const stillThere = async (name: string) =>
    readFile(join(root, '.biu/assets/name', name), 'utf8').then(
      () => true,
      () => false,
    )
  assert.equal(await stillThere('drop.json'), true)
  assert.equal(await stillThere('orphan.json'), true)
  assert.match(await readFile(join(root, '.biu/assets/name', 'keep.json'), 'utf8'), /ok/)

  await store.gcAssets({ now: now + 31 * 24 * 60 * 60 * 1000 })
  assert.equal(await stillThere('drop.json'), false)
  assert.equal(await stillThere('orphan.json'), false)
  assert.match(await readFile(join(root, '.biu/assets/name', 'keep.json'), 'utf8'), /ok/)

  await store.writeAsset('fresh-orphan.json', '{}')
  await store.gcAssets({ now: Date.now() })
  assert.equal(await stillThere('fresh-orphan.json'), true)
  assert.equal(a.title, 'A')
})

test('PagesStore migrates leftover .page into .biu', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-migrate-'))
  await ctx.plugin(fsPlugin, { root })
  await mkdir(join(root, '.page/assets'), { recursive: true })
  await writeFile(join(root, '.page/home.md'), dumpMarkdown({ title: 'Home' }, 'from-legacy\n'), 'utf8')
  await writeFile(join(root, '.page/assets', 'board.json'), '{"ok":1}')
  migrateDesktopDataDir(root)
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets'), undefined, createTestDriver(root))
  const home = await store.get('home')
  assert.equal(home?.notes, 'from-legacy\n')
  assert.equal(existsSync(join(root, PAGE_ROOT, 'home.md')), false)
  const board = hashedAssetName(Buffer.from('{"ok":1}'), 'board.json')
  const asset = await readFile(join(root, '.biu/assets/hash', hashedAssetRel(board)), 'utf8')
  assert.match(asset, /ok/)
  assert.equal(existsSync(join(root, '.page')), false)
  assert.equal(existsSync(join(root, '.biu/assets/page')), false)
})

test('page sandbox catalog lives on record_views and exposes files as assets', async () => {
  const ctx = new Context()
  const registered: CollectionSpec[] = []
  class FakeDb extends Service {
    constructor(c: Context) {
      super(c, 'database')
    }
    register(spec: CollectionSpec) {
      registered.push(spec)
    }
  }
  new FakeDb(ctx)
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-named-docs-'))
  const driver = mountTestSqlDriver(ctx, root)
  await ctx.plugin(fsPlugin, { root })
  await ctx.plugin(page)
  const viewsStore = new RecordViewsStore()
  viewsStore.setSqlDriver(driver)
  const spec = wrapCollectionRecordViews(registered[0]!, viewsStore)
  const created = await spec.create!([{ title: '沙盒页' }])
  const id = created[0]!.id
  const viewId = '8fdbc4f8'
  const file = `view-${id}-${viewId}.jsx`
  const dataFile = `view-data-${id}-${viewId}.json`
  await spec.update!(id, { views: [{ id: viewId, name: '沙盒 1', kind: 'sandbox', file, dataFile }] })
  const row = await spec.get!(id)
  const names = collectAssetNames(row)
  assert.equal(names.has(file), true)
  assert.equal(names.has(dataFile), true)
})

test('adding and deleting page and property views preserves editor content without rewriting it', async () => {
  const root = await mkdtemp(join(tmpdir(), 'page-view-write-'))
  const ctx = new Context()
  await ctx.plugin(tools)
  await ctx.plugin(fsPlugin, { root })
  const rootDriver = createTestDriver(root)
  const store = new PagesStore(ctx.fs.workspace as never, join(root, '.biu/assets'), undefined, rootDriver)
  const index = new PageBlocksIndex(store, { hotWindowMs: 60_000, hotLimit: 0, warmLimit: 0 })
  const viewsStore = new RecordViewsStore()
  viewsStore.setSqlDriver(rootDriver)
  const spec = wrapCollectionRecordViews((await import('./index.ts')).pagesCollection(store, index), viewsStore)
  const row = await store.create({ title: '视图', notes: '# 正文\n保留内容' })
  const driver = await store.ensureDriverForWorkspace()
  await driver.execRaw(`CREATE TRIGGER reject_body_rewrite BEFORE UPDATE ON editor_content
    BEGIN SELECT RAISE(ABORT, 'view edits must not rewrite content'); END`)
  for (const field of ['views', 'propViews']) {
    const view = { id: 'custom', name: '测试视图', kind: 'sandbox', file: 'custom.jsx', dataFile: 'custom.json' }
    const added = await spec.update!(row.id, { [field]: [view] })
    assert.equal((added[field] as unknown[]).length, 1)
    const removed = await spec.update!(row.id, { [field]: [] })
    assert.deepEqual(removed[field], [])
    assert.equal(removed.notes, '# 正文\n保留内容')
  }
})

test('page plugin activates and registers /pages without host-fs (cloud-api profile)', async () => {
  const registered: CollectionSpec[] = []
  const ctx = new Context()
  class FakeDatabase extends Service {
    constructor(inner: Context) {
      super(inner, 'database')
    }
    register(spec: CollectionSpec) {
      registered.push(spec)
    }
  }
  await ctx.plugin(FakeDatabase)
  await ctx.plugin(page)
  assert.ok(registered.some((item) => item.path === '/pages'), '/pages should register without host-fs')
  assert.ok(registered.some((item) => item.path === '/editor-blocks'), '/editor-blocks should register without host-fs')
})

test('page plugin reactively binds host-fs when fs mounts after core-page and falls back on dispose', async () => {
  const root = await mkdtemp(join(tmpdir(), 'page-reactive-fs-'))
  const registered: CollectionSpec[] = []
  const ctx = new Context()
  class FakeDatabase extends Service {
    constructor(inner: Context) {
      super(inner, 'database')
    }
    register(spec: CollectionSpec) {
      registered.push(spec)
    }
  }
  await ctx.plugin(FakeDatabase)
  // Mount page BEFORE host-fs
  await ctx.plugin(page)

  let customReads = 0
  class CustomFs extends Service {
    workspace = { resolve: (p: string) => join(root, p) }
    constructor(inner: Context) {
      super(inner, 'fs')
    }
    resolveIn(_r: string, p: string) {
      return join(root, p)
    }
    async readIn() {
      customReads += 1
      return 'custom-fs-content'
    }
    async writeIn() {}
    async listIn() {
      return []
    }
  }

  const fsFiber = ctx.plugin(CustomFs)
  // Wait microtask for ctx.inject(['fs'])
  await Promise.resolve()
  const pagesSpec = registered.find((item) => item.path === '/pages')
  assert.ok(pagesSpec, 'pages collection registered')
  // Disposing CustomFs should cleanly fall back without throwing
  fsFiber.dispose()
  await Promise.resolve()
  assert.equal(customReads, 0)
})

test('PagesStore routes asset reads/writes through BlobStorePort and enforces ETag conflicts', async () => {
  const ctx = new Context()
  await ctx.plugin(tools)
  const root = await mkdtemp(join(tmpdir(), 'page-blob-store-'))
  await ctx.plugin(fsPlugin, { root })

  const objects = new Map<string, Buffer>()
  const ops: string[] = []
  const memoryBlob: import('@biu/host-runtime/ports').BlobStorePort = {
    driver: 'mock-s3',
    async put(key, data) {
      ops.push(`put:${key}`)
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
      objects.set(key, buf)
      return { key, size: buf.length }
    },
    async get(key) {
      ops.push(`get:${key}`)
      return objects.get(key) ?? null
    },
    async head(key) {
      const buf = objects.get(key)
      return buf ? { key, size: buf.length } : null
    },
    async delete(key) {
      return objects.delete(key)
    },
    async list() {
      return [...objects.keys()]
    },
    async putCas(data) {
      const buf = Buffer.from(data)
      return { hash: 'h', name: 'h.bin', size: buf.length }
    },
    async getCas() {
      return null
    },
    signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
    verifyAssetTicket: () => null,
    resolveDownloadUrl: (name) => `/api/db/file/${name}`,
  }

  const assetsDir = join(root, '.biu/assets')
  const store = new PagesStore(ctx.fs.workspace as never, assetsDir, memoryBlob, createTestDriver(root))
  assert.equal(store.blobStore(), memoryBlob)

  const first = await store.writeAsset('diagram.json', '{"nodes":1}')
  assert.equal(first.name, 'diagram.json')
  assert.ok(ops.includes('put:name/diagram.json'))
  // Written only to BlobStorePort, not directly to local disk
  assert.equal(existsSync(join(assetsDir, 'name', 'diagram.json')), false)

  const loaded = await store.readAsset('diagram.json')
  assert.equal(loaded.bytes.toString('utf8'), '{"nodes":1}')
  assert.equal(loaded.etag, first.etag)
  assert.ok(ops.includes('get:name/diagram.json'))

  await assert.rejects(() => store.writeAsset('diagram.json', '{"nodes":2}'), (err) => err instanceof PageAssetConflictError)
  await assert.rejects(
    () => store.writeAsset('diagram.json', '{"nodes":2}', { etag: 'wrong' }),
    (err) => err instanceof PageAssetConflictError,
  )
  const second = await store.writeAsset('diagram.json', '{"nodes":2}', { etag: first.etag })
  assert.notEqual(second.etag, first.etag)
  assert.equal((await store.readAsset('diagram.json')).bytes.toString('utf8'), '{"nodes":2}')
  await assert.rejects(() => store.readAsset('missing.json'), /not found/)
})

test('PagesStore.gcAssets runs gcCasAssetsAsync on PostgreSQL without touching SQLite', async () => {
  const prevDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgres://biu:biu@127.0.0.1:5432/biu_test'
  try {
    const now = Date.now()
    const staleMtime = now - 2 * 24 * 60 * 60 * 1000
    const objects = new Map<string, { data: Buffer; updatedAt: number }>([
      ['name/keep.json', { data: Buffer.from('{"ok":1}'), updatedAt: staleMtime }],
      ['name/orphan.json', { data: Buffer.from('{"ok":2}'), updatedAt: staleMtime }],
    ])
    const candidates = new Map<string, { first_seen: number; last_seen: number }>()
    const liveRefs = ['keep.json']
    const executedSql: string[] = []

    const execHandler = async (sql: string, params: readonly unknown[] = []) => {
      executedSql.push(sql)
      if (/INSERT INTO gc_candidates/i.test(sql)) {
        for (let i = 0; i + 2 < params.length; i += 3) {
          const name = String(params[i])
          const first = Number(params[i + 1])
          const last = Number(params[i + 2])
          const prev = candidates.get(name)
          candidates.set(name, { first_seen: prev?.first_seen ?? first, last_seen: last })
        }
        return { changes: Math.floor(params.length / 3) }
      }
      if (/DELETE FROM gc_candidates/i.test(sql)) {
        let deleted = 0
        for (const name of params) {
          if (candidates.delete(String(name))) deleted += 1
        }
        return { changes: deleted }
      }
      return { changes: 0 }
    }

    const queryHandler = async <T = Record<string, unknown>>(sql: string): Promise<T[]> => {
      executedSql.push(sql)
      if (/FROM pg_catalog\.pg_namespace/i.test(sql)) {
        return [{ nspname: 'public' }] as T[]
      }
      if (/FROM pg_catalog\.pg_tables/i.test(sql)) {
        return [{ name: 'content_refs' }] as T[]
      }
      if (/FROM "public"\."content_refs"/i.test(sql)) {
        return liveRefs.map((name) => ({ name })) as T[]
      }
      if (/FROM gc_candidates/i.test(sql)) {
        return [...candidates.entries()].map(([name, row]) => ({
          name,
          first_seen: row.first_seen,
          last_seen: row.last_seen,
        })) as T[]
      }
      return []
    }

    const pgDriver: import('@biu/host-runtime/ports').SqlDriverPort = {
      driver: 'postgres',
      dialect: 'postgres',
      isDistributed: true,
      query: queryHandler,
      async queryOne<T = Record<string, unknown>>(sql: string) {
        const rows = await queryHandler<T>(sql)
        return rows[0] ?? null
      },
      execute: execHandler,
      async execRaw(sql: string) {
        executedSql.push(sql)
      },
      async transaction<T>(fn: (tx: import('@biu/host-runtime/ports').SqlTx) => Promise<T>) {
        return fn({
          dialect: 'postgres',
          query: queryHandler,
          queryOne: async <R = Record<string, unknown>>(sql: string) => (await queryHandler<R>(sql))[0] ?? null,
          execute: execHandler,
          execRaw: async (sql: string) => {
            executedSql.push(sql)
          },
        })
      },
      forWorkspace() {
        return pgDriver
      },
      forEvents() {
        return pgDriver
      },
      async hasWorkspace() {
        return true
      },
      async dropWorkspace() {},
      async healthCheck() {
        return { ok: true, dialect: 'postgres', latencyMs: 1 }
      },
      async close() {},
    }

    const blob: import('@biu/host-runtime/ports').BlobStorePort = {
      driver: 's3',
      isDistributed: true,
      async put(key, data) {
        const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data)
        objects.set(key, { data: buf, updatedAt: Date.now() })
        return { key, size: buf.length }
      },
      async get(key) {
        return objects.get(key)?.data ?? null
      },
      async head(key) {
        const hit = objects.get(key)
        return hit ? { key, size: hit.data.length, updatedAt: hit.updatedAt } : null
      },
      async delete(key) {
        return objects.delete(key)
      },
      async list() {
        return [...objects.keys()]
      },
      async putCas(data) {
        const buf = Buffer.from(data)
        return { hash: 'h', name: 'h.bin', size: buf.length }
      },
      async getCas() {
        return null
      },
      signAssetTicket: () => ({ uid: 'u', ws: 'w', exp: 0, sig: 's' }),
      verifyAssetTicket: () => null,
      resolveDownloadUrl: (name) => `/api/db/file/${name}`,
    }

    const forbiddenFs = {
      resolve() {
        throw new Error('PostgreSQL gcAssets must not resolve local SQLite paths')
      },
      async read() {
        throw new Error('PostgreSQL gcAssets must not read local files')
      },
      async write() {
        throw new Error('PostgreSQL gcAssets must not write local files')
      },
      async list() {
        return []
      },
    }

    const store = new PagesStore(forbiddenFs, '/nonexistent-assets', blob, pgDriver)

    // Pass 1: marks unreferenced orphan.json as a GC candidate without deleting yet
    const pass1 = await store.gcAssets({ now })
    assert.deepEqual(pass1.deleted, [])
    assert.deepEqual(pass1.pending, ['orphan.json'])
    assert.equal(objects.has('name/orphan.json'), true)
    assert.equal(objects.has('name/keep.json'), true)
    assert.equal(candidates.has('orphan.json'), true)
    assert.ok(executedSql.some((sql) => /pg_catalog\.pg_namespace/i.test(sql)))

    // Pass 2: after the candidate window expires, deletes orphan.json via BlobStorePort and keeps live keep.json
    const pass2 = await store.gcAssets({ now: now + 31 * 24 * 60 * 60 * 1000 })
    assert.deepEqual(pass2.deleted, ['orphan.json'])
    assert.equal(objects.has('name/orphan.json'), false)
    assert.equal(objects.has('name/keep.json'), true)
    assert.equal(candidates.has('orphan.json'), false)
  } finally {
    if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = prevDatabaseUrl
  }
})

test('PagesStore shares canonical name/ S3 keys across pods and matches FileSystemAssets without pod-local rootDir drift', async () => {
  const { rm } = await import('node:fs/promises')
  const { GetObjectCommand, PutObjectCommand } = await import('@aws-sdk/client-s3')
  const { S3BlobDriver } = await import('../../../host-drivers-cloud/src/host/s3-blob.ts')
  const { FileSystemAssets } = await import('../../../core-file-system/src/host/assets-store.ts')

  const rootA = await mkdtemp(join(tmpdir(), 'page-s3-pod-a-'))
  const rootB = await mkdtemp(join(tmpdir(), 'page-s3-pod-b-'))
  const ctxA = new Context()
  const ctxB = new Context()
  const s3Ctx = new Context()
  const objects = new Map<string, Buffer>()
  const mockClient = {
    async send(cmd: unknown) {
      if (cmd instanceof PutObjectCommand) {
        const raw = cmd.input.Body
        objects.set(cmd.input.Key!, Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array))
        return {}
      }
      if (cmd instanceof GetObjectCommand) {
        const buf = objects.get(cmd.input.Key!)
        if (!buf) {
          const err = new Error('NoSuchKey') as Error & { name: string; $metadata: { httpStatusCode: number } }
          err.name = 'NoSuchKey'
          err.$metadata = { httpStatusCode: 404 }
          throw err
        }
        return { Body: { transformToByteArray: async () => new Uint8Array(buf) } }
      }
      throw new Error(`unexpected cmd: ${String(cmd)}`)
    },
    destroy() {},
  }

  try {
    await ctxA.plugin(tools)
    await ctxA.plugin(fsPlugin, { root: rootA })
    await ctxB.plugin(tools)
    await ctxB.plugin(fsPlugin, { root: rootB })
    const s3 = new S3BlobDriver(s3Ctx, { bucket: 'biu-pages', prefix: 'biu/', client: mockClient as never })

    const podA = new PagesStore(ctxA.fs.workspace as never, join(rootA, '.biu/assets'), s3, createTestDriver(rootA))
    const podB = new PagesStore(ctxB.fs.workspace as never, join(rootB, '.biu/assets'), s3, createTestDriver(rootB))
    const fsAssets = new FileSystemAssets(join(rootB, '.biu/assets'), s3)

    const written = await podA.writeAsset('board-sync.json', '{"nodes":42}')
    assert.equal(objects.has('biu/name/board-sync.json'), true, 'PagesStore must write canonical biu/name/<file> key')
    assert.equal([...objects.keys()].some((k) => k.includes('roots/')), false)

    // Pod B PagesStore and FileSystemAssets both read the exact same S3 object
    const fromPodB = await podB.readAsset('board-sync.json')
    assert.equal(fromPodB.bytes.toString('utf8'), '{"nodes":42}')
    assert.equal(fromPodB.etag, written.etag)
    const fromFsAssets = await fsAssets.readDoc('board-sync.json')
    assert.equal(fromFsAssets.bytes.toString('utf8'), '{"nodes":42}')
  } finally {
    await s3Ctx.fiber.dispose()
    await ctxA.fiber.dispose()
    await ctxB.fiber.dispose()
    await rm(rootA, { recursive: true, force: true })
    await rm(rootB, { recursive: true, force: true })
  }
})
