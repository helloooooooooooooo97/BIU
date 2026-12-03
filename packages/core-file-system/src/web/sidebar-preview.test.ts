import { afterEach, test, vi } from 'vitest'
import assert from 'node:assert/strict'
import {
  getPreviewTotal,
  nextPreviewLimit,
  normalizeRecordEmoji,
  shouldFetchViewPreview,
  previewCacheKey,
  previewColumns,
  recordPreviewLabel,
  crumbRecordLabel,
  rememberPreviewTotal,
  rememberPreviewTotalForView,
  forgetPreviewTotalsForPath,
  invalidatePreviewTotals,
  SIDEBAR_PREVIEW_PAGE,
  VIEW_PREVIEW_IDLE_MS,
  whenListIdle,
  isPaintedListReady,
  markPaintedListReady,
  resetPaintedListReady,
  viewTotalKey,
} from './sidebar-preview.ts'

afterEach(() => {
  vi.useRealTimers()
  resetPaintedListReady()
})

test('record emoji keeps a short grapheme and clears empty', () => {
  assert.equal(normalizeRecordEmoji(' 🔥 '), '🔥')
  assert.equal(normalizeRecordEmoji(''), '')
  assert.equal(normalizeRecordEmoji('⭐🚀💥'), '⭐🚀')
})

test('record preview prefers label field then title', () => {
  assert.equal(recordPreviewLabel({ id: '1', title: '封面' }, 'title'), '封面')
  assert.equal(recordPreviewLabel({ id: '1', name: '插件' }), '插件')
  assert.equal(recordPreviewLabel({ id: 'abc' }), 'abc')
})

test('crumb record label skips id field so titles show in inspector', () => {
  assert.equal(crumbRecordLabel({ id: 'evt-194', title: '打开一条事件' }, 'id'), '打开一条事件')
  assert.equal(crumbRecordLabel({ id: 'evt-194', name: '周报' }, 'id'), '周报')
})

test('preview cache includes view query and filters', () => {
  const a = previewCacheKey('/tasks', { id: 'v1', sortField: 'id', sortDir: 'asc', filters: {}, query: '' })
  const b = previewCacheKey('/tasks', { id: 'v1', sortField: 'id', sortDir: 'asc', filters: { status: 'open' }, query: '' })
  assert.notEqual(a, b)
})

test('preview total key is cached per view', () => {
  const view = { id: 'v1', sortField: 'id', sortDir: 'asc' as const, filters: {}, query: '' }
  rememberPreviewTotal(viewTotalKey('/tasks', view), 12)
  assert.equal(getPreviewTotal(viewTotalKey('/tasks', view)), 12)
})

test('invalidatePreviewTotals drops cached counts so a write can refetch', () => {
  const view = { id: 'v1', sortField: 'id', sortDir: 'asc' as const, filters: {}, query: '' }
  rememberPreviewTotal(viewTotalKey('/tasks', view), 12)
  invalidatePreviewTotals()
  assert.equal(getPreviewTotal(viewTotalKey('/tasks', view)), undefined)
})

test('create/delete bump the open view total and drop sibling view counts', () => {
  invalidatePreviewTotals()
  const all = { id: 'builtin-all:/pages', sortField: 'title', sortDir: 'asc' as const, filters: {}, query: '', groupBy: 'shareScope' }
  const other = { id: 'stress', sortField: 'title', sortDir: 'asc' as const, filters: {}, query: '' }
  rememberPreviewTotal(viewTotalKey('/pages', all), 144)
  rememberPreviewTotal(viewTotalKey('/pages', other), 15)
  rememberPreviewTotalForView('/pages', all.id, 145)
  forgetPreviewTotalsForPath('/pages', `/pages\0${all.id}\0`)
  assert.equal(getPreviewTotal(viewTotalKey('/pages', all)), 145)
  assert.equal(getPreviewTotal(viewTotalKey('/pages', other)), undefined)
})

test('sidebar preview asks for the view group field so 全部 does not collapse into 未填', () => {
  assert.deepEqual(previewColumns({ groupBy: 'shareScope' }), ['title', 'emoji', 'mascot', 'parentId', 'shareScope'])
  assert.deepEqual(previewColumns({ groupBy: '' }), ['title', 'emoji', 'mascot', 'parentId'])
})

test('preview pages stay small and stop at max', () => {
  assert.equal(nextPreviewLimit(0, 500), SIDEBAR_PREVIEW_PAGE)
  assert.equal(nextPreviewLimit(20, 25), 5)
  assert.equal(nextPreviewLimit(100, 500), 0)
  assert.equal(nextPreviewLimit(25, 25), 0)
})

test('sidebar preview does not refetch the currently painted view', () => {
  const all = { id: 'builtin-all:/tasks' }
  const mine = { id: 'mine' }
  assert.equal(
    shouldFetchViewPreview({ path: '/tasks', view: all, collectionPath: '/tasks', activeViewId: all.id }),
    false,
  )
  assert.equal(
    shouldFetchViewPreview({ path: '/tasks', view: mine, collectionPath: '/tasks', activeViewId: all.id }),
    true,
  )
  assert.equal(
    shouldFetchViewPreview({ path: '/tasks', view: all, collectionPath: '/pages', activeViewId: all.id }),
    true,
  )
})

test('whenListIdle waits for the full idleMs delay and can be cancelled before firing', () => {
  vi.useFakeTimers()
  markPaintedListReady()
  assert.equal(VIEW_PREVIEW_IDLE_MS, 800)

  let fired = 0
  const cancel1 = whenListIdle(() => {
    fired += 1
  }, VIEW_PREVIEW_IDLE_MS)
  vi.advanceTimersByTime(400)
  assert.equal(fired, 0)
  vi.advanceTimersByTime(400)
  assert.equal(fired, 1)
  cancel1()

  let cancelledFired = 0
  const cancel2 = whenListIdle(() => {
    cancelledFired += 1
  }, VIEW_PREVIEW_IDLE_MS)
  vi.advanceTimersByTime(300)
  cancel2()
  vi.advanceTimersByTime(1000)
  assert.equal(cancelledFired, 0)
})

test('sidebar preview waits until the painted list is marked ready', () => {
  resetPaintedListReady()
  assert.equal(isPaintedListReady(), false)
  markPaintedListReady()
  assert.equal(isPaintedListReady(), true)
  resetPaintedListReady()
  assert.equal(isPaintedListReady(), false)
})
