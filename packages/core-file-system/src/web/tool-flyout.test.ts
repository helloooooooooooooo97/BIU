/** @vitest-environment jsdom */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { createElement } from 'react'
import { afterEach, test } from 'vitest'
import { cleanup, render } from '@testing-library/react'
import { ensureDbSearchStyle } from '@biu/biu-ui/db-search'
import { VisibleColumnsFlyout } from './column-order-menu.tsx'
import { CheckRow } from './controls.tsx'
import { SearchableFlyout } from './flyout-search.tsx'
import { LayoutPrefsMenu } from './layout-prefs-menu.tsx'
import { getPagePrefs } from './page-width.ts'
import { SortQueryMenu } from './query-menus.tsx'
import { ViewOrderMenu } from './view-order-menu.tsx'

afterEach(() => {
  cleanup()
})

test('toolbar flyouts share one fsdb-tool-flyout shell', () => {
  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  const start = css.indexOf('/* 工具浮窗外壳 */')
  assert.ok(start >= 0)
  const block = css.slice(start)
  const shell = block.match(/\.fsdb-tool-flyout,[^{]+\{[^}]+\}/)
  assert.ok(shell)
  const rule = shell[0]
  for (const name of [
    'tasks-viewdd-menu',
    'tasks-sort-menu',
    'tasks-filter-menu',
    'fsdb-col-menu',
    'fsdb-bulk-menu',
    'fsdb-col-tag-flyout',
    'fsdb-layout-menu',
  ]) {
    assert.match(rule, new RegExp(name))
  }
  assert.match(rule, /border-radius:var\(--biu-radius-popover\)/)
  assert.doesNotMatch(rule, /border-radius:(6|7|8)px/)
  assert.match(rule, /padding:var\(--biu-pad-flyout\)/)
  assert.doesNotMatch(rule, /padding:(6|12)px/)
  assert.match(rule, /box-shadow:var\(--biu-shadow-popover\)/)
  assert.match(rule, /max-height:min\(70vh,520px\)/)
  assert.match(block, /prefers-reduced-motion/)
  assert.match(block, /\.fsdb-tool-flyout \.db-search-menu/)
  assert.match(block, /box-shadow:none/)
  assert.match(block, /\.fsdb-tool-flyout \.tasks-sort-search/)
  assert.match(block, /background:transparent/)
  assert.match(css, /\.fsdb-tool-flyout \.tasks-viewdd-item-name\{[^}]*font-weight:var\(--biu-font-weight-medium,500\)/)
  assert.match(css, /\.fsdb-tool-flyout input\.tasks-viewdd-item-name\{[^}]*border:0/)
  assert.match(css, /\.fsdb-tool-flyout input\.tasks-viewdd-item-name\{[^}]*outline:none/)
  assert.match(css, /\.fsdb-tool-flyout input\.tasks-viewdd-item-name\{[^}]*box-shadow:none/)
  assert.match(css, /\.fsdb-checkrow-label\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-mode-plus\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(css, /\.fsdb-layout-opt\{[^}]*font-weight:var\(--biu-font-weight-medium\)/)
  assert.match(block, /font-weight:var\(--biu-font-weight-medium,500\)/)
  assert.match(block, /\.fsdb-tool-flyout button/)
  assert.match(css, /\.fsdb-layout-menu\{[^}]*min-width:280px/)
  assert.match(css, /\.fsdb-layout-scale\{[^}]*font-size:var\(--biu-font-size-4\)/)
  assert.match(block, /\.fsdb-tool-flyout \.fsdb-layout-scale/)
  assert.match(css, /\.fsdb-tool-flyout \.tasks-sort-item-label/)
  assert.match(css, /\.fsdb-bulk-menu\{[^}]*width:max-content/)

  // SearchableFlyout applies fsdb-tool-flyout and medium search input
  const flyoutView = render(
    createElement(SearchableFlyout, {
      className: 'tasks-viewdd-menu',
      children: () => createElement('div', null, 'body'),
    }),
  )
  assert.ok(flyoutView.container.querySelector('.fsdb-tool-flyout.tasks-viewdd-menu'))
  assert.ok(flyoutView.container.querySelector('input.tasks-sort-search.font-medium'))
  cleanup()

  // ViewOrderMenu renders medium item names and save-as/add row inside fsdb-tool-flyout
  const viewMenu = render(
    createElement(ViewOrderMenu, {
      views: [{ id: 'v1', name: '全部', mode: 'table', sortField: 'title', sortDir: 'asc', filters: {}, columns: [] }],
      activeViewId: 'v1',
      onSelect: () => undefined,
      onCopy: () => undefined,
      onDelete: () => undefined,
      onReorder: () => undefined,
      onAdd: () => undefined,
    }),
  )
  assert.ok(viewMenu.container.querySelector('.fsdb-tool-flyout.tasks-viewdd-menu'))
  assert.ok(viewMenu.container.querySelector('.tasks-viewdd-item-name.font-medium'))
  assert.ok(viewMenu.container.querySelector('.tasks-viewdd-saveas.fsdb-tool-row.font-medium'))
  cleanup()

  // SortQueryMenu renders .fsdb-tool-flyout.fsdb-query-menu
  const sortMenu = render(
    createElement(SortQueryMenu, {
      sorts: [],
      fields: [{ key: 'title', kind: 'string', field: { type: 'string', label: '标题' } }],
      onChange: () => undefined,
    }),
  )
  assert.ok(sortMenu.container.querySelector('.fsdb-tool-flyout.fsdb-query-menu'))
  cleanup()

  // VisibleColumnsFlyout renders inside .fsdb-tool-flyout.fsdb-col-menu
  const cols = [
    { key: 'title', kind: 'string' as const, field: { type: 'string' as const, label: '标题' } },
    { key: 'status', kind: 'select' as const, field: { type: 'select' as const, label: '状态' } },
  ]
  const colMenu = render(
    createElement(VisibleColumnsFlyout, {
      columns: cols,
      allColumns: cols,
      labelField: 'title',
      tagCatalog: [],
      onToggle: () => undefined,
      onReorder: () => undefined,
    }),
  )
  assert.ok(colMenu.container.querySelector('.fsdb-tool-flyout.fsdb-col-menu'))
  cleanup()

  // LayoutPrefsMenu renders .fsdb-tool-flyout.fsdb-layout-menu with .fsdb-layout-scale
  const layoutMenu = render(
    createElement(LayoutPrefsMenu, {
      prefs: getPagePrefs(),
      onChange: () => undefined,
    }),
  )
  assert.ok(layoutMenu.container.querySelector('.fsdb-tool-flyout.fsdb-layout-menu'))
  assert.ok(layoutMenu.container.querySelector('.fsdb-layout-scale'))
  cleanup()

  // CheckRow renders .fsdb-checkrow.fsdb-tool-row
  const checkRow = render(createElement(CheckRow, { label: '自动换行', on: true, onToggle: () => undefined }))
  assert.ok(checkRow.container.querySelector('.fsdb-checkrow.fsdb-tool-row'))
})

test('view menu add-view divider stays 1px and is visible on popover in both themes', () => {
  const css = readFileSync(resolve(import.meta.dirname, './fsdb.css'), 'utf8')
  assert.match(
    css,
    /\.fsdb-page \.tasks-viewdd-foot,\.fsdb-tool-flyout \.tasks-viewdd-foot\{[^}]*border-top:var\(--biu-stroke-width\) solid color-mix\(in srgb,var\(--biu-color-text\) 12%,transparent\)/,
  )
  assert.match(css, /\.fsdb-page \.tasks-viewdd-foot,\.fsdb-tool-flyout \.tasks-viewdd-foot\{[^}]*margin-top:4px;padding-top:4px/)
  assert.match(
    css,
    /\.fsdb-crumb-menu-foot\{[^}]*border-top:var\(--biu-stroke-width\) solid color-mix\(in srgb,var\(--biu-color-text\) 12%,transparent\)/,
  )

  // ensureDbSearchStyle injects the shared search-menu stylesheet with matching 1px divider
  ensureDbSearchStyle()
  const injected = Array.from(document.head.querySelectorAll('style'))
    .map((el) => el.textContent ?? '')
    .join('\n')
  assert.match(
    injected,
    /\.db-search-foot\{[^}]*border-top:var\(--biu-stroke-width\) solid color-mix\(in srgb,var\(--biu-color-text\) 12%,transparent\)/,
  )
})
