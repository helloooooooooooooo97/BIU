/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test, vi } from 'vitest'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { CollectionBrowser } from './browser.tsx'
import type { SavedView } from './saved-view.ts'
import { ViewOrderMenu } from './view-order-menu.tsx'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

const SAMPLE_VIEWS: SavedView[] = [
  { id: 'v1', name: '全部视图', mode: 'table', sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: ['title'] },
  { id: 'v2', name: '我负责的', mode: 'table', sortField: 'updatedAt', sortDir: 'desc', filters: {}, columns: ['title'] },
]

test('ViewOrderMenu renders SearchableFlyout with copy and drag grip, without rename button or checkmark', () => {
  const onCopy = vi.fn()
  const onSelect = vi.fn()
  const view = render(
    createElement(ViewOrderMenu, {
      views: SAMPLE_VIEWS,
      activeViewId: 'v1',
      onSelect,
      onCopy,
      onDelete: () => undefined,
      onReorder: () => undefined,
      onAdd: () => undefined,
    }),
  )

  const menu = view.container.querySelector('.fsdb-tool-flyout.tasks-viewdd-menu')
  assert.ok(menu)
  assert.ok(menu.querySelector('input.tasks-sort-search'))
  assert.equal(menu.querySelector('[title="重命名"]'), null)
  assert.equal(menu.querySelector('.tasks-viewdd-check'), null)
  assert.ok(menu.querySelector('[data-testid="fsdb-view-drag-v1"], .fsdb-dnd-grip, button[aria-roledescription="sortable"]'))

  const copyBtn = menu.querySelector<HTMLButtonElement>('button[title="拷贝视图"]')
  assert.ok(copyBtn)
  fireEvent.click(copyBtn)
  assert.equal(onCopy.mock.calls.length, 1)
  assert.equal(onCopy.mock.calls[0]?.[0]?.id, 'v1')
})

test('toolbar shows only the current view tab that opens the view menu, with bulk slot and no duplicate lock chip', async () => {
  const prevRO = globalThis.ResizeObserver
  const prevCSS = globalThis.CSS
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  globalThis.CSS = { ...prevCSS, escape: (s: string) => s } as unknown as typeof CSS
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input)
    if (url.includes('/api/db/list')) {
      return new Response(
        JSON.stringify({
          items: [{ id: 'r1', title: '条目一', createdAt: 1, updatedAt: 1 }],
          total: 1,
          schema: { fields: { title: { type: 'string', label: '标题', writable: true } } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify({ views: [], items: [], total: 0 }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  })

  try {
    const view = render(
      createElement(CollectionBrowser, {
        collectionPath: '/view-tabs-test',
        title: '测试集合',
        blurb: '',
        externalViews: {
          views: SAMPLE_VIEWS,
          activeViewId: 'v1',
        },
      }),
    )

    await waitFor(() => {
      assert.ok(view.queryByTestId('fsdb-view-tab'))
    })

    // Only the current view tab is shown (no switcher strip, no more button, no duplicate source lock chip)
    const tab = view.getByTestId('fsdb-view-tab')
    assert.ok(tab.textContent && tab.textContent.trim().length > 0)
    assert.equal(view.queryByTestId('fsdb-view-more'), null)
    assert.equal(view.container.querySelector('.tasks-viewtabs-measure'), null)
    assert.equal(view.container.querySelector('[title="按当前数据类型筛选，不可更改"]'), null)
    assert.ok(view.container.querySelector('.tasks-toolbar-left'))

    // Clicking the active view tab opens the view menu flyout
    fireEvent.click(tab)
    await waitFor(
      () => {
        assert.ok(document.body.querySelector('.tasks-viewdd-menu'))
      },
      { timeout: 5000 },
    )
  } finally {
    globalThis.ResizeObserver = prevRO
    globalThis.CSS = prevCSS
  }

  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(css, /\.tasks-viewtabs\{[^}]*overflow:visible/)
  assert.doesNotMatch(css, /tasks-viewtabs-measure/)
  assert.doesNotMatch(css, /\.tasks-viewtabs\.is-collapsed/)
  assert.match(css, /\.tasks-viewdd-wrap:has\(\.tasks-viewdd-menu\)\{[^}]*z-index:var\(--biu-z-float\)/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar\{[^}]*z-index:50/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar-right:has\(\.fsdb-query-menu\)/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar-right:has\(\.fsdb-query-menu\),\.fsdb-page \.tasks-toolbar-right:has\(\.tasks-sort-menu\),\.fsdb-page \.tasks-toolbar-right:has\(\.tasks-filter-menu\)\{[^}]*z-index:var\(--biu-z-float\)/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar:has\(\.fsdb-query-menu\) \.tasks-toolbar-left/)
  assert.match(css, /\.fsdb-page \.tasks-toolbar:has\(\.fsdb-query-menu\),\.fsdb-page \.tasks-toolbar:has\(\.tasks-sort-menu\),\.fsdb-page \.tasks-toolbar:has\(\.tasks-filter-menu\),\.fsdb-page \.tasks-toolbar:has\(\.tasks-viewdd-menu\)[^{]*\{[^}]*z-index:var\(--biu-z-dropdown\)/)
  assert.match(css, /\.fsdb-page \.fsdb-query-menu,\.fsdb-page \.tasks-sort-menu,\.fsdb-page \.tasks-filter-menu,\.fsdb-page \.tasks-viewdd-menu\{[^}]*z-index:120/)
  assert.match(css, /\.fsdb-page:has\(\.tasks-viewdd-menu\) \.fsdb-workspace[^{]*\{[^}]*overflow:hidden/)
  assert.match(css, /\.fsdb-query-flyout\.fsdb-page\{[^}]*position:relative/)
  assert.doesNotMatch(css, /\.fsdb-query-flyout\.fsdb-page\{[^}]*pointer-events:none/)
  assert.match(css, /\.fsdb-page:has\(\.fsdb-query-menu\)/)
  assert.match(css, /\.fsdb-page \.tasks-filter-btn-wrap:has\(\.fsdb-query-menu\)/)
  assert.match(css, /\.fsdb-page \.tasks-table-wrap\{[^}]*z-index:0/)
  assert.match(css, /\.fsdb-bulk-slot\{[^}]*display:inline-flex/)
  assert.doesNotMatch(css, /--fsdb-bulk-shift/)
})
