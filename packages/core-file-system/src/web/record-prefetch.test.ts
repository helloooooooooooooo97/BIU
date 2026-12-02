/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { afterEach, test, vi } from 'vitest'
import {
  cancelRecordPrefetch,
  clearRecordPrefetchCache,
  invalidatePrefetchedForFsdbChange,
  patchPrefetchedRecord,
  peekPrefetchedContent,
  peekPrefetchedRecord,
  prefetchRecordNow,
  scheduleRecordPrefetch,
} from './record-prefetch.ts'

afterEach(() => {
  clearRecordPrefetchCache()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

test('scheduleRecordPrefetch debounces hover and cancels when pointer leaves early', async () => {
  vi.useFakeTimers()
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/api/db/read')) {
        return new Response(JSON.stringify({ value: { id: 'p1', title: '预热页' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ value: '# 预热正文', version: 3 }), { status: 200 })
    }),
  )

  scheduleRecordPrefetch('/pages/p1', { delayMs: 60 })
  await vi.advanceTimersByTimeAsync(30)
  cancelRecordPrefetch('/pages/p1')
  await vi.advanceTimersByTimeAsync(100)
  assert.equal(calls.length, 0)

  scheduleRecordPrefetch('/pages/p1', { delayMs: 60 })
  await vi.advanceTimersByTimeAsync(65)
  assert.equal(calls.length, 2)
  assert.equal(peekPrefetchedRecord('/pages/p1')?.title, '预热页')
  assert.equal(peekPrefetchedContent('/pages/p1')?.value, '# 预热正文')
  assert.equal(peekPrefetchedContent('/pages/p1')?.version, 3)

  patchPrefetchedRecord('/pages/p1', { title: '乐观改名' })
  assert.equal(peekPrefetchedRecord('/pages/p1')?.title, '乐观改名')

  // content-only fsdb change only invalidates content, preserving record metadata
  invalidatePrefetchedForFsdbChange({ scope: 'content', path: '/pages/p1' })
  assert.equal(peekPrefetchedRecord('/pages/p1')?.title, '乐观改名')
  assert.equal(peekPrefetchedContent('/pages/p1'), null)

  // collection-level fsdb change invalidates records in that collection
  invalidatePrefetchedForFsdbChange({ scope: 'records', path: '/pages' })
  assert.equal(peekPrefetchedRecord('/pages/p1'), null)
})

test('prefetchRecordNow deduplicates concurrent requests and respects fresh cache', async () => {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      if (url.includes('/api/db/read')) {
        return new Response(JSON.stringify({ value: { id: 'p2', title: '秒开页' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ value: 'body', version: 1 }), { status: 200 })
    }),
  )

  prefetchRecordNow('/pages/p2')
  prefetchRecordNow('/pages/p2')
  await vi.waitFor(() => {
    assert.equal(peekPrefetchedRecord('/pages/p2')?.title, '秒开页')
    assert.equal(peekPrefetchedContent('/pages/p2')?.value, 'body')
  })
  assert.equal(calls.length, 2)

  // Fresh cache hit does not issue duplicate network requests
  prefetchRecordNow('/pages/p2')
  assert.equal(calls.length, 2)
})
