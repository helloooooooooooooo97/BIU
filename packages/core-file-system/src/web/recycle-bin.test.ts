import { test } from 'vitest'
import assert from 'node:assert/strict'
import { isSystemCollection, TRASH_COLLECTION_PATH } from '../paths.ts'
import { trashCollection, type TrashStore } from '../host/trash-collection.ts'
import { stampRecordId } from '../host/tags-collection.ts'

test('recycle bin is a registered /trash system table with restore and purge-delete actions', async () => {
  assert.equal(TRASH_COLLECTION_PATH, '/trash')
  assert.equal(isSystemCollection(TRASH_COLLECTION_PATH), true)

  const calls: Array<{ op: 'restore' | 'remove'; path: string; query: unknown }> = []
  const store: TrashStore = {
    async listTrash() {
      return {
        items: [
          {
            id: 'p1',
            path: '/pages/p1',
            collection: '/pages',
            collectionLabel: '页面',
            title: '已删除文档',
            deletedAt: 1700000000000,
          },
        ],
      }
    },
    async restore(path, query) {
      calls.push({ op: 'restore', path, query })
      return { ok: true }
    },
    async remove(path, query) {
      calls.push({ op: 'remove', path, query })
      return { ok: true }
    },
  }

  const spec = trashCollection(store)
  assert.equal(spec.path, '/trash')
  assert.equal(spec.records?.create, false)
  assert.equal(spec.records?.update, false)
  assert.equal(spec.records?.delete, false)

  const restoreAction = spec.actions?.find((a) => a.id === 'restore')
  const deleteAction = spec.actions?.find((a) => a.id === 'delete')
  assert.ok(restoreAction)
  assert.ok(deleteAction)

  const rowId = stampRecordId('/pages', 'p1')
  await restoreAction.run!(rowId, {} as never)
  await deleteAction.run!(rowId, {} as never)

  assert.deepEqual(calls, [
    { op: 'restore', path: '/pages', query: { ids: ['p1'] } },
    { op: 'remove', path: '/pages', query: { ids: ['p1'], purge: true } },
  ])
})
