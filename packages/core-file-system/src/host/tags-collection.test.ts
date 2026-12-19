import { withBuiltinFields } from '@biu/type-file-system'
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { collectAssetNames } from '@biu/type-file-system'
import { TagStore } from './tags-store.ts'
import { tagsCollection } from './tags-collection.ts'
import { RecordViewsStore, wrapCollectionRecordViews } from './record-views.ts'

test('tagsCollection lists tags with stamp counts and supports create/update/delete', async () => {
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const store = new TagStore(driver)
  await store.replaceAsync([{ id: 'dp', label: '动态规划', fields: [{ key: 'complexity', type: 'string' }] }])
  await store.indexRecordAsync('/pages', 'home', '首页', ['dp'])
  await store.writeRecordTagAsync('/pages', 'home', { tags: ['dp'], values: { dp: { complexity: 'O(n)' } } }, '首页')
  const spec = wrapCollectionRecordViews(tagsCollection(store), new RecordViewsStore(driver))
  assert.equal(spec.path, '/tags')
  assert.equal(spec.label, '标签')
  assert.equal(spec.view?.title, '标签')
  assert.equal(spec.view?.icon, 'tag')
  const listed = await spec.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0]?.title, '动态规划')
  assert.equal(listed[0]?.fieldCount, 1)
  assert.equal(listed[0]?.stampCount, 1)

  const created = await spec.create!([{ title: 'IO' }])
  assert.equal(created[0]?.id, 'io')
  assert.equal((await store.getAsync('io'))?.label, 'IO')
  assert.ok(Number(created[0]?.createdAt) > 0)
  assert.ok(Number(created[0]?.updatedAt) >= Number(created[0]?.createdAt))
  const createdAt = Number(created[0]?.createdAt)

  await assert.rejects(
    async () => spec.update!(created[0]!.id, { fields: [{ key: 'format', type: 'text' }] }),
    /unknown field type: text/,
  )
  const updated = await spec.update!(created[0]!.id, { title: 'I/O', fields: [{ key: 'format', type: 'string', label: '格式' }] })
  assert.equal(updated.title, 'I/O')
  assert.equal(Number(updated.createdAt), createdAt)
  assert.ok(Number(updated.updatedAt) >= Number(created[0]?.updatedAt))
  assert.equal(updated.fieldCount, 1)
  assert.equal((await store.getAsync('io'))?.fields[0]?.key, 'format')
  const resolvedFields = withBuiltinFields(spec.schema.fields, spec.schema.contentField, 'title', spec.schema.builtins)
  assert.equal(resolvedFields.fields?.writable, true)
  assert.match(String(updated.fields), /format/)
  assert.equal(resolvedFields.views?.writable, true)
  const withViews = await spec.update!(created[0]!.id, {
    views: [{ id: '8fdbc4f8', name: '属性卡', kind: 'sandbox', file: 'tag-view-io-8fdbc4f8.jsx', dataFile: 'tag-view-data-io-8fdbc4f8.json' }],
  })
  assert.equal((withViews.views as Array<{ id: string }>)[0]?.id, '8fdbc4f8')
  assert.equal((await store.getAsync('io'))?.fields[0]?.key, 'format')
  assert.equal(resolvedFields.propViews?.writable, true)
  const withPropViews = await spec.update!(created[0]!.id, {
    propViews: [{ id: 'card1', name: '卡片', kind: 'sandbox', file: 'prop-view-io-card1.jsx', dataFile: 'prop-view-data-io-card1.json' }],
  })
  assert.equal((withPropViews.propViews as Array<{ id: string }>)[0]?.id, 'card1')
  assert.equal((withPropViews.views as Array<{ id: string }>)[0]?.id, '8fdbc4f8')
  const names = collectAssetNames(withPropViews)
  assert.equal(names.has('tag-views-io.json'), false)
  assert.equal(names.has('tag-view-io-8fdbc4f8.jsx'), true)
  assert.equal(names.has('prop-view-io-card1.jsx'), true)

  const withNotes = await spec.update!(created[0]!.id, { notes: '# 标签说明\n' })
  assert.equal(withNotes.notes, '# 标签说明\n')
  assert.equal(await store.notesAsync('io'), '# 标签说明\n')
  assert.equal(spec.schema.contentField, 'notes')
  await store.upsertAsync({ id: 'io', label: 'I/O', fields: [{ key: 'format', type: 'string', label: '格式' }] })
  assert.equal(await store.notesAsync('io'), '# 标签说明\n')

  await spec.remove!({ ids: [created[0]!.id] })
  assert.equal(await store.getAsync('io'), null)
  assert.equal((await spec.list()).length, 1)

  const specWithTables = tagsCollection(store, () => [{ id: 'pages', path: '/pages', label: '页面' }])
  const collected = await specWithTables.list({ filter: { tagId: 'dp' } })
  assert.equal(collected.length, 1)
  assert.equal(collected[0]?.id, 'pages::home')
  assert.equal(collected[0]?.table, '页面')
  assert.equal(collected[0]?.tablePath, '/pages')
  assert.equal(collected[0]?.sourceId, 'home')
  assert.equal(collected[0]?.tagId, 'dp')
  assert.deepEqual((collected[0]?.tag as { values?: { dp?: { complexity?: string } } })?.values?.dp, { complexity: 'O(n)' })

  const deleteAction = specWithTables.actions?.find((item) => item.id === 'delete')
  assert.ok(deleteAction)
  assert.equal(deleteAction.label, '删除')
  assert.equal(deleteAction.tone, 'danger')
  assert.deepEqual(deleteAction.when, { sourceId: '' })
})

test('tagsCollection documents supported field keys and stampCount semantics', () => {
  const driver = new SqliteAsyncDriver({ path: ':memory:' })
  const store = new TagStore(driver)
  const spec = tagsCollection(store)
  const fieldsDesc = spec.schema.fields.fields?.description ?? ''
  for (const token of ['key', 'label', 'type', 'description', 'enum', 'enumLabels', 'writable', 'deleted']) {
    assert.match(fieldsDesc, new RegExp(`\\b${token}\\b`), `TAG_FIELDS_DESCRIPTION should mention ${token}`)
  }
  assert.match(fieldsDesc, /不是 summary/)
  assert.match(fieldsDesc, /不是 options/)
  assert.match(fieldsDesc, /整数组覆盖/)
  assert.match(fieldsDesc, /漏传的字段会被删除/)
  assert.match(fieldsDesc, /db_update\s+\{\s*path:\s*"\/tags\/<id>",\s*fields:\s*\{\s*fields:\s*\[/)
  assert.match(fieldsDesc, /tag::tag-2::导演/)
  assert.doesNotMatch(fieldsDesc, /tag::tag::类别/)
  const stampCountDesc = spec.schema.fields.stampCount?.description ?? ''
  assert.match(stampCountDesc, /filter\.tagId|filter=\{tagId:/)
})
