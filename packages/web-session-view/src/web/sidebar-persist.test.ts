import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import {
  getSidebarPersist,
  setSidebarPersist,
  useSidebarPersistStore,
  SIDEBAR_PERSIST,
} from './sidebar-persist.ts'

afterEach(() => {
  localStorage.clear()
  useSidebarPersistStore.setState({ values: {} })
})

test('setSidebarPersist writes and reads through the persisted zustand store', () => {
  assert.equal(getSidebarPersist(SIDEBAR_PERSIST.collapsed), null)
  setSidebarPersist(SIDEBAR_PERSIST.collapsed, '1')
  setSidebarPersist(SIDEBAR_PERSIST.viewsOpen('/pages'), '0')
  assert.equal(getSidebarPersist(SIDEBAR_PERSIST.collapsed), '1')
  assert.equal(getSidebarPersist(SIDEBAR_PERSIST.viewsOpen('/pages')), '0')

  const raw = localStorage.getItem('cordis.sidebar.persist')
  assert.ok(raw)
  const parsed = JSON.parse(raw) as { state: { values: Record<string, string> } }
  assert.equal(parsed.state.values[SIDEBAR_PERSIST.collapsed], '1')
  assert.equal(parsed.state.values[SIDEBAR_PERSIST.viewsOpen('/pages')], '0')
})

test('useSidebarPersistStore rehydrates from cordis.sidebar.persist', () => {
  localStorage.setItem(
    'cordis.sidebar.persist',
    JSON.stringify({ state: { values: { [SIDEBAR_PERSIST.width]: '280' } }, version: 0 }),
  )
  useSidebarPersistStore.persist.rehydrate()
  assert.equal(getSidebarPersist(SIDEBAR_PERSIST.width), '280')
})
