import { test } from 'vitest'
import assert from 'node:assert/strict'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema } from '@biu/type-file-system'
import {
  tagFlatColumnKey,
  GROUP_STRATEGIES,
  groupField,
  groupableFields,
  groupListFilter,
  groupListKeys,
  groupRecords,
  isGroupableKind,
} from './fields'

const schema: CollectionSchema = {
  labelField: 'title',
  fields: {
    ...REQUIRED_RECORD_FIELDS,
    title: { type: 'string' },
    tag: { type: 'tag' },
    done: { type: 'boolean', label: '完成' },
    labels: { type: 'multi-select', label: '分类', enum: ['a', 'b'] },
    due: { type: 'datetime', label: '截止' },
  },
}

const packs = [
  {
    id: 'haohao',
    label: '好好哈',
    fields: [
      { key: 'mood', type: 'select' as const, enum: ['ok', 'meh'] },
      { key: 'count', type: 'number' as const, label: '数量' },
      { key: 'note', type: 'string' as const, label: '备注' },
      { key: 'when', type: 'datetime' as const, label: '时间' },
    ],
  },
]

test('tag grouping keys come from attached tag ids and use pack labels', () => {
  const rows = [
    { id: '1', title: 'a', tag: { tags: ['haohao'], values: {} } },
    { id: '2', title: 'b', tag: { tags: ['other'], values: {} } },
    { id: '3', title: 'c' },
  ]
  const grouped = groupRecords(rows, schema, 'tag', packs)
  assert.deepEqual(
    grouped.map((item) => [item.key, item.label, item.rows.map((row) => row.id)]),
    [
      ['haohao', '好好哈', ['1']],
      ['other', 'other', ['2']],
      ['', '未填', ['3']],
    ],
  )
})

test('groupListKeys uses tag packs without waiting for collection schema', () => {
  const key = tagFlatColumnKey('haohao', 'mood')
  const listed = groupListKeys(undefined, key, [], packs)
  assert.ok(listed.some((item) => item.key === 'ok'))
  assert.ok(listed.some((item) => item.key === 'meh'))
})

test('tag pack menus only list groupable kinds, including number intervals', () => {
  const keys = groupableFields(schema, packs).map((item) => item.key)
  assert.equal(keys.includes('tag'), true)
  assert.equal(keys.includes(tagFlatColumnKey('haohao', 'mood')), true)
  assert.equal(keys.includes(tagFlatColumnKey('haohao', 'count')), true)
  assert.equal(keys.includes(tagFlatColumnKey('haohao', 'when')), true)
  assert.equal(keys.includes(tagFlatColumnKey('haohao', 'note')), false)
  assert.equal(isGroupableKind('number'), true)
  assert.equal('number' in GROUP_STRATEGIES, true)
})

test('number tag fields group by interval, not distinct values', () => {
  const key = tagFlatColumnKey('haohao', 'count')
  assert.equal(groupField(schema, key, packs)?.key, key)
  const rows = [
    { id: '1', title: 'a', tag: { tags: ['haohao'], values: { haohao: { count: 3 } } } },
    { id: '2', title: 'b', tag: { tags: ['haohao'], values: { haohao: { count: 4 } } } },
    { id: '3', title: 'c', tag: { tags: ['haohao'], values: { haohao: { count: 40 } } } },
  ]
  const grouped = groupRecords(rows, schema, key, packs)
  assert.deepEqual(
    grouped.map((item) => [item.label, item.rows.map((row) => row.id)]),
    [
      ['1–9', ['1', '2']],
      ['10–99', ['3']],
    ],
  )
  assert.equal(groupListKeys(schema, key, ['3', '4', '40'], packs).some((item) => item.key === '3'), false)
})

test('GROUP_STRATEGIES uniformly drives groupRecords, groupListKeys, and groupListFilter for boolean, multi-select, and datetime', () => {
  for (const kind of ['boolean', 'multi-select', 'datetime', 'select', 'number', 'tag'] as const) {
    assert.ok(GROUP_STRATEGIES[kind], `strategy registered for ${kind}`)
  }

  const boolGroups = groupRecords(
    [
      { id: '1', title: 'done', done: true },
      { id: '2', title: 'todo', done: false },
    ],
    schema,
    'done',
  )
  assert.deepEqual(
    boolGroups.map((g) => g.key),
    ['true', 'false'],
  )
  assert.ok(groupListKeys(schema, 'done', []).length >= 2)
  assert.ok(groupListFilter('done', 'true', schema))

  const multiGroups = groupRecords(
    [
      { id: '1', title: 'both', labels: ['a', 'b'] },
      { id: '2', title: 'empty', labels: [] },
    ],
    schema,
    'labels',
  )
  assert.ok(multiGroups.some((g) => g.key === 'a' && g.rows.some((r) => r.id === '1')))
  assert.ok(multiGroups.some((g) => g.key === 'b' && g.rows.some((r) => r.id === '1')))
  assert.ok(groupListFilter('labels', 'a', schema))

  const dtKeys = groupListKeys(schema, 'due', [])
  assert.ok(dtKeys.length > 0)
  assert.ok(groupListFilter('due', dtKeys[0]!.key, schema))
})
