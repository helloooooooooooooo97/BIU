import { test } from 'vitest'
import assert from 'node:assert/strict'
import { createDataSidebarHost, type DataSidebarLive } from './data-sidebar-host.ts'

const sample = {
  tables: [],
  collectionPath: '/pages',
  title: '页面',
  views: [],
  activeViewId: null,
  onApplyView: () => undefined,
  onDeleteView: () => undefined,
  onAddView: () => undefined,
} as DataSidebarLive

test('createDataSidebarHost isolates live state', () => {
  const applied: string[] = []
  const liveSample: DataSidebarLive = {
    ...sample,
    onApplyView: (view) => {
      applied.push(view.id)
    },
  }
  const a = createDataSidebarHost()
  const b = createDataSidebarHost()
  a.publish(liveSample)
  const snap = a.getLive()
  assert.ok(snap)
  assert.equal(snap.collectionPath, liveSample.collectionPath)
  assert.equal(snap.title, liveSample.title)
  assert.equal(snap.tables, liveSample.tables)
  assert.equal(snap.views, liveSample.views)
  assert.equal(snap.activeViewId, liveSample.activeViewId)
  snap.onApplyView({ id: 'v1' } as never)
  assert.deepEqual(applied, ['v1'])
  assert.equal(b.getLive(), null)
  a.reset()
  assert.equal(a.getLive(), null)
})
