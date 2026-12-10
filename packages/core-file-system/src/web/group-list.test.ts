import { test } from 'vitest'
import assert from 'node:assert/strict'
import { REQUIRED_RECORD_FIELDS, type CollectionSchema } from '@biu/type-file-system'
import { listGroupedCollection } from './group-list.ts'
import type { ListPage } from './db-client.ts'

const schema: CollectionSchema = {
  labelField: 'title',
  fields: {
    ...REQUIRED_RECORD_FIELDS,
    title: { type: 'string' },
    status: { type: 'select', enum: ['todo', 'doing', 'done'] },
    shareScope: { type: 'select', enum: ['私人', '空间', '共享'] },
  },
}

test('grouped collection fetches each group page instead of a mixed 200', async () => {
  const calls: Array<{ limit: number; offset: number; filters?: Record<string, unknown> }> = []
  const list = async (input: {
    path: string
    limit: number
    offset?: number
    filters?: Record<string, unknown>
  }): Promise<ListPage> => {
    calls.push({ limit: input.limit, offset: input.offset ?? 0, filters: input.filters })
    const status = String(input.filters?.status ?? '')
    if (input.filters?.$tree) return { items: [], total: 0, schema }
    if (status === 'doing') return { items: [{ id: 'd1', title: 'doing-1', status: 'doing' }], total: 41, schema }
    if (status === 'todo') return { items: [], total: 0, schema }
    return { items: [], total: 3, schema }
  }
  const page = await listGroupedCollection({
    path: '/tasks',
    groupBy: 'status',
    schema,
    pageSize: 20,
    groupPages: { doing: 1 },
    list,
  })
  assert.ok(page)
  assert.equal(calls.some((call) => call.limit === 200), false)
  assert.deepEqual(
    calls.map((call) => ({
      status: call.filters?.status,
      empty: Boolean(call.filters?.$tree),
      limit: call.limit,
      offset: call.offset,
    })),
    [
      { status: 'todo', empty: false, limit: 20, offset: 0 },
      { status: 'doing', empty: false, limit: 20, offset: 20 },
      { status: 'done', empty: false, limit: 20, offset: 0 },
      { status: undefined, empty: true, limit: 20, offset: 0 },
    ],
  )
  assert.deepEqual(
    page!.buckets.map((item) => [item.key, item.total, item.rows.map((row) => row.id)]),
    [
      ['doing', 41, ['d1']],
      ['done', 3, []],
      ['', 0, []],
    ],
  )
})

test('empty leading shareScope groups fill the first nonempty group before return', async () => {
  const calls: Array<{ scope?: unknown; limit: number }> = []
  const page = await listGroupedCollection({
    path: '/plugins',
    groupBy: 'shareScope',
    schema,
    pageSize: 50,
    list: async (input) => {
      const scope = input.filters?.$scope
      calls.push({ scope, limit: input.limit })
      if (scope === 'shared') {
        const rows =
          input.limit > 1
            ? [
                { id: 'p1', title: 'API 调试块', tags: ['page'] },
                { id: 'p2', title: 'HTML', tags: ['editor'] },
              ]
            : [{ id: 'p1', title: 'API 调试块', tags: ['page'] }]
        return { items: rows, total: 13, schema }
      }
      return { items: [], total: 0, schema }
    },
  })
  assert.deepEqual(calls, [
    { scope: 'personal', limit: 50 },
    { scope: 'workspace', limit: 50 },
    { scope: 'shared', limit: 50 },
  ])
  assert.deepEqual(
    page!.buckets.map((item) => [item.key, item.total, item.rows.map((row) => row.id)]),
    [['共享', 13, ['p1', 'p2']]],
  )
})

test('wrap groups larger than the window still fetch every group at page size', async () => {
  const extra = Array.from({ length: 12 }, (_, i) => `g${i}`)
  const limits: number[] = []
  const page = await listGroupedCollection({
    path: '/tasks',
    groupBy: 'status',
    schema,
    extraValues: extra,
    pageSize: 100,
    wrap: true,
    list: async (input) => {
      limits.push(input.limit)
      return { items: [{ id: String(limits.length), title: 'row' }], total: 80, schema }
    },
  })
  assert.ok(limits.every((limit) => limit === 100))
  assert.equal(limits.length, 16)
  assert.ok(page!.buckets.every((bucket) => bucket.rows.length === 1))
})

test('grouped collection fetches later buckets at page size without a fill pass', async () => {
  const extra = Array.from({ length: 12 }, (_, i) => `g${i}`)
  const limits: Array<{ status?: unknown; limit: number }> = []
  await listGroupedCollection({
    path: '/tasks',
    groupBy: 'status',
    schema,
    extraValues: extra,
    pageSize: 100,
    wrap: true,
    list: async (input) => {
      limits.push({ status: input.filters?.status, limit: input.limit })
      return { items: [{ id: String(limits.length), title: 'row' }], total: 80, schema }
    },
  })
  assert.deepEqual(
    limits.filter((item) => item.status === 'todo' || item.status === 'doing' || item.status === 'done'),
    [
      { status: 'todo', limit: 100 },
      { status: 'doing', limit: 100 },
      { status: 'done', limit: 100 },
    ],
  )
})

test('shareScope groups query $scope, not shareScope equality', async () => {
  const scopes: unknown[] = []
  await listGroupedCollection({
    path: '/tasks',
    groupBy: 'shareScope',
    schema,
    pageSize: 20,
    list: async (input) => {
      scopes.push(input.filters?.$scope)
      assert.equal(input.filters?.shareScope, undefined)
      return { items: [{ id: String(input.filters?.$scope), title: String(input.filters?.$scope) }], total: 1, schema }
    },
  })
  assert.deepEqual(scopes, ['personal', 'workspace', 'shared'])
})

test('grouped table fetch uses per-group pageSize limits instead of a mixed 200-row page', async () => {
  const schema: CollectionSchema = {
    labelField: 'title',
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string' },
      status: { type: 'string', enum: ['todo', 'done'] },
    },
  }
  const seenLimits: number[] = []
  const page = await listGroupedCollection({
    path: '/tasks',
    groupBy: 'status',
    schema,
    pageSize: 20,
    list: async (input) => {
      if (input.limit != null) seenLimits.push(input.limit)
      const val = input.filters?.status
      return {
        items: [{ id: `row-${String(val)}`, title: String(val), status: val }],
        total: 42,
        schema,
      }
    },
  })
  assert.ok(page)
  assert.equal(seenLimits.includes(200), false, 'must not issue legacy 200-row mixed fetch')
  assert.equal(seenLimits.every((n) => n === 20), true)
  const todo = page!.buckets.find((b) => b.key === 'todo')
  assert.equal(todo?.rows.length, 1)
  assert.equal(todo?.total, 42)
})

test('ref group headers resolve record titles instead of ids', async () => {
  const schema: CollectionSchema = {
    labelField: 'title',
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string' },
      parentId: { type: 'ref' },
    },
  }
  const calls: Array<{ filters?: Record<string, unknown>; columns?: string[] }> = []
  const page = await listGroupedCollection({
    path: '/pages',
    groupBy: 'parentId',
    schema,
    extraValues: ['parent-1'],
    pageSize: 20,
    list: async (input) => {
      calls.push({ filters: input.filters, columns: input.columns })
      if (input.filters?.$tree && JSON.stringify(input.filters).includes('group-ref-labels')) {
        return { items: [{ id: 'parent-1', title: '产品手册' }], total: 1, schema }
      }
      return { items: [{ id: 'c1', title: '子页', parentId: 'parent-1' }], total: 1, schema }
    },
  })
  assert.ok(calls.some((call) => JSON.stringify(call.filters ?? {}).includes('group-ref-labels')))
  assert.equal(page!.buckets.find((item) => item.key === 'parent-1')?.label, '产品手册')
})

test('grouped pager reuses buckets whose page did not change', async () => {
  const calls: Array<{ status?: unknown; offset: number }> = []
  const previous = [
    { key: 'todo', label: 'todo', rows: [{ id: 't1', title: 'a', status: 'todo' }], total: 40 },
    { key: 'doing', label: 'doing', rows: [{ id: 'd1', title: 'b', status: 'doing' }], total: 1 },
  ]
  const page = await listGroupedCollection({
    path: '/tasks',
    groupBy: 'status',
    schema,
    pageSize: 20,
    groupPages: { todo: 1 },
    previous,
    previousPages: { todo: 0, doing: 0, done: 0 },
    reuseUnchanged: true,
    list: async (input) => {
      calls.push({ status: input.filters?.status, offset: input.offset ?? 0 })
      return { items: [{ id: 't2', title: 'next', status: 'todo' }], total: 40, schema }
    },
  })
  assert.deepEqual(calls, [{ status: 'todo', offset: 20 }])
  assert.deepEqual(
    page!.buckets.map((item) => [item.key, item.total, item.rows.map((row) => row.id)]),
    [
      ['todo', 40, ['t2']],
      ['doing', 1, ['d1']],
      ['', 0, []],
    ],
  )
})


test('cold grouped load discovers values beyond the first page without cached rows', async () => {
  const coldSchema: CollectionSchema = { labelField: 'title', fields: {
    ...REQUIRED_RECORD_FIELDS, title: { type: 'string' }, lane: { type: 'multi-select' },
  } }
  const offsets: number[] = []
  const page = await listGroupedCollection({
    path: '/pages', groupBy: 'lane', schema: coldSchema, pageSize: 20,
    filters: { tag: 'security' },
    list: async (input) => {
      assert.equal(input.filters?.tag, 'security')
      if (input.columns?.length === 1 && input.columns[0] === 'lane') {
        offsets.push(input.offset ?? 0)
        return { items: input.offset ? [{ id: 'last', lane: ['supply'] }] :
          Array.from({ length: 200 }, (_, i) => ({ id: String(i), lane: ['compute'] })), total: 201 }
      }
      const lane = input.filters?.lane
      return { items: lane ? [{ id: String(lane), lane: [String(lane)] }] : [], total: lane ? 1 : 0 }
    },
  })
  assert.deepEqual(offsets, [0, 200])
  assert.deepEqual(page?.buckets.filter(x => x.total).map(x => x.key).sort(), ['compute', 'supply'])
})


test('cold grouping reads projected custom tag attributes returned by the host', async () => {
  const key = 'tag::security::lane'
  const packs = [{ id: 'security', label: '安全项目', fields: [
    { key: 'lane', label: '赛道', type: 'multi-select' as const },
  ] }]
  const rows = [
    { id: 'a', [key]: ['机密计算'] },
    { id: 'b', [key]: ['模型供应链'] },
    { id: 'c', [key]: undefined },
  ]
  const load = () => listGroupedCollection({
    path: '/pages', groupBy: key, schema, packs, pageSize: 100,
    list: async input => {
      // pickListedFields returns the projected property directly, without a tag bag.
      if (input.columns?.length === 1 && input.columns[0] === key) return { items: rows, total: 3 }
      const value = input.filters?.[key]
      const items = rows.filter(row => value ? row[key]?.includes(String(value)) : !row[key])
      return { items, total: items.length }
    },
  })
  for (let refresh = 0; refresh < 2; refresh++) {
    const page = await load()
    assert.deepEqual(page?.buckets.map(x => [x.key, x.total]), [
      ['机密计算', 1], ['模型供应链', 1], ['', 1],
    ])
    assert.equal(page?.total, 3)
  }
})


test('indexed custom groups bypass value discovery and fetch newly discovered groups', async () => {
  const key = 'tag::security::lane'
  const calls: unknown[] = []
  const page = await listGroupedCollection({
    path: '/pages', groupBy: key, schema, pageSize: 20,
    packs: [{ id: 'security', label: '安全项目', fields: [{ key: 'lane', type: 'multi-select' }] }],
    previous: [{ key: '', label: '未填', rows: [], total: 0 }],
    reuseUnchanged: true,
    groupValues: async () => [{ key: 'compute', total: 1 }, { key: '', total: 0 }],
    list: async input => {
      assert.equal(input.columns, undefined)
      calls.push(input.filters?.[key])
      return { items: [{ id: 'a', [key]: ['compute'] }], total: 1 }
    },
  })
  assert.deepEqual(calls, ['compute'])
  assert.equal(page?.buckets[0].key, 'compute')
  assert.equal(page?.total, 1)
})

test('refresh discovers first and subsequent open-ended groups from an initially empty list', async () => {
  const openSchema: CollectionSchema = { labelField: 'title', fields: {
    ...REQUIRED_RECORD_FIELDS, lane: { type: 'multi-select' },
  } }
  let rows: Array<{ id: string; lane: string[] }> = []
  let previous: NonNullable<Awaited<ReturnType<typeof listGroupedCollection>>>['buckets'] = []
  const refresh = async () => {
    const page = await listGroupedCollection({
      path: '/tasks', groupBy: 'lane', schema: openSchema, pageSize: 20, previous,
      list: async input => {
        if (input.columns?.includes('lane')) return { items: rows, total: rows.length }
        const items = rows.filter(row => input.filters?.lane ? row.lane.includes(String(input.filters.lane)) : !row.lane.length)
        return { items, total: items.length }
      },
    })
    previous = page!.buckets
    return page!
  }
  assert.equal((await refresh()).total, 0)
  rows = [{ id: '1', lane: ['first'] }]
  assert.deepEqual((await refresh()).items.map(row => row.id), ['1'])
  rows.push({ id: '2', lane: ['second'] }, { id: '3', lane: ['first'] })
  assert.deepEqual((await refresh()).items.map(row => row.id).sort(), ['1', '2', '3'])
  rows = [{ id: '2', lane: ['renamed'] }]
  assert.deepEqual((await refresh()).buckets.filter(group => group.total).map(group => group.key), ['renamed'])
})

test('data refresh reloads known enum groups even when their page did not change', async () => {
  const page = await listGroupedCollection({
    path: '/tasks', groupBy: 'status', schema, pageSize: 20,
    previous: [{ key: 'todo', label: 'todo', rows: [{ id: 'old', status: 'todo' }], total: 1 }],
    list: async input => ({ items: input.filters?.status === 'todo' ? [{ id: 'new', status: 'todo' }] : [],
      total: input.filters?.status === 'todo' ? 1 : 0 }),
  })
  assert.deepEqual(page!.items.map(row => row.id), ['new'])
})

test('grouping by person field resolves human-readable creator names instead of raw account keys', async () => {
  const personSchema: CollectionSchema = {
    labelField: 'title',
    fields: {
      ...REQUIRED_RECORD_FIELDS,
      title: { type: 'string' },
      createdBy: { type: 'person', label: '创建人' },
    },
  }
  const rows = [
    { id: 'p1', title: 'A', createdBy: { kind: 'user', accountId: 'acc_super', name: '97' } },
    { id: 'p2', title: 'B', createdBy: { kind: 'user', accountId: 'acc_zwx', name: 'wenxin' } },
    { id: 'p3', title: 'C' },
  ]
  const page = await listGroupedCollection({
    path: '/pages',
    groupBy: 'createdBy',
    schema: personSchema,
    pageSize: 20,
    list: async (input) => {
      if (input.columns?.length === 1 && input.columns[0] === 'createdBy') {
        return { items: rows, total: rows.length }
      }
      const wanted = input.filters?.createdBy
      if (typeof wanted === 'string') {
        const items = rows.filter((r) => r.createdBy && `user:${r.createdBy.accountId}` === wanted)
        return { items, total: items.length }
      }
      const items = rows.filter((r) => !r.createdBy)
      return { items, total: items.length }
    },
  })
  assert.deepEqual(
    page!.buckets.map((bucket) => [bucket.key, bucket.label, bucket.rows.map((row) => row.id)]),
    [
      ['user:acc_super', '97', ['p1']],
      ['user:acc_zwx', 'wenxin', ['p2']],
      ['', '未指派', ['p3']],
    ],
  )
})

test('grouping by tag datetime field skips attributeGroups index and queries all date buckets', async () => {
  const fieldKey = 'tag::tag-10::提交时间'
  const packs = [
    {
      id: 'tag-10',
      label: '代码提交',
      fields: [{ key: '提交时间', label: '提交时间', type: 'datetime' as const }],
    },
  ]
  const now = Date.now()
  const rows = [
    { id: 'today-1', [fieldKey]: now - 60_000 },
    { id: 'older-1', [fieldKey]: now - 20 * 86400e3 },
    { id: 'unset-1', [fieldKey]: undefined },
  ]
  let groupValuesCalled = false
  const page = await listGroupedCollection({
    path: '/pages',
    groupBy: `${fieldKey}::day`,
    schema,
    packs,
    pageSize: 50,
    groupValues: async () => {
      groupValuesCalled = true
      return [{ key: '', total: 3 }]
    },
    list: async (input) => {
      const tree = input.filters?.$tree as { children?: Array<{ op?: string; value?: string }> } | undefined
      const rules = tree?.children ?? []
      if (rules.some((r) => r.op === 'is_empty')) {
        const items = rows.filter((r) => !r[fieldKey])
        return { items, total: items.length }
      }
      const gt = Number(rules.find((r) => r.op === 'gt')?.value ?? NaN)
      const lt = Number(rules.find((r) => r.op === 'lt')?.value ?? NaN)
      const items = rows.filter((r) => {
        const ts = Number(r[fieldKey])
        return Number.isFinite(ts) && ts > gt && ts < lt
      })
      return { items, total: items.length }
    },
  })
  assert.equal(groupValuesCalled, false)
  assert.equal(page!.total, 3)
  assert.deepEqual(
    page!.items.map((r) => r.id).sort(),
    ['older-1', 'today-1', 'unset-1'],
  )
  assert.ok(page!.buckets.some((b) => b.key === 'd:earlier' && b.total === 1))
  assert.ok(page!.buckets.some((b) => b.key.startsWith('d:20') && b.total === 1))
  assert.ok(page!.buckets.some((b) => b.key === '' && b.total === 1))
})

test('indexed custom groups accept legacy count field without dropping non-empty buckets', async () => {
  const key = 'tag::tag-10::类型'
  const page = await listGroupedCollection({
    path: '/pages',
    groupBy: key,
    schema,
    packs: [{ id: 'tag-10', label: '代码提交', fields: [{ key: '类型', type: 'select' }] }],
    pageSize: 20,
    groupValues: async () =>
      [{ key: '功能优化', count: 2 }, { key: '', count: 1 }] as unknown as Array<{ key: string; total: number }>,
    list: async (input) => {
      const val = input.filters?.[key]
      if (val === '功能优化') return { items: [{ id: 'a' }, { id: 'b' }], total: 2 }
      return { items: [{ id: 'c' }], total: 1 }
    },
  })
  assert.deepEqual(
    page!.buckets.map((b) => [b.key, b.total]),
    [['功能优化', 2], ['', 1]],
  )
})
