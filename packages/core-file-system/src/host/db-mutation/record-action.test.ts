import assert from 'node:assert/strict'
import { test } from 'vitest'
import type { CollectionSpec } from '@biu/type-file-system'
import { executeRecordAction } from './record-action.ts'
import type { DatabaseMutationHost } from './types.ts'

function makeHost(spec: CollectionSpec): DatabaseMutationHost {
  return {
    rewriteOverviewRecordPath: () => null,
    collection: (pathOrId: string) => (pathOrId === spec.path ? spec : undefined),
  } as unknown as DatabaseMutationHost
}

test('executeRecordAction lists allowed action ids when action is unknown', async () => {
  const spec = {
    path: '/pages',
    get: async () => ({ id: 'p1', title: 'Page 1' }),
    actions: [
      { id: 'delete', label: '删除' },
      { id: 'archive', label: '归档' },
    ],
  } as unknown as CollectionSpec

  await assert.rejects(
    () => executeRecordAction(makeHost(spec), '/pages/p1', 'bogus', undefined, async () => ({ kind: 'deleted', path: '/pages', ids: [] })),
    /unknown action: bogus\. Allowed: delete, archive/,
  )
})

test('executeRecordAction reports (none) when collection has no actions', async () => {
  const spec = {
    path: '/notes',
    get: async () => ({ id: 'n1', title: 'Note 1' }),
  } as unknown as CollectionSpec

  await assert.rejects(
    () => executeRecordAction(makeHost(spec), '/notes/n1', 'bogus', undefined, async () => ({ kind: 'deleted', path: '/notes', ids: [] })),
    /unknown action: bogus\. Allowed: \(none\)/,
  )
})
