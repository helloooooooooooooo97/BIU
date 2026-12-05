import { afterEach, test } from 'vitest'
import assert from 'node:assert/strict'
import {
  SIDEBAR_PROJECT_COLLAPSE_KEY,
  useSidebarCollapseStore,
} from './sidebar-collapse-store.ts'

afterEach(() => {
  localStorage.clear()
  useSidebarCollapseStore.setState({ collapsed: {} })
})

test('useSidebarCollapseStore toggles, expands, and persists collapsed state', () => {
  useSidebarCollapseStore.getState().toggle('section-a')
  assert.equal(useSidebarCollapseStore.getState().collapsed['section-a'], true)

  const raw = localStorage.getItem(SIDEBAR_PROJECT_COLLAPSE_KEY)
  assert.ok(raw)
  const parsed = JSON.parse(raw) as { state: { collapsed: Record<string, boolean> } }
  assert.equal(parsed.state.collapsed['section-a'], true)

  useSidebarCollapseStore.getState().expand('section-a')
  assert.equal(useSidebarCollapseStore.getState().collapsed['section-a'], false)
})

test('useSidebarCollapseStore rehydrates from localStorage', () => {
  localStorage.setItem(
    SIDEBAR_PROJECT_COLLAPSE_KEY,
    JSON.stringify({ state: { collapsed: { '/tmp/proj': true } }, version: 0 }),
  )
  useSidebarCollapseStore.persist.rehydrate()
  assert.equal(useSidebarCollapseStore.getState().collapsed['/tmp/proj'], true)
})
