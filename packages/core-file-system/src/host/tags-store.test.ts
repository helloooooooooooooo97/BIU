import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pruneSchemaValue } from '@biu/type-file-system'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { TagStore } from './tags-store.ts'
import { runInSqliteTx } from './sqlite-tx.ts'

test('tag schema writes mark the pack and leave record bags for read-time prune', async () => {
  const source = readFileSync(resolve(import.meta.dirname, './tags-store.ts'), 'utf8')
  assert.match(source, /FROM tag_stamps s/)
  const host = readFileSync(resolve(import.meta.dirname, './index.ts'), 'utf8')
  const routes =
    readFileSync(resolve(import.meta.dirname, './http-routes.ts'), 'utf8') +
    '\n' +
    readFileSync(resolve(import.meta.dirname, './http-routes-views-access.ts'), 'utf8')
  assert.match(host, /notifyTagCatalog\(\)/)
  assert.match(host, /targetPath === TAGS_COLLECTION_PATH[\s\S]*databaseChannelPayload\('tags'\)/)
  assert.match(routes, /if \(route\.query\.get\('filled'\)\)/)
  assert.doesNotMatch(routes, /db\.bump\(\)\s*\n\s*route\.send\(200, \{ ok: true, tags:/)
})

test('TagStore keeps packs in sqlite including nested tag types', async () => {
  const store = new TagStore()
  store.replace([
    {
      id: 'dp',
      label: '动态规划',
      fields: [
        { key: 'complexity', type: 'string', label: '复杂度' },
        { key: 'nested', type: 'tag', label: '套一层' },
      ],
    },
    { id: '??', label: '坏的', fields: [] },
  ])
  const tags = store.list()
  assert.equal(tags.length, 1)
  assert.equal(tags[0]?.id, 'dp')
  assert.deepEqual(tags[0]?.fields.map((field) => field.key), ['complexity', 'nested'])
  assert.equal(store.list('动态').length, 1)
  assert.equal(store.list('nope').length, 0)
})

test('TagStore writes createdAt on insert and keeps it across updates', async () => {
  const store = new TagStore()
  const before = Date.now()
  store.upsert({ id: 'dp', label: '动态规划', fields: [] })
  const first = await store.entryAsync('dp')
  assert.ok(first)
  assert.ok(first!.createdAt >= before)
  assert.ok(first!.updatedAt >= first!.createdAt)
  const createdAt = first!.createdAt
  store.upsert({ id: 'dp', label: 'DP', fields: [{ key: 'complexity', type: 'string' }] })
  const again = await store.entryAsync('dp')
  assert.equal(again?.createdAt, createdAt)
  assert.ok((again?.updatedAt ?? 0) >= first!.updatedAt)
})

test('sqlite file round-trips tag catalog and stamp index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-tag-'))
  const path = join(dir, 'file-system.sqlite')
  const store = new TagStore()
  store.open(path)
  store.replace([{ id: 'dp', label: '动态规划', fields: [{ key: 'complexity', type: 'string' }] }])
  store.indexRecord('/pages', 'home', '首页', ['dp'])
  store.indexRecord('/notes', 'n1', '草稿', ['dp'])
  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'html', html: '<section>cover</section>' })

  const again = new TagStore()
  again.open(path)
  assert.deepEqual(again.recordBanner('/pages', 'home'), { kind: 'html', html: '<section>cover</section>' })
  assert.equal(again.list()[0]?.label, '动态规划')
  const collected = again.collect('动态规划')
  assert.equal(collected.tag?.id, 'dp')
  assert.deepEqual(collected.items.map((item) => item.path).sort(), ['/notes/n1', '/pages/home'])
  assert.equal((await again.stampedIdsAsync('/pages', 'dp')).has('home'), true)
  assert.equal((await again.stampCountsAsync()).dp, 2)
  again.upsert({ id: 'dp', label: 'DP', fields: [{ key: 'complexity', type: 'string' }] })
  assert.equal(again.get('dp')?.label, 'DP')
  again.upsert({ id: 'dp', label: 'DP', fields: [{ key: 'complexity', type: 'string' }] }, '# 说明')
  assert.equal(await again.notesAsync('dp'), '# 说明')
  again.upsert({ id: 'dp', label: 'DP2', fields: [{ key: 'complexity', type: 'string' }] })
  assert.equal(await again.notesAsync('dp'), '# 说明')
  assert.equal(await again.removeTagAsync('dp'), true)
  assert.equal(again.list().length, 0)
})


test('sqlite stores tag overlay for records that cannot update', async () => {
  const store = new TagStore()
  store.writeRecordTag('/plugins', 'demo', { tags: ['dp'], values: { dp: { complexity: 'O(n)' } } }, 'Demo')
  assert.deepEqual(store.recordTag('/plugins', 'demo')?.tags, ['dp'])
  assert.equal((await store.stampedIdsAsync('/plugins', 'dp')).has('demo'), true)
  store.removeRecord('/plugins', 'demo')
  assert.equal(store.recordTag('/plugins', 'demo'), null)
  assert.equal((await store.stampedIdsAsync('/plugins', 'dp')).has('demo'), false)
})

test('upserting a soft-deleted tag id brings it back', async () => {
  const store = new TagStore()
  store.upsert({ id: 'tag-6', label: '未命名标签', fields: [] })
  store.markDeleted('/tags', 'tag-6')
  assert.equal(store.isDeleted('/tags', 'tag-6'), true)
  assert.equal(store.entries().some((item) => item.pack.id === 'tag-6'), false)
  store.upsert({ id: 'tag-6', label: '新标签', fields: [] })
  assert.equal(store.isDeleted('/tags', 'tag-6'), false)
  assert.equal(store.get('tag-6')?.label, '新标签')
})

test('removing a tag field leaves record bags until read prunes them', async () => {
  const store = new TagStore()
  store.upsert({
    id: 'tag-13',
    label: '附件 1',
    fields: [
      { key: '183359745', type: 'string', label: '旧文本', writable: true },
      { key: '2041995583', type: 'document', label: '文档', writable: true },
    ],
  })
  store.writeRecordTag(
    '/pages',
    'p219',
    {
      tags: ['tag-13'],
      values: {
        'tag-13': {
          '183359745': '',
          '2041995583': [{ name: '规划.md', href: '/api/db/file/a.md' }],
        },
      },
    },
    '页',
  )
  const before = store.ensure().prepare('SELECT tag_json FROM tag_record_values WHERE record_id = ?').get('p219') as {
    tag_json: string
  }
  store.upsert({
    id: 'tag-13',
    label: '附件 1',
    fields: [{ key: '2041995583', type: 'document', label: '文档', writable: true }],
  })
  const after = store.ensure().prepare('SELECT tag_json FROM tag_record_values WHERE record_id = ?').get('p219') as {
    tag_json: string
  }
  assert.equal(after.tag_json, before.tag_json)
  const stored = store.recordTag('/pages', 'p219')?.values['tag-13'] ?? {}
  assert.equal(Object.prototype.hasOwnProperty.call(stored, '183359745'), true)
  const read = pruneSchemaValue(store.recordTag('/pages', 'p219'), store.list()).values['tag-13'] ?? {}
  assert.equal(Object.prototype.hasOwnProperty.call(read, '183359745'), false)
  assert.equal((read['2041995583'] as Array<{ name: string }>)[0]?.name, '规划.md')
})

test('empty tag overlay is not stored', async () => {
  const store = new TagStore()
  store.writeRecordTag('/pages', 'p1', { tags: ['dp'], values: { dp: {} } }, 'P')
  assert.equal(store.recordTag('/pages', 'p1')?.tags[0], 'dp')
  store.writeRecordTag('/pages', 'p1', { tags: [], values: {} }, 'P')
  assert.equal(store.recordTag('/pages', 'p1'), null)
})

test('sqlite stores emoji and tags overlay without wiping the other', async () => {
  const store = new TagStore()
  store.writeRecordMeta('/plugins', 'demo', { emoji: '🔌' })
  assert.equal(store.recordMeta('/plugins', 'demo')?.emoji, '🔌')
  assert.equal(store.recordMeta('/plugins', 'demo')?.tags, null)
  store.writeRecordMeta('/plugins', 'demo', { tags: ['host-ui'] })
  store.markDeleted('/plugins', 'demo')
  assert.equal(store.isDeleted('/plugins', 'demo'), true)
  store.restoreDeleted('/plugins', 'demo')
  assert.equal(store.isDeleted('/plugins', 'demo'), false)
  assert.equal(store.recordMeta('/plugins', 'demo')?.emoji, '🔌')
  assert.deepEqual(store.recordMeta('/plugins', 'demo')?.tags, ['host-ui'])
  store.removeRecord('/plugins', 'demo')
  assert.equal(store.recordMeta('/plugins', 'demo'), null)
})

test('sqlite stores html banner in its own table without wrapping json', async () => {
  const store = new TagStore()
  store.writeRecordMeta('/pages', 'home', { emoji: '🏠' })
  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'htmlframe', html: '<div>live</div>' })
  assert.equal(store.recordMeta('/pages', 'home')?.emoji, '🏠')
  assert.deepEqual(store.recordBanner('/pages', 'home'), { kind: 'htmlframe', html: '<div>live</div>' })
  await store.writeRecordBannerAsync('/pages', 'home', null)
  assert.equal(store.recordBanner('/pages', 'home'), null)
  assert.equal(store.recordMeta('/pages', 'home')?.emoji, '🏠')
  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'html', html: '<div>custom-cover</div>' })
  assert.equal((await store.listBannerGalleryAsync()).some((item) => item.html?.includes('custom-cover')), true)
  const mine = (await store.listBannerGalleryAsync()).find((item) => item.html?.includes('custom-cover'))
  assert.ok(mine)
  assert.equal(await store.forgetBannerGalleryAsync(mine.id), true)
  assert.equal((await store.listBannerGalleryAsync()).some((item) => item.html?.includes('custom-cover')), false)
  assert.deepEqual(store.recordBanner('/pages', 'home'), { kind: 'html', html: '<div>custom-cover</div>' })
})

test('attachments and refs live next to record_meta', async () => {
  const store = new TagStore()
  await store.putAttachmentAsync({ name: 'ab'.repeat(32) + '.png', etag: 'ab'.repeat(32) + '.png', mime: 'image/png', bytes: 4, kind: 'asset' })
  await store.linkContentRefAsync('/pages', 'p1', 'fresh.png', 'asset')
  const linked = store.recordsReferencingAsset('fresh.png')
  assert.equal(linked.length, 1)
  assert.equal(linked[0]?.collection, '/pages')
  assert.equal(linked[0]?.record_id, 'p1')
  store.replaceContentRefs('/pages', 'p1', ['hero.png'], ['cover.png'])
  await store.replaceBlockRefsAsync('/pages', 'p1', 'e4945888', [{ name: 'ab'.repeat(32) + '.html', source: 'block:e4945888:core' }])
  assert.deepEqual(
    await store.listedAttachmentNamesAsync('/pages', 'p1'),
    ['ab'.repeat(32) + '.html', 'cover.png', 'fresh.png', 'hero.png'].sort(),
  )
  store.replaceAssetRefs('/pages', 'p1', ['tag-file.md'])
  assert.ok(store.recordsReferencingAsset('tag-file.md').length)
  assert.equal(store.recordsReferencingAsset('fresh.png').length, 0)
  store.removeRecord('/pages', 'p1')
  assert.deepEqual(await store.listedAttachmentNamesAsync('/pages', 'p1'), [])
})

test('removing a pack field keeps stamped records and prunes leftovers on read', async () => {
  const store = new TagStore()
  store.upsert({
    id: 'dp',
    label: '动态规划',
    fields: [
      { key: 'complexity', type: 'string', label: '复杂度' },
      { key: 'year', type: 'number', label: '年份' },
    ],
  })
  store.writeRecordTag('/pages', 'p1', { tags: ['dp'], values: { dp: { complexity: 'O(n)', year: 2016 } } }, '页一')
  store.writeRecordTag('/pages', 'p2', { tags: ['dp'], values: { dp: { complexity: 'O(1)' } } }, '页二')
  store.writeRecordTag('/notes', 'n1', { tags: ['dp'], values: { dp: { year: 2020 } } }, '笔记')
  assert.deepEqual(await store.filledFieldCountsAsync(), { dp: { complexity: 2, year: 2 } })
  const before = store.ensure().prepare('SELECT tag_json FROM tag_record_values WHERE record_id = ?').get('p1') as {
    tag_json: string
  }
  store.upsert({
    id: 'dp',
    label: '动态规划',
    fields: [{ key: 'year', type: 'number', label: '年份' }],
  })
  const after = store.ensure().prepare('SELECT tag_json FROM tag_record_values WHERE record_id = ?').get('p1') as {
    tag_json: string
  }
  assert.equal(after.tag_json, before.tag_json)
  assert.equal(store.get('dp')?.fields.map((field) => field.key).join(), 'year')
  assert.equal(store.recordTag('/pages', 'p1')?.values.dp.complexity, 'O(n)')
  assert.equal(pruneSchemaValue(store.recordTag('/pages', 'p1'), store.list()).values.dp.complexity, undefined)
  assert.equal(store.recordTag('/pages', 'p1')?.values.dp.year, 2016)
  assert.deepEqual(store.recordTag('/pages', 'p1')?.tags, ['dp'])
  assert.equal(store.recordTag('/pages', 'p2')?.values.dp.complexity, 'O(1)')
  assert.equal((await store.stampedIdsAsync('/pages', 'dp')).has('p1'), true)
  assert.equal((await store.stampedIdsAsync('/pages', 'dp')).has('p2'), true)
  assert.deepEqual(await store.filledFieldCountsAsync(), { dp: { year: 2 } })
})

test('preset banners are not copied into the custom gallery and image banners persist positionY', async () => {
  const { presetsByStyle } = await import('../banner-presets.ts')
  const store = new TagStore()
  const photoSample = presetsByStyle('photo')[0]!
  const htmlSample = presetsByStyle('gradient')[0]!
  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'image', url: photoSample.url!, positionY: 42 })
  assert.equal((await store.listBannerGalleryAsync()).length, 0)
  assert.equal(store.recordBanner('/pages', 'home')?.kind, 'image')
  assert.equal((store.recordBanner('/pages', 'home') as { positionY?: number } | null)?.positionY, 42)

  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'html', html: htmlSample.html! })
  assert.equal((await store.listBannerGalleryAsync()).length, 0)
  await store.rememberBannerGalleryAsync({ kind: 'html', html: htmlSample.html! })
  assert.equal((await store.listBannerGalleryAsync()).length, 0)

  // Custom uploaded/linked image banner IS saved into the personal gallery.
  await store.writeRecordBannerAsync('/pages', 'custom-img', {
    kind: 'image',
    url: '/api/db/file/cover-custom.webp',
    positionY: 64,
    credit: '本地上传',
  })
  const stored = store.recordBanner('/pages', 'custom-img')
  assert.deepEqual(stored, {
    kind: 'image',
    url: '/api/db/file/cover-custom.webp',
    positionY: 64,
    credit: '本地上传',
  })
  assert.equal((await store.listBannerGalleryAsync()).some((item) => item.kind === 'image' && item.url === '/api/db/file/cover-custom.webp'), true)
})


test('custom attribute grouping index is lazy, persistent and incrementally maintained', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tag-group-index-'))
  const path = join(dir, 'groups.sqlite')
  const store = new TagStore().open(path)
  const field = 'tag::security::lane'
  store.upsert({ id: 'security', label: '安全项目', fields: [{ key: 'lane', type: 'multi-select' }] })
  const tag = (values: string[]) => ({ tags: ['security'], values: { security: { lane: values } } })
  store.writeRecordTag('/pages', 'a', tag(['compute', 'compute', 'supply']), 'A')
  store.writeRecordTag('/pages', 'b', tag(['compute']), 'B')
  assert.equal(store.ensure().prepare('SELECT COUNT(*) AS n FROM tag_group_fields').get()!.n, 0)
  assert.deepEqual(await store.attributeGroupsAsync('/pages', field, ['a', 'b', 'empty']), [
    { key: 'compute', total: 2 }, { key: 'supply', total: 1 }, { key: '', total: 1 },
  ])
  const changes = store.ensure().prepare('SELECT total_changes() AS n').get()!.n
  assert.deepEqual(await store.attributeGroupsAsync('/pages', field, ['b']), [{ key: 'compute', total: 1 }, { key: '', total: 0 }])
  assert.equal(store.ensure().prepare('SELECT total_changes() AS n').get()!.n, changes)
  const reopened = new TagStore().open(path)
  assert.deepEqual(await reopened.attributeGroupsAsync('/pages', field, ['a']), [
    { key: 'compute', total: 1 }, { key: 'supply', total: 1 }, { key: '', total: 0 },
  ])
  reopened.writeRecordTag('/pages', 'a', tag(['new']), 'A')
  reopened.writeRecordTag('/pages', 'b', { tags: [], values: {} }, 'B')
  assert.deepEqual(await reopened.attributeGroupsAsync('/pages', field, ['a', 'b']), [{ key: 'new', total: 1 }, { key: '', total: 1 }])
  reopened.removeRecord('/pages', 'a')
  assert.deepEqual(await reopened.attributeGroupsAsync('/pages', field, ['b']), [{ key: '', total: 1 }])
  reopened.upsert({ id: 'security', label: '安全项目', fields: [{ key: 'lane', type: 'select' }] })
  assert.equal(reopened.ensure().prepare('SELECT COUNT(*) AS n FROM tag_group_fields').get()!.n, 0)
  reopened.writeRecordTag('/pages', 'b', { tags: ['security'], values: { security: { lane: 'changed' } } }, 'B')
  assert.deepEqual(await reopened.attributeGroupsAsync('/pages', field, ['b']), [{ key: 'changed', total: 1 }, { key: '', total: 0 }])
  await reopened.removeTagAsync('security')
  assert.equal(reopened.ensure().prepare('SELECT COUNT(*) AS n FROM tag_group_values').get()!.n, 0)
})


test('schema reads and edits skip editor content and preserve notes', async () => {
  const store = new TagStore()
  store.upsert({ id: 'fast', label: '性能', fields: [] }, '# 保留正文')
  store.upsert({ id: 'hidden', label: '隐藏', fields: [] })
  store.markDeleted('/tags', 'hidden')
  const prepare = vi.spyOn(store.ensure(), 'prepare')
  try {
    assert.deepEqual(store.list().map(pack => pack.id), ['fast'])
    assert.equal(store.list('性能')[0]?.id, 'fast')
    const pack = store.get('fast')!
    store.upsert({ ...pack, fields: [{ key: 'speed', type: 'number' }] })
    store.upsert({ ...pack, fields: [] })
    assert.equal(prepare.mock.calls.some(([sql]) => /editor_content|sqlite_master|sqlite_schema/.test(sql)), false)
  } finally {
    prepare.mockRestore()
  }
  assert.equal(await store.notesAsync('fast'), '# 保留正文')
  assert.deepEqual(store.get('fast')?.fields, [])
})

test('opening a store repairs recursively indexed collected rows without changing source records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-tag-projection-repair-'))
  const path = join(dir, 'db.sqlite')
  const store = new TagStore().open(path)
  store.upsert({ id: 'stress', label: '性能压测', fields: [{ key: 'lane', type: 'string' }] })
  const tag = { tags: ['stress'], values: { stress: { lane: 'keep' } } }
  store.writeRecordTag('/pages', 'p1', tag, '页面')
  store.writeRecordMeta('/pages', 'p1', { emoji: '🔥' })
  for (const id of ['pages::p1', 'tags::pages::p1', 'tags::tags::pages::p1']) {
    store.writeRecordTag('/tags', id, tag, '错误的投影')
    store.ensure().prepare('INSERT INTO tag_group_values VALUES (?, ?, ?, ?)').run('/tags', 'lane', id, 'keep')
  }
  assert.equal(store.collect('stress').items.length, 4)
  const repaired = new TagStore().open(path)
  assert.deepEqual(repaired.collect('stress').items.map(row => row.path), ['/pages/p1'])
  assert.deepEqual(repaired.recordTag('/pages', 'p1'), tag)
  assert.equal(repaired.recordMeta('/pages', 'p1')?.emoji, '🔥')
  assert.equal(repaired.get('stress')?.label, '性能压测')
  assert.equal(repaired.recordTag('/tags', 'pages::p1'), null)
  assert.equal(repaired.ensure().prepare("SELECT COUNT(*) AS n FROM tag_group_values WHERE collection = '/tags'").get()?.n, 0)
  assert.deepEqual(await new TagStore().open(path).stampCountsAsync(), { stress: 1 })
})

test('renaming a tag field label or migrating its key preserves all existing record values', async () => {
  const store = new TagStore()
  store.upsert({
    id: 'req',
    label: '需求',
    fields: [
      { key: '优先级', type: 'select', label: '优先级' },
      { key: '4829103', type: 'string', label: '负责人' },
    ],
  })
  store.writeRecordTag(
    '/pages',
    'p1',
    { tags: ['req'], values: { req: { '优先级': 'P1', '4829103': 'Alice' } } },
    '需求一',
  )

  // 1. Renaming label while keeping key keeps values intact
  store.upsert({
    id: 'req',
    label: '需求',
    fields: [
      { key: '优先级', type: 'select', label: '优先级' },
      { key: '4829103', type: 'string', label: 'Owner' },
    ],
  })
  assert.equal(store.recordTag('/pages', 'p1')?.values.req['4829103'], 'Alice')
  assert.equal(store.get('req')?.fields[1]?.label, 'Owner')

  // 2. Migrating legacy key to a stable numeric key (same label & type) migrates record values automatically
  store.upsert({
    id: 'req',
    label: '需求',
    fields: [
      { key: '9988776', type: 'select', label: '优先级' },
      { key: '4829103', type: 'string', label: 'Owner' },
    ],
  })
  assert.equal(store.recordTag('/pages', 'p1')?.values.req['9988776'], 'P1')
  assert.equal(store.recordTag('/pages', 'p1')?.values.req['优先级'], undefined)

  // 3. Even 1-to-1 key rename at same slot & type migrates values instead of losing them
  store.upsert({
    id: 'req',
    label: '需求',
    fields: [
      { key: '紧急度', type: 'select', label: '紧急度' },
      { key: '4829103', type: 'string', label: 'Owner' },
    ],
  })
  assert.equal(store.recordTag('/pages', 'p1')?.values.req['紧急度'], 'P1')
  assert.equal(store.recordTag('/pages', 'p1')?.values.req['9988776'], undefined)
})

test('observedFieldOptions aggregates select values sorted by frequency', async () => {
  const store = new TagStore()
  store.upsert({
    id: 'req',
    label: '需求',
    fields: [
      { key: 'type', label: '类型', type: 'select' },
      { key: 'fixed', label: '固定', type: 'select', enum: ['A', 'B'] },
      { key: 'title_extra', label: '备注', type: 'string' },
    ],
  })
  store.writeRecordTag('/pages', 'p1', { tags: ['req'], values: { req: { type: 'feature' } } }, '一')
  store.writeRecordTag('/pages', 'p2', { tags: ['req'], values: { req: { type: 'bug' } } }, '二')
  store.writeRecordTag('/pages', 'p3', { tags: ['req'], values: { req: { type: 'feature' } } }, '三')
  const observed = await store.observedFieldOptionsAsync('req')
  assert.deepEqual(observed, { type: ['feature', 'bug'] })
})

test('sharded TagStore.ensure backfills tag_attr_index without re-entrant nested transaction error', async () => {
  const { rm } = await import('node:fs/promises')
  const { openWorkspaceBiuForBase } = await import('@biu/host-drivers-local/sqlite-shards')
  const { runWithRequestWorkspace } = await import('@biu/host-runtime/data-paths')
  const dir = await mkdtemp(join(tmpdir(), 'tag-shard-backfill-'))
  const basePath = join(dir, 'biu.sqlite')
  const wsId = 'ws_backfill_reentrancy_test'
  const prevShard = process.env.BIU_WORKSPACE_SHARDING
  process.env.BIU_WORKSPACE_SHARDING = '1'
  let store: TagStore | null = null
  try {
    // Seed a workspace shard DB that has tag_record_values populated but an empty tag_attr_index
    const shardDb = openWorkspaceBiuForBase(basePath, wsId)
    shardDb.exec(`
      CREATE TABLE IF NOT EXISTS tags (id TEXT PRIMARY KEY, label TEXT NOT NULL, fields_json TEXT NOT NULL, created_at INTEGER DEFAULT 0);
      CREATE TABLE IF NOT EXISTS tag_stamps (collection TEXT NOT NULL, record_id TEXT NOT NULL, tag_id TEXT NOT NULL, PRIMARY KEY (collection, record_id, tag_id));
      CREATE TABLE IF NOT EXISTS tag_record_values (collection TEXT NOT NULL, record_id TEXT NOT NULL, tag_json TEXT NOT NULL, PRIMARY KEY (collection, record_id));
    `)
    shardDb
      .prepare('INSERT INTO tag_record_values (collection, record_id, tag_json) VALUES (?, ?, ?)')
      .run('/pages', 'p1', JSON.stringify({ tags: ['req'], values: { req: { priority: 'P0', score: 42 } } }))
    shardDb.close()

    store = new TagStore().open(basePath)
    runWithRequestWorkspace(wsId, () => {
      const db = store!.ensure()
      const rows = db
        .prepare('SELECT pack_id, field_key, val_text, val_num FROM tag_attr_index WHERE record_id = ? ORDER BY field_key')
        .all('p1') as Array<{ pack_id: string; field_key: string; val_text: string; val_num: number | null }>
      assert.deepEqual(
        rows.map((r) => ({ ...r })),
        [
          { pack_id: 'req', field_key: 'priority', val_text: 'P0', val_num: null },
          { pack_id: 'req', field_key: 'score', val_text: '42', val_num: 42 },
        ],
      )
    })
  } finally {
    if (prevShard === undefined) delete process.env.BIU_WORKSPACE_SHARDING
    else process.env.BIU_WORKSPACE_SHARDING = prevShard
    await rm(dir, { recursive: true, force: true })
  }
})

test('stampCounts and filledFieldCounts exclude soft-deleted records and restore them when undeleted', async () => {
  const store = new TagStore()
  store.upsert({ id: 'fish', label: '鱼获', fields: [{ key: 'status', type: 'string', label: '状态' }] })
  store.writeRecordTag('/pages', 'p1', { tags: ['fish'], values: { fish: { status: 'done' } } }, '记录1')
  store.writeRecordTag('/pages', 'p2', { tags: ['fish'], values: { fish: { status: 'todo' } } }, '记录2')
  assert.equal((await store.stampCountsAsync()).fish, 2)
  assert.equal((await store.filledFieldCountsAsync()).fish?.status, 2)

  store.markDeleted('/pages', 'p1')
  assert.equal((await store.stampCountsAsync()).fish, 1)
  assert.equal((await store.filledFieldCountsAsync()).fish?.status, 1)

  store.markDeleted('/pages', 'p2')
  assert.equal((await store.stampCountsAsync()).fish ?? 0, 0)
  assert.equal((await store.filledFieldCountsAsync()).fish?.status ?? 0, 0)

  store.restoreDeleted('/pages', 'p1')
  assert.equal((await store.stampCountsAsync()).fish, 1)
  assert.equal((await store.filledFieldCountsAsync()).fish?.status, 1)
})

test('withPrefetchedOverlays batches record_banners into one IN query and serves recordBanner from the frame', async () => {
  const store = new TagStore()
  for (let i = 0; i < 8; i += 1) {
    if (i % 2 === 0) await store.writeRecordBannerAsync('/pages', `p${i}`, { kind: 'html', html: `<div>cover-${i}</div>` })
  }
  const seen: string[] = []
  setSqliteObserver((ev) => {
    seen.push(ev.sql)
  })
  try {
    const ids = Array.from({ length: 8 }, (_, i) => `p${i}`)
    const banners = await store.withPrefetchedOverlaysAsync(
      ids.map((recordId) => ({ collection: '/pages', recordId })),
      { banners: true },
      async () => ids.map((id) => store.recordBanner('/pages', id)),
    )
    assert.deepEqual(banners[0], { kind: 'html', html: '<div>cover-0</div>' })
    assert.equal(banners[1], null)
    assert.deepEqual(banners[6], { kind: 'html', html: '<div>cover-6</div>' })
    const bannerSql = seen.filter((sql) => sql.includes('record_banners'))
    assert.equal(bannerSql.length, 1, 'one batched record_banners query for the whole slice')
    assert.match(bannerSql[0]!, /record_id IN \(/)
  } finally {
    setSqliteObserver(null)
  }
  // writes invalidate the prefetched key so a nested read sees the new banner
  await store.withPrefetchedOverlaysAsync([{ collection: '/pages', recordId: 'p1' }], { banners: true }, async () => {
    assert.equal(store.recordBanner('/pages', 'p1'), null)
    await store.writeRecordBannerAsync('/pages', 'p1', { kind: 'html', html: '<div>late</div>' })
    assert.deepEqual(store.recordBanner('/pages', 'p1'), { kind: 'html', html: '<div>late</div>' })
  })
})

test('writeRecordTag inside a context-owned runInSqliteTx skips nested savepoints and batches attr index rows', async () => {
  const store = new TagStore()
  store.replace([
    {
      id: 'tag-10',
      label: '提交',
      fields: [
        { key: '类型', type: 'string' },
        { key: '优先级', type: 'string' },
        { key: '+', type: 'number' },
      ],
    },
  ])
  const db = store.ensure()
  const seen: string[] = []
  setSqliteObserver((ev) => {
    seen.push(ev.sql)
  })
  try {
    await runInSqliteTx(db, () =>
      store.writeRecordTag(
        '/pages',
        'p1',
        { tags: ['tag-10'], values: { 'tag-10': { 类型: '功能优化', 优先级: 'P1', '+': 100 } } },
        'P1 page',
      ),
    )
  } finally {
    setSqliteObserver(null)
  }
  assert.equal(seen.filter((sql) => /SAVEPOINT/.test(sql)).length, 0)
  assert.equal(seen.filter((sql) => /INSERT OR REPLACE INTO tag_attr_index/.test(sql)).length, 1)
  const attrs = db
    .prepare('SELECT field_key, val_text, val_num FROM tag_attr_index WHERE collection = ? AND record_id = ? ORDER BY field_key')
    .all('/pages', 'p1') as Array<{ field_key: string; val_text: string; val_num: number | null }>
  assert.equal(attrs.length, 3)
  assert.equal(attrs.find((row) => row.field_key === '+')?.val_num, 100)
  assert.deepEqual([...(await store.stampedIdsAsync('/pages', 'tag-10'))], ['p1'])
  assert.equal(store.recordTag('/pages', 'p1')?.values['tag-10']?.['优先级'], 'P1')
})

test('writeRecordTag inside a raw transaction NOT owned by this context keeps its savepoint for partial-failure rollback', async () => {
  const store = new TagStore()
  store.replace([{ id: 'tag-10', label: '提交', fields: [{ key: '类型', type: 'string' }] }])
  const db = store.ensure()
  const seen: string[] = []
  db.exec('BEGIN IMMEDIATE')
  setSqliteObserver((ev) => {
    seen.push(ev.sql)
  })
  try {
    store.writeRecordTag('/pages', 'p2', { tags: ['tag-10'], values: { 'tag-10': { 类型: 'x' } } }, 'P2')
  } finally {
    setSqliteObserver(null)
    db.exec('COMMIT')
  }
  assert.ok(seen.some((sql) => /SAVEPOINT tag_value_write/.test(sql)), 'foreign tx must not disable the savepoint')
  assert.equal(store.recordTag('/pages', 'p2')?.values['tag-10']?.['类型'], 'x')
})
