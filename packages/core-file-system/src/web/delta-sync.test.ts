import assert from 'node:assert/strict'
import { test } from 'vitest'
import { compactRecordDelta, parseDatabaseChannel, fsdbChangeDetail, type DbRecord, type FsdbRecordDelta } from '@biu/type-file-system'
import { canApplyDeltaInPlace, patchRecordsWithDelta } from './delta-sync.ts'

const ROWS: DbRecord[] = [
  { id: 'r1', title: 'Alpha', status: 'todo', priority: 'p1' },
  { id: 'r2', title: 'Beta', status: 'doing', priority: 'p2' },
]

test('compactRecordDelta validates wire payload and drops oversized/content fields', () => {
  const valid = compactRecordDelta({
    op: 'update',
    collection: '/tasks',
    recordId: 'r1',
    patch: { title: 'Updated', priority: 'p0' },
    rev: 123,
  })
  assert.deepEqual(valid, {
    op: 'update',
    collection: '/tasks',
    recordId: 'r1',
    patch: { title: 'Updated', priority: 'p0' },
    rev: 123,
  })

  // Oversized or content body falls back to undefined (triggers normal refetch)
  assert.equal(
    compactRecordDelta({ op: 'update', collection: '/tasks', recordId: 'r1', patch: { content: 'abc' } }),
    undefined,
  )
  assert.equal(
    compactRecordDelta({ op: 'update', collection: '/tasks', recordId: 'r1', patch: { title: 'x'.repeat(5000) } }),
    undefined,
  )

  const parsed = parseDatabaseChannel({
    ts: Date.now(),
    scope: 'records',
    path: '/tasks',
    delta: valid,
  })
  assert.ok(parsed?.delta)
  const detail = fsdbChangeDetail(parsed!)
  assert.equal(detail?.scope, 'records')
  assert.deepEqual(detail?.scope === 'records' ? detail.delta : undefined, valid)
})

test('canApplyDeltaInPlace allows 0-HTTP patch when mutated fields do not affect filter/sort/group', () => {
  const delta: FsdbRecordDelta = {
    op: 'update',
    collection: '/tasks',
    recordId: 'r1',
    patch: { title: 'Renamed' },
  }
  assert.equal(
    canApplyDeltaInPlace(delta, {
      dataPath: '/tasks',
      filter: { status: 'todo' },
      sortField: 'priority',
      groupBy: 'status',
      records: ROWS,
      total: 2,
    }),
    true,
  )

  // Mutating grouped/sorted/filtered field must fall back to server reload
  assert.equal(
    canApplyDeltaInPlace(
      { op: 'update', collection: '/tasks', recordId: 'r1', patch: { status: 'done' } },
      {
        dataPath: '/tasks',
        filter: { status: 'todo' },
        sortField: 'priority',
        groupBy: 'status',
        records: ROWS,
        total: 2,
      },
    ),
    false,
  )

  // Active search query falls back to server reload
  assert.equal(
    canApplyDeltaInPlace(delta, {
      dataPath: '/tasks',
      q: 'Alp',
      records: ROWS,
      total: 2,
    }),
    false,
  )

  // Delete without extra pages is applied in place; with extra pages falls back to top up
  assert.equal(
    canApplyDeltaInPlace(
      { op: 'delete', collection: '/tasks', recordId: 'r1' },
      { dataPath: '/tasks', records: ROWS, total: 2 },
    ),
    true,
  )
  assert.equal(
    canApplyDeltaInPlace(
      { op: 'delete', collection: '/tasks', recordId: 'r1' },
      { dataPath: '/tasks', records: ROWS, total: 50 },
    ),
    false,
  )
})

test('patchRecordsWithDelta updates or removes matching rows immutably', () => {
  const updated = patchRecordsWithDelta(ROWS, {
    op: 'update',
    collection: '/tasks',
    recordId: 'r2',
    patch: { title: 'Beta 2' },
  })
  assert.equal(updated.changed, true)
  assert.equal(updated.next[1]?.title, 'Beta 2')
  assert.equal(ROWS[1]?.title, 'Beta')

  const noop = patchRecordsWithDelta(ROWS, {
    op: 'update',
    collection: '/tasks',
    recordId: 'r2',
    patch: { title: 'Beta' },
  })
  assert.equal(noop.changed, false)
  assert.equal(noop.next, ROWS)

  const deleted = patchRecordsWithDelta(ROWS, {
    op: 'delete',
    collection: '/tasks',
    recordId: 'r1',
  })
  assert.equal(deleted.changed, true)
  assert.equal(deleted.removed, true)
  assert.equal(deleted.next.length, 1)
  assert.equal(deleted.next[0]?.id, 'r2')
})
