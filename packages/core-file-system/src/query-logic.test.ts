import { test } from 'vitest'
import assert from 'node:assert/strict'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema } from '@biu/type-file-system'
import {
  collectQueryFields,
  readTagFieldValue,
  isCustomSorts,
  countFilterRules,
  emptyFilterGroup,
  emptyFilterRule,
  encodeListFilter,
  filterTreeStateKey,
  filterEditorStateKey,
  flatFiltersToTree,
  matchFilterNode,
  matchListFilterRecord,
  normalizeSorts,
  parseSortsInput,
  resolveViewFilterTree,
  seedRecordFromViewFilters,
  moveList,
  sortRecordsBy,
} from './query-logic.ts'
import { groupListKeys, groupRecords } from './shared/fields.ts'

test('legacy flat filters become an AND tree', () => {
  const tree = flatFiltersToTree({ status: 'open', '': '', $skip: 'x' })
  assert.equal(tree.combinator, 'and')
  assert.equal(tree.children.length, 1)
  assert.equal(tree.children[0] && tree.children[0].kind === 'rule' && tree.children[0].value, 'open')
})

test('default title/asc sort is not custom', () => {
  assert.equal(isCustomSorts([{ field: 'title', dir: 'asc' }]), false)
  assert.equal(isCustomSorts([{ field: 'due', dir: 'asc' }]), true)
  assert.equal(isCustomSorts([{ field: 'title', dir: 'desc' }]), true)
})

test('query fields include active sorts and valued filters', () => {
  const group = emptyFilterGroup()
  group.children.push({ kind: 'rule', id: 'r', field: 'status', op: 'eq', value: 'open' })
  group.children.push(emptyFilterRule('title'))
  const keys = collectQueryFields([{ field: 'due', dir: 'asc' }], group)
  assert.equal(keys.has('status'), true)
  assert.equal(keys.has('due'), true)
  assert.equal(keys.has('title'), false)
  assert.equal(collectQueryFields([{ field: 'title', dir: 'asc' }], emptyFilterGroup()).size, 0)
})

test('empty rules do not count until they have a value', () => {
  const group = emptyFilterGroup()
  group.children.push(emptyFilterRule('title'))
  assert.equal(countFilterRules(group), 0)
  if (group.children[0]?.kind === 'rule') group.children[0].value = 'hi'
  assert.equal(countFilterRules(group), 1)
})

test('OR group matches either side', () => {
  const group = emptyFilterGroup()
  group.combinator = 'or'
  group.children = [
    { kind: 'rule', id: 'a', field: 'title', op: 'contains', value: '甲' },
    { kind: 'rule', id: 'b', field: 'title', op: 'contains', value: '乙' },
  ]
  assert.equal(matchFilterNode({ id: '1', title: '甲页' }, group), true)
  assert.equal(matchFilterNode({ id: '2', title: '乙页' }, group), true)
  assert.equal(matchFilterNode({ id: '3', title: '丙' }, group), false)
})

test('encodeListFilter keeps locks and drops empty trees', () => {
  const empty = encodeListFilter({ tablePath: '/pages' }, emptyFilterGroup())
  assert.equal(empty.tablePath, '/pages')
  assert.equal('$tree' in empty, false)
  const tree = emptyFilterGroup()
  tree.children.push({ kind: 'rule', id: 'r', field: 'title', op: 'contains', value: 'x' })
  assert.equal(Boolean(encodeListFilter({}, tree).$tree), true)
})

test('list filter still supports equality locks plus a tree', () => {
  const tree = emptyFilterGroup()
  tree.children.push({ kind: 'rule', id: 'r', field: 'title', op: 'contains', value: '页' })
  const row = { id: '1', title: '页面', status: 'open' }
  assert.equal(matchListFilterRecord(row, { status: 'open', $tree: tree }), true)
  assert.equal(matchListFilterRecord(row, { status: 'done', $tree: tree }), false)
})

test('multi-key sorts apply in order', () => {
  const rows = [
    { id: '2', title: 'b', n: 1 },
    { id: '1', title: 'a', n: 2 },
    { id: '3', title: 'a', n: 1 },
  ]
  const sorted = sortRecordsBy(rows, [
    { id: 's1', field: 'title', dir: 'asc' },
    { id: 's2', field: 'n', dir: 'asc' },
  ])
  assert.deepEqual(
    sorted.map((item) => item.id),
    ['3', '1', '2'],
  )
})

test('moveList reorders without mutating', () => {
  const src = ['a', 'b', 'c']
  assert.deepEqual(moveList(src, 0, 2), ['b', 'c', 'a'])
  assert.deepEqual(src, ['a', 'b', 'c'])
  assert.deepEqual(moveList(src, 2, 0), ['c', 'a', 'b'])
})

test('normalizeSorts falls back to a single field', () => {
  const sorts = normalizeSorts(undefined, 'dueAt', 'desc')
  assert.equal(sorts.length, 1)
  assert.equal(sorts[0]?.field, 'dueAt')
  assert.equal(sorts[0]?.dir, 'desc')
  assert.equal(sorts[0]?.id, 's:dueAt')
  assert.equal(normalizeSorts(undefined, 'dueAt', 'desc')[0]?.id, sorts[0]?.id)
})

test('empty filterTree falls back to flat filters from the agent', () => {
  const empty = emptyFilterGroup()
  const tree = resolveViewFilterTree({ filters: { project: 'biu' }, filterTree: empty })
  assert.equal(countFilterRules(tree), 1)
  assert.equal(tree.children[0] && tree.children[0].kind === 'rule' && tree.children[0].field, 'project')
  assert.equal(tree.children[0] && tree.children[0].kind === 'rule' && tree.children[0].value, 'biu')
})

test('filterTreeStateKey ignores node ids and treats empty as absent', () => {
  const a = emptyFilterGroup()
  const b = emptyFilterGroup()
  assert.equal(filterTreeStateKey(a), filterTreeStateKey(b))
  assert.equal(filterTreeStateKey(a), filterTreeStateKey(undefined))
  a.children.push({ kind: 'rule', id: 'r1', field: 'tags', op: 'eq', value: 'test' })
  b.children.push({ kind: 'rule', id: 'r2', field: 'tags', op: 'eq', value: 'test' })
  assert.equal(filterTreeStateKey(a), filterTreeStateKey(b))
})

test('filterEditorStateKey keeps empty rules so the frozen toolbar can add filters', () => {
  const empty = emptyFilterGroup()
  const drafting = emptyFilterGroup()
  drafting.children.push(emptyFilterRule('tags'))
  assert.equal(filterTreeStateKey(empty), filterTreeStateKey(drafting))
  assert.notEqual(filterEditorStateKey(empty), filterEditorStateKey(drafting))
})

test('parseSortsInput accepts JSON strings', () => {
  const sorts = parseSortsInput('[{"field":"project","dir":"desc"}]')
  assert.equal(sorts[0]?.field, 'project')
  assert.equal(sorts[0]?.dir, 'desc')
})

const pagesSchema: CollectionSchema = {
  labelField: 'title',
  fields: {
    ...REQUIRED_RECORD_FIELDS,
    title: { type: 'string', writable: true },
    status: { type: 'select', writable: true },
    tags: { type: 'multi-select', writable: true },
    tag: { type: 'tag', writable: true },
    createdBy: { type: 'person', writable: false },
  },
}

test('seedRecordFromViewFilters prefills AND status and tags so the row stays in the view', () => {
  const tree = emptyFilterGroup()
  tree.children = [
    { kind: 'rule', id: 'a', field: 'status', op: 'eq', value: 'open' },
    { kind: 'rule', id: 'b', field: 'tags', op: 'eq', value: 'bug' },
  ]
  const seed = seedRecordFromViewFilters({}, tree, pagesSchema)
  assert.equal(seed.status, 'open')
  assert.deepEqual(seed.tags, ['bug'])
  assert.equal(matchListFilterRecord({ id: '1', ...seed }, encodeListFilter({}, tree), pagesSchema), true)
  assert.equal(matchListFilterRecord({ id: '2' }, encodeListFilter({}, tree), pagesSchema), false)
})

test('seedRecordFromViewFilters skips scope / neq and unknown tag locks', () => {
  const tree = emptyFilterGroup()
  tree.children = [
    { kind: 'rule', id: 'a', field: 'status', op: 'neq', value: 'done' },
    { kind: 'rule', id: 'b', field: 'tags', op: 'eq', value: 'bug' },
  ]
  const seed = seedRecordFromViewFilters({ $scope: 'workspace', tag: 'bug' }, tree, pagesSchema)
  assert.equal('$scope' in seed, false)
  assert.deepEqual(seed.tag, { tags: ['bug'] })
  assert.equal('status' in seed, false)
  assert.deepEqual(seed.tags, ['bug'])
})

test('seedRecordFromViewFilters takes the first OR branch and writes tag tags', () => {
  const tree = emptyFilterGroup()
  tree.combinator = 'or'
  tree.children = [
    { kind: 'rule', id: 'a', field: 'tag', op: 'eq', value: 'dp' },
    { kind: 'rule', id: 'b', field: 'status', op: 'eq', value: 'open' },
  ]
  const seed = seedRecordFromViewFilters({}, tree, pagesSchema)
  assert.deepEqual(seed.tag, { tags: ['dp'] })
  assert.equal('status' in seed, false)
})

test('filter and sort read flattened 标签 pack properties', () => {
  const field = 'tag::movie::导演'
  const rows = [
    { id: '2', tag: { tags: ['movie'], values: { movie: { 导演: '乙' } } } },
    { id: '1', tag: { tags: ['movie'], values: { movie: { 导演: '甲' } } } },
    { id: '3', tag: { tags: ['movie'], values: { movie: { 导演: '甲' } } } },
  ]
  const packs = [{ id: 'movie', label: '电影', fields: [{ key: '导演', type: 'string' as const, label: '导演' }] }]
  const tree = emptyFilterGroup()
  tree.children = [{ kind: 'rule', id: 'r', field, op: 'eq', value: '甲' }]
  assert.equal(matchFilterNode(rows[0]!, tree, undefined, packs), false)
  assert.equal(matchFilterNode(rows[1]!, tree, undefined, packs), true)
  assert.deepEqual(
    sortRecordsBy(rows, [{ id: 's', field, dir: 'asc' }]).map((item) => item.id),
    ['1', '3', '2'],
  )
})

test('seedRecordFromViewFilters skips unknown and non-writable fields when schema is present', () => {
  const tree = emptyFilterGroup()
  tree.children = [
    { kind: 'rule', id: 'a', field: 'createdBy', op: 'eq', value: 'ada' },
    { kind: 'rule', id: 'b', field: 'nope', op: 'eq', value: 'x' },
    { kind: 'rule', id: 'c', field: 'title', op: 'contains', value: '草稿' },
  ]
  const seed = seedRecordFromViewFilters({}, tree, pagesSchema)
  assert.deepEqual(seed, { title: '草稿' })
})

test('tag is_empty matches missing and empty tag objects', () => {
  const tree = emptyFilterGroup()
  tree.children = [{ kind: 'rule', id: 'e', field: 'tag', op: 'is_empty', value: '' }]
  const filter = encodeListFilter({}, tree)
  assert.equal(matchListFilterRecord({ id: '1' }, filter, pagesSchema), true)
  assert.equal(matchListFilterRecord({ id: '2', tag: { tags: [], values: {} } }, filter, pagesSchema), true)
  assert.equal(matchListFilterRecord({ id: '3', tag: { tags: ['dp'], values: {} } }, filter, pagesSchema), false)
})



test('custom tag attributes support nested records and flat list projections', () => {
  const key = 'tag::security::lane'
  const nested = { id: 'a', tag: { tags: ['security'], values: { security: { lane: ['机密计算'] } } } }
  assert.deepEqual(readTagFieldValue(nested, key), ['机密计算'])
  assert.deepEqual(readTagFieldValue({ id: 'a', [key]: ['机密计算'] }, key), ['机密计算'])
  assert.equal(readTagFieldValue({ ...nested, [key]: null }, key), null)
  assert.equal(readTagFieldValue({ ...nested, [key]: undefined }, key), undefined)
})

test('activityState sorts by semantic priority with updatedAt DESC tie-breaker and groups in priority order', () => {
  const rows = [
    { id: 'idle-old', activityState: 'idle', updatedAt: 10 },
    { id: 'rev-1', activityState: 'review', updatedAt: 50 },
    { id: 'err-1', activityState: 'error', updatedAt: 20 },
    { id: 'work-old', activityState: 'working', updatedAt: 100 },
    { id: 'wait-1', activityState: 'waiting', updatedAt: 5 },
    { id: 'work-new', activityState: 'working', updatedAt: 200 },
    { id: 'idle-new', activityState: 'idle', updatedAt: 90 },
  ]
  const asc = sortRecordsBy(rows, [{ id: 's1', field: 'activityState', dir: 'asc' }])
  assert.deepEqual(
    asc.map((r) => r.id),
    ['wait-1', 'work-new', 'work-old', 'err-1', 'rev-1', 'idle-new', 'idle-old'],
  )
  const desc = sortRecordsBy(rows, [{ id: 's1', field: 'activityState', dir: 'desc' }])
  assert.deepEqual(
    desc.map((r) => r.id),
    ['idle-new', 'idle-old', 'rev-1', 'err-1', 'work-new', 'work-old', 'wait-1'],
  )
  // Secondary sort key overrides default updatedAt tie-breaker
  const withSecondary = sortRecordsBy(rows, [
    { id: 's1', field: 'activityState', dir: 'asc' },
    { id: 's2', field: 'id', dir: 'desc' },
  ])
  assert.deepEqual(
    withSecondary.filter((r) => r.activityState === 'working').map((r) => r.id),
    ['work-old', 'work-new'],
  )

  const agentsSchema: CollectionSchema = {
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string' as const, label: '标题', writable: true },
      activityState: {
        type: 'select' as const,
        label: '状态',
        enum: ['waiting', 'working', 'error', 'review', 'idle'],
        computed: true,
        writable: false,
        sortable: true,
      },
    },
  }
  assert.deepEqual(
    groupListKeys(agentsSchema, 'activityState').map((k) => k.key),
    ['waiting', 'working', 'error', 'review', 'idle', ''],
  )
  const buckets = groupRecords(rows, agentsSchema, 'activityState')
  assert.equal(buckets.find((b) => b.key === 'working')?.rows.length, 2)
  assert.equal(buckets.find((b) => b.key === 'review')?.rows.length, 1)
})
