import { test, vi } from 'vitest'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pruneSchemaValue } from '@biu/type-file-system'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { setSqliteObserver } from '@biu/host-drivers-local/sqlite-raw'
import { TagStore } from './tags-store.ts'

function openTags(path = ':memory:') {
  const driver = new SqliteAsyncDriver({ path })
  const store = new TagStore().setSqlDriver(driver, { ownsDriver: true })
  return { driver, store }
}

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
  const { store } = openTags()
  await store.replaceAsync([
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
  const tags = await store.listAsync()
  assert.equal(tags.length, 1)
  assert.equal(tags[0]?.id, 'dp')
  assert.deepEqual(tags[0]?.fields.map((field) => field.key), ['complexity', 'nested'])
  assert.equal((await store.listAsync('动态')).length, 1)
  assert.equal((await store.listAsync('nope')).length, 0)
  await store.dispose()
})

test('TagStore writes createdAt on insert and keeps it across updates', async () => {
  const { store } = openTags()
  const before = Date.now()
  await store.upsertAsync({ id: 'dp', label: '动态规划', fields: [] })
  const first = await store.entryAsync('dp')
  assert.ok(first)
  assert.ok(first!.createdAt >= before)
  assert.ok(first!.updatedAt >= first!.createdAt)
  const createdAt = first!.createdAt
  await store.upsertAsync({ id: 'dp', label: 'DP', fields: [{ key: 'complexity', type: 'string' }] })
  const again = await store.entryAsync('dp')
  assert.equal(again?.createdAt, createdAt)
  assert.ok((again?.updatedAt ?? 0) >= first!.updatedAt)
  await store.dispose()
})

test('sqlite file round-trips tag catalog and stamp index', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-tag-'))
  const path = join(dir, 'file-system.sqlite')
  const { store } = openTags(path)
  await store.replaceAsync([{ id: 'dp', label: '动态规划', fields: [{ key: 'complexity', type: 'string' }] }])
  await store.indexRecordAsync('/pages', 'home', '首页', ['dp'])
  await store.indexRecordAsync('/notes', 'n1', '草稿', ['dp'])
  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'html', html: '<section>cover</section>' })
  await store.dispose()

  const { store: again } = openTags(path)
  assert.deepEqual(await again.recordBannerAsync('/pages', 'home'), { kind: 'html', html: '<section>cover</section>' })
  assert.equal((await again.listAsync())[0]?.label, '动态规划')
  const collected = await again.collectAsync('动态规划')
  assert.equal(collected.tag?.id, 'dp')
  assert.deepEqual(collected.items.map((item) => item.path).sort(), ['/notes/n1', '/pages/home'])
  assert.equal((await again.stampedIdsAsync('/pages', 'dp')).has('home'), true)
  assert.equal((await again.stampCountsAsync()).dp, 2)
  await again.upsertAsync({ id: 'dp', label: 'DP', fields: [{ key: 'complexity', type: 'string' }] })
  assert.equal((await again.getAsync('dp'))?.label, 'DP')
  await again.upsertAsync({ id: 'dp', label: 'DP', fields: [{ key: 'complexity', type: 'string' }] }, '# 说明')
  assert.equal(await again.notesAsync('dp'), '# 说明')
  await again.upsertAsync({ id: 'dp', label: 'DP2', fields: [{ key: 'complexity', type: 'string' }] })
  assert.equal(await again.notesAsync('dp'), '# 说明')
  assert.equal(await again.removeTagAsync('dp'), true)
  assert.equal((await again.listAsync()).length, 0)
  await again.dispose()
})

test('sqlite stores tag overlay for records that cannot update', async () => {
  const { store } = openTags()
  await store.writeRecordTagAsync('/plugins', 'demo', { tags: ['dp'], values: { dp: { complexity: 'O(n)' } } }, 'Demo')
  assert.deepEqual((await store.recordTagAsync('/plugins', 'demo'))?.tags, ['dp'])
  assert.equal((await store.stampedIdsAsync('/plugins', 'dp')).has('demo'), true)
  await store.removeRecordAsync('/plugins', 'demo')
  assert.equal(await store.recordTagAsync('/plugins', 'demo'), null)
  assert.equal((await store.stampedIdsAsync('/plugins', 'dp')).has('demo'), false)
  await store.dispose()
})

test('upserting a soft-deleted tag id brings it back', async () => {
  const { store } = openTags()
  await store.upsertAsync({ id: 'tag-6', label: '未命名标签', fields: [] })
  await store.markDeletedAsync('/tags', 'tag-6')
  assert.equal(await store.isDeletedAsync('/tags', 'tag-6'), true)
  assert.equal((await store.entriesAsync()).some((item) => item.pack.id === 'tag-6'), false)
  await store.upsertAsync({ id: 'tag-6', label: '新标签', fields: [] })
  assert.equal(await store.isDeletedAsync('/tags', 'tag-6'), false)
  assert.equal((await store.getAsync('tag-6'))?.label, '新标签')
  await store.dispose()
})

test('removing a tag field leaves record bags until read prunes them', async () => {
  const { driver, store } = openTags()
  await store.upsertAsync({
    id: 'tag-13',
    label: '附件 1',
    fields: [
      { key: '183359745', type: 'string', label: '旧文本', writable: true },
      { key: '2041995583', type: 'document', label: '文档', writable: true },
    ],
  })
  await store.writeRecordTagAsync(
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
  const before = (await driver.queryOne<{ tag_json: string }>(
    'SELECT tag_json FROM tag_record_values WHERE record_id = ?',
    ['p219'],
  ))!
  await store.upsertAsync({
    id: 'tag-13',
    label: '附件 1',
    fields: [{ key: '2041995583', type: 'document', label: '文档', writable: true }],
  })
  const after = (await driver.queryOne<{ tag_json: string }>(
    'SELECT tag_json FROM tag_record_values WHERE record_id = ?',
    ['p219'],
  ))!
  assert.equal(after.tag_json, before.tag_json)
  const stored = (await store.recordTagAsync('/pages', 'p219'))?.values['tag-13'] ?? {}
  assert.equal(Object.prototype.hasOwnProperty.call(stored, '183359745'), true)
  const read = pruneSchemaValue(await store.recordTagAsync('/pages', 'p219'), await store.listAsync()).values['tag-13'] ?? {}
  assert.equal(Object.prototype.hasOwnProperty.call(read, '183359745'), false)
  assert.equal((read['2041995583'] as Array<{ name: string }>)[0]?.name, '规划.md')
  await store.dispose()
})

test('empty tag overlay is not stored', async () => {
  const { store } = openTags()
  await store.writeRecordTagAsync('/pages', 'p1', { tags: ['dp'], values: { dp: {} } }, 'P')
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.tags[0], 'dp')
  await store.writeRecordTagAsync('/pages', 'p1', { tags: [], values: {} }, 'P')
  assert.equal(await store.recordTagAsync('/pages', 'p1'), null)
  await store.dispose()
})

test('sqlite stores emoji and tags overlay without wiping the other', async () => {
  const { store } = openTags()
  await store.writeRecordMetaAsync('/plugins', 'demo', { emoji: '🔌' })
  assert.equal((await store.recordMetaAsync('/plugins', 'demo'))?.emoji, '🔌')
  assert.equal((await store.recordMetaAsync('/plugins', 'demo'))?.tags, null)
  await store.writeRecordMetaAsync('/plugins', 'demo', { tags: ['host-ui'] })
  await store.markDeletedAsync('/plugins', 'demo')
  assert.equal(await store.isDeletedAsync('/plugins', 'demo'), true)
  await store.restoreDeletedAsync('/plugins', 'demo')
  assert.equal(await store.isDeletedAsync('/plugins', 'demo'), false)
  assert.equal((await store.recordMetaAsync('/plugins', 'demo'))?.emoji, '🔌')
  assert.deepEqual((await store.recordMetaAsync('/plugins', 'demo'))?.tags, ['host-ui'])
  await store.removeRecordAsync('/plugins', 'demo')
  assert.equal(await store.recordMetaAsync('/plugins', 'demo'), null)
  await store.dispose()
})

test('sqlite stores html banner in its own table without wrapping json', async () => {
  const { store } = openTags()
  await store.writeRecordMetaAsync('/pages', 'home', { emoji: '🏠' })
  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'htmlframe', html: '<div>live</div>' })
  assert.equal((await store.recordMetaAsync('/pages', 'home'))?.emoji, '🏠')
  assert.deepEqual(await store.recordBannerAsync('/pages', 'home'), { kind: 'htmlframe', html: '<div>live</div>' })
  await store.writeRecordBannerAsync('/pages', 'home', null)
  assert.equal(await store.recordBannerAsync('/pages', 'home'), null)
  assert.equal((await store.recordMetaAsync('/pages', 'home'))?.emoji, '🏠')
  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'html', html: '<div>custom-cover</div>' })
  assert.equal((await store.listBannerGalleryAsync()).some((item) => item.html?.includes('custom-cover')), true)
  const mine = (await store.listBannerGalleryAsync()).find((item) => item.html?.includes('custom-cover'))
  assert.ok(mine)
  assert.equal(await store.forgetBannerGalleryAsync(mine.id), true)
  assert.equal((await store.listBannerGalleryAsync()).some((item) => item.html?.includes('custom-cover')), false)
  assert.deepEqual(await store.recordBannerAsync('/pages', 'home'), { kind: 'html', html: '<div>custom-cover</div>' })
  await store.dispose()
})

test('attachments and refs live next to record_meta', async () => {
  const { store } = openTags()
  await store.putAttachmentAsync({ name: 'ab'.repeat(32) + '.png', etag: 'ab'.repeat(32) + '.png', mime: 'image/png', bytes: 4, kind: 'asset' })
  await store.linkContentRefAsync('/pages', 'p1', 'fresh.png', 'asset')
  const linked = await store.recordsReferencingAssetAsync('fresh.png')
  assert.equal(linked.length, 1)
  assert.equal(linked[0]?.collection, '/pages')
  assert.equal(linked[0]?.record_id, 'p1')
  await store.replaceContentRefsAsync('/pages', 'p1', ['hero.png'], ['cover.png'])
  await store.replaceBlockRefsAsync('/pages', 'p1', 'e4945888', [{ name: 'ab'.repeat(32) + '.html', source: 'block:e4945888:core' }])
  assert.deepEqual(
    await store.listedAttachmentNamesAsync('/pages', 'p1'),
    ['ab'.repeat(32) + '.html', 'cover.png', 'fresh.png', 'hero.png'].sort(),
  )
  await store.replaceAssetRefsAsync('/pages', 'p1', ['tag-file.md'])
  assert.ok((await store.recordsReferencingAssetAsync('tag-file.md')).length)
  assert.equal((await store.recordsReferencingAssetAsync('fresh.png')).length, 0)
  await store.removeRecordAsync('/pages', 'p1')
  assert.deepEqual(await store.listedAttachmentNamesAsync('/pages', 'p1'), [])
  await store.dispose()
})

test('removing a pack field keeps stamped records and prunes leftovers on read', async () => {
  const { driver, store } = openTags()
  await store.upsertAsync({
    id: 'dp',
    label: '动态规划',
    fields: [
      { key: 'complexity', type: 'string', label: '复杂度' },
      { key: 'year', type: 'number', label: '年份' },
    ],
  })
  await store.writeRecordTagAsync('/pages', 'p1', { tags: ['dp'], values: { dp: { complexity: 'O(n)', year: 2016 } } }, '页一')
  await store.writeRecordTagAsync('/pages', 'p2', { tags: ['dp'], values: { dp: { complexity: 'O(1)' } } }, '页二')
  await store.writeRecordTagAsync('/notes', 'n1', { tags: ['dp'], values: { dp: { year: 2020 } } }, '笔记')
  assert.deepEqual(await store.filledFieldCountsAsync(), { dp: { complexity: 2, year: 2 } })
  const before = (await driver.queryOne<{ tag_json: string }>(
    'SELECT tag_json FROM tag_record_values WHERE record_id = ?',
    ['p1'],
  ))!
  await store.upsertAsync({
    id: 'dp',
    label: '动态规划',
    fields: [{ key: 'year', type: 'number', label: '年份' }],
  })
  const after = (await driver.queryOne<{ tag_json: string }>(
    'SELECT tag_json FROM tag_record_values WHERE record_id = ?',
    ['p1'],
  ))!
  assert.equal(after.tag_json, before.tag_json)
  assert.equal((await store.getAsync('dp'))?.fields.map((field) => field.key).join(), 'year')
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values.dp.complexity, 'O(n)')
  assert.equal(pruneSchemaValue(await store.recordTagAsync('/pages', 'p1'), await store.listAsync()).values.dp.complexity, undefined)
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values.dp.year, 2016)
  assert.deepEqual((await store.recordTagAsync('/pages', 'p1'))?.tags, ['dp'])
  assert.equal((await store.recordTagAsync('/pages', 'p2'))?.values.dp.complexity, 'O(1)')
  assert.equal((await store.stampedIdsAsync('/pages', 'dp')).has('p1'), true)
  assert.equal((await store.stampedIdsAsync('/pages', 'dp')).has('p2'), true)
  assert.deepEqual(await store.filledFieldCountsAsync(), { dp: { year: 2 } })
  await store.dispose()
})

test('preset banners are not copied into the custom gallery and image banners persist positionY', async () => {
  const { presetsByStyle } = await import('../banner-presets.ts')
  const { store } = openTags()
  const photoSample = presetsByStyle('photo')[0]!
  const htmlSample = presetsByStyle('gradient')[0]!
  await store.writeRecordBannerAsync('/pages', 'home', { kind: 'image', url: photoSample.url!, positionY: 42 })
  assert.equal((await store.listBannerGalleryAsync()).length, 0)
  assert.equal((await store.recordBannerAsync('/pages', 'home'))?.kind, 'image')
  assert.equal(((await store.recordBannerAsync('/pages', 'home')) as { positionY?: number } | null)?.positionY, 42)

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
  const stored = await store.recordBannerAsync('/pages', 'custom-img')
  assert.deepEqual(stored, {
    kind: 'image',
    url: '/api/db/file/cover-custom.webp',
    positionY: 64,
    credit: '本地上传',
  })
  assert.equal((await store.listBannerGalleryAsync()).some((item) => item.kind === 'image' && item.url === '/api/db/file/cover-custom.webp'), true)
  await store.dispose()
})

test('custom attribute grouping index is lazy, persistent and incrementally maintained', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tag-group-index-'))
  const path = join(dir, 'groups.sqlite')
  const { driver, store } = openTags(path)
  const field = 'tag::security::lane'
  await store.upsertAsync({ id: 'security', label: '安全项目', fields: [{ key: 'lane', type: 'multi-select' }] })
  const tag = (values: string[]) => ({ tags: ['security'], values: { security: { lane: values } } })
  await store.writeRecordTagAsync('/pages', 'a', tag(['compute', 'compute', 'supply']), 'A')
  await store.writeRecordTagAsync('/pages', 'b', tag(['compute']), 'B')
  assert.equal((await driver.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tag_group_fields'))?.n, 0)
  assert.deepEqual(await store.attributeGroupsAsync('/pages', field, ['a', 'b', 'empty']), [
    { key: 'compute', total: 2 }, { key: 'supply', total: 1 }, { key: '', total: 1 },
  ])
  const changes = (await driver.queryOne<{ n: number }>('SELECT total_changes() AS n'))?.n
  assert.deepEqual(await store.attributeGroupsAsync('/pages', field, ['b']), [{ key: 'compute', total: 1 }, { key: '', total: 0 }])
  assert.equal((await driver.queryOne<{ n: number }>('SELECT total_changes() AS n'))?.n, changes)
  await store.dispose()

  const { driver: reopenedDriver, store: reopened } = openTags(path)
  assert.deepEqual(await reopened.attributeGroupsAsync('/pages', field, ['a']), [
    { key: 'compute', total: 1 }, { key: 'supply', total: 1 }, { key: '', total: 0 },
  ])
  await reopened.writeRecordTagAsync('/pages', 'a', tag(['new']), 'A')
  await reopened.writeRecordTagAsync('/pages', 'b', { tags: [], values: {} }, 'B')
  assert.deepEqual(await reopened.attributeGroupsAsync('/pages', field, ['a', 'b']), [{ key: 'new', total: 1 }, { key: '', total: 1 }])
  await reopened.removeRecordAsync('/pages', 'a')
  assert.deepEqual(await reopened.attributeGroupsAsync('/pages', field, ['b']), [{ key: '', total: 1 }])
  await reopened.upsertAsync({ id: 'security', label: '安全项目', fields: [{ key: 'lane', type: 'select' }] })
  assert.equal((await reopenedDriver.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tag_group_fields'))?.n, 0)
  await reopened.writeRecordTagAsync('/pages', 'b', { tags: ['security'], values: { security: { lane: 'changed' } } }, 'B')
  assert.deepEqual(await reopened.attributeGroupsAsync('/pages', field, ['b']), [{ key: 'changed', total: 1 }, { key: '', total: 0 }])
  await reopened.removeTagAsync('security')
  assert.equal((await reopenedDriver.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tag_group_values'))?.n, 0)
  await reopened.dispose()
})

test('schema reads and edits skip editor content and preserve notes', async () => {
  const { driver, store } = openTags()
  await store.upsertAsync({ id: 'fast', label: '性能', fields: [] }, '# 保留正文')
  await store.upsertAsync({ id: 'hidden', label: '隐藏', fields: [] })
  await store.markDeletedAsync('/tags', 'hidden')
  const sqls: string[] = []
  const qSpy = vi.spyOn(driver, 'query').mockImplementation((sql, params) => {
    sqls.push(sql)
    return SqliteAsyncDriver.prototype.query.call(driver, sql, params)
  })
  const q1Spy = vi.spyOn(driver, 'queryOne').mockImplementation((sql, params) => {
    sqls.push(sql)
    return SqliteAsyncDriver.prototype.queryOne.call(driver, sql, params)
  })
  const exSpy = vi.spyOn(driver, 'execute').mockImplementation((sql, params) => {
    sqls.push(sql)
    return SqliteAsyncDriver.prototype.execute.call(driver, sql, params)
  })
  try {
    assert.deepEqual((await store.listAsync()).map((pack) => pack.id), ['fast'])
    assert.equal((await store.listAsync('性能'))[0]?.id, 'fast')
    const pack = (await store.getAsync('fast'))!
    await store.upsertAsync({ ...pack, fields: [{ key: 'speed', type: 'number' }] })
    await store.upsertAsync({ ...pack, fields: [] })
    assert.equal(sqls.some((sql) => /editor_content|sqlite_master|sqlite_schema/.test(sql)), false)
  } finally {
    qSpy.mockRestore()
    q1Spy.mockRestore()
    exSpy.mockRestore()
  }
  assert.equal(await store.notesAsync('fast'), '# 保留正文')
  assert.deepEqual((await store.getAsync('fast'))?.fields, [])
  await store.dispose()
})

test('opening a store repairs recursively indexed collected rows without changing source records', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'fs-tag-projection-repair-'))
  const path = join(dir, 'db.sqlite')
  const { driver, store } = openTags(path)
  await store.upsertAsync({ id: 'stress', label: '性能压测', fields: [{ key: 'lane', type: 'string' }] })
  const tag = { tags: ['stress'], values: { stress: { lane: 'keep' } } }
  await store.writeRecordTagAsync('/pages', 'p1', tag, '页面')
  await store.writeRecordMetaAsync('/pages', 'p1', { emoji: '🔥' })
  for (const id of ['pages::p1', 'tags::pages::p1', 'tags::tags::pages::p1']) {
    await store.writeRecordTagAsync('/tags', id, tag, '错误的投影')
    await driver.execute('INSERT INTO tag_group_values VALUES (?, ?, ?, ?)', ['/tags', 'lane', id, 'keep'])
  }
  assert.equal((await store.collectAsync('stress')).items.length, 4)
  await store.dispose()

  const { driver: repairedDriver, store: repaired } = openTags(path)
  assert.deepEqual((await repaired.collectAsync('stress')).items.map((row) => row.path), ['/pages/p1'])
  assert.deepEqual(await repaired.recordTagAsync('/pages', 'p1'), tag)
  assert.equal((await repaired.recordMetaAsync('/pages', 'p1'))?.emoji, '🔥')
  assert.equal((await repaired.getAsync('stress'))?.label, '性能压测')
  assert.equal(await repaired.recordTagAsync('/tags', 'pages::p1'), null)
  assert.equal(
    (await repairedDriver.queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM tag_group_values WHERE collection = '/tags'"))?.n,
    0,
  )
  await repaired.dispose()

  const { store: third } = openTags(path)
  assert.deepEqual(await third.stampCountsAsync(), { stress: 1 })
  await third.dispose()
})

test('renaming a tag field label or migrating its key preserves all existing record values', async () => {
  const { store } = openTags()
  await store.upsertAsync({
    id: 'req',
    label: '需求',
    fields: [
      { key: '优先级', type: 'select', label: '优先级' },
      { key: '4829103', type: 'string', label: '负责人' },
    ],
  })
  await store.writeRecordTagAsync(
    '/pages',
    'p1',
    { tags: ['req'], values: { req: { '优先级': 'P1', '4829103': 'Alice' } } },
    '需求一',
  )

  // 1. Renaming label while keeping key keeps values intact
  await store.upsertAsync({
    id: 'req',
    label: '需求',
    fields: [
      { key: '优先级', type: 'select', label: '优先级' },
      { key: '4829103', type: 'string', label: 'Owner' },
    ],
  })
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values.req['4829103'], 'Alice')
  assert.equal((await store.getAsync('req'))?.fields[1]?.label, 'Owner')

  // 2. Migrating legacy key to a stable numeric key (same label & type) migrates record values automatically
  await store.upsertAsync({
    id: 'req',
    label: '需求',
    fields: [
      { key: '9988776', type: 'select', label: '优先级' },
      { key: '4829103', type: 'string', label: 'Owner' },
    ],
  })
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values.req['9988776'], 'P1')
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values.req['优先级'], undefined)

  // 3. Even 1-to-1 key rename at same slot & type migrates values instead of losing them
  await store.upsertAsync({
    id: 'req',
    label: '需求',
    fields: [
      { key: '紧急度', type: 'select', label: '紧急度' },
      { key: '4829103', type: 'string', label: 'Owner' },
    ],
  })
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values.req['紧急度'], 'P1')
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values.req['9988776'], undefined)
  await store.dispose()
})

test('observedFieldOptions aggregates select values sorted by frequency', async () => {
  const { store } = openTags()
  await store.upsertAsync({
    id: 'req',
    label: '需求',
    fields: [
      { key: 'type', label: '类型', type: 'select' },
      { key: 'fixed', label: '固定', type: 'select', enum: ['A', 'B'] },
      { key: 'title_extra', label: '备注', type: 'string' },
    ],
  })
  await store.writeRecordTagAsync('/pages', 'p1', { tags: ['req'], values: { req: { type: 'feature' } } }, '一')
  await store.writeRecordTagAsync('/pages', 'p2', { tags: ['req'], values: { req: { type: 'bug' } } }, '二')
  await store.writeRecordTagAsync('/pages', 'p3', { tags: ['req'], values: { req: { type: 'feature' } } }, '三')
  const observed = await store.observedFieldOptionsAsync('req')
  assert.deepEqual(observed, { type: ['feature', 'bug'] })
  await store.dispose()
})

test('sharded TagStore backfills tag_attr_index asynchronously without nested transaction error', async () => {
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

    store = openTags(basePath).store
    await runWithRequestWorkspace(wsId, async () => {
      // Trigger lazy schema repair + tag_attr_index backfill on the workspace shard driver
      await store!.listAsync()
      const wsDriver = store!.ensureDriver()
      const rows = await wsDriver.query<{ pack_id: string; field_key: string; val_text: string; val_num: number | null }>(
        'SELECT pack_id, field_key, val_text, val_num FROM tag_attr_index WHERE record_id = ? ORDER BY field_key',
        ['p1'],
      )
      assert.deepEqual(
        rows.map((r) => ({ ...r })),
        [
          { pack_id: 'req', field_key: 'priority', val_text: 'P0', val_num: null },
          { pack_id: 'req', field_key: 'score', val_text: '42', val_num: 42 },
        ],
      )
    })
  } finally {
    await store?.dispose()
    if (prevShard === undefined) delete process.env.BIU_WORKSPACE_SHARDING
    else process.env.BIU_WORKSPACE_SHARDING = prevShard
    await rm(dir, { recursive: true, force: true })
  }
})

test('stampCounts and filledFieldCounts exclude soft-deleted records and restore them when undeleted', async () => {
  const { store } = openTags()
  await store.upsertAsync({ id: 'fish', label: '鱼获', fields: [{ key: 'status', type: 'string', label: '状态' }] })
  await store.writeRecordTagAsync('/pages', 'p1', { tags: ['fish'], values: { fish: { status: 'done' } } }, '记录1')
  await store.writeRecordTagAsync('/pages', 'p2', { tags: ['fish'], values: { fish: { status: 'todo' } } }, '记录2')
  assert.equal((await store.stampCountsAsync()).fish, 2)
  assert.equal((await store.filledFieldCountsAsync()).fish?.status, 2)

  await store.markDeletedAsync('/pages', 'p1')
  assert.equal((await store.stampCountsAsync()).fish, 1)
  assert.equal((await store.filledFieldCountsAsync()).fish?.status, 1)

  await store.markDeletedAsync('/pages', 'p2')
  assert.equal((await store.stampCountsAsync()).fish ?? 0, 0)
  assert.equal((await store.filledFieldCountsAsync()).fish?.status ?? 0, 0)

  await store.restoreDeletedAsync('/pages', 'p1')
  assert.equal((await store.stampCountsAsync()).fish, 1)
  assert.equal((await store.filledFieldCountsAsync()).fish?.status, 1)
  await store.dispose()
})

test('withPrefetchedOverlaysAsync batches record_banners into one IN query and serves recordBanner from the frame', async () => {
  const { store } = openTags()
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
  // writes invalidate the prefetched key so a nested async read sees the new banner
  await store.withPrefetchedOverlaysAsync([{ collection: '/pages', recordId: 'p1' }], { banners: true }, async () => {
    assert.equal(store.recordBanner('/pages', 'p1'), null)
    await store.writeRecordBannerAsync('/pages', 'p1', { kind: 'html', html: '<div>late</div>' })
    assert.deepEqual(await store.recordBannerAsync('/pages', 'p1'), { kind: 'html', html: '<div>late</div>' })
  })
  await store.dispose()
})

test('writeRecordTagAsync inside driver.transaction coalesces into a single COMMIT and batches attr index rows', async () => {
  const { driver, store } = openTags()
  await store.replaceAsync([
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
  const seen: string[] = []
  setSqliteObserver((ev) => {
    seen.push(ev.sql)
  })
  try {
    await driver.transaction(() =>
      store.writeRecordTagAsync(
        '/pages',
        'p1',
        { tags: ['tag-10'], values: { 'tag-10': { 类型: '功能优化', 优先级: 'P1', '+': 100 } } },
        'P1 page',
      ),
    )
  } finally {
    setSqliteObserver(null)
  }
  const commits = seen.filter((sql) => /^\s*COMMIT\b/i.test(sql))
  assert.equal(commits.length, 1)
  assert.equal(seen.filter((sql) => /INSERT INTO tag_attr_index/.test(sql)).length, 1)
  const attrs = await driver.query<{ field_key: string; val_text: string; val_num: number | null }>(
    'SELECT field_key, val_text, val_num FROM tag_attr_index WHERE collection = ? AND record_id = ? ORDER BY field_key',
    ['/pages', 'p1'],
  )
  assert.equal(attrs.length, 3)
  assert.equal(attrs.find((row) => row.field_key === '+')?.val_num, 100)
  assert.deepEqual([...(await store.stampedIdsAsync('/pages', 'tag-10'))], ['p1'])
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values['tag-10']?.['优先级'], 'P1')
  await store.dispose()
})

test('nested driver.transaction uses SAVEPOINT for partial-failure rollback inside an outer transaction', async () => {
  const { driver, store } = openTags()
  await store.replaceAsync([{ id: 'tag-10', label: '提交', fields: [{ key: '类型', type: 'string' }] }])
  await driver.transaction(async () => {
    await store.writeRecordTagAsync('/pages', 'p1', { tags: ['tag-10'], values: { 'tag-10': { 类型: 'keep' } } }, 'P1')
    await assert.rejects(
      () =>
        driver.transaction(async () => {
          await store.writeRecordTagAsync('/pages', 'p2', { tags: ['tag-10'], values: { 'tag-10': { 类型: 'rollback' } } }, 'P2')
          throw new Error('inner-rollback')
        }),
      /inner-rollback/,
    )
  })
  assert.equal((await store.recordTagAsync('/pages', 'p1'))?.values['tag-10']?.['类型'], 'keep')
  assert.equal(await store.recordTagAsync('/pages', 'p2'), null)
  await store.dispose()
})
