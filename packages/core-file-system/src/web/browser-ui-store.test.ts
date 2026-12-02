import assert from 'node:assert/strict'
import { afterEach, test } from 'vitest'
import {
  clearDockTip,
  clearPaneHoveredRow,
  setDockTip,
  setPaneHoveredRow,
  useBrowserUiStore,
} from './browser-ui-store.ts'

afterEach(() => {
  clearDockTip()
  clearPaneHoveredRow('pane-a')
  clearPaneHoveredRow('pane-b')
})

test('browser-ui-store deduplicates identical hover updates and isolates per-pane state', () => {
  let changes = 0
  const unsub = useBrowserUiStore.subscribe(() => {
    changes += 1
  })
  const el = { tagName: 'BUTTON' } as unknown as HTMLElement

  setDockTip({ text: '编辑', anchor: el })
  setDockTip({ text: '编辑', anchor: el })
  assert.equal(changes, 1)

  setPaneHoveredRow('pane-a', 'r1')
  setPaneHoveredRow('pane-a', 'r1')
  assert.equal(changes, 2)
  assert.equal(useBrowserUiStore.getState().hoveredRowByPane['pane-a'], 'r1')
  assert.equal(useBrowserUiStore.getState().hoveredRowByPane['pane-b'], undefined)

  clearDockTip()
  clearDockTip()
  assert.equal(changes, 3)

  unsub()
})
