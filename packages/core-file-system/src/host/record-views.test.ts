import { test } from 'vitest'
import assert from 'node:assert/strict'
import { SqliteAsyncDriver } from '@biu/host-drivers-local/sqlite-driver'
import { RecordViewsStore, wrapCollectionRecordViews } from './record-views.ts'
import { REQUIRED_RECORD_FIELDS, type CollectionSpec } from '@biu/type-file-system'

test('record view catalogs persist when recordViews builtin is enabled and skip minimal collections', async () => {
  const store = new RecordViewsStore(new SqliteAsyncDriver({ path: ':memory:' }), { ownsDriver: true })
  const rows = new Map([['n1', { id: 'n1', title: '笔记' }]])
  const spec = wrapCollectionRecordViews(
    {
      id: 'notes',
      path: '/notes',
      schema: { builtins: ['recordViews'], fields: { ...REQUIRED_RECORD_FIELDS, title: { type: 'string' } } },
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
    } as CollectionSpec,
    store,
  )
  await spec.update!('n1', {
    layouts: [{ id: 'need', name: '需求', contentViewId: 'doc', propViewId: 'table' }],
  })
  const got = await spec.get('n1')
  assert.equal((got?.layouts as Array<{ id: string }>)[0]?.id, 'builtin-default')
  assert.equal((got?.layouts as Array<{ name: string }>)[1]?.name, '需求')
  assert.equal('layouts' in (rows.get('n1') ?? {}), false)

  // 未启用 recordViews 的极简集合不挂载 views / propViews / layouts
  const minimalSpec = wrapCollectionRecordViews(
    {
      id: 'minimal',
      path: '/minimal',
      schema: { fields: { title: { type: 'string' } } },
      list: () => [{ id: 'm1', title: '纯数据' }],
      get: (id) => (id === 'm1' ? { id: 'm1', title: '纯数据' } : null),
    } as CollectionSpec,
    store,
  )
  const minimalGot = await minimalSpec.get('m1')
  assert.equal('views' in (minimalGot ?? {}), false)
  assert.equal('propViews' in (minimalGot ?? {}), false)
  assert.equal('layouts' in (minimalGot ?? {}), false)
})
