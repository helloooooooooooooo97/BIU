import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { Context } from 'cordis'
import { isSessionDeletedAsync, liveSessionItemsAsync, openSessionHttpPayload } from './chat-runtime.ts'

function fakeCtx(
  tags: Record<string, unknown>,
  sessions?: Record<string, unknown>,
) {
  return {
    get: (name: string) => (name === 'database' ? { tags } : undefined),
    sessions,
    agents: { isBusy: () => false },
  } as unknown as Context
}

test('liveSessionItemsAsync & isSessionDeletedAsync use native async TagStore methods without calling sync SQLite handles', async () => {
  const syncTrap = () => {
    throw new Error('SQLite sync database handle is not available in PostgreSQL mode')
  }
  const deleted = new Set(['s-deleted'])
  const ctx = fakeCtx(
    {
      deletedIds: syncTrap,
      isDeleted: syncTrap,
      deletedIdsAsync: async () => deleted,
      isDeletedAsync: async (_col: string, id: string) => deleted.has(id),
    },
    {
      get: async (id: string) => ({ id, version: 1, events: [] }),
      inWorkspaceAsync: async () => true,
      inWorkspace: syncTrap,
    },
  )

  const out = await liveSessionItemsAsync(ctx, [{ id: 's-live' }, { id: 's-deleted' }])
  assert.deepEqual(
    out.map((item) => item.id),
    ['s-live'],
  )

  assert.equal(await isSessionDeletedAsync(ctx, 's-deleted'), true)
  assert.equal(await isSessionDeletedAsync(ctx, 's-live'), false)

  // openSessionHttpPayload must also use async isDeletedAsync (no PG 500 sync trap)
  const openedDeleted = await openSessionHttpPayload(ctx, 's-deleted', 50)
  assert.equal(openedDeleted.status, 404)

  const openedLive = await openSessionHttpPayload(ctx, 's-live', 50)
  assert.equal(openedLive.status, 200)
})

test('liveSessionItemsAsync & isSessionDeletedAsync fall back to sync methods only for legacy test mocks', async () => {
  const ctx = fakeCtx({
    deletedIds: () => new Set(['b']),
    isDeleted: (_col: string, id: string) => id === 'b',
  })
  const out = await liveSessionItemsAsync(ctx, [{ id: 'a' }, { id: 'b' }, { id: 'c' }])
  assert.deepEqual(
    out.map((item) => item.id),
    ['a', 'c'],
  )
  assert.equal(await isSessionDeletedAsync(ctx, 'b'), true)
  assert.equal(await isSessionDeletedAsync(ctx, 'a'), false)
})

test('liveSessionItemsAsync & isSessionDeletedAsync are no-ops when database port is absent', async () => {
  const ctx = { get: () => undefined } as unknown as Context
  const items = [{ id: 'a' }, { id: 'b' }]
  assert.deepEqual(await liveSessionItemsAsync(ctx, items), items)
  assert.equal(await isSessionDeletedAsync(ctx, 'a'), false)
})
