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

  // Delete is always applied in place (both full lists and paginated tables) without forcing full HTTP reload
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
    true,
  )
})

test('canApplyDeltaInPlace and patchRecordsWithDelta reposition updatedAt-sorted updates locally via binary insert', () => {
  const datedRows: DbRecord[] = [
    { id: 'p3', title: 'Newest', updatedAt: 3000 },
    { id: 'p2', title: 'Middle', updatedAt: 2000 },
    { id: 'p1', title: 'Oldest', updatedAt: 1000 },
  ]
  const updateDelta: FsdbRecordDelta = {
    op: 'update',
    collection: '/pages',
    recordId: 'p1',
    patch: { title: 'Edited Oldest', updatedAt: 4000 },
  }

  // Page 0 paginated table: bumping updatedAt moves row to index 0, safely within loaded window!
  assert.equal(
    canApplyDeltaInPlace(updateDelta, {
      dataPath: '/pages',
      sortField: 'updatedAt',
      sortDir: 'desc',
      sorts: [{ field: 'updatedAt', dir: 'desc' }],
      records: datedRows,
      total: 500,
      offset: 0,
    }),
    true,
  )

  const patched = patchRecordsWithDelta(datedRows, updateDelta, {
    sortField: 'updatedAt',
    sorts: [{ field: 'updatedAt', dir: 'desc' }],
  })
  assert.equal(patched.changed, true)
  assert.deepEqual(
    patched.next.map((r) => r.id),
    ['p1', 'p3', 'p2'],
  )
  assert.equal(patched.next[0]?.title, 'Edited Oldest')

  // Middle page (offset > 0): moving above first row crosses out of window -> falls back to server reload
  assert.equal(
    canApplyDeltaInPlace(updateDelta, {
      dataPath: '/pages',
      sortField: 'updatedAt',
      sorts: [{ field: 'updatedAt', dir: 'desc' }],
      records: datedRows,
      total: 500,
      offset: 20,
    }),
    false,
  )

  // Middle page (offset > 0): update staying within [first, last] bounds applies in place!
  assert.equal(
    canApplyDeltaInPlace(
      { op: 'update', collection: '/pages', recordId: 'p1', patch: { updatedAt: 2500 } },
      {
        dataPath: '/pages',
        sortField: 'updatedAt',
        sorts: [{ field: 'updatedAt', dir: 'desc' }],
        records: datedRows,
        total: 500,
        offset: 20,
      },
    ),
    true,
  )
})

test('canApplyDeltaInPlace and patchRecordsWithDelta support in-place create matching active view filter', () => {
  const sortedRows: DbRecord[] = [
    { id: 't3', title: 'Three', status: 'todo', updatedAt: 300 },
    { id: 't1', title: 'One', status: 'todo', updatedAt: 100 },
  ]
  const createMatching = {
    op: 'create' as const,
    collection: '/tasks',
    recordId: 't2',
    record: { id: 't2', title: 'Two', status: 'todo', updatedAt: 200 },
  }
  const createNonMatching = {
    op: 'create' as const,
    collection: '/tasks',
    recordId: 't4',
    record: { id: 't4', title: 'Four', status: 'done', updatedAt: 400 },
  }

  assert.equal(
    canApplyDeltaInPlace(createMatching, {
      dataPath: '/tasks',
      filter: { status: 'todo' },
      sorts: [{ field: 'updatedAt', dir: 'desc' }],
      records: sortedRows,
      total: 2,
    }),
    true,
  )
  assert.equal(
    canApplyDeltaInPlace(createNonMatching, {
      dataPath: '/tasks',
      filter: { status: 'todo' },
      sorts: [{ field: 'updatedAt', dir: 'desc' }],
      records: sortedRows,
      total: 2,
    }),
    false,
  )

  const inserted = patchRecordsWithDelta(sortedRows, createMatching, {
    sorts: [{ field: 'updatedAt', dir: 'desc' }],
  })
  assert.equal(inserted.changed, true)
  assert.equal(inserted.added, true)
  assert.deepEqual(
    inserted.next.map((r) => r.id),
    ['t3', 't2', 't1'],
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
