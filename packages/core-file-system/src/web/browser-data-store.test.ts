import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createBrowserDataStore } from './browser-data-store.ts'

test('createBrowserDataStore handles atomic cache hydration and in-place SSE delta mutations', () => {
  const store = createBrowserDataStore()
  store.getState().hydrateFromCache({
    items: [
      { id: 'r1', title: 'Alpha', status: 'todo' },
      { id: 'r2', title: 'Beta', status: 'doing' },
    ],
    total: 2,
    groupBuckets: [
      { key: 'todo', label: 'Todo', rows: [{ id: 'r1', title: 'Alpha', status: 'todo' }], total: 1 },
      { key: 'doing', label: 'Doing', rows: [{ id: 'r2', title: 'Beta', status: 'doing' }], total: 1 },
    ],
  })

  assert.equal(store.getState().items.length, 2)
  assert.equal(store.getState().total, 2)

  // In-place update delta
  const updated = store.getState().applyRecordDelta(
    { op: 'update', collection: '/tasks', recordId: 'r1', patch: { title: 'Alpha Renamed' } },
    true,
  )
  assert.equal(updated, true)
  assert.equal(store.getState().items[0]?.title, 'Alpha Renamed')
  assert.equal(store.getState().groupBuckets[0]?.rows[0]?.title, 'Alpha Renamed')

  // No-op update does not trigger state churn
  const beforeItems = store.getState().items
  const noop = store.getState().applyRecordDelta(
    { op: 'update', collection: '/tasks', recordId: 'r1', patch: { title: 'Alpha Renamed' } },
    true,
  )
  assert.equal(noop, false)
  assert.equal(store.getState().items, beforeItems)

  // In-place delete delta updates items, total, and grouped bucket count atomically
  const deleted = store.getState().applyRecordDelta(
    { op: 'delete', collection: '/tasks', recordId: 'r2' },
    true,
  )
  assert.equal(deleted, true)
  assert.equal(store.getState().items.length, 1)
  assert.equal(store.getState().total, 1)
  assert.equal(store.getState().groupBuckets[1]?.rows.length, 0)
  assert.equal(store.getState().groupBuckets[1]?.total, 0)
})
