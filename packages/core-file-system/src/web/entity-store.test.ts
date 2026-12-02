import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  clearEntityStore,
  invalidateEntityPrefix,
  patchEntity,
  peekEntity,
  removeEntity,
  subscribeEntity,
  upsertEntities,
  upsertEntity,
} from './entity-store.ts'

afterEach(() => {
  clearEntityStore()
})

test('entity store isolates single-record subscribers and skips identical writes', () => {
  upsertEntities('/pages', [
    { id: 'p1', title: '页面 A', status: 'open' },
    { id: 'p2', title: '页面 B', status: 'open' },
  ])
  assert.equal(peekEntity('/pages/p1')?.title, '页面 A')
  assert.equal(peekEntity('/pages/p2')?.title, '页面 B')

  let p1Hits = 0
  let p2Hits = 0
  const unsub1 = subscribeEntity('/pages/p1', () => {
    p1Hits += 1
  })
  const unsub2 = subscribeEntity('/pages/p2', () => {
    p2Hits += 1
  })

  // Identical patch must not notify
  patchEntity('/pages/p1', { title: '页面 A' })
  assert.equal(p1Hits, 0)
  assert.equal(p2Hits, 0)

  // Updating p1 notifies ONLY p1 subscribers, NEVER p2
  patchEntity('/pages/p1', { title: '页面 A（改）' })
  assert.equal(p1Hits, 1)
  assert.equal(p2Hits, 0)
  assert.equal(peekEntity('/pages/p1')?.title, '页面 A（改）')

  // Upserting p2 notifies ONLY p2
  upsertEntity('/pages', { id: 'p2', title: '页面 B', status: 'done' })
  assert.equal(p1Hits, 1)
  assert.equal(p2Hits, 1)

  // Remove and prefix invalidation
  removeEntity('/pages/p1')
  assert.equal(peekEntity('/pages/p1'), undefined)
  assert.equal(peekEntity('/pages/p2')?.status, 'done')

  invalidateEntityPrefix('/pages')
  assert.equal(peekEntity('/pages/p2'), undefined)

  unsub1()
  unsub2()
})
